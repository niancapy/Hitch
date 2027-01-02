//! Each authenticated connection owns a new epoch. Dropping its sender wakes
//! both ends of every local forwarding task, including paths through that peer.
//! Oplog pages use internal mesh events and never enter the browser RPC surface.
use super::*;
use crate::gateway::orchestration::direct::PanelChange;
use hitchd_mesh::{
    oplog::{MeshOpRecord, VersionVector},
    relay::LinkEpoch,
    transport::MeshFrame,
};
use serde::{Deserialize, Serialize};
use tokio::{
    sync::watch,
    time::{interval, sleep},
};

#[derive(Default)]
pub(super) struct Links {
    next_epoch: u64,
    active: HashMap<NodeId, Link>,
}

struct Link {
    path: LinkEpoch,
    epoch: u64,
    lifetime: watch::Sender<()>,
    pending_removals: HashMap<PtySessionId, u8>,
    pty_previews: HashMap<uuid::Uuid, (PtySessionId, tokio::time::Instant)>,
}

impl Links {
    fn insert(&mut self, peer: NodeId, path: LinkEpoch) -> &Link {
        self.next_epoch += 1;
        let link = Link {
            path,
            epoch: self.next_epoch,
            lifetime: watch::channel(()).0,
            pending_removals: HashMap::new(),
            pty_previews: HashMap::new(),
        };
        self.active.entry(peer).insert_entry(link).into_mut()
    }
}

#[derive(Serialize, Deserialize)]
enum Sync {
    #[serde(rename = "mesh.oplog_sync")]
    Request(VersionVector),
    #[serde(rename = "mesh.oplog_page")]
    Page(Vec<MeshOpRecord>),
}

const PAGE_SIZE: usize = 64;

impl Mesh {
    pub(in crate::gateway) fn subscribe_shutdown(&self) -> watch::Receiver<()> {
        self.shutdown.subscribe()
    }

    pub(in crate::gateway) fn broadcast_oplog_ops(&self, ops: Vec<MeshOpRecord>) {
        if ops.is_empty() {
            return;
        }
        let Ok(payload) = encode(Sync::Page(ops)) else {
            return;
        };
        let peers: Vec<NodeId> = self
            .links
            .lock()
            .unwrap()
            .active
            .iter()
            .filter(|(_, link)| link.path.via.is_none())
            .map(|(peer, _)| peer.clone())
            .collect();
        for peer in peers {
            let _ = self
                .router
                .route_binary_stream(&peer, MeshFrame::Event(payload.clone()));
        }
    }

    // A retained terminal can finish replay before the preview request arrives.
    pub(in crate::gateway) fn grant_pty_preview(
        &self,
        peer: &NodeId,
        epoch: u64,
        key: uuid::Uuid,
        id: &PtySessionId,
        until: tokio::time::Instant,
    ) {
        let mut links = self.links.lock().unwrap();
        if let Some(link) = links.active.get_mut(peer).filter(|l| l.epoch == epoch) {
            let grants = &mut link.pty_previews;
            grants.insert(key, (id.clone(), until));
            if grants.len() > pty::MAX_VIEWS
                && let Some(oldest) = grants
                    .iter()
                    .min_by_key(|(_, (_, end))| *end)
                    .map(|(k, _)| *k)
            {
                grants.remove(&oldest);
            }
        }
    }

    pub(in crate::gateway) fn take_pty_preview(
        &self,
        peer: &NodeId,
        epoch: u64,
        key: uuid::Uuid,
        id: &PtySessionId,
    ) -> bool {
        let mut links = self.links.lock().unwrap();
        let Some(link) = links.active.get_mut(peer).filter(|l| l.epoch == epoch) else {
            return false;
        };
        let grants = &mut link.pty_previews;
        grants.get(&key).is_some_and(|(pty, _)| pty == id)
            && grants
                .remove(&key)
                .is_some_and(|(_, end)| tokio::time::Instant::now() < end)
    }

    pub(in crate::gateway) fn publish_pty_removal(
        &self,
        id: &PtySessionId,
        caller: Option<&NodeId>,
    ) {
        for link in self.links.lock().unwrap().active.values_mut() {
            link.pty_previews.retain(|_, (pty, _)| pty != id);
        }
        // The requesting gateway publishes from the validated RPC reply.
        let Ok(peers) = self.peers.list_peers() else {
            return;
        };
        for peer in peers {
            let node = &peer.peer_node_id;
            if Some(node) == caller || self.link(node).is_err() {
                continue;
            }
            if let Some(link) = self.links.lock().unwrap().active.get_mut(node) {
                // Older peers cannot acknowledge. Bound retries to four sync intervals.
                link.pending_removals.insert(id.clone(), 4);
                self.send_pty_removal(node, id);
            }
        }
    }

    fn send_pty_removal(&self, node: &NodeId, id: &PtySessionId) {
        let hint = MeshFrame::Event(serde_json::json!({"pty_removed": id}));
        let _ = self.router.route_binary_stream(node, hint);
    }

    pub(in crate::gateway) fn link(&self, peer: &NodeId) -> RpcResult<(u64, watch::Receiver<()>)> {
        let mut links = self.links.lock().unwrap();
        let path = self.router.link_epoch(peer).map_err(mesh_error)?;
        let link = match links.active.get(peer) {
            Some(link) if link.path == path => link,
            _ => links.insert(peer.clone(), path),
        };
        Ok((link.epoch, link.lifetime.subscribe()))
    }

    pub(super) fn connected(&self, peer: NodeId) {
        if self.link(&peer).is_err() {
            return;
        }
        if let Some(state) = self.owner.get().unwrap().upgrade() {
            state.sync_tickets(true);
            if state.bots_enabled {
                state.sync_groups();
            }
            if state.oplog_sync(&peer, None).is_err() {
                eprintln!("Initial mesh oplog exchange failed");
            }
        }
    }

    pub(super) fn start_links(&self, state: &GatewayState) -> std::io::Result<()> {
        let mut frames = self.router.subscribe();
        let mut changes = self.router.link_changes();
        let mut chats = state.hub.remote_changes.subscribe();
        let mut approvals = state.inbox.updates.subscribe();
        let mut previous = std::collections::HashSet::new();
        let mut panel_epochs = HashMap::new();
        let peers = self.peers.list_peers().map_err(std::io::Error::other)?;
        let targets = SshConfigScanner::open(&state.data_dir(), &state.hub.storage)
            .and_then(|scanner| scanner.list_ssh_targets())
            .map_err(std::io::Error::other)?;
        for peer in peers {
            let node = peer.peer_node_id;
            if self
                .peers
                .requires_blind(&node)
                .map_err(std::io::Error::other)?
            {
                continue;
            }
            let ws: Vec<_> = peer
                .endpoints
                .into_iter()
                .filter(|url| url.starts_with("ws://"))
                .collect();
            let target = targets
                .iter()
                .find(|t| t.reconnect_on_launch && t.bound_node_id.as_ref() == Some(&node));
            let dial = match target {
                Some(t) if ws.is_empty() || t.transport_mode != Some(TransportMode::Auto) => {
                    Dial::Ssh(Box::new(t.clone()))
                }
                _ if !ws.is_empty() && peer.reconnect_launch => Dial::Ws(ws),
                _ => continue,
            };
            self.tasks
                .try_lock()
                .unwrap()
                .insert(node.clone(), self.spawn_dial(node, dial, None));
        }
        let owner = self.owner.get().unwrap().clone();
        let mut shutdown = self.shutdown.subscribe();
        tokio::spawn(async move {
            let mut sync = interval(Duration::from_secs(15));
            let mut recent_removals = std::collections::VecDeque::new();
            loop {
                tokio::select! {
                    _ = shutdown.changed() => break,
                    // A hint only wakes a reader. The durable log supplies the events.
                    change = chats.recv() => {
                        let Some(state) = owner.upgrade() else { break };
                        match change {
                            Ok((thread, seq)) => {
                                let Some(peer) = chat::controller(&thread) else { continue };
                                let hint = serde_json::json!({"chat_changed":thread,"seq":seq});
                                let _ = state.mesh.router.route_binary_stream(&peer, MeshFrame::Event(hint));
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                // Wake every active reader without flooding the link with history.
                                let Ok(peers) = state.mesh.peers.list_peers() else {
                                    eprintln!("Remote chat resync failed");
                                    continue;
                                };
                                for peer in peers {
                                    if state.resync_worker_panels(&peer.peer_node_id).is_err() {
                                        eprintln!("Worker panel resync failed");
                                    }
                                    let hint = MeshFrame::Event(serde_json::json!({"chat_resync":true}));
                                    let _ = state.mesh.router.route_binary_stream(&peer.peer_node_id, hint);
                                }
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                    Ok(()) = approvals.changed() => {
                        let Some(state) = owner.upgrade() else { break };
                        state.mesh.publish_approvals(&approvals.borrow_and_update(), &mut previous);
                    }
                    changed = changes.changed() => {
                        if changed.is_err() { break; }
                        let Some(state) = owner.upgrade() else { break };
                        let mesh = &state.mesh;
                        mesh.chat_approvals.send_if_modified(|pending| {
                            let before = pending.len();
                            pending.retain(|node, _| mesh.router.link_epoch(node).is_ok());
                            pending.len() != before
                        });
                        mesh.publish_approvals(&approvals.borrow_and_update(), &mut previous);
                        mesh.links.lock().unwrap().active.retain(|id, link| {
                            mesh.router.link_epoch(id).is_ok_and(|path| path == link.path)
                        });
                        if let Ok(peers) = mesh.peers.list_peers() {
                            let mut current = HashMap::new();
                            for peer in peers {
                                let node = peer.peer_node_id;
                                let Ok(epoch) = mesh.router.link_epoch(&node) else { continue };
                                if panel_epochs.get(&node) != Some(&epoch)
                                    && state.resync_worker_panels(&node).is_err() {
                                    eprintln!("Worker panel resync failed");
                                }
                                current.insert(node, epoch);
                            }
                            panel_epochs = current;
                        }
                        state.sync_tickets(true);
                        if state.bots_enabled { state.sync_groups(); }
                    }
                    _ = sync.tick() => {
                        let Some(state) = owner.upgrade() else { break };
                        if state.bots_enabled { state.sync_groups(); }
                        state.sync_tickets(false);
                        if !previous.is_empty() {
                            state.mesh.publish_approvals(&approvals.borrow_and_update(), &mut previous);
                        }
                        for (peer, link) in &mut state.mesh.links.lock().unwrap().active {
                            link.pty_previews.retain(|_, (_, end)| tokio::time::Instant::now() < *end);
                            link.pending_removals.retain(|id, remaining| {
                                state.mesh.send_pty_removal(peer, id);
                                *remaining -= 1;
                                *remaining > 0
                            });
                            if link.path.via.is_none() && state.oplog_sync(peer, None).is_err() {
                                eprintln!("Mesh oplog exchange failed");
                            }
                        }
                    }
                    frame = frames.recv() => {
                        let (route, value) = match frame {
                            Ok((route, MeshFrame::Event(value))) => (route, value),
                            Ok(_) => continue,
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                // PTY traffic can evict hints from any owner, including relayed peers.
                                let Some(state) = owner.upgrade() else { break };
                                let Ok(peers) = state.mesh.peers.list_peers() else {
                                    eprintln!("Remote chat resync failed");
                                    continue;
                                };
                                state.sync_tickets(true);
                                for peer in peers {
                                    let _ = state.dispatch.updates.send(PanelChange::Resync(peer.peer_node_id.clone()));
                                    let _ = state.mesh.chat_changes.send(ChatChange::Resync(peer.peer_node_id));
                                }
                                continue;
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        };
                        if let Some(head)=value.get("ticket_head").and_then(Value::as_u64) {
                            let Some(state)=owner.upgrade() else {break};
                            if route.is_direct() || route.is_origin_verified() {
                                state.receive_ticket_head(&route.origin_node_id,head,value["request_reply"]==true);
                            }
                            continue;
                        }
                        if let Some(change)=value.get("ticket_changed") {
                            let Some(state) = owner.upgrade() else {break};
                            if route.is_direct() || route.is_origin_verified() {
                                state.receive_ticket(&route.origin_node_id,change);
                            }
                            continue;
                        }
                        if let Some(msg) = value.get("group_msg") {
                            let Some(state) = owner.upgrade() else { break };
                            if let Err(err) = state.receive_group_message(route, msg.clone()) {
                                eprintln!("Group message rejected or awaiting metadata ({})",err.code);
                            }
                            continue;
                        }
                        if let Some(id) = value.get("pty_removed").or_else(|| value.get("pty_removed_ack")).and_then(Value::as_str) {
                            let Some(state) = owner.upgrade() else { break };
                            let mesh = &state.mesh;
                            let peer = &route.origin_node_id;
                            if !(1..=pty::MAX_ID).contains(&id.len())
                                || !(route.is_direct() || route.is_origin_verified())
                                || !mesh.peers.get_peer(peer).is_ok_and(|peer| peer.is_some()) {
                                continue;
                            }
                            let id = PtySessionId(id.to_owned());
                            if value.get("pty_removed").is_none() {
                                if let Some(link) = mesh.links.lock().unwrap().active.get_mut(peer) {
                                    link.pending_removals.remove(&id);
                                }
                                continue;
                            }
                            let ack = MeshFrame::Event(serde_json::json!({"pty_removed_ack":id}));
                            let _ = mesh.router.reply_stream(&route, ack);
                            let event = PtyRemovedNotification { origin_node_id:peer.clone(), pty_id:id };
                            if !recent_removals.contains(&event) {
                                if recent_removals.len() == 256 {
                                    recent_removals.pop_front();
                                }
                                recent_removals.push_back(event.clone());
                                let _ = state.removals.send(RpcEvent::PtyRemoved(event));
                            }
                            continue;
                        }
                        if let Some(id) = value.get("chat_deleted").and_then(Value::as_str) {
                            let Some(state) = owner.upgrade() else { break };
                            let thread = ThreadId(id.to_owned());
                            if (route.is_direct() || route.is_origin_verified())
                                && state.chat_owner(&thread).as_ref() == Some(&route.origin_node_id) {
                                state.thread_deleted(&route.origin_node_id,&thread);
                            }
                            continue;
                        }
                        if let Some(event) = value.get("planning_changed") {
                            let Some(state) = owner.upgrade() else { break };
                            if (route.is_direct() || route.is_origin_verified())
                                && let Ok(change) = serde_json::from_value(event.clone()) {
                                state.receive_planning_change(&route.origin_node_id, change);
                            }
                            continue;
                        }
                        if let Some(id) = value.get("orchestrator_updated").and_then(Value::as_str) {
                            let Some(state) = owner.upgrade() else { break };
                            let parent_thread_id = ThreadId(id.to_owned());
                            if (route.is_direct() || route.is_origin_verified())
                                && state.chat_owner(&parent_thread_id).as_ref() == Some(&route.origin_node_id)
                                && state.mesh.peers.get_peer(&route.origin_node_id).ok().flatten().is_some() {
                                let event = OrchestratorUpdatedNotification {parent_thread_id,origin_node_id:route.origin_node_id};
                                let _ = state.dispatch.updates.send(PanelChange::Updated(event));
                            }
                            continue;
                        }
                        if let Some(id) = value.get("chat_changed").and_then(Value::as_str) {
                            let Some(state) = owner.upgrade() else { break };
                            let thread = ThreadId(id.to_owned());
                            if (route.is_direct() || route.is_origin_verified())
                                && state.chat_owner(&thread).as_ref() == Some(&route.origin_node_id)
                                && let Some(seq) = value["seq"].as_u64() {
                                let _ = state.mesh.chat_changes.send(ChatChange::Thread(thread, seq));
                            }
                            continue;
                        }
                        if value.get("chat_resync").and_then(Value::as_bool) == Some(true) {
                            let Some(state) = owner.upgrade() else { break };
                            if (route.is_direct() || route.is_origin_verified())
                                && state.mesh.peers.get_peer(&route.origin_node_id).is_ok_and(|p| p.is_some()) {
                                if state.resync_worker_panels(&route.origin_node_id).is_err() {
                                    eprintln!("Worker panel resync failed");
                                }
                                let _ = state.mesh.chat_changes.send(ChatChange::Resync(route.origin_node_id));
                            }
                            continue;
                        }
                        if let Some(snapshot) = value.get("chat_approvals") {
                            let Some(state) = owner.upgrade() else { break };
                            if let Err(e) = state.receive_chat_approvals(route, snapshot.clone()) {
                                eprintln!("Rejected remote approvals ({})", e.code);
                            }
                            continue;
                        }
                        if value.get("worker").is_some() {
                            let Some(state) = owner.upgrade() else { break };
                            state.receive_worker(route, value);
                            continue;
                        }
                        if value.get("bot_dispatch").is_some() {
                            let Some(state) = owner.upgrade() else { break };
                            state.receive_bot_dispatch(route, value);
                            continue;
                        }
                        if value.get("inspect_req").is_some() {
                            let Some(state) = owner.upgrade() else { break };
                            state.receive_workspace_inspect(route, value);
                            continue;
                        }
                        if value.get("takeover_mount_req").is_some() {
                            let Some(state) = owner.upgrade() else { break };
                            state.receive_takeover_mount(route, value);
                            continue;
                        }
                        if route.hop_count != 1 || route.via.is_some() { continue; }
                        let Ok(message) = serde_json::from_value::<Sync>(value) else { continue };
                        let Some(state) = owner.upgrade() else { break };
                        if state.oplog_sync(&route.origin_node_id, Some(message)).is_err() {
                            eprintln!("Mesh oplog page rejected");
                        }
                    }
                }
            }
        });
        Ok(())
    }

    pub(super) async fn stop(&self, node: &NodeId) -> RpcResult<()> {
        if let Some(task) = self.tasks.lock().await.remove(node) {
            task.cancel.cancel();
            task.handle.await.map_err(internal)?;
        }
        self.router.disconnect(node).await;
        Ok(())
    }

    pub(super) async fn start_dial(
        &self,
        node: NodeId,
        dial: Dial,
        edit: tokio::sync::MutexGuard<'_, ()>,
    ) -> RpcResult<()> {
        self.stop(&node).await?;
        let mut tasks = self.tasks.lock().await;
        let (send, recv) = tokio::sync::oneshot::channel();
        tasks.insert(node.clone(), self.spawn_dial(node, dial, Some(send)));
        drop(tasks);
        drop(edit);
        recv.await.map_err(|_| error(409, "Connection cancelled"))?
    }

    fn spawn_dial(
        &self,
        peer: NodeId,
        dial: Dial,
        mut first: Option<tokio::sync::oneshot::Sender<RpcResult<()>>>,
    ) -> Task {
        let cancel = tokio_util::sync::CancellationToken::new();
        let stop = cancel.clone();
        let owner = self.owner.get().unwrap().clone();
        let router = self.router.clone();
        let mut shutdown = self.shutdown.subscribe();
        let mut changes = router.link_changes();
        let blind = matches!(&dial, Dial::Blind(_));
        let handle = tokio::spawn(async move {
            let mut delay = Duration::from_millis(250);
            loop {
                let Some(state) = owner.upgrade() else { break };
                if !matches!(&dial, Dial::Blind(grant) if grant.peer().is_none()) {
                    match state.mesh.peers.get_peer(&peer) {
                        Ok(Some(_)) => {}
                        Ok(None) => break,
                        Err(_) => {
                            eprintln!("Cannot read reconnect pin");
                            break;
                        }
                    }
                }
                let launch = state.ssh_bridge.clone();
                drop(state);
                let outcome = tokio::select! {
                    biased;
                    _ = stop.cancelled() => break,
                    _ = shutdown.changed() => break,
                    result = dial.connect(&router, &peer, &launch) => result,
                };
                if let Some(send) = first.take() {
                    let _ = send.send(outcome.as_ref().map(|_| ()).map_err(Clone::clone));
                }
                match outcome {
                    Ok(mut child) => {
                        let Ok(epoch) = router.link_epoch(&peer) else {
                            continue;
                        };
                        if let Some(state) = owner.upgrade() {
                            state.mesh.connected(peer.clone());
                        }
                        let started = Instant::now();
                        let disconnected = async {
                            while router.link_epoch(&peer).is_ok_and(|e| e == epoch) {
                                if changes.changed().await.is_err() {
                                    break;
                                }
                            }
                        };
                        tokio::select! {
                            _ = stop.cancelled() => {},
                            _ = shutdown.changed() => {},
                            _ = disconnected => {},
                            result = async {
                                match &mut child {
                                    Some(child) => child.wait().await,
                                    None => std::future::pending().await,
                                }
                            } => if result.is_err() { eprintln!("SSH child wait failed"); }
                        }
                        if router.link_epoch(&peer).is_ok_and(|e| e == epoch) {
                            router.disconnect(&peer).await;
                        }
                        if let Some(mut child) = child {
                            if child.terminate().await.is_err() {
                                eprintln!("SSH cleanup failed");
                                break;
                            }
                        }
                        if started.elapsed() >= Duration::from_secs(15) {
                            delay = Duration::from_millis(250);
                        }
                    }
                    Err(_) if matches!(&dial, Dial::Blind(grant) if grant.peer().is_none()) => {
                        break;
                    }
                    Err(err) if matches!(err.code, 403 | 409 | -32602) => break,
                    Err(_) => {}
                }
                tokio::select! {
                    _ = stop.cancelled() => break,
                    _ = shutdown.changed() => break,
                    _ = sleep(backoff(delay)) => {}
                }
                delay = (delay * 2).min(Duration::from_secs(30));
            }
        });
        Task {
            cancel,
            handle,
            blind,
        }
    }
}

pub(super) struct Task {
    pub(super) blind: bool,
    cancel: tokio_util::sync::CancellationToken,
    handle: tokio::task::JoinHandle<()>,
}

pub(super) fn backoff(delay: Duration) -> Duration {
    let jitter = uuid::Uuid::new_v4().as_bytes()[0] as u32;
    (delay + delay * jitter / 1024).min(Duration::from_secs(30))
}

pub(super) enum Dial {
    Blind(Arc<hitchd_mesh::transport::blind::Grant>),
    Ws(Vec<String>),
    Ssh(Box<SshHostTarget>),
}

use hitchd_acp::process_cage::ManagedChild;
type Launcher = Arc<super::super::BridgeLauncher>;

impl Dial {
    async fn connect(
        &self,
        router: &Arc<MeshRouter>,
        peer: &NodeId,
        launch: &Launcher,
    ) -> RpcResult<Option<ManagedChild>> {
        if let Some(path) = router.active_path(peer) {
            if path == ActivePath::BlindRelay && !matches!(self, Self::Blind(_)) {
                return Err(error(409, "Relay active"));
            }
            if path != ActivePath::Via && !matches!(self, Self::Blind(_)) {
                return Ok(None);
            }
        }
        match self {
            Self::Blind(grant) => blind::dial(router, grant.clone())
                .await
                .map(|_| None)
                .map_err(mesh_error),
            Self::Ws(urls) => {
                for endpoint in urls {
                    match router.connect_ws(endpoint, peer).await {
                        Ok(_) => return Ok(None),
                        Err(MeshError::Auth | MeshError::Noise(_)) => {
                            return Err(error(403, "Mesh authentication failed"));
                        }
                        Err(_) => continue,
                    }
                }
                Err(error(502, "Mesh unavailable"))
            }
            Self::Ssh(target) if target.transport_mode == Some(TransportMode::SshForward) => {
                forward(router, peer, launch, target).await.map(Some)
            }
            Self::Ssh(target) => {
                let spec = build_stdio_bridge_spec(target, &[])
                    .map_err(internal)?
                    .stderr(StdioMode::Null);
                let mut child = launch(spec).map_err(internal)?;
                let stream =
                    tokio::io::join(child.take_stdout().unwrap(), child.take_stdin().unwrap());
                router
                    .attach_stream(stream, Some(peer))
                    .await
                    .map_err(mesh_error)?;
                Ok(Some(child))
            }
        }
    }
}

fn ssh_failure(stderr: &[u8]) -> JsonRpcError {
    let text = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    if [
        "host key",
        "host identification",
        "permission denied",
        "authentication failed",
        "too many authentication",
    ]
    .iter()
    .any(|s| text.contains(s))
    {
        error(403, "SSH authentication or host key rejected")
    } else if text.contains("invalid argument") || text.contains("unknown option") {
        error(409, "Upgrade remote hitchd or select ssh_stdio")
    } else {
        error(502, "SSH tunnel unavailable")
    }
}

async fn forward(
    router: &Arc<MeshRouter>,
    peer: &NodeId,
    launch: &Launcher,
    target: &SshHostTarget,
) -> RpcResult<ManagedChild> {
    use hitchd_mesh::ssh_scanner::ForwardTarget;
    use tokio::io::AsyncReadExt;
    let target = ForwardTarget::resolve(target, &SystemSshRunner)
        .await
        .map_err(|_| {
            error(
                409,
                "SSH configuration changed or unsupported. Select ssh_stdio",
            )
        })?;
    let mut discovery = launch(target.discovery()).map_err(internal)?;
    let mut stdout = discovery.take_stdout().unwrap().take(4097);
    let mut stderr = discovery.take_stderr().unwrap().take(8192);
    let mut response = Vec::new();
    let mut errors = Vec::new();
    let (status, read, diagnostic) = tokio::time::timeout(Duration::from_secs(40), async {
        tokio::join!(
            discovery.wait(),
            stdout.read_to_end(&mut response),
            stderr.read_to_end(&mut errors)
        )
    })
    .await
    .map_err(|_| error(502, "SSH discovery timed out"))?;
    read.map_err(internal)?;
    diagnostic.map_err(internal)?;
    if !status.map_err(internal)?.success() {
        return Err(ssh_failure(&errors));
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Port {
        v: u8,
        node_id: NodeId,
        mesh_port: u16,
    }
    if response.len() > 4096 {
        return Err(error(403, "Invalid SSH discovery reply"));
    }
    let port: Port = serde_json::from_slice(&response)
        .map_err(|_| error(409, "Upgrade remote hitchd or select ssh_stdio"))?;
    if port.v != 1 || &port.node_id != peer || port.mesh_port == 0 {
        return Err(error(403, "SSH mesh identity or port rejected"));
    }
    for _ in 0..3 {
        let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(internal)?;
        let local = socket.local_addr().map_err(internal)?.port();
        drop(socket);
        let mut child = launch(target.tunnel(local, port.mesh_port)).map_err(internal)?;
        let mut stderr = child.take_stderr().unwrap();
        let drain = tokio::spawn(async move {
            let mut buf = [0; 2048];
            let mut errors = Vec::new();
            loop {
                let n = stderr.read(&mut buf).await?;
                if n == 0 {
                    return Ok::<_, std::io::Error>(errors);
                }
                errors.extend_from_slice(&buf[..n.min(8192 - errors.len())]);
            }
        });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            if child.try_wait().map_err(internal)?.is_some() {
                let errors = drain.await.map_err(internal)?.map_err(internal)?;
                let message = String::from_utf8_lossy(&errors).to_ascii_lowercase();
                if message.contains("address already in use")
                    || message.contains("cannot listen to port")
                    || message.contains("could not request local forwarding")
                {
                    break;
                }
                return Err(ssh_failure(&errors));
            }
            match tokio::time::timeout_at(deadline, router.connect_forward(local, peer, &mut child))
                .await
            {
                Ok(Ok(_)) => return Ok(child),
                Ok(Err(MeshError::WebSocket(_) | MeshError::Offline)) => {
                    sleep(Duration::from_millis(40)).await
                }
                Ok(Err(err)) => return Err(mesh_error(err)),
                Err(_) => return Err(error(502, "SSH tunnel timed out")),
            }
        }
    }
    Err(error(502, "SSH local port unavailable"))
}

impl GatewayState {
    fn oplog_sync(self: &Arc<Self>, peer: &NodeId, message: Option<Sync>) -> RpcResult<()> {
        if self
            .mesh
            .router
            .route_to(peer)
            .map_err(mesh_error)?
            .via
            .is_some()
        {
            return Err(error(403, "Oplog sync requires a direct peer"));
        }
        let mut store = MeshOplogStore::open(
            &self.data_dir(),
            &self.hub.storage,
            self.mesh.identity.node_id().clone(),
            self.redactor.clone(),
        )
        .map_err(internal)?;
        let response = match message {
            Some(Sync::Request(vector)) => {
                let ops = store
                    .export_ops_since(&vector, PAGE_SIZE)
                    .map_err(internal)?;
                if ops.is_empty() {
                    return Ok(());
                }
                Sync::Page(ops)
            }
            page => {
                if let Some(Sync::Page(ops)) = page {
                    if ops.len() > PAGE_SIZE {
                        return Err(invalid());
                    }
                    let report = store.apply_remote_ops(&ops).map_err(internal)?;
                    if self.bots_enabled && report.applied > 0 {
                        let changed: std::collections::HashSet<_> = ops
                            .iter()
                            .filter_map(|op| match op.entity_kind.as_str() {
                                "bot_group" => Some(GroupId(op.entity_id.clone())),
                                "bot_group_member" | "bot_group_mute" => {
                                    op.payload_json["group_id"]
                                        .as_str()
                                        .map(|id| GroupId(id.into()))
                                }
                                _ => None,
                            })
                            .collect();
                        if !changed.is_empty() {
                            for id in changed {
                                if let Err(err) = self.group_updated(&id) {
                                    eprintln!("Group metadata unavailable ({})", err.code);
                                }
                            }
                            self.sync_groups();
                        }
                    }
                    if ops.len() < PAGE_SIZE || report.duplicates == ops.len() {
                        return Ok(());
                    }
                }
                Sync::Request(store.version_vector().map_err(internal)?)
            }
        };
        self.mesh
            .router
            .route_binary_stream(peer, MeshFrame::Event(encode(response)?))
            .map_err(mesh_error)
    }
}

#[tokio::test]
async fn remote_mount_chat_resyncs_when_pty_overruns_router_frames() {
    use hitchd_mesh::transport::StreamDir;
    use tokio::net::TcpListener;

    let dir = tempfile::tempdir().unwrap();
    let open = |name| GatewayState::open(HitchHomePaths::new(dir.path().join(name))).unwrap();
    let caller = Arc::new(open("caller"));
    caller.mesh.bind(&caller).unwrap();
    let peer = open("peer");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let (link, _) = create_access_link(&peer.mesh.identity, "peer", &addr, &[]).unwrap();
    let router = &caller.mesh.router;
    let (paired, accepted) = tokio::join!(router.pair(&link), async {
        peer.mesh
            .router
            .accept_ws(listener.accept().await.unwrap().0)
            .await
    });
    accepted.unwrap();
    let owner = paired.unwrap();
    let mut changes = caller.mesh.chat_changes.subscribe();
    // No yield: the shared 64-slot receiver must report lag before reading any PTY frame.
    for _ in 0..65 {
        router
            .route_binary_stream(
                router.node_id(),
                MeshFrame::PtyBinary {
                    pty_id: PtySessionId("busy".into()),
                    stream_dir: StreamDir::Output,
                    payload: vec![0; 16],
                },
            )
            .unwrap();
    }
    let change = tokio::time::timeout(Duration::from_secs(2), changes.recv())
        .await
        .expect("router lag must wake remote readers before the periodic poll")
        .unwrap();
    assert!(matches!(change, ChatChange::Resync(node) if node == owner));
}
