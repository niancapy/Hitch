//! Host-local writes share the caller's IMMEDIATE transaction with planning receipts.
use crate::{Result, Storage, StorageError, threads::label};
use StorageError::{Conflict, InvalidPlan, PlanNotFound};
use hitchd_protocol::*;
use rusqlite::{OptionalExtension, Row, Transaction, params};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

mod sync;

// Provider keys may have been registered since the last v18 write.
pub(super) fn redact_legacy_tasks(
    tx: &Transaction<'_>,
    redactor: &crate::SecretRedactor,
) -> Result<()> {
    let mut changed = Vec::new();
    {
        let mut query = tx.prepare("SELECT task_id,title,description FROM room_goal_tasks")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let title: String = row.get(1)?;
            let description: String = row.get(2)?;
            let clean = (
                redactor.redact_str(&title),
                redactor.redact_str(&description),
            );
            if clean.0 != title || clean.1 != description {
                changed.push((clean.0, clean.1, row.get::<_, String>(0)?));
            }
        }
    }
    for values in changed {
        tx.execute(
            "UPDATE room_goal_tasks SET title=?,description=? WHERE task_id=?",
            values,
        )?;
    }
    Ok(())
}

pub struct TicketTx<'a> {
    tx: &'a Transaction<'a>,
    store: &'a Storage,
    peers: &'a [BotDetails],
}

pub struct TicketActor {
    pub host_node_id: NodeId,
    pub origin_node_id: NodeId,
    pub kind: TicketActorKind,
    pub id: String,
    pub bots_enabled: bool,
}

pub struct TicketRequest<'a> {
    pub actor: &'a TicketActor,
    pub method: &'a str,
    pub key: &'a str,
    pub digest: &'a [u8],
}

// Ticket tables use the wire field names, with a _json suffix for structured values.
fn decode<T: DeserializeOwned>(row: &Row<'_>) -> Result<T> {
    use rusqlite::types::Value as Sql;
    let mut object = serde_json::Map::new();
    for (i, name) in row.as_ref().column_names().into_iter().enumerate() {
        let value = match row.get(i)? {
            Sql::Null => Value::Null,
            Sql::Text(s) if name.ends_with("_json") => serde_json::from_str(&s)?,
            Sql::Text(s) => Value::String(s),
            Sql::Integer(n)
                if matches!(name, "require_heterogeneous_review" | "deleted" | "paused") =>
            {
                Value::Bool(n != 0)
            }
            Sql::Integer(n) => n.into(),
            Sql::Real(n) => n.into(),
            Sql::Blob(_) => return Err(InvalidPlan),
        };
        object.insert(name.trim_end_matches("_json").to_owned(), value);
    }
    if let Some(Value::Object(fields)) = object.remove("mirror") {
        object.extend(fields);
    }
    Ok(serde_json::from_value(Value::Object(object))?)
}

impl Storage {
    pub fn tickets<'a>(&'a self, tx: &'a Transaction<'_>) -> TicketTx<'a> {
        TicketTx {
            tx,
            store: self,
            peers: &[],
        }
    }

    fn visible<T: DeserializeOwned + serde::Serialize>(&self, data: T) -> Result<T> {
        Ok(serde_json::from_value(
            self.redactor.redact_json(&serde_json::to_value(data)?),
        )?)
    }

    pub fn ticket(&self, id: &TicketId) -> Result<TicketGetResult> {
        self.transaction(|tx| {
            let tickets = self.tickets(tx);
            let ticket = tickets.get(id)?;
            let budget = tickets.budget(&ticket.root_ticket_id)?;
            let reviews = tx
                .prepare("SELECT * FROM ticket_reviews WHERE ticket_id=? ORDER BY round")?
                .query_and_then([&id.0], decode)?
                .collect::<Result<_>>()?;
            self.visible(TicketGetResult {
                ticket,
                budget,
                reviews,
            })
        })
    }

    pub fn list_tickets(&self, p: &TicketListParams) -> Result<Vec<TicketRecord>> {
        self.list_visible_tickets(p, None, None)
    }

    pub fn list_visible_tickets(
        &self,
        p: &TicketListParams,
        bot: Option<&BotCapabilityToken>,
        seat: Option<&TicketId>,
    ) -> Result<Vec<TicketRecord>> {
        let db = self.db()?;
        let mut stmt = db.prepare(
                "SELECT t.*,e.payload_json->'$._mirror' AS mirror_json FROM tickets t
            JOIN ticket_events e USING(ticket_id,host_node_id,host_seq) WHERE t.deleted=0 AND (?1 IS NULL OR host_node_id=?1)
            AND (?2 IS NULL OR coalesce(group_id,e.payload_json->>'$._mirror.group_id')=?2) AND (?3 IS NULL OR project_id=?3)
            AND (?4 IS NULL OR status=?4) AND (?5 IS NULL OR assignee_id=?5)
            AND (?8 IS NULL OR t.ticket_id=?8)
            AND (?9 IS NULL OR (
              (t.mount_id IS NULL OR t.mount_id IN (SELECT value FROM json_each(?10)))
              AND (t.group_id IS NULL OR EXISTS (
                SELECT 1 FROM bot_groups g JOIN bot_group_members m USING(group_id)
                WHERE g.group_id=t.group_id AND g.deleted=0 AND m.deleted=0
                AND m.member_kind='bot' AND m.member_id=?9 AND m.bot_host_node_id=?11))))
            ORDER BY updated_at_ms DESC,ticket_id LIMIT ?6 OFFSET ?7",
            )?;
        let rows = stmt.query_and_then(
            params![
                p.host_node_id.as_ref().map(|v| &v.0),
                p.group_id.as_ref().map(|v| &v.0),
                p.project_id.as_ref().map(|v| &v.0),
                p.status.map(label).transpose()?,
                p.assignee_id,
                p.limit.unwrap_or(30).clamp(1, 200),
                p.offset.unwrap_or_default(),
                seat.map(|v| &v.0),
                bot.map(|b| &b.bot_id.0),
                bot.map(|b| serde_json::to_string(&b.allowed_mount_ids))
                    .transpose()?,
                bot.map(|b| &b.issuer_node_id.0),
            ],
            |row| self.visible(decode(row)?),
        )?;
        sync::page(rows)
    }

    pub fn ticket_events(&self, p: &TicketEventsParams) -> Result<Vec<TicketEventRecord>> {
        let db = self.db()?;
        let mut stmt = db.prepare(
            "SELECT * FROM ticket_events WHERE ticket_id=?1 AND seq>?2
            AND (?3 IS NULL OR host_node_id=?3) ORDER BY seq LIMIT ?4",
        )?;
        let rows = stmt.query_and_then(
            params![
                p.ticket_id.0,
                p.after_seq,
                p.host_node_id.as_ref().map(|v| &v.0),
                p.limit.clamp(1, 200)
            ],
            |row| {
                let mut event: TicketEventRecord = decode(row)?;
                sync::strip_meta(&mut event);
                self.visible(event)
            },
        )?;
        sync::page(rows)
    }
}

impl TicketTx<'_> {
    pub fn get(&self, id: &TicketId) -> Result<TicketRecord> {
        self.tx
            .prepare("SELECT t.*,e.payload_json->'$._mirror' AS mirror_json FROM tickets t
            JOIN ticket_events e USING(ticket_id,host_node_id,host_seq) WHERE t.ticket_id=? AND t.deleted=0")?
            .query_and_then([&id.0], decode)?
            .next()
            .ok_or(PlanNotFound)?
    }

    pub fn budget(&self, id: &TicketId) -> Result<TicketRootBudget> {
        self.tx
            .prepare("SELECT * FROM ticket_root_budgets WHERE root_ticket_id=?")?
            .query_and_then([&id.0], decode)?
            .next()
            .ok_or(PlanNotFound)?
    }

    pub fn room(&self, group: &GroupId, host: &NodeId) -> Result<(String, bool)> {
        self.tx.query_row("SELECT hold_id,paused FROM bot_groups g WHERE group_id=?1 AND deleted=0 AND ?2=(
            SELECT actor_node_id FROM mesh_oplog WHERE entity_kind='bot_group' AND op_action='upsert'
            AND entity_id=g.group_id AND coalesce(json_extract(payload_json,'$.last_hlc_key'),'')=''
            ORDER BY hlc_physical_ms,hlc_logical,actor_node_id LIMIT 1)",params![group.0,host.0],
            |r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or(PlanNotFound)
    }

    pub fn with_peer_defaults<'a>(&'a self, peers: &'a [BotDetails]) -> TicketTx<'a> {
        TicketTx {
            tx: self.tx,
            store: self.store,
            peers,
        }
    }

    pub fn direct_engine(&self, id: &str, node: &NodeId) -> Result<(String, Option<String>)> {
        let slot: String = self
            .tx
            .query_row(
                "SELECT adapter_slot FROM threads WHERE thread_id=? AND origin_node_id=?
               AND thread_kind='direct' AND bot_id IS NULL",
                params![id, node.0],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(Conflict)?;
        let adapter = crate::parse_adapter_slot(slot.clone())?;
        let model = Storage::model_change(self.tx, &ThreadId(id.to_owned()), &adapter)?;
        Ok((slot, model.map(|pin| pin.model)))
    }

    pub fn bot(
        &self,
        id: &str,
        group: Option<&GroupId>,
    ) -> Result<(NodeId, Option<String>, Option<String>)> {
        let (host, adapter, model): (NodeId, Option<String>, Option<String>) = self
            .tx
            .query_row(
                "SELECT host_node_id,default_adapter,default_model FROM bots b
            WHERE bot_id=?1 AND deleted=0 AND (?2 IS NULL OR EXISTS(
                SELECT 1 FROM bot_group_members WHERE group_id=?2 AND member_kind='bot'
                AND member_id=b.bot_id AND bot_host_node_id=b.host_node_id AND deleted=0))",
                params![id, group.map(|g| &g.0)],
                |r| Ok((NodeId(r.get(0)?), r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .ok_or(InvalidPlan)?;
        if let Some(peer) = self
            .peers
            .iter()
            .find(|b| b.record.bot_id.0 == id && b.record.host_node_id == host)
        {
            return Ok((
                host,
                peer.default_adapter
                    .as_ref()
                    .map(crate::adapter_slot)
                    .transpose()?,
                peer.default_model.clone(),
            ));
        }
        let adapter = adapter
            .map(crate::parse_adapter_slot)
            .transpose()?
            .as_ref()
            .map(crate::adapter_slot)
            .transpose()?;
        Ok((host, adapter, model))
    }

    pub fn replay(&self, request: &TicketRequest<'_>) -> Result<Option<TicketRecord>> {
        let saved = self
            .tx
            .query_row(
                "SELECT method,digest,receipt_json FROM ticket_requests
            WHERE origin_node_id=? AND request_id=?",
                params![request.actor.origin_node_id.0, request.key],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Vec<u8>>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((method, digest, receipt)) = saved else {
            return Ok(None);
        };
        if method != request.method || digest != request.digest {
            return Err(Conflict);
        }
        Ok(Some(serde_json::from_value(
            self.store
                .redactor
                .redact_json(&serde_json::from_str(&receipt)?),
        )?))
    }

    pub fn dependencies_ready(&self, t: &TicketRecord) -> Result<bool> {
        if t.deps.len() > 256 {
            return Err(InvalidPlan);
        }
        let (valid,ready)=self.tx.query_row("WITH RECURSIVE ancestors(id) AS (
            SELECT value FROM json_each(?1) UNION SELECT j.value FROM ancestors a
            JOIN tickets t ON t.ticket_id=a.id JOIN json_each(t.deps_json) j)
            SELECT NOT EXISTS(SELECT 1 FROM ancestors LEFT JOIN tickets ON ticket_id=id
                WHERE ticket_id IS NULL OR id=?2 OR host_node_id<>?3 OR deleted<>0
                OR (?4 IS NOT NULL AND group_id IS NOT ?4))
            AND (SELECT count(DISTINCT value) FROM json_each(?1))=json_array_length(?1),
            NOT EXISTS(SELECT 1 FROM json_each(?1) j JOIN tickets ON ticket_id=j.value WHERE status<>'done')",
            params![serde_json::to_string(&t.deps)?,t.ticket_id.0,t.host_node_id.0,t.group_id.as_ref().map(|g|&g.0)],
            |r|Ok((r.get::<_,bool>(0)?,r.get(1)?)))?;
        if !valid {
            return Err(InvalidPlan);
        }
        Ok(ready)
    }

    pub fn link_run(
        &self,
        t: &mut TicketRecord,
        parent: &ThreadId,
        task: Option<&str>,
        run: Option<&WorkerRunId>,
    ) -> Result<()> {
        if t.linked_run_id.is_some() || (task.is_none() && run.is_none()) {
            return Err(Conflict);
        }
        let (key,run,status,artifact)=self.tx.query_row(
            "SELECT o.task_id,o.run_id,o.status,json_extract(d.delivery,'$.artifact.artifact_id')
            FROM orchestration_tasks o LEFT JOIN worker_deliveries d USING(run_id)
            WHERE o.parent_thread_id=?1 AND (?2 IS NULL OR o.task_id=?2) AND (?3 IS NULL OR o.run_id=?3)
            AND NOT EXISTS(SELECT 1 FROM tickets WHERE linked_run_id=o.run_id
                OR (linked_parent_thread_id=?1 AND linked_orch_task_id=o.task_id))",
            params![parent.0,task,run.map(|r|&r.0)],
            |r| Ok((r.get(0)?,r.get(1)?,r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?))).optional()?.ok_or(Conflict)?;
        t.linked_parent_thread_id = Some(parent.clone());
        t.linked_orch_task_id = Some(key);
        t.linked_run_id = Some(WorkerRunId(run));
        t.latest_artifact_id = artifact.map(ArtifactId);
        use OrchestrationTaskStatus as O;
        use TicketStatus as S;
        (t.status, t.block_kind) = match serde_json::from_value(Value::String(status))? {
            O::Blocked => (S::Blocked, Some(TicketBlockKind::Deps)),
            O::Ready => (S::Open, None),
            O::Dispatched => (S::InProgress, None),
            O::Succeeded => (S::Done, None),
            O::Failed => (S::Blocked, Some(TicketBlockKind::Failure)),
            O::Cancelled => (S::Cancelled, None),
        };
        Ok(())
    }

    pub fn next_round(&self, id: &TicketId) -> Result<u32> {
        Ok(self.tx.query_row(
            "SELECT coalesce(max(round),0)+1 FROM ticket_reviews WHERE ticket_id=?",
            [&id.0],
            |r| r.get(0),
        )?)
    }

    pub fn review(&self, r: &TicketReviewRecord) -> Result<()> {
        let data = self.store.redacted_json(r)?;
        let rows=self.tx.execute("INSERT INTO ticket_reviews(review_id,ticket_id,round,reviewer_kind,reviewer_id,
            reviewer_node_id,executor_adapter_slot,reviewer_adapter_slot,verdict,verify_receipt_json,
            findings_md,p0_count,p1_count,created_at_ms,resolved_at_ms)
            VALUES(?1->>'review_id',?1->>'ticket_id',?1->>'round',?1->>'reviewer_kind',?1->>'reviewer_id',
                ?1->>'reviewer_node_id',?1->>'executor_adapter_slot',?1->>'reviewer_adapter_slot',
                ?1->>'verdict',?1->>'verify_receipt',?1->>'findings_md',?1->>'p0_count',?1->>'p1_count',
                ?1->>'created_at_ms',?1->>'resolved_at_ms')
            ON CONFLICT(review_id) DO UPDATE SET verdict=excluded.verdict,findings_md=excluded.findings_md,
                p0_count=excluded.p0_count,p1_count=excluded.p1_count,resolved_at_ms=excluded.resolved_at_ms
            WHERE ticket_reviews.ticket_id=excluded.ticket_id AND ticket_reviews.round=excluded.round AND ticket_reviews.verdict='pending' AND excluded.verdict<>'pending'",[data])?;
        if rows != 1 {
            return Err(Conflict);
        }
        Ok(())
    }

    pub fn pending_review(&self, id: &TicketId) -> Result<TicketReviewRecord> {
        self.tx
            .prepare("SELECT * FROM ticket_reviews WHERE ticket_id=? AND verdict='pending'")?
            .query_and_then([&id.0], decode)?
            .next()
            .ok_or(Conflict)?
    }

    pub fn next_display(&self, host: &NodeId) -> Result<u64> {
        Ok(self.tx.query_row(
            "SELECT coalesce(max(display_seq),0)+1 FROM tickets WHERE host_node_id=?",
            [&host.0],
            |r| r.get(0),
        )?)
    }

    pub fn save(
        &self,
        request: &TicketRequest<'_>,
        mut t: TicketRecord,
        previous: Option<TicketStatus>,
        budget: &TicketRootBudget,
        mut payload: Value,
    ) -> Result<TicketRecord> {
        let actor = request.actor;
        let now = t.updated_at_ms;
        t.revision += 1;
        t.host_seq = self.tx.query_row(
            "SELECT coalesce(max(host_seq),0)+1 FROM ticket_events WHERE host_node_id=?",
            [&t.host_node_id.0],
            |r| r.get(0),
        )?;
        if matches!(
            t.block_kind,
            Some(TicketBlockKind::DecisionGate | TicketBlockKind::ReworkExhausted)
        ) && t.active_proposal_id.is_none()
        {
            let id = ProposalId(format!("ticket:{}:{}", t.ticket_id.0, t.revision));
            let item = InboxItem::DecisionGate {
                proposal_id: id.clone(),
                bot_id: BotId(if t.assignee_kind == TicketAssigneeKind::Bot {
                    t.assignee_id.clone().unwrap_or_default()
                } else {
                    String::new()
                }),
                project_id: t.project_id.clone(),
                thread_id: ThreadId(String::new()),
                title: format!(
                    "#{} {}",
                    t.display_seq,
                    self.store.redactor.redact_str(&t.title)
                ),
                summary_md: self.store.redactor.redact_str(
                    t.blocked_reason
                        .as_deref()
                        .unwrap_or("Rework limit reached"),
                ),
                options: vec!["Reopen".into(), "Cancel".into()],
                created_at_ms: now,
            };
            self.store.insert_proposal_tx(self.tx, &item, None)?;
            t.active_proposal_id = Some(id);
        }
        if t.status == TicketStatus::Cancelled
            && let Some(id) = t.active_proposal_id.take()
        {
            let rows = self.tx.execute(
                "UPDATE needs_you_proposals SET status='expired', resolved_at_ms=? WHERE proposal_id=? AND status='pending'",
                params![now,id.0],
            )?;
            if rows != 1 {
                return Err(Conflict);
            }
            payload["expired_proposal_id"] = json!(id);
        }
        let data = self.store.redacted_json(&t)?;
        let clean: TicketRecord = serde_json::from_str(&data)?;
        if self.store.redactor.sensitive_identifier(request.key)
            || clean.ticket_id != t.ticket_id
            || clean.root_ticket_id != t.root_ticket_id
            || clean.parent_ticket_id != t.parent_ticket_id
            || clean.group_id != t.group_id
            || clean.project_id != t.project_id
            || clean.mount_id != t.mount_id
            || clean.assignee_node_id != t.assignee_node_id
            || clean.reviewer_node_id != t.reviewer_node_id
            || clean.linked_run_id != t.linked_run_id
            || clean.linked_parent_thread_id != t.linked_parent_thread_id
            || clean.host_node_id != t.host_node_id
            || clean.assignee_id != t.assignee_id
            || clean.reviewer_id != t.reviewer_id
            || clean.verify_commands != t.verify_commands
            || clean.deps != t.deps
            || clean.delegation_chain != t.delegation_chain
            || clean.linked_orch_task_id != t.linked_orch_task_id
            || self.store.redactor.sensitive_identifier(&actor.id)
            || self
                .store
                .redactor
                .sensitive_identifier(&actor.origin_node_id.0)
        {
            return Err(StorageError::SensitiveIdentifier);
        }
        if [&t, &clean].iter().any(|v| {
            v.title.trim().is_empty()
                || v.title.len() > 256
                || v.description_md.len() > 16384
                || v.acceptance_md.len() > 8192
        }) {
            return Err(InvalidPlan);
        }
        self.snapshot(&data)?;
        if previous == Some(TicketStatus::InReview) && t.status == TicketStatus::Cancelled {
            self.tx.execute(
                "DELETE FROM ticket_reviews WHERE ticket_id=? AND verdict='pending'",
                [&t.ticket_id.0],
            )?;
        }
        self.save_budget(budget)?;
        let mut payload = self.store.redactor.redact_json(&payload);
        payload["_receipt"] = json!(request.key);
        payload["_budget"] = json!(budget);
        if let Some(id) = payload["review_id"].as_str() {
            let review: TicketReviewRecord = self
                .tx
                .prepare("SELECT * FROM ticket_reviews WHERE review_id=?")?
                .query_and_then([id], decode)?
                .next()
                .ok_or(Conflict)??;
            payload["_review"] = json!(review);
        }
        let payload = payload.to_string();
        // An unsendable change would block all later sequences on this host.
        if data.len() + payload.len() > sync::PAGE_BYTES {
            return Err(InvalidPlan);
        }
        let kind = if previous.is_none() {
            "created"
        } else {
            request.method.trim_start_matches("ticket.")
        };
        self.tx.execute("INSERT INTO ticket_events VALUES(?1,
            (SELECT coalesce(max(seq),0)+1 FROM ticket_events WHERE ticket_id=?1),?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![t.ticket_id.0,t.host_node_id.0,t.host_seq,kind,label(actor.kind)?,actor.id,actor.origin_node_id.0,
                previous.map(label).transpose()?,label(t.status)?,payload,now])?;
        self.remember(request, &clean)?;
        Ok(clean)
    }

    pub fn remember(&self, request: &TicketRequest<'_>, t: &TicketRecord) -> Result<()> {
        let actor = request.actor;
        let data = self.store.redacted_json(t)?;
        let now = t.updated_at_ms;
        self.tx.execute(
            "INSERT INTO ticket_requests VALUES(?,?,?,?,?,?)",
            params![
                actor.origin_node_id.0,
                request.key,
                request.method,
                request.digest,
                data,
                now
            ],
        )?;
        Ok(())
    }

    fn snapshot(&self, data: &str) -> Result<()> {
        let rows=self.tx.execute("INSERT INTO tickets(
            ticket_id,host_node_id,display_seq,project_id,mount_id,group_id,parent_ticket_id,root_ticket_id,
            ticket_depth,origin_root_msg_id,origin_hold_id,creator_kind,creator_id,creator_node_id,
            assignee_kind,assignee_id,assignee_node_id,reviewer_kind,reviewer_id,reviewer_node_id,
            claimed_by_id,claimed_at_ms,delegation_chain_json,title,description_md,acceptance_md,kind,priority,
            deps_json,verify_commands_json,allowed_paths_json,delivery_mode,require_heterogeneous_review,
            status,block_kind,blocked_reason,rework_count,max_reworks,revision,host_seq,
            linked_parent_thread_id,linked_orch_task_id,linked_run_id,active_proposal_id,latest_artifact_id,
            latest_verify_receipt_json,worktree_ref_json,created_at_ms,updated_at_ms,closed_at_ms)
            VALUES(?1->>'ticket_id',?1->>'host_node_id',?1->>'display_seq',?1->>'project_id',?1->>'mount_id',
            ?1->>'group_id',?1->>'parent_ticket_id',?1->>'root_ticket_id',?1->>'ticket_depth',?1->>'origin_root_msg_id',
            ?1->>'origin_hold_id',?1->>'creator_kind',?1->>'creator_id',?1->>'creator_node_id',
            ?1->>'assignee_kind',?1->>'assignee_id',?1->>'assignee_node_id',?1->>'reviewer_kind',
            ?1->>'reviewer_id',?1->>'reviewer_node_id',?1->>'claimed_by_id',?1->>'claimed_at_ms',
            ?1->>'delegation_chain',?1->>'title',?1->>'description_md',?1->>'acceptance_md',?1->>'kind',
            ?1->>'priority',?1->>'deps',?1->>'verify_commands',?1->>'allowed_paths',?1->>'delivery_mode',
            ?1->>'require_heterogeneous_review',?1->>'status',?1->>'block_kind',?1->>'blocked_reason',
            ?1->>'rework_count',?1->>'max_reworks',?1->>'revision',?1->>'host_seq',?1->>'linked_parent_thread_id',
            ?1->>'linked_orch_task_id',?1->>'linked_run_id',?1->>'active_proposal_id',?1->>'latest_artifact_id',
            ?1->>'latest_verify_receipt',
            CASE WHEN ?1->>'worktree_ref' IS NULL THEN NULL ELSE ?1->'worktree_ref' END,
            ?1->>'created_at_ms',?1->>'updated_at_ms',?1->>'closed_at_ms')
            ON CONFLICT(ticket_id) DO UPDATE SET
            mount_id=excluded.mount_id,
            assignee_kind=excluded.assignee_kind,assignee_id=excluded.assignee_id,assignee_node_id=excluded.assignee_node_id,
            reviewer_kind=excluded.reviewer_kind,reviewer_id=excluded.reviewer_id,reviewer_node_id=excluded.reviewer_node_id,
            claimed_by_id=excluded.claimed_by_id,claimed_at_ms=excluded.claimed_at_ms,delegation_chain_json=excluded.delegation_chain_json,
            title=excluded.title,description_md=excluded.description_md,acceptance_md=excluded.acceptance_md,priority=excluded.priority,
            deps_json=excluded.deps_json,verify_commands_json=excluded.verify_commands_json,allowed_paths_json=excluded.allowed_paths_json,
            require_heterogeneous_review=excluded.require_heterogeneous_review,status=excluded.status,block_kind=excluded.block_kind,
            blocked_reason=excluded.blocked_reason,rework_count=excluded.rework_count,revision=excluded.revision,host_seq=excluded.host_seq,
            linked_parent_thread_id=excluded.linked_parent_thread_id,linked_orch_task_id=excluded.linked_orch_task_id,
            linked_run_id=excluded.linked_run_id,active_proposal_id=excluded.active_proposal_id,latest_artifact_id=excluded.latest_artifact_id,
            latest_verify_receipt_json=excluded.latest_verify_receipt_json,worktree_ref_json=excluded.worktree_ref_json,
            updated_at_ms=excluded.updated_at_ms,closed_at_ms=excluded.closed_at_ms
            WHERE tickets.revision=excluded.revision-1 AND tickets.host_node_id=excluded.host_node_id AND tickets.deleted=0",[&data])?;
        if rows != 1 {
            return Err(Conflict);
        }
        Ok(())
    }

    fn save_budget(&self, budget: &TicketRootBudget) -> Result<()> {
        let now = budget.updated_at_ms;
        self.tx.execute("INSERT INTO ticket_root_budgets(root_ticket_id,host_node_id,max_total_subtickets,
                created_subtickets,hops_used,paused,updated_at_ms) VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(root_ticket_id) DO UPDATE SET max_total_subtickets=excluded.max_total_subtickets,
                created_subtickets=excluded.created_subtickets,hops_used=excluded.hops_used,paused=excluded.paused,
                updated_at_ms=excluded.updated_at_ms WHERE ticket_root_budgets.host_node_id=excluded.host_node_id",params![budget.root_ticket_id.0,budget.host_node_id.0,
                budget.max_total_subtickets,budget.created_subtickets,budget.hops_used,budget.paused,now])?;
        Ok(())
    }
}

// Connection-local so v19 stays frozen. SQL dependency unlocks bypass TicketTx::save.
pub(super) fn install_wakeups(db: &rusqlite::Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TEMP TRIGGER queue_ticket_wakeup AFTER INSERT ON main.ticket_events
         WHEN NEW.payload_json->'$._mirror' IS NULL
          AND (NEW.from_status IS NOT NEW.to_status OR NEW.event_kind IN ('assign','transfer'))
         BEGIN
           UPDATE ticket_wakeups SET status=CASE
             WHEN NEW.actor_kind='bot' AND target_bot_id=NEW.actor_id AND target_node_id=NEW.actor_node_id
               THEN 'delivered' ELSE 'expired' END
             WHERE ticket_id=NEW.ticket_id AND status='pending';
           INSERT INTO ticket_wakeups(ticket_id,event_seq,target_bot_id,target_node_id,reason,status,retry_at_ms)
           SELECT ticket_id,NEW.seq,
              CASE status WHEN 'in_review' THEN reviewer_id ELSE assignee_id END,
              CASE status WHEN 'in_review' THEN reviewer_node_id ELSE assignee_node_id END,
              status,'pending',0
           FROM tickets WHERE ticket_id=NEW.ticket_id AND deleted=0 AND linked_run_id IS NULL AND
              ((status IN ('open','rework') AND assignee_kind='bot')
                OR (status='in_review' AND reviewer_kind='bot'));
         END;"
    )?;
    Ok(())
}
