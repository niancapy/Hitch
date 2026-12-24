CREATE TABLE IF NOT EXISTS worker_profiles (
    profile_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    primary_adapter_json TEXT NOT NULL,
    default_node_id TEXT,
    default_model TEXT,
    default_effort TEXT,
    system_prompt_prefix TEXT,
    fallback_chain_json TEXT NOT NULL DEFAULT '[]',
    max_turn_budget_usd REAL,
    updated_at_ms INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS quota_cooldowns (
    node_id TEXT NOT NULL,
    adapter_key TEXT NOT NULL,
    adapter_json TEXT NOT NULL,
    reset_at_ms INTEGER NOT NULL,
    reason TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (node_id, adapter_key)
);

CREATE TABLE IF NOT EXISTS worker_runs (
    run_id TEXT PRIMARY KEY,
    parent_thread_id TEXT,
    thread_id TEXT NOT NULL,
    profile_id TEXT,
    node_id TEXT NOT NULL,
    adapter_json TEXT NOT NULL,
    depth INTEGER NOT NULL,
    status TEXT NOT NULL,
    workspace_path TEXT,
    report_json TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_mailbox (
    question_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES worker_runs(run_id) ON DELETE CASCADE,
    prompt TEXT NOT NULL,
    reply TEXT,
    created_at_ms INTEGER NOT NULL,
    replied_at_ms INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_pending
    ON worker_mailbox(run_id) WHERE reply IS NULL;

CREATE TABLE IF NOT EXISTS arena_sessions (
    arena_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    source_repo_path TEXT NOT NULL,
    base_ref TEXT NOT NULL,
    candidates_json TEXT NOT NULL,
    adopted_candidate_id TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
);
