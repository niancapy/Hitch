use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

#[tokio::test]
async fn worker_mcp_stdio_scopes_catalog_and_denies_nested_spawn() {
    use hitchd_acp::{
        config::{HitchHomePaths, NodeLocalConfig},
        process_cage::ManagedChild,
    };
    use tokio::io::AsyncWriteExt;
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.codex.binary_path = Some(dir.path().join("missing-cli").display().to_string());
    config.save_atomic(&home).unwrap();
    let ticket = uuid::Uuid::new_v4().to_string();
    let grant = dir.path().join(format!("worker-mcp-catalog-{ticket}"));
    std::fs::write(&grant, []).unwrap();
    let mut child = ManagedChild::spawn(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .env("HITCH_HOME", dir.path())
            .env("HITCH_WORKER_MCP_TICKET", ticket)
            .env("PI_CODING_AGENT_DIR", dir.path().join("pi"))
            .args([
                "worker-mcp",
                "--depth",
                "1",
                "--parent-thread",
                "parent",
                "--visible-nodes",
                &config.node_id,
            ]),
    )
    .unwrap();
    let mut stdin = child.take_stdin().unwrap();
    for (id, method, params) in [
        (1, "initialize", json!({})),
        (2, "tools/list", json!({})),
        (
            3,
            "tools/call",
            json!({"name":"worker_catalog","arguments":{}}),
        ),
        (
            4,
            "tools/call",
            json!({"name":"worker_spawn","arguments":{"adapter":{"slot":"codex"},"prompt":"nested"}}),
        ),
    ] {
        let msg = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        stdin
            .write_all(format!("{msg}\n").as_bytes())
            .await
            .unwrap();
    }
    drop(stdin);
    let output = child
        .wait_with_output_timeout(Duration::from_secs(10))
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let messages: Vec<Value> = std::str::from_utf8(&output.stdout)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert!(!grant.exists());
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[0]["result"]["serverInfo"]["name"], "worker-mcp");
    assert_eq!(messages[1]["result"]["tools"].as_array().unwrap().len(), 6);
    let entries = messages[2]["result"]["structuredContent"]["entries"]
        .as_array()
        .unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["node_id"], config.node_id);
    assert_eq!(entries[0]["available"], false);
    assert_eq!(messages[3]["result"]["isError"], true);
    assert!(
        messages[3]["result"]["structuredContent"]["error"]
            .as_str()
            .unwrap()
            .contains("MaxDepthExceeded")
    );
}

async fn run(root: &Path, args: &[&str]) -> String {
    let command = ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
        .cwd(root)
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env("HITCH_HOME", root.join("host"))
        .env("PI_CODING_AGENT_DIR", root.join(".pi/agent"))
        .args(args.iter().copied());
    let output = spawn_and_capture(command, Duration::from_secs(10))
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!root.join("host").exists());
    assert!(!root.join(".pi").exists());
    String::from_utf8(output.stdout).unwrap()
}

#[tokio::test]
async fn version_and_self_test_are_isolated() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(
        run(dir.path(), &["--version"]).await.trim(),
        concat!("hitchd ", env!("CARGO_PKG_VERSION"))
    );
    let output = run(dir.path(), &["self-test"]).await;
    assert_eq!(
        serde_json::from_str::<Value>(&output).unwrap(),
        json!({
            "sqlite_wal": true, "instance_lock": true, "persisted_redaction": true,
            "hot_reload": true, "revision_conflict": true, "config_revision": 2
        })
    );
    assert_eq!(dir.path().read_dir().unwrap().count(), 0);
}

#[tokio::test]
async fn probe_uses_explicit_home_and_reports_all_default_slots() {
    let dir = tempfile::tempdir().unwrap();
    let output = run(dir.path(), &["probe", "--home", "node", "--json"]).await;
    assert!(!dir.path().join("node/node.local.toml").exists());
    assert!(!dir.path().join("node").exists());
    let slots: Vec<Value> = serde_json::from_str(&output).unwrap();
    assert_eq!(slots.len(), 6);
    let summary = run(dir.path(), &["probe", "--home", "node"]).await;
    for (slot, label) in [
        ("codex", "Codex"),
        ("antigravity", "Antigravity"),
        ("claude", "Claude"),
        ("builtin_pi", "Hitch Agent"),
        ("system_pi", "Pi"),
        ("omp", "OMP"),
    ] {
        assert!(
            slots
                .iter()
                .any(|s| s["adapter"]["slot"] == slot && s["enabled"] == false)
        );
        assert!(summary.contains(&format!("{label} disabled")));
    }
    assert!(!dir.path().join("node").exists());
    let defaults = run(dir.path(), &["probe", "--json"]).await;
    assert_eq!(
        serde_json::from_str::<Vec<Value>>(&defaults).unwrap(),
        slots
    );
}

#[tokio::test]
async fn ensure_running_rejects_old_daemon_version() {
    use hitchd_acp::config::{HitchHomePaths, NodeLocalConfig};
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    config.listen_addr = listener.local_addr().unwrap().to_string();
    config.save_atomic(&home).unwrap();
    let health = json!({"status":"ok","service":"hitchd","protocol":"hitch-rpc-v2",
        "node_id":config.node_id,"daemon_version":"0.1.0"});
    let app = axum::Router::new().route(
        "/health",
        axum::routing::get(async move || axum::Json(health)),
    );
    let task = tokio::spawn(axum::serve(listener, app).into_future());
    let cmd = ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
        .env("HITCH_HOME", dir.path())
        .args(["service", "ensure-running"]);
    let output = spawn_and_capture(cmd, Duration::from_secs(5))
        .await
        .unwrap();
    task.abort();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("daemon version mismatch"));
}

#[tokio::test]
async fn promote_rejects_wrong_candidate_version_before_replacing_stable() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let stable = bin.join(format!("hitchd-stable{}", std::env::consts::EXE_SUFFIX));
    std::fs::write(&stable, b"original").unwrap();
    let spec = ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
        .env("HITCH_HOME", dir.path())
        .args(["promote", "--self-test", "--expected-version", "99.0.0"]);
    let output = spawn_and_capture(spec, Duration::from_secs(10))
        .await
        .unwrap();
    assert!(!output.status.success());
    assert_eq!(std::fs::read(stable).unwrap(), b"original");
    assert!(String::from_utf8_lossy(&output.stderr).contains("version mismatch, expected 99.0.0"));
}

#[tokio::test]
async fn promote_respects_deploy_lock_before_self_test() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    std::fs::create_dir_all(bin.join(".hitchd-deploy-lock")).unwrap();
    let cmd = ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
        .env("HITCH_HOME", dir.path())
        .args(["promote", "--self-test"]);
    let output = spawn_and_capture(cmd, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(
        !bin.join(format!("hitchd-stable{}", std::env::consts::EXE_SUFFIX))
            .exists()
    );
}

#[tokio::test]
async fn promote_consumes_ssh_deploy_ticket_once_under_the_upload_lock() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    let lock = bin.join(".hitchd-deploy-lock");
    std::fs::create_dir_all(&lock).unwrap();
    let ticket = uuid::Uuid::new_v4().to_string();
    std::fs::write(lock.join(&ticket), []).unwrap();
    for expected in [true, false] {
        let cmd = ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .env("HITCH_HOME", dir.path())
            .env("HITCH_DEPLOY_TICKET", &ticket)
            .args(["promote", "--self-test"]);
        let output = spawn_and_capture(cmd, Duration::from_secs(10))
            .await
            .unwrap();
        assert_eq!(output.status.success(), expected, "{output:?}");
        assert!(lock.is_dir());
        assert!(!lock.join(&ticket).exists());
        assert!(
            bin.join(format!("hitchd-stable{}", std::env::consts::EXE_SUFFIX))
                .is_file()
        );
    }
}

#[tokio::test]
async fn promote_and_ssh_trust_bridge_round_trip() {
    use hitchd_acp::{
        config::{HitchHomePaths, NodeLocalConfig},
        process_cage::ManagedChild,
    };
    use hitchd_bin::gateway::{GatewayServer, GatewayState};
    use hitchd_mesh::{
        identity::NodeIdentity, peer_store::PeerTrustStore, relay::MeshRouter,
        ssh_bootstrap::RemotePeer,
    };
    use hitchd_protocol::*;
    use hitchd_storage::{SecretRedactor, Storage};
    use std::sync::Arc;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let promoted = run(root, &["promote", "--self-test", "--home", "remote"]).await;
    assert_eq!(
        serde_json::from_str::<Value>(&promoted).unwrap()["sqlite_wal"],
        true
    );
    let stable = root
        .join("remote/bin")
        .join(format!("hitchd-stable{}", std::env::consts::EXE_SUFFIX));
    assert_eq!(
        std::fs::metadata(&stable).unwrap().len(),
        std::fs::metadata(env!("CARGO_BIN_EXE_hitchd"))
            .unwrap()
            .len()
    );

    let home = HitchHomePaths::new(root.join("local"));
    let identity = Arc::new(NodeIdentity::load_or_generate(&home).unwrap());
    let storage = Arc::new(Storage::open(root.join("local"), SecretRedactor::default()).unwrap());
    let store = Arc::new(PeerTrustStore::open(&home, storage).unwrap());
    let key = identity.public_key_hex();
    let trust = [
        "peer",
        "trust-upsert",
        "--node-id",
        &identity.node_id().0,
        "--pubkey",
        &key,
        "--alias",
        "local",
        "--print-self",
        "--home",
        "remote",
    ];
    let mut first = trust.to_vec();
    let mut second = trust.to_vec();
    first.extend(["--attempt", "00000000-0000-4000-8000-000000000001"]);
    second.extend(["--attempt", "00000000-0000-4000-8000-000000000002"]);
    let output = run(root, &first).await;
    assert_eq!(run(root, &second).await, output);
    let (node, key) = output.trim().split_once('|').unwrap();
    let remote = HitchHomePaths::new(root.join("remote"));
    let mut config = NodeLocalConfig::load_or_default(&remote).unwrap();
    assert_eq!(node, config.node_id);
    assert_eq!(
        key,
        NodeIdentity::load_or_generate(&remote)
            .unwrap()
            .public_key_hex()
    );
    let peer = RemotePeer {
        node_id: NodeId(node.to_owned()),
        public_key_hex: key.to_owned(),
        endpoints: vec![],
    };
    peer.trust(&store, "remote", false).unwrap();
    let router = MeshRouter::new(identity.clone(), store, |_, _| async {
        panic!("unexpected inbound request")
    });
    let server = GatewayServer::bind(
        "127.0.0.1:0".parse().unwrap(),
        GatewayState::open(remote.clone()).unwrap(),
    )
    .await
    .unwrap();
    config.listen_addr = server.local_addr().unwrap().to_string();
    config.save_atomic(&remote).unwrap();
    let task = tokio::spawn(server.serve());
    first.push("--confirm");
    assert_eq!(run(root, &first).await, output);
    second.push("--rollback");
    assert_eq!(run(root, &second).await, output);
    *first.last_mut().unwrap() = "--rollback";
    assert_eq!(run(root, &first).await, output);
    let db = rusqlite::Connection::open(remote.state_sqlite()).unwrap();
    let pinned: String = db
        .query_row(
            "SELECT public_key_hex FROM mesh_peers WHERE peer_node_id=?1",
            [&identity.node_id().0],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(pinned, identity.public_key_hex());
    assert_eq!(run(root, &trust).await, output);
    assert!(
        run(root, &["service", "ensure-running", "--home", "remote"])
            .await
            .is_empty()
    );
    let mut child = ManagedChild::spawn(ManagedCommandSpec::new(stable).cwd(root).args([
        "stdio-bridge",
        "--home",
        "remote",
    ]))
    .unwrap();
    let stream = tokio::io::join(child.take_stdout().unwrap(), child.take_stdin().unwrap());
    let target = router
        .attach_stream(stream, Some(&peer.node_id))
        .await
        .unwrap();
    let req = JsonRpcRequest {
        jsonrpc: JsonRpcVersion::V2,
        id: JsonRpcId::Integer(31),
        call: RpcCall::NodeSettingsGet(NodeTarget {
            target_node_id: target.clone(),
        }),
    };
    let reply = router.route_rpc(&target, req).await.unwrap();
    let JsonRpcResponse::Success(reply) = reply else {
        panic!("unexpected RPC error")
    };
    assert_eq!(reply.result["node_id"], node);
    child.terminate().await.unwrap();
    task.abort();
}

#[tokio::test]
async fn promote_watch_runs_watchdog_promotion_and_validates_flags() {
    use hitchd_acp::config::{HitchHomePaths, NodeLocalConfig};
    use hitchd_bin::watchdog::{HealthProbe, HttpHealthProbe};

    struct PidGuard(Option<u32>);
    impl Drop for PidGuard {
        fn drop(&mut self) {
            if let Some(pid) = self.0.take()
                && pid > 0
            {
                #[cfg(windows)]
                let _ = std::process::Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .output();
                #[cfg(unix)]
                let _ = std::process::Command::new("kill")
                    .args(["-TERM", &pid.to_string()])
                    .output();
            }
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let home_dir = dir.path().join("node");
    let home = HitchHomePaths::new(&home_dir);
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    config.listen_addr = addr.to_string();
    config.save_atomic(&home).unwrap();

    // --observation-ms without --watch must be rejected.
    let bad = spawn_and_capture(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .args(["promote", "--self-test", "--observation-ms", "600", "--home"])
            .arg(&home_dir),
        Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(!bad.status.success());

    // Out-of-bounds --observation-ms (1 and MAX_SAFE_INTEGER) must fail with parameter error
    // immediately before acquiring deploy lock or spawning.
    for bad_ms in ["0", "1", "499", "300001", "9007199254740991"] {
        let out = spawn_and_capture(
            ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
                .cwd(dir.path())
                .args([
                    "promote",
                    "--self-test",
                    "--watch",
                    "--observation-ms",
                    bad_ms,
                    "--home",
                ])
                .arg(&home_dir),
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(
            !out.status.success(),
            "--observation-ms {bad_ms} must be rejected"
        );
    }

    // Valid --watch invocation stages hitchd-next, promotes to hitchd-stable, verifies /health,
    // and leaves the promoted daemon genuinely alive after the CLI exits.
    let health_url = format!("http://{addr}/health");
    let out = spawn_and_capture(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .args([
                "promote",
                "--self-test",
                "--watch",
                "--observation-ms",
                "5000",
                "--health-url",
                &health_url,
                "--expected-version",
                env!("CARGO_PKG_VERSION"),
                "--home",
            ])
            .arg(&home_dir),
        Duration::from_secs(30),
    )
    .await
    .unwrap();
    assert!(
        out.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let receipt: Value = serde_json::from_str(std::str::from_utf8(&out.stdout).unwrap()).unwrap();
    assert_eq!(receipt["outcome"], "promoted");
    assert_eq!(receipt["version"], env!("CARGO_PKG_VERSION"));
    let live_pid = receipt["pid"].as_u64().expect("live pid in receipt") as u32;
    assert!(live_pid > 0, "expected positive live daemon PID: {receipt}");
    let _cleanup = PidGuard(Some(live_pid));
    assert!(
        home_dir
            .join("bin")
            .join(format!("hitchd-stable{}", std::env::consts::EXE_SUFFIX))
            .is_file()
    );

    // After CLI exits with code 0, the promoted daemon must still be alive and healthy.
    let probe = HttpHealthProbe::new(addr).with_expected_node_id(&config.node_id);
    let health = probe
        .check()
        .await
        .expect("promoted daemon must remain alive and healthy after CLI exits");
    assert_eq!(health.status, "ok");
    assert_eq!(health.daemon_version, env!("CARGO_PKG_VERSION"));

    #[cfg(target_os = "macos")]
    async fn launch_jobs() -> String {
        let out = spawn_and_capture(
            ManagedCommandSpec::new("/bin/launchctl").arg("list"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap()
    }

    #[cfg(target_os = "macos")]
    let label = {
        let parent = spawn_and_capture(
            ManagedCommandSpec::new("/bin/ps").args(["-o", "ppid=", "-p", &live_pid.to_string()]),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(parent.status.success());
        let pid = std::str::from_utf8(&parent.stdout).unwrap().trim();
        launch_jobs()
            .await
            .lines()
            .find(|line| line.split_whitespace().next() == Some(pid))
            .and_then(|line| line.split_whitespace().last())
            .filter(|label| label.starts_with("org.hitch.hitchd."))
            .expect("promoted daemon must have its own launchd job")
            .to_owned()
    };

    // Clean up detached daemon before TempDir drops.
    drop(_cleanup);
    for _ in 0..40 {
        if probe.check().await.is_err() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    #[cfg(target_os = "macos")]
    tokio::time::timeout(Duration::from_secs(5), async {
        while launch_jobs()
            .await
            .split_whitespace()
            .any(|word| word == label)
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("launchd job survived daemon exit");
}

#[tokio::test]
async fn native_hitch_forwards_literal_arguments_streams_and_status() {
    use hitchd_acp::process_cage::ManagedChild;
    use std::{env::consts::EXE_SUFFIX, fs};
    use tokio::io::AsyncWriteExt;
    let shim = Path::new(env!("CARGO_BIN_EXE_hitch"));
    let daemon = Path::new(env!("CARGO_BIN_EXE_hitchd"));
    assert!(fs::metadata(shim).unwrap().len() * 10 < fs::metadata(daemon).unwrap().len());
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let version = spawn_and_capture(
        ManagedCommandSpec::new(shim)
            .cwd(root)
            .env("HITCH_HOME", root)
            .arg("--version"),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert!(version.status.success());
    assert_eq!(
        String::from_utf8(version.stdout).unwrap().trim(),
        concat!("hitch ", env!("CARGO_PKG_VERSION"))
    );

    let nested = spawn_and_capture(
        ManagedCommandSpec::new(shim)
            .cwd(root)
            .env("HITCH_HOME", root)
            .env("HITCH_CLI_AS_HITCH", "1")
            .arg("--version"),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(nested.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&nested.stderr).contains("recursive"));

    // A native argv reader also exercises Windows quoting without a shell or a script interpreter.
    let bin = root.join("CLI with spaces");
    fs::create_dir(&bin).unwrap();
    let entry = bin.join(format!("hitch{EXE_SUFFIX}"));
    fs::copy(shim, &entry).unwrap();
    fs::write(
        root.join("probe.rs"),
        r#"
        fn main() {
            assert_eq!(std::env::var("HITCH_CLI_AS_HITCH").unwrap(), "1");
            eprint!("{}", std::io::read_to_string(std::io::stdin()).unwrap());
            print!("{}", std::env::args().skip(1).collect::<Vec<_>>().join("\0"));
            std::process::exit(37);
        }
    "#,
    )
    .unwrap();
    let target = root.join(format!("hitchd{EXE_SUFFIX}"));
    let build = spawn_and_capture(
        ManagedCommandSpec::new("rustc")
            .cwd(root)
            .args(["probe.rs", "-o"])
            .arg(&target),
        Duration::from_secs(30),
    )
    .await
    .unwrap();
    assert!(
        build.status.success(),
        "{}",
        String::from_utf8_lossy(&build.stderr)
    );
    let args = [
        "& echo PWNED",
        "|",
        "<",
        "> injected",
        "^",
        r#"\""#,
        "%PATH%",
        "two words",
        "",
        "尾巴 \\",
        r#"{"x":"a & b","v":"\""}"#,
    ];
    for parent in [true, false] {
        if !parent {
            fs::rename(&target, bin.join(target.file_name().unwrap())).unwrap();
        }
        let mut child =
            ManagedChild::spawn(ManagedCommandSpec::new(&entry).cwd(root).args(args)).unwrap();
        let mut stdin = child.take_stdin().unwrap();
        stdin.write_all(b"from stdin").await.unwrap();
        drop(stdin);
        let out = child
            .wait_with_output_timeout(Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(out.status.code(), Some(37));
        assert_eq!(out.stderr, b"from stdin");
        assert_eq!(out.stdout, args.join("\0").as_bytes());
        assert!(!root.join("injected").exists());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn native_hitch_rejects_recursive_links_and_propagates_signals() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let shim = root.join("hitch");
    let daemon = root.join("hitchd");
    std::fs::copy(env!("CARGO_BIN_EXE_hitch"), &shim).unwrap();
    symlink("hitch", &daemon).unwrap();
    let run = || {
        spawn_and_capture(
            ManagedCommandSpec::new(&shim).cwd(root),
            Duration::from_secs(5),
        )
    };
    let error = run().await.unwrap();
    assert_eq!(error.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&error.stderr).contains("recursive"));
    std::fs::remove_file(&daemon).unwrap();
    std::fs::write(&daemon, "#!/bin/sh\nkill -TERM $$\n").unwrap();
    std::fs::set_permissions(&daemon, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(run().await.unwrap().status.code(), Some(143));
}

#[tokio::test]
async fn ticket_guide_and_owner_boundary() {
    let dir = tempfile::tempdir().unwrap();
    for args in [
        vec!["agent-context", "--json"],
        vec!["skills", "get", "tickets", "--json"],
        vec!["ticket", "--help", "--json"],
    ] {
        let v: Value = serde_json::from_str(&run(dir.path(), &args).await).unwrap();
        let names: Vec<_> = v["commands"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["path"].as_str()?.strip_prefix("ticket "))
            .collect();
        assert_eq!(
            names,
            [
                "list", "show", "create", "update", "assign", "claim", "start", "comment", "block",
                "submit", "review", "transfer", "close", "reopen", "cancel", "hold", "watch"
            ]
        );
    }
    let out = spawn_and_capture(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .env("HITCH_HOME", dir.path())
            .env("HITCH_AGENT_CONTEXT", "1")
            .args(["ticket", "list", "--json"]),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["error"]["code"],
        "FORBIDDEN"
    );
}

#[tokio::test]
async fn ticket_skills_are_offline_and_byte_exact() {
    let dir = tempfile::tempdir().unwrap();
    let host = dir.path().join("host");
    std::fs::create_dir(&host).unwrap();
    std::fs::write(host.join("node.local.toml"), "bad = [").unwrap();
    for name in ["tickets", "hitch-tickets"] {
        let data: Value =
            serde_json::from_str(&run(dir.path(), &["skills", "get", name, "--json"]).await)
                .unwrap();
        assert_eq!(data["name"], "hitch-tickets");
        let skill = hitchd_acp::skills::get("hitch-tickets").unwrap();
        assert_eq!(data["content"], skill.content);
        assert_eq!(
            run(dir.path(), &["skills", "get", name]).await.as_bytes(),
            skill.content.as_bytes()
        );
        assert_eq!(data["sha256"], skill.sha256);
        assert_eq!(
            skill.content.as_bytes(),
            std::fs::read(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../runtime-assets/skills/hitch-tickets/SKILL.md"
            ))
            .unwrap()
        );
    }
}
