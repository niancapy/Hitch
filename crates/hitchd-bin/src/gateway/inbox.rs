use super::{
    GatewayState, now_ms,
    rpc::{RpcResult, error, internal, invalid},
};
use async_trait::async_trait;
use hitchd_acp::endpoint::{
    AcpPermissionHandler, AcpPermissionRequest, AcpPermissionResolution as Resolution,
};
use hitchd_orchestrator::bot_mind::BotMindSnapshot;
use hitchd_protocol::*;
use hitchd_storage::SecretRedactor;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use tokio::sync::{broadcast, oneshot, watch};

struct Pending {
    request: PermissionRequest,
    decision: oneshot::Sender<Resolution>,
}

pub(super) struct Inbox {
    pending: Mutex<BTreeMap<String, Pending>>,
    pub updates: watch::Sender<Vec<PermissionRequest>>,
    pub proposals: broadcast::Sender<NeedsYouProposal>,
}

impl Default for Inbox {
    fn default() -> Self {
        Self {
            pending: Mutex::default(),
            updates: watch::channel(Vec::new()).0,
            proposals: broadcast::channel(128).0,
        }
    }
}

impl Inbox {
    fn publish(&self, pending: &BTreeMap<String, Pending>) {
        self.updates
            .send_replace(pending.values().map(|p| p.request.clone()).collect());
    }

    pub fn resolve(&self, id: &str, decision: Resolution) -> RpcResult<()> {
        let mut pending = self.pending.lock().unwrap();
        let expired = || error(-32602, "Unknown or expired permission request");
        let entry = pending.get(id).ok_or_else(expired)?;
        let choice = match &decision {
            Resolution::AllowOnce => Some(PermissionDecision::AllowOnce),
            Resolution::AllowAlways => Some(PermissionDecision::AllowAlways),
            Resolution::RejectOnce { .. } => Some(PermissionDecision::RejectOnce),
            Resolution::CancelTurn => None,
        };
        if choice.is_some_and(|c| !entry.request.options.contains(&c)) {
            return Err(invalid());
        }
        let entry = pending.remove(id).unwrap();
        self.publish(&pending);
        entry.decision.send(decision).map_err(|_| expired())
    }
}

/// The takeover track must participate in the same CAS and receipt transaction.
pub(super) trait TakeoverExecutionHandler {
    fn execute_takeover(
        &self,
        tx: &rusqlite::Transaction<'_>,
        bot: &BotId,
        plan: &ProjectTakeoverPlan,
    ) -> hitchd_storage::Result<ProposalOutcome>;
}

impl GatewayState {
    pub(super) fn propose(&self, item: InboxItem) -> Result<Value, &'static str> {
        let id = match &item {
            InboxItem::BotDraftConfirm { proposal_id, .. }
            | InboxItem::DecisionGate { proposal_id, .. }
            | InboxItem::TakeoverConfirm { proposal_id, .. } => proposal_id.clone(),
            _ => return Err("invalid_arguments"),
        };
        let _writes = self
            .bots
            .lock_writes()
            .map_err(|_| "proposal_write_failed")?;
        self.hub
            .storage
            .insert_proposal(&item)
            .map_err(|_| "proposal_write_failed")?;
        let _ = self.inbox.proposals.send(NeedsYouProposal {
            item,
            status: ProposalStatus::Pending,
        });
        Ok(json!({"status":"pending_owner_decision","proposal_id":id}))
    }

    pub(super) fn resolve_proposal(
        &self,
        params: InboxResolveProposalParams,
    ) -> RpcResult<InboxResolveProposalResult> {
        self.resolve_with_takeover(params, None)
    }

    fn resolve_with_takeover(
        &self,
        mut params: InboxResolveProposalParams,
        handler: Option<&dyn TakeoverExecutionHandler>,
    ) -> RpcResult<InboxResolveProposalResult> {
        let _writes = self.bots.lock_writes().map_err(internal)?;
        let storage = &self.hub.storage;
        let mut proposal = storage
            .proposal(&params.proposal_id)
            .map_err(internal)?
            .ok_or_else(|| error(404, "Unknown proposal"))?;
        let now = now_ms();
        if proposal.status != ProposalStatus::Pending {
            return storage
                .resolve_proposal(&params, now, |_, _| unreachable!())
                .map_err(internal);
        }
        let approve = params.action == ProposalResolutionAction::Approve;
        if params.overrides.is_some()
            && !(approve && matches!(proposal.item, InboxItem::BotDraftConfirm { .. }))
        {
            return Err(invalid());
        }
        if params.option.is_some() && !matches!(proposal.item, InboxItem::DecisionGate { .. }) {
            return Err(invalid());
        }
        let mut bootstrap = None;
        let thread = match &mut proposal.item {
            InboxItem::BotDraftConfirm {
                thread_id, draft, ..
            } => {
                if approve {
                    if let Some(edits) = &params.overrides {
                        if let Some(name) = &edits.name {
                            draft.name.clone_from(name);
                        }
                        if let Some(soul) = &edits.soul_md {
                            draft.soul_md.clone_from(soul);
                        }
                    }
                    self.validate_draft(draft)
                        .map_err(|code| error(-32602, code))?;
                    let bot = draft
                        .suggested_bot_id
                        .clone()
                        .unwrap_or_else(|| BotId(format!("bot_{}", uuid::Uuid::now_v7())));
                    bootstrap = Some((bot, &*draft));
                }
                thread_id.clone()
            }
            InboxItem::DecisionGate {
                thread_id, options, ..
            } => {
                let expected = options.get(usize::from(!approve)).ok_or_else(invalid)?;
                if params.option.as_ref().is_some_and(|o| o != expected) {
                    return Err(invalid());
                }
                params.option = Some(expected.clone());
                thread_id.clone()
            }
            InboxItem::TakeoverConfirm { thread_id, .. } => {
                if approve && handler.is_none() {
                    return Err(error(501, "TakeoverExecutionHandler is not connected"));
                }
                thread_id.clone()
            }
            _ => return Err(invalid()),
        };
        let mut ops = Vec::new();
        let mut persist = |creation: Option<(&BotCreationDraft, &BotMindSnapshot)>| {
            // Publish only the committed sequence, in order with concurrent turn events.
            let mut reply = None;
            self.hub.commit(&thread, || {
                let mut receipt = None;
                let apply = |tx: &rusqlite::Transaction<'_>, item: &InboxItem| {
                    let mut outcome = ProposalOutcome::default();
                    let text = match item {
                        InboxItem::DecisionGate { title, .. } => {
                            outcome.option.clone_from(&params.option);
                            format!("{} · {}", title, params.option.as_deref().unwrap())
                        }
                        InboxItem::BotDraftConfirm { .. } if approve => {
                            let (draft, mind) = creation.unwrap();
                            outcome = self.create_draft_bot(tx, draft, mind, now, &mut ops)?;
                            format!(
                                "已创建负责人 Bot {}，绑定 {} 个工作区",
                                draft.name,
                                draft.bindings.len()
                            )
                        }
                        InboxItem::TakeoverConfirm { bot_id, plan, .. } if approve => {
                            outcome = handler.unwrap().execute_takeover(tx, bot_id, plan)?;
                            "已批准接管".into()
                        }
                        _ => "已拒绝提案".into(),
                    };
                    let payload = json!({
                        "source": "system", "tool_name": "needs_you", "text": text,
                        "proposal_id": params.proposal_id, "action": params.action,
                        "option": params.option, "result": outcome,
                    });
                    receipt = Some(storage.append_proposal_receipt(
                        tx,
                        &thread,
                        &params.proposal_id,
                        payload,
                        now,
                    )?);
                    Ok(outcome)
                };
                reply = Some(storage.resolve_proposal(&params, now, apply)?);
                Ok(receipt)
            })?;
            Ok(reply.unwrap())
        };
        let reply = if let Some((bot, draft)) = &bootstrap {
            self.tool_mind.bootstrap_bot(
                bot,
                &draft.soul_md,
                &draft.memory_seed.join("\n"),
                |mind| persist(Some((draft, mind))),
            )
        } else {
            persist(None)
        }
        .map_err(internal)?;
        proposal.status = reply.status;
        let _ = self.inbox.proposals.send(proposal);
        if !ops.is_empty() {
            self.mesh.broadcast_oplog_ops(ops);
        }
        if let Some(bot_id) = &reply.result.bot_id {
            if let Some(bot) = storage.get_bot(bot_id).map_err(internal)? {
                self.bots.publish_update(bot);
            }
            for takeover in storage
                .list_project_takeovers(None, Some(bot_id))
                .map_err(internal)?
            {
                self.takeovers.publish_update(takeover);
            }
        }
        Ok(reply)
    }
}

// Dropping an ACP prompt (notably during cancel) also withdraws its pending request.
struct Registration<'a> {
    inbox: &'a Inbox,
    id: String,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        let mut pending = self.inbox.pending.lock().unwrap();
        if pending.remove(&self.id).is_some() {
            self.inbox.publish(&pending);
        }
    }
}

pub(super) struct GatewayPermissionHandler {
    pub node: NodeId,
    pub thread: ThreadId,
    pub turn: Mutex<Option<TurnId>>,
    pub inbox: Arc<Inbox>,
    pub redactor: SecretRedactor,
}

#[async_trait]
impl AcpPermissionHandler for GatewayPermissionHandler {
    async fn resolve(&self, req: AcpPermissionRequest) -> Resolution {
        let Some(turn_id) = self.turn.lock().unwrap().clone() else {
            return Resolution::CancelTurn;
        };
        let id = req.request_id;
        let request = PermissionRequest {
            request_id: id.clone(),
            node_id: self.node.clone(),
            thread_id: self.thread.clone(),
            turn_id,
            tool_name: self.redactor.redact_str(&req.tool_name),
            summary: self.redactor.redact_json(&req.input).to_string(),
            options: req
                .options
                .iter()
                .filter_map(|o| match o.kind.as_str() {
                    "allow_once" => Some(PermissionDecision::AllowOnce),
                    "allow_always" => Some(PermissionDecision::AllowAlways),
                    "reject_once" => Some(PermissionDecision::RejectOnce),
                    _ => None,
                })
                .collect(),
            created_at_ms: now_ms(),
        };
        let (decision, rx) = oneshot::channel();
        {
            let mut pending = self.inbox.pending.lock().unwrap();
            if pending.contains_key(&id) {
                return Resolution::CancelTurn;
            }
            pending.insert(id.clone(), Pending { request, decision });
            self.inbox.publish(&pending);
        }
        let _registration = Registration {
            inbox: &self.inbox,
            id,
        };
        rx.await.unwrap_or(Resolution::CancelTurn)
    }
}
