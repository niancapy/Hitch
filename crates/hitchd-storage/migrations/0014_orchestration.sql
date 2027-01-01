CREATE TABLE IF NOT EXISTS parent_wakeup_batches (
    parent_thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    batch_id TEXT NOT NULL,
    hold INTEGER NOT NULL DEFAULT 0,
    watermarks TEXT,
    turn_id TEXT,
    PRIMARY KEY(parent_thread_id,batch_id)
);

CREATE TABLE IF NOT EXISTS orchestration_tasks (
    parent_thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    deps_json TEXT NOT NULL,
    spec TEXT NOT NULL,
    node_id TEXT NOT NULL,
    dispatch_id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    reason TEXT,
    attempt INTEGER NOT NULL DEFAULT 1,
    failure_streak INTEGER NOT NULL DEFAULT 0,
    circuit_broken INTEGER NOT NULL DEFAULT 0,
    reachability TEXT NOT NULL DEFAULT 'reachable',
    hold INTEGER NOT NULL DEFAULT 0,
    accepted INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(parent_thread_id,task_id)
);
CREATE INDEX IF NOT EXISTS orchestration_due ON orchestration_tasks(status,hold,retry_at);

CREATE TABLE IF NOT EXISTS worker_dispatches (
    controller_node_id TEXT NOT NULL,
    dispatch_id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL UNIQUE,
    digest TEXT NOT NULL,
    order_json TEXT NOT NULL,
    state TEXT NOT NULL,
    turn INTEGER NOT NULL DEFAULT 1,
    explicit_report TEXT,
    mount_id TEXT,
    lease_epoch INTEGER,
    tree_identity TEXT,
    retry_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(controller_node_id,dispatch_id)
);
CREATE INDEX IF NOT EXISTS worker_queue ON worker_dispatches(state,retry_at);

CREATE TABLE IF NOT EXISTS worker_feedback_outbox (
    exec_node_id TEXT NOT NULL,
    dispatch_id TEXT NOT NULL REFERENCES worker_dispatches(dispatch_id),
    seq INTEGER NOT NULL,
    run_id TEXT NOT NULL,
    turn INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    owed INTEGER NOT NULL DEFAULT 1,
    retry_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(exec_node_id,dispatch_id,seq),
    UNIQUE(run_id,turn,kind)
);
CREATE INDEX IF NOT EXISTS worker_unsent ON worker_feedback_outbox(retry_at,dispatch_id,seq) WHERE owed=1;

CREATE TABLE IF NOT EXISTS worker_feedback_inbox (
    parent_thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    exec_node_id TEXT NOT NULL,
    dispatch_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    payload TEXT NOT NULL,
    applied INTEGER NOT NULL DEFAULT 0,
    owed INTEGER NOT NULL DEFAULT 0,
    received_at INTEGER NOT NULL,
    PRIMARY KEY(exec_node_id,dispatch_id,seq)
);
CREATE INDEX IF NOT EXISTS worker_pending ON worker_feedback_inbox(parent_thread_id,received_at) WHERE owed=1;

-- The same fence must reach the parent after a live shutdown failure or crash recovery.
CREATE TRIGGER IF NOT EXISTS report_unverified_exit AFTER UPDATE OF state ON worker_dispatches
WHEN NEW.state='unverifiable' AND OLD.state<>'unverifiable'
BEGIN
    INSERT INTO worker_feedback_outbox(exec_node_id,dispatch_id,seq,run_id,turn,kind,payload)
    VALUES((SELECT node_id FROM worker_runs WHERE run_id=NEW.run_id), NEW.dispatch_id,
           (SELECT coalesce(max(seq),0)+1 FROM worker_feedback_outbox WHERE dispatch_id=NEW.dispatch_id),
           NEW.run_id,NEW.turn,'unverifiable',json_object('unverifiable',NEW.run_id));
END;

CREATE VIEW IF NOT EXISTS idle_worker_parents AS
    SELECT i.parent_thread_id, min(i.received_at) AS first_pending
    FROM worker_feedback_inbox i
    JOIN parent_wakeup_batches b ON b.parent_thread_id=i.parent_thread_id AND b.batch_id=''
    JOIN threads t ON t.thread_id=i.parent_thread_id
    WHERE i.owed=1 AND b.hold=0 AND t.status NOT IN ('running','awaiting_permission')
    GROUP BY i.parent_thread_id;

-- The existing event writer owns redaction, sequence allocation and post-commit broadcast.
CREATE TRIGGER IF NOT EXISTS accept_worker_feedback AFTER INSERT ON thread_events
WHEN NEW.event_kind='turn_started' AND json_extract(NEW.payload_json,'$.source')='worker_feedback'
BEGIN
    SELECT RAISE(ABORT,'worker feedback deferred') WHERE
        EXISTS(SELECT 1 FROM thread_message_queue WHERE thread_id=NEW.thread_id AND status='queued')
        OR NOT EXISTS(SELECT 1 FROM parent_wakeup_batches WHERE parent_thread_id=NEW.thread_id
                      AND batch_id='' AND hold=0)
        OR NOT EXISTS(SELECT 1 FROM threads WHERE thread_id=NEW.thread_id AND thread_kind='direct'
                      AND status NOT IN ('running','awaiting_permission'));
    INSERT INTO parent_wakeup_batches(parent_thread_id,batch_id,watermarks,turn_id)
        VALUES(NEW.thread_id,json_extract(NEW.payload_json,'$.batch_id'),
               json_extract(NEW.payload_json,'$.watermarks'),NEW.turn_id);
    UPDATE worker_feedback_inbox SET owed=0
        WHERE parent_thread_id=NEW.thread_id AND owed=1 AND applied=1
        AND seq <= (SELECT value FROM json_each(NEW.payload_json,'$.watermarks') WHERE key=dispatch_id);
    SELECT RAISE(ABORT,'empty worker batch') WHERE changes()=0;
    UPDATE threads SET status='running' WHERE thread_id=NEW.thread_id;
END;

-- Never let expiry alone transfer an unresolved writer's fence.
CREATE TRIGGER IF NOT EXISTS protect_worker_fence BEFORE UPDATE ON mount_exclusive_leases
WHEN (NEW.holder_run_id<>OLD.holder_run_id OR NEW.lease_epoch<>OLD.lease_epoch)
AND EXISTS(SELECT 1 FROM worker_dispatches WHERE mount_id=OLD.mount_id
    AND 'worker-'||run_id=OLD.holder_run_id AND lease_epoch=OLD.lease_epoch
    AND state IN ('running','unverifiable','stopping','suspending'))
BEGIN
    SELECT RAISE(ABORT,'worker exit unverified');
END;
