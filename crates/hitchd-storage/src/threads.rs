use crate::{Result, Storage, StorageError, adapter_slot};
use hitchd_protocol::{
    BotId, IssueId, ItemId, NodeId, ProjectId, ThreadEvent, ThreadEventKind, ThreadId,
    ThreadStatus, ThreadSummary, TraceId, TurnCheckpoint, TurnId,
};
use rusqlite::{OptionalExtension, Row, TransactionBehavior, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::Path;

const THREADS: &str = "SELECT thread_id, origin_node_id, trace_id, thread_kind, project_id,
    issue_id, bot_id, adapter_slot, workspace_path, last_seq, status, created_at_ms, updated_at_ms
    FROM threads";

const CHECKPOINTS: &str = "SELECT thread_id, turn_id, seq_before_turn, git_tree_oid, created_at_ms
    FROM turn_checkpoints WHERE thread_id = ?1";

// Unit enums use the same snake_case labels as the protocol.
fn label(value: impl Serialize) -> Result<String> {
    Ok(serde_json::to_value(value)?.as_str().unwrap().to_owned())
}

fn thread_row(row: &Row<'_>) -> Result<ThreadSummary> {
    let slot: String = row.get(7)?;
    let adapter = if slot.starts_with('{') {
        serde_json::from_str(&slot)?
    } else {
        serde_json::from_value(json!({ "slot": slot }))?
    };
    Ok(ThreadSummary {
        thread_id: ThreadId(row.get(0)?),
        origin_node_id: NodeId(row.get(1)?),
        trace_id: TraceId(row.get(2)?),
        thread_kind: serde_json::from_value(Value::String(row.get(3)?))?,
        project_id: row.get::<_, Option<String>>(4)?.map(ProjectId),
        issue_id: row.get::<_, Option<String>>(5)?.map(IssueId),
        bot_id: row.get::<_, Option<String>>(6)?.map(BotId),
        adapter,
        workspace_path: row.get(8)?,
        last_seq: row.get(9)?,
        status: serde_json::from_value(Value::String(row.get(10)?))?,
        created_at_ms: row.get(11)?,
        updated_at_ms: row.get(12)?,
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

impl Storage {
    // A workspace may be provisioned after its thread. Cache only successful scans.
    fn load_workspace_secrets(&self, workspace: Option<&str>) -> Result<()> {
        if let Some(root) = workspace.map(Path::new) {
            let mut loaded = self
                .loaded_workspaces
                .lock()
                .map_err(|_| StorageError::Poisoned)?;
            if !root.try_exists()? {
                loaded.remove(root);
                return Ok(());
            }
            let files = crate::redaction::workspace_env_files(root)?;
            if loaded.get(root) != Some(&files) {
                self.redactor.load_env_files(&files)?;
                loaded.insert(root.to_owned(), files);
            }
        }
        Ok(())
    }

    /// The caller supplies the protocol IDs. Only event appends advance last_seq.
    pub fn create_thread(&self, thread: &ThreadSummary) -> Result<()> {
        if thread.last_seq != 0 {
            return Err(StorageError::InvalidInitialSequence);
        }
        self.load_workspace_secrets(thread.workspace_path.as_deref())?;
        self.db()?.execute(
            "INSERT INTO threads
             (thread_id, origin_node_id, trace_id, thread_kind, project_id, issue_id, bot_id,
              adapter_slot, workspace_path, status, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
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

    pub fn list_threads(&self) -> Result<Vec<ThreadSummary>> {
        self.db()?
            .prepare(&format!("{THREADS} ORDER BY updated_at_ms DESC, thread_id"))?
            .query_and_then([], thread_row)?
            .collect()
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
    pub fn append_thread_event(
        &self,
        thread_id: &ThreadId,
        turn_id: &TurnId,
        item_id: Option<&ItemId>,
        event_kind: ThreadEventKind,
        payload_json: &Value,
        created_at_ms: i64,
    ) -> Result<ThreadEvent> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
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
        for id in [&thread_id.0, &turn_id.0]
            .into_iter()
            .chain(item_id.map(|item| &item.0))
        {
            if self.redactor.redact_str(id) != *id {
                return Err(StorageError::SensitiveIdentifier);
            }
        }
        let payload = self.redactor.redact_json(payload_json);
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
        Ok(ThreadEvent {
            thread_id: thread_id.clone(),
            seq,
            turn_id: turn_id.clone(),
            item_id: item_id.cloned(),
            event_kind,
            payload,
            created_at_ms,
        })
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
        self.db()?.execute(
            "INSERT INTO turn_checkpoints
             (thread_id, turn_id, seq_before_turn, git_tree_oid, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                checkpoint.thread_id.0,
                checkpoint.turn_id.0,
                checkpoint.seq_before_turn,
                checkpoint.git_tree_oid,
                checkpoint.created_at_ms
            ],
        )?;
        Ok(())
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
