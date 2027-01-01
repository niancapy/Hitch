//! Hitch v2.2 Lody gateway runtime:
//! 1. Frozen-config, in-place editable per-thread message queue (4 RPCs + auto-dispatch + broadcast).
//! 2. Interrupted-turn at-most-once continuation recovery engine (never replay old turn, human wins).
//! 3. Local ACP capability refresh backed by `hitchd_acp::CapabilityCacheGuard` (anti-degradation
//!    + process-local `env_fingerprint` that never persists to SQLite or crosses the mesh).
//! 4. Bot mind Git history, safe rollback, session-scoped prompt freeze, and read-only isolation
//!    backed directly by `hitchd_orchestrator::{BotMindStore, BotHostManager}`.

use super::{
    capabilities::{cached_entry, complete_catalog, retain_details, retain_models},
    GatewayState, RpcResult, now_ms,
    rpc::{encode, error, internal, invalid},
    runtime::{PromptOverrides, Session},
    workspace::Prompt,
};
use async_trait::async_trait;
use hitchd_acp::{
    CapabilityCacheGuard, DEFAULT_CAPABILITY_TTL_MS, LaunchProbeInput, build_cached_capability,
    compute_env_fingerprint as acp_compute_env_fingerprint, degraded_catalog_reason,
    probe::{DefaultProbeRunner, ProbeCommandRunner},
    registry::NodeAgentRegistry,
};
use hitchd_orchestrator::{
    OrchestratorError,
    bot_mind::{BotMindError, validate_commit_oid as validate_mind_commit_oid},
};
use hitchd_protocol::*;
use hitchd_storage::StorageError;
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::broadcast;
use uuid::Uuid;

/// Startup recovery window for interrupted turns (30 minutes).
/// Historical stalls older than this window are never auto-continued.
pub const CONTINUATION_RECOVERY_WINDOW_MS: i64 = 30 * 60 * 1000;

const DEFAULT_CONTINUATION_DISPATCH_DELAY: Duration = Duration::from_millis(250);

// ============================================================================
// ACP Capability Probe Provider (paired with hitchd_acp::CapabilityCacheGuard)
// ============================================================================

/// Probe seam for `agent.capabilities_refresh`, reconciled by
/// `hitchd_acp::CapabilityCacheGuard` under anti-degradation and in-memory
/// launch attribution rules.
#[async_trait]
pub trait CapabilityProbeProvider: Send + Sync {
    async fn probe_slot(
        &self,
        registry: &NodeAgentRegistry,
        slot: &NodeAgentSlotConfig,
        existing_cache: Option<&CachedAgentCapability>,
    ) -> CachedAgentCapability;

    /// Batch-probes all stale slots in a single pass.
    /// Default delegates per-slot to [`Self::probe_slot`]; [`DefaultCapabilityProbeProvider`]
    /// overrides this to execute `probe_all_agents` once ($O(N)$ instead of $O(N^2)$).
    async fn probe_slots(
        &self,
        registry: &NodeAgentRegistry,
        slots: &[(NodeAgentSlotConfig, Option<CachedAgentCapability>)],
    ) -> HashMap<String, CachedAgentCapability> {
        let mut results = HashMap::with_capacity(slots.len());
        for (slot, existing) in slots {
            let slot_key = canonical_adapter_slot(&slot.adapter);
            let candidate = self.probe_slot(registry, slot, existing.as_ref()).await;
            results.insert(slot_key, candidate);
        }
        results
    }
}

pub(super) const DEFAULT_MODES: [&str; 3] = ["ask", "auto", "full_access"];

fn build_capability_from_probe(
    slot: &NodeAgentSlotConfig,
    probe: Option<&NodeAgentProbeStatus>,
    existing_cache: Option<&CachedAgentCapability>,
    builtin_pi_providers: Option<&[BuiltinPiProviderConfig]>,
    probed_at_ms: i64,
) -> CachedAgentCapability {
    let slot_key = canonical_adapter_slot(&slot.adapter);
    let Some(probe) = probe else {
        let mut entry = build_cached_capability(
            slot_key,
            existing_cache
                .map(|c| c.capability_source_version.clone())
                .unwrap_or_else(|| "unknown".to_owned()),
            Vec::new(),
            Vec::new(),
            false,
            probed_at_ms,
        );
        entry.stale_reason = Some("probe_missing".to_owned());
        return entry;
    };

    let healthy = probe.enabled
        && probe.binary_found
        && probe.auth_state == AgentAuthState::Ready;
    let version = probe
        .version
        .clone()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| existing_cache.map(|c| c.capability_source_version.clone()))
        .unwrap_or_else(|| "unknown".to_owned());

    if !healthy {
        let reason = probe.detail_note.clone().unwrap_or_else(|| {
            if !probe.enabled {
                "slot_disabled".to_owned()
            } else if !probe.binary_found {
                "binary_not_found".to_owned()
            } else {
                "auth_not_ready".to_owned()
            }
        });
        let mut entry = build_cached_capability(
            slot_key,
            version,
            Vec::new(),
            Vec::new(),
            false,
            probed_at_ms,
        );
        entry.stale_reason = Some(reason);
        return entry;
    }

    let mut models = Vec::new();
    if let Some(default_model) = slot.default_model.as_deref().map(str::trim)
        && !default_model.is_empty()
    {
        models.push(default_model.to_owned());
    }
    if slot.adapter == AdapterKind::BuiltinPi
        && let Some(providers) = builtin_pi_providers
    {
        for provider in providers {
            for model_id in &provider.models {
                let fq = if model_id.contains('/') {
                    model_id.clone()
                } else {
                    format!("{}/{model_id}", provider.name)
                };
                if !models.contains(&fq) {
                    models.push(fq);
                }
            }
        }
    }

    let has_model_select = !models.is_empty()
        || matches!(
            slot.adapter,
            AdapterKind::Codex
                | AdapterKind::Omp
                | AdapterKind::Claude
                | AdapterKind::BuiltinPi
                | AdapterKind::SystemPi
        );

    build_cached_capability(
        slot_key,
        version,
        models,
        DEFAULT_MODES.map(String::from).to_vec(),
        has_model_select,
        probed_at_ms,
    )
}

/// Default capability probe provider backed by `NodeAgentRegistry::probe_all_agents`
/// and `hitchd_acp::build_cached_capability`.
pub struct DefaultCapabilityProbeProvider {
    runner: Arc<dyn ProbeCommandRunner>,
    probe_all_calls: AtomicUsize,
}

impl Default for DefaultCapabilityProbeProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl DefaultCapabilityProbeProvider {
    pub fn new() -> Self {
        Self::with_runner(Arc::new(DefaultProbeRunner))
    }

    pub fn with_runner(runner: Arc<dyn ProbeCommandRunner>) -> Self {
        Self {
            runner,
            probe_all_calls: AtomicUsize::new(0),
        }
    }

    pub fn probe_all_call_count(&self) -> usize {
        self.probe_all_calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl CapabilityProbeProvider for DefaultCapabilityProbeProvider {
    async fn probe_slot(
        &self,
        registry: &NodeAgentRegistry,
        slot: &NodeAgentSlotConfig,
        existing_cache: Option<&CachedAgentCapability>,
    ) -> CachedAgentCapability {
        let mut results = self
            .probe_slots(registry, &[(slot.clone(), existing_cache.cloned())])
            .await;
        let slot_key = canonical_adapter_slot(&slot.adapter);
        results.remove(&slot_key).unwrap_or_else(|| {
            build_capability_from_probe(slot, None, existing_cache, None, now_ms())
        })
    }

    async fn probe_slots(
        &self,
        registry: &NodeAgentRegistry,
        slots: &[(NodeAgentSlotConfig, Option<CachedAgentCapability>)],
    ) -> HashMap<String, CachedAgentCapability> {
        if slots.is_empty() {
            return HashMap::new();
        }
        self.probe_all_calls.fetch_add(1, Ordering::SeqCst);
        let probes: HashMap<String, NodeAgentProbeStatus> = registry
            .probe_all_agents(self.runner.as_ref(), None)
            .await
            .into_iter()
            .map(|p| (canonical_adapter_slot(&p.adapter), p))
            .collect();
        let probed_at_ms = now_ms();
        let builtin_pi_providers = slots
            .iter()
            .any(|(slot, _)| slot.adapter == AdapterKind::BuiltinPi)
            .then(|| {
                registry
                    .build_settings_snapshot("local", "0.0.0", 0.0, Vec::new())
                    .builtin_pi_providers
            });
        let mut results = HashMap::with_capacity(slots.len());
        for (slot, existing) in slots {
            let slot_key = canonical_adapter_slot(&slot.adapter);
            let entry = build_capability_from_probe(
                slot,
                probes.get(&slot_key),
                existing.as_ref(),
                builtin_pi_providers.as_deref(),
                probed_at_ms,
            );
            results.insert(slot_key, entry);
        }
        results
    }
}

// ============================================================================
// LodyRuntime State
// ============================================================================

pub(super) struct LodyRuntime {
    queue_updates: broadcast::Sender<QueueUpdatedNotification>,
    continuation_updates: broadcast::Sender<TurnContinuationUpdatedNotification>,
    /// Process-local anti-degradation capability cache guard.
    /// Intentionally empty on every daemon startup so restart forces first probe;
    /// launch environment fingerprints stay strictly in process memory.
    capability_cache_guard: CapabilityCacheGuard,
    /// Deduplicates in-flight delayed continuation dispatchers in this process.
    scheduled_continuations: Mutex<HashSet<(ThreadId, TurnId)>>,
    continuation_dispatch_delay: Mutex<Duration>,
    capability_probe: Mutex<Option<Arc<dyn CapabilityProbeProvider>>>,
    pub(super) capability_refresh: tokio::sync::Mutex<()>,
    pub(super) capability_updates: broadcast::Sender<AgentCapabilitiesRefreshResult>,
}

impl LodyRuntime {
    pub(super) fn new() -> Self {
        Self {
            queue_updates: broadcast::channel(128).0,
            continuation_updates: broadcast::channel(128).0,
            capability_cache_guard: CapabilityCacheGuard::new(),
            scheduled_continuations: Mutex::default(),
            continuation_dispatch_delay: Mutex::new(DEFAULT_CONTINUATION_DISPATCH_DELAY),
            capability_probe: Mutex::new(None),
            capability_refresh: tokio::sync::Mutex::new(()),
            capability_updates: broadcast::channel(8).0,
        }
    }

    pub(super) fn invalidate_capability_slot(&self, adapter_slot: &str) {
        self.capability_cache_guard.clear_slot(adapter_slot);
    }

    pub(super) fn subscribe_queue_updates(&self) -> broadcast::Receiver<QueueUpdatedNotification> {
        self.queue_updates.subscribe()
    }

    pub(super) fn subscribe_continuation_updates(
        &self,
    ) -> broadcast::Receiver<TurnContinuationUpdatedNotification> {
        self.continuation_updates.subscribe()
    }

    fn publish_queue_updated(
        &self,
        thread_id: ThreadId,
        reason: QueueUpdatedReason,
        items: Vec<QueuedMessage>,
    ) {
        let _ = self.queue_updates.send(QueueUpdatedNotification {
            thread_id,
            reason,
            items,
        });
    }

    fn publish_continuation_updated(&self, record: TurnContinuationRecord, reason: &str) {
        let _ = self
            .continuation_updates
            .send(TurnContinuationUpdatedNotification {
                record,
                reason: reason.to_owned(),
            });
    }
}

// ============================================================================
// Helpers & Parsing
// ============================================================================

pub(super) fn canonical_adapter_slot(adapter: &AdapterKind) -> String {
    match adapter {
        AdapterKind::BuiltinPi => "builtin_pi".to_owned(),
        AdapterKind::SystemPi => "system_pi".to_owned(),
        AdapterKind::Omp => "omp".to_owned(),
        AdapterKind::Codex => "codex".to_owned(),
        AdapterKind::Antigravity => "antigravity".to_owned(),
        AdapterKind::Claude => "claude".to_owned(),
        AdapterKind::CustomAcp { slot_id } => format!("custom_acp:{slot_id}"),
    }
}

pub(super) fn parse_adapter_slot_str(raw: &str) -> RpcResult<AdapterKind> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid());
    }
    if trimmed.starts_with('{') {
        return serde_json::from_str::<AdapterKind>(trimmed).map_err(|_| invalid());
    }
    if let Some(slot_id) = trimmed.strip_prefix("custom_acp:") {
        let slot_id = slot_id.trim();
        if slot_id.is_empty() {
            return Err(invalid());
        }
        return Ok(AdapterKind::CustomAcp {
            slot_id: slot_id.to_owned(),
        });
    }
    match trimmed {
        "builtin_pi" => Ok(AdapterKind::BuiltinPi),
        "system_pi" => Ok(AdapterKind::SystemPi),
        "omp" => Ok(AdapterKind::Omp),
        "codex" => Ok(AdapterKind::Codex),
        "antigravity" => Ok(AdapterKind::Antigravity),
        "claude" => Ok(AdapterKind::Claude),
        _ => Err(invalid()),
    }
}

pub(super) fn canonical_permission_mode(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::FullAccess => "full_access",
        PermissionMode::Ask => "ask",
        PermissionMode::Auto => "auto",
    }
}

pub(super) fn parse_permission_mode_str(raw: &str) -> RpcResult<PermissionMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "ask" | "read_only" => Ok(PermissionMode::Ask),
        "full_access" => Ok(PermissionMode::FullAccess),
        "auto" => Ok(PermissionMode::Auto),
        _ => Err(invalid()),
    }
}

fn validate_frozen_config(config: &QueuedMessageConfig) -> RpcResult<()> {
    if let Some(slot) = config.agent_slot.as_deref()
        && !slot.trim().is_empty()
    {
        let _ = parse_adapter_slot_str(slot)?;
    }
    if let Some(mode) = config.permission_mode.as_deref()
        && !mode.trim().is_empty()
    {
        let _ = parse_permission_mode_str(mode)?;
    }
    Ok(())
}

fn lody_storage_error(err: StorageError) -> JsonRpcError {
    match err {
        StorageError::ThreadNotFound => error(404, "Unknown thread"),
        StorageError::QueuedMessageNotFound => error(404, "Unknown queued message"),
        StorageError::InvalidQueuedMessageId | StorageError::QueuePositionOverflow => invalid(),
        other => internal(other),
    }
}

fn slot_raw_extra_env<'a>(
    config: &'a hitchd_acp::config::NodeLocalConfig,
    adapter: &AdapterKind,
) -> Option<&'a BTreeMap<String, String>> {
    let agents = &config.agents;
    match adapter {
        AdapterKind::BuiltinPi => Some(&agents.builtin_pi.extra_env),
        AdapterKind::SystemPi => Some(&agents.system_pi.extra_env),
        AdapterKind::Omp => Some(&agents.omp.extra_env),
        AdapterKind::Codex => Some(&agents.codex.extra_env),
        AdapterKind::Antigravity => Some(&agents.antigravity.extra_env),
        AdapterKind::Claude => Some(&agents.claude.extra_env),
        AdapterKind::CustomAcp { slot_id } => agents
            .custom_acp
            .iter()
            .find(|c| c.slot_id == *slot_id)
            .map(|c| &c.extra_env),
    }
}

fn compute_slot_env_fingerprint(
    config_revision: u64,
    slot: &NodeAgentSlotConfig,
    extra_env: Option<&BTreeMap<String, String>>,
    builtin_pi_models_revision: Option<u64>,
) -> [u8; 32] {
    let mut pairs = Vec::new();
    pairs.push((
        "__hitch_config_revision".to_owned(),
        config_revision.to_string(),
    ));
    if let Some(models_revision) = builtin_pi_models_revision {
        pairs.push((
            "__hitch_builtin_pi_models_revision".to_owned(),
            models_revision.to_string(),
        ));
    }
    pairs.push((
        "__hitch_adapter_slot".to_owned(),
        canonical_adapter_slot(&slot.adapter),
    ));
    pairs.push(("__hitch_enabled".to_owned(), slot.enabled.to_string()));
    if let Some(ref bin) = slot.binary_path {
        pairs.push(("__hitch_binary_path".to_owned(), bin.clone()));
    }
    if let Some(ref provider) = slot.default_provider {
        pairs.push(("__hitch_default_provider".to_owned(), provider.clone()));
    }
    if let Some(ref model) = slot.default_model {
        pairs.push(("__hitch_default_model".to_owned(), model.clone()));
    }
    if let Some(ref effort) = slot.default_effort {
        pairs.push(("__hitch_default_effort".to_owned(), effort.clone()));
    }
    for (idx, arg) in slot.args.iter().enumerate() {
        pairs.push((format!("__hitch_arg_{idx}"), arg.clone()));
    }
    if let Some(extra_env) = extra_env {
        for (k, v) in extra_env {
            pairs.push((format!("env:{k}"), v.clone()));
        }
    }
    if slot.adapter == AdapterKind::Omp {
        let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let path = |key| extra_env?.get(key).map(std::path::PathBuf::from);
        if let Some(dir) = path("PI_CODING_AGENT_DIR").or_else(|| {
            path(home).or_else(std::env::home_dir).map(|p| p.join(".omp/agent"))
        })
        {
            for name in ["config.yml", "models.yml", "agent.db", "models.db"] {
                if let Ok(meta) = dir.join(name).metadata() {
                    let stamp = format!("{}:{:?}", meta.len(), meta.modified().ok());
                    pairs.push((format!("omp:{name}"), stamp));
                }
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        pairs.push(("PATH".to_owned(), path_var.to_string_lossy().into_owned()));
    }
    acp_compute_env_fingerprint(&pairs)
}

fn is_terminal_turn_event(kind: ThreadEventKind) -> bool {
    matches!(
        kind,
        ThreadEventKind::TurnCompleted
            | ThreadEventKind::TurnCancelled
            | ThreadEventKind::TurnFailed
    )
}

/// Inspects a thread's event log and returns `(interrupted_turn_id, last_event_ms)`
/// when the latest started turn has no terminal event.
fn find_unterminated_turn(events: &[ThreadEvent]) -> Option<(TurnId, i64)> {
    let last_started = events
        .iter()
        .rev()
        .find(|ev| ev.event_kind == ThreadEventKind::TurnStarted)?;
    let turn_id = &last_started.turn_id;
    let has_terminal = events
        .iter()
        .any(|ev| &ev.turn_id == turn_id && is_terminal_turn_event(ev.event_kind));
    if has_terminal {
        return None;
    }
    let last_ms = events
        .iter()
        .filter(|ev| &ev.turn_id == turn_id)
        .map(|ev| ev.created_at_ms)
        .max()
        .unwrap_or(last_started.created_at_ms);
    Some((turn_id.clone(), last_ms))
}

// ============================================================================
// GatewayState Lody Runtime Implementation
// ============================================================================

impl GatewayState {
    /// Overrides the delay before a scheduled continuation dispatches its `"continue"` turn.
    pub fn set_continuation_dispatch_delay(&self, delay: Duration) {
        *self.lody.continuation_dispatch_delay.lock().unwrap() = delay;
    }

    /// Replaces the capability probe provider (deterministic tests and custom probes).
    pub fn set_capability_probe_provider(&self, provider: Arc<dyn CapabilityProbeProvider>) {
        *self.lody.capability_probe.lock().unwrap() = Some(provider);
    }

    /// Returns the process-local [`CapabilityCacheGuard`] backing `agent.capabilities_refresh`.
    pub fn capability_cache_guard(&self) -> &CapabilityCacheGuard {
        &self.lody.capability_cache_guard
    }

    /// Dispatches all 9 Lody Wave 2C RPC methods.
    pub(super) async fn dispatch_lody(self: &Arc<Self>, call: RpcCall) -> RpcResult<serde_json::Value> {
        match call {
            RpcCall::ThreadQueueList(p) => encode(self.lody_queue_list(p)?),
            RpcCall::ThreadQueueEnqueue(p) => encode(self.lody_queue_enqueue(p)?),
            RpcCall::ThreadQueueEdit(p) => encode(self.lody_queue_edit(p)?),
            RpcCall::ThreadQueueRemove(p) => encode(self.lody_queue_remove(p)?),
            RpcCall::TurnContinuationList(p) => encode(self.lody_continuation_list(p)?),
            RpcCall::TurnContinuationCancel(p) => encode(self.lody_continuation_cancel(p)?),
            RpcCall::AgentCapabilitiesRefresh(p) => {
                encode(self.lody_capabilities_refresh(p).await?)
            }
            RpcCall::BotMindHistory(p) => encode(self.lody_bot_mind_history(p).await?),
            RpcCall::BotMindRollback(p) => encode(self.lody_bot_mind_rollback(p).await?),
            _ => Err(error(-32601, "Method not found")),
        }
    }

    // ------------------------------------------------------------------------
    // 1. Thread Message Queue (4 RPCs + Auto-Dispatch)
    // ------------------------------------------------------------------------

    fn lody_queue_list(&self, params: ThreadQueueListParams) -> RpcResult<ThreadQueueListResult> {
        self.thread(&params.thread_id)?;
        let items = self
            .hub
            .storage
            .list_thread_queue(&params.thread_id)
            .map_err(lody_storage_error)?;
        Ok(ThreadQueueListResult {
            thread_id: params.thread_id,
            items,
        })
    }

    fn lody_queue_enqueue(
        &self,
        params: ThreadQueueEnqueueParams,
    ) -> RpcResult<ThreadQueueEnqueueResult> {
        if params.text.trim().is_empty() {
            return Err(invalid());
        }
        validate_frozen_config(&params.frozen_config)?;
        let _admission = self.admit_thread(&params.thread_id)?;
        if self.thread(&params.thread_id)?.thread_kind == ThreadKind::BotHome {
            self.require_bots()?;
        }
        let queue_id = QueuedMessageId::new(format!("q-{}", Uuid::new_v4())).map_err(internal)?;
        let item = self
            .hub
            .storage
            .enqueue_thread_message(
                &queue_id,
                &params.thread_id,
                &params.text,
                &params.frozen_config,
                &params.attachments,
                now_ms(),
            )
            .map_err(lody_storage_error)?;
        let items = self
            .hub
            .storage
            .list_thread_queue(&params.thread_id)
            .map_err(lody_storage_error)?;
        self.lody
            .publish_queue_updated(params.thread_id, QueueUpdatedReason::Enqueued, items);
        Ok(ThreadQueueEnqueueResult { item })
    }

    fn lody_queue_edit(&self, params: ThreadQueueEditParams) -> RpcResult<ThreadQueueEditResult> {
        if params.text.trim().is_empty() {
            return Err(invalid());
        }
        validate_frozen_config(&params.frozen_config)?;
        let _admission = self.admit_thread(&params.thread_id)?;
        let result = self
            .hub
            .storage
            .edit_thread_queue_message(
                &params.thread_id,
                &params.queue_id,
                &params.text,
                &params.frozen_config,
                &params.attachments,
                now_ms(),
            )
            .map_err(lody_storage_error)?;
        // In-place edit: never sends/steers/interrupts; no-op save emits no broadcast.
        if result.changed {
            let items = self
                .hub
                .storage
                .list_thread_queue(&params.thread_id)
                .map_err(lody_storage_error)?;
            self.lody
                .publish_queue_updated(params.thread_id, QueueUpdatedReason::Edited, items);
        }
        Ok(result)
    }

    fn lody_queue_remove(
        &self,
        params: ThreadQueueRemoveParams,
    ) -> RpcResult<ThreadQueueRemoveResult> {
        let _admission = self.admit_thread(&params.thread_id)?;
        let removed = self
            .hub
            .storage
            .remove_thread_queue_message(&params.thread_id, &params.queue_id, now_ms())
            .map_err(lody_storage_error)?;
        if removed {
            let items = self
                .hub
                .storage
                .list_thread_queue(&params.thread_id)
                .map_err(lody_storage_error)?;
            self.lody
                .publish_queue_updated(params.thread_id, QueueUpdatedReason::Removed, items);
        }
        Ok(ThreadQueueRemoveResult { removed })
    }

    pub(super) fn schedule_queue_dispatch(self: &Arc<Self>, thread_id: ThreadId) {
        let state = self.clone();
        tokio::spawn(async move {
            if let Err(err) = state.dispatch_next_queued_message(&thread_id).await {
                eprintln!(
                    "hitchd: failed to auto-dispatch next queued message for {}: {}",
                    thread_id.0, err.message
                );
            }
        });
    }

    /// Atomically claims the idle session & workspace, pops the next queued message for
    /// `thread_id`, broadcasts `Dispatched` with the remaining queue snapshot, and starts the
    /// next turn using its `frozen_config`.
    /// If the thread or workspace is busy (409), returns `Ok(None)` quietly without popping the
    /// head item, emitting `TurnFailed`, or modifying `threads.status`.
    pub fn dispatch_next_queued_message<'a>(
        self: &'a Arc<Self>,
        thread_id: &'a ThreadId,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = RpcResult<Option<TurnId>>> + Send + 'a>>
    {
        Box::pin(async move {
            let Some(thread) = self
                .hub
                .storage
                .thread_for_dispatch(thread_id)
                .map_err(lody_storage_error)?
            else {
                return Ok(None);
            };
            if !self.bots_enabled && thread.thread_kind == ThreadKind::BotHome {
                return Ok(None);
            }
            let prelocked = match self.try_lock_session_and_workspace(&thread, true) {
                Ok(guards) => guards,
                Err(err) if err.code == 409 => return Ok(None),
                Err(err) => return Err(err),
            };
            let Some((item, remaining)) = self
                .hub
                .storage
                .claim_queued_message(thread_id, now_ms())
                .map_err(lody_storage_error)?
            else {
                return Ok(None);
            };
            self.lody.publish_queue_updated(
                thread_id.clone(),
                QueueUpdatedReason::Dispatched,
                remaining,
            );

            let overrides = PromptOverrides {
                mind_access_mode: BotMindAccessMode::ReadWrite,
                permission_mode: None,
                turn_id: None,
                frozen_config: Some(item.frozen_config),
                queue_id: Some(item.queue_id),
                attachments: item.attachments,
                is_continuation: false,
            };
            match self
                .prompt_with_locked_overrides(
                    thread_id.clone(),
                    Prompt::Text(item.text),
                    overrides,
                    Some(prelocked),
                )
                .await
            {
                Ok(turn_id) => Ok(Some(turn_id)),
                Err(err) if err.code == 409 => Ok(None),
                Err(err) => {
                    // Record failure cleanly instead of silently dropping the dispatched message.
                    let failed_turn = TurnId(Uuid::new_v4().to_string());
                    self.hub
                        .fail(
                            thread_id,
                            &failed_turn,
                            json!({
                                "message": err.message,
                                "stop_reason": "queued_dispatch_failed",
                            }),
                            now_ms(),
                        )
                        .map_err(lody_storage_error)?;
                    Err(err)
                }
            }
        })
    }

    // ------------------------------------------------------------------------
    // 2. Interrupted Turn Continuation Engine (Startup Recovery + 2 RPCs)
    // ------------------------------------------------------------------------

    fn lody_continuation_list(
        &self,
        params: TurnContinuationListParams,
    ) -> RpcResult<TurnContinuationListResult> {
        let continuations = self
            .hub
            .storage
            .list_turn_continuations(params.thread_id.as_ref())
            .map_err(internal)?;
        Ok(TurnContinuationListResult { continuations })
    }

    fn lody_continuation_cancel(
        &self,
        params: TurnContinuationCancelParams,
    ) -> RpcResult<TurnContinuationCancelResult> {
        let _admission = self.admit_thread(&params.thread_id)?;
        let reason = params.reason.as_deref().unwrap_or("user_cancelled");
        let cancelled = self.cancel_pending_continuations(&params.thread_id, reason)?;
        Ok(TurnContinuationCancelResult {
            cancelled: !cancelled.is_empty(),
        })
    }

    /// Cancels all pending continuations for `thread_id` (human priority: "the user wins")
    /// and broadcasts `event.turn_continuation_updated` with `reason = "cancelled"`.
    pub(super) fn cancel_pending_continuations(
        &self,
        thread_id: &ThreadId,
        reason: &str,
    ) -> RpcResult<Vec<TurnContinuationRecord>> {
        let cancelled = self
            .hub
            .storage
            .cancel_pending_continuation_for_thread(thread_id, Some(reason), now_ms())
            .map_err(internal)?;
        for record in &cancelled {
            self.lody
                .publish_continuation_updated(record.clone(), "cancelled");
        }
        Ok(cancelled)
    }

    /// Startup recovery hook executed after daemon state opens and local services bind.
    ///
    /// - Scans only threads with activity within `CONTINUATION_RECOVERY_WINDOW_MS` (30 min).
    /// - Never replays the interrupted turn: retires it with an interrupted `TurnFailed` event.
    /// - Schedules at most one visible `"continue"` turn via `Storage::schedule_turn_continuation`.
    /// - If the interrupted turn was itself a prior continuation (or already attempted), storage
    ///   marks it `Exhausted`, gateway broadcasts `reason: "exhausted"`, and never dispatches.
    pub fn recover_interrupted_turns_on_startup(
        self: &Arc<Self>,
    ) -> RpcResult<Vec<TurnContinuationRecord>> {
        self.recover_interrupted_turns_at(now_ms())
    }

    pub fn recover_interrupted_turns_at(
        self: &Arc<Self>,
        now: i64,
    ) -> RpcResult<Vec<TurnContinuationRecord>> {
        let cutoff_ms = now.saturating_sub(CONTINUATION_RECOVERY_WINDOW_MS);
        let threads = self.hub.storage.list_threads().map_err(internal)?;
        let mut records = Vec::new();

        for thread in threads {
            if (!self.bots_enabled && thread.thread_kind == ThreadKind::BotHome)
                || self.remote(&thread.origin_node_id)
            {
                continue;
            }
            // Active in-memory session cannot be an interrupted leftover from a prior process.
            let seat = super::events::is_room_seat(&thread.thread_id);
            if !seat && self.is_session_busy(&thread) {
                continue;
            }
            if thread.updated_at_ms < cutoff_ms {
                continue;
            }
            if !matches!(
                thread.status,
                ThreadStatus::Running | ThreadStatus::AwaitingPermission
            ) {
                continue;
            }

            // Seats share the Home lock. A turn must not unregister between the
            // event snapshot and the interruption decision.
            let live = seat.then(|| self.group_turns.lock().unwrap());
            let events = self
                .hub
                .storage
                .query_events_after(&thread.thread_id, 0, None)
                .map_err(internal)?;
            let Some((interrupted_turn_id, last_event_ms)) = find_unterminated_turn(&events) else {
                continue;
            };
            if last_event_ms < cutoff_ms
                || live
                    .as_ref()
                    .is_some_and(|turns| turns.contains_key(&interrupted_turn_id))
            {
                continue;
            }

            // Never replay the old turn: retire it explicitly as interrupted.
            self.hub
                .fail(
                    &thread.thread_id,
                    &interrupted_turn_id,
                    json!({
                        "stop_reason": "interrupted",
                        "interrupted": true,
                        "reason": "daemon_restarted",
                        "message": "Turn interrupted by daemon restart",
                    }),
                    now,
                )
                .map_err(internal)?;

            drop(live);
            // Home recovery cannot re-authorize Room turns or replay a claimed routine.
            if super::groups::room_scope(&interrupted_turn_id).is_some()
                || self.routine_name_for_turn(&interrupted_turn_id)?.is_some()
            {
                continue;
            }
            let record = self
                .hub
                .storage
                .schedule_turn_continuation(&thread.thread_id, &interrupted_turn_id, now)
                .map_err(lody_storage_error)?;

            match record.status {
                TurnContinuationStatus::Pending => {
                    self.lody
                        .publish_continuation_updated(record.clone(), "scheduled");
                    self.spawn_delayed_continuation(record.clone());
                }
                TurnContinuationStatus::Exhausted => {
                    self.lody
                        .publish_continuation_updated(record.clone(), "exhausted");
                }
                TurnContinuationStatus::Dispatched | TurnContinuationStatus::Cancelled => {}
            }
            records.push(record);
        }

        // Also re-arm any still-pending continuations created within the 30-minute window
        // (e.g., if a second restart happened before the short dispatch timer fired).
        for pending in self
            .hub
            .storage
            .list_pending_continuations()
            .map_err(internal)?
        {
            if pending.created_at_ms < cutoff_ms {
                continue;
            }
            if let Ok(Some(thread)) = self.hub.storage.get_thread(&pending.thread_id)
                && (self.bots_enabled || thread.thread_kind != ThreadKind::BotHome)
                && !self.remote(&thread.origin_node_id)
            {
                self.spawn_delayed_continuation(pending);
            }
        }

        Ok(records)
    }

    fn spawn_delayed_continuation(self: &Arc<Self>, record: TurnContinuationRecord) {
        let key = (record.thread_id.clone(), record.interrupted_turn_id.clone());
        {
            let mut scheduled = self.lody.scheduled_continuations.lock().unwrap();
            if !scheduled.insert(key.clone()) {
                return;
            }
        }
        let delay = *self.lody.continuation_dispatch_delay.lock().unwrap();
        let weak = Arc::downgrade(self);
        let mut shutdown = self.mesh.subscribe_shutdown();
        tokio::spawn(async move {
            tokio::select! {
                _ = shutdown.changed() => {
                    if let Some(state) = weak.upgrade() {
                        state.lody.scheduled_continuations.lock().unwrap().remove(&key);
                    }
                    return;
                }
                _ = tokio::time::sleep(delay) => {}
            }

            let Some(state) = weak.upgrade() else {
                return;
            };
            let result = state
                .execute_pending_continuation(&record.thread_id, &record.interrupted_turn_id)
                .await;
            state.lody.scheduled_continuations.lock().unwrap().remove(&key);
            if let Err(err) = result {
                eprintln!(
                    "hitchd: continuation dispatch skipped/failed for thread {}: {}",
                    record.thread_id.0, err.message
                );
            }
        });
    }

    pub async fn execute_pending_continuation(
        self: &Arc<Self>,
        thread_id: &ThreadId,
        interrupted_turn_id: &TurnId,
    ) -> RpcResult<Option<TurnId>> {
        // Verify thread still exists and no human turn took over.
        let Some(thread) = self.hub.storage.get_thread(thread_id).map_err(internal)? else {
            return Ok(None);
        };
        if self.active_turn(&thread).is_some() {
            let _ = self.cancel_pending_continuations(thread_id, "thread_busy");
            return Ok(None);
        }

        // Acquire exclusive session + workspace ownership BEFORE marking dispatched.
        // If a concurrent human prompt or another turn owns the session/workspace (409),
        // cancel/skip cleanly (human wins) without emitting TurnFailed or touching thread status.
        let prelocked = match self.try_lock_session_and_workspace(&thread, false) {
            Ok(guards) => guards,
            Err(err) if err.code == 409 => {
                let _ = self.cancel_pending_continuations(thread_id, "thread_busy");
                return Ok(None);
            }
            Err(err) => return Err(err),
        };

        // Pre-allocate continuation_turn_id and atomically transition Pending -> Dispatched.
        // If human already cancelled or sent a message, storage returns Ok(None) and we abort.
        let continuation_turn_id = TurnId(Uuid::new_v4().to_string());
        let Some(dispatched) = self
            .hub
            .storage
            .mark_continuation_dispatched(
                thread_id,
                interrupted_turn_id,
                &continuation_turn_id,
                now_ms(),
            )
            .map_err(internal)?
        else {
            return Ok(None);
        };

        self.lody
            .publish_continuation_updated(dispatched, "dispatched");

        let overrides = PromptOverrides {
            mind_access_mode: BotMindAccessMode::ReadOnly,
            permission_mode: None,
            turn_id: Some(continuation_turn_id.clone()),
            frozen_config: None,
            queue_id: None,
            attachments: Vec::new(),
            is_continuation: true,
        };
        match self
            .prompt_with_locked_overrides(
                thread_id.clone(),
                Prompt::Text("continue".to_owned()),
                overrides,
                Some(prelocked),
            )
            .await
        {
            Ok(turn_id) => Ok(Some(turn_id)),
            Err(err) if err.code == 409 => Ok(None),
            Err(err) => {
                self.hub
                    .fail(
                        thread_id,
                        &continuation_turn_id,
                        json!({
                            "message": err.message,
                            "stop_reason": "continuation_dispatch_failed",
                            "continuation": true,
                        }),
                        now_ms(),
                    )
                    .map_err(lody_storage_error)?;
                Err(err)
            }
        }
    }

    // ------------------------------------------------------------------------
    // 3. ACP Capability Refresh (Anti-Degradation + In-Memory env_fingerprint)
    // ------------------------------------------------------------------------

    pub(super) async fn lody_capabilities_refresh(
        &self,
        params: AgentCapabilitiesRefreshParams,
    ) -> RpcResult<AgentCapabilitiesRefreshResult> {
        if let Some(ref node_id) = params.node_id {
            self.local(node_id)?;
        }

        // Reads during warmup can immediately use disk. Forced refreshes serialize
        // the read/probe/commit sequence so an older probe cannot win a race.
        let guard = if params.force {
            Some(self.lody.capability_refresh.lock().await)
        } else {
            self.lody.capability_refresh.try_lock().ok()
        };
        let mut catalogs = self.read_catalogs();
        let config = self.registry.config();
        let all_slots = self.registry.all_slot_configs();
        let target_slots: Vec<NodeAgentSlotConfig> = match params.adapter_slot.as_deref() {
            Some(filter) => {
                let filter = filter.trim();
                if filter.is_empty() {
                    return Err(invalid());
                }
                let matched: Vec<_> = all_slots
                    .into_iter()
                    .filter(|s| canonical_adapter_slot(&s.adapter) == filter)
                    .collect();
                if matched.is_empty() {
                    return Err(error(404, "Unknown adapter slot"));
                }
                matched
            }
            None => all_slots,
        };

        let existing_map: HashMap<String, CachedAgentCapability> = self
            .hub
            .storage
            .list_acp_capability_cache()
            .map_err(internal)?
            .into_iter()
            .map(|entry| (entry.adapter_slot.clone(), entry))
            .collect();

        struct PendingSlotProbe {
            slot: NodeAgentSlotConfig,
            slot_key: String,
            env_fingerprint: [u8; 32],
            retain_details: bool,
            existing: Option<CachedAgentCapability>,
        }

        let probe_provider = self.lody.capability_probe.lock().unwrap().clone();
        let targets_builtin = target_slots.iter().any(|s| s.adapter == AdapterKind::BuiltinPi);
        let builtin_pi_models_revision = targets_builtin.then(|| self.builtin_pi_models_revision()).flatten();
        let mut entries = Vec::with_capacity(target_slots.len());
        let mut degraded_slots = Vec::new();
        let mut pending_probes = Vec::new();
        let now = now_ms();

        for slot in target_slots {
            let slot_key = canonical_adapter_slot(&slot.adapter);
            if !slot.enabled && probe_provider.is_none() {
                entries.push(self.catalog_entry(&slot, self.registry.local_models(&slot.adapter)));
                continue;
            }
            let raw_env = slot_raw_extra_env(&config, &slot.adapter);
            let models_rev = (slot.adapter == AdapterKind::BuiltinPi)
                .then_some(builtin_pi_models_revision)
                .flatten();
            let env_fingerprint = compute_slot_env_fingerprint(
                config.config_revision,
                &slot,
                raw_env,
                models_rev,
            );
            let existing = existing_map.get(&slot_key);
            let lookup_input = LaunchProbeInput {
                adapter_slot: slot_key.clone(),
                capability_source_version: existing
                    .map(|c| c.capability_source_version.clone())
                    .unwrap_or_default(),
                env_fingerprint,
            };

            let stale_reason = self.lody.capability_cache_guard.cache_stale_reason(
                existing,
                &lookup_input,
                now,
                DEFAULT_CAPABILITY_TTL_MS,
            );

            if !params.force
                && stale_reason.is_none()
                && let Some(cached) = existing
                && (probe_provider.is_some() || complete_catalog(cached, &catalogs))
            {
                entries.push(cached_entry(cached.clone(), &catalogs));
                continue;
            }

            pending_probes.push(PendingSlotProbe {
                slot,
                slot_key,
                env_fingerprint,
                retain_details: !matches!(
                    stale_reason,
                    Some("launch-env-changed" | "source-version-mismatch")
                ),
                existing: existing.cloned(),
            });
        }

        if !pending_probes.is_empty() {
            let batch_inputs: Vec<(NodeAgentSlotConfig, Option<CachedAgentCapability>)> =
                pending_probes
                    .iter()
                    .map(|p| (p.slot.clone(), p.existing.clone()))
                    .collect();
            let mut probed_map = if let Some(provider) = probe_provider {
                provider
                    .probe_slots(&self.registry, &batch_inputs)
                    .await
                    .into_iter()
                    .map(|(key, row)| (key, cached_entry(row, &catalogs)))
                    .collect()
            } else {
                self.probe_catalogs(&batch_inputs, guard.is_none()).await?
            };
            if config.config_revision != self.registry.config().config_revision
                || (targets_builtin && builtin_pi_models_revision != self.builtin_pi_models_revision())
            {
                return Err(error(409, "Agent settings changed during discovery"));
            }
            let mut changed = false;

            for pending in pending_probes {
                let mut candidate = probed_map.remove(&pending.slot_key).unwrap_or_else(|| {
                    let mut entry = build_cached_capability(
                        pending.slot_key.clone(),
                        pending
                            .existing
                            .as_ref()
                            .map(|c| c.capability_source_version.clone())
                            .unwrap_or_else(|| "unknown".to_owned()),
                        Vec::new(),
                        Vec::new(),
                        false,
                        now_ms(),
                    );
                    entry.stale_reason = Some("probe_missing".to_owned());
                    cached_entry(entry, &catalogs)
                });
                if pending.retain_details
                    && let Some(old) = catalogs.get(&pending.slot_key)
                    && pending.existing.as_ref() == Some(&old.cached)
                    && candidate.capability_source_version == old.capability_source_version
                {
                    retain_details(&mut candidate, old);
                }
                let reason = candidate.stale_reason.as_deref()
                    .map(|s| self.redactor.redact_diagnostic(s));
                candidate.cached.stale_reason.clone_from(&reason);
                let failed = candidate.models.is_empty() || candidate.authority == CapabilityAuthority::Degraded;
                if let Some(previous) = pending.existing.as_ref().filter(|c| !c.models.is_empty())
                    && (failed || guard.is_none())
                {
                    let mut kept = cached_entry(previous.clone(), &catalogs);
                    retain_models(&mut kept, candidate);
                    if failed && guard.is_some() {
                        kept.cached.stale_reason = reason.or_else(|| Some("empty-model-catalog".into()));
                        degraded_slots.push(pending.slot_key);
                    }
                    entries.push(kept);
                    continue;
                }
                if guard.is_none() {
                    entries.push(candidate);
                    continue;
                }
                let probe_input = LaunchProbeInput {
                    adapter_slot: pending.slot_key.clone(),
                    capability_source_version: candidate.capability_source_version.clone(),
                    env_fingerprint: pending.env_fingerprint,
                };
                let merge = self.lody.capability_cache_guard.record_probe_result(
                    &probe_input,
                    candidate.cached,
                    pending.existing.as_ref(),
                );

                let final_entry = if merge.should_persist {
                    self.hub
                        .storage
                        .upsert_acp_capability_cache(&merge.entry)
                        .map_err(internal)?
                        .entry
                } else {
                    merge.entry
                };

                let is_degraded = merge.probe_failed
                    || final_entry.authority == CapabilityAuthority::Degraded
                    || degraded_catalog_reason(
                        &final_entry.models,
                        &final_entry.modes,
                        final_entry.has_model_select,
                    )
                    .is_some();
                if is_degraded {
                    degraded_slots.push(pending.slot_key);
                }
                candidate.cached = final_entry;
                if candidate.model_info.is_some() && !candidate.models.is_empty() {
                    catalogs.insert(candidate.adapter_slot.clone(), candidate.clone());
                    changed = true;
                }
                entries.push(candidate);
            }
            if changed {
                self.save_catalogs(&catalogs)?;
            }
        }

        entries.sort_by(|a, b| a.adapter_slot.cmp(&b.adapter_slot));
        degraded_slots.sort();
        degraded_slots.dedup();
        Ok(AgentCapabilitiesRefreshResult {
            entries,
            degraded_slots,
        })
    }

    // ------------------------------------------------------------------------
    // 4. Bot Mind Git History, Safe Rollback & Frozen Session Lifecycle
    // ------------------------------------------------------------------------

    pub(super) fn freeze_bot_mind_for_thread(
        &self,
        thread: &ThreadSummary,
        session: &Session,
        profile: Option<&str>,
        adapter: &AdapterKind,
        permission_mode: PermissionMode,
        (model, effort): (Option<&str>, Option<&str>),
    ) -> RpcResult<String> {
        let (ThreadKind::BotHome, Some(bot_id)) = (&thread.thread_kind, &thread.bot_id) else {
            return Ok(String::new());
        };
        let bot = self
            .bots
            .get_bot(bot_id)
            .map_err(lody_bot_error)?
            .ok_or_else(|| error(404, "Unknown bot"))?;
        // A copied bot_id (e.g. a handoff) does not transfer ownership of the home thread.
        if bot.host_node_id != *self.mesh.identity.node_id()
            || bot.home_thread_id.as_ref() != Some(&thread.thread_id)
        {
            return Ok(String::new());
        }
        if self.remote(&thread.origin_node_id) {
            hitchd_orchestrator::bot_host::assert_node_visible(&bot, &thread.origin_node_id)
                .map_err(lody_bot_error)?;
        }
        // Refresh at the turn boundary. The router still rejects mid-turn revocations.
        if let Some((_, Some(router))) = &*session.tool_broker.lock().unwrap() {
            router.refresh_visibility(&bot);
        }
        let binding_key = format!(
            "profile={}|host={}|adapter={}|mode={}|model={}|effort={}",
            profile.unwrap_or(&bot.default_profile.0),
            bot.host_node_id.0,
            canonical_adapter_slot(adapter),
            canonical_permission_mode(permission_mode),
            model.unwrap_or(""),
            effort.unwrap_or(""),
        );
        let (snapshot, mistakes) = self
            .bots
            .freeze_progressive_mind_session(&bot, &thread.thread_id.0, &binding_key)
            .map_err(lody_bot_error)?;
        let Some(mistakes) = mistakes else {
            return Ok(String::new());
        };
        let bindings: Vec<_> = self
            .hub
            .storage
            .list_bot_device_bindings(bot_id)
            .map_err(internal)?
            .into_iter()
            .filter(|binding| bot.visible_nodes.contains(&binding.node_id))
            .map(|binding| {
                format!(
                    "{} | {} | {} | {} | {} | {}",
                    binding.binding_id.0,
                    binding.node_id.0,
                    binding.platform_tag,
                    binding.role_label,
                    hitchd_orchestrator::bot_mind::workspace_strategy_label(
                        binding.workspace_strategy
                    ),
                    binding.local_path
                )
            })
            .collect();
        if bindings.is_empty()
            && snapshot.soul_md.is_empty()
            && snapshot.memory_md.is_empty()
            && snapshot.topic_files.is_empty()
            && mistakes.is_empty()
        {
            return Ok(String::new());
        }
        use hitchd_orchestrator::bot_mind::{
            DEFAULT_L0_MAX_BYTES, DEFAULT_L1_MAX_BYTES, ProgressiveContextBuilder,
        };
        let mut data = ProgressiveContextBuilder::render_cold_start(
            &snapshot,
            &mistakes,
            &bindings,
            &self.redactor,
        );
        const OPEN: &str = "<bot_mind>\n";
        const CLOSE: &str = "</bot_mind>\n";
        let budget = DEFAULT_L0_MAX_BYTES + DEFAULT_L1_MAX_BYTES - OPEN.len() - CLOSE.len();
        while data.len() > budget {
            data.pop();
        }
        Ok(format!("{OPEN}{data}{CLOSE}"))
    }

    pub(super) fn release_bot_mind_for_thread(&self, thread_id: &ThreadId) {
        if let Ok(Some(thread)) = self.hub.storage.get_thread(thread_id)
            && let Some(ref bot_id) = thread.bot_id
        {
            self.bots.release_mind_session(bot_id, &thread_id.0);
        }
    }

    pub(super) fn bot_mind_access_mode_for_local(
        &self,
        bot_id: &BotId,
    ) -> RpcResult<BotMindAccessMode> {
        let bot = self
            .bots
            .get_bot(bot_id)
            .map_err(lody_bot_error)?
            .ok_or_else(|| error(404, "Unknown bot"))?;
        if bot.host_node_id == *self.mesh.identity.node_id() {
            Ok(BotMindAccessMode::ReadWrite)
        } else {
            Ok(BotMindAccessMode::ReadOnly)
        }
    }

    pub(super) async fn lody_bot_mind_put_with_access(
        &self,
        params: BotMindUpdateParams,
        access_mode: BotMindAccessMode,
    ) -> RpcResult<BotMindDocuments> {
        let bot_id = params.bot_id.clone();
        let bots = self.bots.clone();
        let docs = tokio::task::spawn_blocking(move || {
            bots.put_mind_checked(params, access_mode, now_ms())
        })
        .await
        .map_err(internal)?
        .map_err(lody_bot_error)?;
        self.publish_mind_update(&bot_id)?;
        Ok(docs)
    }

    pub(super) fn publish_mind_update(&self, bot_id: &BotId) -> RpcResult<()> {
        if let Some(bot) = self.hub.storage.get_bot(bot_id).map_err(internal)?
            && bot.sleep_status == BotSleepStatus::Awake
        {
            self.record_and_broadcast_op("bot", &bot.bot_id.0, "upsert", json!(bot))?;
            if let Some(saved) = self.hub.storage.get_bot(bot_id).map_err(internal)? {
                self.bots.publish_update(saved);
            }
        }
        Ok(())
    }

    pub(super) async fn lody_bot_mind_history(
        &self,
        params: BotMindHistoryParams,
    ) -> RpcResult<BotMindHistoryResult> {
        let bots = self.bots.clone();
        tokio::task::spawn_blocking(move || bots.mind_history(&params.bot_id, params.limit))
            .await
            .map_err(internal)?
            .map_err(lody_bot_error)
    }

    async fn lody_bot_mind_rollback(
        &self,
        params: BotMindRollbackParams,
    ) -> RpcResult<BotMindRollbackResult> {
        validate_mind_commit_oid(&params.commit_oid)
            .map_err(|err| lody_bot_error(OrchestratorError::BotMind(err)))?;
        let access_mode = self.bot_mind_access_mode_for_local(&params.bot_id)?;
        self.lody_bot_mind_rollback_with_access(params, access_mode)
            .await
    }

    pub(super) async fn lody_bot_mind_rollback_with_access(
        &self,
        params: BotMindRollbackParams,
        access_mode: BotMindAccessMode,
    ) -> RpcResult<BotMindRollbackResult> {
        let bot_id = params.bot_id.clone();
        let commit_oid = params.commit_oid.clone();
        let bots = self.bots.clone();
        let result = tokio::task::spawn_blocking(move || {
            bots.rollback_mind(&bot_id, &commit_oid, access_mode, now_ms())
        })
        .await
        .map_err(internal)?
        .map_err(lody_bot_error)?;
        self.publish_mind_update(&params.bot_id)?;
        Ok(result)
    }
}

pub(super) fn lody_bot_error(err: OrchestratorError) -> JsonRpcError {
    match err {
        OrchestratorError::BotMind(BotMindError::ReadOnlyAccessDenied) => {
            error(403, "Read-only access denied for bot mind mutation")
        }
        OrchestratorError::BotMind(BotMindError::CommitNotFound(oid)) => {
            error(404, &format!("Unknown bot mind commit: {oid}"))
        }
        OrchestratorError::BotMind(BotMindError::SecretDetected) => error(-32602, "SecretDetected"),
        OrchestratorError::BotMind(BotMindError::ForgottenFactBlocked { .. }) => {
            error(409, "ForgottenFactBlocked")
        }
        OrchestratorError::BotMind(BotMindError::Invalid(msg)) => error(-32602, msg),
        OrchestratorError::Invalid(msg) if msg.contains("not found") || msg.contains("unknown") => {
            error(404, msg)
        }
        OrchestratorError::Invalid(msg) => error(-32602, msg),
        other => internal(other),
    }
}
