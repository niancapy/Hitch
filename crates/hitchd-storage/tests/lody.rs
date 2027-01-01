use hitchd_protocol::*;
use hitchd_storage::{CapabilityCacheUpsertOutcome, SecretRedactor, Storage, StorageError};
use rusqlite::Connection;
use tempfile::tempdir;

#[path = "../migrations/mod.rs"]
mod migrations;

fn make_thread(id: &str) -> ThreadSummary {
    ThreadSummary {
        mount_id: None,
        permission_mode: Default::default(),
        thread_id: ThreadId(id.into()),
        origin_node_id: NodeId("node-local".into()),
        trace_id: TraceId(format!("trace-{id}")),
        thread_kind: ThreadKind::Direct,
        project_id: None,
        issue_id: None,
        bot_id: None,
        adapter: AdapterKind::Codex,
        workspace_path: None,
        last_seq: 0,
        status: ThreadStatus::Idle,
        created_at_ms: 1_000,
        updated_at_ms: 1_000,
    }
}

#[test]
fn model_change_is_atomic_and_history_is_scoped_by_adapter() {
    let dir = tempdir().unwrap();
    let db = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let thread = make_thread("switch");
    db.create_thread(&thread).unwrap();
    let mut change = ThreadSetModelParams {
        thread_id: thread.thread_id.clone(),
        adapter: AdapterKind::Claude,
        model: "chosen".into(),
        effort: Some("high".into()),
    };
    let save = |p: &ThreadSetModelParams| {
        db.append_model_change(p, &thread.origin_node_id, &TurnId("select".into()), 1001)
    };
    save(&change).unwrap();
    change.adapter = AdapterKind::Codex;
    change.model = "other".into();
    save(&change).unwrap();
    let pin = db
        .latest_model_change(&thread.thread_id, &AdapterKind::Claude)
        .unwrap()
        .unwrap();
    assert_eq!(pin.model, "chosen");
    assert_eq!(pin.effort.as_deref(), Some("high"));
    let connection = Connection::open(dir.path().join("state.sqlite")).unwrap();
    connection.execute_batch("CREATE TRIGGER fail_change BEFORE INSERT ON thread_events BEGIN SELECT RAISE(ABORT, 'full'); END;").unwrap();
    change.adapter = AdapterKind::Omp;
    assert!(save(&change).is_err());
    let stored = db.get_thread(&thread.thread_id).unwrap().unwrap();
    assert_eq!(stored.adapter, AdapterKind::Codex);
    assert_eq!(stored.last_seq, 2);
    assert!(
        db.latest_model_change(&thread.thread_id, &AdapterKind::Omp)
            .unwrap()
            .is_none()
    );
}

#[test]
fn migration_0006_upgrades_v5_idempotently_and_excludes_env_columns() {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    for sql in &migrations::MIGRATIONS[..5] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch(
        "PRAGMA user_version = 5;
         INSERT INTO threads (thread_id, origin_node_id, trace_id, thread_kind, adapter_slot, status, created_at_ms, updated_at_ms)
         VALUES ('th-legacy', 'node-1', 'tr-1', 'direct', 'codex', 'idle', 100, 100);",
    )
    .unwrap();
    drop(db);

    for _ in 0..2 {
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let thread = storage
            .get_thread(&ThreadId("th-legacy".into()))
            .unwrap()
            .expect("legacy thread preserved");
        assert_eq!(thread.created_at_ms, 100);
        assert!(storage.list_thread_queue(&thread.thread_id).unwrap().is_empty());
        assert!(storage.list_pending_continuations().unwrap().is_empty());
        assert!(storage.list_acp_capability_cache().unwrap().is_empty());
    }

    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        16
    );
    // Replaying 0006 SQL directly must be strictly idempotent.
    db.execute_batch(include_str!(
        "../migrations/0006_lody_resilience_and_queue.sql"
    ))
    .unwrap();

    // Verify acp_capability_cache stores zero env var values or env hashes.
    let cols: Vec<String> = db
        .prepare("PRAGMA table_info(acp_capability_cache)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(
        cols,
        vec![
            "adapter_slot",
            "capability_source_version",
            "models_json",
            "modes_json",
            "has_model_select",
            "authority",
            "stale_reason",
            "probed_at_ms",
        ]
    );
}

#[test]
fn thread_message_queue_preserves_order_in_place_edit_noop_timestamp_and_pop() {
    let dir = tempdir().unwrap();
    let redactor = SecretRedactor::default();
    redactor.register_secret("top-secret-token");
    let storage = Storage::open(dir.path(), redactor.clone()).unwrap();
    let tid = ThreadId("th-q".into());
    storage.create_thread(&make_thread("th-q")).unwrap();

    // Missing thread and invalid queue_id fail cleanly.
    assert!(matches!(
        storage.enqueue_thread_message(
            &QueuedMessageId::new("q-missing").unwrap(),
            &ThreadId("no-such-thread".into()),
            "hi",
            &QueuedMessageConfig::default(),
            &[],
            100,
        ),
        Err(StorageError::ThreadNotFound)
    ));
    assert!(matches!(
        storage.enqueue_thread_message(
            &QueuedMessageId("   ".into()),
            &tid,
            "hi",
            &QueuedMessageConfig::default(),
            &[],
            100,
        ),
        Err(StorageError::InvalidQueuedMessageId)
    ));

    let cfg1 = QueuedMessageConfig {
        agent_slot: Some("codex".into()),
        profile_id: Some(ProfileId("prof-a".into())),
        model: Some("gpt-5".into()),
        effort: Some("high".into()),
        permission_mode: Some("ask".into()),
    };
    let q1 = storage
        .enqueue_thread_message(
            &QueuedMessageId::new("q-1").unwrap(),
            &tid,
            "first top-secret-token",
            &cfg1,
            &["a.txt".into()],
            1_000,
        )
        .unwrap();
    assert_eq!(q1.position, 0);
    assert_eq!(q1.text, "first [REDACTED]");
    assert_eq!(q1.status, QueuedMessageStatus::Queued);

    let q2 = storage
        .enqueue_thread_message(
            &QueuedMessageId::new("q-2").unwrap(),
            &tid,
            "second",
            &QueuedMessageConfig::default(),
            &[],
            2_000,
        )
        .unwrap();
    assert_eq!(q2.position, 1);

    let q3 = storage
        .enqueue_thread_message(
            &QueuedMessageId::new("q-3").unwrap(),
            &tid,
            "third",
            &QueuedMessageConfig::default(),
            &["b.png".into()],
            3_000,
        )
        .unwrap();
    assert_eq!(q3.position, 2);

    // No-op in-place edit MUST return changed = false and preserve updated_at_ms!
    let noop = storage
        .edit_thread_queue_message(
            &tid,
            &q2.queue_id,
            "second",
            &QueuedMessageConfig::default(),
            &[],
            9_999,
        )
        .unwrap();
    assert!(!noop.changed);
    assert_eq!(noop.item, q2);
    assert_eq!(noop.item.updated_at_ms, 2_000);

    // Real in-place edit preserves queue_id and position, updates content and updated_at_ms.
    let edited_cfg = QueuedMessageConfig {
        model: Some("o3".into()),
        ..Default::default()
    };
    let edited = storage
        .edit_thread_queue_message(
            &tid,
            &q2.queue_id,
            "second revised",
            &edited_cfg,
            &["c.md".into()],
            4_500,
        )
        .unwrap();
    assert!(edited.changed);
    assert_eq!(edited.item.queue_id, q2.queue_id);
    assert_eq!(edited.item.position, 1);
    assert_eq!(edited.item.text, "second revised");
    assert_eq!(edited.item.frozen_config, edited_cfg);
    assert_eq!(edited.item.attachments, vec!["c.md"]);
    assert_eq!(edited.item.created_at_ms, 2_000);
    assert_eq!(edited.item.updated_at_ms, 4_500);

    // Remove q-1 -> returns true once, then false; remaining queue preserves order.
    assert!(
        storage
            .remove_thread_queue_message(&tid, &q1.queue_id, 5_000)
            .unwrap()
    );
    assert!(
        !storage
            .remove_thread_queue_message(&tid, &q1.queue_id, 5_100)
            .unwrap()
    );
    assert!(matches!(
        storage.edit_thread_queue_message(
            &tid,
            &q1.queue_id,
            "too late",
            &QueuedMessageConfig::default(),
            &[],
            5_200,
        ),
        Err(StorageError::QueuedMessageNotFound)
    ));

    // New enqueue strictly advances monotonic position even after removals.
    let q4 = storage
        .enqueue_thread_message(
            &QueuedMessageId::new("q-4").unwrap(),
            &tid,
            "fourth",
            &QueuedMessageConfig::default(),
            &[],
            5_500,
        )
        .unwrap();
    assert_eq!(q4.position, 3);

    let listed = storage.list_thread_queue(&tid).unwrap();
    assert_eq!(
        listed.iter().map(|m| (&m.queue_id.0[..], m.position)).collect::<Vec<_>>(),
        vec![("q-2", 1), ("q-3", 2), ("q-4", 3)]
    );

    // Pop FIFO head atomically marks Dispatched.
    let (popped1, remaining) = storage.claim_queued_message(&tid, 6_000).unwrap().unwrap();
    assert_eq!(remaining, listed[1..]);
    assert_eq!(popped1.queue_id.as_str(), "q-2");
    assert_eq!(popped1.status, QueuedMessageStatus::Dispatched);
    assert_eq!(popped1.updated_at_ms, 6_000);
    assert_eq!(popped1.frozen_config, edited_cfg);

    // Dispatched message can no longer be edited or removed.
    assert!(matches!(
        storage.edit_thread_queue_message(
            &tid,
            &q2.queue_id,
            "after pop",
            &QueuedMessageConfig::default(),
            &[],
            6_100,
        ),
        Err(StorageError::QueuedMessageNotFound)
    ));
    assert!(
        !storage
            .remove_thread_queue_message(&tid, &q2.queue_id, 6_200)
            .unwrap()
    );

    // Persistence across restart.
    drop(storage);
    let reopened = Storage::open(dir.path(), redactor).unwrap();
    let remaining = reopened.list_thread_queue(&tid).unwrap();
    assert_eq!(
        remaining.iter().map(|m| m.queue_id.as_str()).collect::<Vec<_>>(),
        vec!["q-3", "q-4"]
    );
    assert_eq!(
        reopened
            .pop_next_queued_message(&tid, 7_000)
            .unwrap()
            .unwrap()
            .queue_id
            .as_str(),
        "q-3"
    );
    assert_eq!(
        reopened
            .pop_next_queued_message(&tid, 7_100)
            .unwrap()
            .unwrap()
            .queue_id
            .as_str(),
        "q-4"
    );
    assert_eq!(reopened.pop_next_queued_message(&tid, 7_200).unwrap(), None);
}

#[test]
fn turn_continuation_enforces_at_most_once_no_chaining_and_human_priority_cancel() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let t1 = ThreadId("th-cont-1".into());
    let t2 = ThreadId("th-cont-2".into());
    storage.create_thread(&make_thread("th-cont-1")).unwrap();
    storage.create_thread(&make_thread("th-cont-2")).unwrap();

    // Missing thread rejected.
    assert!(matches!(
        storage.schedule_turn_continuation(&ThreadId("missing".into()), &TurnId("u1".into()), 100),
        Err(StorageError::ThreadNotFound)
    ));

    // First schedule creates Pending with attempt_count = 0.
    let scheduled = storage
        .schedule_turn_continuation(&t1, &TurnId("turn-1".into()), 1_000)
        .unwrap();
    assert_eq!(scheduled.status, TurnContinuationStatus::Pending);
    assert_eq!(scheduled.attempt_count, 0);
    assert_eq!(scheduled.continuation_turn_id, None);

    // Scheduling the same pending turn again is idempotent (no duplicate rows).
    let scheduled_again = storage
        .schedule_turn_continuation(&t1, &TurnId("turn-1".into()), 1_100)
        .unwrap();
    assert_eq!(scheduled_again, scheduled);
    assert_eq!(storage.list_pending_continuations().unwrap(), vec![scheduled.clone()]);

    // Mark dispatched records continuation_turn_id and increments attempt_count to 1.
    let dispatched = storage
        .mark_continuation_dispatched(
            &t1,
            &TurnId("turn-1".into()),
            &TurnId("turn-2".into()),
            2_000,
        )
        .unwrap()
        .expect("pending continuation should dispatch");
    assert_eq!(dispatched.status, TurnContinuationStatus::Dispatched);
    assert_eq!(dispatched.attempt_count, 1);
    assert_eq!(dispatched.continuation_turn_id, Some(TurnId("turn-2".into())));
    assert!(storage.list_pending_continuations().unwrap().is_empty());

    // Double dispatch is rejected.
    assert_eq!(
        storage
            .mark_continuation_dispatched(
                &t1,
                &TurnId("turn-1".into()),
                &TurnId("turn-2b".into()),
                2_100,
            )
            .unwrap(),
        None
    );

    // Attempting to reschedule the same interrupted turn (attempt_count >= 1) marks Exhausted!
    let exhausted_same = storage
        .schedule_turn_continuation(&t1, &TurnId("turn-1".into()), 2_500)
        .unwrap();
    assert_eq!(exhausted_same.status, TurnContinuationStatus::Exhausted);
    assert_eq!(exhausted_same.attempt_count, 1);
    assert!(storage.list_pending_continuations().unwrap().is_empty());

    // Attempting to schedule continuation for turn-2 (which was itself a continuation_turn_id!)
    // MUST refuse and mark Exhausted — preventing infinite crash-restart loops!
    let exhausted_chain = storage
        .schedule_turn_continuation(&t1, &TurnId("turn-2".into()), 3_000)
        .unwrap();
    assert_eq!(exhausted_chain.status, TurnContinuationStatus::Exhausted);
    assert_eq!(exhausted_chain.attempt_count, 1);
    assert_eq!(exhausted_chain.continuation_turn_id, None);
    assert!(storage.list_pending_continuations().unwrap().is_empty());

    // Human-priority cancellation on thread 2.
    let pending_t2 = storage
        .schedule_turn_continuation(&t2, &TurnId("turn-a".into()), 4_000)
        .unwrap();
    assert_eq!(pending_t2.status, TurnContinuationStatus::Pending);

    let cancelled = storage
        .cancel_pending_continuation_for_thread(&t2, Some("human_sent_message"), 4_500)
        .unwrap();
    assert_eq!(cancelled.len(), 1);
    assert_eq!(cancelled[0].status, TurnContinuationStatus::Cancelled);
    assert_eq!(
        cancelled[0].cancel_reason.as_deref(),
        Some("human_sent_message")
    );
    assert_eq!(cancelled[0].updated_at_ms, 4_500);

    // Cancelling again is a no-op; dispatching a cancelled continuation returns None.
    assert!(
        storage
            .cancel_pending_continuation_for_thread(&t2, Some("again"), 4_600)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        storage
            .mark_continuation_dispatched(
                &t2,
                &TurnId("turn-a".into()),
                &TurnId("turn-b".into()),
                4_700,
            )
            .unwrap(),
        None
    );

    // Listing by thread_id vs all threads.
    assert_eq!(storage.list_turn_continuations(Some(&t1)).unwrap().len(), 2);
    assert_eq!(storage.list_turn_continuations(Some(&t2)).unwrap().len(), 1);
    assert_eq!(storage.list_turn_continuations(None).unwrap().len(), 3);

    // SQLite CHECK constraint enforces attempt_count <= 1 even against raw SQL writes.
    drop(storage);
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    assert!(
        db.execute(
            "INSERT INTO interrupted_turn_continuations
             (thread_id, interrupted_turn_id, attempt_count, status, created_at_ms, updated_at_ms)
             VALUES ('th-cont-2', 'turn-bad', 2, 'pending', 1, 1)",
            [],
        )
        .is_err()
    );
}

#[test]
fn acp_capability_cache_blocks_same_version_degradation_and_allows_version_upgrades() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();

    let auth_v1 = CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "1.0.0".into(),
        models: vec!["gpt-5".into(), "gpt-5-mini".into()],
        modes: vec!["ask".into(), "auto".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Authoritative,
        stale_reason: None,
        probed_at_ms: 1_000,
    };
    let res1 = storage.upsert_acp_capability_cache(&auth_v1).unwrap();
    assert_eq!(
        res1,
        CapabilityCacheUpsertOutcome {
            entry: auth_v1.clone(),
            kept_authoritative: false,
        }
    );

    // Degraded probe for the SAME adapter_slot + SAME capability_source_version MUST NOT overwrite!
    let degraded_same_v1 = CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "1.0.0".into(),
        models: vec![],
        modes: vec![],
        has_model_select: false,
        authority: CapabilityAuthority::Degraded,
        stale_reason: Some("probe timed out".into()),
        probed_at_ms: 2_000,
    };
    let res2 = storage
        .upsert_acp_capability_cache(&degraded_same_v1)
        .unwrap();
    assert!(res2.kept_authoritative);
    assert_eq!(res2.entry, auth_v1);
    assert_eq!(
        storage.get_acp_capability_cache("codex").unwrap(),
        Some(auth_v1.clone())
    );

    // Authoritative probe for the same version CAN refresh.
    let auth_v1_refreshed = CachedAgentCapability {
        models: vec!["gpt-5".into(), "gpt-5-codex".into()],
        probed_at_ms: 2_500,
        ..auth_v1
    };
    let res3 = storage
        .upsert_acp_capability_cache(&auth_v1_refreshed)
        .unwrap();
    assert!(!res3.kept_authoritative);
    assert_eq!(res3.entry, auth_v1_refreshed);

    // Degraded probe for a DIFFERENT capability_source_version writes normally.
    let degraded_v2 = CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "2.0.0".into(),
        models: vec![],
        modes: vec!["ask".into()],
        has_model_select: false,
        authority: CapabilityAuthority::Degraded,
        stale_reason: Some("new binary failed handshake".into()),
        probed_at_ms: 3_000,
    };
    let res4 = storage.upsert_acp_capability_cache(&degraded_v2).unwrap();
    assert!(!res4.kept_authoritative);
    assert_eq!(res4.entry, degraded_v2);
    assert_eq!(
        storage.get_acp_capability_cache("codex").unwrap(),
        Some(degraded_v2.clone())
    );

    // Another slot starts Degraded and upgrades cleanly to Authoritative.
    let claude_degraded = CachedAgentCapability {
        adapter_slot: "claude".into(),
        capability_source_version: "0.8.0".into(),
        models: vec![],
        modes: vec![],
        has_model_select: false,
        authority: CapabilityAuthority::Degraded,
        stale_reason: Some("offline".into()),
        probed_at_ms: 3_100,
    };
    assert!(
        !storage
            .upsert_acp_capability_cache(&claude_degraded)
            .unwrap()
            .kept_authoritative
    );
    let claude_auth = CachedAgentCapability {
        models: vec!["claude-sonnet-4".into()],
        modes: vec!["ask".into(), "auto".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Authoritative,
        stale_reason: None,
        probed_at_ms: 3_200,
        ..claude_degraded
    };
    assert!(
        !storage
            .upsert_acp_capability_cache(&claude_auth)
            .unwrap()
            .kept_authoritative
    );

    // Sorted list persists across restart.
    drop(storage);
    let reopened = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(
        reopened.list_acp_capability_cache().unwrap(),
        vec![claude_auth, degraded_v2]
    );
}

#[test]
fn delete_thread_is_atomic_scoped_and_protects_system_threads() {
    let dir = tempdir().unwrap();
    let db = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let sql = Connection::open(dir.path().join("state.sqlite")).unwrap();
    for id in ["delete", "keep"] {
        db.create_thread(&make_thread(id)).unwrap();
        for stmt in [
            "INSERT INTO thread_events VALUES (?1,1,'t',NULL,'user_message','{}',1)",
            "INSERT INTO turn_checkpoints VALUES (?1,'t',0,'tree',1,NULL)",
            "INSERT INTO thread_message_queue VALUES (?1,?1,0,'hi','{}','[]','queued',1,1)",
            "INSERT INTO interrupted_turn_continuations VALUES (?1,'t',NULL,0,'pending',NULL,1,1)",
            "INSERT INTO needs_you_proposals VALUES (?1,'decision_gate','pending',NULL,?1,NULL,'{}',NULL,NULL,1,NULL)",
            "INSERT INTO run_artifacts VALUES (?1,NULL,?1,'local','file','text/plain',1,'hash','file',1)",
        ] {
            sql.execute(stmt, [id]).unwrap();
        }
    }
    let check = |id: &str, expected: i64| {
        for table in [
            "threads",
            "thread_events",
            "turn_checkpoints",
            "thread_message_queue",
            "interrupted_turn_continuations",
            "needs_you_proposals",
            "run_artifacts",
        ] {
            let query = format!("SELECT count(*) FROM {table} WHERE thread_id=?1");
            assert_eq!(
                sql.query_row(&query, [id], |r| r.get::<_, i64>(0)).unwrap(),
                expected,
                "{table}"
            );
        }
    };
    let id = ThreadId("delete".into());
    assert!(matches!(
        db.delete_thread(&id, false, None),
        Err(StorageError::PendingApproval)
    ));
    sql.execute_batch(
        "CREATE TRIGGER stop BEFORE DELETE ON threads BEGIN SELECT RAISE(ABORT,'stop'); END;",
    )
    .unwrap();
    assert!(db.delete_thread(&id, true, None).is_err());
    check("delete", 1);
    sql.execute_batch("DROP TRIGGER stop").unwrap();
    assert!(db.delete_thread(&id, true, None).unwrap());
    assert!(!db.delete_thread(&id, true, None).unwrap());
    check("delete", 0);
    check("keep", 1);
    for (id, kind) in [
        ("bot", ThreadKind::BotHome),
        ("worker", ThreadKind::WorkerRun),
        ("parent", ThreadKind::Direct),
        ("home", ThreadKind::Direct),
    ] {
        let thread = ThreadSummary {
            thread_kind: kind,
            ..make_thread(id)
        };
        db.create_thread(&thread).unwrap();
    }
    sql.execute_batch("INSERT INTO worker_runs (run_id,parent_thread_id,thread_id,node_id,adapter_json,depth,status,created_at_ms,updated_at_ms) VALUES ('run','parent','keep','node','{}',1,'running',1,1);
        INSERT INTO bots (bot_id,name,host_node_id,visible_nodes,default_profile,home_thread_id,last_hlc_key) VALUES ('b','bot','node','[]','p','home','1');").unwrap();
    for id in ["bot", "worker", "parent", "keep", "home"] {
        let id = ThreadId(id.into());
        assert!(matches!(
            db.delete_thread(&id, true, None),
            Err(StorageError::ProtectedThread)
        ));
        assert!(db.get_thread(&id).unwrap().is_some());
    }
}
