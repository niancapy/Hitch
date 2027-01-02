pub(super) mod agents;
mod gates;
mod sync;
mod wakeups;

use super::{
    GatewayState, RpcResult,
    mesh::chat,
    rpc::{encode, error, internal, invalid},
};
use hitchd_orchestrator::tickets::{self, Evidence, TicketActor};
use hitchd_protocol::*;
use hitchd_storage::StorageError;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::sync::{Mutex as AsyncMutex, broadcast};
use uuid::Uuid;

const RPC_TIMEOUT: Duration = Duration::from_secs(30);

type RequestLocks = HashMap<(NodeId, Uuid), Weak<AsyncMutex<()>>>;

pub(super) struct Tickets {
    pub updates: broadcast::Sender<RpcEvent>,
    published: Mutex<u64>,
    pulls: Mutex<HashMap<NodeId, Arc<AsyncMutex<()>>>>,
    scheduled: Mutex<HashSet<NodeId>>,
    requests: Mutex<RequestLocks>,
    wake: Arc<tokio::sync::Notify>,
    backoff: Mutex<HashMap<wakeups::WakeKey, wakeups::Retry>>,
}

impl Tickets {
    pub fn new(head: u64) -> Self {
        Self {
            updates: broadcast::channel(256).0,
            published: Mutex::new(head),
            pulls: Mutex::default(),
            scheduled: Mutex::default(),
            requests: Mutex::default(),
            wake: Arc::default(),
            backoff: Mutex::default(),
        }
    }

    fn request(&self, origin: &NodeId, key: Uuid) -> Arc<AsyncMutex<()>> {
        let mut locks = self.requests.lock().unwrap();
        locks.retain(|_, v| v.strong_count() > 0);
        let lock = locks.entry((origin.clone(), key)).or_default();
        if let Some(held) = lock.upgrade() {
            return held;
        }
        let held = Arc::default();
        *lock = Arc::downgrade(&held);
        held
    }
}

fn failure(e: StorageError) -> JsonRpcError {
    match e {
        StorageError::InvalidPlan | StorageError::SensitiveIdentifier => invalid(),
        StorageError::PlanNotFound => error(404, "Ticket or room not found"),
        StorageError::Conflict | StorageError::ProposalUnavailable(_) => {
            error(409, "Ticket revision, request or transition conflict")
        }
        _ => internal(e),
    }
}

pub(super) fn target(call: &RpcCall) -> Option<(Option<&NodeId>, Option<&TicketId>)> {
    use RpcCall::*;
    Some(match call {
        TicketCreate(p) => (p.host_node_id.as_ref(), None),
        TicketSyncSince(p) => (Some(&p.host_node_id), None),
        TicketList(p) => (p.host_node_id.as_ref(), None),
        TicketGet(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketEvents(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketUpdate(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketAssign(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketClaim(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketStart(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketComment(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketBlock(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketSubmitReview(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketReview(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketTransfer(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketClose(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketReopen(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketCancel(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        TicketHoldSet(p) => (p.host_node_id.as_ref(), Some(&p.ticket_id)),
        _ => return None,
    })
}

impl GatewayState {
    fn ticket_actor(&self, origin: &NodeId) -> TicketActor {
        TicketActor {
            host_node_id: self.mesh.identity.node_id().clone(),
            origin_node_id: origin.clone(),
            kind: TicketActorKind::Human,
            id: origin.0.clone(),
            bots_enabled: self.bots_enabled,
        }
    }

    fn ticket_parent(&self, parent: &ThreadId, actor: &TicketActor) -> RpcResult<()> {
        if self.remote(&actor.origin_node_id)
            && chat::controller(parent).as_ref() != Some(&actor.origin_node_id)
        {
            return Err(error(403, "Direct controller required"));
        }
        self.authorize_parent(parent)?;
        Ok(())
    }

    pub(super) async fn dispatch_ticket(
        self: &Arc<Self>,
        call: RpcCall,
        origin: Option<&NodeId>,
    ) -> RpcResult<Value> {
        let local = self.mesh.identity.node_id();
        let store = &self.hub.storage;
        match &call {
            RpcCall::TicketAssign(p)
                if p.assignee_kind == TicketAssigneeKind::Human
                    && p.assignee_id != p.assignee_node_id.0 =>
            {
                return Err(invalid());
            }
            RpcCall::TicketTransfer(p)
                if p.assignee_kind == TicketAssigneeKind::Human
                    && p.assignee_id != p.assignee_node_id.0 =>
            {
                return Err(invalid());
            }
            RpcCall::TicketSubmitReview(p)
                if p.reviewer_kind == TicketReviewerKind::Human
                    && p.reviewer_id != p.reviewer_node_id.0 =>
            {
                return Err(invalid());
            }
            RpcCall::TicketAssign(p) if p.assignee_kind == TicketAssigneeKind::Bot => {
                self.require_bots()?
            }
            RpcCall::TicketTransfer(p) if p.assignee_kind == TicketAssigneeKind::Bot => {
                self.require_bots()?
            }
            RpcCall::TicketSubmitReview(p) if p.reviewer_kind == TicketReviewerKind::Bot => {
                self.require_bots()?
            }
            _ => {}
        }
        let (requested, id) = target(&call).ok_or_else(invalid)?;
        let lookup = match &call {
            RpcCall::TicketCreate(p) if p.group_id.is_none() && requested.is_none() => {
                p.parent_ticket_id.as_ref()
            }
            _ => id,
        };
        let cached = if let Some(id) = lookup {
            match store.transaction(|tx| store.tickets(tx).get(id)) {
                Ok(t) => Some(t),
                Err(StorageError::PlanNotFound) if requested.is_some() => None,
                Err(e) => return Err(failure(e)),
            }
        } else {
            None
        };
        let known = cached.as_ref().map(|t| &t.host_node_id);
        if let (Some(a), Some(b)) = (requested, known)
            && a != b
        {
            return Err(error(409, "Ticket host mismatch"));
        }
        let host = match &call {
            RpcCall::TicketCreate(TicketCreateParams {
                group_id: Some(group),
                ..
            }) => self.goal_host(group)?,
            _ => known.or(requested).unwrap_or(local).clone(),
        };
        if host.0.is_empty() {
            return Err(invalid());
        }
        if origin.is_some() && self.remote(&host) {
            return Err(error(403, "Only the ticket host can serve a peer"));
        }
        let read = matches!(
            call,
            RpcCall::TicketGet(_) | RpcCall::TicketList(_) | RpcCall::TicketEvents(_)
        );
        if self.remote(&host) && read && self.mesh.router.link_epoch(&host).is_ok() {
            self.require_bot_peer(&host)?;
            match self
                .mesh
                .request(&host, JsonRpcId::Null, call.clone())
                .await
            {
                Ok(data) => {
                    self.require_bot_peer(&host)?;
                    let valid = |row: &Value| {
                        row["host_node_id"] == host.0 && id.is_none_or(|v| row["ticket_id"] == v.0)
                    };
                    if !match &call {
                        RpcCall::TicketGet(_) => {
                            valid(&data["ticket"]) && data["budget"]["host_node_id"] == host.0
                        }
                        _ => data.as_array().is_some_and(|rows| rows.iter().all(valid)),
                    } {
                        return Err(error(502, "Invalid ticket host or ID"));
                    }
                    return Ok(self.redactor.redact_json(&data));
                }
                Err(e)
                    if matches!(e.code, 404 | 408)
                        && self.mesh.router.link_epoch(&host).is_err()
                        && (known.is_some() || id.is_none()) => {}
                Err(e) => return Err(e),
            }
        }
        if self.remote(&host) && read && known.is_none() && id.is_some() {
            return Err(error(404, "Ticket host offline and no cached snapshot"));
        }
        if self.remote(&host) && !read {
            self.require_bot_peer(&host)?;
            let timeout = if let RpcCall::TicketSubmitReview(p) = &call {
                let count = match cached {
                    Some(t) if t.revision == p.expected_revision => t.verify_commands.len(),
                    _ => self
                        .peer_ticket(&host, &p.ticket_id)
                        .await?
                        .ticket
                        .verify_commands
                        .len(),
                };
                gates::review_timeout(count)
            } else {
                RPC_TIMEOUT
            };
            let ticket_id = id.cloned();
            let sync = matches!(call, RpcCall::TicketSyncSince(_));
            let result = self
                .mesh
                .request_with_timeout(&host, JsonRpcId::Null, call, timeout)
                .await?;
            self.require_bot_peer(&host)?;
            if sync {
                let mut page: Vec<TicketChangedNotification> =
                    serde_json::from_value(result).map_err(internal)?;
                for change in &mut page {
                    if change.host_node_id != host
                        || change.snapshot.host_node_id != host
                        || change.event.host_node_id != host
                    {
                        return Err(invalid());
                    }
                    sync::public_event(change);
                }
                return Ok(self.redactor.redact_json(&encode(page)?));
            } else {
                let t: TicketRecord = serde_json::from_value(result.clone()).map_err(internal)?;
                if t.host_node_id != host || ticket_id.is_some_and(|id| id != t.ticket_id) {
                    return Err(error(502, "Invalid ticket receipt"));
                }
                if store.ticket_cursor(&host).map_err(failure)? < t.host_seq {
                    // The authoritative receipt remains valid even if the transport drops after commit.
                    if self.pull_tickets(&host).await.is_err() {
                        self.schedule_pull(host.clone());
                    }
                }
            }
            return Ok(self.redactor.redact_json(&result));
        }
        match call {
            RpcCall::TicketList(mut p) => {
                if origin.is_some() {
                    p.host_node_id = Some(local.clone())
                }
                encode(store.list_tickets(&p).map_err(failure)?)
            }
            RpcCall::TicketGet(p) => encode(store.ticket(&p.ticket_id).map_err(failure)?),
            RpcCall::TicketEvents(p) => encode(store.ticket_events(&p).map_err(failure)?),
            RpcCall::TicketSyncSince(p) => {
                let mut changes = store.ticket_changes(&p).map_err(failure)?;
                if origin.is_none() {
                    for change in &mut changes {
                        sync::public_event(change);
                    }
                }
                encode(changes)
            }
            _ => {
                self.write_ticket(&call, &self.ticket_actor(origin.unwrap_or(local)))
                    .await
            }
        }
    }

    async fn write_ticket(
        self: &Arc<Self>,
        call: &RpcCall,
        actor: &TicketActor,
    ) -> RpcResult<Value> {
        let origin = &actor.origin_node_id;
        match call {
            RpcCall::TicketSubmitReview(p) if p.reviewer_kind == TicketReviewerKind::Bot => {
                self.require_bots()?
            }
            RpcCall::TicketTransfer(p) if p.assignee_kind == TicketAssigneeKind::Bot => {
                self.require_bots()?
            }
            RpcCall::TicketSubmitReview(p)
                if p.reviewer_kind == TicketReviewerKind::Human
                    && p.reviewer_id != p.reviewer_node_id.0 =>
            {
                if self.remote(&p.reviewer_node_id) {
                    return Err(invalid());
                }
                self.authorize_parent(&ThreadId(p.reviewer_id.clone()))?;
            }
            RpcCall::TicketTransfer(p)
                if p.assignee_kind == TicketAssigneeKind::Human
                    && p.assignee_id != p.assignee_node_id.0 =>
            {
                return Err(invalid());
            }
            _ => {}
        }
        let store = &self.hub.storage;
        let wire = encode(call)?;
        let key = Uuid::parse_str(wire["params"]["request_id"].as_str().ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
        // Coalesce retries before any external side effect. SQLite still owns the CAS.
        let _guard = self.tickets.request(origin, key).lock_owned().await;
        if let Some(old) = store
            .transaction(|tx| tickets::replay(&store.tickets(tx), actor, call))
            .map_err(failure)?
        {
            return encode(old);
        }
        let evidence = match call {
            RpcCall::TicketStart(p) => {
                if let Some(parent) = &p.linked_parent_thread_id {
                    self.ticket_parent(parent, actor)?;
                }
                None
            }
            RpcCall::TicketSubmitReview(p) => self.submit_gate(actor, p).await?,
            RpcCall::TicketCancel(p) => self.cancel_linked(actor, p).await?,
            _ => None,
        };
        if self.remote(origin) {
            self.require_bot_peer(origin)?;
        }
        let peers = match call {
            RpcCall::TicketSubmitReview(p)
                if p.reviewer_kind == TicketReviewerKind::Bot || p.reviewer_id != p.reviewer_node_id.0 =>
            {
                let mut t = store.ticket(&p.ticket_id).map_err(failure)?.ticket;
                t.reviewer_kind = p.reviewer_kind;
                t.reviewer_id = Some(p.reviewer_id.clone());
                t.reviewer_node_id = Some(p.reviewer_node_id.clone());
                self.review_peers(&t).await?
            }
            RpcCall::TicketReview(p) => {
                self.review_peers(&store.ticket(&p.ticket_id).map_err(failure)?.ticket)
                    .await?
            }
            _ => vec![],
        };
        let result = store
            .transaction(|tx| {
                tickets::apply_checked(
                    &store.tickets(tx).with_peer_defaults(&peers),
                    actor,
                    call,
                    None,
                    None,
                    evidence,
                )
            })
            .map_err(failure)?;
        self.publish_tickets();
        encode(result)
    }
}
