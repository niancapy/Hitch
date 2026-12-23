use super::{
    GatewayState, RpcResult, now_ms,
    rpc::{error, internal},
};
use async_trait::async_trait;
use hitchd_protocol::*;
use hitchd_storage::{PtySessionStatus, Storage};
use hitchd_workspace::{ShadowCheckpointManager, format_review_batch_prompt, workspace_diff};
use serde_json::json;
use std::{
    collections::HashSet,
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
    orphaned: HashSet<PtySessionId>,
}

impl GitWorkspace {
    pub(super) fn new(storage: &Storage) -> hitchd_storage::Result<Self> {
        // Capture orphans before PTY startup reconciliation stamps them with a new exit time.
        let orphaned = storage
            .list_pty_sessions(None, true)?
            .into_iter()
            .map(|session| session.pty_id)
            .collect();
        Ok(Self {
            gateway: OnceLock::new(),
            orphaned,
        })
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
    Review(ReviewBatchSubmission),
}

impl Prompt {
    pub(super) fn prepare(
        self,
        storage: &Storage,
        thread: &ThreadSummary,
        turn: &TurnId,
    ) -> RpcResult<String> {
        let path = root(thread)?;
        let text = match self {
            Self::Text(text) => text,
            Self::Review(batch) => {
                let files = workspace_diff(path, None).map_err(internal)?;
                format_review_batch_prompt(&batch, &files)
            }
        };
        // A linked worktree has a .git file in place of the normal directory.
        if path.join(".git").try_exists().map_err(internal)? {
            // A prior turn may have finished between thread lookup and the session lock.
            let last_seq = storage
                .get_thread(&thread.thread_id)
                .map_err(internal)?
                .ok_or_else(|| error(404, "Unknown thread"))?
                .last_seq;
            ShadowCheckpointManager::new(storage)
                .capture_turn_checkpoint(path, &thread.thread_id, turn, last_seq, now_ms())
                .map_err(internal)?;
        }
        Ok(text)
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
            ShadowCheckpointManager::new(storage)
                .rollback_to_checkpoint(root(&thread)?, &checkpoint)
                .map_err(internal)?;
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
        let (cwd, terminal) = tokio::task::spawn_blocking(move || -> RpcResult<_> {
            if let Some(thread) = storage.get_thread(&params.thread_id).map_err(internal)? {
                return Ok((root(&thread)?.to_owned(), None));
            }
            let session = storage
                .get_pty_session(&PtySessionId(params.thread_id.0))
                .map_err(internal)?
                .ok_or_else(|| error(404, "Unknown thread"))?;
            Ok((session.cwd.into(), Some((session.pty_id, session.status))))
        })
        .await
        .map_err(internal)??;
        if let Some((id, status)) = terminal {
            let config = gateway.registry.config();
            let visible = match status {
                PtySessionStatus::Exited { ended_at_ms, .. } => {
                    let retention =
                        i128::from(config.terminal_and_surface.exited_retention_secs) * 1000;
                    !self.orphaned.contains(&id)
                        && i128::from(ended_at_ms) + retention > i128::from(now_ms())
                }
                PtySessionStatus::Running => {
                    let service = gateway
                        .pty
                        .as_ref()
                        .ok_or_else(|| error(404, "Unknown PTY session"))?;
                    let sessions = service
                        .list(PtyListParams {
                            target_node_id: NodeId(config.node_id.clone()),
                            project_id: None,
                            running_only: Some(true),
                        })
                        .await?;
                    sessions.iter().any(|s| s.pty_id == id && s.running)
                }
            };
            if !visible {
                return Err(error(404, "Unknown PTY session"));
            }
        }
        tokio::task::spawn_blocking(move || workspace_diff(&cwd, None).map_err(internal))
            .await
            .map_err(internal)?
    }

    async fn submit_review_batch(&self, params: ReviewBatchSubmission) -> RpcResult<TurnId> {
        self.gateway()?
            .prompt(params.thread_id.clone(), Prompt::Review(params))
            .await
    }
}
