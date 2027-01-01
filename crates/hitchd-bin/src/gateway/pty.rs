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
use hitchd_storage::{PtySessionRecord, SecretRedactor};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};
mod remote;
pub(super) use remote::{RemoteViews, incoming};
use tokio::{
    sync::{broadcast, mpsc, oneshot},
    time::{Instant, timeout_at},
};
use uuid::Uuid;

pub(super) const MAX_ID: usize = 256;
pub(super) const MAX_PAYLOAD: usize = 256 * 1024;
const PREVIEW_TTL: Duration = Duration::from_secs(120);
pub(super) const MAX_VIEWS: usize = 128;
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
    fn accessible(&self, _id: &PtySessionId) -> RpcResult<bool> {
        Ok(false)
    }
    async fn export_excerpt(
        &self,
        _id: &PtySessionId,
        _max: Option<u32>,
        _redactor: SecretRedactor,
    ) -> RpcResult<(String, bool)> {
        Err(error(-32601, "Terminal preview unavailable"))
    }
    async fn spawn_handoff(
        &self,
        _request: PtySpawnRequest,
        _brief: String,
    ) -> RpcResult<(PtySessionSummary, String)> {
        Err(error(-32601, "Terminal handoff unavailable"))
    }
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
    async fn remove(&self, _id: &PtySessionId, _force: bool) -> RpcResult<PtyRemoveResult> {
        Err(error(-32601, "Terminal removal unavailable"))
    }
    fn subscribe_exits(&self) -> broadcast::Receiver<PtyExitedNotification>;
}

fn pty_error(err: PtyError) -> JsonRpcError {
    match err {
        PtyError::NotFound => error(404, "Unknown PTY session"),
        PtyError::Running => error(
            409,
            "PTY is running. Confirm stop and removal with force=true",
        ),
        PtyError::Exited => error(409, "PTY session has exited"),
        PtyError::Invalid(_) => invalid(),
        PtyError::Registry(err) => disabled(err),
        PtyError::InputBackpressure => error(429, "PTY input queue full"),
        other => internal(other),
    }
}

fn spawn_error(err: PtyError) -> JsonRpcError {
    match err {
        PtyError::Invalid(reason) => error(-32602, reason),
        PtyError::Io(_) => error(
            -32603,
            err.launch_diagnostic()
                .unwrap_or("无法准备终端运行目录，请检查目标设备的配置和文件权限。"),
        ),
        PtyError::Workspace(_) => {
            error(-32603, "无法创建工作树，请检查 Git 仓库和工作树目录权限。")
        }
        PtyError::Storage(_) => error(
            -32603,
            "无法保存终端会话，请检查目标设备的存储空间和写入权限。",
        ),
        PtyError::Join(_) => error(-32603, "终端启动任务中断，请重试。"),
        other => pty_error(other),
    }
}

#[async_trait]
impl PtyGatewayService for PtySessionManager {
    async fn spawn(
        &self,
        request: PtySpawnRequest,
        client_id: &str,
    ) -> RpcResult<PtySessionSummary> {
        self.spawn(request, client_id).await.map_err(spawn_error)
    }

    fn accessible(&self, id: &PtySessionId) -> RpcResult<bool> {
        self.is_session_accessible_for_diff(id).map_err(pty_error)
    }
    async fn export_excerpt(
        &self,
        id: &PtySessionId,
        max: Option<u32>,
        redactor: SecretRedactor,
    ) -> RpcResult<(String, bool)> {
        self.export_excerpt(id, max, redactor)
            .await
            .map_err(pty_error)
    }
    async fn spawn_handoff(
        &self,
        request: PtySpawnRequest,
        brief: String,
    ) -> RpcResult<(PtySessionSummary, String)> {
        self.spawn_handoff(request, brief).await.map_err(spawn_error)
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

    async fn remove(&self, id: &PtySessionId, force: bool) -> RpcResult<PtyRemoveResult> {
        self.remove(id, force).await.map_err(pty_error)
    }

    fn subscribe_exits(&self) -> broadcast::Receiver<PtyExitedNotification> {
        self.subscribe_exits()
    }
}

impl GatewayState {
    pub(super) fn terminal_record(&self, id: &PtySessionId) -> RpcResult<PtySessionRecord> {
        let service = self
            .pty
            .as_ref()
            .ok_or_else(|| error(-32001, "Terminal service not mounted"))?;
        if !service.accessible(id)? {
            return Err(error(404, "Unknown or expired terminal"));
        }
        let record = self
            .hub
            .storage
            .get_pty_session(id)
            .map_err(internal)?
            .ok_or_else(|| error(404, "Unknown terminal"))?;
        self.local(&record.origin_node_id)?;
        self.check_source_mount(
            record.mount_id.as_ref(),
            record.project_id.as_ref(),
            std::path::Path::new(&record.cwd),
        )?;
        Ok(record)
    }

    async fn export_preview(&self, p: PtyExportExcerptParams) -> RpcResult<Value> {
        let record = self.terminal_record(&p.pty_id)?;
        let (git_status_summary, touched_files) = self
            .handoff_status(std::path::Path::new(&record.cwd))
            .await?;
        let service = self
            .pty
            .as_ref()
            .ok_or_else(|| error(-32001, "Terminal service not mounted"))?;
        let (excerpt, truncated) = service
            .export_excerpt(&p.pty_id, p.max_chars, self.redactor.clone())
            .await?;
        encode(PtyExportExcerptResult {
            origin_node_id: record.origin_node_id,
            pty_id: p.pty_id,
            excerpt,
            truncated,
            git_status_summary,
            touched_files,
        })
    }
}

pub(super) enum Command {
    Removed(PtyRemovedNotification),
    Rpc(Option<JsonRpcId>, Box<RpcCall>, Option<super::requests::Receipt>),
    Input(
        PtySessionId,
        Bytes,
        Instant,
        Option<JsonRpcId>,
        Option<NodeId>,
    ),
}

pub(super) async fn enqueue_input(
    tx: &mpsc::Sender<Command>,
    out: &Out,
    id: PtySessionId,
    bytes: Bytes,
    request: Option<JsonRpcId>,
    target: Option<NodeId>,
) -> Result<(), ()> {
    let deadline = Instant::now() + INPUT_TIMEOUT;
    match tx.try_reserve() {
        Ok(slot) => slot.send(Command::Input(id, bytes, deadline, request, target)),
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
    previews: HashMap<PtySessionId, Instant>,
    remote: HashMap<PtySessionId, remote::ViewSlot>,
    // Commands run serially per socket, so at most one view is awaiting its ID.
    pending: Option<remote::PendingView>,
}

impl Client {
    pub(super) fn new() -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            views: HashMap::new(),
            previews: HashMap::new(),
            remote: HashMap::new(),
            pending: None,
        }
    }

    pub(super) async fn close(&mut self, state: &GatewayState) {
        self.pending.take();
        futures::future::join_all(self.remote.drain().map(|(id, slot)| slot.detach(state, id)))
            .await;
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
        state: &Arc<GatewayState>,
        out: &Out,
        mut rx: mpsc::Receiver<Command>,
    ) -> Result<(), ()> {
        // Poll lag recovery here so a reattach cannot run concurrently with detach.
        let mut streams = FuturesUnordered::new();
        let mut peers = remote::Streams::new();
        loop {
            let command = tokio::select! {
                Some(result) = peers.next(), if !peers.is_empty() => {
                    if let Some((id, lifetime)) = result? {
                        if self.remote.get(&id).is_some_and(|slot| slot.matches(&lifetime)) {
                            self.remote.remove(&id);
                        }
                    }
                    continue;
                },
                Some(result) = streams.next(), if !streams.is_empty() => {
                    result?;
                    continue;
                },
                command = rx.recv() => command.ok_or(())?,
            };
            let (id, call, receipt) = match command {
                Command::Input(id, bytes, deadline, request, target) => {
                    let result = match self.remote.get(&id) {
                        Some(slot) if target.as_ref().is_none_or(|node| node == &slot.node) => {
                            slot.input(state, &id, &bytes, deadline, request.is_some())
                                .await
                        }
                        _ if target.as_ref().is_some_and(|node| state.remote(node)) => {
                            Err(error(404, "Unknown remote PTY view"))
                        }
                        _ => self.write_input(state, &id, &bytes, deadline).await,
                    };
                    out.input_result(id, request, result.map(|()| bytes.len() as u64))
                        .await?;
                    continue;
                }
                Command::Removed(event) => {
                    if !state.remote(&event.origin_node_id) {
                        self.views.remove(&event.pty_id);
                        self.previews.remove(&event.pty_id);
                    } else if self
                        .remote
                        .get(&event.pty_id)
                        .is_some_and(|s| s.node == event.origin_node_id)
                    {
                        self.remote.remove(&event.pty_id);
                    }
                    continue;
                }
                Command::Rpc(id, call, receipt) => (id, *call, receipt),
            };
            if id.is_none() && matches!(call, RpcCall::PtyAttach(_)) {
                continue;
            }
            if let Some(node) = super::rpc::target(&call)
                .unwrap()
                .filter(|node| state.remote(node))
            {
                let result = self
                    .route_pty(state, node.clone(), call, &mut peers, out)
                    .await;
                if let Some(id) = id {
                    super::requests::finish(receipt, &result);
                    out.reply(id, result).await?;
                }
                continue;
            }
            let Some(service) = &state.pty else {
                if let Some(id) = id {
                    let result = Err(error(-32001, "Terminal service not mounted"));
                    super::requests::finish(receipt, &result);
                    out.reply(id, result).await?;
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
                        let pty_id = params.pty_id.clone();
                        let output = forward(
                            service.as_ref(),
                            self.id.clone(),
                            params,
                            session,
                            move |offset, chunk: &[u8]| {
                                let frame = output_frame(&pty_id, offset, chunk);
                                let lifetime = lifetime.clone();
                                async move {
                                    out.bulk_tx
                                        .send((frame, Some(lifetime), None))
                                        .await
                                        .map_err(|_| ())
                                }
                            },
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
                let result = self.dispatch(state, service.as_ref(), call, None).await;
                if let Some(id) = id {
                    super::requests::finish(receipt, &result);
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
        write(service.as_ref(), &self.id, id, bytes, deadline).await
    }

    fn check_capacity(&self) -> RpcResult<()> {
        if self.views.len() + self.remote.len() >= MAX_VIEWS {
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
        if !(1..=MAX_ID).contains(&p.pty_id.0.len()) || self.remote.contains_key(&p.pty_id) {
            return Err(invalid());
        }
        if !self.views.contains_key(&p.pty_id) {
            self.check_capacity()?;
        }
        let session = service.attach(p.clone(), &self.id).await?;
        self.views.insert(p.pty_id.clone(), None);
        self.previews
            .insert(p.pty_id.clone(), Instant::now() + PREVIEW_TTL);
        let reply = attach_reply(p, &session)?;
        Ok((reply, session))
    }

    async fn dispatch(
        &mut self,
        state: &GatewayState,
        service: &dyn PtyGatewayService,
        call: RpcCall,
        peer: Option<&NodeId>,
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
                self.previews
                    .insert(summary.pty_id.clone(), Instant::now() + PREVIEW_TTL);
                encode(summary)
            }
            RpcCall::PtyList(p) => {
                state.local(&p.target_node_id)?;
                encode(service.list(p).await?)
            }
            RpcCall::PtyDetach(p) => {
                state.local(&p.target_node_id)?;
                self.views.remove(&p.pty_id);
                self.previews.remove(&p.pty_id);
                match service.detach(&p.pty_id, &self.id).await {
                    Ok(()) | Err(JsonRpcError { code: 404, .. }) => Ok(Value::Null),
                    Err(e) => Err(e),
                }
            }
            RpcCall::PtyResize(p) => {
                state.local(&p.target_node_id)?;
                encode(service.resize(p, &self.id).await?)
            }
            RpcCall::PtyExportExcerpt(p) => {
                if let Some(node) = &p.target_node_id {
                    state.local(node)?;
                }
                if !self
                    .previews
                    .remove(&p.pty_id)
                    .is_some_and(|until| Instant::now() < until)
                {
                    return Err(error(403, "Attach this terminal again for a new preview"));
                }
                state.export_preview(p).await
            }
            RpcCall::PtyRemove(p) => {
                if let Some(node) = &p.target_node_id {
                    state.local(node)?;
                }
                if self.remote.contains_key(&p.pty_id) {
                    return Err(error(409, "PTY belongs to a different node"));
                }
                let result = service.remove(&p.pty_id, p.force.unwrap_or(false)).await?;
                if result.removed {
                    state.mesh.publish_pty_removal(&p.pty_id, peer);
                    let _ = state
                        .removals
                        .send(RpcEvent::PtyRemoved(PtyRemovedNotification {
                            origin_node_id: state.mesh.identity.node_id().clone(),
                            pty_id: p.pty_id,
                        }));
                }
                encode(result)
            }
            RpcCall::PtyKill(p) => {
                state.local(&p.target_node_id)?;
                encode(service.kill(&p.pty_id).await?)
            }
            _ => unreachable!(),
        }
    }
}

async fn write(
    service: &dyn PtyGatewayService,
    client: &str,
    id: &PtySessionId,
    bytes: &[u8],
    deadline: Instant,
) -> RpcResult<()> {
    if bytes.len() > MAX_PAYLOAD {
        return Err(error(429, "PTY input exceeds 256 KiB"));
    }
    let timed_out = || error(408, "PTY input timed out");
    if Instant::now() >= deadline {
        return Err(timed_out());
    }
    timeout_at(deadline, service.write_input(id, client, bytes))
        .await
        .map_err(|_| timed_out())?
}

fn attach_reply(p: &PtyAttachParams, session: &PtyAttachSession) -> RpcResult<Value> {
    encode(PtyAttachResult {
        pty_id: p.pty_id.clone(),
        snapshot_base64: String::new(),
        current_byte_offset: session.current_byte_offset,
        cols: session.cols,
        rows: session.rows,
        running: session.running,
        exit_code: session.exit_code,
    })
}

fn output_frame(pty_id: &PtySessionId, offset: u64, chunk: &[u8]) -> Message {
    let id = pty_id.0.as_bytes();
    let mut frame = Vec::with_capacity(11 + id.len() + chunk.len());
    frame.push(PTY_BINARY_FRAME_TAG);
    frame.extend_from_slice(&(id.len() as u16).to_be_bytes());
    frame.extend_from_slice(id);
    frame.extend_from_slice(&offset.to_be_bytes());
    frame.extend_from_slice(chunk);
    Message::binary(frame)
}

async fn forward<F: Future<Output = Result<(), ()>>>(
    service: &dyn PtyGatewayService,
    client_id: String,
    mut params: PtyAttachParams,
    mut session: PtyAttachSession,
    mut send: impl FnMut(u64, &[u8]) -> F,
) -> Result<(), ()> {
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
            send(offset, chunk).await?;
        }
        session.current_byte_offset = end;
    }
}
