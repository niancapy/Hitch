DROP TABLE IF EXISTS board_comments;
DROP TABLE IF EXISTS board_issues;

-- Storage::open disables foreign keys before BEGIN to avoid cascading thread deletions.
CREATE TABLE threads_new (
    thread_id        TEXT PRIMARY KEY,
    origin_node_id   TEXT NOT NULL,
    trace_id         TEXT NOT NULL,
    thread_kind      TEXT NOT NULL,                    -- 'direct' | 'bot_home' | 'worker_run'
    project_id       TEXT,
    issue_id         TEXT,
    bot_id           TEXT,
    adapter_slot     TEXT NOT NULL,                    -- 'builtin_pi' | 'system_pi' | 'codex' | 'antigravity' | 'claude' | ...
    ext_session_id   TEXT,
    workspace_path   TEXT,
    last_seq         INTEGER NOT NULL DEFAULT 0,
    status           TEXT NOT NULL,
    created_at_ms    INTEGER NOT NULL,
    updated_at_ms    INTEGER NOT NULL,
    permission_mode TEXT NOT NULL DEFAULT 'ask' CHECK (permission_mode IN ('ask', 'auto', 'full_access'))
);

INSERT INTO threads_new (
    thread_id, origin_node_id, trace_id, thread_kind, project_id, issue_id, bot_id,
    adapter_slot, ext_session_id, workspace_path, last_seq, status, created_at_ms,
    updated_at_ms, permission_mode
)
SELECT thread_id, origin_node_id, trace_id, thread_kind, project_id, issue_id, bot_id,
       adapter_slot, ext_session_id, workspace_path, last_seq, status, created_at_ms,
       updated_at_ms, CASE permission_mode WHEN 'read_only' THEN 'ask' ELSE permission_mode END
FROM threads;

DROP TABLE threads;
ALTER TABLE threads_new RENAME TO threads;
