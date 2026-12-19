CREATE TABLE bots (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK(version > 0),
  name TEXT NOT NULL,
  role_id TEXT NOT NULL,
  projects TEXT NOT NULL CHECK(json_valid(projects) AND json_type(projects) = 'array'),
  instructions TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  auto_review INTEGER NOT NULL CHECK(auto_review IN (0, 1))
);

CREATE TABLE board_cards (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK(version > 0),
  title TEXT NOT NULL,
  goal_md TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  bot_id TEXT REFERENCES bots(id),
  status TEXT NOT NULL CHECK(status IN (
    'backlog', 'todo', 'in_progress', 'in_review', 'reviewing', 'changes_requested', 'done', 'blocked'
  )),
  task_id TEXT UNIQUE REFERENCES tasks(id),
  note TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_events_stage_signal ON events(run_id, seq) WHERE event_type = 'stage_signal';
