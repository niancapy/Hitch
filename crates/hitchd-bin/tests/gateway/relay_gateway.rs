use super::*;
use hitchd_relay::{
    auth::Auth,
    server::{Config, router},
};

#[tokio::test]
async fn dedicated_mesh_port_is_singleton_and_never_serves_control() {
    let server = node().await;
    let home = HitchHomePaths::new(server.dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.listen_addr = server.addr.to_string();
    config.save_atomic(&home).unwrap();
    let mut port = None;
    for _ in 0..2 {
        use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
        let result = spawn_and_capture(
            ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
                .args(["service", "ensure-running", "--print-mesh-port", "--home"])
                .arg(server.dir.path()),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let value: Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(value["v"], 1);
        assert_eq!(value["node_id"], server.node);
        let actual = u16::try_from(value["mesh_port"].as_u64().unwrap()).unwrap();
        assert_ne!(actual, server.addr.port());
        assert_eq!(*port.get_or_insert(actual), actual);
        for path in ["ws", "local/trust/x"] {
            let err = connect_async(format!("ws://127.0.0.1:{actual}/{path}"))
                .await
                .unwrap_err();
            assert!(
                matches!(err,tokio_tungstenite::tungstenite::Error::Http(res) if res.status()==404)
            );
        }
        connect_async(format!("ws://127.0.0.1:{actual}/mesh"))
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn ssh_transport_revision_and_address_change() {
    let server = node().await;
    let mut ws = server.connect().await;
    let mut target = json!({"target_id":"box","source":{"kind":"manual"},"label":"dev","hostname":"example.invalid",
        "username":"tester","port":22,"use_multiplexing":false,"reconnect_on_launch":false,"connection_state":{"status":"disconnected"}});
    call(&mut ws, "hosts.ssh_target_upsert", json!({"target":target})).await;
    let params = json!({"target_id":"box","expected_revision":0,"mode":"ssh_forward"});
    let changed = call(&mut ws, "hosts.ssh_transport_set", params.clone()).await;
    assert_eq!(changed["result"]["transport_revision"], 1, "{changed}");
    assert_eq!(
        call(&mut ws, "hosts.ssh_transport_set", params).await["error"]["code"],
        409
    );
    let list = call(&mut ws, "hosts.list", json!({})).await;
    assert_eq!(
        list["result"]["ssh_targets"][0]["transport_mode"],
        "ssh_forward"
    );
    target["hostname"] = json!("new.invalid");
    call(&mut ws, "hosts.ssh_target_upsert", json!({"target":target})).await;
    let list = call(&mut ws, "hosts.list", json!({})).await;
    assert_eq!(list["result"]["ssh_targets"][0]["transport_revision"], 0);
}

#[tokio::test]
async fn blind_relay_pair_oplog_pty_and_revoke() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("ws://{}", proxy.local_addr().unwrap());
    let (cut, mut interrupted) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        let (mut agent, _) = proxy.accept().await.unwrap();
        let mut upstream = TcpStream::connect(addr).await.unwrap();
        tokio::spawn(async move {
            tokio::select! {
                _=&mut interrupted=>{},
                result=tokio::io::copy_bidirectional(&mut agent,&mut upstream)=>panic!("early disconnect {result:?}"),
            }
        });
        loop {
            let (mut stream, _) = proxy.accept().await.unwrap();
            let mut upstream = TcpStream::connect(addr).await.unwrap();
            tokio::spawn(async move {
                let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
            });
        }
    });
    let mut config = Config::new(Auth::new(None, Some("shared-test-key".into())).unwrap());
    config.window = 65536;
    tokio::spawn(async move {
        axum::serve(listener, router(config).unwrap())
            .await
            .unwrap()
    });
    let (a, b) = (node().await, node().await);
    let mut desktop = a.connect().await;
    let mut client = b.connect().await;
    let configured = call(
        &mut desktop,
        "hosts.relay_configure",
        json!({"enabled":true,"origin":origin,"credential":"shared-test-key"}),
    )
    .await;
    assert_eq!(
        configured["result"]["relay_status"], "registered",
        "{configured}"
    );
    let invite =
        call(&mut desktop, "hosts.relay_invite", json!({})).await["result"]["invitation"].clone();
    use hitchd_mesh::oplog::MeshOplogStore;
    let mut left = MeshOplogStore::open(
        a.dir.path(),
        &a.hub.storage,
        NodeId(a.node.clone()),
        Default::default(),
    )
    .unwrap();
    left.record_local_op(
        "project",
        "relay-test",
        "upsert",
        json!({"name":"relay-test"}),
    )
    .unwrap();
    let right = MeshOplogStore::open(
        b.dir.path(),
        &b.hub.storage,
        NodeId(b.node.clone()),
        Default::default(),
    )
    .unwrap();
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut request = format!(
        "{origin}/c/{}/session?kid={}",
        invite["routing_token"].as_str().unwrap(),
        invite["kid"].as_str().unwrap()
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("Sec-WebSocket-Protocol", "hitch-relay.v1".parse().unwrap());
    let mut attacker = connect_async(request).await.unwrap().0;
    let opened: Value =
        serde_json::from_str(receive(&mut attacker).await.to_text().unwrap()).unwrap();
    let id = opened["id"].as_str().unwrap();
    receive(&mut attacker).await;
    attacker
        .send(Message::binary(
            hitchd_relay::protocol::encode_data(
                id,
                0,
                br#"{"jsonrpc":"2.0","method":"hosts.list","id":1}"#,
            )
            .unwrap(),
        ))
        .await
        .unwrap();
    loop {
        match receive(&mut attacker).await {
            Message::Close(_) => break,
            Message::Text(text) => {
                assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["type"], "ack")
            }
            _ => panic!("plaintext elicited data"),
        }
    }
    assert_eq!(
        call(&mut desktop, "hosts.list", json!({})).await["result"]["servers"],
        json!([])
    );
    let mut wrong = invite.clone();
    wrong["role"] = json!("web");
    assert!(
        call(&mut client, "hosts.relay_pair", json!({"invitation":wrong}))
            .await
            .get("error")
            .is_some()
    );
    let result = call(
        &mut client,
        "hosts.relay_pair",
        json!({"invitation":invite}),
    )
    .await;
    assert_eq!(result["result"]["node_id"], a.node, "{result}");
    assert_eq!(result["result"]["active_path"], "blind_relay");
    let list = call(&mut desktop, "hosts.list", json!({})).await;
    assert_eq!(list["result"]["servers"][0]["online"], true);
    for secret in ["shared-test-key", "routing_token", "psk", "nonce"] {
        assert!(!list.to_string().contains(secret));
    }
    timeout(Duration::from_secs(4), async {
        while right
            .export_ops_since(&Default::default(), 10)
            .unwrap()
            .is_empty()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let shell = if cfg!(windows) { "cmd.exe" } else { "/bin/sh" };
    let spawned=call(&mut client,"pty.spawn",json!({
        "target_node_id":a.node,"cwd":a.dir.path(),"create_new_worktree":false,
        "session_kind":{"kind":"plain_shell","shell_override":shell},"initial_cols":120,"initial_rows":30
    })).await;
    let id = spawned["result"]["pty_id"].as_str().unwrap();
    let target = json!({"target_node_id":a.node,"pty_id":id});
    let mut attach = target.clone();
    attach["last_byte_offset"] = json!(0);
    assert_eq!(
        call(&mut client, "pty.attach", attach).await["result"]["running"],
        true
    );
    let mut cursor = 0;
    input(&mut client, id, "echo READY").await;
    output_until(&mut client, id, &mut cursor, "READY").await;
    cut.send(()).unwrap();
    input(&mut client, id, "node -e \"console.log(12345+67890)\"").await;
    output_until(&mut client, id, &mut cursor, "80235").await;
    let mut client = b.connect().await;
    assert_eq!(
        call(&mut client, "pty.kill", target).await["result"]["pty_id"],
        id
    );
    check_transfer(&a, &b, a.connect().await).await;
    let pty = json!({"target_node_id":a.node});
    assert!(
        call(&mut client, "pty.list", pty.clone())
            .await
            .get("result")
            .is_some()
    );
    assert!(
        call(
            &mut desktop,
            "hosts.relay_revoke",
            json!({"node_id":b.node})
        )
        .await
        .get("result")
        .is_some()
    );
    assert!(
        call(&mut client, "pty.list", pty)
            .await
            .get("error")
            .is_some()
    );
}

#[tokio::test]
async fn managed_forward_conflict_redial_and_stop() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    use hitchd_mesh::ssh_scanner::SshConfigScanner;
    let b = node().await;
    let home = HitchHomePaths::new(b.dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.listen_addr = b.addr.to_string();
    config.save_atomic(&home).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    let remote = b.dir.clone();
    let ports = Arc::new(Mutex::new(Vec::new()));
    let starts = ports.clone();
    let stop = dir.path().join("interrupt");
    let interrupt = stop.clone();
    let control = b.addr.port();
    state.ssh_bridge = Arc::new(move |spec| {
        let args: Vec<_> = spec.args.iter().map(|v| v.to_str().unwrap()).collect();
        if args.last().unwrap().ends_with("--print-mesh-port") {
            return ManagedChild::spawn(
                ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
                    .args(["service", "ensure-running", "--print-mesh-port", "--home"])
                    .arg(remote.path()),
            );
        }
        assert_eq!(
            &args[..12],
            &[
                "-F",
                "none",
                "-N",
                "-T",
                "-oBatchMode=yes",
                "-oStrictHostKeyChecking=yes",
                "-oExitOnForwardFailure=yes",
                "-oConnectTimeout=15",
                "-oServerAliveInterval=15",
                "-oServerAliveCountMax=3",
                "-oControlPath=none",
                "-oForwardAgent=no"
            ]
        );
        assert_eq!(args[12], "-L");
        assert_eq!(&args[14..], &["-p", "2201", "--", "tester@box.invalid"]);
        let pair: Vec<_> = args[13].split(':').collect();
        assert_eq!((pair[0], pair[2]), ("127.0.0.1", "127.0.0.1"));
        assert_ne!(pair[3].parse::<u16>().unwrap(), control);
        let mut starts = starts.lock().unwrap();
        starts.push(pair[1].parse::<u16>().unwrap());
        if starts.len() == 1 {
            return ManagedChild::spawn(ManagedCommandSpec::new("node").args([
                "-e",
                "console.error('bind: Address already in use');process.exit(255)",
            ]));
        }
        ManagedChild::spawn(ManagedCommandSpec::new("node").args(["-e",r#"
const net=require('net'), fs=require('fs');
net.createServer(socket=>{
  const remote=net.connect(+process.argv[2],'127.0.0.1');
  socket.pipe(remote).pipe(socket);
  socket.on('error',()=>remote.destroy());
  remote.on('error',()=>socket.destroy());
}).listen(+process.argv[1],'127.0.0.1');
setInterval(()=>{if(fs.existsSync(process.argv[3])){fs.unlinkSync(process.argv[3]);process.exit(1)}},20);
"#,pair[1],pair[3]]).arg(&interrupt))
    });
    let a = Server::bind(dir, state).await;
    trust_relay_endpoints(&a, &b);
    let mut ws = a.connect().await;
    let target = json!({"target_id":"box","source":{"kind":"manual"},"label":"dev","hostname":"box.invalid",
        "username":"tester","port":2201,"use_multiplexing":false,"reconnect_on_launch":true,"connection_state":{"status":"disconnected"}});
    call(&mut ws, "hosts.ssh_target_upsert", json!({"target":target})).await;
    let scanner = SshConfigScanner::open(a.dir.path(), &a.hub.storage).unwrap();
    scanner
        .bind_remote_node("box", &NodeId(b.node.clone()), "v", 1)
        .unwrap();
    let changed = call(
        &mut ws,
        "hosts.ssh_transport_set",
        json!({"target_id":"box","mode":"ssh_forward","expected_revision":0}),
    )
    .await;
    assert_eq!(changed["result"]["transport_revision"], 1, "{changed}");
    for count in [2, 3] {
        timeout(Duration::from_secs(8), async {
            loop {
                let list = call(&mut ws, "hosts.list", json!({})).await;
                if list["result"]["servers"][0]["active_path"] == "ssh_forward"
                    && ports.lock().unwrap().len() >= count
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        if count == 2 {
            std::fs::write(&stop, []).unwrap();
        }
    }
    let mut changed = target;
    changed["hostname"] = json!("other.invalid");
    call(
        &mut ws,
        "hosts.ssh_target_upsert",
        json!({"target":changed}),
    )
    .await;
    let ports = ports.lock().unwrap().clone();
    assert_eq!(ports.len(), 3);
    assert_ne!(ports[0], ports[1]);
    for port in ports {
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }
}

#[tokio::test]
async fn host_key_change_and_wrong_discovery_identity_stop_before_forwarding() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    use hitchd_mesh::ssh_scanner::SshConfigScanner;
    let dir = tempfile::tempdir().unwrap();
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    let calls = Arc::new(Mutex::new(0));
    let count = calls.clone();
    state.ssh_bridge = Arc::new(move |spec| {
        assert!(
            spec.args
                .last()
                .unwrap()
                .to_str()
                .unwrap()
                .ends_with("--print-mesh-port")
        );
        let mut n = count.lock().unwrap();
        *n += 1;
        let fake = match *n {
            1 => "console.error('Host key verification failed');process.exit(255)",
            2 => "console.log(JSON.stringify({v:1,node_id:'other',mesh_port:3001}))",
            _ => panic!("unexpected redial"),
        };
        ManagedChild::spawn(ManagedCommandSpec::new("node").args(["-e", fake]))
    });
    let a = Server::bind(dir, state).await;
    let b = node().await;
    trust_relay_endpoints(&a, &b);
    let mut ws = a.connect().await;
    let target = json!({"target_id":"box","source":{"kind":"manual"},"label":"dev","hostname":"box.invalid",
        "username":"tester","port":22,"use_multiplexing":false,"reconnect_on_launch":true,"connection_state":{"status":"disconnected"}});
    call(&mut ws, "hosts.ssh_target_upsert", json!({"target":target})).await;
    SshConfigScanner::open(a.dir.path(), &a.hub.storage)
        .unwrap()
        .bind_remote_node("box", &NodeId(b.node.clone()), "v", 1)
        .unwrap();
    for revision in 0..2 {
        let reply = call(
            &mut ws,
            "hosts.ssh_transport_set",
            json!({"target_id":"box","mode":"ssh_forward","expected_revision":revision}),
        )
        .await;
        assert_eq!(reply["error"]["code"], 403, "{reply}");
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(*calls.lock().unwrap(), revision + 1);
    }
    assert_eq!(
        call(&mut ws, "hosts.list", json!({})).await["result"]["servers"][0]["online"],
        false
    );
}

#[tokio::test]
async fn signed_registration_persists_only_nonsecret_metadata() {
    use hitchd_relay::{
        auth::issue_token,
        protocol::{new_routing_token, token_hash},
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("ws://{}", listener.local_addr().unwrap());
    let secret = "0123456789abcdef0123456789abcdef";
    let config = Config::new(Auth::new(Some(secret.into()), None).unwrap());
    tokio::spawn(async move {
        axum::serve(listener, router(config).unwrap())
            .await
            .unwrap()
    });
    let a = node().await;
    let mut ws = a.connect().await;
    let token = new_routing_token();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let signed = issue_token(secret, "test", &token_hash(&token), now, now + 300).unwrap();
    for (route, allowed) in [(new_routing_token(), false), (token.clone(), true)] {
        let reply = call(
            &mut ws,
            "hosts.relay_configure",
            json!({"enabled":true,"origin":origin,"credential":signed,"routing_token":route}),
        )
        .await;
        assert_eq!(reply.get("result").is_some(), allowed, "{reply}");
        assert!(!reply.to_string().contains(&signed));
    }
    let dir = a.dir.clone();
    let storage = Arc::downgrade(&a.hub.storage);
    ws.close(None).await.unwrap();
    drop(ws);
    drop(a);
    timeout(Duration::from_secs(5), async {
        while storage.strong_count() > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let home = HitchHomePaths::new(dir.path());
    let db = std::fs::read(home.state_sqlite()).unwrap();
    for value in [&signed, &token] {
        assert!(
            !db.windows(value.len())
                .any(|bytes| bytes == value.as_bytes())
        );
    }
    let restarted = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let list = call(&mut restarted.connect().await, "hosts.list", json!({})).await;
    assert_eq!(list["result"]["relay_status"], "credentials_required");
}
