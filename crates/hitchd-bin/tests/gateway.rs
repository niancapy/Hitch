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

type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct Server {
    addr: SocketAddr,
    node: String,
    hub: Arc<ThreadEventHub>,
    task: tokio::task::JoinHandle<std::io::Result<()>>,
    dir: TempDir,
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
        let node = state.registry.config().node_id.clone();
        state.spawner = spawner;
        let hub = state.hub.clone();
        let server = GatewayServer::bind("127.0.0.1:0".parse().unwrap(), state)
            .await
            .unwrap();
        Self {
            addr: server.local_addr().unwrap(),
            node,
            hub,
            task: tokio::spawn(server.serve()),
            dir,
        }
    }

    async fn connect(&self) -> Client {
        connect_async(format!("ws://{}/ws", self.addr))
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
    let frame = receive(ws).await;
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
    assert_eq!(
        serde_json::from_str::<Value>(health.split_once("\r\n\r\n").unwrap().1).unwrap(),
        json!({"status":"ok","node_id":server.node,"display_name":"Hitch","daemon_version":env!("CARGO_PKG_VERSION")})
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
        if let Some(root) = &self.edit_root {
            self.observed.lock().unwrap().push(text.into());
            std::fs::write(root.join("sample.txt"), b"first\nchanged\n").unwrap();
            return Ok(AcpTurnResult {
                stop_reason: AcpStopReason::EndTurn,
                final_text: "done".into(),
            });
        }
        let tx = tx.unwrap();
        let req = AcpPermissionRequest {
            request_id: "1".into(),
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
            request_id: "1".into(),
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
        Ok(())
    }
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
    assert_eq!(std::fs::read(file).unwrap(), original);
    assert_eq!(repo.head().unwrap().target(), Some(head));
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
async fn hot_disable_permission_resolution_and_cancellation_cross_connections() {
    let mock = Arc::new(Mock::default());
    let server = Server::start(mock.clone()).await;
    let mut ws = server.connect().await;
    let mut approver = server.connect().await;
    let id = server.create(&mut ws).await;
    let result = call(
        &mut ws,
        "thread.set_model",
        json!({"thread_id":id,"adapter":{"slot":"codex"},"model":"model-x"}),
    )
    .await;
    assert_eq!(result["result"]["last_seq"], 1);
    assert_eq!(
        subscribe(&mut ws, &id, 0).await[0].event_kind,
        ThreadEventKind::ModelChanged
    );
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
    assert_eq!(probes["result"].as_array().unwrap().len(), 5);
    assert_eq!(
        call(&mut ws, "node.settings_get", node).await["result"]["agent_probes"],
        probes["result"]
    );
    for (method, params, code) in [
        ("node.settings_get", json!({"target_node_id":"remote"}), 404),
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
