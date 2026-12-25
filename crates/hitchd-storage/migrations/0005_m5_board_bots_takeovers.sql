ALTER TABLE bots ADD COLUMN sleep_status TEXT NOT NULL DEFAULT 'awake';
ALTER TABLE bots ADD COLUMN last_active_at_ms INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_project_mounts_project
    ON project_mounts (project_id, deleted);
CREATE INDEX IF NOT EXISTS idx_board_issues_project_col
    ON board_issues (project_id, column_state, deleted);
CREATE INDEX IF NOT EXISTS idx_board_comments_issue
    ON board_comments (issue_id, created_at_ms ASC, comment_id ASC);
CREATE INDEX IF NOT EXISTS idx_project_takeovers_project_bot
    ON project_takeovers (project_id, bot_id, active);
