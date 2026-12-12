CREATE TABLE chat_sessions (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, role_id TEXT NOT NULL, node_id TEXT NOT NULL,
  driver TEXT NOT NULL CHECK(driver IN ('pi','acp')), cli_preset TEXT, cwd TEXT NOT NULL,
  external_session_id TEXT, model_id TEXT, mode_id TEXT,
  attention_state TEXT NOT NULL CHECK(attention_state IN ('blocked','working','done','idle')),
  unread_count INTEGER NOT NULL CHECK(unread_count >= 0), queued_prompts_json TEXT NOT NULL,
  promoted_task_id TEXT, archived INTEGER NOT NULL CHECK(archived IN (0,1)),
  last_read_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('user','assistant')), content_md TEXT NOT NULL,
  blocks_json TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX idx_chat_sessions_attention ON chat_sessions(archived, attention_state, updated_at DESC);
CREATE INDEX idx_chat_messages_session ON chat_messages(session_id, created_at ASC);
