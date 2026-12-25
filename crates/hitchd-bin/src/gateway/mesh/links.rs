//! Each authenticated connection owns a new epoch. Dropping its sender wakes
//! both ends of every local forwarding task, including paths through that peer.
//! Oplog pages use internal mesh events and never enter the browser RPC surface.
use super::*;
use hitchd_mesh::{
    oplog::{MeshOpRecord, VersionVector},
    relay::LinkEpoch,
    transport::MeshFrame,
};
use serde::{Deserialize, Serialize};
use tokio::{
    sync::watch,
    time::{interval, sleep},
};

#[derive(Default)]
pub(super) struct Links {
    next_epoch: u64,
    active: HashMap<NodeId, Link>,
}

struct Link {
    path: LinkEpoch,
    epoch: u64,
    lifetime: watch::Sender<()>,
}

impl Links {
    fn insert(&mut self, peer: NodeId, path: LinkEpoch) -> &Link {
        self.next_epoch += 1;
        let link = Link {
            path,
            epoch: self.next_epoch,
            lifetime: watch::channel(()).0,
        };
        self.active.entry(peer).insert_entry(link).into_mut()
    }
}

#[derive(Serialize, Deserialize)]
enum Sync {
    #[serde(rename = "mesh.oplog_sync")]
    Request(VersionVector),
    #[serde(rename = "mesh.oplog_page")]
    Page(Vec<MeshOpRecord>),
}

const PAGE_SIZE: usize = 64;

impl Mesh {
    pub(in crate::gateway) fn subscribe_shutdown(&self) -> watch::Receiver<()> {
        self.shutdown.subscribe()
    }

    pub(in crate::gateway) fn broadcast_oplog_ops(&self, ops: Vec<MeshOpRecord>) {
        if ops.is_empty() {
            return;
        }
        let Ok(payload) = encode(Sync::Page(ops)) else {
            return;
        };
        let peers: Vec<NodeId> = self
            .links
            .lock()
            .unwrap()
            .active
            .iter()
            .filter(|(_, link)| link.path.via.is_none())
            .map(|(peer, _)| peer.clone())
            .collect();
        for peer in peers {
            let _ = self
                .router
                .route_binary_stream(&peer, MeshFrame::Event(payload.clone()));
        }
    }

    pub(in crate::gateway) fn link(&self, peer: &NodeId) -> RpcResult<(u64, watch::Receiver<()>)> {
        let mut links = self.links.lock().unwrap();
        let path = self.router.link_epoch(peer).map_err(mesh_error)?;
        let link = match links.active.get(peer) {
            Some(link) if link.path == path => link,
            _ => links.insert(peer.clone(), path),
        };
        Ok((link.epoch, link.lifetime.subscribe()))
    }

    pub(super) fn connected(&self, peer: NodeId) {
        if self.link(&peer).is_err() {
            return;
        }
        if let Some(state) = self.owner.get().unwrap().upgrade() {
            if state.oplog_sync(&peer, None).is_err() {
                eprintln!("Initial mesh oplog exchange failed");
            }
        }
    }

    pub(super) fn start_links(&self, state: &GatewayState) -> std::io::Result<()> {
        let mut frames = self.router.subscribe();
        let mut changes = self.router.link_changes();
        let peers = self.peers.list_peers().map_err(std::io::Error::other)?;
        let targets = SshConfigScanner::open(&state.data_dir(), &state.hub.storage)
            .and_then(|scanner| scanner.list_ssh_targets())
            .map_err(std::io::Error::other)?;
        let ssh_nodes: std::collections::HashSet<_> = targets
            .into_iter()
            .filter(|t| t.reconnect_on_launch)
            .filter_map(|t| t.bound_node_id)
            .collect();
        for peer in peers {
            let ws = peer.endpoints.iter().any(|url| url.starts_with("ws://"));
            if (ws && peer.reconnect_launch) || (!ws && ssh_nodes.contains(&peer.peer_node_id)) {
                self.reconnect(peer.peer_node_id);
            }
        }
        let owner = self.owner.get().unwrap().clone();
        let mut shutdown = self.shutdown.subscribe();
        tokio::spawn(async move {
            let mut sync = interval(Duration::from_secs(15));
            loop {
                tokio::select! {
                    _ = shutdown.changed() => break,
                    changed = changes.changed() => {
                        if changed.is_err() { break; }
                        let Some(state) = owner.upgrade() else { break };
                        let mesh = &state.mesh;
                        mesh.links.lock().unwrap().active.retain(|id, link| {
                            mesh.router.link_epoch(id).is_ok_and(|path| path == link.path)
                        });
                    }
                    _ = sync.tick() => {
                        let Some(state) = owner.upgrade() else { break };
                        for (peer, link) in &state.mesh.links.lock().unwrap().active {
                            if link.path.via.is_none() && state.oplog_sync(peer, None).is_err() {
                                eprintln!("Mesh oplog exchange failed");
                            }
                        }
                    }
                    frame = frames.recv() => {
                        let (route, value) = match frame {
                            Ok((route, MeshFrame::Event(value))) => (route, value),
                            Ok(_) => continue,
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => break,
                        };
                        if value.get("worker").is_some() {
                            let Some(state) = owner.upgrade() else { break };
                            state.receive_worker(route, value);
                            continue;
                        }
                        if value.get("board_verify").is_some() {
                            let Some(state) = owner.upgrade() else { break };
                            state.receive_board_verify(route, value);
                            continue;
                        }
                        if value.get("bot_dispatch").is_some() {
                            let Some(state) = owner.upgrade() else { break };
                            state.receive_bot_dispatch(route, value);
                            continue;
                        }
                        if route.hop_count != 1 || route.via.is_some() { continue; }
                        let Ok(message) = serde_json::from_value::<Sync>(value) else { continue };
                        let Some(state) = owner.upgrade() else { break };
                        if state.oplog_sync(&route.origin_node_id, Some(message)).is_err() {
                            eprintln!("Mesh oplog page rejected");
                        }
                    }
                }
            }
        });
        Ok(())
    }

    fn reconnect(&self, peer: NodeId) {
        let owner = self.owner.get().unwrap().clone();
        let mut shutdown = self.shutdown.subscribe();
        tokio::spawn(async move {
            let attempts = async {
                let mut delay = Duration::from_millis(250);
                loop {
                    let Some(state) = owner.upgrade() else { return };
                    let mesh = &state.mesh;
                    let pin = match mesh.peers.get_peer(&peer) {
                        Ok(Some(p)) => p,
                        Ok(None) => return,
                        Err(_) => {
                            eprintln!("Cannot read reconnect settings");
                            return;
                        }
                    };
                    let router = mesh.router.clone();
                    if router.route_to(&peer).is_ok_and(|r| r.via.is_none()) {
                        return;
                    }
                    let ws: Vec<_> = pin
                        .endpoints
                        .into_iter()
                        .filter(|url| url.starts_with("ws://"))
                        .collect();
                    if ws.is_empty() {
                        let targets = SshConfigScanner::open(&state.data_dir(), &state.hub.storage)
                            .and_then(|scanner| scanner.list_ssh_targets());
                        let targets = match targets {
                            Ok(targets) => targets,
                            Err(_) => {
                                eprintln!("Cannot read SSH reconnect settings");
                                return;
                            }
                        };
                        let Some(target) = targets.iter().find(|t| {
                            t.reconnect_on_launch && t.bound_node_id.as_ref() == Some(&peer)
                        }) else {
                            return;
                        };
                        if state.connect_ssh(target, &peer).await.is_ok() {
                            return;
                        }
                    } else if !pin.reconnect_launch {
                        return;
                    }
                    drop(state);
                    for endpoint in ws {
                        if router.connect_ws(&endpoint, &peer).await.is_ok() {
                            if let Some(state) = owner.upgrade() {
                                state.mesh.connected(peer);
                            }
                            return;
                        }
                    }
                    drop(router);
                    sleep(delay).await;
                    delay = (delay * 2).min(Duration::from_secs(30));
                }
            };
            tokio::select! {
                _ = shutdown.changed() => {},
                _ = attempts => {},
            }
        });
    }
}

impl GatewayState {
    fn oplog_sync(&self, peer: &NodeId, message: Option<Sync>) -> RpcResult<()> {
        if self
            .mesh
            .router
            .route_to(peer)
            .map_err(mesh_error)?
            .via
            .is_some()
        {
            return Err(error(403, "Oplog sync requires a direct peer"));
        }
        let mut store = MeshOplogStore::open(
            &self.data_dir(),
            &self.hub.storage,
            self.mesh.identity.node_id().clone(),
            self.redactor.clone(),
        )
        .map_err(internal)?;
        let response = match message {
            Some(Sync::Request(vector)) => {
                let ops = store
                    .export_ops_since(&vector, PAGE_SIZE)
                    .map_err(internal)?;
                if ops.is_empty() {
                    return Ok(());
                }
                Sync::Page(ops)
            }
            page => {
                if let Some(Sync::Page(ops)) = page {
                    if ops.len() > PAGE_SIZE {
                        return Err(invalid());
                    }
                    let report = store.apply_remote_ops(&ops).map_err(internal)?;
                    if ops.len() < PAGE_SIZE || report.duplicates == ops.len() {
                        return Ok(());
                    }
                }
                Sync::Request(store.version_vector().map_err(internal)?)
            }
        };
        self.mesh
            .router
            .route_binary_stream(peer, MeshFrame::Event(encode(response)?))
            .map_err(mesh_error)
    }
}
