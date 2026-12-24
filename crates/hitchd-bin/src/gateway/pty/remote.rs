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

pub(crate) type RemoteViews = HashMap<(NodeId, PtySessionId, Uuid), Arc<View>>;
type Streams<'a> = FuturesUnordered<BoxFuture<'a, Result<(), ()>>>;

pub(super) struct ViewSlot {
    pub node: NodeId,
    key: Uuid,
    view: Option<Arc<View>>,
}

impl ViewSlot {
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
        if self.view.as_ref().is_none_or(|view| view.is_closed()) {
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
        state: &GatewayState,
        node: NodeId,
        call: RpcCall,
        streams: &mut Streams<'a>,
        out: &'a Out,
    ) -> RpcResult<Value> {
        let id = match &call {
            RpcCall::PtyAttach(p) => Some(&p.pty_id),
            RpcCall::PtyDetach(p) => Some(&p.pty_id),
            RpcCall::PtyResize(p) => Some(&p.pty_id),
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
        let key = slot.map_or_else(Uuid::new_v4, |s| s.key);
        let slot = ViewSlot {
            node: node.clone(),
            key,
            view: None,
        };
        if let RpcCall::PtyAttach(p) = &call {
            let id = p.pty_id.clone();
            if !(1..=MAX_ID).contains(&id.0.len()) {
                return Err(invalid());
            }
            let mut frames = state.mesh.router.subscribe();
            self.remote.insert(id.clone(), slot);
            let slot = self.remote.get_mut(&id).unwrap();
            let reply = match slot.request(state, call).await {
                Ok(reply) => reply,
                Err(err) => {
                    self.remote.remove(&id);
                    return Err(err);
                }
            };
            let (view, mut detached) = oneshot::channel();
            let view = Arc::new(view);
            let lifetime = Arc::downgrade(&view);
            slot.view = Some(view);
            streams.push(Box::pin(async move {
                loop {
                    let (route, frame) = tokio::select! {
                        biased;
                        _ = &mut detached => return Ok(()),
                        frame = frames.recv() => frame.map_err(|_| ())?,
                    };
                    if let MeshFrame::RouteFailed {
                        target_node_id,
                        busy,
                    } = frame
                    {
                        if target_node_id == node {
                            let err = if busy {
                                MeshError::Busy
                            } else {
                                MeshError::Offline
                            };
                            out.input_result(id.clone(), None, Err(mesh_error(err)))
                                .await?;
                        }
                        continue;
                    }
                    if route.origin_node_id != node {
                        continue;
                    }
                    match frame {
                        MeshFrame::PtyBinary {
                            pty_id,
                            stream_dir: StreamDir::Output,
                            payload,
                        } if pty_id == id && payload.starts_with(key.as_bytes()) => {
                            let offset = u64::from_be_bytes(
                                payload.get(16..24).ok_or(())?.try_into().unwrap(),
                            );
                            let data = &payload[24..];
                            if offset > MAX_SAFE_OFFSET
                                || data.len() > MAX_PAYLOAD
                                || offset < data.len() as u64
                            {
                                return Err(());
                            }
                            out.bulk_tx
                                .send((output_frame(&id, offset, data), Some(lifetime.clone())))
                                .await
                                .map_err(|_| ())?;
                        }
                        MeshFrame::Event(value)
                            if value["view"] == key.to_string() && value["pty_id"] == id.0 =>
                        {
                            if let Some(err) = value.get("input_error") {
                                out.input_result(
                                    id.clone(),
                                    None,
                                    Err(serde_json::from_value(err.clone()).map_err(|_| ())?),
                                )
                                .await?;
                            } else if let Some(exit) = value.get("exit") {
                                let event: PtyExitedNotification =
                                    serde_json::from_value(exit.clone()).map_err(|_| ())?;
                                if event.pty_id != id || event.origin_node_id != node {
                                    return Err(());
                                }
                                out.high_priority_tx
                                    .send(Some(notification(RpcEvent::PtyExited(event))?))
                                    .await
                                    .map_err(|_| ())?;
                                return Ok(());
                            } else {
                                return Err(());
                            }
                        }
                        _ => {}
                    }
                }
            }));
            return Ok(reply);
        }
        if let RpcCall::PtyDetach(p) = &call {
            let id = p.pty_id.clone();
            let result = slot.request(state, call).await;
            self.remote.remove(&id);
            return result;
        }
        let spawn = matches!(call, RpcCall::PtySpawn(_));
        let reply = slot.request(state, call).await?;
        if spawn {
            let id = serde_json::from_value(reply["pty_id"].clone()).map_err(internal)?;
            self.remote.insert(id, slot);
        }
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
    let mut client = Client::new();
    client.id = format!("mesh:{}:{key}", origin.0);
    match call {
        RpcCall::PtyAttach(p) => {
            let mut exits = service.subscribe_exits();
            let mut frames = state.mesh.router.subscribe();
            let (reply, session) = client.attach(state, service.as_ref(), &p).await?;
            let id = p.pty_id.clone();
            let index = (origin.clone(), id.clone(), key);
            let (view, detached) = oneshot::channel();
            let view = Arc::new(view);
            let lifetime = Arc::downgrade(&view);
            state.mesh.views.lock().unwrap().insert(index.clone(), view);
            let owner = Arc::downgrade(state);
            let router = Arc::downgrade(&state.mesh.router);
            let service = service.clone();
            tokio::spawn(async move {
                let output = forward(
                    service.as_ref(),
                    client.id.clone(),
                    p,
                    session,
                    |offset, chunk: &[u8]| {
                        let mut payload = key.as_bytes().to_vec();
                        payload.extend_from_slice(&offset.to_be_bytes());
                        payload.extend_from_slice(chunk);
                        let frame = MeshFrame::PtyBinary {
                            pty_id: id.clone(),
                            stream_dir: StreamDir::Output,
                            payload,
                        };
                        let router = &router;
                        let route = &route;
                        async move {
                            let until = Instant::now() + Duration::from_secs(5);
                            loop {
                                match router
                                    .upgrade()
                                    .ok_or(())?
                                    .reply_stream(route, frame.clone())
                                {
                                    Ok(()) => return Ok(()),
                                    Err(MeshError::Busy) if Instant::now() < until => {
                                        tokio::time::sleep(Duration::from_millis(5)).await
                                    }
                                    _ => return Err(()),
                                }
                            }
                        }
                    },
                );
                tokio::pin!(output);
                let pump = async {
                    let mut health = tokio::time::interval(Duration::from_secs(5));
                    let mut ended = false;
                    loop {
                        tokio::select! {
                            result = &mut output, if !ended => {
                                result?;
                                ended = true;
                            }
                            _ = health.tick() => {
                                router.upgrade().ok_or(())?.route_to(&route.origin_node_id).map_err(|_| ())?;
                            }
                            event = exits.recv() => {
                                let exit = event.map_err(|_| ())?;
                                if exit.pty_id == id {
                                    let event = json!({"view":key.to_string(),"pty_id":id,"exit":exit});
                                    router.upgrade().ok_or(())?.reply_stream(&route, MeshFrame::Event(event)).map_err(|_| ())?;
                                    return Ok::<(),()>(())
                                }
                            }
                            frame = frames.recv() => {
                                let (from, frame) = frame.map_err(|_| ())?;
                                let MeshFrame::PtyBinary{pty_id, stream_dir:StreamDir::Input, payload} = frame else {continue};
                                if from.origin_node_id != route.origin_node_id || pty_id != id || !payload.starts_with(key.as_bytes()) {
                                    continue;
                                }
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
                    _ = detached => return,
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
                    if views
                        .get(&index)
                        .is_none_or(|v| !Weak::ptr_eq(&Arc::downgrade(v), &lifetime))
                    {
                        return;
                    }
                    views.remove(&index);
                }
                if service.detach(&id, &client.id).await.is_err() {
                    eprintln!("Failed to release remote terminal view");
                }
            });
            Ok(reply)
        }
        RpcCall::PtyWriteInput(p) => {
            if !state.mesh.views.lock().unwrap().contains_key(&(
                origin.clone(),
                p.pty_id.clone(),
                key,
            )) {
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
            encode(PtyWriteInputResult {
                written_bytes: p.data.len() as u64,
            })
        }
        RpcCall::PtyDetach(ref p) => {
            state
                .mesh
                .views
                .lock()
                .unwrap()
                .remove(&(origin.clone(), p.pty_id.clone(), key));
            client.dispatch(state, service.as_ref(), call).await
        }
        _ => client.dispatch(state, service.as_ref(), call).await,
    }
}
