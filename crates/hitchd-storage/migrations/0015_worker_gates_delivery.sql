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
WITH runs(run_id,mount_id,peer,parent) AS (
    SELECT run_id,json_extract(spec,'$.mount'),node_id,parent_thread_id FROM orchestration_tasks
    UNION ALL
    SELECT run_id,mount_id,controller_node_id,json_extract(order_json,'$.spec.parent') FROM worker_dispatches
), scoped AS (
    SELECT runs.*, CASE WHEN parent GLOB 'chat_?*_?*_*'
        THEN substr(parent,6,instr(substr(parent,6),'_')-1) END AS component
    FROM runs JOIN worker_runs USING(run_id)
    WHERE runs.mount_id IS NULL OR EXISTS(
        SELECT 1 FROM project_mounts m WHERE m.mount_id=runs.mount_id AND m.deleted=0)
)
INSERT OR IGNORE INTO worker_scopes(run_id,mount_id,peer,controller)
SELECT run_id,mount_id,peer,CASE WHEN component GLOB '~*'
    THEN CAST(unhex(substr(component,2)) AS TEXT) ELSE component END
FROM scoped;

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
