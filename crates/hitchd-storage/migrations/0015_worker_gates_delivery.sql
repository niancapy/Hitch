CREATE TABLE IF NOT EXISTS worker_gates (
    run_id TEXT NOT NULL REFERENCES worker_runs(run_id) ON DELETE CASCADE,
    content_id TEXT NOT NULL,
    card TEXT NOT NULL,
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

CREATE TABLE IF NOT EXISTS worker_scopes (
    run_id TEXT PRIMARY KEY REFERENCES worker_runs(run_id) ON DELETE CASCADE,
    mount_id TEXT REFERENCES project_mounts(mount_id) ON DELETE CASCADE,
    peer TEXT,
    controller TEXT,
    root_hash TEXT
);

-- A suspended v14 question has no live permission handle. Bind the root on resume.
INSERT INTO worker_scopes(run_id,mount_id,peer)
SELECT t.run_id, json_extract(t.spec,'$.mount'),t.node_id FROM orchestration_tasks t
JOIN worker_runs r USING(run_id)
WHERE json_extract(t.spec,'$.mount') IS NULL OR EXISTS(
    SELECT 1 FROM project_mounts WHERE mount_id=json_extract(t.spec,'$.mount') AND deleted=0);
INSERT OR IGNORE INTO worker_scopes(run_id,mount_id,peer)
SELECT d.run_id,d.mount_id,d.controller_node_id FROM worker_dispatches d
JOIN worker_runs r USING(run_id)
WHERE d.mount_id IS NULL OR EXISTS(
    SELECT 1 FROM project_mounts WHERE mount_id=d.mount_id AND deleted=0);

-- Recreating an identical mount or pairing must never restore a previous grant.
CREATE TRIGGER IF NOT EXISTS revoke_worker_mount AFTER UPDATE ON project_mounts
WHEN NEW.deleted OR OLD.local_path<>NEW.local_path OR OLD.project_id<>NEW.project_id
  OR OLD.node_id<>NEW.node_id OR OLD.strategy_kind<>NEW.strategy_kind
  OR OLD.strategy_json<>NEW.strategy_json OR OLD.last_hlc_key<>NEW.last_hlc_key
BEGIN
    DELETE FROM worker_scopes WHERE mount_id=OLD.mount_id;
END;
CREATE TRIGGER IF NOT EXISTS revoke_worker_pair AFTER DELETE ON mesh_peers
BEGIN
    DELETE FROM worker_scopes WHERE peer=OLD.peer_node_id OR controller=OLD.peer_node_id;
END;
