//! Each authenticated connection owns a new epoch. Dropping its sender wakes
//! both ends of every local forwarding task, including paths through that peer.
//! Oplog pages use internal mesh events and never enter the browser RPC surface.
use super::*;
use hitchd_mesh::{
    oplog::{MeshOpRecord, VersionVector},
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
    via: Option<NodeId>,
    epoch: u64,
    lifetime: watch::Sender<()>,
}

impl Links {
    fn insert(&mut self, peer: NodeId, via: Option<NodeId>) -> &Link {
        self.next_epoch += 1;
        let link = Link {
            via,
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
    pub(in crate::gateway) fn link(&self, peer: &NodeId) -> RpcResult<(u64, watch::Receiver<()>)> {
        let mut links = self.links.lock().unwrap();
        let via = self.router.route_to(peer).map_err(mesh_error)?.via;
        let link = match links.active.get(peer) {
            Some(link) if link.via == via => link,
            _ => links.insert(peer.clone(), via),
        };
        Ok((link.epoch, link.lifetime.subscribe()))
    }

    pub(super) fn connected(&self, peer: NodeId) {
        let mut links = self.links.lock().unwrap();
        links
            .active
            .retain(|_, link| link.via.as_ref() != Some(&peer));
        links.insert(peer.clone(), None);
        drop(links);
        if let Some(state) = self.owner.get().unwrap().upgrade() {
            if state.oplog_sync(&peer, None).is_err() {
                eprintln!("Initial mesh oplog exchange failed");
            }
        }
    }

    pub(super) fn start_links(&self) -> std::io::Result<()> {
        let mut frames = self.router.subscribe();
        let peers = self.peers.list_peers().map_err(std::io::Error::other)?;
        for peer in peers {
            if peer.reconnect_launch && peer.endpoints.iter().any(|url| url.starts_with("ws://")) {
                self.reconnect(peer.peer_node_id);
            }
        }
        let owner = self.owner.get().unwrap().clone();
        let mut shutdown = self.shutdown.subscribe();
        tokio::spawn(async move {
            // This router exposes route snapshots, but no disconnect callback.
            let mut check = interval(Duration::from_millis(50));
            let mut sync = interval(Duration::from_secs(15));
            loop {
                tokio::select! {
                    _ = shutdown.changed() => break,
                    _ = check.tick() => {
                        let Some(state) = owner.upgrade() else { break };
                        let mesh = &state.mesh;
                        mesh.links.lock().unwrap().active.retain(|id, link| {
                            mesh.router.route_to(id).is_ok_and(|route| route.via == link.via)
                        });
                    }
                    _ = sync.tick() => {
                        let Some(state) = owner.upgrade() else { break };
                        for (peer, link) in &state.mesh.links.lock().unwrap().active {
                            if link.via.is_none() && state.oplog_sync(peer, None).is_err() {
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
                    let endpoints = match mesh.peers.get_peer(&peer) {
                        Ok(Some(p)) if p.reconnect_launch => p.endpoints,
                        Ok(_) => return,
                        Err(_) => {
                            eprintln!("Cannot read reconnect settings");
                            return;
                        }
                    };
                    let router = mesh.router.clone();
                    drop(state);
                    for endpoint in endpoints.iter().filter(|url| url.starts_with("ws://")) {
                        if router.route_to(&peer).is_ok_and(|r| r.via.is_none()) {
                            return;
                        }
                        if router.connect_ws(endpoint, &peer).await.is_ok() {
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
