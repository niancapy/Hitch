CREATE TABLE IF NOT EXISTS thread_message_queue (
    queue_id           TEXT PRIMARY KEY,
    thread_id          TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    position           INTEGER NOT NULL CHECK (position >= 0),
    text               TEXT NOT NULL,
    frozen_config_json TEXT NOT NULL DEFAULT '{}',
    attachments_json   TEXT NOT NULL DEFAULT '[]',
    status             TEXT NOT NULL CHECK (status IN ('queued', 'dispatched', 'cancelled')),
    created_at_ms      INTEGER NOT NULL,
    updated_at_ms      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_thread_message_queue_thread_status_pos
    ON thread_message_queue (thread_id, status, position ASC, queue_id ASC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_message_queue_thread_pos
    ON thread_message_queue (thread_id, position);

CREATE TABLE IF NOT EXISTS interrupted_turn_continuations (
    thread_id            TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    interrupted_turn_id  TEXT NOT NULL,
    continuation_turn_id TEXT,
    attempt_count        INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0 AND attempt_count <= 1),
    status               TEXT NOT NULL CHECK (status IN ('pending', 'dispatched', 'cancelled', 'exhausted')),
    cancel_reason        TEXT,
    created_at_ms        INTEGER NOT NULL,
    updated_at_ms        INTEGER NOT NULL,
    UNIQUE (thread_id, interrupted_turn_id)
);

CREATE INDEX IF NOT EXISTS idx_turn_continuations_status
    ON interrupted_turn_continuations (status, created_at_ms ASC, thread_id ASC);

CREATE INDEX IF NOT EXISTS idx_turn_continuations_continuation_turn
    ON interrupted_turn_continuations (thread_id, continuation_turn_id)
    WHERE continuation_turn_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS acp_capability_cache (
    adapter_slot              TEXT PRIMARY KEY,
    capability_source_version TEXT NOT NULL,
    models_json               TEXT NOT NULL DEFAULT '[]',
    modes_json                TEXT NOT NULL DEFAULT '[]',
    has_model_select          INTEGER NOT NULL DEFAULT 0 CHECK (has_model_select IN (0, 1)),
    authority                 TEXT NOT NULL CHECK (authority IN ('authoritative', 'degraded')),
    stale_reason              TEXT,
    probed_at_ms              INTEGER NOT NULL
);
