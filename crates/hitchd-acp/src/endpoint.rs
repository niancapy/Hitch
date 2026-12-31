//! One endpoint owns one engine session. Only assistant text contributes to the turn result.
use crate::process_cage::{OsSandboxPolicy, ProcessCageError};
use crate::registry::RegistryError;
use async_trait::async_trait;
use hitchd_protocol::{AdapterKind, PermissionMode};
use serde::Deserialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use thiserror::Error;
use tokio::sync::{mpsc, watch};

#[derive(Clone)]
pub struct AcpSessionConfig {
    pub adapter: AdapterKind,
    pub workspace_root: PathBuf,
    /// Ask defers mutations and commands. Auto checks trusted workspace boundaries.
    /// FullAccess selects unrestricted engine permissions and disables the OS sandbox.
    pub permission_mode: PermissionMode,
    pub is_trusted_worktree: bool,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub extra_args: Vec<String>,
    pub os_sandbox: OsSandboxPolicy,
    /// The caller supplies only the servers granted to this worker.
    pub mcp_servers: Vec<Value>,
}

impl AcpSessionConfig {
    pub(crate) fn effective_sandbox(&self) -> OsSandboxPolicy {
        if self.permission_mode == PermissionMode::FullAccess {
            OsSandboxPolicy::Disabled
        } else {
            self.os_sandbox.clone()
        }
    }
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
    ContextUsage {
        /// A cost-only reply signal has no window measurement.
        used_tokens: Option<usize>,
        is_reply_usage: bool,
    },
    AvailableCommands {
        commands: Vec<String>,
    },
    ApiUsage {
        /// Cumulative ACP snapshots are estimates until the response settles.
        provisional: bool,
        provider_name: String,
        input_tokens: u64,
        output_tokens: u64,
        est_cost_usd: f64,
    },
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

impl AcpTurnEvent {
    pub(crate) fn usage(message: &Value) -> Result<Option<Self>, AcpError> {
        let usage = match message.get("usage") {
            Some(value) if !value.is_null() => value,
            _ if message["sessionUpdate"] == "usage_update" => message,
            _ => return Ok(None),
        };
        let tokens = |keys: &[&str]| match keys.iter().find_map(|key| usage.get(key)) {
            Some(value) => value
                .as_u64()
                .ok_or(AcpError::Protocol("invalid token count")),
            None => Ok(0),
        };
        let cost = &usage["cost"];
        let usd = if cost["currency"]
            .as_str()
            .is_some_and(|s| !s.eq_ignore_ascii_case("USD"))
        {
            None
        } else {
            cost.get("total")
                .or_else(|| cost.get("amount"))
                .or_else(|| usage.get("est_cost_usd"))
                .or_else(|| usage.get("costUsd"))
                .or_else(|| usage.get("cost"))
        };
        let input_tokens = tokens(&["input", "inputTokens", "input_tokens"])?;
        let output_tokens = tokens(&["output", "outputTokens", "output_tokens"])?;
        if usd.is_none() && input_tokens == 0 && output_tokens == 0 {
            return Ok(None);
        }
        let est_cost_usd = match usd {
            Some(value) => value
                .as_f64()
                .filter(|v| *v >= 0.0)
                .ok_or(AcpError::Protocol("invalid usage cost"))?,
            None => 0.0,
        };
        Ok(Some(Self::ApiUsage {
            provisional: false,
            provider_name: message["provider"]
                .as_str()
                .or_else(|| usage["provider"].as_str())
                .unwrap_or("unknown")
                .into(),
            input_tokens,
            output_tokens,
            est_cost_usd,
        }))
    }
}

pub(crate) fn command_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

pub(crate) struct StartupStderr {
    command: String,
    tail: watch::Receiver<Vec<u8>>,
}

impl StartupStderr {
    pub fn new(command: String) -> (Self, watch::Sender<Vec<u8>>) {
        let (tx, tail) = watch::channel(Vec::new());
        (Self { command, tail }, tx)
    }

    pub fn push(tx: &watch::Sender<Vec<u8>>, bytes: &[u8]) {
        const LIMIT: usize = 512;
        if !tx.is_closed() {
            tx.send_modify(|tail| {
                let chunk = &bytes[bytes.len().saturating_sub(LIMIT)..];
                tail.drain(..(tail.len() + chunk.len()).saturating_sub(LIMIT));
                tail.extend_from_slice(chunk);
            });
        }
    }

    pub async fn describe(&self, error: impl std::fmt::Display) -> String {
        // stdout EOF can precede the final stderr read. Descendants may hold the pipe open.
        let mut tail = self.tail.clone();
        let _ = tokio::time::timeout(std::time::Duration::from_millis(250), async {
            while tail.changed().await.is_ok() {}
        })
        .await;
        let bytes = tail.borrow();
        let mut message = format!("{}: {error}", self.command);
        if !bytes.is_empty() {
            message.push_str(" | stderr: ");
            message.push_str(String::from_utf8_lossy(&bytes).trim());
        }
        message
    }
}

#[derive(Debug, Error)]
pub enum AcpError {
    #[error("ACP startup failed: {0}")]
    Startup(String),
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

/// The engine may qualify a model ID or choose a supported reasoning level.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct ModelPin {
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[async_trait]
pub trait AcpEndpoint: Send + Sync {
    fn adapter(&self) -> &AdapterKind;
    fn session_id(&self) -> &str;
    fn model_pin(&self) -> Option<&ModelPin> {
        None
    }
    fn model_info(&self) -> Option<hitchd_protocol::ModelInfo> {
        None
    }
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
