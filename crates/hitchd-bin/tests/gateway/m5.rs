use super::*;
use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
use mesh::{node, pair};
use std::{fs, path::Path};

fn init_git_repo(root: &Path) {
    fs::create_dir_all(root).unwrap();
    let repo = git2::Repository::init(root).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    fs::write(root.join("README.md"), "initial\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("README.md")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = git2::Signature::now("Hitch Test", "test@hitch.invalid").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
        .unwrap();
}

async fn wait_until<F, Fut>(mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    timeout(Duration::from_secs(6), async move {
        loop {
            if check().await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("timed out waiting for async replication");
}

async fn recv_event_matching<F>(ws: &mut Client, mut predicate: F) -> Value
where
    F: FnMut(&Value) -> bool,
{
    timeout(Duration::from_secs(6), async move {
        loop {
            let msg = next(ws).await;
            if predicate(&msg) {
                return msg;
            }
        }
    })
    .await
    .expect("timed out waiting for expected gateway notification")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cross_node_mounts_fencing_lease_and_stale_epoch_rejection() {
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    let mut ws_b = b.connect().await;
    pair(&mut ws_a, &b).await;

    let src_dir = a.dir.path().join("src_repo");
    let dst_dir = b.dir.path().join("win_debug_repo");
    let ro_dir = b.dir.path().join("readonly_spec");
    fs::create_dir_all(&src_dir).unwrap();
    fs::create_dir_all(&dst_dir).unwrap();
    fs::create_dir_all(&ro_dir).unwrap();
    fs::write(src_dir.join("app.rs"), "pub fn v() -> u32 { 2 }\n").unwrap();
    fs::write(dst_dir.join("app.rs"), "pub fn v() -> u32 { 1 }\n").unwrap();
    fs::write(ro_dir.join("spec.md"), "# immutable\n").unwrap();

    // 1. Create project on node A and wait for oplog push to node B.
    let proj = call(
        &mut ws_a,
        "project.upsert",
        json!({
            "project_id": "proj-fencing",
            "name": "Fencing Project",
            "max_auto_cycles": 3,
            "verify_commands": []
        }),
    )
    .await;
    assert_eq!(proj["result"]["project_id"], "proj-fencing", "{proj}");

    wait_until(|| async {
        b.hub
            .storage
            .get_project(&ProjectId("proj-fencing".into()))
            .unwrap()
            .is_some()
    })
    .await;

    // 2. Register source mount on A, exclusive + readonly mounts on B.
    let m_a = call(
        &mut ws_a,
        "mount.upsert",
        json!({
            "mount_id": "mnt-src-a",
            "project_id": "proj-fencing",
            "node_id": a.node,
            "role": "primary-dev",
            "local_path": src_dir.to_str().unwrap(),
            "strategy_kind": "git_worktree"
        }),
    )
    .await;
    assert_eq!(m_a["result"]["mount_id"], "mnt-src-a", "{m_a}");

    let m_b = call(
        &mut ws_b,
        "mount.upsert",
        json!({
            "mount_id": "mnt-win-b",
            "project_id": "proj-fencing",
            "node_id": b.node,
            "role": "windows-debug",
            "local_path": dst_dir.to_str().unwrap(),
            "strategy_kind": "in_place_exclusive"
        }),
    )
    .await;
    assert_eq!(m_b["result"]["mount_id"], "mnt-win-b", "{m_b}");

    let m_ro = call(
        &mut ws_b,
        "mount.upsert",
        json!({
            "mount_id": "mnt-ro-b",
            "project_id": "proj-fencing",
            "node_id": b.node,
            "role": "readonly-spec",
            "local_path": ro_dir.to_str().unwrap(),
            "strategy_kind": "read_only"
        }),
    )
    .await;
    assert_eq!(m_ro["result"]["mount_id"], "mnt-ro-b", "{m_ro}");

    // Wait for B's mounts to replicate to A so A can transparently route lease RPCs.
    wait_until(|| async {
        a.hub
            .storage
            .get_mount(&MountId("mnt-win-b".into()))
            .unwrap()
            .is_some()
            && a.hub
                .storage
                .get_mount(&MountId("mnt-ro-b".into()))
                .unwrap()
                .is_some()
    })
    .await;

    // 3. Node A acquires exclusive lease on B's mount transparently -> epoch = 1.
    let lease1 = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "mount_id": "mnt-win-b",
            "run_id": "run-1",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(lease1["result"]["lease_epoch"], 1, "{lease1}");

    let verified1 = call(
        &mut ws_a,
        "mount.lease_verify",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-1",
            "lease_epoch": 1
        }),
    )
    .await;
    assert_eq!(verified1["result"]["valid"], true, "{verified1}");
    assert_eq!(verified1["result"]["current_epoch"], 1);

    let renewed1 = call(
        &mut ws_a,
        "mount.lease_renew",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-1",
            "lease_epoch": 1,
            "ttl_ms": 90_000
        }),
    )
    .await;
    assert_eq!(renewed1["result"]["lease_epoch"], 1, "{renewed1}");

    // Competing run cannot steal an active lease.
    let stolen = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-2",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(stolen["error"]["code"], 409, "{stolen}");

    // 4. Release epoch 1, second run acquires epoch 2.
    let rel = call(
        &mut ws_a,
        "mount.lease_release",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-1",
            "lease_epoch": 1
        }),
    )
    .await;
    assert_eq!(rel.get("result"), Some(&Value::Null), "{rel}");

    let lease2 = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-2",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(lease2["result"]["lease_epoch"], 2, "{lease2}");

    // 5. Stale epoch = 1 sync packet MUST be rejected by B with zero bytes modified on disk.
    let stale_sync = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-src-a",
            "target_mount_id": "mnt-win-b",
            "lease_epoch": 1,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(stale_sync["error"]["code"], 409, "{stale_sync}");
    assert_eq!(
        fs::read_to_string(dst_dir.join("app.rs")).unwrap(),
        "pub fn v() -> u32 { 1 }\n"
    );

    // 6. Read-only mount rejects both lease acquisition and remote sync writes.
    let ro_lease = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-ro-b",
            "run_id": "run-ro",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(ro_lease["error"]["code"], 403, "{ro_lease}");

    let ro_sync = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-src-a",
            "target_mount_id": "mnt-ro-b",
            "lease_epoch": 1,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(ro_sync["error"]["code"], 403, "{ro_sync}");
    assert_eq!(
        fs::read_to_string(ro_dir.join("spec.md")).unwrap(),
        "# immutable\n"
    );

    // 7. Current epoch = 2 sync succeeds and updates destination file.
    let good_sync = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-src-a",
            "target_mount_id": "mnt-win-b",
            "lease_epoch": 2,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(
        good_sync["result"]["changed_paths"],
        json!(["app.rs"]),
        "{good_sync}"
    );
    assert_eq!(
        fs::read_to_string(dst_dir.join("app.rs")).unwrap(),
        "pub fn v() -> u32 { 2 }\n"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cross_node_deterministic_verify_gate_loop_halt_and_dag_unlock() {
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    let mut ws_b = b.connect().await;
    let mut events_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    let repo_b = b.dir.path().join("remote_git_repo");
    init_git_repo(&repo_b);
    let check_script = b.dir.path().join("check_gate.cjs");
    fs::write(
        &check_script,
        "const fs = require('node:fs');\nif (!fs.existsSync('gate.ok')) {\n  console.error('gate fail sk-leak12345678');\n  process.exit(1);\n}\n",
    )
    .unwrap();
    let verify_cmd = "node ../check_gate.cjs".to_owned();

    let proj = call(
        &mut ws_a,
        "project.upsert",
        json!({
            "project_id": "proj-board",
            "name": "Board Project",
            "max_auto_cycles": 3,
            "verify_commands": []
        }),
    )
    .await;
    assert_eq!(proj["result"]["project_id"], "proj-board", "{proj}");

    wait_until(|| async {
        b.hub
            .storage
            .get_project(&ProjectId("proj-board".into()))
            .unwrap()
            .is_some()
    })
    .await;

    let mount_b = call(
        &mut ws_b,
        "mount.upsert",
        json!({
            "mount_id": "mnt-remote-b",
            "project_id": "proj-board",
            "node_id": b.node,
            "role": "windows-debug",
            "local_path": repo_b.to_str().unwrap(),
            "strategy_kind": "in_place_exclusive",
            "verify_commands": [verify_cmd]
        }),
    )
    .await;
    assert_eq!(mount_b["result"]["mount_id"], "mnt-remote-b", "{mount_b}");

    wait_until(|| async {
        a.hub
            .storage
            .get_mount(&MountId("mnt-remote-b".into()))
            .unwrap()
            .is_some()
    })
    .await;

    // Create upstream issue-1 targeting node B's mount, and downstream issue-2 blocked by issue-1.
    let issue1 = call(
        &mut ws_a,
        "board.issue_create",
        json!({
            "project_id": "proj-board",
            "issue_id": "issue-1",
            "title": "Fix Windows driver",
            "description_md": "Must pass verify gate on node B",
            "target_mount_id": "mnt-remote-b"
        }),
    )
    .await;
    assert_eq!(issue1["result"]["column_state"], "todo", "{issue1}");

    let issue2 = call(
        &mut ws_a,
        "board.issue_create",
        json!({
            "project_id": "proj-board",
            "issue_id": "issue-2",
            "title": "Package release",
            "blocked_by": ["issue-1"]
        }),
    )
    .await;
    assert_eq!(issue2["result"]["column_state"], "blocked", "{issue2}");

    // Move issue-1 into in_progress.
    let moved = call(
        &mut ws_a,
        "board.issue_move",
        json!({"issue_id": "issue-1", "target_column": "in_progress"}),
    )
    .await;
    assert_eq!(moved["result"]["issue"]["column_state"], "in_progress");

    // 3 consecutive failed attempts to enter in_review -> remote execution on B -> LoopHalted on 3rd.
    for attempt in 1..=3u32 {
        let res = call(
            &mut ws_a,
            "board.issue_move",
            json!({"issue_id": "issue-1", "target_column": "in_review"}),
        )
        .await;
        assert_eq!(res["result"]["gate_passed"], false, "attempt {attempt}: {res}");
        assert_eq!(res["result"]["issue"]["auto_retry_count"], attempt);
        let receipt = &res["result"]["receipt"];
        assert_eq!(receipt["executed_on_node"], b.node);
        assert_eq!(receipt["mount_id"], "mnt-remote-b");
        assert_eq!(receipt["exit_code"], 1);
        assert_eq!(receipt["git_tree_oid"].as_str().unwrap().len(), 40);
        let stderr = receipt["stderr_tail"].as_str().unwrap();
        assert!(!stderr.contains("sk-leak12345678"), "secret leaked: {stderr}");
        if attempt < 3 {
            assert_eq!(res["result"]["loop_halted"], false);
            assert_eq!(res["result"]["issue"]["column_state"], "in_progress");
        } else {
            assert_eq!(res["result"]["loop_halted"], true);
            assert_eq!(res["result"]["issue"]["column_state"], "blocked");
        }
    }

    // Real-time WebSocket subscriber receives InboxItem::LoopHalted.
    let halted_event = recv_event_matching(&mut events_a, |msg| {
        msg["method"] == "event.inbox_item" && msg["params"]["kind"] == "loop_halted"
    })
    .await;
    assert_eq!(halted_event["params"]["issue_id"], "issue-1");
    assert_eq!(halted_event["params"]["auto_retry_count"], 3);

    // Non-human move while loop-halted must fail.
    let blocked_retry = call(
        &mut ws_a,
        "board.issue_move",
        json!({"issue_id": "issue-1", "target_column": "in_progress"}),
    )
    .await;
    assert!(blocked_retry.get("error").is_some(), "{blocked_retry}");

    // Human resumes card + appends steer comment (safe even without active running thread).
    let resumed = call(
        &mut ws_a,
        "board.issue_move",
        json!({
            "issue_id": "issue-1",
            "target_column": "in_progress",
            "bypass_gate_by_human": true
        }),
    )
    .await;
    assert_eq!(resumed["result"]["issue"]["column_state"], "in_progress");
    assert_eq!(resumed["result"]["issue"]["auto_retry_count"], 0);

    let steer = call(
        &mut ws_a,
        "board.comment_add",
        json!({
            "issue_id": "issue-1",
            "author_kind": "human",
            "author_id": "alice",
            "is_steer": true,
            "body_md": "Create gate.ok to pass remote verify"
        }),
    )
    .await;
    assert_eq!(steer["result"]["is_steer"], true, "{steer}");

    // Fix the workspace on node B so verify_commands exits 0.
    fs::write(repo_b.join("gate.ok"), "ready\n").unwrap();
    let expected_tree_oid = hitchd_workspace::verify::run_verify_commands(
        &hitchd_workspace::verify::VerifyCommandSpec::new(
            "mnt-remote-b",
            NodeId(b.node.clone()),
            &repo_b,
            vec!["node -e process.exit(0)".into()],
        ),
        &hitchd_storage::SecretRedactor::default(),
    )
    .await
    .unwrap()
    .git_tree_oid;

    let passed = call(
        &mut ws_a,
        "board.issue_move",
        json!({"issue_id": "issue-1", "target_column": "in_review"}),
    )
    .await;
    assert_eq!(passed["result"]["gate_passed"], true, "{passed}");
    assert_eq!(passed["result"]["issue"]["column_state"], "in_review");
    assert_eq!(passed["result"]["receipt"]["executed_on_node"], b.node);
    assert_eq!(passed["result"]["receipt"]["exit_code"], 0);
    assert_eq!(
        passed["result"]["receipt"]["git_tree_oid"],
        expected_tree_oid
    );

    let review_event = recv_event_matching(&mut events_a, |msg| {
        msg["method"] == "event.inbox_item" && msg["params"]["kind"] == "review_ready"
    })
    .await;
    assert_eq!(review_event["params"]["issue_id"], "issue-1");
    assert_eq!(
        review_event["params"]["verify_receipt"]["git_tree_oid"],
        expected_tree_oid
    );

    // Ship & Done automatically unlocks downstream issue-2 from blocked -> todo.
    let shipped = call(
        &mut ws_a,
        "board.issue_move",
        json!({"issue_id": "issue-1", "target_column": "done"}),
    )
    .await;
    assert_eq!(shipped["result"]["issue"]["column_state"], "done");
    assert_eq!(shipped["result"]["unlocked_issue_ids"], json!(["issue-2"]));

    let issue2_after = call(&mut ws_a, "board.issue_get", json!({"issue_id": "issue-2"})).await;
    assert_eq!(issue2_after["result"]["column_state"], "todo");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resident_bot_dual_fence_capability_token_wake_dedup_and_takeover_handoff() {
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    let mut events_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    let proj = call(
        &mut ws_a,
        "project.upsert",
        json!({"project_id": "proj-bot", "name": "Bot Project"}),
    )
    .await;
    assert_eq!(proj["result"]["project_id"], "proj-bot");

    // 1. Create two resident bots: one restricted to node A (node B NOT visible), one with both.
    let bot_restricted = call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-restricted",
            "name": "Local Only Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;
    assert_eq!(bot_restricted["result"]["bot_id"], "bot-restricted", "{bot_restricted}");

    let bot_ev = recv_event_matching(&mut events_a, |msg| {
        msg["method"] == "event.bot_updated" && msg["params"]["bot_id"] == "bot-restricted"
    })
    .await;
    assert_eq!(bot_ev["params"]["sleep_status"], "awake");

    let bot_all = call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-all",
            "name": "Cross Node Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;
    assert_eq!(bot_all["result"]["bot_id"], "bot-all", "{bot_all}");

    // 2. Persist mind files under ~/.hitch/mind/bots/<id>/ and test wake dedup (zero re-injection).
    let mind = call(
        &mut ws_a,
        "bot.mind_put",
        json!({
            "bot_id": "bot-restricted",
            "soul_md": "# Soul v1\nBe precise.",
            "memory_md": "# Memory v1\nKnown facts."
        }),
    )
    .await;
    assert_eq!(mind["result"]["soul_md"], "# Soul v1\nBe precise.", "{mind}");
    let soul_path = a
        .dir
        .path()
        .join("mind")
        .join("bots")
        .join("bot-restricted")
        .join("SOUL.md");
    assert_eq!(fs::read_to_string(&soul_path).unwrap(), "# Soul v1\nBe precise.");

    let slept = call(&mut ws_a, "bot.sleep", json!({"bot_id": "bot-restricted"})).await;
    assert_eq!(slept["result"]["sleep_status"], "sleeping");

    // Wake without changing SOUL.md or MEMORY.md -> zero re-injection.
    let woke1 = call(&mut ws_a, "bot.wake", json!({"bot_id": "bot-restricted"})).await;
    assert_eq!(woke1["result"]["sleep_status"], "awake");
    assert_eq!(
        a.state
            .last_bot_wake_injection(&BotId("bot-restricted".into())),
        Some((false, false))
    );

    // Sleep, mutate SOUL.md on disk, wake -> only SOUL.md re-injected.
    call(&mut ws_a, "bot.sleep", json!({"bot_id": "bot-restricted"})).await;
    fs::write(&soul_path, "# Soul v2\nUpdated instructions.").unwrap();
    call(&mut ws_a, "bot.wake", json!({"bot_id": "bot-restricted"})).await;
    assert_eq!(
        a.state
            .last_bot_wake_injection(&BotId("bot-restricted".into())),
        Some((true, false))
    );

    // Idle sweep puts bots inactive >= 30 minutes to sleep automatically.
    let last_active = a
        .state
        .bots()
        .get_bot(&BotId("bot-restricted".into()))
        .unwrap()
        .unwrap()
        .last_active_at_ms;
    let swept = a
        .state
        .sweep_idle_bots(last_active + 31 * 60 * 1000)
        .unwrap();
    assert!(swept.contains(&BotId("bot-restricted".into())));
    let after_sweep = call(&mut ws_a, "bot.get", json!({"bot_id": "bot-restricted"})).await;
    assert_eq!(after_sweep["result"]["sleep_status"], "sleeping");

    // 3. ProjectTakeover handoff: binding a new lead automatically deactivates the old lead.
    let t1 = call(
        &mut ws_a,
        "takeover.bind",
        json!({
            "takeover_id": "to-1",
            "project_id": "proj-bot",
            "bot_id": "bot-restricted",
            "role": "lead",
            "autonomy_mode": "supervised",
            "allowed_profiles": ["prof-rust"]
        }),
    )
    .await;
    assert_eq!(t1["result"]["active"], true, "{t1}");

    let t2 = call(
        &mut ws_a,
        "takeover.bind",
        json!({
            "takeover_id": "to-2",
            "project_id": "proj-bot",
            "bot_id": "bot-all",
            "role": "lead",
            "autonomy_mode": "autonomous",
            "allowed_profiles": ["prof-rust"]
        }),
    )
    .await;
    assert_eq!(t2["result"]["active"], true, "{t2}");

    let takeovers = call(
        &mut ws_a,
        "takeover.list",
        json!({"project_id": "proj-bot"}),
    )
    .await;
    let list = takeovers["result"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    let old = list.iter().find(|t| t["takeover_id"] == "to-1").unwrap();
    let cur = list.iter().find(|t| t["takeover_id"] == "to-2").unwrap();
    assert_eq!(old["active"], false);
    assert_eq!(cur["active"], true);

    let to_ev = recv_event_matching(&mut events_a, |msg| {
        msg["method"] == "event.takeover_updated" && msg["params"]["takeover_id"] == "to-2"
    })
    .await;
    assert_eq!(to_ev["params"]["active"], true);

    // 4. Dual-fence BotCapabilityToken enforcement across node A -> node B.
    let b_node = NodeId(b.node.clone());
    let probe_call = RpcCall::NodeAgentsProbe(NodeTarget {
        target_node_id: b_node.clone(),
    });

    // Fence 1 (host-side): bot-restricted cannot target node B.
    let err_host = a
        .state
        .dispatch_bot_remote_request(
            &b_node,
            &BotId("bot-restricted".into()),
            None,
            None,
            probe_call.clone(),
        )
        .await
        .unwrap_err();
    assert_eq!(err_host.code, 403);

    // Fence 2a (target-side): bypassing host check with a legitimately signed token whose
    // visible_nodes omits node B MUST be hard-rejected by node B.
    let restricted_token = a
        .state
        .issue_bot_token(&BotId("bot-restricted".into()), None, 60_000)
        .unwrap();
    let err_target_vis = a
        .state
        .dispatch_bot_remote_with_token(&b_node, restricted_token.clone(), None, probe_call.clone())
        .await
        .unwrap_err();
    assert_eq!(err_target_vis.code, 403);
    assert!(
        err_target_vis.message.contains("not visible"),
        "{}",
        err_target_vis.message
    );

    // Fence 2b (target-side): forging/tampering visible_nodes on the token breaks Ed25519 signature.
    let mut forged = restricted_token;
    forged.visible_nodes.push(b_node.clone());
    let err_forged = a
        .state
        .dispatch_bot_remote_with_token(&b_node, forged, None, probe_call.clone())
        .await
        .unwrap_err();
    assert_eq!(err_forged.code, 403);
    assert!(
        err_forged.message.contains("signature"),
        "{}",
        err_forged.message
    );

    // Fence 2c (target-side): authorized node B but disallowed profile is hard-rejected by node B.
    let scoped_token = a
        .state
        .issue_bot_token(
            &BotId("bot-all".into()),
            Some(&ProjectId("proj-bot".into())),
            60_000,
        )
        .unwrap();
    let err_profile = a
        .state
        .dispatch_bot_remote_with_token(
            &b_node,
            scoped_token.clone(),
            Some("prof-disallowed"),
            probe_call.clone(),
        )
        .await
        .unwrap_err();
    assert_eq!(err_profile.code, 403);
    assert!(
        err_profile.message.contains("not allowed"),
        "{}",
        err_profile.message
    );

    // Positive path: authorized bot-all with allowed profile succeeds on node B.
    let allowed = a
        .state
        .dispatch_bot_remote_request(
            &b_node,
            &BotId("bot-all".into()),
            Some(&ProjectId("proj-bot".into())),
            Some("prof-rust"),
            probe_call,
        )
        .await
        .unwrap();
    assert_eq!(allowed.as_array().unwrap().len(), 5);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn board_mcp_real_subprocess_stdio_and_no_gate_bypass() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    init_git_repo(&repo_dir);
    fs::write(dir.path().join("fail_gate.cjs"), "process.exit(1);\n").unwrap();

    // Seed project and failing verify mount in SQLite before launching `hitchd board-mcp`.
    let node_id = {
        let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
        let node = NodeId(state.registry.config().node_id.clone());
        state
            .hub
            .storage
            .upsert_project(&Project {
                project_id: ProjectId("proj-mcp".into()),
                name: "MCP Project".into(),
                conventions_path: None,
                max_auto_cycles: 3,
                verify_commands: vec![],
                last_hlc_key: String::new(),
                deleted: false,
            })
            .unwrap();
        state
            .hub
            .storage
            .upsert_mount(&ProjectMount {
                mount_id: MountId("mnt-mcp".into()),
                project_id: ProjectId("proj-mcp".into()),
                node_id: node.clone(),
                role: MountRole::PrimaryDev,
                local_path: repo_dir.to_str().unwrap().to_owned(),
                strategy_kind: WorkspaceStrategyKind::GitWorktree,
                worktree_include: vec![],
                setup_commands: vec![],
                verify_commands: vec!["node ../fail_gate.cjs".into()],
                last_hlc_key: String::new(),
                deleted: false,
            })
            .unwrap();
        node.0
    };

    let mut child = ManagedChild::spawn(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .env("HITCH_HOME", dir.path())
            .args(["board-mcp", "--depth", "0", "--visible-nodes", &node_id]),
    )
    .unwrap();

    let mut stdin = child.take_stdin().unwrap();
    let requests = [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
        json!({
            "jsonrpc":"2.0","id":3,"method":"tools/call",
            "params":{
                "name":"board_issue_create",
                "arguments":{
                    "project_id":"proj-mcp",
                    "issue_id":"mcp-issue-1",
                    "title":"MCP Created Issue",
                    "target_mount_id":"mnt-mcp"
                }
            }
        }),
        // Attempt to bypass verify gate via MCP -> must be stripped & enforced!
        json!({
            "jsonrpc":"2.0","id":4,"method":"tools/call",
            "params":{
                "name":"board_issue_move",
                "arguments":{
                    "issue_id":"mcp-issue-1",
                    "target_column":"in_review",
                    "bypass_gate_by_human":true
                }
            }
        }),
        json!({
            "jsonrpc":"2.0","id":5,"method":"tools/call",
            "params":{
                "name":"board_comment_add",
                "arguments":{
                    "issue_id":"mcp-issue-1",
                    "author_kind":"bot",
                    "author_id":"lead-bot",
                    "is_steer":false,
                    "body_md":"Gate failed as expected"
                }
            }
        }),
    ];
    for req in &requests {
        stdin
            .write_all(format!("{req}\n").as_bytes())
            .await
            .unwrap();
    }
    drop(stdin);

    let output = child
        .wait_with_output_timeout(Duration::from_secs(15))
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let replies: Vec<Value> = std::str::from_utf8(&output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(replies.len(), 5);
    let by_id = |id: i64| -> &Value {
        replies
            .iter()
            .find(|r| r["id"] == id)
            .unwrap_or_else(|| panic!("missing reply for id {id}: {replies:?}"))
    };
    assert_eq!(by_id(1)["result"]["serverInfo"]["name"], "board-mcp");
    assert_eq!(by_id(2)["result"]["tools"].as_array().unwrap().len(), 8);
    assert_eq!(by_id(3)["result"]["isError"], false);
    assert_eq!(
        by_id(3)["result"]["structuredContent"]["issue_id"],
        "mcp-issue-1"
    );
    // Gate bypass attempt MUST fail the verify gate and bounce back to in_progress.
    assert_eq!(by_id(4)["result"]["isError"], false, "{}", by_id(4));
    assert_eq!(
        by_id(4)["result"]["structuredContent"]["gate_passed"],
        false
    );
    assert_eq!(
        by_id(4)["result"]["structuredContent"]["issue"]["column_state"],
        "in_progress"
    );
    assert_eq!(
        by_id(4)["result"]["structuredContent"]["issue"]["auto_retry_count"],
        1
    );
    assert_eq!(by_id(5)["result"]["isError"], false);
    assert_eq!(
        by_id(5)["result"]["structuredContent"]["body_md"],
        "Gate failed as expected"
    );

    // Depth >= 1 sub-worker must be denied board-mcp tools with MaxDepthExceeded.
    let mut sub = ManagedChild::spawn(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .env("HITCH_HOME", dir.path())
            .args(["board-mcp", "--depth", "1"]),
    )
    .unwrap();
    let mut sub_in = sub.take_stdin().unwrap();
    sub_in
        .write_all(
            format!(
                "{}\n",
                json!({
                    "jsonrpc":"2.0","id":1,"method":"tools/call",
                    "params":{"name":"board_project_list","arguments":{}}
                })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    drop(sub_in);
    let sub_out = sub
        .wait_with_output_timeout(Duration::from_secs(10))
        .await
        .unwrap();
    assert!(sub_out.status.success());
    let sub_reply: Value = serde_json::from_str(std::str::from_utf8(&sub_out.stdout).unwrap().trim()).unwrap();
    assert_eq!(sub_reply["result"]["isError"], true);
    assert!(
        sub_reply["result"]["structuredContent"]["error"]
            .as_str()
            .unwrap()
            .contains("MaxDepthExceeded")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cold_restart_recovers_all_m5_persisted_entities() {
    let srv = node().await;
    let dir = srv.dir.clone();
    let node_id = srv.node.clone();
    let repo_dir = dir.path().join("persist_repo");
    fs::create_dir_all(&repo_dir).unwrap();

    let mut ws = srv.connect().await;
    call(
        &mut ws,
        "project.upsert",
        json!({
            "project_id": "proj-persist",
            "name": "Persistent Project",
            "max_auto_cycles": 3,
            "verify_commands": ["echo ok"]
        }),
    )
    .await;
    call(
        &mut ws,
        "mount.upsert",
        json!({
            "mount_id": "mnt-persist",
            "project_id": "proj-persist",
            "node_id": node_id,
            "role": "primary-dev",
            "local_path": repo_dir.to_str().unwrap(),
            "strategy_kind": "in_place_exclusive"
        }),
    )
    .await;
    let lease = call(
        &mut ws,
        "mount.lease_acquire",
        json!({
            "mount_id": "mnt-persist",
            "run_id": "run-persist",
            "holder_node_id": node_id,
            "ttl_ms": 120_000
        }),
    )
    .await;
    assert_eq!(lease["result"]["lease_epoch"], 1, "{lease}");

    call(
        &mut ws,
        "board.issue_create",
        json!({
            "project_id": "proj-persist",
            "issue_id": "iss-persist",
            "title": "Persisted Card",
            "target_mount_id": "mnt-persist"
        }),
    )
    .await;
    call(
        &mut ws,
        "board.comment_add",
        json!({
            "issue_id": "iss-persist",
            "author_kind": "human",
            "author_id": "owner",
            "is_steer": false,
            "body_md": "Survives restart"
        }),
    )
    .await;
    call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": "bot-persist",
            "name": "Persistent Bot",
            "host_node_id": node_id,
            "visible_nodes": [node_id],
            "default_profile": "prof-default"
        }),
    )
    .await;
    let mind_before = call(
        &mut ws,
        "bot.mind_put",
        json!({
            "bot_id": "bot-persist",
            "soul_md": "# Persistent Soul",
            "memory_md": "# Persistent Memory"
        }),
    )
    .await;
    call(
        &mut ws,
        "takeover.bind",
        json!({
            "takeover_id": "to-persist",
            "project_id": "proj-persist",
            "bot_id": "bot-persist",
            "role": "lead",
            "autonomy_mode": "supervised",
            "allowed_profiles": ["prof-default"]
        }),
    )
    .await;

    // Shut down server and wait for SQLite lock release.
    ws.close(None).await.unwrap();
    drop(ws);
    let storage_weak = Arc::downgrade(&srv.hub.storage);
    drop(srv);
    timeout(Duration::from_secs(5), async {
        while storage_weak.strong_count() != 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    // Cold restart on the same HITCH_HOME (wait for background Storage::drop to close OS lock).
    let reopened = timeout(Duration::from_secs(5), async {
        loop {
            match GatewayState::open(HitchHomePaths::new(dir.path())) {
                Ok(state) => return state,
                Err(_) => tokio::time::sleep(Duration::from_millis(15)).await,
            }
        }
    })
    .await
    .unwrap();
    let restarted = Server::bind(dir.clone(), reopened).await;
    let mut ws2 = restarted.connect().await;

    let proj = call(&mut ws2, "project.get", json!({"project_id": "proj-persist"})).await;
    assert_eq!(proj["result"]["name"], "Persistent Project");

    let mounts = call(&mut ws2, "mount.list", json!({"project_id": "proj-persist"})).await;
    assert_eq!(mounts["result"].as_array().unwrap().len(), 1);
    assert_eq!(mounts["result"][0]["mount_id"], "mnt-persist");

    let lease_check = call(
        &mut ws2,
        "mount.lease_verify",
        json!({
            "mount_id": "mnt-persist",
            "run_id": "run-persist",
            "lease_epoch": 1
        }),
    )
    .await;
    assert_eq!(lease_check["result"]["valid"], true, "{lease_check}");
    assert_eq!(lease_check["result"]["current_epoch"], 1);

    let issue = call(&mut ws2, "board.issue_get", json!({"issue_id": "iss-persist"})).await;
    assert_eq!(issue["result"]["title"], "Persisted Card");

    let comments = call(&mut ws2, "board.comment_list", json!({"issue_id": "iss-persist"})).await;
    assert_eq!(comments["result"].as_array().unwrap().len(), 1);
    assert_eq!(comments["result"][0]["body_md"], "Survives restart");

    let bot = call(&mut ws2, "bot.get", json!({"bot_id": "bot-persist"})).await;
    assert_eq!(bot["result"]["name"], "Persistent Bot");

    let mind_after = call(&mut ws2, "bot.mind_get", json!({"bot_id": "bot-persist"})).await;
    assert_eq!(mind_after["result"], mind_before["result"]);

    let takeovers = call(&mut ws2, "takeover.list", json!({"project_id": "proj-persist"})).await;
    assert_eq!(takeovers["result"].as_array().unwrap().len(), 1);
    assert_eq!(takeovers["result"][0]["takeover_id"], "to-persist");
    assert_eq!(takeovers["result"][0]["active"], true);
}
