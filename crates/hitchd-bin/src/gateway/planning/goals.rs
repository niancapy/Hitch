use super::*;
use hitchd_orchestrator::tickets::{self, RoomLink, TicketActor};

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
    tx.prepare("SELECT t.ticket_id,title,description_md,
     CASE status WHEN 'open' THEN 'ready' WHEN 'done' THEN 'succeeded'
       WHEN 'blocked' THEN CASE block_kind WHEN 'failure' THEN 'failed' ELSE 'blocked' END
       WHEN 'cancelled' THEN 'cancelled' ELSE 'dispatched' END,
     CASE WHEN assignee_kind='bot' THEN assignee_id END,assignee_node_id,deps_json,linked_orch_task_id,
     linked_run_id,revision,created_at_ms,updated_at_ms,coalesce(json_extract(d.delivery,'$.artifact.artifact_id'),latest_artifact_id),
     EXISTS(SELECT 1 FROM worker_gates WHERE run_id=t.linked_run_id AND answer IS NULL)
     FROM tickets t LEFT JOIN worker_deliveries d ON d.run_id=t.linked_run_id
     WHERE t.group_id=?1 AND t.deleted=0 AND (?2 IS NULL OR t.ticket_id=?2) ORDER BY created_at_ms,t.ticket_id")?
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

fn save_task(
    tx: &Transaction,
    store: &hitchd_storage::Storage,
    actor: &TicketActor,
    id: &GroupId,
    call: &RpcCall,
    parent: Option<&ThreadId>,
) -> DbResult<Value> {
    let db = store.tickets(tx);
    let mut link = None;
    let change = match call {
        RpcCall::GroupTaskAdd(p) => {
            revision(0, p.expected_revision)?;
            link = parent.map(|parent| RoomLink {
                parent,
                task: p.linked_task_id.as_deref(),
                run: p.linked_run_id.as_ref(),
            });
            RpcCall::TicketCreate(serde_json::from_value(json!({
                "group_id":id,"title":p.title,"description_md":p.description,"deps":p.deps,"request_id":p.request_id
            }))?)
        }
        RpcCall::GroupTaskUpdate(p) => {
            link = parent.map(|parent| RoomLink {
                parent,
                task: p.linked_task_id.as_deref(),
                run: p.linked_run_id.as_ref(),
            });
            RpcCall::TicketUpdate(serde_json::from_value(json!({
                "ticket_id":p.task_id,"title":p.title,"description_md":p.description,"deps":p.deps,
                "request_id":p.request_id,"expected_revision":p.expected_revision
            }))?)
        }
        RpcCall::GroupTaskAssign(p) => {
            let node = match &p.assignee_node_id {
                Some(node) => node.clone(),
                None => db.bot(&p.assignee_bot_id.0, Some(id))?.0,
            };
            RpcCall::TicketAssign(TicketAssignParams {
                ticket_id: TicketId(p.task_id.clone()),
                request_id: p.request_id.clone(),
                expected_revision: p.expected_revision,
                host_node_id: None,
                assignee_kind: TicketAssigneeKind::Bot,
                assignee_id: p.assignee_bot_id.0.clone(),
                assignee_node_id: node,
            })
        }
        RpcCall::GroupTaskCancel(p) => RpcCall::TicketCancel(TicketCancelParams {
            ticket_id: TicketId(p.task_id.clone()),
            request_id: p.request_id.clone(),
            expected_revision: p.expected_revision,
            host_node_id: None,
        }),
        _ => return Err(DbError::InvalidPlan),
    };
    let t = tickets::apply(&db, actor, &change, Some(id), link)?;
    Ok(serde_json::to_value(
        tasks(tx, id, Some(&t.ticket_id.0))?
            .pop()
            .ok_or(DbError::PlanNotFound)?,
    )?)
}

impl GatewayState {
    pub(in crate::gateway) fn linked_goals_changed(&self, parent: &ThreadId) {
        self.publish_tickets();
        if !self.bots_enabled {
            return;
        }
        let groups = self.hub.storage.transaction(|tx| {
            Ok(tx
                .prepare(
                    "SELECT DISTINCT group_id FROM tickets JOIN bot_groups USING(group_id)
                 WHERE linked_parent_thread_id=? AND bot_groups.deleted=0 AND tickets.deleted=0",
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
                    "SELECT t.linked_parent_thread_id FROM bot_send_requests b
                     JOIN tickets t ON t.ticket_id=json_extract(b.receipt,'$.Ok.task_id')
                     WHERE b.origin_node_id=? AND b.request_id=? AND t.linked_parent_thread_id IS NOT NULL",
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
                    let actor=TicketActor{host_node_id:host.clone(), origin_node_id:author.clone(),kind:TicketActorKind::Human,
                        id:author.0.clone(),bots_enabled:self.bots_enabled};
                    return save_task(tx, &self.hub.storage, &actor, &id, &call, parent.as_ref())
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
            self.publish_tickets();
            self.planning_changed(RpcEvent::GroupGoalUpdated(GroupGetParams { group_id: id }));
        }
        let Outcome::Reply(v) = reply else {
            unreachable!()
        };
        Ok(v)
    }
}
