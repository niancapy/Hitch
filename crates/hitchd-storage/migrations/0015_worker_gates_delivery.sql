CREATE TABLE IF NOT EXISTS worker_gates (
    run_id TEXT NOT NULL REFERENCES worker_runs(run_id) ON DELETE CASCADE,
    content_id TEXT NOT NULL,
    card TEXT NOT NULL,
    mount_scope TEXT,
    answer TEXT,
    PRIMARY KEY(run_id,content_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS worker_gate_pending ON worker_gates(run_id) WHERE answer IS NULL;

CREATE TABLE IF NOT EXISTS worker_deliveries (
    run_id TEXT PRIMARY KEY REFERENCES worker_runs(run_id) ON DELETE CASCADE,
    parent_thread_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    delivery TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS worker_delivery_task ON worker_deliveries(parent_thread_id,task_id);
