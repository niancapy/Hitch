use super::*;
use hitchd_acp::config::NodeLocalConfig;
use pty_shell::{input, output_until};

#[tokio::test]
async fn remote_stream_live_and_replay_match_final_once() {
    remote_stream_case("stream credentials", ThreadEventKind::TurnCompleted).await;
}

#[tokio::test]
async fn remote_stream_cancel() {
    remote_stream_case("stream then cancel", ThreadEventKind::TurnCancelled).await;
}

#[tokio::test]
async fn remote_stream_failure() {
    remote_stream_case("stream then fail", ThreadEventKind::TurnFailed).await;
}

async fn remote_stream_case(prompt: &str, terminal: ThreadEventKind) {
    use ThreadEventKind::*;
    let caller = node().await;
    let mock = Arc::new(Mock {
        edit_workspace: true,
        ..Default::default()
    });
    let peer = Server::start(mock.clone()).await;
    peer.create(&mut peer.connect().await).await;
    let mut ws = caller.connect().await;
    pair(&mut ws, &peer).await;
    let created = call(&mut ws, "thread.create", caller.create_params()).await;
    let id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();
    caller
        .hub
        .storage
        .update_thread_target(&id, &NodeId(peer.node.clone()), &AdapterKind::Codex)
        .unwrap();
    let mut live = caller.connect().await;
    assert!(subscribe(&mut live, &id, 0).await.is_empty());
    let reply = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":prompt}),
    )
    .await;
    assert!(reply.get("result").is_some(), "{reply}");
    assert_eq!(event(&mut live).await.event_kind, TurnStarted);
    assert_eq!(event(&mut live).await.event_kind, UserMessage);
    let mut body = String::new();
    let mut thoughts = String::new();
    loop {
        let e = event(&mut live).await;
        assert!(!e.payload.to_string().contains("workspace-密钥-42"));
        match e.event_kind {
            ThoughtDelta => thoughts.push_str(e.payload["text"].as_str().unwrap()),
            AssistantDelta => {
                if terminal == TurnCancelled && body.is_empty() {
                    assert_eq!(e.payload["text"], "保留🔑");
                    let cancel = call(
                        &mut ws,
                        "thread.cancel",
                        json!({"thread_id":id,"turn_id":reply["result"]}),
                    )
                    .await;
                    assert_eq!(cancel.get("result"), Some(&Value::Null));
                }
                body.push_str(e.payload["text"].as_str().unwrap());
            }
            kind => {
                assert_eq!(kind, terminal);
                if terminal == TurnCompleted {
                    assert!(thoughts.starts_with("思考🧠：[REDACTED]"), "{thoughts}");
                    assert_eq!(body, e.payload["final_text"]);
                    assert!(body.starts_with("回答："));
                } else {
                    assert_eq!(body, "保留🔑ghp");
                }
                break;
            }
        }
    }
    if terminal == TurnCancelled {
        assert!(mock.observed.lock().unwrap().iter().any(|s| s == "cancel"));
    }
    if terminal != TurnCompleted {
        return;
    }
    let replay = subscribe(&mut ws, &id, 0).await;
    let completed = replay
        .iter()
        .position(|e| e.event_kind == TurnCompleted)
        .unwrap();
    assert!(
        replay[..completed]
            .iter()
            .filter(|e| e.event_kind == AssistantDelta)
            .count()
            > 1
    );
    let body: String = replay[..completed]
        .iter()
        .filter(|e| e.event_kind == AssistantDelta)
        .map(|e| e.payload["text"].as_str().unwrap())
        .collect();
    assert_eq!(body, replay[completed].payload["final_text"]);
}

pub(super) async fn node() -> Server {
    let (dir, state) = node_state();
    Server::bind(dir, state).await
}

pub(super) async fn bot_node() -> Server {
    let (dir, state) = node_state();
    Server::bind(dir, state.with_bots_enabled_for_test()).await
}

fn node_state() -> (TempDir, GatewayState) {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    #[cfg(windows)]
    {
        config.terminal_and_surface.default_shell_args = vec!["/d".into(), "/q".into()];
    }
    config.save_atomic(&home).unwrap();
    (dir, GatewayState::open(home).unwrap())
}

pub(super) async fn pair(a: &mut Client, b: &Server) {
    pair_agents(a, b, json!([{"slot":"codex"}])).await;
}

pub(super) async fn pair_agents(a: &mut Client, b: &Server, enabled: Value) {
    let mut ws = b.connect().await;
    let ticket = call(
        &mut ws,
        "hosts.advertise_link_create",
        json!({"bind_addr":b.addr.to_string()}),
    )
    .await;
    assert_eq!(ticket["result"]["payload"]["node_id"], b.node);
    let pair = call(
        a,
        "hosts.server_pair_add",
        json!({"alias":"lab","access_link":ticket["result"]["access_link"]}),
    )
    .await;
    assert_eq!(pair["result"]["node_id"], b.node, "{pair}");
    assert_eq!(pair["result"]["online"], true);
    assert_eq!(pair["result"]["alias"], "lab");
    assert!(pair["result"]["latency_ms"].is_number());
    assert_eq!(pair["result"]["enabled_agents"], enabled);
}

pub(super) fn trust_relay_endpoints(a: &Server, c: &Server) {
    use hitchd_mesh::{
        identity::NodeIdentity, peer_store::PeerTrustStore, ssh_bootstrap::RemotePeer,
    };
    for (local, remote) in [(a, c), (c, a)] {
        let home = HitchHomePaths::new(local.dir.path());
        let peers = PeerTrustStore::open(&home, local.hub.storage.clone()).unwrap();
        let identity =
            NodeIdentity::load_or_generate(&HitchHomePaths::new(remote.dir.path())).unwrap();
        RemotePeer {
            node_id: identity.node_id().clone(),
            public_key_hex: identity.public_key_hex(),
            endpoints: vec![],
        }
        .trust(&peers, "relay endpoint", false)
        .unwrap();
    }
}

#[tokio::test]
async fn restart_reconnects_and_syncs_offline_oplog_pages() {
    check_offline_sync(false).await;
}

#[tokio::test]
async fn restart_reconnects_bound_ssh_and_syncs_offline_pages() {
    check_offline_sync(true).await;
}

async fn check_offline_sync(ssh: bool) {
    use hitchd_mesh::oplog::MeshOplogStore;
    let (a, b) = (node().await, node().await);
    pair(&mut a.connect().await, &b).await;
    if ssh {
        use hitchd_mesh::{peer_store::PeerTrustStore, ssh_scanner::SshConfigScanner};
        let home = HitchHomePaths::new(a.dir.path());
        let peers = PeerTrustStore::open(&home, a.hub.storage.clone()).unwrap();
        let node = NodeId(b.node.clone());
        let mut peer = peers.get_peer(&node).unwrap().unwrap();
        peer.endpoints.clear();
        peer.peer_source = hitchd_mesh::peer_store::PeerSource::SshBootstrap;
        // The SSH target controls reconnect even if it was enabled after pairing.
        peer.reconnect_launch = false;
        peers.trust_upsert(&peer).unwrap();
        let scanner = SshConfigScanner::open(a.dir.path(), &a.hub.storage).unwrap();
        scanner
            .upsert_manual_target(SshHostTarget {
                target_id: "ssh".into(),
                label: "remote".into(),
                source: SshTargetSource::Manual,
                hostname: "box.invalid".into(),
                username: "tester".into(),
                port: 22,
                identity_file: None,
                proxy_jump: None,
                use_multiplexing: false,
                reconnect_on_launch: true,
                bound_node_id: None,
                transport_mode: None,
                transport_revision: None,
                connection_state: SshConnectionState::Disconnected,
            })
            .unwrap();
        scanner.bind_remote_node("ssh", &node, "2.0.0", 1).unwrap();
    }
    let dir = a.shutdown().await;
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    if ssh {
        use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
        let remote = HitchHomePaths::new(b.dir.path());
        let mut config = NodeLocalConfig::load_or_default(&remote).unwrap();
        config.listen_addr = b.addr.to_string();
        config.save_atomic(&remote).unwrap();
        let home = b.dir.clone();
        state.ssh_bridge = Arc::new(move |spec| {
            assert_eq!(
                spec.args.last().unwrap(),
                "~/.hitch/bin/hitchd-stable mesh stdio-bridge"
            );
            assert!(spec.args.iter().any(|arg| arg == "tester@box.invalid"));
            ManagedChild::spawn(
                ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
                    .args(["mesh", "stdio-bridge", "--home"])
                    .arg(home.path()),
            )
        });
    }
    let mut left = MeshOplogStore::open(
        dir.path(),
        &state.hub.storage,
        NodeId(state.registry.config().node_id.clone()),
        Default::default(),
    )
    .unwrap();
    left.record_local_op("project", "offline", "upsert", json!({"name":"offline"}))
        .unwrap();
    drop(left);
    let mut right = MeshOplogStore::open(
        b.dir.path(),
        &b.hub.storage,
        NodeId(b.node.clone()),
        Default::default(),
    )
    .unwrap();
    for i in 0..65 {
        right
            .record_local_op(
                "project",
                &format!("project-{i}"),
                "upsert",
                json!({"name":"test"}),
            )
            .unwrap();
    }
    let restarted = Server::bind(dir, state).await;
    let left = MeshOplogStore::open(
        restarted.dir.path(),
        &restarted.hub.storage,
        NodeId(restarted.node.clone()),
        Default::default(),
    )
    .unwrap();
    timeout(Duration::from_secs(6), async {
        loop {
            let ops = left.export_ops_since(&Default::default(), 67).unwrap();
            if ops.len() == 66 && ops == right.export_ops_since(&Default::default(), 67).unwrap() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let result = call(
        &mut restarted.connect().await,
        "node.settings_get",
        json!({"target_node_id":b.node}),
    )
    .await;
    assert_eq!(result["result"]["node_id"], b.node);
}

#[tokio::test]
async fn paired_settings_probe_and_untrusted_mesh() {
    let (a, b) = (node().await, node().await);
    let mut client = a.connect().await;
    let mut stranger = connect_async(format!("ws://{}/mesh", b.addr))
        .await
        .unwrap()
        .0;
    stranger
        .send(Message::binary(
            br#"{"method":"node.settings_get","id":1}"#.to_vec(),
        ))
        .await
        .unwrap();
    assert!(matches!(
        timeout(Duration::from_secs(3), stranger.next())
            .await
            .unwrap(),
        None | Some(Err(_)) | Some(Ok(Message::Close(_)))
    ));
    let mut local = b.connect().await;
    assert_eq!(
        call(&mut local, "hosts.list", json!({})).await["result"]["servers"],
        json!([])
    );
    pair(&mut client, &b).await;
    let target = json!({"target_node_id":b.node});
    let settings = call(&mut client, "node.settings_get", target.clone()).await;
    assert_eq!(settings["result"]["node_id"], b.node);
    assert_eq!(settings["result"]["config_revision"], 1);
    let put = "node.builtin_pi_providers_put";
    let mut provider = json!({"target_node_id":b.node, "expected_revision":1,
        "api_keys":{"test":"sample-secret"},
        "providers":[{"name":"test","base_url":"https://one.test","api":"test","models":[],"has_api_key":false}]});
    assert_eq!(
        call(&mut client, put, provider.clone()).await["result"]["config_revision"],
        2
    );
    provider["providers"][0]["base_url"] = json!("https://two.test");
    provider["api_keys"] = json!({});
    provider["expected_revision"] = json!(2);
    assert_eq!(
        call(&mut client, put, provider).await["error"]["code"],
        -32602
    );
    let patch = json!({"target_node_id":b.node,"expected_revision":1,"patch":{"agent_configs":[{"adapter":{"slot":"codex"},"enabled":false}]}});
    let updated = call(&mut client, "node.settings_patch", patch.clone()).await;
    assert_eq!(updated["result"]["config_revision"], 2, "{updated}");
    assert_eq!(
        call(&mut client, "node.settings_patch", patch).await["error"]["code"],
        409
    );
    let probes = call(&mut client, "node.agents_probe", target.clone()).await;
    assert_eq!(probes["result"].as_array().unwrap().len(), 6);
    assert!(
        probes["result"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["enabled"] == false)
    );
    let fresh = call(&mut local, "node.settings_get", target).await;
    assert_eq!(fresh["result"]["agent_probes"], probes["result"]);
    let disk =
        NodeLocalConfig::load_readonly_or_default(&HitchHomePaths::new(b.dir.path())).unwrap();
    assert_eq!(disk.config_revision, 2);
    assert!(!disk.agents.codex.enabled);
    let hosts = call(&mut client, "hosts.list", json!({})).await;
    assert_eq!(hosts["result"]["local_node_id"], a.node);
    assert_eq!(hosts["result"]["servers"][0]["enabled_agents"], json!([]));
}

async fn relay_client(a: &Server, b: &Server, c: &Server) -> Client {
    let mut ws = a.connect().await;
    pair(&mut ws, b).await;
    pair(&mut b.connect().await, c).await;
    let hosts = call(&mut ws, "hosts.list", json!({})).await;
    assert_eq!(hosts["result"]["servers"].as_array().unwrap().len(), 1);
    assert_eq!(hosts["result"]["servers"][0]["node_id"], b.node);
    trust_relay_endpoints(a, c);
    timeout(Duration::from_secs(5), async {
        loop {
            let reply = call(&mut ws, "pty.list", json!({"target_node_id":c.node})).await;
            if reply["result"] == json!([]) {
                break;
            }
            assert_eq!(reply["error"]["code"], 404);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let hosts = call(&mut ws, "hosts.list", json!({})).await;
    let servers = hosts["result"]["servers"].as_array().unwrap();
    assert_eq!(servers.len(), 2);
    let remote = servers.iter().find(|s| s["node_id"] == c.node).unwrap();
    assert_eq!(remote["endpoint_url"], "");
    assert_eq!(remote["online"], true);
    ws
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn real_shell_relay_resume_and_exit() {
    let (a, b, c) = (node().await, node().await, node().await);
    let mut ws = relay_client(&a, &b, &c).await;
    let shell = if cfg!(windows) { "cmd.exe" } else { "/bin/sh" };
    let spawned=call(&mut ws,"pty.spawn",json!({
        "target_node_id":c.node,"cwd":c.dir.path(),"create_new_worktree":false,
        "session_kind":{"kind":"plain_shell","shell_override":shell},"initial_cols":120,"initial_rows":30
    })).await;
    assert_eq!(spawned["result"]["running"], true, "{spawned}");
    let id = spawned["result"]["pty_id"].as_str().unwrap();
    let target = json!({"target_node_id":c.node,"pty_id":id});
    let mut attach = target.clone();
    attach["last_byte_offset"] = json!(0);
    assert_eq!(
        call(&mut ws, "pty.attach", attach.clone()).await["result"]["running"],
        true
    );
    let mut cursor = 0;
    input(&mut ws, id, "echo READY").await;
    output_until(&mut ws, id, &mut cursor, "READY").await;
    let saved = cursor;
    input(&mut ws, id, "node -e \"console.log(12345+67890)\"").await;
    let original = output_until(&mut ws, id, &mut cursor, "80235").await;
    ws.close(None).await.unwrap();
    drop(ws);
    let mut ws = a.connect().await;
    attach["last_byte_offset"] = json!(saved);
    let resumed = call(&mut ws, "pty.attach", attach).await;
    assert!(resumed["result"]["current_byte_offset"].as_u64().unwrap() >= cursor);
    let mut offset = saved;
    let replay = output_until(&mut ws, id, &mut offset, "80235").await;
    assert!(replay.starts_with(&original));
    input(&mut ws, id, "echo ALIVE").await;
    output_until(&mut ws, id, &mut offset, "ALIVE").await;
    let mut control = a.connect().await;
    let killed = call(&mut control, "pty.kill", target).await;
    assert_eq!(killed["result"]["pty_id"], id, "{killed}");
    loop {
        if let Message::Text(msg) = receive(&mut ws).await {
            let event: Value = serde_json::from_str(&msg).unwrap();
            assert_eq!(event["method"], "event.pty_exited", "{event}");
            assert_eq!(event["params"]["origin_node_id"], c.node);
            assert_eq!(event["params"]["pty_id"], id);
            assert_eq!(event["params"]["exit_code"], killed["result"]["exit_code"]);
            break;
        }
    }
}

#[tokio::test]
async fn ssh_targets_and_bootstrap_validation() {
    let server = node().await;
    let mut ws = server.connect().await;
    let target = json!({"target_id":"","source":{"kind":"manual"},"label":"dev","hostname":"example.invalid",
        "username":"tester","port":22,"use_multiplexing":false,"reconnect_on_launch":false,"connection_state":{"status":"disconnected"}});
    let saved = call(&mut ws, "hosts.ssh_target_upsert", json!({"target":target})).await;
    let id = saved["result"]["target_id"].as_str().unwrap();
    assert!(!id.is_empty());
    let remote = node().await;
    let db = rusqlite::Connection::open(server.dir.path().join("state.sqlite")).unwrap();
    db.execute(
        "UPDATE ssh_host_targets SET ssh_config_alias='lab', bound_node_id=?2 WHERE target_id=?1",
        [id, &remote.node],
    )
    .unwrap();
    let alias = json!({"ssh_alias":"lab"});
    assert!(
        call(&mut ws, "hosts.ssh_target_dismiss", alias.clone())
            .await
            .get("result")
            .is_some()
    );
    assert_eq!(
        call(&mut ws, "hosts.list", json!({})).await["result"]["ssh_targets"],
        json!([])
    );
    assert_eq!(
        call(
            &mut ws,
            "hosts.ssh_connect_bootstrap",
            json!({"target_id":id})
        )
        .await["error"]["code"],
        404
    );
    assert!(
        call(&mut ws, "hosts.ssh_target_restore", alias)
            .await
            .get("result")
            .is_some()
    );
    let hosts = call(&mut ws, "hosts.list", json!({})).await;
    assert_eq!(hosts["result"]["ssh_targets"][0]["target_id"], id);
    assert_eq!(
        hosts["result"]["ssh_targets"][0]["connection_state"],
        json!({"status":"disconnected"})
    );
    pair(&mut ws, &remote).await;
    let hosts = call(&mut ws, "hosts.list", json!({})).await;
    assert_eq!(
        hosts["result"]["ssh_targets"][0]["connection_state"],
        json!({"status":"connected","daemon_version":env!("CARGO_PKG_VERSION")})
    );
}

#[tokio::test]
async fn verified_artifact_and_leased_incremental_workspace() {
    let (a, b) = (node().await, node().await);
    let mut ws = a.connect().await;
    pair(&mut ws, &b).await;
    check_transfer(&a, &b, ws).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn verified_relay_transfers_artifact_and_leased_workspace() {
    let (a, b, c) = (node().await, node().await, node().await);
    let ws = relay_client(&a, &b, &c).await;
    check_transfer(&a, &c, ws).await;
}

async fn check_transfer(a: &Server, b: &Server, mut ws: Client) {
    use hitchd_mesh::artifacts::ArtifactStore;
    use std::fs;
    let data = vec![41; 300_000];
    let meta = ArtifactStore::open(a.dir.path(), &a.hub.storage)
        .unwrap()
        .store_artifact(
            NodeId(a.node.clone()),
            None,
            None,
            "log.txt",
            "text/plain",
            &data,
            123,
        )
        .unwrap();
    let pushed = call(
        &mut ws,
        "mesh.push_artifact",
        json!({"target_node_id":b.node,"artifact":meta}),
    )
    .await;
    assert_eq!(pushed["result"], json!(meta), "{pushed}");
    let listed = call(
        &mut ws,
        "mesh.list_artifacts",
        json!({"target_node_id":b.node}),
    )
    .await;
    assert_eq!(listed["error"]["code"], 403);
    let local = call(&mut b.connect().await, "mesh.list_artifacts", json!({})).await;
    assert_eq!(local["result"], json!([meta]));
    let received = ArtifactStore::open(b.dir.path(), &b.hub.storage)
        .unwrap()
        .read_artifact_bytes(&meta.artifact_id)
        .unwrap();
    assert_eq!(received.1, data);
    for (server, id) in [(a, "src"), (b, "dst")] {
        let root = server.dir.path().join("repo");
        fs::create_dir(&root).unwrap();
        let db = rusqlite::Connection::open(server.dir.path().join("state.sqlite")).unwrap();
        db.execute("INSERT INTO projects(project_id,name,board_cfg_json,last_hlc_key) VALUES('p','project','{}','1')",[]).unwrap();
        db.execute("INSERT INTO project_mounts(mount_id,project_id,node_id,role,local_path,strategy_kind,strategy_json,last_hlc_key)
            VALUES(?1,'p',?2,'primary-dev',?3,'in_place_exclusive','{}','1')",rusqlite::params![id,server.node,root.to_str().unwrap()]).unwrap();
    }
    let db = rusqlite::Connection::open(b.dir.path().join("state.sqlite")).unwrap();
    db.execute(
        "INSERT INTO mount_exclusive_leases VALUES('dst','run',?1,2,9999999999999)",
        [&a.node],
    )
    .unwrap();
    let dest = b.dir.path().join("repo");
    fs::create_dir(dest.join("target")).unwrap();
    fs::write(dest.join("target/cache"), b"keep").unwrap();
    fs::write(dest.join("old"), b"old").unwrap();
    fs::write(a.dir.path().join("repo/file"), b"contents").unwrap();
    let mut sync = json!({"source_mount_id":"src","target_mount_id":"dst","target_node_id":b.node,"lease_epoch":1,"hashes":{}});
    assert_eq!(
        call(&mut ws, "mesh.sync_workspace", sync.clone()).await["error"]["code"],
        409
    );
    assert!(dest.join("old").exists());
    sync["lease_epoch"] = json!(2);
    let reply = call(&mut ws, "mesh.sync_workspace", sync.clone()).await;
    assert_eq!(
        reply["result"]["changed_paths"],
        json!(["old", "file"]),
        "{reply}"
    );
    assert_eq!(fs::read(dest.join("file")).unwrap(), b"contents");
    assert!(!dest.join("old").exists());
    let mtime = fs::metadata(dest.join("file")).unwrap().modified().unwrap();
    assert_eq!(
        call(&mut ws, "mesh.sync_workspace", sync).await["result"]["changed_paths"],
        json!([])
    );
    assert_eq!(
        fs::metadata(dest.join("file")).unwrap().modified().unwrap(),
        mtime
    );
    assert_eq!(fs::read(dest.join("target/cache")).unwrap(), b"keep");
}

#[tokio::test]
async fn dedicated_mesh_listener_isolated_from_loopback_controls() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    use tokio::io::{AsyncBufReadExt, BufReader};
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join(".ssh")).unwrap();
    let mut child = ManagedChild::spawn(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .env("HOME", dir.path())
            .env("USERPROFILE", dir.path())
            .args([
                "daemon",
                "--listen",
                "127.0.0.1:0",
                "--mesh-listen",
                "127.0.0.1:0",
                "--home",
                "node",
            ]),
    )
    .unwrap();
    let mut stdout = BufReader::new(child.take_stdout().unwrap()).lines();
    let line = timeout(Duration::from_secs(5), stdout.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let addr = line.strip_prefix("hitchd listening on ").unwrap();
    let mut client = connect_async(super::web_request(addr)).await.unwrap().0;
    let scan = call(&mut client, "hosts.ssh_scan_config", json!({})).await;
    assert_eq!(scan["result"], json!([]));
    let invite = call(
        &mut client,
        "hosts.advertise_link_create",
        json!({"bind_addr":""}),
    )
    .await;
    let endpoint = invite["result"]["payload"]["endpoint_url"]
        .as_str()
        .unwrap();
    let mesh: SocketAddr = endpoint
        .strip_prefix("ws://")
        .unwrap()
        .strip_suffix("/mesh")
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(mesh.to_string(), addr);
    for path in ["/ws", "/health", "/"] {
        assert!(get(mesh, path).await.starts_with("HTTP/1.1 404"));
    }
    let peer = node().await;
    let paired = call(
        &mut peer.connect().await,
        "hosts.server_pair_add",
        json!({"alias":"separate","access_link":invite["result"]["access_link"]}),
    )
    .await;
    assert_eq!(paired["result"]["online"], true, "{paired}");
    child.terminate().await.unwrap();
}

#[path = "relay_gateway.rs"]
mod relay_gateway;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn collaboration_skills_paired_cli() {
    use cli_workspace::cli;
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    use std::fs;
    let Some(root) = std::env::var_os("TEST_HITCH_SKILLS_HOME") else {
        let d = tempfile::tempdir().unwrap();
        let cmd = ManagedCommandSpec::new(std::env::current_exe().unwrap())
            .env("TEST_HITCH_SKILLS_HOME", d.path())
            .env("HOME", d.path())
            .env("USERPROFILE", d.path())
            .env("CODEX_HOME", d.path().join("codex"))
            .args([
                "--exact",
                "mesh::collaboration_skills_paired_cli",
                "--nocapture",
            ]);
        let r = spawn_and_capture(cmd, Duration::from_secs(45))
            .await
            .unwrap();
        assert!(
            r.status.success() && String::from_utf8_lossy(&r.stdout).contains("1 passed"),
            "{} {}",
            String::from_utf8_lossy(&r.stdout),
            String::from_utf8_lossy(&r.stderr)
        );
        return;
    };
    let home = std::path::PathBuf::from(root);
    let (a, b) = (node().await, node().await);
    let mut ws = a.connect().await;
    pair(&mut ws, &b).await;
    let settings = call(
        &mut ws,
        "node.settings_get",
        json!({"target_node_id":b.node}),
    )
    .await;
    assert_eq!(
        settings["result"]["external_skill_sync"],
        json!({"enabled":false,"targets":["shared"]})
    );
    let change=call(&mut ws,"node.settings_patch",json!({"target_node_id":b.node,"expected_revision":1,"patch":{"external_skill_sync":{"enabled":true,"targets":["shared","codex"]}}})).await;
    assert_eq!(
        change["result"]["external_skill_sync"]["enabled"], true,
        "{change}"
    );
    let stale = call(
        &mut ws,
        "node.skills_install",
        json!({"target_node_id":b.node,"expected_revision":1}),
    )
    .await;
    assert_eq!(stale["error"]["code"], 409);
    let root = home.join(".agents/skills");
    assert!(!root.exists());
    let invalid = call(
        &mut ws,
        "node.skills_install",
        json!({"target_node_id":b.node,"targets":["../.pi/agent"]}),
    )
    .await;
    assert_eq!(invalid["error"]["code"], -32602);
    fs::create_dir_all(root.join("hitch-bots")).unwrap();
    fs::write(root.join("hitch-bots/SKILL.md"), "mine").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&home, root.join("hitch-rooms")).unwrap();
    let install = cli(
        &a,
        &[
            "skills",
            "install",
            "--node",
            "lab",
            "--target",
            "shared,codex",
        ],
    )
    .await;
    assert_eq!(install["config_revision"], 2, "{install}");
    assert!(install.to_string().contains("conflict"));
    assert!(home.join("codex/skills/hitch-rooms/SKILL.md").exists());
    assert_eq!(
        fs::read_to_string(home.join("codex/skills/hitch-tickets/SKILL.md")).unwrap(),
        hitchd_acp::skills::get("hitch-tickets").unwrap().content
    );
    assert!(!home.join("SKILL.md").exists());
    let path = root.join("hitch-cli/SKILL.md");
    assert!(
        fs::read_to_string(&path)
            .unwrap()
            .contains("name: hitch-cli")
    );
    fs::write(&path, "local edit").unwrap();
    let report = cli(&a, &["skills", "status", "--node", "lab"]).await;
    assert!(report.to_string().contains("modified"), "{report}");
    let removed = cli(&a, &["skills", "uninstall", "--node", "lab"]).await;
    assert!(removed.to_string().contains("modified"));
    assert_eq!(fs::read_to_string(path).unwrap(), "local edit");
    assert_eq!(
        fs::read_to_string(root.join("hitch-bots/SKILL.md")).unwrap(),
        "mine"
    );
    assert!(!root.join("hitch-orchestration").exists());
    let engines = "claude,omp,antigravity";
    for (op, exists) in [("install", true), ("uninstall", false)] {
        let report = cli(&a, &["skills", op, "--node", "lab", "--target", engines]).await;
        assert_eq!(report["targets"].as_array().unwrap().len(), 3);
        for prefix in [".claude", ".omp/agent", ".gemini/config"] {
            assert_eq!(
                home.join(prefix)
                    .join("skills/hitch-cli/SKILL.md")
                    .is_file(),
                exists
            );
        }
    }
    assert!(!home.join(".pi").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ticket_signed_relay_and_rework_exhaustion() {
    use group_chat::rpc;
    use tickets::write;
    let (a, b, c) = (node().await, node().await, node().await);
    let mut ws = relay_client(&a, &b, &c).await;
    let mut owner = c.connect().await;
    let t = tickets::claimed(&mut ws, json!({"host_node_id":c.node})).await;
    assert_eq!(t["host_node_id"], c.node);
    assert_eq!(t["assignee_node_id"], a.node);
    let mut t = rpc(&mut ws, "ticket.start", write(&t, json!({}))).await;
    for i in 1..=3 {
        let review = write(
            &t,
            json!({"reviewer_id":c.node,"reviewer_node_id":c.node,"reviewer_kind":"human"}),
        );
        t = rpc(&mut ws, "ticket.submit_review", review).await;
        assert_eq!(t["status"], "in_review");
        t = rpc(
            &mut owner,
            "ticket.review",
            write(&t, json!({"verdict":"rejected","findings_md":"fix"})),
        )
        .await;
        assert_eq!(t["rework_count"], i);
        if i < 3 {
            assert_eq!(t["status"], "rework");
        }
    }
    assert_eq!(t["block_kind"], "rework_exhausted");
    let proposals = rpc(&mut owner, "inbox.list_proposals", json!({})).await;
    assert_eq!(proposals[0]["proposal_id"], t["active_proposal_id"]);
    assert_eq!(
        rpc(
            &mut owner,
            "inbox.resolve_proposal",
            json!({"action":"reject","proposal_id":t["active_proposal_id"]})
        )
        .await["status"],
        "rejected"
    );
    let id = json!({"ticket_id":t["ticket_id"]});
    let detail = rpc(&mut owner, "ticket.get", id.clone()).await;
    assert_eq!(detail["ticket"]["status"], "cancelled");
    timeout(Duration::from_secs(5), async {
        let key = hitchd_protocol::TicketId(t["ticket_id"].as_str().unwrap().into());
        while json!(a.hub.storage.ticket(&key).unwrap()) != detail {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(detail["reviews"].as_array().unwrap().len(), 3);
    assert_eq!(detail["budget"]["hops_used"], 3);
}
