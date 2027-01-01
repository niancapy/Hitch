use super::{schedule::Schedule, *};
use std::time::Duration;

const SELECT: &str =
    "SELECT routine_id,bot_id,host_node_id,name,prompt,schedule_kind,schedule_expr,timezone,
 missed_policy,enabled,paused,next_run_at_utc_ms,last_run_at_utc_ms,last_status,last_error,revision,
 created_at_ms,updated_at_ms,controller_node_id FROM bot_routines";

fn row(r: &rusqlite::Row) -> DbResult<BotRoutine> {
    Ok(BotRoutine {
        routine_id: r.get(0)?,
        bot_id: BotId(r.get(1)?),
        host_node_id: NodeId(r.get(2)?),
        name: r.get(3)?,
        prompt: r.get(4)?,
        schedule_kind: serde_json::from_value(Value::String(r.get(5)?))?,
        schedule_expr: r.get(6)?,
        timezone: r.get(7)?,
        missed_policy: serde_json::from_value(Value::String(r.get(8)?))?,
        enabled: r.get(9)?,
        paused: r.get(10)?,
        next_run_at_utc_ms: r.get(11)?,
        last_run_at_utc_ms: r.get(12)?,
        last_status: r.get(13)?,
        last_error: r.get(14)?,
        revision: r.get(15)?,
        created_at_ms: r.get(16)?,
        updated_at_ms: r.get(17)?,
    })
}

fn get(tx: &Transaction, bot: &BotId, id: &str) -> DbResult<BotRoutine> {
    tx.prepare(&format!(
        "{SELECT} WHERE bot_id=? AND routine_id=? AND deleted=0"
    ))?
    .query_and_then(params![bot.0, id], row)?
    .next()
    .transpose()?
    .ok_or(DbError::PlanNotFound)
}

fn claim(
    tx: &Transaction,
    r: &BotRoutine,
    origin: &NodeId,
    slot: Option<i64>,
    key: Option<&str>,
    now: i64,
) -> DbResult<Option<String>> {
    let run = Uuid::new_v4().to_string();
    let n = tx.execute(
        "INSERT INTO bot_routine_runs(run_id,routine_id,scheduled_at_utc_ms,origin_node_id,request_id,status,created_at_ms,turn_id,revision)
         VALUES(?,?,?,?,?,'claimed',?,?1,?7) ON CONFLICT(routine_id,scheduled_at_utc_ms) DO NOTHING",
        params![run, r.routine_id, slot, origin.0, key, now,r.revision],
    )?;
    if n == 0 {
        return Ok(None);
    }
    tx.execute("UPDATE bot_routines SET last_run_at_utc_ms=?,last_status='claimed',last_error=NULL WHERE routine_id=?", params![now, r.routine_id])?;
    Ok(Some(run))
}

fn status(tx: &Transaction, run: &str, state: &str, err: Option<&str>) -> DbResult<()> {
    tx.execute(
        "UPDATE bot_routine_runs SET status=? WHERE run_id=?",
        params![state, run],
    )?;
    tx.execute("UPDATE bot_routines SET last_status=?1,last_error=?2 WHERE routine_id=(SELECT routine_id FROM bot_routine_runs WHERE run_id=?3)
     AND ?3=(SELECT run_id FROM bot_routine_runs WHERE routine_id=bot_routines.routine_id ORDER BY rowid DESC LIMIT 1)", params![state, err, run])?;
    Ok(())
}

fn change(r: &BotRoutine) -> RpcEvent {
    RpcEvent::BotRoutineUpdated(BotRoutineChanged {
        bot_id: r.bot_id.clone(),
        routine_id: r.routine_id.clone(),
    })
}

impl GatewayState {
    pub(in crate::gateway) fn routine_name_for_turn(
        &self,
        id: &TurnId,
    ) -> RpcResult<Option<String>> {
        self.hub
            .storage
            .transaction(|tx| {
                Ok(tx.query_row(
                    "SELECT r.name FROM bot_routine_runs x JOIN bot_routines r USING(routine_id)
                     WHERE x.run_id=?",
                    [&id.0], |row| row.get(0)).optional()?)
            })
            .map_err(internal)
    }

    pub(in crate::gateway) fn check_routine_input(
        &self,
        adapter: &AdapterKind,
        name: &str,
        text: &str,
    ) -> RpcResult<()> {
        if self.redactor.redact_str(text) != text || self.redactor.redact_str(name) != name {
            return Err(error(409, "Routine input unavailable"));
        }
        self.check_quota(adapter)?;
        if self.quota_summary()?.budget.budget_reached {
            return Err(error(429, "DailyBudgetReached"));
        }
        Ok(())
    }

    pub(in crate::gateway) async fn dispatch_routine(
        self: &Arc<Self>,
        bot: BotDetails,
        call: RpcCall,
        origin: &NodeId,
    ) -> RpcResult<Value> {
        let id = &bot.record.bot_id;
        if matches!(call, RpcCall::BotRoutineList(_) | RpcCall::BotRoutineGet(_)) {
            return self
                .hub
                .storage
                .transaction(|tx| {
                    if let RpcCall::BotRoutineGet(p) = &call {
                        return Ok(serde_json::to_value(get(tx, id, &p.routine_id)?)?);
                    }
                    let rows = tx
                        .prepare(&format!(
                            "{SELECT} WHERE bot_id=? AND deleted=0 ORDER BY routine_id"
                        ))?
                        .query_and_then([&id.0], row)?
                        .collect::<DbResult<Vec<_>>>()?;
                    Ok(serde_json::to_value(rows)?)
                })
                .map_err(failure)
                .map(|v| self.planning_view(v));
        }
        let (outcome, fresh) = self.owner_change(&call, origin, |tx, key| {
            let now = now_ms();
            if !tx
                .prepare("SELECT 1 FROM bots WHERE bot_id=? AND host_node_id=? AND deleted=0")?
                .exists(params![id.0, bot.record.host_node_id.0])?
            {
                return Err(DbError::PlanNotFound);
            }
            let mut reset = false;
            let mut deleted = false;
            let mut r = match &call {
                RpcCall::BotRoutineCreate(p) => {
                    reset = true;
                    BotRoutine {
                        routine_id: Uuid::now_v7().to_string(),
                        bot_id: id.clone(),
                        host_node_id: bot.record.host_node_id.clone(),
                        name: p.name.clone(),
                        prompt: p.prompt.clone(),
                        schedule_kind: p.schedule_kind,
                        schedule_expr: p.schedule_expr.clone(),
                        timezone: p.timezone.clone().unwrap_or_else(|| "UTC".into()),
                        missed_policy: p.missed_policy.unwrap_or(MissedPolicy::Skip),
                        enabled: p.enabled.unwrap_or(true),
                        paused: false,
                        next_run_at_utc_ms: None,
                        last_run_at_utc_ms: None,
                        last_status: None,
                        last_error: None,
                        revision: 0,
                        created_at_ms: now,
                        updated_at_ms: now,
                    }
                }
                RpcCall::BotRoutineUpdate(p) => {
                    let mut r = get(tx, id, &p.routine_id)?;
                    if let Some(v) = p.expected_revision {
                        revision(r.revision, v)?;
                    }
                    if let Some(v) = &p.name {
                        r.name.clone_from(v);
                    }
                    if let Some(v) = &p.prompt {
                        r.prompt.clone_from(v);
                    }
                    if let Some(v) = p.missed_policy {
                        r.missed_policy = v;
                    }
                    if let Some(v) = p.enabled {
                        reset = v && !r.enabled;
                        r.enabled = v;
                    }
                    if let Some(v) = p.schedule_kind {
                        r.schedule_kind = v;
                        reset = true;
                    }
                    if let Some(v) = &p.schedule_expr {
                        r.schedule_expr.clone_from(v);
                        reset = true;
                    }
                    if let Some(v) = &p.timezone {
                        r.timezone.clone_from(v);
                        reset = true;
                    }
                    r
                }
                RpcCall::BotRoutinePause(p)
                | RpcCall::BotRoutineResume(p)
                | RpcCall::BotRoutineRun(p)
                | RpcCall::BotRoutineDelete(p) => {
                    let mut r = get(tx, id, &p.routine_id)?;
                    if let Some(v) = p.expected_revision {
                        revision(r.revision, v)?;
                    }
                    match call {
                        RpcCall::BotRoutinePause(_) => r.paused = true,
                        RpcCall::BotRoutineResume(_) => {
                            reset = r.paused;
                            r.paused = false;
                        }
                        RpcCall::BotRoutineDelete(_) => {
                            deleted = true;
                            r.enabled = false;
                            r.next_run_at_utc_ms = None;
                        }
                        _ => {
                            let run = claim(tx, &r, origin, None, Some(key), now)?
                                .ok_or(DbError::Conflict)?;
                            return Ok(Outcome::Run(Box::new(r), run));
                        }
                    }
                    r
                }
                _ => return Err(DbError::InvalidPlan),
            };
            text(&r.name, 256)?;
            text(&r.prompt, 65536)?;
            let stopping = matches!(&call, RpcCall::BotRoutinePause(_) | RpcCall::BotRoutineDelete(_))
                || matches!(&call, RpcCall::BotRoutineUpdate(p) if p.enabled == Some(false) && p.name.is_none() && p.prompt.is_none());
            if !stopping && (self.redactor.redact_str(&r.prompt) != r.prompt
                || self.redactor.redact_str(&r.name) != r.name) {
                return Err(DbError::InvalidPlan);
            }
            if reset {
                let schedule = Schedule::parse(r.schedule_kind, &r.schedule_expr, &r.timezone)?;
                r.next_run_at_utc_ms = Some(schedule.first(now)?);
            }
            r.revision += 1;
            r.updated_at_ms = now;
            tx.execute(
                "INSERT INTO bot_routines(routine_id,bot_id,host_node_id,controller_node_id,name,prompt,schedule_kind,schedule_expr,
                 timezone,missed_policy,enabled,paused,next_run_at_utc_ms,revision,created_at_ms,updated_at_ms,deleted)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(routine_id) DO UPDATE SET
                 controller_node_id=excluded.controller_node_id,name=excluded.name,prompt=excluded.prompt,schedule_kind=excluded.schedule_kind,
                 schedule_expr=excluded.schedule_expr,timezone=excluded.timezone,missed_policy=excluded.missed_policy,enabled=excluded.enabled,
                 paused=excluded.paused,next_run_at_utc_ms=excluded.next_run_at_utc_ms,revision=excluded.revision,
                 updated_at_ms=excluded.updated_at_ms,deleted=excluded.deleted",
                params![
                    r.routine_id,
                    r.bot_id.0,
                    r.host_node_id.0,
                    origin.0,
                    r.name,
                    r.prompt,
                    serde_json::to_value(r.schedule_kind)?.as_str(),
                    r.schedule_expr,
                    r.timezone,
                    serde_json::to_value(r.missed_policy)?.as_str(),
                    r.enabled,
                    r.paused,
                    r.next_run_at_utc_ms,
                    r.revision,
                    r.created_at_ms,
                    now,
                    deleted
                ],
            )?;
            Ok(Outcome::Reply(serde_json::to_value(r)?))
        })?;
        match outcome {
            Outcome::Reply(v) => {
                if fresh {
                    let r = serde_json::from_value(v.clone()).map_err(internal)?;
                    self.planning_changed(change(&r));
                }
                Ok(v)
            }
            Outcome::Run(r, run) => {
                let state = self.clone();
                let origin = origin.clone();
                tokio::spawn(async move { state.execute_routine(*r, origin, run).await })
                    .await
                    .map_err(internal)?
            }
        }
    }

    async fn execute_routine(
        self: &Arc<Self>,
        r: BotRoutine,
        origin: NodeId,
        run: String,
    ) -> RpcResult<Value> {
        let mut reply = async {
            self.require_bots()?;
            if self.remote(&origin) {
                self.require_bot_peer(&origin)?;
            }
            let bot = self.local_bot(&r.bot_id)?;
            let home = bot
                .record
                .home_thread_id
                .as_ref()
                .ok_or_else(|| error(409, "Missing BotHome"))?;
            let thread = self.thread(home)?;
            let allowed = self
                .hub
                .storage
                .transaction(|tx| {
                    Ok(tx.prepare("SELECT 1 FROM bot_routines r JOIN bots b USING(bot_id)
                     WHERE r.routine_id=?1 AND r.revision=?2 AND r.host_node_id=?3 AND b.host_node_id=?3 AND b.home_thread_id=?4
                     AND r.enabled=1 AND r.paused=0 AND r.deleted=0 AND b.deleted=0 AND b.sleep_status='awake'")?.exists(params![
                        r.routine_id,
                        r.revision,
                        self.mesh.identity.node_id().0,
                        home.0
                    ])?)
                })
                .map_err(internal)?;
            if !allowed {
                return Err(error(409, "Routine or Bot is unavailable or on hold"));
            }
            self.registry
                .ensure_enabled(&thread.adapter)
                .map_err(|_| error(409, "Bot adapter unavailable"))?;
            self.check_routine_input(&thread.adapter, &r.name, &r.prompt)?;
            self.owner_send(
                bot,
                BotSendParams {
                    bot: r.bot_id.0.clone(),
                    text: r.prompt.clone(),
                    mode: BotSendMode::Send,
                    request_id: None,
                },
                &origin,
                Some(TurnId(run.clone())),
            )
            .await
        }
        .await;
        if let Err(e) = &mut reply {
            e.message = self.redactor.redact_diagnostic(&e.message);
            e.data = Some(json!({"recorded":true}));
        }
        self.hub
            .storage
            .transaction(|tx| {
                let key: Option<String> = tx.query_row(
                    "SELECT request_id FROM bot_routine_runs WHERE run_id=?",
                    [&run],
                    |row| row.get(0),
                )?;
                let turn = reply.as_ref().ok().and_then(|v| v["turn_id"].as_str());
                let safe = reply.as_ref().err().map(|e| e.message.as_str());
                tx.execute(
                    "UPDATE bot_routine_runs SET turn_id=?,receipt=? WHERE run_id=?",
                    params![turn, serde_json::to_string(&reply)?, run],
                )?;
                status(
                    tx,
                    &run,
                    if reply.is_ok() { "running" } else { "failed" },
                    safe,
                )?;
                if let Some(key) = key {
                    store_reply(tx, &origin, &key, &reply)?;
                }
                Ok(())
            })
            .map_err(internal)?;
        self.planning_changed(change(&r));
        reply
    }

    fn finish_routines(&self, restart: bool) -> DbResult<()> {
        let events = self.hub.storage.transaction(|tx| {
            let rows = tx
                .prepare("SELECT x.run_id,r.bot_id,x.routine_id,
                 (SELECT e.event_kind FROM thread_events e WHERE e.turn_id=x.turn_id AND e.thread_id=b.home_thread_id
                 AND e.event_kind IN ('turn_completed','turn_cancelled','turn_failed') ORDER BY seq DESC LIMIT 1)
                 FROM bot_routine_runs x JOIN bot_routines r USING(routine_id) JOIN bots b USING(bot_id)
                 WHERE x.status IN ('claimed','running') AND (? OR x.status='running')")?
                .query_map([restart], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        BotId(r.get(1)?),
                        r.get(2)?,
                        r.get::<_, Option<String>>(3)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut events = vec![];
            for (run, bot_id, routine_id, kind) in rows {
                let (result, err) = match kind.as_deref() {
                    Some("turn_completed") => ("completed", None),
                    Some("turn_cancelled") => ("cancelled", None),
                    Some(_) => ("failed", Some("Turn failed")),
                    None if restart => ("unknown", Some("Interrupted before confirmation")),
                    _ => continue,
                };
                status(tx, &run, result, err)?;
                events.push(RpcEvent::BotRoutineUpdated(BotRoutineChanged {
                    bot_id,
                    routine_id,
                }));
            }
            Ok(events)
        })?;
        for e in events {
            self.planning_changed(e);
        }
        Ok(())
    }

    fn due_routines(self: &Arc<Self>, started: i64) -> DbResult<()> {
        let due = self.hub.storage.transaction(|tx| {
            let now = now_ms();
            let rows = tx
                .prepare(&format!("{SELECT} WHERE enabled=1 AND paused=0 AND deleted=0 AND host_node_id=? AND next_run_at_utc_ms<=?
                 AND EXISTS(SELECT 1 FROM bots WHERE bot_id=bot_routines.bot_id AND host_node_id=bot_routines.host_node_id AND deleted=0)
                 ORDER BY next_run_at_utc_ms LIMIT 32"))?
                .query_and_then(
                    params![self.mesh.identity.node_id().0, now],
                    |v| -> DbResult<_> { Ok((row(v)?, NodeId(v.get(18)?))) },
                )?
                .collect::<DbResult<Vec<_>>>()?;
            let mut work = vec![];
            for (r, origin) in rows {
                let due = r.next_run_at_utc_ms.ok_or(DbError::InvalidPlan)?;
                let schedule = Schedule::parse(r.schedule_kind, &r.schedule_expr, &r.timezone)?;
                let (slot, next) = schedule.advance(due, now, r.missed_policy, due < started);
                tx.execute("UPDATE bot_routines SET next_run_at_utc_ms=? WHERE routine_id=?", params![next, r.routine_id])?;
                let run = match slot {
                    Some(t) => claim(tx, &r, &origin, Some(t), None, now)?,
                    None => None,
                };
                work.push((r, origin, run));
            }
            Ok(work)
        })?;
        for (r, origin, run) in due {
            if let Some(run) = run {
                let state = self.clone();
                tokio::spawn(async move {
                    let _ = state.execute_routine(r, origin, run).await;
                });
            } else {
                self.planning_changed(change(&r));
            }
        }
        Ok(())
    }

    pub(in crate::gateway) fn start_routines(self: &Arc<Self>) {
        if !self.bots_enabled {
            return;
        }
        let started = now_ms();
        if self.finish_routines(true).is_err() {
            eprintln!("Routine recovery failed");
        }
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut timer = tokio::time::interval(Duration::from_millis(500));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                timer.tick().await;
                let Some(state) = weak.upgrade() else {
                    break;
                };
                if !state.bots_enabled {
                    break;
                }
                if state
                    .finish_routines(false)
                    .and_then(|_| state.due_routines(started))
                    .is_err()
                {
                    eprintln!("Routine reconciliation failed");
                }
            }
        });
    }
}
