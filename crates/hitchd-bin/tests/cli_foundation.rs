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
