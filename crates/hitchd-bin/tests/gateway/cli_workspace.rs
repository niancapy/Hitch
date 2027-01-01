use super::*;
use handoff::{mount, node_with_tui};

pub(super) async fn cli(node: &Server, args: &[&str]) -> Value {
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    let out = spawn_and_capture(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .env("HITCH_HOME", node.dir.path())
            .cwd(node.dir.path())
            .args(args.iter().copied())
            .arg("--json"),
        Duration::from_secs(15),
    )
    .await
    .unwrap();
    assert!(
        out.status.success(),
        "{args:?} {} {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cli_remote_chat_and_control() {
    let caller = node_with_tui().await;
    let peer = node_with_tui().await;
    mesh::pair(&mut caller.connect().await, &peer).await;
    mount(&peer, "remote").await;
    timeout(Duration::from_secs(5), async {
        while caller
            .hub
            .storage
            .get_mount(&MountId("remote".into()))
            .unwrap()
            .is_none()
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let hosts = cli(&caller, &["hosts", "list", "--online"]).await;
    let remote = hosts
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["node_id"] == peer.node)
        .unwrap();
    assert_eq!(remote["status"], "online");
    let ping = cli(&caller, &["hosts", "ping", "lab"]).await;
    assert_eq!(ping["node_id"], peer.node);
    assert!(ping["round_trip_ms"].is_u64(), "{ping}");
    assert_eq!(remote["enabled_agents"][0]["slot"], "codex");
    assert_eq!(
        cli(&caller, &["mount", "list", "--node", "lab"]).await[0]["mount_id"],
        "remote"
    );
    assert_eq!(
        cli(&caller, &["project", "list"]).await[0]["project_id"],
        "project"
    );
    let request_id = uuid::Uuid::new_v4().to_string();
    let args = [
        "send",
        "--node",
        "lab",
        "--wait",
        "--request-id",
        &request_id,
        "first",
    ];
    let sent = cli(&caller, &args).await;
    assert_eq!(sent["target_node_id"], peer.node);
    assert_eq!(sent["request_id"], request_id);
    assert_eq!(sent["final_text"], "done");
    assert_eq!(cli(&caller, &args).await["turn_id"], sent["turn_id"]);
    let id = sent["thread_id"].as_str().unwrap();
    let t = cli(&caller, &["thread", "list", "--node", &peer.node]).await;
    assert_eq!(t[0]["thread_id"], id);
    assert_eq!(
        cli(&caller, &["thread", "send", id, "--wait", "second"]).await["final_text"],
        "done"
    );
    let events = cli(&caller, &["thread", "show", id, "--limit", "1"]).await;
    assert_eq!(events.as_array().unwrap().len(), 1);
    assert_eq!(events[0]["event_kind"], "turn_completed");
    assert_eq!(
        cli(&caller, &["worker", "hold", "--thread", id, "on"]).await["hold"],
        true
    );
    assert_eq!(
        cli(&caller, &["worker", "list", "--thread", id]).await["hold"],
        true
    );
    assert_eq!(
        cli(&caller, &["worker", "hold", "--thread", id, "off"]).await["hold"],
        false
    );
    assert!(
        cli(&caller, &["workspace", "diff", "--thread", id])
            .await
            .is_array()
    );
    let moved = cli(
        &caller,
        &[
            "handoff",
            "--from-thread",
            id,
            "--to-chat",
            "--node",
            "lab",
            "--adapter",
            "codex",
            "--request-id",
            &uuid::Uuid::new_v4().to_string(),
        ],
    )
    .await;
    assert_eq!(moved["to_node_id"], peer.node);
    assert_ne!(moved["to_thread_id"], id);
    assert_eq!(
        cli(&caller, &["thread", "delete", id, "--force"]).await["deleted"],
        true
    );
}

#[tokio::test]
async fn cli_terminal_and_discovery_lifetime() {
    let server = node_with_tui().await;
    let file = server.dir.path().join("runtime.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }
    let status = cli(&server, &["status"]).await;
    assert_eq!(status["online"], true);
    assert_eq!(status["bots_enabled"], true);
    let pty = cli(
        &server,
        &[
            "pty",
            "spawn",
            "--node",
            "local",
            "--shell",
            "node",
            "--cwd",
            server.dir.path().to_str().unwrap(),
        ],
    )
    .await;
    let id = pty["pty_id"].as_str().unwrap();
    assert_eq!(cli(&server, &["pty", "list"]).await[0]["pty_id"], id);
    let preview = cli(
        &server,
        &[
            "pty",
            "export-excerpt",
            id,
            "--node",
            "local",
            "--max-chars",
            "100",
        ],
    )
    .await;
    assert_eq!(preview["pty_id"], id);
    assert!(preview["excerpt"].as_str().unwrap().chars().count() <= 100);
    assert_eq!(
        cli(&server, &["pty", "kill", id, "--node", "local"]).await["pty_id"],
        id
    );
    assert_eq!(
        cli(
            &server,
            &["pty", "remove", id, "--node", "local", "--force"]
        )
        .await["removed"],
        true
    );
    let _dir = server.shutdown().await;
    assert!(!file.exists());
}

#[tokio::test]
async fn cli_stdin_async_and_turn_scoped_events() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    use tokio::io::AsyncBufReadExt;
    let server = node_with_tui().await;
    let command = || {
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .env("HITCH_HOME", server.dir.path())
            .cwd(server.dir.path())
            .arg("--json")
    };
    let mut child =
        ManagedChild::spawn(command().args(["send", "--node", "local", "--file", "-"])).unwrap();
    child
        .take_stdin()
        .unwrap()
        .write_all(b"from stdin")
        .await
        .unwrap();
    let out = child
        .wait_with_output_timeout(Duration::from_secs(5))
        .await
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    let ids: Value = serde_json::from_slice(&out.stdout).unwrap();
    let id = ids["thread_id"].as_str().unwrap();
    assert_eq!(ids["target_node_id"], server.node);
    assert!(uuid::Uuid::parse_str(ids["request_id"].as_str().unwrap()).is_ok());
    assert_eq!(ids.as_object().unwrap().len(), 4);
    let mut watcher = ManagedChild::spawn(command().args(["thread", "watch", id])).unwrap();
    let mut lines = tokio::io::BufReader::new(watcher.take_stdout().unwrap()).lines();
    timeout(Duration::from_secs(5), async {
        let mut got_body = false;
        loop {
            let line = lines.next_line().await.unwrap().unwrap();
            let row: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(row["turn_id"], ids["turn_id"]);
            if row["event_kind"] == "user_message" {
                assert_eq!(row["payload"]["text"], "from stdin");
                got_body = true;
            }
            if row["event_kind"] == "turn_completed" {
                assert!(got_body);
                break;
            }
        }
    })
    .await
    .unwrap();
    watcher.terminate().await.unwrap();
    let file = server.dir.path().join("prompt");
    std::fs::write(&file, "from file").unwrap();
    let reply = cli(
        &server,
        &["thread", "send", id, "--wait", "--file", "prompt", "--full"],
    )
    .await;
    assert_eq!(reply["event"]["turn_id"], reply["turn_id"]);
    assert_ne!(ids["turn_id"], reply["turn_id"]);
    let turn = cli(&server, &["thread", "send", id, "stream then cancel"]).await;
    let cancelled = cli(
        &server,
        &[
            "thread",
            "cancel",
            id,
            "--turn",
            turn["turn_id"].as_str().unwrap(),
        ],
    )
    .await;
    assert_eq!(cancelled.get("result"), Some(&Value::Null));
    assert!(uuid::Uuid::parse_str(cancelled["request_id"].as_str().unwrap()).is_ok());
    timeout(Duration::from_secs(5), async {
        loop {
            if server
                .hub
                .storage
                .get_thread(&ThreadId(id.into()))
                .unwrap()
                .unwrap()
                .status
                == ThreadStatus::Cancelled
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn cli_tui_cannot_inherit_owner_access() {
    let server = node_with_tui().await;
    let mut ws = server.connect().await;
    let root = server.dir.path();
    let check = r#"
        const child = require('node:child_process').spawnSync(process.argv[1], ['hosts','list','--json'], {encoding:'utf8',windowsHide:true});
        require('node:fs').writeFileSync('result',JSON.stringify([child.status,JSON.parse(child.stdout).error?.code,!!process.env.HITCH_CLI_TOKEN]));
    "#;
    let patch=call(&mut ws,"node.settings_patch",json!({"target_node_id":server.node,"expected_revision":1,
        "patch":{"agent_configs":[{"adapter":{"slot":"codex"},"tui_extra_args":["-e",check,env!("CARGO_BIN_EXE_hitchd")]}]}})).await;
    assert_eq!(patch["result"]["config_revision"], 2, "{patch}");
    let spawned = call(
        &mut ws,
        "pty.spawn",
        json!({"target_node_id":server.node,"cwd":root,
        "session_kind":{"kind":"agent_tui_worker","adapter":{"slot":"codex"},"extra_args":[]},
        "create_new_worktree":false,"initial_cols":80,"initial_rows":24}),
    )
    .await;
    assert!(spawned["result"]["pty_id"].is_string(), "{spawned}");
    let result: Value = timeout(Duration::from_secs(7), async {
        loop {
            if let Ok(bytes) = std::fs::read(root.join("result"))
                && let Ok(row) = serde_json::from_slice(&bytes)
            {
                break row;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(result, json!([1, "AUTH_FAILED", false]));
}

#[tokio::test]
async fn cli_custom_tui_reports_required_manual_brief() {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.custom_acp.push(serde_json::from_value(json!({"slot_id":"demo","label":"demo","enabled":true,"command":"node","tui_command":"node","tui_extra_args":["-e","setInterval(()=>{},1000)"]})).unwrap());
    config.save_atomic(&home).unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    mount(&server, "source").await;
    let thread = cli(
        &server,
        &[
            "thread",
            "create",
            "--node",
            "local",
            "--mount",
            "source",
            "--adapter",
            "codex",
        ],
    )
    .await;
    let result = cli(
        &server,
        &[
            "handoff",
            "--from-thread",
            thread["thread_id"].as_str().unwrap(),
            "--to-tui",
            "--node",
            "local",
            "--adapter",
            "custom_acp:demo",
            "brief",
        ],
    )
    .await;
    assert_eq!(result["requires_manual_copy"], true);
    assert!(uuid::Uuid::parse_str(result["request_id"].as_str().unwrap()).is_ok());
    assert_eq!(result["handoff_id"], result["request_id"]);
    let path = result["brief_path"].as_str().unwrap();
    assert!(path.starts_with("handoff-briefs/"));
    assert!(
        std::fs::read_to_string(server.dir.path().join(path))
            .unwrap()
            .contains("brief")
    );
    cli(
        &server,
        &[
            "pty",
            "kill",
            result["to_pty_id"].as_str().unwrap(),
            "--node",
            "local",
        ],
    )
    .await;
}

#[tokio::test]
async fn cli_projects_mounts_inspection_and_leases() {
    let node = node_with_tui().await;
    let root = node.dir.path().join("source");
    m5::init_git_repo(&root);
    let file = node.dir.path().join("params.json");
    std::fs::write(
        &file,
        json!({"project_id":"demo","name":"Example"}).to_string(),
    )
    .unwrap();
    let project = cli(
        &node,
        &["project", "upsert", "--file", file.to_str().unwrap()],
    )
    .await;
    assert_eq!(project["project_id"], "demo");
    assert!(uuid::Uuid::parse_str(project["request_id"].as_str().unwrap()).is_ok());
    assert_eq!(
        cli(&node, &["project", "show", "demo"]).await["name"],
        "Example"
    );
    let params = json!({"mount_id":"source","project_id":"demo","node_id":node.node,
        "local_path":root,"role":"primary-dev","strategy_kind":"git_worktree"});
    assert_eq!(
        cli(&node, &["mount", "upsert", &params.to_string()]).await["mount_id"],
        "source"
    );
    let report = cli(
        &node,
        &[
            "workspace",
            "inspect",
            root.to_str().unwrap(),
            "--node",
            "local",
        ],
    )
    .await;
    assert_eq!(report["node_id"], node.node);
    assert_eq!(
        report["canonical_path"],
        json!(root.canonicalize().unwrap())
    );
    let mut lease = vec![
        "mount", "lease", "acquire", "--mount", "source", "--run", "one", "--node", "local",
    ];
    let acquired = cli(&node, &lease).await;
    assert_eq!(acquired["lease_epoch"], 1);
    assert_eq!(acquired["holder_node_id"], node.node);
    lease.extend(["--epoch", "1"]);
    lease[2] = "renew";
    assert_eq!(cli(&node, &lease).await["lease_epoch"], 1);
    lease[2] = "verify";
    assert_eq!(cli(&node, &lease).await["valid"], true);
    lease[2] = "release";
    assert_eq!(cli(&node, &lease).await.get("result"), Some(&Value::Null));
    lease[2] = "verify";
    assert_eq!(cli(&node, &lease).await["valid"], false);
    assert_eq!(
        cli(&node, &["mount", "delete", "source"]).await["deleted"],
        true
    );
    assert_eq!(
        cli(&node, &["project", "delete", "demo"]).await["deleted"],
        true
    );
}

#[tokio::test]
async fn cli_writable_mount_candidates_are_explicit() {
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    let node = node_with_tui().await;
    let remote = node_with_tui().await;
    mesh::pair(&mut node.connect().await, &remote).await;
    for expected in [vec![], vec!["one", "two"]] {
        for name in &expected {
            mount(&remote, name).await;
            timeout(Duration::from_secs(5), async {
                while node
                    .hub
                    .storage
                    .get_mount(&MountId(name.to_string()))
                    .unwrap()
                    .is_none()
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
        }
        let out = spawn_and_capture(
            ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
                .env("HITCH_HOME", node.dir.path())
                .args(["send", "--node", "lab", "test", "--json"]),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert_eq!(out.status.code(), Some(1));
        let err: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(err["error"]["code"], "AMBIGUOUS");
        assert_eq!(err["error"]["retryable"], false);
        let listed = err["error"]["message"]
            .as_str()
            .unwrap()
            .split_once("Candidates: ")
            .unwrap()
            .1;
        assert_eq!(listed, format!("[{}]", expected.join(", ")));
    }
}
