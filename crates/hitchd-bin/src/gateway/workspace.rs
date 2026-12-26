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

pub(super) enum Prompt {
    Text(String),
    Handoff(ThreadEvent, Vec<hitchd_orchestrator::ResolvedCandidate>, Box<HandoffContext>),
    Review(ReviewBatchSubmission),
}

impl GatewayState {
    pub(super) fn candidate(
        &self,
        thread: &ThreadId,
    ) -> RpcResult<Option<(ArenaId, ArenaCandidate)>> {
        for arena in self.hub.storage.list_arena_sessions().map_err(internal)? {
            if let Some(candidate) = arena
                .candidates
                .into_iter()
                .find(|c| &c.thread_id == thread)
            {
                return Ok(Some((arena.arena_id, candidate)));
            }
        }
        Ok(None)
    }
}

impl Prompt {
    pub(super) fn prepare(
        self,
        state: &GatewayState,
        thread: &ThreadSummary,
        turn: &TurnId,
    ) -> RpcResult<(String, bool)> {
        let storage = &state.hub.storage;
        let path = root(thread)?;
        let text = match self {
            Self::Text(text) => text,
            Self::Handoff(event, ..) => event.payload["text"]
                .as_str()
                .ok_or_else(super::rpc::invalid)?
                .to_owned(),
            Self::Review(batch) => {
                let files = workspace_diff(path, None)
                    .map_err(|err| state.diagnostic("Workspace diff", err))?;
                format_review_batch_prompt(&batch, &files)
            }
        };
        // A prior turn may have finished between thread lookup and the session lock.
        let last_seq = state.thread(&thread.thread_id)?.last_seq;
        let has_checkpoint = match ShadowCheckpointManager::new(storage).capture_turn_checkpoint(
            path,
            &thread.thread_id,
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
        let thread = storage.get_thread(&params.thread_id).map_err(internal)?;
        if thread.is_none() {
            if let Some((arena_id, candidate)) = gateway.candidate(&params.thread_id)? {
                return gateway
                    .arenas()
                    .candidate_diff(&arena_id, &candidate.candidate_id)
                    .await
                    .map_err(super::orchestration::orchestration_error)?
                    .ok_or_else(|| error(404, "Candidate worktree unavailable"));
            }
        }
        let pty = self.pty.clone();
        tokio::task::spawn_blocking(move || {
            if let Some(thread) = thread {
                return workspace_diff(root(&thread)?, None).map_err(internal);
            }
            let id = PtySessionId(params.thread_id.0);
            if !pty.is_session_accessible_for_diff(&id).map_err(internal)? {
                return Err(error(404, "Unknown PTY session"));
            }
            let session = storage
                .get_pty_session(&id)
                .map_err(internal)?
                .ok_or_else(|| error(404, "Unknown PTY session"))?;
            workspace_diff(Path::new(&session.cwd), None).map_err(internal)
        })
        .await
        .map_err(internal)?
    }

    async fn submit_review_batch(&self, params: ReviewBatchSubmission) -> RpcResult<TurnId> {
        self.gateway()?
            .prompt(params.thread_id.clone(), Prompt::Review(params))
            .await
    }
}
