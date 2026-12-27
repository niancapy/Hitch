CREATE TABLE IF NOT EXISTS needs_you_proposals (
    proposal_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('bot_draft_confirm', 'takeover_confirm', 'decision_gate')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
    proposer_bot_id TEXT,
    thread_id TEXT NOT NULL,
    project_id TEXT,
    payload_json TEXT NOT NULL,
    resolution_json TEXT,
    result_json TEXT,
    created_at_ms INTEGER NOT NULL,
    resolved_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_needs_you_proposals_status_time
    ON needs_you_proposals (status, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_needs_you_proposals_thread
    ON needs_you_proposals (thread_id, status);
