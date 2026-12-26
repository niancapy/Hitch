//! One writer per outer WebSocket. Only encrypted Mesh records enter the
//! queues. The agent owns the queues across a short WebSocket interruption.
use super::*;
use futures::{SinkExt, StreamExt, channel::mpsc, future::poll_fn};
use hitchd_mesh::transport::blind::{Grant, Records, check_origin};
use hitchd_relay::protocol::*;
use std::{collections::VecDeque, task::Poll};
use tokio::{net::TcpStream, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Bytes, Message, client::IntoClientRequest, protocol::WebSocketConfig},
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Result<T> = std::result::Result<T, MeshError>;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const MIN_WINDOW: usize = 65536;
const MAX_STREAMS: usize = 128;

async fn connect(url: String) -> Result<Socket> {
    let mut request = url.into_client_request().map_err(|_| MeshError::Link)?;
    request
        .headers_mut()
        .insert("Sec-WebSocket-Protocol", RELAY_SUBPROTOCOL.parse().unwrap());
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME))
        .max_frame_size(Some(MAX_FRAME));
    let (socket, response) = timeout(
        IO_TIMEOUT,
        connect_async_with_config(request, Some(config), true),
    )
    .await?
    .map_err(|e| match e {
        tokio_tungstenite::tungstenite::Error::Http(res)
            if res.status().is_client_error() || res.status().is_redirection() =>
        {
            MeshError::Auth
        }
        tokio_tungstenite::tungstenite::Error::Tls(_)
        | tokio_tungstenite::tungstenite::Error::Protocol(_) => MeshError::Auth,
        _ => MeshError::Offline,
    })?;
    if response
        .headers()
        .get("Sec-WebSocket-Protocol")
        .is_none_or(|v| v != RELAY_SUBPROTOCOL)
    {
        return Err(MeshError::Auth);
    }
    Ok(socket)
}

async fn send(socket: &mut Socket, message: Message) -> Result<()> {
    timeout(IO_TIMEOUT, socket.send(message))
        .await?
        .map_err(|_| MeshError::Offline)
}

async fn control(socket: &mut Socket, frame: Control) -> Result<()> {
    send(
        socket,
        Message::text(encode_control(&frame).map_err(|_| MeshError::Frame)?),
    )
    .await
}

async fn read_control(socket: &mut Socket) -> Result<Control> {
    match timeout(IO_TIMEOUT, socket.next()).await? {
        Some(Ok(Message::Text(text))) => decode_control(&text).map_err(|_| MeshError::Frame),
        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => Err(MeshError::Offline),
        _ => Err(MeshError::Frame),
    }
}

struct Stream {
    id: String,
    input: mpsc::Sender<Bytes>,
    output: mpsc::Receiver<Bytes>,
    received: u64,
    credit: FlowWindow,
    retained: VecDeque<Bytes>,
    pending: Option<Bytes>,
}

impl Stream {
    fn new(id: String, window: usize) -> (Self, Records) {
        let (input, rx) = mpsc::channel(64);
        let (tx, output) = mpsc::channel(4);
        (
            Self {
                id,
                input,
                output,
                credit: FlowWindow::new(window),
                received: 0,
                retained: VecDeque::new(),
                pending: None,
            },
            Records { tx, rx },
        )
    }

    fn ack(&mut self, through: u64) -> Result<()> {
        let n = self.credit.ack(through).map_err(|_| MeshError::Frame)?;
        self.retained.drain(..n);
        Ok(())
    }

    fn receive(&mut self, frame: DataFrame<'_>) -> Result<()> {
        if frame.offset != self.received {
            return Err(MeshError::Frame);
        }
        self.input
            .try_send(Bytes::copy_from_slice(frame.record))
            .map_err(|_| MeshError::Busy)?;
        self.received += frame.record.len() as u64;
        Ok(())
    }

    fn resume(&self) -> ResumeStream {
        // v1 accepts only an exact send tail. The relay retains that prefix
        // for the client, so resending it here would duplicate Noise records.
        ResumeStream {
            id: self.id.clone(),
            recv_through: self.received,
            send_through: self.credit.next_offset(),
        }
    }
}

async fn outbound(streams: &mut VecDeque<Stream>) -> Result<Message> {
    poll_fn(|cx| {
        for _ in 0..streams.len() {
            let mut stream = streams.pop_front().unwrap();
            if stream.pending.is_none() {
                match stream.output.poll_next_unpin(cx) {
                    Poll::Ready(Some(bytes)) => stream.pending = Some(bytes),
                    Poll::Ready(None) => return Poll::Ready(close(stream.id)),
                    Poll::Pending => {}
                }
            }
            if let Some(bytes) = stream.pending.take() {
                if bytes.len() <= stream.credit.available() {
                    let offset = stream.credit.next_offset();
                    let frame =
                        encode_data(&stream.id, offset, &bytes).map_err(|_| MeshError::Frame)?;
                    stream
                        .credit
                        .push(offset, bytes.len())
                        .map_err(|_| MeshError::Frame)?;
                    let frame = Bytes::from(frame);
                    stream.retained.push_back(frame.clone());
                    streams.push_back(stream);
                    return Poll::Ready(Ok(Message::Binary(frame)));
                }
                stream.pending = Some(bytes);
            }
            streams.push_back(stream);
        }
        Poll::Pending
    })
    .await
}

fn close(id: String) -> Result<Message> {
    Ok(Message::text(
        encode_control(&Control::Close {
            id,
            code: 1012,
            reason: "stream closed".into(),
        })
        .map_err(|_| MeshError::Frame)?,
    ))
}

struct Agent {
    origin: String,
    token: String,
    credential: String,
    grants: Mutex<HashMap<String, Arc<Grant>>>,
    owner: Weak<GatewayState>,
    status: Mutex<RelayStatus>,
}

impl Agent {
    fn open(&self, id: &str, kid: &str, window: usize) -> Option<Stream> {
        let grant = self.grants.lock().unwrap().get(kid)?.clone();
        if !grant.live() {
            return None;
        }
        let owner = self.owner.clone();
        let router = owner.upgrade()?.mesh.router.clone();
        let (stream, records) = Stream::new(id.to_owned(), window);
        let id = id.to_owned();
        tokio::spawn(async move {
            if let Ok(peer) = router.attach_blind(records, grant, &id).await {
                if let Some(state) = owner.upgrade() {
                    state.mesh.connected(peer);
                }
            }
        });
        Some(stream)
    }

    async fn register(&self, resume: Option<Resume>) -> Result<Connection> {
        let th = token_hash(&self.token);
        let mut socket = connect(format!("{}/agent?th={th}", self.origin)).await?;
        let resuming = resume.is_some();
        control(
            &mut socket,
            Control::Register {
                v: 1,
                th,
                credential: self.credential.clone(),
                resume,
            },
        )
        .await?;
        match read_control(&mut socket).await? {
            Control::Registered {
                epoch,
                window,
                resume_ticket,
                resumed,
                ..
            } if resumed == resuming
                && window >= MIN_WINDOW
                && !resume_ticket.is_empty()
                && resume_ticket.len() <= 256 =>
            {
                Ok(Connection {
                    socket,
                    epoch,
                    window: window.min(1024 * 1024),
                    ticket: resume_ticket,
                })
            }
            Control::Error { code: 4503, .. } => Err(MeshError::Busy),
            Control::Error { code: 4401, .. } if resuming => Err(MeshError::Link),
            _ => Err(MeshError::Auth),
        }
    }

    async fn run(&self, mut connection: Connection) {
        let mut streams = VecDeque::new();
        loop {
            *self.status.lock().unwrap() = RelayStatus::Registered;
            if matches!(
                connection.pump(&mut streams, Some(self)).await,
                Err(MeshError::Auth | MeshError::Frame)
            ) {
                break;
            }
            // Release the old registration even when a write or heartbeat timed out.
            drop(connection.socket);
            *self.status.lock().unwrap() = RelayStatus::Reconnecting;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
            let mut delay = Duration::from_millis(250);
            loop {
                let wait = links::backoff(delay);
                if !streams.is_empty() && tokio::time::Instant::now() + wait >= deadline {
                    tokio::time::sleep_until(deadline).await;
                    streams.clear();
                } else {
                    tokio::time::sleep(wait).await;
                }
                let resume = (!streams.is_empty()).then(|| Resume {
                    ticket: connection.ticket.clone(),
                    streams: streams.iter().map(Stream::resume).collect(),
                });
                let result = if resume.is_some() {
                    match tokio::time::timeout_at(deadline, self.register(resume)).await {
                        Ok(result) => result,
                        Err(_) => {
                            streams.clear();
                            continue;
                        }
                    }
                } else {
                    self.register(None).await
                };
                match result {
                    Ok(next) => {
                        if next.window != connection.window {
                            streams.clear();
                        }
                        connection = next;
                        break;
                    }
                    Err(MeshError::Link) => streams.clear(),
                    Err(MeshError::Auth | MeshError::Frame) => {
                        *self.status.lock().unwrap() = RelayStatus::Rejected;
                        return;
                    }
                    Err(_) => delay = (delay * 2).min(Duration::from_secs(30)),
                }
            }
        }
        *self.status.lock().unwrap() = RelayStatus::Rejected;
    }
}

struct Connection {
    socket: Socket,
    epoch: u64,
    window: usize,
    ticket: String,
}

impl Connection {
    async fn pump(&mut self, streams: &mut VecDeque<Stream>, agent: Option<&Agent>) -> Result<()> {
        let socket = &mut self.socket;
        let epoch = self.epoch;
        let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
        heartbeat.tick().await;
        let mut last = Instant::now();
        loop {
            if agent.is_none() && streams.is_empty() {
                return Ok(());
            }
            let incoming = tokio::select! {
                out = outbound(streams) => {
                    send(socket, out?).await?;
                    continue;
                }
                _ = heartbeat.tick() => {
                    if last.elapsed() >= Duration::from_secs(45) {
                        return Err(MeshError::Offline);
                    }
                    control(socket, Control::Ping).await?;
                    continue;
                }
                msg = socket.next() => msg.ok_or(MeshError::Offline)?.map_err(|_| MeshError::Offline)?,
            };
            last = Instant::now();
            let bad = match incoming {
                Message::Text(text) => match decode_control(&text).map_err(|_| MeshError::Frame)? {
                    Control::Open { id, kid } => {
                        let agent = agent.ok_or(MeshError::Frame)?;
                        if streams.len() >= MAX_STREAMS || streams.iter().any(|s| s.id == id) {
                            Some(id)
                        } else if let Some(stream) = agent.open(&id, &kid, self.window) {
                            streams.push_back(stream);
                            control(socket, Control::Opened { id }).await?;
                            None
                        } else {
                            Some(id)
                        }
                    }
                    Control::Close { id, .. } => {
                        streams.retain(|s| s.id != id);
                        None
                    }
                    Control::Ack {
                        id,
                        epoch: current,
                        through,
                    } => match streams.iter_mut().find(|s| s.id == id) {
                        Some(s) if epoch == current => s.ack(through).err().map(|_| id),
                        _ => Some(id),
                    },
                    Control::Ping => {
                        control(socket, Control::Pong).await?;
                        None
                    }
                    Control::Pong => None,
                    _ => return Err(MeshError::Frame),
                },
                Message::Binary(bytes) => {
                    let frame = decode_data(&bytes).map_err(|_| MeshError::Frame)?;
                    let id = frame.id.to_owned();
                    if let Some(s) = streams.iter_mut().find(|s| s.id == id) {
                        if s.receive(frame).is_ok() {
                            control(
                                socket,
                                Control::Ack {
                                    id,
                                    epoch,
                                    through: s.received,
                                },
                            )
                            .await?;
                            continue;
                        }
                    }
                    Some(id)
                }
                Message::Ping(_) | Message::Pong(_) => None,
                Message::Close(_) => return Err(MeshError::Offline),
                _ => return Err(MeshError::Frame),
            };
            if let Some(id) = bad {
                streams.retain(|s| s.id != id);
                send(socket, close(id)?).await?;
            }
        }
    }
}

pub(super) async fn dial(router: &Arc<MeshRouter>, grant: Arc<Grant>) -> Result<NodeId> {
    let inv = grant.invitation();
    let mut socket = connect(format!(
        "{}/c/{}/session?kid={}",
        inv.origin, inv.routing_token, inv.kid
    ))
    .await?;
    let Control::Opened { id } = read_control(&mut socket).await? else {
        return Err(MeshError::Auth);
    };
    let Control::Ack {
        id: own,
        epoch,
        through: 0,
    } = read_control(&mut socket).await?
    else {
        return Err(MeshError::Frame);
    };
    if own != id {
        return Err(MeshError::Frame);
    }
    let (stream, records) = Stream::new(id.clone(), MIN_WINDOW);
    tokio::spawn(async move {
        let mut link = Connection {
            socket,
            epoch,
            window: MIN_WINDOW,
            ticket: String::new(),
        };
        let _ = link.pump(&mut VecDeque::from([stream]), None).await;
    });
    router.attach_blind(records, grant, &id).await
}

pub(super) struct Running {
    agent: Arc<Agent>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.task.abort();
        for grant in self.agent.grants.lock().unwrap().values() {
            grant.revoke();
        }
    }
}

impl Mesh {
    fn agent(&self) -> Option<Arc<Agent>> {
        self.agent
            .lock()
            .unwrap()
            .as_ref()
            .map(|running| running.agent.clone())
    }

    pub(super) fn relay_status(&self) -> RpcResult<RelayStatus> {
        if let Some(agent) = self.agent() {
            return Ok(*agent.status.lock().unwrap());
        }
        if self.peers.relay_profile().map_err(mesh_error)?.is_some() {
            return Ok(RelayStatus::CredentialsRequired);
        }
        Ok(RelayStatus::Disabled)
    }

    pub(super) async fn revoke(&self, node: Option<&NodeId>) -> RpcResult<()> {
        if let Some(node) = node {
            if self
                .tasks
                .lock()
                .await
                .get(node)
                .is_some_and(|task| task.blind)
            {
                self.stop(node).await?;
            }
            if let Some(agent) = self.agent() {
                agent.grants.lock().unwrap().retain(|_, grant| {
                    if grant.peer().as_ref() == Some(node) {
                        grant.revoke();
                        return false;
                    }
                    true
                });
            }
        } else {
            self.agent.lock().unwrap().take();
        }
        for id in self.peers.revoke_blind(node).map_err(mesh_error)? {
            self.stop(&id).await?;
        }
        Ok(())
    }
}

impl GatewayState {
    async fn configure_relay(&self, p: RelayConfigureParams) -> RpcResult<RelayState> {
        let mesh = &self.mesh;
        if !p.enabled {
            mesh.revoke(None).await?;
            mesh.peers.set_relay_profile(None).map_err(mesh_error)?;
            return Ok(RelayState {
                relay_status: RelayStatus::Disabled,
                session_only: true,
            });
        }
        let origin = p.origin.ok_or_else(invalid)?;
        check_origin(&origin).map_err(mesh_error)?;
        let credential = p
            .credential
            .filter(|v| !v.trim().is_empty() && v.len() <= 8192)
            .ok_or_else(invalid)?;
        let token = p.routing_token.unwrap_or_else(new_routing_token);
        if !valid_routing_token(&token) || token == credential {
            return Err(invalid());
        }
        self.redactor.register_secret(&credential);
        self.redactor.register_secret(&token);
        let agent = Arc::new(Agent {
            origin,
            token,
            credential,
            grants: Mutex::default(),
            owner: mesh.owner.get().unwrap().clone(),
            status: Mutex::new(RelayStatus::Registered),
        });
        let connection = agent.register(None).await.map_err(mesh_error)?;
        mesh.revoke(None).await?;
        mesh.peers
            .set_relay_profile(Some(&agent.origin))
            .map_err(mesh_error)?;
        let driver = agent.clone();
        let task = tokio::spawn(async move {
            driver.run(connection).await;
        });
        *mesh.agent.lock().unwrap() = Some(Running { agent, task });
        Ok(RelayState {
            relay_status: RelayStatus::Registered,
            session_only: true,
        })
    }

    pub(super) async fn relay_rpc(&self, call: RpcCall) -> RpcResult<Value> {
        let _edit = self.mesh.edits.lock().await;
        let mesh = &self.mesh;
        match call {
            RpcCall::HostsRelayConfigure(p) => encode(self.configure_relay(p).await?),
            RpcCall::HostsRelayInvite(_) => {
                let agent = mesh
                    .agent()
                    .ok_or_else(|| error(409, "Relay is disabled"))?;
                if mesh.relay_status()? != RelayStatus::Registered {
                    return Err(error(409, "Relay unavailable"));
                }
                let grant = Arc::new(
                    Grant::issue(&mesh.identity, &agent.origin, &agent.token)
                        .map_err(mesh_error)?,
                );
                let invitation = grant.invitation().clone();
                let mut grants = agent.grants.lock().unwrap();
                grants.retain(|_, grant| grant.live());
                if grants.len() >= MAX_STREAMS {
                    return Err(error(429, "Relay invitation limit reached"));
                }
                grants.insert(invitation.kid.clone(), grant);
                encode(RelayInviteResult { invitation })
            }
            RpcCall::HostsRelayPair(p) => {
                let inv = p.invitation;
                let id = inv.node_id.clone();
                if id == *mesh.identity.node_id()
                    || !valid_routing_token(&inv.routing_token)
                    || mesh
                        .peers
                        .get_peer(&id)
                        .map_err(mesh_error)?
                        .is_some_and(|pin| pin.public_key_hex != inv.public_key_hex)
                {
                    return Err(error(403, "Invalid relay peer"));
                }
                let grant = Arc::new(Grant::accept(inv).map_err(mesh_error)?);
                if mesh.router.active_path(&id) == Some(ActivePath::BlindRelay) {
                    return Err(error(409, "Relay already connected"));
                }
                mesh.start_dial(id.clone(), links::Dial::Blind(grant), _edit)
                    .await?;
                let peer = mesh
                    .peers
                    .get_peer(&id)
                    .map_err(mesh_error)?
                    .ok_or_else(invalid)?;
                encode(self.server_entry(peer).await)
            }
            RpcCall::HostsRelayRevoke(p) => {
                if let Some(id) = p.node_id {
                    mesh.revoke(Some(&id)).await?;
                } else if let Some(agent) = mesh.agent() {
                    // A signed registration credential can be scoped to the old route.
                    mesh.revoke(None).await?;
                    self.configure_relay(RelayConfigureParams {
                        enabled: true,
                        origin: Some(agent.origin.clone()),
                        credential: Some(agent.credential.clone()),
                        routing_token: None,
                    })
                    .await?;
                } else {
                    mesh.revoke(None).await?;
                    mesh.peers.set_relay_profile(None).map_err(mesh_error)?;
                }
                encode(())
            }
            _ => unreachable!(),
        }
    }
}
