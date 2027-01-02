//! One listener per endpoint. Its handler owns the host's immutable caller
//! scope and loaded packs. Dropping the endpoint cancels even pending HTTP connections.
use async_trait::async_trait;
use futures::{StreamExt, stream::FuturesUnordered};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Incoming},
    header::{AUTHORIZATION, CONTENT_TYPE},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    convert::Infallible,
    io,
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{net::TcpListener, task::JoinHandle, time::timeout};
use uuid::Uuid;

pub const HITCH_TOOL_BROKER_URL: &str = "HITCH_TOOL_BROKER_URL";
pub const HITCH_TOOL_BROKER_TOKEN: &str = "HITCH_TOOL_BROKER_TOKEN";
pub const MAX_TOOL_BYTES: usize = 128 * 1024;

static TOOLS: LazyLock<Value> = LazyLock::new(|| {
    let string = json!({"type":"string"});
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({
            "name": name,
            "description": description,
            "inputSchema": {
                "type": "object", "properties": properties,
                "required": required, "additionalProperties": false
            }
        })
    };
    let pack = json!({"type":"string","enum":["board","bot_factory","takeover","group_admin","skills","room_goal","bot_consult","ticket"]});
    json!({"tools":[
        tool("mind_read","Read your own mind.",json!({
            "target":{"type":"string","enum":["soul","memory","memory_search","topic","mistakes"]},
            "topic":string,"query":string,"max_bytes":{"type":"integer","minimum":1,"maximum":32768}
        }),&["target"]),
        tool("mind_write","Remember a fact, forget by pattern_or_id with reason, record a mistake (mistake_id, symptom, root_cause, rule, optional detail), write a topic or update soul.",json!({
            "op":{"type":"string","enum":["remember","write_topic","update_soul","forget","record_mistake"]},
            "fact":string,"topic":string,"content":string,"pattern_or_id":string,"reason":string,
            "mistake_id":string,"symptom":string,"root_cause":string,"rule":string,"detail":string
        }),&["op"]),
        tool("msg_send","Send text to user_dm.",json!({
            "targets":{"type":"array","items":{"type":"object","properties":{"channel":string,"id":string},"required":["channel"]}},
            "text":string
        }),&["targets","text"]),
        tool("worker_dispatch","Query the catalog, inspect a run, or spawn with binding_id and prompt.",json!({
            "op":string,"run_id":string,"binding_id":string,"prompt":string
        }),&["op"]),
        tool("needs_you","Request a human decision.",json!({"kind":string,"title":string}),&["kind","title"]),
        tool("capability_load","Load action contracts before hitch_action.",json!({"pack":pack}),&["pack"]),
        tool("hitch_action","Run a loaded action.",json!({"pack":pack,"action":string,"payload":{"type":"object"}}),&["pack","action","payload"])
    ]})
});

/// The gateway implements this boundary and redacts the result with its SecretRedactor.
#[async_trait]
pub trait BotToolHandler: Send + Sync {
    fn tools(&self) -> Value {
        TOOLS.clone()
    }
    async fn call(&self, name: &str, arguments: Value) -> Value;
}

pub struct BotToolBroker {
    url: String,
    token: String,
    listener: JoinHandle<()>,
}

impl BotToolBroker {
    pub async fn start(depth: u8, handler: Arc<dyn BotToolHandler>) -> io::Result<Self> {
        if depth != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "root BotHome required",
            ));
        }
        Self::listen(handler).await
    }

    pub async fn reports(handler: Arc<dyn BotToolHandler>) -> io::Result<Self> {
        let tools = handler.tools();
        let names = tools["tools"]
            .as_array()
            .ok_or(io::ErrorKind::InvalidInput)?;
        if !names
            .iter()
            .all(|t| matches!(t["name"].as_str(), Some("worker_ask" | "worker_done")))
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Self::listen(handler).await
    }

    async fn listen(handler: Arc<dyn BotToolHandler>) -> io::Result<Self> {
        let socket = TcpListener::bind(("127.0.0.1", 0)).await?;
        let url = format!("http://{}", socket.local_addr()?);
        // Only the first six UUID bytes precede both fixed fields. Use a redactor-recognized prefix.
        let mut random = [0u8; 32];
        for chunk in random.chunks_mut(6) {
            chunk.copy_from_slice(&Uuid::new_v4().as_bytes()[..chunk.len()]);
        }
        let token = format!(
            "sk-{}{}",
            Uuid::from_slice(&random[..16]).unwrap().simple(),
            Uuid::from_slice(&random[16..]).unwrap().simple()
        );
        let bearer = format!("Bearer {token}");
        let listener = tokio::spawn(async move {
            let mut connections = FuturesUnordered::new();
            loop {
                tokio::select! {
                    accepted = socket.accept(), if connections.len() < 32 => {
                        let (stream, _) = match accepted {
                            Ok(pair) => pair,
                            Err(err) => {
                                eprintln!("bot tool listener failed: {err}");
                                return;
                            }
                        };
                        let service = service_fn(|req| async {
                            Ok::<_, Infallible>(handle(req, bearer.as_bytes(), handler.as_ref()).await)
                        });
                        connections.push(http1::Builder::new()
                            .keep_alive(false)
                            .timer(hyper_util::rt::TokioTimer::new())
                            .header_read_timeout(Duration::from_secs(10))
                            .serve_connection(TokioIo::new(stream), service));
                    }
                    Some(result) = connections.next(), if !connections.is_empty() => {
                        if let Err(err) = result {
                            eprintln!("bot tool connection failed: {err}");
                        }
                    }
                }
            }
        });
        Ok(Self {
            url,
            token,
            listener,
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }
    pub fn token(&self) -> &str {
        &self.token
    }
}

impl Drop for BotToolBroker {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

fn matches_bearer(input: &[u8], expected: &[u8]) -> bool {
    if input.len() != expected.len() {
        return false;
    }
    let mut difference = 0u8;
    for (a, b) in input.iter().zip(expected) {
        difference |= std::hint::black_box(a ^ b);
    }
    difference == 0
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    name: String,
    arguments: Value,
}

async fn handle(
    req: Request<Incoming>,
    bearer: &[u8],
    handler: &dyn BotToolHandler,
) -> Response<Full<Bytes>> {
    let error = |status| {
        Response::builder()
            .status(status)
            .body(Full::default())
            .unwrap()
    };
    let mut auth = req.headers().get_all(AUTHORIZATION).iter();
    if !auth
        .next()
        .is_some_and(|h| matches_bearer(h.as_bytes(), bearer))
        || auth.next().is_some()
    {
        return error(StatusCode::UNAUTHORIZED);
    }
    let result = match (req.method(), req.uri().path()) {
        (&Method::GET, "/internal/bot-tools") => handler.tools(),
        (&Method::POST, "/internal/bot-tool") => {
            let Ok(body) = timeout(
                Duration::from_secs(10),
                Limited::new(req.into_body(), MAX_TOOL_BYTES).collect(),
            )
            .await
            else {
                return error(StatusCode::REQUEST_TIMEOUT);
            };
            let Ok(body) = body else {
                return error(StatusCode::PAYLOAD_TOO_LARGE);
            };
            let Ok(call) = serde_json::from_slice::<Call>(&body.to_bytes()) else {
                return error(StatusCode::BAD_REQUEST);
            };
            if !call.arguments.is_object() {
                return error(StatusCode::BAD_REQUEST);
            }
            handler.call(&call.name, call.arguments).await
        }
        _ => return error(StatusCode::NOT_FOUND),
    };
    let bytes = serde_json::to_vec(&result).unwrap();
    if bytes.len() > MAX_TOOL_BYTES {
        return error(StatusCode::PAYLOAD_TOO_LARGE);
    }
    Response::builder()
        .header(CONTENT_TYPE, "application/json")
        .body(Full::new(bytes.into()))
        .unwrap()
}
