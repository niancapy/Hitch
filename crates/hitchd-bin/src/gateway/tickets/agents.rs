use super::*;
use crate::gateway::collaboration::BotAction;
use serde::{Deserialize, Serialize};

pub(in crate::gateway) const BOT: &[&str] = &[
    "ticket_list",
    "ticket_get",
    "ticket_create",
    "ticket_claim",
    "ticket_start",
    "ticket_comment",
    "ticket_block",
    "ticket_submit_review",
    "ticket_review",
    "ticket_transfer",
    "ticket_cancel",
];
pub(in crate::gateway) const DIRECT: &[&str] = &[
    "ticket_list",
    "ticket_get",
    "ticket_create",
    "ticket_update",
    "ticket_submit_review",
    "ticket_review",
    "ticket_link_run",
];

pub(in crate::gateway) fn schema(name: &str) -> Value {
    let mut fields = json!({"host_node_id":{"type":"string"}});
    let mut required = vec![];
    if name != "ticket_list" && name != "ticket_create" {
        fields["ticket_id"] = json!({"type":"string"});
        required.push("ticket_id");
    }
    if !matches!(name, "ticket_list" | "ticket_get") {
        fields["request_id"] = json!({"type":"string","format":"uuid"});
        required.push("request_id");
        if name != "ticket_create" {
            fields["expected_revision"] = json!({"type":"integer","minimum":1});
            required.push("expected_revision");
        }
    }
    let extra: &[&str] = match name {
        "ticket_create" => &["title"],
        "ticket_comment" => &["body_md"],
        "ticket_block" => &["reason"],
        "ticket_submit_review" => &["reviewer_kind", "reviewer_id", "reviewer_node_id"],
        "ticket_review" => &["verdict"],
        "ticket_transfer" => &["assignee_kind", "assignee_id", "assignee_node_id"],
        _ => &[],
    };
    required.extend_from_slice(extra);
    let optional: &[&str] = match name {
        "ticket_list" => &[
            "project_id",
            "group_id",
            "assignee_id",
            "status",
            "limit",
            "offset",
        ],
        "ticket_create" => &[
            "project_id",
            "group_id",
            "parent_ticket_id",
            "kind",
            "delivery_mode",
        ],
        "ticket_update" => &["title"],
        "ticket_review" => &["findings_md", "p0_count", "p1_count"],
        "ticket_link_run" => &["linked_orch_task_id", "linked_run_id"],
        _ => &[],
    };
    for &key in extra.iter().chain(optional) {
        fields[key] = match key {
            "limit" | "offset" | "p0_count" | "p1_count" => json!({"type":"integer","minimum":0}),
            "verdict" => json!({"enum":["approved","rejected"]}),
            "reviewer_kind" | "assignee_kind" => json!({"enum":["bot","human"]}),
            _ => json!({"type":"string"}),
        };
    }
    if matches!(name, "ticket_create" | "ticket_update") {
        for key in ["description_md", "acceptance_md", "priority", "mount_id"] {
            fields[key] = json!({"type":"string"});
        }
        for key in ["deps", "allowed_paths"] {
            fields[key] = json!({"type":"array","items":{"type":"string"}});
        }
    }
    json!({"type":"object","properties":fields,"required":required,"additionalProperties":false})
}

fn denied() -> JsonRpcError {
    error(403, "Ticket scope denied")
}

fn parse(name: &str, mut args: Value, parent: Option<&ThreadId>) -> RpcResult<RpcCall> {
    let allowed = if parent.is_some() { DIRECT } else { BOT };
    if !allowed.contains(&name) {
        return Err(denied());
    }
    let contract = schema(name);
    if args
        .as_object()
        .ok_or_else(invalid)?
        .keys()
        .any(|k| contract["properties"].get(k).is_none())
    {
        return Err(denied());
    }
    let method = if name == "ticket_link_run" {
        args["linked_parent_thread_id"] = json!(parent);
        "ticket.start".to_owned()
    } else {
        name.replacen('_', ".", 1)
    };
    serde_json::from_value(json!({"method":method,"params":args})).map_err(|_| invalid())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::gateway) struct Seat {
    pub host: NodeId,
    pub ticket_id: TicketId,
    pub seq: u64,
    pub review: bool,
}

impl Seat {
    fn allows(&self, call: &RpcCall) -> bool {
        match call {
            RpcCall::TicketCreate(p) => {
                !self.review && p.parent_ticket_id.as_ref() == Some(&self.ticket_id)
            }
            RpcCall::TicketList(_) => true,
            _ if target(call).and_then(|(_, id)| id) != Some(&self.ticket_id) => false,
            RpcCall::TicketGet(_) | RpcCall::TicketComment(_) => true,
            RpcCall::TicketReview(_) => self.review,
            _ => !self.review,
        }
    }
}

impl GatewayState {
    fn agent_host(&self, call: &RpcCall) -> RpcResult<NodeId> {
        let (requested, id) = target(call).ok_or_else(denied)?;
        let lookup = if let RpcCall::TicketCreate(p) = call {
            if let Some(group) = &p.group_id {
                return self.goal_host(group);
            }
            p.parent_ticket_id.as_ref()
        } else {
            id
        };
        if let Some(host) = requested {
            return Ok(host.clone());
        }
        if let Some(id) = lookup {
            return Ok(self
                .hub
                .storage
                .ticket(id)
                .map_err(failure)?
                .ticket
                .host_node_id);
        }
        Ok(self.mesh.identity.node_id().clone())
    }

    pub(in crate::gateway) async fn direct_ticket(
        self: &Arc<Self>,
        thread: &ThreadSummary,
        name: &str,
        args: Value,
    ) -> RpcResult<Value> {
        let call = parse(name, args, Some(&thread.thread_id))?;
        if matches!(call,RpcCall::TicketSubmitReview(ref p) if p.reviewer_kind==TicketReviewerKind::Bot)
        {
            self.require_bots()?;
        }
        if matches!(call, RpcCall::TicketList(_) | RpcCall::TicketGet(_)) {
            return self.dispatch_ticket(call, None).await;
        }
        if self.remote(&self.agent_host(&call)?) {
            return Err(denied());
        }
        let actor = TicketActor {
            kind: TicketActorKind::Direct,
            id: thread.thread_id.0.clone(),
            ..self.ticket_actor(&thread.origin_node_id)
        };
        self.write_ticket(&call, &actor).await
    }

    pub(in crate::gateway) async fn bot_ticket(
        self: &Arc<Self>,
        bot: &BotRecord,
        seat: Option<&Seat>,
        mut request: BotAction,
    ) -> RpcResult<Value> {
        self.require_bots()?;
        request.payload = self.redactor.redact_json(&request.payload);
        let call = parse(&request.action, request.payload.clone(), None)?;
        let dest = if let Some(seat) = seat {
            if !seat.allows(&call) || target(&call).unwrap().0.is_some_and(|h| h != &seat.host) {
                return Err(denied());
            }
            request.payload["host_node_id"] = json!(seat.host);
            seat.host.clone()
        } else {
            self.agent_host(&call)?
        };
        if !bot.visible_nodes.contains(&dest) || bot.sleep_status == BotSleepStatus::Sleeping {
            return Err(denied());
        }
        let token = self.issue_bot_token(
            &bot.bot_id,
            None,
            crate::gateway::m5::DEFAULT_BOT_TOKEN_TTL_MS,
        )?;
        if !self.remote(&dest) {
            return self
                .receive_ticket_action(&bot.host_node_id, &token, seat, request)
                .await;
        }
        self.require_bot_peer(&dest)?;
        let frame = json!({
            "bot_id":bot.bot_id, "token":token, "collaboration":request, "ticket_seat":seat
        });
        let reply = if let RpcCall::TicketSubmitReview(p) = &call {
            let cached = self
                .hub
                .storage
                .transaction(|tx| self.hub.storage.tickets(tx).get(&p.ticket_id));
            let count = match cached {
                Ok(t) if t.host_node_id == dest && t.revision >= p.expected_revision => {
                    t.verify_commands.len()
                }
                _ => {
                    // A lagging mirror must not turn a Bot lookup into an owner RPC.
                    let mut lookup = frame.clone();
                    lookup["collaboration"] = json!({"action":"ticket_get",
                        "payload":{"host_node_id":dest,"ticket_id":p.ticket_id}});
                    match self.dispatch_bot_frame(&dest, lookup).await {
                        Ok(data) => {
                            let detail: TicketGetResult =
                                serde_json::from_value(data).map_err(|_| invalid())?;
                            detail.ticket.verify_commands.len()
                        }
                        // A completed seat can replay the original receipt without running verification.
                        Err(e) if e.code == 403 && seat.is_some() => 0,
                        Err(e) => return Err(e),
                    }
                }
            };
            self.dispatch_bot_frame_with_timeout(&dest, frame, gates::review_timeout(count))
                .await?
        } else {
            self.dispatch_bot_frame(&dest, frame).await?
        };
        self.require_bot_peer(&dest)?;
        Ok(reply)
    }

    pub(in crate::gateway) async fn receive_ticket_action(
        self: &Arc<Self>,
        origin: &NodeId,
        token: &BotCapabilityToken,
        seat: Option<&Seat>,
        request: BotAction,
    ) -> RpcResult<Value> {
        self.require_bots()?;
        let local = self.mesh.identity.node_id();
        let bot = self
            .bots
            .get_bot(&token.bot_id)
            .map_err(internal)?
            .filter(|b| {
                !b.deleted
                    && b.sleep_status == BotSleepStatus::Awake
                    && &b.host_node_id == origin
                    && b.visible_nodes.contains(local)
            })
            .ok_or_else(denied)?;
        let call = parse(&request.action, request.payload, None)?;
        let (requested, id) = target(&call).ok_or_else(denied)?;
        if requested.is_some_and(|v| v != local) || self.remote(&self.agent_host(&call)?) {
            return Err(denied());
        }
        let store = &self.hub.storage;
        let replay_only = if let Some(seat) = seat {
            if &seat.host != local || !seat.allows(&call) {
                return Err(denied());
            }
            !self.current_seat(seat, &bot)?
        } else {
            if matches!(call, RpcCall::TicketReview(_)) {
                return Err(denied());
            }
            false
        };
        if replay_only
            && !matches!(
                call,
                RpcCall::TicketTransfer(_)
                    | RpcCall::TicketCancel(_)
                    | RpcCall::TicketSubmitReview(_)
                    | RpcCall::TicketReview(_)
            )
        {
            return Err(denied());
        }
        let can_read = |t: &TicketRecord| {
            &t.host_node_id == local
                && t.mount_id
                    .as_ref()
                    .is_none_or(|m| token.allowed_mount_ids.contains(m))
                && t.group_id
                    .as_ref()
                    .is_none_or(|g| self.check_goal_member(&bot, g).is_ok())
        };
        let visible = |t: &TicketRecord| -> RpcResult<Value> {
            if seat.is_some_and(|s| s.review) {
                return Ok(hitchd_orchestrator::ticket_contract(t, &self.redactor));
            }
            encode(t)
        };
        if let RpcCall::TicketList(mut p) = call {
            p.host_node_id = Some(local.clone());
            let rows = store
                .list_visible_tickets(&p, Some(token), seat.map(|s| &s.ticket_id))
                .map_err(failure)?;
            return rows
                .iter()
                .map(visible)
                .collect::<RpcResult<Vec<_>>>()
                .map(Value::Array);
        }
        let mut mount = None;
        let mut parent_root = None;
        let mut lookup = id;
        if let RpcCall::TicketCreate(p) = &call {
            if let Some(g) = &p.group_id {
                self.check_goal_member(&bot, g)?;
            }
            lookup = p.parent_ticket_id.as_ref();
            mount = p.mount_id.clone();
        }
        if let Some(id) = lookup {
            let detail = store.ticket(id).map_err(failure)?;
            if !can_read(&detail.ticket)
                || seat.is_some_and(|s| s.ticket_id != detail.ticket.ticket_id)
            {
                return Err(denied());
            }
            if matches!(call, RpcCall::TicketGet(_)) {
                return if seat.is_some_and(|s| s.review) {
                    Ok(json!({"ticket":visible(&detail.ticket)?}))
                } else {
                    encode(detail)
                };
            }
            if matches!(call, RpcCall::TicketCancel(_)) && detail.ticket.linked_run_id.is_some() {
                return Err(denied());
            }
            parent_root = Some(detail.ticket.root_ticket_id);
            mount = mount.or(detail.ticket.mount_id);
        }
        if let RpcCall::TicketCreate(p) = &call
            && let Some(deps) = &p.deps
        {
            for id in deps {
                let dep = store.ticket(id).map_err(|_| denied())?.ticket;
                if !can_read(&dep)
                    || (seat.is_some() && parent_root.as_ref() != Some(&dep.root_ticket_id))
                {
                    return Err(denied());
                }
            }
        }
        self.verify_incoming_bot_token_for_mount(
            origin,
            Some(&bot.bot_id),
            token,
            None,
            mount.as_ref(),
        )?;
        let peer = match &call {
            RpcCall::TicketTransfer(p) => Some((
                &p.assignee_node_id,
                &p.assignee_id,
                p.assignee_kind == TicketAssigneeKind::Bot,
            )),
            RpcCall::TicketSubmitReview(p) => Some((
                &p.reviewer_node_id,
                &p.reviewer_id,
                p.reviewer_kind == TicketReviewerKind::Bot,
            )),
            _ => None,
        };
        if let Some((node, id, is_bot)) = peer
            && (!bot.visible_nodes.contains(node)
                || !token.visible_nodes.contains(node)
                || (is_bot
                    && !self
                        .bots
                        .get_bot(&BotId(id.clone()))
                        .map_err(internal)?
                        .is_some_and(|other| {
                            !other.deleted
                                && &other.host_node_id == node
                                && other.visible_nodes.contains(origin)
                                && other.visible_nodes.contains(local)
                        })))
        {
            return Err(denied());
        }
        let actor = TicketActor {
            kind: TicketActorKind::Bot,
            id: bot.bot_id.0,
            ..self.ticket_actor(origin)
        };
        if replay_only {
            let previous = store
                .transaction(|tx| tickets::replay(&store.tickets(tx), &actor, &call))
                .map_err(failure)?
                .ok_or_else(denied)?;
            return visible(&previous);
        }
        let receipt = self.write_ticket(&call, &actor).await?;
        if seat.is_some_and(|s| s.review) {
            return visible(&serde_json::from_value(receipt).map_err(internal)?);
        }
        Ok(receipt)
    }
}
