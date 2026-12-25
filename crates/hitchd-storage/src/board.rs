use crate::{Result, Storage, StorageError, threads::label};
use hitchd_protocol::{
    BoardColumnState, BoardComment, BoardIssue, CommentId, IssueId, MountId, ProfileId, ProjectId,
};
use rusqlite::{Row, params};
use serde_json::Value;

const ISSUES: &str = "SELECT issue_id, project_id, parent_issue_id, title, description_md,
    column_state, target_mount_id, blocked_by_json, assigned_profile, auto_retry_count,
    verify_receipt, last_hlc_key, deleted
    FROM board_issues WHERE deleted = 0";

const COMMENTS: &str = "SELECT comment_id, issue_id, author_kind, author_id, is_steer,
    body_md, artifacts_json, created_at_ms
    FROM board_comments";

fn issue_row(row: &Row<'_>) -> Result<BoardIssue> {
    Ok(BoardIssue {
        issue_id: IssueId(row.get(0)?),
        project_id: ProjectId(row.get(1)?),
        parent_issue_id: row.get::<_, Option<String>>(2)?.map(IssueId),
        title: row.get(3)?,
        description_md: row.get(4)?,
        column_state: serde_json::from_value(Value::String(row.get(5)?))?,
        target_mount_id: row.get::<_, Option<String>>(6)?.map(MountId),
        blocked_by: serde_json::from_str(&row.get::<_, String>(7)?)?,
        assigned_profile: row.get::<_, Option<String>>(8)?.map(ProfileId),
        auto_retry_count: row.get(9)?,
        verify_receipt: row
            .get::<_, Option<String>>(10)?
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?,
        last_hlc_key: row.get(11)?,
        deleted: row.get::<_, i64>(12)? != 0,
    })
}

fn comment_row(row: &Row<'_>) -> Result<BoardComment> {
    Ok(BoardComment {
        comment_id: CommentId(row.get(0)?),
        issue_id: IssueId(row.get(1)?),
        author_kind: serde_json::from_value(Value::String(row.get(2)?))?,
        author_id: row.get(3)?,
        is_steer: row.get::<_, i64>(4)? != 0,
        body_md: row.get(5)?,
        artifact_ids: serde_json::from_str(&row.get::<_, String>(6)?)?,
        created_at_ms: row.get(7)?,
    })
}

impl Storage {
    pub fn upsert_board_issue(&self, issue: &BoardIssue) -> Result<()> {
        let receipt = issue
            .verify_receipt
            .as_ref()
            .map(|r| self.redacted_json(r))
            .transpose()?;
        self.db()?.execute(
            "INSERT INTO board_issues
             (issue_id, project_id, parent_issue_id, title, description_md, column_state,
              target_mount_id, blocked_by_json, assigned_profile, auto_retry_count,
              verify_receipt, last_hlc_key, deleted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0)
             ON CONFLICT (issue_id) DO UPDATE SET
                project_id = excluded.project_id,
                parent_issue_id = excluded.parent_issue_id,
                title = excluded.title,
                description_md = excluded.description_md,
                column_state = excluded.column_state,
                target_mount_id = excluded.target_mount_id,
                blocked_by_json = excluded.blocked_by_json,
                assigned_profile = excluded.assigned_profile,
                auto_retry_count = excluded.auto_retry_count,
                verify_receipt = excluded.verify_receipt,
                last_hlc_key = excluded.last_hlc_key,
                deleted = 0",
            params![
                issue.issue_id.0,
                issue.project_id.0,
                issue.parent_issue_id.as_ref().map(|id| &id.0),
                self.redactor.redact_str(&issue.title),
                self.redactor.redact_str(&issue.description_md),
                label(issue.column_state)?,
                issue.target_mount_id.as_ref().map(|id| &id.0),
                serde_json::to_string(&issue.blocked_by)?,
                issue.assigned_profile.as_ref().map(|id| &id.0),
                issue.auto_retry_count,
                receipt,
                issue.last_hlc_key,
            ],
        )?;
        Ok(())
    }

    pub fn get_board_issue(&self, id: &IssueId) -> Result<Option<BoardIssue>> {
        self.db()?
            .prepare(&format!("{ISSUES} AND issue_id = ?1"))?
            .query_and_then([&id.0], issue_row)?
            .next()
            .transpose()
    }

    pub fn list_board_issues(
        &self,
        project_id: Option<&ProjectId>,
        column: Option<BoardColumnState>,
    ) -> Result<Vec<BoardIssue>> {
        let mut values: Vec<String> = Vec::new();
        let mut clauses = String::new();
        if let Some(pid) = project_id {
            values.push(pid.0.clone());
            clauses.push_str(&format!(" AND project_id = ?{}", values.len()));
        }
        if let Some(col) = column {
            values.push(label(col)?);
            clauses.push_str(&format!(" AND column_state = ?{}", values.len()));
        }
        self.db()?
            .prepare(&format!("{ISSUES}{clauses} ORDER BY issue_id ASC"))?
            .query_and_then(rusqlite::params_from_iter(values.iter()), issue_row)?
            .collect()
    }

    pub fn delete_board_issue(&self, id: &IssueId) -> Result<bool> {
        Ok(self.db()?.execute(
            "UPDATE board_issues SET deleted = 1 WHERE issue_id = ?1 AND deleted = 0",
            [&id.0],
        )? != 0)
    }

    /// Persist a redacted comment and return the committed record.
    pub fn insert_board_comment(&self, comment: &BoardComment) -> Result<BoardComment> {
        if self.redactor.sensitive_identifier(&comment.comment_id.0)
            || self.redactor.sensitive_identifier(&comment.issue_id.0)
        {
            return Err(StorageError::SensitiveIdentifier);
        }
        let mut stored = comment.clone();
        stored.body_md = self.redactor.redact_str(&comment.body_md);
        self.db()?.execute(
            "INSERT INTO board_comments
             (comment_id, issue_id, author_kind, author_id, is_steer, body_md,
              artifacts_json, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                stored.comment_id.0,
                stored.issue_id.0,
                label(stored.author_kind)?,
                stored.author_id,
                i64::from(stored.is_steer),
                stored.body_md,
                serde_json::to_string(&stored.artifact_ids)?,
                stored.created_at_ms,
            ],
        )?;
        Ok(stored)
    }

    pub fn list_board_comments(&self, issue_id: &IssueId) -> Result<Vec<BoardComment>> {
        self.db()?
            .prepare(&format!(
                "{COMMENTS} WHERE issue_id = ?1 ORDER BY created_at_ms ASC, comment_id ASC"
            ))?
            .query_and_then([&issue_id.0], comment_row)?
            .collect()
    }
}
