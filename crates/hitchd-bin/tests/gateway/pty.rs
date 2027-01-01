use super::*;
use hitchd_bin::gateway::{PtyAttachSession, PtyGatewayService, RpcResult};
use tokio::sync::broadcast;

const ID: &str = "π";

type OutputSender = broadcast::Sender<(u64, Vec<u8>)>;

struct Terminal {
    id: Mutex<String>,
    input_gate: tokio::sync::Mutex<()>,
    bytes: Mutex<Vec<u8>>,
    output: Mutex<Option<OutputSender>>,
    spawn_gate: tokio::sync::Mutex<()>,
    exits: broadcast::Sender<PtyExitedNotification>,
    clients: Mutex<Vec<String>>,
    cursors: Mutex<Vec<u64>>,
    killed: Mutex<bool>,
}

impl Terminal {
    async fn start(capacity: usize) -> (Server, Arc<Self>, Client) {
        let dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(dir.path());
        let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
        config.agents.codex.enabled = true;
        config.save_atomic(&home).unwrap();
        let mut state = GatewayState::open(home).unwrap();
        let terminal = Arc::new(Self {
            id: Mutex::new(ID.into()),
            input_gate: tokio::sync::Mutex::default(),
            bytes: Mutex::default(),
            output: Mutex::new(Some(broadcast::channel(capacity).0)),
            spawn_gate: Default::default(),
            exits: broadcast::channel(8).0,
            clients: Mutex::default(),
            cursors: Mutex::default(),
            killed: Mutex::default(),
        });
        state.pty = Some(terminal.clone());
        let server = Server::bind(dir, state).await;
        let ws = server.connect().await;
        (server, terminal, ws)
    }

    fn receivers(&self) -> usize {
        self.output
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .receiver_count()
    }

    fn emit(&self, data: &[u8]) {
        let mut bytes = self.bytes.lock().unwrap();
        bytes.extend(data);
        let output = self.output.lock().unwrap();
        let output = output.as_ref().unwrap();
        if output.receiver_count() > 0 {
            output.send((bytes.len() as u64, data.to_vec())).unwrap();
        }
    }
}

#[async_trait]
impl PtyGatewayService for Terminal {
    async fn spawn(&self, p: PtySpawnRequest, client_id: &str) -> RpcResult<PtySessionSummary> {
        let key = match client_id.strip_prefix("mesh:") {
            Some(mesh) => mesh.rsplit_once(':').unwrap().1,
            None => client_id,
        };
        uuid::Uuid::parse_str(key).unwrap();
        self.clients.lock().unwrap().push(client_id.into());
        let _guard = self.spawn_gate.lock().await;
        Ok(PtySessionSummary {
            pty_id: PtySessionId(ID.into()),
            origin_node_id: p.target_node_id,
            session_kind: p.session_kind,
            title: "shell".into(),
            project_id: None,
            mount_id: None,
            cwd: ".".into(),
            cols: p.initial_cols,
            rows: p.initial_rows,
            current_byte_offset: 0,
            running: true,
            exit_code: None,
        })
    }

    async fn list(&self, p: PtyListParams) -> RpcResult<Vec<PtySessionSummary>> {
        assert_eq!(p.running_only, Some(true));
        Ok(vec![])
    }

    async fn attach(&self, p: PtyAttachParams, client_id: &str) -> RpcResult<PtyAttachSession> {
        assert_eq!(p.pty_id.0, *self.id.lock().unwrap());
        let mut clients = self.clients.lock().unwrap();
        if !clients.iter().any(|c| c == client_id) {
            clients.push(client_id.into());
        }
        self.cursors.lock().unwrap().push(p.last_byte_offset);
        let bytes = self.bytes.lock().unwrap();
        let output = self.output.lock().unwrap();
        let output_rx = output
            .as_ref()
            .map_or_else(|| broadcast::channel(1).1, broadcast::Sender::subscribe);
        Ok(PtyAttachSession {
            snapshot: bytes[p.last_byte_offset as usize..].to_vec(),
            current_byte_offset: bytes.len() as u64,
            cols: 80,
            rows: 24,
            running: output.is_some(),
            exit_code: None,
            output_rx,
        })
    }

    async fn detach(&self, id: &PtySessionId, client_id: &str) -> RpcResult<()> {
        assert_eq!(id.0, *self.id.lock().unwrap());
        let mut clients = self.clients.lock().unwrap();
        let Some(index) = clients.iter().position(|c| c == client_id) else {
            return Err(JsonRpcError {
                code: 404,
                message: "Unknown PTY session".into(),
                data: None,
            });
        };
        clients.remove(index);
        Ok(())
    }

    async fn write_input(&self, id: &PtySessionId, client_id: &str, data: &[u8]) -> RpcResult<()> {
        assert_eq!(id.0, ID);
        assert_eq!(self.clients.lock().unwrap().as_slice(), [client_id]);
        let _guard = self.input_gate.lock().await;
        if *self.killed.lock().unwrap() {
            return Err(JsonRpcError {
                code: 409,
                message: "PTY session has exited".into(),
                data: None,
            });
        }
        self.emit(data);
        Ok(())
    }

    async fn resize(&self, p: PtyResizeParams, client_id: &str) -> RpcResult<PtyResizeResult> {
        assert_eq!(self.clients.lock().unwrap().as_slice(), [client_id]);
        Ok(PtyResizeResult {
            cols: p.cols,
            rows: p.rows,
            is_controller: p.take_control == Some(true),
        })
    }

    async fn kill(&self, id: &PtySessionId) -> RpcResult<PtyKillResult> {
        *self.killed.lock().unwrap() = true;
        Ok(PtyKillResult {
            pty_id: id.clone(),
            exit_code: Some(9),
        })
    }

    fn subscribe_exits(&self) -> broadcast::Receiver<PtyExitedNotification> {
        self.exits.subscribe()
    }
}

fn target(server: &Server) -> Value {
    json!({"target_node_id":server.node,"pty_id":ID})
}

async fn attach(server: &Server, ws: &mut Client, last: u64, end: u64) {
    let mut params = target(server);
    params["last_byte_offset"] = json!(last);
    let reply = call(ws, "pty.attach", params).await;
    assert_eq!(
        reply["result"],
        json!({"pty_id":ID,"snapshot_base64":"","current_byte_offset":end,
        "cols":80,"rows":24,"running":true,"exit_code":null})
    );
}

#[tokio::test]
async fn close_during_remote_spawn_releases_late_view() {
    let (_source, local, mut ws) = Terminal::start(8).await;
    let (target, terminal, _) = Terminal::start(8).await;
    mesh::pair(&mut ws, &target).await;
    let gate = terminal.spawn_gate.lock().await;
    send(
        &mut ws,
        "pty.spawn",
        json!({"target_node_id":target.node,
        "session_kind":{"kind":"plain_shell"}, "initial_cols":80,"initial_rows":24,
        "create_new_worktree":false}),
    )
    .await;
    timeout(Duration::from_secs(3), async {
        while terminal.clients.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    ws.close(None).await.unwrap();
    assert!(receive(&mut ws).await.is_close());
    timeout(Duration::from_secs(3), async {
        while local.exits.receiver_count() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("socket task still owns the source view");
    drop(gate);
    timeout(Duration::from_secs(3), async {
        while !terminal.clients.lock().unwrap().is_empty() || terminal.exits.receiver_count() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("spawn-owned target view leaked");
}

#[tokio::test]
async fn remote_exit_follows_all_tail_bytes() {
    let (_source, _, mut ws) = Terminal::start(8).await;
    let (target, terminal, _) = Terminal::start(8).await;
    mesh::pair(&mut ws, &target).await;
    attach(&target, &mut ws, 0, 0).await;
    terminal.emit(b"01234567");
    terminal.emit(b"89abcdef");
    terminal.output.lock().unwrap().take();
    terminal
        .exits
        .send(PtyExitedNotification {
            reason: None,
            origin_node_id: NodeId(target.node.clone()),
            pty_id: PtySessionId(ID.into()),
            exit_code: Some(7),
        })
        .unwrap();
    let mut bytes = Vec::new();
    loop {
        let msg = receive(&mut ws).await;
        if msg.is_binary() {
            bytes.extend_from_slice(&msg.into_data()[13..]);
        } else {
            let event: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            assert_eq!(event["method"], "event.pty_exited");
            assert_eq!(event["params"]["exit_code"], 7);
            assert_eq!(bytes, b"0123456789abcdef");
            break;
        }
    }
}

#[tokio::test]
async fn same_relay_fast_reconnect_invalidates_both_views() {
    use hitchd_mesh::{identity::NodeIdentity, peer_store::PeerTrustStore, relay::MeshRouter};
    let (a, _, mut ws) = Terminal::start(8).await;
    let (c, terminal, mut target_ws) = Terminal::start(8).await;
    mesh::trust_relay_endpoints(&a, &c);
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let identity = Arc::new(NodeIdentity::load_or_generate(&home).unwrap());
    let storage = Arc::new(hitchd_storage::Storage::open(dir.path(), Default::default()).unwrap());
    let peers = Arc::new(PeerTrustStore::open(&home, storage).unwrap());
    let relay = MeshRouter::new(identity, peers.clone(), |_, _| async { unreachable!() });
    for (server, client) in [(&a, &mut ws), (&c, &mut target_ws)] {
        let invite = call(
            client,
            "hosts.advertise_link_create",
            json!({"bind_addr":server.addr.to_string()}),
        )
        .await;
        relay
            .pair(invite["result"]["access_link"].as_str().unwrap())
            .await
            .unwrap();
    }
    let params = json!({"target_node_id":c.node,"pty_id":ID,"last_byte_offset":0});
    timeout(Duration::from_secs(5), async {
        loop {
            let reply = call(&mut ws, "pty.attach", params.clone()).await;
            if reply["result"]["running"] == true {
                break;
            }
            assert_eq!(reply["error"]["code"], 404, "{reply}");
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let id = NodeId(a.node.clone());
    let pin = peers.get_peer(&id).unwrap().unwrap();
    // Keep both edges inside one polling interval even on a slow test host.
    tokio::time::pause();
    let spin = tokio::spawn(async {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(5) {
            tokio::task::yield_now().await;
        }
    });
    peers.remove_peer(&id).unwrap();
    timeout(Duration::from_secs(2), async {
        while relay.route_to(&id).is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    peers.trust_upsert(&pin).unwrap();
    relay.connect_ws(&pin.endpoints[0], &id).await.unwrap();
    spin.abort();
    tokio::time::resume();
    assert_eq!(next(&mut ws).await["params"]["reason"], "disconnected");
    attach(&a, &mut ws, 0, 0).await;
    timeout(Duration::from_secs(2), async {
        while !terminal.clients.lock().unwrap().is_empty() || terminal.receivers() > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("old relay view survived reconnect");
}

#[tokio::test]
async fn relay_disconnect_releases_both_ends_and_invalidates_attached_view() {
    let (a, _, mut ws) = Terminal::start(8).await;
    let (c, terminal, mut target_ws) = Terminal::start(1).await;
    let relay = mesh::node().await;
    mesh::trust_relay_endpoints(&a, &c);
    mesh::pair(&mut ws, &relay).await;
    mesh::pair(&mut target_ws, &relay).await;
    let params = json!({"target_node_id":c.node,"pty_id":ID,"last_byte_offset":0});
    timeout(Duration::from_secs(5), async {
        loop {
            let reply = call(&mut ws, "pty.attach", params.clone()).await;
            if reply["result"]["running"] == true {
                break;
            }
            assert_eq!(reply["error"]["code"], 404, "{reply}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(terminal.clients.lock().unwrap().len(), 1);
    terminal.emit(b"old");
    assert_eq!(&receive(&mut ws).await.into_data()[13..], b"old");
    // Overflow the backend receiver before it can poll again.
    terminal.emit(b"missed");
    terminal.emit(b"live");
    assert_eq!(&receive(&mut ws).await.into_data()[13..], b"missedlive");
    assert_eq!(*terminal.cursors.lock().unwrap(), [0, 3]);
    drop(relay);
    let event = next(&mut ws).await;
    assert_eq!(event["method"], "event.pty_exited");
    assert_eq!(
        event["params"],
        json!({"origin_node_id":c.node,"pty_id":ID,
        "exit_code":null,"reason":"disconnected"})
    );
    // This socket can reuse the same PTY id on a different node.
    attach(&a, &mut ws, 0, 0).await;
    timeout(Duration::from_secs(3), async {
        while !terminal.clients.lock().unwrap().is_empty() || terminal.receivers() > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!*terminal.killed.lock().unwrap());
}

#[tokio::test]
async fn peer_view_limit_and_per_view_output_replay() {
    use hitchd_mesh::{
        identity::NodeIdentity,
        peer_store::PeerTrustStore,
        relay::MeshRouter,
        transport::{MeshFrame, StreamDir},
    };
    let (target, terminal, mut ws) = Terminal::start(1).await;
    let invite = call(
        &mut ws,
        "hosts.advertise_link_create",
        json!({"bind_addr":target.addr.to_string()}),
    )
    .await;
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let identity = Arc::new(NodeIdentity::load_or_generate(&home).unwrap());
    let storage = Arc::new(hitchd_storage::Storage::open(dir.path(), Default::default()).unwrap());
    let peers = Arc::new(PeerTrustStore::open(&home, storage).unwrap());
    let router = MeshRouter::new(identity, peers, |_, _| async {
        panic!("unexpected request")
    });
    let node = router
        .pair(invite["result"]["access_link"].as_str().unwrap())
        .await
        .unwrap();
    let request = |key: uuid::Uuid, last_byte_offset| JsonRpcRequest {
        jsonrpc: JsonRpcVersion::V2,
        id: JsonRpcId::String(key.to_string()),
        call: RpcCall::PtyAttach(PtyAttachParams {
            target_node_id: node.clone(),
            pty_id: PtySessionId(ID.into()),
            last_byte_offset,
        }),
    };
    let mut frames = router.subscribe();
    let stalled = uuid::Uuid::new_v4();
    let healthy = uuid::Uuid::new_v4();
    for key in [stalled, healthy] {
        assert!(matches!(
            router.route_rpc(&node, request(key, 0)).await.unwrap(),
            JsonRpcResponse::Success(_)
        ));
    }
    terminal.emit(b"first");
    let mut seen = Vec::new();
    timeout(Duration::from_secs(4), async {
        while seen.len() < 3 {
            let (route, frame) = frames.recv().await.unwrap();
            let MeshFrame::PtyBinary {
                pty_id,
                stream_dir: StreamDir::Output,
                payload,
            } = frame
            else {
                continue;
            };
            let key = uuid::Uuid::from_slice(&payload[..16]).unwrap();
            assert_eq!(&payload[16..], b"\0\0\0\0\0\0\0\x05first");
            if key == healthy || seen.contains(&key) {
                let ack = json!({"view":key.to_string(),"pty_id":pty_id,"output_ack":5});
                router.reply_stream(&route, MeshFrame::Event(ack)).unwrap();
            }
            seen.push(key);
        }
    })
    .await
    .unwrap();
    assert_eq!(seen.iter().filter(|key| **key == stalled).count(), 2);
    assert_eq!(seen.iter().filter(|key| **key == healthy).count(), 1);
    for _ in 2..128 {
        let result = router
            .route_rpc(&node, request(uuid::Uuid::new_v4(), 5))
            .await
            .unwrap();
        assert!(matches!(result, JsonRpcResponse::Success(_)));
    }
    assert!(matches!(
        router.route_rpc(&node, request(healthy, 5)).await.unwrap(),
        JsonRpcResponse::Success(_)
    ));
    let response = router
        .route_rpc(&node, request(uuid::Uuid::new_v4(), 5))
        .await
        .unwrap();
    let JsonRpcResponse::Failure(failure) = response else {
        panic!("peer bypassed view limit")
    };
    assert_eq!(failure.error.code, -32000);
    assert!(
        failure
            .error
            .message
            .contains("Too many terminal subscriptions")
    );
    assert_eq!(terminal.clients.lock().unwrap().len(), 128);
    drop(router);
    timeout(Duration::from_secs(3), async {
        while !terminal.clients.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn preferences_validate_and_survive_gateway_restart() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let mut prefs = call(&mut ws, "prefs.ui_surface_get", json!({})).await["result"].take();
    assert_eq!(prefs["default_worker_surface"], "chat");
    prefs["default_worker_surface"] = json!("terminal");
    prefs["terminal_font_family"] = json!("Consolas");
    prefs["terminal_font_size"] = json!(17);
    prefs["terminal_line_height"] = json!(1.5);
    assert_eq!(
        call(&mut ws, "prefs.ui_surface_put", json!({"prefs":prefs})).await["result"],
        prefs
    );
    for (key, value) in [
        ("terminal_font_family", json!(" ")),
        ("terminal_font_size", json!(0)),
        ("terminal_line_height", json!(99)),
    ] {
        let mut invalid = prefs.clone();
        invalid[key] = value;
        assert_eq!(
            call(&mut ws, "prefs.ui_surface_put", json!({"prefs":invalid})).await["error"]["code"],
            -32602
        );
    }
    drop(ws);
    let dir = server.shutdown().await;
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    state.pty = None;
    let restarted = Server::bind(dir, state).await;
    let mut ws = restarted.connect().await;
    assert_eq!(
        call(&mut ws, "prefs.ui_surface_get", json!({})).await["result"],
        prefs
    );
    assert_eq!(
        call(
            &mut ws,
            "pty.list",
            json!({"target_node_id":restarted.node})
        )
        .await["error"]["code"],
        -32001
    );
}

#[tokio::test]
async fn binary_echo_and_local_rpc_routing() {
    let (server, terminal, mut ws) = Terminal::start(8).await;
    assert_eq!(
        call(&mut ws, "pty.list", json!({"target_node_id":"elsewhere"})).await["error"]["code"],
        404
    );
    let spawn = json!({"target_node_id":server.node,"session_kind":{"kind":"plain_shell"},
        "initial_cols":80,"initial_rows":24,"create_new_worktree":false});
    assert_eq!(
        call(&mut ws, "pty.spawn", spawn).await["result"]["pty_id"],
        ID
    );
    attach(&server, &mut ws, 0, 0).await;
    let mut oversized = vec![1, 0, 2, 0xcf, 0x80];
    oversized.resize(5 + 256 * 1024 + 1, 0);
    let mut long_id = vec![1, 1, 1];
    long_id.resize(261, b'a');
    for bytes in [
        vec![],
        vec![2, 0, 2, 0xcf, 0x80, 1],
        vec![1, 0, 0, 1],
        vec![1, 0, 4, 1],
        vec![1, 0, 1, 0xff, 1],
        long_id,
        oversized,
    ] {
        ws.send(Message::binary(bytes)).await.unwrap();
    }
    ws.send(Message::binary(vec![1, 0, 2, 0xcf, 0x80, 0, 0xff, 0x1b]))
        .await
        .unwrap();
    assert_eq!(
        receive(&mut ws).await,
        Message::binary(vec![
            1, 0, 2, 0xcf, 0x80, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0xff, 0x1b
        ])
    );
    let mut resize = target(&server);
    resize["cols"] = json!(111);
    resize["rows"] = json!(33);
    resize["take_control"] = json!(true);
    assert_eq!(
        call(&mut ws, "pty.resize", resize).await["result"],
        json!({"cols":111,"rows":33,"is_controller":true})
    );
    assert_eq!(
        call(
            &mut ws,
            "pty.list",
            json!({"target_node_id":server.node,"running_only":true})
        )
        .await["result"],
        json!([])
    );
    assert_eq!(
        call(&mut ws, "pty.detach", target(&server))
            .await
            .get("result"),
        Some(&Value::Null)
    );
    assert!(terminal.clients.lock().unwrap().is_empty());
    assert!(!*terminal.killed.lock().unwrap());
    assert_eq!(
        call(&mut ws, "pty.kill", target(&server)).await["result"]["exit_code"],
        9
    );
    assert!(*terminal.killed.lock().unwrap());
}

#[tokio::test]
async fn detach_expired_sessions_releases_all_subscription_slots() {
    let (server, terminal, mut ws) = Terminal::start(8).await;
    for index in 0..150 {
        let id = format!("expired-{index}");
        *terminal.id.lock().unwrap() = id.clone();
        let params = json!({"target_node_id":server.node,"pty_id":id});
        let mut attach = params.clone();
        attach["last_byte_offset"] = json!(0);
        let attached = call(&mut ws, "pty.attach", attach).await;
        assert_eq!(attached["result"]["pty_id"], id, "{attached}");
        terminal.clients.lock().unwrap().clear();
        let detached = call(&mut ws, "pty.detach", params).await;
        assert_eq!(detached.get("result"), Some(&Value::Null), "{detached}");
    }
    timeout(Duration::from_secs(1), async {
        while terminal.receivers() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn confirmed_input_replies_by_request_id_and_counts_utf8_bytes() {
    let (server, terminal, mut ws) = Terminal::start(8).await;
    let params = json!({"pty_id":ID,"data":"中!"});
    let detached = call(&mut ws, "pty.write_input", params.clone()).await;
    assert_eq!(detached["error"]["code"], 409, "{detached}");

    attach(&server, &mut ws, 0, 0).await;
    let remote = json!({"target_node_id":"elsewhere","pty_id":ID,"data":"wrong terminal"});
    assert_eq!(
        call(&mut ws, "pty.write_input", remote).await["error"]["code"],
        404
    );
    let oversized = json!({"pty_id":ID,"data":"x".repeat(256 * 1024 + 1)});
    let rejected = call(&mut ws, "pty.write_input", oversized).await;
    assert_eq!(rejected["error"]["code"], 429, "{rejected}");
    let blocked = terminal.input_gate.lock().await;
    let expired = call(&mut ws, "pty.write_input", params.clone()).await;
    assert_eq!(expired["error"]["code"], 408, "{expired}");
    drop(blocked);

    let written = call(&mut ws, "pty.write_input", params.clone()).await;
    assert_eq!(written["result"], json!({"written_bytes":4}));
    assert_eq!(&receive(&mut ws).await.into_data()[13..], "中!".as_bytes());
    call(&mut ws, "pty.kill", target(&server)).await;
    let exited = call(&mut ws, "pty.write_input", params).await;
    assert_eq!(exited["error"]["code"], 409, "{exited}");
    assert_eq!(exited["error"]["message"], "PTY session has exited");
    assert_eq!(*terminal.bytes.lock().unwrap(), "中!".as_bytes());
}

#[tokio::test]
async fn stalled_input_reports_each_failure_and_keeps_kill_and_ping_responsive() {
    let (server, terminal, mut ws) = Terminal::start(8).await;
    attach(&server, &mut ws, 0, 0).await;
    let blocked = terminal.input_gate.lock().await;
    let input = Message::binary(vec![1, 0, 2, 0xcf, 0x80, 42]);
    for _ in 0..40 {
        ws.send(input.clone()).await.unwrap();
    }
    ws.send(Message::Ping(vec![7].into())).await.unwrap();
    send(&mut ws, "pty.kill", target(&server)).await;
    let data = json!({"pty_id":ID,"kind":"pty_input_failed"});
    let mut errors = Vec::new();
    let (mut pong, mut killed) = (false, false);
    timeout(Duration::from_millis(500), async {
        while !pong || !killed || errors.len() < 40 {
            match receive(&mut ws).await {
                Message::Pong(bytes) => {
                    assert_eq!(&bytes[..], &[7]);
                    pong = true;
                }
                Message::Text(text) => {
                    let reply: Value = serde_json::from_str(&text).unwrap();
                    if reply["id"] == "req" {
                        assert_eq!(reply["result"]["exit_code"], 9);
                        killed = true;
                    } else {
                        assert_eq!(reply.get("id"), Some(&Value::Null));
                        assert_eq!(reply["error"]["data"], data);
                        errors.push(reply["error"]["code"].as_i64().unwrap());
                    }
                }
                other => panic!("unexpected frame {other:?}"),
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(errors.len(), 40);
    assert!(errors.contains(&429));
    assert!(errors.contains(&408));
    drop(blocked);
    ws.send(input).await.unwrap();
    let exited = next(&mut ws).await;
    assert_eq!(exited["error"]["code"], 409);
    assert_eq!(exited["error"]["data"], data);
}

#[tokio::test]
async fn input_requires_an_attached_view_even_after_spawn() {
    let (server, terminal, mut ws) = Terminal::start(8).await;
    let spawn = json!({"target_node_id":server.node,"session_kind":{"kind":"plain_shell"},
        "initial_cols":80,"initial_rows":24,"create_new_worktree":false});
    assert_eq!(
        call(&mut ws, "pty.spawn", spawn).await["result"]["pty_id"],
        ID
    );
    ws.send(Message::binary(vec![1, 0, 2, 0xcf, 0x80, 42]))
        .await
        .unwrap();
    send(&mut ws, "pty.kill", target(&server)).await;
    let reply = next(&mut ws).await;
    assert_eq!(reply["error"]["code"], 409);
    assert_eq!(
        reply["error"]["data"],
        json!({"pty_id":ID,"kind":"pty_input_failed"})
    );
    assert!(terminal.bytes.lock().unwrap().is_empty());
    assert_eq!(next(&mut ws).await["result"]["exit_code"], 9);
}

#[tokio::test]
async fn disconnect_detaches_reconnect_replays_and_exit_reaches_online_sockets() {
    let (server, terminal, mut ws) = Terminal::start(8).await;
    attach(&server, &mut ws, 0, 0).await;
    let first = terminal.clients.lock().unwrap()[0].clone();
    terminal.emit(b"old");
    assert_eq!(&receive(&mut ws).await.into_data()[13..], b"old");
    drop(ws);
    timeout(Duration::from_secs(3), async {
        while !terminal.clients.lock().unwrap().is_empty() || terminal.receivers() > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!*terminal.killed.lock().unwrap());
    terminal.emit(b"missed");
    let mut ws = server.connect().await;
    attach(&server, &mut ws, 3, 9).await;
    assert_ne!(terminal.clients.lock().unwrap()[0], first);
    assert_eq!(
        &receive(&mut ws).await.into_data()[5..],
        b"\0\0\0\0\0\0\0\x09missed"
    );
    terminal
        .output
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .send((9, b"missed".to_vec()))
        .unwrap();
    terminal.emit(b"live");
    assert_eq!(
        &receive(&mut ws).await.into_data()[5..],
        b"\0\0\0\0\0\0\0\x0dlive"
    );
    let mut observer = server.connect().await;
    call(&mut observer, "prefs.ui_surface_get", json!({})).await;
    let event = PtyExitedNotification {
        reason: None,
        origin_node_id: NodeId(server.node.clone()),
        pty_id: PtySessionId(ID.into()),
        exit_code: Some(7),
    };
    terminal.exits.send(event.clone()).unwrap();
    for client in [&mut ws, &mut observer] {
        assert_eq!(
            next(client).await,
            json!({"jsonrpc":"2.0","method":"event.pty_exited","params":event})
        );
    }
}

#[tokio::test]
async fn detach_discards_queued_frames_before_reattach() {
    let (server, terminal, mut ws) = Terminal::start(64).await;
    attach(&server, &mut ws, 0, 0).await;
    let block = vec![42; 128 * 1024];
    for _ in 0..64 {
        terminal.emit(&block);
    }
    send(&mut ws, "pty.detach", target(&server)).await;
    let mut received = 0;
    loop {
        match receive(&mut ws).await {
            Message::Binary(_) => received += 1,
            Message::Text(text) => {
                let reply: Value = serde_json::from_str(&text).unwrap();
                assert_eq!(reply, json!({"jsonrpc":"2.0","id":"req","result":null}));
                break;
            }
            _ => panic!("unexpected frame"),
        }
    }
    assert!(received < 64);
    assert!(terminal.clients.lock().unwrap().is_empty());
    let end = 8 * 1024 * 1024;
    attach(&server, &mut ws, end, end).await;
    terminal.emit(b"new");
    assert_eq!(
        &receive(&mut ws).await.into_data()[5..],
        b"\0\0\0\0\0\x80\0\x03new"
    );
}

#[tokio::test]
async fn lag_replays_from_last_delivered_offset_and_splits_large_snapshots() {
    let (server, terminal, mut ws) = Terminal::start(1).await;
    attach(&server, &mut ws, 0, 0).await;
    terminal.emit(b"a");
    assert_eq!(&receive(&mut ws).await.into_data()[13..], b"a");
    // No yield on this single-thread runtime until the broadcast buffer has overflowed.
    terminal.emit(&vec![42; 256 * 1024]);
    terminal.emit(b"b");
    let chunk = receive(&mut ws).await.into_data();
    assert_eq!(&chunk[5..13], &[0, 0, 0, 0, 0, 4, 0, 1]);
    assert_eq!(&chunk[13..], vec![42; 256 * 1024]);
    assert_eq!(
        &receive(&mut ws).await.into_data()[5..],
        b"\0\0\0\0\0\x04\0\x02b"
    );
    assert_eq!(*terminal.cursors.lock().unwrap(), [0, 1]);
    terminal.emit(b"c");
    assert_eq!(&receive(&mut ws).await.into_data()[13..], b"c");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pty_flood_keeps_pong_and_preferences_responsive() {
    let (server, terminal, mut ws) = Terminal::start(128).await;
    attach(&server, &mut ws, 0, 0).await;
    let block = vec![42; 128 * 1024];
    for _ in 0..96 {
        terminal.emit(&block);
    }
    assert!(receive(&mut ws).await.is_binary());
    let start = Instant::now();
    ws.send(Message::Ping(vec![7, 8].into())).await.unwrap();
    send(&mut ws, "prefs.ui_surface_get", json!({})).await;
    let (mut pong, mut prefs, mut count) = (false, false, 1);
    while !pong || !prefs {
        match receive(&mut ws).await {
            Message::Pong(bytes) => {
                assert_eq!(&bytes[..], &[7, 8]);
                pong = true;
            }
            Message::Text(text) => {
                let value: Value = serde_json::from_str(&text).unwrap();
                assert_eq!(value["id"], "req");
                assert_eq!(value["result"]["default_worker_surface"], "chat");
                prefs = true;
            }
            Message::Binary(_) => count += 1,
            _ => panic!("unexpected frame"),
        }
    }
    let elapsed = start.elapsed();
    eprintln!("PTY controls after {count} of 96 frames in {elapsed:?}");
    assert!(elapsed < Duration::from_millis(500));
    assert!(count < 96);
    for index in count + 1..=96 {
        let frame = receive(&mut ws).await.into_data();
        assert_eq!(&frame[5..13], &(index as u64 * 128 * 1024).to_be_bytes());
    }
    assert_eq!(
        call(&mut ws, "pty.detach", target(&server)).await["result"],
        Value::Null
    );
}

#[tokio::test]
async fn pty_remove_does_not_need_a_second_exit_to_release_a_replayed_view() {
    let (_source, _, mut ws) = Terminal::start(8).await;
    let (host, terminal, _) = Terminal::start(8).await;
    mesh::pair(&mut ws, &host).await;
    terminal.emit(b"tail");
    terminal.output.lock().unwrap().take();
    let mut params = target(&host);
    params["last_byte_offset"] = json!(0);
    let reply = call(&mut ws, "pty.attach", params).await;
    assert_eq!(reply["result"]["running"], false, "{reply}");
    assert!(receive(&mut ws).await.into_data().ends_with(b"tail"));
    timeout(Duration::from_secs(2), async {
        while !terminal.clients.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("host kept a view after the final replay acknowledgement");
}
