use super::{
    GatewayState, ThreadEventHub,
    inbox::GatewayPermissionHandler,
    lody::{parse_adapter_slot_str, parse_permission_mode_str},
    now_ms, replay,
    rpc::{RpcResult, error, internal, invalid},
    workspace::{self, Prompt},
};
use async_trait::async_trait;
use hitchd_acp::{
    AcpEndpoint, AcpError, AcpPermissionHandler, AcpSessionConfig,
    endpoint::{AcpPermissionResolution, AcpStopReason, AcpTurnEvent, AcpTurnResult},
    process_cage::OsSandboxPolicy,
    registry::NodeAgentRegistry,
    scheduling::{
        AcpCompactGuard, AcpReplayBudget, AcpTurnGuardState, CompactDecision,
        ToolResultSideChannel, settle_dangling_tool_calls, strip_dup_suffix,
    },
};
use hitchd_orchestrator::WorkerProfileRegistry;
use hitchd_protocol::{ThreadEventKind as Kind, *};
use hitchd_storage::{SecretRedactor, StreamingRedactor};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard, mpsc, oneshot};
use uuid::Uuid;

#[async_trait]
pub trait EndpointSpawner: Send + Sync {
    async fn spawn(
        &self,
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        handler: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError>;
}

pub(super) struct DefaultSpawner;

#[async_trait]
impl EndpointSpawner for DefaultSpawner {
    async fn spawn(
        &self,
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        handler: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        hitchd_acp::spawn_endpoint(registry, config, handler).await
    }
}

struct Active {
    id: TurnId,
    cancel: oneshot::Sender<()>,
    steering: Vec<String>,
}

pub(super) type Endpoint = Option<Box<dyn AcpEndpoint>>;

pub(super) type ActiveWorkspaces = Arc<Mutex<HashMap<PathBuf, ThreadId>>>;

pub(super) struct WorkspaceGuard {
    owners: ActiveWorkspaces,
    root: PathBuf,
}

impl Drop for WorkspaceGuard {
    fn drop(&mut self) {
        self.owners.lock().unwrap().remove(&self.root);
    }
}

#[derive(Default)]
pub(super) struct PromptOverrides {
    pub turn_id: Option<TurnId>,
    pub frozen_config: Option<QueuedMessageConfig>,
    pub queue_id: Option<QueuedMessageId>,
    pub attachments: Vec<String>,
    pub is_continuation: bool,
}

#[derive(Clone, PartialEq, Eq)]
struct SpawnedConfig {
    adapter: AdapterKind,
    mode: PermissionMode,
    model: Option<String>,
    effort: Option<String>,
    compact_guard: AcpCompactGuard,
    window_override: Option<usize>,
    last_used_tokens: usize,
    reports_context_usage: bool,
    replay: Option<AcpReplayBudget>,
}

impl SpawnedConfig {
    fn new(slot: &NodeAgentSlotConfig, config: &AcpSessionConfig, mark: String) -> Self {
        let window_override = replay::window_override(slot);
        let window = replay::window(window_override, config.model.as_deref());
        let budget = replay::budget(slot, window);
        let commands = slot
            .extra_env
            .get("HITCH_ACP_ADVERTISED_COMMANDS")
            .into_iter()
            .flat_map(|raw| raw.split([',', ' ']))
            .filter_map(nonblank)
            .collect();
        Self {
            adapter: config.adapter.clone(),
            mode: config.permission_mode,
            model: config.model.clone(),
            effort: config.effort.clone(),
            window_override,
            compact_guard: AcpCompactGuard::new(window, mark).with_advertised_commands(commands),
            last_used_tokens: 0,
            reports_context_usage: false,
            replay: Some(budget),
        }
    }
}

pub(super) struct Session {
    mode: PermissionMode,
    handler: Arc<GatewayPermissionHandler>,
    pub(super) endpoint: Arc<AsyncMutex<Endpoint>>,
    pub(super) turn_guard: Arc<AcpTurnGuardState>,
    pub(super) last_idle_since: Mutex<Option<Instant>>,
    thread_compaction_mark: Mutex<String>,
    spawned: Mutex<Option<SpawnedConfig>>,
    active: Mutex<Option<Active>>,
}

impl Session {
    fn decision(&self) -> CompactDecision {
        let spawned = self.spawned.lock().unwrap();
        match spawned.as_ref() {
            Some(engine) => engine.compact_guard.evaluate(
                engine.last_used_tokens,
                &self.thread_compaction_mark.lock().unwrap(),
            ),
            None => CompactDecision::None,
        }
    }

    fn try_lock(&self) -> RpcResult<OwnedMutexGuard<Endpoint>> {
        self.endpoint
            .clone()
            .try_lock_owned()
            .map_err(|_| error(409, "Thread busy"))
    }
}

pub(super) fn disabled(_: impl std::fmt::Debug) -> JsonRpcError {
    error(403, "Agent disabled")
}

fn nonblank(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

pub(super) type LockedSession = (Arc<Session>, OwnedMutexGuard<Endpoint>, WorkspaceGuard);

impl GatewayState {
    pub(super) fn create(
        &self,
        params: ThreadCreateParams,
        path: Option<PathBuf>,
    ) -> RpcResult<ThreadSummary> {
        let mount_path = if let Some(ref mount_id) = params.mount_id {
            let mount = self
                .hub
                .storage
                .get_mount(mount_id)
                .map_err(internal)?
                .ok_or_else(|| error(-32602, "Unknown mount_id"))?;
            if mount.node_id != *self.mesh.identity.node_id() {
                return Err(error(-32602, "Mount does not belong to target node"));
            }
            Some(PathBuf::from(mount.local_path))
        } else {
            None
        };
        self.registry
            .ensure_enabled(&params.adapter)
            .map_err(disabled)?;
        let id = Uuid::new_v4().to_string();
        let root = match path.or(mount_path) {
            Some(path) => {
                let root = path.canonicalize().map_err(|_| invalid())?;
                if !root.is_dir() {
                    return Err(invalid());
                }
                root
            }
            None => PathBuf::from(&self.registry.config().worktree_root).join(&id),
        };
        let now = now_ms();
        let thread = ThreadSummary {
            thread_id: ThreadId(id),
            origin_node_id: params.target_node_id,
            trace_id: TraceId(Uuid::new_v4().to_string()),
            thread_kind: params.thread_kind,
            project_id: params.project_id,
            issue_id: params.issue_id,
            bot_id: params.bot_id,
            adapter: params.adapter,
            workspace_path: Some(root.into_os_string().into_string().map_err(|_| invalid())?),
            last_seq: 0,
            status: ThreadStatus::Idle,
            created_at_ms: now,
            updated_at_ms: now,
        };
        self.hub.storage.create_thread(&thread).map_err(internal)?;
        self.session(&thread, params.permission_mode);
        Ok(thread)
    }

    fn session(&self, thread: &ThreadSummary, mode: PermissionMode) -> Arc<Session> {
        self.sessions
            .lock()
            .unwrap()
            .entry(thread.thread_id.clone())
            .or_insert_with(|| {
                Arc::new(Session {
                    mode,
                    handler: Arc::new(GatewayPermissionHandler {
                        node: self.mesh.identity.node_id().clone(),
                        thread: thread.thread_id.clone(),
                        turn: Mutex::default(),
                        inbox: self.inbox.clone(),
                        redactor: self.redactor.clone(),
                    }),
                    endpoint: Arc::default(),
                    turn_guard: Arc::default(),
                    last_idle_since: Mutex::default(),
                    thread_compaction_mark: Mutex::default(),
                    spawned: Mutex::default(),
                    active: Mutex::default(),
                })
            })
            .clone()
    }

    pub(super) fn thread(&self, id: &ThreadId) -> RpcResult<ThreadSummary> {
        self.hub
            .storage
            .get_thread(id)
            .map_err(internal)?
            .ok_or_else(|| error(404, "Unknown thread"))
    }

    fn claim_workspace(&self, thread: &ThreadSummary) -> RpcResult<WorkspaceGuard> {
        self.claim_root(workspace::root(thread)?, thread.thread_id.clone())
    }

    pub(super) fn claim_root(
        &self,
        path: &std::path::Path,
        thread_id: ThreadId,
    ) -> RpcResult<WorkspaceGuard> {
        let root = path
            .canonicalize()
            .or_else(|_| std::path::absolute(path))
            .map_err(internal)?;
        let mut owners = self.workspaces.lock().unwrap();
        if let Some(owner) = owners.get(&root) {
            return Err(error(409, &format!("Workspace busy by thread {}", owner.0)));
        }
        owners.insert(root.clone(), thread_id);
        Ok(WorkspaceGuard {
            owners: self.workspaces.clone(),
            root,
        })
    }

    async fn endpoint(
        &self,
        session: &Session,
        thread: &ThreadSummary,
        model: Option<String>,
        effort: Option<String>,
    ) -> RpcResult<(OwnedMutexGuard<Endpoint>, WorkspaceGuard)> {
        self.endpoint_with_config(session, thread, None, None, model, effort, None)
            .await
    }

    pub(super) fn try_lock_session_and_workspace(
        &self,
        thread: &ThreadSummary,
    ) -> RpcResult<LockedSession> {
        let session = self.session(thread, PermissionMode::ReadOnly);
        if session.active.lock().unwrap().is_some() {
            return Err(error(409, "Thread busy"));
        }
        let endpoint = session.try_lock()?;
        let root = workspace::root(thread)?;
        std::fs::create_dir_all(root).map_err(internal)?;
        let workspace = self.claim_workspace(thread)?;
        Ok((session, endpoint, workspace))
    }

    #[allow(clippy::too_many_arguments)]
    async fn endpoint_with_config(
        &self,
        session: &Session,
        thread: &ThreadSummary,
        adapter_override: Option<AdapterKind>,
        mode_override: Option<PermissionMode>,
        model: Option<String>,
        effort: Option<String>,
        prelocked: Option<(OwnedMutexGuard<Endpoint>, WorkspaceGuard)>,
    ) -> RpcResult<(OwnedMutexGuard<Endpoint>, WorkspaceGuard)> {
        let (mut endpoint, mut prelocked_workspace) = match prelocked {
            Some((endpoint, workspace)) => (endpoint, Some(workspace)),
            None => (session.try_lock()?, None),
        };
        if self.remote(&thread.origin_node_id) {
            return Err(error(409, "Remote command unavailable"));
        }
        let adapter = adapter_override.unwrap_or_else(|| thread.adapter.clone());
        let mode = mode_override.unwrap_or(session.mode);
        let model = model.as_deref().and_then(nonblank);
        let effort = effort.as_deref().and_then(nonblank);
        self.check_quota(&adapter)?;

        let existing = session.spawned.lock().unwrap().clone();
        let compatible = existing
            .as_ref()
            .filter(|prev| prev.adapter == adapter && prev.mode == mode);
        let root = workspace::root(thread)?;
        std::fs::create_dir_all(root).map_err(internal)?;
        let workspace = match prelocked_workspace.take() {
            Some(ws) => ws,
            None => self.claim_workspace(thread)?,
        };
        let model = model.or_else(|| compatible.and_then(|prev| prev.model.clone()));
        let effort = effort.or_else(|| compatible.and_then(|prev| prev.effort.clone()));
        if let Some(prev) = compatible
            && session.decision() != CompactDecision::DropAndReplay
        {
            if prev.model == model && prev.effort == effort {
                return Ok((endpoint, workspace));
            }
            if let Some(id) = model.as_deref()
                && endpoint
                    .as_mut()
                    .unwrap()
                    .set_model(id, effort.as_deref())
                    .await
                    .is_ok()
            {
                self.update_session_model(session, id, effort.clone());
                if session.decision() != CompactDecision::DropAndReplay {
                    return Ok((endpoint, workspace));
                }
            }
        }
        let slot = self
            .registry
            .ensure_enabled(&adapter)
            .map_err(disabled)?
            .config;
        self.retire_endpoint(&thread.thread_id, session, &mut endpoint);
        let config = self.session_config(slot.clone(), root.to_owned(), mode, model, effort);
        self.spawn_session(session, &mut endpoint, &slot, config)
            .await?;
        Ok((endpoint, workspace))
    }

    async fn spawn_session(
        &self,
        session: &Session,
        endpoint: &mut Endpoint,
        slot: &NodeAgentSlotConfig,
        config: AcpSessionConfig,
    ) -> RpcResult<()> {
        let mark = session.thread_compaction_mark.lock().unwrap().clone();
        let spawned = SpawnedConfig::new(slot, &config, mark);
        *endpoint = Some(
            self.spawner
                .spawn(&self.registry, config, session.handler.clone())
                .await
                .map_err(internal)?,
        );
        *session.spawned.lock().unwrap() = Some(spawned);
        if !session.turn_guard.is_in_flight() {
            *session.last_idle_since.lock().unwrap() = Some(Instant::now());
        }
        Ok(())
    }

    fn update_session_model(&self, session: &Session, model: &str, effort: Option<String>) {
        let mut spawned = session.spawned.lock().unwrap();
        let engine = spawned.as_mut().unwrap();
        engine.model = Some(model.to_owned());
        engine.effort = effort;
        let context_window = replay::window(engine.window_override, Some(model));
        engine.compact_guard.set_window_tokens(context_window);
        if let Some(budget) = engine.replay {
            engine.replay = Some(AcpReplayBudget::new(
                hitchd_acp::scheduling::ReplayBudgetConfig {
                    context_window,
                    ..budget.config()
                },
            ));
        }
    }

    pub(super) fn retire_endpoint(
        &self,
        id: &ThreadId,
        session: &Session,
        endpoint: &mut Endpoint,
    ) {
        // Dropping the endpoint synchronously closes the ManagedChild process tree.
        *endpoint = None;
        *session.spawned.lock().unwrap() = None;
        *session.last_idle_since.lock().unwrap() = None;
        self.release_bot_mind_for_thread(id);
    }

    pub(super) fn mark_compacted(&self, thread: &ThreadSummary) {
        *self
            .session(thread, PermissionMode::ReadOnly)
            .thread_compaction_mark
            .lock()
            .unwrap() = Uuid::new_v4().to_string();
    }

    pub(super) fn session_config(
        &self,
        slot: NodeAgentSlotConfig,
        root: PathBuf,
        mode: PermissionMode,
        model: Option<String>,
        effort: Option<String>,
    ) -> AcpSessionConfig {
        let os_sandbox = if self.registry.config().budget_and_safety.enable_os_sandbox {
            OsSandboxPolicy::LinuxBubblewrap {
                workspace_root: root.clone(),
                extra_ro_binds: Vec::new(),
            }
        } else {
            OsSandboxPolicy::Disabled
        };
        let mut model = model.or_else(|| slot.default_model.as_deref().and_then(nonblank));
        if matches!(slot.adapter, AdapterKind::BuiltinPi | AdapterKind::SystemPi) {
            if let (Some(provider), Some(id)) =
                (slot.default_provider.as_deref().and_then(nonblank), &model)
            {
                if !id.contains('/') {
                    model = Some(format!("{provider}/{id}"));
                }
            }
        }
        AcpSessionConfig {
            adapter: slot.adapter,
            workspace_root: root,
            permission_mode: mode,
            is_trusted_worktree: false,
            model,
            effort: effort.or_else(|| slot.default_effort.as_deref().and_then(nonblank)),
            extra_args: Vec::new(),
            os_sandbox,
            mcp_servers: Vec::new(),
        }
    }

    pub(super) fn lock_workspace(
        &self,
        thread: &ThreadSummary,
    ) -> RpcResult<(OwnedMutexGuard<Endpoint>, WorkspaceGuard)> {
        let endpoint = self.session(thread, PermissionMode::ReadOnly).try_lock()?;
        Ok((endpoint, self.claim_workspace(thread)?))
    }

    pub(super) async fn prompt(
        self: &Arc<Self>,
        thread_id: ThreadId,
        prompt: Prompt,
    ) -> RpcResult<TurnId> {
        self.prompt_with_overrides(thread_id, prompt, PromptOverrides::default())
            .await
    }

    pub(super) async fn prompt_with_overrides(
        self: &Arc<Self>,
        thread_id: ThreadId,
        prompt: Prompt,
        overrides: PromptOverrides,
    ) -> RpcResult<TurnId> {
        self.prompt_with_locked_overrides(thread_id, prompt, overrides, None)
            .await
    }

    pub(super) async fn prompt_with_locked_overrides(
        self: &Arc<Self>,
        thread_id: ThreadId,
        mut prompt: Prompt,
        overrides: PromptOverrides,
        prelocked: Option<LockedSession>,
    ) -> RpcResult<TurnId> {
        let thread = self.thread(&thread_id)?;
        // M1 ThreadSummary does not persist permission_mode. Reopened sessions start read-only.
        let (session, prelocked_guards) = match prelocked {
            Some((session, endpoint, workspace)) => (session, Some((endpoint, workspace))),
            None => (self.session(&thread, PermissionMode::ReadOnly), None),
        };
        let (mut id, mut model, mut effort, mut max_turn_budget_usd, fallbacks) = match &mut prompt
        {
            Prompt::Handoff(event, fallbacks, _) => (
                event.turn_id.clone(),
                event.payload["model"].as_str().map(str::to_owned),
                event.payload["effort"].as_str().map(str::to_owned),
                event.payload["max_turn_budget_usd"].as_f64(),
                std::mem::take(fallbacks),
            ),
            _ => (TurnId(Uuid::new_v4().to_string()), None, None, None, vec![]),
        };
        if let Some(explicit_turn_id) = overrides.turn_id {
            id = explicit_turn_id;
        }
        let mut target = thread.origin_node_id.clone();
        let mut adapter = thread.adapter.clone();
        let mut mode_override = None;
        if let Some(ref frozen) = overrides.frozen_config {
            if let Some(ref profile_id) = frozen.profile_id
                && let Some(profile) = WorkerProfileRegistry::new(self.hub.storage.clone())
                    .get(profile_id)
                    .map_err(super::orchestration::orchestration_error)?
            {
                adapter = profile.primary_adapter;
                if model.is_none() {
                    model = profile.default_model;
                }
                if effort.is_none() {
                    effort = profile.default_effort;
                }
                if max_turn_budget_usd.is_none() {
                    max_turn_budget_usd = profile.max_turn_budget_usd;
                }
            }
            if let Some(slot_str) = frozen.agent_slot.as_deref().and_then(nonblank) {
                adapter = parse_adapter_slot_str(&slot_str)?;
            }
            if let Some(m) = frozen.model.as_deref().and_then(nonblank) {
                model = Some(m);
            }
            if let Some(e) = frozen.effort.as_deref().and_then(nonblank) {
                effort = Some(e);
            }
            if let Some(pm) = frozen.permission_mode.as_deref().and_then(nonblank) {
                mode_override = Some(parse_permission_mode_str(&pm)?);
            }
        }
        let mut budget = hitchd_orchestrator::TurnBudget::new(max_turn_budget_usd)
            .map_err(super::orchestration::orchestration_error)?;
        let handoff = match &prompt {
            Prompt::Handoff(_, _, context) => Some(context.clone()),
            _ => None,
        };
        let end_at_reply = matches!(
            thread.thread_kind,
            ThreadKind::BotHome | ThreadKind::WorkerRun
        );
        let remote = self.remote(&target);
        let (endpoint, workspace) = if remote {
            match prelocked_guards {
                Some((endpoint, workspace)) => (endpoint, workspace),
                None => {
                    std::fs::create_dir_all(workspace::root(&thread)?).map_err(internal)?;
                    (session.try_lock()?, self.claim_workspace(&thread)?)
                }
            }
        } else {
            self.endpoint_with_config(
                &session,
                &thread,
                Some(adapter.clone()),
                mode_override,
                model.clone(),
                effort.clone(),
                prelocked_guards,
            )
            .await?
        };
        let effective_mode = mode_override.unwrap_or(session.mode);
        self.freeze_bot_mind_for_thread(
            &thread,
            &adapter,
            effective_mode,
            model.as_deref(),
            effort.as_deref(),
        );
        let hub = self.hub.clone();
        let replay = session
            .spawned
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|engine| engine.replay)
            .filter(|_| handoff.is_none() && !overrides.is_continuation);
        let (mut endpoint, workspace, id, text, wire_text, thread) =
            tokio::task::spawn_blocking(move || {
                let text = prompt.prepare(&hub.storage, &thread, &id)?;
                let wire_text = replay
                    .map(|budget| replay::prompt(&hub.storage, &thread.thread_id, budget, &text))
                    .transpose()?;
                Ok::<_, JsonRpcError>((endpoint, workspace, id, text, wire_text, thread))
            })
            .await
            .map_err(internal)??;
        let hub = self.hub.clone();
        let mut turn_started_payload = json!({});
        if let Some(ref queue_id) = overrides.queue_id {
            turn_started_payload["queue_id"] = json!(queue_id);
        }
        if let Some(ref frozen) = overrides.frozen_config {
            turn_started_payload["frozen_config"] = json!(frozen);
        }
        if overrides.is_continuation {
            turn_started_payload["continuation"] = json!(true);
        }
        hub.append(&thread_id, &id, Kind::TurnStarted, &turn_started_payload)
            .map_err(internal)?;
        if handoff.is_none() {
            let mut user_payload = json!({"text": text});
            if !overrides.attachments.is_empty() {
                user_payload["attachments"] = json!(overrides.attachments);
            }
            if let Some(ref queue_id) = overrides.queue_id {
                user_payload["queue_id"] = json!(queue_id);
            }
            if overrides.is_continuation {
                user_payload["continuation"] = json!(true);
            }
            hub.append(&thread_id, &id, Kind::UserMessage, &user_payload)
                .map_err(internal)?;
        }
        hub.storage
            .update_thread_status(&thread_id, ThreadStatus::Running, now_ms())
            .map_err(internal)?;
        let (cancel, mut rx) = oneshot::channel();
        session.turn_guard.set_end_at_reply(end_at_reply);
        session.turn_guard.mark_prompt_start();
        *session.last_idle_since.lock().unwrap() = None;
        *session.handler.turn.lock().unwrap() = Some(id.clone());
        *session.active.lock().unwrap() = Some(Active {
            id: id.clone(),
            cancel,
            steering: Vec::new(),
        });
        let turn = id.clone();
        let state = self.clone();
        tokio::spawn(async move {
            let text = wire_text.unwrap_or(text);
            let mut events = TurnEvents {
                hub: &hub,
                thread: &thread_id,
                turn: &turn,
                root: &workspace.root,
                redactor: &session.handler.redactor,
                thought: StreamingRedactor::default(),
                assistant: StreamingRedactor::default(),
            };
            let result = async {
                let mut remaining = fallbacks.into_iter();
                loop {
                    let result = if state.remote(&target) {
                        let launch = super::orchestration::Launch {
                            adapter: adapter.clone(),
                            model: model.clone(),
                            effort: effort.clone(),
                            max_turn_budget_usd,
                            end_at_reply,
                            handoff: handoff.clone(),
                            text: text.clone(),
                        };
                        tokio::select! {
                            _ = &mut rx => AcpTurnResult{stop_reason:AcpStopReason::Cancelled,final_text:String::new()},
                            result = state.remote_turn(&target,launch,None,None) => {
                                let (turn, _) = result?;
                                events.delta(Kind::AssistantDelta,&turn.final_text)?;
                                turn
                            }
                        }
                    } else {
                        let replay = session.spawned.lock().unwrap().as_mut().unwrap().replay.take();
                        let handoff_text = handoff.as_deref().zip(replay)
                            .map(|(context, budget)| replay::handoff(context, budget));
                        if let CompactDecision::SendSlashCommand(cmd) = session.decision() {
                            session.turn_guard.set_end_at_reply(false);
                            let compact = drive(&mut endpoint, &cmd, &mut rx, &session.turn_guard, state.reply_end_grace, |event| {
                                state.charge(&adapter, &event, &mut budget)?;
                                match event {
                                    AcpTurnEvent::AssistantDelta { .. } | AcpTurnEvent::ThoughtDelta { .. } => Ok(()),
                                    _ => record(&session, &mut events, event),
                                }
                            }).await?;
                            session.turn_guard.set_end_at_reply(end_at_reply);
                            state.cooldown(&adapter, &compact.stop_reason)?;
                            if compact.stop_reason != AcpStopReason::EndTurn || endpoint.is_none() {
                                state.retire_endpoint(&thread_id, &session, &mut endpoint);
                                return Ok(compact);
                            }
                            session.spawned.lock().unwrap().as_mut().unwrap().last_used_tokens = 0;
                        }
                        let result = drive(&mut endpoint, handoff_text.as_deref().unwrap_or(&text), &mut rx, &session.turn_guard, state.reply_end_grace, |event| {
                            state.charge(&adapter, &event, &mut budget)?;
                            record(&session, &mut events, event)
                        }).await?;
                        state.cooldown(&adapter, &result.stop_reason)?;
                        result
                    };
                    if !matches!(result.stop_reason, AcpStopReason::QuotaExhausted { .. }) || remaining.len() == 0 {
                        return Ok(result);
                    }
                    state.retire_endpoint(&thread_id, &session, &mut endpoint);
                    events.flush()?;
                    let catalog = state.orchestrator().worker_catalog(&Default::default()).await.map_err(internal)?;
                    let Some(next) = remaining.find(|candidate| catalog.iter().any(|entry|
                        entry.available && entry.node_id == candidate.node_id && entry.adapter == candidate.adapter
                    )) else {
                        return Ok(result);
                    };
                    session.turn_guard.mark_prompt_start();
                    target = next.node_id;
                    adapter = next.adapter;
                    model = next.model;
                    effort = next.effort;
                    if !state.remote(&target) {
                        let slot = state.registry.ensure_enabled(&adapter).map_err(disabled)?.config;
                        state.check_quota(&adapter)?;
                        let config = state.session_config(slot.clone(), workspace.root.clone(), session.mode, model.clone(), effort.clone());
                        state.spawn_session(&session, &mut endpoint, &slot, config).await?;
                        state.freeze_bot_mind_for_thread(&thread, &adapter, session.mode, model.as_deref(), effort.as_deref());
                    }
                    hub.storage.update_thread_target(&thread_id, &target, &adapter).map_err(internal)?;
                    hub.append(&thread_id, &turn, Kind::ModelChanged, &json!({
                        "thread_id": thread_id, "origin_node_id":target, "adapter":adapter, "model":model, "effort":effort
                    })).map_err(internal)?;
                }
            }.await;
            let mut result = events.flush().and(result);
            *session.handler.turn.lock().unwrap() = None;
            let active = session.active.lock().unwrap().take();
            // AcpEndpoint::prompt borrows the engine exclusively. Apply accepted steering
            // at the first command boundary, without dropping a live prompt.
            if let (Some(active), Some(engine)) = (active, endpoint.as_mut()) {
                for text in active.steering {
                    if let Err(e) = engine.steer(&text).await {
                        result = Err(internal(e));
                        break;
                    }
                }
            }
            if result.is_err()
                || endpoint.is_none()
                || matches!(&result,Ok(r) if matches!(r.stop_reason,AcpStopReason::QuotaExhausted{..}))
            {
                state.retire_endpoint(&thread_id, &session, &mut endpoint);
            }
            session.turn_guard.mark_prompt_settled();
            *session.last_idle_since.lock().unwrap() = Some(Instant::now());
            let (kind, status, payload) = terminal(result);
            if hub.append(&thread_id, &turn, kind, &payload).is_err() {
                eprintln!("hitchd: failed to persist terminal event");
            }
            if hub
                .storage
                .update_thread_status(&thread_id, status, now_ms())
                .is_err()
            {
                eprintln!("hitchd: failed to persist thread status");
            }
            // Release endpoint and workspace guards before auto-dispatching the next queued message.
            drop(endpoint);
            drop(workspace);
            if status == ThreadStatus::Completed {
                tokio::spawn(async move {
                    if let Err(err) = state.dispatch_next_queued_message(&thread_id).await {
                        eprintln!(
                            "hitchd: failed to auto-dispatch next queued message for {}: {}",
                            thread_id.0, err.message
                        );
                    }
                });
            }
        });
        Ok(id)
    }

    pub(super) async fn steer(&self, params: ThreadMessageParams) -> RpcResult<()> {
        let thread = self.thread(&params.thread_id)?;
        self.local(&thread.origin_node_id)?;
        let session = self.session(&thread, PermissionMode::ReadOnly);
        if let Some(active) = session.active.lock().unwrap().as_mut() {
            if active.steering.len() >= 16 {
                return Err(error(409, "Steering queue full"));
            }
            active.steering.push(params.text);
            return Ok(());
        }
        let (mut endpoint, _workspace) = self.endpoint(&session, &thread, None, None).await?;
        endpoint
            .as_mut()
            .unwrap()
            .steer(&params.text)
            .await
            .map_err(internal)
    }

    pub(super) async fn set_model(
        &self,
        mut params: ThreadSetModelParams,
    ) -> RpcResult<ThreadSummary> {
        let thread = self.thread(&params.thread_id)?;
        if params.adapter != thread.adapter {
            return Err(invalid());
        }
        let Some(model) = nonblank(&params.model) else {
            return Ok(thread);
        };
        params.model = model;
        params.effort = params.effort.as_deref().and_then(nonblank);
        let session = self.session(&thread, PermissionMode::ReadOnly);
        let (mut endpoint, _workspace) = self.endpoint(&session, &thread, None, None).await?;
        endpoint
            .as_mut()
            .unwrap()
            .set_model(&params.model, params.effort.as_deref())
            .await
            .map_err(internal)?;
        self.update_session_model(&session, &params.model, params.effort.clone());
        self.release_bot_mind_for_thread(&thread.thread_id);
        self.hub
            .append(
                &thread.thread_id,
                &TurnId(Uuid::new_v4().to_string()),
                Kind::ModelChanged,
                &json!(params),
            )
            .map_err(internal)?;
        self.thread(&thread.thread_id)
    }

    pub(super) fn cancel(&self, params: ThreadTurnParams) -> RpcResult<()> {
        let sessions = self.sessions.lock().unwrap();
        let session = sessions.get(&params.thread_id).ok_or_else(invalid)?;
        let mut active = session.active.lock().unwrap();
        let turn = active
            .take_if(|t| t.id == params.turn_id)
            .ok_or_else(invalid)?;
        session.turn_guard.mark_cancel_requested();
        turn.cancel.send(()).map_err(|_| invalid())
    }

    pub(super) fn is_session_busy(&self, source: &ThreadSummary) -> bool {
        let session = self.session(source, PermissionMode::ReadOnly);
        session.active.lock().unwrap().is_some() || session.endpoint.try_lock().is_err()
    }

    pub(super) fn active_turn(&self, source: &ThreadSummary) -> Option<TurnId> {
        self.session(source, PermissionMode::ReadOnly)
            .active
            .lock()
            .unwrap()
            .as_ref()
            .map(|turn| turn.id.clone())
    }

    /// Enqueues a steer message on an actively running local thread, returning its active turn ID.
    pub(super) fn enqueue_active_steer(&self, thread_id: &ThreadId, text: &str) -> Option<TurnId> {
        let session = self.sessions.lock().unwrap().get(thread_id).cloned()?;
        let mut active = session.active.lock().unwrap();
        let turn = active.as_mut()?;
        if turn.steering.len() < 16 {
            turn.steering.push(text.to_owned());
        }
        Some(turn.id.clone())
    }

    /// Releases an idle ACP endpoint handle for `thread_id` without interrupting any active turn.
    pub(super) fn release_idle_endpoint(&self, thread_id: &ThreadId) -> bool {
        let session = self.sessions.lock().unwrap().get(thread_id).cloned();
        let Some(session) = session else {
            self.release_bot_mind_for_thread(thread_id);
            return false;
        };
        if session.active.lock().unwrap().is_some() {
            return false;
        }
        let Ok(mut guard) = session.endpoint.try_lock() else {
            return false;
        };
        let released = guard.is_some();
        self.retire_endpoint(thread_id, &session, &mut guard);
        released
    }

    pub(super) async fn release_for_handoff(
        &self,
        source: &ThreadSummary,
        expected: Option<TurnId>,
    ) -> RpcResult<()> {
        let session = self.session(source, PermissionMode::ReadOnly);
        {
            let mut active = session.active.lock().unwrap();
            if active
                .as_ref()
                .is_some_and(|turn| Some(&turn.id) != expected.as_ref())
            {
                return Err(error(409, "Source turn changed"));
            }
            if let Some(turn) = active.take() {
                session.turn_guard.mark_cancel_requested();
                let _ = turn.cancel.send(());
            }
        }
        // Wait for the cancelled turn's terminal event and workspace guard.
        let _endpoint = tokio::time::timeout(Duration::from_secs(5), session.endpoint.lock())
            .await
            .map_err(|_| error(409, "Source thread busy"))?;
        self.mark_compacted(source);
        self.release_bot_mind_for_thread(&source.thread_id);
        Ok(())
    }
}

struct TurnEvents<'a> {
    hub: &'a ThreadEventHub,
    thread: &'a ThreadId,
    turn: &'a TurnId,
    root: &'a std::path::Path,
    redactor: &'a SecretRedactor,
    thought: StreamingRedactor,
    assistant: StreamingRedactor,
}

impl TurnEvents<'_> {
    fn append_delta(&self, kind: Kind, text: String) -> RpcResult<()> {
        if !text.is_empty() {
            self.hub
                .append(self.thread, self.turn, kind, &json!({"text":text}))
                .map_err(internal)?;
        }
        Ok(())
    }

    fn flush(&mut self) -> RpcResult<()> {
        self.redactor
            .load_workspace_env_files(self.root)
            .map_err(internal)?;
        let thought = self.thought.flush(self.redactor);
        self.append_delta(Kind::ThoughtDelta, thought)?;
        let assistant = self.assistant.flush(self.redactor);
        self.append_delta(Kind::AssistantDelta, assistant)
    }

    fn delta(&mut self, kind: Kind, chunk: &str) -> RpcResult<()> {
        // A newly created .env must protect even the first, possibly withheld chunk.
        self.redactor
            .load_workspace_env_files(self.root)
            .map_err(internal)?;
        let (previous, tail, text) = if kind == Kind::ThoughtDelta {
            (
                Kind::AssistantDelta,
                self.assistant.flush(self.redactor),
                self.thought.push(chunk, self.redactor),
            )
        } else {
            (
                Kind::ThoughtDelta,
                self.thought.flush(self.redactor),
                self.assistant.push(chunk, self.redactor),
            )
        };
        self.append_delta(previous, tail)?;
        self.append_delta(kind, text)
    }
}

pub(super) async fn drive(
    endpoint: &mut Endpoint,
    text: &str,
    cancel: &mut oneshot::Receiver<()>,
    guard: &AcpTurnGuardState,
    reply_grace: Duration,
    mut observe: impl FnMut(AcpTurnEvent) -> RpcResult<()>,
) -> RpcResult<AcpTurnResult> {
    let mut side_channel = ToolResultSideChannel::new();
    let mut pending = Vec::<String>::new();
    let result = drive_prompt(endpoint, text, cancel, guard, reply_grace, |mut event| {
        match &mut event {
            AcpTurnEvent::ToolCallStarted { call_id, .. } => {
                guard.clear_reply_note();
                side_channel.delete_stale(call_id);
                let id = call_id.clone();
                observe(event)?;
                pending.push(id);
                return Ok(false);
            }
            AcpTurnEvent::ToolCallCompleted {
                call_id,
                output,
                is_error,
            } => {
                let index = pending.iter().position(|id| id == call_id).or_else(|| {
                    pending
                        .iter()
                        .position(|id| strip_dup_suffix(id) == call_id)
                });
                if let Some(index) = index {
                    *call_id = pending.remove(index);
                    side_channel.delete_stale(call_id);
                } else {
                    side_channel.record(call_id.as_str(), output.clone(), *is_error);
                }
            }
            _ => {}
        }
        observe(event)?;
        Ok(pending.is_empty())
    })
    .await;
    if !pending.is_empty() {
        for tool in settle_dangling_tool_calls(&pending, &mut side_channel) {
            observe(AcpTurnEvent::ToolCallCompleted {
                call_id: tool.tool_call_id,
                output: tool.output,
                is_error: tool.is_error,
            })?;
        }
    }
    result
}

async fn drive_prompt(
    endpoint: &mut Endpoint,
    text: &str,
    cancel: &mut oneshot::Receiver<()>,
    guard: &AcpTurnGuardState,
    reply_grace: Duration,
    mut observe: impl FnMut(AcpTurnEvent) -> RpcResult<bool>,
) -> RpcResult<AcpTurnResult> {
    let engine = endpoint.as_mut().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut receive = |event: AcpTurnEvent, reply_signal: bool| {
        if let AcpTurnEvent::TurnFinished {
            stop_reason: reason @ AcpStopReason::QuotaExhausted { .. },
            final_text,
        } = event
        {
            return Ok(Some(AcpTurnResult {
                stop_reason: reason,
                final_text,
            }));
        }
        let tools_idle = observe(event)?;
        if reply_signal && tools_idle {
            guard.note_reply();
        }
        Ok::<_, JsonRpcError>(None)
    };
    let mut reply = String::new();
    let mut ended_at_reply = false;
    let mut last_estimate = None;
    let result = {
        let mut prompt = engine.prompt(text, Some(tx));
        loop {
            let deadline = guard.reply_noted_at().map(|at| at + reply_grace);
            tokio::select! {
                biased;
                _ = &mut *cancel => {
                    guard.mark_cancel_requested();
                    break None;
                }
                result = &mut prompt => break Some(result),
                Some(event) = rx.recv() => {
                    let mut reply_signal = false;
                    if guard.end_at_reply() {
                        match &event {
                            AcpTurnEvent::AssistantDelta { text } => reply.push_str(text),
                            AcpTurnEvent::ContextUsage { is_reply_usage: true, .. } => {
                                reply_signal = !reply.is_empty();
                            }
                            AcpTurnEvent::ApiUsage { provisional, .. } => {
                                last_estimate = provisional.then(|| event.clone());
                            }
                            _ => {}
                        }
                    }
                    if let Some(stop) = receive(event, reply_signal)? {break Some(Ok(stop))}
                }
                _ = async { tokio::time::sleep_until(deadline.unwrap().into()).await }, if deadline.is_some() => {
                    ended_at_reply = true;
                    break Some(Ok(AcpTurnResult { stop_reason: AcpStopReason::EndTurn, final_text: reply }));
                }
            }
        }
    };
    let result = match result {
        Some(result) => {
            if ended_at_reply {
                *endpoint = None;
                // Retiring stdio prevents its final cumulative usage event.
                if let Some(mut estimate) = last_estimate {
                    if let AcpTurnEvent::ApiUsage { provisional, .. } = &mut estimate {
                        *provisional = false;
                    }
                    receive(estimate, false)?;
                }
            }
            result
        }
        None => {
            let deadline = guard.cancel_requested_at().unwrap() + Duration::from_secs(3);
            let cancelled = match tokio::time::timeout_at(deadline.into(), engine.cancel()).await {
                Ok(result) => result,
                Err(_) => {
                    *endpoint = None;
                    Ok(())
                }
            };
            cancelled.map(|_| AcpTurnResult {
                stop_reason: AcpStopReason::Cancelled,
                final_text: String::new(),
            })
        }
    };
    // Pi can settle several billable messages together. Drain every charge before failing.
    let mut budget_error = None;
    while let Ok(event) = rx.try_recv() {
        let settled = matches!(
            event,
            AcpTurnEvent::ApiUsage {
                provisional: false,
                ..
            }
        );
        if budget_error.is_some() && !settled {
            continue;
        }
        match receive(event, false) {
            Err(err) if settled && err.code == 429 => budget_error = Some(err),
            Err(err) => return Err(err),
            Ok(Some(stop)) => return Ok(stop),
            Ok(None) => {}
        }
    }
    if let Some(err) = budget_error {
        return Err(err);
    }
    match result {
        Err(AcpError::Rpc { code: 429, message }) => Ok(AcpTurnResult {
            stop_reason: AcpStopReason::QuotaExhausted {
                reset_at_ms: None,
                reason: message,
            },
            final_text: String::new(),
        }),
        result => result.map_err(internal),
    }
}

fn record(session: &Session, events: &mut TurnEvents<'_>, event: AcpTurnEvent) -> RpcResult<()> {
    // Stderr and permission notifications can interleave two parts of one credential.
    if matches!(
        event,
        AcpTurnEvent::ToolCallStarted { .. } | AcpTurnEvent::ToolCallCompleted { .. }
    ) {
        events.flush()?;
    }
    let (kind, payload) = match event {
        AcpTurnEvent::AvailableCommands { commands } => {
            let mut spawned = session.spawned.lock().unwrap();
            spawned
                .as_mut()
                .unwrap()
                .compact_guard
                .set_advertised_commands(commands);
            return Ok(());
        }
        AcpTurnEvent::ContextUsage { used_tokens, .. } => {
            if let Some(used) = used_tokens {
                let mut spawned = session.spawned.lock().unwrap();
                let engine = spawned.as_mut().unwrap();
                engine.reports_context_usage = true;
                engine.last_used_tokens = used;
            }
            return Ok(());
        }
        AcpTurnEvent::ApiUsage {
            input_tokens,
            output_tokens,
            ..
        } => {
            let used = input_tokens.saturating_add(output_tokens);
            let mut spawned = session.spawned.lock().unwrap();
            let engine = spawned.as_mut().unwrap();
            if !engine.reports_context_usage && used > 0 {
                engine.last_used_tokens = usize::try_from(used).unwrap_or(usize::MAX);
            }
            return Ok(());
        }
        AcpTurnEvent::AssistantDelta { text } => return events.delta(Kind::AssistantDelta, &text),
        AcpTurnEvent::ThoughtDelta { text } => return events.delta(Kind::ThoughtDelta, &text),
        AcpTurnEvent::ToolCallStarted {
            call_id,
            tool_name,
            input,
        } => (
            Kind::ToolCall,
            json!({"call_id":call_id,"tool_name":tool_name,"input":input}),
        ),
        AcpTurnEvent::ToolCallCompleted {
            call_id,
            output,
            is_error,
        } => (
            Kind::ToolResult,
            json!({"call_id":call_id,"output":output,"is_error":is_error}),
        ),
        AcpTurnEvent::PermissionRequested {
            request_id,
            tool_name,
            input,
            options,
        } => {
            let options: Vec<_> = options.into_iter().map(|o| o.kind).collect();
            (
                Kind::PermissionRequested,
                json!({"request_id":request_id,"tool_name":tool_name,"input":input,"options":options}),
            )
        }
        AcpTurnEvent::PermissionResolved {
            request_id,
            decision,
        } => {
            let (decision, reason) = match decision {
                AcpPermissionResolution::AllowOnce => ("allow_once", None),
                AcpPermissionResolution::AllowAlways => ("allow_always", None),
                AcpPermissionResolution::RejectOnce { reason } => ("reject_once", reason),
                AcpPermissionResolution::CancelTurn => ("cancel_turn", None),
            };
            (
                Kind::PermissionResolved,
                json!({"request_id":request_id,"decision":decision,"reason":reason}),
            )
        }
        AcpTurnEvent::StderrLine { line } => (Kind::ToolResult, json!({"stderr":line})),
        // The returned result is authoritative and also covers endpoints without a final event.
        AcpTurnEvent::TurnFinished { .. } => return events.flush(),
    };
    events
        .hub
        .append(events.thread, events.turn, kind, &payload)
        .map_err(internal)?;
    let status = match kind {
        Kind::PermissionRequested => ThreadStatus::AwaitingPermission,
        Kind::PermissionResolved => ThreadStatus::Running,
        _ => return Ok(()),
    };
    events
        .hub
        .storage
        .update_thread_status(events.thread, status, now_ms())
        .map_err(internal)
}

pub(super) fn terminal(result: RpcResult<AcpTurnResult>) -> (Kind, ThreadStatus, Value) {
    let result = match result {
        Ok(result) => result,
        Err(err) if err.code == 429 => AcpTurnResult {
            stop_reason: AcpStopReason::Error {
                message: err.message,
            },
            final_text: String::new(),
        },
        Err(_) => {
            return (
                Kind::TurnFailed,
                ThreadStatus::Failed,
                json!({"message":"ACP turn failed"}),
            );
        }
    };
    let mut payload = json!({"final_text":result.final_text});
    let (kind, status, reason) = match result.stop_reason {
        AcpStopReason::Cancelled => (Kind::TurnCancelled, ThreadStatus::Cancelled, "cancelled"),
        AcpStopReason::Error { message } => {
            payload["message"] = json!(message);
            (Kind::TurnFailed, ThreadStatus::Failed, "error")
        }
        AcpStopReason::QuotaExhausted {
            reset_at_ms,
            reason,
        } => {
            payload["reset_at_ms"] = json!(reset_at_ms);
            payload["reason"] = json!(reason);
            (Kind::TurnFailed, ThreadStatus::Failed, "quota_exhausted")
        }
        AcpStopReason::MaxTokens => (Kind::TurnCompleted, ThreadStatus::Completed, "max_tokens"),
        AcpStopReason::EndTurn => (Kind::TurnCompleted, ThreadStatus::Completed, "end_turn"),
    };
    payload["stop_reason"] = json!(reason);
    (kind, status, payload)
}
