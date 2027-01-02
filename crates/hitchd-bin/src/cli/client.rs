use super::*;
use futures::{SinkExt, StreamExt};
use hitchd_bin::{gateway::Runtime, watchdog::HttpHealthProbe};
use hitchd_protocol::JsonRpcResponse;
use std::net::SocketAddr;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

pub struct Local {
    pub addr: SocketAddr,
    pub config: NodeLocalConfig,
    runtime: Option<Runtime>,
    pub runtime_problem: Option<&'static str>,
}

impl Local {
    pub fn discover(home: &HitchHomePaths, listen: Option<&str>) -> Result<Self> {
        let config = NodeLocalConfig::load_readonly_or_default(home)
            .map_err(|_| Error::new("CONFIG", "Invalid node.local.toml"))?;
        let mut runtime_problem = None;
        let runtime = if crate::restricted() {
            None
        } else {
            match Runtime::read(home) {
                Ok(info)
                    if info.node_id == config.node_id
                        && info.listen_addr.ip().is_loopback()
                        && info.listen_addr.port() != 0 =>
                {
                    Some(info)
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                _ => {
                    runtime_problem = Some("AUTH_FAILED");
                    None
                }
            }
        };
        let addr: SocketAddr = match (listen, &runtime) {
            (None, Some(info)) => info.listen_addr,
            _ => listen
                .unwrap_or(&config.listen_addr)
                .parse()
                .map_err(|_| usage("Invalid listen address"))?,
        };
        if !addr.ip().is_loopback() || addr.port() == 0 {
            return Err(usage("Expected a loopback address with a nonzero port"));
        }
        Ok(Self {
            addr,
            config,
            runtime,
            runtime_problem,
        })
    }

    fn runtime_identity(&self) -> Option<(u32, u64)> {
        self.runtime
            .as_ref()
            .map(|r| (r.pid, r.started_at_ms as u64))
    }

    pub async fn health(&self) -> Result<Value> {
        let health = HttpHealthProbe::new(self.addr)
            .inspect()
            .await
            .map_err(|cause| {
                if cause.starts_with("connect ") {
                    Error::new("DAEMON_OFFLINE", "Daemon is not running")
                } else if cause.contains("timed out") {
                    Error::timeout()
                } else {
                    Error::new("WRONG_SERVICE", "Port occupied by an incompatible service")
                }
            })?;
        if health["node_id"] != self.config.node_id {
            return Err(Error::new(
                "WRONG_SERVICE",
                "Daemon belongs to a different node",
            ));
        }
        Ok(health)
    }

    fn matches_process(&self, health: &Value) -> bool {
        self.runtime.as_ref().is_some_and(|info| {
            health["pid"] == info.pid && health["started_at_ms"] == info.started_at_ms
        })
    }

    pub async fn connect(&self, health: &Value, request_id: Option<&str>) -> Result<Client> {
        let info = self.runtime.as_ref().ok_or_else(Error::auth)?;
        if crate::restricted()
            || info.listen_addr != self.addr
            || !self.matches_process(health)
            || std::env::var_os("HITCH_CLI_TOKEN").is_some_and(|t| t != info.cli_token.as_str())
        {
            return Err(Error::auth());
        }
        let mut req = format!("ws://{}/ws", self.addr)
            .into_client_request()
            .map_err(|_| Error::auth())?;
        let mut auth = format!("Bearer {}", info.cli_token)
            .parse::<axum::http::HeaderValue>()
            .map_err(|_| Error::auth())?;
        auth.set_sensitive(true);
        req.headers_mut().insert("authorization", auth);
        let (ws, _) = connect_async(req).await.map_err(|e| match e {
            tokio_tungstenite::tungstenite::Error::Http(r)
                if matches!(r.status().as_u16(), 401 | 403) =>
            {
                Error::auth()
            }
            _ => closed(),
        })?;
        Ok(Client {
            ws,
            node: self.config.node_id.clone(),
            runtime_identity: self.runtime_identity(),
            room_dirty: false,
            ticket_dirty: false,
            request_id: request_id.map(str::to_owned),
        })
    }
}

pub struct Client {
    ws: WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
    pub node: String,
    runtime_identity: Option<(u32, u64)>,
    request_id: Option<String>,
    pub room_dirty: bool,
    pub ticket_dirty: bool,
}

fn closed() -> Error {
    Error::new("CONNECTION_CLOSED", "Daemon connection closed")
}

impl Client {
    pub(super) async fn reconnect_watch(
        &mut self,
        home: &HitchHomePaths,
        listen: Option<&str>,
    ) -> Result<()> {
        let discovered = listen.is_none() && self.runtime_identity.is_some();
        let mut delay = Duration::from_millis(250);
        loop {
            tokio::time::sleep(delay).await;
            delay = (delay * 2).min(Duration::from_secs(3));
            let local = Local::discover(home, listen)?;
            if local.config.node_id != self.node {
                return Err(Error::auth());
            }
            let identity = local.runtime_identity();
            // A fixed port can be live before the replacement publishes its credentials.
            if discovered && identity.is_none() && local.runtime_problem.is_none() {
                continue;
            }
            let health = match local.health().await {
                Err(e)
                    if discovered
                        && identity == self.runtime_identity
                        && e.code == "WRONG_SERVICE" =>
                {
                    continue;
                }
                Err(e) if e.retryable => continue,
                result => result?,
            };
            if local.runtime_problem.is_none() && !local.matches_process(&health) {
                continue;
            }
            match local.connect(&health, None).await {
                Ok(next) => {
                    *self = next;
                    return Ok(());
                }
                Err(e) if e.retryable => continue,
                Err(e) => return Err(e),
            }
        }
    }

    pub async fn next(&mut self) -> Result<Value> {
        while let Some(frame) = self.ws.next().await {
            match frame.map_err(|_| closed())? {
                Message::Text(text) => return serde_json::from_str(&text).map_err(|_| closed()),
                Message::Ping(_) => self.ws.flush().await.map_err(|_| closed())?,
                Message::Close(_) => break,
                _ => {}
            }
        }
        Err(closed())
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        self.request(method, params, None).await
    }
    pub async fn write(&mut self, method: &str, params: Value) -> Result<Value> {
        self.request(method, params, self.request_id.clone()).await
    }
    async fn request(&mut self, method: &str, params: Value, key: Option<String>) -> Result<Value> {
        let id = key
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let mut body = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        if let Some(key) = &key {
            body["request_id"] = json!(key);
        }
        self.ws
            .send(Message::text(body.to_string()))
            .await
            .map_err(|_| closed())?;
        loop {
            let reply = self.next().await?;
            if reply["id"] != id {
                if matches!(
                    reply["method"].as_str(),
                    Some("event.ticket_updated" | "event.ticket_resync")
                ) {
                    self.ticket_dirty = true;
                }
                if reply["method"]
                    .as_str()
                    .is_some_and(|m| m.starts_with("event.group_"))
                {
                    self.room_dirty = true;
                }
                continue;
            }
            return match serde_json::from_value(reply).map_err(|_| closed())? {
                JsonRpcResponse::Success(reply) => Ok(reply.result),
                JsonRpcResponse::Failure(reply) => {
                    let err = reply.error;
                    let rejected_run = method == "bot.routine_run"
                        && err.data.as_ref().is_some_and(|d| d["recorded"] == true);
                    let mut error = match err.code {
                        408 => Error::timeout(),
                        403 => Error::new("FORBIDDEN", err.message),
                        429 | 502 | 503 | -32001 => Error::new("UNAVAILABLE", err.message),
                        404 if err.message.contains("offline") => Error::offline(),
                        -32602 => usage(err.message),
                        _ => Error::new(
                            "RPC_ERROR",
                            format!("{method} ({}): {}", err.code, err.message),
                        ),
                    };
                    // A settled write replays this failure for the same ID. Transport failures
                    // before a reply can still be retried without changing the ID.
                    if key.is_some() || rejected_run {
                        error.retryable = false;
                    }
                    Err(error)
                }
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cli_thread_show_stops_at_snapshot_sequence_despite_gaps() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let responder = tokio::spawn(async move {
            let mut ws = tokio_tungstenite::accept_async(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            for (method, result) in [
                ("thread.list", json!([{"thread_id":"empty","last_seq":0}])),
                ("thread.list", json!([{"thread_id":"sparse","last_seq":6}])),
                ("thread.subscribe", json!([{"seq":2},{"seq":6}])),
            ] {
                let frame = ws.next().await.unwrap().unwrap();
                let req: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                assert_eq!(req["method"], method);
                ws.send(Message::text(
                    json!({"jsonrpc":"2.0","id":req["id"],"result":result}).to_string(),
                ))
                .await
                .unwrap();
            }
        });
        let (ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let mut client = Client {
            ws,
            node: "local".into(),
            runtime_identity: None,
            room_dirty: false,
            ticket_dirty: false,
            request_id: None,
        };
        for (id, expected) in [
            ("empty", json!([])),
            ("sparse", json!([{"seq":2},{"seq":6}])),
        ] {
            let args = Args::parse(vec!["thread".into(), "show".into(), id.into()]).unwrap();
            assert_eq!(
                threads::run(&mut client, &args).await.unwrap().unwrap(),
                expected
            );
        }
        responder.await.unwrap();
    }
}
