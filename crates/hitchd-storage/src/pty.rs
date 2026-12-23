use crate::{Result, Storage, StorageError, adapter_slot, parse_adapter_slot};
use hitchd_protocol::{
    AdapterKind, IssueId, MountId, NodeId, ProjectId, PtySessionId, UiSurfacePreferences,
};
use rusqlite::{OptionalExtension, Row, params};

// Only persist the session discriminator and slot, never the spawn payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PtySessionType {
    PlainShell,
    AgentTuiWorker(AdapterKind),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PtySessionStatus {
    Running,
    Exited {
        exit_code: Option<i32>,
        ended_at_ms: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PtySessionRecord {
    pub pty_id: PtySessionId,
    pub origin_node_id: NodeId,
    pub session_kind: PtySessionType,
    pub project_id: Option<ProjectId>,
    pub mount_id: Option<MountId>,
    pub issue_id: Option<IssueId>,
    pub title: String,
    pub cwd: String,
    pub command_line: String,
    pub cols: u16,
    pub rows: u16,
    pub status: PtySessionStatus,
    pub transcript_path: Option<String>,
    pub created_at_ms: i64,
}

const SESSIONS: &str = "SELECT pty_id, origin_node_id, session_kind, project_id, mount_id,
    issue_id, adapter_slot, title, cwd, command_line, cols, rows, status, exit_code,
    transcript_path, created_at_ms, ended_at_ms FROM pty_sessions";

fn session_row(row: &Row<'_>) -> Result<PtySessionRecord> {
    let kind: String = row.get(2)?;
    let session_kind = match (kind.as_str(), row.get(6)?) {
        ("plain_shell", None) => PtySessionType::PlainShell,
        ("agent_tui_worker", Some(slot)) => {
            PtySessionType::AgentTuiWorker(parse_adapter_slot(slot)?)
        }
        _ => return Err(StorageError::InvalidPtySession),
    };
    let state: String = row.get(12)?;
    let status = match (state.as_str(), row.get(13)?, row.get(16)?) {
        ("running", None, None) => PtySessionStatus::Running,
        ("exited", exit_code, Some(ended_at_ms)) => PtySessionStatus::Exited {
            exit_code,
            ended_at_ms,
        },
        _ => return Err(StorageError::InvalidPtySession),
    };
    Ok(PtySessionRecord {
        pty_id: PtySessionId(row.get(0)?),
        origin_node_id: NodeId(row.get(1)?),
        session_kind,
        project_id: row.get::<_, Option<String>>(3)?.map(ProjectId),
        mount_id: row.get::<_, Option<String>>(4)?.map(MountId),
        issue_id: row.get::<_, Option<String>>(5)?.map(IssueId),
        title: row.get(7)?,
        cwd: row.get(8)?,
        command_line: row.get(9)?,
        cols: row.get(10)?,
        rows: row.get(11)?,
        status,
        transcript_path: row.get(14)?,
        created_at_ms: row.get(15)?,
    })
}

impl Storage {
    pub fn get_workbench_preferences(&self) -> Result<UiSurfacePreferences> {
        let payload: Option<String> = self.db()?.query_row(
            "SELECT payload_json FROM workbench_preferences WHERE pref_key = 'ui_surface_defaults'",
            [],
            |row| row.get(0),
        ).optional()?;
        match payload {
            Some(json) => Ok(serde_json::from_str(&json)?),
            None => Ok(UiSurfacePreferences::default()),
        }
    }

    pub fn put_workbench_preferences(
        &self,
        prefs: &UiSurfacePreferences,
        last_hlc_key: &str,
        updated_at_ms: i64,
    ) -> Result<()> {
        if !prefs.terminal_line_height.is_finite() {
            return Err(StorageError::InvalidLineHeight);
        }
        self.db()?.execute(
            "INSERT INTO workbench_preferences (pref_key, payload_json, last_hlc_key, updated_at_ms)
             VALUES ('ui_surface_defaults', ?1, ?2, ?3)
             ON CONFLICT (pref_key) DO UPDATE SET payload_json = excluded.payload_json,
                last_hlc_key = excluded.last_hlc_key, updated_at_ms = excluded.updated_at_ms",
            params![serde_json::to_string(prefs)?, last_hlc_key, updated_at_ms],
        )?;
        Ok(())
    }

    pub fn upsert_pty_session(&self, record: &PtySessionRecord) -> Result<()> {
        let (kind, slot) = match &record.session_kind {
            PtySessionType::PlainShell => ("plain_shell", None),
            PtySessionType::AgentTuiWorker(adapter) => {
                ("agent_tui_worker", Some(adapter_slot(adapter)?))
            }
        };
        let (status, code, ended) = match record.status {
            PtySessionStatus::Running => ("running", None, None),
            PtySessionStatus::Exited {
                exit_code,
                ended_at_ms,
            } => ("exited", exit_code, Some(ended_at_ms)),
        };
        self.db()?.execute(
            "INSERT INTO pty_sessions
             (pty_id, origin_node_id, session_kind, project_id, mount_id, issue_id, adapter_slot,
              title, cwd, command_line, cols, rows, status, exit_code, transcript_path, created_at_ms, ended_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT (pty_id) DO UPDATE SET
                origin_node_id = excluded.origin_node_id, session_kind = excluded.session_kind,
                project_id = excluded.project_id, mount_id = excluded.mount_id, issue_id = excluded.issue_id,
                adapter_slot = excluded.adapter_slot, title = excluded.title, cwd = excluded.cwd,
                command_line = excluded.command_line, cols = excluded.cols, rows = excluded.rows,
                status = excluded.status, exit_code = excluded.exit_code, transcript_path = excluded.transcript_path,
                created_at_ms = excluded.created_at_ms, ended_at_ms = excluded.ended_at_ms",
            params![
                record.pty_id.0, record.origin_node_id.0, kind,
                record.project_id.as_ref().map(|id| &id.0),
                record.mount_id.as_ref().map(|id| &id.0),
                record.issue_id.as_ref().map(|id| &id.0),
                slot, self.redactor.redact_str(&record.title), record.cwd,
                self.redactor.redact_str(&record.command_line), record.cols, record.rows,
                status, code, record.transcript_path, record.created_at_ms, ended,
            ],
        )?;
        Ok(())
    }

    pub fn get_pty_session(&self, pty_id: &PtySessionId) -> Result<Option<PtySessionRecord>> {
        self.db()?
            .prepare(&format!("{SESSIONS} WHERE pty_id = ?1"))?
            .query_and_then([&pty_id.0], session_row)?
            .next()
            .transpose()
    }

    pub fn list_pty_sessions(
        &self,
        project_id: Option<&ProjectId>,
        running_only: bool,
    ) -> Result<Vec<PtySessionRecord>> {
        let filter = match (project_id, running_only) {
            (Some(_), true) => "WHERE project_id = ?1 AND status = 'running'",
            (Some(_), false) => "WHERE project_id = ?1",
            (None, true) => "WHERE status = 'running'",
            (None, false) => "",
        };
        self.db()?
            .prepare(&format!(
                "{SESSIONS} {filter} ORDER BY created_at_ms DESC, pty_id"
            ))?
            .query_and_then(
                rusqlite::params_from_iter(project_id.map(|id| &id.0)),
                session_row,
            )?
            .collect()
    }

    pub fn mark_pty_session_exited(
        &self,
        pty_id: &PtySessionId,
        exit_code: Option<i32>,
        ended_at_ms: i64,
    ) -> Result<()> {
        let count = self.db()?.execute(
            "UPDATE pty_sessions SET status = 'exited', exit_code = ?2, ended_at_ms = ?3 WHERE pty_id = ?1",
            params![pty_id.0, exit_code, ended_at_ms],
        )?;
        if count == 0 {
            return Err(StorageError::PtySessionNotFound);
        }
        Ok(())
    }

    pub fn delete_pty_session(&self, pty_id: &PtySessionId) -> Result<()> {
        self.db()?
            .execute("DELETE FROM pty_sessions WHERE pty_id = ?1", [&pty_id.0])?;
        Ok(())
    }
}
