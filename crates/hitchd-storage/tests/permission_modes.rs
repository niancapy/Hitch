use hitchd_protocol::{PermissionMode, ThreadId};
use hitchd_storage::{SecretRedactor, Storage, StorageError};
use rusqlite::Connection;
use tempfile::{TempDir, tempdir};

#[path = "../migrations/mod.rs"]
mod migrations;

fn v11_database() -> hitchd_storage::Result<TempDir> {
    let dir = tempdir()?;
    let db = Connection::open(dir.path().join("state.sqlite"))?;
    db.execute_batch("PRAGMA foreign_keys = ON")?;
    for sql in &migrations::MIGRATIONS[..11] {
        db.execute_batch(sql)?;
    }
    db.execute_batch(
        r#"PRAGMA user_version = 11;
        INSERT INTO projects (project_id, name, board_cfg_json, last_hlc_key)
            VALUES ('p', 'project', '{}', 'clock');
        INSERT INTO board_issues (issue_id, project_id, title, description_md, column_state, last_hlc_key)
            VALUES ('i', 'p', 'issue', 'body', 'todo', 'clock');
        INSERT INTO board_comments (comment_id, issue_id, author_kind, author_id, body_md, created_at_ms)
            VALUES ('c', 'i', 'human', 'owner', 'comment', 1);
        INSERT INTO threads (thread_id, origin_node_id, trace_id, thread_kind, project_id, issue_id,
            bot_id, adapter_slot, ext_session_id, workspace_path, last_seq, status, created_at_ms,
            updated_at_ms, permission_mode)
            VALUES ('old', 'n', 'trace', 'direct', 'p', 'i', 'b', 'codex', 'session', '/repo', 1, 'idle', 2, 3, 'read_only'),
                   ('ask', 'n', 't2', 'direct', NULL, NULL, NULL, 'codex', NULL, NULL, 0, 'idle', 4, 5, 'ask'),
                   ('auto', 'n', 't3', 'direct', NULL, NULL, NULL, 'codex', NULL, NULL, 0, 'idle', 6, 7, 'auto');
        INSERT INTO thread_events (thread_id, seq, turn_id, event_kind, payload_json, created_at_ms)
            VALUES ('old', 1, 'turn', 'assistant_delta', '"hello"', 3);
        INSERT INTO turn_checkpoints (thread_id, turn_id, seq_before_turn, git_tree_oid, created_at_ms)
            VALUES ('old', 'turn', 0, 'tree', 2);
        INSERT INTO thread_message_queue (queue_id, thread_id, position, text, frozen_config_json, status, created_at_ms, updated_at_ms)
            VALUES ('q', 'old', 0, 'next', '{"permission_mode":"read_only"}', 'queued', 4, 4);
        INSERT INTO interrupted_turn_continuations (thread_id, interrupted_turn_id, status, created_at_ms, updated_at_ms)
            VALUES ('old', 'turn', 'pending', 5, 5);
        INSERT INTO worker_runs (run_id, parent_thread_id, thread_id, node_id, adapter_json, depth, status, created_at_ms, updated_at_ms)
            VALUES ('run', 'old', 'auto', 'n', '{"slot":"codex"}', 1, 'running', 6, 7);"#,
    )?;
    Ok(dir)
}

#[test]
fn v12_preserves_threads_and_dependents_and_drops_board() -> hitchd_storage::Result<()> {
    let dir = v11_database()?;
    let storage = Storage::open(dir.path(), SecretRedactor::default())?;
    let old = ThreadId("old".into());
    let db = Connection::open(dir.path().join("state.sqlite"))?;
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))?,
        14
    );
    assert!(!db.table_exists(None, "board_comments")?);
    assert!(!db.table_exists(None, "board_issues")?);
    assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);
    assert_eq!(storage.list_project_summaries()?[0].active_issue_count, 0);
    assert_eq!(storage.list_threads()?.len(), 3);
    for (id, mode) in [
        ("old", PermissionMode::Ask),
        ("ask", PermissionMode::Ask),
        ("auto", PermissionMode::Auto),
    ] {
        assert_eq!(
            storage
                .get_thread(&ThreadId(id.into()))?
                .unwrap()
                .permission_mode,
            mode
        );
    }
    assert!(
        db.prepare(
            "SELECT 1 FROM threads WHERE thread_id = 'old' AND permission_mode = 'ask'
         AND origin_node_id = 'n' AND trace_id = 'trace' AND thread_kind = 'direct'
         AND project_id = 'p' AND issue_id = 'i' AND bot_id = 'b' AND adapter_slot = 'codex'
         AND ext_session_id = 'session' AND workspace_path = '/repo' AND last_seq = 1
         AND status = 'idle' AND created_at_ms = 2 AND updated_at_ms = 3"
        )?
        .exists([])?
    );
    for table in [
        "thread_events",
        "turn_checkpoints",
        "thread_message_queue",
        "interrupted_turn_continuations",
        "worker_runs",
    ] {
        let count: i64 =
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?;
        assert_eq!(count, 1, "{table}");
    }
    let queue = storage.list_thread_queue(&old)?;
    assert_eq!(
        queue[0].frozen_config.permission_mode.as_deref(),
        Some("ask")
    );
    storage.update_thread_permission_mode(&old, PermissionMode::FullAccess)?;
    assert_eq!(
        storage.get_thread(&old)?.unwrap().permission_mode,
        PermissionMode::FullAccess
    );
    db.execute_batch(
        "INSERT INTO threads (thread_id, origin_node_id, trace_id, thread_kind, adapter_slot, status, created_at_ms, updated_at_ms)
         VALUES ('new', 'n', 't4', 'direct', 'codex', 'idle', 8, 8)"
    )?;
    assert_eq!(
        storage
            .get_thread(&ThreadId("new".into()))?
            .unwrap()
            .permission_mode,
        PermissionMode::Ask
    );
    for invalid in ["read_only", "invalid"] {
        let err = db
            .execute(
                "UPDATE threads SET permission_mode = ?1 WHERE thread_id = 'old'",
                [invalid],
            )
            .unwrap_err();
        assert_eq!(
            err.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ConstraintViolation)
        );
    }
    Ok(())
}

#[test]
fn v12_foreign_key_failure_rolls_back_board_and_version() -> hitchd_storage::Result<()> {
    let dir = v11_database()?;
    let path = dir.path().join("state.sqlite");
    let db = Connection::open(&path)?;
    db.execute_batch("PRAGMA foreign_keys = OFF; UPDATE thread_events SET thread_id = 'missing'")?;
    drop(db);
    assert!(matches!(
        Storage::open(dir.path(), SecretRedactor::default()),
        Err(StorageError::ForeignKeyViolation)
    ));
    let db = Connection::open(path)?;
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))?,
        11
    );
    assert!(
        db.prepare("SELECT 1 FROM board_comments WHERE comment_id = 'c'")?
            .exists([])?
    );
    assert!(
        db.prepare("SELECT 1 FROM threads WHERE permission_mode = 'read_only'")?
            .exists([])?
    );
    Ok(())
}
