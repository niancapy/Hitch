use super::{
    GatewayState,
    mesh::ChatChange,
    orchestration::direct::PanelChange,
    pty,
    rpc::{self, RpcResult},
};
use axum::extract::ws::{Message, WebSocket};
use futures::{SinkExt, StreamExt};
use hitchd_protocol::*;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::{
    sync::{broadcast, mpsc, oneshot},
    task::{AbortHandle, JoinSet},
    time::timeout,
};

pub(super) const MAX_FRAME_SIZE: usize = 8 * 1024 * 1024;
const MAX_REQUEST_SIZE: usize = 4 * 1024 * 1024;
const SEND_TIMEOUT: Duration = Duration::from_secs(5);
pub(super) const PAGE_SIZE: usize = 100;
const BULK_THRESHOLD: usize = 128 * 1024;

fn encode_frame(value: &impl serde::Serialize) -> Result<String, ()> {
    let text = serde_json::to_string(value).map_err(|_| ())?;
    if text.len() > MAX_FRAME_SIZE {
        return Err(());
    }
    Ok(text)
}

#[test]
fn outbound_limit_includes_json_encoding() {
    let text = "x".repeat(MAX_FRAME_SIZE - 2);
    assert_eq!(encode_frame(&text).unwrap().len(), MAX_FRAME_SIZE);
    assert!(encode_frame(&(text + "x")).is_err());
}

fn ticket_notification(event: Result<RpcEvent, broadcast::error::RecvError>) -> Result<Message, ()> {
    stream_notification(event, RpcEvent::TicketResync(EmptyParams {}))
}

fn stream_notification(
    event: Result<RpcEvent, broadcast::error::RecvError>,
    resync: RpcEvent,
) -> Result<Message, ()> {
    notification(match event {
        Ok(event) => event,
        Err(broadcast::error::RecvError::Lagged(_)) => resync,
        Err(broadcast::error::RecvError::Closed) => return Err(()),
    })
}

pub(super) fn notification(event: RpcEvent) -> Result<Message, ()> {
    let mut notification = JsonRpcNotification {
        jsonrpc: JsonRpcVersion::V2,
        event,
    };
    let text = serde_json::to_string(&notification).map_err(|_| ())?;
    if text.len() <= MAX_FRAME_SIZE {
        return Ok(Message::text(text));
    }
    let RpcEvent::ThreadEvent(params) = &mut notification.event else {
        return Err(());
    };
    let event = &mut params.event;
    event.payload = json!({"truncated":true, "original_bytes":text.len()});
    // Legacy rows can also have unbounded identifiers outside the payload.
    if event.turn_id.0.len() > BULK_THRESHOLD {
        event.turn_id.0.clear();
    }
    event.item_id = event
        .item_id
        .take()
        .filter(|id| id.0.len() <= BULK_THRESHOLD);
    encode_frame(&notification).map(Message::text)
}

type BulkFrame = (
    Message,
    Option<Weak<pty::View>>,
    Option<oneshot::Sender<()>>,
);

#[derive(Clone)]
pub(super) struct Out {
    // None flushes the automatic pong queued by the WebSocket implementation.
    pub(super) high_priority_tx: mpsc::Sender<Option<Message>>,
    replay_tx: mpsc::Sender<Message>,
    pub(super) bulk_tx: mpsc::Sender<BulkFrame>,
}

impl Out {
    pub(super) async fn input_result(
        &self,
        id: PtySessionId,
        request: Option<JsonRpcId>,
        result: RpcResult<u64>,
    ) -> Result<(), ()> {
        if let Some(request) = request {
            let reply =
                result.and_then(|written_bytes| rpc::encode(PtyWriteInputResult { written_bytes }));
            return self.reply(request, reply).await;
        }
        if let Err(mut error) = result {
            error.data = Some(json!({"pty_id":id,"kind":"pty_input_failed"}));
            self.reply(JsonRpcId::Null, Err(error)).await?;
        }
        Ok(())
    }

    pub(super) async fn reply(&self, id: JsonRpcId, result: RpcResult<Value>) -> Result<(), ()> {
        let response = rpc::response(id, result);
        let text = encode_frame(&response)?;
        if text.len() > BULK_THRESHOLD && matches!(response, JsonRpcResponse::Success(_)) {
            self.replay_tx
                .send(Message::text(text))
                .await
                .map_err(|_| ())
        } else {
            self.high_priority_tx
                .send(Some(Message::text(text)))
                .await
                .map_err(|_| ())
        }
    }
}

pub(super) async fn run(ws: WebSocket, state: Arc<GatewayState>) {
    let (mut sink, mut incoming) = ws.split();
    let (high_priority_tx, mut high) = mpsc::channel(32);
    let (replay_tx, mut replay) = mpsc::channel(2);
    let (bulk_tx, mut bulk) = mpsc::channel(2);
    let out = Out {
        high_priority_tx,
        replay_tx,
        bulk_tx,
    };
    let mut updates = state.inbox.updates.subscribe();
    let mut remote_updates = state.mesh.chat_approvals.subscribe();
    let mut removals = state.removals.subscribe();
    let mut proposals = state.inbox.proposals.subscribe();
    let mut progress = state.mesh.progress.subscribe();
    let mut panels = state.dispatch.updates.subscribe();
    let seen_panels = Arc::new(std::sync::Mutex::new(
        HashMap::<NodeId, HashSet<ThreadId>>::new(),
    ));
    let mut quotas = state.quota_updates.subscribe();
    let mut ticket_updates = state.tickets.updates.subscribe();
    let mut group_updates = state.group_updates.subscribe();
    let mut capabilities = state.lody.capability_updates.subscribe();
    let mut bot_updates = state.bots.subscribe();
    let mut takeover_updates = state.takeovers.subscribe();
    let mut queue_updates = state.lody.subscribe_queue_updates();
    let mut continuation_updates = state.lody.subscribe_continuation_updates();
    let mut jobs = JoinSet::new();
    let mut client = pty::Client::new();
    let (pty_tx, pty_rx) = mpsc::channel(32);
    if let Some(service) = &state.pty {
        let mut exits = service.subscribe_exits();
        let control = out.high_priority_tx.clone();
        jobs.spawn(async move {
            loop {
                match exits.recv().await {
                    Ok(exit) => {
                        let msg = notification(RpcEvent::PtyExited(exit))?;
                        control.send(Some(msg)).await.map_err(|_| ())?;
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                }
            }
        });
    }
    let mut subscriptions = HashMap::<ThreadId, AbortHandle>::new();
    let writer = async {
        let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
        heartbeat.tick().await;
        loop {
            let mut flushed = None;
            let frame = tokio::select! {
                biased;
                Some(control) = high.recv() => control,
                _ = heartbeat.tick() => Some(Message::Ping(Default::default())),
                // Keep control priority while sharing the writer fairly between chat and PTY.
                Some((data, view, completion)) = async {
                    tokio::select! {
                        message = replay.recv() => message.map(|data| (data, None, None)),
                        frame = bulk.recv() => frame,
                    }
                } => {
                    if view.is_some_and(|v| v.upgrade().is_none()) {
                        continue;
                    }
                    flushed = completion;
                    Some(data)
                }
            };
            let result = match frame {
                Some(message) => timeout(SEND_TIMEOUT, sink.send(message)).await,
                None => timeout(SEND_TIMEOUT, sink.flush()).await,
            };
            if !matches!(result, Ok(Ok(()))) {
                break;
            }
            if let Some(done) = flushed {
                let _ = done.send(());
            }
        }
    };
    let reader = async {
        loop {
            let frame = tokio::select! {
                Some(done) = jobs.join_next() => match done {
                    Ok(Ok(())) => continue,
                    Err(e) if e.is_cancelled() => continue,
                    _ => return Err(()),
                },
                event = panels.recv() => {
                    // Reconcile only this socket's snapshots, without flooding the shared queue again.
                    let peer = match event {
                        Ok(PanelChange::Updated(event)) => {
                            let message = notification(RpcEvent::OrchestratorUpdated(event))?;
                            out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                            continue;
                        }
                        Ok(PanelChange::Resync(node)) => Some(node),
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            panels = panels.resubscribe();
                            None
                        }
                        Err(broadcast::error::RecvError::Closed) => return Err(()),
                    };
                    let seen: Vec<_> = seen_panels.lock().unwrap().iter()
                        .filter(|(node, _)| peer.as_ref().is_none_or(|p| p == *node))
                        .map(|(node, parents)| (node.clone(), parents.clone()))
                        .collect();
                    for (node, parents) in seen {
                        if state.remote(&node) && !state.mesh.peers.get_peer(&node).is_ok_and(|p| p.is_some()) {
                            continue;
                        }
                        for parent_thread_id in parents {
                            let event = OrchestratorUpdatedNotification { parent_thread_id, origin_node_id: node.clone() };
                            let message = notification(RpcEvent::OrchestratorUpdated(event))?;
                            out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                        }
                    }
                    continue;
                }
                event = quotas.recv() => {
                    let message = notification(RpcEvent::QuotaUpdated(event.map_err(|_| ())?))?;
                    out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                    continue;
                }
                event = removals.recv() => {
                    let event = event.map_err(|_| ())?;
                    match &event {
                        RpcEvent::ThreadDeleted(e) => {
                            if let Some(parents) = seen_panels.lock().unwrap().get_mut(&e.origin_node_id) {
                                parents.remove(&e.thread_id);
                            }
                            if let Some(task) = subscriptions.remove(&e.thread_id) {
                                task.abort();
                            }
                        }
                        RpcEvent::PtyRemoved(e) => pty_tx.send(pty::Command::Removed(e.clone())).await.map_err(|_| ())?,
                        _ => unreachable!(),
                    }
                    out.high_priority_tx.send(Some(notification(event)?)).await.map_err(|_| ())?;
                    continue;
                }
                event = proposals.recv() => {
                    // Reconnect on lag so the client reloads the durable pending list.
                    let message = notification(RpcEvent::ProposalUpdated(Box::new(event.map_err(|_| ())?)))?;
                    out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                    continue;
                }
                event = capabilities.recv() => {
                    match event {
                        Ok(result) => {
                            let message = notification(RpcEvent::CapabilitiesUpdated(result))?;
                            out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {}
                        Err(broadcast::error::RecvError::Closed) => return Err(()),
                    }
                    continue;
                }
                event = ticket_updates.recv() => {
                    out.high_priority_tx.send(Some(ticket_notification(event)?)).await.map_err(|_| ())?;
                    continue;
                }
                event = group_updates.recv() => {
                    out.high_priority_tx.send(Some(stream_notification(event,RpcEvent::GroupResync(GroupListParams {}))?)).await.map_err(|_| ())?;
                    continue;
                }
                event = bot_updates.recv() => {
                    match event {
                        Ok(bot) => {
                            let message = notification(RpcEvent::BotUpdated(bot))?;
                            out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {}
                        Err(broadcast::error::RecvError::Closed) => return Err(()),
                    }
                    continue;
                }
                event = takeover_updates.recv() => {
                    match event {
                        Ok(takeover) => {
                            let message = notification(RpcEvent::TakeoverUpdated(takeover))?;
                            out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {}
                        Err(broadcast::error::RecvError::Closed) => return Err(()),
                    }
                    continue;
                }
                event = queue_updates.recv() => {
                    match event {
                        Ok(ev) => {
                            let message = notification(RpcEvent::QueueUpdated(ev))?;
                            out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {}
                        Err(broadcast::error::RecvError::Closed) => return Err(()),
                    }
                    continue;
                }
                event = continuation_updates.recv() => {
                    match event {
                        Ok(ev) => {
                            let message = notification(RpcEvent::TurnContinuationUpdated(ev))?;
                            out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {}
                        Err(broadcast::error::RecvError::Closed) => return Err(()),
                    }
                    continue;
                }
                Ok(event) = progress.recv() => {
                    let message = notification(RpcEvent::SshBootstrapProgress(event))?;
                    out.high_priority_tx.send(Some(message)).await.map_err(|_| ())?;
                    continue;
                }
                Ok(()) = async { tokio::select! {
                    changed = updates.changed() => changed,
                    changed = remote_updates.changed() => changed,
                }} => {
                    let msg = notification(RpcEvent::InboxUpdated(InboxUpdatedNotification {
                        pending: state.chat_inbox(),
                    }))?;
                    out.high_priority_tx.send(Some(msg)).await.map_err(|_| ())?;
                    continue;
                }
                frame = incoming.next() => frame,
            };
            let text = match frame {
                Some(Ok(Message::Ping(_))) => {
                    out.high_priority_tx.send(None).await.map_err(|_| ())?;
                    continue;
                }
                Some(Ok(Message::Pong(_))) => continue,
                Some(Ok(Message::Text(text))) => text,
                Some(Ok(Message::Binary(bytes))) => {
                    if let Some((id, payload)) = pty::input(bytes) {
                        pty::enqueue_input(&pty_tx, &out, id, payload, None, None).await?;
                    }
                    continue;
                }
                _ => return Ok(()),
            };
            let value: Value = match serde_json::from_str(text.as_str()) {
                Ok(v) => v,
                Err(_) => {
                    out.reply(JsonRpcId::Null, Err(rpc::error(-32700, "Parse error")))
                        .await?;
                    continue;
                }
            };
            let notification = value.get("id").is_none()
                && value["jsonrpc"] == "2.0"
                && value["method"].is_string();
            let Ok(id) = serde_json::from_value::<JsonRpcId>(value["id"].clone()) else {
                out.reply(JsonRpcId::Null, Err(rpc::error(-32600, "Invalid Request")))
                    .await?;
                continue;
            };
            if text.len() > MAX_REQUEST_SIZE {
                if !notification {
                    out.reply(id, Err(rpc::error(-32602, "Request exceeds 4 MiB")))
                        .await?;
                }
                continue;
            }
            // Bound outstanding work even when a client keeps sending while its socket is blocked.
            subscriptions.retain(|_, task| !task.is_finished());
            if jobs.len() >= subscriptions.len() + 32 {
                if !notification {
                    out.reply(id, Err(rpc::error(-32000, "Too many pending requests")))
                        .await?;
                }
                continue;
            }
            let out = out.clone();
            let state = state.clone();
            let keyed = (!notification && value.get("request_id").is_some()).then(|| value.clone());
            let call = rpc::parse(value, &state);
            let receipt = if let Some(request) = keyed.filter(|_| call.is_ok()) {
                match state.requests.begin(&request) {
                    Ok(receipt) => Some(receipt),
                    Err(reply) => {
                        out.reply(id, reply).await?;
                        continue;
                    }
                }
            } else {
                None
            };
            if let Ok(rpc::Call::Unsubscribe(key)) = call {
                if let Some(task) = subscriptions.remove(&key) {
                    task.abort();
                }
                if !notification {
                    out.reply(id, Ok(json!({"unsubscribed":true}))).await?;
                }
            } else if let Ok(rpc::Call::Standard(RpcCall::ThreadSubscribe(p))) = call {
                if notification {
                    continue;
                }
                let key = p.thread_id.clone();
                if subscriptions.len() >= 128 && !subscriptions.contains_key(&key) {
                    out.reply(id, Err(rpc::error(-32000, "Too many subscriptions")))
                        .await?;
                    continue;
                }
                let task = jobs.spawn(subscribe(state, out, id, p));
                if let Some(previous) = subscriptions.insert(key, task) {
                    previous.abort();
                }
            } else if notification && matches!(
                call, Ok(rpc::Call::Standard(RpcCall::WorkspaceHandoff(_) | RpcCall::PtyExportExcerpt(_)))
            ) {
                continue;
            } else if let Ok(rpc::Call::Standard(RpcCall::PtyWriteInput(p))) = call {
                if !notification {
                    pty::enqueue_input(
                        &pty_tx,
                        &out,
                        p.pty_id,
                        p.data.into(),
                        Some(id),
                        p.target_node_id,
                    )
                    .await?;
                }
            } else if let Ok(rpc::Call::Standard(
                call @ (RpcCall::PtySpawn(_)
                | RpcCall::PtyList(_)
                | RpcCall::PtyAttach(_)
                | RpcCall::PtyDetach(_)
                | RpcCall::PtyResize(_)
                | RpcCall::PtyExportExcerpt(_)
                | RpcCall::PtyRemove(_)
                | RpcCall::PtyKill(_)),
            )) = call
            {
                pty_tx
                    .send(pty::Command::Rpc(
                        (!notification).then_some(id),
                        Box::new(call),
                        receipt,
                    ))
                    .await
                    .map_err(|_| ())?;
            } else {
                let panel = match &call {
                    Ok(
                        rpc::Call::Standard(RpcCall::OrchestratorTasksList(p))
                        | rpc::Call::Remote(_, RpcCall::OrchestratorTasksList(p)),
                    ) => Some((seen_panels.clone(), p.parent_thread_id.clone())),
                    Ok(
                        rpc::Call::Standard(RpcCall::OrchestratorHoldSet(p))
                        | rpc::Call::Remote(_, RpcCall::OrchestratorHoldSet(p)),
                    ) => Some((seen_panels.clone(), p.parent_thread_id.clone())),
                    _ => None,
                };
                jobs.spawn(async move {
                    let result = match call {
                        Ok(rpc::Call::Standard(call)) => state.dispatch(call).await,
                        Ok(rpc::Call::Remote(target, call)) => {
                            state.route(&target, id.clone(), call).await
                        }
                        Ok(rpc::Call::Create(params, path)) => {
                            state.create(params, path, None).and_then(rpc::encode)
                        }
                        Ok(rpc::Call::Unsubscribe(_)) => unreachable!(),
                        Err(e) => Err(e),
                    };
                    super::requests::finish(receipt, &result);
                    if notification {
                        return Ok(());
                    }
                    if let Some((panels, parent)) = panel
                        && result.is_ok()
                    {
                        let owner = state
                            .chat_owner(&parent)
                            .unwrap_or_else(|| state.mesh.identity.node_id().clone());
                        panels
                            .lock()
                            .unwrap()
                            .entry(owner)
                            .or_default()
                            .insert(parent);
                    }
                    out.reply(id, result).await
                });
            }
        }
    };
    tokio::select! {
        _ = writer => (),
        _ = client.run(&state, &out, pty_rx) => (),
        _ = reader => { let _ = timeout(SEND_TIMEOUT, sink.flush()).await; }
    }
    client.close(&state).await;
}

pub(super) async fn history(
    state: &GatewayState,
    thread: &ThreadId,
    cursor: u64,
) -> RpcResult<Vec<ThreadEvent>> {
    if thread.0.starts_with("consult_") {
        return state.consult_history(thread, cursor);
    }
    let id = thread.clone();
    let hub = state.hub.clone();
    tokio::task::spawn_blocking(move || hub.history(&id, cursor, PAGE_SIZE))
        .await
        .map_err(rpc::internal)?
        .map_err(rpc::internal)
}

pub(super) enum RemoteOwner {
    DirectChat(NodeId),
    BotOrWorker(NodeId),
}

impl RemoteOwner {
    fn node(&self) -> &NodeId {
        match self {
            Self::DirectChat(node) | Self::BotOrWorker(node) => node,
        }
    }
}

pub(super) async fn page(
    state: &GatewayState,
    thread: &ThreadId,
    owner: Option<&RemoteOwner>,
    cursor: u64,
) -> RpcResult<(Vec<ThreadEvent>, bool)> {
    let Some(owner) = owner else {
        let events = history(state, thread, cursor).await?;
        let more = events.len() == PAGE_SIZE;
        return Ok((events, more));
    };
    if let RemoteOwner::BotOrWorker(node) = owner {
        state.require_bot_peer(node)?;
    }
    let call = RpcCall::ThreadSubscribe(ThreadSubscribeParams {
        thread_id: thread.clone(),
        after_seq: cursor,
    });
    let value = state
        .mesh
        .request(owner.node(), JsonRpcId::Null, call)
        .await?;
    let events: Vec<ThreadEvent> = serde_json::from_value(value).map_err(rpc::internal)?;
    for (i, event) in events.iter().enumerate() {
        if &event.thread_id != thread || event.seq != cursor + i as u64 + 1 {
            return Err(rpc::invalid());
        }
    }
    // Remote pages are also bounded by serialized size.
    let more = !events.is_empty();
    Ok((events, more))
}

async fn subscribe(
    state: Arc<GatewayState>,
    out: Out,
    id: JsonRpcId,
    params: ThreadSubscribeParams,
) -> Result<(), ()> {
    let thread = params.thread_id;
    if let Err(e) = super::events::require_public_thread(&thread) {
        return out.reply(id, Err(e)).await;
    }
    let mut cursor = params.after_seq;
    let owner = match state.chat_owner(&thread) {
        Some(node) => Some(RemoteOwner::DirectChat(node)),
        None => match state.remote_bot_thread(&thread) {
            Ok(node) => node.map(RemoteOwner::BotOrWorker),
            Err(e) => return out.reply(id, Err(e)).await,
        },
    };
    let node = owner.as_ref().map(RemoteOwner::node);
    let mut changes = state.mesh.chat_changes.subscribe();
    let mut live = state.hub.subscribe(&thread);
    let local_worker = if owner.is_none() && !thread.0.starts_with("consult_") {
        match state.thread(&thread) {
            Ok(t) => t.thread_kind == ThreadKind::WorkerRun,
            Err(e) => return out.reply(id, Err(e)).await,
        }
    } else {
        false
    };
    let read_page = async |after| {
        if local_worker {
            state.authorize_bot_subscription(&thread, state.mesh.identity.node_id())?;
        }
        page(&state, &thread, owner.as_ref(), after).await
    };
    let (mut replay, mut more) = match read_page(cursor).await {
        Ok(page) => page,
        Err(e) => return out.reply(id, Err(e)).await,
    };
    // Keep the subscribe response a Vec<ThreadEvent>. Stream oversized replay as
    // individual notifications so a long history cannot monopolize the writer.
    let mut initial = Vec::new();
    let mut bytes = 0;
    for event in &replay {
        let value = serde_json::to_value(event).map_err(|_| ())?;
        bytes += value.to_string().len() + 1;
        if bytes > BULK_THRESHOLD - 1024 {
            break;
        }
        cursor = event.seq;
        initial.push(value);
    }
    out.reply(id, Ok(Value::Array(initial))).await?;
    loop {
        let consult_done = thread.0.starts_with("consult_")
            && replay.last().is_some_and(|e| {
                matches!(
                    e.event_kind,
                    ThreadEventKind::TurnCompleted | ThreadEventKind::TurnFailed
                )
            });
        for event in replay.drain(..) {
            if event.seq <= cursor {
                continue;
            }
            let seq = event.seq;
            out.replay_tx
                .send(notification(RpcEvent::ThreadEvent(
                    ThreadEventNotification { event },
                ))?)
                .await
                .map_err(|_| ())?;
            cursor = seq;
        }
        if consult_done {
            return Ok(());
        }
        if more {
            match read_page(cursor).await {
                Ok(next) => (replay, more) = next,
                // Only the owner can confirm a missing thread. An offline route also returns 404.
                Err(e)
                    if let Some(node) = node
                        && e.code == 404
                        && e.data
                            .as_ref()
                            .is_some_and(|d| d["kind"] == "thread_missing") =>
                {
                    state.thread_deleted(node, &thread);
                    return Ok(());
                }
                Err(e)
                    if e.code == 403
                        || (local_worker || thread.0.starts_with("consult_")) && e.code == 404 =>
                {
                    // Lost access ends this subscription without invalidating other controllers.
                    let end = ThreadDeletedNotification {
                        origin_node_id: node
                            .unwrap_or_else(|| state.mesh.identity.node_id())
                            .clone(),
                        thread_id: thread,
                    };
                    return out
                        .high_priority_tx
                        .send(Some(notification(RpcEvent::ThreadDeleted(end))?))
                        .await
                        .map_err(|_| ());
                }
                // Retry transient failures from the same cursor on the next hint or poll.
                Err(e) if owner.is_some() => {
                    eprintln!("Remote chat replay unavailable ({})", e.code);
                    more = false;
                }
                Err(_) => return Err(()),
            }
            continue;
        }
        if local_worker
            || thread.0.starts_with("consult_")
            || matches!(owner, Some(RemoteOwner::BotOrWorker(_)))
        {
            tokio::time::sleep(Duration::from_millis(200)).await;
            more = true;
            continue;
        }
        if let Some(RemoteOwner::DirectChat(owner)) = &owner {
            // Recover the last page even when a hint was lost to Mesh backpressure.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
            while !more {
                more = match tokio::time::timeout_at(deadline, changes.recv()).await {
                    Ok(Ok(ChatChange::Thread(id, seq))) => id == thread && seq > cursor,
                    Ok(Ok(ChatChange::Resync(node))) => &node == owner,
                    Ok(Err(broadcast::error::RecvError::Closed)) => return Ok(()),
                    _ => true,
                };
            }
            continue;
        }
        match live.recv().await {
            Ok(event) => replay.push(event),
            Err(broadcast::error::RecvError::Lagged(_)) => more = true,
            Err(broadcast::error::RecvError::Closed) => return Ok(()),
        }
    }
}

#[tokio::test]
async fn rooms_slow_subscriber_is_told_to_resync() {
    let (sender, mut pending) = broadcast::channel(1);
    for _ in 0..2 {
        sender.send(RpcEvent::GroupUpdated(serde_json::from_value(json!({
            "group_id":"g","name":"G","description":"","deleted":false,"members":[],"created_at_ms":1,"last_hlc_key":"a"
        })).unwrap())).unwrap();
    }
    let Message::Text(text) = stream_notification(
        pending.recv().await,
        RpcEvent::GroupResync(GroupListParams {}),
    )
    .unwrap() else {
        panic!()
    };
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap()["method"],
        "event.group_resync"
    );
}

#[tokio::test]
async fn ticket_lag_forces_resync() {
    let (tx, mut rx) = broadcast::channel(1);
    for _ in 0..2 {
        tx.send(RpcEvent::GroupResync(GroupListParams {})).unwrap();
    }
    let frame = ticket_notification(rx.recv().await).unwrap();
    let wire: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert_eq!(wire["method"], "event.ticket_resync");
    assert_eq!(wire["params"], json!({}));
}
