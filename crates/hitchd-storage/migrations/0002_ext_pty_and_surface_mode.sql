-- hitchd stores UI preferences separately from local terminal metadata.
CREATE TABLE IF NOT EXISTS workbench_preferences (
    pref_key         TEXT PRIMARY KEY,                 -- 'ui_surface_defaults'
    payload_json     TEXT NOT NULL,                    -- UiSurfacePreferences
    last_hlc_key     TEXT NOT NULL,
    updated_at_ms    INTEGER NOT NULL
);

-- Screen bytes stay in the bounded hitchd-pty memory buffer.
CREATE TABLE IF NOT EXISTS pty_sessions (
    pty_id           TEXT PRIMARY KEY,                 -- UUIDv7
    origin_node_id   TEXT NOT NULL,                    -- 实际运行该 PTY 进程的设备 NodeId
    session_kind     TEXT NOT NULL,                    -- 'plain_shell' | 'agent_tui_worker'
    project_id       TEXT,                             -- 可选关联的工程
    mount_id         TEXT,                             -- 可选关联的工程挂载点
    issue_id         TEXT,                             -- 可选关联的看板卡片
    adapter_slot     TEXT,                             -- 若为 agent_tui_worker: 'codex' | 'antigravity' | 'claude' | 'builtin_pi' | 'system_pi'
    title            TEXT NOT NULL,
    cwd              TEXT NOT NULL,
    command_line     TEXT NOT NULL,
    cols             INTEGER NOT NULL DEFAULT 120,
    rows             INTEGER NOT NULL DEFAULT 32,
    status           TEXT NOT NULL,                    -- 'running' | 'exited'
    exit_code        INTEGER,
    transcript_path  TEXT,                             -- 可选：会话结束时归档的脱敏日志文件路径
    created_at_ms    INTEGER NOT NULL,
    ended_at_ms      INTEGER
);

CREATE INDEX IF NOT EXISTS idx_pty_project ON pty_sessions (project_id, status);
