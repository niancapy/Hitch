//! The client listener also provides a loopback bridge for SSH. Both /mesh
//! routes hand the untouched socket to the same authenticated transport.
mod links;
pub(super) mod transfer;
use super::{
    GatewayState, RpcResult, ThreadEventHub, VERSION, pty,
    rpc::{self, encode, error, internal, invalid},
};
use axum::{
    extract::{State, WebSocketUpgrade},
    response::Response,
};
use hitchd_acp::{config::HitchHomePaths, process_cage::StdioMode};
use hitchd_mesh::{
    access_link::create_access_link,
    identity::{MeshError, NodeIdentity},
    oplog::MeshOplogStore,
    peer_store::{PeerTrustStore, TrustedPeer},
    relay::{MeshRouter, Route},
    ssh_bootstrap::{SshBootstrapper, build_stdio_bridge_spec},
    ssh_scanner::{SshConfigScanner, SshError, SystemSshRunner},
};
use hitchd_protocol::*;
use hitchd_storage::SecretRedactor;
use serde_json::Value;
use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};
use tokio::sync::broadcast;

pub(super) struct Mesh {
    pub identity: Arc<NodeIdentity>,
    pub peers: Arc<PeerTrustStore>,
    pub router: Arc<MeshRouter>,
    pub listen: SocketAddr,
    pub progress: broadcast::Sender<SshBootstrapProgressEvent>,
    pub views: Mutex<pty::RemoteViews>,
    links: Mutex<links::Links>,
    shutdown: tokio::sync::watch::Sender<()>,
    owner: Arc<OnceLock<Weak<GatewayState>>>,
    cache: Mutex<HashMap<NodeId, (String, Vec<AdapterKind>)>>,
}

impl Mesh {
    pub fn open(
        home: &HitchHomePaths,
        hub: &ThreadEventHub,
        redactor: SecretRedactor,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let identity = Arc::new(NodeIdentity::load_or_generate(home)?);
        let peers = Arc::new(PeerTrustStore::open(home, hub.storage.clone())?);
        let path = home.state_sqlite();
        // The mesh stores borrow Storage. Open scoped handles against the live daemon lock.
        MeshOplogStore::open(
            path.parent().unwrap(),
            &hub.storage,
            identity.node_id().clone(),
            redactor,
        )?
        .version_vector()?;
        let owner = Arc::new(OnceLock::<Weak<GatewayState>>::new());
        let bound = owner.clone();
        let router = MeshRouter::new(identity.clone(), peers.clone(), move |route, req| {
            let state = bound.get().and_then(Weak::upgrade);
            async move {
                let result = match state {
                    Some(state) => state.incoming(route, &req.id, req.call).await,
                    None => Err(error(503, "Gateway closed")),
                };
                rpc::response(req.id, result)
            }
        });
        Ok(Self {
            identity,
            peers,
            router,
            owner,
            listen: ([127, 0, 0, 1], 0).into(),
            progress: broadcast::channel(64).0,
            views: Mutex::default(),
            links: Mutex::default(),
            shutdown: tokio::sync::watch::channel(()).0,
            cache: Mutex::default(),
        })
    }
    pub fn bind(&self, state: &Arc<GatewayState>) -> std::io::Result<()> {
        self.owner.set(Arc::downgrade(state)).unwrap();
        self.start_links(state)
    }
    pub async fn request(&self, target: &NodeId, id: JsonRpcId, call: RpcCall) -> RpcResult<Value> {
        self.request_with_timeout(target, id, call, Duration::from_secs(30))
            .await
    }

    pub async fn request_with_timeout(
        &self,
        target: &NodeId,
        id: JsonRpcId,
        call: RpcCall,
        limit: Duration,
    ) -> RpcResult<Value> {
        let req = JsonRpcRequest {
            jsonrpc: JsonRpcVersion::V2,
            id,
            call,
        };
        match self
            .router
            .route_rpc_with_timeout(target, req, limit)
            .await
            .map_err(mesh_error)?
        {
            JsonRpcResponse::Success(reply) => Ok(reply.result),
            JsonRpcResponse::Failure(reply) => Err(reply.error),
        }
    }
}

pub(super) fn mesh_error(err: MeshError) -> JsonRpcError {
    match err {
        MeshError::Offline => error(404, "Unknown or offline target node"),
        MeshError::Busy => error(429, "Mesh busy"),
        MeshError::Timeout(_) => error(408, "Mesh timeout"),
        MeshError::Auth | MeshError::Noise(_) => error(403, "Mesh authentication failed"),
        MeshError::Link | MeshError::Identity | MeshError::Frame => invalid(),
        _ => error(502, "Mesh connection failed"),
    }
}

pub(super) async fn upgrade(
    State(state): State<Arc<GatewayState>>,
    ws: WebSocketUpgrade,
) -> Response {
    ws.max_message_size(65535)
        .max_frame_size(65535)
        .on_upgrade(move |socket| async move {
            match state.mesh.router.accept_upgraded_ws(socket).await {
                Ok(peer) => state.mesh.connected(peer),
                Err(_) => eprintln!("Rejected mesh connection"),
            }
        })
}

// Only the CLI with write access to this daemon's home can issue a ticket.
// A running daemon owns the exclusive SQLite lock and must perform the upsert.
pub(super) async fn trust_ticket(
    State(state): State<Arc<GatewayState>>,
    axum::extract::Path(ticket): axum::extract::Path<String>,
) -> axum::http::StatusCode {
    use axum::http::StatusCode;
    use hitchd_mesh::ssh_bootstrap::SshTrustOperation;
    let Ok(ticket) = uuid::Uuid::parse_str(&ticket) else {
        return StatusCode::BAD_REQUEST;
    };
    let path = state.data_dir().join(format!("trust-{ticket}"));
    let Ok(contents) = std::fs::read(&path) else {
        return StatusCode::FORBIDDEN;
    };
    if std::fs::remove_file(path).is_err() {
        return StatusCode::FORBIDDEN;
    }
    let Ok((node_id, public_key_hex, alias, operation)) =
        serde_json::from_slice::<(NodeId, String, String, SshTrustOperation)>(&contents)
    else {
        return StatusCode::BAD_REQUEST;
    };
    let peer = hitchd_mesh::ssh_bootstrap::RemotePeer {
        node_id,
        public_key_hex,
        endpoints: vec![],
    };
    match operation.apply(&peer, &state.mesh.peers, &alias) {
        Ok(()) => StatusCode::OK,
        Err(_) => StatusCode::CONFLICT,
    }
}

impl GatewayState {
    pub(super) async fn route(
        &self,
        target: &NodeId,
        id: JsonRpcId,
        call: RpcCall,
    ) -> RpcResult<Value> {
        match call {
            RpcCall::MeshPushArtifact(_) | RpcCall::MeshSyncWorkspace(_) => {
                self.transfer(target, call).await
            }
            RpcCall::QuotaCooldownClear(ref p) => {
                let adapter = p.adapter.clone();
                let result = self.mesh.request(target, id, call).await?;
                let summary: NodeQuotaSummary =
                    serde_json::from_value(result.clone()).map_err(internal)?;
                if summary.node_id != *target {
                    return Err(invalid());
                }
                self.breaker()
                    .clear_cooldown(target, &adapter)
                    .map_err(internal)?;
                let _ = self.quota_updates.send(summary);
                Ok(result)
            }
            RpcCall::NodeSelfUpgrade(ref p) => {
                let window_ms = p
                    .observation_window_ms
                    .unwrap_or(DEFAULT_SELF_UPGRADE_OBSERVATION_WINDOW_MS);
                let window = crate::watchdog::validate_observation_window_ms(window_ms)
                    .map_err(|err| error(-32602, &err.to_string()))?;
                let limit = window.saturating_add(Duration::from_secs(45));
                self.mesh.request_with_timeout(target, id, call, limit).await
            }
            _ => self.mesh.request(target, id, call).await,
        }
    }

    pub(super) async fn incoming(
        self: &Arc<Self>,
        route: Route,
        id: &JsonRpcId,
        call: RpcCall,
    ) -> RpcResult<Value> {
        self.local(&route.target_node_id)?;
        if let Some(target) = rpc::target(&call)? {
            self.local(target)?;
        }
        match call {
            RpcCall::ProfileList(_)
            | RpcCall::ProfileUpsert(_)
            | RpcCall::ProfileDelete(_)
            | RpcCall::ArenaCreate(_)
            | RpcCall::ArenaList(_)
            | RpcCall::ArenaGet(_)
            | RpcCall::ArenaAdopt(_)
            | RpcCall::ArenaDiscard(_)
            | RpcCall::ThreadHandoff(_) => Err(error(403, "Local orchestration only")),
            RpcCall::PtySpawn(_)
            | RpcCall::PtyList(_)
            | RpcCall::PtyAttach(_)
            | RpcCall::PtyDetach(_)
            | RpcCall::PtyResize(_)
            | RpcCall::PtyKill(_)
            | RpcCall::PtyWriteInput(_) => pty::incoming(self, route, id, call).await,
            RpcCall::MeshPushArtifact(_) | RpcCall::MeshSyncWorkspace(_) => {
                self.receive_transfer(route, id, call).await
            }
            RpcCall::ObservabilityTraceWaterfall(mut p) => {
                // Single-hop anti-recursion guard: never fan out again on inbound mesh queries.
                p.include_remote_nodes = Some(false);
                encode(self.trace_waterfall(p).await?)
            }
            RpcCall::ObservabilityMeshDashboard(p) => {
                // Single-hop anti-recursion guard: return only this node's local resource snapshot.
                encode(self.mesh_dashboard(p, false).await?)
            }
            RpcCall::MountLeaseAcquire(_)
            | RpcCall::MountLeaseRenew(_)
            | RpcCall::MountLeaseRelease(_) => {
                self.dispatch_mount_lease(call, Some(&route)).await
            }
            // External / cross-subject requests may inspect mind documents & Git history,
            // but are physically restricted to `BotMindAccessMode::ReadOnly` for any mutation.
            RpcCall::BotMindGet(p) => {
                encode(self.bots.get_mind(&p.bot_id).map_err(super::lody::lody_bot_error)?)
            }
            RpcCall::BotMindHistory(p) => encode(self.lody_bot_mind_history(p).await?),
            RpcCall::BotMindPut(p) => {
                encode(
                    self.lody_bot_mind_put_with_access(p, BotMindAccessMode::ReadOnly)
                        .await?,
                )
            }
            RpcCall::BotMindRollback(p) => {
                encode(
                    self.lody_bot_mind_rollback_with_access(p, BotMindAccessMode::ReadOnly)
                        .await?,
                )
            }
            _ => self.dispatch(call).await,
        }
    }

    async fn connect_ssh(&self, target: &SshHostTarget, node: &NodeId) -> RpcResult<()> {
        let spec = build_stdio_bridge_spec(target, &[])
            .map_err(internal)?
            .stderr(StdioMode::Null);
        let mut child = (self.ssh_bridge)(spec).map_err(internal)?;
        let stream = tokio::io::join(child.take_stdout().unwrap(), child.take_stdin().unwrap());
        self.mesh
            .router
            .attach_stream(stream, Some(node))
            .await
            .map_err(mesh_error)?;
        self.mesh.connected(node.clone());
        tokio::spawn(async move {
            if !matches!(child.wait().await, Ok(status) if status.success()) {
                eprintln!("SSH bridge stopped unexpectedly");
            }
        });
        Ok(())
    }

    pub(super) fn data_dir(&self) -> PathBuf {
        self.home.state_sqlite().parent().unwrap().to_owned()
    }

    async fn server_entry(&self, peer: TrustedPeer) -> RemoteDaemonServerEntry {
        let node_id = peer.peer_node_id;
        let start = Instant::now();
        let call = RpcCall::NodeSettingsGet(NodeTarget {
            target_node_id: node_id.clone(),
        });
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            self.mesh.request(&node_id, JsonRpcId::Null, call),
        )
        .await;
        let mut cache = self.mesh.cache.lock().unwrap();
        let mut latency_ms = None;
        if let Ok(Ok(value)) = result {
            if let Ok(settings) = serde_json::from_value::<NodeSettingsSnapshot>(value) {
                latency_ms = Some(start.elapsed().as_millis() as u32);
                let enabled = settings
                    .agent_configs
                    .into_iter()
                    .filter(|s| s.enabled)
                    .map(|s| s.adapter)
                    .collect();
                cache.insert(node_id.clone(), (settings.daemon_version, enabled));
            }
        }
        let (daemon_version, enabled_agents) = match cache.get(&node_id) {
            Some((version, agents)) => (Some(version.clone()), agents.clone()),
            None => (None, vec![]),
        };
        RemoteDaemonServerEntry {
            node_id,
            alias: peer.alias,
            endpoint_url: peer.endpoints.into_iter().next().unwrap_or_default(),
            online: latency_ms.is_some(),
            latency_ms,
            daemon_version,
            enabled_agents,
            reconnect_on_launch: peer.reconnect_launch,
        }
    }

    pub(super) async fn hosts(&self, call: RpcCall) -> RpcResult<Value> {
        let dir = self.data_dir();
        let scanner = SshConfigScanner::open(&dir, &self.hub.storage).map_err(internal)?;
        match call {
            RpcCall::HostsList(_) => {
                let config = self.registry.config();
                let peers = self.mesh.peers.list_peers().map_err(mesh_error)?;
                let servers = futures::future::join_all(
                    peers.into_iter().map(|peer| self.server_entry(peer)),
                )
                .await;
                let mut ssh_targets = scanner.list_ssh_targets().map_err(internal)?;
                for target in &mut ssh_targets {
                    let Some(node) = &target.bound_node_id else {
                        continue;
                    };
                    if let Some(version) = servers
                        .iter()
                        .find(|server| server.online && &server.node_id == node)
                        .and_then(|server| server.daemon_version.as_ref())
                    {
                        target.connection_state = SshConnectionState::Connected {
                            daemon_version: version.clone(),
                        };
                    }
                }
                encode(HostsListResult {
                    local_node_id: self.mesh.identity.node_id().clone(),
                    local_display_name: config.display_name.clone(),
                    servers,
                    ssh_targets,
                })
            }
            RpcCall::HostsAdvertiseLinkCreate(p) => {
                let listen = self.mesh.listen;
                let addr = if p.bind_addr.is_empty() {
                    listen
                } else {
                    p.bind_addr.parse::<SocketAddr>().map_err(|_| invalid())?
                };
                if addr.port() != listen.port()
                    || (!listen.ip().is_unspecified() && addr.ip() != listen.ip())
                {
                    return Err(invalid());
                }
                let (access_link, payload) = create_access_link(
                    &self.mesh.identity,
                    &self.registry.config().display_name,
                    &addr.to_string(),
                    &[],
                )
                .map_err(mesh_error)?;
                encode(AccessLinkResult {
                    access_link,
                    payload,
                })
            }
            RpcCall::HostsServerPairAdd(p) => {
                if p.alias.len() > 256 || p.alias.contains(char::is_control) {
                    return Err(invalid());
                }
                let node = self
                    .mesh
                    .router
                    .pair(&p.access_link)
                    .await
                    .map_err(mesh_error)?;
                self.mesh.connected(node.clone());
                let mut peer = self
                    .mesh
                    .peers
                    .get_peer(&node)
                    .map_err(mesh_error)?
                    .ok_or_else(invalid)?;
                if !p.alias.trim().is_empty() {
                    peer.alias = p.alias;
                    self.mesh.peers.trust_upsert(&peer).map_err(mesh_error)?;
                }
                encode(self.server_entry(peer).await)
            }
            RpcCall::HostsSshScanConfig(_) => {
                let ssh = std::env::home_dir().ok_or_else(invalid)?.join(".ssh");
                encode(
                    scanner
                        .scan_and_merge_ssh_config(&ssh, &SystemSshRunner)
                        .await
                        .map_err(|_| error(502, "SSH config scan failed"))?,
                )
            }
            RpcCall::HostsSshTargetUpsert(p) => encode(
                scanner
                    .upsert_manual_target(p.target)
                    .map_err(|_| invalid())?,
            ),
            RpcCall::HostsSshTargetDismiss(p) => {
                encode(scanner.dismiss_ssh_alias(&p.ssh_alias).map_err(internal)?)
            }
            RpcCall::HostsSshTargetRestore(p) => {
                encode(scanner.restore_ssh_alias(&p.ssh_alias).map_err(internal)?)
            }
            RpcCall::HostsSshConnectBootstrap(p) => {
                let target = scanner
                    .list_ssh_targets()
                    .map_err(internal)?
                    .into_iter()
                    .find(|t| t.target_id == p.target_id)
                    .ok_or_else(|| error(404, "Unknown SSH target"))?;
                let bootstrap = SshBootstrapper {
                    scanner: &scanner,
                    runner: &SystemSshRunner,
                    hitch_home: &dir,
                    expected_version: VERSION,
                    local_node_id: self.mesh.identity.node_id(),
                    local_pubkey_hex: &self.mesh.identity.public_key_hex(),
                    provider: None,
                };
                let peer = bootstrap
                    .bootstrap(
                        &p.target_id,
                        |progress| {
                            let _ = self.mesh.progress.send(progress);
                        },
                        |peer| {
                            peer.trust(&self.mesh.peers, &target.label, target.reconnect_on_launch)
                        },
                    )
                    .await
                    .map_err(|err| match err {
                        SshError::MissingBinary(triple) => {
                            error(404, &format!("Missing cached hitchd-{triple} binary"))
                        }
                        SshError::TargetChanged => error(409, "SSH target changed"),
                        SshError::Trust(_) => error(403, "SSH trust rejected"),
                        SshError::ChecksumMismatch => error(502, "SSH binary checksum mismatch"),
                        SshError::Exit(Some(66)) => error(502, "SSH candidate version mismatch"),
                        _ => error(502, "SSH bootstrap failed"),
                    })?;
                let node_id = peer.node_id;
                if !matches!(self.mesh.router.route_to(&node_id),Ok(route) if route.via.is_none()) {
                    self.connect_ssh(&target, &node_id).await?;
                }
                let probes = self
                    .mesh
                    .request(
                        &node_id,
                        JsonRpcId::Null,
                        RpcCall::NodeAgentsProbe(NodeTarget {
                            target_node_id: node_id.clone(),
                        }),
                    )
                    .await?;
                encode(SshBootstrapCompleted {
                    node_id,
                    detected_agents: serde_json::from_value(probes).map_err(internal)?,
                })
            }
            _ => unreachable!(),
        }
    }
}
