//! Local daemon gateway. The durable event log is authoritative for both replay and live delivery.
//!
//! Bind a configured [GatewayState] with [GatewayServer::bind], then run [GatewayServer::serve].
//! Git workspaces capture a pinned tree before each turn. Rollback takes the same exclusive
//! workspace and session locks as prompts and restores bytes without moving HEAD or the index.
//! Review batches resolve line comments against the current HEAD diff under that lock and
//! enter the normal prompt flow. Plain directories support prompts without checkpoints.
//! The client listener binds only to loopback. WebSockets require a loopback Host on
//! the listening port and either a trusted web/desktop Origin or an owner credential.
//! An explicit thread.create workspace_path must resolve to an existing directory.
//! Rollback publishes a durable rolled_back event carrying the checkpoint cursor and tree.
//!
//! A subscription registers its broadcast receiver before querying SQLite. The result contains
//! the first page of events. Remaining history and live changes use `event.thread_event` with
//! `{ event }`. Reconnect with the last applied sequence. A lagging receiver resumes from the
//! same exclusive cursor. Full inbox snapshots use `event.inbox_updated` with `{ pending }`.
//! thread.unsubscribe releases the stream on this socket. Each approval has a fresh ID
//! shared by inbox.list and the requested and resolved events, independent of ACP wire IDs.
//!
//! Settings and managed Pi models have separate revisions after the first provider write.
//! An omitted key preserves the stored credential only at the same base URL. Changing
//! endpoints requires a new key or an empty key to clear it. Stale writes return 409.
//! A running prompt holds exclusive access to its endpoint. Steering queues until it returns,
//! model changes while busy return 409. Cancellation drops an unresponsive engine after 3s.
//!
//! A mounted [PtyGatewayService] handles local terminal sessions. Attach acknowledges the
//! snapshot end offset with an empty `snapshot_base64`, then sends raw bytes on the bulk
//! queue. Resume from the last applied binary frame, including after a partial snapshot.
//! Input requires an attached view. Its 100 ms deadline includes queue time. `pty.write_input`
//! replies with the queued UTF-8 byte count or an error under the request ID. Binary input
//! failures return a null-id error with `data.kind = pty_input_failed` and `data.pty_id`.
//! Detach releases the view before backend cleanup and succeeds if the session is gone.
//! Disconnect releases the socket's views. Only an explicit kill stops a terminal.
//! Standalone terminal diffs require a live session or an exit within the configured retention.
pub mod acp_pool;
mod bot_factory;
mod bot_owner;
mod planning;
mod collaboration;
mod consult;
mod discovery;
mod groups;
mod handoff;
mod outbound;
mod events;
mod inbox;
mod capabilities;
mod lody;
mod m5;
mod m6;
mod mesh;
mod orchestration;
mod pty;
mod replay;
mod requests;
mod rpc;
mod runtime;
mod settings;
mod socket;
pub(crate) mod takeover_flow;
mod tickets;
mod tool_router;
mod workspace;

pub use discovery::Runtime;
pub use events::ThreadEventHub;
pub use lody::{
    CONTINUATION_RECOVERY_WINDOW_MS, CapabilityProbeProvider, DefaultCapabilityProbeProvider,
};
pub use pty::{PtyAttachSession, PtyGatewayService};
pub use rpc::RpcResult;
pub use runtime::EndpointSpawner;
pub use workspace::WorkspaceService;

use axum::{
    Extension, Json, Router,
    extract::{State, WebSocketUpgrade, ws::rejection::WebSocketUpgradeRejection},
    http::{HeaderMap, StatusCode, Uri, header},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use hitchd_acp::{
    config::HitchHomePaths,
    process_cage::{ManagedChild, ManagedCommandSpec, ProcessCageError},
    registry::NodeAgentRegistry,
};
use hitchd_protocol::{NodeAgentProbeStatus, ThreadId};
use hitchd_storage::{SecretRedactor, Storage};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::net::TcpListener;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_millis() as i64
}

type BridgeLauncher =
    dyn Fn(ManagedCommandSpec) -> Result<ManagedChild, ProcessCageError> + Send + Sync;

pub struct GatewayState {
    pub ssh_bridge: Arc<BridgeLauncher>,
    pub registry: Arc<NodeAgentRegistry>,
    pub hub: Arc<ThreadEventHub>,
    pub spawner: Arc<dyn EndpointSpawner>,
    pub reply_end_grace: std::time::Duration,
    pub workspace: Option<Arc<dyn WorkspaceService>>,
    pub pty: Option<Arc<dyn PtyGatewayService>>,
    home: HitchHomePaths,
    redactor: SecretRedactor,
    probes: Mutex<Vec<NodeAgentProbeStatus>>,
    capability_warmup: tokio::sync::Notify,
    inbox: Arc<inbox::Inbox>,
    sessions: Mutex<HashMap<ThreadId, Arc<runtime::Session>>>,
    workspaces: runtime::ActiveWorkspaces,
    mesh: mesh::Mesh,
    requests: requests::Requests,
    worker_hosts: Mutex<std::collections::VecDeque<(ThreadId, hitchd_protocol::NodeId)>>,
    consultations: Mutex<HashMap<ThreadId, consult::Consultation>>,
    bots_enabled: bool,
    bots: hitchd_orchestrator::bot_host::BotHostManager,
    tool_mind: Arc<hitchd_orchestrator::bot_mind::BotMindStore>,
    takeovers: hitchd_orchestrator::takeover::ProjectTakeoverManager,
    removals: tokio::sync::broadcast::Sender<hitchd_protocol::RpcEvent>,
    tickets: tickets::Tickets,
    group_updates: tokio::sync::broadcast::Sender<hitchd_protocol::RpcEvent>,
    group_sync: Mutex<groups::SyncLocks>,
    group_turns: Mutex<HashMap<hitchd_protocol::TurnId, groups::BotChain>>,
    quota_updates: tokio::sync::broadcast::Sender<hitchd_protocol::NodeQuotaSummary>,
    active_version: Mutex<String>,
    upgrade: Arc<tokio::sync::Mutex<m6::UpgradeController>>,
    lody: lody::LodyRuntime,
    workers: std::sync::OnceLock<Arc<hitchd_orchestrator::WorkerOrchestrator>>,
    dispatch: orchestration::direct::Scheduler,
}

impl GatewayState {
    pub(super) fn daemon_version(&self) -> String {
        self.active_version.lock().unwrap().clone()
    }

    pub(super) fn set_daemon_version(&self, version: String) {
        *self.active_version.lock().unwrap() = version;
    }

    #[doc(hidden)]
    pub fn with_bots_enabled_for_test(mut self) -> Self {
        self.bots_enabled = true;
        self
    }

    #[doc(hidden)]
    pub fn with_bots_disabled_for_test(mut self) -> Self {
        self.bots_enabled = false;
        self
    }

    pub fn open(home: HitchHomePaths) -> Result<Self, Box<dyn std::error::Error>> {
        let registry = Arc::new(NodeAgentRegistry::load(home.clone())?);
        let redactor = Self::storage_redactor(&home, &registry.config())?;
        let storage = Storage::open(home.state_sqlite().parent().unwrap(), redactor.clone())?;
        storage.transaction(|tx| {
            // A process handle cannot survive the gateway. Never reclaim a possibly live writer.
            tx.execute("UPDATE worker_dispatches SET state='unverifiable' WHERE state IN ('running','stopping','suspending')", [])?;
            tx.execute("UPDATE worker_gates SET answer='[closed]' WHERE answer IS NULL AND run_id IN (SELECT run_id FROM worker_dispatches WHERE state='unverifiable')",[])?;
            Self::reset_worker_links(tx, None)
        })?;
        let hub = Arc::new(ThreadEventHub::new(storage));
        let pty = Arc::new(hitchd_pty::PtySessionManager::new(
            home.clone(),
            registry.clone(),
            hub.storage.clone(),
        ));
        let tool_mind = Arc::new(hitchd_orchestrator::bot_mind::BotMindStore::new(
            home.mind_dir(),
            redactor.clone(),
        ));
        let (bots, takeovers) =
            Self::build_bots_and_takeovers(hub.storage.clone(), tool_mind.clone());
        let upgrade = Arc::new(tokio::sync::Mutex::new(m6::UpgradeController::new(&home)));
        let lody = lody::LodyRuntime::new();
        let state = Self {
            ssh_bridge: Arc::new(ManagedChild::spawn),
            mesh: mesh::Mesh::open(&home, &hub, redactor.clone())?,
            requests: Default::default(),
            worker_hosts: Mutex::default(),
            consultations: Mutex::default(),
            bots_enabled: registry.config().bots_enabled(),
            bots,
            tool_mind,
            takeovers,
            removals: tokio::sync::broadcast::channel(128).0,
            tickets: tickets::Tickets::new(
                hub.storage
                    .ticket_head(&hitchd_protocol::NodeId(registry.config().node_id.clone()))?,
            ),
            group_updates: tokio::sync::broadcast::channel(256).0,
            group_turns: Mutex::default(),
            group_sync: Mutex::default(),
            quota_updates: tokio::sync::broadcast::channel(64).0,
            active_version: Mutex::new(VERSION.to_owned()),
            upgrade,
            lody,
            workers: Default::default(),
            dispatch: Default::default(),
            capability_warmup: Default::default(),
            registry,
            hub,
            spawner: Arc::new(runtime::DefaultSpawner),
            reply_end_grace: std::time::Duration::from_millis(
                hitchd_acp::scheduling::DEFAULT_REPLY_END_GRACE_MS,
            ),
            workspace: Some(Arc::new(workspace::GitWorkspace::new(pty.clone()))),
            pty: Some(pty),
            home,
            redactor,
            probes: Mutex::default(),
            inbox: Arc::default(),
            sessions: Mutex::default(),
            workspaces: Default::default(),
        };
        Ok(state)
    }
}

pub struct GatewayServer {
    _runtime: discovery::Published,
    listener: TcpListener,
    router: Router,
    mesh: Option<(TcpListener, Router)>,
    state: Arc<GatewayState>,
}

impl GatewayServer {
    pub async fn bind(addr: SocketAddr, state: GatewayState) -> io::Result<Self> {
        Self::bind_with_mesh(addr, None, state).await
    }

    /// Only the authenticated /mesh endpoint is exposed on the optional second listener.
    pub async fn bind_with_mesh(
        addr: SocketAddr,
        mesh_addr: Option<SocketAddr>,
        mut state: GatewayState,
    ) -> io::Result<Self> {
        if !matches!(
            addr.ip(),
            IpAddr::V4(Ipv4Addr::LOCALHOST) | IpAddr::V6(Ipv6Addr::LOCALHOST)
        ) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "hitchd requires a loopback address (127.0.0.1 or ::1)",
            ));
        }
        let listener = TcpListener::bind(addr).await?;
        let peer_listener = match mesh_addr {
            Some(address) => Some(TcpListener::bind(address).await?),
            None => None,
        };
        state.mesh.listen = peer_listener.as_ref().unwrap_or(&listener).local_addr()?;
        if peer_listener.is_some() && state.mesh.listen.ip() == Ipv4Addr::LOCALHOST {
            state
                .mesh
                .loopback_port
                .set(state.mesh.listen.port())
                .unwrap();
        }
        let state = Arc::new(state);
        state.mesh.bind(&state)?;
        if state.registry.config().external_skill_sync.enabled {
            let registry = state.registry.clone();
            tokio::task::spawn_blocking(move || {
                let _ = registry.external_skills(
                    hitchd_acp::skills::SkillOperation::Refresh,
                    None,
                    None,
                );
            });
        }
        if let Some(workspace) = &state.workspace {
            workspace.bind(Arc::downgrade(&state))?;
        }
        let _ = state.recover_interrupted_turns_on_startup();
        let peers = Router::new()
            .route("/mesh", get(mesh::upgrade))
            .with_state(state.clone());
        let runtime = Arc::new(Runtime::publish(&state, listener.local_addr()?)?);
        state.start_routines();
        state.start_ticket_wakeups();
        let router = Router::new()
            .route("/health", get(health))
            .route(
                "/local/mesh-port/{ticket}",
                axum::routing::post(mesh::mesh_port),
            )
            .route(
                "/local/trust/{ticket}",
                axum::routing::post(mesh::trust_ticket),
            )
            .route("/ws", get(upgrade))
            .layer(Extension(runtime.clone()))
            .fallback(get(static_file))
            .with_state(state.clone())
            .merge(peers.clone());
        Ok(Self {
            _runtime: discovery::Published(state.home.clone(), runtime),
            listener,
            router,
            mesh: peer_listener.map(|l| (l, peers)),
            state,
        })
    }

    pub fn state(&self) -> Arc<GatewayState> {
        self.state.clone()
    }

    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    pub async fn serve(self) -> io::Result<()> {
        let state = self.state.clone();
        tokio::select! {
            result = self.serve_listeners() => result,
            () = state.schedule_workers() => unreachable!(),
            () = state.reap_idle_sessions() => unreachable!(),
            () = state.run_capability_warmups() => unreachable!(),
        }
    }

    async fn serve_listeners(self) -> io::Result<()> {
        let local = axum::serve(self.listener, self.router);
        if let Some((listener, router)) = self.mesh {
            tokio::select! {
                result = local.into_future() => result,
                result = axum::serve(listener,router).into_future() => result,
            }
        } else {
            local.await
        }
    }
}

async fn health(
    State(state): State<Arc<GatewayState>>,
    Extension(runtime): Extension<Arc<Runtime>>,
) -> Json<Value> {
    let config = state.registry.config();
    Json(
        json!({"status":"ok","service":"hitchd","protocol":"hitch-rpc-v2",
            "pid":runtime.pid,"started_at_ms":runtime.started_at_ms,"bots_enabled":state.bots_enabled,
            "node_id":config.node_id,"display_name":config.display_name,"daemon_version":state.daemon_version()}),
    )
}

async fn upgrade(
    State(state): State<Arc<GatewayState>>,
    Extension(runtime): Extension<Arc<Runtime>>,
    query: Result<axum::extract::Query<Vec<(String, String)>>, axum::extract::rejection::QueryRejection>,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let port = runtime.listen_addr.port();
    let mut hosts = headers.get_all(header::HOST).iter();
    let Some(host) = hosts.next().and_then(|h| h.to_str().ok()) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if hosts.next().is_some()
        || !["127.0.0.1", "localhost", "[::1]"]
            .iter()
            .any(|name| host == format!("{name}:{port}"))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut origins = headers.get_all(header::ORIGIN).iter();
    if let Some(origin) = origins.next() {
        if origins.next().is_some()
            || !(*origin == format!("http://{host}")
                || *origin == format!("https://{host}")
                || *origin == "http://tauri.localhost"
                || *origin == "https://tauri.localhost"
                || *origin == "tauri://localhost")
        {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    let Ok(axum::extract::Query(query)) = query else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let mut tokens = query.iter().filter(|(k, _)| k == "token");
    let mut auth = headers.get_all(header::AUTHORIZATION).iter();
    let credential = match (auth.next(), tokens.next()) {
        (None, None) if headers.contains_key(header::ORIGIN) => None,
        (Some(value), None) if auth.next().is_none() => {
            let Some(token) = value.as_bytes().strip_prefix(b"Bearer ") else {
                return StatusCode::UNAUTHORIZED.into_response();
            };
            Some(token)
        }
        (None, Some((_, token))) if tokens.next().is_none() => Some(token.as_bytes()),
        _ => return StatusCode::UNAUTHORIZED.into_response(),
    };
    if credential.is_some_and(|token| !runtime.accepts(token)) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let ws = match ws {
        Ok(ws) => ws,
        Err(rejection) => return rejection.into_response(),
    };
    ws.max_message_size(socket::MAX_FRAME_SIZE)
        .max_frame_size(socket::MAX_FRAME_SIZE)
        .on_upgrade(move |ws| socket::run(ws, state))
}

#[derive(rust_embed::RustEmbed)]
#[cfg_attr(web_dist, folder = "../../packages/web/dist/")]
#[cfg_attr(not(web_dist), folder = "placeholder/")]
struct Web;

async fn static_file(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path.contains(['\\', '%', ':']) || path.split('/').any(|s| matches!(s, "." | "..")) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    for key in [path, "index.html"] {
        if let Some(file) = Web::get(key) {
            let mime = mime_guess::from_path(key).first_or_octet_stream();
            return ([(header::CONTENT_TYPE, mime.to_string())], file.data).into_response();
        }
    }
    Html(include_str!("../../placeholder/index.html")).into_response()
}
