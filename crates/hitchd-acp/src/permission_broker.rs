//! A per-session loopback server. The listener owns every connection and pending decision.
use async_trait::async_trait;
use futures::{StreamExt, stream::FuturesUnordered};
use hitchd_protocol::PermissionMode;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Incoming},
    header::{AUTHORIZATION, CONTENT_TYPE},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{convert::Infallible, io, path::PathBuf, sync::Arc};
use tokio::{net::TcpListener, sync::watch, task::JoinHandle};
use uuid::Uuid;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiPermissionRequest {
    pub pi_variant: String,
    pub tool_name: String,
    pub input: Value,
    pub workspace_root: PathBuf,
}

#[derive(Debug, Serialize)]
pub struct PiPermissionDecision {
    pub approved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[async_trait]
pub trait PiPermissionDecider: Send + Sync {
    async fn decide(&self, request: PiPermissionRequest) -> PiPermissionDecision;
}

pub struct PermissionBroker {
    pub(crate) active: watch::Sender<bool>,
    url: String,
    token: String,
    listener: Option<JoinHandle<io::Result<()>>>,
}

impl PermissionBroker {
    pub async fn start(
        prefixes: Vec<String>,
        decider: Arc<dyn PiPermissionDecider>,
    ) -> io::Result<Self> {
        Self::start_session(prefixes, decider, PermissionMode::Ask, PathBuf::new()).await
    }

    pub(crate) async fn start_session(
        prefixes: Vec<String>,
        decider: Arc<dyn PiPermissionDecider>,
        mode: PermissionMode,
        root: PathBuf,
    ) -> io::Result<Self> {
        let socket = TcpListener::bind(("127.0.0.1", 0)).await?;
        let url = format!("http://{}", socket.local_addr()?);
        let token = Uuid::new_v4().to_string();
        let bearer = format!("Bearer {token}");
        let (active, turn) = watch::channel(false);
        let listener = tokio::spawn(async move {
            let mut connections = FuturesUnordered::new();
            loop {
                tokio::select! {
                    accepted = socket.accept() => {
                        let (stream, _) = accepted?;
                        let service = service_fn(|request| async {
                            let reply = handle(request, &bearer, &prefixes, mode, &root, decider.as_ref(), turn.clone()).await;
                            Ok::<_, Infallible>(reply)
                        });
                        connections.push(http1::Builder::new().serve_connection(TokioIo::new(stream), service));
                    }
                    Some(result) = connections.next(), if !connections.is_empty() => {
                        if let Err(error) = result {
                            eprintln!("Pi permission connection failed: {error}");
                        }
                    }
                }
            }
        });
        Ok(Self {
            active,
            url,
            token,
            listener: Some(listener),
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub async fn shutdown(&mut self) -> io::Result<()> {
        let Some(listener) = self.listener.take() else {
            return Ok(());
        };
        listener.abort();
        match listener.await {
            Ok(result) => result,
            Err(error) if error.is_cancelled() => Ok(()),
            Err(error) => Err(io::Error::other(error)),
        }
    }
}

impl Drop for PermissionBroker {
    fn drop(&mut self) {
        if let Some(listener) = &self.listener {
            listener.abort();
        }
    }
}

async fn handle(
    request: Request<Incoming>,
    bearer: &str,
    prefixes: &[String],
    mode: PermissionMode,
    root: &std::path::Path,
    decider: &dyn PiPermissionDecider,
    mut turn: watch::Receiver<bool>,
) -> Response<Full<Bytes>> {
    // A slow HTTP body or a pending approval must never carry over to the next turn.
    let active = *turn.borrow_and_update();
    let error = |status| {
        Response::builder()
            .status(status)
            .body(Full::default())
            .unwrap()
    };
    let mut auth = request.headers().get_all(AUTHORIZATION).iter();
    if auth.next().map(|value| value.as_bytes()) != Some(bearer.as_bytes()) || auth.next().is_some()
    {
        return error(StatusCode::UNAUTHORIZED);
    }
    if request.method() != Method::POST || request.uri().path() != "/internal/pi-permission-request"
    {
        return error(StatusCode::NOT_FOUND);
    }
    let Ok(body) = Limited::new(request.into_body(), 2 * 1024 * 1024)
        .collect()
        .await
    else {
        return error(StatusCode::PAYLOAD_TOO_LARGE);
    };
    let Ok(request) = serde_json::from_slice::<PiPermissionRequest>(&body.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST);
    };
    let denied = PiPermissionDecision {
        approved: false,
        reason: Some("No active turn".into()),
    };
    let auto = active
        && request.tool_name == "bash"
        && match mode {
            PermissionMode::Auto => {
                request.workspace_root == root
                    && request.input["command"].as_str().is_some_and(|command| {
                        // A longer command name must not impersonate a configured prefix.
                        !prefixes
                            .iter()
                            .map(|p| p.trim())
                            .filter(|p| !p.is_empty())
                            .any(|prefix| {
                                command.strip_prefix(prefix).is_some_and(|rest| {
                                    !rest.is_empty() && !rest.starts_with(char::is_whitespace)
                                })
                            })
                    })
                    && crate::quirks::safe_execution(&request.input, root).is_some()
            }
            PermissionMode::Ask => request.input["command"]
                .as_str()
                .is_some_and(|command| allowed(command, prefixes)),
            PermissionMode::ReadOnly => false,
        };
    let decision = if !active || turn.has_changed().unwrap_or(true) {
        denied
    } else if auto {
        PiPermissionDecision {
            approved: true,
            reason: None,
        }
    } else {
        tokio::select! {
            biased;
            decision = decider.decide(request) => {
                if decision.approved && turn.has_changed().unwrap_or(true) {
                    denied
                } else {
                    decision
                }
            },
            _ = turn.changed() => denied,
        }
    };
    Response::builder()
        .header(CONTENT_TYPE, "application/json")
        .body(Full::new(serde_json::to_vec(&decision).unwrap().into()))
        .unwrap()
}

fn allowed(command: &str, prefixes: &[String]) -> bool {
    simple_arguments(command)
        && prefixes.iter().any(|prefix| {
            let prefix = prefix.trim();
            !prefix.is_empty()
                && command
                    .strip_prefix(prefix)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with(' '))
        })
}

fn simple_arguments(command: &str) -> bool {
    // Opt in to simple flags only. Git accepts abbreviated long options and bundled shorts.
    command.split(' ').all(|arg| {
        if arg.starts_with('-') {
            return matches!(
                arg,
                "-p" | "-r"
                    | "--stat"
                    | "--cached"
                    | "--staged"
                    | "--name-only"
                    | "--short"
                    | "--quiet"
            );
        }
        !arg.starts_with('/')
            && !arg.contains("..")
            && arg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
    })
}
