//! Both carriers exchange bounded records. The two Noise NN messages carry
//! fresh challenges. Ed25519 authenticates their transcript (including both
//! ephemeral keys) before any ticket or application data can be sent.
pub mod blind;
use crate::{
    identity::{MeshError, NodeIdentity, Result, now_ms},
    peer_store::{PeerSource, PeerTrustStore, TrustedPeer},
    relay::Route,
};
use futures::{Sink, SinkExt, StreamExt, TryStreamExt, stream::BoxStream};
use hitchd_protocol::{
    AccessLinkPayload, JsonRpcRequest, JsonRpcResponse, NodeId, PTY_BINARY_FRAME_TAG, PtySessionId,
};
use serde::{Deserialize, Serialize};
use std::{
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    sync::{mpsc, watch},
    time::timeout,
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Bytes, Message, protocol::WebSocketConfig},
};
use tokio_util::codec::LengthDelimitedCodec;
use uuid::Uuid;

pub(crate) const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RECORD: usize = 65535;
const CHUNK: usize = 16 * 1024;
const MAX_FRAME: usize = 8 * 1024 * 1024;
const CONTROL: u8 = 0;
const BULK: u8 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum StreamDir {
    Input,
    Output,
}

#[derive(Clone, Serialize, Deserialize)]
pub enum MeshFrame {
    Ping,
    Pong,
    NeighborTable {
        direct_peers: Vec<NodeId>,
        #[serde(default)]
        link_epochs: Vec<u64>,
    },
    RpcRequest(Box<JsonRpcRequest>),
    RpcResponse(JsonRpcResponse),
    RouteFailed {
        target_node_id: NodeId,
        busy: bool,
    },
    PtyRouteFailed {
        target_node_id: NodeId,
        busy: bool,
        pty_id: PtySessionId,
        #[serde(with = "view_uuid")]
        view_id: Uuid,
        stream_dir: StreamDir,
    },
    Event(serde_json::Value),
    PtyBinary {
        pty_id: PtySessionId,
        stream_dir: StreamDir,
        /// The gateway prefixes both directions with the 16-byte view UUID.
        #[serde(skip)]
        payload: Vec<u8>,
    },
}

mod view_uuid {
    use super::*;

    pub fn serialize<S: serde::Serializer>(
        view: &Uuid,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        view.as_bytes().serialize(serializer)
    }

    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Uuid, D::Error> {
        <[u8; 16]>::deserialize(deserializer).map(Uuid::from_bytes)
    }
}

impl MeshFrame {
    pub fn view_id(&self) -> Option<Uuid> {
        match self {
            Self::PtyBinary { payload, .. } => Some(Uuid::from_bytes(*payload.first_chunk()?)),
            Self::PtyRouteFailed { view_id, .. } => Some(*view_id),
            Self::Event(event) => Uuid::parse_str(event.get("view")?.as_str()?).ok(),
            _ => None,
        }
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Packet {
    pub route: Option<Route>,
    pub frame: MeshFrame,
}

impl Packet {
    pub fn control(frame: MeshFrame) -> Self {
        Self { route: None, frame }
    }

    fn encode(&self) -> Result<(u8, Vec<u8>)> {
        let mut data = serde_json::to_vec(self)?;
        let tag = match &self.frame {
            MeshFrame::PtyBinary { payload, .. } => {
                if data.len() > CHUNK || payload.len() > MAX_FRAME {
                    return Err(MeshError::Frame);
                }
                let len = data.len() as u32;
                data.splice(..0, len.to_be_bytes());
                data.extend_from_slice(payload);
                PTY_BINARY_FRAME_TAG
            }
            MeshFrame::Event(_) => BULK,
            _ if data.len() > CHUNK => BULK,
            _ => CONTROL,
        };
        if data.len() > MAX_FRAME {
            return Err(MeshError::Frame);
        }
        Ok((tag, data))
    }

    fn decode(tag: u8, data: &[u8]) -> Result<Self> {
        if tag == PTY_BINARY_FRAME_TAG {
            let (len, rest) = data.split_first_chunk::<4>().ok_or(MeshError::Frame)?;
            let (header, raw) = rest
                .split_at_checked(u32::from_be_bytes(*len) as usize)
                .ok_or(MeshError::Frame)?;
            let mut packet: Self = serde_json::from_slice(header)?;
            let MeshFrame::PtyBinary { payload, .. } = &mut packet.frame else {
                return Err(MeshError::Frame);
            };
            payload.extend_from_slice(raw);
            Ok(packet)
        } else {
            let packet: Self = serde_json::from_slice(data)?;
            if matches!(packet.frame, MeshFrame::PtyBinary { .. }) {
                return Err(MeshError::Frame);
            }
            Ok(packet)
        }
    }
}

type Sender = Pin<Box<dyn Sink<Bytes, Error = MeshError> + Send>>;
type Receiver = BoxStream<'static, Result<Bytes>>;

pub(crate) struct Wire {
    tx: Sender,
    rx: Receiver,
}

impl Wire {
    pub fn upgraded(ws: axum::extract::ws::WebSocket) -> Self {
        use axum::extract::ws::Message;
        let (tx, rx) = ws.split();
        Self {
            tx: Box::pin(
                tx.sink_map_err(|_| MeshError::Offline)
                    .with(|bytes| futures::future::ok(Message::Binary(bytes))),
            ),
            rx: rx
                .map_err(|_| MeshError::Offline)
                .try_filter_map(|message| async move {
                    match message {
                        Message::Binary(bytes) if bytes.len() <= MAX_RECORD => Ok(Some(bytes)),
                        Message::Ping(_) | Message::Pong(_) => Ok(None),
                        Message::Close(_) => Err(MeshError::Offline),
                        _ => Err(MeshError::Frame),
                    }
                })
                .boxed(),
        }
    }

    pub fn stream<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(stream: S) -> Self {
        let (tx, rx) = LengthDelimitedCodec::builder()
            .max_frame_length(MAX_RECORD)
            .new_framed(stream)
            .split();
        Self {
            tx: Box::pin(tx.sink_map_err(MeshError::Io)),
            rx: rx
                .map_ok(|bytes| bytes.freeze())
                .map_err(MeshError::Io)
                .boxed(),
        }
    }

    pub fn websocket<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
        ws: WebSocketStream<S>,
    ) -> Self {
        let (tx, rx) = ws.split();
        Self {
            tx: Box::pin(
                tx.sink_map_err(MeshError::from)
                    .with(|bytes| futures::future::ok(Message::Binary(bytes))),
            ),
            rx: rx
                .map_err(MeshError::from)
                .try_filter_map(|message| async move {
                    match message {
                        Message::Binary(bytes) if bytes.len() <= MAX_RECORD => Ok(Some(bytes)),
                        Message::Ping(_) | Message::Pong(_) => Ok(None),
                        Message::Close(_) => Err(MeshError::Offline),
                        _ => Err(MeshError::Frame),
                    }
                })
                .boxed(),
        }
    }

    fn config() -> WebSocketConfig {
        WebSocketConfig::default()
            .max_frame_size(Some(MAX_RECORD))
            .max_message_size(Some(MAX_RECORD))
    }

    pub async fn accept(socket: TcpStream) -> Result<Self> {
        socket.set_nodelay(true)?;
        Ok(Self::websocket(
            timeout(
                HANDSHAKE_TIMEOUT,
                tokio_tungstenite::accept_async_with_config(socket, Some(Self::config())),
            )
            .await??,
        ))
    }

    pub async fn connect(endpoint: &str) -> Result<Self> {
        let (ws, _) = timeout(
            HANDSHAKE_TIMEOUT,
            tokio_tungstenite::connect_async_with_config(endpoint, Some(Self::config()), true),
        )
        .await??;
        Ok(Self::websocket(ws))
    }
}

#[derive(Serialize, Deserialize)]
struct Hello {
    id: NodeId,
    key: String,
    challenge: [u8; 32],
}

#[derive(Serialize, Deserialize)]
struct Proof {
    signature: Vec<u8>,
    nonce: Option<String>,
}

pub(crate) enum Mode<'a> {
    Accept,
    Trusted(&'a NodeId),
    Pair(AccessLinkPayload, String),
}

type Cipher = Arc<Mutex<snow::TransportState>>;

fn seal(cipher: &Cipher, data: &[u8]) -> Result<Bytes> {
    let mut encrypted = vec![0; data.len() + 16];
    cipher.lock().unwrap().write_message(data, &mut encrypted)?;
    Ok(encrypted.into())
}

async fn receive(rx: &mut Receiver, cipher: &Cipher) -> Result<Vec<u8>> {
    let encrypted = rx.next().await.ok_or(MeshError::Offline)??;
    let mut data = vec![0; encrypted.len()];
    let len = cipher.lock().unwrap().read_message(&encrypted, &mut data)?;
    data.truncate(len);
    Ok(data)
}

pub(crate) struct Session {
    wire: Wire,
    cipher: Cipher,
}

impl Wire {
    pub async fn authenticate(
        mut self,
        identity: &NodeIdentity,
        store: Arc<PeerTrustStore>,
        mode: Mode<'_>,
    ) -> Result<(NodeId, Session)> {
        let outgoing = !matches!(mode, Mode::Accept);
        let builder = snow::Builder::new("Noise_NN_25519_ChaChaPoly_SHA256".parse()?);
        let mut handshake = if outgoing {
            builder.build_initiator()?
        } else {
            builder.build_responder()?
        };
        let hello = serde_json::to_vec(&Hello {
            id: identity.node_id().clone(),
            key: identity.public_key_hex(),
            challenge: rand::random(),
        })?;
        let mut buffer = [0; 2048];
        let mut remote = None;
        for _ in 0..2 {
            if handshake.is_my_turn() {
                let size = handshake.write_message(&hello, &mut buffer)?;
                self.tx
                    .send(Bytes::copy_from_slice(&buffer[..size]))
                    .await?;
            } else {
                let data = self.rx.next().await.ok_or(MeshError::Offline)??;
                if data.len() > buffer.len() {
                    return Err(MeshError::Auth);
                }
                let size = handshake.read_message(&data, &mut buffer)?;
                remote = Some(serde_json::from_slice::<Hello>(&buffer[..size])?);
            }
        }
        let peer = remote.ok_or(MeshError::Auth)?;
        if peer.id == *identity.node_id() || peer.id.0.is_empty() || peer.id.0.len() > 256 {
            return Err(MeshError::Auth);
        }
        let transcript = [b"hitch/mesh/v1".as_slice(), handshake.get_handshake_hash()].concat();
        let cipher = Arc::new(Mutex::new(handshake.into_transport_mode()?));
        let proof = Proof {
            signature: identity.sign(&transcript).to_vec(),
            nonce: match &mode {
                Mode::Pair(link, _) => Some(link.nonce.clone()),
                _ => None,
            },
        };
        let proof = serde_json::to_vec(&proof)?;
        if !outgoing {
            self.tx.send(seal(&cipher, &proof)?).await?;
        }
        let received: Proof = serde_json::from_slice(&receive(&mut self.rx, &cipher).await?)?;
        NodeIdentity::verify(&peer.key, &transcript, &received.signature)?;
        let registration = match mode {
            Mode::Pair(link, alias) => {
                if peer.id != link.node_id
                    || peer.key != link.public_key_hex
                    || link.expires_at_ms <= now_ms()
                {
                    return Err(MeshError::Auth);
                }
                Some((alias, vec![link.endpoint_url]))
            }
            Mode::Trusted(expected) if expected != &peer.id => return Err(MeshError::Auth),
            Mode::Accept if received.nonce.is_some() => {
                let expiry = identity
                    .tickets
                    .lock()
                    .unwrap()
                    .remove(&received.nonce.unwrap())
                    .ok_or(MeshError::Auth)?;
                if expiry <= now_ms() {
                    return Err(MeshError::Auth);
                }
                Some((peer.id.0.clone(), vec![]))
            }
            _ => None,
        };
        let id = peer.id.clone();
        let check = store.clone();
        let key = peer.key.clone();
        let pairing = registration.is_some();
        tokio::task::spawn_blocking(move || match check.get_peer(&id)? {
            Some(stored) if stored.public_key_hex == key => Ok(()),
            None if pairing => Ok(()),
            _ => Err(MeshError::Auth),
        })
        .await??;
        if outgoing {
            self.tx.send(seal(&cipher, &proof)?).await?;
            if receive(&mut self.rx, &cipher).await? != b"ready" {
                return Err(MeshError::Auth);
            }
        }
        if let Some((alias, endpoints)) = registration {
            let peer = TrustedPeer {
                peer_node_id: peer.id.clone(),
                public_key_hex: peer.key,
                alias,
                endpoints,
                peer_source: PeerSource::AccessLink,
                reconnect_launch: true,
                last_physical_ms: 0,
                last_logical: 0,
                updated_at_ms: 0,
            };
            tokio::task::spawn_blocking(move || store.trust_upsert(&peer)).await??;
        }
        if !outgoing {
            self.tx.send(seal(&cipher, b"ready")?).await?;
        }
        Ok((peer.id, Session { wire: self, cipher }))
    }
}

type Record = (u8, Vec<u8>);

#[derive(Clone)]
pub(crate) struct Channels {
    control: mpsc::Sender<Record>,
    bulk: mpsc::Sender<Record>,
}

pub(crate) struct Queues {
    control: mpsc::Receiver<Record>,
    bulk: mpsc::Receiver<Record>,
}

impl Channels {
    pub fn new() -> (Self, Queues) {
        let (control, high) = mpsc::channel(128);
        let (bulk, low) = mpsc::channel(16);
        (
            Self { control, bulk },
            Queues {
                control: high,
                bulk: low,
            },
        )
    }

    pub fn send(&self, packet: Packet) -> Result<()> {
        let record = packet.encode()?;
        let queue = if record.0 == CONTROL {
            &self.control
        } else {
            &self.bulk
        };
        queue.try_send(record).map_err(|err| match err {
            mpsc::error::TrySendError::Full(_) => MeshError::Busy,
            mpsc::error::TrySendError::Closed(_) => MeshError::Offline,
        })
    }
}

impl Session {
    pub async fn run(
        self,
        queues: Queues,
        topology: watch::Receiver<MeshFrame>,
        on_packet: impl Fn(Packet) -> Result<()>,
    ) -> Result<()> {
        let Self {
            wire: Wire { tx, rx },
            cipher,
        } = self;
        tokio::select! {
            result = write_loop(tx, &cipher, queues, topology) => result,
            result = read_loop(rx, &cipher, on_packet) => result,
        }
    }
}

// Each encrypted record starts with [lane, final]. Only one bulk message is
// in flight per direction, so control can preempt at every chunk boundary.
async fn write_loop(
    mut tx: Sender,
    cipher: &Cipher,
    mut queues: Queues,
    mut topology: watch::Receiver<MeshFrame>,
) -> Result<()> {
    let mut current = None;
    let mut offset = 0;
    topology.mark_changed();
    let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
    loop {
        let (tag, data) = tokio::select! {
            biased;
            changed = topology.changed() => {
                changed.map_err(|_| MeshError::Offline)?;
                Packet::control(topology.borrow_and_update().clone()).encode()?
            }
            _ = heartbeat.tick() => Packet::control(MeshFrame::Ping).encode()?,
            record = queues.control.recv() => record.ok_or(MeshError::Offline)?,
            _ = std::future::ready(()), if current.is_some() => current.take().unwrap(),
            record = queues.bulk.recv() => record.ok_or(MeshError::Offline)?,
        };
        let start = if tag == CONTROL { 0 } else { offset };
        let end = (start + CHUNK).min(data.len());
        let mut record = vec![tag, u8::from(end == data.len())];
        record.extend_from_slice(&data[start..end]);
        tx.send(seal(cipher, &record)?).await?;
        if tag != CONTROL {
            if end < data.len() {
                current = Some((tag, data));
                offset = end;
            } else {
                offset = 0;
            }
        }
    }
}

async fn read_loop(
    mut rx: Receiver,
    cipher: &Cipher,
    on_packet: impl Fn(Packet) -> Result<()>,
) -> Result<()> {
    let mut bulk = Vec::new();
    let mut lane = None;
    loop {
        let record = timeout(Duration::from_secs(45), receive(&mut rx, cipher)).await??;
        let ([tag, last], chunk) = record.split_first_chunk::<2>().ok_or(MeshError::Frame)?;
        if *last > 1 || chunk.is_empty() || chunk.len() > CHUNK {
            return Err(MeshError::Frame);
        }
        match *tag {
            CONTROL if *last == 1 => on_packet(Packet::decode(CONTROL, chunk)?)?,
            PTY_BINARY_FRAME_TAG | BULK => {
                if lane.get_or_insert(*tag) != tag || bulk.len() + chunk.len() > MAX_FRAME {
                    return Err(MeshError::Frame);
                }
                bulk.extend_from_slice(chunk);
                if *last == 1 {
                    on_packet(Packet::decode(*tag, &bulk)?)?;
                    bulk.clear();
                    lane = None;
                }
            }
            _ => return Err(MeshError::Frame),
        }
    }
}
