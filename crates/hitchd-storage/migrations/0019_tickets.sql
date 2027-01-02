CREATE TABLE tickets (
    ticket_id TEXT PRIMARY KEY,
    host_node_id TEXT NOT NULL,
    display_seq INTEGER NOT NULL,
    project_id TEXT, mount_id TEXT, group_id TEXT REFERENCES bot_groups(group_id),
    parent_ticket_id TEXT REFERENCES tickets(ticket_id),
    root_ticket_id TEXT NOT NULL REFERENCES tickets(ticket_id),
    ticket_depth INTEGER NOT NULL DEFAULT 0 CHECK(ticket_depth BETWEEN 0 AND 2),
    origin_root_msg_id TEXT, origin_hold_id TEXT,
    creator_kind TEXT NOT NULL CHECK(creator_kind IN ('human','bot','direct')),
    creator_id TEXT NOT NULL, creator_node_id TEXT NOT NULL,
    assignee_kind TEXT NOT NULL DEFAULT 'unassigned' CHECK(assignee_kind IN ('unassigned','bot','human')),
    assignee_id TEXT, assignee_node_id TEXT,
    reviewer_kind TEXT NOT NULL DEFAULT 'none' CHECK(reviewer_kind IN ('none','bot','human')),
    reviewer_id TEXT, reviewer_node_id TEXT,
    claimed_by_id TEXT, claimed_at_ms INTEGER,
    delegation_chain_json TEXT NOT NULL DEFAULT '[]',
    title TEXT NOT NULL, description_md TEXT NOT NULL DEFAULT '', acceptance_md TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'task' CHECK(kind IN ('task','bug','review','research','ops')),
    priority TEXT NOT NULL DEFAULT 'p2' CHECK(priority IN ('p0','p1','p2','p3')),
    deps_json TEXT NOT NULL DEFAULT '[]',
    verify_commands_json TEXT NOT NULL DEFAULT '[]', allowed_paths_json TEXT NOT NULL DEFAULT '[]',
    delivery_mode TEXT NOT NULL DEFAULT 'keep_worktree' CHECK(delivery_mode IN ('keep_worktree','patch','commit')),
    require_heterogeneous_review INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK(status IN ('blocked','open','claimed','in_progress','in_review','rework','done','cancelled')),
    block_kind TEXT CHECK(block_kind IN ('deps','decision_gate','rework_exhausted','budget_exhausted','failure','manual')),
    blocked_reason TEXT, rework_count INTEGER NOT NULL DEFAULT 0, max_reworks INTEGER NOT NULL DEFAULT 3,
    revision INTEGER NOT NULL, host_seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
    linked_parent_thread_id TEXT, linked_orch_task_id TEXT, linked_run_id TEXT UNIQUE,
    active_proposal_id TEXT, latest_artifact_id TEXT, latest_verify_receipt_json TEXT, worktree_ref_json TEXT,
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, closed_at_ms INTEGER,
    UNIQUE(host_node_id,display_seq), UNIQUE(host_node_id,host_seq),
    UNIQUE(linked_parent_thread_id,linked_orch_task_id),
    CHECK((status='blocked')=(block_kind IS NOT NULL)),
    CHECK(reviewer_id IS NULL OR reviewer_id<>assignee_id)
);
CREATE INDEX tickets_room ON tickets(group_id,created_at_ms,ticket_id);
CREATE INDEX tickets_assigned ON tickets(status,assignee_id);
CREATE INDEX tickets_tree ON tickets(root_ticket_id,ticket_depth);

CREATE TABLE ticket_events (
    ticket_id TEXT NOT NULL REFERENCES tickets(ticket_id), seq INTEGER NOT NULL,
    host_node_id TEXT NOT NULL, host_seq INTEGER NOT NULL,
    event_kind TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL,
    actor_node_id TEXT NOT NULL, from_status TEXT, to_status TEXT NOT NULL,
    payload_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
    PRIMARY KEY(ticket_id,seq), UNIQUE(host_node_id,host_seq)
);
CREATE TRIGGER ticket_no_replace BEFORE INSERT ON ticket_events
WHEN EXISTS(SELECT 1 FROM ticket_events WHERE ticket_id=NEW.ticket_id AND seq=NEW.seq)
  OR EXISTS(SELECT 1 FROM ticket_events WHERE host_node_id=NEW.host_node_id AND host_seq=NEW.host_seq)
BEGIN
    SELECT RAISE(ABORT,'immutable ticket event');
END;
CREATE TRIGGER ticket_no_update BEFORE UPDATE ON ticket_events BEGIN
    SELECT RAISE(ABORT,'immutable ticket event');
END;
CREATE TRIGGER ticket_no_delete BEFORE DELETE ON ticket_events BEGIN
    SELECT RAISE(ABORT,'immutable ticket event');
END;

CREATE TABLE ticket_reviews (
    review_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(ticket_id),
    round INTEGER NOT NULL, reviewer_kind TEXT NOT NULL, reviewer_id TEXT NOT NULL, reviewer_node_id TEXT NOT NULL,
    executor_adapter_slot TEXT, reviewer_adapter_slot TEXT,
    verdict TEXT NOT NULL CHECK(verdict IN ('pending','approved','rejected')),
    verify_receipt_json TEXT, findings_md TEXT NOT NULL DEFAULT '',
    p0_count INTEGER NOT NULL DEFAULT 0, p1_count INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL, resolved_at_ms INTEGER, UNIQUE(ticket_id,round)
);
CREATE UNIQUE INDEX ticket_pending_review ON ticket_reviews(ticket_id) WHERE verdict='pending';

CREATE TABLE ticket_root_budgets (
    root_ticket_id TEXT PRIMARY KEY REFERENCES tickets(ticket_id), host_node_id TEXT NOT NULL,
    max_depth INTEGER NOT NULL DEFAULT 2 CHECK(max_depth BETWEEN 0 AND 2),
    max_total_subtickets INTEGER NOT NULL DEFAULT 12 CHECK(max_total_subtickets BETWEEN 0 AND 64),
    created_subtickets INTEGER NOT NULL DEFAULT 0 CHECK(created_subtickets BETWEEN 0 AND max_total_subtickets),
    max_total_hops INTEGER NOT NULL DEFAULT 24, hops_used INTEGER NOT NULL DEFAULT 0 CHECK(hops_used BETWEEN 0 AND max_total_hops),
    max_budget_usd REAL, spent_micros INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL
);
CREATE TABLE ticket_requests (
    origin_node_id TEXT NOT NULL, request_id TEXT NOT NULL, method TEXT NOT NULL,
    digest BLOB NOT NULL, receipt_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
    PRIMARY KEY(origin_node_id,request_id)
);
CREATE TABLE ticket_sync_cursors (
    peer_node_id TEXT PRIMARY KEY, last_host_seq INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
);
CREATE TABLE ticket_wakeups (
    ticket_id TEXT NOT NULL, event_seq INTEGER NOT NULL, target_bot_id TEXT NOT NULL,
    target_node_id TEXT NOT NULL, reason TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','delivered','expired')), retry_at_ms INTEGER NOT NULL,
    PRIMARY KEY(ticket_id,event_seq,target_bot_id),
    FOREIGN KEY(ticket_id,event_seq) REFERENCES ticket_events(ticket_id,seq)
);
CREATE INDEX ticket_wakeup_due ON ticket_wakeups(status,retry_at_ms);

DROP TRIGGER room_task_feedback;
DROP TRIGGER room_task_ready;
-- A missing creator leaves the legacy row unowned. Never promote the last editor to host.
WITH legacy AS (
    SELECT t.*, g.hold_id, coalesce((
        SELECT actor_node_id FROM mesh_oplog WHERE entity_kind='bot_group' AND op_action='upsert'
          AND entity_id=t.group_id AND coalesce(json_extract(payload_json,'$.last_hlc_key'),'')=''
        ORDER BY hlc_physical_ms,hlc_logical,actor_node_id LIMIT 1
    ),'') AS host FROM room_goal_tasks t LEFT JOIN bot_groups g USING(group_id)
), numbered AS (
    SELECT *,row_number() OVER(PARTITION BY host ORDER BY created_at_ms,task_id) AS n FROM legacy
)
INSERT INTO tickets(ticket_id,host_node_id,display_seq,group_id,root_ticket_id,origin_hold_id,
    creator_kind,creator_id,creator_node_id,assignee_kind,assignee_id,assignee_node_id,delegation_chain_json,
    title,description_md,deps_json,status,block_kind,revision,host_seq,
    linked_parent_thread_id,linked_orch_task_id,linked_run_id,created_at_ms,updated_at_ms,closed_at_ms)
SELECT task_id,host,n,group_id,task_id,hold_id,'human',host,host,
    CASE WHEN assignee_bot_id IS NULL THEN 'unassigned' ELSE 'bot' END,assignee_bot_id,assignee_node_id,
    CASE WHEN assignee_bot_id IS NULL THEN '[]' ELSE json_array(json_array(coalesce(assignee_node_id,host),assignee_bot_id)) END,
    title,description,deps_json,
    CASE status WHEN 'ready' THEN 'open' WHEN 'dispatched' THEN 'in_progress'
        WHEN 'succeeded' THEN 'done' WHEN 'failed' THEN 'blocked' ELSE status END,
    CASE status WHEN 'failed' THEN 'failure' WHEN 'blocked' THEN 'deps' END,
    revision,n,linked_parent_id,linked_task_id,linked_run_id,created_at_ms,updated_at_ms,
    CASE WHEN status IN ('succeeded','cancelled') THEN updated_at_ms END
FROM numbered;
UPDATE tickets SET latest_artifact_id=(
    SELECT json_extract(delivery,'$.artifact.artifact_id') FROM worker_deliveries WHERE run_id=tickets.linked_run_id
) WHERE linked_run_id IS NOT NULL;

-- Unverified deliveries can reference unrelated cached artifacts. Keep both mirror paths fenced.
CREATE VIEW ticket_verified_patches AS
    SELECT t.ticket_id,d.run_id,a.artifact_id FROM tickets t
    JOIN worker_deliveries d ON d.run_id=t.linked_run_id AND d.parent_thread_id=t.linked_parent_thread_id
        AND d.task_id=t.linked_orch_task_id
    JOIN worker_runs w ON w.run_id=d.run_id AND w.parent_thread_id=d.parent_thread_id
    JOIN run_artifacts a ON a.artifact_id=json_extract(d.delivery,'$.artifact.artifact_id')
        AND a.thread_id=d.parent_thread_id AND a.origin_node_id=w.node_id
        AND a.file_name=d.run_id||'.patch' AND a.mime_type='text/x-diff'
    WHERE json_extract(d.delivery,'$.verified')=1 AND json_extract(d.delivery,'$.retained')=0;

-- The trace index is the thread's issue_id. A shared parent keeps its first association.
CREATE TRIGGER ticket_link_issue AFTER INSERT ON ticket_events
WHEN EXISTS(SELECT 1 FROM tickets WHERE ticket_id=NEW.ticket_id AND linked_run_id IS NOT NULL) BEGIN
    UPDATE threads SET issue_id=NEW.ticket_id WHERE issue_id IS NULL AND thread_id IN (
        SELECT linked_parent_thread_id FROM tickets WHERE ticket_id=NEW.ticket_id
        UNION ALL SELECT w.thread_id FROM tickets t JOIN worker_runs w ON w.run_id=t.linked_run_id
            WHERE t.ticket_id=NEW.ticket_id
    );
    UPDATE run_artifacts SET issue_id=NEW.ticket_id WHERE issue_id IS NULL AND artifact_id=(
        SELECT artifact_id FROM ticket_verified_patches WHERE ticket_id=NEW.ticket_id
    );
END;
-- While retained, the dispatch verifier compares the entire immutable wire metadata.
CREATE TRIGGER ticket_patch_ack AFTER UPDATE OF delivery ON worker_deliveries
WHEN json_extract(NEW.delivery,'$.retained')=0 AND json_extract(NEW.delivery,'$.verified')=1 BEGIN
    UPDATE run_artifacts SET issue_id=(SELECT ticket_id FROM tickets WHERE linked_run_id=NEW.run_id)
        WHERE issue_id IS NULL AND artifact_id=(SELECT artifact_id FROM ticket_verified_patches WHERE run_id=NEW.run_id);
END;
INSERT INTO ticket_root_budgets(root_ticket_id,host_node_id,updated_at_ms)
    SELECT ticket_id,host_node_id,updated_at_ms FROM tickets;
INSERT INTO ticket_events
    SELECT ticket_id,1,host_node_id,host_seq,'created',creator_kind,creator_id,creator_node_id,
        NULL,status,'{}',created_at_ms FROM tickets;
DROP TABLE room_goal_tasks;

-- A retry replaces the Run, never the controller/task binding.
CREATE TRIGGER ticket_orchestration_feedback AFTER UPDATE OF status,run_id ON orchestration_tasks
WHEN NEW.status<>OLD.status OR NEW.run_id<>OLD.run_id BEGIN
    UPDATE tickets SET
        status=CASE NEW.status WHEN 'ready' THEN 'open' WHEN 'dispatched' THEN 'in_progress'
            WHEN 'succeeded' THEN 'done' WHEN 'failed' THEN 'blocked' ELSE NEW.status END,
        block_kind=CASE NEW.status WHEN 'blocked' THEN 'deps' WHEN 'failed' THEN 'failure' END,
        blocked_reason=NULL, linked_run_id=NEW.run_id,
        latest_artifact_id=(SELECT json_extract(delivery,'$.artifact.artifact_id') FROM worker_deliveries WHERE run_id=NEW.run_id),
        closed_at_ms=CASE WHEN NEW.status IN ('succeeded','cancelled') THEN CAST(unixepoch('subsec')*1000 AS INTEGER) END,
        revision=revision+1, updated_at_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE linked_parent_thread_id=NEW.parent_thread_id AND linked_orch_task_id=NEW.task_id
      AND status NOT IN ('done','cancelled','in_review','rework')
      AND (block_kind IS NULL OR block_kind IN ('deps','failure'));
END;

-- Only projections leave host_seq unchanged. Separate triggers work with recursive_triggers=OFF.
CREATE TRIGGER ticket_run_event AFTER UPDATE OF linked_run_id ON tickets
WHEN OLD.host_seq=NEW.host_seq AND OLD.revision<>NEW.revision
    AND NOT (OLD.block_kind IS 'deps' AND NEW.status='open') BEGIN
    INSERT INTO ticket_events SELECT NEW.ticket_id,
        (SELECT coalesce(max(seq),0)+1 FROM ticket_events WHERE ticket_id=NEW.ticket_id),
        NEW.host_node_id,(SELECT coalesce(max(host_seq),0)+1 FROM ticket_events WHERE host_node_id=NEW.host_node_id),
        'worker_feedback','direct',NEW.linked_parent_thread_id,NEW.host_node_id,
        OLD.status,NEW.status,json_object('run_id',NEW.linked_run_id),NEW.updated_at_ms;
END;
CREATE TRIGGER ticket_event_seq AFTER INSERT ON ticket_events BEGIN
    UPDATE tickets SET host_seq=NEW.host_seq WHERE ticket_id=NEW.ticket_id AND host_seq<>NEW.host_seq;
END;
CREATE TRIGGER ticket_dep_unblock AFTER INSERT ON ticket_events
WHEN NEW.to_status='done' AND NEW.from_status IS NOT 'done' BEGIN
    UPDATE tickets SET status='open',block_kind=NULL,blocked_reason=NULL,
        revision=revision+1,updated_at_ms=NEW.created_at_ms
    WHERE host_node_id=NEW.host_node_id AND status='blocked' AND block_kind='deps' AND deleted=0
      AND linked_run_id IS NULL
      AND EXISTS(SELECT 1 FROM json_each(tickets.deps_json) WHERE value=NEW.ticket_id)
      AND NOT EXISTS(SELECT 1 FROM json_each(tickets.deps_json) d
          LEFT JOIN tickets dep ON dep.ticket_id=d.value AND dep.host_node_id=NEW.host_node_id
          WHERE dep.status IS NOT 'done' OR dep.deleted<>0);
END;
CREATE TRIGGER ticket_unblocked_event AFTER UPDATE OF status ON tickets
WHEN OLD.block_kind='deps' AND NEW.status='open' AND OLD.host_seq=NEW.host_seq BEGIN
    INSERT INTO ticket_events SELECT NEW.ticket_id,
        (SELECT max(seq)+1 FROM ticket_events WHERE ticket_id=NEW.ticket_id),
        NEW.host_node_id,(SELECT max(host_seq)+1 FROM ticket_events WHERE host_node_id=NEW.host_node_id),
        'deps_ready','direct',NEW.host_node_id,NEW.host_node_id,OLD.status,NEW.status,'{}',NEW.updated_at_ms;
END;
