use hitchd_bin::observability::{
    QuotaAlertKind, TraceSpanKind, aggregate_mesh_dashboard, build_local_issue_waterfall,
    build_local_resource_snapshot, build_local_trace_waterfall, merge_remote_waterfalls,
    resolve_trace_id_for_issue,
};
use hitchd_mesh::artifacts::ArtifactStore;
use hitchd_protocol::{
    AdapterKind, BoardColumnState, BoardIssue, IssueId, MountId, NodeId, ProfileId, Project,
    ProjectId, QuotaCooldownRecord, ThreadEventKind, ThreadId, ThreadKind, ThreadStatus,
    ThreadSummary, TraceId, TurnCheckpoint, TurnId, VerifyGateReceipt, WorkerRunId,
    WorkerRunStatus, WorkerRunSummary, WorkerTaskReport,
};
use hitchd_storage::{SecretRedactor, Storage};
use serde_json::json;
use tempfile::tempdir;

fn seed_project_and_issue(
    storage: &Storage,
    project_id: &ProjectId,
    issue_id: &IssueId,
    title: &str,
    verify_receipt: Option<VerifyGateReceipt>,
    last_hlc_key: &str,
) {
    storage
        .upsert_project(&Project {
            project_id: project_id.clone(),
            name: "Hitch Core".to_owned(),
            conventions_path: Some("AGENTS.md".to_owned()),
            max_auto_cycles: 3,
            verify_commands: vec!["cargo test".to_owned()],
            last_hlc_key: last_hlc_key.to_owned(),
            deleted: false,
        })
        .unwrap();

    storage
        .upsert_board_issue(&BoardIssue {
            issue_id: issue_id.clone(),
            project_id: project_id.clone(),
            parent_issue_id: None,
            title: title.to_owned(),
            description_md: "Diagnose cross-node trace execution.".to_owned(),
            column_state: BoardColumnState::InReview,
            target_mount_id: Some(MountId("mount-win".to_owned())),
            blocked_by: vec![],
            assigned_profile: Some(ProfileId("profile-debugger".to_owned())),
            auto_retry_count: 1,
            verify_receipt,
            last_hlc_key: last_hlc_key.to_owned(),
            deleted: false,
        })
        .unwrap();
}

#[test]
fn single_node_and_cross_node_trace_waterfall_merge_is_ordered_idempotent_and_redacted() {
    let dir_linux = tempdir().unwrap();
    let dir_win = tempdir().unwrap();

    let linux_node = NodeId("node-linux".to_owned());
    let win_node = NodeId("node-windows".to_owned());
    let trace_id = TraceId("trace-cross-001".to_owned());
    let project_id = ProjectId("proj-hitch".to_owned());
    let issue_id = IssueId("issue-42".to_owned());

    let linux_secret_literal = "CUSTOM_RUNTIME_SECRET_987654321";
    let win_secret_literal = "WIN_DEBUG_TOKEN_ABCXYZ999";

    // Storage redactors do NOT know the custom read-time secrets yet so the test verifies
    // observability.rs itself actively invokes SecretRedactor in addition to Storage.
    let storage_linux = Storage::open(dir_linux.path(), SecretRedactor::default()).unwrap();
    let storage_win = Storage::open(dir_win.path(), SecretRedactor::default()).unwrap();

    // --- Node A (Linux): board_issue + main thread + 2 turns of milestone events + worker_run ---
    seed_project_and_issue(
        &storage_linux,
        &project_id,
        &issue_id,
        "Fix Windows ConPTY teardown",
        None,
        "00000000000003e8:00000001:node-linux",
    );

    let main_thread_id = ThreadId("thread-linux-main".to_owned());
    storage_linux
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: main_thread_id.clone(),
            origin_node_id: linux_node.clone(),
            trace_id: trace_id.clone(),
            thread_kind: ThreadKind::Direct,
            project_id: Some(project_id.clone()),
            issue_id: Some(issue_id.clone()),
            bot_id: None,
            adapter: AdapterKind::Codex,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Completed,
            created_at_ms: 1_000,
            updated_at_ms: 2_600,
        })
        .unwrap();

    let turn_1 = TurnId("turn-1".to_owned());
    let turn_2 = TurnId("turn-2".to_owned());
    storage_linux
        .insert_turn_checkpoint(&TurnCheckpoint {
            thread_id: main_thread_id.clone(),
            turn_id: turn_1.clone(),
            seq_before_turn: 0,
            git_tree_oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
            created_at_ms: 1_000,
        })
        .unwrap();

    // Turn 1: start -> tool call (with secret + regex key) -> approval -> completed
    storage_linux
        .append_thread_event(
            &main_thread_id,
            &turn_1,
            None,
            ThreadEventKind::TurnStarted,
            &json!({"prompt": "Inspect PTY leak"}),
            1_050,
        )
        .unwrap();
    storage_linux
        .append_thread_event(
            &main_thread_id,
            &turn_1,
            None,
            ThreadEventKind::ToolCall,
            &json!({
                "call_id": "call-1",
                "tool_name": "read_file",
                "note": format!("leak check {linux_secret_literal} and sk-live-secret1234567890")
            }),
            1_200,
        )
        .unwrap();
    storage_linux
        .append_thread_event(
            &main_thread_id,
            &turn_1,
            None,
            ThreadEventKind::PermissionRequested,
            &json!({"request_id": "req-1", "tool_name": "run_command"}),
            1_300,
        )
        .unwrap();
    storage_linux
        .append_thread_event(
            &main_thread_id,
            &turn_1,
            None,
            ThreadEventKind::PermissionResolved,
            &json!({"request_id": "req-1", "decision": "allow_once"}),
            1_350,
        )
        .unwrap();
    storage_linux
        .append_thread_event(
            &main_thread_id,
            &turn_1,
            None,
            ThreadEventKind::AssistantDelta,
            &json!({"delta": "streaming chunk ignored as milestone"}),
            1_400,
        )
        .unwrap();
    storage_linux
        .append_thread_event(
            &main_thread_id,
            &turn_1,
            None,
            ThreadEventKind::TurnCompleted,
            &json!({"summary": "Identified ConPTY drop order"}),
            1_500,
        )
        .unwrap();

    // Turn 2: start -> error -> rolled back
    storage_linux
        .append_thread_event(
            &main_thread_id,
            &turn_2,
            None,
            ThreadEventKind::TurnStarted,
            &json!({"prompt": "Apply patch"}),
            1_700,
        )
        .unwrap();
    storage_linux
        .append_thread_event(
            &main_thread_id,
            &turn_2,
            None,
            ThreadEventKind::ToolResult,
            &json!({"call_id": "call-2", "is_error": true, "stderr": "Bearer supersecrettoken999999"}),
            1_900,
        )
        .unwrap();
    storage_linux
        .append_thread_event(
            &main_thread_id,
            &turn_2,
            None,
            ThreadEventKind::RolledBack,
            &json!({"git_tree_oid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}),
            2_100,
        )
        .unwrap();

    let worker_thread_id = ThreadId("thread-linux-worker".to_owned());
    storage_linux
        .upsert_worker_run(&WorkerRunSummary {
            run_id: WorkerRunId("run-linux-1".to_owned()),
            parent_thread_id: Some(main_thread_id.clone()),
            thread_id: worker_thread_id,
            profile_id: Some(ProfileId("profile-rust".to_owned())),
            node_id: linux_node.clone(),
            adapter: AdapterKind::BuiltinPi,
            depth: 1,
            status: WorkerRunStatus::Completed,
            workspace_path: None,
            pending_question: None,
            report: Some(WorkerTaskReport {
                run_id: WorkerRunId("run-linux-1".to_owned()),
                status: WorkerRunStatus::Completed,
                executed_node_id: linux_node.clone(),
                executed_adapter: AdapterKind::BuiltinPi,
                fallback_used: false,
                summary: format!("Patched worker using {linux_secret_literal}"),
                changed_files: vec!["crates/hitchd-pty/src/lib.rs".to_owned()],
                diff_stats: Some("1 file changed".to_owned()),
                error_summary: None,
                pending_question: None,
                truncated: false,
                finished_at_ms: Some(2_500),
            }),
            created_at_ms: 1_800,
            updated_at_ms: 2_500,
        })
        .unwrap();

    // --- Node B (Windows): same trace_id remote debug thread + handoff + verify_receipt + run_artifact ---
    let win_thread_id = ThreadId("thread-win-debug".to_owned());
    storage_win
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: win_thread_id.clone(),
            origin_node_id: win_node.clone(),
            trace_id: trace_id.clone(),
            thread_kind: ThreadKind::WorkerRun,
            project_id: Some(project_id.clone()),
            issue_id: Some(issue_id.clone()),
            bot_id: None,
            adapter: AdapterKind::Claude,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Completed,
            created_at_ms: 3_000,
            updated_at_ms: 3_800,
        })
        .unwrap();

    let win_turn = TurnId("turn-win-1".to_owned());
    storage_win
        .append_thread_event(
            &win_thread_id,
            &win_turn,
            None,
            ThreadEventKind::UserMessage,
            &json!({
                "from_thread_id": main_thread_id.0,
                "text": format!("Verify ConPTY on Windows with {win_secret_literal}")
            }),
            3_000,
        )
        .unwrap();
    storage_win
        .append_thread_event(
            &win_thread_id,
            &win_turn,
            None,
            ThreadEventKind::TurnCompleted,
            &json!({"summary": "Windows debug run finished"}),
            3_800,
        )
        .unwrap();

    // Verify receipt executed on Windows with HLC timestamp 4_200 ms (0x1068) and duration 350 ms.
    seed_project_and_issue(
        &storage_win,
        &project_id,
        &issue_id,
        "Fix Windows ConPTY teardown",
        Some(VerifyGateReceipt {
            mount_id: MountId("mount-win".to_owned()),
            executed_on_node: win_node.clone(),
            git_tree_oid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
            commands_run: vec!["cargo test -p hitchd-pty".to_owned()],
            exit_code: 0,
            duration_ms: 350,
            stderr_tail: Some(format!("diag {win_secret_literal}")),
        }),
        "0000000000001068:00000002:node-windows",
    );

    let mut win_artifacts = ArtifactStore::open(dir_win.path(), &storage_win).unwrap();
    let stored_artifact = win_artifacts
        .store_artifact(
            win_node.clone(),
            Some(issue_id.clone()),
            Some(win_thread_id.clone()),
            "conpty-capture.log",
            "text/plain",
            b"verify ok\n",
            4_300,
        )
        .unwrap();

    // Register runtime custom secrets on the observability redactor and build each node's waterfall.
    let linux_redactor = SecretRedactor::default();
    linux_redactor.register_secret(linux_secret_literal);
    let win_redactor = SecretRedactor::default();
    win_redactor.register_secret(win_secret_literal);

    let local_linux =
        build_local_trace_waterfall(&storage_linux, None, &linux_node, &trace_id, &linux_redactor)
            .unwrap();
    let local_win = build_local_trace_waterfall(
        &storage_win,
        Some(&win_artifacts),
        &win_node,
        &trace_id,
        &win_redactor,
    )
    .unwrap();

    // Verify single-node extractions first.
    assert_eq!(local_linux.trace_id, trace_id);
    assert_eq!(local_linux.issue_id.as_ref(), Some(&issue_id));
    assert_eq!(local_linux.nodes_involved, vec![linux_node.clone()]);
    assert_eq!(local_linux.spans.len(), 4); // 1 thread + 2 turns + 1 worker_run

    assert_eq!(local_win.trace_id, trace_id);
    assert_eq!(local_win.nodes_involved, vec![win_node.clone()]);
    assert_eq!(local_win.spans.len(), 5); // 1 handoff + 1 thread + 1 turn + 1 verify_gate + 1 artifact

    // Merge Linux + Windows waterfalls.
    let merged = merge_remote_waterfalls(local_linux.clone(), vec![local_win.clone()]);
    assert_eq!(merged.trace_id, trace_id);
    assert_eq!(merged.issue_id.as_ref(), Some(&issue_id));
    assert_eq!(
        merged.nodes_involved,
        vec![linux_node.clone(), win_node.clone()]
    );
    assert_eq!(merged.spans.len(), 9);
    assert_eq!(merged.started_at_ms, 1_000);
    assert_eq!(merged.ended_at_ms, 4_300);
    assert_eq!(merged.total_duration_ms, 3_300);

    // Strictly non-decreasing by started_at_ms.
    for pair in merged.spans.windows(2) {
        assert!(
            pair[0].started_at_ms <= pair[1].started_at_ms,
            "spans out of order: {:?} > {:?}",
            pair[0].span_id,
            pair[1].span_id
        );
    }

    // Verify all 6 span kinds are represented with expected metadata.
    let kinds: Vec<TraceSpanKind> = merged.spans.iter().map(|s| s.kind).collect();
    assert!(kinds.contains(&TraceSpanKind::Thread));
    assert!(kinds.contains(&TraceSpanKind::Turn));
    assert!(kinds.contains(&TraceSpanKind::WorkerRun));
    assert!(kinds.contains(&TraceSpanKind::Handoff));
    assert!(kinds.contains(&TraceSpanKind::VerifyGate));
    assert!(kinds.contains(&TraceSpanKind::Artifact));

    let verify_span = merged
        .spans
        .iter()
        .find(|s| s.kind == TraceSpanKind::VerifyGate)
        .unwrap();
    assert_eq!(verify_span.node_id, win_node);
    assert_eq!(verify_span.status, "passed");
    assert_eq!(verify_span.started_at_ms, 3_850);
    assert_eq!(verify_span.ended_at_ms, 4_200);
    assert_eq!(verify_span.duration_ms, 350);

    let artifact_span = merged
        .spans
        .iter()
        .find(|s| s.span_id == format!("artifact:{}", stored_artifact.artifact_id.0))
        .unwrap();
    assert_eq!(artifact_span.node_id, win_node);
    assert_eq!(
        artifact_span.parent_span_id.as_deref(),
        Some("thread:thread-win-debug")
    );

    let handoff_span = merged
        .spans
        .iter()
        .find(|s| s.kind == TraceSpanKind::Handoff)
        .unwrap();
    assert_eq!(
        handoff_span.parent_span_id.as_deref(),
        Some("thread:thread-linux-main")
    );

    // Verify Turn 1 captured checkpoint + tool + approval milestones and ignored delta spam.
    let turn1_span = merged
        .spans
        .iter()
        .find(|s| s.span_id == "turn:thread-linux-main:turn-1")
        .unwrap();
    assert_eq!(turn1_span.status, "completed");
    let turn1_detail: serde_json::Value =
        serde_json::from_str(turn1_span.detail.as_deref().unwrap()).unwrap();
    assert_eq!(turn1_detail["tool_call_count"], 1);
    assert_eq!(turn1_detail["approval_count"], 1);
    assert_eq!(turn1_detail["delta_count"], 1);
    assert_eq!(
        turn1_detail["checkpoint_git_tree_oid"],
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    );

    // Verify Turn 2 captured error + rollback.
    let turn2_span = merged
        .spans
        .iter()
        .find(|s| s.span_id == "turn:thread-linux-main:turn-2")
        .unwrap();
    assert_eq!(turn2_span.status, "rolled_back");
    let turn2_detail: serde_json::Value =
        serde_json::from_str(turn2_span.detail.as_deref().unwrap()).unwrap();
    assert_eq!(turn2_detail["rollback_count"], 1);
    assert_eq!(turn2_detail["error_count"], 1);

    // Idempotency: merging the same remote again (or duplicating remotes) produces identical output.
    let merged_twice = merge_remote_waterfalls(merged.clone(), vec![local_win.clone(), local_linux]);
    assert_eq!(merged_twice, merged);

    // Unrelated trace_id in remotes is ignored.
    let mut foreign = local_win;
    foreign.trace_id = TraceId("trace-unrelated-999".to_owned());
    let merged_with_foreign = merge_remote_waterfalls(merged.clone(), vec![foreign]);
    assert_eq!(merged_with_foreign, merged);

    // Secret redaction check across the entire serialized waterfall JSON.
    let serialized = serde_json::to_string(&merged).unwrap();
    assert!(!serialized.contains(linux_secret_literal));
    assert!(!serialized.contains(win_secret_literal));
    assert!(!serialized.contains("sk-live-secret1234567890"));
    assert!(!serialized.contains("supersecrettoken999999"));
    assert!(serialized.contains("[REDACTED]"));
}

#[test]
fn issue_id_reverse_lookup_resolves_trace_id_and_builds_waterfall() {
    let dir = tempdir().unwrap();
    let redactor = SecretRedactor::default();
    let storage = Storage::open(dir.path(), redactor.clone()).unwrap();
    let node_id = NodeId("node-mac".to_owned());
    let project_id = ProjectId("proj-board".to_owned());
    let issue_id = IssueId("issue-777".to_owned());
    let expected_trace = TraceId("trace-from-issue-777".to_owned());

    // Unknown issue returns None cleanly.
    assert_eq!(resolve_trace_id_for_issue(&storage, &issue_id).unwrap(), None);
    assert_eq!(
        build_local_issue_waterfall(&storage, None, &node_id, &issue_id, &redactor).unwrap(),
        None
    );

    seed_project_and_issue(
        &storage,
        &project_id,
        &issue_id,
        "Investigate gateway timeout",
        Some(VerifyGateReceipt {
            mount_id: MountId("mount-mac".to_owned()),
            executed_on_node: node_id.clone(),
            git_tree_oid: "cccccccccccccccccccccccccccccccccccccccc".to_owned(),
            commands_run: vec!["cargo check".to_owned()],
            exit_code: 1,
            duration_ms: 200,
            stderr_tail: Some("assertion failed".to_owned()),
        }),
        "",
    );

    let thread_id = ThreadId("thread-issue-777".to_owned());
    storage
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: thread_id.clone(),
            origin_node_id: node_id.clone(),
            trace_id: expected_trace.clone(),
            thread_kind: ThreadKind::Direct,
            project_id: Some(project_id),
            issue_id: Some(issue_id.clone()),
            bot_id: None,
            adapter: AdapterKind::SystemPi,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Failed,
            created_at_ms: 5_000,
            updated_at_ms: 5_600,
        })
        .unwrap();
    storage
        .append_thread_event(
            &thread_id,
            &TurnId("turn-err".to_owned()),
            None,
            ThreadEventKind::TurnFailed,
            &json!({"error": "upstream timeout"}),
            5_600,
        )
        .unwrap();

    let mut artifacts = ArtifactStore::open(dir.path(), &storage).unwrap();
    artifacts
        .store_artifact(
            node_id.clone(),
            Some(issue_id.clone()),
            Some(thread_id),
            "timeout-trace.json",
            "application/json",
            br#"{"ok":false}"#,
            5_900,
        )
        .unwrap();

    assert_eq!(
        resolve_trace_id_for_issue(&storage, &issue_id).unwrap(),
        Some(expected_trace.clone())
    );

    let waterfall =
        build_local_issue_waterfall(&storage, Some(&artifacts), &node_id, &issue_id, &redactor)
            .unwrap()
            .expect("issue waterfall must be built");

    assert_eq!(waterfall.trace_id, expected_trace);
    assert_eq!(waterfall.issue_id, Some(issue_id));
    assert_eq!(waterfall.nodes_involved, vec![node_id]);
    assert_eq!(waterfall.spans.len(), 4); // thread + failed turn + failed verify_gate + artifact
    assert_eq!(waterfall.started_at_ms, 5_000);
    assert_eq!(waterfall.ended_at_ms, 5_900);
    assert_eq!(waterfall.total_duration_ms, 900);

    let verify_span = waterfall
        .spans
        .iter()
        .find(|s| s.kind == TraceSpanKind::VerifyGate)
        .unwrap();
    assert_eq!(verify_span.status, "failed");
    assert_eq!(verify_span.started_at_ms, 5_600);
    assert_eq!(verify_span.ended_at_ms, 5_800);
    assert_eq!(verify_span.duration_ms, 200);
}

#[test]
fn mesh_resource_dashboard_sums_microdollars_without_float_drift_and_reports_alerts() {
    let dir_a = tempdir().unwrap();
    let dir_b = tempdir().unwrap();
    let dir_c = tempdir().unwrap();

    let storage_a = Storage::open(dir_a.path(), SecretRedactor::default()).unwrap();
    let storage_b = Storage::open(dir_b.path(), SecretRedactor::default()).unwrap();
    let storage_c = Storage::open(dir_c.path(), SecretRedactor::default()).unwrap();

    let node_a = NodeId("node-a-linux".to_owned());
    let node_b = NodeId("node-b-win".to_owned());
    let node_c = NodeId("node-c-mac".to_owned());
    let utc_date = "2026-12-25";
    let now_ms: i64 = 1_766_660_000_000;

    // Node A: 3 x $0.10 = $0.30 (300_000 micros), cap $1.00, 1 active cooldown + 1 expired cooldown.
    for _ in 0..3 {
        storage_a
            .record_api_cost(utc_date, &AdapterKind::BuiltinPi, "openai", 1_000, 500, 0.10)
            .unwrap();
    }
    storage_a
        .upsert_quota_cooldown(
            &QuotaCooldownRecord {
                node_id: node_a.clone(),
                adapter: AdapterKind::Codex,
                reset_at_ms: now_ms + 45_000,
                reason: "HTTP 429 rate limited".to_owned(),
            },
            now_ms,
        )
        .unwrap();
    storage_a
        .upsert_quota_cooldown(
            &QuotaCooldownRecord {
                node_id: node_a.clone(),
                adapter: AdapterKind::Claude,
                reset_at_ms: now_ms - 5_000, // already expired; must not appear as active
                reason: "Old cooldown".to_owned(),
            },
            now_ms - 10_000,
        )
        .unwrap();

    // Seed active & awaiting_permission threads plus worker runs on Node A.
    storage_a
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: ThreadId("th-a-1".to_owned()),
            origin_node_id: node_a.clone(),
            trace_id: TraceId("tr-a-1".to_owned()),
            thread_kind: ThreadKind::Direct,
            project_id: None,
            issue_id: None,
            bot_id: None,
            adapter: AdapterKind::Codex,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Running,
            created_at_ms: now_ms - 5_000,
            updated_at_ms: now_ms - 1_000,
        })
        .unwrap();
    storage_a
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: ThreadId("th-a-2".to_owned()),
            origin_node_id: node_a.clone(),
            trace_id: TraceId("tr-a-2".to_owned()),
            thread_kind: ThreadKind::Direct,
            project_id: None,
            issue_id: None,
            bot_id: None,
            adapter: AdapterKind::BuiltinPi,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::AwaitingPermission,
            created_at_ms: now_ms - 4_000,
            updated_at_ms: now_ms - 500,
        })
        .unwrap();
    storage_a
        .upsert_worker_run(&WorkerRunSummary {
            run_id: WorkerRunId("wr-a-active".to_owned()),
            parent_thread_id: None,
            thread_id: ThreadId("th-a-1".to_owned()),
            profile_id: None,
            node_id: node_a.clone(),
            adapter: AdapterKind::BuiltinPi,
            depth: 1,
            status: WorkerRunStatus::Running,
            workspace_path: None,
            pending_question: None,
            report: None,
            created_at_ms: now_ms - 3_000,
            updated_at_ms: now_ms - 1_000,
        })
        .unwrap();

    // Node B: 7 x $0.10 = $0.70 (700_000 micros), cap $0.50 -> DailyBudgetReached!
    for _ in 0..7 {
        storage_b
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
    storage_b
        .upsert_worker_run(&WorkerRunSummary {
            run_id: WorkerRunId("wr-b-done".to_owned()),
            parent_thread_id: None,
            thread_id: ThreadId("th-b-1".to_owned()),
            profile_id: None,
            node_id: node_b.clone(),
            adapter: AdapterKind::SystemPi,
            depth: 1,
            status: WorkerRunStatus::Completed,
            workspace_path: None,
            pending_question: None,
            report: None,
            created_at_ms: now_ms - 10_000,
            updated_at_ms: now_ms - 2_000,
        })
        .unwrap();
    // Old run (> 24h ago) should NOT increment recent_worker_runs_24h.
    storage_b
        .upsert_worker_run(&WorkerRunSummary {
            run_id: WorkerRunId("wr-b-old".to_owned()),
            parent_thread_id: None,
            thread_id: ThreadId("th-b-old".to_owned()),
            profile_id: None,
            node_id: node_b.clone(),
            adapter: AdapterKind::SystemPi,
            depth: 1,
            status: WorkerRunStatus::Failed,
            workspace_path: None,
            pending_question: None,
            report: None,
            created_at_ms: now_ms - 100_000_000,
            updated_at_ms: now_ms - 90_000_000,
        })
        .unwrap();

    // Node C: healthy node, $0.00 spent, cap $2.00, no cooldowns.
    let snap_a =
        build_local_resource_snapshot(&storage_a, &node_a, "Linux Box", 1.00, utc_date, now_ms)
            .unwrap();
    let snap_b =
        build_local_resource_snapshot(&storage_b, &node_b, "Windows GPU", 0.50, utc_date, now_ms)
            .unwrap();
    let snap_c =
        build_local_resource_snapshot(&storage_c, &node_c, "MacBook", 2.00, utc_date, now_ms)
            .unwrap();

    // Check individual snapshots first.
    assert_eq!(snap_a.spent_micros, 300_000);
    assert_eq!(snap_a.cap_micros, 1_000_000);
    assert_eq!(snap_a.today_spent_usd, 0.30);
    assert!(!snap_a.budget_reached);
    assert_eq!(snap_a.cooldowns.len(), 1);
    assert_eq!(snap_a.cooldowns[0].adapter, AdapterKind::Codex);
    assert_eq!(snap_a.cooldowns[0].reset_at_ms, now_ms + 45_000);
    assert_eq!(snap_a.workload.active_threads, 2);
    assert_eq!(snap_a.workload.running_workers, 1);
    assert_eq!(snap_a.workload.open_issues, 0);

    assert_eq!(snap_b.spent_micros, 700_000);
    assert_eq!(snap_b.cap_micros, 500_000);
    assert_eq!(snap_b.today_spent_usd, 0.70);
    assert!(snap_b.budget_reached);
    assert_eq!(snap_b.workload.running_workers, 0);

    assert_eq!(snap_c.spent_micros, 0);
    assert!(!snap_c.budget_reached);
    assert!(snap_c.cooldowns.is_empty());

    // Aggregate full mesh dashboard.
    let dashboard = aggregate_mesh_dashboard(vec![snap_b, snap_c, snap_a], utc_date, now_ms);

    // Exact fixed-point sum: 3 x $0.10 + 7 x $0.10 = 1_000_000 micros = exact $1.00!
    assert_eq!(dashboard.utc_date, utc_date);
    assert_eq!(dashboard.total_spent_micros, 1_000_000);
    assert_eq!(dashboard.total_spent_usd, 1.0);
    assert_eq!(dashboard.total_nodes, 3);
    assert_eq!(dashboard.online_nodes, 3);

    let total_input_tokens: u64 = dashboard
        .nodes
        .iter()
        .flat_map(|n| &n.cost_entries)
        .map(|e| e.input_tokens)
        .sum();
    let total_output_tokens: u64 = dashboard
        .nodes
        .iter()
        .flat_map(|n| &n.cost_entries)
        .map(|e| e.output_tokens)
        .sum();
    assert_eq!(total_input_tokens, 3 * 1_000 + 7 * 2_000);
    assert_eq!(total_output_tokens, 3 * 500 + 7 * 1_000);

    // Exact alert slot verification.
    assert_eq!(dashboard.alert_slots.len(), 2);

    let alert_a = &dashboard.alert_slots[0];
    assert_eq!(alert_a.node_id, node_a);
    assert_eq!(alert_a.node_name, "Linux Box");
    assert_eq!(alert_a.adapter, AdapterKind::Codex);
    assert_eq!(alert_a.kind, QuotaAlertKind::Cooldown);
    assert_eq!(alert_a.remaining_cooldown_ms, Some(45_000));

    let alert_b = &dashboard.alert_slots[1];
    assert_eq!(alert_b.node_id, node_b);
    assert_eq!(alert_b.node_name, "Windows GPU");
    assert_eq!(alert_b.adapter, AdapterKind::SystemPi);
    assert_eq!(alert_b.kind, QuotaAlertKind::DailyBudgetReached);
    assert_eq!(alert_b.spent_usd, Some(0.70));
    assert_eq!(alert_b.cap_usd, Some(0.50));
}

#[test]
fn empty_observer_merges_remote_waterfalls_and_deduplicates_replicated_verify_gate() {
    let dir_observer = tempdir().unwrap();
    let dir_linux = tempdir().unwrap();
    let dir_win = tempdir().unwrap();

    let observer_node = NodeId("node-observer".to_owned());
    let linux_node = NodeId("node-linux".to_owned());
    let win_node = NodeId("node-win".to_owned());
    let trace_id = TraceId("trace-replicated-gate".to_owned());
    let project_id = ProjectId("proj-repl".to_owned());
    let issue_id = IssueId("issue-repl-1".to_owned());

    let redactor = SecretRedactor::default();
    let storage_observer = Storage::open(dir_observer.path(), redactor.clone()).unwrap();
    let storage_linux = Storage::open(dir_linux.path(), redactor.clone()).unwrap();
    let storage_win = Storage::open(dir_win.path(), redactor.clone()).unwrap();

    let receipt = VerifyGateReceipt {
        mount_id: MountId("mount-win".to_owned()),
        executed_on_node: win_node.clone(),
        git_tree_oid: "dddddddddddddddddddddddddddddddddddddddd".to_owned(),
        commands_run: vec!["cargo test".to_owned()],
        exit_code: 0,
        duration_ms: 400,
        stderr_tail: None,
    };

    // Replicated board_issue exists on BOTH Linux and Windows with the same verify_receipt.
    seed_project_and_issue(
        &storage_linux,
        &project_id,
        &issue_id,
        "Replicated gate test",
        Some(receipt.clone()),
        "0000000000001770:00000001:node-win",
    );
    seed_project_and_issue(
        &storage_win,
        &project_id,
        &issue_id,
        "Replicated gate test",
        Some(receipt),
        "0000000000001770:00000001:node-win",
    );

    storage_linux
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: ThreadId("th-repl-linux".to_owned()),
            origin_node_id: linux_node.clone(),
            trace_id: trace_id.clone(),
            thread_kind: ThreadKind::Direct,
            project_id: Some(project_id.clone()),
            issue_id: Some(issue_id.clone()),
            bot_id: None,
            adapter: AdapterKind::Codex,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Completed,
            created_at_ms: 2_000,
            updated_at_ms: 3_000,
        })
        .unwrap();

    storage_win
        .create_thread(&ThreadSummary {
            permission_mode: Default::default(),
            thread_id: ThreadId("th-repl-win".to_owned()),
            origin_node_id: win_node.clone(),
            trace_id: trace_id.clone(),
            thread_kind: ThreadKind::WorkerRun,
            project_id: Some(project_id),
            issue_id: Some(issue_id.clone()),
            bot_id: None,
            adapter: AdapterKind::Claude,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Completed,
            created_at_ms: 3_500,
            updated_at_ms: 5_000,
        })
        .unwrap();

    let local_observer =
        build_local_trace_waterfall(&storage_observer, None, &observer_node, &trace_id, &redactor)
            .unwrap();
    assert!(local_observer.spans.is_empty());
    assert!(local_observer.nodes_involved.is_empty());
    assert_eq!(local_observer.total_duration_ms, 0);

    let wf_linux =
        build_local_trace_waterfall(&storage_linux, None, &linux_node, &trace_id, &redactor)
            .unwrap();
    let wf_win =
        build_local_trace_waterfall(&storage_win, None, &win_node, &trace_id, &redactor).unwrap();

    let merged = merge_remote_waterfalls(local_observer, vec![wf_win, wf_linux]);
    assert_eq!(merged.issue_id, Some(issue_id));
    assert_eq!(
        merged.nodes_involved,
        vec![linux_node, win_node.clone()]
    );
    // 2 threads + 1 deduplicated verify_gate (not 2!).
    assert_eq!(merged.spans.len(), 3);
    let gate_count = merged
        .spans
        .iter()
        .filter(|s| s.kind == TraceSpanKind::VerifyGate)
        .count();
    assert_eq!(gate_count, 1);
    assert_eq!(merged.started_at_ms, 2_000);
    assert_eq!(merged.ended_at_ms, 6_000); // 0x1770 = 6000 ms
    assert_eq!(merged.total_duration_ms, 4_000);
}

#[test]
fn resource_snapshot_validates_cap_and_dashboard_filters_date_and_deduplicates_nodes() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let node_id = NodeId("node-edge".to_owned());
    let utc_date = "2026-12-25";
    let now_ms = 1_766_660_000_000;

    // Negative / NaN daily caps must be rejected.
    assert!(
        build_local_resource_snapshot(&storage, &node_id, "Edge", -1.0, utc_date, now_ms).is_err()
    );
    assert!(
        build_local_resource_snapshot(&storage, &node_id, "Edge", f64::NAN, utc_date, now_ms)
            .is_err()
    );

    // Zero daily cap means unlimited: cap_micros is 0 and budget_reached is false.
    storage
        .record_api_cost(utc_date, &AdapterKind::BuiltinPi, "openai", 500, 200, 1.25)
        .unwrap();
    let unlimited =
        build_local_resource_snapshot(&storage, &node_id, "Edge", 0.0, utc_date, now_ms).unwrap();
    assert_eq!(unlimited.cap_micros, 0);
    assert!(!unlimited.budget_reached);
    assert_eq!(unlimited.spent_micros, 1_250_000);

    // Offline duplicate for same node and snapshot for another UTC date must not overwrite or double-count.
    let mut offline_dup = unlimited.clone();
    offline_dup.online = false;
    offline_dup.spent_micros = 999_000;
    offline_dup.today_spent_usd = 0.999;

    let mut yesterday = unlimited.clone();
    yesterday.node_id = NodeId("node-yesterday".to_owned());
    yesterday.utc_date = "2026-12-24".to_owned();

    let dashboard =
        aggregate_mesh_dashboard(vec![unlimited, offline_dup, yesterday], utc_date, now_ms);
    assert_eq!(dashboard.total_nodes, 1);
    assert_eq!(dashboard.online_nodes, 1);
    assert_eq!(dashboard.total_spent_micros, 1_250_000);
    assert_eq!(dashboard.total_spent_usd, 1.25);
    assert!(dashboard.alert_slots.is_empty());
}
