//! Pi shares one JSONL stream across a single active turn and concurrent control commands.
//! Route command replies by ID and answer extension dialogs even outside a prompt.
use crate::{
    AdapterKind,
    config::HitchHomePaths,
    endpoint::{StartupStderr, command_name},
    permission_broker::{PermissionBroker, PiPermissionDecider},
    process_cage::{ManagedChild, ManagedCommandSpec, OsSandboxPolicy, ProcessCageError},
    registry::{ActiveSessionLease, NodeAgentRegistry, RegistryError},
};
use hitchd_protocol::PermissionMode;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use tempfile::NamedTempFile;
use thiserror::Error;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::ChildStdout,
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
};

#[derive(Debug, Error)]
pub enum PiRpcError {
    #[error("Pi startup failed: {0}")]
    Startup(String),
    #[error("expected a Pi adapter")]
    InvalidAdapter,
    #[error(transparent)]
    Registry(#[from] RegistryError),
    #[error(transparent)]
    Process(#[from] ProcessCageError),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("Pi executable unavailable: {0}")]
    Executable(#[from] which::Error),
    #[error("Pi turn already running")]
    Busy,
    #[error("Pi RPC stream closed")]
    Closed,
    #[error("Pi RPC failed: {0}")]
    Rpc(String),
}

#[derive(Debug, Default)]
pub struct PiTurnResult {
    pub messages: Vec<Value>,
}

type Reply = oneshot::Sender<Result<Value, PiRpcError>>;

struct Command {
    method: &'static str,
    params: Value,
    events: Option<mpsc::UnboundedSender<Value>>,
    reply: Reply,
}

struct Turn {
    events: mpsc::UnboundedSender<Value>,
    reply: Option<Reply>,
    result: Option<Value>,
    settled: bool,
    wait_for_settled: bool,
}

pub struct PiRpcTransport {
    child: ManagedChild,
    broker: PermissionBroker,
    commands: mpsc::Sender<Command>,
    driver: JoinHandle<io::Result<()>>,
    startup: StartupStderr,
    // Drop after ManagedChild, including on cancellation.
    mirror: Option<crate::system_pi::Mirror>,
    _lease: ActiveSessionLease,
}

fn install_extension(home: &HitchHomePaths, name: &str, source: &str) -> io::Result<PathBuf> {
    let dir = std::path::absolute(home.extensions_dir())?;
    let path = dir.join(name);
    match fs::read(&path) {
        Ok(bytes) if bytes == source.as_bytes() => return Ok(path),
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => fs::create_dir_all(&dir)?,
        Err(error) => return Err(error),
    }
    let mut file = NamedTempFile::new_in(dir)?;
    file.write_all(source.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(&path).map_err(|e| e.error)?;
    Ok(path)
}

impl PiRpcTransport {
    pub async fn spawn(
        registry: &NodeAgentRegistry,
        adapter: AdapterKind,
        workspace: &Path,
        mode: PermissionMode,
        decider: Arc<dyn PiPermissionDecider>,
    ) -> Result<Self, PiRpcError> {
        Self::spawn_with_options(
            registry,
            adapter,
            workspace,
            mode,
            decider,
            OsSandboxPolicy::Disabled,
            &[],
            None,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn spawn_with_options(
        registry: &NodeAgentRegistry,
        adapter: AdapterKind,
        workspace: &Path,
        mode: PermissionMode,
        decider: Arc<dyn PiPermissionDecider>,
        sandbox: OsSandboxPolicy,
        extra_args: &[String],
        tools: Option<&crate::tool_broker::BotToolBroker>,
        models_only: bool,
    ) -> Result<Self, PiRpcError> {
        use crate::tool_broker::{HITCH_TOOL_BROKER_TOKEN, HITCH_TOOL_BROKER_URL};
        let variant = match adapter {
            AdapterKind::BuiltinPi => "builtin_pi",
            AdapterKind::SystemPi => "system_pi",
            _ => return Err(PiRpcError::InvalidAdapter),
        };
        let lease = registry.acquire_session(&adapter)?;
        let slot = &lease.slot.config;
        let home = &registry.home;
        let hydrated = crate::env_path::hydrated_path();
        let path_env = crate::env_path::effective_path(&hydrated, &slot.extra_env);
        let binary = match slot.binary_path.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(path) => PathBuf::from(path),
            None if adapter == AdapterKind::BuiltinPi => {
                home.root.join("runtimes/pi/node_modules/.bin/pi")
            }
            None => PathBuf::from("pi"),
        };
        let name = command_name(&binary);
        let binary_str = binary.to_string_lossy();
        let program = crate::env_path::resolve_executable(&[binary_str.as_ref()], path_env)
            .ok_or_else(|| {
                PiRpcError::Startup(format!(
                    "{adapter} ({name}): {}",
                    which::Error::CannotFindBinaryPath
                ))
            })?;
        let root = std::path::absolute(workspace)?;
        let guard = install_extension(
            home,
            "hitchd-guard.ts",
            include_str!("../../../runtime-assets/pi-extensions/hitchd-guard.ts"),
        )?;
        let mut spec = ManagedCommandSpec::new(program)
            .args(["--mode", "rpc", "--extension"])
            .arg(guard)
            .env("PATH", path_env)
            .os_sandbox(sandbox)
            .cwd(&root);
        for (key, _) in std::env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("HITCH_TOOL_BROKER_")
            {
                spec = spec.env_remove(key);
            }
        }
        if adapter == AdapterKind::BuiltinPi
            && mode != PermissionMode::ReadOnly
            && let Some(tools) = tools
        {
            let extension = install_extension(
                home,
                "hitchd-agent-tools.ts",
                include_str!("../../../runtime-assets/pi-extensions/hitchd-agent-tools.ts"),
            )?;
            spec = spec
                .arg("--extension")
                .arg(extension)
                .env(HITCH_TOOL_BROKER_URL, tools.url())
                .env(HITCH_TOOL_BROKER_TOKEN, tools.token());
        }
        for (key, value) in &slot.extra_env {
            if crate::env_path::is_path_env_key(key) {
                continue;
            }
            // Windows environment names are case-insensitive.
            let name = key.to_ascii_uppercase();
            let reserved = name.starts_with("HITCH_")
                || name == "PI_CODING_AGENT_DIR"
                || (adapter == AdapterKind::SystemPi
                    && matches!(
                        name.as_str(),
                        "PI_CODING_AGENT_SESSION_DIR" | "PI_PACKAGE_DIR"
                    ));
            if !reserved {
                spec = spec.env(key, value);
            }
        }
        let mut mirror = None;
        if let Some(dir) = &lease.slot.isolated_agent_dir {
            fs::create_dir_all(dir)?;
            if models_only {
                spec = spec
                    .arg("--no-session")
                    .env("PI_CODING_AGENT_SESSION_DIR", &root);
            }
            spec = spec
                .env("PI_CODING_AGENT_DIR", std::path::absolute(dir)?)
                .args(&slot.args)
                .args(extra_args);
        } else {
            let session = crate::system_pi::mirror(home, &mut spec, models_only)?;
            spec = spec
                .arg("--no-session")
                .env("PI_CODING_AGENT_DIR", session.dir.path())
                .env(
                    "PI_CODING_AGENT_SESSION_DIR",
                    session.dir.path().join("sessions"),
                );
            mirror = Some(session);
        }
        let mode_env = match mode {
            PermissionMode::ReadOnly => "read_only",
            PermissionMode::Auto => "auto_in_worktree",
            PermissionMode::Ask => "supervised_ask",
        };
        let prefixes = registry
            .config()
            .budget_and_safety
            .auto_allow_command_prefixes
            .clone();
        let broker = PermissionBroker::start_session(prefixes, decider, mode, root.clone()).await?;
        spec.env_remove.extend_from_slice(&registry.env_remove);
        let mut child = ManagedChild::spawn(
            spec.env("HITCH_WORKSPACE_ROOT", root)
                .env("HITCH_PERM_MODE", mode_env)
                .env("HITCH_PI_VARIANT", variant)
                .env("HITCH_BROKER_HTTP_URL", broker.url())
                .env("HITCH_BROKER_TOKEN", broker.token()),
        )
        .map_err(|e| PiRpcError::Startup(format!("{name}: {e}")))?;
        let (startup, tail) = StartupStderr::new(name);
        let mut stdin = child.take_stdin().unwrap();
        let stdout = child.take_stdout().unwrap();
        let mut stderr = child.take_stderr().unwrap();
        let (commands, rx) = mpsc::channel(16);
        let active = broker.active.clone();
        let driver = tokio::spawn(async move {
            let (out, mut frames) = mpsc::unbounded_channel::<Vec<u8>>();
            let write = async {
                while let Some(frame) = frames.recv().await {
                    stdin.write_all(&frame).await?;
                }
                Ok(())
            };
            let drain = async move {
                let mut buf = [0; 8192];
                loop {
                    let n = stderr.read(&mut buf).await?;
                    if n == 0 {
                        return Ok::<_, io::Error>(());
                    }
                    StartupStderr::push(&tail, &buf[..n]);
                }
            };
            let rpc = async {
                let result = tokio::try_join!(dispatch(stdout, rx, out, &active), write);
                active.send_replace(false);
                result
            };
            let (result, drained) = tokio::join!(rpc, drain);
            result?;
            drained?;
            Ok(())
        });
        Ok(Self {
            child,
            broker,
            commands,
            driver,
            startup,
            mirror,
            _lease: lease,
        })
    }

    async fn request(
        &self,
        method: &'static str,
        params: Value,
        events: Option<mpsc::UnboundedSender<Value>>,
    ) -> Result<Value, PiRpcError> {
        let (reply, rx) = oneshot::channel();
        self.commands
            .send(Command {
                method,
                params,
                events,
                reply,
            })
            .await
            .map_err(|_| PiRpcError::Closed)?;
        rx.await.map_err(|_| PiRpcError::Closed)?
    }

    pub(crate) async fn available_models(&self) -> Result<Value, PiRpcError> {
        self.request("get_available_models", json!({}), None).await
    }

    pub(crate) async fn state(&self) -> Result<Value, PiRpcError> {
        match self.request("get_state", json!({}), None).await {
            Err(PiRpcError::Closed) => Err(PiRpcError::Startup(
                self.startup.describe(PiRpcError::Closed).await,
            )),
            result => result,
        }
    }

    pub async fn prompt(
        &self,
        text: &str,
        event_tx: mpsc::UnboundedSender<Value>,
    ) -> Result<PiTurnResult, PiRpcError> {
        let result = self
            .request("prompt", json!({"message":text}), Some(event_tx))
            .await?;
        match result {
            Value::Array(messages) => Ok(PiTurnResult { messages }),
            data if data["disposition"] == "handled" => Ok(PiTurnResult::default()),
            _ => Err(PiRpcError::Rpc("missing agent_end messages".into())),
        }
    }

    pub async fn steer(&self, text: &str) -> Result<(), PiRpcError> {
        self.request("steer", json!({"message":text}), None).await?;
        Ok(())
    }

    pub async fn set_model(&self, provider: &str, model_id: &str) -> Result<(), PiRpcError> {
        self.request(
            "set_model",
            json!({"provider":provider,"modelId":model_id}),
            None,
        )
        .await?;
        Ok(())
    }

    pub async fn set_thinking_level(&self, level: &str) -> Result<(), PiRpcError> {
        self.request("set_thinking_level", json!({"level":level}), None)
            .await?;
        Ok(())
    }

    pub(crate) fn approval_gate(&self) -> watch::Sender<bool> {
        self.broker.active.clone()
    }

    pub async fn abort(&self) -> Result<(), PiRpcError> {
        self.broker.active.send_replace(false);
        self.request("abort", json!({}), None).await?;
        Ok(())
    }

    pub async fn shutdown(mut self) -> Result<(), PiRpcError> {
        self.broker.active.send_replace(false);
        self.driver.abort();
        let (broker, process) = tokio::join!(self.broker.shutdown(), self.child.terminate());
        process?;
        if let Some(mirror) = self.mirror.take() {
            mirror.dir.close()?;
        }
        broker?;
        match (&mut self.driver).await {
            Ok(result) => result?,
            Err(error) if error.is_cancelled() => {}
            Err(error) => return Err(io::Error::other(error).into()),
        }
        Ok(())
    }
}

impl Drop for PiRpcTransport {
    fn drop(&mut self) {
        self.broker.active.send_replace(false);
        self.driver.abort();
        // ManagedChild owns the kill-on-drop job handle / Unix process group.
    }
}

fn send_frame(out: &mpsc::UnboundedSender<Vec<u8>>, message: &Value) -> io::Result<()> {
    let mut frame = serde_json::to_vec(message)?;
    frame.push(b'\n');
    out.send(frame)
        .map_err(|_| io::ErrorKind::BrokenPipe.into())
}

async fn dispatch(
    stdout: ChildStdout,
    mut commands: mpsc::Receiver<Command>,
    out: mpsc::UnboundedSender<Vec<u8>>,
    approvals: &watch::Sender<bool>,
) -> io::Result<()> {
    let mut lines = BufReader::new(stdout).lines();
    let mut pending = HashMap::<String, (&str, Reply)>::new();
    let mut turn: Option<Turn> = None;
    let mut sequence = 0u64;
    loop {
        let line = tokio::select! {
            command = commands.recv() => {
                let Some(Command { method, mut params, events, reply }) = command else {
                    return Ok(());
                };
                sequence += 1;
                let id = sequence.to_string();
                if let Some(events) = events {
                    if turn.is_some() {
                        let _ = reply.send(Err(PiRpcError::Busy));
                        continue;
                    }
                    turn = Some(Turn {
                        events,
                        reply: None,
                        result: None,
                        settled: false,
                        wait_for_settled: false,
                    });
                    approvals.send_replace(true);
                } else if method == "abort" {
                    approvals.send_replace(false);
                }
                params["type"] = method.into();
                params["id"] = id.clone().into();
                pending.insert(id, (method, reply));
                send_frame(&out, &params)?;
                continue;
            }
            line = lines.next_line() => line?.ok_or(io::ErrorKind::UnexpectedEof)?,
        };
        let mut event: Value = serde_json::from_str(&line)?;
        if event["type"] == "extension_ui_request" {
            if !event["id"].is_null()
                && matches!(
                    event["method"].as_str(),
                    Some("confirm" | "select" | "input" | "editor")
                )
            {
                send_frame(
                    &out,
                    &json!({
                        "type": "extension_ui_response", "id": event["id"], "cancelled": true
                    }),
                )?;
            }
            continue;
        }
        if event["type"] == "response" {
            let id = event["id"].as_str().ok_or(io::ErrorKind::InvalidData)?;
            let (method, reply) = pending.remove(id).ok_or(io::ErrorKind::InvalidData)?;
            let success = event["command"] == method && event["success"] == true;
            let disposition = event["data"]["disposition"].as_str();
            if method == "prompt" && success && disposition != Some("handled") {
                // Newer Pi versions may retry after agent_end and report agent_settled.
                let active = turn.as_mut().unwrap();
                active.reply = Some(reply);
                active.wait_for_settled = disposition.is_some();
            } else {
                if method == "prompt" {
                    turn = None;
                    approvals.send_replace(false);
                }
                let result = if success {
                    Ok(event["data"].take())
                } else {
                    Err(PiRpcError::Rpc(
                        event["error"]
                            .as_str()
                            .unwrap_or("invalid command response")
                            .into(),
                    ))
                };
                let _ = reply.send(result);
            }
        } else if let Some(active) = &mut turn {
            if event["type"] == "agent_end" {
                let messages = event["messages"]
                    .as_array()
                    .ok_or(io::ErrorKind::InvalidData)?;
                active.result = Some(Value::Array(messages.clone()));
            } else if event["type"] == "agent_settled" {
                active.settled = true;
            }
            let _ = active.events.send(event);
        }
        // A fast turn can finish before the command response reaches stdout.
        if turn.as_ref().is_some_and(|active| {
            active.reply.is_some()
                && active.result.is_some()
                && (!active.wait_for_settled || active.settled)
        }) {
            let finished = turn.take().unwrap();
            approvals.send_replace(false);
            let _ = finished.reply.unwrap().send(Ok(finished.result.unwrap()));
        }
    }
}
