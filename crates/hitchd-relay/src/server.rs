use crate::{auth::Auth, protocol::*};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        Path, Query, State,
        ws::{
            CloseFrame, Message, WebSocket, WebSocketUpgrade, rejection::WebSocketUpgradeRejection,
        },
    },
    http::{HeaderMap, StatusCode, header},
    response::Response,
    routing::{any, get},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    sync::{Notify, OwnedSemaphorePermit, Semaphore},
    time::{Instant, sleep_until, timeout},
};

pub struct Config {
    auth: Auth,
    pub window: usize,
    pub grace: Duration,
    pub stall: Duration,
    pub max_agents: usize,
    pub max_sockets: usize,
    pub max_buffered_mb: usize,
}

impl Config {
    pub fn new(auth: Auth) -> Self {
        Self {
            auth,
            window: 1024 * 1024,
            grace: Duration::from_secs(30),
            stall: Duration::from_secs(60),
            max_agents: 1024,
            max_sockets: 128,
            max_buffered_mb: 256,
        }
    }
}

struct Relay {
    config: Config,
    routes: Mutex<HashMap<String, Route>>,
    budget: Arc<Semaphore>,
}

pub fn router(config: Config) -> Result<Router, &'static str> {
    let limit = config
        .max_buffered_mb
        .checked_mul(1024 * 1024)
        .filter(|n| *n > 0 && *n <= Semaphore::MAX_PERMITS)
        .ok_or("invalid MAX_BUFFERED_MB")?;
    if config.window < 65536
        || config.max_agents == 0
        || config.max_sockets == 0
        || config.stall.is_zero()
        || Instant::now().checked_add(config.grace).is_none()
        || Instant::now().checked_add(config.stall).is_none()
    {
        return Err("invalid relay limits");
    }
    let relay = Arc::new(Relay {
        config,
        routes: Mutex::default(),
        budget: Arc::new(Semaphore::new(limit)),
    });
    let health = async || {
        Json(json!({
            "ok": true,
            "version": env!("CARGO_PKG_VERSION"),
            "protocol": RELAY_SUBPROTOCOL,
        }))
    };
    Ok(Router::new()
        .route("/healthz", get(health))
        .route("/agent", get(agent))
        .route("/c/{token}/session", any(client))
        .fallback(async || StatusCode::FORBIDDEN)
        .with_state(relay))
}

type Upgrade = Result<WebSocketUpgrade, WebSocketUpgradeRejection>;

fn upgrade(ws: Upgrade, headers: &HeaderMap) -> Result<WebSocketUpgrade, StatusCode> {
    let ws = ws
        .map_err(|_| StatusCode::UPGRADE_REQUIRED)?
        .protocols([RELAY_SUBPROTOCOL]);
    let key = headers
        .get(header::SEC_WEBSOCKET_KEY)
        .ok_or(StatusCode::UPGRADE_REQUIRED)?;
    if ws.selected_protocol().is_none()
        || key.as_bytes().len() != 24
        || !STANDARD
            .decode(key.as_bytes())
            .is_ok_and(|bytes| bytes.len() == 16)
    {
        return Err(StatusCode::UPGRADE_REQUIRED);
    }
    Ok(ws.max_frame_size(MAX_FRAME).max_message_size(MAX_FRAME))
}

#[derive(Deserialize)]
struct AgentQuery {
    #[serde(default)]
    th: String,
}

async fn agent(
    State(relay): State<Arc<Relay>>,
    Query(query): Query<AgentQuery>,
    headers: HeaderMap,
    ws: Upgrade,
) -> Result<Response, StatusCode> {
    let ws = upgrade(ws, &headers)?;
    let routes = relay.routes.lock().unwrap();
    if routes.len() >= relay.config.max_agents && !routes.contains_key(&query.th) {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    drop(routes);
    Ok(ws.on_upgrade(move |mut socket| async move {
        let result = if valid_token_hash(&query.th) {
            let first = timeout(Duration::from_secs(10), socket.recv()).await;
            match first {
                Ok(Some(Ok(Message::Text(text)))) => relay.register(query.th, &text),
                _ => Err(4002),
            }
        } else {
            Err(4002)
        };
        match result {
            Ok(peer) => peer.run(socket).await,
            Err(code) => {
                let message = match code {
                    4000 => "route in use",
                    4002 => "invalid registration or hash",
                    4003 => "invalid registration key",
                    4401 => "invalid token or ticket",
                    _ => "relay full",
                };
                if socket
                    .send(control(Control::Error {
                        code,
                        message: message.into(),
                    }))
                    .await
                    .is_ok()
                {
                    let _ = socket.send(close(code)).await;
                }
            }
        }
    }))
}

#[derive(Deserialize)]
struct ClientQuery {
    #[serde(default)]
    kid: String,
}

async fn client(
    State(relay): State<Arc<Relay>>,
    Path(token): Path<String>,
    headers: HeaderMap,
    ws: Upgrade,
    query: Result<Query<ClientQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Response, StatusCode> {
    if !headers.contains_key(header::UPGRADE) && !headers.contains_key(header::SEC_WEBSOCKET_KEY) {
        return Err(StatusCode::FORBIDDEN);
    }
    let ws = upgrade(ws, &headers)?;
    let Query(query) = query.map_err(|_| StatusCode::BAD_REQUEST)?;
    if !valid_routing_token(&token) || query.kid.len() > 256 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let th = token_hash(&token);
    let mut routes = relay.routes.lock().unwrap();
    let route = routes.get_mut(&th).ok_or(StatusCode::NOT_FOUND)?;
    if route.deadline.is_some() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    if route.streams.len() >= relay.config.max_sockets
        || relay.budget.available_permits() < MAX_FRAME
        || route.agent.controls.len().saturating_add(2) > route.agent.limit
    {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let id = hex::encode(rand::random::<[u8; 16]>());
    let stream = Stream::new(relay.config.window, route.epoch);
    let notify = stream.client.notify.clone();
    // Under the route lock each stream owns Open and Close until queued or dropped.
    route.agent.limit -= 2;
    route.streams.insert(id.clone(), stream);
    route.order.push_back(id.clone());
    drop(routes);
    // Reserve the slot before the HTTP 101. Drop also releases failed upgrades.
    let peer = Peer {
        relay,
        th,
        role: Role::Client(id),
        notify,
    };
    Ok(ws.on_upgrade(move |socket| async move {
        peer.open(query.kid);
        peer.run(socket).await
    }))
}

fn control(value: Control) -> Message {
    Message::Text(
        encode_control(&value)
            .expect("bounded relay control")
            .into(),
    )
}

fn close(code: u16) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: "".into(),
    }))
}

const CONTROL_LIMIT: usize = 256;

struct Writer {
    notify: Arc<Notify>,
    controls: VecDeque<Message>,
    // Queue capacity excluding slots reserved by live streams.
    limit: usize,
}

impl Writer {
    fn new(limit: usize) -> Self {
        Self {
            notify: Arc::default(),
            controls: VecDeque::new(),
            limit,
        }
    }

    fn queue(&mut self, message: Message) {
        if self.controls.len() < self.limit {
            self.controls.push_back(message);
        } else {
            self.controls.clear();
            self.controls.push_back(close(1012));
        }
        self.notify.notify_one();
    }

    fn close_stream(&mut self, id: String) {
        self.queue(control(Control::Close {
            id,
            code: 1012,
            reason: "stream closed".into(),
        }));
    }
}

struct Record {
    bytes: Bytes,
    end: u64,
    _permit: OwnedSemaphorePermit,
}

/// One direction. Sent data stays in the same queue until a downstream ACK.
struct Direction {
    window: FlowWindow,
    records: VecDeque<Record>,
    sent: usize,
    progress: Instant,
    last_ack: u64,
    ack_due: Option<Instant>,
}

impl Direction {
    fn new(window: usize) -> Self {
        Self {
            window: FlowWindow::new(window),
            records: VecDeque::new(),
            sent: 0,
            progress: Instant::now(),
            last_ack: 0,
            ack_due: None,
        }
    }

    fn push(
        &mut self,
        bytes: Bytes,
        offset: u64,
        len: usize,
        budget: &Arc<Semaphore>,
    ) -> Result<(), ()> {
        // Charge framing and bookkeeping too, including for one-byte records.
        let charge = bytes.len() + std::mem::size_of::<Record>() + 8;
        let permit = budget
            .clone()
            .try_acquire_many_owned(charge as u32)
            .map_err(|_| ())?;
        self.window.push(offset, len).map_err(|_| ())?;
        if self.records.is_empty() {
            self.progress = Instant::now()
        }
        self.records.push_back(Record {
            bytes,
            end: self.window.next_offset(),
            _permit: permit,
        });
        Ok(())
    }

    fn next(&mut self) -> Option<Message> {
        let record = self.records.get(self.sent)?;
        self.sent += 1;
        Some(Message::Binary(record.bytes.clone()))
    }

    fn acknowledge(&mut self, through: u64) -> Result<(), ()> {
        if through == self.window.through() {
            return Ok(());
        }
        if self.sent == 0 || through > self.records[self.sent - 1].end {
            return Err(());
        }
        let count = self.window.ack(through).map_err(|_| ())?;
        self.records.drain(..count);
        self.sent -= count;
        self.progress = Instant::now();
        let due = self
            .ack_due
            .get_or_insert(self.progress + Duration::from_millis(10));
        if through - self.last_ack >= 65536 {
            *due = self.progress
        }
        Ok(())
    }

    fn ack(&mut self, id: &str, epoch: u64, wait: &mut Option<Instant>) -> Option<Message> {
        let due = self.ack_due?;
        if due > Instant::now() {
            *wait = Some(wait.map_or(due, |t| t.min(due)));
            return None;
        }
        self.ack_due = None;
        self.last_ack = self.window.through();
        Some(control(Control::Ack {
            id: id.into(),
            epoch,
            through: self.last_ack,
        }))
    }

    fn stalled(&self, limit: Duration) -> bool {
        !self.records.is_empty() && self.progress.elapsed() >= limit
    }
}

struct Stream {
    client: Writer,
    client_epoch: u64,
    open_pending: bool,
    opened: bool,
    to_agent: Direction,
    to_client: Direction,
}

impl Stream {
    fn new(window: usize, epoch: u64) -> Self {
        Self {
            client: Writer::new(CONTROL_LIMIT),
            client_epoch: epoch,
            open_pending: true,
            opened: false,
            to_agent: Direction::new(window),
            to_client: Direction::new(window),
        }
    }

    fn resume(&mut self, state: &ResumeStream) -> bool {
        if !self.opened
            || state.send_through != self.to_client.window.next_offset()
            || self.to_agent.acknowledge(state.recv_through).is_err()
        {
            return false;
        }
        self.to_agent.sent = 0;
        self.to_agent.progress = Instant::now();
        self.to_client.progress = Instant::now();
        if self.to_client.window.through() > 0 {
            self.to_client.ack_due = Some(Instant::now())
        }
        self.client.notify.notify_one();
        true
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.client.notify.notify_one();
    }
}

struct Route {
    epoch: u64,
    subject: String,
    ticket: String,
    deadline: Option<Instant>,
    expiry: Option<tokio::task::AbortHandle>,
    agent: Writer,
    pending_pongs: usize,
    streams: HashMap<String, Stream>,
    order: VecDeque<String>,
}

impl Drop for Route {
    fn drop(&mut self) {
        if let Some(task) = &self.expiry {
            task.abort();
        }
    }
}

impl Relay {
    fn register(self: &Arc<Self>, th: String, text: &str) -> Result<Peer, u16> {
        let Ok(Control::Register {
            th: claimed,
            credential,
            resume,
            ..
        }) = decode_control(text)
        else {
            return Err(4002);
        };
        if th != claimed
            || resume
                .as_ref()
                .is_some_and(|r| r.streams.len() > self.config.max_sockets)
        {
            return Err(4002);
        }
        let subject = self.config.auth.authenticate(&credential, &th)?;
        let mut routes = self.routes.lock().unwrap();
        if let Some(old) = routes.get(&th) {
            match old.deadline {
                None => return Err(4000),
                Some(end) if end <= Instant::now() => {
                    routes.remove(&th);
                }
                _ => {}
            }
        }
        if !routes.contains_key(&th) && routes.len() >= self.config.max_agents {
            return Err(4503);
        }
        let resumed = resume.is_some();
        let mut streams = HashMap::new();
        let mut closed = HashSet::new();
        if let Some(resume) = resume {
            let old = routes.get_mut(&th).ok_or(4401u16)?;
            if subject != old.subject
                || !bool::from(old.ticket.as_bytes().ct_eq(resume.ticket.as_bytes()))
            {
                return Err(4401);
            }
            for state in resume.streams {
                if streams.contains_key(&state.id) {
                    continue;
                }
                if let Some(mut stream) = old.streams.remove(&state.id) {
                    if stream.resume(&state) {
                        streams.insert(state.id, stream);
                        continue;
                    }
                }
                closed.insert(state.id);
            }
        }
        // The route owns exactly one ticket. Replacing it consumes the old epoch atomically.
        let epoch = rand::random_range(1..=9_007_199_254_740_991u64);
        let ticket = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
        let capacity = self
            .config
            .max_sockets
            .saturating_mul(2)
            .saturating_add(CONTROL_LIMIT);
        // Resumed streams only need their eventual Close.
        let mut agent = Writer::new(capacity - streams.len());
        agent.queue(control(Control::Registered {
            v: RELAY_PROTOCOL_VERSION,
            epoch,
            window: self.config.window,
            resume_ticket: ticket.clone(),
            resumed,
        }));
        for id in closed {
            agent.close_stream(id);
        }
        let notify = agent.notify.clone();
        let order = streams.keys().cloned().collect();
        routes.insert(
            th.clone(),
            Route {
                epoch,
                subject,
                ticket,
                deadline: None,
                expiry: None,
                agent,
                pending_pongs: 0,
                streams,
                order,
            },
        );
        Ok(Peer {
            relay: self.clone(),
            th,
            role: Role::Agent(epoch),
            notify,
        })
    }

    fn detach(self: &Arc<Self>, th: &str, epoch: u64) {
        let mut routes = self.routes.lock().unwrap();
        let Some(route) = routes.get_mut(th) else {
            return;
        };
        if route.epoch != epoch || route.deadline.is_some() {
            return;
        }
        route.streams.retain(|_, s| s.opened);
        if route.streams.is_empty() || self.config.grace.is_zero() {
            routes.remove(th);
            return;
        }
        let deadline = Instant::now() + self.config.grace;
        route.deadline = Some(deadline);
        route.agent.controls.clear();
        let relay = self.clone();
        let th = th.to_owned();
        let expiry = tokio::spawn(async move {
            sleep_until(deadline).await;
            let mut routes = relay.routes.lock().unwrap();
            if routes
                .get(&th)
                .is_some_and(|r| r.epoch == epoch && r.deadline.is_some())
            {
                routes.remove(&th);
            }
        });
        route.expiry = Some(expiry.abort_handle());
    }
}

impl Route {
    fn remove(&mut self, id: &str) {
        if let Some(stream) = self.streams.remove(id) {
            self.order.retain(|key| key != id);
            if self.deadline.is_none() {
                if stream.open_pending {
                    self.agent.limit += 2;
                } else {
                    self.agent.limit += 1;
                    self.agent.close_stream(id.into());
                }
            }
        }
    }

    fn next_agent(&mut self, wait: &mut Option<Instant>) -> Option<Message> {
        if let Some(message) = self.agent.controls.pop_front() {
            if self.pending_pongs > 0 {
                self.pending_pongs -= 1;
                self.agent.queue(control(Control::Pong));
            }
            return Some(message);
        }
        for _ in 0..self.order.len() {
            let id = self.order.pop_front()?;
            let stream = self.streams.get_mut(&id).unwrap();
            let message = stream
                .to_client
                .ack(&id, self.epoch, wait)
                .or_else(|| stream.to_agent.next());
            self.order.push_back(id);
            if message.is_some() {
                return message;
            }
        }
        None
    }

    fn expire_stalled(&mut self, stall: Duration) {
        let stale: Vec<_> = self
            .streams
            .iter()
            .filter(|(_, s)| {
                (!s.opened && s.to_agent.progress.elapsed() >= stall)
                    || s.to_agent.stalled(stall)
                    || s.to_client.stalled(stall)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale {
            self.remove(&id)
        }
    }
}

enum Role {
    Agent(u64),
    Client(String),
}

struct Peer {
    relay: Arc<Relay>,
    th: String,
    role: Role,
    notify: Arc<Notify>,
}

impl Drop for Peer {
    fn drop(&mut self) {
        match &self.role {
            Role::Agent(epoch) => self.relay.detach(&self.th, *epoch),
            Role::Client(id) => {
                let mut routes = self.relay.routes.lock().unwrap();
                if let Some(route) = routes.get_mut(&self.th) {
                    route.remove(id);
                    if route.deadline.is_some() && route.streams.is_empty() {
                        routes.remove(&self.th);
                    }
                }
            }
        }
    }
}

impl Peer {
    fn open(&self, kid: String) {
        let Role::Client(id) = &self.role else {
            unreachable!()
        };
        let mut routes = self.relay.routes.lock().unwrap();
        if let Some(route) = routes.get_mut(&self.th) {
            if let Some(stream) = route.streams.get_mut(id) {
                stream.open_pending = false;
                route.agent.limit += 1;
                route.agent.queue(control(Control::Open {
                    id: id.clone(),
                    kid,
                }));
            }
        }
    }

    fn route<'a>(&self, routes: &'a mut HashMap<String, Route>) -> Option<&'a mut Route> {
        let route = routes.get_mut(&self.th)?;
        match &self.role {
            Role::Agent(epoch) if route.epoch != *epoch || route.deadline.is_some() => None,
            Role::Client(id) if !route.streams.contains_key(id) => None,
            _ => Some(route),
        }
    }

    fn next(&self, wait: &mut Option<Instant>) -> Option<Message> {
        let mut routes = self.relay.routes.lock().unwrap();
        let Some(route) = self.route(&mut routes) else {
            return Some(close(1012));
        };
        match &self.role {
            Role::Agent(_) => route.next_agent(wait),
            Role::Client(id) => {
                let s = route.streams.get_mut(id).unwrap();
                s.client
                    .controls
                    .pop_front()
                    .or_else(|| s.to_agent.ack(id, s.client_epoch, wait))
                    .or_else(|| s.to_client.next())
            }
        }
    }

    fn receive(&self, message: Message) -> Result<(), ()> {
        let mut routes = self.relay.routes.lock().unwrap();
        let Some(route) = self.route(&mut routes) else {
            // The writer owns the 1012 close, even when more input is already readable.
            return Ok(());
        };
        match message {
            Message::Binary(bytes) => {
                let frame = decode_data(&bytes).map_err(|_| ())?;
                let id = frame.id;
                let offset = frame.offset;
                let len = frame.record.len();
                self.on_stream(route, id, |s, agent| {
                    if !s.opened {
                        return Err(());
                    }
                    let direction = if agent {
                        &mut s.to_client
                    } else {
                        &mut s.to_agent
                    };
                    direction.push(bytes.clone(), offset, len, &self.relay.budget)
                })
            }
            Message::Text(text) => match decode_control(&text).map_err(|_| ())? {
                Control::Opened { id } if matches!(self.role, Role::Agent(_)) => {
                    self.on_stream(route, &id, |s, _| {
                        if s.opened {
                            return Err(());
                        }
                        s.opened = true;
                        s.client.queue(control(Control::Opened { id: id.clone() }));
                        s.client.queue(control(Control::Ack {
                            id: id.clone(),
                            epoch: s.client_epoch,
                            through: 0,
                        }));
                        Ok(())
                    })
                }
                Control::Ack { id, epoch, through } => {
                    let current = route.epoch;
                    self.on_stream(route, &id, |s, agent| {
                        let expected = if agent { current } else { s.client_epoch };
                        if !s.opened || epoch != expected {
                            return Err(());
                        }
                        let direction = if agent {
                            &mut s.to_agent
                        } else {
                            &mut s.to_client
                        };
                        direction.acknowledge(through)
                    })
                }
                Control::Close { id, .. } => self.on_stream(route, &id, |_, _| Err(())),
                Control::Ping => {
                    let writer = match &self.role {
                        Role::Agent(_) if route.agent.controls.len() >= route.agent.limit => {
                            // A heartbeat must not consume the last reserved Close.
                            if route.pending_pongs == CONTROL_LIMIT {
                                return Err(());
                            }
                            route.pending_pongs += 1;
                            return Ok(());
                        }
                        Role::Agent(_) => &mut route.agent,
                        Role::Client(id) => &mut route.streams.get_mut(id).unwrap().client,
                    };
                    writer.queue(control(Control::Pong));
                    Ok(())
                }
                Control::Pong => Ok(()),
                _ => Err(()),
            },
            Message::Ping(_) | Message::Pong(_) => Ok(()),
            Message::Close(_) => Err(()),
        }
    }

    fn on_stream(
        &self,
        route: &mut Route,
        id: &str,
        apply: impl FnOnce(&mut Stream, bool) -> Result<(), ()>,
    ) -> Result<(), ()> {
        if let Role::Client(own) = &self.role {
            if own != id {
                route.remove(own);
                return Ok(());
            }
        }
        let Some(stream) = route.streams.get_mut(id) else {
            return Ok(());
        };
        let agent = matches!(self.role, Role::Agent(_));
        if apply(stream, agent).is_err() {
            route.remove(id)
        } else if agent {
            stream.client.notify.notify_one()
        } else {
            route.agent.notify.notify_one()
        }
        Ok(())
    }

    async fn run(self, socket: WebSocket) {
        let (mut sink, mut source) = socket.split();
        let reader = async {
            while let Some(Ok(message)) = source.next().await {
                if self.receive(message).is_err() {
                    break;
                }
            }
        };
        let writer = async {
            loop {
                let mut wait = None;
                if let Some(message) = self.next(&mut wait) {
                    let closing = matches!(message, Message::Close(_));
                    if !matches!(
                        timeout(self.relay.config.stall, sink.send(message)).await,
                        Ok(Ok(()))
                    ) || closing
                    {
                        break;
                    }
                } else if let Some(due) = wait {
                    tokio::select! {
                        _=self.notify.notified()=>{},
                        _=sleep_until(due)=>{},
                    }
                } else {
                    self.notify.notified().await;
                }
            }
        };
        let sweep = async {
            let mut timer = tokio::time::interval(Duration::from_millis(250));
            loop {
                timer.tick().await;
                let mut routes = self.relay.routes.lock().unwrap();
                let Some(route) = self.route(&mut routes) else {
                    break;
                };
                route.expire_stalled(self.relay.config.stall);
            }
        };
        tokio::select! {
            _=reader=>{},
            _=writer=>{},
            _=sweep, if matches!(self.role,Role::Agent(_))=>{},
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stalled_agent_writer_reserves_both_controls_before_upgrade() {
        use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

        let mut config = Config::new(Auth::new(None, Some("test".into())).unwrap());
        config.max_sockets = 1;
        let relay = Arc::new(Relay {
            config,
            routes: Mutex::default(),
            budget: Arc::new(Semaphore::new(MAX_FRAME)),
        });
        let token = "A".repeat(43);
        let th = token_hash(&token);
        let text = json!({"type":"register","th":th,"v":1,"credential":"test"});
        let agent = relay.register(th, &text.to_string()).unwrap();
        agent.next(&mut None).unwrap();
        // Hold the writer so socket buffering cannot hide the queue boundary.
        for _ in 0..255 {
            agent.receive(control(Control::Ping)).unwrap();
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/c/{token}/session", any(client))
            .with_state(relay);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut request = format!("ws://{addr}/c/{token}/session")
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            RELAY_SUBPROTOCOL.parse().unwrap(),
        );
        let (mut client, _) = connect_async(request.clone()).await.unwrap();
        client.close(None).await.unwrap();
        timeout(Duration::from_secs(3), async {
            while client.next().await.is_some() {}
        })
        .await
        .unwrap();
        let Err(tokio_tungstenite::tungstenite::Error::Http(response)) =
            connect_async(request.clone()).await
        else {
            panic!("one free slot cannot cover Open and Close");
        };
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        // One heartbeat fills the queue, the next waits for the writer.
        agent.receive(control(Control::Ping)).unwrap();
        agent.receive(control(Control::Ping)).unwrap();
        for _ in 0..3 {
            assert_eq!(agent.next(&mut None), Some(control(Control::Pong)));
        }
        let _next = connect_async(request).await.unwrap();
        for _ in 0..252 {
            assert_eq!(agent.next(&mut None), Some(control(Control::Pong)));
        }
        let open = agent.next(&mut None).unwrap();
        let Control::Open { id, .. } = decode_control(open.to_text().unwrap()).unwrap() else {
            panic!("missing Open");
        };
        assert_eq!(
            agent.next(&mut None),
            Some(control(Control::Close {
                id,
                code: 1012,
                reason: "stream closed".into(),
            }))
        );
        assert_eq!(agent.next(&mut None), Some(control(Control::Pong)));
        assert_eq!(agent.next(&mut None), Some(control(Control::Pong)));
    }

    #[tokio::test(start_paused = true)]
    async fn delayed_detach_cannot_delete_new_epoch() {
        let relay = Arc::new(Relay {
            config: Config::new(Auth::new(None, Some("test".into())).unwrap()),
            routes: Mutex::default(),
            budget: Arc::new(Semaphore::new(65536)),
        });
        let th = "a".repeat(64);
        let text = encode_control(&Control::Register {
            th: th.clone(),
            v: 1,
            credential: "test".into(),
            resume: None,
        })
        .unwrap();
        let first = relay.register(th.clone(), &text).unwrap();
        let Role::Agent(epoch) = first.role else {
            unreachable!()
        };
        let mut stream = Stream::new(65536, epoch);
        stream.opened = true;
        relay
            .routes
            .lock()
            .unwrap()
            .get_mut(&th)
            .unwrap()
            .streams
            .insert("a".repeat(32), stream);
        drop(first);
        let second = relay.register(th.clone(), &text).unwrap();
        relay.detach(&th, epoch);
        tokio::time::advance(Duration::from_secs(31)).await;
        tokio::task::yield_now().await;
        assert!(second.route(&mut relay.routes.lock().unwrap()).is_some());
    }
}
