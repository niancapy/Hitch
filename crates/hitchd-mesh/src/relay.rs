//! A route is either local, direct, or names exactly one trusted relay.
//! Replies reverse the recorded path even if a shorter path has since appeared.
//! A relay terminates each encrypted hop and can see the forwarded payload.
//! Endpoints pin each other independently. Every forwarded frame has a fresh
//! signed nonce, even when a stream reuses the original RPC trace for replies.
use crate::{
    access_link::{parse_pair, validate_endpoint},
    identity::{MeshError, NodeIdentity, Result, now_ms},
    peer_store::PeerTrustStore,
    transport::{Channels, HANDSHAKE_TIMEOUT, MeshFrame, Mode, Packet, StreamDir, Wire},
};
use futures::future::BoxFuture;
use hitchd_protocol::{
    ActivePath, JsonRpcError, JsonRpcFailure, JsonRpcRequest, JsonRpcResponse, JsonRpcVersion,
    NodeId, TraceId,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    sync::{Semaphore, broadcast, oneshot, watch},
    time::timeout,
};

const MAX_HOPS: u8 = 2;
const REPLAY_WINDOW_MS: u64 = 60_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct OriginProof {
    issued_ms: i64,
    nonce: [u8; 16],
    signature: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Route {
    pub origin_node_id: NodeId,
    pub target_node_id: NodeId,
    pub trace_id: TraceId,
    pub hop_count: u8,
    pub max_hops: u8,
    pub via: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proof: Option<OriginProof>,
    #[serde(skip)]
    verified: bool,
}

impl Route {
    pub fn is_direct(&self) -> bool {
        self.via.is_none()
    }

    pub fn is_origin_verified(&self) -> bool {
        self.verified && (self.is_direct() || self.proof.is_some())
    }

    fn signing_bytes(
        &self,
        frame: &MeshFrame,
        issued_ms: i64,
        nonce: &[u8; 16],
    ) -> Result<Vec<u8>> {
        let mut digest = Sha256::new();
        digest.update(serde_json::to_vec(frame)?);
        if let MeshFrame::PtyBinary { payload, .. } = frame {
            digest.update(payload);
        }
        Ok(serde_json::to_vec(&(
            "hitch/relay/v1",
            &self.origin_node_id,
            &self.target_node_id,
            &self.via,
            &self.trace_id,
            issued_ms,
            nonce,
            hex::encode(digest.finalize()),
        ))?)
    }

    fn sign(&mut self, identity: &NodeIdentity, frame: &MeshFrame, issued_ms: i64) -> Result<()> {
        let nonce = rand::random();
        let bytes = self.signing_bytes(frame, issued_ms, &nonce)?;
        self.proof = Some(OriginProof {
            issued_ms,
            nonce,
            signature: hex::encode(identity.sign(&bytes)),
        });
        Ok(())
    }

    fn reversed(&self) -> Self {
        Self {
            origin_node_id: self.target_node_id.clone(),
            target_node_id: self.origin_node_id.clone(),
            hop_count: 0,
            proof: None,
            verified: false,
            ..self.clone()
        }
    }

    fn validate(&self, from: &NodeId, local: &NodeId) -> Result<()> {
        if self.max_hops != MAX_HOPS
            || self.hop_count > MAX_HOPS
            || self.origin_node_id == *local
            || self.origin_node_id == self.target_node_id
            || self.trace_id.0.len() != 32
        {
            return Err(MeshError::Frame);
        }
        let source = &self.origin_node_id;
        let target = &self.target_node_id;
        match (&self.via, self.hop_count) {
            (None, 1) if source == from && target == local => Ok(()),
            (Some(via), 1) if source == from && via == local && target != local => Ok(()),
            (Some(via), 2) if via == from && source != from && target == local => Ok(()),
            _ => Err(MeshError::Frame),
        }
    }
}

struct Neighbor {
    channels: Channels,
    path: ActivePath,
    cancel: tokio_util::sync::CancellationToken,
    link_epoch: u64,
    direct_peers: BTreeMap<NodeId, u64>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct LinkEpoch {
    pub via: Option<NodeId>,
    first: u64,
    second: u64,
}

type Handler = dyn Fn(Route, JsonRpcRequest) -> BoxFuture<'static, JsonRpcResponse> + Send + Sync;
type Pending = HashMap<TraceId, (Route, oneshot::Sender<Result<JsonRpcResponse>>)>;

pub struct MeshRouter {
    identity: Arc<NodeIdentity>,
    store: Arc<PeerTrustStore>,
    neighbors: Mutex<BTreeMap<NodeId, Neighbor>>,
    topology: watch::Sender<MeshFrame>,
    changes: watch::Sender<u64>,
    pending: Mutex<Pending>,
    handler: Box<Handler>,
    capacity: Arc<Semaphore>,
    streams: broadcast::Sender<(Route, MeshFrame)>,
}

impl MeshRouter {
    pub fn new<F, Fut>(
        identity: Arc<NodeIdentity>,
        store: Arc<PeerTrustStore>,
        handler: F,
    ) -> Arc<Self>
    where
        F: Fn(Route, JsonRpcRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = JsonRpcResponse> + Send + 'static,
    {
        Arc::new(Self {
            identity,
            store,
            neighbors: Mutex::default(),
            topology: watch::channel(MeshFrame::NeighborTable {
                direct_peers: vec![],
                link_epochs: vec![],
            })
            .0,
            changes: watch::channel(0).0,
            pending: Mutex::default(),
            handler: Box::new(move |route, request| Box::pin(handler(route, request))),
            capacity: Arc::new(Semaphore::new(128)),
            streams: broadcast::channel(64).0,
        })
    }

    pub fn node_id(&self) -> &NodeId {
        self.identity.node_id()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(Route, MeshFrame)> {
        self.streams.subscribe()
    }

    pub async fn pair(self: &Arc<Self>, raw: &str) -> Result<NodeId> {
        let (link, alias) = parse_pair(raw)?;
        let wire = Wire::connect(&link.endpoint_url).await?;
        self.attach(wire, Mode::Pair(link, alias), ActivePath::DirectWs)
            .await
    }

    pub async fn connect_ws(self: &Arc<Self>, endpoint: &str, expected: &NodeId) -> Result<NodeId> {
        validate_endpoint(endpoint)?;
        self.attach(
            Wire::connect(endpoint).await?,
            Mode::Trusted(expected),
            ActivePath::DirectWs,
        )
        .await
    }

    pub async fn accept_ws(self: &Arc<Self>, socket: TcpStream) -> Result<NodeId> {
        self.attach(
            Wire::accept(socket).await?,
            Mode::Accept,
            ActivePath::DirectWs,
        )
        .await
    }

    /// For the gateway's /mesh WebSocketUpgrade callback.
    pub async fn accept_upgraded_ws(
        self: &Arc<Self>,
        socket: axum::extract::ws::WebSocket,
    ) -> Result<NodeId> {
        self.attach(Wire::upgraded(socket), Mode::Accept, ActivePath::DirectWs)
            .await
    }

    /// The SSH caller pins the expected peer. The remote stdio-bridge accepts
    /// only an already trusted caller (or a valid, live pairing ticket).
    pub async fn attach_stream<S>(
        self: &Arc<Self>,
        stream: S,
        expected: Option<&NodeId>,
    ) -> Result<NodeId>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        self.attach(
            Wire::stream(stream),
            expected.map_or(Mode::Accept, Mode::Trusted),
            ActivePath::SshStdio,
        )
        .await
    }

    pub async fn attach_blind(
        self: &Arc<Self>,
        stream: crate::transport::blind::Records,
        grant: Arc<crate::transport::blind::Grant>,
        stream_id: &str,
    ) -> Result<NodeId> {
        let revoked = self.store.revocations();
        let (id, session) = timeout(
            HANDSHAKE_TIMEOUT,
            grant.authenticate(stream, &self.identity, &self.store, stream_id),
        )
        .await??;
        if !grant.live() {
            return Err(MeshError::Auth);
        }
        if self
            .active_path(&id)
            .is_some_and(|path| path != ActivePath::Via)
        {
            self.disconnect(&id).await;
            if !grant.live() {
                return Err(MeshError::Auth);
            }
        }
        self.install(id, session, revoked, ActivePath::BlindRelay)
    }

    pub async fn connect_forward(
        self: &Arc<Self>,
        local: u16,
        expected: &NodeId,
        child: &mut hitchd_acp::process_cage::ManagedChild,
    ) -> Result<NodeId> {
        let url = format!("ws://127.0.0.1:{local}/mesh");
        let revoked = self.store.revocations();
        let (id, session) = tokio::select! {
            biased;
            status = child.wait() => {
                status.map_err(|_| MeshError::Offline)?;
                return Err(MeshError::Offline);
            }
            result = async {
                let wire = Wire::connect(&url).await?;
                let auth = wire.authenticate(&self.identity, self.store.clone(), Mode::Trusted(expected));
                timeout(HANDSHAKE_TIMEOUT, auth).await?
            } => result?,
        };
        if child.try_wait().map_err(|_| MeshError::Offline)?.is_some() {
            return Err(MeshError::Offline);
        }
        self.install(id, session, revoked, ActivePath::SshForward)
    }

    pub fn active_path(&self, id: &NodeId) -> Option<ActivePath> {
        if let Some(peer) = self.neighbors.lock().unwrap().get(id) {
            return Some(peer.path);
        }
        self.link_epoch(id).ok().map(|_| ActivePath::Via)
    }

    pub async fn disconnect(&self, id: &NodeId) {
        let mut changes = self.link_changes();
        let Some(epoch) = self.neighbors.lock().unwrap().get(id).map(|peer| {
            peer.cancel.cancel();
            peer.link_epoch
        }) else {
            return;
        };
        while self
            .neighbors
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|peer| peer.link_epoch == epoch)
        {
            if changes.changed().await.is_err() {
                break;
            }
        }
    }

    async fn attach(
        self: &Arc<Self>,
        wire: Wire,
        mode: Mode<'_>,
        path: ActivePath,
    ) -> Result<NodeId> {
        let revoked = self.store.revocations();
        let (id, session) = timeout(
            HANDSHAKE_TIMEOUT,
            wire.authenticate(&self.identity, self.store.clone(), mode),
        )
        .await??;
        self.install(id, session, revoked, path)
    }

    fn install(
        self: &Arc<Self>,
        id: NodeId,
        session: crate::transport::Session,
        mut revoked: broadcast::Receiver<NodeId>,
        path: ActivePath,
    ) -> Result<NodeId> {
        let cancel = tokio_util::sync::CancellationToken::new();
        let (channels, queues) = Channels::new();
        {
            let mut neighbors = self.neighbors.lock().unwrap();
            if neighbors.contains_key(&id) {
                return Err(MeshError::Busy);
            }
            neighbors.insert(
                id.clone(),
                Neighbor {
                    channels,
                    cancel: cancel.clone(),
                    path,
                    link_epoch: *self.changes.borrow() + 1,
                    direct_peers: BTreeMap::new(),
                },
            );
            self.publish_links(&neighbors);
        }
        let router = Arc::downgrade(self);
        let topology = self.topology.subscribe();
        let peer = id.clone();
        tokio::spawn(async move {
            let run = session.run(queues, topology, |packet| {
                match router
                    .upgrade()
                    .ok_or(MeshError::Offline)?
                    .incoming(&peer, packet)
                {
                    // A bad origin must not disconnect unrelated users of this relay.
                    Err(MeshError::Auth) => Ok(()),
                    result => result,
                }
            });
            tokio::pin!(run);
            let result = loop {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break Ok(()),
                    removed = revoked.recv() => match removed {
                        Ok(id) if id != peer => continue,
                        _ => break Err(MeshError::Auth),
                    },
                    result = &mut run => break result,
                }
            };
            if let Some(router) = router.upgrade() {
                let mut neighbors = router.neighbors.lock().unwrap();
                neighbors.remove(&peer);
                router.publish_links(&neighbors);
                router.pending.lock().unwrap().retain(|_, (route, _)| {
                    route.via.as_ref().unwrap_or(&route.target_node_id) != &peer
                });
            }
            result
        });
        Ok(id)
    }

    fn publish_links(&self, neighbors: &BTreeMap<NodeId, Neighbor>) {
        self.topology.send_replace(MeshFrame::NeighborTable {
            direct_peers: neighbors.keys().cloned().collect(),
            link_epochs: neighbors.values().map(|peer| peer.link_epoch).collect(),
        });
        self.changes.send_modify(|epoch| *epoch += 1);
    }

    pub fn link_changes(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    pub fn link_epoch(&self, target: &NodeId) -> Result<LinkEpoch> {
        let neighbors = self.neighbors.lock().unwrap();
        if let Some(peer) = neighbors.get(target) {
            return Ok(LinkEpoch {
                via: None,
                first: peer.link_epoch,
                second: 0,
            });
        }
        if self.store.requires_blind(target)? {
            return Err(MeshError::Offline);
        }
        for (via, peer) in neighbors.iter() {
            if let Some(second) = peer.direct_peers.get(target) {
                return Ok(LinkEpoch {
                    via: Some(via.clone()),
                    first: peer.link_epoch,
                    second: *second,
                });
            }
        }
        Err(MeshError::Offline)
    }

    pub fn route_to(&self, target: &NodeId) -> Result<Route> {
        let via = if target == self.node_id() {
            None
        } else {
            self.link_epoch(target)?.via
        };
        Ok(Route {
            origin_node_id: self.node_id().clone(),
            target_node_id: target.clone(),
            trace_id: TraceId(hex::encode(rand::random::<[u8; 16]>())),
            verified: via.is_none(),
            via,
            hop_count: 0,
            max_hops: MAX_HOPS,
            proof: None,
        })
    }

    fn send(&self, mut route: Route, frame: MeshFrame) -> Result<()> {
        if route.via.is_some() && route.hop_count == 0 {
            if self.store.requires_blind(&route.target_node_id)? {
                return Err(MeshError::Offline);
            }
            route.sign(&self.identity, &frame, now_ms())?;
        }
        let next = match (&route.via, route.hop_count) {
            (Some(via), 0) => via,
            (None, 0) | (Some(_), 1) => &route.target_node_id,
            _ => return Err(MeshError::Frame),
        };
        if next == self.node_id() || next == &route.origin_node_id {
            return Err(MeshError::Frame);
        }
        route.hop_count += 1;
        let channels = self
            .neighbors
            .lock()
            .unwrap()
            .get(next)
            .ok_or(MeshError::Offline)?
            .channels
            .clone();
        channels.send(Packet {
            route: Some(route),
            frame,
        })
    }

    pub async fn route_rpc(
        &self,
        target: &NodeId,
        request: JsonRpcRequest,
    ) -> Result<JsonRpcResponse> {
        self.route_rpc_with_timeout(target, request, Duration::from_secs(30))
            .await
    }

    pub async fn route_rpc_with_timeout(
        &self,
        target: &NodeId,
        request: JsonRpcRequest,
        limit: Duration,
    ) -> Result<JsonRpcResponse> {
        let route = self.route_to(target)?;
        if target == self.node_id() {
            return Ok((self.handler)(route, request).await);
        }
        let (tx, rx) = oneshot::channel();
        let trace = route.trace_id.clone();
        self.pending
            .lock()
            .unwrap()
            .insert(trace.clone(), (route.clone(), tx));
        // Cancellation and timeouts release the same slot as normal replies.
        struct Guard<'a>(&'a Mutex<Pending>, TraceId);
        impl Drop for Guard<'_> {
            fn drop(&mut self) {
                self.0.lock().unwrap().remove(&self.1);
            }
        }
        let _guard = Guard(&self.pending, trace);
        let id = request.id.clone();
        self.send(route, MeshFrame::RpcRequest(Box::new(request)))?;
        let response = timeout(limit, rx)
            .await?
            .map_err(|_| MeshError::Offline)??;
        let response_id = match &response {
            JsonRpcResponse::Success(success) => &success.id,
            JsonRpcResponse::Failure(failure) => &failure.id,
        };
        if response_id != &id {
            return Err(MeshError::Frame);
        }
        Ok(response)
    }

    pub fn route_binary_stream(&self, target: &NodeId, frame: MeshFrame) -> Result<()> {
        self.stream(self.route_to(target)?, frame)
    }

    pub fn reply_stream(&self, received: &Route, frame: MeshFrame) -> Result<()> {
        if &received.target_node_id != self.node_id() {
            return Err(MeshError::Frame);
        }
        self.stream(received.reversed(), frame)
    }

    fn stream(&self, route: Route, frame: MeshFrame) -> Result<()> {
        if !matches!(frame, MeshFrame::Event(_) | MeshFrame::PtyBinary { .. }) {
            return Err(MeshError::Frame);
        }
        if !route.is_direct()
            && matches!(frame, MeshFrame::PtyBinary { .. })
            && frame.view_id().is_none()
        {
            return Err(MeshError::Frame);
        }
        if &route.target_node_id == self.node_id() {
            self.streams
                .send((route, frame))
                .map_err(|_| MeshError::Offline)?;
            Ok(())
        } else {
            self.send(route, frame)
        }
    }

    fn verify_origin(&self, route: &Route, frame: &MeshFrame, now: i64) -> Result<()> {
        let proof = route.proof.as_ref().ok_or(MeshError::Auth)?;
        if now.abs_diff(proof.issued_ms) > REPLAY_WINDOW_MS || proof.signature.len() != 128 {
            return Err(MeshError::Auth);
        }
        let bytes = route.signing_bytes(frame, proof.issued_ms, &proof.nonce)?;
        let signature = hex::decode(&proof.signature).map_err(|_| MeshError::Auth)?;
        self.store
            .verify_peer_signature(&route.origin_node_id, &bytes, &signature)?;
        self.store.record_relay(
            &route.origin_node_id,
            &proof.nonce,
            now,
            proof.issued_ms.saturating_add_unsigned(REPLAY_WINDOW_MS),
        )
    }

    fn incoming(self: &Arc<Self>, from: &NodeId, packet: Packet) -> Result<()> {
        let Some(mut route) = packet.route else {
            let mut neighbors = self.neighbors.lock().unwrap();
            let peer = neighbors.get_mut(from).ok_or(MeshError::Offline)?;
            return match packet.frame {
                MeshFrame::NeighborTable {
                    direct_peers,
                    link_epochs,
                } => {
                    if !link_epochs.is_empty() && link_epochs.len() != direct_peers.len() {
                        return Err(MeshError::Frame);
                    }
                    peer.direct_peers = direct_peers
                        .into_iter()
                        .zip(link_epochs.into_iter().chain(std::iter::repeat(0)))
                        .collect();
                    self.changes.send_modify(|epoch| *epoch += 1);
                    Ok(())
                }
                MeshFrame::Ping => peer.channels.send(Packet::control(MeshFrame::Pong)),
                MeshFrame::Pong => Ok(()),
                _ => Err(MeshError::Frame),
            };
        };
        route.validate(from, self.node_id())?;
        if route.via.is_some()
            && &route.target_node_id == self.node_id()
            && self.store.requires_blind(&route.origin_node_id)?
        {
            return Err(MeshError::Auth);
        }
        if &route.target_node_id != self.node_id() {
            // A stale advertisement or full downstream queue must not tear
            // down the upstream connection and all its unrelated RPCs.
            let mut failure = route.reversed();
            failure.origin_node_id = self.node_id().clone();
            failure.via = None;
            let target_node_id = route.target_node_id.clone();
            let stream = match &packet.frame {
                MeshFrame::PtyBinary {
                    pty_id, stream_dir, ..
                } => Some((
                    pty_id.clone(),
                    packet.frame.view_id().ok_or(MeshError::Frame)?,
                    *stream_dir,
                )),
                MeshFrame::Event(event) => packet
                    .frame
                    .view_id()
                    .zip(event["pty_id"].as_str())
                    .map(|(view, id)| {
                        (
                            hitchd_protocol::PtySessionId(id.into()),
                            view,
                            StreamDir::Output,
                        )
                    }),
                _ => None,
            };
            return match self.send(route, packet.frame) {
                Err(error @ (MeshError::Busy | MeshError::Offline)) => {
                    let busy = matches!(error, MeshError::Busy);
                    let frame = match stream {
                        Some((pty_id, view_id, stream_dir)) => MeshFrame::PtyRouteFailed {
                            target_node_id,
                            busy,
                            pty_id,
                            view_id,
                            stream_dir,
                        },
                        None => MeshFrame::RouteFailed {
                            target_node_id,
                            busy,
                        },
                    };
                    self.send(failure, frame)
                }
                result => result,
            };
        }
        if !route.is_direct() {
            self.verify_origin(&route, &packet.frame, now_ms())?;
        }
        route.verified = true;
        match packet.frame {
            MeshFrame::RpcRequest(request) => {
                let reply = route.reversed();
                let Ok(permit) = self.capacity.clone().try_acquire_owned() else {
                    return self.send(
                        reply,
                        MeshFrame::RpcResponse(JsonRpcResponse::Failure(JsonRpcFailure {
                            jsonrpc: JsonRpcVersion::V2,
                            id: request.id,
                            error: JsonRpcError {
                                code: -32000,
                                message: "mesh busy".into(),
                                data: None,
                            },
                        })),
                    );
                };
                let work = (self.handler)(route, *request);
                let router = Arc::downgrade(self);
                tokio::spawn(async move {
                    let _permit = permit;
                    let response = work.await;
                    router
                        .upgrade()
                        .ok_or(MeshError::Offline)?
                        .send(reply, MeshFrame::RpcResponse(response))
                });
                Ok(())
            }
            MeshFrame::RouteFailed {
                ref target_node_id,
                busy,
            } if route.via.is_none() => {
                let mut pending = self.pending.lock().unwrap();
                if let Some((original, _)) = pending.get(&route.trace_id) {
                    if original.via.as_ref() != Some(from)
                        || &original.target_node_id != target_node_id
                    {
                        return Err(MeshError::Frame);
                    }
                    let (_, sender) = pending.remove(&route.trace_id).unwrap();
                    let _ = sender.send(Err(if busy {
                        MeshError::Busy
                    } else {
                        MeshError::Offline
                    }));
                } else {
                    let _ = self.streams.send((route, packet.frame));
                }
                Ok(())
            }
            MeshFrame::RpcResponse(response) => {
                let mut pending = self.pending.lock().unwrap();
                if let Some((original, _)) = pending.get(&route.trace_id) {
                    if original.target_node_id != route.origin_node_id || original.via != route.via
                    {
                        return Err(MeshError::Frame);
                    }
                    let (_, sender) = pending.remove(&route.trace_id).unwrap();
                    // A caller may cancel between lookup and delivery.
                    let _ = sender.send(Ok(response));
                }
                Ok(())
            }
            MeshFrame::PtyRouteFailed { .. } if !route.is_direct() => Err(MeshError::Frame),
            MeshFrame::PtyBinary { .. }
            | MeshFrame::Event(_)
            | MeshFrame::PtyRouteFailed { .. } => {
                // The last subscriber can detach while a frame is in flight.
                let _ = self.streams.send((route, packet.frame));
                Ok(())
            }
            _ => Err(MeshError::Frame),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hitchd_acp::config::HitchHomePaths;
    use hitchd_protocol::{JsonRpcId, NodeTarget, RpcCall};
    use hitchd_storage::{SecretRedactor, Storage};

    #[tokio::test]
    async fn neighbor_cannot_impersonate_relay_origin() {
        let dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(dir.path());
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let store = Arc::new(PeerTrustStore::open(&home, Arc::new(storage)).unwrap());
        let identity = Arc::new(NodeIdentity::load_or_generate(&home).unwrap());
        let router = MeshRouter::new(identity, store.clone(), |_, _| async {
            panic!("forged RPC dispatched")
        });
        let neighbor = NodeId("B".into());
        let mut route = router.route_to(router.node_id()).unwrap();
        route.origin_node_id = NodeId("A".into());
        route.via = Some(neighbor.clone());
        route.hop_count = 2;
        assert!(!route.is_origin_verified());
        let frame = MeshFrame::RpcRequest(Box::new(JsonRpcRequest {
            jsonrpc: JsonRpcVersion::V2,
            id: JsonRpcId::Integer(17),
            call: RpcCall::NodeSettingsGet(NodeTarget {
                target_node_id: router.node_id().clone(),
            }),
        }));
        let result = router.incoming(
            &neighbor,
            Packet {
                route: Some(route.clone()),
                frame: frame.clone(),
            },
        );
        assert!(matches!(result, Err(MeshError::Auth)));
        let origin_dir = tempfile::tempdir().unwrap();
        let origin =
            NodeIdentity::load_or_generate(&HitchHomePaths::new(origin_dir.path())).unwrap();
        route.sign(&origin, &frame, 100_000).unwrap();
        assert!(matches!(
            router.verify_origin(&route, &frame, 100_000),
            Err(MeshError::Auth)
        ));
        crate::ssh_bootstrap::RemotePeer {
            node_id: route.origin_node_id.clone(),
            public_key_hex: origin.public_key_hex(),
            endpoints: vec![],
        }
        .trust(&store, "origin", false)
        .unwrap();
        let mut forged = route.clone();
        forged.sign(&router.identity, &frame, 100_000).unwrap();
        assert!(matches!(
            router.verify_origin(&forged, &frame, 100_000),
            Err(MeshError::Auth)
        ));
        assert!(matches!(
            router.verify_origin(&route, &frame, 160_001),
            Err(MeshError::Auth)
        ));
        let mut tampered = frame.clone();
        if let MeshFrame::RpcRequest(request) = &mut tampered {
            request.id = JsonRpcId::Integer(18);
        }
        assert!(matches!(
            router.verify_origin(&route, &tampered, 100_000),
            Err(MeshError::Auth)
        ));
        router.verify_origin(&route, &frame, 100_000).unwrap();
        assert!(matches!(
            router.verify_origin(&route, &frame, 100_000),
            Err(MeshError::Auth)
        ));
    }

    #[test]
    fn signed_relay_replay_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(dir.path());
        let restart = || {
            let storage = Arc::new(Storage::open(dir.path(), SecretRedactor::default()).unwrap());
            let store = Arc::new(PeerTrustStore::open(&home, storage).unwrap());
            let identity = Arc::new(NodeIdentity::load_or_generate(&home).unwrap());
            MeshRouter::new(identity, store, |_, _| async { unreachable!() })
        };
        let router = restart();
        let origin_dir = tempfile::tempdir().unwrap();
        let origin =
            NodeIdentity::load_or_generate(&HitchHomePaths::new(origin_dir.path())).unwrap();
        crate::ssh_bootstrap::RemotePeer {
            node_id: origin.node_id().clone(),
            public_key_hex: origin.public_key_hex(),
            endpoints: vec![],
        }
        .trust(&router.store, "A", false)
        .unwrap();
        let relay = NodeId("B".into());
        let mut route = router.route_to(router.node_id()).unwrap();
        route.origin_node_id = origin.node_id().clone();
        route.via = Some(relay.clone());
        route.hop_count = 2;
        let frame = MeshFrame::Event(serde_json::json!({"event":"test"}));
        route.sign(&origin, &frame, now_ms()).unwrap();
        let deliver = |r: &Arc<MeshRouter>| {
            r.incoming(
                &relay,
                Packet {
                    route: Some(route.clone()),
                    frame: frame.clone(),
                },
            )
        };
        let mut events = router.subscribe();
        deliver(&router).unwrap();
        assert!(events.try_recv().is_ok());
        drop(router);
        assert!(matches!(deliver(&restart()), Err(MeshError::Auth)));
    }

    #[test]
    fn rejects_forged_hops_and_return_to_origin() {
        let a = NodeId("A".into());
        let b = NodeId("B".into());
        let c = NodeId("C".into());
        let mut route = Route {
            origin_node_id: a.clone(),
            target_node_id: c.clone(),
            via: Some(b.clone()),
            trace_id: TraceId("0".repeat(32)),
            hop_count: 1,
            max_hops: 2,
            proof: None,
            verified: false,
        };
        assert!(route.validate(&a, &b).is_ok());
        assert!(route.validate(&c, &b).is_err());
        route.hop_count = 2;
        assert!(route.validate(&b, &c).is_ok());
        assert!(route.validate(&a, &c).is_err());
        route.hop_count = 3;
        assert!(route.validate(&b, &c).is_err());
        route.max_hops = 3;
        assert!(route.validate(&b, &c).is_err());
        route.max_hops = 2;
        route.hop_count = 2;
        route.target_node_id = a.clone();
        assert!(route.validate(&b, &a).is_err());
    }
}
