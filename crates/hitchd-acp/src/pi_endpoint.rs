//! Translate Pi JSONL turns and loopback approvals into the shared ACP contract.
use crate::{
    AdapterKind,
    endpoint::*,
    permission_broker::{PiPermissionDecider, PiPermissionDecision, PiPermissionRequest},
    pi_rpc::{PiRpcError, PiRpcTransport},
    registry::NodeAgentRegistry,
};
use async_trait::async_trait;
use hitchd_protocol::PermissionMode;
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

type Events = mpsc::UnboundedSender<AcpTurnEvent>;

enum ApprovalScope {
    Idle,
    Active {
        events: Option<mpsc::WeakUnboundedSender<AcpTurnEvent>>,
        gate: watch::Sender<bool>,
    },
    Cancelled,
}

struct Permissions {
    handler: Arc<dyn AcpPermissionHandler>,
    scope: watch::Sender<ApprovalScope>,
}

#[async_trait]
impl PiPermissionDecider for Permissions {
    async fn decide(&self, request: PiPermissionRequest) -> PiPermissionDecision {
        let mut turn = self.scope.subscribe();
        let (events, gate) = match &*turn.borrow_and_update() {
            ApprovalScope::Active { events, gate } => {
                (events.as_ref().and_then(|tx| tx.upgrade()), gate.clone())
            }
            ApprovalScope::Idle | ApprovalScope::Cancelled => {
                return PiPermissionDecision {
                    approved: false,
                    reason: Some("No active turn".into()),
                };
            }
        };
        let request_id = Uuid::new_v4().to_string();
        let req = AcpPermissionRequest {
            request_id: request_id.clone(),
            tool_name: request.tool_name,
            input: request.input,
            options: ["allow_once", "allow_always", "reject_once"]
                .into_iter()
                .map(|kind| AcpPermissionOption {
                    option_id: kind.into(),
                    kind: kind.into(),
                    name: kind.replace('_', " "),
                })
                .collect(),
        };
        if let Some(tx) = &events {
            let _ = tx.send(AcpTurnEvent::PermissionRequested {
                request_id: request_id.clone(),
                tool_name: req.tool_name.clone(),
                input: req.input.clone(),
                options: req.options.clone(),
            });
        }
        // Pi may be waiting on this HTTP reply before it can process abort.
        let decision = tokio::select! {
            biased;
            _ = turn.changed() => AcpPermissionResolution::CancelTurn,
            decision = self.handler.resolve(req) => {
                if decision == AcpPermissionResolution::CancelTurn {
                    gate.send_replace(false);
                    self.scope.send_replace(ApprovalScope::Cancelled);
                }
                decision
            },
        };
        if let Some(tx) = events {
            let _ = tx.send(AcpTurnEvent::PermissionResolved {
                request_id,
                decision: decision.clone(),
            });
        }
        let reason = match decision {
            AcpPermissionResolution::AllowOnce | AcpPermissionResolution::AllowAlways => None,
            AcpPermissionResolution::RejectOnce { reason } => {
                Some(reason.unwrap_or_else(|| "Permission denied".into()))
            }
            AcpPermissionResolution::CancelTurn => Some("Turn cancelled".into()),
        };
        PiPermissionDecision {
            approved: reason.is_none(),
            reason,
        }
    }
}

pub(crate) struct PiAcpEndpoint {
    transport: PiRpcTransport,
    permissions: Arc<Permissions>,
    adapter: AdapterKind,
    session_id: String,
    provider: Option<String>,
    default_effort: Option<String>,
    pin: ModelPin,
}

impl PiAcpEndpoint {
    pub(crate) async fn spawn(
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        handler: Arc<dyn AcpPermissionHandler>,
        tools: Option<&crate::tool_broker::BotToolBroker>,
    ) -> Result<Self, AcpError> {
        let permissions = Arc::new(Permissions {
            handler,
            scope: watch::channel(ApprovalScope::Idle).0,
        });
        let mode = match config.permission_mode {
            PermissionMode::Auto if !config.is_trusted_worktree => PermissionMode::Ask,
            mode => mode,
        };
        let transport = PiRpcTransport::spawn_with_options(
            registry,
            config.adapter.clone(),
            &config.workspace_root,
            mode,
            permissions.clone(),
            config.effective_sandbox(),
            &config.extra_args,
            tools,
            false,
        )
        .await
        .map_err(|error| match error {
            PiRpcError::Registry(error) => AcpError::Registry(error),
            other => AcpError::Pi(other),
        })?;
        let state = transport.state().await?;
        let mut endpoint = Self {
            transport,
            permissions,
            adapter: config.adapter,
            session_id: field(&state, "sessionId")?,
            provider: state["model"]["provider"].as_str().map(str::to_owned),
            default_effort: state["thinkingLevel"].as_str().map(str::to_owned),
            pin: ModelPin::default(),
        };
        if config.model.is_some() || config.effort.is_some() {
            endpoint
                .set_model(
                    config.model.as_deref().unwrap_or_default(),
                    config.effort.as_deref(),
                )
                .await?;
        }
        Ok(endpoint)
    }
}

fn field(value: &Value, key: &'static str) -> Result<String, AcpError> {
    value[key]
        .as_str()
        .map(str::to_owned)
        .ok_or(AcpError::Protocol(key))
}

fn turn_event(mut event: Value) -> Result<Option<AcpTurnEvent>, AcpError> {
    let update = &event["assistantMessageEvent"];
    Ok(Some(match event["type"].as_str() {
        Some("message_update") => match update["type"].as_str() {
            Some("text_delta") => AcpTurnEvent::AssistantDelta {
                text: field(update, "delta")?,
            },
            Some("thinking_delta") => AcpTurnEvent::ThoughtDelta {
                text: field(update, "delta")?,
            },
            _ => return Ok(None),
        },
        Some("tool_execution_start") => AcpTurnEvent::ToolCallStarted {
            call_id: field(&event, "toolCallId")?,
            tool_name: field(&event, "toolName")?,
            input: event["args"].take(),
        },
        Some("tool_execution_end") => AcpTurnEvent::ToolCallCompleted {
            call_id: field(&event, "toolCallId")?,
            output: event["result"].take(),
            is_error: event["isError"]
                .as_bool()
                .ok_or(AcpError::Protocol("missing isError"))?,
        },
        _ => return Ok(None),
    }))
}

#[async_trait]
impl AcpEndpoint for PiAcpEndpoint {
    fn adapter(&self) -> &AdapterKind {
        &self.adapter
    }
    fn session_id(&self) -> &str {
        &self.session_id
    }

    fn model_pin(&self) -> Option<&ModelPin> {
        Some(&self.pin)
    }

    async fn prompt(
        &mut self,
        text: &str,
        events: Option<Events>,
    ) -> Result<AcpTurnResult, AcpError> {
        self.permissions.scope.send_replace(ApprovalScope::Active {
            events: events.as_ref().map(Events::downgrade),
            gate: self.transport.approval_gate(),
        });
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut final_text = String::new();
        let forward = async {
            while let Some(raw) = rx.recv().await {
                if let Some(event) = turn_event(raw)? {
                    if let AcpTurnEvent::AssistantDelta { text } = &event {
                        final_text.push_str(text);
                    }
                    if let Some(tx) = &events {
                        let _ = tx.send(event);
                    }
                }
            }
            Ok::<_, AcpError>(())
        };
        let mut scope = self.permissions.scope.subscribe();
        let run = async {
            let prompt = self.transport.prompt(text, tx);
            tokio::pin!(prompt);
            tokio::select! {
                biased;
                _ = scope.changed() => {
                    // Return the HTTP denial independently: Pi can wait for it before reading abort.
                    self.transport.abort().await?;
                    prompt.await
                }
                result = &mut prompt => result,
            }
        };
        let (result, forwarded) = tokio::join!(run, forward);
        let cancelled = matches!(*scope.borrow(), ApprovalScope::Cancelled);
        self.permissions.scope.send_replace(ApprovalScope::Idle);
        forwarded?;
        let result = match result {
            Err(PiRpcError::Rpc(message)) => {
                if let Some(stop_reason) = crate::quirks::quota_stop(&message, None, false) {
                    return Ok(AcpTurnResult {
                        stop_reason,
                        final_text,
                    });
                }
                return Err(PiRpcError::Rpc(message).into());
            }
            other => other?,
        };
        // A retry can supersede streamed text. Prefer the settled assistant blocks.
        let mut stop_reason = AcpStopReason::EndTurn;
        let mut settled = String::new();
        for msg in result
            .messages
            .iter()
            .filter(|msg| msg["role"] == "assistant")
        {
            if let (Some(tx), Some(usage)) = (&events, AcpTurnEvent::usage(msg)?) {
                let _ = tx.send(usage);
            }
            for block in msg["content"].as_array().into_iter().flatten() {
                if block["type"] == "text" {
                    settled.push_str(&field(block, "text")?);
                }
            }
            stop_reason = match msg["stopReason"].as_str() {
                Some("aborted") => AcpStopReason::Cancelled,
                Some("length") => AcpStopReason::MaxTokens,
                Some("error") => {
                    let message = field(msg, "errorMessage")?;
                    crate::quirks::quota_stop(&message, msg["resetAtMs"].as_i64(), false)
                        .unwrap_or(AcpStopReason::Error { message })
                }
                _ => AcpStopReason::EndTurn,
            };
        }
        if !settled.is_empty() {
            final_text = settled;
        }
        if cancelled {
            stop_reason = AcpStopReason::Cancelled;
        }
        if let Some(tx) = events {
            let _ = tx.send(AcpTurnEvent::TurnFinished {
                stop_reason: stop_reason.clone(),
                final_text: final_text.clone(),
            });
        }
        Ok(AcpTurnResult {
            stop_reason,
            final_text,
        })
    }

    async fn steer(&mut self, text: &str) -> Result<(), AcpError> {
        Ok(self.transport.steer(text).await?)
    }

    async fn set_model(&mut self, model: &str, effort: Option<&str>) -> Result<(), AcpError> {
        if !model.is_empty() {
            let (provider, id) = match model.split_once('/') {
                Some(parts) => parts,
                None => (
                    self.provider
                        .as_deref()
                        .ok_or(AcpError::Protocol("Pi model requires a provider"))?,
                    model,
                ),
            };
            if provider.is_empty() || id.is_empty() {
                return Err(AcpError::Protocol("empty Pi provider or model"));
            }
            self.transport.set_model(provider, id).await?;
            self.pin.model = Some(format!("{provider}/{id}"));
            self.provider = Some(provider.to_owned());
        }
        if let Some(level) = effort.or_else(|| {
            self.default_effort
                .as_deref()
                .filter(|_| self.pin.effort.is_some())
        }) {
            self.transport.set_thinking_level(level).await?;
        }
        self.pin.effort = effort.map(str::to_owned);
        Ok(())
    }

    async fn cancel(&mut self) -> Result<(), AcpError> {
        self.permissions.scope.send_replace(ApprovalScope::Idle);
        Ok(self.transport.abort().await?)
    }

    async fn shutdown(self: Box<Self>) -> Result<(), AcpError> {
        Ok(self.transport.shutdown().await?)
    }
}
