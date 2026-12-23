//! One endpoint owns one engine session. Only assistant text contributes to the turn result.
use crate::process_cage::{OsSandboxPolicy, ProcessCageError};
use crate::registry::RegistryError;
use async_trait::async_trait;
use hitchd_protocol::{AdapterKind, PermissionMode};
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;
use thiserror::Error;
use tokio::sync::mpsc;

#[derive(Clone)]
pub struct AcpSessionConfig {
    pub adapter: AdapterKind,
    pub workspace_root: PathBuf,
    /// In trusted Antigravity worktrees, Auto and Ask allow scoped file operations
    /// once. Other requests go to the handler. ReadOnly blocks writes and execution.
    pub permission_mode: PermissionMode,
    pub is_trusted_worktree: bool,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub extra_args: Vec<String>,
    pub os_sandbox: OsSandboxPolicy,
    /// The caller supplies only the servers granted to this worker.
    pub mcp_servers: Vec<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpTurnResult {
    pub stop_reason: AcpStopReason,
    pub final_text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AcpStopReason {
    EndTurn,
    Cancelled,
    MaxTokens,
    QuotaExhausted {
        reset_at_ms: Option<i64>,
        reason: String,
    },
    Error {
        message: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPermissionOption {
    pub option_id: String,
    pub kind: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AcpPermissionRequest {
    pub request_id: String,
    pub tool_name: String,
    pub input: Value,
    pub options: Vec<AcpPermissionOption>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AcpPermissionResolution {
    AllowOnce,
    AllowAlways,
    RejectOnce { reason: Option<String> },
    CancelTurn,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AcpTurnEvent {
    AssistantDelta {
        text: String,
    },
    ThoughtDelta {
        text: String,
    },
    ToolCallStarted {
        call_id: String,
        tool_name: String,
        input: Value,
    },
    ToolCallCompleted {
        call_id: String,
        output: Value,
        is_error: bool,
    },
    PermissionRequested {
        request_id: String,
        tool_name: String,
        input: Value,
        options: Vec<AcpPermissionOption>,
    },
    PermissionResolved {
        request_id: String,
        decision: AcpPermissionResolution,
    },
    StderrLine {
        line: String,
    },
    TurnFinished {
        stop_reason: AcpStopReason,
        final_text: String,
    },
}

#[derive(Debug, Error)]
pub enum AcpError {
    #[error(transparent)]
    Pi(#[from] crate::pi_rpc::PiRpcError),
    #[error(transparent)]
    Registry(#[from] RegistryError),
    #[error(transparent)]
    Process(#[from] ProcessCageError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error("ACP protocol error: {0}")]
    Protocol(&'static str),
    #[error("missing ACP permission option {expected_kind}, available kinds: {available_kinds:?}")]
    MissingPermissionOption {
        expected_kind: &'static str,
        available_kinds: Vec<String>,
    },
    #[error("ACP request failed ({code}): {message}")]
    Rpc { code: i32, message: String },
}

#[async_trait]
pub trait AcpPermissionHandler: Send + Sync {
    async fn resolve(&self, req: AcpPermissionRequest) -> AcpPermissionResolution;
}

#[async_trait]
pub trait AcpEndpoint: Send + Sync {
    fn adapter(&self) -> &AdapterKind;
    fn session_id(&self) -> &str;
    async fn prompt(
        &mut self,
        text: &str,
        event_tx: Option<mpsc::UnboundedSender<AcpTurnEvent>>,
    ) -> Result<AcpTurnResult, AcpError>;
    async fn steer(&mut self, text: &str) -> Result<(), AcpError>;
    async fn set_model(&mut self, model: &str, effort: Option<&str>) -> Result<(), AcpError>;
    async fn cancel(&mut self) -> Result<(), AcpError>;
    async fn shutdown(self: Box<Self>) -> Result<(), AcpError>;
}
