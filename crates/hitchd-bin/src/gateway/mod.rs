//! Local daemon gateway. The durable event log is authoritative for both replay and live delivery.
//!
//! Bind a configured [GatewayState] with [GatewayServer::bind], then run [GatewayServer::serve].
//! Git workspaces capture a pinned tree before each turn. Rollback takes the same exclusive
//! session lock as prompts and restores workdir bytes without moving HEAD or the index.
//! Review batches resolve line comments against the current HEAD diff under that lock and
//! enter the normal prompt flow. Plain directories support prompts without checkpoints.
//! The local endpoint has no authentication. Browser connections require a matching Origin.
//!
//! A subscription registers its broadcast receiver before querying SQLite. The result contains
//! the first page of events. Remaining history and live changes use `event.thread_event` with
//! `{ event }`. Reconnect with the last applied sequence. A lagging receiver resumes from the
//! same exclusive cursor. Full inbox snapshots use `event.inbox_updated` with `{ pending }`.
//! Read the initial approval state with `inbox.list`. Request IDs are scoped to a turn.
//!
//! Settings and managed Pi models have separate revisions after the first provider write.
//! Use the revision from the corresponding get call. An omitted key preserves the stored
//! credential for that provider. An empty key clears it. Stale writes return code 409.
//! A running prompt holds exclusive access to its endpoint. Steering queues until it returns,
//! model changes while busy return 409, and cancellation interrupts the prompt immediately.
mod events;
mod inbox;
mod rpc;
mod runtime;
mod settings;
mod socket;
mod workspace;

pub use events::ThreadEventHub;
pub use rpc::RpcResult;
pub use runtime::EndpointSpawner;
pub use workspace::WorkspaceService;

use axum::{
    Json, Router,
    extract::{State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode, Uri, header},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use hitchd_acp::{config::HitchHomePaths, registry::NodeAgentRegistry};
use hitchd_protocol::{NodeAgentProbeStatus, ThreadId};
use hitchd_storage::{SecretRedactor, Storage};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    net::SocketAddr,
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

pub struct GatewayState {
    pub registry: NodeAgentRegistry,
    pub hub: Arc<ThreadEventHub>,
    pub spawner: Arc<dyn EndpointSpawner>,
    pub workspace: Option<Arc<dyn WorkspaceService>>,
    home: HitchHomePaths,
    redactor: SecretRedactor,
    probes: Mutex<Vec<NodeAgentProbeStatus>>,
    inbox: Arc<inbox::Inbox>,
    sessions: Mutex<HashMap<ThreadId, Arc<runtime::Session>>>,
}

impl GatewayState {
    pub fn open(home: HitchHomePaths) -> Result<Self, Box<dyn std::error::Error>> {
        let redactor = SecretRedactor::default();
        let storage = Storage::open(home.state_sqlite().parent().unwrap(), redactor.clone())?;
        let state = Self {
            registry: NodeAgentRegistry::load(home.clone())?,
            hub: Arc::new(ThreadEventHub::new(storage)),
            spawner: Arc::new(runtime::DefaultSpawner),
            workspace: Some(Arc::new(workspace::GitWorkspace::default())),
            home,
            redactor,
            probes: Mutex::default(),
            inbox: Arc::default(),
            sessions: Mutex::default(),
        };
        state.register_secrets()?;
        Ok(state)
    }
}

pub struct GatewayServer {
    listener: TcpListener,
    router: Router,
}

impl GatewayServer {
    pub async fn bind(addr: SocketAddr, state: GatewayState) -> io::Result<Self> {
        let listener = TcpListener::bind(addr).await?;
        let state = Arc::new(state);
        if let Some(workspace) = &state.workspace {
            workspace.bind(Arc::downgrade(&state))?;
        }
        let router = Router::new()
            .route("/health", get(health))
            .route("/ws", get(upgrade))
            .fallback(get(static_file))
            .with_state(state);
        Ok(Self { listener, router })
    }

    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    pub async fn serve(self) -> io::Result<()> {
        axum::serve(self.listener, self.router).await
    }
}

async fn health(State(state): State<Arc<GatewayState>>) -> Json<Value> {
    let config = state.registry.config();
    Json(
        json!({"status":"ok","node_id":config.node_id,"display_name":config.display_name,"daemon_version":VERSION}),
    )
}

async fn upgrade(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    // A web page on another origin must not drive the local daemon.
    if let Some(origin) = headers.get(header::ORIGIN) {
        let Some(host) = headers.get(header::HOST).and_then(|h| h.to_str().ok()) else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if *origin != format!("http://{host}") && *origin != format!("https://{host}") {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    ws.max_message_size(8 * 1024 * 1024)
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
