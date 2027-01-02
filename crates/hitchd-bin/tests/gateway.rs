use async_trait::async_trait;
use futures::{SinkExt, StreamExt};
use hitchd_acp::{config::HitchHomePaths, endpoint::*, registry::NodeAgentRegistry};
use hitchd_bin::gateway::{EndpointSpawner, GatewayServer, GatewayState, ThreadEventHub};
use hitchd_protocol::*;
use serde_json::{Value, json};
use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::mpsc,
    time::timeout,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

#[path = "gateway/cli_workspace.rs"]
mod cli_workspace;
#[path = "gateway/alma_scheduling.rs"]
mod alma_scheduling;
#[path = "gateway/bot_ecosystem_e2e.rs"]
mod bot_ecosystem_e2e;
#[path = "gateway/group_chat.rs"] mod group_chat;
#[path = "gateway/bot_bindings.rs"]
mod bot_bindings;
#[path = "gateway/lody.rs"]
mod lody;
#[path = "gateway/m4.rs"]
mod m4;
#[path = "gateway/m5.rs"]
mod m5;
#[path = "gateway/m6.rs"]
mod m6;
#[path = "gateway/mesh.rs"]
mod mesh;
#[path = "gateway/pty.rs"]
mod pty;
#[path = "gateway/pty_shell.rs"]
mod pty_shell;
#[path = "gateway/takeover_flow.rs"]
mod takeover_flow;
#[path = "gateway/wave2_e2e.rs"]
mod wave2_e2e;

type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn web_request(addr: impl std::fmt::Display) -> tokio_tungstenite::tungstenite::handshake::client::Request {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut request = format!("ws://{addr}/ws").into_client_request().unwrap();
    request.headers_mut().insert("Origin",format!("http://{addr}").parse().unwrap());
    request
}

struct Server {
    addr: SocketAddr,
    node: String,
    hub: Arc<ThreadEventHub>,
    state: Arc<GatewayState>,
    task: tokio::task::JoinHandle<std::io::Result<()>>,
    dir: Arc<TempDir>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    async fn start(spawner: Arc<Mock>) -> Self {
        Self::start_with_workspace(spawner, true).await
    }

    async fn start_with_workspace(spawner: Arc<Mock>, mounted: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(dir.path());
        let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
        config.display_name = "Hitch".into();
        config.agents.codex.extra_env = [
            ("NO_COLOR".into(), "1".into()),
            ("API_KEY".into(), "local-test-secret".into()),
        ]
        .into();
        config.save_atomic(&home).unwrap();
        let mut state = GatewayState::open(home).unwrap();
        if !mounted {
            state.workspace = None;
        }
        state.spawner = spawner;
        Self::bind(dir, state).await
    }

    async fn bind(dir: impl Into<Arc<TempDir>>, state: GatewayState) -> Self {
        let node = state.registry.config().node_id.clone();
        let hub = state.hub.clone();
        let server = GatewayServer::bind("127.0.0.1:0".parse().unwrap(), state)
            .await
            .unwrap();
        let state = server.state();
        Self {
            addr: server.local_addr().unwrap(),
            node,
            hub,
            state,
            task: tokio::spawn(server.serve()),
            dir: dir.into(),
        }
    }

    async fn shutdown(mut self) -> Arc<TempDir> {
        let dir = self.dir.clone();
        let mut storage = self.hub.storage.clone();
        self.task.abort();
        timeout(Duration::from_secs(5), async {
            assert!((&mut self.task).await.unwrap_err().is_cancelled());
            drop(self);
            // Drop Storage here: Weak::strong_count reaches zero before the OS lock closes.
            while let Err(shared) = Arc::try_unwrap(storage) {
                storage = shared;
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("timed out shutting down gateway and releasing storage");
        dir
    }

    async fn connect(&self) -> Client {
        connect_async(web_request(self.addr))
            .await
            .unwrap()
            .0
    }

    async fn create(&self, ws: &mut Client) -> ThreadId {
        let response = call(ws, "node.settings_get", json!({"target_node_id":null})).await;
        let mut slot = response["result"]["agent_configs"][0].clone();
        assert_eq!(slot["extra_env"]["API_KEY"], "[REDACTED]");
        slot["enabled"] = json!(true);
        let patch = json!({"target_node_id":self.node,"expected_revision":1,"patch":{"agent_configs":[slot]}});
        let response = call(ws, "node.settings_patch", patch.clone()).await;
        assert_eq!(response["result"]["config_revision"], 2);
        assert_eq!(
            call(ws, "node.settings_patch", patch).await["error"]["code"],
            409
        );
        let response = call(ws, "thread.create", self.create_params()).await;
        serde_json::from_value(response["result"]["thread_id"].clone()).unwrap()
    }

    fn create_params(&self) -> Value {
        json!({"target_node_id":self.node,"adapter":{"slot":"codex"},"thread_kind":"direct","permission_mode":"ask","project_id":"project"})
    }
}

async fn send(ws: &mut Client, method: &str, params: Value) {
    ws.send(Message::text(
        json!({"jsonrpc":"2.0","method":method,"params":params,"id":"req"}).to_string(),
    ))
    .await
    .unwrap();
}

async fn receive(ws: &mut Client) -> Message {
    timeout(Duration::from_secs(5), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

async fn next(ws: &mut Client) -> Value {
    let mut frame = receive(ws).await;
    while frame.is_ping() {
        ws.flush().await.unwrap();
        frame = receive(ws).await;
    }
    let msg: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert_eq!(msg["jsonrpc"], "2.0");
    msg
}

async fn call(ws: &mut Client, method: &str, params: Value) -> Value {
    send(ws, method, params).await;
    loop {
        let msg = next(ws).await;
        if msg["id"] == "req" {
            assert_ne!(msg.get("result").is_some(), msg.get("error").is_some());
            return msg;
        }
        assert!(msg["method"].is_string());
    }
}

async fn subscribe(ws: &mut Client, id: &ThreadId, cursor: u64) -> Vec<ThreadEvent> {
    let response = call(
        ws,
        "thread.subscribe",
        json!({"thread_id":id,"after_seq":cursor}),
    )
    .await;
    serde_json::from_value(response["result"].clone()).unwrap()
}

async fn event(ws: &mut Client) -> ThreadEvent {
    let msg = next(ws).await;
    assert_eq!(msg["method"], "event.thread_event");
    serde_json::from_value(msg["params"]["event"].clone()).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_replay_and_reconnect_match_sqlite_byte_for_byte() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    let mut seen = subscribe(&mut ws, &id, 0).await;
    assert!(seen.is_empty());
    let hub = server.hub.clone();
    let thread = id.clone();
    let writer = tokio::task::spawn_blocking(move || {
        for n in 0..240 {
            hub.append(
                &thread,
                &TurnId("t".into()),
                ThreadEventKind::AssistantDelta,
                &json!({"text":format!("{n} sk-test12345678")}),
            )
            .unwrap();
            if n % 10 == 0 {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    });
    for _ in 0..4 {
        if seen.len() < 240 {
            seen.push(event(&mut ws).await);
        }
        ws.close(None).await.unwrap();
        ws = server.connect().await;
        seen.extend(subscribe(&mut ws, &id, seen.last().unwrap().seq).await);
    }
    while seen.len() < 240 {
        seen.push(event(&mut ws).await);
    }
    writer.await.unwrap();
    let stored = server.hub.storage.query_events_after(&id, 0, None).unwrap();
    assert_eq!(stored.len(), 240);
    let mut fresh = server.connect().await;
    assert_eq!(subscribe(&mut fresh, &id, 3).await, stored[3..103]);
    for expected in &stored[103..] {
        assert_eq!(&event(&mut fresh).await, expected);
    }
    assert_eq!(stored[0].payload, json!({"text":"0 [REDACTED]"}));
    assert_eq!(
        serde_json::to_vec(&seen).unwrap(),
        serde_json::to_vec(&stored).unwrap()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pong_and_settings_overtake_megabytes_of_bulk_traffic() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    let payload = json!({"text":"x".repeat(256*1024)});
    for _ in 0..40 {
        server
            .hub
            .append(
                &id,
                &TurnId("t".into()),
                ThreadEventKind::ToolResult,
                &payload,
            )
            .unwrap();
    }
    assert!(subscribe(&mut ws, &id, 0).await.is_empty());
    assert_eq!(event(&mut ws).await.seq, 1);
    let start = Instant::now();
    ws.send(Message::Ping(vec![1, 2].into())).await.unwrap();
    send(&mut ws, "node.settings_get", json!({"target_node_id":""})).await;
    let (mut pong, mut settings, mut count) = (false, false, 1);
    while !pong || !settings {
        match receive(&mut ws).await {
            Message::Pong(bytes) => {
                assert_eq!(&bytes[..], &[1, 2]);
                pong = true;
            }
            Message::Text(text) => {
                let value: Value = serde_json::from_str(&text).unwrap();
                if value["id"] == "req" {
                    assert_eq!(value["result"]["node_id"], server.node);
                    settings = true;
                } else {
                    count += 1;
                    assert_eq!(value["params"]["event"]["seq"], count);
                }
            }
            _ => panic!("unexpected frame"),
        }
    }
    let elapsed = start.elapsed();
    eprintln!("pong and settings after {count} of 40 events in {elapsed:?}");
    assert!(elapsed < Duration::from_millis(500));
    assert!(count < 40);
    for seq in count + 1..=40 {
        assert_eq!(event(&mut ws).await.seq, seq);
    }
}

async fn get(addr: SocketAddr, path: &str) -> String {
    let mut client = TcpStream::connect(addr).await.unwrap();
    client
        .write_all(
            format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").as_bytes(),
        )
        .await
        .unwrap();
    let mut response = String::new();
    client.read_to_string(&mut response).await.unwrap();
    response
}

#[tokio::test]
async fn embedded_html_health_spa_and_traversal() {
    let server = Server::start(Arc::default()).await;
    let index = get(server.addr, "/").await;
    assert!(index.starts_with("HTTP/1.1 200"));
    assert!(index.contains("content-type: text/html"));
    let body = index.split_once("\r\n\r\n").unwrap().1;
    let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/web/dist");
    if dist.join("index.html").is_file() {
        assert_eq!(
            body,
            std::fs::read_to_string(dist.join("index.html")).unwrap()
        );
        let script = body
            .split_once("src=\"/assets/")
            .unwrap()
            .1
            .split('"')
            .next()
            .unwrap();
        let asset = get(server.addr, &format!("/assets/{script}")).await;
        assert!(
            asset.contains("content-type: text/javascript")
                || asset.contains("content-type: application/javascript")
        );
        assert_eq!(
            asset.split_once("\r\n\r\n").unwrap().1,
            std::fs::read_to_string(dist.join("assets").join(script)).unwrap()
        );
    } else {
        assert_eq!(body, include_str!("../placeholder/index.html"));
    }
    assert_eq!(
        index.split_once("\r\n\r\n").unwrap().1,
        get(server.addr, "/thread/id")
            .await
            .split_once("\r\n\r\n")
            .unwrap()
            .1
    );
    let health = get(server.addr, "/health").await;
    assert!(health.starts_with("HTTP/1.1 200"));
    assert!(health.contains("content-type: application/json"));
    let runtime = hitchd_bin::gateway::Runtime::read(&HitchHomePaths::new(server.dir.path())).unwrap();
    assert_eq!(runtime.listen_addr,server.addr);
    assert_eq!(runtime.pid, std::process::id());
    assert_eq!(runtime.node_id, server.node);
    assert!(runtime.started_at_ms > 0);
    assert!(!health.contains(&runtime.cli_token));
    assert_eq!(
        serde_json::from_str::<Value>(health.split_once("\r\n\r\n").unwrap().1).unwrap(),
        json!({"status":"ok","service":"hitchd","protocol":"hitch-rpc-v2","node_id":server.node,"display_name":"Hitch","daemon_version":env!("CARGO_PKG_VERSION"),"bots_enabled":true,"pid":runtime.pid,"started_at_ms":runtime.started_at_ms})
    );
    for path in [
        "/../Cargo.toml",
        "/%2e%2e/node.local.toml",
        "/..%5csecret",
        "/C:/Windows/win.ini",
    ] {
        assert!(get(server.addr, path).await.starts_with("HTTP/1.1 400"));
    }
}

#[tokio::test]
async fn a_stalled_socket_times_out_and_replay_resumes_on_another_connection() {
    let server = Server::start(Arc::default()).await;
    let mut control = server.connect().await;
    let id = server.create(&mut control).await;
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(8192).unwrap();
    let stream = socket.connect(server.addr).await.unwrap();
    let (mut slow, _) = tokio_tungstenite::client_async(
        web_request(server.addr),
        MaybeTlsStream::Plain(stream),
    )
    .await
    .unwrap();
    assert!(subscribe(&mut slow, &id, 0).await.is_empty());
    let payload = json!({"text":"a".repeat(1024 * 1024)});
    for _ in 0..8 {
        server
            .hub
            .append(
                &id,
                &TurnId("t".into()),
                ThreadEventKind::ToolResult,
                &payload,
            )
            .unwrap();
    }
    assert!(subscribe(&mut control, &id, 7).await.is_empty());
    assert_eq!(event(&mut control).await.seq, 8);
    // Give the blocked writer its full deadline without draining the receive buffer.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(6)).await;
    tokio::task::yield_now().await;
    tokio::time::resume();
    let received = timeout(Duration::from_secs(5), async {
        let mut count = 0;
        loop {
            match slow.next().await {
                Some(Ok(Message::Text(_))) => count += 1,
                Some(Err(_)) | None => return count,
                other => panic!("unexpected frame {other:?}"),
            }
        }
    })
    .await
    .unwrap();
    assert!(received < 8);
    assert!(subscribe(&mut control, &id, received).await.is_empty());
    for seq in received + 1..=8 {
        assert_eq!(event(&mut control).await.seq, seq);
    }
}

#[tokio::test]
async fn websocket_requires_a_loopback_host_and_trusted_origin() {
    for addr in ["0.0.0.0:0", "[::]:0"] {
        let dir = tempfile::tempdir().unwrap();
        let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
        let err = GatewayServer::bind(addr.parse().unwrap(), state)
            .await
            .err()
            .unwrap();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
        assert!(err.to_string().contains("loopback"));
    }
    let server = Server::start(Arc::default()).await;
    let port = server.addr.port();
    for (name, origin, status) in [
        ("localhost", format!("http://localhost:{port}"), 101),
        ("[::1]", format!("https://[::1]:{port}"), 101),
        ("127.0.0.1", "http://tauri.localhost".into(), 101),
        ("localhost", "https://tauri.localhost".into(), 101),
        ("localhost", "tauri://localhost".into(), 101),
        ("localhost", "null".into(), 403),
        ("localhost", "http://tauri.localhost.evil.test".into(), 403),
        ("localhost", "http://localhost:0".into(), 403),
        ("evil.test", format!("http://evil.test:{port}"), 403),
        ("evil.test", String::new(), 403),
        ("localhost", String::new(), 401),
        ("localhost", "tauri://localhost\r\nAuthorization: Bearer invalid".into(), 401),
        ("evil.test", "tauri://localhost".into(), 403),
        ("localhost", "tauri://localhost\r\nOrigin: null".into(), 403),
    ] {
        let mut client = TcpStream::connect(server.addr).await.unwrap();
        let origin = if origin.is_empty() {
            origin
        } else {
            format!("Origin: {origin}\r\n")
        };
        let request = format!(
            "GET /ws HTTP/1.1\r\nHost: {name}:{port}\r\n{origin}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
        );
        client.write_all(request.as_bytes()).await.unwrap();
        let mut response = [0; 12];
        timeout(Duration::from_secs(3), client.read_exact(&mut response))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            response,
            format!("HTTP/1.1 {status}").as_bytes(),
            "{request}"
        );
    }
}

#[tokio::test]
async fn unsubscribe_releases_connection_slots() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let mut id = server.create(&mut ws).await;
    for _ in 0..141 {
        assert!(subscribe(&mut ws, &id, 0).await.is_empty());
        let result = call(&mut ws, "thread.unsubscribe", json!({"thread_id":id})).await;
        assert_eq!(result["result"], json!({"unsubscribed":true}));
        let result = call(&mut ws, "thread.create", server.create_params()).await;
        id = serde_json::from_value(result["result"]["thread_id"].clone()).unwrap();
    }
    assert!(subscribe(&mut ws, &id, 0).await.is_empty());
    assert_eq!(
        call(&mut ws, "thread.unsubscribe", json!({})).await["error"]["code"],
        -32602
    );
}

#[tokio::test]
async fn daemon_cli_binds_ephemeral_port_and_uses_explicit_home() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    use tokio::io::{AsyncBufReadExt, BufReader};
    let dir = tempfile::tempdir().unwrap();
    let mut child = ManagedChild::spawn(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .env("HITCH_HOME", dir.path().join("other"))
            .args(["daemon", "--listen", "127.0.0.1:0", "--home", "node"]),
    )
    .unwrap();
    let mut stdout = BufReader::new(child.take_stdout().unwrap()).lines();
    let line = timeout(Duration::from_secs(5), stdout.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let addr = line
        .strip_prefix("hitchd listening on ")
        .unwrap()
        .parse()
        .unwrap();
    assert!(get(addr, "/health").await.starts_with("HTTP/1.1 200"));
    assert!(dir.path().join("node/state.sqlite").exists());
    assert!(!dir.path().join("other").exists());
    child.terminate().await.unwrap();
    assert!(child.try_wait().unwrap().is_some());
}

#[tokio::test]
async fn lagged_subscriber_recovers_then_resumes_live_delivery() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    assert!(subscribe(&mut ws, &id, 0).await.is_empty());
    // On a current-thread runtime the receiver cannot run until after the ring overflows.
    for n in 1..=128 {
        server
            .hub
            .append(
                &id,
                &TurnId("t".into()),
                ThreadEventKind::AssistantDelta,
                &json!({"n":n}),
            )
            .unwrap();
    }
    for n in 1..=128 {
        let frame = event(&mut ws).await;
        assert_eq!(frame.seq, n);
        assert_eq!(frame.payload["n"], n);
    }
    server
        .hub
        .append(
            &id,
            &TurnId("t".into()),
            ThreadEventKind::TurnCompleted,
            &json!({}),
        )
        .unwrap();
    assert_eq!(event(&mut ws).await.seq, 129);
}

#[derive(Default)]
struct Mock {
    observed: Arc<Mutex<Vec<String>>>,
    edit_workspace: bool,
}

struct Engine {
    handler: Arc<dyn AcpPermissionHandler>,
    observed: Arc<Mutex<Vec<String>>>,
    edit_root: Option<std::path::PathBuf>,
}

#[async_trait]
impl EndpointSpawner for Mock {
    async fn spawn(
        &self,
        _: &NodeAgentRegistry,
        config: AcpSessionConfig,
        handler: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        assert_eq!(config.permission_mode, PermissionMode::Ask);
        assert_eq!(config.adapter, AdapterKind::Codex);
        Ok(Box::new(Engine {
            handler,
            observed: self.observed.clone(),
            edit_root: self.edit_workspace.then_some(config.workspace_root),
        }))
    }
}

// Scripted endpoints select behavior by exact business input. Preserve the raw wire in capture tests.
fn business_input(text: &str) -> &str {
    let Some(rest) = text.strip_prefix("<hitch_skills>") else {
        return text;
    };
    let (catalog, body) = rest.split_once("</hitch_skills>\n").unwrap();
    assert!(catalog.contains("hitch-cli") && !body.starts_with("<hitch_skills>"));
    body
}

#[async_trait]
impl AcpEndpoint for Engine {
    fn adapter(&self) -> &AdapterKind {
        &AdapterKind::Codex
    }
    fn session_id(&self) -> &str {
        "mock"
    }
    async fn prompt(
        &mut self,
        text: &str,
        tx: Option<mpsc::UnboundedSender<AcpTurnEvent>>,
    ) -> Result<AcpTurnResult, AcpError> {
        let text = business_input(text);
        if text == "stream credentials" {
            let root = self.edit_root.as_ref().unwrap();
            std::fs::write(root.join(".env.local"), "TOKEN=workspace-密钥-42").unwrap();
            let tx = tx.unwrap();
            for text in ["思考🧠：work", "space-密", "钥-42", "，sample-"] {
                tx.send(AcpTurnEvent::ThoughtDelta { text: text.into() })
                    .unwrap();
            }
            tx.send(AcpTurnEvent::PermissionRequested {
                request_id: "read".into(),
                tool_name: "read".into(),
                input: json!({}),
                options: vec![],
            })
            .unwrap();
            tx.send(AcpTurnEvent::PermissionResolved {
                request_id: "read".into(),
                decision: AcpPermissionResolution::AllowOnce,
            })
            .unwrap();
            for text in ["provider-42", "。sk-"] {
                tx.send(AcpTurnEvent::ThoughtDelta { text: text.into() })
                    .unwrap();
            }
            tx.send(AcpTurnEvent::ToolCallStarted {
                call_id: "read".into(),
                tool_name: "read".into(),
                input: json!({}),
            })
            .unwrap();
            for text in ["回答：", "sample-prov"] {
                tx.send(AcpTurnEvent::AssistantDelta { text: text.into() })
                    .unwrap();
            }
            tx.send(AcpTurnEvent::StderrLine {
                line: "still running".into(),
            })
            .unwrap();
            for text in [
                "ider-42",
                "。ghp_12345678",
                "xoxb-12345678!",
                "完成🚀",
                "ghp",
            ] {
                tx.send(AcpTurnEvent::AssistantDelta { text: text.into() })
                    .unwrap();
            }
            return Ok(AcpTurnResult {
                stop_reason: AcpStopReason::EndTurn,
                final_text: "回答：sample-provider-42。ghp_12345678xoxb-12345678!完成🚀ghp".into(),
            });
        }
        if matches!(text, "stream then fail" | "stream then cancel") {
            tx.unwrap()
                .send(AcpTurnEvent::AssistantDelta {
                    text: "保留🔑ghp".into(),
                })
                .unwrap();
            if text == "stream then fail" {
                return Err(AcpError::Protocol("mock failure"));
            }
            return std::future::pending().await;
        }
        if let Some(root) = &self.edit_root {
            if text == "edit before approval" {
                std::fs::write(root.join("pending.txt"), b"in progress").unwrap();
            } else {
                self.observed.lock().unwrap().push(text.into());
                std::fs::write(root.join("sample.txt"), b"first\nchanged\n").unwrap();
                return Ok(AcpTurnResult {
                    stop_reason: AcpStopReason::EndTurn,
                    final_text: "done".into(),
                });
            }
        }
        let tx = tx.unwrap();
        let request_id = uuid::Uuid::new_v4().to_string();
        let req = AcpPermissionRequest {
            request_id: request_id.clone(),
            tool_name: "edit".into(),
            input: json!({"file":"sk-secret12345678"}),
            options: ["allow_once", "allow_always", "reject_once"]
                .map(|name| AcpPermissionOption {
                    option_id: name.into(),
                    kind: name.into(),
                    name: name.into(),
                })
                .to_vec(),
        };
        tx.send(AcpTurnEvent::PermissionRequested {
            request_id: req.request_id.clone(),
            tool_name: req.tool_name.clone(),
            input: req.input.clone(),
            options: req.options.clone(),
        })
        .unwrap();
        let decision = self.handler.resolve(req).await;
        self.observed.lock().unwrap().push(format!("{decision:?}"));
        let cancelled = decision == AcpPermissionResolution::CancelTurn;
        tx.send(AcpTurnEvent::PermissionResolved {
            request_id,
            decision,
        })
        .unwrap();
        tx.send(AcpTurnEvent::AssistantDelta {
            text: "continued sk-secret12345678".into(),
        })
        .unwrap();
        Ok(AcpTurnResult {
            stop_reason: if cancelled {
                AcpStopReason::Cancelled
            } else {
                AcpStopReason::EndTurn
            },
            final_text: "ok".into(),
        })
    }
    async fn steer(&mut self, text: &str) -> Result<(), AcpError> {
        self.observed.lock().unwrap().push(text.into());
        Ok(())
    }
    async fn set_model(&mut self, model: &str, _: Option<&str>) -> Result<(), AcpError> {
        self.observed.lock().unwrap().push(model.into());
        Ok(())
    }
    async fn cancel(&mut self) -> Result<(), AcpError> {
        self.observed.lock().unwrap().push("cancel".into());
        Ok(())
    }
    async fn shutdown(self: Box<Self>) -> Result<(), AcpError> {
        if let Some(root) = &self.edit_root {
            self.observed
                .lock()
                .unwrap()
                .push(format!("shutdown before cleanup = {}", root.is_dir()));
        }
        Ok(())
    }
}

#[tokio::test]
async fn create_validates_workspace_and_rejects_unregistered_mounts() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    server.create(&mut ws).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    git2::Repository::init(path).unwrap();
    let mut params = server.create_params();
    for invalid in [
        json!({"mount_id":"unknown"}),
        json!({"mount_id":"unknown","workspace_path":path}),
        json!({"workspace_path":path.join("missing")}),
        json!({"workspace_path":path.join(".git/HEAD")}),
        json!({"workspace_path":1}),
    ] {
        let mut request = params.clone();
        request
            .as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        assert_eq!(
            call(&mut ws, "thread.create", request).await["error"]["code"],
            -32602
        );
    }
    params["workspace_path"] = json!(path.join(".git/.."));
    let response = call(&mut ws, "thread.create", params).await;
    let id = serde_json::from_value(response["result"]["thread_id"].clone()).unwrap();
    let thread = server.hub.storage.get_thread(&id).unwrap().unwrap();
    assert_eq!(
        thread.workspace_path.as_deref(),
        path.canonicalize().unwrap().to_str()
    );
    assert_eq!(
        response["result"]["workspace_path"],
        json!(thread.workspace_path)
    );
    let prompt = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"check"}),
    )
    .await;
    let turn: TurnId = serde_json::from_value(prompt["result"].clone()).unwrap();
    assert!(
        server
            .hub
            .storage
            .get_turn_checkpoint(&id, &turn)
            .unwrap()
            .is_some()
    );
    let params = json!({"thread_id":id,"turn_id":turn});
    let diff = call(&mut ws, "workspace.diff", params.clone()).await;
    assert_eq!(diff["result"], json!([]), "{diff}");
    assert_eq!(
        call(&mut ws, "thread.cancel", params).await.get("result"),
        Some(&Value::Null)
    );
}

#[tokio::test]
async fn git_review_starts_a_checkpointed_turn_and_rollback_preserves_head() {
    let mock = Arc::new(Mock {
        edit_workspace: true,
        ..Mock::default()
    });
    let server = Server::start(mock.clone()).await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    let thread = server.hub.storage.get_thread(&id).unwrap().unwrap();
    let root = std::path::PathBuf::from(thread.workspace_path.unwrap());
    assert!(root.starts_with(server.dir.path()));
    let repo = git2::Repository::init(&root).unwrap();
    let file = root.join("sample.txt");
    std::fs::write(&file, b"first\nbase\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(std::path::Path::new("sample.txt")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let author = git2::Signature::now("Test", "test@example.invalid").unwrap();
    let head = repo
        .commit(Some("HEAD"), &author, &author, "base", &tree, &[])
        .unwrap();
    let original = b"first\r\nlocal edit\r\n";
    std::fs::write(&file, original).unwrap();
    let mut events = server.connect().await;
    assert!(subscribe(&mut events, &id, 0).await.is_empty());
    let response = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"edit"}),
    )
    .await;
    let turn: TurnId = serde_json::from_value(response["result"].clone()).unwrap();
    let mut last = event(&mut events).await;
    while last.event_kind != ThreadEventKind::TurnCompleted {
        last = event(&mut events).await;
    }
    assert_eq!(last.turn_id, turn);
    let checkpoint = server
        .hub
        .storage
        .get_turn_checkpoint(&id, &turn)
        .unwrap()
        .unwrap();
    assert_eq!(checkpoint.seq_before_turn, 0);
    let params = json!({"thread_id":id,"turn_id":turn});
    let missing = call(
        &mut ws,
        "thread.rollback",
        json!({"thread_id":id,"turn_id":"missing"}),
    )
    .await;
    assert_eq!(missing["error"]["code"], 404);
    assert_eq!(std::fs::read(&file).unwrap(), b"first\nchanged\n");
    let diff = call(&mut ws, "workspace.diff", params.clone()).await;
    let entry = &diff["result"][0];
    assert_eq!(entry["new_path"], "sample.txt");
    let lines = entry["hunks"][0]["lines"].as_array().unwrap();
    assert!(lines.iter().any(|line| line["kind"] == "addition"
        && line["new_line"] == 2
        && line["content"] == "changed"));
    let review = json!({
        "thread_id":id,"turn_id":turn,"git_tree_oid":checkpoint.git_tree_oid,
        "annotations":[{"path":"sample.txt","side":"new","start_line":2,"end_line":2,"body_md":"Revise this line"}]
    });
    let response = call(&mut ws, "workspace.submit_review_batch", review).await;
    let second: TurnId = serde_json::from_value(response["result"].clone()).unwrap();
    assert_ne!(second, turn);
    loop {
        let msg = event(&mut events).await;
        assert_eq!(msg.thread_id, id);
        assert_eq!(msg.turn_id, second);
        if msg.event_kind == ThreadEventKind::TurnCompleted {
            break;
        }
    }
    let second_checkpoint = server
        .hub
        .storage
        .get_turn_checkpoint(&id, &second)
        .unwrap()
        .unwrap();
    assert_eq!(second_checkpoint.seq_before_turn, last.seq);
    assert_ne!(second_checkpoint.git_tree_oid, checkpoint.git_tree_oid);
    let prompts = mock.observed.lock().unwrap().clone();
    assert_eq!(prompts[0], "edit");
    assert!(prompts[1].contains("sample.txt (new lines 2-2)\nRevise this line\n    2 | changed"));
    let rollback = call(&mut ws, "thread.rollback", params).await;
    assert_eq!(rollback["result"], json!(checkpoint));
    let rolled_back = event(&mut events).await;
    assert_eq!(rolled_back.event_kind, ThreadEventKind::RolledBack);
    assert_eq!(rolled_back.turn_id, turn);
    assert_eq!(
        rolled_back.payload,
        json!({
            "kind":"rolled_back", "rolled_back_to_turn_id":turn,
            "seq_before_turn":0, "git_tree_oid":checkpoint.git_tree_oid
        })
    );
    assert_eq!(
        subscribe(&mut ws, &id, rolled_back.seq - 1).await,
        [rolled_back]
    );
    assert_eq!(std::fs::read(file).unwrap(), original);
    assert_eq!(repo.head().unwrap().target(), Some(head));
}

#[tokio::test]
async fn shared_workspace_blocks_rollback_prompt_and_review_during_approval() {
    let server = Server::start(Arc::new(Mock {
        edit_workspace: true,
        ..Mock::default()
    }))
    .await;
    let mut ws = server.connect().await;
    let a = server.create(&mut ws).await;
    let root = std::path::PathBuf::from(
        server
            .hub
            .storage
            .get_thread(&a)
            .unwrap()
            .unwrap()
            .workspace_path
            .unwrap(),
    );
    git2::Repository::init(&root).unwrap();
    let mut params = server.create_params();
    params["workspace_path"] = json!(root.join(".git/.."));
    let b = call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone();
    assert!(b.is_string());
    let mut events = server.connect().await;
    assert!(subscribe(&mut events, &a, 0).await.is_empty());
    let turn = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":a,"text":"edit"}),
    )
    .await["result"]
        .clone();
    assert!(turn.is_string());
    while event(&mut events).await.event_kind != ThreadEventKind::TurnCompleted {}
    let mut approver = server.connect().await;
    let running = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":b,"text":"edit before approval"}),
    )
    .await;
    assert!(running["result"].is_string());
    let requests = pending(&mut approver).await;
    assert_eq!(requests[0]["thread_id"], b);
    let file = root.join("pending.txt");
    assert_eq!(std::fs::read(&file).unwrap(), b"in progress");
    let rollback = json!({"thread_id":a,"turn_id":turn});
    for (method, params) in [
        ("thread.rollback", rollback.clone()),
        ("thread.prompt", json!({"thread_id":a,"text":"edit"})),
        (
            "workspace.submit_review_batch",
            json!({"thread_id":a,"turn_id":turn,"git_tree_oid":"HEAD","annotations":[]}),
        ),
    ] {
        let response = call(&mut ws, method, params).await;
        assert_eq!(response["error"]["code"], 409, "{method}: {response}");
        assert!(
            response["error"]["message"]
                .as_str()
                .unwrap()
                .contains(b.as_str().unwrap())
        );
        assert_eq!(std::fs::read(&file).unwrap(), b"in progress");
    }
    let b: ThreadId = serde_json::from_value(b).unwrap();
    let mut live = server.connect().await;
    subscribe(&mut live, &b, 0).await;
    let reply = call(&mut approver, "inbox.resolve_permission", json!({
        "request_id":requests[0]["request_id"],"target_node_id":server.node,"decision":"reject_once"
    })).await;
    assert_eq!(reply.get("result"), Some(&Value::Null));
    loop {
        let msg = next(&mut live).await;
        if msg["params"]["event"]["event_kind"] == "turn_completed" {
            break;
        }
    }
    assert_eq!(
        call(&mut ws, "thread.rollback", rollback).await["result"]["turn_id"],
        turn
    );
}

async fn pending(ws: &mut Client) -> Value {
    loop {
        let msg = next(ws).await;
        if msg["method"] == "event.inbox_updated" {
            return msg["params"]["pending"].clone();
        }
    }
}

#[tokio::test]
async fn reused_acp_ids_cannot_approve_a_later_tool_and_stuck_cancel_drops_the_process() {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    let script = dir.path().join("agent.cjs");
    std::fs::write(
        &script,
        r#"
const assert = require('node:assert/strict');
const fs = require('node:fs');
const sessionId = 'session';
const send = msg => console.log(JSON.stringify({jsonrpc:'2.0', ...msg}));
const ask = id => send({method:'session/request_permission', id, params:{
    sessionId, toolCall:{toolCallId:typeof id, name:'write'},
    options:[{optionId:'yes', name:'Allow', kind:'allow_once'}]
}});
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {method,id,result,params} = JSON.parse(line);
    switch (method) {
        case 'initialize': return send({id,result:{protocolVersion:1}});
        case 'session/new': return send({id,result:{sessionId}});
        case 'session/prompt':
            if (params.prompt[0].text.replace(/^<hitch_skills>.*<\/hitch_skills>\n/, '') === 'next') {
                const previous = Number(fs.readFileSync('cancelled', 'utf8'));
                assert.throws(() => process.kill(previous, 0), {code:'ESRCH'});
                return send({id,result:{stopReason:'end_turn'}});
            }
            return ask(1);
        case undefined:
            assert.equal(result.outcome.optionId, 'yes');
            if (id === 1) return ask('1');
            assert.equal(id, '1');
            return send({method:'session/update',params:{sessionId,update:{
                sessionUpdate:'agent_message_chunk',content:{text:'waiting'}
            }}});
        case 'session/cancel':
            fs.writeFileSync('cancelled', String(process.pid));
            setTimeout(() => process.exit(1), 30000);
            return;
        default: assert.fail(method);
    }
});
"#,
    )
    .unwrap();
    let slot = &mut config.agents.codex;
    slot.enabled = true;
    slot.binary_path = Some("node".into());
    slot.args = vec![script.to_str().unwrap().into()];
    slot.default_model = Some("  ".into());
    slot.default_effort = Some("".into());
    config.save_atomic(&home).unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let mut observer = server.connect().await;
    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();
    assert!(subscribe(&mut observer, &id, 0).await.is_empty());
    let prompt = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"first"}),
    )
    .await;
    let turn = &prompt["result"];
    assert!(turn.is_string(), "{prompt}");
    let resolve = |request: &Value| json!({"request_id":request,"target_node_id":server.node,"decision":"allow_once"});
    let first = pending(&mut observer).await[0]["request_id"].clone();
    assert!(first.is_string());
    let approved = call(&mut ws, "inbox.resolve_permission", resolve(&first)).await;
    assert_eq!(approved.get("result"), Some(&Value::Null));
    let second = loop {
        let requests = pending(&mut observer).await;
        if requests[0]["request_id"].is_string() {
            break requests[0]["request_id"].clone();
        }
    };
    assert_ne!(first, second);
    let late = call(&mut ws, "inbox.resolve_permission", resolve(&first)).await;
    assert_eq!(late["error"]["code"], -32602);
    assert!(
        late["error"]["message"]
            .as_str()
            .unwrap()
            .contains("expired")
    );
    assert_eq!(
        call(&mut ws, "inbox.list", json!({})).await["result"][0]["request_id"],
        second
    );
    let approved = call(&mut ws, "inbox.resolve_permission", resolve(&second)).await;
    assert_eq!(approved.get("result"), Some(&Value::Null));
    loop {
        let msg = next(&mut observer).await;
        if msg["params"]["event"]["event_kind"] == "assistant_delta" {
            assert_eq!(msg["params"]["event"]["payload"]["text"], "waitin");
            break;
        }
    }
    let cancel = call(
        &mut ws,
        "thread.cancel",
        json!({"thread_id":id,"turn_id":turn}),
    )
    .await;
    assert_eq!(cancel.get("result"), Some(&Value::Null));
    // The trailing g can still start a GitHub token until the turn ends.
    let tail = event(&mut observer).await;
    assert_eq!(tail.event_kind, ThreadEventKind::AssistantDelta);
    assert_eq!(tail.payload["text"], "g");
    let end = event(&mut observer).await;
    assert_eq!(end.event_kind, ThreadEventKind::TurnCancelled);
    let history = server.hub.storage.query_events_after(&id, 0, None).unwrap();
    assert_eq!(history.last(), Some(&end));
    let ids: Vec<_> = history
        .iter()
        .filter_map(|e| e.payload.get("request_id"))
        .collect();
    assert_eq!(ids, [&first, &first, &second, &second]);
    assert_eq!(
        server.hub.storage.get_thread(&id).unwrap().unwrap().status,
        ThreadStatus::Cancelled
    );
    let next_turn = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"next"}),
    )
    .await;
    assert!(next_turn["result"].is_string(), "{next_turn}");
    assert_eq!(
        event(&mut observer).await.event_kind,
        ThreadEventKind::TurnStarted
    );
    assert_eq!(
        event(&mut observer).await.event_kind,
        ThreadEventKind::UserMessage
    );
    assert_eq!(
        event(&mut observer).await.event_kind,
        ThreadEventKind::TurnCompleted
    );
}

#[tokio::test]
async fn hot_disable_permission_resolution_and_cancellation_cross_connections() {
    let mock = Arc::new(Mock::default());
    let server = Server::start(mock.clone()).await;
    let mut ws = server.connect().await;
    let mut approver = server.connect().await;
    let id = server.create(&mut ws).await;
    let empty = call(
        &mut ws,
        "thread.set_model",
        json!({"thread_id":id,"adapter":{"slot":"codex"},"model":"  ","effort":""}),
    )
    .await;
    assert_eq!(empty["result"]["last_seq"], 0);
    let result = call(
        &mut ws,
        "thread.set_model",
        json!({"thread_id":id,"adapter":{"slot":"codex"},"model":" model-x ","effort":" "}),
    )
    .await;
    assert_eq!(result["result"]["last_seq"], 1);
    let change = &subscribe(&mut ws, &id, 0).await[0];
    assert_eq!(change.event_kind, ThreadEventKind::ModelChanged);
    assert_eq!(change.payload["model"], "model-x");
    assert_eq!(change.payload["effort"], Value::Null);
    for decision in [
        "reject_once",
        "allow_once",
        "allow_always",
        "cancel_turn",
        "cancel",
    ] {
        let result = call(
            &mut ws,
            "thread.prompt",
            json!({"thread_id":id,"text":"sk-secret12345678"}),
        )
        .await;
        let turn = result["result"].clone();
        assert!(turn.is_string());
        let requests = pending(&mut approver).await;
        assert_eq!(requests[0]["turn_id"], turn);
        assert_eq!(requests[0]["summary"], r#"{"file":"[REDACTED]"}"#);
        assert_eq!(
            call(&mut approver, "inbox.list", json!({})).await["result"],
            requests
        );
        if decision == "reject_once" {
            let rollback = call(
                &mut approver,
                "thread.rollback",
                json!({"thread_id":id,"turn_id":turn}),
            )
            .await;
            assert_eq!(rollback["error"]["code"], 409);
            let settings = call(
                &mut approver,
                "node.settings_get",
                json!({"target_node_id":server.node}),
            )
            .await;
            let mut slot = settings["result"]["agent_configs"][0].clone();
            slot["enabled"] = json!(false);
            let result = call(
                &mut approver,
                "node.settings_patch",
                json!({"target_node_id":server.node,
                "expected_revision":2,"patch":{"agent_configs":[slot]}}),
            )
            .await;
            assert_eq!(result["result"]["config_revision"], 3);
            assert_eq!(
                call(&mut ws, "thread.create", server.create_params()).await["error"]["code"],
                403
            );
            assert_eq!(
                call(
                    &mut approver,
                    "thread.steer",
                    json!({"thread_id":id,"text":"steer"})
                )
                .await["result"],
                Value::Null
            );
        }
        if decision == "cancel" {
            send(
                &mut approver,
                "thread.cancel",
                json!({"thread_id":id,"turn_id":turn}),
            )
            .await;
        } else {
            send(
                &mut approver,
                "inbox.resolve_permission",
                json!({"request_id":requests[0]["request_id"],
                "target_node_id":server.node,"decision":decision,"reason":"review first"}),
            )
            .await;
        }
        let mut reply = false;
        let mut empty = false;
        while !reply || !empty {
            let msg = next(&mut approver).await;
            if msg["id"] == "req" {
                assert_eq!(msg.get("result"), Some(&Value::Null));
                reply = true;
            } else {
                assert_eq!(msg["params"]["pending"], json!([]));
                empty = true;
            }
        }
        loop {
            let msg = next(&mut ws).await;
            assert!(!msg.to_string().contains("sk-secret"));
            let kind = &msg["params"]["event"]["event_kind"];
            if kind == "turn_completed" || kind == "turn_cancelled" {
                assert_eq!(kind == "turn_cancelled", decision.starts_with("cancel"));
                break;
            }
        }
    }
    let events = server.hub.storage.query_events_after(&id, 0, None).unwrap();
    assert!(
        !serde_json::to_string(&events)
            .unwrap()
            .contains("sk-secret")
    );
    assert!(
        events
            .iter()
            .any(|e| e.payload["text"] == "continued [REDACTED]")
    );
    assert_eq!(
        *mock.observed.lock().unwrap(),
        [
            "model-x",
            r#"RejectOnce { reason: Some("review first") }"#,
            "steer",
            "AllowOnce",
            "AllowAlways",
            "CancelTurn",
            "cancel"
        ]
    );
    assert_eq!(
        call(&mut ws, "thread.list", json!({"project_id":"project"})).await["result"][0]["status"],
        "cancelled"
    );
    assert_eq!(
        call(&mut ws, "thread.list", json!({"project_id":"other"})).await["result"],
        json!([])
    );
}

#[tokio::test]
async fn only_committed_provider_keys_are_redacted_without_corrupting_uuids() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    let put = "node.builtin_pi_providers_put";
    let mut params = json!({"target_node_id":server.node,"expected_revision":2,
        "api_keys":{"sample":"rejected-key","unknown":"extra"},
        "providers":[{"name":"sample","base_url":"http://localhost","api":"test","models":[],"has_api_key":false}]});
    assert_eq!(
        call(&mut ws, put, params.clone()).await["error"]["code"],
        -32602
    );
    for key in ["abcde", "-", "------", "      "] {
        params["api_keys"] = json!({"sample":key});
        assert_eq!(
            call(&mut ws, put, params.clone()).await["error"]["code"],
            -32602
        );
        assert!(
            !server
                .dir
                .path()
                .join("runtimes/pi/agent-dir/models.json")
                .exists()
        );
    }
    for (revision, key) in [(2, "stored-key"), (3, "abcdef"), (4, "")] {
        params["expected_revision"] = json!(revision);
        #[cfg(windows)]
        if revision == 3 {
            use std::os::windows::fs::OpenOptionsExt;
            let _deny_replace = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(1)
                .open(server.dir.path().join("runtimes/pi/agent-dir/models.json"))
                .unwrap();
            params["api_keys"] = json!({"sample":"rejected-key"});
            assert_eq!(
                call(&mut ws, put, params.clone()).await["error"]["code"],
                -32603
            );
        }
        params["api_keys"] = json!({"sample":key});
        let written = call(&mut ws, put, params.clone()).await;
        assert_eq!(written["result"]["config_revision"], revision + 1);
        assert_eq!(
            written["result"]["providers"][0]["has_api_key"],
            !key.is_empty()
        );
        let read = call(
            &mut ws,
            "node.builtin_pi_providers_get",
            json!({"target_node_id":server.node}),
        )
        .await;
        assert_eq!(read, written);
        let turn = TurnId("abcdef01-2345-4789-8000-000000000000".into());
        let event = server
            .hub
            .append(
                &id,
                &turn,
                ThreadEventKind::UserMessage,
                &json!({"text":"rejected-key ------ stored-key", "key":key}),
            )
            .unwrap();
        assert_eq!(event.payload["text"], "rejected-key ------ [REDACTED]");
        let persisted = server
            .hub
            .storage
            .query_events_after(&id, event.seq - 1, None)
            .unwrap();
        assert_eq!(persisted[0].turn_id, turn);
        assert_eq!(
            persisted[0].payload["key"],
            if key.is_empty() { "" } else { "[REDACTED]" }
        );
    }
}

#[tokio::test]
async fn split_provider_key_is_redacted_live_and_after_restart() {
    let server = Server::start(Arc::new(Mock {
        edit_workspace: true,
        ..Mock::default()
    }))
    .await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    let put = call(&mut ws, "node.builtin_pi_providers_put", json!({
        "target_node_id":server.node,"expected_revision":2,
        "api_keys":{"sample":"sample-provider-42"},
        "providers":[{"name":"sample","base_url":"http://localhost","api":"test","models":[],"has_api_key":false}]
    })).await;
    assert_eq!(put["result"]["providers"][0]["has_api_key"], true);
    let mut subscriber = server.connect().await;
    assert!(subscribe(&mut subscriber, &id, 0).await.is_empty());
    let prompt = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"stream credentials"}),
    )
    .await;
    assert!(prompt["result"].is_string());
    let mut live = Vec::new();
    loop {
        let next = event(&mut subscriber).await;
        let completed = next.event_kind == ThreadEventKind::TurnCompleted;
        live.push(next);
        if completed {
            break;
        }
    }

    let stored = server.hub.storage.query_events_after(&id, 0, None).unwrap();
    assert_eq!(live, stored);
    drop((ws, subscriber));
    let dir = server.shutdown().await;
    let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    let restarted = Server::bind(dir, state).await;
    let replay = subscribe(&mut restarted.connect().await, &id, 0).await;
    assert_eq!(live, replay);
    for events in [&live, &replay] {
        let stderr = events
            .iter()
            .find(|e| e.event_kind == ThreadEventKind::ToolResult)
            .unwrap();
        assert_eq!(stderr.payload["stderr"], "still running");
        for event in events {
            let payload = event.payload.to_string();
            assert!(!payload.contains("sample-prov") && !payload.contains("ider-42"));
        }
        let mut thought = String::new();
        let mut answer = String::new();
        for event in events {
            match event.event_kind {
                ThreadEventKind::ThoughtDelta => {
                    thought.push_str(event.payload["text"].as_str().unwrap())
                }
                ThreadEventKind::ToolCall => {
                    assert!(thought == "思考🧠：[REDACTED]，[REDACTED]。sk-")
                }
                ThreadEventKind::AssistantDelta => {
                    answer.push_str(event.payload["text"].as_str().unwrap())
                }
                ThreadEventKind::TurnCompleted => {
                    assert_eq!(
                        event.payload["final_text"],
                        "回答：[REDACTED]。[REDACTED]!完成🚀ghp"
                    );
                }
                _ => {}
            }
        }
        assert!(thought == "思考🧠：[REDACTED]，[REDACTED]。sk-");
        assert_eq!(answer, "回答：[REDACTED]。[REDACTED]!完成🚀ghp");
    }
}

#[tokio::test]
async fn pending_delta_precedes_turn_failure_and_cancellation() {
    for (prompt, terminal) in [
        ("stream then fail", ThreadEventKind::TurnFailed),
        ("stream then cancel", ThreadEventKind::TurnCancelled),
    ] {
        let server = Server::start(Arc::default()).await;
        let mut ws = server.connect().await;
        let id = server.create(&mut ws).await;
        let mut subscriber = server.connect().await;
        assert!(subscribe(&mut subscriber, &id, 0).await.is_empty());
        let reply = call(
            &mut ws,
            "thread.prompt",
            json!({"thread_id":id,"text":prompt}),
        )
        .await;
        assert_eq!(
            event(&mut subscriber).await.event_kind,
            ThreadEventKind::TurnStarted
        );
        assert_eq!(
            event(&mut subscriber).await.event_kind,
            ThreadEventKind::UserMessage
        );
        let first = event(&mut subscriber).await;
        assert_eq!(first.event_kind, ThreadEventKind::AssistantDelta);
        assert_eq!(first.payload["text"], "保留🔑");
        if terminal == ThreadEventKind::TurnCancelled {
            let cancel = call(
                &mut ws,
                "thread.cancel",
                json!({"thread_id":id,"turn_id":reply["result"]}),
            )
            .await;
            assert_eq!(cancel.get("result"), Some(&Value::Null));
        }
        let tail = event(&mut subscriber).await;
        assert_eq!(tail.event_kind, ThreadEventKind::AssistantDelta);
        assert_eq!(tail.payload["text"], "ghp");
        assert_eq!(event(&mut subscriber).await.event_kind, terminal);
    }
}

#[tokio::test]
async fn reloaded_provider_keys_redact_legacy_secrets_and_preserve_uuids() {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let agent = home.builtin_pi_agent_dir();
    std::fs::create_dir_all(&agent).unwrap();
    std::fs::write(
        agent.join("models.json"),
        json!({"providers":{
            "legacy":{"apiKey":"abcde"}, "valid":{"apiKey":"abcdef"}
        }})
        .to_string(),
    )
    .unwrap();
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.save_atomic(&home).unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let response = call(&mut ws, "thread.create", server.create_params()).await;
    let id = serde_json::from_value(response["result"]["thread_id"].clone()).unwrap();
    let turn = TurnId("abcdef01-2345-4789-8000-000000000000".into());
    server
        .hub
        .append(
            &id,
            &turn,
            ThreadEventKind::UserMessage,
            &json!(["abcde", "abcdef"]),
        )
        .unwrap();
    let events = server.hub.storage.query_events_after(&id, 0, None).unwrap();
    assert_eq!(events[0].payload, json!(["[REDACTED]", "[REDACTED]"]));
    assert_eq!(events[0].turn_id, turn);
}

#[tokio::test]
async fn oversized_prompt_is_rejected_before_persistence() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    let result = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"x".repeat(8 * 1024 * 1024 - 256)}),
    )
    .await;
    assert_eq!(result["error"]["code"], -32602);
    assert_eq!(result["id"], "req");
    assert!(subscribe(&mut ws, &id, 0).await.is_empty());
    assert_eq!(
        server
            .hub
            .storage
            .get_thread(&id)
            .unwrap()
            .unwrap()
            .last_seq,
        0
    );
}

#[tokio::test]
async fn oversized_history_and_live_events_preserve_subscription_cursor() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    let turn = TurnId("turn".into());
    let payload = json!({"text":"x".repeat(8 * 1024 * 1024)});
    let kind = ThreadEventKind::AssistantDelta;
    server
        .hub
        .storage
        .append_thread_event(&id, &turn, None, kind, &payload, 1)
        .unwrap();
    let normal = server.hub.append(&id, &turn, kind, &json!("next")).unwrap();
    assert!(subscribe(&mut ws, &id, 0).await.is_empty());
    let summary = event(&mut ws).await;
    assert_eq!(summary.thread_id, id);
    assert_eq!(summary.turn_id, turn);
    assert_eq!(summary.event_kind, kind);
    assert_eq!(summary.seq, 1);
    assert_eq!(summary.payload["truncated"], true);
    assert!(summary.payload["original_bytes"].as_u64().unwrap() > 8 * 1024 * 1024);
    assert_eq!(event(&mut ws).await, normal);
    server.hub.append(&id, &turn, kind, &payload).unwrap();
    let live = event(&mut ws).await;
    assert_eq!(live.seq, 3);
    assert_eq!(live.payload["truncated"], true);
    let last = server.hub.append(&id, &turn, kind, &json!("last")).unwrap();
    assert_eq!(event(&mut ws).await, last);
    assert_eq!(subscribe(&mut ws, &id, live.seq).await, [last]);
}

#[tokio::test]
async fn settings_patch_omission_preserves_and_null_clears_slot_values() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let slot = json!({"adapter":{"slot":"codex"},"enabled":true,"label":"Codex"});
    for (revision, fields, model) in [
        (
            1,
            json!({"default_model":"gpt-5","default_effort":"high","binary_path":"codex"}),
            json!("gpt-5"),
        ),
        (2, json!({}), json!("gpt-5")),
        (
            3,
            json!({"default_model":null,"default_effort":null,"binary_path":null}),
            Value::Null,
        ),
    ] {
        let mut patch = slot.clone();
        patch
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let response = call(&mut ws,"node.settings_patch",json!({
            "target_node_id":server.node,"expected_revision":revision,"patch":{"agent_configs":[patch]}
        })).await;
        assert_eq!(response["result"]["config_revision"], revision + 1);
        let updated = &response["result"]["agent_configs"][0];
        assert_eq!(updated.get("default_model"), Some(&model));
        if revision == 3 {
            assert_eq!(updated.get("binary_path"), Some(&Value::Null));
            assert_eq!(updated.get("default_effort"), Some(&Value::Null));
        }
    }
}

#[tokio::test]
async fn provider_endpoint_change_requires_replacement_or_clear() {
    let server = Server::start_with_workspace(Arc::default(), false).await;
    let mut ws = server.connect().await;
    let path = server.dir.path().join("runtimes/pi/agent-dir/models.json");
    let put = "node.builtin_pi_providers_put";
    let mut params = json!({"target_node_id":server.node, "expected_revision":1,
        "api_keys":{"sample":"first-secret"},
        "providers":[{"name":"sample","base_url":"https://one.test/v1","api":"test",
                      "models":[],"has_api_key":false}]});
    assert_eq!(
        call(&mut ws, put, params.clone()).await["result"]["config_revision"],
        2
    );
    let before = std::fs::read(&path).unwrap();
    params["expected_revision"] = json!(2);
    params["providers"][0]["base_url"] = json!("https://two.test/v1");
    for keys in [json!({}), json!({"sample":"first-secret"})] {
        params["api_keys"] = keys;
        let rejected = call(&mut ws, put, params.clone()).await;
        assert_eq!(rejected["error"]["code"], -32602);
        assert!(
            rejected["error"]["message"]
                .as_str()
                .unwrap()
                .contains("base_url")
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
    params["providers"][0]["base_url"] = json!("https://one.test/v1/");
    params["providers"][0]["models"] = json!(["other"]);
    params["api_keys"] = json!({});
    let updated = call(&mut ws, put, params.clone()).await;
    assert_eq!(
        updated["result"]["providers"][0]["models"],
        json!(["other"])
    );
    assert!(
        std::fs::read_to_string(&path)
            .unwrap()
            .contains("first-secret")
    );
    params["expected_revision"] = json!(3);
    params["providers"][0]["base_url"] = json!("https://two.test/v1?path=a");
    params["api_keys"] = json!({"sample":"second-secret"});
    assert_eq!(
        call(&mut ws, put, params.clone()).await["result"]["config_revision"],
        4
    );
    assert!(
        std::fs::read_to_string(&path)
            .unwrap()
            .contains("second-secret")
    );
    params["expected_revision"] = json!(4);
    params["providers"][0]["base_url"] = json!("https://two.test/v1?path=a/");
    params["api_keys"] = json!({});
    assert_eq!(
        call(&mut ws, put, params.clone()).await["error"]["code"],
        -32602
    );
    params["providers"][0]["base_url"] = json!("https://three.test/v1");
    params["api_keys"] = json!({"sample":""});
    assert_eq!(
        call(&mut ws, put, params).await["result"]["providers"][0]["has_api_key"],
        false
    );
    assert!(
        !std::fs::read_to_string(path)
            .unwrap()
            .contains("second-secret")
    );
}

#[tokio::test]
async fn provider_secrets_revision_and_rpc_errors() {
    let server = Server::start_with_workspace(Arc::default(), false).await;
    let mut ws = server.connect().await;
    let node = json!({"target_node_id":server.node});
    let put = "node.builtin_pi_providers_put";
    let mut params = json!({"target_node_id":server.node,"expected_revision":1,"api_keys":{"sample":"test-private-value"},
        "providers":[{"name":"sample","base_url":"http://localhost","api":"test","models":["model"],"has_api_key":false}]});
    let response = call(&mut ws, put, params.clone()).await;
    assert_eq!(response["result"]["config_revision"], 2);
    assert_eq!(response["result"]["providers"][0]["has_api_key"], true);
    assert!(!response.to_string().contains("test-private-value"));
    assert_eq!(
        call(&mut ws, put, params.clone()).await["error"]["code"],
        409
    );
    params["expected_revision"] = json!(2);
    params["api_keys"] = json!({});
    let updated = call(&mut ws, put, params).await;
    assert_eq!(updated["result"]["config_revision"], 3);
    assert_eq!(
        call(&mut ws, "node.builtin_pi_providers_get", node.clone()).await,
        updated
    );
    let disk = std::fs::read_to_string(server.dir.path().join("runtimes/pi/agent-dir/models.json"))
        .unwrap();
    assert!(disk.contains("test-private-value"));
    let date = humantime::format_rfc3339_seconds(std::time::SystemTime::now()).to_string();
    server
        .hub
        .storage
        .record_api_cost(&date[..10], &AdapterKind::BuiltinPi, "sample", 10, 20, 1.25)
        .unwrap();
    let settings = call(&mut ws, "node.settings_get", node.clone()).await;
    assert_eq!(settings["result"]["today_api_spent_usd"], 1.25);
    assert_eq!(
        settings["result"]["builtin_pi_providers"],
        updated["result"]["providers"]
    );
    assert!(!settings.to_string().contains("test-private-value"));
    let probes = call(&mut ws, "node.agents_probe", node.clone()).await;
    assert_eq!(probes["result"].as_array().unwrap().len(), 6);
    assert_eq!(
        call(&mut ws, "node.settings_get", node).await["result"]["agent_probes"],
        probes["result"]
    );
    for (method, params, code) in [
        ("node.settings_get", json!({"target_node_id":"remote"}), 404),
        (
            "workspace.diff",
            json!({"turn_id":"t","thread_id":"t","target_node_id":"remote"}),
            404,
        ),
        (
            "thread.subscribe",
            json!({"after_seq":9007199254740992u64,"thread_id":"t"}),
            -32602,
        ),
        (
            "workspace.diff",
            json!({"turn_id":"t","thread_id":"t"}),
            -32001,
        ),
        ("bad.method", json!({}), -32601),
    ] {
        assert_eq!(call(&mut ws, method, params).await["error"]["code"], code);
    }
    for (input, code) in [("no json", -32700), ("42", -32600)] {
        ws.send(Message::text(input)).await.unwrap();
        assert_eq!(next(&mut ws).await["error"]["code"], code);
    }
}
#[path = "gateway/tool_broker.rs"]
mod tool_broker;
#[path = "gateway/bot_factory.rs"] mod bot_factory;

#[path = "gateway/handoff.rs"]
mod handoff;

#[path = "gateway/orchestration.rs"]
mod orchestration;

#[tokio::test]
async fn websocket_query_requires_a_single_valid_credential() {
    use hitchd_bin::gateway::Runtime;
    let server = Server::start(Arc::default()).await;
    let token = Runtime::read(&HitchHomePaths::new(server.dir.path()))
        .unwrap()
        .cli_token;
    let auth = format!("Bearer {token}");
    for (query, origin, header, expected) in [
        (format!("token={token}"), false, None, 101),
        (format!("token={token}"), true, None, 101),
        ("token=bad".into(), true, None, 401),
        ("token=".into(), true, None, 401),
        (format!("token={token}&token={token}"), true, None, 401),
        (format!("token={token}"), false, Some("Bearer wrong"), 401),
        ("token=bad".into(), false, Some(auth.as_str()), 401),
    ] {
        let mut req = web_request(server.addr);
        *req.uri_mut() = format!("ws://{}/ws?{query}", server.addr).parse().unwrap();
        if !origin {
            req.headers_mut().remove("origin");
        }
        if let Some(value) = header {
            req.headers_mut()
                .insert("authorization", value.parse().unwrap());
        }
        let status = match connect_async(req).await {
            Ok((_, response)) => response.status().as_u16(),
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                response.status().as_u16()
            }
            Err(_) => panic!("unexpected websocket failure"),
        };
        assert_eq!(status, expected);
    }
}

#[tokio::test]
async fn pty_receipt_follows_parse_and_replays_unmounted_service() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    state.pty = None;
    let server = Server::bind(dir, state).await;
    let mut ws = server.connect().await;
    let key = uuid::Uuid::new_v4().to_string();
    for (params, expected) in [
        (json!({}), -32602),
        (
            json!({"target_node_id":server.node,"pty_id":"no-pty"}),
            -32001,
        ),
        (
            json!({"target_node_id":server.node,"pty_id":"no-pty"}),
            -32001,
        ),
    ] {
        ws.send(Message::text(
            json!({"jsonrpc":"2.0","id":"req","method":"pty.kill",
            "request_id":key,"params":params})
            .to_string(),
        ))
        .await
        .unwrap();
        let response = next(&mut ws).await;
        assert_eq!(response["error"]["code"], expected, "{response}");
    }
}

#[path = "gateway/bot_owner.rs"]
mod bot_owner;
#[path = "gateway/tickets.rs"]
mod tickets;
