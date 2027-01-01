//! Each mesh PTY request uses a per-view UUID as its internal RPC ID.
//! Binary payloads start with that UUID, followed on output by the u64 cursor.
//! The external WS ID and framing never change.
use super::*;
use crate::gateway::{mesh::mesh_error, socket::notification};
use futures::future::BoxFuture;
use hitchd_mesh::{
    identity::MeshError,
    relay::Route,
    transport::{MeshFrame, StreamDir},
};
use serde_json::json;
use tokio::time::timeout;

pub(crate) type RemoteViews = HashMap<(NodeId, Uuid), TargetView>;

fn route_failure(
    frame: &MeshFrame,
    peer: &NodeId,
    id: &PtySessionId,
    key: Uuid,
    direction: StreamDir,
) -> Option<MeshError> {
    match frame {
        MeshFrame::PtyRouteFailed {
            target_node_id,
            busy,
            pty_id,
            view_id,
            stream_dir,
        } if target_node_id == peer
            && pty_id == id
            && *view_id == key
            && *stream_dir == direction =>
        {
            Some(if *busy {
                MeshError::Busy
            } else {
                MeshError::Offline
            })
        }
        _ => None,
    }
}

pub(crate) struct TargetView {
    epoch: u64,
    id: Option<PtySessionId>,
    attached: bool,
    detach_pending: bool,
    lifetime: Arc<View>,
}

type Finished = Option<(PtySessionId, Weak<View>)>;
pub(super) type Streams<'a> = FuturesUnordered<BoxFuture<'a, Result<Finished, ()>>>;

pub(super) struct PendingView {
    slot: ViewSlot,
    accepted: oneshot::Sender<()>,
}

#[derive(Clone)]
pub(super) struct ViewSlot {
    pub node: NodeId,
    key: Uuid,
    view: Option<Arc<View>>,
    attached: bool,
    epoch: u64,
}

impl ViewSlot {
    pub fn matches(&self, lifetime: &Weak<View>) -> bool {
        self.view
            .as_ref()
            .is_some_and(|v| Weak::ptr_eq(&Arc::downgrade(v), lifetime))
    }

    async fn request(&self, state: &GatewayState, call: RpcCall) -> RpcResult<Value> {
        state
            .mesh
            .request(&self.node, JsonRpcId::String(self.key.to_string()), call)
            .await
    }
    pub async fn detach(self, state: &GatewayState, pty_id: PtySessionId) {
        let call = RpcCall::PtyDetach(PtyDetachParams {
            pty_id,
            target_node_id: self.node.clone(),
        });
        if !matches!(
            timeout(Duration::from_secs(2), self.request(state, call)).await,
            Ok(Ok(_))
        ) {
            eprintln!("Remote PTY detach failed");
        }
    }

    pub async fn input(
        &self,
        state: &GatewayState,
        id: &PtySessionId,
        bytes: &[u8],
        deadline: Instant,
        confirmed: bool,
    ) -> RpcResult<()> {
        if !self.attached
            || self.view.as_ref().is_none_or(|view| view.is_closed())
            || state.mesh.link(&self.node)?.0 != self.epoch
        {
            return Err(error(409, "PTY session is not attached"));
        }
        if Instant::now() >= deadline {
            return Err(error(408, "PTY input timed out"));
        }
        if confirmed {
            let data = std::str::from_utf8(bytes).map_err(internal)?.to_owned();
            self.request(
                state,
                RpcCall::PtyWriteInput(PtyWriteInputParams {
                    target_node_id: Some(self.node.clone()),
                    pty_id: id.clone(),
                    data,
                }),
            )
            .await?;
            return Ok(());
        }
        let mut payload = self.key.as_bytes().to_vec();
        payload.extend_from_slice(bytes);
        state
            .mesh
            .router
            .route_binary_stream(
                &self.node,
                MeshFrame::PtyBinary {
                    pty_id: id.clone(),
                    stream_dir: StreamDir::Input,
                    payload,
                },
            )
            .map_err(mesh_error)
    }
}

impl Client {
    pub(super) async fn route_pty<'a>(
        &mut self,
        state: &Arc<GatewayState>,
        node: NodeId,
        call: RpcCall,
        streams: &mut Streams<'a>,
        out: &'a Out,
    ) -> RpcResult<Value> {
        let id = match &call {
            RpcCall::PtyAttach(p) => Some(&p.pty_id),
            RpcCall::PtyDetach(p) => Some(&p.pty_id),
            RpcCall::PtyResize(p) => Some(&p.pty_id),
            RpcCall::PtyRemove(p) => Some(&p.pty_id),
            RpcCall::PtyExportExcerpt(p) => Some(&p.pty_id),
            RpcCall::PtyKill(p) => Some(&p.pty_id),
            _ => None,
        };
        let slot = id.and_then(|id| self.remote.get(id));
        if slot.is_some_and(|s| s.node != node) || id.is_some_and(|id| self.views.contains_key(id))
        {
            return Err(error(409, "PTY belongs to a different node"));
        }
        if slot.is_none() && matches!(call, RpcCall::PtyAttach(_) | RpcCall::PtySpawn(_)) {
            self.check_capacity()?;
        }
        let (epoch, mut closed) = state.mesh.link(&node)?;
        let key = slot
            .filter(|s| s.epoch == epoch)
            .map_or_else(Uuid::new_v4, |s| s.key);
        let attached = matches!(call, RpcCall::PtyAttach(_));
        let slot = ViewSlot {
            node: node.clone(),
            key,
            view: None,
            attached,
            epoch,
        };
        let attach_id = match &call {
            RpcCall::PtyAttach(p) => {
                if !(1..=MAX_ID).contains(&p.pty_id.0.len()) {
                    return Err(invalid());
                }
                Some(p.pty_id.clone())
            }
            RpcCall::PtyExportExcerpt(p) => {
                let id = p.pty_id.clone();
                let limit = p.max_chars.unwrap_or(4000).min(8000) as usize;
                let reply = slot.request(state, call).await?;
                let preview: PtyExportExcerptResult =
                    serde_json::from_value(reply).map_err(internal)?;
                if preview.origin_node_id != node
                    || preview.pty_id != id
                    || preview.excerpt.len() > 8192
                    || preview.excerpt.chars().count() > limit
                {
                    return Err(invalid());
                }
                return encode(preview);
            }
            RpcCall::PtyRemove(p) => {
                let pty_id = p.pty_id.clone();
                let reply = slot.request(state, call).await?;
                let result: PtyRemoveResult = serde_json::from_value(reply).map_err(internal)?;
                if result.pty_id != pty_id {
                    return Err(invalid());
                }
                if result.removed {
                    let _ = state
                        .removals
                        .send(RpcEvent::PtyRemoved(PtyRemovedNotification {
                            origin_node_id: node,
                            pty_id,
                        }));
                }
                return encode(result);
            }
            RpcCall::PtySpawn(_) => None,
            RpcCall::PtyDetach(p) => {
                self.remote.remove(&p.pty_id);
                return slot.request(state, call).await;
            }
            _ => return slot.request(state, call).await,
        };
        let mut frames = state.mesh.router.subscribe();
        let router = state.mesh.router.clone();
        let via = router.route_to(&node).map_err(mesh_error)?.via;
        // The task owns the RPC until the socket claims the reply. Dropping the
        // registration also covers a close after send but before receive.
        let (accepted, cancelled) = oneshot::channel();
        let (send, response) = oneshot::channel();
        let request = slot.clone();
        self.pending = Some(PendingView { slot, accepted });
        let owner = state.clone();
        tokio::spawn(async move {
            let result = request.request(&owner, call).await.and_then(|reply| {
                let id = match &attach_id {
                    Some(id) => id.clone(),
                    None => serde_json::from_value(reply["pty_id"].clone()).map_err(internal)?,
                };
                Ok((id, reply))
            });
            let late_id = match &result {
                Ok((id, _)) => Some(id.clone()),
                // A timed-out spawn may still own a target slot without a known PTY ID.
                Err(err) if err.code == 408 => {
                    Some(attach_id.unwrap_or_else(|| PtySessionId(String::new())))
                }
                Err(_) => None,
            };
            let _ = send.send(result);
            if let Some(id) = late_id {
                if cancelled.await.is_err() {
                    request.detach(&owner, id).await;
                }
            }
        });
        let result = response.await;
        let pending = self.pending.take().unwrap();
        let (id, reply) = result.map_err(internal)??;
        self.remote.insert(id.clone(), pending.slot);
        pending
            .accepted
            .send(())
            .map_err(|_| error(503, "PTY view closed"))?;
        let (view, detached) = oneshot::channel();
        let view = Arc::new(view);
        let lifetime = Arc::downgrade(&view);
        self.remote.get_mut(&id).unwrap().view = Some(view);
        streams.push(Box::pin(async move {
            let pump = async {
                let mut delivered = None;
                loop {
                    let (route, frame) = match frames.recv().await {
                        Ok(frame) => frame,
                        // Target retransmits just the unacknowledged output chunk.
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    };
                    if via.as_ref() == Some(&route.origin_node_id) {
                        if let Some(err) = route_failure(&frame, &node, &id, key, StreamDir::Input) {
                            out.input_result(id.clone(), None, Err(mesh_error(err))).await?;
                        }
                        continue;
                    }
                    if route.origin_node_id != node || frame.view_id() != Some(key) { continue; }
                    match frame {
                        MeshFrame::PtyBinary { pty_id, stream_dir: StreamDir::Output, payload }
                            if pty_id == id => {
                            let Some(bytes) = payload.get(16..24) else {break};
                            let offset = u64::from_be_bytes(bytes.try_into().unwrap());
                            let data = &payload[24..];
                            if offset > MAX_SAFE_OFFSET || data.len() > MAX_PAYLOAD || offset < data.len() as u64 {
                                break;
                            }
                            if delivered.is_none_or(|end| offset > end) {
                                let (flushed, written) = oneshot::channel();
                                out.bulk_tx.send((output_frame(&id, offset, data), Some(lifetime.clone()), Some(flushed)))
                                    .await.map_err(|_| ())?;
                                written.await.map_err(|_| ())?;
                                delivered = Some(offset);
                            }
                            let ack = json!({"view":key.to_string(),"pty_id":id,"output_ack":offset});
                            match router.reply_stream(&route, MeshFrame::Event(ack)) {
                                Ok(()) | Err(MeshError::Busy) => {}
                                Err(_) => break,
                            }
                        }
                        MeshFrame::Event(value)
                            if value["pty_id"] == id.0 => {
                            if let Some(err) = value.get("input_error") {
                                let Ok(err) = serde_json::from_value(err.clone()) else { break };
                                out.input_result(id.clone(), None, Err(err)).await?;
                            } else if let Some(exit) = value.get("exit") {
                                let Ok(event) = serde_json::from_value::<PtyExitedNotification>(exit.clone()) else {break};
                                if event.pty_id != id || event.origin_node_id != node {break;}
                                return Ok::<_, ()>(Some(event));
                            } else if value["disconnected"] == true {
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                Ok(None)
            };
            let exit = tokio::select! {
                biased;
                _ = detached => return Ok(None),
                _ = closed.changed() => None,
                result = pump => result?,
            };
            if attached {
                let message = notification(RpcEvent::PtyExited(exit.unwrap_or_else(|| {
                    PtyExitedNotification {
                        origin_node_id: node,
                        pty_id: id.clone(),
                        exit_code: None,
                        reason: Some(PtyExitReason::Disconnected),
                    }
                })))?;
                out.high_priority_tx
                    .send(Some(message))
                    .await
                    .map_err(|_| ())?;
            }
            Ok(Some((id, lifetime)))
        }));
        Ok(reply)
    }
}

pub(crate) async fn incoming(
    state: &Arc<GatewayState>,
    route: Route,
    id: &JsonRpcId,
    call: RpcCall,
) -> RpcResult<Value> {
    let service = state
        .pty
        .as_ref()
        .ok_or_else(|| error(-32001, "Terminal service not mounted"))?;
    let JsonRpcId::String(key) = id else {
        return Err(invalid());
    };
    let key = Uuid::parse_str(key).map_err(|_| invalid())?;
    let origin = &route.origin_node_id;
    if let RpcCall::PtyRemove(p) = &call
        && (p.target_node_id.as_ref() != Some(&route.target_node_id)
            || !(route.is_direct() || route.is_origin_verified())
            || state
                .mesh
                .peers
                .get_peer(origin)
                .map_err(mesh_error)?
                .is_none())
    {
        return Err(error(403, "Invalid PTY removal route"));
    }
    let (epoch, mut closed) = state.mesh.link(origin)?;
    let index = (origin.clone(), key);
    let mut client = Client {
        id: format!("mesh:{}:{epoch}:{key}", origin.0),
        views: HashMap::new(),
        previews: HashMap::new(),
        remote: HashMap::new(),
        pending: None,
    };
    let requested = match &call {
        RpcCall::PtyAttach(p) => Some(&p.pty_id),
        RpcCall::PtySpawn(_) => None,
        RpcCall::PtyExportExcerpt(p) => {
            if p.target_node_id.as_ref() != Some(&route.target_node_id)
                || !(route.is_direct() || route.is_origin_verified())
                || state
                    .mesh
                    .peers
                    .get_peer(origin)
                    .map_err(mesh_error)?
                    .is_none()
            {
                return Err(error(403, "Invalid terminal preview route"));
            }
            if !state.mesh.take_pty_preview(origin, epoch, key, &p.pty_id) {
                return Err(error(403, "Attach this terminal again for a new preview"));
            }
            return state.export_preview(p.clone()).await;
        }
        RpcCall::PtyWriteInput(p) => {
            let attached = state
                .mesh
                .views
                .lock()
                .unwrap()
                .get(&index)
                .is_some_and(|v| {
                    v.epoch == epoch && v.attached && v.id.as_ref() == Some(&p.pty_id)
                });
            if !attached {
                return Err(error(409, "PTY session is not attached"));
            }
            write(
                service.as_ref(),
                &client.id,
                &p.pty_id,
                p.data.as_bytes(),
                Instant::now() + INPUT_TIMEOUT,
            )
            .await?;
            return encode(PtyWriteInputResult {
                written_bytes: p.data.len() as u64,
            });
        }
        RpcCall::PtyDetach(p) => {
            let mut p = p.clone();
            {
                let mut views = state.mesh.views.lock().unwrap();
                let Some(view) = views.get_mut(&index).filter(|v| v.epoch == epoch) else {
                    state.mesh.take_pty_preview(origin, epoch, key, &p.pty_id);
                    return Ok(Value::Null);
                };
                if view.id.is_none() {
                    view.detach_pending = true;
                    return Ok(Value::Null);
                }
                if !view.attached && p.pty_id.0.is_empty() {
                    p.pty_id = view.id.clone().unwrap();
                }
                if view.id.as_ref() != Some(&p.pty_id) {
                    return Ok(Value::Null);
                }
                state.mesh.take_pty_preview(origin, epoch, key, &p.pty_id);
                views.remove(&index);
            }
            return client
                .dispatch(state, service.as_ref(), RpcCall::PtyDetach(p), Some(origin))
                .await;
        }
        _ => {
            return client
                .dispatch(state, service.as_ref(), call, Some(origin))
                .await;
        }
    };

    // Count pending attaches and spawn-owned viewports before yielding to the service.
    let (view, detached) = oneshot::channel();
    let view = Arc::new(view);
    let lifetime = Arc::downgrade(&view);
    let previous = {
        let mut views = state.mesh.views.lock().unwrap();
        if let Some(current) = views.get(&index) {
            if current.epoch != epoch || requested.is_none() || current.id.as_ref() != requested {
                return Err(error(409, "Remote PTY view is already in use"));
            }
        } else if views.keys().filter(|(peer, _)| peer == origin).count() >= MAX_VIEWS {
            return Err(error(-32000, "Too many terminal subscriptions for peer"));
        }
        views.insert(
            index.clone(),
            TargetView {
                epoch,
                id: None,
                attached: false,
                detach_pending: false,
                lifetime: view,
            },
        )
    };
    let mut exits = service.subscribe_exits();
    let mut frames = state.mesh.router.subscribe();
    let result = match call {
        RpcCall::PtyAttach(p) => client
            .attach(state, service.as_ref(), &p)
            .await
            .map(|(reply, session)| (reply, p.pty_id.clone(), Some((p, session)))),
        _ => client
            .dispatch(state, service.as_ref(), call, Some(origin))
            .await
            .and_then(|reply| {
                let id = serde_json::from_value(reply["pty_id"].clone()).map_err(internal)?;
                Ok((reply, id, None))
            }),
    };
    let (reply, id, session) = match result {
        Ok(value) => value,
        Err(err) => {
            let mut views = state.mesh.views.lock().unwrap();
            if let Some(previous) = previous {
                views.insert(index, previous);
            } else {
                views.remove(&index);
            }
            return Err(err);
        }
    };
    drop(previous);
    let attached = session.is_some();
    let already_exited = session.as_ref().is_some_and(|(_, stream)| !stream.running);
    let detach_pending = {
        let mut views = state.mesh.views.lock().unwrap();
        let slot = views.get_mut(&index).unwrap();
        slot.id = Some(id.clone());
        if !slot.detach_pending
            && let Some(until) = client.previews.remove(&id)
        {
            state.mesh.grant_pty_preview(origin, epoch, key, &id, until);
        }
        slot.attached = attached;
        slot.detach_pending
    };
    let owner = Arc::downgrade(state);
    let router = Arc::downgrade(&state.mesh.router);
    let service = service.clone();
    tokio::spawn(async move {
        let output = async {
            let Some((p, session)) = session else {
                return Ok(());
            };
            forward(
                service.as_ref(),
                client.id.clone(),
                p,
                session,
                |offset, chunk| {
                    let mut payload = key.as_bytes().to_vec();
                    payload.extend_from_slice(&offset.to_be_bytes());
                    payload.extend_from_slice(chunk);
                    let frame = MeshFrame::PtyBinary {
                        pty_id: id.clone(),
                        stream_dir: StreamDir::Output,
                        payload,
                    };
                    let router = router.upgrade();
                    let route = &route;
                    async move {
                        let router = router.ok_or(())?;
                        timeout(
                            Duration::from_secs(5),
                            send_output(&router, route, key, frame, offset),
                        )
                        .await
                        .map_err(|_| ())?
                    }
                },
            )
            .await
        };
        tokio::pin!(output);
        let pump = async {
            let mut ended = false;
            loop {
                tokio::select! {
                    result = &mut output, if !ended => {
                        result?;
                        // Late attaches have already missed the exit broadcast.
                        if already_exited {
                            return Ok(());
                        }
                        ended = true;
                    }
                    event = exits.recv() => {
                        let exit = event.map_err(|_| ())?;
                        if exit.pty_id == id {
                            if !ended {
                                output.as_mut().await?;
                            }
                            let event = json!({"view":key.to_string(),"pty_id":id,"exit":exit});
                            router.upgrade().ok_or(())?.reply_stream(&route, MeshFrame::Event(event)).map_err(|_| ())?;
                            return Ok::<(),()>(())
                        }
                    }
                    frame = frames.recv(), if attached => {
                        let (from, frame) = match frame {
                            Ok(frame) => frame,
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => return Err(()),
                        };
                        if from.origin_node_id != route.origin_node_id || frame.view_id() != Some(key) {
                            continue;
                        }
                        let MeshFrame::PtyBinary{pty_id, stream_dir:StreamDir::Input, payload} = frame else {continue};
                        if pty_id != id {continue;}
                        let deadline = Instant::now() + INPUT_TIMEOUT;
                        if let Err(err) = write(service.as_ref(), &client.id, &id, &payload[16..], deadline).await {
                            let event = json!({"view":key.to_string(),"pty_id":id,"input_error":err});
                            router.upgrade().ok_or(())?.reply_stream(&route, MeshFrame::Event(event)).map_err(|_| ())?;
                        }
                    }
                }
            }
        };
        tokio::select! {
            biased;
            _ = detached => return,
            _ = std::future::ready(()), if detach_pending => {},
            _ = closed.changed() => {},
            result = pump => if result.is_err() {
                if let Some(router) = router.upgrade() {
                    let event = json!({"view":key.to_string(),"pty_id":id,"disconnected":true});
                    if router.reply_stream(&route,MeshFrame::Event(event)).is_err() {
                        eprintln!("Remote terminal connection lost");
                    }
                }
            }
        }
        if let Some(state) = owner.upgrade() {
            let mut views = state.mesh.views.lock().unwrap();
            if views.get(&index).is_none_or(|v| {
                v.epoch != epoch || !Weak::ptr_eq(&Arc::downgrade(&v.lifetime), &lifetime)
            }) {
                return;
            }
            views.remove(&index);
            if !already_exited {
                state.mesh.take_pty_preview(&index.0, epoch, key, &id);
            }
        }
        if service.detach(&id, &client.id).await.is_err() {
            eprintln!("Failed to release remote terminal view");
        }
    });
    Ok(reply)
}

// A view advances only after the source has flushed this chunk. Lost frames,
// acknowledgements and lagged subscriptions replay just its in-flight bytes.
async fn send_output(
    router: &hitchd_mesh::relay::MeshRouter,
    route: &Route,
    key: Uuid,
    frame: MeshFrame,
    offset: u64,
) -> Result<(), ()> {
    let MeshFrame::PtyBinary { pty_id, .. } = &frame else {
        unreachable!()
    };
    let mut replies = router.subscribe();
    loop {
        match router.reply_stream(route, frame.clone()) {
            Ok(()) => {}
            Err(MeshError::Busy) => {
                tokio::time::sleep(Duration::from_millis(5)).await;
                continue;
            }
            Err(_) => return Err(()),
        }
        let retry = tokio::time::sleep(Duration::from_millis(250));
        tokio::pin!(retry);
        loop {
            let item = tokio::select! {
                _ = &mut retry => break,
                item = replies.recv() => item,
            };
            let (from, reply) = match item {
                Ok(item) => item,
                Err(broadcast::error::RecvError::Lagged(_)) => break,
                Err(broadcast::error::RecvError::Closed) => return Err(()),
            };
            if route.via.as_ref() == Some(&from.origin_node_id) {
                match route_failure(
                    &reply,
                    &route.origin_node_id,
                    pty_id,
                    key,
                    StreamDir::Output,
                ) {
                    Some(MeshError::Busy) => {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        break;
                    }
                    Some(_) => return Err(()),
                    None => continue,
                }
            }
            if from.origin_node_id != route.origin_node_id || reply.view_id() != Some(key) {
                continue;
            }
            match reply {
                MeshFrame::Event(value)
                    if value["pty_id"] == pty_id.0 && value["output_ack"] == offset =>
                {
                    return Ok(());
                }
                _ => {}
            }
        }
    }
}

#[test]
fn route_failure_matches_only_the_failed_directed_view() {
    let node = NodeId("peer".into());
    let id = PtySessionId("first".into());
    let key = Uuid::new_v4();
    let generic = MeshFrame::RouteFailed {
        target_node_id: node.clone(),
        busy: true,
    };
    for direction in [StreamDir::Input, StreamDir::Output] {
        assert!(route_failure(&generic, &node, &id, key, direction).is_none());
    }
    let frame = MeshFrame::PtyRouteFailed {
        target_node_id: node.clone(),
        busy: true,
        pty_id: id.clone(),
        view_id: key,
        stream_dir: StreamDir::Input,
    };
    let failure = |pty, view, direction| route_failure(&frame, &node, pty, view, direction);
    assert!(matches!(
        failure(&id, key, StreamDir::Input),
        Some(MeshError::Busy)
    ));
    assert!(failure(&id, key, StreamDir::Output).is_none());
    assert!(failure(&id, Uuid::new_v4(), StreamDir::Input).is_none());
    assert!(failure(&PtySessionId("second".into()), key, StreamDir::Input).is_none());
    assert!(route_failure(&frame, &NodeId("other".into()), &id, key, StreamDir::Input).is_none());
    let output = MeshFrame::PtyRouteFailed {
        target_node_id: node.clone(),
        busy: false,
        pty_id: id.clone(),
        view_id: key,
        stream_dir: StreamDir::Output,
    };
    assert!(matches!(
        route_failure(&output, &node, &id, key, StreamDir::Output),
        Some(MeshError::Offline)
    ));
    assert!(route_failure(&output, &node, &id, key, StreamDir::Input).is_none());
}
