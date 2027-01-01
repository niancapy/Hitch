//! A mounted direct chat lives only on the mount owner. The opaque ID carries both
//! peers so follow-up calls need neither a new wire field nor a local shadow thread.
//! Only authenticated Mesh RPC enters here, never bot_dispatch. The owner checks
//! the controller against the persisted ID before disclosing events or running ACP.
//! Grants and turn mutations also require the original writable mount. The original
//! controller may still deny a pending request after the mount is revoked.
use super::*;
use crate::gateway::socket;
use hitchd_mesh::transport::MeshFrame;
use std::collections::HashSet;

pub(in crate::gateway) fn prefix(controller: &NodeId, owner: &NodeId) -> String {
    // IDs also become Git checkpoint ref components on Windows.
    fn component(node: &NodeId) -> String {
        if node
            .0
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            node.0.clone()
        } else {
            format!("~{}", hex::encode(&node.0))
        }
    }
    format!("chat_{}_{}_", component(controller), component(owner))
}

fn nodes(id: &ThreadId) -> Option<(NodeId, NodeId)> {
    let mut parts = id.0.strip_prefix("chat_")?.split('_');
    let mut node = || {
        let part = parts.next()?;
        Some(NodeId(match part.strip_prefix('~') {
            Some(hex) => String::from_utf8(hex::decode(hex).ok()?).ok()?,
            None => part.to_owned(),
        }))
    };
    Some((node()?, node()?))
}

pub(in crate::gateway) fn controller(id: &ThreadId) -> Option<NodeId> {
    nodes(id).map(|(controller, _)| controller)
}

pub(super) fn owned_by(t: &ThreadSummary, scope: &str, owner: &NodeId) -> bool {
    t.thread_id.0.starts_with(scope)
        && &t.origin_node_id == owner
        && t.thread_kind == ThreadKind::Direct
        && t.mount_id.is_some()
        && t.bot_id.is_none()
}

fn thread_id(call: &RpcCall) -> Option<&ThreadId> {
    Some(match call {
        RpcCall::ThreadSubscribe(p) => &p.thread_id,
        RpcCall::ThreadPrompt(p) => &p.thread_id,
        RpcCall::ThreadCancel(p) => &p.thread_id,
        RpcCall::ThreadDelete(p) => &p.thread_id,
        RpcCall::ThreadSetModel(p) => &p.thread_id,
        RpcCall::ThreadSteer(p) => &p.thread_id,
        RpcCall::OrchestratorHoldSet(p) => &p.parent_thread_id,
        RpcCall::OrchestratorGateResolve(p) => &p.parent_thread_id,
        RpcCall::OrchestratorTaskCancel(p) => &p.parent_thread_id,
        RpcCall::OrchestratorTasksList(p) => &p.parent_thread_id,
        RpcCall::ThreadQueueList(p) => &p.thread_id,
        _ => return None,
    })
}

pub(super) fn handles(call: &RpcCall) -> bool {
    thread_id(call).is_some()
        || matches!(
            call,
            RpcCall::ThreadCreate(_) | RpcCall::ThreadList(_) | RpcCall::InboxResolvePermission(_)
        )
}

impl Mesh {
    pub(super) fn publish_approvals(
        &self,
        pending: &[PermissionRequest],
        previous: &mut HashSet<NodeId>,
    ) {
        let mut pages = HashMap::<NodeId, Vec<&PermissionRequest>>::new();
        for request in pending {
            if let Some(peer) = controller(&request.thread_id) {
                pages.entry(peer).or_default().push(request);
            }
        }
        for peer in previous.drain() {
            pages.entry(peer).or_default();
        }
        for (peer, page) in pages {
            let snapshot = serde_json::json!({"chat_approvals":page});
            if self
                .router
                .route_binary_stream(&peer, MeshFrame::Event(snapshot))
                .is_err()
                && self.router.link_epoch(&peer).is_err()
            {
                continue;
            }
            // Enqueue is not delivery. Refresh even empty snapshots until disconnect.
            previous.insert(peer);
        }
    }
}

impl GatewayState {
    pub(in crate::gateway) fn chat_owner(&self, id: &ThreadId) -> Option<NodeId> {
        let (controller, owner) = nodes(id)?;
        (controller == *self.mesh.identity.node_id() && self.remote(&owner)).then_some(owner)
    }

    pub(in crate::gateway) fn chat_target(&self, call: &RpcCall) -> RpcResult<Option<NodeId>> {
        let targeted = match call {
            RpcCall::OrchestratorHoldSet(p) => Some((&p.parent_thread_id, p.target_node_id.as_ref())),
            RpcCall::OrchestratorGateResolve(p) => Some((&p.parent_thread_id, p.target_node_id.as_ref())),
            RpcCall::OrchestratorTaskCancel(p) => Some((&p.parent_thread_id, p.target_node_id.as_ref())),
            RpcCall::OrchestratorTasksList(p) => Some((&p.parent_thread_id, p.target_node_id.as_ref())),
            RpcCall::ThreadCancel(p) => Some((&p.thread_id, p.target_node_id.as_ref())),
            RpcCall::ThreadDelete(p) => Some((&p.thread_id, p.target_node_id.as_ref())),
            _ => None,
        };
        if let Some((id, target)) = targeted
            && let Some((controller, owner)) = nodes(id)
            && self.remote(&owner)
        {
            if &controller != self.mesh.identity.node_id() || target.is_some_and(|id| id != &owner)
            {
                return Err(error(403, "Remote chat outside caller scope"));
            }
            return Ok(Some(owner));
        }
        Ok(match call {
            RpcCall::ThreadSubscribe(_) => None, // The socket owns the subscription lifetime.
            RpcCall::InboxResolvePermission(p) if self.remote(&p.target_node_id) => {
                Some(p.target_node_id.clone())
            }
            _ => thread_id(call).and_then(|id| self.chat_owner(id)),
        })
    }

    fn local_chats(&self, p: &ThreadListParams) -> RpcResult<Vec<ThreadSummary>> {
        let mut rows = self
            .hub
            .storage
            .list_threads_by_mount(p.mount_id.as_ref())
            .map_err(internal)?;
        rows.retain(|t| !crate::gateway::events::is_room_seat(&t.thread_id));
        if let Some(project) = &p.project_id {
            rows.retain(|t| t.project_id.as_ref() == Some(project));
        }
        Ok(rows)
    }

    pub(in crate::gateway) fn authorize_chat(
        &self,
        id: &ThreadId,
        scope: &str,
        write: bool,
    ) -> RpcResult<()> {
        let denied = || error(403, "Remote chat outside caller scope");
        if !id.0.starts_with(scope) {
            return Err(denied());
        }
        let thread = self.thread(id)?;
        let owner = self.mesh.identity.node_id();
        if !owned_by(&thread, scope, owner) {
            return Err(denied());
        }
        if write {
            let mount = self
                .hub
                .storage
                .get_mount(thread.mount_id.as_ref().unwrap())
                .map_err(internal)?
                .ok_or_else(denied)?;
            if &mount.node_id != owner
                || Some(mount.project_id) != thread.project_id
                || mount.strategy_kind == WorkspaceStrategyKind::ReadOnly
                || PathBuf::from(mount.local_path)
                    .canonicalize()
                    .map_err(|_| denied())?
                    != crate::gateway::workspace::root(&thread).map_err(|_| denied())?
            {
                return Err(denied());
            }
        }
        Ok(())
    }

    pub(in crate::gateway) async fn incoming_chat(
        self: &Arc<Self>,
        route: Route,
        call: RpcCall,
    ) -> RpcResult<Value> {
        self.local(&route.target_node_id)?;
        let denied = || error(403, "Remote chat outside caller scope");
        let peer = &route.origin_node_id;
        // Revocation may commit before the authenticated link finishes closing.
        if !(route.is_direct() || route.is_origin_verified())
            || self
                .mesh
                .peers
                .get_peer(peer)
                .map_err(mesh_error)?
                .is_none()
        {
            return Err(denied());
        }
        let scope = prefix(peer, &route.target_node_id);
        match call {
            RpcCall::ThreadCreate(p) => {
                if p.target_node_id != route.target_node_id
                    || p.thread_kind != ThreadKind::Direct
                    || p.bot_id.is_some()
                    || p.mount_id.is_none()
                {
                    return Err(invalid());
                }
                encode(self.create(p, None, Some(peer))?)
            }
            RpcCall::ThreadList(p) => {
                let mut rows = self.local_chats(&p)?;
                rows.retain(|t| owned_by(t, &scope, &route.target_node_id));
                encode(rows)
            }
            RpcCall::InboxResolvePermission(p) => self.resolve_permission(p, Some(&scope)),
            RpcCall::ThreadDelete(p) => {
                self.authorize_chat(&p.thread_id, &scope, true)?;
                encode(self.delete_thread(p, Some(peer)).await?)
            }
            _ => {
                let id = thread_id(&call).ok_or_else(denied)?;
                if let RpcCall::ThreadCancel(p) = &call
                    && p.target_node_id
                        .as_ref()
                        .is_some_and(|n| n != &route.target_node_id)
                {
                    return Err(denied());
                }
                let subscribing = matches!(call, RpcCall::ThreadSubscribe(_));
                let authorization = if subscribing && !id.0.starts_with("chat_") {
                    self.authorize_bot_subscription(id, peer)
                } else {
                    self.authorize_chat(id, &scope, !subscribing)
                };
                authorization.map_err(|mut err| {
                    if subscribing && err.code == 404 {
                        err.data = Some(serde_json::json!({"kind":"thread_missing"}));
                    }
                    err
                })?;
                if let RpcCall::ThreadSubscribe(p) = call {
                    let events = socket::history(self, &p.thread_id, p.after_seq).await?;
                    let mut page = Vec::new();
                    let mut bytes = 0;
                    for event in events {
                        bytes += serde_json::to_vec(&event).map_err(internal)?.len();
                        if bytes > socket::MAX_FRAME_SIZE - 4096 {
                            if page.is_empty() {
                                return Err(error(413, "Remote event too large"));
                            }
                            break;
                        }
                        page.push(event);
                    }
                    return encode(page);
                }
                self.dispatch(call).await
            }
        }
    }

    pub(in crate::gateway) async fn list_chats(
        &self,
        params: ThreadListParams,
    ) -> RpcResult<Vec<ThreadSummary>> {
        let mut rows = self.local_chats(&params)?;
        let peers = self.mesh.peers.list_peers().map_err(mesh_error)?;
        let pages = futures::future::join_all(peers.into_iter().map(|peer| {
            let call = RpcCall::ThreadList(params.clone());
            async move {
                let node = peer.peer_node_id;
                let reply = self
                    .mesh
                    .request_with_timeout(&node, JsonRpcId::Null, call, Duration::from_secs(3))
                    .await;
                (node, reply)
            }
        }))
        .await;
        for (node, reply) in pages {
            let page: Vec<ThreadSummary> =
                match reply.and_then(|v| serde_json::from_value(v).map_err(|_| invalid())) {
                    Ok(page) => page,
                    Err(e) => {
                        eprintln!("Remote thread list unavailable ({})", e.code);
                        continue;
                    }
                };
            let scope = prefix(self.mesh.identity.node_id(), &node);
            if page.iter().any(|t| {
                !owned_by(t, &scope, &node)
                    || params.mount_id.is_some() && params.mount_id != t.mount_id
                    || params.project_id.is_some() && params.project_id != t.project_id
            }) {
                eprintln!("Rejected out-of-scope remote thread list");
                continue;
            }
            rows.extend(page);
        }
        rows.sort_by(|a, b| {
            b.updated_at_ms
                .cmp(&a.updated_at_ms)
                .then(a.thread_id.0.cmp(&b.thread_id.0))
        });
        Ok(rows)
    }

    pub(super) fn receive_chat_approvals(&self, route: Route, value: Value) -> RpcResult<()> {
        let page: Vec<PermissionRequest> = serde_json::from_value(value).map_err(|_| invalid())?;
        let node = route.origin_node_id.clone();
        if !(route.is_direct() || route.is_origin_verified())
            || page
                .iter()
                .any(|p| self.chat_owner(&p.thread_id).as_ref() != Some(&node) || p.node_id != node)
        {
            return Err(invalid());
        }
        self.mesh.chat_approvals.send_if_modified(|pages| {
            if page.is_empty() {
                return pages.remove(&node).is_some();
            }
            if pages.get(&node) == Some(&page) {
                return false;
            }
            pages.insert(node, page);
            true
        });
        Ok(())
    }

    pub(in crate::gateway) fn thread_deleted(&self, owner: &NodeId, thread: &ThreadId) {
        self.hub.forget(thread);
        self.mesh.chat_approvals.send_if_modified(|pages| {
            let Some(page) = pages.get_mut(owner) else {
                return false;
            };
            let len = page.len();
            page.retain(|p| &p.thread_id != thread);
            len != page.len()
        });
        let _ = self
            .removals
            .send(RpcEvent::ThreadDeleted(ThreadDeletedNotification {
                origin_node_id: owner.clone(),
                thread_id: thread.clone(),
            }));
    }

    pub(in crate::gateway) fn publish_chat_deletion(&self, thread: &ThreadId) {
        if let Some(peer) = controller(thread) {
            let hint = MeshFrame::Event(serde_json::json!({"chat_deleted":thread}));
            let _ = self.mesh.router.route_binary_stream(&peer, hint);
        }
    }

    pub(in crate::gateway) fn chat_inbox(&self) -> Vec<PermissionRequest> {
        let mut rows = self.inbox.updates.borrow().clone();
        rows.extend(
            self.mesh
                .chat_approvals
                .borrow()
                .values()
                .flatten()
                .cloned(),
        );
        rows
    }
}
