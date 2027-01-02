use crate::{Result, Storage, StorageError, StreamingRedactor, adapter_slot, parse_adapter_slot};
use hitchd_protocol::{
    AdapterKind, BotId, IssueId, ItemId, MountId, NodeId, PermissionMode, ProjectId, ThreadEvent,
    ThreadEventKind, ThreadId, ThreadSetModelParams, ThreadStatus, ThreadSummary, TraceId,
    TurnCheckpoint, TurnId,
};
use rusqlite::{OptionalExtension, Row, TransactionBehavior, params};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

const THREADS: &str = "SELECT thread_id, origin_node_id, trace_id, thread_kind, project_id,
    issue_id, bot_id, adapter_slot, workspace_path, last_seq, status, created_at_ms, updated_at_ms, permission_mode, mount_id
    FROM threads";

const CHECKPOINTS: &str = "SELECT thread_id, turn_id, seq_before_turn, git_tree_oid, created_at_ms
    FROM turn_checkpoints WHERE thread_id = ?1";

// Unit enums use the same snake_case labels as the protocol.
pub(super) fn label(value: impl Serialize) -> Result<String> {
    Ok(serde_json::to_value(value)?.as_str().unwrap().to_owned())
}

fn thread_row(row: &Row<'_>) -> Result<ThreadSummary> {
    Ok(ThreadSummary {
        thread_id: ThreadId(row.get(0)?),
        origin_node_id: NodeId(row.get(1)?),
        trace_id: TraceId(row.get(2)?),
        thread_kind: serde_json::from_value(Value::String(row.get(3)?))?,
        project_id: row.get::<_, Option<String>>(4)?.map(ProjectId),
        issue_id: row.get::<_, Option<String>>(5)?.map(IssueId),
        bot_id: row.get::<_, Option<String>>(6)?.map(BotId),
        adapter: parse_adapter_slot(row.get(7)?)?,
        workspace_path: row.get(8)?,
        last_seq: row.get(9)?,
        status: serde_json::from_value(Value::String(row.get(10)?))?,
        created_at_ms: row.get(11)?,
        updated_at_ms: row.get(12)?,
        permission_mode: serde_json::from_value(Value::String(row.get(13)?))?,
        mount_id: row.get::<_, Option<String>>(14)?.map(MountId),
    })
}

fn checkpoint_row(row: &Row<'_>) -> rusqlite::Result<TurnCheckpoint> {
    Ok(TurnCheckpoint {
        thread_id: ThreadId(row.get(0)?),
        turn_id: TurnId(row.get(1)?),
        seq_before_turn: row.get(2)?,
        git_tree_oid: row.get(3)?,
        created_at_ms: row.get(4)?,
    })
}

fn check_deletion(db: &rusqlite::Connection, id: &ThreadId, force: bool) -> Result<bool> {
    let flags = db
        .query_row(
            "SELECT thread_kind != 'direct' OR bot_id IS NOT NULL
            OR EXISTS(SELECT 1 FROM bots WHERE home_thread_id = ?1)
            OR EXISTS(SELECT 1 FROM worker_runs WHERE thread_id = ?1 OR parent_thread_id = ?1),
            EXISTS(SELECT 1 FROM needs_you_proposals WHERE thread_id = ?1 AND status = 'pending')
         FROM threads WHERE thread_id = ?1",
            [&id.0],
            |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
        )
        .optional()?;
    match flags {
        None => Ok(false),
        Some((true, _)) => Err(StorageError::ProtectedThread),
        Some((_, true)) if !force => Err(StorageError::PendingApproval),
        _ => Ok(true),
    }
}

impl Storage {
    pub fn check_thread_deletion(&self, id: &ThreadId, force: bool) -> Result<bool> {
        check_deletion(&*self.db()?, id, force)
    }

    pub fn delete_thread(
        &self,
        id: &ThreadId,
        force: bool,
        controller: Option<&NodeId>,
    ) -> Result<bool> {
        self.transaction(|tx| {
            if !check_deletion(tx, id, force)? {
                return Ok(false);
            }
            // Revocation can commit while the gateway waits for the process tree.
            if let Some(peer) = controller
                && !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM mesh_peers WHERE peer_node_id = ?1)
                        AND EXISTS(SELECT 1 FROM threads t JOIN project_mounts m ON m.mount_id=t.mount_id
                                   WHERE t.thread_id=?2 AND m.node_id=t.origin_node_id
                                     AND m.project_id=t.project_id AND m.deleted=0 AND m.strategy_kind!='read_only')",
                    params![peer.0,id.0], |row| row.get::<_,bool>(0),
                )?
            {
                return Err(StorageError::ProtectedThread);
            }
            // These two tables have no foreign key to threads.
            tx.execute(
                "DELETE FROM needs_you_proposals WHERE thread_id = ?1",
                [&id.0],
            )?;
            tx.execute("DELETE FROM run_artifacts WHERE thread_id = ?1", [&id.0])?;
            tx.execute("DELETE FROM threads WHERE thread_id = ?1", [&id.0])?;
            Ok(true)
        })
    }

    // Workspaces can appear later, and rotations can preserve size and mtime.
    pub(super) fn load_workspace_secrets(&self, workspace: Option<&str>) -> Result<()> {
        if let Some(root) = workspace.map(Path::new) {
            if root.try_exists()? {
                self.redactor.load_workspace_env_files(root)?;
            }
        }
        Ok(())
    }

    /// The caller supplies the protocol IDs. Only event appends advance last_seq.
    pub fn create_thread(&self, thread: &ThreadSummary) -> Result<()> {
        self.load_workspace_secrets(thread.workspace_path.as_deref())?;
        Self::insert_thread(&*self.db()?, thread)
    }

    fn insert_thread(db: &rusqlite::Connection, thread: &ThreadSummary) -> Result<()> {
        if thread.last_seq != 0 {
            return Err(StorageError::InvalidInitialSequence);
        }
        db.execute(
            "INSERT INTO threads
             (thread_id, origin_node_id, trace_id, thread_kind, project_id, issue_id, bot_id,
              adapter_slot, workspace_path, status, created_at_ms, updated_at_ms, permission_mode, mount_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                thread.thread_id.0,
                thread.origin_node_id.0,
                thread.trace_id.0,
                label(thread.thread_kind)?,
                thread.project_id.as_ref().map(|id| &id.0),
                thread.issue_id.as_ref().map(|id| &id.0),
                thread.bot_id.as_ref().map(|id| &id.0),
                adapter_slot(&thread.adapter)?,
                thread.workspace_path,
                label(thread.status)?,
                thread.created_at_ms,
                thread.updated_at_ms,
                label(thread.permission_mode)?,
                thread.mount_id.as_ref().map(|id| &id.0),
            ],
        )?;
        Ok(())
    }

    pub fn get_thread(&self, id: &ThreadId) -> Result<Option<ThreadSummary>> {
        self.db()?
            .prepare(&format!("{THREADS} WHERE thread_id = ?1"))?
            .query_and_then([&id.0], thread_row)?
            .next()
            .transpose()
    }

    /// Avoid taking the workspace or decoding a queue head when the queue is empty.
    pub fn thread_for_dispatch(&self, id: &ThreadId) -> Result<Option<ThreadSummary>> {
        let db = self.db()?;
        let mut query = db.prepare(&format!(
            "SELECT t.*, EXISTS(SELECT 1 FROM thread_message_queue
                WHERE thread_id = ?1 AND status = ?2) FROM ({THREADS} WHERE thread_id = ?1) t"
        ))?;
        let queued = query.column_count() - 1;
        let mut rows = query.query(params![
            id.0,
            label(hitchd_protocol::QueuedMessageStatus::Queued)?
        ])?;
        let row = rows.next()?.ok_or(StorageError::ThreadNotFound)?;
        row.get::<_, bool>(queued)?
            .then(|| thread_row(row))
            .transpose()
    }

    pub fn list_threads(&self) -> Result<Vec<ThreadSummary>> {
        self.list_threads_by_mount(None)
    }

    pub fn list_threads_by_mount(&self, mount_id: Option<&MountId>) -> Result<Vec<ThreadSummary>> {
        let filter = if mount_id.is_some() {
            "WHERE mount_id = ?1"
        } else {
            ""
        };
        self.db()?
            .prepare(&format!(
                "{THREADS} {filter} ORDER BY updated_at_ms DESC, thread_id"
            ))?
            .query_and_then(
                rusqlite::params_from_iter(mount_id.map(|id| &id.0)),
                thread_row,
            )?
            .collect()
    }

    pub fn update_thread_target(
        &self,
        id: &ThreadId,
        node: &NodeId,
        adapter: &AdapterKind,
    ) -> Result<()> {
        Self::update_target(&*self.db()?, id, node, adapter)
    }

    fn update_target(
        db: &rusqlite::Connection,
        id: &ThreadId,
        node: &NodeId,
        adapter: &AdapterKind,
    ) -> Result<()> {
        let count = db.execute(
            "UPDATE threads SET origin_node_id = ?2, adapter_slot = ?3 WHERE thread_id = ?1",
            params![id.0, node.0, adapter_slot(adapter)?],
        )?;
        if count == 0 {
            return Err(StorageError::ThreadNotFound);
        }
        Ok(())
    }

    /// Keep the target and its replay pin in the same commit, even on disk failure.
    pub fn append_model_change(
        &self,
        change: &ThreadSetModelParams,
        node: &NodeId,
        turn: &TurnId,
        now: i64,
    ) -> Result<ThreadEvent> {
        self.append_prepared(
            None,
            &change.thread_id,
            turn,
            None,
            ThreadEventKind::ModelChanged,
            now,
            |tx| {
                Self::update_target(tx, &change.thread_id, node, &change.adapter)?;
                Ok(Some(
                    self.redactor.redact_json(&serde_json::to_value(change)?),
                ))
            },
        )
        .map(Option::unwrap)
    }

    pub fn latest_model_change(
        &self,
        id: &ThreadId,
        adapter: &AdapterKind,
    ) -> Result<Option<ThreadSetModelParams>> {
        Self::model_change(&*self.db()?, id, adapter)
    }

    pub(super) fn model_change(
        db: &rusqlite::Connection,
        id: &ThreadId,
        adapter: &AdapterKind,
    ) -> Result<Option<ThreadSetModelParams>> {
        let mut query = db.prepare(
            "SELECT payload_json FROM thread_events
             WHERE thread_id = ?1 AND event_kind = ?2 ORDER BY seq DESC",
        )?;
        let mut rows = query.query(params![id.0, label(ThreadEventKind::ModelChanged)?])?;
        let target = serde_json::to_value(adapter)?;
        while let Some(row) = rows.next()? {
            let payload: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
            if payload["adapter"] == target {
                // Handoff fallbacks can record a null model for the engine default.
                return Ok(Some(ThreadSetModelParams {
                    thread_id: id.clone(),
                    adapter: adapter.clone(),
                    model: payload["model"].as_str().unwrap_or_default().into(),
                    effort: payload["effort"].as_str().map(str::to_owned),
                }));
            }
        }
        Ok(None)
    }

    pub fn update_thread_permission_mode(&self, id: &ThreadId, mode: PermissionMode) -> Result<()> {
        let count = self.db()?.execute(
            "UPDATE threads SET permission_mode = ?2 WHERE thread_id = ?1",
            params![id.0, label(mode)?],
        )?;
        if count == 0 {
            return Err(StorageError::ThreadNotFound);
        }
        Ok(())
    }

    pub fn update_thread_status(
        &self,
        id: &ThreadId,
        status: ThreadStatus,
        updated_at_ms: i64,
    ) -> Result<()> {
        let count = self.db()?.execute(
            "UPDATE threads SET status = ?2, updated_at_ms = ?3 WHERE thread_id = ?1",
            params![id.0, label(status)?, updated_at_ms],
        )?;
        if count == 0 {
            return Err(StorageError::ThreadNotFound);
        }
        Ok(())
    }

    /// Allocate the sequence and commit the sanitized event in one write transaction.
    pub fn create_thread_with_message(
        &self,
        thread: &ThreadSummary,
        turn: &TurnId,
        message: &Value,
    ) -> Result<ThreadEvent> {
        self.append_prepared(
            Some(thread),
            &thread.thread_id,
            turn,
            None,
            ThreadEventKind::UserMessage,
            thread.created_at_ms,
            |_| Ok(Some(self.redactor.redact_json(message))),
        )
        .map(Option::unwrap)
    }

    pub fn append_thread_event(
        &self,
        thread_id: &ThreadId,
        turn_id: &TurnId,
        item_id: Option<&ItemId>,
        event_kind: ThreadEventKind,
        payload_json: &Value,
        created_at_ms: i64,
    ) -> Result<ThreadEvent> {
        self.append_prepared(
            None,
            thread_id,
            turn_id,
            item_id,
            event_kind,
            created_at_ms,
            |_| Ok(Some(self.redactor.redact_json(payload_json))),
        )
        .map(Option::unwrap)
    }

    /// A concurrent Hold must be ordered with the durable turn admission.
    pub fn admit_ticket_turn(
        &self,
        thread_id: &ThreadId,
        turn_id: &TurnId,
        metadata: &Value,
        now: i64,
        eligible: impl FnOnce(&rusqlite::Transaction) -> Result<bool>,
    ) -> Result<ThreadEvent> {
        self.append_prepared(
            None,
            thread_id,
            turn_id,
            None,
            ThreadEventKind::TurnStarted,
            now,
            |tx| {
                if !eligible(tx)? {
                    return Err(StorageError::Conflict);
                }
                Ok(Some(self.redactor.redact_json(metadata)))
            },
        )
        .map(Option::unwrap)
    }

    /// Refresh workspace literals once, before deciding how much of a split token is safe.
    #[allow(clippy::too_many_arguments)]
    pub fn append_stream_delta(
        &self,
        thread_id: &ThreadId,
        turn_id: &TurnId,
        kind: ThreadEventKind,
        stream: &mut StreamingRedactor,
        chunk: &str,
        finish: bool,
        created_at_ms: i64,
    ) -> Result<Option<ThreadEvent>> {
        self.append_prepared(None, thread_id, turn_id, None, kind, created_at_ms, |_| {
            let mut text = stream.push(chunk, &self.redactor);
            if finish {
                text.push_str(&stream.flush(&self.redactor));
            }
            Ok((!text.is_empty())
                .then(|| self.redactor.redact_json(&serde_json::json!({"text":text}))))
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn append_prepared(
        &self,
        new_thread: Option<&ThreadSummary>,
        thread_id: &ThreadId,
        turn_id: &TurnId,
        item_id: Option<&ItemId>,
        event_kind: ThreadEventKind,
        created_at_ms: i64,
        prepare: impl FnOnce(&rusqlite::Transaction) -> Result<Option<Value>>,
    ) -> Result<Option<ThreadEvent>> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(thread) = new_thread {
            Self::insert_thread(&tx, thread)?;
        }
        let (seq, workspace) = tx
            .query_row(
                "UPDATE threads SET last_seq = last_seq + 1, updated_at_ms = ?2
             WHERE thread_id = ?1 RETURNING last_seq, workspace_path",
                params![thread_id.0, created_at_ms],
                |row| Ok((row.get(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()?
            .ok_or(StorageError::ThreadNotFound)?;
        self.load_workspace_secrets(workspace.as_deref())?;
        // Reject sensitive identifiers instead of rewriting relational keys.
        if self.redactor.sensitive_identifier(&thread_id.0)
            || self.redactor.sensitive_identifier(&turn_id.0)
            || item_id.is_some_and(|item| self.redactor.redact_str(&item.0) != item.0)
        {
            return Err(StorageError::SensitiveIdentifier);
        }
        let Some(payload) = prepare(&tx)? else {
            // A withheld prefix must not advance last_seq.
            tx.rollback()?;
            return Ok(None);
        };
        let encoded = serde_json::to_string(&payload)?;
        tx.execute(
            "INSERT INTO thread_events
             (thread_id, seq, turn_id, item_id, event_kind, payload_json, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                thread_id.0,
                seq,
                turn_id.0,
                item_id.map(|id| &id.0),
                label(event_kind)?,
                encoded,
                created_at_ms
            ],
        )?;
        tx.commit()?;
        Ok(Some(ThreadEvent {
            thread_id: thread_id.clone(),
            seq,
            turn_id: turn_id.clone(),
            item_id: item_id.cloned(),
            event_kind,
            payload,
            created_at_ms,
        }))
    }

    /// Ascending sequence order, exclusive cursor. None returns all remaining events.
    pub fn query_events_after(
        &self,
        thread_id: &ThreadId,
        after_seq: u64,
        limit: Option<usize>,
    ) -> Result<Vec<ThreadEvent>> {
        let Ok(cursor) = i64::try_from(after_seq) else {
            return Ok(Vec::new());
        };
        let limit = limit.and_then(|n| i64::try_from(n).ok()).unwrap_or(-1);
        self.db()?
            .prepare(
                "SELECT seq, turn_id, item_id, event_kind, payload_json, created_at_ms
             FROM thread_events WHERE thread_id = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3",
            )?
            .query_and_then(params![thread_id.0, cursor, limit], |row| {
                Ok(ThreadEvent {
                    thread_id: thread_id.clone(),
                    seq: row.get(0)?,
                    turn_id: TurnId(row.get(1)?),
                    item_id: row.get::<_, Option<String>>(2)?.map(ItemId),
                    event_kind: serde_json::from_value(Value::String(row.get(3)?))?,
                    payload: serde_json::from_str(&row.get::<_, String>(4)?)?,
                    created_at_ms: row.get(5)?,
                })
            })?
            .collect()
    }

    pub fn insert_turn_checkpoint(&self, checkpoint: &TurnCheckpoint) -> Result<()> {
        self.insert_checkpoint_with_dirs(checkpoint, None)
    }

    pub fn insert_checkpoint_with_dirs(
        &self,
        checkpoint: &TurnCheckpoint,
        directories: Option<&BTreeSet<PathBuf>>,
    ) -> Result<()> {
        self.db()?.execute(
            "INSERT INTO turn_checkpoints
             (thread_id, turn_id, seq_before_turn, git_tree_oid, created_at_ms, workspace_dirs_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                checkpoint.thread_id.0,
                checkpoint.turn_id.0,
                checkpoint.seq_before_turn,
                checkpoint.git_tree_oid,
                checkpoint.created_at_ms,
                directories.map(serde_json::to_string).transpose()?,
            ],
        )?;
        Ok(())
    }

    pub fn checkpoint_dirs(
        &self,
        checkpoint: &TurnCheckpoint,
    ) -> Result<Option<BTreeSet<PathBuf>>> {
        let raw: Option<String> = self.db()?.query_row(
            "SELECT workspace_dirs_json FROM turn_checkpoints WHERE thread_id = ?1 AND turn_id = ?2",
            params![checkpoint.thread_id.0, checkpoint.turn_id.0],
            |row| row.get(0),
        )?;
        Ok(raw.as_deref().map(serde_json::from_str).transpose()?)
    }

    pub fn list_turn_checkpoints(&self, id: &ThreadId) -> Result<Vec<TurnCheckpoint>> {
        Ok(self
            .db()?
            .prepare(&format!(
                "{CHECKPOINTS} ORDER BY seq_before_turn, created_at_ms, turn_id"
            ))?
            .query_map([&id.0], checkpoint_row)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn get_turn_checkpoint(
        &self,
        thread_id: &ThreadId,
        turn_id: &TurnId,
    ) -> Result<Option<TurnCheckpoint>> {
        Ok(self
            .db()?
            .query_row(
                &format!("{CHECKPOINTS} AND turn_id = ?2"),
                params![thread_id.0, turn_id.0],
                checkpoint_row,
            )
            .optional()?)
    }
}
