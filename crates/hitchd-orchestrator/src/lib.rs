//! Bot and worker orchestration, permissions and board gates.
//! The gateway supplies enabled slots, a shared redactor and an ACP/Mesh backend.
//! Each instance owns its live runs. Scope and depth come only from the gateway.

pub mod board;
pub mod board_mcp;
pub mod bot_host;
pub mod bot_mind;
mod context_firewall;
pub mod group_chat;
mod handoff;
mod profiles;
mod quota;
pub mod takeover;
mod worker;
pub mod worker_mcp;

pub use context_firewall::*;
pub use handoff::*;
pub use profiles::*;
pub use quota::*;
pub use worker::*;
pub use worker_mcp::{handle_mcp_request, serve_stdio};

use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;

pub type Result<T> = std::result::Result<T, OrchestratorError>;

#[derive(Debug, Error)]
pub enum OrchestratorError {
    #[error("MaxDepthExceeded: only a coordinator may spawn workers")]
    MaxDepthExceeded,
    #[error("invalid request: {0}")]
    Invalid(&'static str),
    #[error("no available worker: {0}")]
    Unavailable(String),
    #[error("TurnBudgetReached: spent_micros={spent_micros}, cap_micros={cap_micros}")]
    TurnBudgetReached { spent_micros: i64, cap_micros: i64 },
    #[error("worker backend: {0}")]
    Backend(String),
    #[error(transparent)]
    Storage(#[from] hitchd_storage::StorageError),
    #[error(transparent)]
    Workspace(#[from] hitchd_workspace::WorkspaceError),
    #[error(transparent)]
    Git(#[from] git2::Error),
    #[error(transparent)]
    BotMind(#[from] crate::bot_mind::BotMindError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Join(#[from] tokio::task::JoinError),
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn utc_date() -> String {
    humantime::format_rfc3339_seconds(SystemTime::now()).to_string()[..10].to_owned()
}

fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub use hitchd_protocol::BoardColumnState;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_issues_are_distinct_from_review() {
        assert_ne!(BoardColumnState::Blocked, BoardColumnState::InReview);
    }
}

pub mod channels;
