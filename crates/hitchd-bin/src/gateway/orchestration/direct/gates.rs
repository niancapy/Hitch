use super::{
    feedback::{Change, change},
    scheduler::Command,
    *,
};

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Ask {
    pub prompt: String,
    pub action: String,
    pub impact: String,
    pub options: Vec<String>,
    pub escalate: bool,
    pub irreversible: bool,
    pub requires_permission: bool,
    pub out_of_scope: bool,
}

pub(super) const ACTION_LIMIT: usize = 512;
pub(super) const IMPACT_LIMIT: usize = 8192;

impl Ask {
    pub(super) fn valid(&self) -> bool {
        !self.prompt.trim().is_empty()
            && self.prompt.len() <= IMPACT_LIMIT
            && self.action.len() <= ACTION_LIMIT
            && self.impact.len() <= IMPACT_LIMIT
            && self.options.len() <= 32
            && self
                .options
                .iter()
                .all(|s| !s.trim().is_empty() && s.len() <= ACTION_LIMIT)
    }
}

pub(super) fn preview(mut text: String, limit: usize) -> String {
    if text.len() > limit {
        let mut end = limit - '…'.len_utf8();
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        text.push('…');
    }
    text
}

fn stale() -> JsonRpcError {
    error(409, "question_mismatch")
}

pub(super) fn check_mount(tx: &Transaction, run: &WorkerRunId) -> DbResult<()> {
    let row = tx
        .query_row(
            "SELECT s.mount_id, m.local_path, s.root_hash FROM worker_scopes s
         LEFT JOIN project_mounts m ON s.mount_id=m.mount_id AND m.deleted=0 WHERE run_id=?1",
            [&run.0],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or(rusqlite::Error::InvalidQuery)?;
    validate(row.0.is_none() || row.1.is_some())?;
    if let Some(hash) = row.2 {
        let root = row
            .1
            .and_then(|path| PathBuf::from(path).canonicalize().ok());
        validate(root.is_some_and(|p| digest(p.as_os_str().as_encoded_bytes()) == hash))?;
    }
    Ok(())
}

pub(super) fn check_scope(tx: &Transaction, o: &Order, card: &WorkerGate) -> DbResult<()> {
    check_mount(tx, &o.run())?;
    validate(
        card.expires_at_ms > now_ms()
            && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM worker_gates WHERE run_id=?1 AND content_id=?2
         AND answer IS NULL AND (?3=?4 OR EXISTS(SELECT 1 FROM mesh_peers WHERE peer_node_id=?3)))",
                params![
                    o.run().0,
                    card.content_id,
                    o.spec.parent_host.0,
                    o.spec.node.0
                ],
                |r| r.get(0),
            )?,
    )
}

impl Order {
    pub(super) fn question_card(&self, q: &WorkerQuestion, ask: Ask) -> WorkerGate {
        let human = ask.escalate
            || ask.irreversible
            || ask.requires_permission
            || ask.out_of_scope
            || !ask.action.is_empty()
            || !ask.impact.is_empty();
        let mut card = WorkerGate {
            dispatch_id: self.id(),
            run_id: self.run(),
            node_id: self.spec.node.clone(),
            adapter: self.spec.adapter.clone(),
            request_version: 1,
            request_id: q.question_id.clone(),
            content_id: String::new(),
            kind: WorkerGateKind::Question,
            requires_human: human,
            action: if ask.action.is_empty() {
                "reply".into()
            } else {
                ask.action
            },
            impact: ask.impact,
            summary: q.prompt.clone(),
            options: ask.options,
            expires_at_ms: now_ms() + 86400000,
        };
        card.content_id = digest((&card, q.created_at_ms));
        card
    }
}

pub(super) struct Permission {
    pub state: Weak<GatewayState>,
    pub order: Order,
    pub turn: u32,
    pub root: PathBuf,
}

const REJECT: AcpPermissionResolution = AcpPermissionResolution::RejectOnce { reason: None };

struct Live<'a> {
    state: &'a GatewayState,
    handler: &'a Permission,
    key: String,
}

impl Drop for Live<'_> {
    fn drop(&mut self) {
        if self
            .state
            .dispatch
            .permissions
            .lock()
            .unwrap()
            .remove(&self.key)
            .is_some()
        {
            let _ = self.state.db(|tx| {
                change(
                    tx,
                    &self.handler.order,
                    self.handler.turn,
                    Change::Answer {
                        content_id: self.key.clone(),
                        answer: "[expired]".into(),
                    },
                )
            });
            self.state.dispatch.notify.notify_one();
        }
    }
}

#[async_trait]
impl AcpPermissionHandler for Permission {
    async fn resolve(&self, req: AcpPermissionRequest) -> AcpPermissionResolution {
        let Some(state) = self.state.upgrade() else {
            return REJECT;
        };
        let o = &self.order;
        if o.spec.strategy == Some(WorkspaceStrategyKind::ReadOnly)
            || state.redactor.load_workspace_env_files(&self.root).is_err()
            || req.request_id.is_empty()
            || req.request_id.len() > 512
            || req.request_id != state.redactor.redact_handoff(&req.request_id)
            || !req.options.iter().any(|x| x.kind == "reject_once")
        {
            return REJECT;
        }
        let options: Vec<_> = req
            .options
            .iter()
            .filter(|x| matches!(x.kind.as_str(), "allow_once" | "reject_once"))
            .map(|x| x.kind.clone())
            .collect();
        let raw_options: Vec<_> = req
            .options
            .iter()
            .map(|x| (&x.kind, &x.option_id, &x.name))
            .collect();
        let mut display = req.input.clone();
        for key in ["path", "file_path", "filePath", "cwd"] {
            if let Some(path) = display.get(key).and_then(Value::as_str) {
                display[key] = json!(hitchd_workspace::worktree::worker_path_label(
                    &self.root,
                    Path::new(path)
                ));
            }
        }
        let impact = preview(
            state.redactor.redact_handoff(&display.to_string()),
            IMPACT_LIMIT,
        );
        let action = preview(state.redactor.redact_handoff(&req.tool_name), ACTION_LIMIT);
        let mut card = WorkerGate {
            dispatch_id: o.id(),
            run_id: o.run(),
            node_id: o.spec.node.clone(),
            adapter: o.spec.adapter.clone(),
            request_version: 0,
            request_id: req.request_id,
            content_id: String::new(),
            kind: WorkerGateKind::Permission,
            requires_human: true,
            summary: action.clone(),
            action,
            impact,
            options,
            expires_at_ms: 0,
        };
        loop {
            // An adapter can reuse the same request ID in the same turn.
            card.expires_at_ms = now_ms() + 300_000;
            card.content_id.clear();
            let (send, recv) = oneshot::channel();
            {
                let mut handles = state.dispatch.permissions.lock().unwrap();
                if state.db(|tx|{
                    check_mount(tx,&o.run())?;
                    validate(tx.query_row("SELECT EXISTS(SELECT 1 FROM worker_dispatches WHERE dispatch_id=?1 AND turn=?2 AND state='running' AND explicit_report IS NULL)",params![o.id(),self.turn],|r|r.get(0))?)?;
                    card.request_version=tx.query_row("SELECT count(*)+1 FROM worker_gates WHERE run_id=?1",[o.run().0],|r|r.get(0))?;
                    card.content_id=digest((&card,self.turn,&req.tool_name,&req.input,&raw_options,&o.spec.mount));
                    change(tx,o,self.turn,Change::Gate(card.clone()))
                }).is_err(){return REJECT;}
                handles.insert(card.content_id.clone(), send);
            }
            let _live = Live {
                state: &state,
                handler: self,
                key: card.content_id.clone(),
            };
            state.dispatch.notify.notify_one();
            if let Ok(result) = tokio::time::timeout(Duration::from_secs(300), recv).await {
                return result.unwrap_or(REJECT);
            }
        }
    }
}

impl GatewayState {
    pub(super) fn require_worker_scope(&self, run: &WorkerRunId) -> RpcResult<()> {
        self.db(|tx| check_mount(tx, run))
            .map_err(|_| error(403, "Worker authorization revoked"))
    }

    pub(super) fn refresh_questions(&self, now: i64) -> RpcResult<()> {
        self.db(|tx| {
            let mut stmt = tx.prepare(
                "SELECT order_json,turn,card,m.prompt,m.question_id,m.created_at_ms
                FROM worker_dispatches d JOIN worker_mailbox m USING(run_id)
                LEFT JOIN worker_gates g ON g.run_id=d.run_id AND g.answer IS NULL
                WHERE d.state='waiting_reply' AND m.reply IS NULL AND
                (g.card IS NULL OR json_extract(g.card,'$.expires_at_ms')<=?1)",
            )?;
            let due = stmt
                .query_map([now], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, u32>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        WorkerQuestion {
                            prompt: r.get(3)?,
                            question_id: r.get(4)?,
                            created_at_ms: r.get(5)?,
                        },
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for (order, turn, raw, q) in due {
                let o: Order = serde_json::from_str(&order)?;
                let mut card = if let Some(raw) = raw {
                    let mut card: WorkerGate = serde_json::from_str(&raw)?;
                    validate(card.kind == WorkerGateKind::Question)?;
                    change(
                        tx,
                        &o,
                        turn,
                        Change::Answer {
                            content_id: std::mem::take(&mut card.content_id),
                            answer: "[expired]".into(),
                        },
                    )?;
                    card.request_version += 1;
                    card.expires_at_ms = now + 86400000;
                    card
                } else {
                    // Questions from 3A carry no delegated scope.
                    o.question_card(
                        &q,
                        Ask {
                            escalate: true,
                            ..Default::default()
                        },
                    )
                };
                card.content_id.clear();
                card.content_id = digest((&card, q.created_at_ms));
                change(tx, &o, turn, Change::Gate(card))?;
            }
            Ok(())
        })
    }

    pub(super) fn close_permission(&self, o: &Order) {
        let mut handles = self.dispatch.permissions.lock().unwrap();
        if let Ok(Some(key))=self.db(|tx|Ok(tx.query_row("SELECT content_id FROM worker_gates WHERE run_id=?1 AND answer IS NULL AND json_extract(card,'$.kind')='permission'",[o.run().0],|r|r.get::<_,String>(0)).optional()?)) {
            handles.remove(&key);
        }
    }

    pub(in crate::gateway) async fn cancel_worker_task(
        self: &Arc<Self>,
        p: OrchestratorTaskCancelParams,
    ) -> RpcResult<Value> {
        let task = self
            .orchestration_snapshot(&p.parent_thread_id, None)?
            .tasks
            .into_iter()
            .find(|t| t.dispatch_id == p.dispatch_id && t.run_id == p.run_id)
            .ok_or_else(stale)?;
        if self.cancel_unstarted(&task)? {
            return Ok(json!({"cancelled":true}));
        }
        let result = self
            .worker_request(
                &task.node_id,
                Command::Cancel {
                    dispatch_id: task.dispatch_id,
                },
            )
            .await?;
        encode(OrchestratorTaskCancelResult {
            cancelled: result["cancelled"].as_bool().ok_or_else(invalid)?,
        })
    }

    fn gate_scope(&self, p: &OrchestratorGateResolveParams, human: bool) -> RpcResult<WorkerGate> {
        let card=self.db(|tx|{
            let raw=tx.query_row("SELECT card FROM worker_gates WHERE run_id=?1 AND content_id=?2 AND answer IS NULL",params![p.run_id.0,p.content_id],|r|r.get::<_,String>(0)).optional()?;
            Ok(raw.map(|s|serde_json::from_str::<WorkerGate>(&s)).transpose()?)
        })?.ok_or_else(stale)?;
        if card.dispatch_id != p.dispatch_id
            || card.run_id != p.run_id
            || card.request_id != p.request_id
            || card.content_id != p.content_id
            || card.expires_at_ms <= now_ms()
            || (!human && card.requires_human)
        {
            return Err(stale());
        }
        match (card.kind, p.decision, &p.reply) {
            (WorkerGateKind::Question, WorkerGateDecision::Reply, None) if !human => {}
            (WorkerGateKind::Question, WorkerGateDecision::Reply, Some(text))
                if !text.trim().is_empty()
                    && text.len() <= 8192
                    && (card.options.is_empty() || card.options.contains(text)) => {}
            (
                WorkerGateKind::Permission,
                WorkerGateDecision::AllowOnce | WorkerGateDecision::RejectOnce,
                None,
            ) if human && card.options.iter().any(|s| json!(p.decision) == *s) => {}
            _ => return Err(stale()),
        }
        Ok(card)
    }

    pub(in crate::gateway) async fn resolve_worker_gate(
        self: &Arc<Self>,
        mut p: OrchestratorGateResolveParams,
        human: bool,
    ) -> RpcResult<Value> {
        let parent = self.authorize_parent(&p.parent_thread_id)?;
        let s=self.db(|tx|{
            let spec=tx.query_row("SELECT spec FROM orchestration_tasks WHERE parent_thread_id=?1 AND dispatch_id=?2 AND run_id=?3 AND status='dispatched' AND reachability='reachable'",
             params![p.parent_thread_id.0,p.dispatch_id,p.run_id.0],|r|r.get::<_,String>(0)).optional()?;
            Ok(spec.map(|s|serde_json::from_str::<Spec>(&s)).transpose()?)
        })?.ok_or_else(stale)?;
        if s.project != parent.project_id {
            return Err(error(403, "Parent project changed"));
        }
        self.validate_worker_target(&s)
            .map_err(|_| error(403, "Worker mount revoked"))?;
        self.redactor
            .load_workspace_env_files(workspace::root(&parent)?)
            .map_err(internal)?;
        p.reply = p.reply.map(|s| self.redactor.redact_str(&s));
        let card = self.gate_scope(&p, human)?;
        self.require_worker_scope(&card.run_id)?;
        self.worker_request(
            &s.node,
            Command::Resolve {
                params: Box::new(p),
                human,
            },
        )
        .await
    }

    pub(super) async fn consume_gate(
        self: &Arc<Self>,
        peer: &NodeId,
        p: &OrchestratorGateResolveParams,
        human: bool,
    ) -> RpcResult<Value> {
        let (o, turn, state) = self.bound_dispatch(peer, &p.dispatch_id)?;
        if o.run() != p.run_id
            || o.spec.parent != p.parent_thread_id
            || o.spec.parent_host != *peer
            || p.target_node_id.as_ref().is_some_and(|n| n != peer)
        {
            return Err(stale());
        }
        self.require_worker_scope(&p.run_id)?;
        let card = self.gate_scope(p, human)?;
        self.validate_worker_target(&o.spec)
            .map_err(|_| error(403, "Worker mount revoked"))?;
        if card.kind == WorkerGateKind::Question {
            if state == "suspending" {
                self.orchestrator()
                    .wait_for_dispatch_exit(&o.run())
                    .await
                    .map_err(orchestration_error)?;
            }
            if !human && p.reply.is_none() {
                self.db(|tx| {
                    check_scope(tx, &o, &card)?;
                    validate(tx.query_row(
                        "SELECT state='waiting_reply' FROM worker_dispatches WHERE dispatch_id=?1",
                        [o.id()],
                        |r| r.get(0),
                    )?)?;
                    let mut next = card;
                    change(
                        tx,
                        &o,
                        turn,
                        Change::Answer {
                            content_id: std::mem::take(&mut next.content_id),
                            answer: "[escalated]".into(),
                        },
                    )?;
                    next.request_version += 1;
                    next.requires_human = true;
                    next.content_id = digest(&next);
                    change(tx, &o, turn, Change::Gate(next))
                })
                .map_err(|_| stale())?;
                self.dispatch.notify.notify_one();
                return Ok(json!({"escalated":true}));
            }
            return self.resume_dispatch(&o, turn, &card, p.reply.as_deref().ok_or_else(stale)?);
        }
        if state != "running" || o.spec.strategy == Some(WorkspaceStrategyKind::ReadOnly) {
            return Err(stale());
        }
        self.registry
            .ensure_enabled(&o.spec.adapter)
            .map_err(disabled)?;
        let mut handles = self.dispatch.permissions.lock().unwrap();
        if handles.get(&p.content_id).is_none_or(|tx| tx.is_closed()) {
            return Err(stale());
        }
        let decision = if p.decision == WorkerGateDecision::AllowOnce {
            AcpPermissionResolution::AllowOnce
        } else {
            REJECT
        };
        self.db(|tx|{
            check_scope(tx,&o,&card)?;
            validate(tx.query_row("SELECT EXISTS(SELECT 1 FROM worker_dispatches d WHERE dispatch_id=?1 AND turn=?2 AND state='running'
                AND (lease_epoch IS NULL OR EXISTS(SELECT 1 FROM mount_exclusive_leases l WHERE l.mount_id=d.mount_id
                AND l.holder_run_id='worker-'||d.run_id AND l.lease_epoch=d.lease_epoch AND l.expires_at_ms>?3)))",params![o.id(),turn,now_ms()],|r|r.get(0))?)?;
            change(tx,&o,turn,Change::Answer{content_id:p.content_id.clone(),answer:json!(p.decision).as_str().unwrap().into()})
        }).map_err(|_|stale())?;
        handles
            .remove(&p.content_id)
            .ok_or_else(stale)?
            .send(decision)
            .map_err(|_| stale())?;
        self.dispatch.notify.notify_one();
        Ok(json!({"resolved":true}))
    }
}
