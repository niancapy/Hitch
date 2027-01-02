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

pub(super) fn proposal_error(err: hitchd_storage::StorageError) -> JsonRpcError {
    match err {
        hitchd_storage::StorageError::ProposalUnavailable(_) => error(409, &err.to_string()),
        other => internal(other),
    }
}

struct Pending {
    request: PermissionRequest,
    decision: oneshot::Sender<Resolution>,
}

pub(super) struct Inbox {
    pending: Mutex<BTreeMap<String, Pending>>,
    pub updates: watch::Sender<Vec<PermissionRequest>>,
    takeover: Arc<tokio::sync::Mutex<()>>,
    pub proposals: broadcast::Sender<NeedsYouProposal>,
}

impl Default for Inbox {
    fn default() -> Self {
        Self {
            pending: Mutex::default(),
            updates: watch::channel(Vec::new()).0,
            takeover: Default::default(),
            proposals: broadcast::channel(128).0,
        }
    }
}

impl Inbox {
    fn publish(&self, pending: &BTreeMap<String, Pending>) {
        self.updates
            .send_replace(pending.values().map(|p| p.request.clone()).collect());
    }

    pub(super) fn withdraw(&self, thread: &ThreadId) {
        let mut pending = self.pending.lock().unwrap();
        let len = pending.len();
        // Dropping the sender resolves the handler as CancelTurn.
        pending.retain(|_, entry| &entry.request.thread_id != thread);
        if pending.len() != len {
            self.publish(&pending);
        }
    }

    fn resolve(
        &self,
        id: &str,
        decision: Resolution,
        authorize: impl FnOnce(&ThreadId) -> RpcResult<()>,
    ) -> RpcResult<()> {
        let mut pending = self.pending.lock().unwrap();
        let expired = || error(-32602, "Unknown or expired permission request");
        let entry = pending.get(id).ok_or_else(expired)?;
        authorize(&entry.request.thread_id)?;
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

impl GatewayState {
    pub(super) fn resolve_permission(
        &self,
        params: InboxResolvePermissionParams,
        scope: Option<&str>,
    ) -> RpcResult<Value> {
        self.local(&params.target_node_id)?;
        let decision = match params.decision {
            PermissionDecision::AllowOnce => Resolution::AllowOnce,
            PermissionDecision::AllowAlways => Resolution::AllowAlways,
            PermissionDecision::RejectOnce => Resolution::RejectOnce {
                reason: params.reason,
            },
            PermissionDecision::CancelTurn => Resolution::CancelTurn,
            PermissionDecision::RejectAlways => return Err(invalid()),
        };
        let grant = !matches!(
            decision,
            Resolution::RejectOnce { .. } | Resolution::CancelTurn
        );
        self.inbox.resolve(&params.request_id, decision, |thread| {
            if let Some(scope) = scope {
                self.authorize_chat(thread, scope, grant)?;
            }
            Ok(())
        })?;
        Ok(Value::Null)
    }

    pub(super) fn tool_proposal_origin(
        &self,
        home: &ThreadId,
    ) -> RpcResult<(ProposalId, Option<TurnId>)> {
        let thread = self.thread(home)?;
        let turn = self.active_turn(&thread);
        let id = uuid::Uuid::now_v7();
        // Approval checks the original Home binding. The opaque ID retains the receipt
        // destination even if approval comes after a restart or a change of room.
        let proposal = match &turn {
            Some(turn) if super::groups::room_scope(turn).is_some() => {
                let seat = super::events::turn_thread_id(&thread, turn);
                ProposalId(format!("{}:{id}", seat.0))
            }
            _ => ProposalId(id.to_string()),
        };
        Ok((proposal, turn))
    }

    pub(super) fn propose(&self, item: InboxItem) -> Result<Value, &'static str> {
        self.propose_with_draft(item, None)
    }

    pub(super) fn propose_with_draft(
        &self,
        item: InboxItem,
        draft: Option<&TakeoverPlanDraft>,
    ) -> Result<Value, &'static str> {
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
        if let InboxItem::TakeoverConfirm { bot_id, plan, .. } = &item
            && id.0.starts_with("mount:")
        {
            for row in self
                .hub
                .storage
                .pending_proposals()
                .map_err(|_| "proposal_lookup_failed")?
            {
                if let InboxItem::TakeoverConfirm {
                    proposal_id,
                    bot_id: peer,
                    plan: pending,
                    ..
                } = row
                    && proposal_id.0.starts_with("mount:")
                    && &peer == bot_id
                    && &pending == plan
                {
                    return Ok(
                        json!({"status":"pending_owner_decision","proposal_id":proposal_id}),
                    );
                }
            }
        }
        self.hub
            .storage
            .insert_proposal_with_draft(&item, draft)
            .map_err(|_| "proposal_write_failed")?;
        let _ = self.inbox.proposals.send(NeedsYouProposal {
            item,
            status: ProposalStatus::Pending,
        });
        Ok(json!({"status":"pending_owner_decision","proposal_id":id}))
    }

    pub(super) fn commit_resolution(
        &self,
        thread: &ThreadId,
        params: &InboxResolveProposalParams,
        now: i64,
        apply: impl FnOnce(
            &rusqlite::Transaction<'_>,
            &InboxItem,
        ) -> hitchd_storage::Result<(ProposalOutcome, String)>,
    ) -> hitchd_orchestrator::Result<InboxResolveProposalResult> {
        let storage = &self.hub.storage;
        let mut reply = None;
        let seat = params
            .proposal_id
            .0
            .split_once(':')
            .map(|(id, _)| ThreadId(id.into()))
            .filter(super::events::is_room_seat);
        let thread = seat.as_ref().unwrap_or(thread);
        self.hub.commit(thread, || {
            let mut receipt = None;
            reply = Some(storage.resolve_proposal(params, now, |tx, item| {
                let (outcome, text) = apply(tx, item)?;
                if matches!(
                    item,
                    InboxItem::BotDraftConfirm {
                        proposer_bot_id: None,
                        ..
                    }
                ) && thread.0.is_empty()
                {
                    return Ok(outcome);
                }
                let payload = json!({
                    "source": "system", "tool_name": "needs_you", "text": text,
                    "proposal_id": params.proposal_id, "action": params.action,
                    "option": params.option, "result": outcome,
                });
                receipt = Some(storage.append_proposal_receipt(
                    tx,
                    thread,
                    &params.proposal_id,
                    payload,
                    now,
                )?);
                Ok(outcome)
            })?);
            Ok(receipt)
        })?;
        Ok(reply.unwrap())
    }

    pub(super) async fn resolve_proposal(
        self: &Arc<Self>,
        params: InboxResolveProposalParams,
    ) -> RpcResult<InboxResolveProposalResult> {
        let state = self.clone();
        let storage = &self.hub.storage;
        let load = || {
            storage
                .proposal(&params.proposal_id)
                .map_err(internal)?
                .ok_or_else(|| error(404, "Unknown proposal"))
        };
        let proposal = load()?;
        if params.proposal_id.0.starts_with("ticket:") {
            return self.resolve_ticket_gate(params, proposal);
        }
        let mut guard = None;
        if matches!(proposal.item, InboxItem::TakeoverConfirm { .. }) {
            // Serialize approval and rejection across remote preparation. Keep the
            // guard through the blocking commit even if the socket disconnects.
            guard = Some(self.inbox.takeover.clone().lock_owned().await);
            let mut current = load()?;
            if current.status == ProposalStatus::Pending
                && params.proposal_id.0.starts_with("mount:")
                && let InboxItem::TakeoverConfirm { plan, .. } = &current.item
            {
                let reply = self.resolve_local_mount(&params, plan).await?;
                current.status = reply.status;
                let _ = self.inbox.proposals.send(current);
                return Ok(reply);
            }
            if current.status == ProposalStatus::Pending
                && params.action == ProposalResolutionAction::Approve
                && let InboxItem::TakeoverConfirm {
                    bot_id,
                    plan,
                    thread_id,
                    ..
                } = &current.item
            {
                if params.overrides.is_some() || params.option.is_some() {
                    return Err(invalid());
                }
                let bot = self
                    .bots
                    .get_bot(bot_id)
                    .map_err(internal)?
                    .ok_or_else(|| error(404, "Unknown bot"))?;
                if self.remote(&bot.host_node_id) || bot.home_thread_id.as_ref() != Some(thread_id)
                {
                    return Err(error(403, "Bot host or home thread changed"));
                }
                if self.redactor.redact_json(&json!(plan)) != json!(plan) {
                    return Err(error(400, "SecretDetected"));
                }
                if let Some(draft) = storage
                    .takeover_draft(&params.proposal_id)
                    .map_err(internal)?
                {
                    if &draft.bot_id != bot_id {
                        return Err(invalid());
                    }
                    self.preflight_takeover(&draft)?;
                } else if plan.mounts.iter().any(|mount| self.remote(&mount.node_id)) {
                    return Err(error(
                        409,
                        "Missing takeover snapshot. Request a new proposal.",
                    ));
                }
                let (draft, preview) = self
                    .scan_takeover(
                        bot_id,
                        plan.mounts
                            .iter()
                            .map(|m| (&m.node_id, m.local_path.as_str())),
                    )
                    .await?;
                if &preview != plan {
                    return Err(error(
                        409,
                        "Takeover changed since inspection. Request a new proposal.",
                    ));
                }
                let prepared = self.prepare_takeover_plan(&draft).await?;
                let thread = thread_id.clone();
                return tokio::task::spawn_blocking(move || {
                    let _guard = guard;
                    let (_, reply) = super::takeover_flow::execute_takeover_plan(
                        &state,
                        &draft,
                        prepared,
                        Some((&params, &thread)),
                    )?;
                    let reply = reply.unwrap();
                    current.status = reply.status;
                    let _ = state.inbox.proposals.send(current);
                    Ok(reply)
                })
                .await
                .map_err(internal)?;
            }
        }
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            state.resolve_local_proposal(params)
        })
        .await
        .map_err(internal)?
    }

    fn resolve_local_proposal(
        &self,
        mut params: InboxResolveProposalParams,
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
                .map_err(proposal_error);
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
                    bootstrap = Some((bot, &**draft));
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
            InboxItem::TakeoverConfirm { thread_id, .. } if !approve => thread_id.clone(),
            _ => return Err(invalid()),
        };
        let mut ops = Vec::new();
        let mut persist = |creation: Option<(&BotCreationDraft, &BotMindSnapshot)>| {
            self.commit_resolution(&thread, &params, now, |tx, item| {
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
                    _ => "已拒绝提案".into(),
                };
                Ok((outcome, text))
            })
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
