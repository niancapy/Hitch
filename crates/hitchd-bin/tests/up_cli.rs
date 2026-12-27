use hitchd_acp::{
    config::{HitchHomePaths, NodeLocalConfig},
    process_cage::{ManagedChild, ManagedCommandSpec, spawn_and_capture},
};
use hitchd_bin::gateway::{GatewayServer, GatewayState};
use serde_json::Value;
use std::{fs, net::TcpListener, path::Path, process::Output, time::Duration};

fn command(root: &Path, args: &[&str]) -> ManagedCommandSpec {
    ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
        .cwd(root)
        .env("PATH", root)
        .env("HITCH_DISABLE_PATH_HYDRATION", "1")
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env("PI_CODING_AGENT_DIR", root.join(".pi/agent"))
        .env("COMPUTERNAME", " test-box ")
        .env("HOSTNAME", " test-box ")
        .args(args.iter().copied())
}

async fn cli(root: &Path, args: &[&str]) -> Output {
    spawn_and_capture(command(root, args), Duration::from_secs(15))
        .await
        .unwrap()
}

fn stdout(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn fixture(root: &Path, name: &str) {
    #[cfg(windows)]
    fs::write(root.join(format!("{name}.cmd")), "@echo off\r\nif defined PI_CODING_AGENT_DIR echo touched > \"%PI_CODING_AGENT_DIR%\\marker\"\r\necho 1.2.3\r\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = root.join(name);
        fs::write(&path, "#!/bin/sh\nif [ -n \"$PI_CODING_AGENT_DIR\" ]; then echo touched > \"$PI_CODING_AGENT_DIR/marker\"; fi\necho 1.2.3\n").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
}

#[tokio::test]
async fn first_up_selects_only_available_engines_and_respects_later_edits() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let host = root.join(".pi/agent");
    fs::create_dir_all(host.join("skills/demo")).unwrap();
    fs::write(host.join("skills/demo/SKILL.md"), "fixture").unwrap();
    fs::write(
        host.join("auth.json"),
        r#"{"anthropic":{"type":"api_key","key":"fixture-token"}}"#,
    )
    .unwrap();
    fixture(root, "pi");
    let home = HitchHomePaths::new(root.join("node"));
    let addr = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .to_string();
    let args = ["up", "--dry-run", "--home", "node", "--listen", &addr];
    let text = stdout(cli(root, &args).await);
    for expected in [
        "test-box",
        "http://",
        &addr,
        "Hitch Agent missing",
        "Pi enabled",
        "1.2.3",
        "1 local skills",
        "zero-touch: ~/.pi/agent untouched",
    ] {
        assert!(text.contains(expected), "{text}");
    }
    let summary = stdout(cli(root, &["status", "--listen", &addr, "--home", "node"]).await);
    let probe = stdout(cli(root, &["probe", "--home", "node"]).await);
    assert!(summary.contains("Pi enabled"));
    assert!(probe.contains("Hitch Agent disabled") && probe.contains("Pi enabled"));
    for output in [&text, &summary, &probe] {
        assert!(
            !output.contains("SystemPi") && !output.contains("BuiltinPi"),
            "{output}"
        );
    }
    assert!(!home.state_sqlite().exists());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    assert_eq!(config.display_name, "test-box");
    assert!(config.agents.system_pi.enabled);
    assert!(!config.agents.builtin_pi.enabled && !config.agents.antigravity.enabled);
    let status: Value = serde_json::from_str(&stdout(
        cli(
            root,
            &["status", "--listen", &addr, "--home", "node", "--json"],
        )
        .await,
    ))
    .unwrap();
    assert_eq!(status["online"], false);
    assert_eq!(status["display_name"], "test-box");
    assert_eq!(status["engines"][0]["version"], "1.2.3");
    assert_eq!(status["engines"][0]["adapter"]["slot"], "system_pi");
    assert!(!host.join("marker").exists());
    config.agents.system_pi.enabled = false;
    config.save_atomic(&home).unwrap();
    let before = fs::read(home.node_local_toml()).unwrap();
    stdout(cli(root, &args).await);
    assert_eq!(fs::read(home.node_local_toml()).unwrap(), before);
}

#[tokio::test]
async fn default_bridge_requires_npx() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fixture(root, "codex");
    fixture(root, "claude");
    let addr = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .to_string();
    let text = stdout(
        cli(
            root,
            &["up", "--dry-run", "--home", "node", "--listen", &addr],
        )
        .await,
    );
    assert!(text.contains("npx"), "{text}");
    let config = NodeLocalConfig::load_or_default(&HitchHomePaths::new(root.join("node"))).unwrap();
    assert!(!config.agents.codex.enabled && !config.agents.claude.enabled);
    fixture(root, "npx");
    stdout(
        cli(
            root,
            &[
                "up",
                "--dry-run",
                "--home",
                "with-bridge",
                "--listen",
                &addr,
            ],
        )
        .await,
    );
    let config =
        NodeLocalConfig::load_or_default(&HitchHomePaths::new(root.join("with-bridge"))).unwrap();
    assert!(config.agents.codex.enabled && config.agents.claude.enabled);
}

#[tokio::test]
async fn help_places_common_commands_before_plumbing() {
    let temp = tempfile::tempdir().unwrap();
    let help = stdout(cli(temp.path(), &["--help"]).await);
    let (common, internal) = help.split_once("Internal / Plumbing commands").unwrap();
    for name in ["up", "status", "probe", "daemon", "service", "pair"] {
        assert!(common.contains(&format!("hitchd {name}")), "{help}");
    }
    for name in ["worker-mcp", "board-mcp", "stdio-bridge", "promote"] {
        assert!(internal.contains(name) && !common.contains(name), "{help}");
    }
}

#[tokio::test]
async fn foreground_up_serves_health_and_pairs_on_the_live_node() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::time::timeout;

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let addr = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .to_string();
    let mut child = ManagedChild::spawn(command(
        root,
        &[
            "up",
            "--no-open",
            "--pair",
            "--listen",
            &addr,
            "--home",
            "node",
        ],
    ))
    .unwrap();
    let mut lines = BufReader::new(child.take_stdout().unwrap()).lines();
    timeout(Duration::from_secs(15), async {
        while let Some(line) = lines.next_line().await.unwrap() {
            if line.contains("hitch://pair?") {
                return;
            }
        }
        panic!("foreground daemon exited before pairing");
    })
    .await
    .unwrap();
    let status = stdout(cli(root, &["status", "--listen", &addr, "--home", "node"]).await);
    assert!(status.contains("test-box online") && status.contains(&addr));
    #[cfg(unix)]
    {
        let kill = ManagedCommandSpec::new("kill")
            .arg("-INT")
            .arg(child.pid().unwrap().to_string());
        assert!(
            spawn_and_capture(kill, Duration::from_secs(2))
                .await
                .unwrap()
                .status
                .success()
        );
        assert!(
            timeout(Duration::from_secs(5), child.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
        assert!(!root.join("node/daemon.pid").exists());
    }
    #[cfg(windows)]
    child.terminate().await.unwrap();
}

#[tokio::test]
async fn reuses_matching_daemon_and_rejects_foreign_node() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let home = HitchHomePaths::new(root.join("node"));
    let state = GatewayState::open(home).unwrap();
    let server = GatewayServer::bind("127.0.0.1:0".parse().unwrap(), state)
        .await
        .unwrap();
    let addr = server.local_addr().unwrap().to_string();
    let task = tokio::spawn(server.serve());
    let text = stdout(
        cli(
            root,
            &[
                "up",
                "--no-open",
                "--pair",
                "--listen",
                &addr,
                "--home",
                "node",
            ],
        )
        .await,
    );
    assert!(
        text.contains("already running") && text.contains("hitch://pair?") && text.contains("SSH")
    );
    let link = text
        .split_whitespace()
        .find(|s| s.starts_with("hitch://pair?"))
        .unwrap();
    let payload = hitchd_mesh::access_link::parse_access_link(link).unwrap();
    assert_eq!(payload.endpoint_url, format!("ws://{addr}/mesh"));
    let status: Value = serde_json::from_str(&stdout(
        cli(
            root,
            &["status", "--listen", &addr, "--home", "node", "--json"],
        )
        .await,
    ))
    .unwrap();
    assert_eq!(status["online"], true);
    let other = cli(
        root,
        &["up", "--no-open", "--listen", &addr, "--home", "other"],
    )
    .await;
    assert!(!other.status.success());
    let error = String::from_utf8(other.stderr).unwrap();
    assert!(
        error.contains(&addr) && error.contains("--listen 127.0.0.1:"),
        "{error}"
    );
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}
