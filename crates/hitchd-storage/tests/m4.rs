use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, Storage, StorageError};
use rusqlite::Connection;
use tempfile::tempdir;

#[test]
fn ledger_rounds_each_charge_and_preserves_totals_across_reopen() {
    let dir = tempdir().unwrap();
    let day = "2026-12-24";
    for provider in ["one", "two"] {
        let store = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        for _ in 0..5 {
            store
                .record_api_cost(day, "codex", provider, 1, 2, 0.0999999)
                .unwrap();
        }
    }
    let store = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(store.get_daily_api_cost_usd(day).unwrap(), 1.0);
    for cost in [-0.0000001, f64::INFINITY, f64::MAX] {
        assert!(matches!(
            store.record_api_cost(day, "codex", "one", 1, 2, cost),
            Err(StorageError::InvalidCost)
        ));
    }
    assert_eq!(store.get_daily_api_cost_micros(day).unwrap(), 1_000_000);
}

#[test]
fn concurrent_cost_increments_each_return_their_committed_total() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let start = std::sync::Barrier::new(4);
    let day = "2026-12-24";
    let mut totals = std::thread::scope(|scope| {
        let writers = [(); 4].map(|_| {
            scope.spawn(|| {
                start.wait();
                storage
                    .record_api_cost(day, "codex", "a", 1, 2, 0.25)
                    .unwrap()
            })
        });
        writers.map(|writer| writer.join().unwrap())
    });
    totals.sort_by(f64::total_cmp);
    assert_eq!(totals, [0.25, 0.5, 0.75, 1.0]);
    let entries = storage.list_daily_api_costs(day).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!((entries[0].input_tokens, entries[0].output_tokens), (4, 8));
}

#[test]
fn upgrade_v2_preserves_costs_and_replays_migration_safely() {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    db.execute_batch(include_str!("../migrations/0001_initial.sql"))
        .unwrap();
    db.execute_batch(include_str!(
        "../migrations/0002_ext_pty_and_surface_mode.sql"
    ))
    .unwrap();
    db.execute_batch(
        "PRAGMA user_version = 2;
        INSERT INTO daily_api_cost_ledger VALUES ('2026-12-24','builtin_pi','a',5,2,0.25)",
    )
    .unwrap();
    drop(db);

    let day = "2026-12-24";
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(
        storage
            .record_api_cost(day, "builtin_pi", "a", 2, 1, 0.5)
            .unwrap(),
        0.75
    );
    assert_eq!(
        storage
            .record_api_cost(day, &AdapterKind::SystemPi, "a", 5, 0, 1.0)
            .unwrap(),
        1.75
    );
    assert_eq!(
        storage
            .record_api_cost(day, "builtin_pi", "b", 1, 0, 0.25)
            .unwrap(),
        2.0
    );
    assert!(matches!(
        storage.record_api_cost(day, "builtin_pi", "a", MAX_SAFE_INTEGER, 0, 1.0),
        Err(StorageError::InvalidTokenCount)
    ));
    assert!(
        storage
            .record_api_cost(day, "builtin_pi", "a", 0, 0, f64::NAN)
            .is_err()
    );
    assert_eq!(storage.get_daily_api_cost_usd(day).unwrap(), 2.0);
    let entries = storage.list_daily_api_costs(day).unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(
        entries[0],
        DailyApiCostEntry {
            adapter_slot: "builtin_pi".into(),
            provider_name: "a".into(),
            input_tokens: 7,
            output_tokens: 3,
            est_cost_usd: 0.75
        }
    );
    assert!(
        storage
            .list_daily_api_costs("2026-12-25")
            .unwrap()
            .is_empty()
    );
    drop(storage);

    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        19
    );
    db.execute_batch(include_str!("../migrations/0003_m4_orchestrator_arena.sql"))
        .unwrap();
    db.execute_batch(
        "DROP TRIGGER routine_start;
         DROP INDEX routine_terminal;
         DROP TRIGGER ticket_orchestration_feedback;
         DROP TRIGGER ticket_patch_ack;
         DROP VIEW ticket_verified_patches;
         DROP TABLE ticket_wakeups;
         DROP TABLE ticket_sync_cursors;
         DROP TABLE ticket_requests;
         DROP TABLE ticket_root_budgets;
         DROP TABLE ticket_reviews;
         DROP TABLE ticket_events;
         DROP INDEX room_creator;
         DROP TABLE tickets;
         DROP TABLE room_goals;
         DROP TABLE bot_routine_runs;
         DROP TABLE bot_routines;
         DROP TRIGGER bot_group_retire_reservations;
         DROP TABLE bot_group_reservations;
         DROP TABLE bot_group_root_turns;
         DROP TABLE bot_group_sync_cursors;
         DROP INDEX idx_room_mutes;
         DROP TABLE bot_group_messages;
         DROP TABLE bot_group_members;
         DROP TABLE bot_groups;
         DROP TABLE bot_send_requests;
         DROP INDEX idx_active_bot_slug;
         ALTER TABLE bots DROP COLUMN slug;
         ALTER TABLE bots DROP COLUMN description;
         ALTER TABLE bots DROP COLUMN default_adapter;
         ALTER TABLE bots DROP COLUMN default_model;
         ALTER TABLE bots DROP COLUMN default_effort;
         DROP VIEW idle_worker_parents;
         DROP TRIGGER accept_worker_feedback;
         DROP TRIGGER protect_worker_fence;
         DROP TABLE worker_feedback_outbox;
         DROP TABLE worker_feedback_inbox;
         DROP TABLE worker_dispatches;
         DROP TABLE orchestration_tasks;
         DROP TABLE parent_wakeup_batches;
         DROP INDEX idx_threads_mount_id;
         ALTER TABLE threads DROP COLUMN mount_id;
         ALTER TABLE project_mounts DROP COLUMN label;
         PRAGMA user_version = 7",
    )
    .unwrap();
    drop(db);
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(storage.list_daily_api_costs(day).unwrap(), entries);
    drop(storage);
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(storage.list_daily_api_costs(day).unwrap(), entries);
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    assert!(!db.table_exists(None, "arena_sessions").unwrap());
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        19
    );
}

#[test]
fn profiles_restore_after_delete_and_cooldowns_are_node_and_slot_specific() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let n = NodeId("n".into());
    let other = NodeId("other".into());
    let custom = AdapterKind::CustomAcp {
        slot_id: "review".into(),
    };
    let mut profile = WorkerProfile {
        profile_id: ProfileId("p".into()),
        name: "review".into(),
        description: "tests".into(),
        primary_adapter: AdapterKind::Codex,
        default_node_id: Some(n.clone()),
        default_model: Some("m".into()),
        default_effort: None,
        system_prompt_prefix: Some("check".into()),
        fallback_chain: vec![ProfileFallbackStep {
            adapter: custom.clone(),
            node_id: None,
            model: None,
            effort: Some("high".into()),
        }],
        max_turn_budget_usd: Some(0.5),
        updated_at_ms: 1,
    };
    storage.upsert_worker_profile(&profile).unwrap();
    assert_eq!(
        storage
            .get_worker_profile(&profile.profile_id)
            .unwrap()
            .as_ref(),
        Some(&profile)
    );
    assert!(storage.delete_worker_profile(&profile.profile_id).unwrap());
    assert!(!storage.delete_worker_profile(&profile.profile_id).unwrap());
    assert!(
        storage
            .get_worker_profile(&profile.profile_id)
            .unwrap()
            .is_none()
    );
    assert!(storage.list_worker_profiles().unwrap().is_empty());
    profile.name = "edited".into();
    profile.updated_at_ms = 2;
    storage.upsert_worker_profile(&profile).unwrap();

    let mut record = QuotaCooldownRecord {
        node_id: n.clone(),
        adapter: custom,
        reset_at_ms: 10,
        reason: "limit".into(),
    };
    storage.upsert_quota_cooldown(&record, 1).unwrap();
    record.reset_at_ms = 20;
    storage.upsert_quota_cooldown(&record, 2).unwrap();
    storage
        .upsert_quota_cooldown(
            &QuotaCooldownRecord {
                node_id: other.clone(),
                ..record.clone()
            },
            2,
        )
        .unwrap();
    storage
        .upsert_quota_cooldown(
            &QuotaCooldownRecord {
                adapter: AdapterKind::Codex,
                reset_at_ms: 10,
                ..record.clone()
            },
            2,
        )
        .unwrap();
    drop(storage);
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(storage.list_worker_profiles().unwrap(), [profile]);
    assert_eq!(
        storage.list_active_quota_cooldowns(&n, 10).unwrap(),
        [record]
    );
    assert_eq!(storage.prune_expired_quota_cooldowns(10).unwrap(), 1);
    assert!(
        storage
            .clear_quota_cooldown(&n, "custom_acp:review")
            .unwrap()
    );
    assert!(
        !storage
            .clear_quota_cooldown(&n, "custom_acp:review")
            .unwrap()
    );
    assert_eq!(
        storage
            .list_active_quota_cooldowns(&other, 19)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(storage.prune_expired_quota_cooldowns(20).unwrap(), 1);
}

#[test]
fn worker_mailbox_recovers_and_rejects_stale_updates_without_leaking_secrets() {
    let dir = tempdir().unwrap();
    let workspace = tempdir().unwrap();
    std::fs::write(workspace.path().join(".env"), "API_KEY=private-fixture").unwrap();
    let open = || Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let storage = open();
    let id = WorkerRunId("run".into());
    let question = WorkerQuestion {
        question_id: "q".into(),
        prompt: "ask private-fixture".into(),
        created_at_ms: 3,
    };
    let mut run = WorkerRunSummary {
        run_id: id.clone(),
        parent_thread_id: Some(ThreadId("parent".into())),
        thread_id: ThreadId("child".into()),
        profile_id: Some(ProfileId("p".into())),
        node_id: NodeId("n".into()),
        adapter: AdapterKind::Codex,
        depth: 2,
        status: WorkerRunStatus::WaitingReply,
        workspace_path: Some(workspace.path().to_str().unwrap().into()),
        pending_question: Some(question.clone()),
        created_at_ms: 1,
        updated_at_ms: 3,
        report: Some(WorkerTaskReport {
            run_id: id.clone(),
            status: WorkerRunStatus::WaitingReply,
            executed_node_id: NodeId("n".into()),
            executed_adapter: AdapterKind::Codex,
            fallback_used: true,
            summary: "value private-fixture".into(),
            changed_files: vec!["private-fixture.rs".into()],
            diff_stats: None,
            error_summary: None,
            pending_question: Some(question.clone()),
            truncated: false,
            finished_at_ms: None,
        }),
    };
    storage.upsert_worker_run(&run).unwrap();
    storage.upsert_worker_run(&run).unwrap();
    drop(storage);
    let storage = open();
    let pending = storage.get_pending_worker_question(&id).unwrap().unwrap();
    assert_eq!(pending.prompt, "ask [REDACTED]");
    let saved = storage.get_worker_run(&id).unwrap().unwrap();
    assert_eq!(saved.pending_question, Some(pending));
    assert_eq!(saved.report.as_ref().unwrap().summary, "value [REDACTED]");
    assert_eq!(
        saved.report.as_ref().unwrap().changed_files,
        ["[REDACTED].rs"]
    );
    assert_eq!(storage.list_worker_runs().unwrap(), [saved]);
    let next = WorkerQuestion {
        question_id: "next".into(),
        ..question
    };
    assert!(storage.insert_worker_question(&id, &next).is_err());
    assert!(
        storage
            .reply_worker_question("q", "answer private-fixture", 5)
            .unwrap()
    );
    assert!(!storage.reply_worker_question("q", "overwrite", 6).unwrap());
    run.updated_at_ms = 9;
    assert!(matches!(
        storage.upsert_worker_run(&run),
        Err(StorageError::WorkerQuestionConflict)
    ));
    let restored = storage.get_worker_run(&id).unwrap().unwrap();
    assert_eq!(restored.updated_at_ms, 3);
    assert!(restored.pending_question.is_none());
    assert!(storage.get_pending_worker_question(&id).unwrap().is_none());
    storage.insert_worker_question(&id, &next).unwrap();
    drop(storage);
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    let (prompt,reply,report): (String,String,String) = db.query_row(
        "SELECT prompt,reply,report_json FROM worker_mailbox JOIN worker_runs USING(run_id) WHERE question_id='q'",
        [], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
    assert_eq!(prompt, "ask [REDACTED]");
    assert_eq!(reply, "answer [REDACTED]");
    assert!(!report.contains("private-fixture"));
    db.execute_batch("PRAGMA foreign_keys=ON; DELETE FROM worker_runs")
        .unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM worker_mailbox", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}
