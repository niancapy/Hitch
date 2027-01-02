//! Consultations use a single isolated ACP session, without a BotHome broker,
//! durable thread or history replay from a previous consultation.
use super::{
    GatewayState, RpcResult, now_ms,
    rpc::{error, internal},
    runtime::disabled,
};
use async_trait::async_trait;
use hitchd_acp::endpoint::{
    AcpPermissionHandler, AcpPermissionRequest, AcpPermissionResolution, AcpStopReason,
    AcpTurnEvent,
};
use hitchd_orchestrator::{TurnBudget, bot_mind::ProgressiveContextBuilder};
use hitchd_protocol::*;
use hitchd_storage::StreamingRedactor;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use uuid::Uuid;

pub(super) struct Consultation {
    pub controller: NodeId,
    events: Vec<ThreadEvent>,
}

pub(super) struct ReadOnly;

#[async_trait]
impl AcpPermissionHandler for ReadOnly {
    async fn resolve(&self, _: AcpPermissionRequest) -> AcpPermissionResolution {
        AcpPermissionResolution::RejectOnce {
            reason: Some("Read-only consultation".into()),
        }
    }
}

impl GatewayState {
    pub(super) fn consult_history(&self, id: &ThreadId, after: u64) -> RpcResult<Vec<ThreadEvent>> {
        let sessions = self.consultations.lock().unwrap();
        let session = sessions
            .get(id)
            .ok_or_else(|| error(404, "Expired consultation"))?;
        Ok(session
            .events
            .iter()
            .filter(|e| e.seq > after)
            .take(super::socket::PAGE_SIZE)
            .cloned()
            .collect())
    }

    pub(super) async fn start_consult(
        self: &Arc<Self>,
        bot: &BotDetails,
        home: &ThreadSummary,
        controller: &NodeId,
        text: String,
    ) -> RpcResult<(ThreadId, TurnId)> {
        let adapter = home.adapter.clone();
        let slot = self
            .registry
            .ensure_enabled(&adapter)
            .map_err(disabled)?
            .config;
        self.check_quota(&adapter)?;
        let context = ProgressiveContextBuilder::new((*self.tool_mind).clone())
            .build_cold_start(&bot.record.bot_id, &[])
            .map_err(internal)?;
        let dir = tempfile::tempdir().map_err(internal)?;
        let config = self.session_config(
            slot,
            dir.path().to_owned(),
            PermissionMode::Ask,
            bot.default_model.clone().filter(|s| !s.trim().is_empty()),
            bot.default_effort.clone().filter(|s| !s.trim().is_empty()),
        );
        let engine = self
            .spawner
            .spawn(&self.registry, config, Arc::new(ReadOnly))
            .await
            .map_err(|_| error(502, "Consultation session failed"))?;
        let id = ThreadId(format!(
            "consult_{}_{}",
            hex::encode(&home.origin_node_id.0),
            Uuid::now_v7()
        ));
        let turn = TurnId(Uuid::new_v4().to_string());
        self.consultations.lock().unwrap().insert(
            id.clone(),
            Consultation {
                controller: controller.clone(),
                events: vec![],
            },
        );
        let state = self.clone();
        let result = (id.clone(), turn.clone());
        tokio::spawn(async move {
            let append = |event_kind, payload: Value| {
                let mut sessions = state.consultations.lock().unwrap();
                let events = &mut sessions.get_mut(&id).unwrap().events;
                events.push(ThreadEvent {
                    thread_id: id.clone(),
                    turn_id: turn.clone(),
                    item_id: None,
                    seq: events.len() as u64 + 1,
                    event_kind,
                    payload,
                    created_at_ms: now_ms(),
                });
            };
            let text = state.redactor.redact_str(&text);
            let prompt = format!(
                "Read-only consultation. Answer only. Do not use tools, edit files, send messages or save memories.\n{context}\n{text}"
            );
            let mut redactor = StreamingRedactor::default();
            let mut engine = Some(engine);
            let run = async {
                let mut budget = TurnBudget::new(None).map_err(internal)?;
                let guard = hitchd_acp::scheduling::AcpTurnGuardState::new(true);
                guard.mark_prompt_start();
                let (_cancel, mut rx) = tokio::sync::oneshot::channel();
                let mut size = 0;
                let outcome = super::runtime::drive_inner(
                    &mut engine,
                    &prompt,
                    &mut rx,
                    &guard,
                    (&state, dir.path()),
                    None,
                    |event| {
                        state.charge(&adapter, &event, &mut budget)?;
                        if let AcpTurnEvent::AssistantDelta { text } = event {
                            size += text.len();
                            if size > 1024 * 1024 {
                                return Err(error(413, "Consultation reply too large"));
                            }
                            let text = redactor.push(&text, &state.redactor);
                            if !text.is_empty() {
                                append(ThreadEventKind::AssistantDelta, json!({"text":text}));
                            }
                        }
                        Ok(None)
                    },
                )
                .await?;
                state.cooldown(&adapter, &outcome.stop_reason)?;
                Ok::<_, JsonRpcError>(outcome)
            };
            let outcome = tokio::time::timeout(Duration::from_secs(600), run).await;
            let tail = redactor.flush(&state.redactor);
            if !tail.is_empty() {
                append(ThreadEventKind::AssistantDelta, json!({"text":tail}));
            }
            match outcome {
                Ok(Ok(r))
                    if r.final_text.len() <= 1024 * 1024
                        && matches!(
                            r.stop_reason,
                            AcpStopReason::EndTurn | AcpStopReason::MaxTokens
                        ) =>
                {
                    append(
                        ThreadEventKind::TurnCompleted,
                        json!({"final_text":state.redactor.redact_str(&r.final_text)}),
                    )
                }
                _ => append(
                    ThreadEventKind::TurnFailed,
                    json!({"message":"Consultation failed or expired"}),
                ),
            }
            // Windows cannot remove the working directory while the bridge still holds it.
            if let Some(engine) = engine {
                let _ = tokio::time::timeout(Duration::from_secs(5), engine.shutdown()).await;
            }
            drop(dir);
            let weak = Arc::downgrade(&state);
            drop(state);
            tokio::time::sleep(Duration::from_secs(300)).await;
            if let Some(state) = weak.upgrade() {
                state.consultations.lock().unwrap().remove(&id);
            }
        });
        Ok(result)
    }
}

impl GatewayState {
    pub(super) async fn consultation_result(
        &self,
        id: &ThreadId,
        turn: &TurnId,
        owner: Option<&NodeId>,
    ) -> RpcResult<Value> {
        if !id.0.starts_with("consult_") {
            return Err(super::rpc::invalid());
        }
        let owner = owner.cloned().map(super::socket::RemoteOwner::BotOrWorker);
        let wait = async {
            let mut cursor = 0;
            let mut deltas = String::new();
            loop {
                let (events, more) = super::socket::page(self, id, owner.as_ref(), cursor).await?;
                for event in events {
                    if event.turn_id != *turn {
                        return Err(super::rpc::invalid());
                    }
                    cursor = event.seq;
                    match event.event_kind {
                        ThreadEventKind::TurnCompleted => {
                            let text = event.payload["final_text"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .unwrap_or(&deltas);
                            return Ok(super::collaboration::bounded(
                                json!({"final_text":self.redactor.redact_str(text)}),
                            ));
                        }
                        ThreadEventKind::TurnFailed => {
                            return Err(error(502, "Consultation failed"));
                        }
                        ThreadEventKind::AssistantDelta if deltas.len() < 1024 * 1024 => {
                            deltas.push_str(event.payload["text"].as_str().unwrap_or_default())
                        }
                        _ => {}
                    }
                }
                if !more {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(55), wait)
            .await
            .map_err(|_| error(408, "Consultation timed out"))?
    }
}
