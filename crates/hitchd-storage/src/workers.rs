//! The mailbox owns the live question. Run reports retain the historical snapshot.
use crate::{Result, Storage, StorageError, threads::label};
use hitchd_protocol::{
    BotWorkerRunItem, NodeId, ProfileId, ThreadId, WorkerQuestion, WorkerRunId, WorkerRunSummary,
};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::Value;

const RUNS: &str = "SELECT r.run_id, r.parent_thread_id, r.thread_id, r.profile_id, r.node_id,
    r.adapter_json, r.depth, r.status, r.workspace_path, r.report_json, r.created_at_ms,
    r.updated_at_ms, m.question_id, m.prompt, m.created_at_ms
    FROM worker_runs r LEFT JOIN worker_mailbox m ON m.run_id = r.run_id AND m.reply IS NULL";

fn run_row(row: &Row<'_>) -> Result<WorkerRunSummary> {
    Ok(WorkerRunSummary {
        run_id: WorkerRunId(row.get(0)?),
        parent_thread_id: row.get::<_, Option<String>>(1)?.map(ThreadId),
        thread_id: ThreadId(row.get(2)?),
        profile_id: row.get::<_, Option<String>>(3)?.map(ProfileId),
        node_id: NodeId(row.get(4)?),
        adapter: serde_json::from_str(&row.get::<_, String>(5)?)?,
        depth: row.get(6)?,
        status: serde_json::from_value(Value::String(row.get(7)?))?,
        workspace_path: row.get(8)?,
        report: row
            .get::<_, Option<String>>(9)?
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?,
        created_at_ms: row.get(10)?,
        updated_at_ms: row.get(11)?,
        pending_question: match row.get(12)? {
            Some(question_id) => Some(WorkerQuestion {
                question_id,
                prompt: row.get(13)?,
                created_at_ms: row.get(14)?,
            }),
            None => None,
        },
    })
}

impl Storage {
    /// Saving a pending question with a run is atomic. Only a reply closes it.
    pub fn upsert_worker_run(&self, run: &WorkerRunSummary) -> Result<()> {
        self.load_workspace_secrets(run.workspace_path.as_deref())?;
        let report = run
            .report
            .as_ref()
            .map(|r| self.redacted_json(r))
            .transpose()?;
        let mut db = self.db()?;
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO worker_runs
             (run_id, parent_thread_id, thread_id, profile_id, node_id, adapter_json, depth,
              status, workspace_path, report_json, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT (run_id) DO UPDATE SET
                parent_thread_id = excluded.parent_thread_id, thread_id = excluded.thread_id,
                profile_id = excluded.profile_id, node_id = excluded.node_id,
                adapter_json = excluded.adapter_json, depth = excluded.depth, status = excluded.status,
                workspace_path = excluded.workspace_path, report_json = excluded.report_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                run.run_id.0,
                run.parent_thread_id.as_ref().map(|id| &id.0),
                run.thread_id.0,
                run.profile_id.as_ref().map(|id| &id.0),
                run.node_id.0,
                serde_json::to_string(&run.adapter)?,
                run.depth,
                label(run.status)?,
                run.workspace_path,
                report,
                run.created_at_ms,
                run.updated_at_ms,
            ],
        )?;
        if let Some(question) = &run.pending_question {
            self.save_question(&tx, &run.run_id, question)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get_worker_run(&self, id: &WorkerRunId) -> Result<Option<WorkerRunSummary>> {
        self.db()?
            .prepare(&format!("{RUNS} WHERE r.run_id = ?1"))?
            .query_and_then([&id.0], run_row)?
            .next()
            .transpose()
    }

    pub fn list_worker_runs(&self) -> Result<Vec<WorkerRunSummary>> {
        self.db()?
            .prepare(&format!("{RUNS} ORDER BY r.updated_at_ms DESC, r.run_id"))?
            .query_and_then([], run_row)?
            .collect()
    }

    pub fn bot_worker_runs(&self, home: &ThreadId, limit: u32) -> Result<Vec<BotWorkerRunItem>> {
        let sql = format!(
            "SELECT run.*, (
                SELECT e.payload_json FROM thread_events e JOIN threads t USING(thread_id)
                WHERE e.thread_id = run.thread_id AND t.thread_kind = 'worker_run'
                  AND e.event_kind = 'user_message' ORDER BY e.seq LIMIT 1
             ) FROM ({RUNS}) run WHERE run.parent_thread_id = ?1
             ORDER BY run.updated_at_ms DESC, run.created_at_ms DESC, run.run_id LIMIT ?2"
        );
        self.db()?
            .prepare(&sql)?
            .query_and_then(params![home.0, limit], |row| {
                let run = run_row(row)?;
                let payload = row
                    .get::<_, Option<String>>(15)?
                    .map(|json| serde_json::from_str::<Value>(&json))
                    .transpose()?
                    .unwrap_or_default();
                let text = payload
                    .as_str()
                    .or_else(|| payload["text"].as_str())
                    .or_else(|| payload["prompt"].as_str())
                    .or_else(|| payload["task"].as_str())
                    .unwrap_or_default();
                let title = self
                    .redactor
                    .redact_diagnostic(text)
                    .trim()
                    .chars()
                    .take(160)
                    .collect();
                Ok(BotWorkerRunItem {
                    run_id: run.run_id,
                    thread_id: run.thread_id,
                    title,
                    node_id: run.node_id,
                    adapter: run.adapter,
                    status: run.status,
                    workspace_path: run
                        .workspace_path
                        .map(|path| self.redactor.redact_str(&path)),
                    created_at_ms: run.created_at_ms,
                    updated_at_ms: run.updated_at_ms,
                    finished_at_ms: run.report.as_ref().and_then(|r| r.finished_at_ms),
                    report: run.report,
                    pending_question: run.pending_question,
                })
            })?
            .collect()
    }

    pub fn worker_parent(&self, child: &ThreadId) -> Result<Option<ThreadId>> {
        Ok(self
            .db()?
            .query_row(
                "SELECT parent_thread_id FROM worker_runs WHERE thread_id = ?1
             GROUP BY thread_id HAVING count(*) = 1",
                [&child.0],
                |row| Ok(row.get::<_, Option<String>>(0)?.map(ThreadId)),
            )
            .optional()?
            .flatten())
    }

    fn save_question(
        &self,
        db: &Connection,
        id: &WorkerRunId,
        question: &WorkerQuestion,
    ) -> Result<()> {
        let written = db.execute(
            "INSERT INTO worker_mailbox (question_id, run_id, prompt, created_at_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (question_id) DO UPDATE SET prompt = excluded.prompt
             WHERE run_id = excluded.run_id AND created_at_ms = excluded.created_at_ms
               AND prompt = excluded.prompt AND reply IS NULL",
            params![
                question.question_id,
                id.0,
                self.redactor.redact_str(&question.prompt),
                question.created_at_ms
            ],
        )?;
        if written == 0 {
            return Err(StorageError::WorkerQuestionConflict);
        }
        Ok(())
    }

    pub fn insert_worker_question(
        &self,
        id: &WorkerRunId,
        question: &WorkerQuestion,
    ) -> Result<()> {
        let db = self.db()?;
        let workspace: Option<String> = db.query_row(
            "SELECT workspace_path FROM worker_runs WHERE run_id = ?1",
            [&id.0],
            |row| row.get(0),
        )?;
        self.load_workspace_secrets(workspace.as_deref())?;
        self.save_question(&db, id, question)
    }

    pub fn reply_worker_question(
        &self,
        question_id: &str,
        reply: &str,
        replied_at_ms: i64,
    ) -> Result<bool> {
        let db = self.db()?;
        let workspace: Option<Option<String>> = db
            .query_row(
                "SELECT workspace_path FROM worker_runs JOIN worker_mailbox USING (run_id)
                 WHERE question_id = ?1 AND reply IS NULL",
                [question_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(workspace) = workspace else {
            return Ok(false);
        };
        self.load_workspace_secrets(workspace.as_deref())?;
        Ok(db.execute(
            "UPDATE worker_mailbox SET reply = ?2, replied_at_ms = ?3
             WHERE question_id = ?1 AND reply IS NULL",
            params![question_id, self.redactor.redact_str(reply), replied_at_ms],
        )? != 0)
    }

    pub fn get_pending_worker_question(&self, id: &WorkerRunId) -> Result<Option<WorkerQuestion>> {
        Ok(self
            .db()?
            .query_row(
                "SELECT question_id, prompt, created_at_ms FROM worker_mailbox
                 WHERE run_id = ?1 AND reply IS NULL",
                [&id.0],
                |row| {
                    Ok(WorkerQuestion {
                        question_id: row.get(0)?,
                        prompt: row.get(1)?,
                        created_at_ms: row.get(2)?,
                    })
                },
            )
            .optional()?)
    }
}
