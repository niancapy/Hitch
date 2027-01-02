//! The client listener also provides a loopback bridge for SSH. Both /mesh
//! routes hand the untouched socket to the same authenticated transport.
mod blind;
pub(super) mod chat;
mod inspect;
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

#[derive(Clone)]
pub(super) enum ChatChange {
    Thread(ThreadId, u64),
    Resync(NodeId),
}

pub(super) struct Mesh {
    pub identity: Arc<NodeIdentity>,
    pub peers: Arc<PeerTrustStore>,
    pub router: Arc<MeshRouter>,
    pub listen: SocketAddr,
    pub loopback_port: tokio::sync::OnceCell<u16>,
    pub progress: broadcast::Sender<SshBootstrapProgressEvent>,
    pub chat_changes: broadcast::Sender<ChatChange>,
    pub chat_approvals: tokio::sync::watch::Sender<HashMap<NodeId, Vec<PermissionRequest>>>,
    pub views: Mutex<pty::RemoteViews>,
    agent: Mutex<Option<blind::Running>>,
    links: Mutex<links::Links>,
    tasks: tokio::sync::Mutex<HashMap<NodeId, links::Task>>,
    edits: tokio::sync::Mutex<()>,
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
                    Some(state) if chat::handles(&req.call) => {
                        state.incoming_chat(route, req.call).await
                    }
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
            loopback_port: Default::default(),
            listen: ([127, 0, 0, 1], 0).into(),
            progress: broadcast::channel(64).0,
            chat_changes: broadcast::channel(256).0,
            chat_approvals: tokio::sync::watch::channel(HashMap::new()).0,
            views: Mutex::default(),
            agent: Default::default(),
            links: Mutex::default(),
            tasks: Default::default(),
            edits: Default::default(),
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
            call: super::handoff::mesh_call(call)?,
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

pub(super) async fn mesh_port(
    State(state): State<Arc<GatewayState>>,
    axum::extract::Path(ticket): axum::extract::Path<String>,
) -> Result<axum::Json<u16>, axum::http::StatusCode> {
    use axum::http::StatusCode;
    let ticket = uuid::Uuid::parse_str(&ticket).map_err(|_| StatusCode::BAD_REQUEST)?;
    std::fs::remove_file(state.data_dir().join(format!("mesh-port-{ticket}")))
        .map_err(|_| StatusCode::FORBIDDEN)?;
    let port=state.mesh.loopback_port.get_or_try_init(||async {
        let listener=tokio::net::TcpListener::bind(("127.0.0.1",0)).await?;
        let port=listener.local_addr()?.port();
        let owner=Arc::downgrade(&state);
        let mut shutdown=state.mesh.shutdown.subscribe();
        let router=axum::Router::new().route("/mesh", axum::routing::get(move |ws:WebSocketUpgrade|async move{
            let state=owner.upgrade().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
            Ok::<_,StatusCode>(upgrade(State(state),ws).await)
        }));
        tokio::spawn(async move {
            tokio::select!{
                result=axum::serve(listener,router)=>if result.is_err(){eprintln!("Mesh listener stopped");},
                _=shutdown.changed()=>{}
            }
        });
        Ok::<_,std::io::Error>(port)
    }).await.map_err(|_|StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(axum::Json(*port))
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
            RpcCall::ThreadDelete(ref p) => {
                let thread_id = p.thread_id.clone();
                let reply = self.mesh.request(target, id, call).await?;
                let result: ThreadDeleteResult = serde_json::from_value(reply).map_err(internal)?;
                if result.thread_id != thread_id {
                    return Err(invalid());
                }
                if result.deleted {
                    self.thread_deleted(target, &thread_id);
                }
                encode(result)
            }
            RpcCall::ThreadSetModel(params) => {
                let call = RpcCall::ThreadSetModel(params.clone());
                let reply = self.mesh.request(target, id, call).await?;
                let thread: ThreadSummary = serde_json::from_value(reply).map_err(internal)?;
                let scope = chat::prefix(self.mesh.identity.node_id(), target);
                if !chat::owned_by(&thread, &scope, target)
                    || thread.thread_id != params.thread_id
                    || thread.adapter != params.adapter
                {
                    return Err(error(403, "remote model response outside requested thread"));
                }
                encode(thread)
            }
            RpcCall::ThreadCreate(params) => {
                let call = RpcCall::ThreadCreate(params.clone());
                let reply = self.mesh.request(target, id, call).await?;
                let thread: ThreadSummary = serde_json::from_value(reply).map_err(internal)?;
                let scope = chat::prefix(self.mesh.identity.node_id(), target);
                if !chat::owned_by(&thread, &scope, target)
                    || thread.mount_id != params.mount_id
                    || params.project_id.is_some() && thread.project_id != params.project_id
                    || thread.adapter != params.adapter
                {
                    return Err(invalid());
                }
                encode(thread)
            }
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

    // Only the verified bot_dispatch path may prompt a peer's resident bot.
    pub(super) async fn incoming_bot_prompt(
        self: &Arc<Self>,
        route: &Route,
        p: ThreadPromptParams,
    ) -> RpcResult<Value> {
        self.local(&route.target_node_id)?;
        let thread = self.thread(&p.thread_id)?;
        let denied = || error(403, "Bot home prompt outside caller scope");
        let (ThreadKind::BotHome, Some(id)) = (&thread.thread_kind, &thread.bot_id) else {
            return Err(denied());
        };
        let bot = self
            .bots
            .get_bot(id)
            .map_err(internal)?
            .ok_or_else(denied)?;
        if bot.deleted
            || self.remote(&bot.host_node_id)
            || self.remote(&thread.origin_node_id)
            || bot.home_thread_id.as_ref() != Some(&p.thread_id)
            || !bot.visible_nodes.contains(&route.origin_node_id)
            || p.permission_mode.is_some()
        {
            return Err(denied());
        }
        self.dispatch_prompt(p, BotMindAccessMode::ReadOnly, None).await
    }

    pub(super) async fn incoming(
        self: &Arc<Self>,
        route: Route,
        id: &JsonRpcId,
        call: RpcCall,
    ) -> RpcResult<Value> {
        self.local(&route.target_node_id)?;
        self.check_bot_call(&call)?;
        if super::tickets::target(&call).is_some() {
            if !(route.is_direct() || route.is_origin_verified()) {
                return Err(error(403, "Unverified ticket peer"));
            }
            self.require_bot_peer(&route.origin_node_id)?;
            return self
                .dispatch_ticket(call, Some(&route.origin_node_id))
                .await;
        }
        if super::bot_owner::handles(&call) || super::planning::room_id(&call).is_some() {
            if !(route.is_direct() || route.is_origin_verified()) {
                return Err(error(403, "Unverified bot controller"));
            }
            self.require_bot_peer(&route.origin_node_id)?;
            if let Some(id) = super::planning::room_id(&call) {
                return self
                    .dispatch_goal(id.clone(), call, Some(&route.origin_node_id))
                    .await;
            }
            return self
                .dispatch_owner_bot(call, Some(&route.origin_node_id))
                .await;
        }
        if matches!(
            call,
            RpcCall::WorkspaceListDir(_)
                | RpcCall::WorkspaceReadFile(_)
                | RpcCall::NodeSkillsStatus(_)
                | RpcCall::NodeSkillsInstall(_)
                | RpcCall::NodeSkillsUninstall(_)
        ) {
            if !(route.is_direct() || route.is_origin_verified()) {
                return Err(error(403, "Unverified node controller"));
            }
            self.require_bot_peer(&route.origin_node_id)?;
        }
        // Message sync is restricted to the authenticated origin.
        if let RpcCall::GroupSyncSince(p) = call {
            if !(route.is_direct() || route.is_origin_verified()) {
                return Err(error(403, "Unverified group sync"));
            }
            return encode(self.group_page(p, Some(&route.origin_node_id))?);
        }
        if matches!(call, RpcCall::InboxListProposals(_) | RpcCall::InboxResolveProposal(_)) {
            return Err(error(403, "Local owner decisions only"));
        }
        if let RpcCall::MeshHandoff(value) = call {
            return self.incoming_handoff(route,value).await;
        }
        if let Some(target) = rpc::target(&call)? {
            self.local(target)?;
        }
        match call {
            RpcCall::HostsSshTransportSet(_)
            | RpcCall::HostsRelayConfigure(_)
            | RpcCall::HostsRelayInvite(_)
            | RpcCall::HostsRelayPair(_)
            | RpcCall::HostsRelayRevoke(_) => Err(error(403, "Local transport settings only")),
            RpcCall::ProfileList(_)
            | RpcCall::ProfileUpsert(_)
            | RpcCall::ProfileDelete(_)
            | RpcCall::ThreadHandoff(_) => Err(error(403, "Local orchestration only")),
            RpcCall::PtySpawn(_)
            | RpcCall::PtyList(_)
            | RpcCall::PtyAttach(_)
            | RpcCall::PtyDetach(_)
            | RpcCall::PtyResize(_)
            | RpcCall::PtyExportExcerpt(_)
            | RpcCall::PtyRemove(_)
            | RpcCall::PtyKill(_)
            | RpcCall::PtyWriteInput(_) => pty::incoming(self, route, id, call).await,
            RpcCall::MeshListArtifacts(ref p) => {
                self.authorize_artifact_peer(&route)?;
                let thread = p
                    .thread_id
                    .as_ref()
                    .ok_or_else(|| error(403, "Artifact thread required"))?;
                self.authorize_artifact_chat(&route, thread, false)?;
                self.dispatch(call).await
            }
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
            | RpcCall::MountLeaseRelease(_) => self.dispatch_mount_lease(call, Some(&route)).await,
            _ => self.dispatch(call).await,
        }
    }

    pub(super) fn data_dir(&self) -> PathBuf {
        self.home.state_sqlite().parent().unwrap().to_owned()
    }

    pub(super) async fn server_entry(&self, peer: TrustedPeer) -> RemoteDaemonServerEntry {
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
            active_path: self.mesh.router.active_path(&node_id),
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
                    relay_status: Some(self.mesh.relay_status()?),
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
            RpcCall::HostsRelayConfigure(_)
            | RpcCall::HostsRelayInvite(_)
            | RpcCall::HostsRelayPair(_)
            | RpcCall::HostsRelayRevoke(_) => self.relay_rpc(call).await,
            RpcCall::HostsSshTransportSet(p) => {
                let _edit = self.mesh.edits.lock().await;
                if p.mode == TransportMode::SshForward {
                    let target = scanner
                        .list_ssh_targets()
                        .map_err(internal)?
                        .into_iter()
                        .find(|t| t.target_id == p.target_id)
                        .ok_or_else(|| error(404, "Unknown SSH target"))?;
                    hitchd_mesh::ssh_scanner::ForwardTarget::resolve(&target, &SystemSshRunner)
                        .await
                        .map_err(|_| {
                            error(
                                409,
                                "SSH configuration changed or unsupported. Select ssh_stdio",
                            )
                        })?;
                }
                let target = scanner
                    .set_transport(&p.target_id, p.mode, p.expected_revision)
                    .map_err(|err| match err {
                        SshError::TargetChanged => error(409, "SSH target or revision changed"),
                        _ => internal(err),
                    })?;
                if let Some(node) = &target.bound_node_id {
                    if p.mode == TransportMode::BlindRelay {
                        if self.mesh.router.active_path(node) != Some(ActivePath::BlindRelay) {
                            self.mesh.stop(node).await?;
                        }
                    } else {
                        if self.mesh.peers.requires_blind(node).map_err(mesh_error)? {
                            self.mesh.revoke(Some(node)).await?;
                        }
                        self.mesh
                            .start_dial(
                                node.clone(),
                                links::Dial::Ssh(Box::new(target.clone())),
                                _edit,
                            )
                            .await?;
                    }
                }
                encode(target)
            }
            RpcCall::HostsSshScanConfig(_)
            | RpcCall::HostsSshTargetUpsert(_)
            | RpcCall::HostsSshTargetDismiss(_) => {
                let _edit = self.mesh.edits.lock().await;
                let previous = scanner.list_ssh_targets().map_err(internal)?;
                let result = match call {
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
                        scanner.dismiss_ssh_alias(&p.ssh_alias).map_err(internal)?;
                        encode(())
                    }
                    _ => unreachable!(),
                };
                let current = scanner.list_ssh_targets().map_err(internal)?;
                for old in previous {
                    if let Some(node) = &old.bound_node_id {
                        if !current.iter().any(|t| {
                            t.target_id == old.target_id
                                && t.bound_node_id == old.bound_node_id
                                && t.identity_file == old.identity_file
                                && (!old.reconnect_on_launch || t.reconnect_on_launch)
                        }) {
                            self.mesh.stop(node).await?;
                        }
                    }
                }
                result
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
                {
                    let _edit = self.mesh.edits.lock().await;
                    let live = scanner
                        .list_ssh_targets()
                        .map_err(internal)?
                        .into_iter()
                        .find(|t| {
                            t.target_id == target.target_id
                                && t.bound_node_id.as_ref() == Some(&node_id)
                                && t.transport_revision == target.transport_revision
                        })
                        .ok_or_else(|| error(409, "SSH target changed"))?;
                    let path = self.mesh.router.active_path(&node_id);
                    let reuse = match live.transport_mode.unwrap_or_default() {
                        TransportMode::Auto => path.is_some_and(|p| p != ActivePath::Via),
                        TransportMode::SshForward => path == Some(ActivePath::SshForward),
                        TransportMode::SshStdio => path == Some(ActivePath::SshStdio),
                        TransportMode::BlindRelay if path != Some(ActivePath::BlindRelay) => {
                            return Err(error(409, "Pair blind relay first"));
                        }
                        TransportMode::BlindRelay => true,
                    };
                    if !reuse {
                        self.mesh
                            .start_dial(node_id.clone(), links::Dial::Ssh(Box::new(live)), _edit)
                            .await?;
                    }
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
