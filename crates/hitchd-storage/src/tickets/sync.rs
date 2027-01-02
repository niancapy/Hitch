use super::*;

pub(super) const PAGE_BYTES: usize = 2 * 1024 * 1024;

pub(super) fn page<T: serde::Serialize>(rows: impl Iterator<Item = Result<T>>) -> Result<Vec<T>> {
    let mut page = Vec::new();
    let mut bytes = 0;
    for row in rows {
        let row = row?;
        bytes += serde_json::to_vec(&row)?.len();
        if bytes > PAGE_BYTES && !page.is_empty() {
            break;
        }
        page.push(row);
    }
    Ok(page)
}

pub(super) fn strip_meta(event: &mut TicketEventRecord) {
    if let Some(map) = event.payload.as_object_mut() {
        for key in ["_receipt", "_budget", "_review", "_mirror"] {
            map.remove(key);
        }
    }
}

fn cursor(db: &rusqlite::Connection, peer: &NodeId) -> Result<u64> {
    Ok(db.query_row(
        "SELECT coalesce((SELECT last_host_seq FROM ticket_sync_cursors WHERE peer_node_id=?),0)",
        [&peer.0],
        |r| r.get(0),
    )?)
}

impl TicketTx<'_> {
    fn event_snapshot(&self, event: &mut TicketEventRecord) -> Result<TicketRecord> {
        if let Some(key) = event
            .payload
            .as_object_mut()
            .and_then(|m| m.remove("_receipt"))
        {
            let raw: String = self.tx.query_row(
                "SELECT receipt_json FROM ticket_requests WHERE origin_node_id=? AND request_id=?",
                params![event.actor_node_id.0, key.as_str()],
                |r| r.get(0),
            )?;
            return Ok(serde_json::from_str(&raw)?);
        }
        // SQL projections have no request. Replay their delta on the preceding receipt,
        // so later edits cannot leak back into a deps_ready or Worker snapshot.
        let mut t = self.get(&event.ticket_id)?;
        event.payload["_budget"] = json!(self.budget(&t.root_ticket_id)?);
        if t.host_seq == event.host_seq {
            return Ok(t);
        }
        let last: u64 = self.tx.query_row(
            "SELECT max(seq) FROM ticket_events WHERE ticket_id=?",
            [&t.ticket_id.0],
            |r| r.get(0),
        )?;
        let revision = t.revision.checked_sub(last - event.seq).ok_or(Conflict)?;
        let prior: Option<(String,String)> = self.tx.query_row(
            "SELECT r.receipt_json,e.payload_json->'$._budget' FROM ticket_events e JOIN ticket_requests r
             ON r.origin_node_id=e.actor_node_id AND r.request_id=e.payload_json->>'$._receipt'
             WHERE e.ticket_id=? AND e.seq<? ORDER BY e.seq DESC LIMIT 1",
            params![t.ticket_id.0,event.seq], |r| Ok((r.get(0)?,r.get(1)?)),
        ).optional()?;
        if let Some((record, budget)) = prior {
            t = serde_json::from_str(&record)?;
            event.payload["_budget"] = serde_json::from_str(&budget)?;
        }
        t.revision = revision;
        t.host_seq = event.host_seq;
        t.status = event.to_status;
        t.updated_at_ms = event.created_at_ms;
        t.block_kind = (t.status == TicketStatus::Blocked).then_some(
            if event.event_kind == "worker_feedback" {
                TicketBlockKind::Failure
            } else {
                t.block_kind.unwrap_or(TicketBlockKind::Deps)
            },
        );
        t.closed_at_ms = matches!(t.status, TicketStatus::Done | TicketStatus::Cancelled)
            .then_some(t.updated_at_ms);
        if let Some(id) = event.payload["run_id"].as_str() {
            t.linked_run_id = Some(WorkerRunId(id.into()));
            t.latest_artifact_id = self.tx.query_row(
                "SELECT delivery->>'$.artifact.artifact_id' FROM worker_deliveries WHERE run_id=?",
                [id], |r| r.get::<_,Option<String>>(0),
            ).optional()?.flatten().map(ArtifactId);
        }
        Ok(t)
    }
}

impl Storage {
    pub fn ticket_cursor(&self, peer: &NodeId) -> Result<u64> {
        cursor(&*self.db()?, peer)
    }

    pub fn ticket_head(&self, host: &NodeId) -> Result<u64> {
        Ok(self.db()?.query_row(
            "SELECT coalesce(max(host_seq),0) FROM ticket_events WHERE host_node_id=?",
            [&host.0],
            |r| r.get(0),
        )?)
    }

    pub fn ticket_changes(
        &self,
        p: &TicketSyncSinceParams,
    ) -> Result<Vec<TicketChangedNotification>> {
        self.transaction(|tx| {
            let db = self.tickets(tx);
            let events = tx.prepare(
                "SELECT * FROM ticket_events WHERE host_node_id=? AND host_seq>? ORDER BY host_seq LIMIT ?",
            )?.query_and_then(
                params![p.host_node_id.0,p.after_host_seq,p.limit.clamp(1,32)], decode::<TicketEventRecord>,
            )?.collect::<Result<Vec<_>>>()?;
            page(events.into_iter().map(|mut event| {
                let snapshot = db.event_snapshot(&mut event)?;
                if snapshot.ticket_id != event.ticket_id || snapshot.host_node_id != p.host_node_id
                    || snapshot.host_seq != event.host_seq {
                    return Err(Conflict);
                }
                Ok(TicketChangedNotification {
                    ticket_id: event.ticket_id.clone(),
                    host_node_id: p.host_node_id.clone(),
                    revision: snapshot.revision,
                    host_seq: event.host_seq,
                    snapshot: self.visible(snapshot)?,
                    event: self.visible(event)?,
                })
            }))
        })
    }

    pub fn mirror_ticket(
        &self,
        peer: &NodeId,
        change: &TicketChangedNotification,
    ) -> Result<Option<TicketChangedNotification>> {
        let change = self.visible(change.clone())?;
        let t = &change.snapshot;
        let e = &change.event;
        if &change.host_node_id != peer
            || &t.host_node_id != peer
            || &e.host_node_id != peer
            || t.ticket_id != change.ticket_id
            || t.ticket_id != e.ticket_id
            || t.host_seq != change.host_seq
            || t.host_seq != e.host_seq
            || t.revision != change.revision
            || t.status != e.to_status
            || t.deleted
            || t.revision == 0
            || e.seq == 0
            || e.host_seq == 0
            || !e.payload.is_object()
        {
            return Err(InvalidPlan);
        }
        self.transaction(|tx| {
            let last = cursor(tx,peer)?;
            if e.host_seq <= last {
                return Ok(None);
            }
            if e.host_seq != last+1 {
                return Err(Conflict);
            }
            let db = self.tickets(tx);
            if e.seq == 1 {
                if e.from_status.is_some() || e.event_kind != "created" ||
                    tx.prepare("SELECT 1 FROM tickets WHERE ticket_id=?")?.exists([&t.ticket_id.0])? {
                    return Err(Conflict);
                }
            } else {
                let old = db.get(&t.ticket_id)?;
                if old.host_node_id != *peer || old.revision + 1 != t.revision
                    || old.root_ticket_id != t.root_ticket_id || Some(old.status) != e.from_status
                    || !tx.prepare("SELECT 1 FROM ticket_events WHERE ticket_id=? AND host_seq=? AND seq=?")?.exists(
                        params![t.ticket_id.0,old.host_seq,e.seq-1])? {
                    return Err(Conflict);
                }
            }
            for id in [&t.root_ticket_id].into_iter().chain(t.parent_ticket_id.iter()) {
                if id != &t.ticket_id && db.get(id)?.host_node_id != *peer {
                    return Err(Conflict);
                }
            }
            let budget: TicketRootBudget = serde_json::from_value(e.payload["_budget"].clone())?;
            if budget.root_ticket_id != t.root_ticket_id || budget.host_node_id != *peer {
                return Err(Conflict);
            }
            // Remote IDs must never activate local Worker, issue-link or dependency triggers.
            let mut row = serde_json::to_value(t)?;
            let mut payload = e.payload.clone();
            if let Some(map) = payload.as_object_mut() {
                map.remove("_receipt");
                map.remove("_mirror");
            }
            for key in ["group_id","linked_parent_thread_id","linked_orch_task_id","linked_run_id","deps"] {
                payload["_mirror"][key] = row[key].take();
            }
            row["deps"] = json!([]);
            db.snapshot(&row.to_string())?;
            db.save_budget(&budget)?;
            if let Some(raw) = e.payload.get("_review") {
                let review: TicketReviewRecord = serde_json::from_value(raw.clone())?;
                if review.ticket_id != t.ticket_id {
                    return Err(Conflict);
                }
                db.review(&review)?;
            }
            if t.status == TicketStatus::Cancelled {
                tx.execute(
                    "DELETE FROM ticket_reviews WHERE ticket_id=? AND verdict='pending'",
                    [&t.ticket_id.0],
                )?;
            }
            tx.execute(
                "INSERT INTO ticket_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                params![e.ticket_id.0,e.seq,peer.0,e.host_seq,e.event_kind,label(e.actor_kind)?,
                    e.actor_id,e.actor_node_id.0,e.from_status.map(label).transpose()?,
                    label(e.to_status)?,payload.to_string(),e.created_at_ms],
            )?;
            tx.execute(
                "INSERT INTO ticket_sync_cursors VALUES(?,?,?) ON CONFLICT(peer_node_id) DO UPDATE SET
                 last_host_seq=excluded.last_host_seq,updated_at_ms=excluded.updated_at_ms",
                params![peer.0,e.host_seq,e.created_at_ms],
            )?;
            Ok(Some(change.clone()))
        })
    }
}
