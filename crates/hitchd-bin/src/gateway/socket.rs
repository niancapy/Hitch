use super::{
    GatewayState,
    rpc::{self, RpcResult},
};
use axum::extract::ws::{Message, WebSocket};
use futures::{SinkExt, StreamExt};
use hitchd_protocol::*;
use serde_json::Value;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    sync::{broadcast, mpsc},
    task::{AbortHandle, JoinSet},
};

const BULK_THRESHOLD: usize = 128 * 1024;

fn notification(event: RpcEvent) -> Result<Message, ()> {
    serde_json::to_string(&JsonRpcNotification {
        jsonrpc: JsonRpcVersion::V2,
        event,
    })
    .map(Message::text)
    .map_err(|_| ())
}

#[derive(Clone)]
struct Out {
    // None flushes the automatic pong queued by the WebSocket implementation.
    high_priority_tx: mpsc::Sender<Option<Message>>,
    bulk_tx: mpsc::Sender<Message>,
}

impl Out {
    async fn reply(&self, id: JsonRpcId, result: RpcResult<Value>) -> Result<(), ()> {
        let response = match result {
            Ok(result) => JsonRpcResponse::Success(JsonRpcSuccess {
                jsonrpc: JsonRpcVersion::V2,
                id,
                result,
            }),
            Err(error) => JsonRpcResponse::Failure(JsonRpcFailure {
                jsonrpc: JsonRpcVersion::V2,
                id,
                error,
            }),
        };
        let text = serde_json::to_string(&response).map_err(|_| ())?;
        if text.len() > BULK_THRESHOLD {
            self.bulk_tx.send(Message::text(text)).await.map_err(|_| ())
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
    let (bulk_tx, mut bulk) = mpsc::channel(2);
    let out = Out {
        high_priority_tx,
        bulk_tx,
    };
    let mut updates = state.inbox.updates.subscribe();
    let mut jobs = JoinSet::new();
    let mut subscriptions = HashMap::<ThreadId, AbortHandle>::new();
    let writer = async {
        let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
        heartbeat.tick().await;
        loop {
            let frame = tokio::select! {
                biased;
                Some(control) = high.recv() => control,
                _ = heartbeat.tick() => Some(Message::Ping(Default::default())),
                Some(data) = bulk.recv() => Some(data),
            };
            let result = match frame {
                Some(message) => sink.send(message).await,
                None => sink.flush().await,
            };
            if result.is_err() {
                break;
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
                Ok(()) = updates.changed() => {
                    let msg = notification(RpcEvent::InboxUpdated(InboxUpdatedNotification {
                        pending: updates.borrow_and_update().clone(),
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
                Some(Ok(Message::Binary(_))) => {
                    out.reply(
                        JsonRpcId::Null,
                        Err(rpc::error(-32600, "Expected JSON text")),
                    )
                    .await?;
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
            let call = rpc::parse(value, &state);
            if let Ok(RpcCall::ThreadSubscribe(p)) = call {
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
            } else {
                jobs.spawn(async move {
                    let result = match call {
                        Ok(call) => state.dispatch(call).await,
                        Err(e) => Err(e),
                    };
                    if notification {
                        return Ok(());
                    }
                    out.reply(id, result).await
                });
            }
        }
    };
    tokio::select! {
        _ = writer => (),
        _ = reader => { let _ = sink.flush().await; }
    }
}

async fn history(
    state: &GatewayState,
    thread: &ThreadId,
    cursor: u64,
) -> RpcResult<Vec<ThreadEvent>> {
    let id = thread.clone();
    let hub = state.hub.clone();
    tokio::task::spawn_blocking(move || hub.storage.query_events_after(&id, cursor, None))
        .await
        .map_err(rpc::internal)?
        .map_err(rpc::internal)
}

async fn subscribe(
    state: Arc<GatewayState>,
    out: Out,
    id: JsonRpcId,
    params: ThreadSubscribeParams,
) -> Result<(), ()> {
    let thread = params.thread_id;
    let mut cursor = params.after_seq;
    let mut live = state.hub.subscribe(&thread);
    if let Err(e) = state.thread(&thread) {
        return out.reply(id, Err(e)).await;
    }
    let mut replay = match history(&state, &thread, cursor).await {
        Ok(events) => events,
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
    replay.drain(..initial.len());
    out.reply(id, Ok(Value::Array(initial))).await?;
    loop {
        for event in replay.drain(..) {
            if event.seq <= cursor {
                continue;
            }
            cursor = event.seq;
            out.bulk_tx
                .send(notification(RpcEvent::ThreadEvent(
                    ThreadEventNotification { event },
                ))?)
                .await
                .map_err(|_| ())?;
        }
        match live.recv().await {
            Ok(event) => replay.push(event),
            Err(broadcast::error::RecvError::Lagged(_)) => {
                replay = history(&state, &thread, cursor).await.map_err(|_| ())?;
            }
            Err(broadcast::error::RecvError::Closed) => return Ok(()),
        }
    }
}
