//! The compare-and-set, projections, owner receipt and cached response commit together.
use super::{Result, Storage, StorageError, adapter_slot, threads::label};
use hitchd_protocol::*;
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::Value;

impl Storage {
    pub fn transaction<T>(&self, apply: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = apply(&tx)?;
        tx.commit()?;
        Ok(value)
    }

    pub fn insert_proposal(&self, item: &InboxItem) -> Result<()> {
        self.insert_proposal_with_draft(item, None)
    }

    pub fn insert_proposal_with_draft(
        &self,
        item: &InboxItem,
        draft: Option<&TakeoverPlanDraft>,
    ) -> Result<()> {
        self.transaction(|tx| self.insert_proposal_tx(tx, item, draft))
    }

    pub(crate) fn insert_proposal_tx(
        &self,
        tx: &Transaction<'_>,
        item: &InboxItem,
        draft: Option<&TakeoverPlanDraft>,
    ) -> Result<()> {
        let mut payload = serde_json::to_value(item)?;
        // Keep the preflight snapshot local. InboxItem projects only the reviewed preview.
        if let Some(draft) = draft {
            payload["takeover_draft"] = serde_json::to_value(draft)?;
        }
        if self.redactor.redact_json(&payload) != payload {
            return Err(StorageError::SensitiveIdentifier);
        }
        let (proposer, project) = match item {
            InboxItem::BotDraftConfirm {
                proposer_bot_id,
                draft,
                ..
            } => (proposer_bot_id.as_ref(), draft.project_id.as_ref()),
            InboxItem::DecisionGate {
                bot_id, project_id, ..
            } => (Some(bot_id), project_id.as_ref()),
            InboxItem::TakeoverConfirm { bot_id, plan, .. } => {
                (Some(bot_id), Some(&plan.project_id))
            }
            _ => return Err(rusqlite::Error::InvalidQuery.into()),
        };
        tx.execute(
            "INSERT INTO needs_you_proposals
             (proposal_id, kind, status, proposer_bot_id, thread_id, project_id, payload_json, created_at_ms)
             VALUES (?1, ?2, 'pending', ?3, ?4, ?5, ?6, ?7)",
            params![payload["proposal_id"].as_str(), payload["kind"].as_str(), proposer.map(|id| &id.0),
                payload["thread_id"].as_str(), project.map(|id| &id.0), payload.to_string(), payload["created_at_ms"].as_i64()],
        )?;
        Ok(())
    }

    pub fn takeover_draft(&self, id: &ProposalId) -> Result<Option<TakeoverPlanDraft>> {
        let draft: Option<String> = self.db()?.query_row(
            "SELECT json_extract(payload_json, '$.takeover_draft') FROM needs_you_proposals WHERE proposal_id=?",
            [&id.0], |r| r.get(0),
        )?;
        Ok(draft.map(|raw| serde_json::from_str(&raw)).transpose()?)
    }

    pub fn pending_proposals(&self) -> Result<Vec<InboxItem>> {
        let db = self.db()?;
        let mut stmt = db.prepare(
            "SELECT payload_json FROM needs_you_proposals
            WHERE status='pending' ORDER BY created_at_ms DESC, proposal_id DESC",
        )?;
        stmt.query_and_then([], |row| {
            Ok(serde_json::from_str(&row.get::<_, String>(0)?)?)
        })?
        .collect()
    }

    pub fn proposal(&self, id: &ProposalId) -> Result<Option<NeedsYouProposal>> {
        let row = self.db()?.query_row(
            "SELECT payload_json, json_quote(status) FROM needs_you_proposals WHERE proposal_id=?",
            [&id.0], |r| Ok((r.get::<_,String>(0)?, r.get::<_,String>(1)?)),
        ).optional()?;
        row.map(|(item, status)| {
            Ok(NeedsYouProposal {
                item: serde_json::from_str(&item)?,
                status: serde_json::from_str(&status)?,
            })
        })
        .transpose()
    }

    pub fn resolve_proposal(
        &self,
        request: &InboxResolveProposalParams,
        now: i64,
        apply: impl FnOnce(&Transaction<'_>, &InboxItem) -> Result<ProposalOutcome>,
    ) -> Result<InboxResolveProposalResult> {
        self.transaction(|tx| {
            let proposal_id = request.proposal_id.clone();
            let status = match request.action {
                ProposalResolutionAction::Approve => ProposalStatus::Approved,
                ProposalResolutionAction::Reject => ProposalStatus::Rejected,
            };
            let payload: Option<String> = tx
                .query_row(
                    "UPDATE needs_you_proposals SET status=?2, resolved_at_ms=?3
                 WHERE proposal_id=?1 AND status='pending' RETURNING payload_json",
                    params![proposal_id.0, label(status)?, now],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(payload) = payload else {
                let (status, cached): (String, Option<String>) = tx.query_row(
                    "SELECT status, result_json FROM needs_you_proposals WHERE proposal_id=?",
                    [&proposal_id.0],
                    |row| Ok((row.get(0)?,row.get(1)?)),
                )?;
                let cached = cached.ok_or(StorageError::ProposalUnavailable(status))?;
                let mut reply: InboxResolveProposalResult = serde_json::from_str(&cached)?;
                reply.already_resolved = true;
                return Ok(reply);
            };
            let resolution = serde_json::to_value(request)?;
            if self.redactor.redact_json(&resolution) != resolution {
                return Err(StorageError::SensitiveIdentifier);
            }
            let result = apply(tx, &serde_json::from_str(&payload)?)?;
            let reply = InboxResolveProposalResult {
                proposal_id,
                status,
                already_resolved: false,
                result,
            };
            tx.execute(
                "UPDATE needs_you_proposals SET resolution_json=?2, result_json=?3 WHERE proposal_id=?1",
                params![reply.proposal_id.0, resolution.to_string(), serde_json::to_string(&reply)?],
            )?;
            Ok(reply)
        })
    }

    pub fn append_proposal_receipt(
        &self,
        tx: &Transaction<'_>,
        thread: &ThreadId,
        id: &ProposalId,
        payload: Value,
        now: i64,
    ) -> Result<ThreadEvent> {
        let (seq, workspace) = tx.query_row(
            "UPDATE threads SET last_seq=last_seq+1, updated_at_ms=?2 WHERE thread_id=?1
             RETURNING last_seq, workspace_path",
            params![thread.0, now],
            |row| Ok((row.get(0)?, row.get::<_, Option<String>>(1)?)),
        )?;
        self.load_workspace_secrets(workspace.as_deref())?;
        let event = ThreadEvent {
            thread_id: thread.clone(),
            seq,
            turn_id: TurnId(format!("proposal-{}", id.0)),
            item_id: None,
            event_kind: ThreadEventKind::ToolResult,
            payload: self.redactor.redact_json(&payload),
            created_at_ms: now,
        };
        tx.execute("INSERT INTO thread_events (thread_id,seq,turn_id,event_kind,payload_json,created_at_ms)
            VALUES (?1,?2,?3,?4,?5,?6)", params![thread.0,seq,event.turn_id.0,label(event.event_kind)?,event.payload.to_string(),now])?;
        Ok(event)
    }
}

pub fn create_bot_home(
    tx: &Transaction<'_>,
    bot: &BotId,
    thread: &ThreadId,
    node: &NodeId,
    project: &ProjectId,
    adapter: &AdapterKind,
    now: i64,
) -> Result<()> {
    tx.execute("INSERT INTO threads
        (thread_id, origin_node_id, trace_id, thread_kind, project_id, bot_id, adapter_slot, status, created_at_ms, updated_at_ms, permission_mode)
        VALUES (?1,?2,?1,'bot_home',?3,?4,?5,'idle',?6,?6,'ask')",
        params![thread.0,node.0,project.0,bot.0,adapter_slot(adapter)?,now])?;
    Ok(())
}
