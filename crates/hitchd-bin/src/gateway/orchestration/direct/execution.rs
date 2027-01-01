use super::feedback::{Change, change, record};
use super::*;
use tokio::sync::OwnedSemaphorePermit;

struct Reporter {
    state: Weak<GatewayState>,
    order: Order,
    turn: u32,
    settled: std::sync::Mutex<Option<oneshot::Sender<bool>>>,
    root: PathBuf,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Done {
    summary: String,
    error_summary: Option<String>,
    #[serde(default)]
    changed_files: Vec<String>,
    diff_stats: Option<String>,
    status: Option<WorkerRunStatus>,
}

#[async_trait]
impl BotToolHandler for Reporter {
    fn tools(&self) -> Value {
        json!({"tools":[
            {"name":"worker_ask","description":"Ask and suspend. Set escalate for human review, including irreversible actions, new permissions and choices outside delegated scope.",
                "inputSchema":{"type":"object","additionalProperties":false,"required":["prompt"],"properties":{"prompt":{"type":"string"},
                "escalate":{"type":"boolean"},"irreversible":{"type":"boolean"},"out_of_scope":{"type":"boolean"},"requires_permission":{"type":"boolean"},
                "action":{"type":"string"},"impact":{"type":"string"},"options":{"type":"array","items":{"type":"string"}}}}},
            {"name":"worker_done","description":"Submit the final result for this turn.",
                "inputSchema":{"type":"object","additionalProperties":false,"required":["summary"],"properties":{
                    "summary":{"type":"string"},"status":{"enum":["completed","failed"]},"error_summary":{"type":"string"},
                    "changed_files":{"type":"array","items":{"type":"string"}},"diff_stats":{"type":"string"}}}}
        ]})
    }

    async fn call(&self, name: &str, args: Value) -> Value {
        let Some(state) = self.state.upgrade() else {
            return json!({"error":"closed"});
        };
        let invalid = json!({"error":"invalid_request"});
        let order = &self.order;
        let mut report = order.report(WorkerRunStatus::Completed);
        let mut question = None;
        match name {
            "worker_ask" => {
                if state.redactor.load_workspace_env_files(&self.root).is_err() {
                    return invalid;
                }
                let Ok(mut ask) =
                    serde_json::from_value::<gates::Ask>(state.redactor.redact_json(&args))
                else {
                    return invalid;
                };
                if ask.prompt.trim().is_empty()
                    || ask.prompt.len() > 8192
                    || ask.action.len() > 512
                    || ask.impact.len() > 8192
                    || ask.options.len() > 32
                    || ask
                        .options
                        .iter()
                        .any(|x| x.trim().is_empty() || x.len() > 512)
                {
                    return invalid;
                }
                let prompt = state.redactor.redact_handoff(&ask.prompt);
                ask.action = state.redactor.redact_handoff(&ask.action);
                ask.impact = state.redactor.redact_handoff(&ask.impact);
                for option in &mut ask.options {
                    *option = state.redactor.redact_handoff(option);
                }
                question = Some(ask);
                report.status = WorkerRunStatus::WaitingReply;
                report.finished_at_ms = None;
                report.pending_question = Some(WorkerQuestion {
                    question_id: Uuid::new_v4().to_string(),
                    prompt,
                    created_at_ms: now_ms(),
                });
            }
            "worker_done" => {
                let Ok(done) = serde_json::from_value::<Done>(args) else {
                    return invalid;
                };
                if !matches!(
                    done.status,
                    None | Some(WorkerRunStatus::Completed | WorkerRunStatus::Failed)
                ) {
                    return invalid;
                }
                if done.error_summary.is_some() || done.status == Some(WorkerRunStatus::Failed) {
                    report.status = WorkerRunStatus::Failed;
                }
                report.summary = done.summary;
                report.error_summary = done.error_summary;
                report.changed_files = done.changed_files;
                report.diff_stats = done.diff_stats;
            }
            _ => return json!({"error":"forbidden"}),
        }
        if state.redactor.load_workspace_env_files(&self.root).is_err() {
            return json!({"error":"redaction_failed"});
        }
        let report = feedback::direct_report(report, &state.redactor);
        let ask = report.pending_question.is_some();
        let result = state.db(|tx| {
            validate(
                tx.execute(
                    "UPDATE worker_dispatches SET state=?3,explicit_report=?4
                WHERE dispatch_id=?1 AND turn=?2 AND state='running' AND explicit_report IS NULL",
                    params![
                        order.id(),
                        self.turn,
                        if ask { "suspending" } else { "running" },
                        serde_json::to_string(&report)?
                    ],
                )? == 1,
            )?;
            if let Some(q) = &report.pending_question {
                gates::check_mount(tx, &order.run())?;
                let card = order.question_card(q, question.unwrap());
                change(tx, order, self.turn, Change::Gate(card))?;
                record(tx, order, self.turn, report, false)?;
            }
            Ok(())
        });
        if result.is_err() {
            return json!({"error":"inactive_turn"});
        }
        if let Some(tx) = self.settled.lock().unwrap().take() {
            let _ = tx.send(ask);
        }
        state.orchestrator().notify_change();
        state.dispatch.notify.notify_one();
        json!({"accepted":true})
    }
}

impl GatewayState {
    pub(super) fn bound_dispatch(
        &self,
        peer: &NodeId,
        id: &str,
    ) -> RpcResult<(Order, u32, String)> {
        self.db(|tx| {
            let (raw, turn, status) = tx
                .query_row(
                    "SELECT order_json,turn,state FROM worker_dispatches
                WHERE controller_node_id=?1 AND dispatch_id=?2",
                    params![peer.0, id],
                    |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?
                .ok_or(rusqlite::Error::InvalidQuery)?;
            Ok((serde_json::from_str(&raw)?, turn, status))
        })
    }

    pub(super) fn resume_dispatch(
        self: &Arc<Self>,
        o: &Order,
        turn: u32,
        card: &WorkerGate,
        reply: &str,
    ) -> RpcResult<Value> {
        let id = o.id();
        let q = &card.request_id;
        self.validate_worker_target(&o.spec)
            .map_err(|_| error(403, "Worker mount revoked"))?;
        let reply = self.redactor.redact_str(reply);
        let accepted = self.db(|tx| {
            if scheduler::queue_full(tx)? {
                return Ok(false);
            }
            gates::check_scope(tx,o,card)?;
            change(tx,o,turn,Change::Answer{content_id:card.content_id.clone(),answer:reply.clone()})?;
            validate(tx.execute("UPDATE worker_mailbox SET reply=?3,replied_at_ms=?4 WHERE question_id=?1 AND run_id=?2 AND reply IS NULL", params![q, o.run().0, reply, now_ms()])? == 1)?;
            validate(tx.execute("UPDATE worker_dispatches SET state='queued',turn=turn+1,explicit_report=NULL,retry_at=0
                WHERE dispatch_id=?1 AND state='waiting_reply' AND turn=?2", params![id, turn])? == 1)?;
            record(tx, o, turn, o.report(WorkerRunStatus::Queued), false)?;
            Ok(true)
        }).map_err(|e|if e.code == -32602 {error(409,"question_mismatch")}else{e})?;
        if !accepted {
            return Err(scheduler::backoff());
        }
        self.dispatch.notify.notify_one();
        self.orchestrator().notify_change();
        Ok(json!({"replied":true}))
    }

    pub(super) fn cancel_unstarted(self: &Arc<Self>, task: &OrchestrationTask) -> RpcResult<bool> {
        let id = &task.dispatch_id;
        let cancelled = self.db(|tx| {
            let raw = tx
                .query_row("SELECT spec FROM orchestration_tasks WHERE dispatch_id=?1 AND status IN ('blocked','ready')", [id], |r| r.get::<_, String>(0))
                .optional()?;
            let Some(raw) = raw else { return Ok(false) };
            let o = Order {
                spec: serde_json::from_str(&raw)?,
                attempt: task.attempt,
            };
            let report = o.report(WorkerRunStatus::Cancelled);
            tx.execute(
                "UPDATE worker_runs SET status='cancelled',report_json=?2,updated_at_ms=?3 WHERE run_id=?1",
                params![o.run().0, serde_json::to_string(&report)?, now_ms()],
            )?;
            tx.execute("UPDATE orchestration_tasks SET status='cancelled' WHERE dispatch_id=?1", [id])?;
            refresh_dependencies(tx, &o.spec.parent)?;
            Ok(true)
        })?;
        if cancelled {
            self.panel_changed(&task.parent_thread_id);
            self.orchestrator().notify_change();
        }
        Ok(cancelled)
    }

    pub(super) async fn cancel_dispatch(
        self: &Arc<Self>,
        peer: &NodeId,
        id: &str,
    ) -> RpcResult<Value> {
        let (o, turn, _) = self.bound_dispatch(peer, id)?;
        let status = self.db(|tx| {
            let status: String = tx.query_row(
                "SELECT state FROM worker_dispatches WHERE dispatch_id=?1 AND turn=?2",
                params![id, turn],
                |r| r.get(0),
            )?;
            if matches!(status.as_str(), "queued" | "waiting_reply") {
                tx.execute(
                    "UPDATE worker_dispatches SET state='cancelled' WHERE dispatch_id=?1",
                    [id],
                )?;
                record(tx, &o, turn, o.report(WorkerRunStatus::Cancelled), false)?;
            } else if matches!(status.as_str(), "running" | "suspending") {
                tx.execute(
                    "UPDATE worker_dispatches SET state='stopping' WHERE dispatch_id=?1",
                    [id],
                )?;
            }
            Ok(status)
        })?;
        if matches!(status.as_str(), "running" | "suspending") {
            let scope = CallerScope {
                parent_thread_id: (o.spec.node == o.spec.parent_host)
                    .then_some(o.spec.parent.clone()),
                ..Default::default()
            };
            self.orchestrator()
                .worker_release(&scope, &o.run())
                .await
                .map_err(orchestration_error)?;
        } else if status == "stopping" {
            self.orchestrator()
                .wait_for_dispatch_exit(&o.run())
                .await
                .map_err(orchestration_error)?;
        }
        let (_, _, state) = self.bound_dispatch(peer, id)?;
        if !matches!(state.as_str(), "completed" | "failed" | "cancelled") {
            return Err(error(409, "Worker exit unverified"));
        }
        self.orchestrator().notify_change();
        self.dispatch.notify.notify_one();
        Ok(json!({"released":true,"cancelled":state=="cancelled"}))
    }

    pub(super) async fn start_queued(self: &Arc<Self>, now: i64) -> RpcResult<()> {
        let free = self.dispatch.permits.available_permits();
        if free == 0 {
            return Ok(());
        }
        let rows = self.db(|tx| {
            tx.prepare("SELECT order_json,turn FROM worker_dispatches WHERE state='queued' AND retry_at<=?1 ORDER BY rowid LIMIT ?2")?
                .query_and_then(params![now, free], |r| -> DbResult<_> {
                    Ok((
                        serde_json::from_str::<Order>(&r.get::<_, String>(0)?)?,
                        r.get::<_, u32>(1)?,
                    ))
                })?
                .collect::<DbResult<Vec<_>>>()
        })?;
        for (o, turn) in rows {
            let Ok(permit) = self.dispatch.permits.clone().try_acquire_owned() else {
                break;
            };
            let state = self.clone();
            self.orchestrator()
                .track_dispatch(o.run(), move |cancel| async move {
                    if let Err(err) = state.execute_dispatch(&o, turn, cancel, permit).await {
                        eprintln!("Worker settlement failed ({})", err.code);
                    }
                    state.dispatch.notify.notify_one();
                })
                .await;
        }
        Ok(())
    }

    async fn execute_dispatch(
        self: &Arc<Self>,
        o: &Order,
        turn: u32,
        mut cancel: oneshot::Receiver<()>,
        _permit: OwnedSemaphorePermit,
    ) -> RpcResult<()> {
        let id = o.id();
        if let Err(e) = self.verify_order(o, false).await {
            self.db(|tx| Ok(tx.execute("UPDATE worker_dispatches SET retry_at=?2 WHERE dispatch_id=?1 AND state='queued'", params![id, now_ms() + 1000])?))?;
            if matches!(e.code, 404 | 408 | 423 | 429 | 502) {
                return Ok(());
            }
            return self.fail_unstarted(o, turn, e);
        }
        let started = self.db(|tx| {
            if tx.execute("UPDATE worker_dispatches SET state='running' WHERE dispatch_id=?1 AND state='queued' AND turn=?2", params![id, turn])? == 0 {
                return Ok(false);
            }
            record(tx, o, turn, o.report(WorkerRunStatus::Running), false)?;
            Ok(true)
        })?;
        if !started {
            return Ok(());
        }
        self.dispatch.notify.notify_one();
        let result = self.run_child(o, turn, &mut cancel).await;
        self.close_permission(o);
        let write_live = self
            .db(|tx| Ok(tx.query_row("SELECT EXISTS(SELECT 1 FROM mount_exclusive_leases l
            JOIN worker_dispatches d USING(mount_id) WHERE d.dispatch_id=?1 AND l.holder_run_id='worker-'||d.run_id
            AND l.expires_at_ms>?2)", params![id, now_ms()], |r| r.get::<_, bool>(0))?))?;
        if write_live
            || result.as_ref().is_err_and(|e| {
                e.data
                    .as_ref()
                    .is_some_and(|d| d["stage"] == "unverifiable")
            })
        {
            self.db(|tx| {
                tx.execute(
                    "UPDATE worker_dispatches SET state='unverifiable' WHERE dispatch_id=?1",
                    [&id],
                )?;
                Ok(())
            })?;
            return Ok(());
        }
        let startup = result
            .as_ref()
            .is_err_and(|e| e.data.as_ref().is_some_and(|d| d["stage"] == "startup"));
        let mut changes = AttemptReport::default();
        let (_, status, payload) = runtime::terminal(
            self,
            result.map(|(r, c)| {
                changes = c;
                r
            }),
        );
        let mut fallback = o.report(match status {
            ThreadStatus::Completed => WorkerRunStatus::Completed,
            ThreadStatus::Cancelled => WorkerRunStatus::Cancelled,
            _ => WorkerRunStatus::Failed,
        });
        let text = payload["final_text"].as_str().unwrap_or_default();
        if !is_whole_no_output_sentinel(text) {
            fallback.summary = text.into();
        }
        fallback.changed_files = changes.files;
        fallback.diff_stats = changes.stats;
        fallback.error_summary = payload["message"]
            .as_str()
            .or_else(|| payload["reason"].as_str())
            .map(str::to_owned);
        let fallback = feedback::direct_report(fallback, &self.redactor);
        self.db(|tx| {
            if tx.execute("UPDATE worker_dispatches SET state='waiting_reply',lease_epoch=NULL WHERE dispatch_id=?1 AND turn=?2 AND state='suspending'",params![id,turn])? == 1 {
                return Ok(());
            }
            let Some((state, explicit)) = tx
                .query_row("SELECT state,explicit_report FROM worker_dispatches WHERE dispatch_id=?1 AND turn=?2 AND state IN ('running','stopping')", params![id, turn], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
                })
                .optional()?
            else {
                return Ok(());
            };
            let report = if state == "stopping" {
                o.report(WorkerRunStatus::Cancelled)
            } else if let Some(raw) = explicit
                && status == ThreadStatus::Completed
            {
                serde_json::from_str(&raw)?
            } else {
                fallback
            };
            let startup = startup && report.status == WorkerRunStatus::Failed;
            tx.execute("UPDATE worker_dispatches SET state=?2 WHERE dispatch_id=?1", params![id, json!(report.status).as_str()])?;
            record(tx, o, turn, report, startup)
        })
    }

    fn fail_unstarted(&self, o: &Order, turn: u32, e: JsonRpcError) -> RpcResult<()> {
        self.db(|tx| {
            if tx.execute("UPDATE worker_dispatches SET state='failed' WHERE dispatch_id=?1 AND turn=?2 AND state='queued'", params![o.id(), turn])? == 1 {
                let mut report = o.report(WorkerRunStatus::Failed);
                report.error_summary = Some(self.redactor.redact_diagnostic(&e.message));
                record(tx, o, turn, report, false)?;
            }
            Ok(())
        })
    }

    async fn run_child(
        self: &Arc<Self>,
        o: &Order,
        turn: u32,
        cancel: &mut oneshot::Receiver<()>,
    ) -> RpcResult<(AcpTurnResult, AttemptReport)> {
        let s = &o.spec;
        self.validate_worker_target(s)?;
        self.registry.ensure_enabled(&s.adapter).map_err(disabled)?;
        self.check_quota(&s.adapter)?;
        self.require_worker_scope(&o.run())?;
        if let Some(mount) = &s.mount {
            let source = self
                .hub
                .storage
                .get_mount(mount)
                .map_err(internal)?
                .ok_or_else(invalid)?;
            let root = Path::new(&source.local_path)
                .canonicalize()
                .map_err(internal)?;
            self.db(|tx| validate(tx.execute(
                "UPDATE worker_scopes SET root_hash=?2 WHERE run_id=?1 AND (root_hash IS NULL OR root_hash=?2)",
                params![o.run().0, digest(root.as_os_str().as_encoded_bytes())],
            )? == 1))?;
        }
        let resume_tree = turn > 1 && s.strategy == Some(WorkspaceStrategyKind::GitWorktree);
        if turn == 1 && s.strategy == Some(WorkspaceStrategyKind::GitWorktree) {
            self.reserve_tree(o, turn)?;
        }
        let mut mounted = match &s.mount {
            _ if resume_tree => None,
            Some(m) => Some(
                remote::PreparedMountWorkspace::prepare(
                    self,
                    m,
                    s.strategy,
                    &o.run().0,
                    &s.parent_host,
                )
                .await?,
            ),
            None => None,
        };
        let base = PathBuf::from(&self.registry.config().worktree_root);
        let root = if let Some(m) = &mut mounted {
            m.path().to_path_buf()
        } else if resume_tree {
            base.join(format!("worker-{}", o.run().0))
        } else {
            base.join(o.id())
        };
        if s.strategy == Some(WorkspaceStrategyKind::GitWorktree) {
            let mount = self
                .hub
                .storage
                .get_mount(s.mount.as_ref().ok_or_else(invalid)?)
                .map_err(internal)?
                .ok_or_else(invalid)?;
            let source = Path::new(&mount.local_path)
                .canonicalize()
                .map_err(internal)?;
            let tree = root.canonicalize().map_err(internal)?;
            let git = tree.join(".git");
            let meta = git.symlink_metadata().map_err(internal)?;
            if tree
                != base
                    .canonicalize()
                    .map_err(internal)?
                    .join(format!("worker-{}", o.run().0))
                || !meta.is_file()
                || meta.len() > 8192
            {
                return Err(error(403, "Invalid worker tree"));
            }
            let identity = digest((source, tree, std::fs::read(git).map_err(internal)?));
            self.db(|tx| validate(tx.execute("UPDATE worker_dispatches SET tree_identity=?2 WHERE dispatch_id=?1 AND state='running' AND (turn=1 OR tree_identity=?2)", params![o.id(),identity])? == 1))?;
            self.pin_tree(o, turn).await?;
        }
        let mut text = s.prompt.clone();
        if turn > 1 {
            let answers = self.db(|tx| {
                Ok(tx
                    .prepare("SELECT prompt,reply FROM worker_mailbox WHERE run_id=?1 AND reply IS NOT NULL ORDER BY rowid")?
                    .query_map([o.run().0], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?)
            })?;
            text.push_str(&format!(
                "\nPrevious questions and parent replies: {}",
                json!(answers)
            ));
        }
        let launch = Launch {
            permission_mode: Some(PermissionMode::Ask),
            stream: false,
            adapter: s.adapter.clone(),
            model: s.model.clone(),
            effort: s.effort.clone(),
            text,
            end_at_reply: true,
            handoff: None,
            max_turn_budget_usd: s.budget,
        };
        let (tx, mut settled) = oneshot::channel();
        let broker = if s.adapter == AdapterKind::SystemPi {
            None
        } else {
            Some(
                BotToolBroker::reports(Arc::new(Reporter {
                    state: Arc::downgrade(self),
                    order: o.clone(),
                    turn,
                    settled: std::sync::Mutex::new(Some(tx)),
                    root: root.clone(),
                }))
                .await
                .map_err(internal)?,
            )
        };
        if let Some(remote::PreparedMountWorkspace::InPlaceExclusive { _lease: lease, .. }) =
            &mounted
        {
            self.db(|tx| {
                validate(
                    tx.execute(
                        "UPDATE worker_dispatches SET lease_epoch=?2 WHERE dispatch_id=?1 AND state='running' AND EXISTS(
                    SELECT 1 FROM mount_exclusive_leases l WHERE l.mount_id=worker_dispatches.mount_id AND l.holder_run_id=?3
                    AND l.lease_epoch=?2 AND l.expires_at_ms>?4)",
                        params![o.id(), lease.lease_epoch, lease.run_id.0, now_ms()],
                    )? == 1,
                )
            })?;
        }
        self.require_worker_scope(&o.run())?;
        let mut delivery_guard = None;
        let control = DispatchControl {
            delivery_guard: &mut delivery_guard,
            tools: broker.as_ref(),
            cancel,
            settled: &mut settled,
        };
        let result = self
            .local_turn(
                launch,
                &root,
                Some(control),
                Arc::new(gates::Permission {
                    state: Arc::downgrade(self),
                    order: o.clone(),
                    turn,
                    root: root.clone(),
                }),
                &mut None,
                None,
            )
            .await;
        if s.strategy == Some(WorkspaceStrategyKind::GitWorktree)
            && result.as_ref().is_ok_and(|(t, _)| {
                matches!(
                    t.stop_reason,
                    AcpStopReason::EndTurn | AcpStopReason::MaxTokens
                )
            })
        {
            self.finish_tree(o, turn)
                .await
                .map_err(|_| error(409, "Delivery failed; worktree retained"))?;
        }
        if let Some(m) = &mut mounted {
            m.cleanup();
        }
        result
    }
}
