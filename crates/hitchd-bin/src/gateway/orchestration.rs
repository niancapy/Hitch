pub(super) mod direct;
mod remote;
pub(super) use remote::MeshStream;

use super::{
    GatewayState, RpcResult, now_ms,
    rpc::{error, internal, invalid},
    runtime::{self, disabled},
    workspace::{self, Prompt},
};
use async_trait::async_trait;
use futures::{StreamExt, stream::FuturesUnordered};
use hitchd_acp::{
    AcpPermissionHandler,
    endpoint::{
        AcpPermissionRequest, AcpPermissionResolution, AcpStopReason, AcpTurnEvent, AcpTurnResult,
    },
    probe::DefaultProbeRunner,
    registry::NodeAgentRegistry,
    scheduling::{AcpTurnGuardState, is_whole_no_output_sentinel},
};
use hitchd_orchestrator::{
    ApiUsage, DailyBudgetGuard, HandoffEngine, OrchestratorBackend, OrchestratorError,
    QuotaCircuitBreaker, TurnBudget, WorkerExecutor, WorkerLaunchRequest, WorkerMailboxHandle,
    WorkerOrchestrator, WorkerRawOutcome, strip_orchestration_args, strip_orchestration_env,
};
use hitchd_protocol::*;
use serde_json::json;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::SystemTime,
};
use tokio::sync::oneshot;

pub(super) fn orchestration_error(err: OrchestratorError) -> JsonRpcError {
    match err {
        OrchestratorError::Invalid(message) => error(-32602, message),
        OrchestratorError::Unavailable(_) => error(409, "No available worker"),
        OrchestratorError::MaxDepthExceeded => error(403, "MaxDepthExceeded"),
        _ => internal(err),
    }
}

fn today() -> String {
    humantime::format_rfc3339_seconds(SystemTime::now()).to_string()[..10].to_owned()
}

impl GatewayState {
    pub fn orchestrator(self: &Arc<Self>) -> Arc<WorkerOrchestrator> {
        self.workers
            .get_or_init(|| {
                // Each target checks its live cap. A fixed local cap would also penalize remote Pi.
                Arc::new(WorkerOrchestrator::new(
                    self.hub.storage.clone(),
                    Arc::new(GatewayOrchestratorBackend(Arc::downgrade(self))),
                    self.redactor.clone(),
                    0.0,
                ))
            })
            .clone()
    }

    fn cap(&self) -> f64 {
        self.registry.config().budget_and_safety.daily_api_cap_usd
    }

    pub(super) fn breaker(&self) -> QuotaCircuitBreaker {
        QuotaCircuitBreaker::new(self.hub.storage.clone())
    }

    pub(super) fn quota_summary(&self) -> RpcResult<NodeQuotaSummary> {
        self.breaker()
            .node_quota_summary(self.mesh.identity.node_id(), self.cap(), &today(), now_ms())
            .map_err(internal)
    }

    pub(super) fn publish_quota(&self) -> RpcResult<NodeQuotaSummary> {
        let summary = self.quota_summary()?;
        let _ = self.quota_updates.send(summary.clone());
        Ok(summary)
    }

    pub(super) fn health(&self, adapter: &AdapterKind) -> RpcResult<QuotaHealthState> {
        self.breaker()
            .evaluate_quota_health(
                self.mesh.identity.node_id(),
                adapter,
                self.cap(),
                &today(),
                now_ms(),
            )
            .map_err(internal)
    }

    pub(super) fn check_quota(&self, adapter: &AdapterKind) -> RpcResult<()> {
        let reason = match self.health(adapter)? {
            QuotaHealthState::Healthy => return Ok(()),
            QuotaHealthState::Cooldown { .. } => "QuotaExhausted",
            QuotaHealthState::DailyBudgetReached { .. } => "DailyBudgetReached",
        };
        self.publish_quota()?;
        Err(error(429, reason))
    }

    pub(super) fn charge(
        &self,
        adapter: &AdapterKind,
        event: &AcpTurnEvent,
        budget: &mut TurnBudget,
    ) -> RpcResult<()> {
        if let AcpTurnEvent::ApiUsage {
            provisional,
            provider_name,
            input_tokens,
            output_tokens,
            est_cost_usd,
        } = event
        {
            // Snapshots replace each other. Only settle one early when it stops this worker.
            let mut next = *budget;
            let allowed = next.charge(*est_cost_usd);
            if *provisional && allowed.is_ok() {
                return Ok(());
            }
            DailyBudgetGuard::new(self.hub.storage.clone())
                .record_api_usage(
                    &today(),
                    adapter,
                    &self.redactor.redact_str(provider_name),
                    *input_tokens,
                    *output_tokens,
                    *est_cost_usd,
                    self.cap(),
                )
                .map_err(internal)?;
            self.publish_quota()?;
            *budget = next;
            allowed.map_err(|err| error(429, &err.to_string()))?;
        }
        Ok(())
    }

    pub(super) fn cooldown(&self, adapter: &AdapterKind, stop: &AcpStopReason) -> RpcResult<()> {
        if let AcpStopReason::QuotaExhausted {
            reset_at_ms,
            reason,
        } = stop
        {
            if reset_at_ms.is_some_and(|reset| reset > 9_007_199_254_740_991) {
                return Err(invalid());
            }
            self.breaker()
                .record_quota_exhausted(
                    self.mesh.identity.node_id(),
                    adapter,
                    reset_at_ms.unwrap_or(0),
                    self.redactor.redact_str(reason),
                    now_ms(),
                )
                .map_err(internal)?;
            self.publish_quota()?;
        }
        Ok(())
    }

    pub(super) async fn probe_agents(&self) -> RpcResult<Vec<NodeAgentProbeStatus>> {
        let revision = self.registry.config().config_revision;
        let mut probes = self
            .registry
            .probe_all_agents(&DefaultProbeRunner, None)
            .await;
        for probe in &mut probes {
            if let QuotaHealthState::Cooldown {
                reset_at_ms,
                reason,
            } = &probe.quota_state
            {
                if *reset_at_ms > now_ms() && self.health(&probe.adapter)? != probe.quota_state {
                    self.cooldown(
                        &probe.adapter,
                        &AcpStopReason::QuotaExhausted {
                            reset_at_ms: Some(*reset_at_ms),
                            reason: reason.clone(),
                        },
                    )?;
                }
            }
            probe.quota_state = self.health(&probe.adapter)?;
        }
        let mut cache = self.probes.lock().unwrap();
        if revision == self.registry.config().config_revision {
            *cache = probes.clone();
        }
        Ok(probes)
    }

    pub(super) async fn handoff(
        self: &Arc<Self>,
        params: ThreadHandoffParams,
    ) -> RpcResult<ThreadHandoffResult> {
        let _admission = self.admit_thread(&params.thread_id)?;
        let source = self.thread(&params.thread_id)?;
        if source.thread_kind == ThreadKind::BotHome {
            self.require_bots()?;
        }
        let _ = self.cancel_pending_continuations(&params.thread_id, "user_handoff");
        let active = self.active_turn(&source);
        let root = workspace::root(&source)?.to_owned();
        let diff = if root.join(".git").try_exists().map_err(internal)? {
            let files =
                tokio::task::spawn_blocking(move || hitchd_workspace::workspace_diff(&root, None))
                    .await
                    .map_err(internal)?
                    .map_err(internal)?;
            if files.is_empty() {
                None
            } else {
                Some(serde_json::to_string(&files).map_err(internal)?)
            }
        } else {
            None
        };
        let (result, fallbacks) = HandoffEngine::new(self.orchestrator())
            .execute_handoff_with_fallbacks(params, diff.as_deref())
            .await
            .map_err(orchestration_error)?;
        let id = &result.to_thread_id;
        let event = self
            .hub
            .storage
            .query_events_after(id, 0, Some(1))
            .map_err(internal)?
            .pop()
            .ok_or_else(invalid)?;
        let turn = event.turn_id.clone();
        let resume = async {
            self.release_for_handoff(&source, active).await?;
            self.prompt(
                id.clone(),
                Prompt::Handoff(
                    event,
                    fallbacks,
                    Some(Box::new(result.handoff_context.clone())),
                ),
            )
            .await
        };
        if let Err(err) = resume.await {
            self.hub
                .fail(id, &turn, json!({"message":err.message}), now_ms())
                .map_err(internal)?;
            return Err(err);
        }
        Ok(result)
    }
}

struct GatewayOrchestratorBackend(Weak<GatewayState>);

async fn discover_peers<T>(requests: impl Iterator<Item = impl Future<Output = T>>) -> Vec<T> {
    let mut active = FuturesUnordered::new();
    let mut results = Vec::new();
    for (index, request) in requests.enumerate() {
        active.push(async move { (index, request.await) });
        if active.len() == 8 {
            results.push(active.next().await.unwrap());
        }
    }
    while let Some(result) = active.next().await {
        results.push(result);
    }
    results.sort_unstable_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, result)| result).collect()
}

#[tokio::test(start_paused = true)]
async fn peer_discovery_bounds_concurrency_and_preserves_order() {
    use std::cell::Cell;
    use tokio::time::{Duration, Instant, sleep};

    let active = Cell::new(0);
    let peak = Cell::new(0);
    let start = Instant::now();
    let results = discover_peers((0..12).map(|index| {
        let (active, peak) = (&active, &peak);
        async move {
            active.set(active.get() + 1);
            peak.set(peak.get().max(active.get()));
            sleep(Duration::from_secs(if index == 0 { 5 } else { 1 })).await;
            active.set(active.get() - 1);
            index
        }
    }))
    .await;
    assert_eq!(results, (0..12).collect::<Vec<_>>());
    assert_eq!(peak.get(), 8);
    assert_eq!(start.elapsed(), Duration::from_secs(5));
}

impl GatewayOrchestratorBackend {
    fn state(&self) -> hitchd_orchestrator::Result<Arc<GatewayState>> {
        self.0
            .upgrade()
            .ok_or_else(|| OrchestratorError::Backend("Gateway closed".into()))
    }
}

#[async_trait]
impl OrchestratorBackend for GatewayOrchestratorBackend {
    async fn catalog(
        &self,
        visible_nodes: Option<&[NodeId]>,
    ) -> hitchd_orchestrator::Result<Vec<WorkerCatalogEntry>> {
        let state = self.state()?;
        let visible = |node: &NodeId| visible_nodes.is_none_or(|nodes| nodes.contains(node));
        let local = state.mesh.identity.node_id();
        let mut entries = vec![];
        if visible(local) {
            let probes = state.probe_agents().await.map_err(backend_error)?;
            let mut settings = state.settings(None).map_err(backend_error)?;
            settings
                .agent_configs
                .retain(|slot| state.registry.ensure_enabled(&slot.adapter).is_ok());
            entries.extend(catalog_entries(settings, probes));
        }
        let nodes = state
            .mesh
            .peers
            .list_peers()
            .map_err(|e| OrchestratorError::Backend(e.to_string()))?
            .into_iter()
            .map(|peer| peer.peer_node_id)
            .filter(|node| visible(node) && state.mesh.router.route_to(node).is_ok())
            .collect::<Vec<_>>();
        let requests = nodes.into_iter().map(move |node| {
            let state = state.clone();
            async move {
                let mesh = &state.mesh;
                let target = NodeTarget {
                    target_node_id: node.clone(),
                };
                let responses = tokio::join!(
                    mesh.request(
                        &node,
                        JsonRpcId::Null,
                        RpcCall::NodeSettingsGet(target.clone())
                    ),
                    mesh.request(&node, JsonRpcId::Null, RpcCall::NodeAgentsProbe(target))
                );
                (node, responses)
            }
        });
        for (node, responses) in discover_peers(requests).await {
            let (Ok(settings), Ok(probes)) = responses else {
                eprintln!("hitchd: peer unavailable during worker discovery");
                continue;
            };
            let settings: NodeSettingsSnapshot = serde_json::from_value(settings)?;
            if settings.node_id != node {
                return Err(OrchestratorError::Invalid("mismatched catalog node"));
            }
            entries.extend(catalog_entries(settings, serde_json::from_value(probes)?));
        }
        Ok(entries)
    }

    fn start_run(&self) -> Box<dyn WorkerExecutor + '_> {
        Box::new(GatewayWorker {
            backend: self,
            workspace: None,
        })
    }
}

struct GatewayWorker<'a> {
    backend: &'a GatewayOrchestratorBackend,
    workspace: Option<WorkerWorkspace>,
}

#[async_trait]
impl WorkerExecutor for GatewayWorker<'_> {
    async fn execute_worker_turn(
        &mut self,
        req: WorkerLaunchRequest,
        mailbox: WorkerMailboxHandle,
    ) -> hitchd_orchestrator::Result<WorkerRawOutcome> {
        let state = self.backend.state()?;
        if req.depth != 1 || !req.strip_orchestration_mcp {
            return Err(OrchestratorError::MaxDepthExceeded);
        }
        let _permit = if !state.remote(&req.node_id) {
            Some(
                state
                    .dispatch
                    .permits
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| OrchestratorError::Unavailable("Worker busy".into()))?,
            )
        } else {
            None
        };
        if req.bot_id.is_some() || req.bot_capability_token.is_some() {
            state.require_bots().map_err(backend_error)?;
        }
        let text = match req.system_prompt_prefix {
            Some(prefix) => format!("{prefix}\n{}", req.prompt),
            None => req.prompt,
        };
        let root = req.workspace_path.map(PathBuf::from).unwrap_or_else(|| {
            PathBuf::from(&state.registry.config().worktree_root).join(&req.thread_id.0)
        });
        let launch = Launch {
            permission_mode: None,
            stream: false,
            end_at_reply: true,
            handoff: None,
            adapter: req.adapter,
            model: req.model,
            effort: req.effort,
            max_turn_budget_usd: req.max_turn_budget_usd,
            text,
        };
        let (result, report) = if state.remote(&req.node_id) {
            let bot_auth = if let Some(bot_token) = req.bot_capability_token {
                let bot_id = req.bot_id.unwrap_or_else(|| bot_token.bot_id.clone());
                Some(remote::RemoteBotAuth {
                    bot_id,
                    bot_token,
                    requested_profile: req.profile_id.map(|p| p.0),
                })
            } else if let Some(bot_id) = req.bot_id {
                let bot = state
                    .bots()
                    .get_bot(&bot_id)
                    .map_err(|err| OrchestratorError::Backend(err.to_string()))?
                    .ok_or(OrchestratorError::Invalid("unknown bot"))?;
                hitchd_orchestrator::bot_host::assert_node_visible(&bot, &req.node_id)?;
                if let (Some(project_id), Some(profile_id)) =
                    (req.project_id.as_ref(), req.profile_id.as_ref())
                {
                    state.takeovers().assert_bot_can_dispatch(
                        project_id,
                        &bot_id,
                        profile_id,
                        &req.node_id,
                    )?;
                }
                let bot_token = state
                    .issue_bot_token(
                        &bot_id,
                        req.project_id.as_ref(),
                        super::m5::DEFAULT_BOT_TOKEN_TTL_MS,
                    )
                    .map_err(backend_error)?;
                Some(remote::RemoteBotAuth {
                    bot_id,
                    bot_token,
                    requested_profile: req.profile_id.map(|p| p.0),
                })
            } else {
                None
            };
            let workspace_target =
                req.target_mount_id
                    .map(|target_mount_id| remote::RemoteWorkspaceTarget {
                        target_mount_id,
                        workspace_strategy: req.workspace_strategy,
                    });
            state
                .remote_turn_with_workspace(&req.node_id, launch, workspace_target, bot_auth, None)
                .await
        } else if let Some(target_mount_id) = req.target_mount_id {
            let mut prepared = remote::PreparedMountWorkspace::prepare(
                &state,
                &target_mount_id,
                req.workspace_strategy,
                &req.run_id.0,
                state.mesh.identity.node_id(),
            )
            .await
            .map_err(backend_error)?;
            let mut launch = launch;
            if prepared.is_read_only() {
                launch.permission_mode = Some(PermissionMode::Ask);
            }
            let turn_res = state
                .local_turn(
                    launch,
                    prepared.path(),
                    None,
                    Arc::new(WorkerPermission(mailbox)),
                    &mut self.workspace,
                    None,
                )
                .await;
            prepared.cleanup();
            turn_res
        } else {
            state
                .local_turn(
                    launch,
                    &root,
                    None,
                    Arc::new(WorkerPermission(mailbox)),
                    &mut self.workspace,
                    None,
                )
                .await
        }
        .map_err(backend_error)?;
        let api_usage = report
            .spent_micros
            .map(|spent_micros| ApiUsage::Settled { spent_micros });
        Ok(match result.stop_reason {
            AcpStopReason::QuotaExhausted {
                reset_at_ms,
                reason,
            } => WorkerRawOutcome::QuotaExhausted {
                reset_at_ms: reset_at_ms.unwrap_or(0),
                reason,
                api_usage,
            },
            AcpStopReason::Cancelled => WorkerRawOutcome::Cancelled,
            AcpStopReason::Error { message } => WorkerRawOutcome::Failed { error: message },
            _ => WorkerRawOutcome::Completed {
                summary: if is_whole_no_output_sentinel(&result.final_text) {
                    String::new()
                } else {
                    result.final_text
                },
                changed_files: report.files,
                diff_stats: report.stats,
                api_usage,
            },
        })
    }
}

fn backend_error(err: JsonRpcError) -> OrchestratorError {
    OrchestratorError::Backend(err.message)
}

fn catalog_entries(
    settings: NodeSettingsSnapshot,
    probes: Vec<NodeAgentProbeStatus>,
) -> Vec<WorkerCatalogEntry> {
    settings
        .agent_configs
        .into_iter()
        .filter(|s| s.enabled)
        .filter_map(|slot| {
            let probe = probes
                .iter()
                .find(|p| p.enabled && p.adapter == slot.adapter)?;
            Some(WorkerCatalogEntry {
                node_id: settings.node_id.clone(),
                node_name: settings.display_name.clone(),
                adapter: slot.adapter,
                label: slot.label,
                default_model: slot.default_model,
                default_effort: slot.default_effort,
                available: probe.binary_found
                    && probe.auth_state == AgentAuthState::Ready
                    && probe.quota_state == QuotaHealthState::Healthy,
                quota_state: probe.quota_state.clone(),
            })
        })
        .collect()
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct Launch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stream: bool,
    pub adapter: AdapterKind,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub text: String,
    #[serde(default)]
    pub end_at_reply: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<Box<HandoffContext>>,
    pub max_turn_budget_usd: Option<f64>,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
pub(in crate::gateway) struct AttemptReport {
    files: Vec<String>,
    stats: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    spent_micros: Option<i64>,
}

struct WorkerWorkspace {
    guard: runtime::WorkspaceGuard,
    root: PathBuf,
    baseline: Baseline,
}

impl WorkerWorkspace {
    async fn fill_changes(self, report: &mut AttemptReport) -> RpcResult<runtime::WorkspaceGuard> {
        let (files, stats) = tokio::task::spawn_blocking(move || self.baseline.changes(&self.root))
            .await
            .map_err(internal)??;
        report.files = files;
        report.stats = Some(stats);
        Ok(self.guard)
    }
}

enum Baseline {
    Git(hitchd_workspace::checkpoint::WorktreeSnapshot),
    Files(hitchd_mesh::workspace_sync::WorkspaceManifest),
}

impl Baseline {
    fn capture(root: &Path) -> RpcResult<Self> {
        if root.join(".git").try_exists().map_err(internal)? {
            Ok(Self::Git(
                hitchd_workspace::checkpoint::WorktreeSnapshot::capture(root).map_err(internal)?,
            ))
        } else {
            Ok(Self::Files(remote::snapshot(root)?))
        }
    }

    fn changes(self, root: &Path) -> RpcResult<(Vec<String>, String)> {
        match self {
            Self::Git(tree) => tree.changes(root).map_err(internal),
            Self::Files(before) => {
                let after = remote::snapshot(root)?;
                let diff = hitchd_mesh::workspace_sync::compute_sync_diff(&after, &before);
                let stats = format!(
                    "{} written, {} deleted",
                    diff.files_to_write.len(),
                    diff.files_to_delete.len()
                );
                let mut files = diff.files_to_delete;
                files.extend(diff.files_to_write.into_iter().map(|f| f.rel_path));
                files.sort();
                Ok((files, stats))
            }
        }
    }
}

// Legacy Bot and handoff streams have neither a Direct dispatch nor a human gate.
struct UnboundPermission;
#[async_trait]
impl AcpPermissionHandler for UnboundPermission {
    async fn resolve(&self,_:AcpPermissionRequest)->AcpPermissionResolution{
        AcpPermissionResolution::RejectOnce{reason:None}
    }
}

struct WorkerPermission(WorkerMailboxHandle);

#[async_trait]
impl AcpPermissionHandler for WorkerPermission {
    async fn resolve(&self, request: AcpPermissionRequest) -> AcpPermissionResolution {
        let question = format!("Permission required: {} {}", request.tool_name, request.input);
        if self.0.ask(question).await.is_err() {
            return AcpPermissionResolution::CancelTurn;
        }
        AcpPermissionResolution::RejectOnce { reason: None }
    }
}

fn child_registry(registry: &NodeAgentRegistry) -> NodeAgentRegistry {
    let mut inherited: BTreeMap<_, _> = std::env::vars_os()
        .filter_map(|(key, _)| key.into_string().ok().map(|k| (k, String::new())))
        .collect();
    let names: Vec<_> = inherited.keys().cloned().collect();
    strip_orchestration_env(&mut inherited);
    let remove = names
        .into_iter()
        .filter(|k| !inherited.contains_key(k))
        .map(Into::into)
        .collect();
    registry.scoped(
        |slot| {
            strip_orchestration_env(&mut slot.extra_env);
            strip_orchestration_args(&mut slot.args);
        },
        remove,
    )
}

struct DispatchControl<'a> {
    delivery_guard: &'a mut Option<runtime::WorkspaceGuard>,
    tools: Option<&'a hitchd_acp::tool_broker::BotToolBroker>,
    cancel: &'a mut oneshot::Receiver<()>,
    settled: &'a mut oneshot::Receiver<bool>,
}

impl GatewayState {
    async fn local_turn(
        &self,
        launch: Launch,
        root: &Path,
        mut control: Option<DispatchControl<'_>>,
        handler: Arc<dyn AcpPermissionHandler>,
        workspace: &mut Option<WorkerWorkspace>,
        remote: Option<(&mut runtime::TurnEvents, &mut oneshot::Receiver<()>)>,
    ) -> RpcResult<(AcpTurnResult, AttemptReport)> {
        let mut budget =
            TurnBudget::new(launch.max_turn_budget_usd).map_err(orchestration_error)?;
        self.registry
            .ensure_enabled(&launch.adapter)
            .map_err(disabled)?;
        self.check_quota(&launch.adapter)?;
        if workspace.is_none() {
            std::fs::create_dir_all(root).map_err(internal)?;
            let guard = self.claim_root(root, ThreadId(uuid::Uuid::new_v4().to_string()))?;
            let path = root.to_owned();
            let baseline = tokio::task::spawn_blocking(move || Baseline::capture(&path))
                .await
                .map_err(internal)??;
            *workspace = Some(WorkerWorkspace {
                guard,
                root: root.to_owned(),
                baseline,
            });
        }
        let root = workspace.as_ref().unwrap().root.as_path();
        self.redactor
            .load_workspace_env_files(root)
            .map_err(internal)?;
        let registry = &child_registry(&self.registry);
        let slot = registry
            .ensure_enabled(&launch.adapter)
            .map_err(disabled)?
            .config;
        let text = if let Some(context) = launch.handoff {
            let model = launch.model.as_deref().or(slot.default_model.as_deref());
            let window = super::replay::window(super::replay::window_override(&slot), model);
            super::replay::handoff(&context, super::replay::budget(&slot, window))
        } else {
            launch.text
        };
        let mut config = self.session_config(
            slot,
            root.to_owned(),
            launch.permission_mode.unwrap_or(PermissionMode::Ask),
            launch.model,
            launch.effort,
        );
        if control
            .as_mut()
            .is_some_and(|c| c.cancel.try_recv().is_ok())
        {
            return Err(error(409, "Worker cancelled"));
        }
        let spawned = if let Some(tools) = control.as_ref().and_then(|c| c.tools) {
            if config.adapter == AdapterKind::BuiltinPi {
                self.spawner
                    .spawn_builtin_bot(registry, config, handler, tools)
                    .await
            } else {
                runtime::attach_proxy(&mut config, tools, "hitch-report")?;
                self.spawner.spawn(registry, config, handler).await
            }
        } else {
            self.spawner.spawn(registry, config, handler).await
        };
        let mut engine = Some(spawned.map_err(|err| {
            let mut failure = self.diagnostic("ACP CLI startup or handshake", err);
            failure.data = Some(json!({"stage":"startup"}));
            failure
        })?);
        let (_cancel, mut rx) = oneshot::channel();
        let (mut events, cancel) = match remote {
            Some((events, cancel)) => (Some(events), cancel),
            None => (None, &mut rx),
        };
        let mut streamed = String::new();
        let guard = AcpTurnGuardState::new(launch.end_at_reply);
        guard.mark_prompt_start();
        let direct = control.is_some();
        let result = {
            let drive = runtime::drive_inner(
                &mut engine,
                &text,
                cancel,
                &guard,
                (self, root),
                events.as_deref_mut(),
                |event| {
                    self.charge(&launch.adapter, &event, &mut budget)?;
                    if let AcpTurnEvent::AssistantDelta { text } = &event {
                        streamed.push_str(text);
                    }
                    Ok(launch.stream.then_some(event))
                },
            );
            if let Some(c) = control.as_mut() {
                let settle = async {
                    match (&mut *c.settled).await {
                        Ok(true) => (),
                        // A done report can precede the adapter's final model round trip.
                        Ok(false) => tokio::time::sleep(std::time::Duration::from_secs(60)).await,
                        Err(_) => std::future::pending().await,
                    }
                };
                let stopped = || {
                    Ok(AcpTurnResult {
                        stop_reason: AcpStopReason::Cancelled,
                        final_text: String::new(),
                    })
                };
                tokio::select! {
                    biased;
                    _ = &mut *c.cancel => stopped(),
                    result = drive => result,
                    _ = settle, if c.tools.is_some() => stopped(),
                }
            } else {
                drive.await
            }
        };
        guard.mark_prompt_settled();
        if direct
            && let Some(engine) = engine
            && !matches!(
                tokio::time::timeout(std::time::Duration::from_secs(4), engine.shutdown()).await,
                Ok(Ok(()))
            )
        {
            let mut failure = error(409, "Worker exit unverified");
            failure.data = Some(json!({"stage":"unverifiable"}));
            return Err(failure);
        }
        if let Some(events) = events {
            events.flush().await?;
        }
        self.redactor
            .load_workspace_env_files(root)
            .map_err(internal)?;
        let mut result = result?;
        self.cooldown(&launch.adapter, &result.stop_reason)?;
        if result.final_text.is_empty() {
            result.final_text = streamed;
        }
        result.final_text = self.redactor.redact_str(&result.final_text);
        let mut report = AttemptReport {
            spent_micros: Some(budget.spent_micros()),
            ..Default::default()
        };
        if matches!(
            result.stop_reason,
            AcpStopReason::EndTurn | AcpStopReason::MaxTokens
        ) {
            let guard = workspace.take().unwrap().fill_changes(&mut report).await?;
            if let Some(c) = control {
                *c.delivery_guard = Some(guard);
            }
        }
        Ok((result, report))
    }
}
