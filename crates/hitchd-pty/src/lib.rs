//! Interactive shells and human-operated TUI workers.
//!
//! The gateway shares its registry and storage with this node-local manager.
//! Attach snapshots and live frames share an exclusive end offset. On broadcast
//! lag, reattach at the last delivered offset. Only lifecycle metadata is durable.
//! Dropping the manager requests shutdown of all its running process trees.
//! A successful write means the session accepted the frame into its bounded queue.
//! On restart only metadata survives. Diff access ends at the retention deadline.

mod brief;
mod manager;
mod ring;
mod tui_launcher;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

pub use hitchd_protocol::{PTY_BINARY_FRAME_TAG, PtySessionId};
pub use manager::{PtyAttachStream, PtySessionManager};
pub use ring::PtyRingBuffer;

#[derive(Debug, thiserror::Error)]
pub enum PtyError {
    #[error("unknown PTY session")]
    NotFound,
    #[error("PTY session has exited")]
    Exited,
    #[error("PTY session is running")]
    Running,
    #[error("PTY input queue is full")]
    InputBackpressure,
    #[error("invalid PTY request: {0}")]
    Invalid(&'static str),
    #[error(transparent)]
    Registry(#[from] hitchd_acp::registry::RegistryError),
    #[error(transparent)]
    Workspace(#[from] hitchd_workspace::WorkspaceError),
    #[error(transparent)]
    Storage(#[from] hitchd_storage::StorageError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Join(#[from] tokio::task::JoinError),
    #[error("PTY shutdown failed: {0}")]
    Shutdown(String),
}

#[cfg(test)]
mod tests {
    #[test]
    fn pty_stream_uses_the_reserved_frame_tag() {
        assert_eq!(super::PTY_BINARY_FRAME_TAG, 0x01);
    }
}
