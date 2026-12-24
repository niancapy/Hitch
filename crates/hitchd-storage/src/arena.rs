use crate::{Result, Storage};
use hitchd_protocol::{ArenaId, ArenaSession};
use rusqlite::{Row, params};

const ARENA_SESSIONS: &str =
    "SELECT arena_id, title, prompt, source_repo_path, base_ref, candidates_json,
    adopted_candidate_id, created_at_ms, updated_at_ms
    FROM arena_sessions WHERE deleted = 0";

fn arena_row(row: &Row<'_>) -> Result<ArenaSession> {
    Ok(ArenaSession {
        arena_id: ArenaId(row.get(0)?),
        title: row.get(1)?,
        prompt: row.get(2)?,
        source_repo_path: row.get(3)?,
        base_ref: row.get(4)?,
        candidates: serde_json::from_str(&row.get::<_, String>(5)?)?,
        adopted_candidate_id: row.get(6)?,
        created_at_ms: row.get(7)?,
        updated_at_ms: row.get(8)?,
    })
}

impl Storage {
    pub fn upsert_arena_session(&self, arena: &ArenaSession) -> Result<()> {
        self.load_workspace_secrets(Some(&arena.source_repo_path))?;
        let candidates = self.redacted_json(&arena.candidates)?;
        self.db()?.execute(
            "INSERT INTO arena_sessions
             (arena_id, title, prompt, source_repo_path, base_ref, candidates_json,
              adopted_candidate_id, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (arena_id) DO UPDATE SET
                title = excluded.title, prompt = excluded.prompt,
                source_repo_path = excluded.source_repo_path, base_ref = excluded.base_ref,
                candidates_json = excluded.candidates_json,
                adopted_candidate_id = excluded.adopted_candidate_id,
                updated_at_ms = excluded.updated_at_ms,
                deleted = 0",
            params![
                arena.arena_id.0,
                self.redactor.redact_str(&arena.title),
                self.redactor.redact_str(&arena.prompt),
                arena.source_repo_path,
                arena.base_ref,
                candidates,
                arena.adopted_candidate_id,
                arena.created_at_ms,
                arena.updated_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn get_arena_session(&self, id: &ArenaId) -> Result<Option<ArenaSession>> {
        self.db()?
            .prepare(&format!("{ARENA_SESSIONS} AND arena_id = ?1"))?
            .query_and_then([&id.0], arena_row)?
            .next()
            .transpose()
    }

    pub fn list_arena_sessions(&self) -> Result<Vec<ArenaSession>> {
        self.db()?
            .prepare(&format!(
                "{ARENA_SESSIONS} ORDER BY updated_at_ms DESC, arena_id"
            ))?
            .query_and_then([], arena_row)?
            .collect()
    }

    pub fn delete_arena_session(&self, id: &ArenaId) -> Result<bool> {
        Ok(self.db()?.execute(
            "UPDATE arena_sessions SET deleted = 1 WHERE arena_id = ?1 AND deleted = 0",
            [&id.0],
        )? != 0)
    }
}
