//! Worker turns outlive the mesh RPC deadline. Scope each exchange to a verified
//! peer, connection epoch and fresh token. Only Arena round-trips an isolated tree.
//! Interactive callers opt in with worker.stream. The transfer UUID doubles as
//! the attempt ID. Only a contiguous prefix is committed; outcome owns the tail.
use super::*;
use crate::gateway::mesh::{mesh_error, transfer::Transfer};
use hitchd_mesh::{
    identity::MeshError,
    relay::{MeshRouter, Route},
    transport::MeshFrame,
    workspace_sync::*,
};
use hitchd_storage::{SecretRedactor, StreamingRedactor};
use serde_json::Value;
use std::time::Duration;
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep, timeout, timeout_at},
};
use uuid::Uuid;

#[cfg(test)]
mod tests;

pub(in crate::gateway) struct MeshStream {
    router: Arc<MeshRouter>,
    peer: NodeId,
    token: String,
    root: PathBuf,
    redactor: SecretRedactor,
    seq: u64,
    dropped: bool,
    pub(in crate::gateway) input_tokens: u64,
    pub(in crate::gateway) output_tokens: u64,
}

impl MeshStream {
    pub(in crate::gateway) async fn send(
        &mut self,
        kind: ThreadEventKind,
        stream: &mut StreamingRedactor,
        chunk: &str,
        finish: bool,
    ) -> RpcResult<bool> {
        if self.dropped {
            return Ok(false);
        }
        // The agent can create or update .env during the prompt.
        let root = self.root.clone();
        let redactor = self.redactor.clone();
        tokio::task::spawn_blocking(move || redactor.load_workspace_env_files(&root))
            .await
            .map_err(internal)?
            .map_err(internal)?;
        let mut text = stream.push(chunk, &self.redactor);
        if finish {
            text.push_str(&stream.flush(&self.redactor));
        }
        if text.is_empty() {
            return Ok(false);
        }
        let frame = MeshFrame::Event(json!({
            "transfer": self.token,
            "delta": {"attempt_id": self.token, "stream_seq": self.seq + 1, "kind": kind, "text": text}
        }));
        match self.router.route_binary_stream(&self.peer, frame) {
            Ok(()) => {
                self.seq += 1;
                Ok(true)
            }
            Err(MeshError::Busy) => {
                self.dropped = true;
                Ok(false)
            }
            Err(err) => Err(mesh_error(err)),
        }
    }
}

async fn send_worker_control(
    router: &MeshRouter,
    peer: &NodeId,
    frame: MeshFrame,
    mut link: watch::Receiver<()>,
) -> RpcResult<()> {
    let retry = async {
        loop {
            match router.route_binary_stream(peer, frame.clone()) {
                Err(MeshError::Busy) => sleep(Duration::from_millis(15)).await,
                result => return result.map_err(mesh_error),
            }
        }
    };
    tokio::select! {
        biased;
        _ = link.changed() => Err(error(502, "Worker disconnected")),
        result = timeout(Duration::from_secs(3), retry) =>
            result.map_err(|_| error(408, "Worker send timeout"))?,
    }
}

// Keep ready and the task's terminal result independent of the prefix waiting on SQLite.
async fn collect_worker(
    mut incoming: Transfer,
    token: String,
    ready: oneshot::Sender<bool>,
    deltas: mpsc::Sender<Value>,
) -> RpcResult<Value> {
    let mut ready = Some(ready);
    let mut dropped = false;
    loop {
        let (field, value) = tokio::select! {
            biased;
            _ = deltas.closed() => return Err(error(502, "Worker receiver closed")),
            msg = incoming.next_any(&["outcome", "ready", "delta"]) => msg?,
        };
        if field == "outcome" {
            if value.get("attempt_id").is_some_and(|id| id != &token) {
                continue;
            }
            return Ok(value);
        }
        if field == "ready" {
            if let Some(tx) = ready.take() {
                tx.send(value["stream"] == true)
                    .map_err(|_| error(502, "Worker receiver closed"))?;
            }
        } else if ready.is_none()
            && !dropped
            && value["attempt_id"] == token
            && deltas.try_send(value).is_err()
        {
            dropped = true;
        }
    }
}

fn cancelled() -> (AcpTurnResult, AttemptReport) {
    (
        AcpTurnResult {
            stop_reason: AcpStopReason::Cancelled,
            final_text: String::new(),
        },
        AttemptReport::default(),
    )
}

struct RemoteRun<'a> {
    state: &'a GatewayState,
    peer: &'a NodeId,
    token: String,
}

impl Drop for RemoteRun<'_> {
    fn drop(&mut self) {
        let frame = MeshFrame::Event(json!({"transfer":self.token,"finish":true}));
        if self
            .state
            .mesh
            .router
            .route_binary_stream(self.peer, frame)
            .is_err()
        {
            eprintln!("hitchd: worker link closed during cleanup");
        }
    }
}

fn allowed(path: &str) -> bool {
    !path
        .split('/')
        .any(|s| s.to_ascii_lowercase().starts_with(".env"))
}

pub(super) fn snapshot(root: &Path) -> RpcResult<WorkspaceManifest> {
    let mut tree = build_workspace_manifest(root, &SyncOptions::default()).map_err(internal)?;
    tree.files.retain(|name, _| allowed(name));
    Ok(tree)
}

async fn receive_tree(wire: &mut Transfer, root: &Path, base: &WorkspaceManifest) -> RpcResult<()> {
    let (plan, blobs) = timeout(Duration::from_secs(30), wire.patch(base))
        .await
        .map_err(|_| error(408, "Worker sync timeout"))??;
    if plan.files_to_write.iter().any(|f| !allowed(&f.rel_path))
        || snapshot(root)?.files != base.files
    {
        return Err(error(409, "Candidate tree changed"));
    }
    apply_sync_patch(root, &plan, &blobs, &SyncOptions::default()).map_err(internal)?;
    Ok(())
}

pub(in crate::gateway) struct RemoteBotAuth {
    pub bot_id: BotId,
    pub bot_token: BotCapabilityToken,
    pub requested_profile: Option<String>,
}

impl GatewayState {
    pub(in crate::gateway) async fn remote_turn(
        &self,
        peer: &NodeId,
        launch: Launch,
        arena: Option<&Path>,
        bot_auth: Option<RemoteBotAuth>,
        mut interactive: Option<(&mut runtime::TurnEvents, &mut oneshot::Receiver<()>)>,
    ) -> RpcResult<(AcpTurnResult, AttemptReport)> {
        let router = &self.mesh.router;
        let (_, mut link) = self.mesh.link(peer)?;
        let run = RemoteRun {
            state: self,
            peer,
            token: Uuid::new_v4().to_string(),
        };
        let source = arena
            .map(|p| snapshot(p).map(|tree| (p.to_owned(), tree)))
            .transpose()?;
        let mut outgoing = Transfer::new(router, peer, &run.token);
        let mut incoming = Transfer::new(router, peer, &run.token);
        let mut payload = json!({
            "transfer": run.token,
            "worker": launch,
            "arena": arena.is_some(),
        });
        if let Some(auth) = bot_auth {
            payload["bot_id"] = json!(auth.bot_id);
            payload["bot_token"] = json!(auth.bot_token);
            if let Some(profile) = auth.requested_profile {
                payload["requested_profile"] = json!(profile);
            }
        }
        router
            .route_binary_stream(peer, MeshFrame::Event(payload))
            .map_err(mesh_error)?;
        let mut body = String::new();
        let mut seq = 0u64;
        let mut cancelling = false;
        let response = if let Some((events, cancel)) = &mut interactive {
            let (ready_tx, ready) = oneshot::channel();
            let (tx, mut deltas) = mpsc::channel(16);
            let outcome = tokio::spawn(collect_worker(incoming, run.token.clone(), ready_tx, tx));
            // A rejection may arrive as an outcome without a preceding ready.
            let streaming = tokio::select! {
                _ = link.changed() => return Err(error(502, "Worker disconnected")),
                _ = &mut **cancel => return Ok(cancelled()),
                msg = timeout(Duration::from_secs(30), ready) =>
                    msg.map_err(|_| error(408, "Peer did not accept worker"))? == Ok(true),
            };
            let mut deadline = Instant::now() + Duration::from_secs(3600);
            loop {
                let value = tokio::select! {
                    biased;
                    _ = &mut **cancel, if !cancelling => {
                        if !streaming && seq == 0 {
                            return Ok(cancelled());
                        }
                        let frame = MeshFrame::Event(json!({"transfer":run.token,"cancel":true}));
                        router.route_binary_stream(peer, frame).map_err(mesh_error)?;
                        cancelling = true;
                        deadline = Instant::now() + Duration::from_secs(4);
                        continue;
                    }
                    _ = link.changed() => return Err(error(502,"Worker disconnected")),
                    msg = timeout_at(deadline, deltas.recv()) => match msg {
                        Ok(Some(delta)) => delta,
                        Ok(None) => break outcome.await.map_err(internal)??,
                        Err(_) if cancelling => return Ok(cancelled()),
                        Err(_) => return Err(error(408,"Remote worker timeout")),
                    }
                };
                if value["stream_seq"].as_u64() != Some(seq + 1) {
                    continue;
                }
                let kind = match value["kind"].as_str() {
                    Some("assistant_delta") => ThreadEventKind::AssistantDelta,
                    Some("thought_delta") => ThreadEventKind::ThoughtDelta,
                    _ => continue,
                };
                let Some(text) = value["text"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                events.remote_delta(kind, text).await?;
                if kind == ThreadEventKind::AssistantDelta {
                    body.push_str(text);
                }
                seq += 1;
            }
        } else {
            let (field, ready) = tokio::select! {
                _ = link.changed() => return Err(error(502,"Worker disconnected")),
                msg = timeout(Duration::from_secs(30), incoming.next_any(&["ready", "outcome"])) =>
                    msg.map_err(|_|error(408,"Peer did not accept worker"))??,
            };
            if field == "outcome" {
                ready
            } else {
                tokio::select! {
                    _ = link.changed() => return Err(error(502,"Worker disconnected")),
                    Err(err) = outgoing.serve(source.as_ref(),Vec::new()), if source.is_some() => return Err(err),
                    response = timeout(Duration::from_secs(3600),incoming.next("outcome")) => response.map_err(|_|error(408,"Remote worker timeout"))??,
                }
            }
        };
        if response["stream_seq"]
            .as_u64()
            .is_some_and(|last| last < seq)
        {
            return Err(invalid());
        }
        if response["failed"] == true {
            let code = response["error_code"].as_i64().unwrap_or(502) as i32;
            let msg = response["error"]
                .as_str()
                .unwrap_or("Remote worker exchange failed");
            return Err(error(code, msg));
        }
        let quota: NodeQuotaSummary =
            serde_json::from_value(response["quota"].clone()).map_err(|_| invalid())?;
        if quota.node_id != *peer
            || quota.budget.node_id != *peer
            || quota.cooldowns.iter().any(|c| c.node_id != *peer)
        {
            return Err(invalid());
        }
        if response["quota_changed"] == true {
            let _ = self.quota_updates.send(quota);
        }
        let result = &response["result"];
        let stop_reason = match result["stop_reason"].as_str() {
            Some("end_turn" | "max_tokens") => {
                if let Some((root, base)) = source {
                    let mut incoming = Transfer::new(router, peer, &run.token);
                    receive_tree(&mut incoming, &root, &base).await?;
                }
                if result["stop_reason"] == "end_turn" {
                    AcpStopReason::EndTurn
                } else {
                    AcpStopReason::MaxTokens
                }
            }
            Some("quota_exhausted") => AcpStopReason::QuotaExhausted {
                reset_at_ms: result["reset_at_ms"].as_i64(),
                reason: result["reason"].as_str().ok_or_else(invalid)?.into(),
            },
            Some("cancelled") => AcpStopReason::Cancelled,
            Some("error") => AcpStopReason::Error {
                message: result["message"].as_str().ok_or_else(invalid)?.into(),
            },
            _ => AcpStopReason::Error {
                message: "Remote worker failed".into(),
            },
        };
        let changes = match response.get("changes") {
            Some(value) => serde_json::from_value(value.clone()).map_err(|_| invalid())?,
            None => AttemptReport::default(),
        };
        let final_text = result["final_text"].as_str().unwrap_or_default();
        if cancelling {
            return Ok(cancelled());
        }
        if let Some((events, _)) = interactive {
            match final_text.strip_prefix(&body) {
                Some(tail) if !tail.is_empty() => {
                    events
                        .remote_delta(ThreadEventKind::AssistantDelta, tail)
                        .await?
                }
                // Pi may replace the draft after retrying internally.
                None if !body.ends_with(final_text) => {
                    events
                        .remote_delta(ThreadEventKind::ThoughtDelta, "Remote reply revised")
                        .await?;
                    events
                        .remote_delta(ThreadEventKind::AssistantDelta, final_text)
                        .await?;
                }
                _ => {}
            }
        }
        Ok((
            AcpTurnResult {
                stop_reason,
                final_text: final_text.to_owned(),
            },
            changes,
        ))
    }

    pub(in crate::gateway) fn receive_worker(self: &Arc<Self>, route: Route, mut value: Value) {
        if !(route.is_direct() || route.is_origin_verified()) {
            return;
        }
        let peer = route.origin_node_id;
        let Some(token) = value["transfer"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .map(|u| u.to_string())
        else {
            return;
        };
        let Ok(launch) = serde_json::from_value::<Launch>(value["worker"].take()) else {
            return;
        };
        let arena = value["arena"] == true;
        let Ok((_, mut link)) = self.mesh.link(&peer) else {
            return;
        };
        let router = self.mesh.router.clone();
        let bot_token = value.get("bot_token").filter(|v| !v.is_null()).cloned();
        let raw_bot_id = value.get("bot_id").filter(|v| !v.is_null()).cloned();
        let requested_profile = value["requested_profile"].as_str().map(str::to_owned);
        if raw_bot_id.is_some() || bot_token.is_some() {
            let expected_bot_id = match raw_bot_id {
                Some(raw) => serde_json::from_value::<BotId>(raw).ok().map(Some),
                None => Some(None),
            };
            let valid = match (expected_bot_id, bot_token) {
                (Some(expected_bot), Some(raw_tok)) => {
                    serde_json::from_value::<BotCapabilityToken>(raw_tok)
                        .ok()
                        .is_some_and(|tok| {
                            self.verify_incoming_bot_token_from(
                                &peer,
                                expected_bot.as_ref(),
                                &tok,
                                requested_profile.as_deref(),
                            )
                            .is_ok()
                        })
                }
                _ => false,
            };
            if !valid {
                let failure = MeshFrame::Event(json!({
                    "transfer": token,
                    "outcome": {"failed": true, "error_code": 403, "error": "Invalid or unauthorized bot capability token"}
                }));
                tokio::spawn(async move {
                    if send_worker_control(&router, &peer, failure, link)
                        .await
                        .is_err()
                    {
                        eprintln!("hitchd: unable to deliver worker rejection");
                    }
                });
                return;
            }
        }
        let state = self.clone();
        let mut cancel = Transfer::new(&router, &peer, &token);
        tokio::spawn(async move {
            let mut wire = Transfer::new(&router, &peer, &token);
            let (cancel_tx, mut cancel_rx) = oneshot::channel();
            let mut cancel_tx = Some(cancel_tx);
            let streaming = launch.stream;
            let control_link = link.clone();
            let execute = async {
                let ready = if streaming {
                    json!({"stream":true})
                } else {
                    json!(true)
                };
                let ready = MeshFrame::Event(json!({"transfer":token,"ready":ready}));
                send_worker_control(&router, &peer, ready, control_link.clone()).await?;
                let initial = state.quota_summary()?;
                let dir = tempfile::tempdir();
                let root = dir.as_ref().map_err(internal)?.path();
                let mut events = streaming.then(|| {
                    runtime::TurnEvents::new(runtime::EventSink::Mesh(MeshStream {
                        router: router.clone(),
                        peer: peer.clone(),
                        token: token.clone(),
                        root: root.to_owned(),
                        redactor: state.redactor.clone(),
                        seq: 0,
                        dropped: false,
                        input_tokens: 0,
                        output_tokens: 0,
                    }))
                });
                let result = async {
                    state
                        .registry
                        .ensure_enabled(&launch.adapter)
                        .map_err(disabled)?;
                    state.check_quota(&launch.adapter)?;
                    if arena {
                        receive_tree(&mut wire, root, &WorkspaceManifest::default()).await?;
                    }
                    state
                        .local_turn(
                            launch,
                            root,
                            true,
                            Arc::new(WorkerPermission(None)),
                            &mut None,
                            events.as_mut().map(|events| (events, &mut cancel_rx)),
                        )
                        .await
                }
                .await;
                let mut changes = AttemptReport::default();
                let (kind, status, payload) = runtime::terminal(
                    &state,
                    result.map(|(turn, report)| {
                        changes = report;
                        turn
                    }),
                );
                let quota = state.quota_summary()?;
                let mut outcome = json!({"quota_changed":quota!=initial,"quota":quota,
                    "changes":state.redactor.redact_json(&json!(changes)),
                    "result":state.redactor.redact_json(&payload)});
                if let Some(runtime::EventSink::Mesh(stream)) = events.map(|e| e.sink) {
                    outcome["attempt_id"] = json!(token);
                    outcome["stream_seq"] = json!(stream.seq);
                    outcome["status"] = json!(status);
                    outcome["usage"] = json!({"spent_micros":changes.spent_micros,
                        "input_tokens":stream.input_tokens,"output_tokens":stream.output_tokens});
                }
                let outcome = MeshFrame::Event(json!({"transfer":token,"outcome":outcome}));
                send_worker_control(&router, &peer, outcome, control_link).await?;
                if arena && kind == ThreadEventKind::TurnCompleted {
                    let source = (root.to_owned(), snapshot(root)?);
                    wire.serve(Some(&source), Vec::new()).await?;
                }
                Ok::<_, JsonRpcError>(())
            };
            let run = timeout(Duration::from_secs(3600), execute);
            tokio::pin!(run);
            loop {
                tokio::select! {
                    _ = link.changed() => return,
                    msg = cancel.next_any(&["finish", "cancel"]) => {
                        let Ok((field, _)) = msg else {
                            break;
                        };
                        if field != "cancel" || !streaming {
                            return;
                        }
                        if let Some(tx) = cancel_tx.take() {
                            let _ = tx.send(());
                        }
                    },
                    result = &mut run => {
                        if matches!(result, Ok(Ok(()))) {
                            return;
                        }
                        break;
                    }
                }
            }
            eprintln!("hitchd: remote worker exchange interrupted");
            let failure = MeshFrame::Event(json!({"transfer":token,"outcome":{"failed":true}}));
            if send_worker_control(&router, &peer, failure, link)
                .await
                .is_err()
            {
                eprintln!("hitchd: unable to deliver worker failure");
            }
        });
    }
}
