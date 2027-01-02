//! Only the host provides actor identity. Neither a worker nor a wire payload supplies it.
use crate::{bot_host::sha256_hex, now_ms};
use TicketStatus::*;
use hitchd_protocol::*;
pub use hitchd_storage::tickets::TicketActor;
use hitchd_storage::{
    Result, Storage,
    StorageError::{Conflict, InvalidPlan, PlanNotFound},
    tickets::{TicketRequest, TicketTx},
};
use serde_json::json;
use uuid::Uuid;

/// Bot execution context keys never contain a BotHome or a human DM thread.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TicketSeat {
    pub ticket_id: TicketId,
    pub bot_id: BotId,
}

impl TicketSeat {
    pub fn for_executor(t: &TicketRecord) -> Option<Self> {
        if t.assignee_kind != TicketAssigneeKind::Bot
            || !matches!(t.status, Claimed | InProgress | Rework)
        {
            return None;
        }
        Some(Self {
            ticket_id: t.ticket_id.clone(),
            bot_id: BotId(t.assignee_id.clone()?),
        })
    }
}

pub struct RoomLink<'a> {
    pub parent: &'a ThreadId,
    pub task: Option<&'a str>,
    pub run: Option<&'a WorkerRunId>,
}

pub fn execute(store: &Storage, actor: &TicketActor, call: &RpcCall) -> Result<TicketRecord> {
    store.transaction(|tx| apply(&store.tickets(tx), actor, call, None, None))
}

pub fn apply(
    db: &TicketTx<'_>,
    actor: &TicketActor,
    call: &RpcCall,
    room: Option<&GroupId>,
    link: Option<RoomLink<'_>>,
) -> Result<TicketRecord> {
    apply_checked(db, actor, call, room, link, None)
}

pub enum Evidence {
    Verified(VerifyGateReceipt),
    Exited(WorkerRunId),
}

fn with_request<T>(
    actor: &TicketActor,
    call: &RpcCall,
    room: Option<&GroupId>,
    link: Option<&RoomLink<'_>>,
    f: impl FnOnce(&TicketRequest<'_>, &serde_json::Value) -> Result<T>,
) -> Result<T> {
    let mut wire = serde_json::to_value(call)?;
    let key = Uuid::parse_str(wire["params"]["request_id"].as_str().ok_or(InvalidPlan)?)
        .map_err(|_| InvalidPlan)?
        .to_string();
    wire["params"]["request_id"] = json!(key);
    let method = wire["method"].as_str().ok_or(InvalidPlan)?;
    let p = &wire["params"];
    if !method.starts_with("ticket.")
        || actor.id.trim().is_empty()
        || actor.host_node_id.0.is_empty()
        || actor.origin_node_id.0.is_empty()
        || (p["host_node_id"]
            .as_str()
            .is_some_and(|h| h != actor.host_node_id.0)
            && !matches!(call,RpcCall::TicketCreate(v) if v.group_id.is_some()))
        || (!actor.bots_enabled && actor.kind == TicketActorKind::Bot)
    {
        return Err(Conflict);
    }
    let digest = sha256_hex(&serde_json::to_vec(&(
        &wire,
        actor.kind,
        &actor.id,
        &actor.host_node_id,
        room,
        link.map(|l| (l.parent, l.task, l.run)),
    ))?);
    let request = TicketRequest {
        actor,
        method,
        key: &key,
        digest: digest.as_bytes(),
    };
    f(&request, p)
}

pub fn replay(
    db: &TicketTx<'_>,
    actor: &TicketActor,
    call: &RpcCall,
) -> Result<Option<TicketRecord>> {
    with_request(actor, call, None, None, |request, _| db.replay(request))
}

pub fn apply_checked(
    db: &TicketTx<'_>,
    actor: &TicketActor,
    call: &RpcCall,
    room: Option<&GroupId>,
    link: Option<RoomLink<'_>>,
    evidence: Option<Evidence>,
) -> Result<TicketRecord> {
    with_request(actor, call, room, link.as_ref(), |request, p| {
        commit(db, request, call, room, link.as_ref(), evidence, p)
    })
}

fn commit(
    db: &TicketTx<'_>,
    request: &TicketRequest<'_>,
    call: &RpcCall,
    room: Option<&GroupId>,
    link: Option<&RoomLink<'_>>,
    evidence: Option<Evidence>,
    p: &serde_json::Value,
) -> Result<TicketRecord> {
    let actor = request.actor;
    if let Some(receipt) = db.replay(request)? {
        return Ok(receipt);
    }
    let now = now_ms();
    let (mut t, mut budget, previous) = if let RpcCall::TicketCreate(p) = call {
        let (t, budget) = create(db, actor, p, now)?;
        (t, budget, None)
    } else {
        let t = db.get(&TicketId(
            p["ticket_id"].as_str().ok_or(InvalidPlan)?.into(),
        ))?;
        // Confirmed Worker feedback may have committed the cancellation first.
        if let (Some(Evidence::Exited(run)), RpcCall::TicketCancel(cancel)) = (&evidence, call)
            && t.host_node_id == actor.host_node_id
            && actor.kind == TicketActorKind::Human
            && t.linked_run_id.as_ref() == Some(run)
            && t.status == Cancelled
            && t.revision == cancel.expected_revision + 1
        {
            db.remember(request, &t)?;
            return Ok(t);
        }
        if t.host_node_id != actor.host_node_id
            || p["expected_revision"].as_u64() != Some(t.revision)
        {
            return Err(Conflict);
        }
        let budget = db.budget(&t.root_ticket_id)?;
        let previous = Some(t.status);
        (t, budget, previous)
    };
    if room.is_some() && room != t.group_id.as_ref() {
        return Err(PlanNotFound);
    }
    let owner = actor.kind == TicketActorKind::Human;
    if let Some(id) = &t.group_id {
        let (hold, paused) = db.room(id, &t.host_node_id)?;
        if previous.is_none() && t.parent_ticket_id.is_none() {
            t.origin_hold_id = Some(hold.clone());
        }
        if (paused || t.origin_hold_id.as_ref() != Some(&hold))
            && !(owner && matches!(call, RpcCall::TicketCancel(_)))
        {
            return Err(Conflict);
        }
    }
    if budget.paused
        && !(owner && matches!(call, RpcCall::TicketCancel(_) | RpcCall::TicketHoldSet(_)))
    {
        return Err(Conflict);
    }
    if actor.kind == TicketActorKind::Bot
        && db.bot(&actor.id, t.group_id.as_ref())?.0 != actor.origin_node_id
    {
        return Err(InvalidPlan);
    }
    if t.assignee_kind == TicketAssigneeKind::Bot
        && !matches!(
            call,
            RpcCall::TicketCancel(_)
                | RpcCall::TicketAssign(_)
                | RpcCall::TicketTransfer(_)
                | RpcCall::TicketHoldSet(_)
        )
    {
        let bot = t.assignee_id.as_deref().ok_or(InvalidPlan)?;
        if Some(db.bot(bot, t.group_id.as_ref())?.0) != t.assignee_node_id {
            return Err(InvalidPlan);
        }
    }
    // The Room client can still correct labels on a linked Worker after dispatch.
    let room_metadata = room.is_some()
        && t.linked_run_id.is_some()
        && t.claimed_by_id.is_none()
        && matches!(t.status, InProgress | Done)
        && matches!(call, RpcCall::TicketUpdate(_) | RpcCall::TicketAssign(_));
    if matches!(t.status, Done | Cancelled)
        && !room_metadata
        && !matches!(call, RpcCall::TicketReopen(_) | RpcCall::TicketHoldSet(_))
    {
        return Err(Conflict);
    }
    if t.active_proposal_id.is_some()
        && !matches!(
            call,
            RpcCall::TicketCancel(_) | RpcCall::TicketHoldSet(_) | RpcCall::TicketComment(_)
        )
    {
        return Err(Conflict);
    }
    t.updated_at_ms = now;
    budget.updated_at_ms = now;
    let mut payload = json!({});
    // Direct roots have no separate claim/start tools.
    if can_submit_direct(&t, actor)
        && matches!(
            call,
            RpcCall::TicketStart(TicketStartParams {
                linked_parent_thread_id: Some(_),
                ..
            }) | RpcCall::TicketSubmitReview(_)
        )
    {
        assign(
            db,
            actor,
            &mut t,
            TicketAssigneeKind::Human,
            &actor.id,
            &actor.origin_node_id,
        )?;
        t.claimed_by_id = Some(actor.id.clone());
        t.claimed_at_ms = Some(now);
        t.status = if matches!(call, RpcCall::TicketStart(_)) {
            Claimed
        } else {
            InProgress
        };
    }
    match call {
        RpcCall::TicketCreate(_) => set_dependencies(db, &mut t)?,
        RpcCall::TicketUpdate(p) => {
            let own_direct = direct_creator(&t, actor)
                && p.max_total_subtickets.is_none()
                && p.require_heterogeneous_review.is_none();
            if !(owner || own_direct) || t.status == InReview {
                return Err(Conflict);
            }
            if let Some(n) = p.max_total_subtickets {
                if t.ticket_depth != 0 || n > 64 || n < budget.created_subtickets {
                    return Err(InvalidPlan);
                }
                budget.max_total_subtickets = n;
            }
            if let Some(v) = &p.title {
                t.title.clone_from(v)
            }
            if let Some(v) = &p.description_md {
                t.description_md.clone_from(v)
            }
            if let Some(v) = &p.acceptance_md {
                t.acceptance_md.clone_from(v)
            }
            if let Some(v) = p.priority {
                t.priority = v
            }
            if let Some(v) = &p.allowed_paths {
                t.allowed_paths.clone_from(v)
            }
            if let Some(v) = &p.mount_id
                && t.mount_id.as_ref() != Some(v)
            {
                t.mount_id = Some(v.clone());
                t.latest_verify_receipt = None;
            }
            if let Some(v) = &p.verify_commands
                && t.verify_commands != *v
            {
                t.verify_commands.clone_from(v);
                t.latest_verify_receipt = None;
            }
            if let Some(v) = p.require_heterogeneous_review {
                t.require_heterogeneous_review = v
            }
            if let Some(deps) = &p.deps {
                if t.linked_run_id.is_some()
                    || !(t.status == Open || t.block_kind == Some(TicketBlockKind::Deps))
                {
                    return Err(Conflict);
                }
                t.deps.clone_from(deps);
                set_dependencies(db, &mut t)?;
            }
            payload = serde_json::to_value(p)?;
        }
        RpcCall::TicketAssign(p) => {
            if !owner
                || (!room_metadata && !matches!(t.status, Open | Blocked))
                || t.claimed_by_id.is_some()
                || t.block_kind == Some(TicketBlockKind::ReworkExhausted)
            {
                return Err(Conflict);
            }
            assign(
                db,
                actor,
                &mut t,
                p.assignee_kind,
                &p.assignee_id,
                &p.assignee_node_id,
            )?;
            payload = json!({"assignee_id":t.assignee_id,"assignee_node_id":t.assignee_node_id});
        }
        RpcCall::TicketTransfer(p) => {
            if !matches!(t.status, Open | Claimed | InProgress | Rework)
                || (!owner && !executor(&t, actor))
                || t.linked_run_id.is_some()
            {
                return Err(Conflict);
            }
            assign(
                db,
                actor,
                &mut t,
                p.assignee_kind,
                &p.assignee_id,
                &p.assignee_node_id,
            )?;
            clear_claim(&mut t);
            set_dependencies(db, &mut t)?;
            payload = json!({"assignee_id":t.assignee_id,"assignee_node_id":t.assignee_node_id});
        }
        RpcCall::TicketClaim(_) => {
            if t.status != Open || t.linked_run_id.is_some() || !db.dependencies_ready(&t)? {
                return Err(Conflict);
            }
            if t.assignee_kind == TicketAssigneeKind::Unassigned {
                let kind = if actor.kind == TicketActorKind::Bot {
                    TicketAssigneeKind::Bot
                } else {
                    TicketAssigneeKind::Human
                };
                assign(db, actor, &mut t, kind, &actor.id, &actor.origin_node_id)?;
            } else if !executor(&t, actor) {
                return Err(Conflict);
            }
            t.claimed_by_id = Some(actor.id.clone());
            t.claimed_at_ms = Some(now);
            t.status = Claimed;
        }
        RpcCall::TicketStart(p) => {
            if !executor(&t, actor)
                || !db.dependencies_ready(&t)?
                || t.linked_run_id.is_some()
                || !(matches!(t.status, Claimed | Rework)
                    || (t.claimed_by_id.is_some()
                        && matches!(
                            t.block_kind,
                            Some(TicketBlockKind::Manual | TicketBlockKind::Failure)
                        )))
            {
                return Err(Conflict);
            }
            t.block_kind = None;
            t.blocked_reason = None;
            t.status = InProgress;
            if let Some(parent) = &p.linked_parent_thread_id {
                if !owner && !(actor.kind == TicketActorKind::Direct && actor.id == parent.0) {
                    return Err(Conflict);
                }
                db.link_run(
                    &mut t,
                    parent,
                    p.linked_orch_task_id.as_deref(),
                    p.linked_run_id.as_ref(),
                )?;
            } else if p.linked_orch_task_id.is_some() || p.linked_run_id.is_some() {
                return Err(InvalidPlan);
            }
        }
        RpcCall::TicketComment(p) => {
            if p.body_md.trim().is_empty() || p.body_md.len() > 16384 {
                return Err(InvalidPlan);
            }
            payload = json!({"body_md":p.body_md});
        }
        RpcCall::TicketBlock(p) => {
            if (!owner && !executor(&t, actor))
                || t.status == InReview
                || t.linked_run_id.is_some()
                || t.block_kind == Some(TicketBlockKind::ReworkExhausted)
            {
                return Err(Conflict);
            }
            if p.reason.trim().is_empty() || p.reason.len() > 8192 {
                return Err(InvalidPlan);
            }
            t.status = Blocked;
            t.block_kind = Some(
                if p.reason.starts_with("decision_gate:") || p.reason == "decision_gate" {
                    TicketBlockKind::DecisionGate
                } else {
                    TicketBlockKind::Manual
                },
            );
            t.blocked_reason = Some(p.reason.clone());
            payload = json!({"reason":p.reason});
        }
        RpcCall::TicketSubmitReview(p) => {
            if let Some(Evidence::Verified(receipt)) = evidence {
                t.latest_verify_receipt = Some(receipt);
            }
            if !matches!(t.status, InProgress | Rework)
                || !executor(&t, actor)
                || t.linked_run_id.is_some()
                || (t.mount_id.is_some()
                    && !t.verify_commands.is_empty()
                    && !t.latest_verify_receipt.as_ref().is_some_and(|r| {
                        r.exit_code == 0
                            && Some(&r.mount_id) == t.mount_id.as_ref()
                            && r.commands_run == t.verify_commands
                            && !r.git_tree_oid.trim().is_empty()
                    }))
            {
                return Err(Conflict);
            }
            t.reviewer_id = Some(p.reviewer_id.clone());
            t.reviewer_node_id = Some(p.reviewer_node_id.clone());
            t.reviewer_kind = p.reviewer_kind;
            let (executor_adapter_slot, reviewer_adapter_slot) = check_reviewer(db, &t, actor)?;
            let review = TicketReviewRecord {
                review_id: crate::id(),
                ticket_id: t.ticket_id.clone(),
                round: db.next_round(&t.ticket_id)?,
                reviewer_kind: p.reviewer_kind,
                reviewer_id: p.reviewer_id.clone(),
                reviewer_node_id: p.reviewer_node_id.clone(),
                executor_adapter_slot,
                reviewer_adapter_slot,
                verdict: TicketVerdict::Pending,
                verify_receipt: t.latest_verify_receipt.clone(),
                findings_md: String::new(),
                p0_count: 0,
                p1_count: 0,
                created_at_ms: now,
                resolved_at_ms: None,
            };
            db.review(&review)?;
            payload = json!({"review_id":review.review_id,"reviewer_id":p.reviewer_id});
            t.status = InReview;
        }
        RpcCall::TicketReview(p) => {
            if t.status != InReview
                || p.verdict == TicketVerdict::Pending
                || t.reviewer_id.as_ref() != Some(&actor.id)
                || t.reviewer_node_id.as_ref() != Some(&actor.origin_node_id)
                || !matches!(
                    (actor.kind, t.reviewer_kind),
                    (TicketActorKind::Bot, TicketReviewerKind::Bot)
                        | (
                            TicketActorKind::Human | TicketActorKind::Direct,
                            TicketReviewerKind::Human
                        )
                )
            {
                return Err(Conflict);
            }
            check_reviewer(db, &t, actor)?;
            let mut review = db.pending_review(&t.ticket_id)?;
            review.verdict = p.verdict;
            review.findings_md = p.findings_md.clone().unwrap_or_default();
            review.p0_count = p.p0_count.unwrap_or_default();
            review.p1_count = p.p1_count.unwrap_or_default();
            review.resolved_at_ms = Some(now);
            if review.findings_md.len() > 16384 {
                return Err(InvalidPlan);
            }
            db.review(&review)?;
            payload = json!({"review_id":review.review_id,"verdict":review.verdict});
            if p.verdict == TicketVerdict::Approved {
                t.status = Done;
            } else {
                t.rework_count += 1;
                t.status = Rework;
                t.latest_verify_receipt = None;
                if t.rework_count >= t.max_reworks {
                    t.status = Blocked;
                    t.block_kind = Some(TicketBlockKind::ReworkExhausted);
                }
            }
        }
        RpcCall::TicketClose(_) => {
            if !owner
                || t.linked_run_id.is_some()
                || t.status == InReview
                || !db.dependencies_ready(&t)?
                || t.assignee_id.as_ref() == Some(&actor.id)
            {
                return Err(Conflict);
            }
            t.status = Done;
        }
        RpcCall::TicketReopen(_) => {
            if !owner
                || (t.status != Done && t.block_kind != Some(TicketBlockKind::Manual))
                || t.linked_run_id.is_some()
            {
                return Err(Conflict);
            }
            clear_claim(&mut t);
            set_dependencies(db, &mut t)?;
        }
        RpcCall::TicketCancel(_) => {
            let bot_cancel = actor.kind == TicketActorKind::Bot
                && executor(&t, actor)
                && t.linked_run_id.is_none()
                && t.active_proposal_id.is_none()
                && t.status != InReview;
            if !(owner || bot_cancel)
                || t.linked_run_id
                    .as_ref()
                    .is_some_and(|run| !matches!(&evidence,Some(Evidence::Exited(id)) if id==run))
            {
                return Err(Conflict);
            }
            t.status = Cancelled;
        }
        RpcCall::TicketHoldSet(p) => {
            if !owner || t.ticket_depth != 0 {
                return Err(Conflict);
            }
            budget.paused = p.paused;
            payload = json!({"paused":p.paused});
        }
        _ => return Err(InvalidPlan),
    }
    if let Some(link) = link {
        if !owner || room.is_none() || t.status != Open || !db.dependencies_ready(&t)? {
            return Err(Conflict);
        }
        db.link_run(&mut t, link.parent, link.task, link.run)?;
    }
    if matches!(
        call,
        RpcCall::TicketTransfer(_) | RpcCall::TicketAssign(_) | RpcCall::TicketReopen(_)
    ) || matches!(call,RpcCall::TicketReview(p) if p.verdict==TicketVerdict::Rejected)
    {
        if budget.hops_used >= budget.max_total_hops {
            return Err(Conflict);
        }
        budget.hops_used += 1;
    }
    if matches!(t.status, Done | Cancelled) {
        t.closed_at_ms.get_or_insert(now);
        t.block_kind = None;
        t.blocked_reason = None;
    }
    if previous == Some(Done) && t.status != Done {
        t.closed_at_ms = None
    }
    db.save(request, t, previous, &budget, payload)
}

pub fn decide(
    db: &TicketTx<'_>,
    actor: &TicketActor,
    id: &TicketId,
    proposal: &ProposalId,
    approve: bool,
) -> Result<()> {
    let mut t = db.get(id)?;
    let mut budget = db.budget(&t.root_ticket_id)?;
    if t.host_node_id != actor.host_node_id
        || t.active_proposal_id.as_ref() != Some(proposal)
        || actor.kind != TicketActorKind::Human
        || t.status != Blocked
    {
        return Err(Conflict);
    }
    let now = now_ms();
    if approve {
        if budget.paused || budget.hops_used >= budget.max_total_hops {
            return Err(Conflict);
        }
        if let Some(group) = &t.group_id {
            let (hold, paused) = db.room(group, &t.host_node_id)?;
            if paused || Some(hold) != t.origin_hold_id {
                return Err(Conflict);
            }
        }
        budget.hops_used += 1;
        clear_claim(&mut t);
        set_dependencies(db, &mut t)?;
    } else {
        t.status = Cancelled;
        t.closed_at_ms = Some(now);
        t.block_kind = None;
        t.blocked_reason = None;
    }
    t.active_proposal_id = None;
    t.updated_at_ms = now;
    budget.updated_at_ms = now;
    let request = TicketRequest {
        actor,
        method: "ticket.decision",
        key: &proposal.0,
        digest: proposal.0.as_bytes(),
    };
    db.save(
        &request,
        t,
        Some(Blocked),
        &budget,
        json!({"proposal_id":proposal,"approved":approve}),
    )?;
    Ok(())
}

fn set_dependencies(db: &TicketTx<'_>, t: &mut TicketRecord) -> Result<()> {
    let ready = db.dependencies_ready(t)?;
    t.status = if ready { Open } else { Blocked };
    t.block_kind = (!ready).then_some(TicketBlockKind::Deps);
    t.blocked_reason = None;
    Ok(())
}

fn clear_claim(t: &mut TicketRecord) {
    t.claimed_by_id = None;
    t.claimed_at_ms = None;
    t.reviewer_kind = TicketReviewerKind::None;
    t.reviewer_node_id = None;
    t.reviewer_id = None;
    t.latest_verify_receipt = None;
}

fn direct_creator(t: &TicketRecord, actor: &TicketActor) -> bool {
    actor.kind == TicketActorKind::Direct
        && t.creator_kind == actor.kind
        && t.creator_id == actor.id
        && t.creator_node_id == actor.origin_node_id
}

pub fn can_submit_direct(t: &TicketRecord, actor: &TicketActor) -> bool {
    direct_creator(t, actor)
        && t.assignee_kind == TicketAssigneeKind::Unassigned
        && t.status == Open
        && t.linked_run_id.is_none()
}

pub fn executor(t: &TicketRecord, actor: &TicketActor) -> bool {
    t.assignee_id.as_ref() == Some(&actor.id)
        && t.assignee_node_id.as_ref() == Some(&actor.origin_node_id)
        && (actor.kind == TicketActorKind::Bot) == (t.assignee_kind == TicketAssigneeKind::Bot)
}

fn assign(
    db: &TicketTx<'_>,
    actor: &TicketActor,
    t: &mut TicketRecord,
    kind: TicketAssigneeKind,
    id: &str,
    node: &NodeId,
) -> Result<()> {
    if id.trim().is_empty() || node.0.trim().is_empty() || kind == TicketAssigneeKind::Unassigned {
        return Err(InvalidPlan);
    }
    if kind == TicketAssigneeKind::Bot {
        if !actor.bots_enabled {
            return Err(Conflict);
        }
        if db.bot(id, t.group_id.as_ref())?.0 != *node {
            return Err(InvalidPlan);
        }
        let seat = (node.clone(), BotId(id.to_owned()));
        if t.delegation_chain.contains(&seat) {
            return Err(Conflict);
        }
        t.delegation_chain.push(seat);
    }
    t.assignee_kind = kind;
    t.assignee_id = Some(id.to_owned());
    t.assignee_node_id = Some(node.clone());
    Ok(())
}

pub fn check_reviewer(
    db: &TicketTx<'_>,
    t: &TicketRecord,
    actor: &TicketActor,
) -> Result<(Option<String>, Option<String>)> {
    let id = t.reviewer_id.as_deref().ok_or(InvalidPlan)?;
    if t.reviewer_id == t.assignee_id
        || id.trim().is_empty()
        || t.reviewer_kind == TicketReviewerKind::None
        || t.reviewer_node_id
            .as_ref()
            .is_none_or(|n| n.0.trim().is_empty())
    {
        return Err(Conflict);
    }
    let reviewer_node = t.reviewer_node_id.as_ref().ok_or(InvalidPlan)?;
    let (reviewer, model) = if t.reviewer_kind == TicketReviewerKind::Human {
        // Owner RPCs nominate humans. Only agent tools may nominate a Direct thread.
        if id == reviewer_node.0 || actor.kind == TicketActorKind::Human {
            return Ok((None, None));
        }
        let (slot, model) = db.direct_engine(id, reviewer_node)?;
        (Some(slot), model)
    } else {
        if !actor.bots_enabled {
            return Err(Conflict);
        }
        let (node, reviewer, model) = db.bot(id, t.group_id.as_ref())?;
        if &node != reviewer_node {
            return Err(Conflict);
        }
        (reviewer, model)
    };
    let assignee = t.assignee_id.as_deref().ok_or(InvalidPlan)?;
    let node = t.assignee_node_id.as_ref().ok_or(InvalidPlan)?;
    let (executor, other_model) = if t.assignee_kind == TicketAssigneeKind::Bot {
        let (host, adapter, model) = db.bot(assignee, t.group_id.as_ref())?;
        if &host != node {
            return Err(Conflict);
        }
        (adapter, model)
    } else if assignee != node.0 {
        let (slot, model) = db.direct_engine(assignee, node)?;
        (Some(slot), model)
    } else {
        return Ok((None, reviewer));
    };
    let different = |a: &Option<String>, b: &Option<String>| matches!((a,b),(Some(a),Some(b)) if !a.is_empty() && !b.is_empty() && !a.eq_ignore_ascii_case(b));
    let family = |model: Option<String>| {
        model.map(|m| {
            let name = m
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            name.split(['-', ':', '.'])
                .next()
                .unwrap_or_default()
                .to_owned()
        })
    };
    if t.require_heterogeneous_review
        && !different(&executor, &reviewer)
        && !different(&family(model), &family(other_model))
    {
        return Err(Conflict);
    }
    Ok((executor, reviewer))
}

fn create(
    db: &TicketTx<'_>,
    actor: &TicketActor,
    p: &TicketCreateParams,
    now: i64,
) -> Result<(TicketRecord, TicketRootBudget)> {
    // The standalone orchestrator enables uuid's random source but not its v7 clock.
    let random = Uuid::new_v4();
    let id = TicketId(
        uuid::Builder::from_unix_timestamp_millis(
            now as u64,
            random.as_bytes()[..10].try_into().unwrap(),
        )
        .into_uuid()
        .to_string(),
    );
    let kind = p.kind.unwrap_or(TicketKind::Task);
    let mut t = TicketRecord {
        ticket_id: id.clone(),
        host_node_id: actor.host_node_id.clone(),
        display_seq: db.next_display(&actor.host_node_id)?,
        project_id: p.project_id.clone(),
        mount_id: p.mount_id.clone(),
        group_id: p.group_id.clone(),
        parent_ticket_id: p.parent_ticket_id.clone(),
        root_ticket_id: id.clone(),
        ticket_depth: 0,
        origin_root_msg_id: None,
        origin_hold_id: None,
        creator_kind: actor.kind,
        creator_id: actor.id.clone(),
        creator_node_id: actor.origin_node_id.clone(),
        assignee_kind: TicketAssigneeKind::Unassigned,
        assignee_id: None,
        assignee_node_id: None,
        reviewer_kind: TicketReviewerKind::None,
        reviewer_id: None,
        reviewer_node_id: None,
        claimed_by_id: None,
        claimed_at_ms: None,
        delegation_chain: vec![],
        title: p.title.clone(),
        description_md: p.description_md.clone().unwrap_or_default(),
        acceptance_md: p.acceptance_md.clone().unwrap_or_default(),
        kind,
        priority: p.priority.unwrap_or(TicketPriority::P2),
        deps: p.deps.clone().unwrap_or_default(),
        verify_commands: p.verify_commands.clone().unwrap_or_default(),
        allowed_paths: p.allowed_paths.clone().unwrap_or_default(),
        delivery_mode: p.delivery_mode.unwrap_or_default(),
        require_heterogeneous_review: p
            .require_heterogeneous_review
            .unwrap_or(matches!(kind, TicketKind::Task | TicketKind::Bug)),
        status: Open,
        block_kind: None,
        blocked_reason: None,
        rework_count: 0,
        max_reworks: 3,
        revision: 0,
        host_seq: 0,
        deleted: false,
        linked_parent_thread_id: None,
        linked_orch_task_id: None,
        linked_run_id: None,
        active_proposal_id: None,
        latest_artifact_id: None,
        latest_verify_receipt: None,
        worktree_ref: None,
        created_at_ms: now,
        updated_at_ms: now,
        closed_at_ms: None,
    };
    if actor.kind != TicketActorKind::Human
        && (p.require_heterogeneous_review.is_some() || p.max_total_subtickets.is_some())
    {
        return Err(Conflict);
    }
    let budget = if let Some(parent_id) = &p.parent_ticket_id {
        let parent = db.get(parent_id)?;
        let mut budget = db.budget(&parent.root_ticket_id)?;
        if parent.host_node_id != actor.host_node_id
            || matches!(parent.status, Done | Cancelled)
            || parent.ticket_depth >= budget.max_depth
            || budget.created_subtickets >= budget.max_total_subtickets
            || p.max_total_subtickets.is_some()
            || (p.group_id.is_some() && p.group_id != parent.group_id)
            || (actor.kind != TicketActorKind::Human
                && !executor(&parent, actor)
                && !direct_creator(&parent, actor))
        {
            return Err(Conflict);
        }
        t.root_ticket_id = parent.root_ticket_id;
        t.ticket_depth = parent.ticket_depth + 1;
        t.group_id = parent.group_id;
        t.origin_root_msg_id = parent.origin_root_msg_id;
        t.origin_hold_id = parent.origin_hold_id;
        t.delegation_chain = parent.delegation_chain;
        budget.created_subtickets += 1;
        budget
    } else {
        let max_total_subtickets = p.max_total_subtickets.unwrap_or(12);
        if max_total_subtickets > 64 {
            return Err(InvalidPlan);
        }
        TicketRootBudget {
            root_ticket_id: id,
            host_node_id: actor.host_node_id.clone(),
            max_depth: 2,
            max_total_subtickets,
            created_subtickets: 0,
            max_total_hops: 24,
            hops_used: 0,
            max_budget_usd: None,
            spent_micros: 0,
            paused: false,
            updated_at_ms: now,
        }
    };
    if actor.kind == TicketActorKind::Bot && p.parent_ticket_id.is_none() {
        t.delegation_chain
            .push((actor.origin_node_id.clone(), BotId(actor.id.clone())));
    }
    Ok((t, budget))
}
