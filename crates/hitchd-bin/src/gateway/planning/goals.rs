use super::*;

pub(in crate::gateway) fn room_id(call: &RpcCall) -> Option<&GroupId> {
    Some(match call {
        RpcCall::GroupGoalGet(p) => &p.group_id,
        RpcCall::GroupGoalSet(p) => &p.group_id,
        RpcCall::GroupGoalClear(p) => &p.group_id,
        RpcCall::GroupTaskList(p) => &p.group_id,
        RpcCall::GroupTaskAdd(p) => &p.group_id,
        RpcCall::GroupTaskAssign(p) => &p.group_id,
        RpcCall::GroupTaskUpdate(p) => &p.group_id,
        RpcCall::GroupTaskCancel(p) => &p.group_id,
        _ => return None,
    })
}

fn creator(tx: &Transaction, id: &GroupId) -> DbResult<NodeId> {
    // Updates carry the previous HLC. Do not mistake the last editor for the creator.
    tx.query_row(
        "SELECT actor_node_id FROM mesh_oplog JOIN bot_groups ON group_id=entity_id
     WHERE entity_kind='bot_group' AND op_action='upsert' AND entity_id=? AND deleted=0
     AND coalesce(json_extract(payload_json,'$.last_hlc_key'),'')=''
     ORDER BY hlc_physical_ms,hlc_logical,actor_node_id LIMIT 1",
        [&id.0],
        |r| r.get(0).map(NodeId),
    )
    .optional()?
    .ok_or(DbError::PlanNotFound)
}

fn goal(tx: &Transaction, id: &GroupId) -> DbResult<RoomGoal> {
    Ok(tx
        .query_row(
            "SELECT goal_md,revision,updated_by,updated_at_ms FROM room_goals WHERE group_id=?",
            [&id.0],
            |r| {
                Ok(RoomGoal {
                    group_id: id.clone(),
                    goal_md: r.get(0)?,
                    revision: r.get(1)?,
                    updated_by: Some(NodeId(r.get(2)?)),
                    updated_at_ms: r.get(3)?,
                })
            },
        )
        .optional()?
        .unwrap_or_else(|| RoomGoal {
            group_id: id.clone(),
            goal_md: String::new(),
            revision: 0,
            updated_by: None,
            updated_at_ms: 0,
        }))
}

fn tasks(tx: &Transaction, id: &GroupId, key: Option<&str>) -> DbResult<Vec<RoomGoalTask>> {
    tx.prepare("SELECT t.task_id,title,description,status,assignee_bot_id,assignee_node_id,deps_json,linked_task_id,
     linked_run_id,revision,created_at_ms,updated_at_ms,json_extract(d.delivery,'$.artifact.artifact_id'),
     EXISTS(SELECT 1 FROM worker_gates WHERE run_id=t.linked_run_id AND answer IS NULL)
     FROM room_goal_tasks t LEFT JOIN worker_deliveries d ON d.run_id=t.linked_run_id
     WHERE t.group_id=?1 AND (?2 IS NULL OR t.task_id=?2) ORDER BY created_at_ms,t.task_id")?
        .query_and_then(params![id.0, key], |r| {
            Ok(RoomGoalTask {
                group_id: id.clone(),
                task_id: r.get(0)?,
                title: r.get(1)?,
                description: r.get(2)?,
                status: serde_json::from_value(Value::String(r.get(3)?))?,
                assignee_bot_id: r.get::<_, Option<String>>(4)?.map(BotId),
                assignee_node_id: r.get::<_, Option<String>>(5)?.map(NodeId),
                deps: serde_json::from_str(&r.get::<_, String>(6)?)?,
                linked_task_id: r.get(7)?,
                linked_run_id: r.get::<_, Option<String>>(8)?.map(WorkerRunId),
                revision: r.get(9)?,
                created_at_ms: r.get(10)?,
                updated_at_ms: r.get(11)?,
                artifact_id: r.get::<_, Option<String>>(12)?.map(ArtifactId),
                gate_pending: r.get(13)?,
            })
        })?
        .collect()
}

fn dependencies(tx: &Transaction, t: &RoomGoalTask) -> DbResult<bool> {
    let deps = serde_json::to_string(&t.deps)?;
    let (valid, ready) = tx.query_row("WITH RECURSIVE ancestors(id) AS (
     SELECT value FROM json_each(?1) UNION SELECT j.value FROM ancestors a
     JOIN room_goal_tasks t ON t.task_id=a.id AND t.group_id=?2 JOIN json_each(t.deps_json) j)
     SELECT NOT EXISTS(SELECT 1 FROM ancestors LEFT JOIN room_goal_tasks t ON t.task_id=id
     WHERE t.task_id IS NULL OR t.group_id<>?2 OR id=?3)
     AND (SELECT count(DISTINCT value) FROM json_each(?1))=json_array_length(?1),
     NOT EXISTS(SELECT 1 FROM json_each(?1) j JOIN room_goal_tasks t ON t.task_id=j.value WHERE status<>'succeeded')", params![deps, t.group_id.0, t.task_id], |r| {
        Ok((r.get::<_, bool>(0)?, r.get::<_, bool>(1)?))
    })?;
    if !valid {
        return Err(DbError::InvalidPlan);
    }
    Ok(ready)
}

fn save_task(
    tx: &Transaction,
    redactor: &hitchd_storage::SecretRedactor,
    id: &GroupId,
    call: &RpcCall,
    parent: Option<&ThreadId>,
) -> DbResult<Value> {
    use OrchestrationTaskStatus as Status;
    let now = now_ms();
    let mut task = match call {
        RpcCall::GroupTaskAdd(p) => {
            revision(0, p.expected_revision)?;
            RoomGoalTask {
                group_id: id.clone(),
                task_id: Uuid::now_v7().to_string(),
                title: p.title.clone(),
                description: p.description.clone().unwrap_or_default(),
                deps: p.deps.clone().unwrap_or_default(),
                assignee_bot_id: None,
                assignee_node_id: None,
                linked_task_id: p.linked_task_id.clone(),
                linked_run_id: p.linked_run_id.clone(),
                status: Status::Ready,
                revision: 0,
                created_at_ms: now,
                updated_at_ms: now,
                artifact_id: None,
                gate_pending: false,
            }
        }
        _ => {
            let (key, expected) = match call {
                RpcCall::GroupTaskAssign(p) => (&p.task_id, p.expected_revision),
                RpcCall::GroupTaskUpdate(p) => (&p.task_id, p.expected_revision),
                RpcCall::GroupTaskCancel(p) => (&p.task_id, p.expected_revision),
                _ => return Err(DbError::InvalidPlan),
            };
            let mut t = tasks(tx, id, Some(key))?
                .pop()
                .ok_or(DbError::PlanNotFound)?;
            revision(t.revision, expected)?;
            if t.status == Status::Cancelled {
                return Err(DbError::Conflict);
            }
            match call {
                RpcCall::GroupTaskAssign(p) => {
                    t.assignee_bot_id = Some(p.assignee_bot_id.clone());
                    t.assignee_node_id = p.assignee_node_id.clone();
                }
                RpcCall::GroupTaskUpdate(p) => {
                    if let Some(title) = &p.title {
                        t.title.clone_from(title);
                    }
                    if let Some(desc) = &p.description {
                        t.description.clone_from(desc);
                    }
                    if t.linked_run_id.is_some() && (p.deps.is_some() || parent.is_some()) {
                        return Err(DbError::Conflict);
                    }
                    if let Some(deps) = &p.deps {
                        t.deps.clone_from(deps);
                    }
                    if parent.is_some() {
                        t.linked_task_id = p.linked_task_id.clone();
                        t.linked_run_id = p.linked_run_id.clone();
                    }
                }
                RpcCall::GroupTaskCancel(_) => {
                    // Only the Direct controller may stop a dispatched worker.
                    if t.linked_run_id.is_some() {
                        return Err(DbError::Conflict);
                    }
                    t.status = Status::Cancelled;
                }
                _ => unreachable!(),
            }
            t
        }
    };
    text(&task.title, 256)?;
    task.title = redactor.redact_str(&task.title);
    task.description = redactor.redact_str(&task.description);
    if task.description.len() > 16384 || task.deps.len() > 256 {
        return Err(DbError::InvalidPlan);
    }
    if task.status != Status::Cancelled
        && let Some(bot) = &task.assignee_bot_id
    {
        let node = tx
            .query_row("SELECT m.bot_host_node_id FROM bot_group_members m
             JOIN bots b ON b.bot_id=m.member_id AND b.host_node_id=m.bot_host_node_id
             WHERE group_id=? AND member_kind='bot' AND member_id=? AND m.deleted=0 AND b.deleted=0", params![id.0, bot.0], |r| r.get(0).map(NodeId))
            .optional()?
            .ok_or(DbError::InvalidPlan)?;
        if task.assignee_node_id.as_ref().is_some_and(|n| n != &node) {
            return Err(DbError::InvalidPlan);
        }
        task.assignee_node_id = Some(node);
    }
    let ready = dependencies(tx, &task)?;
    if let Some(parent) = parent {
        if !ready {
            return Err(DbError::Conflict);
        }
        let (key, run, status) = tx
            .query_row(
                "SELECT task_id,run_id,status FROM orchestration_tasks
                 WHERE parent_thread_id=?1 AND (?2 IS NULL OR task_id=?2) AND (?3 IS NULL OR run_id=?3)
                 AND NOT EXISTS(SELECT 1 FROM room_goal_tasks WHERE linked_parent_id=?1 AND linked_task_id=orchestration_tasks.task_id)",
                params![
                    parent.0,
                    task.linked_task_id,
                    task.linked_run_id.as_ref().map(|x| &x.0)
                ],
                |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?)),
            )
            .optional()?
            .ok_or(DbError::Conflict)?;
        task.linked_task_id = Some(key);
        task.linked_run_id = Some(WorkerRunId(run));
        task.status = serde_json::from_value(Value::String(status))?;
    } else if task.linked_run_id.is_none() && task.status != Status::Cancelled {
        task.status = if ready {
            Status::Ready
        } else {
            Status::Blocked
        };
    }
    tx.execute(
        "INSERT INTO room_goal_tasks(task_id,group_id,title,description,status,assignee_bot_id,assignee_node_id,
         deps_json,linked_parent_id,linked_task_id,linked_run_id,revision,created_at_ms,updated_at_ms)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(task_id) DO UPDATE SET title=excluded.title,description=excluded.description,status=excluded.status,
         assignee_bot_id=excluded.assignee_bot_id,assignee_node_id=excluded.assignee_node_id,deps_json=excluded.deps_json,
         linked_parent_id=coalesce(excluded.linked_parent_id,linked_parent_id),linked_task_id=excluded.linked_task_id,
         linked_run_id=excluded.linked_run_id,revision=excluded.revision,updated_at_ms=excluded.updated_at_ms",
        params![
            task.task_id,
            id.0,
            task.title,
            task.description,
            serde_json::to_value(task.status)?.as_str(),
            task.assignee_bot_id.map(|x| x.0),
            task.assignee_node_id.map(|x| x.0),
            serde_json::to_string(&task.deps)?,
            parent.map(|p| &p.0),
            task.linked_task_id,
            task.linked_run_id.map(|x| x.0),
            task.revision + 1,
            task.created_at_ms,
            now
        ],
    )?;
    Ok(serde_json::to_value(
        tasks(tx, id, Some(&task.task_id))?
            .pop()
            .ok_or(DbError::PlanNotFound)?,
    )?)
}

impl GatewayState {
    pub(in crate::gateway) fn linked_goals_changed(&self, parent: &ThreadId) {
        if !self.bots_enabled {
            return;
        }
        let groups = self.hub.storage.transaction(|tx| {
            Ok(tx
                .prepare(
                    "SELECT DISTINCT group_id FROM room_goal_tasks JOIN bot_groups USING(group_id)
                 WHERE linked_parent_id=? AND deleted=0",
                )?
                .query_map([&parent.0], |row| row.get(0).map(GroupId))?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        });
        if let Ok(groups) = groups {
            for group_id in groups {
                self.planning_changed(RpcEvent::GroupGoalUpdated(GroupGetParams { group_id }));
            }
        }
    }

    pub(in crate::gateway) fn goal_host(&self, id: &GroupId) -> RpcResult<NodeId> {
        self.hub
            .storage
            .transaction(|tx| creator(tx, id))
            .map_err(failure)
    }

    fn link_parent(&self, call: &RpcCall, origin: &NodeId) -> RpcResult<Option<ThreadId>> {
        let (task, run, request) = match call {
            RpcCall::GroupTaskAdd(p) => (&p.linked_task_id, &p.linked_run_id, &p.request_id),
            RpcCall::GroupTaskUpdate(p) => (&p.linked_task_id, &p.linked_run_id, &p.request_id),
            _ => return Ok(None),
        };
        if task.is_none() && run.is_none() {
            return Ok(None);
        }
        let key = Uuid::parse_str(request).map_err(|_| invalid())?.to_string();
        let parents = self
            .hub
            .storage
            .transaction(|tx| {
                // Re-authorize the original Direct even after a retry replaced its Run.
                if let Some(parent) = tx.query_row(
                    "SELECT t.linked_parent_id FROM bot_send_requests b
                     JOIN room_goal_tasks t ON t.task_id=json_extract(b.receipt,'$.Ok.task_id')
                     WHERE b.origin_node_id=? AND b.request_id=? AND t.linked_parent_id IS NOT NULL",
                    params![origin.0,key], |r|r.get(0).map(ThreadId)).optional()? {
                    return Ok(vec![parent]);
                }
                Ok(tx
                    .prepare(
                        "SELECT parent_thread_id FROM orchestration_tasks
                     WHERE (?1 IS NULL OR task_id=?1) AND (?2 IS NULL OR run_id=?2) LIMIT 2",
                    )?
                    .query_map(params![task, run.as_ref().map(|x| &x.0)], |r| {
                        r.get(0).map(ThreadId)
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?)
            })
            .map_err(internal)?;
        let [parent] = parents.as_slice() else {
            return Err(invalid());
        };
        if self.remote(origin)
            && super::super::mesh::chat::controller(parent).as_ref() != Some(origin)
        {
            return Err(error(403, "Direct controller required"));
        }
        self.authorize_parent(parent)?;
        Ok(Some(parent.clone()))
    }

    pub(in crate::gateway) async fn dispatch_goal(
        &self,
        id: GroupId,
        call: RpcCall,
        origin: Option<&NodeId>,
    ) -> RpcResult<Value> {
        let host = self.goal_host(&id)?;
        if self.remote(&host) {
            if origin.is_some() {
                return Err(error(403, "Wrong room host"));
            }
            self.require_bot_peer(&host)?;
            return self.mesh.request(&host, JsonRpcId::Null, call).await;
        }
        let author = origin.unwrap_or(&host);
        let parent = self.link_parent(&call, author)?;
        if matches!(call, RpcCall::GroupGoalGet(_) | RpcCall::GroupTaskList(_)) {
            return self
                .hub
                .storage
                .transaction(|tx| {
                    if creator(tx, &id)? != host {
                        return Err(DbError::Conflict);
                    }
                    Ok(if matches!(call, RpcCall::GroupGoalGet(_)) {
                        serde_json::to_value(goal(tx, &id)?)?
                    } else {
                        serde_json::to_value(tasks(tx, &id, None)?)?
                    })
                })
                .map_err(failure)
                .map(|v| self.planning_view(v));
        }
        let (reply, changed) = self.owner_change(&call, author, |tx, _| {
            if creator(tx, &id)? != host {
                return Err(DbError::Conflict);
            }
            let (body, expected) = match &call {
                RpcCall::GroupGoalSet(p) => {
                    text(&p.goal_md, 65536)?;
                    (self.redactor.redact_str(&p.goal_md), p.expected_revision)
                }
                RpcCall::GroupGoalClear(p) => (String::new(), p.expected_revision),
                _ => {
                    return save_task(tx, &self.redactor, &id, &call, parent.as_ref())
                        .map(Outcome::Reply);
                }
            };
            revision(goal(tx, &id)?.revision, expected)?;
            tx.execute(
                "INSERT INTO room_goals VALUES(?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET
                 goal_md=excluded.goal_md,revision=excluded.revision,updated_by=excluded.updated_by,updated_at_ms=excluded.updated_at_ms",
                params![id.0, body, expected + 1, author.0, now_ms()],
            )?;
            Ok(Outcome::Reply(serde_json::to_value(goal(tx, &id)?)?))
        })?;
        if changed {
            self.planning_changed(RpcEvent::GroupGoalUpdated(GroupGetParams { group_id: id }));
        }
        let Outcome::Reply(v) = reply else {
            unreachable!()
        };
        Ok(v)
    }
}
