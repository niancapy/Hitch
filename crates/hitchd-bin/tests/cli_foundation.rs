use hitchd_acp::{
    config::{HitchHomePaths, NodeLocalConfig},
    process_cage::{ManagedChild, ManagedCommandSpec, spawn_and_capture},
};
use hitchd_bin::gateway::{GatewayServer, GatewayState};
use serde_json::{Value, json};
use std::{fs, path::Path, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

fn cli(home: &Path, args: &[&str]) -> ManagedCommandSpec {
    ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
        .env("HITCH_HOME", home)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("HITCH_DISABLE_PATH_HYDRATION", "1")
        .args(args.iter().copied())
}

async fn result(cmd: ManagedCommandSpec, code: i32) -> Value {
    let out = spawn_and_capture(cmd.arg("--json"), Duration::from_secs(10))
        .await
        .unwrap();
    assert_eq!(
        out.status.code(),
        Some(code),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(out.stderr.is_empty());
    serde_json::from_slice(&out.stdout).unwrap()
}

#[tokio::test]
async fn cli_readonly_help_and_missing_daemon() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("absent");
    for args in [vec!["agent-context"], vec!["skills", "get"]] {
        let value = result(cli(&home, &args), 0).await;
        assert_eq!(value["schema_version"], 1);
        for path in [
            "worker hold",
            "thread steer",
            "pty remove",
            "handoff",
            "workspace diff",
            "send",
            "up",
            "peer identity",
            "pty export-excerpt",
            "worker show",
            "workspace inspect",
            "workspace sync",
            "project show",
            "project upsert",
            "project delete",
            "mount upsert",
            "mount lease",
            "mount delete",
        ] {
            assert!(value["commands"].as_array().unwrap().iter().any(
                |v| v["path"] == path && v["example"].as_str().unwrap().starts_with("hitchd ")
            ));
        }
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let fake = tokio::spawn(async move {
        let (mut tcp, _) = listener.accept().await.unwrap();
        let mut buf = [0; 1024];
        let read = tcp.read(&mut buf).await.unwrap();
        assert!(buf[..read].starts_with(b"GET /health "));
        tcp.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{}")
            .await
            .unwrap();
        drop(tcp);
        let (_blocked, _) = listener.accept().await.unwrap();
        std::future::pending::<()>().await
    });
    let wrong = result(cli(&home, &["--listen", &addr, "hosts", "list"]), 1).await;
    assert_eq!(wrong["error"]["code"], "WRONG_SERVICE");
    let expired = result(
        cli(
            &home,
            &["hosts", "list", "--listen", &addr, "--timeout", "50ms"],
        ),
        124,
    )
    .await;
    assert_eq!(expired["error"]["code"], "TIMEOUT");
    assert_eq!(expired["error"]["retryable"], true);
    fake.abort();
    assert!(fake.await.unwrap_err().is_cancelled());
    let missing = result(cli(&home, &["hosts", "list", "--listen", &addr]), 1).await;
    assert_eq!(missing["error"]["code"], "DAEMON_OFFLINE");
    assert!(!home.exists());
}

#[tokio::test]
async fn cli_no_agent_or_forged_owner_fallback() {
    let dir = tempfile::tempdir().unwrap();
    for args in [
        vec!["worker-mcp"],
        vec!["worker-mcp", "--depth", "1", "--parent-thread", "forged"],
        vec!["worker-mcp", "--depth", "0", "--parent-thread", "forged"],
        vec!["worker-mcp", "--bot-id", "forged"],
    ] {
        let out = spawn_and_capture(cli(dir.path(), &args), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(out.status.code(), Some(1));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }
    let ticket = uuid::Uuid::new_v4().to_string();
    let grant = dir.path().join(format!("worker-mcp-catalog-{ticket}"));
    fs::write(&grant, []).unwrap();
    for args in [vec!["worker-mcp"], vec!["hosts", "list"]] {
        let denied = result(
            cli(dir.path(), &args).env("HITCH_WORKER_MCP_TICKET", &ticket),
            1,
        )
        .await;
        assert_eq!(denied["error"]["code"], "AUTH_FAILED");
        assert!(grant.exists());
    }
    fs::remove_file(grant).unwrap();
    let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    let server = GatewayServer::bind("127.0.0.1:0".parse().unwrap(), state)
        .await
        .unwrap();
    let task = tokio::spawn(server.serve());
    for key in [
        "HITCH_AGENT_CONTEXT",
        "HITCHD_AGENT_CONTEXT",
        "HITCH_TOOL_BROKER_TOKEN",
        "HITCH_SESSION_TOKEN",
        "HITCH_WORKER_TOKEN",
    ] {
        for args in [
            vec!["worker-mcp", "--depth", "0"],
            vec!["hosts", "list"],
            vec!["send", "--node", "local", "hi"],
        ] {
            let denied = result(cli(dir.path(), &args).env(key, "1"), 1).await;
            assert_eq!(denied["error"]["code"], "AUTH_FAILED");
        }
    }
    let path = dir.path().join("runtime.json");
    let mut info: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let original = info.clone();
    for key in ["pid", "started_at_ms", "cli_token"] {
        info.clone_from(&original);
        info[key] = if key == "cli_token" {
            json!("a".repeat(64))
        } else {
            json!(0)
        };
        fs::write(&path, info.to_string()).unwrap();
        let response = result(cli(dir.path(), &["hosts", "list"]), 1).await;
        assert_eq!(response["error"]["code"], "AUTH_FAILED");
        assert!(
            !response
                .to_string()
                .contains(original["cli_token"].as_str().unwrap())
        );
    }
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert!(path.exists(), "older server must not remove a replacement");
}

#[tokio::test]
async fn cli_disable_override_and_readonly_status() {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    NodeLocalConfig::load_or_default(&home).unwrap();
    let before = fs::read(home.node_local_toml()).unwrap();
    let mut daemon = ManagedChild::spawn(
        cli(dir.path(), &["daemon", "--listen", "127.0.0.1:0"]).env("HITCH_DISABLE_BOTS", "1"),
    )
    .unwrap();
    let mut lines = BufReader::new(daemon.take_stdout().unwrap()).lines();
    let listening = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(listening.starts_with("hitchd listening on "));
    for args in [
        vec!["status"],
        vec!["doctor"],
        vec!["skills", "get", "hosts"],
        vec!["agent-context"],
    ] {
        let response = result(cli(dir.path(), &args), 0).await;
        assert_eq!(response["bots_enabled"], false);
        assert!(!response.to_string().contains("cli_token"));
        if args[0] == "doctor" {
            assert!(!response.to_string().contains(dir.path().to_str().unwrap()));
        }
    }
    assert_eq!(fs::read(home.node_local_toml()).unwrap(), before);
    daemon.terminate().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn cli_alias_uses_invoked_name_and_validates_before_connecting() {
    let dir = tempfile::tempdir().unwrap();
    for file in ["hitch", "hitch.exe"] {
        let bin = dir.path().join(file);
        std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_hitchd"), &bin).unwrap();
        let cmd = || ManagedCommandSpec::new(&bin).env("HITCH_HOME", dir.path());
        let guide = result(cmd().arg("agent-context"), 0).await;
        assert_eq!(guide["executable"], "hitch");
        assert!(
            guide["commands"]
                .as_array()
                .unwrap()
                .iter()
                .all(|c| c["example"].as_str().unwrap().starts_with("hitch "))
        );
        let error = result(
            cmd().args(["thread", "send", "id", "--file", "-", "also-text"]),
            2,
        )
        .await;
        assert_eq!(error["ok"], false);
        assert_eq!(error["error"]["nextSteps"][0], "hitch skills get");
        let json_help = spawn_and_capture(cmd().args(["--json", "--help"]), Duration::from_secs(5))
            .await
            .unwrap();
        assert!(json_help.status.success());
        let catalog: Value = serde_json::from_slice(&json_help.stdout).unwrap();
        assert!(
            catalog["commands"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["path"] == "bot ask")
        );
        let help = spawn_and_capture(cmd().arg("--help"), Duration::from_secs(5))
            .await
            .unwrap();
        assert!(
            String::from_utf8(help.stdout)
                .unwrap()
                .contains("hitch hosts list")
        );
    }
}

#[cfg(unix)]
#[test]
fn discovery_refuses_links_oversized_files_and_writable_parents() {
    use hitchd_bin::gateway::Runtime;
    use std::os::unix::fs::{PermissionsExt, symlink};
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let file = dir.path().join("runtime.json");
    let data = json!({"pid":1,"node_id":"local","listen_addr":"127.0.0.1:9400","started_at_ms":42,
        "cli_token":"a".repeat(64),"daemon_version":"1"})
    .to_string();
    fs::write(&file, &data).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(Runtime::read(&home).unwrap().pid, 1);
    fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();
    assert!(Runtime::read(&home).is_err());
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&file, format!("{data}{}", " ".repeat(8192))).unwrap();
    assert!(Runtime::read(&home).is_err());
    fs::write(&file, &data).unwrap();
    let target = dir.path().join("target");
    fs::rename(&file, &target).unwrap();
    symlink(&target, &file).unwrap();
    assert!(Runtime::read(&home).is_err());
    fs::remove_file(&file).unwrap();
    fs::rename(target, file).unwrap();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o770)).unwrap();
    assert!(Runtime::read(&home).is_err());
}

#[tokio::test]
async fn cli_broken_runtime_is_diagnostic_only_for_readonly_commands() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let state = GatewayState::open(HitchHomePaths::new(root)).unwrap();
    let server = GatewayServer::bind("127.0.0.1:0".parse().unwrap(), state)
        .await
        .unwrap();
    let addr = server.local_addr().unwrap().to_string();
    let task = tokio::spawn(server.serve());
    let path = root.join("runtime.json");
    let mut stale: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    stale["pid"] = json!(0);
    for data in [stale.to_string(), "{broken".into()] {
        fs::write(&path, &data).unwrap();
        for args in [vec!["skills", "get"], vec!["agent-context"]] {
            assert_eq!(result(cli(root, &args), 0).await["schema_version"], 1);
        }
        for name in ["doctor", "status"] {
            let diag = result(cli(root, &[name, "--listen", &addr]), 0).await;
            assert_eq!(diag["problem"], "AUTH_FAILED", "{diag}");
            assert!(
                !diag
                    .to_string()
                    .contains(stale["cli_token"].as_str().unwrap())
            );
        }
        let err = result(cli(root, &["hosts", "list", "--listen", &addr]), 1).await;
        assert_eq!(err["error"]["code"], "AUTH_FAILED");
        assert_eq!(err["error"]["retryable"], false);
        assert_eq!(fs::read_to_string(&path).unwrap(), data);
    }
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}

#[tokio::test]
async fn cli_legacy_status_on_foreign_and_refused_port() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("missing");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let fake = tokio::spawn(async move {
        let (mut tcp, _) = listener.accept().await.unwrap();
        let mut buf = [0; 1024];
        tcp.read_exact(&mut buf[..5]).await.unwrap();
        tcp.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{}")
            .await
            .unwrap();
    });
    let args = ["status", "--listen", &addr];
    let offline = result(cli(&home, &args), 0).await;
    assert_eq!(offline["online"], false);
    assert_eq!(offline["problem"], "WRONG_SERVICE");
    fake.await.unwrap();
    let refused = result(cli(&home, &args), 0).await;
    assert_eq!(refused["online"], false);
    assert_eq!(refused["problem"], "DAEMON_OFFLINE");
    assert!(!home.exists());
}

#[tokio::test]
async fn cli_help_and_json_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let run = async |args: &[&str]| {
        spawn_and_capture(cli(dir.path(), args), Duration::from_secs(5))
            .await
            .unwrap()
    };
    let legacy = run(&["--version", "extra"]).await;
    assert_eq!(legacy.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&legacy.stderr).contains("hitchd daemon"));
    for args in [
        vec!["unknown", "--", "--json"],
        vec!["--version", "--", "--json"],
    ] {
        let out = run(&args).await;
        assert_eq!(out.status.code(), Some(2));
        assert!(out.stdout.is_empty());
    }
    let denied = spawn_and_capture(
        cli(dir.path(), &["daemon", "--", "--json"]).env("HITCH_AGENT_CONTEXT", "1"),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(denied.status.code(), Some(1));
    assert!(denied.stdout.is_empty());
    for flag in ["-h", "--help"] {
        let help = run(&["thread", "send", flag]).await;
        assert!(help.status.success());
        let text = String::from_utf8(help.stdout).unwrap();
        assert!(text.contains("hitchd thread send <thread_id>") && text.contains("--wait"));
        assert!(!text.contains("thread delete"));
    }
    assert!(fs::read_dir(dir.path()).unwrap().next().is_none());
}

#[tokio::test]
async fn bot_owner_global_help_and_catalog() {
    let dir = tempfile::tempdir().unwrap();
    let help = spawn_and_capture(
        cli(dir.path(), &["--json", "--help"]),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert!(help.status.success(), "{:?}", help.stdout);
    assert!(String::from_utf8_lossy(&help.stdout).contains("bot create"));
    let catalog = result(cli(dir.path(), &["agent-context"]), 0).await;
    let skill = result(cli(dir.path(), &["skills", "get", "bots"]), 0).await;
    for sub in [
        "list",
        "create",
        "show",
        "update",
        "delete",
        "wake",
        "sleep",
        "send",
        "ask",
        "consult",
        "soul get",
        "soul set",
        "memory get",
        "memory set",
        "memory search",
        "memory forget",
        "memory history",
    ] {
        for value in [&catalog, &skill] {
            assert!(
                value["commands"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|v| v["path"] == format!("bot {sub}")),
                "{sub}"
            );
        }
    }
}

#[tokio::test]
async fn p4_catalog_includes_every_goal_task_and_routine_action() {
    let dir = tempfile::tempdir().unwrap();
    let catalog = result(cli(dir.path(), &["agent-context"]), 0).await;
    for (topic, prefix, actions) in [
        ("rooms", "room goal", "show set clear"),
        ("rooms", "room task", "list add assign update cancel"),
        (
            "bots",
            "bot routine",
            "list show create update pause resume run delete",
        ),
    ] {
        let skill = result(cli(dir.path(), &["skills", "get", topic]), 0).await;
        for action in actions.split_whitespace() {
            let path = format!("{prefix} {action}");
            for result in [&skill, &catalog] {
                assert!(
                    result["commands"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|cmd| cmd["path"] == path),
                    "{path}"
                );
            }
        }
    }
}

#[tokio::test]
async fn p4_windows_wrapper_forwards_cli_identity_help_and_errors() {
    let dir = tempfile::tempdir().unwrap();
    let cmd = |args: &[&str]| cli(dir.path(), args).env("HITCH_CLI_AS_HITCH", "1");
    let help = spawn_and_capture(cmd(&["--help"]), Duration::from_secs(5))
        .await
        .unwrap();
    assert!(help.status.success());
    let output = String::from_utf8(help.stdout).unwrap();
    assert!(output.starts_with("Usage: hitch "));
    assert!(output.contains("hitch bot routine run"));
    assert!(!output.contains("hitchd daemon"));
    let err = result(cmd(&["room", "goal", "set", "Team"]), 2).await;
    assert_eq!(err["error"]["code"], "USAGE");
    assert_eq!(err["error"]["nextSteps"][0], "hitch skills get");
    assert_eq!(err["error"]["retryable"], false);
}

#[tokio::test]
async fn collaboration_skills_offline_and_agent_isolation() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("node.local.toml"), "invalid = [").unwrap();
    for name in [
        "hitch-bots",
        "hitch-orchestration",
        "hitch-rooms",
        "hitch-tickets",
        "hitch-cli",
    ] {
        let data = result(
            cli(dir.path(), &["skills", "get", name]).env("HITCH_AGENT_CONTEXT", "1"),
            0,
        )
        .await;
        assert_eq!(data["name"], name);
        assert!(
            data["content"]
                .as_str()
                .unwrap()
                .contains(&format!("name: {name}"))
        );
        assert_eq!(data["sha256"].as_str().unwrap().len(), 64);
    }
    let alias = result(
        cli(dir.path(), &["skills", "get", "tickets"]).env("HITCH_AGENT_CONTEXT", "1"),
        0,
    )
    .await;
    assert_eq!(alias["name"], "hitch-tickets");
    assert_eq!(
        alias["content"],
        hitchd_acp::skills::get("hitch-tickets").unwrap().content
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("node.local.toml")).unwrap(),
        "invalid = ["
    );
    for op in ["status", "install", "uninstall"] {
        let denied = result(
            cli(dir.path(), &["skills", op]).env("HITCH_AGENT_CONTEXT", "1"),
            1,
        )
        .await;
        assert_eq!(denied["error"]["code"], "AUTH_FAILED");
    }
}
