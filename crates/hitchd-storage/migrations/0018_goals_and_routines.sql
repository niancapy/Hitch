CREATE TABLE room_goals (
    group_id TEXT PRIMARY KEY REFERENCES bot_groups(group_id),
    goal_md TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE room_goal_tasks (
    task_id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES bot_groups(group_id),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('blocked','ready','dispatched','succeeded','failed','cancelled')),
    assignee_bot_id TEXT,
    assignee_node_id TEXT,
    deps_json TEXT NOT NULL,
    linked_parent_id TEXT,
    linked_task_id TEXT,
    linked_run_id TEXT UNIQUE,
    revision INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    UNIQUE(linked_parent_id,linked_task_id)
);
CREATE INDEX room_tasks_group ON room_goal_tasks(group_id,created_at_ms,task_id);
CREATE INDEX room_creator ON mesh_oplog(entity_id,hlc_physical_ms,hlc_logical,actor_node_id)
    WHERE entity_kind='bot_group' AND op_action='upsert';

-- Startup retries change run_id. The parent and task remain stable.
CREATE TRIGGER room_task_feedback AFTER UPDATE OF status,run_id ON orchestration_tasks
WHEN NEW.status<>OLD.status OR NEW.run_id<>OLD.run_id BEGIN
    UPDATE room_goal_tasks SET status=NEW.status,linked_run_id=NEW.run_id,
        revision=revision+1,updated_at_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE linked_parent_id=NEW.parent_thread_id AND linked_task_id=NEW.task_id
        AND (status<>NEW.status OR linked_run_id<>NEW.run_id);
END;

CREATE TRIGGER room_task_ready AFTER UPDATE OF status ON room_goal_tasks
WHEN NEW.status='succeeded' AND OLD.status<>'succeeded' BEGIN
    UPDATE room_goal_tasks SET status='ready',revision=revision+1,updated_at_ms=NEW.updated_at_ms
    WHERE group_id=NEW.group_id AND status='blocked' AND linked_run_id IS NULL
        AND EXISTS(SELECT 1 FROM json_each(room_goal_tasks.deps_json) WHERE value=NEW.task_id)
        AND NOT EXISTS(SELECT 1 FROM json_each(room_goal_tasks.deps_json) d
            LEFT JOIN room_goal_tasks dep ON dep.task_id=d.value WHERE dep.status IS NOT 'succeeded');
END;

CREATE TABLE bot_routines (
    routine_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(bot_id),
    host_node_id TEXT NOT NULL,
    controller_node_id TEXT NOT NULL,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    schedule_kind TEXT NOT NULL CHECK(schedule_kind IN ('at','every','cron')),
    schedule_expr TEXT NOT NULL,
    timezone TEXT NOT NULL,
    missed_policy TEXT NOT NULL CHECK(missed_policy IN ('skip','coalesce_latest')),
    enabled INTEGER NOT NULL,
    paused INTEGER NOT NULL,
    next_run_at_utc_ms INTEGER,
    last_run_at_utc_ms INTEGER,
    last_status TEXT,
    last_error TEXT,
    revision INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX routine_due ON bot_routines(next_run_at_utc_ms)
    WHERE enabled=1 AND paused=0 AND deleted=0;
CREATE INDEX routines_for_bot ON bot_routines(bot_id,routine_id);
CREATE TABLE bot_routine_runs (
    run_id TEXT PRIMARY KEY,
    routine_id TEXT NOT NULL REFERENCES bot_routines(routine_id),
    scheduled_at_utc_ms INTEGER,
    origin_node_id TEXT NOT NULL,
    request_id TEXT,
    turn_id TEXT,
    revision INTEGER NOT NULL,
    status TEXT NOT NULL,
    receipt TEXT,
    created_at_ms INTEGER NOT NULL,
    UNIQUE(routine_id,scheduled_at_utc_ms),
    UNIQUE(origin_node_id,request_id),
    CHECK((scheduled_at_utc_ms IS NULL) <> (request_id IS NULL))
);
CREATE INDEX routine_pending ON bot_routine_runs(status) WHERE status IN ('claimed','running');

CREATE INDEX routine_terminal ON thread_events(thread_id,turn_id,seq)
    WHERE event_kind IN ('turn_completed','turn_cancelled','turn_failed');

-- A slow ACP handshake can outlive a pause, deletion, unpair or configuration edit.
CREATE TRIGGER routine_start BEFORE INSERT ON thread_events
WHEN NEW.event_kind='turn_started' AND NEW.turn_id GLOB 'routine_*' BEGIN
    SELECT RAISE(ABORT,'routine unavailable') WHERE NOT EXISTS (
        SELECT 1 FROM bot_routine_runs x JOIN bot_routines r USING(routine_id) JOIN bots b USING(bot_id)
        WHERE x.run_id=NEW.turn_id AND x.status='claimed' AND x.revision=r.revision
        AND r.enabled=1 AND r.paused=0 AND r.deleted=0 AND b.deleted=0 AND b.sleep_status='awake'
        AND b.home_thread_id=NEW.thread_id AND b.host_node_id=r.host_node_id
        AND (x.origin_node_id=r.host_node_id OR EXISTS (
            SELECT 1 FROM mesh_peers WHERE peer_node_id=x.origin_node_id))
        AND NOT EXISTS (SELECT 1 FROM parent_wakeup_batches
            WHERE parent_thread_id=NEW.thread_id AND batch_id='' AND hold=1)
    );
END;
