use super::{
    GatewayState, RpcResult, now_ms,
    rpc::{error, internal},
};
use async_trait::async_trait;
use hitchd_protocol::*;
use hitchd_pty::PtySessionManager;
use hitchd_workspace::{ShadowCheckpointManager, format_review_batch_prompt, workspace_diff};
use serde_json::json;
use std::{
    path::Path,
    sync::{Arc, OnceLock, Weak},
};

#[async_trait]
pub trait WorkspaceService: Send + Sync {
    fn bind(&self, _gateway: Weak<GatewayState>) -> std::io::Result<()> {
        Ok(())
    }
    async fn rollback(&self, params: ThreadTurnParams) -> RpcResult<TurnCheckpoint>;
    async fn diff(&self, params: ThreadTurnParams) -> RpcResult<Vec<DiffFile>>;
    async fn submit_review_batch(&self, params: ReviewBatchSubmission) -> RpcResult<TurnId>;
}

// The gateway owns its service. Review and rollback need the same live sessions.
pub(super) struct GitWorkspace {
    gateway: OnceLock<Weak<GatewayState>>,
    pty: Arc<PtySessionManager>,
}

impl GitWorkspace {
    pub(super) fn new(pty: Arc<PtySessionManager>) -> Self {
        Self {
            gateway: OnceLock::new(),
            pty,
        }
    }

    fn gateway(&self) -> RpcResult<Arc<GatewayState>> {
        self.gateway
            .get()
            .and_then(Weak::upgrade)
            .ok_or_else(|| error(-32001, "Gateway unavailable"))
    }
}

pub(super) fn root(thread: &ThreadSummary) -> RpcResult<&Path> {
    thread
        .workspace_path
        .as_deref()
        .map(Path::new)
        .ok_or_else(|| error(409, "Workspace missing"))
}

fn compute_workspace_diff(gateway: &GatewayState, path: &Path) -> RpcResult<Vec<DiffFile>> {
    if path.as_os_str().is_empty() {
        return Ok(Vec::new());
    }
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Ok(Vec::new()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(gateway.diagnostic("Workspace diff", err)),
    }
    match workspace_diff(path, None) {
        Ok(files) => Ok(files),
        Err(hitchd_workspace::WorkspaceError::NotAGitRepository { .. }) => Ok(Vec::new()),
        Err(err) => Err(gateway.diagnostic("Workspace diff", err)),
    }
}

pub(super) enum Prompt {
    Text(String),
    StoredBotDm(String),
    WorkerFeedback(String, std::collections::BTreeMap<String, u32>),
    Handoff(ThreadEvent, Vec<hitchd_orchestrator::ResolvedCandidate>, Option<Box<HandoffContext>>),
    Review(ReviewBatchSubmission),
}

impl Prompt {
    pub(super) fn prepare(
        self,
        state: &GatewayState,
        thread: &ThreadSummary,
        history: &ThreadId,
        turn: &TurnId,
    ) -> RpcResult<(String, bool)> {
        let storage = &state.hub.storage;
        let path = root(thread)?;
        let text = match self {
            Self::Text(text) | Self::StoredBotDm(text) | Self::WorkerFeedback(text, _) => text,
            Self::Handoff(event, ..) => event.payload["text"]
                .as_str()
                .ok_or_else(super::rpc::invalid)?
                .to_owned(),
            Self::Review(batch) => {
                let files = compute_workspace_diff(state, path)?;
                format_review_batch_prompt(&batch, &files)
            }
        };
        // A prior turn may have finished between thread lookup and the session lock.
        let last_seq = storage
            .get_thread(history)
            .map_err(internal)?
            .ok_or_else(|| error(404, "Unknown thread"))?
            .last_seq;
        let has_checkpoint = match ShadowCheckpointManager::new(storage).capture_turn_checkpoint(
            path,
            history,
            turn,
            last_seq,
            now_ms(),
        ) {
            Ok(_) => true,
            Err(hitchd_workspace::WorkspaceError::NotAGitRepository { .. }) => false,
            Err(err) => return Err(state.diagnostic("Capture Git checkpoint", err)),
        };
        Ok((text, has_checkpoint))
    }
}

#[async_trait]
impl WorkspaceService for GitWorkspace {
    fn bind(&self, gateway: Weak<GatewayState>) -> std::io::Result<()> {
        self.gateway
            .set(gateway)
            .map_err(|_| std::io::Error::other("Workspace already bound"))
    }

    async fn rollback(&self, params: ThreadTurnParams) -> RpcResult<TurnCheckpoint> {
        let gateway = self.gateway()?;
        let thread = gateway.thread(&params.thread_id)?;
        let guard = gateway.lock_workspace(&thread)?;
        tokio::task::spawn_blocking(move || {
            // Socket cancellation must not unlock the workspace during checkout.
            let _guard = guard;
            let storage = &gateway.hub.storage;
            let checkpoint = storage
                .get_turn_checkpoint(&params.thread_id, &params.turn_id)
                .map_err(internal)?
                .ok_or_else(|| error(404, "Unknown turn checkpoint"))?;
            let root = root(&thread)?;
            gateway
                .redactor
                .load_workspace_env_files(root)
                .map_err(internal)?;
            ShadowCheckpointManager::new(storage)
                .rollback_to_checkpoint(root, &checkpoint)
                .map_err(|err| gateway.diagnostic("Restore Git checkpoint", err))?;
            gateway.mark_compacted(&thread);
            gateway
                .hub
                .append(
                    &params.thread_id,
                    &params.turn_id,
                    ThreadEventKind::RolledBack,
                    &json!({
                        "kind":"rolled_back",
                        "rolled_back_to_turn_id":checkpoint.turn_id,
                        "seq_before_turn":checkpoint.seq_before_turn,
                        "git_tree_oid":checkpoint.git_tree_oid,
                    }),
                )
                .map_err(internal)?;
            Ok(checkpoint)
        })
        .await
        .map_err(internal)?
    }

    async fn diff(&self, params: ThreadTurnParams) -> RpcResult<Vec<DiffFile>> {
        let gateway = self.gateway()?;
        let storage = gateway.hub.storage.clone();
        super::events::require_public_thread(&params.thread_id)?;
        let thread = storage
            .get_thread(&params.thread_id)
            .map_err(|err| gateway.diagnostic("Workspace diff", err))?;
        let pty = self.pty.clone();
        let gateway_for_join = gateway.clone();
        tokio::task::spawn_blocking(move || {
            if let Some(thread) = thread {
                let Some(path) = thread
                    .workspace_path
                    .as_deref()
                    .filter(|p| !p.is_empty())
                else {
                    return Ok(Vec::new());
                };
                return compute_workspace_diff(&gateway, Path::new(path));
            }
            let id = PtySessionId(params.thread_id.0);
            if !pty
                .is_session_accessible_for_diff(&id)
                .map_err(|err| gateway.diagnostic("Workspace diff", err))?
            {
                return Err(error(404, "Unknown PTY session"));
            }
            let session = storage
                .get_pty_session(&id)
                .map_err(|err| gateway.diagnostic("Workspace diff", err))?
                .ok_or_else(|| error(404, "Unknown PTY session"))?;
            compute_workspace_diff(&gateway, Path::new(&session.cwd))
        })
        .await
        .map_err(|err| gateway_for_join.diagnostic("Workspace diff", err))?
    }

    async fn submit_review_batch(&self, params: ReviewBatchSubmission) -> RpcResult<TurnId> {
        self.gateway()?
            .prompt(params.thread_id.clone(), Prompt::Review(params))
            .await
    }
}

impl GatewayState {
    pub(super) async fn preview_workspace(&self, call: RpcCall) -> RpcResult<serde_json::Value> {
        use hitchd_workspace::{WorkspaceError, preview};
        let storage = self.hub.storage.clone();
        let node = self.mesh.identity.node_id().clone();
        let redactor = self.redactor.clone();
        tokio::task::spawn_blocking(move || {
            let id = match &call {
                RpcCall::WorkspaceListDir(p) => &p.mount_id,
                RpcCall::WorkspaceReadFile(p) => &p.mount_id,
                _ => return Err(super::rpc::invalid()),
            };
            let mount = storage
                .get_mount(id)
                .map_err(internal)?
                .ok_or_else(|| error(404, "Unknown mount"))?;
            let root = Path::new(&mount.local_path);
            if mount.node_id != node
                || !root.is_absolute()
                || !root.symlink_metadata().is_ok_and(|m| m.is_dir())
            {
                return Err(error(403, "Mount unavailable on this node"));
            }
            let root = root
                .canonicalize()
                .map_err(|_| error(403, "Mount unavailable"))?;
            let denied = |err| match err {
                WorkspaceError::UnsafePath => error(403, "Protected workspace path"),
                WorkspaceError::Io(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    error(404, "Workspace path not found")
                }
                WorkspaceError::Io(_) => error(403, "Cannot read workspace path"),
                other => internal(other),
            };
            match call {
                RpcCall::WorkspaceListDir(p) => {
                    super::rpc::encode(preview::list_dir(&root, p).map_err(denied)?)
                }
                RpcCall::WorkspaceReadFile(p) => {
                    super::rpc::encode(preview::read_file(&root, p, &redactor).map_err(denied)?)
                }
                _ => unreachable!(),
            }
        })
        .await
        .map_err(internal)?
    }
}
