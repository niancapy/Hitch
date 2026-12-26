use async_trait::async_trait;
use hitchd_orchestrator::{
    CallerScope, OrchestratorError, Result,
    board::{BoardEngine, BoardSteerSink, BoardVerifyExecutor, NoopSteerSink},
    board_mcp::{handle_board_mcp_request, serve_board_mcp_stdio},
};
use hitchd_protocol::{
    BoardColumnState, BoardComment, BoardCommentAddParams, BoardCommentAuthorKind, BoardIssue,
    BoardIssueCreateParams, BoardIssueMoveParams, BoardIssueUpdateParams, BoardVerifyRunParams,
    InboxItem, IssueId, MountId, MountRole, NodeId, ProfileId, Project, ProjectId, ProjectMount,
    VerifyGateReceipt, WorkspaceStrategyKind,
};
use hitchd_storage::{SecretRedactor, Storage};
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Notify;

const TEST_SECRET: &str = "hitch-secret-api-token-998877";

#[derive(Clone)]
struct ScriptedVerify {
    exit_code: i32,
    stderr_tail: Option<String>,
    git_tree_oid: String,
    gate_notify: Option<Arc<Notify>>,
}

impl ScriptedVerify {
    fn pass() -> Self {
        Self {
            exit_code: 0,
            stderr_tail: None,
            git_tree_oid: "a".repeat(40),
            gate_notify: None,
        }
    }

    fn fail(stderr: impl Into<String>) -> Self {
        Self {
            exit_code: 1,
            stderr_tail: Some(stderr.into()),
            git_tree_oid: "b".repeat(40),
            gate_notify: None,
        }
    }
}

struct MockVerifyExecutor {
    scripts: Mutex<VecDeque<ScriptedVerify>>,
    invocations: Mutex<Vec<(IssueId, MountId, Vec<String>)>>,
}

impl MockVerifyExecutor {
    fn new(scripts: impl IntoIterator<Item = ScriptedVerify>) -> Arc<Self> {
        Arc::new(Self {
            scripts: Mutex::new(scripts.into_iter().collect()),
            invocations: Mutex::new(Vec::new()),
        })
    }

    fn calls(&self) -> Vec<(IssueId, MountId, Vec<String>)> {
        self.invocations.lock().unwrap().clone()
    }
}

#[async_trait]
impl BoardVerifyExecutor for MockVerifyExecutor {
    async fn run_verify(
        &self,
        _project: &Project,
        mount: &ProjectMount,
        issue: &BoardIssue,
        commands: &[String],
    ) -> Result<VerifyGateReceipt> {
        self.invocations.lock().unwrap().push((
            issue.issue_id.clone(),
            mount.mount_id.clone(),
            commands.to_vec(),
        ));
        let script = self
            .scripts
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(ScriptedVerify::pass);
        if let Some(notify) = script.gate_notify {
            notify.notified().await;
        }
        Ok(VerifyGateReceipt {
            mount_id: mount.mount_id.clone(),
            executed_on_node: mount.node_id.clone(),
            git_tree_oid: script.git_tree_oid,
            commands_run: commands.to_vec(),
            exit_code: script.exit_code,
            duration_ms: 42,
            stderr_tail: script.stderr_tail,
        })
    }
}

#[derive(Default)]
struct RecordingSteerSink {
    steers: Mutex<Vec<(IssueId, BoardComment)>>,
}

impl RecordingSteerSink {
    fn recorded(&self) -> Vec<(IssueId, BoardComment)> {
        self.steers.lock().unwrap().clone()
    }
}

#[async_trait]
impl BoardSteerSink for RecordingSteerSink {
    async fn inject_steer(&self, issue: &BoardIssue, comment: &BoardComment) -> Result<()> {
        self.steers
            .lock()
            .unwrap()
            .push((issue.issue_id.clone(), comment.clone()));
        Ok(())
    }
}

struct Fixture {
    _dir: TempDir,
    engine: BoardEngine,
    verify: Arc<MockVerifyExecutor>,
    steer: Arc<RecordingSteerSink>,
    project_id: ProjectId,
    mount_id: MountId,
}

fn setup_fixture(
    project_verify: Vec<String>,
    mount_verify: Vec<String>,
    max_auto_cycles: u32,
    scripts: impl IntoIterator<Item = ScriptedVerify>,
) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let redactor = SecretRedactor::default();
    redactor.register_secret(TEST_SECRET);
    let storage = Arc::new(Storage::open(dir.path(), redactor.clone()).unwrap());

    let project_id = ProjectId("proj-hitch".into());
    let mount_id = MountId("mnt-primary".into());

    storage
        .upsert_project(&Project {
            project_id: project_id.clone(),
            name: "Hitch".into(),
            conventions_path: Some("AGENTS.md".into()),
            max_auto_cycles,
            verify_commands: project_verify,
            last_hlc_key: String::new(),
            deleted: false,
        })
        .unwrap();

    storage
        .upsert_mount(&ProjectMount {
            mount_id: mount_id.clone(),
            project_id: project_id.clone(),
            node_id: NodeId("node-dev".into()),
            role: MountRole::PrimaryDev,
            local_path: "/repos/hitch".into(),
            strategy_kind: WorkspaceStrategyKind::GitWorktree,
            worktree_include: Vec::new(),
            setup_commands: Vec::new(),
            verify_commands: mount_verify,
            last_hlc_key: String::new(),
            deleted: false,
        })
        .unwrap();

    let verify = MockVerifyExecutor::new(scripts);
    let steer = Arc::new(RecordingSteerSink::default());
    let engine = BoardEngine::new(storage.clone(), verify.clone(), steer.clone(), redactor);

    Fixture {
        _dir: dir,
        engine,
        verify,
        steer,
        project_id,
        mount_id,
    }
}

fn issue_create(
    project_id: &ProjectId,
    id: &str,
    title: &str,
    mount_id: Option<&MountId>,
    blocked_by: Vec<&str>,
    column_state: Option<BoardColumnState>,
) -> BoardIssueCreateParams {
    BoardIssueCreateParams {
        project_id: project_id.clone(),
        issue_id: Some(IssueId(id.into())),
        parent_issue_id: None,
        title: title.into(),
        description_md: String::new(),
        column_state,
        target_mount_id: mount_id.cloned(),
        blocked_by: blocked_by
            .into_iter()
            .map(|s| IssueId(s.into()))
            .collect(),
        assigned_profile: None,
    }
}

#[tokio::test]
async fn dag_cycle_detection_rejects_self_loop_and_three_node_cycle_but_allows_diamond() {
    let fx = setup_fixture(vec![], vec![], 3, []);

    // Direct self-loop on create is rejected.
    let err = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-self",
            "Self cycle",
            None,
            vec!["iss-self"],
            None,
        ))
        .await
        .unwrap_err();
    assert!(matches!(err, OrchestratorError::Invalid(_)));

    // Build A -> B -> C chain (C blocked_by B, B blocked_by A).
    let a = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-a",
            "A",
            None,
            vec![],
            None,
        ))
        .await
        .unwrap();
    let b = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-b",
            "B",
            None,
            vec!["iss-a"],
            None,
        ))
        .await
        .unwrap();
    let c = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-c",
            "C",
            None,
            vec!["iss-b"],
            None,
        ))
        .await
        .unwrap();
    assert_eq!(a.column_state, BoardColumnState::Todo);
    assert_eq!(b.column_state, BoardColumnState::Blocked);
    assert_eq!(c.column_state, BoardColumnState::Blocked);

    // Direct self-loop on update is rejected.
    let err = fx
        .engine
        .update_issue(BoardIssueUpdateParams {
            issue_id: a.issue_id.clone(),
            parent_issue_id: None,
            title: None,
            description_md: None,
            target_mount_id: None,
            blocked_by: Some(vec![a.issue_id.clone()]),
            assigned_profile: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, OrchestratorError::Invalid(_)));

    // Three-node cycle A -> C -> B -> A is rejected.
    let err = fx
        .engine
        .update_issue(BoardIssueUpdateParams {
            issue_id: a.issue_id.clone(),
            parent_issue_id: None,
            title: None,
            description_md: None,
            target_mount_id: None,
            blocked_by: Some(vec![c.issue_id.clone()]),
            assigned_profile: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, OrchestratorError::Invalid(_)));

    // Parent cycle is also rejected, while valid parent and clearing with Some(None) work.
    let updated_b = fx
        .engine
        .update_issue(BoardIssueUpdateParams {
            issue_id: b.issue_id.clone(),
            parent_issue_id: Some(Some(a.issue_id.clone())),
            title: None,
            description_md: None,
            target_mount_id: None,
            blocked_by: None,
            assigned_profile: Some(Some(ProfileId("prof-coder".into()))),
        })
        .await
        .unwrap();
    assert_eq!(updated_b.parent_issue_id, Some(a.issue_id.clone()));
    assert_eq!(
        updated_b.assigned_profile,
        Some(ProfileId("prof-coder".into()))
    );

    let err = fx
        .engine
        .update_issue(BoardIssueUpdateParams {
            issue_id: a.issue_id.clone(),
            parent_issue_id: Some(Some(b.issue_id.clone())),
            title: None,
            description_md: None,
            target_mount_id: None,
            blocked_by: None,
            assigned_profile: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, OrchestratorError::Invalid(_)));

    let cleared_b = fx
        .engine
        .update_issue(BoardIssueUpdateParams {
            issue_id: b.issue_id.clone(),
            parent_issue_id: Some(None),
            title: None,
            description_md: None,
            target_mount_id: None,
            blocked_by: None,
            assigned_profile: Some(None),
        })
        .await
        .unwrap();
    assert_eq!(cleared_b.parent_issue_id, None);
    assert_eq!(cleared_b.assigned_profile, None);

    // Diamond DAG: D blocked_by [A], E blocked_by [B, D] is acyclic and allowed.
    let _d = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-d",
            "D",
            None,
            vec!["iss-a"],
            None,
        ))
        .await
        .unwrap();
    let e = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-e",
            "E",
            None,
            vec!["iss-b", "iss-d"],
            None,
        ))
        .await
        .unwrap();
    assert_eq!(e.blocked_by, vec![IssueId("iss-b".into()), IssueId("iss-d".into())]);
}

#[tokio::test]
async fn dag_auto_unlocks_downstream_blocked_issue_when_blocker_reaches_done() {
    let fx = setup_fixture(vec![], vec![], 3, []);
    let mut board_rx = fx.engine.subscribe_board();

    let a = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-a",
            "Blocker A",
            None,
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();
    let b = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-b",
            "Downstream B",
            None,
            vec!["iss-a"],
            Some(BoardColumnState::Blocked),
        ))
        .await
        .unwrap();

    // Cannot create or move a blocked card into InProgress while A is not Done.
    let err = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-bad",
            "Should fail",
            None,
            vec!["iss-a"],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap_err();
    assert!(matches!(err, OrchestratorError::Invalid(_)));

    let err = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: b.issue_id.clone(),
            target_column: BoardColumnState::InProgress,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, OrchestratorError::Invalid(_)));

    let c = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-c",
            "Downstream C",
            None,
            vec!["iss-a"],
            Some(BoardColumnState::Blocked),
        ))
        .await
        .unwrap();
    // Drain creation events.
    let _ = board_rx.try_recv();
    let _ = board_rx.try_recv();
    let _ = board_rx.try_recv();

    let (move_res, unlocked) = fx
        .engine
        .move_issue_with_unlocks(BoardIssueMoveParams {
            issue_id: a.issue_id.clone(),
            target_column: BoardColumnState::Done,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap();
    assert_eq!(move_res.issue.column_state, BoardColumnState::Done);
    assert_eq!(
        move_res.unlocked_issue_ids,
        vec![b.issue_id.clone(), c.issue_id.clone()]
    );

    let refreshed_b = fx.engine.get_issue(&b.issue_id).unwrap();
    assert_eq!(refreshed_b.column_state, BoardColumnState::Todo);

    let refreshed_c = fx.engine.get_issue(&c.issue_id).unwrap();
    assert_eq!(refreshed_c.column_state, BoardColumnState::Todo);
    assert_eq!(unlocked, [refreshed_b, refreshed_c]);

    let ev1 = board_rx.recv().await.unwrap();
    let ev2 = board_rx.recv().await.unwrap();
    assert_eq!(ev1.issue.issue_id, a.issue_id);
    assert_eq!(ev1.issue.column_state, BoardColumnState::Done);
    assert_eq!(ev2.issue.issue_id, b.issue_id);
    assert_eq!(ev2.issue.column_state, BoardColumnState::Todo);
    assert_eq!(board_rx.recv().await.unwrap().issue, unlocked[1]);

    // B can now enter InProgress.
    let started_b = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: b.issue_id.clone(),
            target_column: BoardColumnState::InProgress,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap();
    assert_eq!(started_b.issue.column_state, BoardColumnState::InProgress);
}

#[tokio::test]
async fn verify_gate_failure_blocks_in_review_redacts_stderr_and_records_system_comment() {
    let fx = setup_fixture(
        vec!["project-fallback-test".into()],
        vec!["cargo test --mount".into()],
        3,
        [ScriptedVerify::fail(format!(
            "test failed with leaked key {TEST_SECRET} in stderr"
        ))],
    );
    let mut board_rx = fx.engine.subscribe_board();

    let issue = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-gate-fail",
            "Feature X",
            Some(&fx.mount_id),
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();
    let _ = board_rx.try_recv();

    let res = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: issue.issue_id.clone(),
            target_column: BoardColumnState::InReview,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap();

    // Mount verify_commands takes priority over project verify_commands.
    let calls = fx.verify.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].2, vec!["cargo test --mount"]);

    // Card MUST NOT enter InReview; bounced back to InProgress with retry count incremented.
    assert_eq!(res.gate_passed, Some(false));
    assert!(!res.loop_halted);
    assert_eq!(res.issue.column_state, BoardColumnState::InProgress);
    assert_eq!(res.issue.auto_retry_count, 1);

    let receipt = res.receipt.expect("verify receipt present");
    assert_eq!(receipt.exit_code, 1);
    let stderr = receipt.stderr_tail.as_deref().unwrap();
    assert!(!stderr.contains(TEST_SECRET));
    assert!(stderr.contains("[REDACTED]"));

    // Redacted system rejection comment written to storage and broadcast.
    let comments = fx.engine.list_comments(&issue.issue_id).unwrap();
    assert_eq!(comments.len(), 1);
    assert_eq!(comments[0].author_kind, BoardCommentAuthorKind::System);
    assert!(!comments[0].body_md.contains(TEST_SECRET));
    assert!(comments[0].body_md.contains("[REDACTED]"));

    let ev = board_rx.recv().await.unwrap();
    assert_eq!(ev.issue.column_state, BoardColumnState::InProgress);
    let ev_comment = ev.latest_comment.expect("rejection comment broadcast");
    assert!(!ev_comment.body_md.contains(TEST_SECRET));
}

#[tokio::test]
async fn three_consecutive_verify_failures_trigger_loop_halt_and_require_human_override() {
    let fx = setup_fixture(
        vec!["cargo test".into()],
        vec![],
        0, // 0 must default to 3
        [
            ScriptedVerify::fail("failure attempt 1"),
            ScriptedVerify::fail("failure attempt 2"),
            ScriptedVerify::fail(format!("failure attempt 3 secret={TEST_SECRET}")),
        ],
    );
    let mut inbox_rx = fx.engine.subscribe_inbox();

    // Also verify a loop-halted card is NOT auto-unlocked when a blocker completes.
    let blocker = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-blocker",
            "Pre-req",
            Some(&fx.mount_id),
            vec![],
            Some(BoardColumnState::Todo),
        ))
        .await
        .unwrap();
    fx.engine
        .move_issue(BoardIssueMoveParams {
            issue_id: blocker.issue_id.clone(),
            target_column: BoardColumnState::Done,
            bypass_gate_by_human: Some(true),
            reason: Some("Human pre-req completed".into()),
        })
        .await
        .unwrap();

    let issue = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-loop",
            "Flaky feature",
            Some(&fx.mount_id),
            vec![&blocker.issue_id.0],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();

    // Attempts 1 and 2 bounce back to InProgress without halting.
    for expected_retry in 1..=2 {
        let res = fx
            .engine
            .move_issue(BoardIssueMoveParams {
                issue_id: issue.issue_id.clone(),
                target_column: BoardColumnState::InReview,
                bypass_gate_by_human: None,
                reason: None,
            })
            .await
            .unwrap();
        assert_eq!(res.gate_passed, Some(false));
        assert!(!res.loop_halted);
        assert_eq!(res.issue.column_state, BoardColumnState::InProgress);
        assert_eq!(res.issue.auto_retry_count, expected_retry);
        assert!(inbox_rx.try_recv().is_err());
    }

    // Attempt 3 hits max_auto_cycles (= 3): forced Blocked + InboxItem::LoopHalted.
    let halted = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: issue.issue_id.clone(),
            target_column: BoardColumnState::InReview,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap();
    assert_eq!(halted.gate_passed, Some(false));
    assert!(halted.loop_halted);
    assert_eq!(halted.issue.column_state, BoardColumnState::Blocked);
    assert_eq!(halted.issue.auto_retry_count, 3);

    match inbox_rx.recv().await.unwrap() {
        InboxItem::LoopHalted {
            issue_id,
            project_id,
            title,
            auto_retry_count,
            reason,
            ..
        } => {
            assert_eq!(issue_id, issue.issue_id);
            assert_eq!(project_id, fx.project_id);
            assert_eq!(title, "Flaky feature");
            assert_eq!(auto_retry_count, 3);
            assert!(!reason.contains(TEST_SECRET));
            assert!(reason.contains("[REDACTED]"));
        }
        other => panic!("expected InboxItem::LoopHalted, got {other:?}"),
    }

    // Non-human cannot force halted card back to InProgress or sneak via Todo.
    for target in [
        BoardColumnState::InProgress,
        BoardColumnState::Todo,
        BoardColumnState::InReview,
    ] {
        let err = fx
            .engine
            .move_issue(BoardIssueMoveParams {
                issue_id: issue.issue_id.clone(),
                target_column: target,
                bypass_gate_by_human: Some(false),
                reason: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(err, OrchestratorError::Invalid(_)));
    }

    // Human explicit override moves back to Todo/InProgress and resets auto_retry_count = 0.
    let resumed = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: issue.issue_id.clone(),
            target_column: BoardColumnState::InProgress,
            bypass_gate_by_human: Some(true),
            reason: Some("Human reviewed and unblocked".into()),
        })
        .await
        .unwrap();
    assert_eq!(resumed.issue.column_state, BoardColumnState::InProgress);
    assert_eq!(resumed.issue.auto_retry_count, 0);
}

#[tokio::test]
async fn verify_gate_pass_moves_to_in_review_records_receipt_and_emits_review_ready() {
    let fx = setup_fixture(
        vec!["cargo test --workspace".into()],
        vec![],
        3,
        [ScriptedVerify::pass()],
    );
    let mut board_rx = fx.engine.subscribe_board();
    let mut inbox_rx = fx.engine.subscribe_inbox();

    let issue = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-pass",
            "Clean PR",
            Some(&fx.mount_id),
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();
    let _ = board_rx.try_recv();

    let res = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: issue.issue_id.clone(),
            target_column: BoardColumnState::InReview,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap();

    assert_eq!(res.gate_passed, Some(true));
    assert!(!res.loop_halted);
    assert_eq!(res.issue.column_state, BoardColumnState::InReview);
    let receipt = res.receipt.clone().expect("receipt issued");
    assert_eq!(receipt.exit_code, 0);
    assert_eq!(receipt.git_tree_oid, "a".repeat(40));
    assert_eq!(res.issue.verify_receipt, Some(receipt.clone()));

    let ev = board_rx.recv().await.unwrap();
    assert_eq!(ev.issue.column_state, BoardColumnState::InReview);
    assert_eq!(ev.issue.verify_receipt, Some(receipt.clone()));

    match inbox_rx.recv().await.unwrap() {
        InboxItem::ReviewReady {
            issue_id,
            project_id,
            title,
            verify_receipt,
            ..
        } => {
            assert_eq!(issue_id, issue.issue_id);
            assert_eq!(project_id, fx.project_id);
            assert_eq!(title, "Clean PR");
            assert_eq!(verify_receipt, Some(receipt));
        }
        other => panic!("expected InboxItem::ReviewReady, got {other:?}"),
    }
}

#[tokio::test]
async fn steer_comment_triggers_steer_sink_and_broadcasts_board_update() {
    let fx = setup_fixture(vec![], vec![], 3, []);
    let mut board_rx = fx.engine.subscribe_board();

    let issue = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-steer",
            "Refactor parser",
            None,
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();
    let _ = board_rx.try_recv();

    // Non-steer comment does not trigger steer sink.
    let normal = fx
        .engine
        .add_comment(BoardCommentAddParams {
            issue_id: issue.issue_id.clone(),
            author_kind: BoardCommentAuthorKind::Human,
            author_id: "alice".into(),
            is_steer: false,
            body_md: "Regular note".into(),
            artifact_ids: vec![],
        })
        .await
        .unwrap();
    assert!(fx.steer.recorded().is_empty());
    let ev1 = board_rx.recv().await.unwrap();
    assert_eq!(ev1.latest_comment, Some(normal));

    // Steer comment redacts secrets, invokes BoardSteerSink, and broadcasts BoardUpdateEvent.
    let steer_comment = fx
        .engine
        .add_comment(BoardCommentAddParams {
            issue_id: issue.issue_id.clone(),
            author_kind: BoardCommentAuthorKind::Human,
            author_id: "alice".into(),
            is_steer: true,
            body_md: format!("Stop and avoid leaking {TEST_SECRET}"),
            artifact_ids: vec![],
        })
        .await
        .unwrap();
    assert!(steer_comment.is_steer);
    assert!(!steer_comment.body_md.contains(TEST_SECRET));
    assert!(steer_comment.body_md.contains("[REDACTED]"));

    let steers = fx.steer.recorded();
    assert_eq!(steers.len(), 1);
    assert_eq!(steers[0].0, issue.issue_id);
    assert_eq!(steers[0].1, steer_comment);

    let ev2 = board_rx.recv().await.unwrap();
    assert_eq!(ev2.project_id, fx.project_id);
    assert_eq!(ev2.issue.issue_id, issue.issue_id);
    assert_eq!(ev2.latest_comment, Some(steer_comment));

    // Also smoke-test NoopSteerSink implementation.
    let noop = NoopSteerSink;
    noop.inject_steer(&issue, &steers[0].1).await.unwrap();
}

#[tokio::test]
async fn board_mcp_stdio_end_to_end_and_ignores_llm_human_bypass() {
    let fx = setup_fixture(
        vec!["cargo test".into()],
        vec![],
        3,
        [
            ScriptedVerify::fail(format!("broken build {TEST_SECRET}")),
            ScriptedVerify::pass(),
        ],
    );
    let engine = Arc::new(fx.engine);
    let (client, server) = tokio::io::duplex(8192);
    let (read, write) = tokio::io::split(server);
    let server_task = tokio::spawn(serve_board_mcp_stdio(
        read,
        write,
        engine.clone(),
        CallerScope::default(),
    ));
    let (read, mut write) = tokio::io::split(client);
    let mut lines = BufReader::new(read).lines();

    macro_rules! rpc {
        ($id:expr, $method:expr, $params:expr) => {{
            let msg = json!({"jsonrpc":"2.0","id":$id,"method":$method,"params":$params});
            write
                .write_all(format!("{msg}\n").as_bytes())
                .await
                .unwrap();
            let line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(!line.contains(TEST_SECRET), "leaked secret in MCP wire: {line}");
            let answer: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(answer["id"], $id);
            assert!(
                answer["error"].is_null() && answer["result"]["isError"] != true,
                "{answer}"
            );
            answer["result"].clone()
        }};
    }

    // 1. initialize + initialized notification (no response emitted for notification)
    let init = rpc!(1, "initialize", json!({"protocolVersion":"2025-11-25"}));
    assert_eq!(init["serverInfo"]["name"], "board-mcp");
    write
        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
        .await
        .unwrap();

    // 2. tools/list returns exactly the 8 board tools.
    let list = rpc!(2, "tools/list", json!({}));
    let tool_names: Vec<&str> = list["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        tool_names,
        vec![
            "board_project_list",
            "board_issue_list",
            "board_issue_get",
            "board_issue_create",
            "board_issue_update",
            "board_issue_move",
            "board_comment_add",
            "board_verify_run",
        ]
    );

    // 3. List projects
    let projects = rpc!(
        3,
        "tools/call",
        json!({"name":"board_project_list","arguments":{}})
    );
    assert_eq!(
        projects["structuredContent"]["projects"][0]["project_id"],
        "proj-hitch"
    );

    // 4. Create issue
    let created = rpc!(
        4,
        "tools/call",
        json!({
            "name": "board_issue_create",
            "arguments": {
                "project_id": "proj-hitch",
                "issue_id": "iss-mcp-1",
                "title": "MCP driven card",
                "target_mount_id": "mnt-primary",
                "column_state": "in_progress"
            }
        })
    );
    assert_eq!(created["structuredContent"]["issue_id"], "iss-mcp-1");

    // 5. Adversarial LLM tries to pass bypass_gate_by_human: true -> MUST BE IGNORED!
    let rejected_move = rpc!(
        5,
        "tools/call",
        json!({
            "name": "board_issue_move",
            "arguments": {
                "issue_id": "iss-mcp-1",
                "target_column": "in_review",
                "bypass_gate_by_human": true
            }
        })
    );
    let move_sc = &rejected_move["structuredContent"];
    assert_eq!(move_sc["gate_passed"], false);
    assert_eq!(move_sc["loop_halted"], false);
    assert_eq!(move_sc["issue"]["column_state"], "in_progress");
    assert_eq!(move_sc["issue"]["auto_retry_count"], 1);

    // 6. Add comment through MCP
    let comment = rpc!(
        6,
        "tools/call",
        json!({
            "name": "board_comment_add",
            "arguments": {
                "issue_id": "iss-mcp-1",
                "author_kind": "bot",
                "author_id": "bot-main",
                "is_steer": true,
                "body_md": "Fixing failing test now"
            }
        })
    );
    assert_eq!(comment["structuredContent"]["is_steer"], true);
    assert_eq!(fx.steer.recorded().len(), 1);

    // 7. Manual board_verify_run (script #2 passes) & verify persisted receipt via board_issue_get
    let receipt = rpc!(
        7,
        "tools/call",
        json!({
            "name": "board_verify_run",
            "arguments": { "issue_id": "iss-mcp-1" }
        })
    );
    assert_eq!(receipt["structuredContent"]["exit_code"], 0);

    let fetched = rpc!(
        8,
        "tools/call",
        json!({
            "name": "board_issue_get",
            "arguments": { "issue_id": "iss-mcp-1" }
        })
    );
    assert_eq!(fetched["structuredContent"]["verify_receipt"]["exit_code"], 0);

    // 8. List issues
    let issues = rpc!(
        9,
        "tools/call",
        json!({
            "name": "board_issue_list",
            "arguments": { "project_id": "proj-hitch" }
        })
    );
    assert_eq!(issues["structuredContent"]["issues"].as_array().unwrap().len(), 1);

    // 9. Update issue
    let updated = rpc!(
        10,
        "tools/call",
        json!({
            "name": "board_issue_update",
            "arguments": {
                "issue_id": "iss-mcp-1",
                "title": "MCP driven card v2"
            }
        })
    );
    assert_eq!(updated["structuredContent"]["title"], "MCP driven card v2");

    write.shutdown().await.unwrap();
    server_task.await.unwrap().unwrap();

    // 10. Child worker (depth >= 1) and invisible-node caller scopes are rejected.
    let child_scope = CallerScope {
        depth: 1,
        ..Default::default()
    };
    let denied = handle_board_mcp_request(
        json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": { "name": "board_project_list", "arguments": {} }
        }),
        &engine,
        &child_scope,
    )
    .await
    .unwrap();
    assert_eq!(denied["result"]["isError"], true);
    assert!(
        denied["result"]["structuredContent"]["error"]
            .as_str()
            .unwrap()
            .contains("MaxDepthExceeded")
    );

    let restricted_scope = CallerScope {
        depth: 0,
        visible_nodes: Some(vec![NodeId("other-node".into())]),
        ..Default::default()
    };
    let invisible = handle_board_mcp_request(
        json!({
            "jsonrpc": "2.0",
            "id": 100,
            "method": "tools/call",
            "params": { "name": "board_issue_get", "arguments": { "issue_id": "iss-mcp-1" } }
        }),
        &engine,
        &restricted_scope,
    )
    .await
    .unwrap();
    assert_eq!(invisible["result"]["isError"], true);
}

#[tokio::test]
async fn board_mcp_concurrent_verify_does_not_block_reads_or_comments() {
    let release = Arc::new(Notify::new());
    let fx = setup_fixture(
        vec!["cargo test".into()],
        vec![],
        3,
        [ScriptedVerify {
            exit_code: 0,
            stderr_tail: None,
            git_tree_oid: "c".repeat(40),
            gate_notify: Some(release.clone()),
        }],
    );
    let _issue = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-slow",
            "Slow verify",
            Some(&fx.mount_id),
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();

    // Also check run_verify direct API works cleanly.
    let engine = Arc::new(fx.engine);
    let (client, server) = tokio::io::duplex(8192);
    let (read, write) = tokio::io::split(server);
    let server_task = tokio::spawn(serve_board_mcp_stdio(
        read,
        write,
        engine.clone(),
        CallerScope::default(),
    ));
    let (read, mut write) = tokio::io::split(client);
    let mut lines = BufReader::new(read).lines();

    // Send a slow board_verify_run followed immediately by a fast board_issue_get.
    for (id, name, arguments) in [
        ("verify", "board_verify_run", json!({"issue_id":"iss-slow"})),
        ("get", "board_issue_get", json!({"issue_id":"iss-slow"})),
    ] {
        let msg = json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}});
        write
            .write_all(format!("{msg}\n").as_bytes())
            .await
            .unwrap();
    }

    // Fast board_issue_get must respond BEFORE slow verify is released.
    let first_line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
        .await
        .expect("board_issue_get was blocked by in-flight verify")
        .unwrap()
        .unwrap();
    let first: Value = serde_json::from_str(&first_line).unwrap();
    assert_eq!(first["id"], "get");
    assert_eq!(first["result"]["isError"], false);

    // Release slow verify and read its response.
    release.notify_one();
    let second_line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let second: Value = serde_json::from_str(&second_line).unwrap();
    assert_eq!(second["id"], "verify");
    assert_eq!(second["result"]["structuredContent"]["exit_code"], 0);

    // Verify run_verify standalone API also rejects when no verify_commands exist.
    let fx_empty = setup_fixture(vec![], vec![], 3, []);
    let empty_issue = fx_empty
        .engine
        .create_issue(issue_create(
            &fx_empty.project_id,
            "iss-empty",
            "No verify",
            None,
            vec![],
            None,
        ))
        .await
        .unwrap();
    assert!(
        fx_empty
            .engine
            .run_verify(BoardVerifyRunParams {
                issue_id: empty_issue.issue_id,
            })
            .await
            .is_err()
    );

    // Verify clean shutdown with map check.
    let mut seen = BTreeMap::new();
    seen.insert(first["id"].as_str().unwrap().to_owned(), first);
    seen.insert(second["id"].as_str().unwrap().to_owned(), second);
    assert_eq!(seen.len(), 2);

    write.shutdown().await.unwrap();
    server_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn dag_auto_unlock_waits_for_all_blockers_and_skips_loop_halted_cards() {
    let fx = setup_fixture(
        vec!["cargo test".into()],
        vec![],
        2,
        [
            ScriptedVerify::fail("fail 1"),
            ScriptedVerify::fail("fail 2"),
        ],
    );

    let a = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-a",
            "Blocker A",
            None,
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();
    let b = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-b",
            "Blocker B",
            None,
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();
    let multi = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-multi",
            "Needs both A and B",
            None,
            vec!["iss-a", "iss-b"],
            Some(BoardColumnState::Blocked),
        ))
        .await
        .unwrap();

    // Create a card that gets loop-halted (max_auto_cycles = 2) and is also blocked_by A.
    let halted_card = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-halted",
            "Halted card",
            Some(&fx.mount_id),
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();
    for _ in 0..2 {
        fx.engine
            .move_issue(BoardIssueMoveParams {
                issue_id: halted_card.issue_id.clone(),
                target_column: BoardColumnState::InReview,
                bypass_gate_by_human: None,
                reason: None,
            })
            .await
            .unwrap();
    }
    assert_eq!(
        fx.engine.get_issue(&halted_card.issue_id).unwrap().column_state,
        BoardColumnState::Blocked
    );
    fx.engine
        .update_issue(BoardIssueUpdateParams {
            issue_id: halted_card.issue_id.clone(),
            parent_issue_id: None,
            title: None,
            description_md: None,
            target_mount_id: None,
            blocked_by: Some(vec![a.issue_id.clone()]),
            assigned_profile: None,
        })
        .await
        .unwrap();

    // Completing A alone unlocks neither `multi` (still waiting on B) nor `halted_card` (loop-halted).
    let res_a = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: a.issue_id.clone(),
            target_column: BoardColumnState::Done,
            bypass_gate_by_human: Some(true),
            reason: Some("Human shipped A".into()),
        })
        .await
        .unwrap();
    assert!(res_a.unlocked_issue_ids.is_empty());
    assert_eq!(
        fx.engine.get_issue(&multi.issue_id).unwrap().column_state,
        BoardColumnState::Blocked
    );
    assert_eq!(
        fx.engine.get_issue(&halted_card.issue_id).unwrap().column_state,
        BoardColumnState::Blocked
    );

    // Completing B now unlocks `multi` to Todo.
    let res_b = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: b.issue_id.clone(),
            target_column: BoardColumnState::Done,
            bypass_gate_by_human: Some(true),
            reason: Some("Human shipped B".into()),
        })
        .await
        .unwrap();
    assert_eq!(res_b.unlocked_issue_ids, vec![multi.issue_id.clone()]);
    assert_eq!(
        fx.engine.get_issue(&multi.issue_id).unwrap().column_state,
        BoardColumnState::Todo
    );
}

#[tokio::test]
async fn delete_issue_broadcasts_deleted_board_update() {
    let fx = setup_fixture(vec![], vec![], 3, []);
    let mut board_rx = fx.engine.subscribe_board();
    let issue = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-del",
            "Disposable card",
            None,
            vec![],
            Some(BoardColumnState::Todo),
        ))
        .await
        .unwrap();
    let _ = board_rx.recv().await.unwrap();

    let res = fx.engine.delete_issue(&issue.issue_id).await.unwrap();
    assert!(res.deleted);
    let ev = board_rx.recv().await.unwrap();
    assert_eq!(ev.project_id, fx.project_id);
    assert_eq!(ev.issue.issue_id, issue.issue_id);
    assert!(ev.issue.deleted);
    assert!(ev.latest_comment.is_none());
}

#[test]
fn orchestrator_cargo_toml_has_zero_hitchd_pty_dependency() {
    let manifest = include_str!("../Cargo.toml");
    assert!(
        !manifest.contains("hitchd-pty"),
        "hitchd-orchestrator must remain strictly isolated from hitchd-pty"
    );
}

#[tokio::test]
async fn p0_1_board_mcp_and_engine_block_verify_gate_bypasses() {
    // Mount has verify_commands while project has none, plus a second mount with no verify_commands.
    let fx = setup_fixture(
        vec![],
        vec!["cargo test --mount".into()],
        3,
        [ScriptedVerify::pass()],
    );
    let unguarded_mount = MountId("mnt-no-verify".into());
    fx.engine
        .storage()
        .upsert_mount(&ProjectMount {
            mount_id: unguarded_mount.clone(),
            project_id: fx.project_id.clone(),
            node_id: NodeId("node-dev".into()),
            role: MountRole::WindowsDebug,
            local_path: "/repos/hitch-unguarded".into(),
            strategy_kind: WorkspaceStrategyKind::GitWorktree,
            worktree_include: Vec::new(),
            setup_commands: Vec::new(),
            verify_commands: Vec::new(),
            last_hlc_key: String::new(),
            deleted: false,
        })
        .unwrap();

    let scope = CallerScope::default();

    // (b-1) board_issue_create via MCP cannot directly specify in_review or done.
    for forbidden_col in ["in_review", "done"] {
        let resp = handle_board_mcp_request(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "board_issue_create",
                    "arguments": {
                        "project_id": "proj-hitch",
                        "issue_id": format!("iss-forbid-{forbidden_col}"),
                        "title": "Sneaky card",
                        "column_state": forbidden_col
                    }
                }
            }),
            &fx.engine,
            &scope,
        )
        .await
        .unwrap();
        assert_eq!(
            resp["result"]["isError"], true,
            "board_issue_create({forbidden_col}) must be rejected via MCP: {resp}"
        );
    }

    // (b-2) Direct BoardEngine::create_issue(Done) must also be rejected when verify_commands apply.
    let direct_done_err = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-direct-done",
            "Bypass Done on create",
            Some(&fx.mount_id),
            vec![],
            Some(BoardColumnState::Done),
        ))
        .await
        .unwrap_err();
    assert!(matches!(direct_done_err, OrchestratorError::Invalid(_)));

    // Create guarded card + downstream blocked card.
    let guarded = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-guarded",
            "Guarded work",
            Some(&fx.mount_id),
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();
    let downstream = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-downstream",
            "Downstream blocked",
            None,
            vec!["iss-guarded"],
            Some(BoardColumnState::Blocked),
        ))
        .await
        .unwrap();

    // (a-1) LLM attempts to clear target_mount_id via board_issue_update to evade verify_commands.
    let clear_mount_resp = handle_board_mcp_request(
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "board_issue_update",
                "arguments": {
                    "issue_id": "iss-guarded",
                    "target_mount_id": null
                }
            }
        }),
        &fx.engine,
        &scope,
    )
    .await
    .unwrap();
    assert_eq!(
        clear_mount_resp["result"]["isError"], true,
        "clearing guarded target_mount_id via MCP must be rejected: {clear_mount_resp}"
    );
    assert_eq!(
        fx.engine.get_issue(&guarded.issue_id).unwrap().target_mount_id,
        Some(fx.mount_id.clone())
    );

    // (a-2) LLM attempts to switch target_mount_id to a mount without verify_commands.
    let switch_mount_resp = handle_board_mcp_request(
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "board_issue_update",
                "arguments": {
                    "issue_id": "iss-guarded",
                    "target_mount_id": unguarded_mount.0
                }
            }
        }),
        &fx.engine,
        &scope,
    )
    .await
    .unwrap();
    assert_eq!(
        switch_mount_resp["result"]["isError"], true,
        "switching to unguarded mount via MCP must be rejected: {switch_mount_resp}"
    );
    assert_eq!(
        fx.engine.get_issue(&guarded.issue_id).unwrap().target_mount_id,
        Some(fx.mount_id.clone())
    );

    // (c-1) LLM attempts to jump directly to done via MCP (even with bypass_gate_by_human: true).
    let direct_done_mcp = handle_board_mcp_request(
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "board_issue_move",
                "arguments": {
                    "issue_id": "iss-guarded",
                    "target_column": "done",
                    "bypass_gate_by_human": true
                }
            }
        }),
        &fx.engine,
        &scope,
    )
    .await
    .unwrap();
    assert_eq!(
        direct_done_mcp["result"]["isError"], true,
        "direct move to done without passing gate must be rejected via MCP: {direct_done_mcp}"
    );
    assert_eq!(
        fx.engine.get_issue(&downstream.issue_id).unwrap().column_state,
        BoardColumnState::Blocked
    );

    // (c-2) Direct non-human BoardEngine::move_issue(Done) without passing receipt is rejected.
    let direct_done_engine = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: guarded.issue_id.clone(),
            target_column: BoardColumnState::Done,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(direct_done_engine, OrchestratorError::Invalid(_)));
    assert_eq!(
        fx.engine.get_issue(&downstream.issue_id).unwrap().column_state,
        BoardColumnState::Blocked
    );

    // Positive path: pass in_review gate, then move to done unlocks downstream card.
    let review = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: guarded.issue_id.clone(),
            target_column: BoardColumnState::InReview,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap();
    assert_eq!(review.gate_passed, Some(true));
    assert_eq!(review.issue.column_state, BoardColumnState::InReview);

    let done = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: guarded.issue_id.clone(),
            target_column: BoardColumnState::Done,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap();
    assert_eq!(done.issue.column_state, BoardColumnState::Done);
    assert_eq!(done.unlocked_issue_ids, vec![downstream.issue_id]);
}

#[tokio::test]
async fn p1_9_sanitize_receipt_preserves_utf8_safe_tail_root_cause() {
    let mut long_stderr = String::new();
    for i in 0..400 {
        long_stderr.push_str(&format!("编译噪音日志行-{i}-🔥\n"));
    }
    long_stderr.push_str(&format!("secret={TEST_SECRET}\n"));
    long_stderr.push_str("error[E0308]: FINAL_ROOT_CAUSE_LINE\n");
    assert!(long_stderr.len() > 8192);

    let fx = setup_fixture(
        vec!["cargo test".into()],
        vec![],
        3,
        [ScriptedVerify::fail(long_stderr)],
    );
    let issue = fx
        .engine
        .create_issue(issue_create(
            &fx.project_id,
            "iss-tail",
            "Long stderr test",
            Some(&fx.mount_id),
            vec![],
            Some(BoardColumnState::InProgress),
        ))
        .await
        .unwrap();

    let res = fx
        .engine
        .move_issue(BoardIssueMoveParams {
            issue_id: issue.issue_id.clone(),
            target_column: BoardColumnState::InReview,
            bypass_gate_by_human: None,
            reason: None,
        })
        .await
        .unwrap();

    let receipt = res.receipt.expect("verify receipt present");
    let tail = receipt.stderr_tail.as_deref().expect("stderr_tail present");
    assert!(tail.len() <= 8192, "tail exceeded budget: {}", tail.len());
    assert!(
        tail.contains("FINAL_ROOT_CAUSE_LINE"),
        "expected root cause line at tail, got: {tail}"
    );
    assert!(
        !tail.contains(TEST_SECRET),
        "secret leaked into tail: {tail}"
    );
    assert!(tail.contains("[REDACTED]"));
}
