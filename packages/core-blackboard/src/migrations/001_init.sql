CREATE TABLE tasks (
  id                TEXT PRIMARY KEY,
  parent_task_id    TEXT REFERENCES tasks(id),
  title             TEXT NOT NULL,
  goal_md           TEXT NOT NULL,
  playbook_id       TEXT,
  current_stage     TEXT NOT NULL DEFAULT 'init',
  status            TEXT NOT NULL CHECK (status IN (
                      'queued', 'running', 'awaiting_approval',
                      'blocked', 'completed', 'failed', 'cancelled'
                    )),
  assigned_role_id  TEXT,
  repo_path         TEXT,
  worktree_path     TEXT,
  branch_name       TEXT,
  created_by        TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE runs (
  id                   TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(id),
  role_id              TEXT NOT NULL,
  node_id              TEXT NOT NULL,
  driver_type          TEXT NOT NULL,
  cli_preset           TEXT,
  external_session_id  TEXT,
  compiled_config_hash TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN (
                         'starting', 'running', 'paused', 'succeeded', 'failed', 'aborted'
                       )),
  usage_json           TEXT,
  cost_usd             REAL DEFAULT 0,
  error_summary        TEXT,
  started_at           INTEGER NOT NULL,
  ended_at             INTEGER
);

CREATE TABLE artifacts (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id),
  run_id           TEXT REFERENCES runs(id),
  kind             TEXT NOT NULL CHECK (kind IN (
                     'plan', 'diff_summary', 'review_report',
                     'handoff_note', 'test_log', 'file_ref'
                   )),
  title            TEXT NOT NULL,
  content_md       TEXT NOT NULL,
  metadata_json    TEXT,
  version          INTEGER NOT NULL DEFAULT 1,
  created_by_role  TEXT NOT NULL,
  created_at       INTEGER NOT NULL
);

CREATE TABLE approvals (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id),
  run_id           TEXT REFERENCES runs(id),
  source           TEXT NOT NULL CHECK (source IN (
                     'acp_permission', 'playbook_gate', 'main_agent_tool'
                   )),
  action_summary   TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN (
                     'pending', 'approved', 'rejected', 'expired'
                   )),
  decision_note    TEXT,
  decided_via      TEXT,
  created_at       INTEGER NOT NULL,
  decided_at       INTEGER
);

CREATE TABLE events (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id          TEXT,
  run_id           TEXT,
  event_type       TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  created_at       INTEGER NOT NULL
);

CREATE INDEX idx_tasks_status ON tasks(status, updated_at);
CREATE INDEX idx_artifacts_task ON artifacts(task_id, kind, version);
CREATE INDEX idx_approvals_pending ON approvals(status) WHERE status = 'pending';
CREATE INDEX idx_events_task_seq ON events(task_id, seq);
