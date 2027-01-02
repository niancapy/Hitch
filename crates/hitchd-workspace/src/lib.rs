//! Worktree preparation, fenced leases, checkpoints and diffs.
//! Run synchronous repository and lease operations on the host's blocking pool.
//!
//! GitWorktree publishes Preparing → ApplyingIncludes → RunningSetup → Ready,
//! or Failed at the first error. Includes are copies of ignored files. Exact
//! exclusions live in the common Git directory shared by sibling worktrees.
//! InPlaceExclusive callers verify the run and epoch at the write boundary.
//! Each turn pins a tree before inserting its storage row. Rollback requires
//! both records and restores workdir bytes independently of the staging area.

pub mod checkpoint;
pub mod diff;
pub mod inspect;
pub mod lease;
pub mod preview;
pub mod verify;
pub mod worktree;

pub use checkpoint::{RollbackReport, ShadowCheckpointManager};
pub use diff::{format_review_batch_prompt, workspace_diff};
pub use hitchd_protocol::WorkspaceStrategyKind;
use hitchd_protocol::{NodeId, RunId};
pub use lease::{LeaseStore, MountLease};
pub use verify::{
    DEFAULT_MAX_STDERR_BYTES, DEFAULT_VERIFY_TIMEOUT, VERIFY_TIMEOUT_EXIT_CODE, VerifyCommandSpec,
    VerifyRunOutcome, VerifyRunner, run_verify_commands,
};
pub use worktree::{WorktreeManager, WorktreeState};

type Result<T> = std::result::Result<T, WorkspaceError>;

/// Check every existing component, including Windows junctions. A snapshot may
/// address the link itself, but includes must never dereference one.
fn checked_path(
    root: &std::path::Path,
    relative: &std::path::Path,
    allow_leaf_link: bool,
) -> Result<std::path::PathBuf> {
    use std::path::Component;
    let mut path = root.to_owned();
    let mut parts = relative.components().peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(WorkspaceError::UnsafePath);
        };
        if name.eq_ignore_ascii_case(".git") {
            return Err(WorkspaceError::UnsafePath);
        }
        path.push(name);
        let metadata = match path.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        if allow_leaf_link && parts.peek().is_none() && metadata.is_symlink() {
            continue;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return Err(WorkspaceError::UnsafePath);
            }
        }
        if metadata.is_symlink() {
            return Err(WorkspaceError::UnsafePath);
        }
    }
    Ok(path)
}

#[derive(Debug, thiserror::Error)]
pub enum WorkspaceError {
    #[error(transparent)]
    Git(#[from] git2::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Sql(#[from] rusqlite::Error),
    #[error(transparent)]
    Storage(#[from] hitchd_storage::StorageError),
    #[error(transparent)]
    Pattern(#[from] globset::Error),
    #[error(transparent)]
    Process(#[from] hitchd_acp::process_cage::ProcessCageError),
    #[error(transparent)]
    Task(#[from] tokio::task::JoinError),
    #[error(
        "mount held by {holder_run_id:?} on {holder_node_id:?} at epoch {lease_epoch} until {expires_at_ms}"
    )]
    MountLocked {
        holder_run_id: RunId,
        holder_node_id: NodeId,
        lease_epoch: u64,
        expires_at_ms: i64,
    },
    #[error("stale or expired mount lease")]
    StaleLease,
    #[error("invalid lease duration or timestamp")]
    InvalidExpiry,
    #[error("unsafe workspace path or name")]
    UnsafePath,
    #[error("worktree is dirty or locked")]
    WorktreeBusy,
    #[error("setup command {step} failed ({status}): {log}")]
    SetupFailed {
        step: usize,
        status: std::process::ExitStatus,
        log: String,
    },
    #[error("checkpoint does not match its pinned tree")]
    InvalidCheckpoint,
    #[error("invalid verify command spec: {0}")]
    InvalidVerifySpec(String),
    #[error("workdir is not a valid git repository ({path}): {source}")]
    NotAGitRepository {
        path: std::path::PathBuf,
        #[source]
        source: git2::Error,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusive_and_read_only_mounts_are_distinct() {
        assert_ne!(
            WorkspaceStrategyKind::InPlaceExclusive,
            WorkspaceStrategyKind::ReadOnly
        );
    }
}
