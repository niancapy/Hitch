use super::{
    GatewayState, RpcResult,
    rpc::{encode, error, internal, invalid},
    runtime::disabled,
    socket::Out,
};
use async_trait::async_trait;
use axum::{body::Bytes, extract::ws::Message};
use futures::{StreamExt, stream::FuturesUnordered};
use hitchd_protocol::*;
use hitchd_pty::{PtyError, PtySessionManager};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::{
    sync::{broadcast, mpsc, oneshot},
    time::{Instant, timeout_at},
};
use uuid::Uuid;

const MAX_ID: usize = 256;
pub(super) const MAX_PAYLOAD: usize = 256 * 1024;
const MAX_VIEWS: usize = 128;
const INPUT_TIMEOUT: Duration = Duration::from_millis(100);
const MAX_SAFE_OFFSET: u64 = (1 << 53) - 1;

/// Subscribe before snapshotting. Each live item contains its exclusive end offset and bytes.
pub struct PtyAttachSession {
    pub snapshot: Vec<u8>,
    pub current_byte_offset: u64,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub output_rx: broadcast::Receiver<(u64, Vec<u8>)>,
}

/// The same socket may attach again to recover from a lagged output receiver.
#[async_trait]
pub trait PtyGatewayService: Send + Sync {
    async fn spawn(
        &self,
        request: PtySpawnRequest,
        client_id: &str,
    ) -> RpcResult<PtySessionSummary>;
    async fn list(&self, params: PtyListParams) -> RpcResult<Vec<PtySessionSummary>>;
    async fn attach(&self, params: PtyAttachParams, client_id: &str)
    -> RpcResult<PtyAttachSession>;
    async fn detach(&self, pty_id: &PtySessionId, client_id: &str) -> RpcResult<()>;
    async fn write_input(
        &self,
        pty_id: &PtySessionId,
        client_id: &str,
        data: &[u8],
    ) -> RpcResult<()>;
    async fn resize(&self, params: PtyResizeParams, client_id: &str) -> RpcResult<PtyResizeResult>;
    async fn kill(&self, pty_id: &PtySessionId) -> RpcResult<PtyKillResult>;
    fn subscribe_exits(&self) -> broadcast::Receiver<PtyExitedNotification>;
}

fn pty_error(err: PtyError) -> JsonRpcError {
    match err {
        PtyError::NotFound => error(404, "Unknown PTY session"),
        PtyError::Exited => error(409, "PTY session has exited"),
        PtyError::Invalid(_) => invalid(),
        PtyError::Registry(err) => disabled(err),
        PtyError::InputBackpressure => error(429, "PTY input queue full"),
        other => internal(other),
    }
}

#[async_trait]
impl PtyGatewayService for PtySessionManager {
    async fn spawn(
        &self,
        request: PtySpawnRequest,
        client_id: &str,
    ) -> RpcResult<PtySessionSummary> {
        self.spawn(request, client_id).await.map_err(pty_error)
    }

    async fn list(&self, params: PtyListParams) -> RpcResult<Vec<PtySessionSummary>> {
        self.list(params).await.map_err(pty_error)
    }

    async fn attach(
        &self,
        params: PtyAttachParams,
        client_id: &str,
    ) -> RpcResult<PtyAttachSession> {
        let stream = self.attach(params, client_id).await.map_err(pty_error)?;
        Ok(PtyAttachSession {
            snapshot: stream.snapshot_bytes,
            current_byte_offset: stream.current_byte_offset,
            cols: stream.cols,
            rows: stream.rows,
            running: stream.running,
            exit_code: stream.exit_code,
            output_rx: stream.output_rx,
        })
    }

    async fn detach(&self, pty_id: &PtySessionId, client_id: &str) -> RpcResult<()> {
        self.detach(pty_id, client_id).await.map_err(pty_error)
    }

    async fn write_input(
        &self,
        pty_id: &PtySessionId,
        client_id: &str,
        data: &[u8],
    ) -> RpcResult<()> {
        self.write_input(pty_id, client_id, data)
            .await
            .map_err(pty_error)
    }

    async fn resize(&self, params: PtyResizeParams, client_id: &str) -> RpcResult<PtyResizeResult> {
        self.resize(params, client_id).await.map_err(pty_error)
    }

    async fn kill(&self, pty_id: &PtySessionId) -> RpcResult<PtyKillResult> {
        self.kill(pty_id).await.map_err(pty_error)
    }

    fn subscribe_exits(&self) -> broadcast::Receiver<PtyExitedNotification> {
        self.subscribe_exits()
    }
}

pub(super) enum Command {
    Rpc(Option<JsonRpcId>, Box<RpcCall>),
    Input(PtySessionId, Bytes, Instant, Option<JsonRpcId>),
}

pub(super) async fn enqueue_input(
    tx: &mpsc::Sender<Command>,
    out: &Out,
    id: PtySessionId,
    bytes: Bytes,
    request: Option<JsonRpcId>,
) -> Result<(), ()> {
    let deadline = Instant::now() + INPUT_TIMEOUT;
    match tx.try_reserve() {
        Ok(slot) => slot.send(Command::Input(id, bytes, deadline, request)),
        Err(mpsc::error::TrySendError::Full(_)) => {
            out.input_result(id, request, Err(pty_error(PtyError::InputBackpressure)))
                .await?;
        }
        Err(mpsc::error::TrySendError::Closed(_)) => return Err(()),
    }
    Ok(())
}

pub(super) fn input(bytes: Bytes) -> Option<(PtySessionId, Bytes)> {
    let [PTY_BINARY_FRAME_TAG, hi, lo, ..] = bytes[..] else {
        return None;
    };
    let len = u16::from_be_bytes([hi, lo]) as usize;
    if !(1..=MAX_ID).contains(&len) {
        return None;
    }
    let id = std::str::from_utf8(bytes.get(3..3 + len)?).ok()?;
    let payload = bytes.slice(3 + len..);
    (payload.len() <= MAX_PAYLOAD).then(|| (PtySessionId(id.into()), payload))
}

// Dropping the view cancels forwarding and invalidates its queued frames.
pub(super) type View = oneshot::Sender<()>;

pub(super) struct Client {
    id: String,
    // Spawn can grant the viewport before the first attach.
    views: HashMap<PtySessionId, Option<Arc<View>>>,
}

impl Client {
    pub(super) fn new() -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            views: HashMap::new(),
        }
    }

    pub(super) async fn close(&mut self, state: &GatewayState) {
        if let Some(service) = &state.pty {
            for id in self.views.keys() {
                if service.detach(id, &self.id).await.is_err() {
                    eprintln!("Failed to detach terminal on WebSocket close");
                }
            }
        }
    }

    // Preserve wire order for input, attach and detach independently of the control reader.
    pub(super) async fn run(
        &mut self,
        state: &GatewayState,
        out: &Out,
        mut rx: mpsc::Receiver<Command>,
    ) -> Result<(), ()> {
        // Poll lag recovery here so a reattach cannot run concurrently with detach.
        let mut streams = FuturesUnordered::new();
        loop {
            let command = tokio::select! {
                Some(result) = streams.next(), if !streams.is_empty() => {
                    result?;
                    continue;
                },
                command = rx.recv() => command.ok_or(())?,
            };
            let (id, call) = match command {
                Command::Input(id, bytes, deadline, request) => {
                    let result = self.write_input(state, &id, &bytes, deadline).await;
                    out.input_result(id, request, result.map(|()| bytes.len() as u64))
                        .await?;
                    continue;
                }
                Command::Rpc(id, call) => (id, *call),
            };
            let Some(service) = &state.pty else {
                if let Some(id) = id {
                    out.reply(id, Err(error(-32001, "Terminal service not mounted")))
                        .await?;
                }
                continue;
            };
            if let RpcCall::PtyAttach(params) = call {
                let Some(id) = id else { continue };
                match self.attach(state, service.as_ref(), &params).await {
                    Ok((reply, session)) => {
                        out.reply(id, Ok(reply)).await?;
                        let (view, detached) = oneshot::channel();
                        let view = Arc::new(view);
                        let lifetime = Arc::downgrade(&view);
                        self.views.insert(params.pty_id.clone(), Some(view));
                        let output = forward(
                            service.as_ref(),
                            self.id.clone(),
                            params,
                            session,
                            out,
                            lifetime,
                        );
                        streams.push(async move {
                            tokio::select! {
                                biased;
                                _ = detached => Ok(()),
                                result = output => result,
                            }
                        });
                    }
                    Err(e) => out.reply(id, Err(e)).await?,
                }
            } else {
                let result = self.dispatch(state, service.as_ref(), call).await;
                if let Some(id) = id {
                    out.reply(id, result).await?;
                }
            }
        }
    }

    async fn write_input(
        &self,
        state: &GatewayState,
        id: &PtySessionId,
        bytes: &[u8],
        deadline: Instant,
    ) -> RpcResult<()> {
        let service = state
            .pty
            .as_ref()
            .ok_or_else(|| error(-32001, "Terminal service not mounted"))?;
        if !matches!(self.views.get(id), Some(Some(_))) {
            return Err(error(409, "PTY session is not attached"));
        }
        // Queueing counts against the same deadline. Never start a stale write.
        let timed_out = || error(408, "PTY input timed out");
        if Instant::now() >= deadline {
            return Err(timed_out());
        }
        timeout_at(deadline, service.write_input(id, &self.id, bytes))
            .await
            .map_err(|_| timed_out())?
    }

    fn check_capacity(&self) -> RpcResult<()> {
        if self.views.len() >= MAX_VIEWS {
            return Err(error(-32000, "Too many terminal subscriptions"));
        }
        Ok(())
    }

    async fn attach(
        &mut self,
        state: &GatewayState,
        service: &dyn PtyGatewayService,
        p: &PtyAttachParams,
    ) -> RpcResult<(Value, PtyAttachSession)> {
        state.local(&p.target_node_id)?;
        if !(1..=MAX_ID).contains(&p.pty_id.0.len()) {
            return Err(invalid());
        }
        if !self.views.contains_key(&p.pty_id) {
            self.check_capacity()?;
        }
        let session = service.attach(p.clone(), &self.id).await?;
        self.views.insert(p.pty_id.clone(), None);
        let reply = encode(PtyAttachResult {
            pty_id: p.pty_id.clone(),
            snapshot_base64: String::new(),
            current_byte_offset: session.current_byte_offset,
            cols: session.cols,
            rows: session.rows,
            running: session.running,
            exit_code: session.exit_code,
        })?;
        Ok((reply, session))
    }

    async fn dispatch(
        &mut self,
        state: &GatewayState,
        service: &dyn PtyGatewayService,
        call: RpcCall,
    ) -> RpcResult<Value> {
        match call {
            RpcCall::PtySpawn(p) => {
                state.local(&p.target_node_id)?;
                self.check_capacity()?;
                if let PtySessionKind::AgentTuiWorker { adapter, .. } = &p.session_kind {
                    state.registry.ensure_enabled(adapter).map_err(disabled)?;
                }
                let summary = service.spawn(p, &self.id).await?;
                self.views.entry(summary.pty_id.clone()).or_default();
                encode(summary)
            }
            RpcCall::PtyList(p) => {
                state.local(&p.target_node_id)?;
                encode(service.list(p).await?)
            }
            RpcCall::PtyDetach(p) => {
                state.local(&p.target_node_id)?;
                self.views.remove(&p.pty_id);
                match service.detach(&p.pty_id, &self.id).await {
                    Ok(()) | Err(JsonRpcError { code: 404, .. }) => Ok(Value::Null),
                    Err(e) => Err(e),
                }
            }
            RpcCall::PtyResize(p) => {
                state.local(&p.target_node_id)?;
                encode(service.resize(p, &self.id).await?)
            }
            RpcCall::PtyKill(p) => {
                state.local(&p.target_node_id)?;
                encode(service.kill(&p.pty_id).await?)
            }
            _ => unreachable!(),
        }
    }
}

async fn forward(
    service: &dyn PtyGatewayService,
    client_id: String,
    mut params: PtyAttachParams,
    mut session: PtyAttachSession,
    out: &Out,
    lifetime: Weak<View>,
) -> Result<(), ()> {
    let id = params.pty_id.0.as_bytes();
    loop {
        let (end, data) = if !session.snapshot.is_empty() {
            (
                session.current_byte_offset,
                std::mem::take(&mut session.snapshot),
            )
        } else {
            params.last_byte_offset = session.current_byte_offset;
            match session.output_rx.recv().await {
                Ok((end, _)) if end <= params.last_byte_offset => continue,
                Ok(item) => item,
                Err(broadcast::error::RecvError::Closed) => return Ok(()),
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    session = service
                        .attach(params.clone(), &client_id)
                        .await
                        .map_err(|_| ())?;
                    continue;
                }
            }
        };
        if end > MAX_SAFE_OFFSET {
            return Err(());
        }
        let mut offset = end.checked_sub(data.len() as u64).ok_or(())?;
        for chunk in data.chunks(MAX_PAYLOAD) {
            offset += chunk.len() as u64;
            let mut frame = Vec::with_capacity(11 + id.len() + chunk.len());
            frame.push(PTY_BINARY_FRAME_TAG);
            frame.extend_from_slice(&(id.len() as u16).to_be_bytes());
            frame.extend_from_slice(id);
            frame.extend_from_slice(&offset.to_be_bytes());
            frame.extend_from_slice(chunk);
            out.bulk_tx
                .send((Message::binary(frame), Some(lifetime.clone())))
                .await
                .map_err(|_| ())?;
        }
        session.current_byte_offset = end;
    }
}
