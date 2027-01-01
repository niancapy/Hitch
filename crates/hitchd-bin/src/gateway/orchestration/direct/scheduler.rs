use super::*;
use crate::gateway::handoff::worker_step;
use tokio::sync::{Notify, Semaphore};

pub(super) const QUEUE_LIMIT: i64 = 32;
pub(in crate::gateway) struct Scheduler {
    pub(in crate::gateway) notify: Notify,
    pub(in crate::gateway) updates: tokio::sync::broadcast::Sender<OrchestratorUpdatedNotification>,
    pub(super) permissions:
        std::sync::Mutex<BTreeMap<String, oneshot::Sender<AcpPermissionResolution>>>,
    pub(in crate::gateway::orchestration) permits: Arc<Semaphore>,
}

impl Default for Scheduler {
    fn default() -> Self {
        Self {
            notify: Notify::new(),
            updates: tokio::sync::broadcast::channel(256).0,
            permissions: Default::default(),
            permits: Arc::new(Semaphore::new(4)),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Command {
    #[serde(rename = "submit_v2")]
    Submit {
        dispatch_id: String,
        order: Box<Order>,
        expires_ms: i64,
    },
    #[serde(rename = "verify_v2")]
    Verify {
        dispatch_id: String,
        payload_digest: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        delivery: bool,
    },
    Status {
        dispatch_id: String,
    },
    Cancel {
        dispatch_id: String,
    },
    Resolve {
        params: Box<OrchestratorGateResolveParams>,
        human: bool,
    },
    Update {
        dispatch_id: String,
        seq: u32,
        run_id: WorkerRunId,
        update: Box<feedback::Change>,
    },
    Unverifiable {
        dispatch_id: String,
        seq: u32,
        run_id: WorkerRunId,
    },
    Feedback {
        dispatch_id: String,
        seq: u32,
        report: Box<WorkerTaskReport>,
        startup: bool,
    },
}

pub(super) fn queue_full(tx: &Transaction) -> DbResult<bool> {
    Ok(tx.query_row(
        "SELECT count(*)>=?1 FROM worker_dispatches WHERE state='queued'",
        [QUEUE_LIMIT],
        |r| r.get(0),
    )?)
}

pub(super) fn backoff() -> JsonRpcError {
    let mut e = error(429, "Worker queue full");
    e.data = Some(json!({"accepted":false,"retry_after_ms":1000}));
    e
}

impl GatewayState {
    pub(in crate::gateway) async fn receive_direct_worker(
        self: &Arc<Self>,
        peer: &NodeId,
        value: Value,
    ) -> RpcResult<Value> {
        self.trusted(peer)?;
        self.handle_worker_command(peer, serde_json::from_value(value).map_err(|_| invalid())?)
            .await
    }

    pub(super) async fn worker_request(
        self: &Arc<Self>,
        peer: &NodeId,
        cmd: Command,
    ) -> RpcResult<Value> {
        if peer == self.mesh.identity.node_id() {
            return self.handle_worker_command(peer, cmd).await;
        }
        self.trusted(peer)?;
        let transfer = JsonRpcId::String(Uuid::new_v4().to_string());
        self.mesh
            .request_with_timeout(
                peer,
                transfer,
                worker_step(encode(cmd)?)?,
                Duration::from_secs(4),
            )
            .await
    }

    pub(super) async fn verify_order(
        self: &Arc<Self>,
        order: &Order,
        delivery: bool,
    ) -> RpcResult<()> {
        let s = &order.spec;
        let id = order.id();
        let check = Command::Verify {
            dispatch_id: id.clone(),
            payload_digest: digest(order),
            delivery,
        };
        let grant = if s.parent_host == s.node {
            self.grant(&s.node, &id, &digest(order), delivery)?
        } else {
            self.trusted(&s.parent_host)?;
            self.mesh
                .request_with_timeout(
                    &s.parent_host,
                    JsonRpcId::String(Uuid::new_v4().to_string()),
                    worker_step(encode(check)?)?,
                    Duration::from_secs(2),
                )
                .await?
        };
        if grant["dispatch_id"] != id || grant["expires_ms"].as_i64().is_none_or(|v| v <= now_ms())
        {
            return Err(error(403, "Expired dispatch grant"));
        }
        Ok(())
    }

    fn grant(&self, peer: &NodeId, id: &str, hash: &str, delivery: bool) -> RpcResult<Value> {
        let (order, hold) = self.db(|tx| {
            let (spec, attempt, hold) = tx
                .query_row("SELECT spec,attempt,hold FROM orchestration_tasks WHERE dispatch_id=?1 AND node_id=?2 AND status='dispatched'", params![id, peer.0], |r| {
                    Ok((r.get::<_, String>(0)?, r.get(1)?, r.get::<_, bool>(2)?))
                })
                .optional()?
                .ok_or(rusqlite::Error::InvalidQuery)?;
            Ok((
                Order {
                    spec: serde_json::from_str(&spec)?,
                    attempt,
                },
                hold,
            ))
        })?;
        if hold && !delivery {
            return Err(error(423, "Parent on hold"));
        }
        let s = &order.spec;
        let parent = self.authorize_parent(&s.parent)?;
        if digest(&order) != hash || parent.project_id != s.project {
            return Err(error(403, "Invalid dispatch grant"));
        }
        self.validate_worker_target(s)?;
        self.require_worker_scope(&order.run())?;
        self.registry
            .ensure_enabled(&parent.adapter)
            .map_err(disabled)?;
        if !delivery {
            self.check_quota(&parent.adapter)?;
        }
        Ok(json!({"dispatch_id":id,"expires_ms":now_ms()+15000}))
    }

    async fn handle_worker_command(
        self: &Arc<Self>,
        peer: &NodeId,
        cmd: Command,
    ) -> RpcResult<Value> {
        match cmd {
            Command::Verify {
                dispatch_id,
                payload_digest,
                delivery,
            } => self.grant(peer, &dispatch_id, &payload_digest, delivery),
            Command::Submit {
                dispatch_id,
                order,
                expires_ms,
            } => {
                let s = &order.spec;
                if &s.parent_host != peer
                    || s.node != *self.mesh.identity.node_id()
                    || order.id() != dispatch_id
                    || !(1..=30000).contains(&(expires_ms.saturating_sub(now_ms())))
                {
                    return Err(error(403, "Invalid or expired worker dispatch"));
                }
                self.validate_worker_target(s)?;
                if let Some(old) =
                    self.dispatch_status(peer, &dispatch_id, Some(&digest(&order)))?
                {
                    return Ok(old);
                }
                self.verify_order(&order, false).await?;
                self.registry.ensure_enabled(&s.adapter).map_err(disabled)?;
                self.check_quota(&s.adapter)?;
                self.admit_order(&order)
            }
            Command::Status { dispatch_id } => Ok(self
                .dispatch_status(peer, &dispatch_id, None)?
                .unwrap_or(json!({"accepted":false}))),
            Command::Resolve { params, human } => self.consume_gate(peer, &params, human).await,
            Command::Update {
                dispatch_id,
                seq,
                run_id,
                update,
            } => {
                let ack = self.receive_change(peer, &dispatch_id, seq, run_id, update)?;
                self.delivery_ack(peer, &dispatch_id, ack)
            }
            Command::Cancel { dispatch_id } => self.cancel_dispatch(peer, &dispatch_id).await,
            Command::Unverifiable {
                dispatch_id,
                seq,
                run_id,
            } => {
                let ack = self.receive_unverified(peer, &dispatch_id, seq, run_id)?;
                self.delivery_ack(peer, &dispatch_id, ack)
            }
            Command::Feedback {
                dispatch_id,
                seq,
                report,
                startup,
            } => {
                let ack = self.receive_feedback(peer, &dispatch_id, seq, *report, startup)?;
                self.delivery_ack(peer, &dispatch_id, ack)
            }
        }
    }

    fn dispatch_status(
        &self,
        peer: &NodeId,
        id: &str,
        hash: Option<&str>,
    ) -> RpcResult<Option<Value>> {
        let row = self.db(|tx| {
            Ok(tx
                .query_row("SELECT digest,state,run_id FROM worker_dispatches WHERE controller_node_id=?1 AND dispatch_id=?2", params![peer.0, id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .optional()?)
        })?;
        let Some((old, state, run)) = row else {
            return Ok(None);
        };
        if hash.is_some_and(|h| h != old) {
            return Err(error(409, "Dispatch payload mismatch"));
        }
        let summary = self
            .hub
            .storage
            .get_worker_run(&WorkerRunId(run.clone()))
            .map_err(internal)?;
        Ok(Some(
            json!({"accepted":true,"run_id":run,"state":state,"run":summary}),
        ))
    }

    pub(super) fn admit_order(&self, order: &Order) -> RpcResult<Value> {
        let s = &order.spec;
        let id = order.id();
        let hash = digest(order);
        let admitted = self.db(|tx| {
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM worker_dispatches WHERE dispatch_id=?1)", [&id], |r| r.get(0))? {
                return Ok(true);
            }
            if queue_full(tx)? {
                return Ok(false);
            }
            if s.parent_host != s.node {
                order.queued(tx, true)?;
            }
            tx.execute(
                "INSERT INTO worker_dispatches(controller_node_id,dispatch_id,run_id,digest,order_json,state,mount_id)
                VALUES(?1,?2,?3,?4,?5,'queued',?6)",
                params![
                    s.parent_host.0,
                    id,
                    order.run().0,
                    hash,
                    serde_json::to_string(order)?,
                    s.mount.as_ref().map(|m| &m.0)
                ],
            )?;
            Ok(true)
        })?;
        if !admitted {
            return Err(backoff());
        }
        self.dispatch.notify.notify_one();
        self.dispatch_status(&s.parent_host, &id, Some(&hash))?
            .ok_or_else(invalid)
    }

    pub(super) fn claim_orders(&self, now: i64) -> RpcResult<Vec<Order>> {
        self.db(|tx| {
            tx.prepare("UPDATE orchestration_tasks SET status='dispatched',retry_at=?1+6000
                WHERE rowid IN (SELECT rowid FROM orchestration_tasks WHERE hold=0 AND status='ready' AND retry_at<=?1 ORDER BY rowid LIMIT 16)
                RETURNING spec,attempt")?
                .query_and_then([now], |r| -> DbResult<_> {
                    Ok(Order {
                        spec: serde_json::from_str(&r.get::<_, String>(0)?)?,
                        attempt: r.get(1)?,
                    })
                })?
                .collect()
        })
    }

    async fn send_order(self: &Arc<Self>, o: Order, probe: bool, accepted: bool) -> RpcResult<()> {
        let id = o.id();
        let peer = &o.spec.node;
        let command = if probe {
            Command::Status {
                dispatch_id: id.clone(),
            }
        } else {
            Command::Submit {
                dispatch_id: id.clone(),
                expires_ms: now_ms() + 30000,
                order: Box::new(o.clone()),
            }
        };
        let result = self.worker_request(peer, command).await;
        let now = now_ms();
        let (status, reach, reason, ack, retry) = match result {
            Ok(v) if v["accepted"] == true && v["run_id"] == o.run().0 => {
                let reach = if v["state"] == "unverifiable" {
                    "unverifiable"
                } else {
                    "reachable"
                };
                ("dispatched", reach, None, true, i64::MAX)
            }
            Ok(v) if probe && !accepted && v["accepted"] == false => {
                ("ready", "reachable", None, false, now)
            }
            Err(e) if !probe && matches!(e.code, 429 | 423) => {
                ("ready", "reachable", Some(e.message), false, now + 1000)
            }
            Err(e) if !probe && matches!(e.code, 403 | -32601 | -32602 | 409) => {
                let mut report = o.report(WorkerRunStatus::Failed);
                report.error_summary = Some(e.message);
                self.receive_feedback(peer, &id, 1, report, false)?;
                return Ok(());
            }
            _ => (
                "dispatched",
                if probe { "unverifiable" } else { "unreachable" },
                Some("Awaiting original execution host".to_string()),
                accepted,
                now + 2000,
            ),
        };
        self.db(|tx| {
            tx.execute("UPDATE orchestration_tasks SET status=?2,reachability=?3,reason=?4,accepted=?5,retry_at=?6
                WHERE dispatch_id=?1 AND status='dispatched'
                AND NOT (reachability='unverifiable' AND retry_at=?7)", params![id, status, reach, reason, ack, retry, i64::MAX])?;
            Ok(())
        })?;
        self.panel_changed(&o.spec.parent);
        Ok(())
    }

    pub(in crate::gateway) fn reset_worker_links(
        tx: &Transaction,
        local: Option<&NodeId>,
    ) -> DbResult<()> {
        // Only a failed probe has a finite retry time. A confirmed exit fence survives reconnects.
        tx.execute(
            "UPDATE orchestration_tasks SET retry_at=0,reachability='unreachable'
            WHERE status='dispatched' AND (?1 IS NULL OR node_id<>?1)
              AND NOT (reachability='unverifiable' AND retry_at=?2)",
            params![local.map(|id| &id.0), i64::MAX],
        )?;
        Ok(())
    }

    pub(super) fn reconcile_orders(
        &self,
        now: i64,
        changed: bool,
    ) -> RpcResult<Vec<(Order, bool)>> {
        self.db(|tx| {
            if changed {
                tx.execute("UPDATE worker_feedback_outbox SET retry_at=0 WHERE owed=1", [])?;
                Self::reset_worker_links(tx, Some(self.mesh.identity.node_id()))?;
            }
            tx.prepare("UPDATE orchestration_tasks SET retry_at=?1+6000
                WHERE rowid IN (SELECT rowid FROM orchestration_tasks WHERE status='dispatched' AND retry_at<=?1 ORDER BY retry_at LIMIT 16)
                RETURNING spec,attempt,accepted")?
                .query_and_then([now], |r| -> DbResult<_> {
                    Ok((
                        Order {
                            spec: serde_json::from_str(&r.get::<_, String>(0)?)?,
                            attempt: r.get(1)?,
                        },
                        r.get(2)?,
                    ))
                })?
                .collect()
        })
    }

    // Sleeping questions and accepted remote runs have no timer. A reply or a link change wakes them.
    pub(super) fn worker_deadline(&self) -> RpcResult<Option<i64>> {
        self.db(|tx| {
            Ok(tx.query_row(
                "SELECT min(due) FROM (
                SELECT min(retry_at) due FROM orchestration_tasks WHERE (status='ready' AND hold=0)
                    OR (status='dispatched' AND retry_at<9223372036854775807)
                UNION ALL SELECT min(retry_at) FROM worker_dispatches WHERE state='queued'
                UNION ALL SELECT min(json_extract(card,'$.expires_at_ms')) FROM worker_gates JOIN worker_dispatches USING(run_id)
                    WHERE answer IS NULL AND state='waiting_reply'
                UNION ALL SELECT min(retry_at) FROM worker_feedback_outbox WHERE owed=1
                UNION ALL SELECT min(first_pending)+5000 FROM idle_worker_parents
            )",
                [],
                |r| r.get(0),
            )?)
        })
    }

    pub(in crate::gateway) async fn schedule_workers(self: &Arc<Self>) {
        let mut links = self.mesh.router.link_changes();
        let mut transfers = tokio::task::JoinSet::new();
        let mut wakeups = tokio::task::JoinSet::<RpcResult<()>>::new();
        let mut waking = std::collections::HashMap::new();
        let mut delay = Some(Duration::ZERO);
        loop {
            let changed = tokio::select! {
                _=links.changed()=>true,
                _=tokio::time::sleep(delay.unwrap_or_default()), if delay.is_some()=>false,
                _=self.dispatch.notify.notified()=>false,
                Some(done)=transfers.join_next(), if !transfers.is_empty()=>{
                    if !matches!(done,Ok(Ok(()))) {eprintln!("Worker transfer failed");}
                    false
                }
                Some(done)=wakeups.join_next_with_id(), if !wakeups.is_empty()=>{
                    let id = match done {
                        Ok((id,result)) => {
                            if let Err(err) = result && !matches!(err.code,409|423|429) {
                                eprintln!("Worker wakeup deferred ({})",err.code);
                            }
                            id
                        }
                        Err(err) => { eprintln!("Worker wakeup interrupted"); err.id() }
                    };
                    waking.remove(&id);
                    continue;
                }
            };
            let now = now_ms();
            if self.refresh_questions(now).is_err() {
                eprintln!("Worker question refresh failed");
            }
            if let Ok(due) = self.reconcile_orders(now, changed) {
                for (o, accepted) in due {
                    if changed {
                        self.panel_changed(&o.spec.parent);
                    }
                    let state = self.clone();
                    transfers.spawn(async move { state.send_order(o, true, accepted).await });
                }
            }
            if transfers.len() < 32
                && let Ok(due) = self.claim_orders(now)
            {
                for o in due {
                    self.panel_changed(&o.spec.parent);
                    let state = self.clone();
                    transfers.spawn(async move { state.send_order(o, false, false).await });
                }
            }
            if transfers.len() < 48
                && let Ok(batch) = self.unsent(now)
                && !batch.is_empty()
            {
                let state = self.clone();
                transfers.spawn(async move {
                    state.push_feedback(batch).await;
                    Ok(())
                });
            }
            if let Err(err) = self.start_queued(now).await {
                eprintln!("Worker dequeue failed ({})", err.code);
            }
            match self.due_parents(now, 5000) {
                Ok(parents) => {
                    for parent in parents {
                        if waking.values().any(|id| id == &parent) {
                            continue;
                        }
                        let state = self.clone();
                        let target = parent.clone();
                        let handle = wakeups.spawn(async move { state.wake_parent(target).await });
                        waking.insert(handle.id(), parent);
                    }
                }
                Err(err) => eprintln!("Worker wakeup scan failed ({})", err.code),
            }
            delay = self
                .worker_deadline()
                .unwrap_or(Some(now + 1000))
                .map(|at| {
                    Duration::from_millis(at.saturating_sub(now_ms()).clamp(250, 60000) as u64)
                });
        }
    }
}
