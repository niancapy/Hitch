use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use hitchd_acp::process_cage::{ManagedCommandSpec, ProcessCageError};
use hitchd_mesh::{
    peer_store::PeerTrustStore,
    ssh_bootstrap::{
        BinarySourceProvider, ReleaseBinary, SshBootstrapper, build_stdio_bridge_spec,
    },
    ssh_scanner::{Result, SshCommandRunner, SshConfigScanner, SshError, SystemSshRunner},
};
use hitchd_protocol::{
    NodeId, SshBootstrapStage as Stage, SshConnectionState, SshHostTarget, SshTargetSource,
};
use hitchd_storage::{SecretRedactor, Storage};
use tempfile::tempdir;
use tokio::{fs::File, io::AsyncReadExt};

fn manual() -> SshHostTarget {
    SshHostTarget {
        target_id: "one".into(),
        label: "Manual".into(),
        source: SshTargetSource::Manual,
        hostname: "box.example".into(),
        username: "User".into(),
        port: 2222,
        identity_file: Some("key with spaces".into()),
        proxy_jump: Some("alice@jump:22".into()),
        use_multiplexing: true,
        reconnect_on_launch: false,
        bound_node_id: None,
        transport_mode: None,
        transport_revision: None,
        connection_state: SshConnectionState::Disconnected,
    }
}

fn arguments(spec: &ManagedCommandSpec) -> Vec<&str> {
    assert!(!spec.allow_gui_window);
    spec.args.iter().map(|a| a.to_str().unwrap()).collect()
}

#[derive(Default)]
struct Resolver(Mutex<Vec<String>>);

#[async_trait]
impl SshCommandRunner for Resolver {
    async fn run(&self, spec: ManagedCommandSpec, stdin: Option<File>) -> Result<String> {
        assert!(stdin.is_none());
        let args = arguments(&spec);
        assert_eq!(&args[..2], ["-G", "--"]);
        let alias = args[2];
        self.0.lock().unwrap().push(alias.into());
        tokio::task::yield_now().await;
        let (user, host, port, jump) = match alias {
            "first" => ("User", "BOX.example", 2222, "alice@jump:22"),
            "duplicate" => ("User", "box.example", 2222, "alice@jump:22"),
            "different-user" => ("user", "box.example", 2222, "alice@jump:22"),
            "different-port" => ("User", "box.example", 22, "alice@jump:22"),
            "different-jump" => ("User", "box.example", 2222, "none"),
            "fail" => return Err(SshError::Exit(Some(255))),
            _ => panic!("unexpected alias {alias}"),
        };
        Ok(format!(
            "user {user}\nhostname {host}\nport {port}\nproxyjump {jump}\nidentityfile ~/key one\nidentityfile ~/ignored\nproxycommand echo %h\n"
        ))
    }
}

#[tokio::test]
async fn recursive_scan_merges_by_endpoint_and_persists_visibility() {
    let dir = tempdir().unwrap();
    let ssh = dir.path().join(".ssh");
    fs::create_dir_all(ssh.join("config.d")).unwrap();
    fs::write(
        ssh.join("config"),
        "Host * !excluded -oProxyCommand=bad f?o first # ignored\nInclude config.d/*.conf\n",
    )
    .unwrap();
    fs::write(
        ssh.join("config.d/a.conf"),
        "host=duplicate different-user first\nMatch all\n Include \"~/other file\"\n",
    )
    .unwrap();
    fs::write(ssh.join("config.d/b.conf"), "Host different-port\n").unwrap();
    fs::write(ssh.join("config.d/ignored"), "Host ignored\n").unwrap();
    fs::write(
        dir.path().join("other file"),
        format!(
            "Include \"{}\"\nHost different-jump",
            ssh.join("config").display()
        ),
    )
    .unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    let runner = Resolver::default();
    let found = scanner
        .scan_and_merge_ssh_config(&ssh, &runner)
        .await
        .unwrap();
    assert_eq!(found.len(), 4);
    assert_eq!(runner.0.lock().unwrap().len(), 5);
    let first = &found[0];
    assert_eq!(first.label, "first");
    assert_eq!(first.hostname, "box.example");
    assert_eq!(first.identity_file.as_deref(), Some("~/key one"));
    let bridge = build_stdio_bridge_spec(first, &[]).unwrap();
    assert!(arguments(&bridge).ends_with(&[
        "--",
        "first",
        "~/.hitch/bin/hitchd-stable mesh stdio-bridge"
    ]));
    scanner
        .bind_remote_node(&first.target_id, &NodeId("bound".into()), "1.0.0", 42)
        .unwrap();
    scanner.dismiss_ssh_alias("first").unwrap();
    drop(scanner);
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    runner.0.lock().unwrap().clear();
    assert_eq!(
        scanner
            .scan_and_merge_ssh_config(&ssh, &runner)
            .await
            .unwrap()
            .len(),
        3
    );
    assert!(!runner.0.lock().unwrap().iter().any(|a| a == "first"));
    assert_eq!(scanner.list_ssh_targets().unwrap().len(), 3);
    scanner.restore_ssh_alias("first").unwrap();
    assert_eq!(scanner.list_ssh_targets().unwrap().len(), 4);
    let again = scanner
        .scan_and_merge_ssh_config(&ssh, &runner)
        .await
        .unwrap();
    assert_eq!(again[0].target_id, first.target_id);
    assert_eq!(again[0].bound_node_id, Some(NodeId("bound".into())));
    fs::write(ssh.join("config"), "Host first fail\n").unwrap();
    assert!(matches!(
        scanner.scan_and_merge_ssh_config(&ssh, &runner).await,
        Err(SshError::Exit(Some(255)))
    ));
    assert_eq!(scanner.list_ssh_targets().unwrap().len(), 4);
}

#[tokio::test]
async fn manual_targets_keep_settings_and_reject_injection() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    let mut target = manual();
    scanner.upsert_manual_target(target.clone()).unwrap();
    fs::write(dir.path().join("config"), "Host first duplicate").unwrap();
    assert_eq!(
        scanner
            .scan_and_merge_ssh_config(dir.path(), &Resolver::default())
            .await
            .unwrap(),
        [target.clone()]
    );
    let spec = build_stdio_bridge_spec(&target, &["-v".into()]).unwrap();
    let args = arguments(&spec);
    assert!(args.ends_with(&[
        "-p",
        "2222",
        "-i",
        "key with spaces",
        "-J",
        "alice@jump:22",
        "-v",
        "--",
        "User@box.example",
        "~/.hitch/bin/hitchd-stable mesh stdio-bridge"
    ]));
    assert_eq!(args.contains(&"-oControlMaster=auto"), cfg!(unix));
    scanner
        .bind_remote_node("one", &NodeId("old".into()), "1.0.0", 42)
        .unwrap();
    target.port = 22;
    assert_eq!(
        scanner
            .upsert_manual_target(target.clone())
            .unwrap()
            .bound_node_id,
        None
    );
    for bad in ["-oProxyCommand=evil", "x;cmd", "a b", "x..example", ""] {
        target.hostname = bad.into();
        assert!(scanner.upsert_manual_target(target.clone()).is_err());
        assert!(build_stdio_bridge_spec(&target, &[]).is_err());
    }
    target = manual();
    target.port = 0;
    assert!(scanner.upsert_manual_target(target).is_err());
    target = manual();
    target.proxy_jump = Some("user@jump;exec".into());
    assert!(scanner.upsert_manual_target(target).is_err());
}

struct IsolatedSsh(PathBuf);

#[async_trait]
impl SshCommandRunner for IsolatedSsh {
    async fn run(&self, mut spec: ManagedCommandSpec, stdin: Option<File>) -> Result<String> {
        spec.args
            .splice(1..1, ["-F".into(), self.0.clone().into_os_string()]);
        SystemSshRunner.run(spec, stdin).await
    }
}

#[tokio::test]
async fn system_ssh_g_with_isolated_config() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    let config = dir.path().join("config");
    fs::write(&config,"Host localtest\n HostName Example.invalid\n Port 2207\n User Tester\n ProxyCommand echo %h\n").unwrap();
    let result = scanner
        .scan_and_merge_ssh_config(dir.path(), &IsolatedSsh(config))
        .await;
    if matches!(&result,Err(SshError::Process(ProcessCageError::Io(e))) if e.kind()==std::io::ErrorKind::NotFound)
    {
        eprintln!("OpenSSH unavailable");
        return;
    }
    let found = result.unwrap();
    assert_eq!(found[0].hostname, "example.invalid");
    assert_eq!(found[0].username, "Tester");
    assert_eq!(found[0].port, 2207);
}

const BINARY: &[u8] = &[0, 1, 255, 10, 0];
const SHA: &str = "17f752cd41dd2c66a7944e664435da6af16fe5cc8c35f3df86714f4d74f344f1";
const KEY: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

struct Remote {
    probe: &'static str,
    service_version: &'static str,
    fail: &'static str,
    calls: Mutex<Vec<&'static str>>,
    scripts: Mutex<Vec<String>>,
}

impl Remote {
    fn new(probe: &'static str, fail: &'static str) -> Self {
        Self {
            probe,
            service_version: "2.0.0",
            fail,
            calls: Mutex::new(Vec::new()),
            scripts: Mutex::default(),
        }
    }
}

#[async_trait]
impl SshCommandRunner for Remote {
    async fn run(&self, spec: ManagedCommandSpec, stdin: Option<File>) -> Result<String> {
        let args = arguments(&spec);
        assert_eq!(args[0], "-T");
        assert!(args.contains(&"-oBatchMode=yes"));
        assert!(args.contains(&"-oStrictHostKeyChecking=accept-new"));
        assert!(args.contains(&"-oServerAliveInterval=15"));
        assert_eq!(
            &args[args.len() - 3..args.len() - 1],
            ["--", "User@box.example"]
        );
        let script = *args.last().unwrap();
        self.scripts.lock().unwrap().push(script.to_owned());
        let name = if script.contains("uname -s") {
            assert!(script.contains("uname -m") && script.contains("hitchd-stable --version"));
            assert!(script.contains("systemctl --user") && script.contains("launchctl"));
            "probe"
        } else if script.contains("hitchd-next.tmp") {
            let lock = script.find("mkdir .hitchd-deploy-lock").unwrap();
            let trap = script.find("trap ").unwrap();
            let transfer = script
                .find(if script.contains("curl ") {
                    "curl "
                } else {
                    "cat >"
                })
                .unwrap();
            assert!(lock < trap && trap < transfer && transfer < script.find(SHA).unwrap());
            assert!(script[trap..transfer].contains("rmdir .hitchd-deploy-lock"));
            assert!(
                script.find("mv -f").unwrap()
                    < script
                        .find("hitchd-next promote --self-test")
                        .expect("promote inside lock")
            );
            assert!(script.contains("sha256sum") && script.contains("shasum -a 256"));
            assert!(script.find(SHA).unwrap() < script.find("chmod +x").unwrap());
            assert!(script.find("chmod +x").unwrap() < script.find("mv -f").unwrap());
            if script.contains("curl ") {
                assert!(script.contains("https://example.invalid/release"));
                "download"
            } else {
                assert!(script.contains("cat >"));
                "upload"
            }
        } else if script.ends_with("peer identity") {
            "identity"
        } else if script.contains("trust-upsert") {
            assert!(script.starts_with(&format!(
                "~/.hitch/bin/hitchd-stable peer trust-upsert --node-id 'local'\"'\"';echo bad' --pubkey '{KEY}' --attempt "
            )));
            assert!(script.contains(&format!("--expected-key {}", "bb".repeat(32))));
            if script.ends_with("--rollback") {
                "rollback"
            } else if script.ends_with("--confirm") {
                "confirm"
            } else {
                "trust"
            }
        } else {
            assert_eq!(
                script,
                format!(
                    "~/.hitch/bin/hitchd-stable service ensure-running --expected-version {}",
                    self.service_version
                )
            );
            "start"
        };
        if name == "upload" {
            let mut bytes = Vec::new();
            stdin.unwrap().read_to_end(&mut bytes).await.unwrap();
            assert_eq!(bytes, BINARY);
        } else {
            assert!(stdin.is_none());
        }
        self.calls.lock().unwrap().push(name);
        if name == "upload" && self.fail == "promote" {
            return Err(SshError::Exit(Some(1)));
        }
        if name == self.fail {
            return Err(SshError::Exit(Some(match name {
                "upload" => 65,
                "download" => 69,
                _ => 1,
            })));
        }
        Ok(match name {
            "probe" => self.probe.into(),
            "identity" => format!("remote | {} | host:9400,host2:9400\n", "bb".repeat(32)),
            _ => String::new(),
        })
    }
}

fn cache(home: &Path) {
    fs::create_dir_all(home.join("cache/bins")).unwrap();
    fs::write(
        home.join("cache/bins/hitchd-x86_64-unknown-linux-musl"),
        BINARY,
    )
    .unwrap();
}

fn engine<'a>(
    scanner: &'a SshConfigScanner<'a>,
    home: &'a Path,
    remote: &'a dyn SshCommandRunner,
    id: &'a NodeId,
) -> SshBootstrapper<'a> {
    SshBootstrapper {
        scanner,
        runner: remote,
        hitch_home: home,
        expected_version: "2.0.0",
        local_node_id: id,
        local_pubkey_hex: KEY,
        provider: None,
    }
}

#[tokio::test]
async fn deployment_holds_lock_through_promote() {
    let dir = tempdir().unwrap();
    cache(dir.path());
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    scanner.upsert_manual_target(manual()).unwrap();
    let remote = Remote::new("Linux|x86_64|none|nohup", "");
    engine(
        &scanner,
        dir.path(),
        &remote,
        &NodeId("local';echo bad".into()),
    )
    .bootstrap("one", |_| {}, |_| Ok(()))
    .await
    .unwrap();
    assert_eq!(
        *remote.calls.lock().unwrap(),
        ["probe", "upload", "identity", "trust", "start", "confirm"]
    );
    let scripts = remote.scripts.lock().unwrap();
    assert_eq!(scripts[5], format!("{} --confirm", scripts[3]));
    for command in ["promote --self-test", "service ensure-running"] {
        assert!(
            scripts
                .iter()
                .any(|s| s.contains(&format!("{command} --expected-version 2.0.0")))
        );
    }
}

#[tokio::test]
async fn target_conflict_rolls_back_only_new_pins() {
    use hitchd_acp::config::HitchHomePaths;
    use hitchd_mesh::ssh_bootstrap::RemotePeer;
    for existing in [false, true] {
        let dir = tempdir().unwrap();
        let storage = Arc::new(Storage::open(dir.path(), SecretRedactor::default()).unwrap());
        let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
        let store =
            PeerTrustStore::open(&HitchHomePaths::new(dir.path()), storage.clone()).unwrap();
        let id = NodeId("remote".into());
        if existing {
            RemotePeer {
                node_id: id.clone(),
                public_key_hex: "bb".repeat(32),
                endpoints: vec!["ws://original:9400".into()],
            }
            .trust(&store, "original", false)
            .unwrap();
        }
        let original = store.get_peer(&id).unwrap();
        let mirror = fs::read(dir.path().join("peers.toml")).unwrap();
        for stage in [
            Stage::ExchangingMeshTrustKeys,
            Stage::StartingServiceAndProbingAgents,
        ] {
            scanner.upsert_manual_target(manual()).unwrap();
            let remote = Remote::new("Linux|x86_64|2.0.0|nohup", "");
            let mut called = false;
            let result = engine(
                &scanner,
                dir.path(),
                &remote,
                &NodeId("local';echo bad".into()),
            )
            .bootstrap(
                "one",
                |e| {
                    if e.stage == stage {
                        let mut changed = manual();
                        changed.hostname = "other.invalid".into();
                        scanner.upsert_manual_target(changed).unwrap();
                    }
                },
                |peer| {
                    called = true;
                    peer.trust(&store, "new", true)
                },
            )
            .await;
            assert!(matches!(result, Err(SshError::TargetChanged)), "{result:?}");
            assert_eq!(store.get_peer(&id).unwrap(), original);
            assert_eq!(fs::read(dir.path().join("peers.toml")).unwrap(), mirror);
            assert_eq!(called, stage == Stage::StartingServiceAndProbingAgents);
            assert!(!remote.calls.lock().unwrap().contains(&"trust"));
        }
        scanner.upsert_manual_target(manual()).unwrap();
        let local = NodeId("local';echo bad".into());
        let failed = Remote::new("Linux|x86_64|2.0.0|nohup", "start");
        let result = engine(&scanner, dir.path(), &failed, &local)
            .bootstrap("one", |_| {}, |peer| peer.trust(&store, "new", true))
            .await;
        assert!(matches!(result, Err(SshError::Exit(Some(1)))));
        assert_eq!(store.get_peer(&id).unwrap(), original);
        let success = Remote::new("Linux|x86_64|2.0.0|nohup", "");
        engine(&scanner, dir.path(), &success, &local)
            .bootstrap("one", |_| {}, |peer| peer.trust(&store, "new", true))
            .await
            .unwrap();
        assert_eq!(store.get_peer(&id).unwrap().unwrap().alias, "new");
        assert_eq!(
            scanner.list_ssh_targets().unwrap()[0].bound_node_id,
            Some(id)
        );
    }
}

fn rollback_overlapping_pins(first: &str, last: &str) {
    use hitchd_acp::config::HitchHomePaths;
    use hitchd_mesh::{identity::NodeIdentity, ssh_bootstrap::RemotePeer};
    let dir = tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let storage = Arc::new(Storage::open(dir.path(), SecretRedactor::default()).unwrap());
    let store = PeerTrustStore::open(&home, storage.clone()).unwrap();
    let peer = RemotePeer {
        node_id: NodeId("local".into()),
        public_key_hex: NodeIdentity::load_or_generate(&home)
            .unwrap()
            .public_key_hex(),
        endpoints: vec![],
    };
    for ticket in ["A", "B", "B"] {
        peer.apply_ssh_trust(&store, "local", Some((ticket, false)))
            .unwrap();
    }
    let reopened = PeerTrustStore::open(&home, storage).unwrap();
    peer.apply_ssh_trust(&reopened, "local", Some((first, true)))
        .unwrap();
    assert!(store.get_peer(&peer.node_id).unwrap().is_some());
    peer.apply_ssh_trust(&store, "local", Some((last, true)))
        .unwrap();
    assert!(reopened.get_peer(&peer.node_id).unwrap().is_none());
}

#[test]
fn overlapping_pins_rollback_in_order() {
    rollback_overlapping_pins("A", "B");
}

#[test]
fn overlapping_pins_rollback_in_reverse_order() {
    rollback_overlapping_pins("B", "A");
}

#[test]
fn legacy_ticket_survives_migration_and_rejects_unrelated_confirmation() {
    use hitchd_acp::config::HitchHomePaths;
    use hitchd_mesh::ssh_bootstrap::{RemotePeer, SshTrustOperation};
    let dir = tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let storage = Arc::new(Storage::open(dir.path(), SecretRedactor::default()).unwrap());
    let peer = RemotePeer {
        node_id: NodeId("remote".into()),
        public_key_hex: "bb".repeat(32),
        endpoints: vec![],
    };
    let db = rusqlite::Connection::open(home.state_sqlite()).unwrap();
    db.execute_batch(
        "CREATE TABLE mesh_ssh_attempts (peer_node_id TEXT PRIMARY KEY, attempt TEXT NOT NULL);
         INSERT INTO mesh_ssh_attempts VALUES ('remote','A');",
    )
    .unwrap();
    db.execute(
        "INSERT INTO mesh_peers (peer_node_id,alias,peer_source,public_key_hex,endpoints_json,updated_at_ms)
         VALUES ('remote','original','ssh_bootstrap',?1,'[]',1)",
        [&peer.public_key_hex],
    )
    .unwrap();
    let store = PeerTrustStore::open(&home, storage).unwrap();
    peer.apply_ssh_trust(&store, "second", Some(("B", false)))
        .unwrap();
    peer.apply_ssh_trust(&store, "second", Some(("B", true)))
        .unwrap();
    assert!(
        SshTrustOperation::Confirm { ticket: "B" }
            .apply(&peer, &store, "second")
            .is_err()
    );
    assert_eq!(
        store.get_peer(&peer.node_id).unwrap().unwrap().alias,
        "original"
    );
    peer.apply_ssh_trust(&store, "original", Some(("A", true)))
        .unwrap();
    assert!(store.list_peers().unwrap().is_empty());
}

#[tokio::test]
async fn late_target_conflict_restores_remote_trust_and_local_endpoints() {
    use hitchd_acp::config::HitchHomePaths;
    use hitchd_mesh::ssh_bootstrap::RemotePeer;
    struct Race<'a> {
        scanner: &'a SshConfigScanner<'a>,
        peers: PeerTrustStore,
        local: RemotePeer,
    }
    #[async_trait]
    impl SshCommandRunner for Race<'_> {
        async fn run(&self, spec: ManagedCommandSpec, _: Option<File>) -> Result<String> {
            let args = arguments(&spec);
            let script = args.last().unwrap();
            if script.contains("uname -s") {
                return Ok("Linux|x86_64|2.0.0|systemd".into());
            }
            if script.ends_with("peer identity") {
                return Ok(format!("remote|{}|ws://new:9400", "bb".repeat(32)));
            }
            if script.contains("ensure-running") {
                assert_eq!(self.peers.list_peers().unwrap().len(), 1);
                let mut changed = manual();
                changed.hostname = "other.invalid".into();
                self.scanner.upsert_manual_target(changed)?;
            } else {
                let ticket = script
                    .split_once("--attempt ")
                    .unwrap()
                    .1
                    .split_whitespace()
                    .next()
                    .unwrap();
                self.local.apply_ssh_trust(
                    &self.peers,
                    "attempt",
                    Some((ticket, script.ends_with("--rollback"))),
                )?;
            }
            Ok(String::new())
        }
    }
    for existing in [false, true] {
        let dir = tempdir().unwrap();
        let storage = Arc::new(Storage::open(dir.path(), SecretRedactor::default()).unwrap());
        let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
        scanner.upsert_manual_target(manual()).unwrap();
        let home = HitchHomePaths::new(dir.path());
        let store = PeerTrustStore::open(&home, storage.clone()).unwrap();
        RemotePeer {
            node_id: NodeId("remote".into()),
            public_key_hex: "bb".repeat(32),
            endpoints: vec!["ws://original:9400".into()],
        }
        .trust(&store, "existing", true)
        .unwrap();
        let other = tempdir().unwrap();
        let remote = Race {
            scanner: &scanner,
            peers: PeerTrustStore::open(
                &HitchHomePaths::new(other.path()),
                Arc::new(Storage::open(other.path(), SecretRedactor::default()).unwrap()),
            )
            .unwrap(),
            local: RemotePeer {
                node_id: NodeId("local".into()),
                public_key_hex: hitchd_mesh::identity::NodeIdentity::load_or_generate(&home)
                    .unwrap()
                    .public_key_hex(),
                endpoints: vec![],
            },
        };
        if existing {
            remote.local.trust(&remote.peers, "original", true).unwrap();
        }
        let before = (
            store.list_peers().unwrap(),
            remote.peers.list_peers().unwrap(),
        );
        let mut bootstrap = engine(&scanner, dir.path(), &remote, &remote.local.node_id);
        bootstrap.local_pubkey_hex = &remote.local.public_key_hex;
        let result = bootstrap
            .bootstrap("one", |_| {}, |p| p.trust(&store, "new", true))
            .await;
        assert!(matches!(result, Err(SshError::TargetChanged)), "{result:?}");
        assert_eq!(
            (
                store.list_peers().unwrap(),
                remote.peers.list_peers().unwrap()
            ),
            before
        );
    }
}

#[tokio::test]
async fn bootstrap_pins_before_service_and_binds_after_success() {
    let dir = tempdir().unwrap();
    let home = dir.path().join(".hitch");
    cache(&home);
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    scanner.upsert_manual_target(manual()).unwrap();
    let local = NodeId("local';echo bad".into());
    let db = rusqlite::Connection::open(dir.path().join("state.sqlite")).unwrap();
    for (probe, deploy, service_version) in [
        ("Darwin|x86_64|hitchd 12.0.0|launchctl", false, "12.0.0"),
        ("Linux|aarch64|2.0.10|nohup", false, "2.0.10"),
        ("Linux|x86_64|none|systemd", true, "2.0.0"),
        ("Linux|x86_64|hitchd 2.0.0-alpha.1|systemd", true, "2.0.0"),
        ("Darwin|arm64|hitchd 2.0.0|launchctl", false, "2.0.0"),
    ] {
        let mut remote = Remote::new(probe, "");
        remote.service_version = service_version;
        let mut stages = Vec::new();
        let peer = engine(&scanner, &home, &remote, &local)
            .bootstrap(
                "one",
                |event| {
                    assert_eq!(event.target_id, "one");
                    assert!(!event.detail.is_empty());
                    stages.push(event.stage);
                },
                |peer| {
                    assert_eq!(peer.node_id.0, "remote");
                    assert_eq!(peer.public_key_hex, "bb".repeat(32));
                    assert_eq!(peer.endpoints, ["host:9400", "host2:9400"]);
                    remote.calls.lock().unwrap().push("pin");
                    Ok(())
                },
            )
            .await
            .unwrap();
        assert_eq!(
            stages,
            [
                Stage::VerifyingSshAndHostKey,
                Stage::ProbingRemotePlatform,
                Stage::DeployingHitchdBinary,
                Stage::PromotingWithSelfTest,
                Stage::ExchangingMeshTrustKeys,
                Stage::StartingServiceAndProbingAgents,
            ]
        );
        let expected: &[&str] = if deploy {
            &[
                "probe", "upload", "identity", "pin", "trust", "start", "confirm",
            ]
        } else {
            &["probe", "identity", "pin", "trust", "start", "confirm"]
        };
        assert_eq!(*remote.calls.lock().unwrap(), expected);
        let bound: String = db
            .query_row(
                "SELECT last_bootstrapped_ver FROM ssh_host_targets WHERE target_id='one'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(bound, service_version);
        assert_eq!(
            scanner.list_ssh_targets().unwrap()[0].bound_node_id,
            Some(peer.node_id)
        );
    }
}

#[tokio::test]
async fn failures_stop_before_binding_or_promoting_unverified_bytes() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    scanner.upsert_manual_target(manual()).unwrap();
    let local = NodeId("local';echo bad".into());
    for (probe, fail) in [
        ("Linux|riscv64|none|nohup", "unsupported"),
        ("Linux|x86_64|12.0.0+bad argument|nohup", "invalid-version"),
        ("Linux|aarch64|none|nohup", "missing"),
        ("Linux|x86_64|none|nohup", "upload"),
        ("Linux|x86_64|none|nohup", "promote"),
        ("Linux|x86_64|2.0.0|nohup", "start"),
    ] {
        cache(dir.path());
        let remote = Remote::new(probe, fail);
        let err = engine(&scanner, dir.path(), &remote, &local)
            .bootstrap("one", |_| {}, |_| Ok(()))
            .await
            .unwrap_err();
        let calls = remote.calls.lock().unwrap();
        match fail {
            "invalid-version" => {
                assert!(matches!(err, SshError::Invalid("hitchd version")));
                assert_eq!(*calls, ["probe"]);
            }
            "unsupported" => assert!(matches!(err, SshError::UnsupportedPlatform(_, _))),
            "missing" => assert!(
                err.to_string()
                    .contains("cache/bins/hitchd-aarch64-unknown-linux-musl")
            ),
            "upload" => {
                assert!(matches!(err, SshError::ChecksumMismatch));
                assert_eq!(*calls, ["probe", "upload"]);
            }
            _ => {
                assert!(matches!(err, SshError::Exit(Some(1))));
                if fail == "start" {
                    assert!(calls.ends_with(&["start", "rollback"]));
                } else {
                    assert_eq!(*calls.last().unwrap(), "upload");
                }
            }
        }
        assert_eq!(scanner.list_ssh_targets().unwrap()[0].bound_node_id, None);
    }
}

#[tokio::test]
async fn concurrent_edit_and_rejected_pin_prevent_binding() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    scanner.upsert_manual_target(manual()).unwrap();
    let local = NodeId("local';echo bad".into());
    let remote = Remote::new("Linux|x86_64|2.0.0|systemd", "");
    let engine = engine(&scanner, dir.path(), &remote, &local);
    let result = engine
        .bootstrap(
            "one",
            |_| {},
            |_| Err(SshError::Trust("pin conflict".into())),
        )
        .await;
    assert!(matches!(result, Err(SshError::Trust(_))));
    assert_eq!(*remote.calls.lock().unwrap(), ["probe", "identity"]);
    let result = engine
        .bootstrap(
            "one",
            |event| {
                if event.stage == Stage::StartingServiceAndProbingAgents {
                    let mut changed = manual();
                    changed.hostname = "replacement.invalid".into();
                    scanner.upsert_manual_target(changed).unwrap();
                }
            },
            |_| Ok(()),
        )
        .await;
    assert!(matches!(result, Err(SshError::TargetChanged)));
    assert_eq!(scanner.list_ssh_targets().unwrap()[0].bound_node_id, None);
}

struct Release(PathBuf);

#[tokio::test]
async fn posix_upload_script_checks_the_received_stream_before_replacing_next() {
    struct LocalShell<'a>(&'a Path, bool);

    #[async_trait]
    impl SshCommandRunner for LocalShell<'_> {
        async fn run(&self, spec: ManagedCommandSpec, stdin: Option<File>) -> Result<String> {
            let script = spec.args.last().unwrap().to_str().unwrap();
            if script.contains("uname -s") {
                return Ok("Linux|x86_64|none|nohup".into());
            }
            assert!(script.contains("hitchd-next.tmp"));
            let input = if self.1 {
                Some(File::open(self.0.join("wrong")).await?)
            } else {
                stdin
            };
            // Use the full Git for Windows shell, including chmod and sha256sum.
            #[cfg(windows)]
            let shell = std::env::split_paths(&std::env::var_os("PATH").unwrap())
                .filter(|dir| dir.join("git.exe").is_file())
                .filter_map(|dir| dir.parent().map(|root| root.join("bin/sh.exe")))
                .find(|path| path.is_file())
                .expect("Git for Windows shell");
            #[cfg(unix)]
            let shell = "/bin/sh";
            let cmd = ManagedCommandSpec::new(shell)
                .cwd(self.0)
                .arg("-c")
                .arg(format!("export HOME=\"$PWD\"\n{script}"));
            SystemSshRunner.run(cmd, input).await
        }
    }

    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    scanner.upsert_manual_target(manual()).unwrap();
    let local = NodeId("local".into());
    cache(dir.path());
    let executable = br#"#!/bin/sh
set -eu
if test "$*" = --version; then echo "hitchd 2.0.0"; exit 0; fi
test -d .hitchd-deploy-lock
test "$HITCH_HOME/bin" = "$PWD"
test -f ".hitchd-deploy-lock/$HITCH_DEPLOY_TICKET"
test "$*" = 'promote --self-test --expected-version 2.0.0'
exit 42
"#;
    fs::write(
        dir.path()
            .join("cache/bins/hitchd-x86_64-unknown-linux-musl"),
        executable,
    )
    .unwrap();
    let bin = dir.path().join(".hitch/bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("hitchd-next"), b"old").unwrap();
    fs::write(dir.path().join("wrong"), b"corrupt").unwrap();
    fs::write(bin.join("hitchd-stable"), b"stable").unwrap();
    for (corrupt, expected_version) in [(true, "2.0.0"), (false, "2.1.0"), (false, "2.0.0")] {
        let shell = LocalShell(dir.path(), corrupt);
        let engine = SshBootstrapper {
            scanner: &scanner,
            runner: &shell,
            hitch_home: dir.path(),
            expected_version,
            local_node_id: &local,
            local_pubkey_hex: KEY,
            provider: None,
        };
        let err = engine
            .bootstrap("one", |_| {}, |_| Ok(()))
            .await
            .unwrap_err();
        if corrupt {
            assert!(matches!(err, SshError::ChecksumMismatch), "{err:?}");
            assert_eq!(fs::read(bin.join("hitchd-next")).unwrap(), b"old");
        } else if expected_version == "2.1.0" {
            assert!(matches!(err, SshError::Exit(Some(66))), "{err:?}");
        } else {
            assert!(matches!(err, SshError::Exit(Some(42))), "{err:?}");
            assert_eq!(fs::read(bin.join("hitchd-next")).unwrap(), executable);
        }
        assert_eq!(fs::read(bin.join("hitchd-stable")).unwrap(), b"stable");
        assert!(!bin.join("hitchd-next.tmp").exists());
        assert!(!bin.join(".hitchd-deploy-lock").exists());
    }
}

#[async_trait]
impl BinarySourceProvider for Release {
    async fn release(&self, triple: &str, version: &str) -> Result<Option<ReleaseBinary>> {
        assert_eq!(triple, "aarch64-apple-darwin");
        assert_eq!(version, "2.0.0");
        Ok(Some(ReleaseBinary {
            url: "https://example.invalid/release".into(),
            sha256: SHA.into(),
        }))
    }
    async fn relay(&self, _: &str, _: &str) -> Result<File> {
        Ok(File::open(&self.0).await?)
    }
}

#[tokio::test]
async fn release_direct_and_local_relay() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let scanner = SshConfigScanner::open(dir.path(), &storage).unwrap();
    scanner.upsert_manual_target(manual()).unwrap();
    let local = NodeId("local';echo bad".into());
    let source = Release(dir.path().join("relay"));
    fs::write(&source.0, BINARY).unwrap();
    for fail in ["", "download"] {
        let remote = Remote::new("Darwin|arm64|none|launchctl", fail);
        let mut bootstrapper = engine(&scanner, dir.path(), &remote, &local);
        bootstrapper.provider = Some(&source);
        bootstrapper
            .bootstrap("one", |_| {}, |_| Ok(()))
            .await
            .unwrap();
        let calls = remote.calls.lock().unwrap();
        assert_eq!(calls[1], "download");
        assert_eq!(calls.contains(&"upload"), fail == "download");
    }
}

#[tokio::test]
async fn isolated_forward_rechecks_alias_and_rejects_shell_proxy() {
    use hitchd_mesh::ssh_scanner::ForwardTarget;
    let mut target = manual();
    let runner = Resolver::default();
    let manual = ForwardTarget::resolve(&target, &runner).await.unwrap();
    let spec = manual.tunnel(19000, 19001);
    assert!(arguments(&spec).ends_with(&[
        "-L",
        "127.0.0.1:19000:127.0.0.1:19001",
        "-p",
        "2222",
        "-i",
        "key with spaces",
        "-J",
        "alice@jump:22",
        "--",
        "User@box.example"
    ]));
    target.source = SshTargetSource::SshConfig {
        alias: "first".into(),
    };
    target.identity_file = Some("~/key one".into());
    assert!(
        matches!(ForwardTarget::resolve(&target,&runner).await,Err(SshError::Invalid(msg)) if msg.contains("ssh_stdio"))
    );
    target.hostname = "changed.invalid".into();
    assert!(matches!(
        ForwardTarget::resolve(&target, &runner).await,
        Err(SshError::TargetChanged)
    ));
}
