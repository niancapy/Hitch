use super::{
    now_ms,
    rpc::{RpcResult, invalid},
};
use async_trait::async_trait;
use hitchd_acp::endpoint::{
    AcpPermissionHandler, AcpPermissionRequest, AcpPermissionResolution as Resolution,
};
use hitchd_protocol::{NodeId, PermissionDecision, PermissionRequest, ThreadId, TurnId};
use hitchd_storage::SecretRedactor;
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use tokio::sync::{oneshot, watch};

struct Pending {
    request: PermissionRequest,
    decision: oneshot::Sender<Resolution>,
}

pub(super) struct Inbox {
    pending: Mutex<BTreeMap<String, Pending>>,
    pub updates: watch::Sender<Vec<PermissionRequest>>,
}

impl Default for Inbox {
    fn default() -> Self {
        Self {
            pending: Mutex::default(),
            updates: watch::channel(Vec::new()).0,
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
        let entry = pending.get(id).ok_or_else(invalid)?;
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
        entry.decision.send(decision).map_err(|_| invalid())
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
        let id = format!(
            "{}:{}",
            turn_id.0,
            self.redactor.redact_str(&req.request_id)
        );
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
