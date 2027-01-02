use super::*;
use hitchd_protocol::{
    AdapterKind, BotId, IssueId, ItemId, MountId, NodeId, ProjectId, PtySessionId, ThreadEventKind,
    ThreadKind, ThreadStatus, ThreadSummary, TraceId, TurnCheckpoint, TurnId, UiSurfacePreferences,
    WorkerSurfaceMode,
};
use serde_json::json;
use tempfile::tempdir;

fn thread(id: &str) -> ThreadSummary {
    ThreadSummary {
        mount_id: None,
        permission_mode: Default::default(),
        thread_id: ThreadId(id.into()),
        origin_node_id: NodeId("local".into()),
        trace_id: TraceId("trace".into()),
        thread_kind: ThreadKind::WorkerRun,
        project_id: Some(ProjectId("project".into())),
        issue_id: Some(IssueId("issue".into())),
        bot_id: Some(BotId("bot".into())),
        adapter: AdapterKind::CustomAcp {
            slot_id: "dev".into(),
        },
        workspace_path: Some("workspace".into()),
        last_seq: 0,
        status: ThreadStatus::Idle,
        created_at_ms: 123,
        updated_at_ms: 123,
    }
}

#[test]
fn dogfood_thread_mode_roundtrip_and_legacy_default() {
    let dir = tempdir().unwrap();
    let mut legacy = json!(thread("legacy"));
    legacy.as_object_mut().unwrap().remove("permission_mode");
    let old: ThreadSummary = serde_json::from_value(legacy).unwrap();
    assert_eq!(json!(old)["permission_mode"], "ask");
    let mut fresh = json!(thread("fresh"));
    fresh["permission_mode"] = json!("full_access");
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    storage
        .create_thread(&serde_json::from_value(fresh).unwrap())
        .unwrap();
    drop(storage);
    let reopened = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(
        json!(reopened.list_threads().unwrap())[0]["permission_mode"],
        "full_access"
    );
}

#[test]
fn migration_and_thread_roundtrip() {
    let dir = tempdir().unwrap();
    let open = || Storage::open(dir.path().join("data"), SecretRedactor::default());
    let storage = open().unwrap();
    assert!(
        storage
            .db()
            .unwrap()
            .pragma_query_value(None, "foreign_keys", |row| row.get::<_, bool>(0))
            .unwrap()
    );
    let mut first = thread("a");
    let mut other = thread("b");
    other.adapter = AdapterKind::BuiltinPi;
    other.bot_id = None;
    assert_eq!(storage.get_thread(&first.thread_id).unwrap(), None);
    storage.create_thread(&first).unwrap();
    storage.create_thread(&other).unwrap();
    assert!(storage.create_thread(&first).is_err());
    storage
        .update_thread_status(&first.thread_id, ThreadStatus::AwaitingPermission, 456)
        .unwrap();
    first.status = ThreadStatus::AwaitingPermission;
    first.updated_at_ms = 456;
    drop(storage);

    let reopened = open().unwrap();
    assert_eq!(
        reopened.get_thread(&first.thread_id).unwrap(),
        Some(first.clone())
    );
    assert_eq!(reopened.list_threads().unwrap(), [first, other]);
    let conn = reopened.connection.lock().unwrap();
    for (pragma, expected) in [
        ("user_version", 19),
        ("synchronous", 1),
        ("foreign_keys", 1),
        ("busy_timeout", 5000),
    ] {
        assert_eq!(
            conn.pragma_query_value(None, pragma, |row| row.get::<_, i64>(0))
                .unwrap(),
            expected
        );
    }
    assert_eq!(
        conn.query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    assert_eq!(
        conn.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        50
    );
    assert_eq!(conn.query_row("SELECT count(*) FROM sqlite_master WHERE type='index' AND name IN ('idx_oplog_hlc', 'idx_ssh_canonical_dedup')", [], |row| row.get::<_,i64>(0)).unwrap(), 2);
    conn.execute_batch("PRAGMA user_version=20").unwrap();
    drop(conn);
    drop(reopened);
    assert!(matches!(open(), Err(StorageError::UnsupportedVersion(20))));
}

#[test]
fn v14_orchestration_migration_is_atomic_and_reopens_without_gateway() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("state.sqlite");
    let db = Connection::open(&file).unwrap();
    for sql in &migrations::MIGRATIONS[..13] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch("PRAGMA user_version=13; CREATE TABLE worker_feedback_inbox(bad INTEGER);")
        .unwrap();
    drop(db);
    let open = || Storage::open(dir.path(), SecretRedactor::default());
    assert!(matches!(open(), Err(StorageError::Sql(_))));
    let db = Connection::open(&file).unwrap();
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        13
    );
    assert!(
        !db.prepare("SELECT 1 FROM sqlite_master WHERE name='orchestration_tasks'")
            .unwrap()
            .exists([])
            .unwrap()
    );
    db.execute_batch("DROP TABLE worker_feedback_inbox")
        .unwrap();
    drop(db);
    for _ in 0..2 {
        let storage = open().unwrap();
        let db = storage.db().unwrap();
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            19
        );
        for (kind, names) in [
            (
                "table",
                &[
                    "orchestration_tasks",
                    "worker_dispatches",
                    "worker_feedback_inbox",
                    "worker_feedback_outbox",
                    "parent_wakeup_batches",
                    "worker_gates",
                    "worker_deliveries",
                    "worker_scopes",
                ][..],
            ),
            (
                "trigger",
                &[
                    "accept_worker_feedback",
                    "protect_worker_fence",
                    "revoke_worker_pair",
                    "revoke_worker_mount",
                    "report_unverified_exit",
                ],
            ),
            ("view", &["idle_worker_parents"]),
        ] {
            for name in names {
                assert!(
                    db.prepare("SELECT 1 FROM sqlite_master WHERE type=?1 AND name=?2")
                        .unwrap()
                        .exists([kind, *name])
                        .unwrap(),
                    "missing {kind} {name}"
                );
            }
        }
    }
}

#[test]
fn v12_workspace_upgrade_preserves_legacy_rows_and_mount_filter_across_reopen() {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    for sql in &migrations::MIGRATIONS[..12] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch(
        "PRAGMA user_version = 12;
         INSERT INTO projects(project_id,name,board_cfg_json,last_hlc_key) VALUES ('p','App','{}','1');
         INSERT INTO project_mounts(mount_id,project_id,node_id,role,local_path,strategy_kind,strategy_json,last_hlc_key)
         VALUES ('m','p','local','primary-dev','workspace','git_worktree','{}','2');
         INSERT INTO threads(thread_id,origin_node_id,trace_id,thread_kind,project_id,adapter_slot,workspace_path,status,created_at_ms,updated_at_ms)
         VALUES ('old','local','trace','direct','p','codex','workspace','idle',0,0);",
    ).unwrap();
    drop(db);

    let id = MountId("m".into());
    let mut new = thread("new");
    new.project_id = Some(ProjectId("p".into()));
    new.mount_id = Some(id.clone());
    {
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let mut mount = storage.get_mount(&id).unwrap().unwrap();
        assert_eq!(mount.label, None);
        mount.label = Some("  App  ".into());
        storage.upsert_mount(&mount).unwrap();
        storage.create_thread(&new).unwrap();
    }
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let old = storage
        .get_thread(&ThreadId("old".into()))
        .unwrap()
        .unwrap();
    assert_eq!(old.mount_id, None);
    assert_eq!(storage.get_thread(&new.thread_id).unwrap().unwrap(), new);
    assert_eq!(storage.list_threads().unwrap(), [new.clone(), old]);
    assert_eq!(storage.list_threads_by_mount(Some(&id)).unwrap(), [new]);
    let mut mount = storage.get_mount(&id).unwrap().unwrap();
    assert_eq!(mount.label.as_deref(), Some("App"));
    assert_eq!(storage.list_mounts(None).unwrap(), [mount.clone()]);
    mount.label = None;
    storage.upsert_mount(&mount).unwrap();
    assert_eq!(
        storage.get_mount(&id).unwrap().unwrap().label.as_deref(),
        Some("App")
    );
    assert!(storage.delete_mount(&id).unwrap());
    storage.upsert_mount(&mount).unwrap();
    assert_eq!(storage.get_mount(&id).unwrap().unwrap().label, None);
    mount.label = Some("App".into());
    storage.upsert_mount(&mount).unwrap();
    mount.label = Some(" \t ".into());
    storage.upsert_mount(&mount).unwrap();
    assert_eq!(storage.get_mount(&id).unwrap().unwrap().label, None);
    let db = storage.db().unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        19
    );
    assert!(
        db.prepare("SELECT 1 FROM pragma_index_list('threads') WHERE name='idx_threads_mount_id'")
            .unwrap()
            .exists([])
            .unwrap()
    );
}

#[test]
fn v1_migration_preserves_tables_and_data_across_reopen() {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    db.execute_batch(include_str!("../migrations/0001_initial.sql"))
        .unwrap();
    db.execute_batch(
        "PRAGMA user_version = 1;
        INSERT INTO threads (thread_id, origin_node_id, trace_id, thread_kind, adapter_slot, status, created_at_ms, updated_at_ms)
        VALUES ('legacy', 'local', 'trace', 'direct', 'codex', 'idle', 0, 0);
        INSERT INTO projects (project_id, name, board_cfg_json, last_hlc_key)
        VALUES ('p', 'legacy', '{}', 'clock-1')",
    )
    .unwrap();
    let old_tables = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table'")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(old_tables.len(), 16);
    drop(db);

    for _ in 0..2 {
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let db = storage.db().unwrap();
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            19
        );
        let mode: String = db
            .query_row(
                "SELECT permission_mode FROM threads WHERE thread_id = 'legacy'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(mode, "ask");
        for sql in &old_tables {
            if sql.contains("CREATE TABLE turn_checkpoints ") {
                let updated: String = db
                    .query_row(
                        "SELECT sql FROM sqlite_master WHERE name = 'turn_checkpoints'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert!(updated.contains(", workspace_dirs_json TEXT"));
                assert_eq!(updated.replace(", workspace_dirs_json TEXT", ""), *sql);
                continue;
            }
            if sql.starts_with("CREATE TABLE board_") {
                let table = sql.split_whitespace().nth(2).unwrap();
                assert!(!db.table_exists(None, table).unwrap());
                continue;
            }
            if sql.contains("CREATE TABLE project_mounts ") {
                let updated: String = db
                    .query_row(
                        "SELECT sql FROM sqlite_master WHERE name = 'project_mounts'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert!(updated.contains(", label TEXT"));
                assert_eq!(updated.replace(", label TEXT", ""), *sql);
                continue;
            }
            if sql.contains("CREATE TABLE threads ") {
                let updated: String = db
                    .query_row(
                        "SELECT sql FROM sqlite_master WHERE name = 'threads'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                let updated = updated
                    .replace("\"threads\"", "threads")
                    .replace("\r\n", "\n");
                let original = sql.replace("\r\n", "\n");
                assert_eq!(
                    updated.split_once(",\n    permission_mode").unwrap().0,
                    original.strip_suffix("\n)").unwrap()
                );
                assert!(updated.contains("permission_mode TEXT NOT NULL DEFAULT 'ask'"));
                continue;
            }
            if sql.contains("CREATE TABLE daily_api_cost_ledger") {
                let column: String = db.query_row("SELECT type FROM pragma_table_info('daily_api_cost_ledger') WHERE name='cost_micros'", [], |r| r.get(0)).unwrap();
                assert_eq!(column, "INTEGER");
                continue;
            }
            if sql.contains("CREATE TABLE bots") {
                let added: i64 = db
                    .query_row(
                        "SELECT count(*) FROM pragma_table_info('bots') WHERE name IN ('sleep_status','last_active_at_ms','primary_project_id','bot_kind')",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(added, 4);
                continue;
            }
            assert!(
                db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE sql = ?1)",
                    [sql],
                    |r| r.get::<_, bool>(0)
                )
                .unwrap()
            );
        }
        assert_eq!(
            db.query_row(
                "SELECT name FROM projects WHERE project_id = 'p'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "legacy"
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM sqlite_master WHERE name IN
            ('pty_sessions','idx_pty_project','workbench_preferences')",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            3
        );
    }
}

#[test]
fn workbench_preferences_upsert_survives_reopen() {
    let dir = tempdir().unwrap();
    let open = || Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let storage = open();
    let mut prefs = storage.get_workbench_preferences().unwrap();
    assert_eq!(prefs, UiSurfacePreferences::default());
    assert_eq!(prefs.default_worker_surface, WorkerSurfaceMode::Chat);
    storage.put_workbench_preferences(&prefs, "a", 1).unwrap();
    prefs.default_worker_surface = WorkerSurfaceMode::Terminal;
    prefs.auto_open_project_shell = true;
    prefs.terminal_font_size = 17;
    storage.put_workbench_preferences(&prefs, "b", 2).unwrap();
    let invalid = UiSurfacePreferences {
        terminal_line_height: f32::NAN,
        ..prefs.clone()
    };
    assert!(matches!(
        storage.put_workbench_preferences(&invalid, "c", 3),
        Err(StorageError::InvalidLineHeight)
    ));
    drop(storage);
    let reopened = open();
    assert_eq!(reopened.get_workbench_preferences().unwrap(), prefs);
    assert_eq!(reopened.db().unwrap().query_row(
        "SELECT last_hlc_key, updated_at_ms FROM workbench_preferences WHERE pref_key='ui_surface_defaults'",
        [], |r| Ok((r.get::<_, String>(0)?,r.get::<_, i64>(1)?))).unwrap(), ("b".into(), 2));
}

#[test]
fn pty_metadata_round_trips_filters_exits_and_deletes() {
    let dir = tempdir().unwrap();
    let redactor = SecretRedactor::default();
    redactor.register_secret("fixture-token");
    let storage = Storage::open(dir.path(), redactor).unwrap();
    let mut shell = PtySessionRecord {
        pty_id: PtySessionId("s".into()),
        origin_node_id: NodeId("n".into()),
        session_kind: PtySessionType::PlainShell,
        project_id: None,
        mount_id: None,
        issue_id: None,
        title: "Shell".into(),
        cwd: "/work".into(),
        command_line: "sh".into(),
        cols: 120,
        rows: 32,
        status: PtySessionStatus::Running,
        transcript_path: None,
        created_at_ms: 10,
    };
    let mut worker = PtySessionRecord {
        pty_id: PtySessionId("w".into()),
        session_kind: PtySessionType::AgentTuiWorker(AdapterKind::Codex),
        project_id: Some(ProjectId("p".into())),
        mount_id: Some(MountId("m".into())),
        issue_id: Some(IssueId("i".into())),
        title: "Worker".into(),
        command_line: "codex".into(),
        created_at_ms: 11,
        ..shell.clone()
    };
    assert_eq!(storage.get_pty_session(&shell.pty_id).unwrap(), None);
    storage.upsert_pty_session(&shell).unwrap();
    storage.upsert_pty_session(&worker).unwrap();
    worker.cols = 80;
    storage.upsert_pty_session(&worker).unwrap();
    assert_eq!(
        storage.list_pty_sessions(None, false).unwrap(),
        [worker.clone(), shell.clone()]
    );
    storage
        .mark_pty_session_exited(&worker.pty_id, Some(7), 20)
        .unwrap();
    worker.status = PtySessionStatus::Exited {
        exit_code: Some(7),
        ended_at_ms: 20,
    };
    let project = worker.project_id.as_ref();
    assert_eq!(
        storage.list_pty_sessions(project, false).unwrap(),
        [worker.clone()]
    );
    assert!(storage.list_pty_sessions(project, true).unwrap().is_empty());
    assert_eq!(
        storage.list_pty_sessions(None, true).unwrap(),
        [shell.clone()]
    );
    storage
        .mark_pty_session_exited(&shell.pty_id, None, 21)
        .unwrap();
    shell.status = PtySessionStatus::Exited {
        exit_code: None,
        ended_at_ms: 21,
    };
    assert_eq!(
        storage.get_pty_session(&shell.pty_id).unwrap(),
        Some(shell.clone())
    );
    shell.command_line = "sh fixture-token".into();
    storage.upsert_pty_session(&shell).unwrap();
    let saved = storage.get_pty_session(&shell.pty_id).unwrap().unwrap();
    assert!(!saved.command_line.contains("fixture-token"));
    assert_eq!(saved.status, shell.status);
    storage.delete_pty_session(&shell.pty_id).unwrap();
    assert_eq!(storage.get_pty_session(&shell.pty_id).unwrap(), None);
    assert!(matches!(
        storage.mark_pty_session_exited(&shell.pty_id, None, 22),
        Err(StorageError::PtySessionNotFound)
    ));
    assert_eq!(storage.list_pty_sessions(None, false).unwrap(), [worker]);
    assert_eq!(
        storage
            .db()
            .unwrap()
            .query_row("SELECT count(*) FROM thread_events", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn handoff_masks_absolute_paths_inside_markdown() {
    let input = r"`/outside/private` [C:\outside\private] [/other/[id]/file] `src/lib.rs`";
    assert_eq!(
        SecretRedactor::default().redact_handoff(input),
        "`[PATH]` [[PATH]] [[PATH]] `src/lib.rs`"
    );
}

#[test]
fn diagnostic_masks_inline_credentials() {
    let redactor = SecretRedactor::default();
    for field in [
        "relay_key=fixture",
        "relay-key: fixture",
        r#"RELAY_KEY="quoted fixture""#,
        "relayKey=fixture",
        "routing_token=fixture",
        "routingToken=fixture",
        "accessToken=fixture",
        "clientSecret=fixture",
        "relay key: fixture",
        "routing token: fixture",
        "sk-abc",
    ] {
        assert_eq!(
            redactor.redact_diagnostic(&format!("invalid {field} here")),
            "invalid [REDACTED] here",
            "{field}"
        );
    }
}

#[test]
fn diagnostic_preserves_words_containing_sk() {
    let message = "task-123 disk-full ask-mode";
    assert_eq!(SecretRedactor::default().redact_diagnostic(message), message);
}

#[test]
fn raw_sql_and_replay_only_see_redacted_output() {
    let dir = tempdir().unwrap();
    let redactor = SecretRedactor::default();
    let storage = Storage::open(dir.path(), redactor.clone()).unwrap();
    let summary = thread("redaction");
    storage.create_thread(&summary).unwrap();
    let id = &summary.thread_id;
    fs::write(dir.path().join(".env"), "export SECRET_TOKEN='SUPER_SECRET_TOKEN_XYZ_987654321' # test\nSHORT=1234567\nPASSWORD=changeme").unwrap();
    fs::write(dir.path().join(".env.local"), "KEY=\"letters=and spaces\"").unwrap();
    fs::write(
        dir.path().join(".env.test"),
        "VALUE=AZbcDeFgH1234xyz # comment",
    )
    .unwrap();
    for suffix in ["example", "sample", "template"] {
        fs::write(
            dir.path().join(format!(".env.{suffix}")),
            format!("SECRET_TOKEN=public-{suffix}"),
        )
        .unwrap();
    }
    redactor.load_workspace_env_files(dir.path()).unwrap();
    redactor.register_secret("registered-later");
    assert!(matches!(
        storage.append_thread_event(
            id,
            &TurnId("turn".into()),
            Some(&ItemId("registered-later".into())),
            ThreadEventKind::ToolResult,
            &json!(null),
            986,
        ),
        Err(StorageError::SensitiveIdentifier)
    ));
    let payload = json!({
        "output": ["SUPER_SECRET_TOKEN_XYZ_987654321", {"text":"sk-proj-0123456789abcdefghijklmnop ghp_0123456789abcdefghijklmnopqrstuvwxyz"}],
        "pem":"-----BEGIN RSA PRIVATE KEY-----\nprivate fixture\n-----END RSA PRIVATE KEY-----",
        "more":"letters=and spaces AZbcDeFgH1234xyz registered-later",
        "safe":["1234567 changeme public-example public-sample public-template", true, 42, null]
    });
    let expected = json!({
        "output":["[REDACTED]", {"text":"[REDACTED] [REDACTED]"}],
        "pem":"[REDACTED]",
        "more":"[REDACTED] [REDACTED] [REDACTED]",
        "safe":["1234567 changeme public-example public-sample public-template", true, 42, null]
    });
    let item = ItemId("item".into());
    let event = storage
        .append_thread_event(
            id,
            &TurnId("turn".into()),
            Some(&item),
            ThreadEventKind::ToolResult,
            &payload,
            987,
        )
        .unwrap();
    assert_eq!(event.payload, expected);
    assert_eq!(event.seq, 1);
    assert_eq!(event.item_id, Some(item));
    assert_eq!(storage.query_events_after(id, 0, None).unwrap(), [event]);
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    let raw: String = db
        .query_row("SELECT payload_json FROM thread_events", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&raw).unwrap(),
        expected
    );
    for secret in [
        "SUPER_SECRET_TOKEN",
        "sk-proj-",
        "ghp_",
        "PRIVATE KEY",
        "private fixture",
        "registered-later",
    ] {
        assert!(!raw.contains(secret));
    }
}

#[test]
fn bound_workspace_redacts_nested_events_before_sql_even_after_reopen() {
    let dir = tempdir().unwrap();
    let workspace = dir.path().join("project");
    fs::create_dir(&workspace).unwrap();
    fs::write(
        workspace.join(".env"),
        "CUSTOM_TOKEN=local-only-token\nPIN=12345678",
    )
    .unwrap();
    fs::write(workspace.join(".env.local"), "ID=1234567890").unwrap();
    let mut summary = thread("bound");
    summary.workspace_path = Some(workspace.to_str().unwrap().into());
    let open = || Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let storage = open();
    storage.create_thread(&summary).unwrap();
    assert_eq!(
        storage.redactor.redact_str("local-only-token"),
        "[REDACTED]"
    );
    let payload = json!({"nested":[
        {"text":"local-only-token 12345678 1234567890"}, 12345678, 1234567890, 87654321
    ]});
    let append = |storage: &Storage| {
        storage.append_thread_event(
            &summary.thread_id,
            &TurnId("turn".into()),
            None,
            ThreadEventKind::ToolResult,
            &payload,
            125,
        )
    };
    let check = |storage: &Storage| {
        let event = append(storage).unwrap();
        let raw: String = Connection::open(dir.path().join("state.sqlite"))
            .unwrap()
            .query_row(
                "SELECT payload_json FROM thread_events WHERE seq = ?1",
                [event.seq],
                |row| row.get(0),
            )
            .unwrap();
        let expected = json!({"nested":[
            {"text":"[REDACTED] [REDACTED] [REDACTED]"}, "[REDACTED]", "[REDACTED]", 87654321
        ]});
        assert_eq!(event.payload, expected);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&raw).unwrap(),
            expected
        );
        for secret in ["local-only-token", "12345678", "1234567890"] {
            assert!(!raw.contains(secret));
        }
    };
    check(&storage);
    // A changed file must fail closed immediately and on reopen without consuming a sequence.
    fs::write(workspace.join(".env-test"), [0xff]).unwrap();
    assert!(
        matches!(append(&storage), Err(StorageError::Io(e)) if e.kind() == io::ErrorKind::InvalidData)
    );
    assert_eq!(
        storage
            .get_thread(&summary.thread_id)
            .unwrap()
            .unwrap()
            .last_seq,
        1
    );
    drop(storage);
    let reopened = open();
    assert!(
        matches!(append(&reopened), Err(StorageError::Io(e)) if e.kind() == io::ErrorKind::InvalidData)
    );
    assert_eq!(
        reopened
            .get_thread(&summary.thread_id)
            .unwrap()
            .unwrap()
            .last_seq,
        1
    );
    fs::remove_file(workspace.join(".env-test")).unwrap();
    check(&reopened);
}

#[test]
fn workspace_secrets_refresh_on_creation_and_rotation() {
    let dir = tempdir().unwrap();
    let redactor = SecretRedactor::default();
    redactor.register_secret("42");
    let storage = Storage::open(dir.path(), redactor).unwrap();
    let mut summary = thread("dynamic");
    summary.workspace_path = Some(dir.path().to_str().unwrap().into());
    storage.create_thread(&summary).unwrap();
    let env = dir.path().join(".env.local");
    for (seq, token) in [(1, "first-token"), (2, "other-token")] {
        fs::write(&env, format!("TOKEN={token}")).unwrap();
        File::options()
            .write(true)
            .open(&env)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(seq * 60))
            .unwrap();
        storage
            .append_thread_event(
                &summary.thread_id,
                &TurnId("turn".into()),
                None,
                ThreadEventKind::ToolResult,
                &json!([token, "first-token", 42]),
                seq as i64,
            )
            .unwrap();
    }
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    let count: i64 = db
        .query_row(
            "SELECT count(*) FROM thread_events WHERE payload_json = ?1",
            [r#"["[REDACTED]","[REDACTED]","[REDACTED]"]"#],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 2);
}

#[test]
fn rotation_with_identical_length_and_mtime_masks_both_tokens_in_sqlite() {
    let dir = tempdir().unwrap();
    let env = dir.path().join(".env");
    fs::write(&env, "TOKEN=first-token").unwrap();
    let modified = env.metadata().unwrap().modified().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let mut summary = thread("rotation");
    summary.workspace_path = Some(dir.path().to_str().unwrap().into());
    storage.create_thread(&summary).unwrap();
    fs::write(&env, "TOKEN=other-token").unwrap();
    File::options()
        .write(true)
        .open(&env)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(env.metadata().unwrap().modified().unwrap(), modified);
    storage
        .append_thread_event(
            &summary.thread_id,
            &TurnId("turn".into()),
            None,
            ThreadEventKind::ToolResult,
            &json!(["first-token", "other-token"]),
            1,
        )
        .unwrap();
    let raw: String = storage
        .db()
        .unwrap()
        .query_row("SELECT payload_json FROM thread_events", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(raw, r#"["[REDACTED]","[REDACTED]"]"#);
}

#[test]
fn pin_segments_mask_secrets_without_rejecting_counter_ids() {
    let dir = tempdir().unwrap();
    fs::write(
        dir.path().join(".env"),
        "PING_INTERVAL=1\nAPI_PIN=246810\nSPIN_LOCK=spin\nMAPPING=maps\nMONKEY=apes\nBYPASS=path\nAUTH_ENABLED=0\nPIN=123\nUSER-PIN=4567\nPASSWORD=word",
    ).unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let mut summary = thread("counter");
    summary.workspace_path = Some(dir.path().to_str().unwrap().into());
    storage.create_thread(&summary).unwrap();
    storage
        .append_thread_event(
            &summary.thread_id,
            &TurnId("turn-1".into()),
            None,
            ThreadEventKind::ToolResult,
            &json!([
                "PING_INTERVAL=1",
                246810,
                "246810",
                "spin maps apes path",
                0,
                123,
                4567,
                "word"
            ]),
            1,
        )
        .unwrap();
    let raw: String = storage
        .db()
        .unwrap()
        .query_row("SELECT payload_json FROM thread_events", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        raw,
        r#"["PING_INTERVAL=1","[REDACTED]","[REDACTED]","spin maps apes path",0,123,"[REDACTED]","[REDACTED]"]"#
    );
}

#[test]
fn sensitive_short_pins_are_masked_in_sqlite() {
    let dir = tempdir().unwrap();
    fs::write(
        dir.path().join(".env"),
        "API_PIN=123456\nPASSWD=9876\nKEY=abcd\nOTHER=4321\nTOKEN=changeme",
    )
    .unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let mut summary = thread("pins");
    summary.workspace_path = Some(dir.path().to_str().unwrap().into());
    storage.create_thread(&summary).unwrap();
    storage
        .append_thread_event(
            &summary.thread_id,
            &TurnId("turn".into()),
            None,
            ThreadEventKind::ToolResult,
            &json!([123456, "pin=9876", "abcd", 4321, "changeme"]),
            1,
        )
        .unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    let raw: String = db
        .query_row("SELECT payload_json FROM thread_events", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        raw,
        r#"["[REDACTED]","pin=[REDACTED]","[REDACTED]",4321,"changeme"]"#
    );
}

#[test]
fn registered_numeric_secret_masks_only_matching_numbers() {
    let redactor = SecretRedactor::default();
    redactor.register_secret("87654321");
    assert_eq!(
        redactor.redact_json(&json!(["id=87654321", 87654321, 876543210])),
        json!(["id=[REDACTED]", "[REDACTED]", 876543210])
    );
}

#[test]
fn env_comments_and_json_keys() {
    let dir = tempdir().unwrap();
    fs::write(
        dir.path().join(".env"),
        "export TOKEN='complex # token' # don't publish\nOTHER=qaZYmVebHnPxDoRw\t# fixture\nHOST=localhost\n",
    ).unwrap();
    let redactor = SecretRedactor::default();
    redactor.load_workspace_env_files(dir.path()).unwrap();
    assert_eq!(
        redactor.redact_json(
            &json!({"complex # token": "qaZYmVebHnPxDoRw", "localhost": "task-completed"})
        ),
        json!({"[REDACTED]": "[REDACTED]", "localhost": "task-completed"})
    );
}

#[test]
fn common_credentials_and_overlapping_literals() {
    let redactor = SecretRedactor::default();
    for prefix in [
        "sk-",
        "sk-ant-",
        "AIza",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "xoxb-",
        "xoxa-",
        "xoxp-",
        "xoxr-",
        "xoxs-",
        "Bearer ",
    ] {
        let token = format!("{prefix}0123456789abcdefghijklmnopqrstuvwxyz");
        assert_eq!(redactor.redact_str(&token), "[REDACTED]");
    }
    assert_eq!(redactor.redact_str("AKIA1234567890123456"), "[REDACTED]");
    redactor.register_secret("abcdefgh");
    redactor.register_secret("efghijkl");
    assert_eq!(redactor.redact_str("a:abcdefghijkl!"), "a:[REDACTED]!");
}

#[test]
fn streaming_literals_mask_immediately_and_preserve_utf8() {
    let redactor = SecretRedactor::default();
    let mut stream = StreamingRedactor::default();
    let live = redactor.clone();
    live.register_secret("密钥🔐token");
    for chunks in [
        vec!["密钥", "🔐token"],
        vec!["密", "钥🔐", "token"],
        vec!["密", "钥", "🔐", "t", "o", "k", "e", "n"],
    ] {
        assert_eq!(stream.push("普通文本🚀", &redactor), "普通文本🚀");
        let (last, rest) = chunks.split_last().unwrap();
        for part in rest {
            assert!(stream.push(part, &redactor).is_empty());
        }
        assert_eq!(stream.push(last, &redactor), "[REDACTED]");
        assert_eq!(stream.push("完整。密钥", &redactor), "完整。");
        assert_eq!(stream.push("不是密钥！ghp", &redactor), "密钥不是密钥！");
        assert_eq!(stream.flush(&redactor), "ghp");
        assert!(stream.flush(&redactor).is_empty());
    }
}

#[test]
fn streaming_overlapping_secrets_share_one_mask() {
    let redactor = SecretRedactor::default();
    redactor.register_secret("abc密钥");
    redactor.register_secret("密钥🔐end");
    let mut stream = StreamingRedactor::default();
    assert_eq!(stream.push("开始abc密钥", &redactor), "开始[REDACTED]");
    assert!(stream.push("🔐", &redactor).is_empty());
    assert_eq!(stream.push("end。", &redactor), "。");
    assert!(stream.flush(&redactor).is_empty());
}

#[test]
fn adjacent_and_overlapping_credentials_share_one_mask() {
    let redactor = SecretRedactor::default();
    redactor.register_secret("abcab");
    redactor.register_secret("密钥");
    for input in [
        "ghp_12345678xoxb-12345678!",
        "AKIA1234567890ABCDEFAKIA1234567890ABCDEF!",
        "AKIA12345678AKIA1234567890ABCDEF!",
        "Bearer ab.Bearer 12345678!",
        "abcabcab密钥!",
    ] {
        assert_eq!(redactor.redact_str(input), "[REDACTED]!");
        for (at, _) in input.char_indices().skip(1) {
            let mut stream = StreamingRedactor::default();
            let mut text = stream.push(&input[..at], &redactor);
            text.push_str(&stream.push(&input[at..], &redactor));
            text.push_str(&stream.flush(&redactor));
            assert_eq!(text, "[REDACTED]!", "split at {at}");
        }
    }
}

#[test]
fn streaming_preserves_left_word_boundary() {
    let redactor = SecretRedactor::default();
    let mut stream = StreamingRedactor::default();
    for (prefix, token, expected) in [
        ("ta", "sk-", "task-12345678!"),
        (" ", "sk-", " [REDACTED]!"),
        ("字", "Bearer ", "字Bearer 12345678!"),
        ("🚀", "Bearer ", "🚀[REDACTED]!"),
    ] {
        let mut text = stream.push(prefix, &redactor);
        text.push_str(&stream.push(token, &redactor));
        text.push_str(&stream.push("12345678!", &redactor));
        text.push_str(&stream.flush(&redactor));
        assert_eq!(text, expected);
    }
    assert_eq!(stream.push("ta", &redactor), "ta");
    assert!(stream.flush(&redactor).is_empty());
    assert_eq!(stream.push("sk-12345678!", &redactor), "[REDACTED]!");
}

#[test]
fn streaming_credentials_mask_every_split_and_continuation() {
    let redactor = SecretRedactor::default();
    for token in [
        "sk-12345678abcdefgh-XYZ",
        "ghp_123456789012",
        "gho_12345678",
        "ghu_12345678",
        "ghs_12345678",
        "github_pat_12345678_abc",
        "AIza1234567890abcdefXYZ",
        "AKIA1234567890ABCDEF",
        "xoxb-12345678-90",
        "bEaReR \tAbcdefgh.1+/==",
        "-----BEGIN RSA PRIVATE KEY-----\n内容🔑\n-----END RSA PRIVATE KEY-----",
    ] {
        let mut stream = StreamingRedactor::default();
        for (at, _) in token.char_indices().skip(1) {
            let mut text = stream.push(&token[..at], &redactor);
            text.push_str(&stream.push(&token[at..], &redactor));
            assert_eq!(text, "[REDACTED]");
            assert_eq!(stream.push("。", &redactor), "。");
            assert!(stream.flush(&redactor).is_empty());
        }
        let mut text = String::new();
        for ch in token.chars() {
            text.push_str(&stream.push(&ch.to_string(), &redactor));
        }
        assert_eq!(text, "[REDACTED]");
        assert!(stream.flush(&redactor).is_empty());
    }
}

#[test]
fn thread_ids_partition_sequence_keys() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let a = thread("a");
    let b = thread("b");
    storage.create_thread(&a).unwrap();
    storage.create_thread(&b).unwrap();
    let append = |id: &ThreadId, timestamp| {
        storage.append_thread_event(
            id,
            &TurnId("turn".into()),
            None,
            ThreadEventKind::AssistantDelta,
            &json!("hello"),
            timestamp,
        )
    };
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                for _ in 0..10 {
                    append(&a.thread_id, 500).unwrap();
                }
            });
        }
    });
    assert_eq!(append(&b.thread_id, 500).unwrap().seq, 1);
    let id = &a.thread_id;
    let seqs = |after, limit| {
        storage
            .query_events_after(id, after, limit)
            .unwrap()
            .into_iter()
            .map(|e| e.seq)
            .collect::<Vec<_>>()
    };
    assert_eq!(seqs(0, None), (1..=40).collect::<Vec<_>>());
    assert_eq!(seqs(2, None), (3..=40).collect::<Vec<_>>());
    assert_eq!(seqs(2, Some(2)), [3, 4]);
    assert!(seqs(40, None).is_empty());
    assert!(seqs(u64::MAX, None).is_empty());
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_event BEFORE INSERT ON thread_events BEGIN SELECT RAISE(ABORT, 'test'); END;").unwrap();
    assert!(append(id, 600).is_err());
    let saved = storage.get_thread(id).unwrap().unwrap();
    assert_eq!((saved.last_seq, saved.updated_at_ms), (40, 500));
    db.execute_batch("DROP TRIGGER reject_event").unwrap();
    assert_eq!(append(id, 700).unwrap().seq, 41);
    drop(db);
    drop(storage);
    let reopened = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(
        reopened.query_events_after(id, 40, None).unwrap()[0].seq,
        41
    );
    assert_eq!(reopened.get_thread(id).unwrap().unwrap().updated_at_ms, 700);
}

#[test]
fn checkpoints_and_daily_cost() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let summary = thread("checkpoints");
    let checkpoint = TurnCheckpoint {
        thread_id: summary.thread_id.clone(),
        turn_id: TurnId("turn".into()),
        seq_before_turn: 0,
        git_tree_oid: "a".repeat(40),
        created_at_ms: 234,
    };
    let id = &summary.thread_id;
    assert!(storage.insert_turn_checkpoint(&checkpoint).is_err());
    storage.create_thread(&summary).unwrap();
    assert_eq!(
        storage
            .get_turn_checkpoint(id, &checkpoint.turn_id)
            .unwrap(),
        None
    );
    storage.insert_turn_checkpoint(&checkpoint).unwrap();
    assert!(storage.insert_turn_checkpoint(&checkpoint).is_err());
    assert_eq!(
        storage
            .get_turn_checkpoint(id, &checkpoint.turn_id)
            .unwrap(),
        Some(checkpoint.clone())
    );
    assert_eq!(storage.list_turn_checkpoints(id).unwrap(), [checkpoint]);

    let day = "2026-12-23";
    assert_eq!(storage.get_daily_api_cost_usd(day).unwrap(), 0.);
    for cost in [0.25, 0.5] {
        storage
            .record_api_cost(day, &AdapterKind::BuiltinPi, "one", 7, 2, cost)
            .unwrap();
    }
    storage
        .record_api_cost(day, &AdapterKind::SystemPi, "two", 1, 3, 1.)
        .unwrap();
    storage
        .record_api_cost("2026-12-24", &AdapterKind::SystemPi, "two", 1, 3, 2.)
        .unwrap();
    assert!(
        storage
            .record_api_cost(day, &AdapterKind::BuiltinPi, "one", 0, 0, -1.)
            .is_err()
    );
    assert_eq!(storage.get_daily_api_cost_usd(day).unwrap(), 1.75);
    let totals: (u64,u64,i64) = storage.connection.lock().unwrap().query_row(
        "SELECT input_tokens, output_tokens, cost_micros FROM daily_api_cost_ledger WHERE adapter_slot='builtin_pi'",
        [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
    assert_eq!(totals, (14, 4, 750_000));
}

#[cfg(unix)]
#[test]
fn inherited_descriptor_does_not_delay_restart() {
    let dir = tempdir().unwrap();
    let open = || Storage::open(dir.path(), SecretRedactor::default());
    let storage = open().unwrap();
    // dup shares the same open file description as a descriptor inherited by fork.
    let inherited = storage._lock.0.try_clone().unwrap();
    assert!(matches!(
        open(),
        Err(StorageError::InstanceAlreadyLocked { .. })
    ));
    drop(storage);
    let restarted = open().unwrap();
    drop(inherited);
    assert!(matches!(
        open(),
        Err(StorageError::InstanceAlreadyLocked { .. })
    ));
    drop(restarted);
}

#[test]
fn handoff_first_event_failure_rolls_back_the_thread() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let t = thread("handoff");
    let bad = TurnId("sk-123456789".into());
    let message = json!({"text":"Bearer abcdefghijkl"});
    assert!(matches!(
        storage.create_thread_with_message(&t, &bad, &message),
        Err(StorageError::SensitiveIdentifier)
    ));
    assert!(storage.get_thread(&t.thread_id).unwrap().is_none());
    let e = storage
        .create_thread_with_message(&t, &TurnId("first".into()), &message)
        .unwrap();
    assert_eq!(e.seq, 1);
    assert_eq!(e.payload["text"], "[REDACTED]");
    assert_eq!(
        storage.get_thread(&t.thread_id).unwrap().unwrap().last_seq,
        1
    );
}

#[test]
fn worker_scope_backfill_binds_v14_controller_and_revokes_on_unpair() {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    for sql in &migrations::MIGRATIONS[..14] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch("PRAGMA user_version=14;
      INSERT INTO mesh_peers(peer_node_id,alias,peer_source,public_key_hex,endpoints_json,updated_at_ms)
      VALUES('ctrl-1','fixture','access_link','00','[]',1);").unwrap();
    for (run, parent) in [
        ("r1", "chat_ctrl-1_host_uuid"),
        ("r2", "chat_~435f32_host_uuid"),
        ("r3", "private"),
    ] {
        db.execute("INSERT INTO threads(thread_id,origin_node_id,trace_id,thread_kind,adapter_slot,last_seq,status,created_at_ms,updated_at_ms)
            VALUES(?1,'host','t','direct','codex',0,'idle',1,1)",[parent]).unwrap();
        db.execute("INSERT INTO worker_runs(run_id,parent_thread_id,thread_id,node_id,adapter_json,depth,status,created_at_ms,updated_at_ms)
            VALUES(?1,?2,?1,'exec','{}',1,'waiting_reply',1,1)",[run,parent]).unwrap();
        db.execute("INSERT INTO orchestration_tasks(parent_thread_id,task_id,deps_json,spec,node_id,dispatch_id,run_id,status)
            VALUES(?1,?2,'[]','{}','exec',?2,?2,'dispatched')",[parent,run]).unwrap();
    }
    db.execute_batch("INSERT INTO worker_runs(run_id,thread_id,node_id,adapter_json,depth,status,created_at_ms,updated_at_ms)
        VALUES('r4','remote','exec','{}',1,'waiting_reply',1,1);
        INSERT INTO worker_dispatches(controller_node_id,dispatch_id,run_id,digest,order_json,state)
        VALUES('host','remote','r4','digest',json_object('spec',json_object('parent','chat_ctrl-1_host_other')),'waiting_reply');").unwrap();
    drop(db);
    let s = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let db = s.db().unwrap();
    let controller = |id: &str| {
        db.query_row(
            "SELECT controller FROM worker_scopes WHERE run_id=?1",
            [id],
            |r| r.get::<_, Option<String>>(0),
        )
        .unwrap()
    };
    assert_eq!(controller("r1").as_deref(), Some("ctrl-1"));
    assert_eq!(controller("r2").as_deref(), Some("C_2"));
    assert_eq!(controller("r3"), None);
    assert_eq!(controller("r4").as_deref(), Some("ctrl-1"));
    db.execute("DELETE FROM mesh_peers WHERE peer_node_id='ctrl-1'", [])
        .unwrap();
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM worker_scopes WHERE run_id IN ('r1','r4')",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn v17_goals_routines_upgrade_rolls_back_and_reopens() {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    for sql in &migrations::MIGRATIONS[..17] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch(
        "PRAGMA user_version=17;
        INSERT INTO bots(bot_id,name,host_node_id,visible_nodes,default_profile,last_hlc_key)
        VALUES('legacy','Old','a','[]','p','stamp');
        CREATE TABLE bot_routine_runs(bad INTEGER);",
    )
    .unwrap();
    let open = || Storage::open(dir.path(), SecretRedactor::default());
    assert!(matches!(open(), Err(StorageError::Sql(_))));
    let version = || {
        db.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))
            .unwrap()
    };
    assert_eq!(version(), 17);
    assert!(
        !db.prepare("SELECT 1 FROM sqlite_master WHERE name='room_goals'")
            .unwrap()
            .exists([])
            .unwrap()
    );
    db.execute_batch("DROP TABLE bot_routine_runs").unwrap();
    for _ in 0..2 {
        let _store = open().unwrap();
        assert_eq!(version(), 19);
        assert_eq!(
            db.query_row("SELECT name FROM bots WHERE bot_id='legacy'", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "Old"
        );
        assert_eq!(db.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('room_goals','tickets','bot_routines','bot_routine_runs')",[],|r|r.get::<_,i32>(0)).unwrap(),4);
    }
}

#[test]
fn v19_absorbs_every_room_status_atomically_and_reopens() {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    for sql in &migrations::MIGRATIONS[..18] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch(
        "PRAGMA user_version=18;
        INSERT INTO bot_groups(group_id,name,created_at_ms) VALUES('g','Group',1);
        INSERT INTO mesh_oplog VALUES('op',1,1,'host','bot_group','g','upsert','{}',1);
        CREATE TRIGGER ticket_dep_unblock AFTER INSERT ON room_goals BEGIN SELECT 1; END;",
    )
    .unwrap();
    let cases = [
        ("blocked", "blocked", Some("deps")),
        ("ready", "open", None),
        ("dispatched", "in_progress", None),
        ("succeeded", "done", None),
        ("failed", "blocked", Some("failure")),
        ("cancelled", "cancelled", None),
    ];
    for (old, _, _) in cases {
        db.execute(
            "INSERT INTO room_goal_tasks VALUES(?1,'g','Keep','description sk-example12345678',?1,'bot','a',
          CASE WHEN ?1='blocked' THEN '[\"ready\"]' ELSE '[]' END,'thread',?1,'run-'||?1,7,11,22)",
            [old],
        )
        .unwrap();
    }
    let open = || Storage::open(dir.path(), SecretRedactor::default());
    assert!(matches!(open(), Err(StorageError::Sql(_))));
    let scalar = |sql| db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    assert_eq!(scalar("PRAGMA user_version"), 18);
    assert_eq!(scalar("SELECT count(*) FROM room_goal_tasks"), 6);
    assert_eq!(
        scalar("SELECT count(*) FROM sqlite_master WHERE name='tickets'"),
        0
    );
    db.execute_batch("DROP TRIGGER ticket_dep_unblock").unwrap();
    for _ in 0..2 {
        let _store = open().unwrap();
        assert_eq!(scalar("PRAGMA user_version"), 19);
        assert_eq!(scalar("SELECT count(*) FROM tickets WHERE deps_json='[\"ready\"]' AND ticket_id='blocked'"), 1);
        assert_eq!(
            scalar("SELECT count(*) FROM sqlite_master WHERE name='room_goal_tasks'"),
            0
        );
        assert_eq!(
            scalar(
                "SELECT count(*) FROM ticket_root_budgets WHERE max_total_subtickets=12 AND max_total_hops=24"
            ),
            6
        );
        assert_eq!(
            scalar(
                "SELECT count(DISTINCT host_seq) FROM ticket_events WHERE event_kind='created' AND seq=1"
            ),
            6
        );
        for (old, status, kind) in cases {
            assert!(db.prepare("SELECT 1 FROM tickets WHERE ticket_id=?1 AND group_id='g' AND host_node_id='host'
              AND title='Keep' AND description_md='description [REDACTED]' AND assignee_id='bot' AND assignee_node_id='a'
              AND linked_parent_thread_id='thread' AND linked_orch_task_id=?1 AND linked_run_id='run-'||?1
              AND revision=7 AND created_at_ms=11 AND updated_at_ms=22 AND status=?2 AND block_kind IS ?3")
                .unwrap().exists(rusqlite::params![old,status,kind]).unwrap());
        }
    }
    assert!(
        db.execute("UPDATE ticket_events SET payload_json='{}'", [])
            .is_err()
    );
    assert!(db.execute("DELETE FROM ticket_events", []).is_err());
}

#[test]
fn v19_never_discards_a_task_with_a_missing_group() {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    db.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
    for sql in &migrations::MIGRATIONS[..18] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch("PRAGMA user_version=18;
        INSERT INTO room_goal_tasks VALUES('orphan','gone','keep','text','ready',NULL,NULL,'[]',NULL,NULL,NULL,1,1,1)").unwrap();
    assert!(Storage::open(dir.path(), SecretRedactor::default()).is_err());
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0))
            .unwrap(),
        18
    );
    assert_eq!(
        db.query_row(
            "SELECT title FROM room_goal_tasks WHERE task_id='orphan'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "keep"
    );
}
