use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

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
        "hitchd 2.0.0-alpha.1"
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
    assert_eq!(slots.len(), 5);
    let summary = run(dir.path(), &["probe", "--home", "node"]).await;
    for (slot, label) in [
        ("codex", "Codex"),
        ("antigravity", "Antigravity"),
        ("claude", "Claude"),
        ("builtin_pi", "BuiltinPi"),
        ("system_pi", "SystemPi"),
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
