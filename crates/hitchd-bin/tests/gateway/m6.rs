use super::*;
use hitchd_bin::watchdog::DualSlotPaths;
use hitchd_mesh::{
    artifacts::ArtifactStore,
    peer_store::{PeerSource, PeerTrustStore, TrustedPeer},
};
use mesh::{node, pair};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

const UPGRADE_FIXTURE_SOURCE: &str = r##"
use std::env;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::ExitCode;
use std::thread;
use std::time::Duration;

const VERSION: &str = env!("FIXTURE_VERSION");
const MODE: &str = env!("FIXTURE_MODE");

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version") {
        println!("hitchd {VERSION}");
        return ExitCode::SUCCESS;
    }
    if args.iter().any(|a| a == "--self-test" || a == "self-test") {
        println!(r#"{{"self_test":"ok","version":"{VERSION}"}}"#);
        return ExitCode::SUCCESS;
    }

    let mut listen = env::var("HITCH_UPGRADE_LISTEN").ok();
    let mut node_id = env::var("HITCH_UPGRADE_NODE_ID").unwrap_or_else(|_| "node-test".to_owned());
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--listen" if i + 1 < args.len() => {
                listen = Some(args[i + 1].clone());
                i += 2;
            }
            "--node-id" if i + 1 < args.len() => {
                node_id = args[i + 1].clone();
                i += 2;
            }
            _ => i += 1,
        }
    }

    match MODE {
        "crash_fast" => {
            thread::sleep(Duration::from_millis(200));
            eprintln!("bad candidate crashed after 200ms");
            ExitCode::from(42)
        }
        "healthy" => {
            let addr = listen.expect("healthy fixture requires --listen or HITCH_UPGRADE_LISTEN");
            let listener = TcpListener::bind(&addr).expect("bind fixture health listener");
            for mut stream in listener.incoming().flatten() {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut req = [0u8; 1024];
                let _ = stream.read(&mut req);
                let body = format!(
                    r#"{{"status":"ok","service":"hitchd","protocol":"hitch-rpc-v2","node_id":"{node_id}","display_name":"Upgrade Fixture","daemon_version":"{VERSION}"}}"#
                );
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
            ExitCode::SUCCESS
        }
        other => {
            eprintln!("unknown fixture mode: {other}");
            ExitCode::from(2)
        }
    }
}
"##;

struct UpgradeFixtures {
    _dir: tempfile::TempDir,
    stable_v1: PathBuf,
    crash_v2: PathBuf,
    healthy_v2: PathBuf,
}

fn upgrade_fixtures() -> &'static UpgradeFixtures {
    static FIXTURES: OnceLock<UpgradeFixtures> = OnceLock::new();
    FIXTURES.get_or_init(|| {
        let dir = tempfile::tempdir().expect("create upgrade fixture tempdir");
        let src_path = dir.path().join("upgrade_fixture.rs");
        fs::write(&src_path, UPGRADE_FIXTURE_SOURCE).expect("write upgrade fixture source");

        let build = |name: &str, version: &str, mode: &str| -> PathBuf {
            let out = dir
                .path()
                .join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
            let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| OsString::from("rustc"));
            let output = Command::new(rustc)
                .arg("--edition=2024")
                .arg("-C")
                .arg("debuginfo=0")
                .arg("-C")
                .arg("opt-level=0")
                .arg(&src_path)
                .arg("-o")
                .arg(&out)
                .env("FIXTURE_VERSION", version)
                .env("FIXTURE_MODE", mode)
                .output()
                .expect("compile upgrade fixture");
            assert!(
                output.status.success(),
                "failed to compile {name}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            out
        };

        UpgradeFixtures {
            stable_v1: build("m6_stable_v1", "1.0.0", "healthy"),
            crash_v2: build("m6_crash_v2", "2.0.0", "crash_fast"),
            healthy_v2: build("m6_healthy_v2", "2.0.0", "healthy"),
            _dir: dir,
        }
    })
}

fn file_sha256(path: &Path) -> String {
    let bytes = fs::read(path).expect("read binary");
    hex::encode(Sha256::digest(&bytes))
}

fn unix_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cross_node_remote_self_upgrade_rolls_back_crash_and_promotes_healthy_binary() {
    let fixtures = upgrade_fixtures();
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    // Seed Node B's stable slot with healthy v1.0.0 binary.
    let b_slots = DualSlotPaths::from_home(&HitchHomePaths::new(b.dir.path()));
    fs::create_dir_all(b_slots.bin_dir()).unwrap();
    fs::copy(&fixtures.stable_v1, b_slots.stable_path()).unwrap();
    let stable_v1_bytes = fs::read(&fixtures.stable_v1).unwrap();
    let healthy_v2_bytes = fs::read(&fixtures.healthy_v2).unwrap();

    // Seed Node B's controlled cache/bins directory with candidate binaries.
    let b_cache_bins = b.dir.path().join("cache").join("bins");
    fs::create_dir_all(&b_cache_bins).unwrap();
    let crash_name = format!("hitchd-crash-v2{}", std::env::consts::EXE_SUFFIX);
    let healthy_name = format!("hitchd-healthy-v2{}", std::env::consts::EXE_SUFFIX);
    fs::copy(&fixtures.crash_v2, b_cache_bins.join(&crash_name)).unwrap();
    fs::copy(&fixtures.healthy_v2, b_cache_bins.join(&healthy_name)).unwrap();
    let crash_source = format!("cache://{crash_name}");
    let healthy_source = format!("cache://{healthy_name}");

    // 1. Disallowed protocol and path traversal must be rejected before touching slots.
    let bad_scheme = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": "http://insecure.invalid/hitchd",
            "expected_sha256": "a".repeat(64)
        }),
    )
    .await;
    let bad_scheme_res: NodeSelfUpgradeResult =
        serde_json::from_value(bad_scheme["result"].clone()).unwrap();
    assert_eq!(bad_scheme_res.outcome, SelfUpgradeOutcomeKind::Rejected);
    assert_eq!(bad_scheme_res.node_id.0, b.node);
    assert!(bad_scheme_res.rollback_reason.is_some());

    let traversal = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": "../../../etc/passwd",
            "expected_sha256": "a".repeat(64)
        }),
    )
    .await;
    let traversal_res: NodeSelfUpgradeResult =
        serde_json::from_value(traversal["result"].clone()).unwrap();
    assert_eq!(traversal_res.outcome, SelfUpgradeOutcomeKind::Rejected);
    assert!(traversal_res.rollback_reason.is_some());

    // 2. SHA-256 mismatch must be rejected cleanly.
    let bad_sha = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": healthy_source,
            "expected_sha256": "0".repeat(64),
            "expected_version": "2.0.0",
            "observation_window_ms": 600
        }),
    )
    .await;
    let bad_sha_res: NodeSelfUpgradeResult =
        serde_json::from_value(bad_sha["result"].clone()).unwrap();
    assert_eq!(bad_sha_res.outcome, SelfUpgradeOutcomeKind::Rejected);
    assert_eq!(bad_sha_res.active_version, "1.0.0");

    // 3. Deliver crashing candidate (exits 42 after 200ms) -> Node B auto-rolls back to v1.0.0.
    let crash_sha = file_sha256(&fixtures.crash_v2);
    let rollback_reply = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": crash_source,
            "expected_sha256": crash_sha,
            "expected_version": "2.0.0",
            "observation_window_ms": 1500
        }),
    )
    .await;
    let rollback_res: NodeSelfUpgradeResult =
        serde_json::from_value(rollback_reply["result"].clone()).unwrap();
    assert_eq!(rollback_res.node_id.0, b.node);
    assert_eq!(rollback_res.outcome, SelfUpgradeOutcomeKind::RolledBack);
    assert_eq!(rollback_res.previous_version, "1.0.0");
    assert_eq!(rollback_res.active_version, "1.0.0");
    let reason = rollback_res
        .rollback_reason
        .as_deref()
        .expect("rollback must report reason");
    assert!(
        reason.contains("42") || reason.contains("exited"),
        "unexpected rollback reason: {reason}"
    );
    assert_eq!(
        fs::read(b_slots.stable_path()).unwrap(),
        stable_v1_bytes,
        "stable slot must be restored to original v1.0.0 binary"
    );

    // 4. Deliver healthy v2.0.0 candidate -> promoted and active version updated across mesh.
    let healthy_sha = file_sha256(&fixtures.healthy_v2);
    let promote_reply = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": healthy_source,
            "expected_sha256": healthy_sha,
            "expected_version": "2.0.0",
            "observation_window_ms": 600
        }),
    )
    .await;
    let promote_res: NodeSelfUpgradeResult =
        serde_json::from_value(promote_reply["result"].clone()).unwrap();
    assert_eq!(promote_res.node_id.0, b.node);
    assert_eq!(promote_res.outcome, SelfUpgradeOutcomeKind::Promoted);
    assert_eq!(promote_res.previous_version, "1.0.0");
    assert_eq!(promote_res.active_version, "2.0.0");
    assert!(promote_res.observed_ms >= 500, "{promote_res:?}");
    assert_eq!(promote_res.rollback_reason, None);
    assert_eq!(
        fs::read(b_slots.stable_path()).unwrap(),
        healthy_v2_bytes,
        "stable slot must hold promoted v2.0.0 binary"
    );

    // Confirm remote settings snapshot reflects the promoted daemon version.
    let settings = call(
        &mut ws_a,
        "node.settings_get",
        json!({ "target_node_id": b.node }),
    )
    .await;
    assert_eq!(settings["result"]["daemon_version"], "2.0.0");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cross_node_trace_waterfall_by_issue_id_aggregates_orders_and_redacts_without_recursion() {
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    let project_id = ProjectId("proj-m6-trace".into());
    let trace_id = TraceId("tr-m6-cross-001".into());
    let node_a_id = NodeId(a.node.clone());
    let node_b_id = NodeId(b.node.clone());

    // 1. Create project + board issue on Node A.
    let proj_reply = call(
        &mut ws_a,
        "project.upsert",
        json!({
            "project_id": project_id.0,
            "name": "M6 Trace Project",
            "max_auto_cycles": 3,
            "verify_commands": ["cargo test"]
        }),
    )
    .await;
    assert_eq!(proj_reply["result"]["project_id"], project_id.0);

    let issue_reply = call(
        &mut ws_a,
        "board.issue_create",
        json!({
            "project_id": project_id.0,
            "title": "Diagnose cross-node regression",
            "description_md": "Verify cross-node trace waterfall"
        }),
    )
    .await;
    let issue: BoardIssue = serde_json::from_value(issue_reply["result"].clone()).unwrap();
    let issue_id = issue.issue_id.clone();

    // Wait for issue oplog replication to Node B.
    timeout(Duration::from_secs(6), async {
        loop {
            if b.hub.storage.get_board_issue(&issue_id).unwrap().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("issue replicated to node B");

    // 2. Seed main thread + events (with secrets) on Node A.
    let main_thread = ThreadId("th-m6-a-main".into());
    a.hub
        .storage
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: main_thread.clone(),
            origin_node_id: node_a_id.clone(),
            trace_id: trace_id.clone(),
            thread_kind: ThreadKind::Direct,
            project_id: Some(project_id.clone()),
            issue_id: Some(issue_id.clone()),
            bot_id: None,
            adapter: AdapterKind::Codex,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Completed,
            created_at_ms: 10_000,
            updated_at_ms: 12_000,
        })
        .unwrap();
    a.hub
        .storage
        .append_thread_event(
            &main_thread,
            &TurnId("turn-a-1".into()),
            None,
            ThreadEventKind::ToolCall,
            &json!({
                "tool_name": "run_command",
                "cmd": "echo sk-live-nodeAsecret999999 && curl -H 'Authorization: Bearer nodeA_token_secret_12345'"
            }),
            10_500,
        )
        .unwrap();
    a.hub
        .storage
        .append_thread_event(
            &main_thread,
            &TurnId("turn-a-1".into()),
            None,
            ThreadEventKind::TurnCompleted,
            &json!({"summary": "Dispatched remote debug"}),
            12_000,
        )
        .unwrap();

    // 3. Seed remote debug thread + handoff + verify_receipt + artifact on Node B with the same trace_id.
    let remote_thread = ThreadId("th-m6-b-debug".into());
    b.hub
        .storage
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: remote_thread.clone(),
            origin_node_id: node_b_id.clone(),
            trace_id: trace_id.clone(),
            thread_kind: ThreadKind::WorkerRun,
            project_id: Some(project_id.clone()),
            issue_id: Some(issue_id.clone()),
            bot_id: None,
            adapter: AdapterKind::Claude,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Completed,
            created_at_ms: 13_000,
            updated_at_ms: 15_000,
        })
        .unwrap();
    b.hub
        .storage
        .append_thread_event(
            &remote_thread,
            &TurnId("turn-b-1".into()),
            None,
            ThreadEventKind::UserMessage,
            &json!({
                "from_thread_id": main_thread.0,
                "text": "Remote debug with sk-live-nodeBsecret888888"
            }),
            13_000,
        )
        .unwrap();
    b.hub
        .storage
        .append_thread_event(
            &remote_thread,
            &TurnId("turn-b-1".into()),
            None,
            ThreadEventKind::TurnCompleted,
            &json!({"summary": "Remote verify done"}),
            15_000,
        )
        .unwrap();

    let mut b_issue = b.hub.storage.get_board_issue(&issue_id).unwrap().unwrap();
    b_issue.verify_receipt = Some(VerifyGateReceipt {
        mount_id: MountId("mnt-b".into()),
        executed_on_node: node_b_id.clone(),
        git_tree_oid: "1111111111111111111111111111111111111111".into(),
        commands_run: vec!["cargo test".into()],
        exit_code: 0,
        duration_ms: 400,
        stderr_tail: Some("Bearer nodeB_verify_secret_777".into()),
    });
    // HLC physical timestamp = 0x3e80 = 16_000 ms
    b_issue.last_hlc_key = format!("0000000000003e80:00000001:{}", b.node);
    b.hub.storage.upsert_board_issue(&b_issue).unwrap();

    let mut b_artifacts = ArtifactStore::open(b.dir.path(), &b.hub.storage).unwrap();
    let stored_artifact = b_artifacts
        .store_artifact(
            node_b_id.clone(),
            Some(issue_id.clone()),
            Some(remote_thread.clone()),
            "remote-debug.log",
            "text/plain",
            b"ok\n",
            16_500,
        )
        .unwrap();

    // 4. Query from Node A by issue_id with include_remote_nodes: true.
    let response = call(
        &mut ws_a,
        "observability.trace_waterfall",
        json!({
            "issue_id": issue_id.0,
            "include_remote_nodes": true
        }),
    )
    .await;
    let waterfall: TraceWaterfall =
        serde_json::from_value(response["result"].clone()).expect("decode TraceWaterfall");

    assert_eq!(waterfall.trace_id, trace_id);
    assert_eq!(waterfall.issue_id, Some(issue_id.clone()));
    assert!(waterfall.nodes_involved.contains(&node_a_id));
    assert!(waterfall.nodes_involved.contains(&node_b_id));
    assert_eq!(waterfall.nodes_involved.len(), 2);

    // Spans from both nodes are present (A: thread + turn; B: handoff + thread + turn + verify_gate + artifact).
    assert!(
        waterfall
            .spans
            .iter()
            .any(|s| s.node_id == node_a_id && s.kind == TraceSpanKind::Thread)
    );
    assert!(
        waterfall
            .spans
            .iter()
            .any(|s| s.node_id == node_a_id && s.kind == TraceSpanKind::Turn)
    );
    assert!(
        waterfall
            .spans
            .iter()
            .any(|s| s.node_id == node_b_id && s.kind == TraceSpanKind::Handoff)
    );
    assert!(
        waterfall
            .spans
            .iter()
            .any(|s| s.node_id == node_b_id && s.kind == TraceSpanKind::Thread)
    );
    assert!(
        waterfall
            .spans
            .iter()
            .any(|s| s.node_id == node_b_id && s.kind == TraceSpanKind::VerifyGate)
    );
    assert!(
        waterfall
            .spans
            .iter()
            .any(|s| s.span_id == format!("artifact:{}", stored_artifact.artifact_id.0))
    );

    // Strictly ordered by started_at_ms.
    for pair_win in waterfall.spans.windows(2) {
        assert!(
            pair_win[0].started_at_ms <= pair_win[1].started_at_ms,
            "spans out of order: {:?} > {:?}",
            pair_win[0].span_id,
            pair_win[1].span_id
        );
    }

    // Secrets are strictly redacted across the entire cross-node payload.
    let raw_json = serde_json::to_string(&waterfall).unwrap();
    assert!(!raw_json.contains("sk-live-nodeAsecret999999"));
    assert!(!raw_json.contains("nodeA_token_secret_12345"));
    assert!(!raw_json.contains("sk-live-nodeBsecret888888"));
    assert!(!raw_json.contains("nodeB_verify_secret_777"));
    assert!(raw_json.contains("[REDACTED]"));

    // 5. Verify include_remote_nodes: false stays strictly local to Node A.
    let local_only_reply = call(
        &mut ws_a,
        "observability.trace_waterfall",
        json!({
            "issue_id": issue_id.0,
            "include_remote_nodes": false
        }),
    )
    .await;
    let local_only: TraceWaterfall =
        serde_json::from_value(local_only_reply["result"].clone()).unwrap();
    assert_eq!(local_only.nodes_involved, vec![node_a_id]);
    assert!(local_only.spans.iter().all(|s| s.node_id.0 == a.node));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cross_node_mesh_dashboard_sums_microdollars_alerts_workload_and_handles_offline_peers() {
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    let utc_date = "2026-12-25";
    let now = unix_now_ms();
    let node_a_id = NodeId(a.node.clone());
    let node_b_id = NodeId(b.node.clone());

    // Configure daily caps: Node A = $1.00, Node B = $0.50.
    let patch_a = call(
        &mut ws_a,
        "node.settings_patch",
        json!({
            "target_node_id": a.node,
            "expected_revision": 1,
            "patch": { "daily_api_cap_usd": 1.00 }
        }),
    )
    .await;
    assert_eq!(patch_a["result"]["daily_api_cap_usd"], 1.0);

    let patch_b = call(
        &mut ws_a,
        "node.settings_patch",
        json!({
            "target_node_id": b.node,
            "expected_revision": 1,
            "patch": { "daily_api_cap_usd": 0.50 }
        }),
    )
    .await;
    assert_eq!(patch_b["result"]["daily_api_cap_usd"], 0.5);

    // Register an offline peer on Node A so we verify offline peers appear with online=false without blocking.
    let offline_id = NodeId("node-offline-peer".into());
    let peers_a = PeerTrustStore::open(&HitchHomePaths::new(a.dir.path()), a.hub.storage.clone())
        .unwrap();
    peers_a
        .trust_upsert(&TrustedPeer {
            peer_node_id: offline_id.clone(),
            alias: "Offline Workstation".into(),
            public_key_hex: "aa".repeat(32),
            endpoints: vec!["ws://127.0.0.1:1/mesh".into()],
            peer_source: PeerSource::AccessLink,
            last_physical_ms: 0,
            last_logical: 0,
            reconnect_launch: false,
            updated_at_ms: now,
        })
        .unwrap();

    // Node A costs: 3 x $0.10 = $0.30 (300_000 micros), 1 active cooldown on Codex, workload.
    for _ in 0..3 {
        a.hub
            .storage
            .record_api_cost(utc_date, &AdapterKind::BuiltinPi, "openai", 1_000, 500, 0.10)
            .unwrap();
    }
    a.hub
        .storage
        .upsert_quota_cooldown(
            &QuotaCooldownRecord {
                node_id: node_a_id.clone(),
                adapter: AdapterKind::Codex,
                reset_at_ms: now + 60_000,
                reason: "HTTP 429 rate limited".into(),
            },
            now,
        )
        .unwrap();
    a.hub
        .storage
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: ThreadId("th-dash-a-1".into()),
            origin_node_id: node_a_id.clone(),
            trace_id: TraceId("tr-dash-a-1".into()),
            thread_kind: ThreadKind::Direct,
            project_id: None,
            issue_id: None,
            bot_id: None,
            adapter: AdapterKind::Codex,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Running,
            created_at_ms: now - 5_000,
            updated_at_ms: now - 1_000,
        })
        .unwrap();
    a.hub
        .storage
        .upsert_worker_run(&WorkerRunSummary {
            run_id: WorkerRunId("wr-dash-a-1".into()),
            parent_thread_id: None,
            thread_id: ThreadId("th-dash-a-1".into()),
            profile_id: None,
            node_id: node_a_id.clone(),
            adapter: AdapterKind::BuiltinPi,
            depth: 1,
            status: WorkerRunStatus::Running,
            workspace_path: None,
            pending_question: None,
            report: None,
            created_at_ms: now - 3_000,
            updated_at_ms: now - 1_000,
        })
        .unwrap();
    a.hub
        .storage
        .upsert_project(&Project {
            project_id: ProjectId("proj-dash".into()),
            name: "Dash Project".into(),
            conventions_path: None,
            max_auto_cycles: 3,
            verify_commands: vec![],
            last_hlc_key: String::new(),
            deleted: false,
        })
        .unwrap();
    a.hub
        .storage
        .upsert_board_issue(&BoardIssue {
            issue_id: IssueId("iss-dash-open".into()),
            project_id: ProjectId("proj-dash".into()),
            parent_issue_id: None,
            title: "Open board card".into(),
            description_md: String::new(),
            column_state: BoardColumnState::InProgress,
            target_mount_id: None,
            blocked_by: vec![],
            assigned_profile: None,
            auto_retry_count: 0,
            verify_receipt: None,
            last_hlc_key: String::new(),
            deleted: false,
        })
        .unwrap();

    // Node B costs: 7 x $0.10 = $0.70 (700_000 micros), exceeds $0.50 cap -> DailyBudgetReached!
    for _ in 0..7 {
        b.hub
            .storage
            .record_api_cost(
                utc_date,
                &AdapterKind::SystemPi,
                "anthropic",
                2_000,
                1_000,
                0.10,
            )
            .unwrap();
    }
    b.hub
        .storage
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: ThreadId("th-dash-b-1".into()),
            origin_node_id: node_b_id.clone(),
            trace_id: TraceId("tr-dash-b-1".into()),
            thread_kind: ThreadKind::Direct,
            project_id: None,
            issue_id: None,
            bot_id: None,
            adapter: AdapterKind::SystemPi,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::AwaitingPermission,
            created_at_ms: now - 4_000,
            updated_at_ms: now - 1_000,
        })
        .unwrap();
    b.hub
        .storage
        .upsert_worker_run(&WorkerRunSummary {
            run_id: WorkerRunId("wr-dash-b-1".into()),
            parent_thread_id: None,
            thread_id: ThreadId("th-dash-b-1".into()),
            profile_id: None,
            node_id: node_b_id.clone(),
            adapter: AdapterKind::SystemPi,
            depth: 1,
            status: WorkerRunStatus::Queued,
            workspace_path: None,
            pending_question: None,
            report: None,
            created_at_ms: now - 2_000,
            updated_at_ms: now - 1_000,
        })
        .unwrap();

    // Query mesh dashboard from Node A.
    let reply = call(
        &mut ws_a,
        "observability.mesh_dashboard",
        json!({ "utc_date": utc_date }),
    )
    .await;
    let dashboard: MeshResourceDashboard =
        serde_json::from_value(reply["result"].clone()).expect("decode MeshResourceDashboard");

    // Exact fixed-point microdollar sum: $0.30 + $0.70 == $1.00 (1_000_000 micros), zero float drift.
    assert_eq!(dashboard.utc_date, utc_date);
    assert_eq!(dashboard.total_spent_micros, 1_000_000);
    assert_eq!(dashboard.total_spent_usd, 1.0);
    assert_eq!(dashboard.total_nodes, 3);
    assert_eq!(dashboard.online_nodes, 2);

    let snap_a = dashboard
        .nodes
        .iter()
        .find(|n| n.node_id == node_a_id)
        .expect("node A snapshot");
    assert!(snap_a.online);
    assert_eq!(snap_a.spent_micros, 300_000);
    assert_eq!(snap_a.today_spent_usd, 0.30);
    assert_eq!(snap_a.cap_micros, 1_000_000);
    assert!(!snap_a.budget_reached);
    assert_eq!(snap_a.cooldowns.len(), 1);
    assert_eq!(snap_a.workload.active_threads, 1);
    assert_eq!(snap_a.workload.running_workers, 1);
    assert_eq!(snap_a.workload.open_issues, 1);

    let snap_b = dashboard
        .nodes
        .iter()
        .find(|n| n.node_id == node_b_id)
        .expect("node B snapshot");
    assert!(snap_b.online);
    assert_eq!(snap_b.spent_micros, 700_000);
    assert_eq!(snap_b.today_spent_usd, 0.70);
    assert_eq!(snap_b.cap_micros, 500_000);
    assert!(snap_b.budget_reached);
    assert_eq!(snap_b.workload.active_threads, 1);
    assert_eq!(snap_b.workload.running_workers, 1);

    let snap_off = dashboard
        .nodes
        .iter()
        .find(|n| n.node_id == offline_id)
        .expect("offline peer snapshot");
    assert!(!snap_off.online);
    assert_eq!(snap_off.spent_micros, 0);

    // Alerts must include Node A cooldown and Node B daily budget reached.
    assert_eq!(dashboard.alert_slots.len(), 2, "{:?}", dashboard.alert_slots);
    assert!(dashboard.alert_slots.iter().any(|slot| {
        slot.node_id == node_a_id
            && slot.adapter == AdapterKind::Codex
            && slot.kind == QuotaAlertKind::Cooldown
            && slot.remaining_cooldown_ms.is_some_and(|ms| ms > 0)
    }));
    assert!(dashboard.alert_slots.iter().any(|slot| {
        slot.node_id == node_b_id
            && slot.adapter == AdapterKind::SystemPi
            && slot.kind == QuotaAlertKind::DailyBudgetReached
            && slot.spent_usd == Some(0.70)
            && slot.cap_usd == Some(0.50)
    }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn self_upgrade_rejects_arbitrary_paths_and_missing_sha256_without_executing() {
    let fixtures = upgrade_fixtures();
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    let b_slots = DualSlotPaths::from_home(&HitchHomePaths::new(b.dir.path()));
    fs::create_dir_all(b_slots.bin_dir()).unwrap();
    fs::copy(&fixtures.stable_v1, b_slots.stable_path()).unwrap();
    let stable_v1_bytes = fs::read(&fixtures.stable_v1).unwrap();
    let healthy_sha = file_sha256(&fixtures.healthy_v2);

    // Place a valid binary inside HITCH_HOME/cache/bins/ for cache:// tests.
    let b_cache_bins = b.dir.path().join("cache").join("bins");
    fs::create_dir_all(&b_cache_bins).unwrap();
    let cached_name = format!("hitchd-v2{}", std::env::consts::EXE_SUFFIX);
    fs::copy(&fixtures.healthy_v2, b_cache_bins.join(&cached_name)).unwrap();

    // 1. Bare absolute path must be 100% rejected even with a valid SHA-256, and never executed.
    let abs_reply = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": fixtures.healthy_v2.to_string_lossy(),
            "expected_sha256": healthy_sha,
            "expected_version": "2.0.0",
            "observation_window_ms": 600
        }),
    )
    .await;
    let abs_res: NodeSelfUpgradeResult =
        serde_json::from_value(abs_reply["result"].clone()).expect("decode rejected result");
    assert_eq!(abs_res.outcome, SelfUpgradeOutcomeKind::Rejected);
    assert_eq!(fs::read(b_slots.stable_path()).unwrap(), stable_v1_bytes);
    assert!(!b_slots.next_path().exists());

    // 2. file:// URL must be rejected.
    let file_reply = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": format!("file://{}", fixtures.healthy_v2.display()),
            "expected_sha256": healthy_sha,
            "observation_window_ms": 600
        }),
    )
    .await;
    let file_res: NodeSelfUpgradeResult =
        serde_json::from_value(file_reply["result"].clone()).expect("decode file:// rejection");
    assert_eq!(file_res.outcome, SelfUpgradeOutcomeKind::Rejected);

    // 3. https:// source without expected_sha256 must be rejected BEFORE any download or execution.
    let https_no_sha = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": "https://releases.invalid/hitchd-2.0.0",
            "observation_window_ms": 600
        }),
    )
    .await;
    let https_res: NodeSelfUpgradeResult =
        serde_json::from_value(https_no_sha["result"].clone()).expect("decode https rejection");
    assert_eq!(https_res.outcome, SelfUpgradeOutcomeKind::Rejected);
    assert!(
        https_res
            .rollback_reason
            .as_deref()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .contains("sha256"),
        "expected sha256 rejection reason, got {:?}",
        https_res.rollback_reason
    );

    // 4. Cross-node cache:// source without expected_sha256 must be rejected before staging/self-test.
    let cache_no_sha = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": format!("cache://{cached_name}"),
            "observation_window_ms": 600
        }),
    )
    .await;
    let cache_res: NodeSelfUpgradeResult =
        serde_json::from_value(cache_no_sha["result"].clone()).expect("decode cache rejection");
    assert_eq!(cache_res.outcome, SelfUpgradeOutcomeKind::Rejected);
    assert!(
        cache_res
            .rollback_reason
            .as_deref()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .contains("sha256"),
        "expected sha256 rejection reason, got {:?}",
        cache_res.rollback_reason
    );
    assert_eq!(fs::read(b_slots.stable_path()).unwrap(), stable_v1_bytes);
    assert!(!b_slots.next_path().exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn self_upgrade_rejects_out_of_bounds_observation_window_before_locking() {
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    // Hold deploy locks on both nodes to prove out-of-range observation_window_ms fails with
    // parameter error BEFORE touching any lock or crossing the mesh.
    let a_slots = DualSlotPaths::from_home(&HitchHomePaths::new(a.dir.path()));
    let b_slots = DualSlotPaths::from_home(&HitchHomePaths::new(b.dir.path()));
    let _lock_a = a_slots.acquire_deploy_lock().unwrap();
    let _lock_b = b_slots.acquire_deploy_lock().unwrap();

    for (target, label) in [(a.node.as_str(), "local"), (b.node.as_str(), "remote")] {
        for bad_window in [0u64, 1u64, 499u64, 300_001u64, MAX_SAFE_INTEGER] {
            let reply = call(
                &mut ws_a,
                "node.self_upgrade",
                json!({
                    "target_node_id": target,
                    "source": "cache://hitchd-v2",
                    "expected_sha256": "a".repeat(64),
                    "observation_window_ms": bad_window
                }),
            )
            .await;
            assert!(
                reply.get("error").is_some(),
                "{label} observation_window_ms={bad_window} must return JSON-RPC invalid params error, got: {reply}"
            );
            assert_eq!(reply["error"]["code"], -32602, "{reply}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn self_upgrade_deploy_lock_protects_existing_next_binary_from_overwrite() {
    let fixtures = upgrade_fixtures();
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    let b_slots = DualSlotPaths::from_home(&HitchHomePaths::new(b.dir.path()));
    fs::create_dir_all(b_slots.bin_dir()).unwrap();
    let sentinel = b"existing-hitchd-next-sentinel-bytes";
    fs::write(b_slots.next_path(), sentinel).unwrap();

    let b_cache_bins = b.dir.path().join("cache").join("bins");
    fs::create_dir_all(&b_cache_bins).unwrap();
    let healthy_name = format!("hitchd-lock-test{}", std::env::consts::EXE_SUFFIX);
    fs::copy(&fixtures.healthy_v2, b_cache_bins.join(&healthy_name)).unwrap();
    let healthy_sha = file_sha256(&fixtures.healthy_v2);

    // Hold .hitchd-deploy-lock externally.
    let _lock = b_slots.acquire_deploy_lock().unwrap();

    let reply = call(
        &mut ws_a,
        "node.self_upgrade",
        json!({
            "target_node_id": b.node,
            "source": format!("cache://{healthy_name}"),
            "expected_sha256": healthy_sha,
            "observation_window_ms": 600
        }),
    )
    .await;
    let res: NodeSelfUpgradeResult =
        serde_json::from_value(reply["result"].clone()).expect("decode lock rejection");
    assert_eq!(res.outcome, SelfUpgradeOutcomeKind::Rejected);
    assert!(
        res.rollback_reason
            .as_deref()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .contains("deploy lock"),
        "expected deploy lock error, got {:?}",
        res.rollback_reason
    );
    assert_eq!(
        fs::read(b_slots.next_path()).unwrap(),
        sentinel,
        "hitchd-next must remain byte-for-byte untouched while deploy lock is held"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cross_node_issue_waterfall_normalizes_synthetic_local_trace_id_without_dropping_remote_spans() {
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    let project_id = ProjectId("proj-m6-p1-2".into());
    let real_trace_id = TraceId("tr-real-1".into());
    let node_a_id = NodeId(a.node.clone());
    let node_b_id = NodeId(b.node.clone());

    call(
        &mut ws_a,
        "project.upsert",
        json!({
            "project_id": project_id.0,
            "name": "P1-2 Trace Norm Project",
            "max_auto_cycles": 3,
            "verify_commands": ["cargo test"]
        }),
    )
    .await;

    let issue_reply = call(
        &mut ws_a,
        "board.issue_create",
        json!({
            "project_id": project_id.0,
            "title": "Remote-only thread issue",
            "description_md": "Node A only has verify_receipt; Node B owns the thread"
        }),
    )
    .await;
    let issue: BoardIssue = serde_json::from_value(issue_reply["result"].clone()).unwrap();
    let issue_id = issue.issue_id.clone();

    // Wait for issue replication to Node B.
    timeout(Duration::from_secs(6), async {
        loop {
            if b.hub.storage.get_board_issue(&issue_id).unwrap().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("issue replicated to node B");

    // Node A has NO local thread for issue_id, ONLY a board_issue with verify_receipt!
    let mut a_issue = a.hub.storage.get_board_issue(&issue_id).unwrap().unwrap();
    a_issue.verify_receipt = Some(VerifyGateReceipt {
        mount_id: MountId("mnt-a".into()),
        executed_on_node: node_a_id.clone(),
        git_tree_oid: "2222222222222222222222222222222222222222".into(),
        commands_run: vec!["cargo test".into()],
        exit_code: 0,
        duration_ms: 250,
        stderr_tail: None,
    });
    a_issue.last_hlc_key = format!("0000000000004000:00000001:{}", a.node);
    a.hub.storage.upsert_board_issue(&a_issue).unwrap();

    // Node B holds the real execution thread (trace_id = "tr-real-1") and its turn events.
    let remote_thread = ThreadId("th-m6-p1-2-b".into());
    b.hub
        .storage
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: remote_thread.clone(),
            origin_node_id: node_b_id.clone(),
            trace_id: real_trace_id.clone(),
            thread_kind: ThreadKind::WorkerRun,
            project_id: Some(project_id.clone()),
            issue_id: Some(issue_id.clone()),
            bot_id: None,
            adapter: AdapterKind::Codex,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Completed,
            created_at_ms: 14_000,
            updated_at_ms: 15_500,
        })
        .unwrap();
    b.hub
        .storage
        .append_thread_event(
            &remote_thread,
            &TurnId("turn-b-real-1".into()),
            None,
            ThreadEventKind::TurnCompleted,
            &json!({"summary": "Remote worker finished"}),
            15_500,
        )
        .unwrap();

    // Query from Node A by issue_id with include_remote_nodes: true.
    let response = call(
        &mut ws_a,
        "observability.trace_waterfall",
        json!({
            "issue_id": issue_id.0,
            "include_remote_nodes": true
        }),
    )
    .await;
    let waterfall: TraceWaterfall =
        serde_json::from_value(response["result"].clone()).expect("decode TraceWaterfall");

    assert_eq!(waterfall.trace_id, real_trace_id);
    assert_eq!(waterfall.issue_id, Some(issue_id));
    assert!(
        waterfall
            .spans
            .iter()
            .any(|s| s.node_id == node_a_id && s.kind == TraceSpanKind::VerifyGate),
        "must preserve Node A verify_gate span, got {:?}",
        waterfall.spans
    );
    assert!(
        waterfall
            .spans
            .iter()
            .any(|s| s.node_id == node_b_id && s.kind == TraceSpanKind::Thread),
        "must include Node B thread span, got {:?}",
        waterfall.spans
    );
    assert!(
        waterfall
            .spans
            .iter()
            .any(|s| s.node_id == node_b_id && s.kind == TraceSpanKind::Turn),
        "must include Node B turn span, got {:?}",
        waterfall.spans
    );
    assert!(waterfall.nodes_involved.contains(&node_a_id));
    assert!(waterfall.nodes_involved.contains(&node_b_id));
}
