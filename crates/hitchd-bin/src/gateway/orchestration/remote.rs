//! Worker turns outlive the mesh RPC deadline. Scope each exchange to a verified
//! peer, connection epoch and fresh token.
//! Interactive callers opt in with worker.stream. The transfer UUID doubles as
//! the attempt ID. Only a contiguous prefix is committed; outcome owns the tail.
use super::*;
use crate::gateway::mesh::{mesh_error, transfer::Transfer};
use hitchd_mesh::{
    identity::MeshError,
    relay::{MeshRouter, Route},
    transport::MeshFrame,
    workspace_sync::*,
};
use hitchd_storage::{SecretRedactor, StreamingRedactor};
use serde_json::Value;
use std::time::Duration;
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep, timeout, timeout_at},
};
use uuid::Uuid;

#[cfg(test)]
mod tests;

pub(in crate::gateway) struct MeshStream {
    router: Arc<MeshRouter>,
    peer: NodeId,
    token: String,
    root: PathBuf,
    redactor: SecretRedactor,
    seq: u64,
    dropped: bool,
    pub(in crate::gateway) input_tokens: u64,
    pub(in crate::gateway) output_tokens: u64,
}

impl MeshStream {
    pub(in crate::gateway) async fn send(
        &mut self,
        kind: ThreadEventKind,
        stream: &mut StreamingRedactor,
        chunk: &str,
        finish: bool,
    ) -> RpcResult<bool> {
        if self.dropped {
            return Ok(false);
        }
        // The agent can create or update .env during the prompt.
        let root = self.root.clone();
        let redactor = self.redactor.clone();
        tokio::task::spawn_blocking(move || redactor.load_workspace_env_files(&root))
            .await
            .map_err(internal)?
            .map_err(internal)?;
        let mut text = stream.push(chunk, &self.redactor);
        if finish {
            text.push_str(&stream.flush(&self.redactor));
        }
        if text.is_empty() {
            return Ok(false);
        }
        let frame = MeshFrame::Event(json!({
            "transfer": self.token,
            "delta": {"attempt_id": self.token, "stream_seq": self.seq + 1, "kind": kind, "text": text}
        }));
        match self.router.route_binary_stream(&self.peer, frame) {
            Ok(()) => {
                self.seq += 1;
                Ok(true)
            }
            Err(MeshError::Busy) => {
                self.dropped = true;
                Ok(false)
            }
            Err(err) => Err(mesh_error(err)),
        }
    }
}

async fn send_worker_control(
    router: &MeshRouter,
    peer: &NodeId,
    frame: MeshFrame,
    mut link: watch::Receiver<()>,
) -> RpcResult<()> {
    let retry = async {
        loop {
            match router.route_binary_stream(peer, frame.clone()) {
                Err(MeshError::Busy) => sleep(Duration::from_millis(15)).await,
                result => return result.map_err(mesh_error),
            }
        }
    };
    tokio::select! {
        biased;
        _ = link.changed() => Err(error(502, "Worker disconnected")),
        result = timeout(Duration::from_secs(3), retry) =>
            result.map_err(|_| error(408, "Worker send timeout"))?,
    }
}

// Keep ready and the task's terminal result independent of the prefix waiting on SQLite.
async fn collect_worker(
    mut incoming: Transfer,
    token: String,
    ready: oneshot::Sender<bool>,
    deltas: mpsc::Sender<Value>,
) -> RpcResult<Value> {
    let mut ready = Some(ready);
    let mut dropped = false;
    loop {
        let (field, value) = tokio::select! {
            biased;
            _ = deltas.closed() => return Err(error(502, "Worker receiver closed")),
            msg = incoming.next_any(&["outcome", "ready", "delta"]) => msg?,
        };
        if field == "outcome" {
            if value.get("attempt_id").is_some_and(|id| id != &token) {
                continue;
            }
            return Ok(value);
        }
        if field == "ready" {
            if let Some(tx) = ready.take() {
                tx.send(value["stream"] == true)
                    .map_err(|_| error(502, "Worker receiver closed"))?;
            }
        } else if ready.is_none()
            && !dropped
            && value["attempt_id"] == token
            && deltas.try_send(value).is_err()
        {
            dropped = true;
        }
    }
}

fn cancelled() -> (AcpTurnResult, AttemptReport) {
    (
        AcpTurnResult {
            stop_reason: AcpStopReason::Cancelled,
            final_text: String::new(),
        },
        AttemptReport::default(),
    )
}

struct RemoteRun<'a> {
    state: &'a GatewayState,
    peer: &'a NodeId,
    token: String,
}

impl Drop for RemoteRun<'_> {
    fn drop(&mut self) {
        let frame = MeshFrame::Event(json!({"transfer":self.token,"finish":true}));
        if self
            .state
            .mesh
            .router
            .route_binary_stream(self.peer, frame)
            .is_err()
        {
            eprintln!("hitchd: worker link closed during cleanup");
        }
    }
}

fn allowed(path: &str) -> bool {
    !path
        .split('/')
        .any(|s| s.to_ascii_lowercase().starts_with(".env"))
}

pub(super) fn snapshot(root: &Path) -> RpcResult<WorkspaceManifest> {
    let mut tree = build_workspace_manifest(root, &SyncOptions::default()).map_err(internal)?;
    tree.files.retain(|name, _| allowed(name));
    Ok(tree)
}

pub(in crate::gateway) struct RemoteBotAuth {
    pub bot_id: BotId,
    pub bot_token: BotCapabilityToken,
    pub requested_profile: Option<String>,
}

pub(in crate::gateway) struct RemoteWorkspaceTarget {
    pub target_mount_id: MountId,
    pub workspace_strategy: Option<WorkspaceStrategyKind>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct WireWorkerLaunch {
    #[serde(flatten)]
    launch: Launch,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target_mount_id: Option<MountId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace_strategy: Option<WorkspaceStrategyKind>,
}

pub(super) fn delivery_required() -> JsonRpcError {
    error(
        403,
        "Remote writable GitWorktree requires 3B delivery protection",
    )
}

const REMOTE_WORKER_LEASE_TTL_MS: i64 = 3_600_000;

pub(super) struct ExclusiveLeaseGuard {
    data_dir: PathBuf,
    storage: Arc<hitchd_storage::Storage>,
    mount_id: MountId,
    pub(super) run_id: RunId,
    pub(super) lease_epoch: u64,
    released: bool,
}

impl ExclusiveLeaseGuard {
    fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        if let Ok(store) = hitchd_workspace::LeaseStore::open(&self.data_dir, &self.storage) {
            let _ = store.release_lease(&self.mount_id, &self.run_id, self.lease_epoch);
        }
    }
}

impl Drop for ExclusiveLeaseGuard {
    fn drop(&mut self) {
        self.release();
    }
}

pub(super) struct EphemeralWorktree {
    source: PathBuf,
    worktree_root: PathBuf,
    wt_name: String,
    wt_path: PathBuf,
    redactor: SecretRedactor,
    cleaned: bool,
}

fn safe_worktree_branch(wt_name: &str) -> String {
    format!(
        "hitch-{}",
        wt_name
            .chars()
            .map(|c| if c.is_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            })
            .collect::<String>()
    )
}

async fn cleanup_worktree_async(
    source: PathBuf,
    worktree_root: PathBuf,
    wt_name: String,
    wt_path: PathBuf,
    redactor: SecretRedactor,
) {
    let source_for_rm = source.clone();
    let root_for_rm = worktree_root.clone();
    let name_for_rm = wt_name.clone();
    let redactor_for_rm = redactor.clone();
    let clean_removed = tokio::task::spawn_blocking(move || {
        let manager = hitchd_workspace::WorktreeManager {
            source: source_for_rm,
            worktree_root: root_for_rm,
            setup_timeout: Duration::from_secs(30),
            redactor: redactor_for_rm,
        };
        manager.remove_worktree(&name_for_rm).is_ok()
    })
    .await
    .unwrap_or(false);
    if clean_removed {
        return;
    }
    // Worker runs often leave uncommitted/untracked files inside their ephemeral worktree.
    // Force-remove via ManagedChild git subprocess, safely delete un-advanced branch with `-d`.
    let branch_name = safe_worktree_branch(&wt_name);
    let wt_path_str = wt_path.to_string_lossy().into_owned();
    let rm_spec = hitchd_acp::process_cage::ManagedCommandSpec::new("git")
        .cwd(&source)
        .args(["worktree", "remove", "--force", &wt_path_str])
        .stdin(hitchd_acp::process_cage::StdioMode::Null)
        .allow_gui_window(false);
    let _ = hitchd_acp::process_cage::spawn_and_capture(rm_spec, Duration::from_secs(15)).await;
    let br_spec = hitchd_acp::process_cage::ManagedCommandSpec::new("git")
        .cwd(&source)
        .args(["branch", "-d", &branch_name])
        .stdin(hitchd_acp::process_cage::StdioMode::Null)
        .allow_gui_window(false);
    let _ = hitchd_acp::process_cage::spawn_and_capture(br_spec, Duration::from_secs(15)).await;
    if wt_path.exists() {
        let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&wt_path)).await;
    }
}

impl Drop for EphemeralWorktree {
    fn drop(&mut self) {
        if !self.cleaned {
            self.cleaned = true;
            let source = self.source.clone();
            let worktree_root = self.worktree_root.clone();
            let wt_name = self.wt_name.clone();
            let wt_path = self.wt_path.clone();
            let redactor = self.redactor.clone();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(cleanup_worktree_async(
                    source,
                    worktree_root,
                    wt_name,
                    wt_path,
                    redactor,
                ));
            } else {
                let manager = hitchd_workspace::WorktreeManager {
                    source,
                    worktree_root,
                    setup_timeout: Duration::from_secs(30),
                    redactor,
                };
                if manager.remove_worktree(&wt_name).is_err() && wt_path.exists() {
                    let _ = std::fs::remove_dir_all(&wt_path);
                }
            }
        }
    }
}

pub(super) enum PreparedMountWorkspace {
    Worktree(EphemeralWorktree),
    InPlaceExclusive {
        path: PathBuf,
        _lease: ExclusiveLeaseGuard,
    },
    ReadOnly {
        path: PathBuf,
    },
}

impl PreparedMountWorkspace {
    pub(super) async fn prepare(
        state: &GatewayState,
        mount_id: &MountId,
        requested_strategy: Option<WorkspaceStrategyKind>,
        run_token: &str,
        holder_node_id: &NodeId,
    ) -> RpcResult<Self> {
        let mount = state
            .hub
            .storage
            .get_mount(mount_id)
            .map_err(internal)?
            .ok_or_else(|| error(404, "Unknown mount on target node"))?;
        if mount.node_id != *state.mesh.identity.node_id() {
            return Err(error(403, "Mount does not belong to target node"));
        }
        let local_path = PathBuf::from(&mount.local_path);
        if !local_path.is_dir() {
            return Err(error(404, "Mount local_path does not exist on target node"));
        }
        let effective_strategy = requested_strategy.unwrap_or(mount.strategy_kind);
        if mount.strategy_kind == WorkspaceStrategyKind::ReadOnly
            && effective_strategy != WorkspaceStrategyKind::ReadOnly
        {
            return Err(error(
                403,
                "Read-only mount cannot be elevated to a writable workspace strategy",
            ));
        }

        if state.remote(holder_node_id) && effective_strategy == WorkspaceStrategyKind::GitWorktree
        {
            return Err(delivery_required());
        }
        match effective_strategy {
            WorkspaceStrategyKind::GitWorktree => {
                let worktree_root = PathBuf::from(&state.registry.config().worktree_root);
                let manager = hitchd_workspace::WorktreeManager {
                    source: local_path.clone(),
                    worktree_root: worktree_root.clone(),
                    setup_timeout: Duration::from_secs(120),
                    redactor: state.redactor.clone(),
                };
                let wt_name = format!("worker-{run_token}");
                let wt_path = manager
                    .prepare_worktree(
                        &wt_name,
                        &mount.worktree_include,
                        &mount.setup_commands,
                        |_| {},
                    )
                    .await
                    .map_err(|err| {
                        error(
                            400,
                            &format!("GitWorktree strategy requires a valid Git repository: {err}"),
                        )
                    })?;
                Ok(Self::Worktree(EphemeralWorktree {
                    source: local_path,
                    worktree_root,
                    wt_name,
                    wt_path,
                    redactor: state.redactor.clone(),
                    cleaned: false,
                }))
            }
            WorkspaceStrategyKind::InPlaceExclusive => {
                let data_dir = state.data_dir();
                let storage = state.hub.storage.clone();
                let run_id = RunId(format!("worker-{run_token}"));
                let mut store = hitchd_workspace::LeaseStore::open(&data_dir, &storage)
                    .map_err(crate::gateway::m5::workspace_lease_error)?;
                let lease = store
                    .acquire_exclusive_lease(
                        &mount.mount_id,
                        &run_id,
                        holder_node_id,
                        REMOTE_WORKER_LEASE_TTL_MS,
                        now_ms(),
                    )
                    .map_err(crate::gateway::m5::workspace_lease_error)?;
                Ok(Self::InPlaceExclusive {
                    path: local_path,
                    _lease: ExclusiveLeaseGuard {
                        data_dir,
                        storage,
                        mount_id: mount.mount_id,
                        run_id,
                        lease_epoch: lease.lease_epoch,
                        released: false,
                    },
                })
            }
            WorkspaceStrategyKind::ReadOnly => Ok(Self::ReadOnly { path: local_path }),
        }
    }

    // A Direct task can resume on another turn. Its tree belongs to the Run until delivery.
    pub(super) fn retain_for_delivery(&mut self) {
        if let Self::Worktree(tree) = self {
            tree.cleaned = true;
        }
    }

    pub(super) fn path(&self) -> &Path {
        match self {
            Self::Worktree(wt) => &wt.wt_path,
            Self::InPlaceExclusive { path, .. } | Self::ReadOnly { path } => path,
        }
    }

    pub(super) fn is_read_only(&self) -> bool {
        matches!(self, Self::ReadOnly { .. })
    }

    pub(super) async fn cleanup(&mut self) {
        match self {
            Self::Worktree(wt) => {
                if !wt.cleaned {
                    wt.cleaned = true;
                    cleanup_worktree_async(
                        wt.source.clone(),
                        wt.worktree_root.clone(),
                        wt.wt_name.clone(),
                        wt.wt_path.clone(),
                        wt.redactor.clone(),
                    )
                    .await;
                }
            }
            Self::InPlaceExclusive { _lease, .. } => {
                _lease.release();
            }
            Self::ReadOnly { .. } => {}
        }
    }
}

impl GatewayState {
    pub(in crate::gateway) async fn remote_turn(
        &self,
        peer: &NodeId,
        launch: Launch,
        bot_auth: Option<RemoteBotAuth>,
        interactive: Option<(&mut runtime::TurnEvents, &mut oneshot::Receiver<()>)>,
    ) -> RpcResult<(AcpTurnResult, AttemptReport)> {
        self.remote_turn_with_workspace(peer, launch, None, bot_auth, interactive)
            .await
    }

    pub(in crate::gateway) async fn remote_turn_with_workspace(
        &self,
        peer: &NodeId,
        launch: Launch,
        workspace_target: Option<RemoteWorkspaceTarget>,
        bot_auth: Option<RemoteBotAuth>,
        mut interactive: Option<(&mut runtime::TurnEvents, &mut oneshot::Receiver<()>)>,
    ) -> RpcResult<(AcpTurnResult, AttemptReport)> {
        if let Some(target) = &workspace_target {
            let strategy = match target.workspace_strategy {
                Some(strategy) => Some(strategy),
                None => self
                    .hub
                    .storage
                    .get_mount(&target.target_mount_id)
                    .map_err(internal)?
                    .filter(|mount| &mount.node_id == peer)
                    .map(|mount| mount.strategy_kind),
            };
            if strategy == Some(WorkspaceStrategyKind::GitWorktree) {
                return Err(delivery_required());
            }
        }
        let router = &self.mesh.router;
        let (_, mut link) = self.mesh.link(peer)?;
        let run = RemoteRun {
            state: self,
            peer,
            token: Uuid::new_v4().to_string(),
        };
        let mut incoming = Transfer::new(router, peer, &run.token);
        let wire_launch = WireWorkerLaunch {
            launch,
            target_mount_id: workspace_target.as_ref().map(|t| t.target_mount_id.clone()),
            workspace_strategy: workspace_target.and_then(|t| t.workspace_strategy),
        };
        let mut payload = json!({
            "transfer": run.token,
            "worker": wire_launch,
        });
        if let Some(auth) = bot_auth {
            payload["bot_id"] = json!(auth.bot_id);
            payload["bot_token"] = json!(auth.bot_token);
            if let Some(profile) = auth.requested_profile {
                payload["requested_profile"] = json!(profile);
            }
        }
        if wire_launch.target_mount_id.is_some() && wire_launch.workspace_strategy.is_none() {
            // Phase 2 accepts an unguarded default over the legacy event channel.
            self.send_default_mount_worker(peer, payload).await?;
        } else {
            router
                .route_binary_stream(peer, MeshFrame::Event(payload))
                .map_err(mesh_error)?;
        }
        let mut body = String::new();
        let mut seq = 0u64;
        let mut cancelling = false;
        let response = if let Some((events, cancel)) = &mut interactive {
            let (ready_tx, ready) = oneshot::channel();
            let (tx, mut deltas) = mpsc::channel(16);
            let outcome = tokio::spawn(collect_worker(incoming, run.token.clone(), ready_tx, tx));
            // A rejection may arrive as an outcome without a preceding ready.
            let streaming = tokio::select! {
                _ = link.changed() => return Err(error(502, "Worker disconnected")),
                _ = &mut **cancel => return Ok(cancelled()),
                msg = timeout(Duration::from_secs(30), ready) =>
                    msg.map_err(|_| error(408, "Peer did not accept worker"))? == Ok(true),
            };
            let mut deadline = Instant::now() + Duration::from_secs(3600);
            loop {
                let value = tokio::select! {
                    biased;
                    _ = &mut **cancel, if !cancelling => {
                        if !streaming && seq == 0 {
                            return Ok(cancelled());
                        }
                        let frame = MeshFrame::Event(json!({"transfer":run.token,"cancel":true}));
                        router.route_binary_stream(peer, frame).map_err(mesh_error)?;
                        cancelling = true;
                        deadline = Instant::now() + Duration::from_secs(4);
                        continue;
                    }
                    _ = link.changed() => return Err(error(502,"Worker disconnected")),
                    msg = timeout_at(deadline, deltas.recv()) => match msg {
                        Ok(Some(delta)) => delta,
                        Ok(None) => break outcome.await.map_err(internal)??,
                        Err(_) if cancelling => return Ok(cancelled()),
                        Err(_) => return Err(error(408,"Remote worker timeout")),
                    }
                };
                if value["stream_seq"].as_u64() != Some(seq + 1) {
                    continue;
                }
                let kind = match value["kind"].as_str() {
                    Some("assistant_delta") => ThreadEventKind::AssistantDelta,
                    Some("thought_delta") => ThreadEventKind::ThoughtDelta,
                    _ => continue,
                };
                let Some(text) = value["text"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                events.remote_delta(kind, text).await?;
                if kind == ThreadEventKind::AssistantDelta {
                    body.push_str(text);
                }
                seq += 1;
            }
        } else {
            let (field, ready) = tokio::select! {
                _ = link.changed() => return Err(error(502,"Worker disconnected")),
                msg = timeout(Duration::from_secs(30), incoming.next_any(&["ready", "outcome"])) =>
                    msg.map_err(|_|error(408,"Peer did not accept worker"))??,
            };
            if field == "outcome" {
                ready
            } else {
                tokio::select! {
                    _ = link.changed() => return Err(error(502,"Worker disconnected")),
                    response = timeout(Duration::from_secs(3600),incoming.next("outcome")) => response.map_err(|_|error(408,"Remote worker timeout"))??,
                }
            }
        };
        if response["stream_seq"]
            .as_u64()
            .is_some_and(|last| last < seq)
        {
            return Err(invalid());
        }
        if response["failed"] == true {
            let code = response["error_code"].as_i64().unwrap_or(502) as i32;
            let msg = response["error"]
                .as_str()
                .unwrap_or("Remote worker exchange failed");
            return Err(error(code, msg));
        }
        let quota: NodeQuotaSummary =
            serde_json::from_value(response["quota"].clone()).map_err(|_| invalid())?;
        if quota.node_id != *peer
            || quota.budget.node_id != *peer
            || quota.cooldowns.iter().any(|c| c.node_id != *peer)
        {
            return Err(invalid());
        }
        if response["quota_changed"] == true {
            let _ = self.quota_updates.send(quota);
        }
        let result = &response["result"];
        let stop_reason = match result["stop_reason"].as_str() {
            Some("end_turn") => AcpStopReason::EndTurn,
            Some("max_tokens") => AcpStopReason::MaxTokens,
            Some("quota_exhausted") => AcpStopReason::QuotaExhausted {
                reset_at_ms: result["reset_at_ms"].as_i64(),
                reason: result["reason"].as_str().ok_or_else(invalid)?.into(),
            },
            Some("cancelled") => AcpStopReason::Cancelled,
            Some("error") => AcpStopReason::Error {
                message: result["message"].as_str().ok_or_else(invalid)?.into(),
            },
            _ => AcpStopReason::Error {
                message: "Remote worker failed".into(),
            },
        };
        let changes = match response.get("changes") {
            Some(value) => serde_json::from_value(value.clone()).map_err(|_| invalid())?,
            None => AttemptReport::default(),
        };
        let final_text = result["final_text"].as_str().unwrap_or_default();
        if cancelling {
            return Ok(cancelled());
        }
        if let Some((events, _)) = interactive {
            match final_text.strip_prefix(&body) {
                Some(tail) if !tail.is_empty() => {
                    events
                        .remote_delta(ThreadEventKind::AssistantDelta, tail)
                        .await?
                }
                // Pi may replace the draft after retrying internally.
                None if !body.ends_with(final_text) => {
                    events
                        .remote_delta(ThreadEventKind::ThoughtDelta, "Remote reply revised")
                        .await?;
                    events
                        .remote_delta(ThreadEventKind::AssistantDelta, final_text)
                        .await?;
                }
                _ => {}
            }
        }
        Ok((
            AcpTurnResult {
                stop_reason,
                final_text: final_text.to_owned(),
            },
            changes,
        ))
    }

    pub(in crate::gateway) fn receive_worker(self: &Arc<Self>, route: Route, mut value: Value) {
        if !(route.is_direct() || route.is_origin_verified())
            || self
                .mesh
                .peers
                .get_peer(&route.origin_node_id)
                .ok()
                .flatten()
                .is_none()
            || ["dispatch_id", "parent_thread_id", "parent_host", "controller_node_id", "run_id", "depth"].iter()
                .any(|key| value.get(*key).is_some() || value["worker"].get(*key).is_some())
            || ["bot_id", "bot_token", "requested_profile"].iter()
                .any(|key| value["worker"].get(*key).is_some())
        {
            return;
        }
        let peer = route.origin_node_id;
        let Some(token) = value["transfer"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .map(|u| u.to_string())
        else {
            return;
        };
        let Ok(wire_launch) = serde_json::from_value::<WireWorkerLaunch>(value["worker"].take())
        else {
            return;
        };
        let WireWorkerLaunch {
            mut launch,
            target_mount_id,
            workspace_strategy,
        } = wire_launch;
        let Ok((_, mut link)) = self.mesh.link(&peer) else {
            return;
        };
        let router = self.mesh.router.clone();
        let bot_token = value.get("bot_token").filter(|v| !v.is_null()).cloned();
        let raw_bot_id = value.get("bot_id").filter(|v| !v.is_null()).cloned();
        let requested_profile = value["requested_profile"].as_str().map(str::to_owned);
        if raw_bot_id.is_some() || bot_token.is_some() || target_mount_id.is_some() {
            let expected_bot_id = match raw_bot_id {
                Some(raw) => serde_json::from_value::<BotId>(raw).ok().map(Some),
                None => Some(None),
            };
            let valid = self.bots_enabled
                && match (expected_bot_id, bot_token) {
                    (Some(expected_bot), Some(raw_tok)) => {
                        serde_json::from_value::<BotCapabilityToken>(raw_tok)
                            .ok()
                            .is_some_and(|tok| {
                                self.verify_incoming_bot_token_for_mount(
                                    &peer,
                                    expected_bot.as_ref(),
                                    &tok,
                                    requested_profile.as_deref(),
                                    target_mount_id.as_ref(),
                                )
                                .is_ok()
                            })
                    }
                    _ => false,
                };
            if !valid {
                let failure = MeshFrame::Event(json!({
                    "transfer": token,
                    "outcome": {"failed": true, "error_code": 403, "error": "Invalid or unauthorized bot capability token"}
                }));
                tokio::spawn(async move {
                    if send_worker_control(&router, &peer, failure, link)
                        .await
                        .is_err()
                    {
                        eprintln!("hitchd: unable to deliver worker rejection");
                    }
                });
                return;
            }
        }
        let state = self.clone();
        let mut cancel = Transfer::new(&router, &peer, &token);
        tokio::spawn(async move {
            let (cancel_tx, mut cancel_rx) = oneshot::channel();
            let mut cancel_tx = Some(cancel_tx);
            let streaming = launch.stream;
            let control_link = link.clone();
            let execute = async {
                let _permit = state
                    .dispatch
                    .permits
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| error(429, "Worker busy"))?;
                let ready = if streaming {
                    json!({"stream":true})
                } else {
                    json!(true)
                };
                let ready = MeshFrame::Event(json!({"transfer":token,"ready":ready}));
                send_worker_control(&router, &peer, ready, control_link.clone()).await?;
                let initial = state.quota_summary()?;
                let mut mounted_workspace = if let Some(ref mount_id) = target_mount_id {
                    Some(
                        PreparedMountWorkspace::prepare(
                            &state,
                            mount_id,
                            workspace_strategy,
                            &token,
                            &peer,
                        )
                        .await?,
                    )
                } else {
                    None
                };
                let ephemeral_dir = if mounted_workspace.is_none() {
                    Some(tempfile::tempdir().map_err(internal)?)
                } else {
                    None
                };
                if mounted_workspace
                    .as_ref()
                    .is_some_and(PreparedMountWorkspace::is_read_only)
                {
                    launch.permission_mode = Some(PermissionMode::Ask);
                }
                let root = mounted_workspace
                    .as_ref()
                    .map(PreparedMountWorkspace::path)
                    .unwrap_or_else(|| ephemeral_dir.as_ref().unwrap().path())
                    .to_path_buf();
                let mut events = streaming.then(|| {
                    runtime::TurnEvents::new(runtime::EventSink::Mesh(MeshStream {
                        router: router.clone(),
                        peer: peer.clone(),
                        token: token.clone(),
                        root: root.clone(),
                        redactor: state.redactor.clone(),
                        seq: 0,
                        dropped: false,
                        input_tokens: 0,
                        output_tokens: 0,
                    }))
                });
                let result = async {
                    state
                        .registry
                        .ensure_enabled(&launch.adapter)
                        .map_err(disabled)?;
                    state.check_quota(&launch.adapter)?;
                    state
                        .local_turn(
                            launch,
                            &root,
                            None,
                            Arc::new(WorkerPermission(None)),
                            &mut None,
                            events.as_mut().map(|events| (events, &mut cancel_rx)),
                        )
                        .await
                }
                .await;
                if let Some(ref mut ws) = mounted_workspace {
                    ws.cleanup().await;
                }
                let mut changes = AttemptReport::default();
                let (_, status, payload) = runtime::terminal(
                    &state,
                    result.map(|(turn, report)| {
                        changes = report;
                        turn
                    }),
                );
                let quota = state.quota_summary()?;
                let mut outcome = json!({"quota_changed":quota!=initial,"quota":quota,
                    "changes":state.redactor.redact_json(&json!(changes)),
                    "result":state.redactor.redact_json(&payload)});
                if let Some(runtime::EventSink::Mesh(stream)) = events.map(|e| e.sink) {
                    outcome["attempt_id"] = json!(token);
                    outcome["stream_seq"] = json!(stream.seq);
                    outcome["status"] = json!(status);
                    outcome["usage"] = json!({"spent_micros":changes.spent_micros,
                        "input_tokens":stream.input_tokens,"output_tokens":stream.output_tokens});
                }
                let outcome = MeshFrame::Event(json!({"transfer":token,"outcome":outcome}));
                send_worker_control(&router, &peer, outcome, control_link).await?;
                Ok::<_, JsonRpcError>(())
            };
            let run = timeout(Duration::from_secs(3600), execute);
            tokio::pin!(run);
            let mut failure_err: Option<JsonRpcError> = None;
            loop {
                tokio::select! {
                    _ = link.changed() => return,
                    msg = cancel.next_any(&["finish", "cancel"]) => {
                        let Ok((field, _)) = msg else {
                            break;
                        };
                        if field != "cancel" || !streaming {
                            return;
                        }
                        if let Some(tx) = cancel_tx.take() {
                            let _ = tx.send(());
                        }
                    },
                    result = &mut run => {
                        match result {
                            Ok(Ok(())) => return,
                            Ok(Err(err)) => {
                                failure_err = Some(err);
                                break;
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
            eprintln!("hitchd: remote worker exchange interrupted");
            let outcome = match failure_err {
                Some(err) => json!({
                    "failed": true,
                    "error_code": err.code,
                    "error": state.redactor.redact_str(&err.message),
                }),
                None => json!({"failed": true}),
            };
            let failure = MeshFrame::Event(json!({"transfer":token,"outcome":outcome}));
            if send_worker_control(&router, &peer, failure, link)
                .await
                .is_err()
            {
                eprintln!("hitchd: unable to deliver worker failure");
            }
        });
    }
}
