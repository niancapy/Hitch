//! Hitch v2.2 Lody gateway runtime:
//! 1. Frozen-config, in-place editable per-thread message queue (4 RPCs + auto-dispatch + broadcast).
//! 2. Interrupted-turn at-most-once continuation recovery engine (never replay old turn, human wins).
//! 3. Local ACP capability refresh with anti-degradation & in-memory `env_fingerprint` (Wave 3 W2A seam).
//! 4. Bot mind Git history & non-destructive rollback adapter (Wave 3 W2B seam).

use super::{
    GatewayState, RpcResult, now_ms,
    rpc::{encode, error, internal, invalid},
    runtime::PromptOverrides,
    workspace::Prompt,
};
use async_trait::async_trait;
use hitchd_acp::{
    config::HitchHomePaths,
    probe::DefaultProbeRunner,
    process_cage::{ManagedCommandSpec, ProcessCageError, StdioMode, spawn_and_capture},
    registry::NodeAgentRegistry,
};
use hitchd_orchestrator::OrchestratorError;
use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, StorageError};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::broadcast;
use uuid::Uuid;

/// Startup recovery window for interrupted turns (30 minutes).
/// Historical stalls older than this window are never auto-continued.
pub const CONTINUATION_RECOVERY_WINDOW_MS: i64 = 30 * 60 * 1000;

const DEFAULT_CONTINUATION_DISPATCH_DELAY: Duration = Duration::from_millis(250);
const DEFAULT_MIND_HISTORY_LIMIT: usize = 50;
const MAX_MIND_HISTORY_LIMIT: usize = 500;
const GIT_CMD_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_BOT_ID_LEN: usize = 128;

// ============================================================================
// Wave 3 Swap Seams (W2A CapabilityCacheGuard & W2B BotMindStore)
// ============================================================================

/// Probe seam for `agent.capabilities_refresh`.
///
/// **Wave 3 W2A Integration Point**:
/// Replace `DefaultCapabilityProbeProvider` (and the in-memory `env_fingerprint`
/// bookkeeping in `LodyRuntime`) with `hitchd_acp::CapabilityCacheGuard` once
/// Wave 2A lands.
#[async_trait]
pub trait CapabilityProbeProvider: Send + Sync {
    async fn probe_slot(
        &self,
        registry: &NodeAgentRegistry,
        slot: &NodeAgentSlotConfig,
        existing_cache: Option<&CachedAgentCapability>,
    ) -> CachedAgentCapability;
}

/// Default Wave 2C capability probe provider backed by `NodeAgentRegistry::probe_all_agents`.
pub struct DefaultCapabilityProbeProvider;

#[async_trait]
impl CapabilityProbeProvider for DefaultCapabilityProbeProvider {
    async fn probe_slot(
        &self,
        registry: &NodeAgentRegistry,
        slot: &NodeAgentSlotConfig,
        existing_cache: Option<&CachedAgentCapability>,
    ) -> CachedAgentCapability {
        let slot_key = canonical_adapter_slot(&slot.adapter);
        let probes = registry.probe_all_agents(&DefaultProbeRunner, None).await;
        let probe = probes.into_iter().find(|p| p.adapter == slot.adapter);
        let probed_at_ms = now_ms();

        let Some(probe) = probe else {
            return CachedAgentCapability {
                adapter_slot: slot_key,
                capability_source_version: existing_cache
                    .map(|c| c.capability_source_version.clone())
                    .unwrap_or_else(|| "unknown".to_owned()),
                models: Vec::new(),
                modes: Vec::new(),
                has_model_select: false,
                authority: CapabilityAuthority::Degraded,
                stale_reason: Some("probe_missing".to_owned()),
                probed_at_ms,
            };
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
            return CachedAgentCapability {
                adapter_slot: slot_key,
                capability_source_version: version,
                models: Vec::new(),
                modes: Vec::new(),
                has_model_select: false,
                authority: CapabilityAuthority::Degraded,
                stale_reason: Some(reason),
                probed_at_ms,
            };
        }

        let mut models = Vec::new();
        if let Some(default_model) = slot.default_model.as_deref().map(str::trim)
            && !default_model.is_empty()
        {
            models.push(default_model.to_owned());
        }
        if slot.adapter == AdapterKind::BuiltinPi {
            let snapshot = registry.build_settings_snapshot("local", "0.0.0", 0.0, Vec::new());
            for provider in snapshot.builtin_pi_providers {
                for model_id in provider.models {
                    let fq = if model_id.contains('/') {
                        model_id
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
                    | AdapterKind::Claude
                    | AdapterKind::BuiltinPi
                    | AdapterKind::SystemPi
            );

        CachedAgentCapability {
            adapter_slot: slot_key,
            capability_source_version: version,
            models,
            modes: vec![
                "read_only".to_owned(),
                "ask".to_owned(),
                "auto".to_owned(),
            ],
            has_model_select,
            authority: CapabilityAuthority::Authoritative,
            stale_reason: None,
            probed_at_ms,
        }
    }
}

/// History & rollback seam for `bot.mind_history` and `bot.mind_rollback`.
///
/// **Wave 3 W2B Integration Point**:
/// Replace `LocalGitBotMindHistoryAdapter` with a thin wrapper forwarding to
/// `hitchd_orchestrator::bot_mind::BotMindStore::{history, rollback, has_frozen_session}`
/// once Wave 2B lands.
#[async_trait]
pub trait BotMindHistoryAdapter: Send + Sync {
    async fn history(
        &self,
        bot_id: &BotId,
        limit: usize,
        session_frozen: bool,
    ) -> RpcResult<BotMindHistoryResult>;

    async fn rollback(
        &self,
        bot_id: &BotId,
        commit_oid: &str,
        session_frozen: bool,
    ) -> RpcResult<BotMindRollbackResult>;
}

/// Wave 2C local Git-backed fallback implementation for `BotMindHistoryAdapter`.
/// Uses `ManagedChild` (`spawn_and_capture`) exclusively so Windows spawns zero console windows.
pub struct LocalGitBotMindHistoryAdapter {
    mind_root: PathBuf,
    redactor: SecretRedactor,
}

impl LocalGitBotMindHistoryAdapter {
    pub fn new(mind_root: PathBuf, redactor: SecretRedactor) -> Self {
        Self {
            mind_root,
            redactor,
        }
    }

    fn bot_dir(&self, bot_id: &BotId) -> RpcResult<PathBuf> {
        validate_safe_bot_id(&bot_id.0)?;
        let bots_dir = self.mind_root.join("bots");
        ensure_not_symlink(&bots_dir)?;
        let dir = bots_dir.join(&bot_id.0);
        ensure_not_symlink(&dir)?;
        Ok(dir)
    }

    async fn run_git(&self, cwd: &Path, args: &[&str]) -> RpcResult<(i32, String, String)> {
        let spec = ManagedCommandSpec::new("git")
            .cwd(cwd)
            .args(args.iter().copied())
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(StdioMode::Null);
        let output = spawn_and_capture(spec, GIT_CMD_TIMEOUT)
            .await
            .map_err(|err| match err {
                ProcessCageError::Timeout(_) => error(504, "Git operation timed out"),
                other => internal(other),
            })?;
        let code = output.status.code().unwrap_or(-1);
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        Ok((code, stdout, stderr))
    }
}

#[async_trait]
impl BotMindHistoryAdapter for LocalGitBotMindHistoryAdapter {
    async fn history(
        &self,
        bot_id: &BotId,
        limit: usize,
        session_frozen: bool,
    ) -> RpcResult<BotMindHistoryResult> {
        let dir = self.bot_dir(bot_id)?;
        if !dir.join(".git").exists() {
            return Ok(BotMindHistoryResult {
                bot_id: bot_id.clone(),
                session_frozen,
                commits: Vec::new(),
            });
        }
        let limit_str = limit.to_string();
        let (code, stdout, stderr) = self
            .run_git(
                &dir,
                &[
                    "log",
                    "-n",
                    &limit_str,
                    "--format=%x1e%H%x1f%ct%x1f%s",
                    "--name-only",
                ],
            )
            .await?;
        if code != 0 {
            // An initialized repo with zero commits returns exit code 128.
            if stderr.contains("does not have any commits yet") {
                return Ok(BotMindHistoryResult {
                    bot_id: bot_id.clone(),
                    session_frozen,
                    commits: Vec::new(),
                });
            }
            return Err(error(500, "Failed to read bot mind git history"));
        }

        let mut commits = Vec::new();
        for chunk in stdout.split('\x1e') {
            let chunk = chunk.trim();
            if chunk.is_empty() {
                continue;
            }
            let mut lines = chunk.lines();
            let Some(header) = lines.next() else {
                continue;
            };
            let mut parts = header.splitn(3, '\x1f');
            let Some(oid) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let ts_secs = parts
                .next()
                .and_then(|s| s.trim().parse::<i64>().ok())
                .unwrap_or(0);
            let message = parts.next().unwrap_or_default().trim();
            let changed_paths: Vec<String> = lines
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(|path| self.redactor.redact_str(path))
                .collect();
            commits.push(BotMindCommitSummary {
                commit_oid: oid.to_owned(),
                message: self.redactor.redact_str(message),
                timestamp_ms: ts_secs.saturating_mul(1000),
                changed_paths,
            });
        }

        Ok(BotMindHistoryResult {
            bot_id: bot_id.clone(),
            session_frozen,
            commits,
        })
    }

    async fn rollback(
        &self,
        bot_id: &BotId,
        commit_oid: &str,
        session_frozen: bool,
    ) -> RpcResult<BotMindRollbackResult> {
        validate_commit_oid(commit_oid)?;
        let dir = self.bot_dir(bot_id)?;
        if !dir.join(".git").exists() {
            return Err(error(404, "Bot mind history repository not initialized"));
        }

        let rev_spec = format!("{commit_oid}^{{commit}}");
        let (code, resolved_stdout, _) = self
            .run_git(&dir, &["rev-parse", "--verify", "--quiet", &rev_spec])
            .await?;
        if code != 0 {
            return Err(error(404, "Unknown bot mind commit"));
        }
        let resolved_oid = resolved_stdout.trim().to_owned();
        if resolved_oid.is_empty() {
            return Err(error(404, "Unknown bot mind commit"));
        }

        // Remove tracked files before restoring target commit snapshot so files added
        // after `resolved_oid` do not linger, while preserving non-destructive Git history.
        let (rm_code, _, _) = self
            .run_git(&dir, &["rm", "-rf", "--ignore-unmatch", "."])
            .await?;
        if rm_code != 0 {
            return Err(error(500, "Failed to stage mind rollback cleanup"));
        }

        let (co_code, _, _) = self
            .run_git(
                &dir,
                &["-c", "core.autocrlf=false", "checkout", &resolved_oid, "--", "."],
            )
            .await?;
        if co_code != 0 {
            // Best-effort restore HEAD working tree on checkout failure.
            let _ = self.run_git(&dir, &["checkout", "HEAD", "--", "."]).await;
            return Err(error(500, "Failed to restore mind files from commit"));
        }

        let short_oid: String = resolved_oid.chars().take(12).collect();
        let commit_msg = format!("rollback mind to {short_oid}");
        let (commit_code, _, _) = self
            .run_git(
                &dir,
                &[
                    "-c",
                    "user.name=Hitch",
                    "-c",
                    "user.email=hitch@local",
                    "commit",
                    "--allow-empty",
                    "-m",
                    &commit_msg,
                ],
            )
            .await?;
        if commit_code != 0 {
            return Err(error(500, "Failed to commit bot mind rollback"));
        }

        let (head_code, head_stdout, _) = self.run_git(&dir, &["rev-parse", "HEAD"]).await?;
        if head_code != 0 {
            return Err(error(500, "Failed to read rollback commit OID"));
        }
        let new_commit_oid = head_stdout.trim().to_owned();

        Ok(BotMindRollbackResult {
            bot_id: bot_id.clone(),
            rolled_back_to: resolved_oid,
            new_commit_oid,
            session_frozen,
        })
    }
}

// ============================================================================
// LodyRuntime State
// ============================================================================

pub(super) struct LodyRuntime {
    queue_updates: broadcast::Sender<QueueUpdatedNotification>,
    continuation_updates: broadcast::Sender<TurnContinuationUpdatedNotification>,
    /// Pure in-memory process state: `adapter_slot -> env_fingerprint`.
    /// Intentionally empty on every daemon startup to enforce restart first-probe.
    probed_env_fingerprints: Mutex<HashMap<String, String>>,
    /// Deduplicates in-flight delayed continuation dispatchers in this process.
    scheduled_continuations: Mutex<HashSet<(ThreadId, TurnId)>>,
    continuation_dispatch_delay: Mutex<Duration>,
    capability_probe: Mutex<Arc<dyn CapabilityProbeProvider>>,
    mind_history: Mutex<Arc<dyn BotMindHistoryAdapter>>,
}

impl LodyRuntime {
    pub(super) fn new(home: &HitchHomePaths, redactor: SecretRedactor) -> Self {
        Self {
            queue_updates: broadcast::channel(128).0,
            continuation_updates: broadcast::channel(128).0,
            probed_env_fingerprints: Mutex::default(),
            scheduled_continuations: Mutex::default(),
            continuation_dispatch_delay: Mutex::new(DEFAULT_CONTINUATION_DISPATCH_DELAY),
            capability_probe: Mutex::new(Arc::new(DefaultCapabilityProbeProvider)),
            mind_history: Mutex::new(Arc::new(LocalGitBotMindHistoryAdapter::new(
                home.mind_dir(),
                redactor,
            ))),
        }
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
        "codex" => Ok(AdapterKind::Codex),
        "antigravity" => Ok(AdapterKind::Antigravity),
        "claude" => Ok(AdapterKind::Claude),
        _ => Err(invalid()),
    }
}

pub(super) fn parse_permission_mode_str(raw: &str) -> RpcResult<PermissionMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "read_only" => Ok(PermissionMode::ReadOnly),
        "ask" => Ok(PermissionMode::Ask),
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

fn validate_safe_bot_id(value: &str) -> RpcResult<()> {
    if value.is_empty()
        || value.len() > MAX_BOT_ID_LEN
        || value == "."
        || value == ".."
        || value.contains('/')
        || value.contains('\\')
        || value.contains("..")
        || value.chars().any(char::is_control)
        || !value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(invalid());
    }
    Ok(())
}

fn validate_commit_oid(oid: &str) -> RpcResult<()> {
    if !(4..=64).contains(&oid.len()) || !oid.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    Ok(())
}

fn ensure_not_symlink(path: &Path) -> RpcResult<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(error(403, "Symlink path not permitted")),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(internal(err)),
    }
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

fn compute_env_fingerprint(
    config_revision: u64,
    slot: &NodeAgentSlotConfig,
    extra_env: Option<&BTreeMap<String, String>>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"hitch-lody-cap-fp-v1:");
    hasher.update(config_revision.to_le_bytes());
    hasher.update(canonical_adapter_slot(&slot.adapter).as_bytes());
    hasher.update([u8::from(slot.enabled)]);
    if let Some(ref bin) = slot.binary_path {
        hasher.update(b"bin:");
        hasher.update(bin.as_bytes());
    }
    if let Some(ref provider) = slot.default_provider {
        hasher.update(b"prov:");
        hasher.update(provider.as_bytes());
    }
    if let Some(ref model) = slot.default_model {
        hasher.update(b"model:");
        hasher.update(model.as_bytes());
    }
    if let Some(ref effort) = slot.default_effort {
        hasher.update(b"effort:");
        hasher.update(effort.as_bytes());
    }
    for arg in &slot.args {
        hasher.update(b"arg:");
        hasher.update(arg.as_bytes());
    }
    if let Some(extra_env) = extra_env {
        for (k, v) in extra_env {
            hasher.update(b"env:");
            hasher.update(k.as_bytes());
            hasher.update(b"=");
            // Hash secret values into the in-memory digest without persisting plaintext.
            let val_digest = Sha256::digest(v.as_bytes());
            hasher.update(val_digest);
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        hasher.update(b"PATH:");
        hasher.update(path_var.to_string_lossy().as_bytes());
    }
    hex::encode(hasher.finalize())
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

    /// Replaces the capability probe provider (Wave 3 W2A seam & deterministic tests).
    pub fn set_capability_probe_provider(&self, provider: Arc<dyn CapabilityProbeProvider>) {
        *self.lody.capability_probe.lock().unwrap() = provider;
    }

    /// Replaces the Bot mind Git history adapter (Wave 3 W2B seam & deterministic tests).
    pub fn set_bot_mind_history_adapter(&self, adapter: Arc<dyn BotMindHistoryAdapter>) {
        *self.lody.mind_history.lock().unwrap() = adapter;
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
        self.thread(&params.thread_id)?;
        let queue_id =
            QueuedMessageId::new(format!("q-{}", Uuid::new_v4())).map_err(internal)?;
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
        self.thread(&params.thread_id)?;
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
        self.thread(&params.thread_id)?;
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

    /// Atomically pops the next queued message for `thread_id`, broadcasts `Dispatched`
    /// with the remaining queue snapshot, and starts the next turn using its `frozen_config`.
    pub fn dispatch_next_queued_message<'a>(
        self: &'a Arc<Self>,
        thread_id: &'a ThreadId,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = RpcResult<Option<TurnId>>> + Send + 'a>>
    {
        Box::pin(async move {
            let thread = self.thread(thread_id)?;
            if self.active_turn(&thread).is_some() {
                return Ok(None);
            }
            let Some(item) = self
                .hub
                .storage
                .pop_next_queued_message(thread_id, now_ms())
                .map_err(lody_storage_error)?
            else {
                return Ok(None);
            };
            let remaining = self
                .hub
                .storage
                .list_thread_queue(thread_id)
                .map_err(lody_storage_error)?;
            self.lody.publish_queue_updated(
                thread_id.clone(),
                QueueUpdatedReason::Dispatched,
                remaining,
            );

            let overrides = PromptOverrides {
                turn_id: None,
                frozen_config: Some(item.frozen_config),
                queue_id: Some(item.queue_id),
                attachments: item.attachments,
                is_continuation: false,
            };
            match self
                .prompt_with_overrides(thread_id.clone(), Prompt::Text(item.text), overrides)
                .await
            {
                Ok(turn_id) => Ok(Some(turn_id)),
                Err(err) => {
                    // Record failure cleanly instead of silently dropping the dispatched message.
                    let failed_turn = TurnId(Uuid::new_v4().to_string());
                    let _ = self.hub.append(
                        thread_id,
                        &failed_turn,
                        ThreadEventKind::TurnFailed,
                        &json!({
                            "message": err.message,
                            "stop_reason": "queued_dispatch_failed",
                        }),
                    );
                    let _ = self
                        .hub
                        .storage
                        .update_thread_status(thread_id, ThreadStatus::Failed, now_ms());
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
        self.thread(&params.thread_id)?;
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
            if self.remote(&thread.origin_node_id) {
                continue;
            }
            // Active in-memory session cannot be an interrupted leftover from a prior process.
            if self.active_turn(&thread).is_some() {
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

            let events = self
                .hub
                .storage
                .query_events_after(&thread.thread_id, 0, None)
                .map_err(internal)?;
            let Some((interrupted_turn_id, last_event_ms)) = find_unterminated_turn(&events) else {
                continue;
            };
            if last_event_ms < cutoff_ms {
                continue;
            }

            // Never replay the old turn: retire it explicitly as interrupted.
            self.hub
                .append(
                    &thread.thread_id,
                    &interrupted_turn_id,
                    ThreadEventKind::TurnFailed,
                    &json!({
                        "stop_reason": "interrupted",
                        "interrupted": true,
                        "reason": "daemon_restarted",
                        "message": "Turn interrupted by daemon restart",
                    }),
                )
                .map_err(internal)?;
            self.hub
                .storage
                .update_thread_status(&thread.thread_id, ThreadStatus::Failed, now)
                .map_err(internal)?;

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

    async fn execute_pending_continuation(
        self: &Arc<Self>,
        thread_id: &ThreadId,
        interrupted_turn_id: &TurnId,
    ) -> RpcResult<Option<TurnId>> {
        // Verify thread still exists and no human turn took over.
        let Some(thread) = self.hub.storage.get_thread(thread_id).map_err(internal)? else {
            return Ok(None);
        };
        if self.active_turn(&thread).is_some() {
            return Ok(None);
        }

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
            turn_id: Some(continuation_turn_id.clone()),
            frozen_config: None,
            queue_id: None,
            attachments: Vec::new(),
            is_continuation: true,
        };
        match self
            .prompt_with_overrides(
                thread_id.clone(),
                Prompt::Text("continue".to_owned()),
                overrides,
            )
            .await
        {
            Ok(turn_id) => Ok(Some(turn_id)),
            Err(err) => {
                let _ = self.hub.append(
                    thread_id,
                    &continuation_turn_id,
                    ThreadEventKind::TurnFailed,
                    &json!({
                        "message": err.message,
                        "stop_reason": "continuation_dispatch_failed",
                        "continuation": true,
                    }),
                );
                let _ = self
                    .hub
                    .storage
                    .update_thread_status(thread_id, ThreadStatus::Failed, now_ms());
                Err(err)
            }
        }
    }

    // ------------------------------------------------------------------------
    // 3. ACP Capability Refresh (Anti-Degradation + In-Memory env_fingerprint)
    // ------------------------------------------------------------------------

    async fn lody_capabilities_refresh(
        &self,
        params: AgentCapabilitiesRefreshParams,
    ) -> RpcResult<AgentCapabilitiesRefreshResult> {
        if let Some(ref node_id) = params.node_id {
            self.local(node_id)?;
        }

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

        let probe_provider = self.lody.capability_probe.lock().unwrap().clone();
        let mut entries = Vec::with_capacity(target_slots.len());
        let mut degraded_slots = Vec::new();

        for slot in target_slots {
            let slot_key = canonical_adapter_slot(&slot.adapter);
            let raw_env = slot_raw_extra_env(&config, &slot.adapter);
            let fingerprint = compute_env_fingerprint(config.config_revision, &slot, raw_env);
            let existing = existing_map.get(&slot_key);

            let needs_probe = {
                let probed = self.lody.probed_env_fingerprints.lock().unwrap();
                let first_probe_after_restart = !probed.contains_key(&slot_key);
                let env_changed = probed.get(&slot_key).is_some_and(|fp| fp != &fingerprint);
                let cache_not_authoritative = existing
                    .is_none_or(|c| c.authority != CapabilityAuthority::Authoritative);
                params.force || first_probe_after_restart || env_changed || cache_not_authoritative
            };

            if !needs_probe
                && let Some(cached) = existing
            {
                entries.push(cached.clone());
                continue;
            }

            let candidate = probe_provider
                .probe_slot(&self.registry, &slot, existing)
                .await;
            let probe_degraded = candidate.authority == CapabilityAuthority::Degraded;
            let outcome = self
                .hub
                .storage
                .upsert_acp_capability_cache(&candidate)
                .map_err(internal)?;

            {
                let mut probed = self.lody.probed_env_fingerprints.lock().unwrap();
                probed.insert(slot_key.clone(), fingerprint);
            }

            if probe_degraded || outcome.entry.authority == CapabilityAuthority::Degraded {
                degraded_slots.push(slot_key);
            }
            entries.push(outcome.entry);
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
    // 4. Bot Mind Git History & Rollback (2 RPCs)
    // ------------------------------------------------------------------------

    fn bot_has_frozen_session(&self, bot: &BotRecord) -> bool {
        if let Some(ref home_thread_id) = bot.home_thread_id
            && let Ok(Some(thread)) = self.hub.storage.get_thread(home_thread_id)
            && self.active_turn(&thread).is_some()
        {
            return true;
        }
        let sessions = self.sessions.lock().unwrap();
        for (thread_id, session) in sessions.iter() {
            if session.has_active_turn()
                && let Ok(Some(thread)) = self.hub.storage.get_thread(thread_id)
                && thread.bot_id.as_ref() == Some(&bot.bot_id)
            {
                return true;
            }
        }
        false
    }

    async fn lody_bot_mind_history(
        &self,
        params: BotMindHistoryParams,
    ) -> RpcResult<BotMindHistoryResult> {
        validate_safe_bot_id(&params.bot_id.0)?;
        let bot = self
            .bots
            .get_bot(&params.bot_id)
            .map_err(lody_bot_error)?
            .ok_or_else(|| error(404, "Unknown bot"))?;
        let limit = params
            .limit
            .map(|n| n as usize)
            .unwrap_or(DEFAULT_MIND_HISTORY_LIMIT)
            .clamp(1, MAX_MIND_HISTORY_LIMIT);
        let session_frozen = self.bot_has_frozen_session(&bot);
        let adapter = self.lody.mind_history.lock().unwrap().clone();
        adapter.history(&bot.bot_id, limit, session_frozen).await
    }

    async fn lody_bot_mind_rollback(
        &self,
        params: BotMindRollbackParams,
    ) -> RpcResult<BotMindRollbackResult> {
        validate_safe_bot_id(&params.bot_id.0)?;
        validate_commit_oid(&params.commit_oid)?;
        let bot = self
            .bots
            .get_bot(&params.bot_id)
            .map_err(lody_bot_error)?
            .ok_or_else(|| error(404, "Unknown bot"))?;
        let session_frozen = self.bot_has_frozen_session(&bot);
        let adapter = self.lody.mind_history.lock().unwrap().clone();
        adapter
            .rollback(&bot.bot_id, &params.commit_oid, session_frozen)
            .await
    }
}

fn lody_bot_error(err: OrchestratorError) -> JsonRpcError {
    match err {
        OrchestratorError::Invalid(msg) if msg.contains("not found") || msg.contains("unknown") => {
            error(404, msg)
        }
        OrchestratorError::Invalid(msg) => error(-32602, msg),
        other => internal(other),
    }
}
