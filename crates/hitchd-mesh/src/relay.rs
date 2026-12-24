//! A route is either local, direct, or names exactly one trusted relay.
//! Replies reverse the recorded path even if a shorter path has since appeared.
//! A relay terminates each encrypted hop and can see the forwarded payload.
use crate::{
    access_link::{parse_pair, validate_endpoint},
    identity::{MeshError, NodeIdentity, Result},
    peer_store::PeerTrustStore,
    transport::{Channels, HANDSHAKE_TIMEOUT, MeshFrame, Mode, Packet, Wire},
};
use futures::future::BoxFuture;
use hitchd_protocol::{
    JsonRpcError, JsonRpcFailure, JsonRpcRequest, JsonRpcResponse, JsonRpcVersion, NodeId, TraceId,
};
use serde::{Deserialize, Serialize};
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

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Route {
    pub origin_node_id: NodeId,
    pub target_node_id: NodeId,
    pub trace_id: TraceId,
    pub hop_count: u8,
    pub max_hops: u8,
    pub via: Option<NodeId>,
}

impl Route {
    fn reversed(&self) -> Self {
        Self {
            origin_node_id: self.target_node_id.clone(),
            target_node_id: self.origin_node_id.clone(),
            hop_count: 0,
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
    direct_peers: Vec<NodeId>,
}

type Handler = dyn Fn(Route, JsonRpcRequest) -> BoxFuture<'static, JsonRpcResponse> + Send + Sync;
type Pending = HashMap<TraceId, (Route, oneshot::Sender<Result<JsonRpcResponse>>)>;

pub struct MeshRouter {
    identity: Arc<NodeIdentity>,
    store: Arc<PeerTrustStore>,
    neighbors: Mutex<BTreeMap<NodeId, Neighbor>>,
    topology: watch::Sender<Vec<NodeId>>,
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
            topology: watch::channel(Vec::new()).0,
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
        self.attach(wire, Mode::Pair(link, alias)).await
    }

    pub async fn connect_ws(self: &Arc<Self>, endpoint: &str, expected: &NodeId) -> Result<NodeId> {
        validate_endpoint(endpoint)?;
        self.attach(Wire::connect(endpoint).await?, Mode::Trusted(expected))
            .await
    }

    pub async fn accept_ws(self: &Arc<Self>, socket: TcpStream) -> Result<NodeId> {
        self.attach(Wire::accept(socket).await?, Mode::Accept).await
    }

    /// For the gateway's /mesh WebSocketUpgrade callback.
    pub async fn accept_upgraded_ws(
        self: &Arc<Self>,
        socket: axum::extract::ws::WebSocket,
    ) -> Result<NodeId> {
        self.attach(Wire::upgraded(socket), Mode::Accept).await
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
        )
        .await
    }

    async fn attach(self: &Arc<Self>, wire: Wire, mode: Mode<'_>) -> Result<NodeId> {
        let mut revoked = self.store.revocations();
        let (id, session) = timeout(
            HANDSHAKE_TIMEOUT,
            wire.authenticate(&self.identity, self.store.clone(), mode),
        )
        .await??;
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
                    direct_peers: vec![],
                },
            );
            self.topology
                .send_replace(neighbors.keys().cloned().collect());
        }
        let router = Arc::downgrade(self);
        let topology = self.topology.subscribe();
        let peer = id.clone();
        tokio::spawn(async move {
            let run = session.run(queues, topology, |packet| {
                router
                    .upgrade()
                    .ok_or(MeshError::Offline)?
                    .incoming(&peer, packet)
            });
            tokio::pin!(run);
            let result = loop {
                tokio::select! {
                    biased;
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
                router
                    .topology
                    .send_replace(neighbors.keys().cloned().collect());
                router.pending.lock().unwrap().retain(|_, (route, _)| {
                    route.via.as_ref().unwrap_or(&route.target_node_id) != &peer
                });
            }
            result
        });
        Ok(id)
    }

    pub fn route_to(&self, target: &NodeId) -> Result<Route> {
        let neighbors = self.neighbors.lock().unwrap();
        let via = if target == self.node_id() || neighbors.contains_key(target) {
            None
        } else {
            let (id, _) = neighbors
                .iter()
                .find(|(_, peer)| peer.direct_peers.contains(target))
                .ok_or(MeshError::Offline)?;
            Some(id.clone())
        };
        Ok(Route {
            origin_node_id: self.node_id().clone(),
            target_node_id: target.clone(),
            trace_id: TraceId(hex::encode(rand::random::<[u8; 16]>())),
            via,
            hop_count: 0,
            max_hops: MAX_HOPS,
        })
    }

    fn send(&self, mut route: Route, frame: MeshFrame) -> Result<()> {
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
        let response = timeout(Duration::from_secs(30), rx)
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
        if &route.target_node_id == self.node_id() {
            self.streams
                .send((route, frame))
                .map_err(|_| MeshError::Offline)?;
            Ok(())
        } else {
            self.send(route, frame)
        }
    }

    fn incoming(self: &Arc<Self>, from: &NodeId, packet: Packet) -> Result<()> {
        let Some(route) = packet.route else {
            let mut neighbors = self.neighbors.lock().unwrap();
            let peer = neighbors.get_mut(from).ok_or(MeshError::Offline)?;
            return match packet.frame {
                MeshFrame::NeighborTable { direct_peers } => {
                    peer.direct_peers = direct_peers;
                    Ok(())
                }
                MeshFrame::Ping => peer.channels.send(Packet::control(MeshFrame::Pong)),
                MeshFrame::Pong => Ok(()),
                _ => Err(MeshError::Frame),
            };
        };
        route.validate(from, self.node_id())?;
        if &route.target_node_id != self.node_id() {
            // A stale advertisement or full downstream queue must not tear
            // down the upstream connection and all its unrelated RPCs.
            let mut failure = route.reversed();
            failure.origin_node_id = self.node_id().clone();
            failure.via = None;
            let target_node_id = route.target_node_id.clone();
            return match self.send(route, packet.frame) {
                Err(error @ (MeshError::Busy | MeshError::Offline)) => self.send(
                    failure,
                    MeshFrame::RouteFailed {
                        target_node_id,
                        busy: matches!(error, MeshError::Busy),
                    },
                ),
                result => result,
            };
        }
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
            MeshFrame::PtyBinary { .. } | MeshFrame::Event(_) => {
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
