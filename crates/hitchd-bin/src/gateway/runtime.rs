use super::{
    GatewayState, ThreadEventHub,
    inbox::GatewayPermissionHandler,
    lody::{parse_adapter_slot_str, parse_permission_mode_str},
    now_ms, replay,
    rpc::{RpcResult, error, internal, invalid},
    tool_router::BotToolRouter,
    workspace::{self, Prompt},
};
use async_trait::async_trait;
use hitchd_acp::{
    AcpEndpoint, AcpError, AcpPermissionHandler, AcpSessionConfig,
    endpoint::{AcpPermissionResolution, AcpStopReason, AcpTurnEvent, AcpTurnResult, ModelPin},
    process_cage::OsSandboxPolicy,
    registry::NodeAgentRegistry,
    scheduling::{
        AcpCompactGuard, AcpReplayBudget, AcpTurnGuardState, CompactDecision,
        ToolResultSideChannel, settle_dangling_tool_calls, strip_dup_suffix,
    },
    tool_broker::{BotToolBroker, HITCH_TOOL_BROKER_TOKEN},
};
use hitchd_orchestrator::WorkerProfileRegistry;
use hitchd_protocol::{ThreadEventKind as Kind, *};
use hitchd_storage::StreamingRedactor;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use tokio::sync::{
    Mutex as AsyncMutex, OwnedMutexGuard, OwnedRwLockReadGuard, RwLock, mpsc, oneshot,
};
use uuid::Uuid;

#[async_trait]
pub trait EndpointSpawner: Send + Sync {
    /// External spawners own their process lifecycle and may defer model selection.
    fn native_acp(&self) -> bool {
        false
    }

    async fn spawn(
        &self,
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        handler: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError>;

    async fn spawn_builtin_bot(
        &self,
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        handler: Arc<dyn AcpPermissionHandler>,
        _tools: &BotToolBroker,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        self.spawn(registry, config, handler).await
    }
}

pub(super) fn attach_proxy(config: &mut AcpSessionConfig, tools: &BotToolBroker, name: &str) -> RpcResult<()> {
    if config.adapter != AdapterKind::BuiltinPi {
        config.mcp_servers.push(json!({
            "name":name,"command":std::env::current_exe().map_err(internal)?.to_str().ok_or_else(invalid)?,
            "args":["tool-proxy","--url",tools.url(),"--token-env",HITCH_TOOL_BROKER_TOKEN],
            "env":[{"name":HITCH_TOOL_BROKER_TOKEN,"value":tools.token()}]
        }));
    }
    Ok(())
}

pub(super) struct DefaultSpawner;

#[async_trait]
impl EndpointSpawner for DefaultSpawner {
    fn native_acp(&self) -> bool {
        true
    }

    async fn spawn(
        &self,
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        handler: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        hitchd_acp::spawn_endpoint(registry, config, handler).await
    }

    async fn spawn_builtin_bot(
        &self,
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        handler: Arc<dyn AcpPermissionHandler>,
        tools: &BotToolBroker,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        hitchd_acp::spawn_endpoint_with_tools(registry, config, handler, Some(tools)).await
    }
}

struct Active {
    id: TurnId,
    cancel: oneshot::Sender<()>,
    steering: Vec<String>,
}

pub(super) type Endpoint = Option<Box<dyn AcpEndpoint>>;

pub(super) struct WorkspaceOwner {
    thread: ThreadId,
    waiters: HashMap<ThreadId, Weak<GatewayState>>,
}

impl WorkspaceOwner {
    fn busy(&self) -> JsonRpcError {
        error(409, &format!("Workspace busy by thread {}", self.thread.0))
    }
}

fn roots_overlap(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

type Owners = Arc<Mutex<HashMap<PathBuf, WorkspaceOwner>>>;

#[derive(Default)]
pub(super) struct ActiveWorkspaces {
    owners: Owners,
    pub(super) standby: super::acp_pool::StandbyPool,
}

impl ActiveWorkspaces {
    pub(super) fn check_available(
        &self,
        root: &Path,
        releasing: Option<&ThreadId>,
    ) -> RpcResult<()> {
        let owners = self.owners.lock().unwrap();
        if let Some((_, owner)) = owners
            .iter()
            .find(|(path, owner)| Some(&owner.thread) != releasing && roots_overlap(root, path))
        {
            return Err(owner.busy());
        }
        Ok(())
    }
}

pub(super) struct WorkspaceGuard {
    owners: Option<Owners>,
    root: PathBuf,
}

impl WorkspaceGuard {
    fn release(&mut self) -> Option<WorkspaceOwner> {
        let owners = self.owners.take()?;
        Some(owners.lock().unwrap().remove(&self.root).unwrap())
    }
}

impl Drop for WorkspaceGuard {
    fn drop(&mut self) {
        self.release();
    }
}

impl Drop for WorkspaceOwner {
    fn drop(&mut self) {
        for (id, state) in self.waiters.drain() {
            if let Some(state) = state.upgrade() {
                state.schedule_queue_dispatch(id);
            }
        }
    }
}

#[derive(Default)]
pub(super) struct PromptOverrides {
    pub mind_access_mode: BotMindAccessMode,
    pub permission_mode: Option<PermissionMode>,
    pub turn_id: Option<TurnId>,
    pub frozen_config: Option<QueuedMessageConfig>,
    pub queue_id: Option<QueuedMessageId>,
    pub attachments: Vec<String>,
    pub is_continuation: bool,
}

#[derive(Clone)]
struct SpawnedConfig {
    directory: Option<String>,
    session_skills: Option<Arc<tempfile::TempDir>>,
    revision: u64,
    mind_access_mode: BotMindAccessMode,
    adapter: AdapterKind,
    mode: PermissionMode,
    pin: ModelPin,
    compact_guard: AcpCompactGuard,
    window_override: Option<usize>,
    last_used_tokens: usize,
    reports_context_usage: bool,
    replay: Option<AcpReplayBudget>,
}

impl SpawnedConfig {
    fn new(
        slot: &NodeAgentSlotConfig,
        config: &AcpSessionConfig,
        mark: String,
        revision: u64,
        mind_access_mode: BotMindAccessMode,
    ) -> Self {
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
            directory: None,
            session_skills: None,
            revision,
            mind_access_mode,
            adapter: config.adapter.clone(),
            mode: config.permission_mode,
            pin: ModelPin {
                model: config.model.clone(),
                effort: config.effort.clone(),
            },
            window_override,
            compact_guard: AcpCompactGuard::new(window, mark).with_advertised_commands(commands),
            last_used_tokens: 0,
            reports_context_usage: false,
            replay: Some(budget),
        }
    }
}

pub(super) struct Session {
    mode: Mutex<PermissionMode>,
    handler: Arc<GatewayPermissionHandler>,
    pub(super) endpoint: Arc<AsyncMutex<Endpoint>>,
    pub(super) turn_guard: Arc<AcpTurnGuardState>,
    pub(super) last_idle_since: Mutex<Option<Instant>>,
    thread_compaction_mark: Mutex<String>,
    spawned: Mutex<Option<SpawnedConfig>>,
    pub(super) tool_broker: Mutex<Option<(BotToolBroker, Option<Arc<BotToolRouter>>)>>,
    admission: Arc<RwLock<()>>,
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

    fn admit(&self) -> RpcResult<OwnedRwLockReadGuard<()>> {
        self.admission
            .clone()
            .try_read_owned()
            .map_err(|_| error(409, "Thread deletion in progress"))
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

pub(super) fn nonblank(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

pub(super) type LockedSession = (
    Arc<Session>,
    OwnedMutexGuard<Endpoint>,
    WorkspaceGuard,
    OwnedRwLockReadGuard<()>,
);

impl GatewayState {
    pub(super) fn create(
        &self,
        params: ThreadCreateParams,
        path: Option<PathBuf>,
        controller: Option<&NodeId>,
    ) -> RpcResult<ThreadSummary> {
        let thread = self.prepare_thread(params, path, controller)?;
        self.hub.storage.create_thread(&thread)
            .map_err(|err| self.diagnostic("Create thread", err))?;
        Ok(thread)
    }

    pub(super) fn prepare_thread(
        &self,
        params: ThreadCreateParams,
        path: Option<PathBuf>,
        controller: Option<&NodeId>,
    ) -> RpcResult<ThreadSummary> {
        if params.thread_kind == ThreadKind::BotHome || params.bot_id.is_some() {
            self.require_bots()?;
        }
        let mut project_id = params.project_id;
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
            if project_id
                .as_ref()
                .is_some_and(|id| id != &mount.project_id)
            {
                return Err(error(-32602, "mount_id does not belong to project_id"));
            }
            if controller.is_some() && mount.strategy_kind == WorkspaceStrategyKind::ReadOnly {
                return Err(error(403, "Read-only mount"));
            }
            project_id.get_or_insert(mount.project_id);
            Some(PathBuf::from(mount.local_path))
        } else {
            None
        };
        self.registry
            .ensure_enabled(&params.adapter)
            .map_err(disabled)?;
        let mut id = Uuid::new_v4().to_string();
        if let Some(peer) = controller {
            id = format!(
                "{}{}",
                super::mesh::chat::prefix(peer, &params.target_node_id),
                id
            );
        }
        let root = match path.or(mount_path) {
            Some(path) => {
                let root = path.canonicalize().map_err(|err| {
                    let diagnostic = self.diagnostic("Open workspace", err);
                    error(-32602, &diagnostic.message)
                })?;
                if !root.is_dir() {
                    return Err(error(-32602, "Workspace must be a directory"));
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
            project_id,
            mount_id: params.mount_id,
            issue_id: params.issue_id,
            bot_id: params.bot_id,
            adapter: params.adapter,
            permission_mode: params.permission_mode,
            workspace_path: Some(root.into_os_string().into_string().map_err(|_| invalid())?),
            last_seq: 0,
            status: ThreadStatus::Idle,
            created_at_ms: now,
            updated_at_ms: now,
        };
        Ok(thread)
    }

    fn session(&self, thread: &ThreadSummary) -> Arc<Session> {
        self.sessions
            .lock()
            .unwrap()
            .entry(thread.thread_id.clone())
            .or_insert_with(|| {
                Arc::new(Session {
                    mode: Mutex::new(thread.permission_mode),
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
                    tool_broker: Mutex::default(),
                    admission: Arc::default(),
                    active: Mutex::default(),
                })
            })
            .clone()
    }

    pub(super) fn thread(&self, id: &ThreadId) -> RpcResult<ThreadSummary> {
        super::events::require_public_thread(id)?;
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
        self.claim_or_wait(path, thread_id, None)
    }

    fn claim_or_wait(
        &self,
        path: &std::path::Path,
        thread_id: ThreadId,
        waiter: Option<Weak<GatewayState>>,
    ) -> RpcResult<WorkspaceGuard> {
        let root = path
            .canonicalize()
            .or_else(|_| std::path::absolute(path))
            .map_err(internal)?;
        let mut owners = self.workspaces.owners.lock().unwrap();
        if let Some((_, owner)) = owners
            .iter_mut()
            .find(|(path, _)| roots_overlap(&root, path))
        {
            // Register under the ownership lock so a concurrent drop cannot miss the waiter.
            if let Some(state) = waiter
                && owner.thread != thread_id
            {
                owner.waiters.insert(thread_id, state);
            }
            return Err(owner.busy());
        }
        owners.insert(
            root.clone(),
            WorkspaceOwner {
                thread: thread_id,
                waiters: HashMap::new(),
            },
        );
        Ok(WorkspaceGuard {
            owners: Some(self.workspaces.owners.clone()),
            root,
        })
    }

    pub(super) fn try_lock_session_and_workspace(
        self: &Arc<Self>,
        thread: &ThreadSummary,
        wake_queue: bool,
    ) -> RpcResult<LockedSession> {
        let session = self.session(thread);
        let admission = session.admit()?;
        if session.active.lock().unwrap().is_some() {
            return Err(error(409, "Thread busy"));
        }
        let root = workspace::root(thread)?;
        std::fs::create_dir_all(root).map_err(|err| self.diagnostic("Create workspace", err))?;
        let workspace = self.claim_or_wait(
            root,
            thread.thread_id.clone(),
            wake_queue.then(|| Arc::downgrade(self)),
        )?;
        let endpoint = session.try_lock()?;
        Ok((session, endpoint, workspace, admission))
    }

    #[allow(clippy::too_many_arguments)]
    async fn endpoint_with_config(
        self: &Arc<Self>,
        session: &Session,
        thread: &ThreadSummary,
        adapter_override: Option<AdapterKind>,
        mode_override: Option<PermissionMode>,
        model: Option<String>,
        effort: Option<String>,
        prelocked: Option<(OwnedMutexGuard<Endpoint>, WorkspaceGuard)>,
        mind_access: Option<BotMindAccessMode>,
    ) -> RpcResult<(OwnedMutexGuard<Endpoint>, WorkspaceGuard)> {
        if thread.thread_kind == ThreadKind::BotHome {
            self.require_bots()?;
        }
        let (mut endpoint, prelocked_workspace) = match prelocked {
            Some((endpoint, workspace)) => (endpoint, Some(workspace)),
            None => (session.try_lock()?, None),
        };
        if self.remote(&thread.origin_node_id) {
            return Err(error(409, "Remote command unavailable"));
        }
        let adapter = adapter_override.unwrap_or_else(|| thread.adapter.clone());
        let mode = mode_override.unwrap_or_else(|| *session.mode.lock().unwrap());
        let model = model.as_deref().and_then(nonblank);
        let effort = effort.as_deref().and_then(nonblank);

        let existing = session.spawned.lock().unwrap().clone();
        let same_adapter = existing.as_ref().filter(|prev| prev.adapter == adapter);
        // A live proxy retains the authority granted at session/new.
        let mind_access_mode = mind_access
            .or_else(|| existing.as_ref().map(|prev| prev.mind_access_mode))
            .unwrap_or_default();
        let compatible = same_adapter.filter(|prev| {
            prev.mode == mode
                && (thread.thread_kind != ThreadKind::BotHome
                    || prev.mind_access_mode == mind_access_mode)
        });
        let root = workspace::root(thread)?;
        let workspace = match prelocked_workspace {
            Some(ws) => ws,
            None => {
                std::fs::create_dir_all(root)
                    .map_err(|err| self.diagnostic("Create workspace", err))?;
                self.claim_workspace(thread)?
            }
        };
        self.redactor
            .load_workspace_env_files(root)
            .map_err(|err| self.diagnostic("Load workspace environment", err))?;
        let live_model = model
            .clone()
            .or_else(|| same_adapter.and_then(|prev| prev.pin.model.clone()));
        let live_effort = effort
            .clone()
            .or_else(|| same_adapter.and_then(|prev| prev.pin.effort.clone()));
        if let Some(prev) = compatible
            && session.decision() != CompactDecision::DropAndReplay
        {
            if prev.pin.model == live_model && prev.pin.effort == live_effort {
                return Ok((endpoint, workspace));
            }
            if let Some(id) = live_model.as_deref()
                && endpoint
                    .as_mut()
                    .unwrap()
                    .set_model(id, live_effort.as_deref())
                    .await
                    .is_ok()
            {
                let engine = endpoint.as_deref().unwrap();
                self.observe_model(engine, prev.revision);
                let applied = engine.model_pin().cloned().unwrap_or_else(|| ModelPin {
                    model: live_model.clone(),
                    effort: live_effort.clone(),
                });
                self.update_session_model(session, applied);
                if session.decision() != CompactDecision::DropAndReplay {
                    return Ok((endpoint, workspace));
                }
            }
        }
        let mut slot = self
            .registry
            .ensure_enabled(&adapter)
            .map_err(disabled)?
            .config;
        let pin = self
            .hub
            .storage
            .latest_model_change(&thread.thread_id, &adapter)
            .map_err(internal)?;
        let (model, effort) = if let Some(pin) = pin {
            // An explicit null resets to the engine default, even if the slot has an override.
            slot.default_model = None;
            slot.default_effort = None;
            (
                model.or_else(|| nonblank(&pin.model)),
                effort.or(pin.effort),
            )
        } else {
            (live_model, live_effort)
        };
        self.retire_endpoint(&thread.thread_id, session, &mut endpoint);
        let config = self.session_config(slot.clone(), root.to_owned(), mode, model, effort);
        self.spawn_session(
            thread,
            session,
            &mut endpoint,
            &slot,
            config,
            mind_access_mode,
        )
        .await?;
        Ok((endpoint, workspace))
    }

    async fn spawn_session(
        self: &Arc<Self>,
        thread: &ThreadSummary,
        session: &Session,
        endpoint: &mut Endpoint,
        slot: &NodeAgentSlotConfig,
        mut config: AcpSessionConfig,
        mind_access_mode: BotMindAccessMode,
    ) -> RpcResult<()> {
        let mark = session.thread_compaction_mark.lock().unwrap().clone();
        let mut spawned = SpawnedConfig::new(
            slot,
            &config,
            mark,
            self.registry.config().config_revision,
            mind_access_mode,
        );
        let broker = if config.adapter == AdapterKind::SystemPi {
            None
        } else if thread.thread_kind == ThreadKind::Direct && thread.bot_id.is_none()
            && !self.remote(&thread.origin_node_id) {
            Some((self.direct_broker(thread).await?, None))
        } else if self.bots_enabled {
            BotToolRouter::start(self, thread, mind_access_mode).await?.map(|(b, r)| (b, Some(r)))
        } else {
            None
        };
        if thread.thread_kind != ThreadKind::WorkerRun {
            let access = match &broker {
                Some((_, Some(_))) => Some(concat!(
                    "BotHome: mind_read, mind_write (authorized turns), msg_send, worker_dispatch, needs_you. ",
                    "Use capability_load(\"skills\") then hitch_action skills/skill_read. ",
                    "Also load ticket, room_goal or bot_consult as needed."
                ).to_owned()),
                Some((_, None)) => {
                    let bots = if self.bots_enabled {
                        " bot_list, bot_consult (read only), bot_ask (async), bot_offer (Inbox), room_list, room_messages, room_post, room_goal_get, room_goal_set, room_goal_clear."
                    } else {
                        ""
                    };
                    Some(format!(
                        "Direct: hosts_list, ticket_list/get/create/update/submit_review/review/link_run, worker_catalog, worker_spawn (async), worker_list, worker_inspect, worker_wait, worker_reply, worker_cancel, worker_release.{bots} Read via skill_read(name)."
                    ))
                }
                None if config.adapter == AdapterKind::SystemPi => {
                    let dir = hitchd_acp::skills::session(&self.home, Uuid::new_v4(), false)
                        .map_err(internal)?;
                    let msg = format!(
                        "SystemPi: read <name>/SKILL.md under {}. No Hitch tool broker.",
                        dir.path().display()
                    );
                    spawned.session_skills = Some(Arc::new(dir));
                    Some(msg)
                }
                None => None,
            };
            spawned.directory = access.map(|a| format!(
                "<hitch_skills>{a} Guides: hitch-orchestration, hitch-bots, hitch-rooms, hitch-tickets, hitch-cli. Use only granted tools.</hitch_skills>\n"
            ));
        }
        if let Some((tools, _)) = &broker {
            attach_proxy(&mut config, tools, "hitch")?;
        }
        *endpoint = Some(
            if !matches!(broker, Some((_, Some(_))))
                && let Some(standby) = self.take_standby(&config)?
            {
                Box::new(
                    standby
                        .with_session_tools(config.mcp_servers)
                        .open_session(session.handler.clone(), config.model, config.effort)
                        .await
                        .map_err(|err| self.diagnostic("ACP session handshake", err))?,
                ) as Box<dyn AcpEndpoint>
            } else {
                let handler = session.handler.clone();
                let engine = if let Some((tools, _)) = &broker
                    && config.adapter == AdapterKind::BuiltinPi
                {
                    self.spawner
                        .spawn_builtin_bot(&self.registry, config, handler, tools)
                        .await
                } else {
                    self.spawner.spawn(&self.registry, config, handler).await
                };
                engine.map_err(|err| {
                    self.diagnostic(
                        "ACP CLI startup or handshake (check installation and login)",
                        err,
                    )
                })?
            },
        );
        let engine = endpoint.as_deref().unwrap();
        if let Some(pin) = engine.model_pin() {
            spawned.pin.clone_from(pin);
        }
        self.observe_model(engine, spawned.revision);
        *session.tool_broker.lock().unwrap() = broker;
        *session.spawned.lock().unwrap() = Some(spawned);
        if !session.turn_guard.is_in_flight() {
            *session.last_idle_since.lock().unwrap() = Some(Instant::now());
        }
        Ok(())
    }

    fn update_session_model(&self, session: &Session, pin: ModelPin) {
        let mut spawned = session.spawned.lock().unwrap();
        let engine = spawned.as_mut().unwrap();
        engine.pin = pin;
        let context_window = replay::window(engine.window_override, engine.pin.model.as_deref());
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
        *session.tool_broker.lock().unwrap() = None;
        *endpoint = None;
        *session.spawned.lock().unwrap() = None;
        *session.last_idle_since.lock().unwrap() = None;
        self.release_bot_mind_for_thread(id);
    }

    pub(super) fn mark_compacted(&self, thread: &ThreadSummary) {
        *self.session(thread).thread_compaction_mark.lock().unwrap() = Uuid::new_v4().to_string();
    }

    pub(super) fn session_config(
        &self,
        slot: NodeAgentSlotConfig,
        root: PathBuf,
        mode: PermissionMode,
        model: Option<String>,
        effort: Option<String>,
    ) -> AcpSessionConfig {
        let os_sandbox = if mode != PermissionMode::FullAccess
            && self.registry.config().budget_and_safety.enable_os_sandbox
        {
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
            is_trusted_worktree: mode != PermissionMode::Ask,
            model,
            effort: effort.or_else(|| slot.default_effort.as_deref().and_then(nonblank)),
            extra_args: Vec::new(),
            os_sandbox,
            mcp_servers: Vec::new(),
        }
    }

    pub(super) fn lock_workspace(&self, thread: &ThreadSummary) -> RpcResult<LockedSession> {
        let session = self.session(thread);
        let admission = session.admit()?;
        let endpoint = session.try_lock()?;
        Ok((session, endpoint, self.claim_workspace(thread)?, admission))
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
        if thread.thread_kind == ThreadKind::BotHome {
            self.require_bots()?;
        }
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
        let explicit_home_turn = thread.thread_kind == ThreadKind::BotHome && overrides.turn_id.is_some();
        if let Some(explicit_turn_id) = overrides.turn_id {
            id = explicit_turn_id;
        }
        let mut target = thread.origin_node_id.clone();
        let mut adapter = thread.adapter.clone();
        let mut profile_id = None;
        let mut mode_override = None;
        if let Some(ref frozen) = overrides.frozen_config {
            if let Some(ref id) = frozen.profile_id
                && let Some(profile) = WorkerProfileRegistry::new(self.hub.storage.clone())
                    .get(id)
                    .map_err(super::orchestration::orchestration_error)?
            {
                profile_id = Some(id.0.clone());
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
        if thread.thread_kind == ThreadKind::BotHome
            && let Some(bot) = &thread.bot_id
        {
            if let Some(details) = self
                .hub
                .storage
                .bot_details(Some(bot))
                .map_err(internal)?
                .pop()
            {
                if details.default_adapter.as_ref() == Some(&adapter) {
                    model = model.or(details.default_model.filter(|s| !s.trim().is_empty()));
                    effort = effort.or(details.default_effort.filter(|s| !s.trim().is_empty()));
                }
            } else if self
                .hub
                .storage
                .get_bot_including_deleted(bot)
                .map_err(internal)?
                .is_some()
            {
                return Err(error(404, "Deleted bot"));
            }
        }
        let mut budget = hitchd_orchestrator::TurnBudget::new(max_turn_budget_usd)
            .map_err(super::orchestration::orchestration_error)?;
        let handoff = match &prompt {
            Prompt::Handoff(_, _, context) => context.clone(),
            _ => None,
        };
        let end_at_reply = matches!(
            thread.thread_kind,
            ThreadKind::BotHome | ThreadKind::WorkerRun
        );
        let remote = self.remote(&target);
        if !remote {
            self.check_quota(&adapter)?;
        }
        let (session, mut endpoint, workspace, _admission) = match prelocked {
            Some(locked) => locked,
            None => self.try_lock_session_and_workspace(&thread, false)?,
        };
        // A concurrent switch may have committed before we acquired the session.
        let current = self.thread(&thread_id)?;
        if current.adapter != thread.adapter || current.origin_node_id != thread.origin_node_id {
            return Err(error(409, "Thread busy"));
        }
        if let Some(mode) = overrides.permission_mode {
            self.hub
                .storage
                .update_thread_permission_mode(&thread_id, mode)
                .map_err(|err| self.diagnostic("Save thread permissions", err))?;
            *session.mode.lock().unwrap() = mode;
        }
        // The Home owns the endpoint and cancellation. The seat owns the transcript.
        let event_thread = self.hub.turn_thread(&thread, &id).map_err(internal)?;
        let room_turn = event_thread != thread_id;
        if room_turn && endpoint.is_some() {
            self.retire_endpoint(&thread_id, &session, &mut endpoint);
        }
        let mind_access_mode = overrides.mind_access_mode;
        let (mut endpoint, workspace) = if remote {
            (endpoint, workspace)
        } else {
            self.endpoint_with_config(
                &session,
                &thread,
                Some(adapter.clone()),
                mode_override,
                model.clone(),
                effort.clone(),
                Some((endpoint, workspace)),
                Some(mind_access_mode),
            )
            .await?
        };
        let effective_mode = mode_override.unwrap_or_else(|| *session.mode.lock().unwrap());
        let user_message = !matches!(prompt, Prompt::Handoff(..));
        let feedback = match &prompt {
            Prompt::WorkerFeedback(_, batch) => Some(batch.clone()),
            _ => None,
        };
        let append_user_message = user_message && feedback.is_none() && !matches!(prompt, Prompt::StoredBotDm(_));
        let resident = self.bots_enabled
            && user_message
            && thread.thread_kind == ThreadKind::BotHome
            && thread.bot_id.is_some();
        let state = self.clone();
        // Remote interactive launches open a new ACP session on every turn.
        let replay = if remote {
            let mut binary = None;
            if resident {
                let call = RpcCall::NodeSettingsGet(NodeTarget {
                    target_node_id: target.clone(),
                });
                let settings: NodeSettingsSnapshot = serde_json::from_value(
                    self.mesh.request(&target, JsonRpcId::Null, call).await?,
                )
                .map_err(internal)?;
                if settings.node_id != target {
                    return Err(invalid());
                }
                let mut slot = settings
                    .agent_configs
                    .into_iter()
                    .find(|slot| slot.adapter == adapter && slot.enabled)
                    .ok_or_else(|| disabled(&adapter))?;
                binary = slot.binary_path.take();
                let config = self.session_config(
                    slot,
                    workspace.root.clone(),
                    effective_mode,
                    model,
                    effort,
                );
                model = config.model;
                effort = config.effort;
            }
            let window = replay::window(None, model.as_deref());
            Some(replay::command_budget(&adapter, binary.as_deref(), window))
        } else {
            let spawned = session.spawned.lock().unwrap();
            let engine = spawned.as_ref().unwrap();
            if resident {
                model.clone_from(&engine.pin.model);
                effort.clone_from(&engine.pin.effort);
            }
            engine.replay
        };
        let binding = resident.then(|| (adapter.clone(), model.clone(), effort.clone()));
        let hot = !remote && replay.is_none();
        let replay = replay.filter(|_| user_message && !overrides.is_continuation);
        let history = event_thread.clone();
        let preparing_session = session.clone();
        let (mut endpoint, workspace, id, thread, prepared) =
            tokio::task::spawn_blocking(move || {
                let prepare = || {
                    let hub = &state.hub;
                    let (text, has_checkpoint) = prompt.prepare(&state, &thread, &history, &id)?;
                    if remote {
                        state
                            .redactor
                            .load_workspace_env_files(&workspace.root)
                            .map_err(|err| state.diagnostic("Load workspace environment", err))?;
                    }
                    // Starting ACP can register additional secrets from the Home environment.
                    if explicit_home_turn && let Some(name) = state.routine_name_for_turn(&id)? {
                        state.check_routine_input(&thread.adapter, &name, &text)?;
                    }
                    let prefix = match binding {
                        Some((adapter, model, effort)) => state.freeze_bot_mind_for_thread(
                            &thread,
                            &preparing_session,
                            profile_id.as_deref(),
                            &adapter,
                            effective_mode,
                            (model.as_deref(), effort.as_deref()),
                        )?,
                        None => String::new(),
                    };
                    let mind_bytes = prefix.len();
                    let outgoing = remote.then(|| state.redactor.redact_str(&text));
                    let input = outgoing.as_deref().unwrap_or(&text);
                    let wire_text = match replay {
                        Some(budget) => Some(replay::prompt(
                            &hub.storage,
                            &state.redactor,
                            &history,
                            super::groups::room_scope(&id),
                            budget,
                            &prefix,
                            input,
                        )?),
                        None if mind_bytes > 0 => Some(prefix + input),
                        None => outgoing,
                    };
                    let mut frozen = overrides.frozen_config.clone().unwrap_or_default();
                    frozen.permission_mode =
                        Some(super::lody::canonical_permission_mode(effective_mode).into());
                    let mut turn_started_payload = TurnStartedPayload {
                        has_checkpoint: Some(has_checkpoint),
                        queue_id: overrides.queue_id.clone(),
                        frozen_config: Some(frozen),
                        continuation: overrides.is_continuation.then_some(true),
                        ..Default::default()
                    };
                    if let Some(batch) = &feedback {
                        state.authorize_parent(&thread.thread_id)?;
                        state.check_quota(&thread.adapter)?;
                        turn_started_payload.source = Some(TurnSource::WorkerFeedback);
                        turn_started_payload.batch_id = Some(super::orchestration::direct::digest((&thread.thread_id, batch)));
                        turn_started_payload.watermarks = Some(batch.clone());
                        turn_started_payload.text = Some(text.clone());
                    }
                    hub.append(
                        &history,
                        &id,
                        Kind::TurnStarted,
                        &json!(turn_started_payload),
                    )
                    .map_err(|err| state.diagnostic("Record turn start", err))?;
                    if append_user_message {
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
                        hub.append(&history, &id, Kind::UserMessage, &user_payload)
                            .map_err(|err| state.diagnostic("Record user message", err))?;
                    }
                    if feedback.is_none() {
                        hub.storage
                            .update_thread_status(&history, ThreadStatus::Running, now_ms())
                            .map_err(|err| state.diagnostic("Start turn", err))?;
                    }
                    Ok::<_, JsonRpcError>((text, wire_text, mind_bytes))
                };
                let prepared = prepare().inspect_err(|_| {
                    // Release the frozen mind before another prompt can acquire this endpoint.
                    if resident {
                        state.retire_endpoint(&thread.thread_id, &preparing_session, &mut endpoint);
                    }
                });
                (endpoint, workspace, id, thread, prepared)
            })
            .await
            .map_err(internal)?;
        let (text, wire_text, mind_bytes) = prepared?;
        let compact_command = matches!(text.trim(), "/compact" | "/compress");
        let hub = self.hub.clone();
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
            let mut events = TurnEvents::new(EventSink::Thread {
                hub: hub.clone(),
                thread: event_thread.clone(),
                turn: turn.clone(),
            });
            let result = async {
                let mut remaining = fallbacks.into_iter();
                loop {
                    let result = if state.remote(&target) {
                        let launch = super::orchestration::Launch {
                            stream: true,
                            permission_mode: Some(effective_mode),
                            adapter: adapter.clone(),
                            model: model.clone(),
                            effort: effort.clone(),
                            max_turn_budget_usd,
                            end_at_reply,
                            handoff: handoff.clone(),
                            text: text.clone(),
                        };
                        state.remote_turn(&target,launch,None,Some((&mut events, &mut rx))).await?.0
                    } else {
                        let replay = session.spawned.lock().unwrap().as_mut().unwrap().replay.take();
                        let handoff_text = handoff.as_deref().zip(replay)
                            .map(|(context, budget)| replay::handoff(context, budget));
                        if let CompactDecision::SendSlashCommand(cmd) = session.decision() {
                            session.turn_guard.set_end_at_reply(false);
                            let compact = drive_inner(&mut endpoint, &cmd, &mut rx, &session.turn_guard, (&state, &workspace.root), Some(&mut events), |event| {
                                state.charge(&adapter, &event, &mut budget)?;
                                match event {
                                    AcpTurnEvent::AssistantDelta { .. } | AcpTurnEvent::ThoughtDelta { .. } => Ok(None),
                                    _ => record(&session, event),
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
                        let input = handoff_text.as_deref().unwrap_or(&text);
                        let directory = if compact_command {
                            None
                        } else {
                            session.spawned.lock().unwrap().as_mut().unwrap().directory.take()
                        };
                        let wire = directory.map(|directory| {
                            use hitchd_orchestrator::bot_mind::{DEFAULT_L0_MAX_BYTES, DEFAULT_L1_MAX_BYTES};
                            const CLOSE: &str = "</bot_mind>\n";
                            if handoff_text.is_some() || mind_bytes == 0 {
                                return directory + input;
                            }
                            let (prefix, rest) = input.split_at(mind_bytes);
                            let mind = prefix.strip_suffix(CLOSE).expect("frozen mind envelope");
                            let limit = (DEFAULT_L0_MAX_BYTES + DEFAULT_L1_MAX_BYTES)
                                .saturating_sub(directory.len() + CLOSE.len());
                            let mind = super::collaboration::clip(mind, limit);
                            format!("{mind}{CLOSE}{directory}{rest}")
                        });
                        let result = drive_inner(&mut endpoint, wire.as_deref().unwrap_or(input), &mut rx, &session.turn_guard, (&state, &workspace.root), Some(&mut events), |event| {
                            state.charge(&adapter, &event, &mut budget)?;
                            record(&session, event)
                        }).await?;
                        state.cooldown(&adapter, &result.stop_reason)?;
                        result
                    };
                    if !matches!(result.stop_reason, AcpStopReason::QuotaExhausted { .. }) || remaining.len() == 0 {
                        return Ok(result);
                    }
                    let partial_reply = state.remote(&target) && events.batch.kind == Some(Kind::AssistantDelta);
                    state.retire_endpoint(&thread_id, &session, &mut endpoint);
                    events.flush().await?;
                    let catalog = state.orchestrator().worker_catalog(&Default::default()).await.map_err(internal)?;
                    let Some(next) = remaining.find(|candidate| catalog.iter().any(|entry|
                        entry.available && entry.node_id == candidate.node_id && entry.adapter == candidate.adapter
                    )) else {
                        return Ok(result);
                    };
                    // The timeline hides ModelChanged and joins adjacent assistant chunks.
                    if partial_reply {
                        hub.append(&event_thread, &turn, Kind::ThoughtDelta, &json!({
                            "text": "429 · Retrying with fallback"
                        })).map_err(internal)?;
                    }
                    session.turn_guard.mark_prompt_start();
                    target = next.node_id;
                    adapter = next.adapter;
                    model = next.model;
                    effort = next.effort;
                    if !state.remote(&target) {
                        let slot = state.registry.ensure_enabled(&adapter).map_err(disabled)?.config;
                        state.check_quota(&adapter)?;
                        let config = state.session_config(slot.clone(), workspace.root.clone(), effective_mode, model.clone(), effort.clone());
                        state.spawn_session(&thread, &session, &mut endpoint, &slot, config, mind_access_mode).await?;
                    }
                    hub.storage.update_thread_target(&thread_id, &target, &adapter).map_err(internal)?;
                    hub.append(&event_thread, &turn, Kind::ModelChanged, &json!({
                        "thread_id": thread_id, "origin_node_id":target, "adapter":adapter, "model":model, "effort":effort
                    })).map_err(internal)?;
                }
            }.await;
            let mut result = events.flush().await.and(result);
            *session.handler.turn.lock().unwrap() = None;
            let active = session.active.lock().unwrap().take();
            // AcpEndpoint::prompt borrows the engine exclusively. Apply accepted steering
            // at the first command boundary, without dropping a live prompt.
            if let (Some(active), Some(engine)) = (active, endpoint.as_mut()) {
                for text in active.steering {
                    if let Err(e) = engine.steer(&text).await {
                        result = Err(state.turn_diagnostic(&workspace.root, "ACP steer", e));
                        break;
                    }
                }
            }
            let completed = matches!(&result, Ok(r) if matches!(
                r.stop_reason, AcpStopReason::EndTurn | AcpStopReason::MaxTokens
            ));
            let mut retiring = events.timed_out_endpoint.take();
            if room_turn
                || result.is_err()
                || endpoint.is_none()
                || ((!hot || mind_bytes > 0) && !completed)
                || matches!(&result, Ok(r) if matches!(r.stop_reason, AcpStopReason::QuotaExhausted { .. }))
            {
                if endpoint.is_some() {
                    retiring = endpoint.take();
                }
                state.retire_endpoint(&thread_id, &session, &mut endpoint);
            }
            *session.last_idle_since.lock().unwrap() = Some(Instant::now());
            let outcome = terminal(&state, result);
            let prewarm = hot
                && completed
                && endpoint.is_some()
                && !state.remote(&target)
                && !matches!(*session.tool_broker.lock().unwrap(), Some((_, Some(_))));
            if prewarm {
                state.prewarm_stdio(&adapter, workspace::root(&thread).unwrap(), effective_mode);
            }
            let persisted = tokio::task::spawn_blocking(move || {
                let mut workspace = workspace;
                let mut waiters = None;
                hub.finish(&event_thread, &turn, outcome, now_ms(), || {
                    // Handoff waits on the endpoint. Free the root first, then wake queued
                    // work only after the terminal broadcast and publication lock release.
                    waiters = workspace.release();
                    drop(workspace);
                    // A waiting delete must observe shutdown errors even after ACP cancellation timed out.
                    if session.admission.try_read().is_err() && retiring.is_some() {
                        *endpoint = retiring.take();
                    }
                    drop(retiring);
                    session.turn_guard.mark_prompt_settled();
                    drop(endpoint);
                })
            })
            .await;
            if !matches!(persisted, Ok(Ok(()))) {
                eprintln!("hitchd: failed to persist terminal event or thread status");
                return;
            }
            if completed {
                state.schedule_queue_dispatch(thread_id);
            }
            state.dispatch.notify.notify_one();
        });
        Ok(id)
    }

    fn turn_diagnostic(&self, root: &Path, context: &str, cause: AcpError) -> JsonRpcError {
        // The first diagnostic reaches stderr before terminal event persistence.
        match self.redactor.load_workspace_env_files(root) {
            Ok(()) => self.diagnostic(context, cause),
            Err(err) => internal(err),
        }
    }

    pub(super) async fn steer(self: &Arc<Self>, params: ThreadMessageParams) -> RpcResult<()> {
        let thread = self.writable_thread(&params.thread_id)?;
        self.local(&thread.origin_node_id)?;
        let session = self.session(&thread);
        let _admission = session.admit()?;
        self.thread(&params.thread_id)?;
        let _ = self.cancel_pending_continuations(&params.thread_id, "user_steer");
        if let Some(active) = session.active.lock().unwrap().as_mut() {
            if active.steering.len() >= 16 {
                return Err(error(409, "Steering queue full"));
            }
            active.steering.push(params.text);
            return Ok(());
        }
        self.check_quota(&thread.adapter)?;
        let (mut endpoint, workspace) = self
            .endpoint_with_config(&session, &thread, None, None, None, None, None, None)
            .await?;
        endpoint
            .as_mut()
            .unwrap()
            .steer(&params.text)
            .await
            .map_err(|err| self.turn_diagnostic(&workspace.root, "ACP steer", err))
    }

    pub(super) async fn set_model(
        self: &Arc<Self>,
        mut params: ThreadSetModelParams,
    ) -> RpcResult<ThreadSummary> {
        let mut slot = self
            .registry
            .ensure_enabled(&params.adapter)
            .map_err(disabled)?
            .config;
        let session = self.session(&self.writable_thread(&params.thread_id)?);
        let _admission = session.admit()?;
        let mut endpoint = session.try_lock()?;
        if session.active.lock().unwrap().is_some() {
            return Err(error(409, "Thread busy"));
        }
        let thread = self.thread(&params.thread_id)?;
        if thread.thread_kind == ThreadKind::BotHome {
            self.require_bots()?;
        }
        if self.remote(&thread.origin_node_id) {
            return Err(error(409, "Remote command unavailable"));
        }
        let switching = thread.adapter != params.adapter;
        let mut model = nonblank(&params.model);
        params.effort = params.effort.as_deref().and_then(nonblank);
        let bare_pi = matches!(
            params.adapter,
            AdapterKind::BuiltinPi | AdapterKind::SystemPi
        ) && model.as_ref().is_some_and(|m| !m.contains('/'));
        if !switching && (model.is_none() || bare_pi) {
            let mut current = session
                .spawned
                .lock()
                .unwrap()
                .as_ref()
                .filter(|s| s.adapter == params.adapter)
                .and_then(|s| s.pin.model.clone());
            if current.is_none() {
                if let Some(pin) = self
                    .hub
                    .storage
                    .latest_model_change(&params.thread_id, &params.adapter)
                    .map_err(internal)?
                {
                    current = nonblank(&pin.model);
                    slot.default_model = None;
                } else if model.is_none() && params.effort.is_none() {
                    return Ok(thread);
                }
            }
            if bare_pi {
                if let Some((provider, _)) = current.as_deref().and_then(|m| m.split_once('/')) {
                    slot.default_provider = Some(provider.into());
                }
            } else {
                model = current;
            }
        }
        self.check_quota(&params.adapter)?;
        if !switching || model.is_some() {
            slot.default_effort = None;
        }
        let root = workspace::root(&thread)?;
        let mode = *session.mode.lock().unwrap();
        let config = self.session_config(slot.clone(), root.to_owned(), mode, model, params.effort);
        params.model = config.model.clone().unwrap_or_default();
        params.effort = config.effort.clone();

        if switching
            || endpoint
                .as_ref()
                .is_some_and(|e| e.adapter() != &params.adapter)
        {
            let previous = endpoint.take();
            self.retire_endpoint(&thread.thread_id, &session, &mut endpoint);
            self.workspaces.standby.discard(&thread.adapter, root);
            if let Some(engine) = previous {
                // Drop still closes the managed tree if a bridge stalls during shutdown.
                if let Ok(Err(err)) =
                    tokio::time::timeout(Duration::from_millis(300), engine.shutdown()).await
                {
                    return Err(self.turn_diagnostic(root, "ACP shutdown", err));
                }
            }
        } else if endpoint.is_some() || (thread.last_seq == 0 && !params.model.is_empty()) {
            // New threads validate the initial selection immediately and surface CLI errors.
            std::fs::create_dir_all(root)
                .map_err(|err| self.diagnostic("Create workspace", err))?;
            let _workspace = self.claim_workspace(&thread)?;
            self.redactor
                .load_workspace_env_files(root)
                .map_err(|err| self.diagnostic("Load workspace environment", err))?;
            let cold = endpoint.is_none();
            if cold {
                self.spawn_session(
                    &thread,
                    &session,
                    &mut endpoint,
                    &slot,
                    config,
                    Default::default(),
                )
                .await?;
            }
            if !cold || !self.spawner.native_acp() {
                if let Err(err) = endpoint
                    .as_mut()
                    .unwrap()
                    .set_model(&params.model, params.effort.as_deref())
                    .await
                {
                    // The model may already have changed before a rejected effort.
                    self.retire_endpoint(&thread.thread_id, &session, &mut endpoint);
                    return Err(self.turn_diagnostic(root, "ACP set_model", err));
                }
            }
            if !cold {
                let revision = session.spawned.lock().unwrap().as_ref().unwrap().revision;
                self.observe_model(endpoint.as_deref().unwrap(), revision);
            }
            let applied = endpoint
                .as_deref()
                .unwrap()
                .model_pin()
                .cloned()
                .unwrap_or_else(|| ModelPin {
                    model: nonblank(&params.model),
                    effort: params.effort.clone(),
                });
            params.model = applied.model.clone().unwrap_or_default();
            params.effort.clone_from(&applied.effort);
            self.update_session_model(&session, applied);
        }
        self.release_bot_mind_for_thread(&thread.thread_id);
        let turn = TurnId(Uuid::new_v4().to_string());
        if let Err(err) = self.hub.commit(&thread.thread_id, || {
            self.hub
                .storage
                .append_model_change(&params, &thread.origin_node_id, &turn, now_ms())
                .map(Some)
        }) {
            self.retire_endpoint(&thread.thread_id, &session, &mut endpoint);
            return Err(self.diagnostic("Record model change", err));
        }
        self.thread(&thread.thread_id)
    }

    fn writable_thread(&self, id: &ThreadId) -> RpcResult<ThreadSummary> {
        let thread = self.thread(id)?;
        if thread.thread_kind == ThreadKind::WorkerRun {
            return Err(error(403, "Worker threads are read-only"));
        }
        Ok(thread)
    }

    pub(super) fn admit_thread(&self, id: &ThreadId) -> RpcResult<OwnedRwLockReadGuard<()>> {
        self.session(&self.writable_thread(id)?).admit()
    }

    pub(super) async fn stop_bot_home(
        &self,
        thread: &ThreadSummary,
    ) -> RpcResult<tokio::sync::OwnedRwLockWriteGuard<()>> {
        let session = self.session(thread);
        let admission = session
            .admission
            .clone()
            .try_write_owned()
            .map_err(|_| error(409, "BotHome busy"))?;
        self.cancel_pending_continuations(&thread.thread_id, "thread_deleted")?;
        self.release_for_handoff(thread, self.active_turn(thread))
            .await?;
        self.release_idle_endpoint(&thread.thread_id);
        Ok(admission)
    }

    pub(super) async fn delete_thread(
        &self,
        params: ThreadDeleteParams,
        controller: Option<&NodeId>,
    ) -> RpcResult<ThreadDeleteResult> {
        let id = params.thread_id;
        let force = params.force.unwrap_or(false);
        let thread = self.writable_thread(&id)?;
        // A handoff or quota fallback can change the executor without moving the local history.
        if controller.is_some() {
            self.local(&thread.origin_node_id)?;
        }
        if let Some(node) = &params.target_node_id
            && node != &thread.origin_node_id
        {
            self.local(node)?;
        }
        let protected = |e| match e {
            hitchd_storage::StorageError::ProtectedThread => {
                error(403, "Protected thread or revoked deletion authority")
            }
            hitchd_storage::StorageError::PendingApproval => error(
                409,
                "Pending approval. Confirm stop and deletion with force=true",
            ),
            other => internal(other),
        };
        let session = self.session(&thread);
        // Preparation holds a read guard through active-turn registration, never through execution.
        let _deleting = session
            .admission
            .try_write()
            .map_err(|_| error(409, "Thread busy"))?;
        if !self
            .hub
            .storage
            .check_thread_deletion(&id, force)
            .map_err(protected)?
        {
            return Err(error(404, "Unknown thread"));
        }
        let busy = || {
            error(
                409,
                "Thread busy. Confirm stop and deletion with force=true",
            )
        };
        let mut cancelled_turn = false;
        let mut endpoint = if force {
            self.cancel_pending_continuations(&id, "thread_deleted")?;
            if let Some(turn) = session.active.lock().unwrap().take() {
                cancelled_turn = true;
                session.turn_guard.mark_cancel_requested();
                let _ = turn.cancel.send(());
            }
            tokio::time::timeout(Duration::from_secs(5), session.endpoint.lock())
                .await
                .map_err(|_| error(408, "Timed out waiting for turn completion"))?
        } else {
            if self
                .inbox
                .updates
                .borrow()
                .iter()
                .any(|p| p.thread_id == id)
            {
                return Err(busy());
            }
            session.endpoint.try_lock().map_err(|_| busy())?
        };
        // A restart can leave a busy status beyond the continuation recovery window.
        if session.turn_guard.is_in_flight()
            || session.active.lock().unwrap().is_some()
            || ((!force || cancelled_turn)
                && matches!(
                    self.thread(&id)?.status,
                    ThreadStatus::Running | ThreadStatus::AwaitingPermission
                ))
        {
            return Err(error(409, "Turn completion not confirmed"));
        }
        self.inbox.withdraw(&id);
        let previous = endpoint.take();
        self.retire_endpoint(&id, &session, &mut endpoint);
        if let Some(root) = thread.workspace_path.as_deref() {
            self.workspaces
                .standby
                .discard(&thread.adapter, Path::new(root));
        }
        if let Some(engine) = previous {
            tokio::time::timeout(Duration::from_secs(5), engine.shutdown())
                .await
                .map_err(|_| error(408, "Timed out stopping thread process"))?
                .map_err(|_| error(500, "Thread process shutdown failed"))?;
        }
        if let Some(peer) = controller {
            let scope = super::mesh::chat::prefix(peer, self.mesh.identity.node_id());
            self.authorize_chat(&id, &scope, true)?;
        }
        let deleted = self
            .hub
            .storage
            .delete_thread(&id, force, controller)
            .map_err(protected)?;
        self.sessions.lock().unwrap().remove(&id);
        if deleted {
            self.thread_deleted(self.mesh.identity.node_id(), &id);
            if controller.is_none() {
                self.publish_chat_deletion(&id);
            }
        }
        Ok(ThreadDeleteResult {
            thread_id: id,
            deleted,
        })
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
        let session = self.session(source);
        session.active.lock().unwrap().is_some() || session.endpoint.try_lock().is_err()
    }

    pub(super) fn active_turn(&self, source: &ThreadSummary) -> Option<TurnId> {
        self.session(source)
            .active
            .lock()
            .unwrap()
            .as_ref()
            .map(|turn| turn.id.clone())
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
        let session = self.session(source);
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

#[derive(Default)]
struct DeltaBatch {
    kind: Option<Kind>,
    text: String,
    stream: StreamingRedactor,
    emitted: bool,
    deadline: Option<tokio::time::Instant>,
}

pub(super) enum EventSink {
    Thread {
        hub: Arc<ThreadEventHub>,
        thread: ThreadId,
        turn: TurnId,
    },
    Mesh(super::orchestration::MeshStream),
}

pub(super) struct TurnEvents {
    pub(super) sink: EventSink,
    batch: DeltaBatch,
    timed_out_endpoint: Endpoint,
}

impl TurnEvents {
    pub(super) fn new(sink: EventSink) -> Self {
        Self {
            sink,
            batch: DeltaBatch::default(),
            timed_out_endpoint: None,
        }
    }

    async fn commit(&mut self, finish: bool) -> RpcResult<()> {
        let mut batch = std::mem::take(&mut self.batch);
        let Some(kind) = batch.kind else {
            return Ok(());
        };
        if batch.text.is_empty() && (!finish || !batch.stream.has_pending()) {
            if !finish {
                self.batch = batch;
            }
            return Ok(());
        }
        let emitted = match &mut self.sink {
            EventSink::Thread { hub, thread, turn } => {
                let hub = hub.clone();
                let thread = thread.clone();
                let turn = turn.clone();
                let (updated, emitted) = tokio::task::spawn_blocking(move || {
                    let event = hub
                        .commit(&thread, || {
                            hub.storage.append_stream_delta(
                                &thread,
                                &turn,
                                kind,
                                &mut batch.stream,
                                &batch.text,
                                finish,
                                now_ms(),
                            )
                        })
                        .map_err(internal)?;
                    Ok::<_, JsonRpcError>((batch, event.is_some()))
                })
                .await
                .map_err(internal)??;
                batch = updated;
                emitted
            }
            EventSink::Mesh(mesh) => {
                mesh.send(kind, &mut batch.stream, &batch.text, finish)
                    .await?
            }
        };
        if !finish {
            batch.emitted |= emitted;
            batch.text.clear();
            batch.deadline = None;
            self.batch = batch;
        }
        Ok(())
    }

    pub(super) async fn flush(&mut self) -> RpcResult<()> {
        self.commit(true).await
    }

    // Mesh already batches on the target's clock. Persist each frame without another 20ms wait.
    pub(super) async fn remote_delta(&mut self, kind: Kind, text: &str) -> RpcResult<()> {
        self.delta(kind, text).await?;
        self.commit(false).await
    }

    async fn delta(&mut self, kind: Kind, mut chunk: &str) -> RpcResult<()> {
        const LIMIT: usize = 2048;
        if self.batch.kind != Some(kind) {
            self.flush().await?;
            self.batch.kind = Some(kind);
        }
        while !chunk.is_empty() {
            let mut end = chunk.len().min(LIMIT - self.batch.text.len());
            while !chunk.is_char_boundary(end) {
                end -= 1;
            }
            self.batch.text.push_str(&chunk[..end]);
            chunk = &chunk[end..];
            if !self.batch.emitted || self.batch.text.len() == LIMIT || !chunk.is_empty() {
                self.commit(false).await?;
            } else if self.batch.deadline.is_none() {
                self.batch.deadline = Some(tokio::time::Instant::now() + Duration::from_millis(20));
            }
        }
        Ok(())
    }

    async fn persist(&mut self, event: AcpTurnEvent) -> RpcResult<()> {
        match event {
            AcpTurnEvent::AssistantDelta { text } => {
                return self.delta(Kind::AssistantDelta, &text).await;
            }
            AcpTurnEvent::ThoughtDelta { text } => {
                return self.delta(Kind::ThoughtDelta, &text).await;
            }
            _ => {}
        }
        // Non-text ACP updates can bisect a credential. They never end a Mesh segment.
        let (hub, thread, turn) = match &mut self.sink {
            EventSink::Thread { hub, thread, turn } => (hub.clone(), thread.clone(), turn.clone()),
            EventSink::Mesh(mesh) => {
                if let AcpTurnEvent::ApiUsage {
                    provisional: false,
                    input_tokens,
                    output_tokens,
                    ..
                } = event
                {
                    mesh.input_tokens = mesh.input_tokens.saturating_add(input_tokens);
                    mesh.output_tokens = mesh.output_tokens.saturating_add(output_tokens);
                }
                return Ok(());
            }
        };
        match event {
            // An interleaved permission or stderr notification can bisect a credential.
            AcpTurnEvent::PermissionRequested { .. }
            | AcpTurnEvent::PermissionResolved { .. }
            | AcpTurnEvent::StderrLine { .. } => {
                self.commit(false).await?;
                self.batch.emitted = false;
            }
            AcpTurnEvent::TurnFinished { .. } => return self.flush().await,
            _ => self.flush().await?,
        }
        tokio::task::spawn_blocking(move || persist_event(&hub, &thread, &turn, event))
            .await
            .map_err(internal)?
    }
}

pub(super) async fn drive_inner(
    endpoint: &mut Endpoint,
    text: &str,
    cancel: &mut oneshot::Receiver<()>,
    guard: &AcpTurnGuardState,
    workspace: (&GatewayState, &Path),
    mut events: Option<&mut TurnEvents>,
    mut observe: impl FnMut(AcpTurnEvent) -> RpcResult<Option<AcpTurnEvent>>,
) -> RpcResult<AcpTurnResult> {
    let mut side_channel = ToolResultSideChannel::new();
    let mut pending = Vec::<String>::new();
    let result = drive_prompt(
        endpoint,
        text,
        cancel,
        guard,
        workspace,
        &mut events,
        |mut event| {
            match &mut event {
                AcpTurnEvent::ToolCallStarted { call_id, .. } => {
                    guard.clear_reply_note();
                    side_channel.delete_stale(call_id);
                    let id = call_id.clone();
                    pending.push(id);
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
            Ok((observe(event)?, pending.is_empty()))
        },
    )
    .await;
    if !pending.is_empty() {
        for tool in settle_dangling_tool_calls(&pending, &mut side_channel) {
            if let Some(event) = observe(AcpTurnEvent::ToolCallCompleted {
                call_id: tool.tool_call_id,
                output: tool.output,
                is_error: tool.is_error,
            })? {
                events.as_mut().unwrap().persist(event).await?;
            }
        }
    }
    if matches!(&result, Ok(turn) if matches!(
        turn.stop_reason, AcpStopReason::Error { .. } | AcpStopReason::QuotaExhausted { .. }
    )) {
        let (state, root) = workspace;
        state
            .redactor
            .load_workspace_env_files(root)
            .map_err(internal)?;
    }
    result
}

async fn drive_prompt(
    endpoint: &mut Endpoint,
    text: &str,
    cancel: &mut oneshot::Receiver<()>,
    guard: &AcpTurnGuardState,
    (state, root): (&GatewayState, &Path),
    events: &mut Option<&mut TurnEvents>,
    mut observe: impl FnMut(AcpTurnEvent) -> RpcResult<(Option<AcpTurnEvent>, bool)>,
) -> RpcResult<AcpTurnResult> {
    let engine = endpoint.as_mut().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut receive =
        async |event: AcpTurnEvent, reply_signal: bool, events: &mut Option<&mut TurnEvents>| {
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
            let (event, tools_idle) = observe(event)?;
            if let Some(event) = event {
                events.as_mut().unwrap().persist(event).await?;
            }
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
            let batch_deadline = events.as_ref().and_then(|e| e.batch.deadline);
            let deadline = guard.reply_noted_at().map(|at| at + state.reply_end_grace);
            tokio::select! {
                biased;
                _ = &mut *cancel => {
                    guard.mark_cancel_requested();
                    break None;
                }
                _ = async { tokio::time::sleep_until(batch_deadline.unwrap()).await }, if batch_deadline.is_some() => {
                    events.as_mut().unwrap().commit(false).await?;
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
                    if let Some(stop) = receive(event, reply_signal, events).await? {break Some(Ok(stop))}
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
                    receive(estimate, false, events).await?;
                }
            }
            result
        }
        None => {
            if let Some(events) = events {
                events.commit(false).await?;
            }
            let deadline = guard.cancel_requested_at().unwrap() + Duration::from_secs(3);
            let cancelled = match tokio::time::timeout_at(deadline.into(), engine.cancel()).await {
                Ok(result) => result,
                Err(_) => {
                    if let Some(events) = events
                        && matches!(events.sink, EventSink::Thread { .. })
                    {
                        events.timed_out_endpoint = endpoint.take();
                    } else {
                        *endpoint = None;
                    }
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
        match receive(event, false, events).await {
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
        result => result.map_err(|err| state.turn_diagnostic(root, "ACP turn", err)),
    }
}

fn record(session: &Session, event: AcpTurnEvent) -> RpcResult<Option<AcpTurnEvent>> {
    match event {
        AcpTurnEvent::AvailableCommands { commands } => {
            let mut spawned = session.spawned.lock().unwrap();
            spawned
                .as_mut()
                .unwrap()
                .compact_guard
                .set_advertised_commands(commands);
            Ok(None)
        }
        AcpTurnEvent::ContextUsage { used_tokens, .. } => {
            if let Some(used) = used_tokens {
                let mut spawned = session.spawned.lock().unwrap();
                let engine = spawned.as_mut().unwrap();
                engine.reports_context_usage = true;
                engine.last_used_tokens = used;
            }
            Ok(None)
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
            Ok(None)
        }
        _ => Ok(Some(event)),
    }
}

fn persist_event(
    hub: &ThreadEventHub,
    thread: &ThreadId,
    turn: &TurnId,
    event: AcpTurnEvent,
) -> RpcResult<()> {
    let (kind, payload) = match event {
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
        _ => unreachable!("non-persistent events handled before blocking"),
    };
    hub.append(thread, turn, kind, &payload).map_err(internal)?;
    let status = match kind {
        Kind::PermissionRequested => ThreadStatus::AwaitingPermission,
        Kind::PermissionResolved => ThreadStatus::Running,
        _ => return Ok(()),
    };
    hub.storage
        .update_thread_status(thread, status, now_ms())
        .map_err(internal)
}

pub(super) fn terminal(
    state: &GatewayState,
    result: RpcResult<AcpTurnResult>,
) -> (Kind, ThreadStatus, Value) {
    let result = match result {
        Ok(result) => result,
        Err(err) if err.code == 429 => AcpTurnResult {
            stop_reason: AcpStopReason::Error {
                message: err.message,
            },
            final_text: String::new(),
        },
        Err(err) => {
            return (
                Kind::TurnFailed,
                ThreadStatus::Failed,
                json!({"message":state.redactor.redact_diagnostic(&err.message)}),
            );
        }
    };
    let mut payload = json!({"final_text":result.final_text});
    let (kind, status, reason) = match result.stop_reason {
        AcpStopReason::Cancelled => (Kind::TurnCancelled, ThreadStatus::Cancelled, "cancelled"),
        AcpStopReason::Error { message } => {
            payload["message"] = json!(state.diagnostic("ACP turn", message).message);
            (Kind::TurnFailed, ThreadStatus::Failed, "error")
        }
        AcpStopReason::QuotaExhausted {
            reset_at_ms,
            reason,
        } => {
            payload["reset_at_ms"] = json!(reset_at_ms);
            payload["reason"] = json!(state.redactor.redact_diagnostic(&reason));
            (Kind::TurnFailed, ThreadStatus::Failed, "quota_exhausted")
        }
        AcpStopReason::MaxTokens => (Kind::TurnCompleted, ThreadStatus::Completed, "max_tokens"),
        AcpStopReason::EndTurn => (Kind::TurnCompleted, ThreadStatus::Completed, "end_turn"),
    };
    payload["stop_reason"] = json!(reason);
    (kind, status, payload)
}

#[tokio::test(start_paused = true)]
async fn thread_delete_and_rollback_exclude_each_other_with_an_idle_endpoint() {
    use hitchd_acp::config::{HitchHomePaths, NodeLocalConfig};
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.save_atomic(&home).unwrap();
    let state = GatewayState::open(home).unwrap();
    let params = serde_json::from_value(json!({
        "target_node_id":config.node_id,"adapter":{"slot":"codex"},
        "thread_kind":"direct","permission_mode":"ask"
    }))
    .unwrap();
    let thread = state.create(params, Some(dir.path().into()), None).unwrap();
    let delete = ThreadDeleteParams {
        thread_id: thread.thread_id.clone(),
        target_node_id: None,
        force: Some(true),
    };
    let rollback = state.lock_workspace(&thread).unwrap();
    let denied = state.delete_thread(delete.clone(), None).await.unwrap_err();
    assert_eq!(denied.code, 409);
    drop(rollback);

    let session = state.session(&thread);
    let deleting = session.admission.write().await;
    assert!(
        state
            .lock_workspace(&thread)
            .is_err_and(|err| err.code == 409)
    );
    drop(deleting);
    assert!(state.delete_thread(delete, None).await.unwrap().deleted);
}
