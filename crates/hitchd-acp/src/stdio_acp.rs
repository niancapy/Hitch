//! One outstanding request per stdio session. Reverse requests share the same wire,
//! so route by method before comparing response IDs.
//! Live sessions select an advertised permission config (or legacy mode) before
//! the model. Discovery uses only model selectors on a disposable session.
use crate::endpoint::*;
use crate::process_cage::ManagedChild;
use crate::quirks::AdapterQuirkHandler;
use crate::registry::{ActiveSessionLease, NodeAgentRegistry};
use async_trait::async_trait;
use hitchd_protocol::{AdapterKind, JsonRpcId, JsonRpcResponse};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use uuid::Uuid;

type Events = mpsc::UnboundedSender<AcpTurnEvent>;

const MAX_SYNC_STDERR_DRAIN_BYTES: usize = 4 * 1024 * 1024;

enum StderrCommand {
    /// Drain any already-readable stale stderr bytes while detached, then
    /// attach the new turn observer and acknowledge.
    Attach {
        events: Option<mpsc::WeakUnboundedSender<AcpTurnEvent>>,
        ack: oneshot::Sender<()>,
    },
    /// Drain all currently-readable stderr bytes into the active turn observer,
    /// then detach and acknowledge.
    FlushAndDetach { ack: oneshot::Sender<()> },
}

struct StderrLineBuffer {
    pending: Vec<u8>,
}

impl StderrLineBuffer {
    fn new() -> Self {
        Self {
            pending: Vec::new(),
        }
    }

    fn push_bytes(
        &mut self,
        chunk: &[u8],
        observer: &Option<mpsc::WeakUnboundedSender<AcpTurnEvent>>,
    ) {
        if observer.is_none() {
            self.pending.clear();
            return;
        }
        let mut slice = chunk;
        while let Some(pos) = slice.iter().position(|&b| b == b'\n') {
            self.pending.extend_from_slice(&slice[..pos]);
            self.emit_pending(observer);
            slice = &slice[pos + 1..];
        }
        if !slice.is_empty() {
            self.pending.extend_from_slice(slice);
        }
    }

    fn finish_eof(&mut self, observer: &Option<mpsc::WeakUnboundedSender<AcpTurnEvent>>) {
        if !self.pending.is_empty() {
            self.emit_pending(observer);
        }
    }

    fn emit_pending(&mut self, observer: &Option<mpsc::WeakUnboundedSender<AcpTurnEvent>>) {
        let bytes = std::mem::take(&mut self.pending);
        if let Some(tx) = observer
            .as_ref()
            .and_then(mpsc::WeakUnboundedSender::upgrade)
        {
            let line = String::from_utf8_lossy(&bytes)
                .trim_end_matches('\r')
                .to_owned();
            let _ = tx.send(AcpTurnEvent::StderrLine { line });
        }
    }
}

#[cfg(unix)]
async fn drain_available_stderr(
    stderr: &mut ChildStderr,
    lines: &mut StderrLineBuffer,
    observer: &Option<mpsc::WeakUnboundedSender<AcpTurnEvent>>,
) -> std::io::Result<bool> {
    use nix::errno::Errno;
    use nix::libc;
    use std::os::fd::AsRawFd;

    let fd = stderr.as_raw_fd();
    let mut chunk = [0u8; 8192];
    let mut drained = 0usize;
    while drained < MAX_SYNC_STDERR_DRAIN_BYTES {
        let immediate = tokio::select! {
            biased;
            read = stderr.read(&mut chunk) => Some(read?),
            _ = std::future::ready(()) => None,
        };
        if let Some(n) = immediate {
            if n == 0 {
                lines.finish_eof(observer);
                return Ok(true);
            }
            drained = drained.saturating_add(n);
            lines.push_bytes(&chunk[..n], observer);
            continue;
        }
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe { libc::poll(&mut pfd, 1, 0) };
        if ready < 0 {
            let err = Errno::last();
            if err == Errno::EINTR {
                continue;
            }
            return Err(err.into());
        }
        if ready == 0 {
            return Ok(false);
        }
        if (pfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) == 0 {
            return Ok(false);
        }
        let n = unsafe { libc::read(fd, chunk.as_mut_ptr().cast(), chunk.len()) };
        if n > 0 {
            let count = n as usize;
            drained = drained.saturating_add(count);
            lines.push_bytes(&chunk[..count], observer);
            continue;
        }
        if n == 0 {
            lines.finish_eof(observer);
            return Ok(true);
        }
        let err = Errno::last();
        match err {
            Errno::EINTR => continue,
            Errno::EAGAIN => return Ok(false),
            other => return Err(other.into()),
        }
    }
    Ok(false)
}

#[cfg(windows)]
async fn drain_available_stderr(
    stderr: &mut ChildStderr,
    lines: &mut StderrLineBuffer,
    observer: &Option<mpsc::WeakUnboundedSender<AcpTurnEvent>>,
) -> std::io::Result<bool> {
    use std::os::windows::io::AsRawHandle;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{ERROR_BROKEN_PIPE, HANDLE};

    // On Windows, `tokio::process::ChildStderr` reads anonymous pipes via Tokio's
    // blocking thread pool (`ReadFile`). When the child writes stderr right before
    // stdout, the blocking thread may have already popped the bytes out of the
    // kernel pipe (so `PeekNamedPipe` sees 0) while still completing its JoinHandle.
    // Give one scheduler tick for an in-flight read to land when observing a turn.
    const WINDOWS_IN_FLIGHT_SETTLE: Duration = Duration::from_millis(20);

    unsafe extern "system" {
        fn PeekNamedPipe(
            h_named_pipe: HANDLE,
            lp_buffer: *mut core::ffi::c_void,
            n_buffer_size: u32,
            lp_bytes_read: *mut u32,
            lp_total_bytes_avail: *mut u32,
            lp_bytes_left_this_message: *mut u32,
        ) -> i32;
    }

    let mut chunk = [0u8; 8192];
    let mut drained = 0usize;
    let mut waited_in_flight = false;
    while drained < MAX_SYNC_STDERR_DRAIN_BYTES {
        let immediate = tokio::select! {
            biased;
            read = stderr.read(&mut chunk) => Some(read?),
            _ = std::future::ready(()) => None,
        };
        if let Some(n) = immediate {
            if n == 0 {
                lines.finish_eof(observer);
                return Ok(true);
            }
            drained = drained.saturating_add(n);
            lines.push_bytes(&chunk[..n], observer);
            continue;
        }
        let mut avail = 0u32;
        let ok = unsafe {
            PeekNamedPipe(
                stderr.as_raw_handle() as HANDLE,
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut avail,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) {
                lines.finish_eof(observer);
                return Ok(true);
            }
            return Err(err);
        }
        if avail > 0 {
            match stderr.read(&mut chunk).await? {
                0 => {
                    lines.finish_eof(observer);
                    return Ok(true);
                }
                n => {
                    drained = drained.saturating_add(n);
                    lines.push_bytes(&chunk[..n], observer);
                }
            }
            continue;
        }
        if observer.is_some() && !waited_in_flight {
            waited_in_flight = true;
            let landed = tokio::select! {
                biased;
                read = stderr.read(&mut chunk) => Some(read?),
                _ = tokio::time::sleep(WINDOWS_IN_FLIGHT_SETTLE) => None,
            };
            if let Some(n) = landed {
                if n == 0 {
                    lines.finish_eof(observer);
                    return Ok(true);
                }
                drained = drained.saturating_add(n);
                lines.push_bytes(&chunk[..n], observer);
                continue;
            }
        }
        return Ok(false);
    }
    Ok(false)
}

async fn run_stderr_task(
    mut stderr: ChildStderr,
    mut commands: mpsc::UnboundedReceiver<StderrCommand>,
    startup: tokio::sync::watch::Sender<Vec<u8>>,
) -> std::io::Result<()> {
    let mut observer: Option<mpsc::WeakUnboundedSender<AcpTurnEvent>> = None;
    let mut lines = StderrLineBuffer::new();
    let mut buf = [0u8; 8192];
    let mut control_closed = false;

    loop {
        tokio::select! {
            biased;
            cmd = commands.recv(), if !control_closed => {
                match cmd {
                    Some(StderrCommand::Attach { events, ack }) => {
                        let eof = drain_available_stderr(&mut stderr, &mut lines, &observer).await?;
                        observer = events;
                        let _ = ack.send(());
                        if eof {
                            return Ok(());
                        }
                    }
                    Some(StderrCommand::FlushAndDetach { ack }) => {
                        let eof = drain_available_stderr(&mut stderr, &mut lines, &observer).await?;
                        observer = None;
                        let _ = ack.send(());
                        if eof {
                            return Ok(());
                        }
                    }
                    None => {
                        observer = None;
                        control_closed = true;
                    }
                }
            }
            read = stderr.read(&mut buf) => {
                match read? {
                    0 => {
                        lines.finish_eof(&observer);
                        return Ok(());
                    }
                    n => {
                        StartupStderr::push(&startup, &buf[..n]);
                        lines.push_bytes(&buf[..n], &observer);
                    }
                }
            }
        }
    }
}

pub struct StdioAcpEndpoint {
    child: ManagedChild,
    _lease: ActiveSessionLease,
    _omp_sessions: Option<tempfile::TempDir>,
    quirks: AdapterQuirkHandler,
    permissions: Option<Arc<dyn AcpPermissionHandler>>,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
    stderr_control: mpsc::UnboundedSender<StderrCommand>,
    stderr_task: JoinHandle<std::io::Result<()>>,
    startup: Option<StartupStderr>,
    session_id: String,
    next_id: i64,
    pending_prompt: Option<i64>,
    pending_permission: Option<JsonRpcId>,
    pending_available_commands: Option<Vec<String>>,
    model_config_id: Option<String>,
    effort_config_id: Option<String>,
    current_model: Option<String>,
    pin: ModelPin,
    efforts: Vec<String>,
    default_effort: Option<String>,
}

enum OptionsSource<'a> {
    Initial,
    Model(&'a str),
    Other,
}

#[derive(Default)]
struct Turn {
    events: Option<Events>,
    usage: Option<AcpTurnEvent>,
    quota: Option<AcpStopReason>,
    text: String,
    tools: HashMap<String, Value>,
    cancelling: bool,
}

fn tool_name(tool: &Value) -> String {
    ["name", "title", "kind"]
        .into_iter()
        .find_map(|k| tool[k].as_str())
        .unwrap_or("unknown")
        .to_owned()
}

impl Turn {
    fn emit(&self, event: AcpTurnEvent) {
        if let Some(tx) = &self.events {
            // Observers may unsubscribe while the engine finishes the turn.
            let _ = tx.send(event);
        }
    }

    fn update(
        &mut self,
        update: &Value,
        pending_available_commands: &mut Option<Vec<String>>,
    ) -> Result<(), AcpError> {
        if crate::scheduling::is_acp_progress_tick(update) {
            return Ok(());
        }
        if let Some(usage) = AcpTurnEvent::usage(update)? {
            self.usage = Some(usage.clone());
            let mut estimate = usage;
            if let AcpTurnEvent::ApiUsage { provisional, .. } = &mut estimate {
                *provisional = true;
            }
            self.emit(estimate);
        }
        match update["sessionUpdate"].as_str() {
            Some("usage_update") => {
                let used_tokens = crate::scheduling::extract_usage_used_tokens(update);
                let is_reply_usage = crate::scheduling::is_reply_usage_update(update);
                if used_tokens.is_some() || is_reply_usage {
                    self.emit(AcpTurnEvent::ContextUsage {
                        used_tokens,
                        is_reply_usage,
                    });
                }
            }
            Some("available_commands_update") => {
                if let Some(available) = update["availableCommands"].as_array() {
                    let commands = available
                        .iter()
                        .filter_map(|command| command["name"].as_str())
                        .map(|name| name.trim().trim_start_matches('/').to_owned())
                        .collect();
                    if self.events.is_some() {
                        *pending_available_commands = None;
                        self.emit(AcpTurnEvent::AvailableCommands { commands });
                    } else {
                        *pending_available_commands = Some(commands);
                    }
                }
            }
            Some(kind @ ("agent_message_chunk" | "agent_thought_chunk")) => {
                if let Some(chunk) = update["content"]["text"].as_str() {
                    let text = chunk.to_owned();
                    if kind == "agent_message_chunk" {
                        self.text.push_str(chunk);
                        self.emit(AcpTurnEvent::AssistantDelta { text });
                    } else {
                        self.emit(AcpTurnEvent::ThoughtDelta { text });
                    }
                }
            }
            Some(kind @ ("tool_call" | "tool_call_update")) => {
                let call_id = update["toolCallId"]
                    .as_str()
                    .ok_or(AcpError::Protocol("missing toolCallId"))?
                    .to_owned();
                if kind == "tool_call" {
                    self.emit(AcpTurnEvent::ToolCallStarted {
                        call_id: call_id.clone(),
                        tool_name: tool_name(update),
                        input: update["rawInput"].clone(),
                    });
                }
                let tool = self
                    .tools
                    .entry(call_id.clone())
                    .or_insert_with(|| json!({}));
                merge_tool(tool, update);
                if let Some(status @ ("completed" | "failed")) = update["status"].as_str() {
                    let output = if tool["rawOutput"].is_null() {
                        tool["content"].take()
                    } else {
                        tool["rawOutput"].take()
                    };
                    self.emit(AcpTurnEvent::ToolCallCompleted {
                        call_id,
                        output,
                        is_error: status == "failed",
                    });
                }
            }
            Some(_) => {}
            None => return Err(AcpError::Protocol("missing sessionUpdate")),
        }
        Ok(())
    }
}

// A permission request can reference just the toolCallId of a prior update.
fn merge_tool(tool: &mut Value, patch: &Value) {
    for key in [
        "name",
        "title",
        "kind",
        "rawInput",
        "locations",
        "rawOutput",
        "content",
    ] {
        if !patch[key].is_null() {
            tool[key] = patch[key].clone();
        }
    }
}

impl StdioAcpEndpoint {
    pub async fn spawn(
        registry: &NodeAgentRegistry,
        mut config: AcpSessionConfig,
        permissions: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Self, AcpError> {
        let model = config.model.take();
        let effort = config.effort.take();
        Self::spawn_and_initialize(registry, config)
            .await?
            .open_session(permissions, model, effort)
            .await
    }

    /// Initialize transport only. A standby process has no session or permission handler.
    pub async fn spawn_and_initialize(
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
    ) -> Result<Self, AcpError> {
        Self::initialize(registry, config)
            .await
            .map(|(endpoint, _)| endpoint)
    }

    pub(crate) async fn initialize(
        registry: &NodeAgentRegistry,
        mut config: AcpSessionConfig,
    ) -> Result<(Self, Value), AcpError> {
        let lease = registry.acquire_session(&config.adapter)?;
        config.workspace_root = std::path::absolute(config.workspace_root)?;
        let quirks = AdapterQuirkHandler::new(config);
        let mut spec = quirks.command(&lease)?;
        // OMP 19.9 creates JSONL even with --no-session on the ACP path.
        let omp = quirks.config.adapter == AdapterKind::Omp;
        let omp_sessions = if omp {
            let mut builder = tempfile::Builder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                builder.permissions(std::fs::Permissions::from_mode(0o700));
            }
            let dir = builder.tempdir()?;
            spec = spec.arg("--session-dir").arg(dir.path());
            Some(dir)
        } else {
            None
        };
        spec.env_remove.extend_from_slice(&registry.env_remove);
        spec = spec.agent();
        let name = command_name(std::path::Path::new(&spec.program));
        let mut child =
            ManagedChild::spawn(spec).map_err(|e| AcpError::Startup(format!("{name}: {e}")))?;
        let (startup, tail) = StartupStderr::new(name);
        let stdin = child.take_stdin().expect("piped stdin");
        let stdout = BufReader::new(child.take_stdout().expect("piped stdout")).lines();
        let stderr = child.take_stderr().expect("piped stderr");
        let (stderr_control, stderr_commands) = mpsc::unbounded_channel();
        let stderr_task = tokio::spawn(run_stderr_task(stderr, stderr_commands, tail));
        let mut endpoint = Self {
            child,
            _lease: lease,
            _omp_sessions: omp_sessions,
            quirks,
            permissions: None,
            stdin,
            stdout,
            stderr_control,
            stderr_task,
            startup: Some(startup),
            session_id: String::new(),
            next_id: 0,
            pending_prompt: None,
            pending_permission: None,
            pending_available_commands: None,
            model_config_id: omp.then(|| "model".into()),
            effort_config_id: omp.then(|| "thinking".into()),
            current_model: None,
            pin: ModelPin::default(),
            efforts: Vec::new(),
            default_effort: None,
        };
        let init = endpoint
            .request(
                "initialize",
                json!({
                    "protocolVersion": 1, "clientCapabilities": endpoint.quirks.client_capabilities(),
                }),
                &mut Turn::default(),
            )
            .await?;
        if init["protocolVersion"] != 1 {
            return Err(AcpError::Protocol("unsupported ACP version"));
        }
        endpoint.read_options(&init, OptionsSource::Initial);
        Ok((endpoint, init))
    }

    pub fn is_running(&mut self) -> Result<bool, AcpError> {
        Ok(self.child.try_wait()?.is_none())
    }

    /// A standby has no session-scoped broker during initialize.
    pub fn with_session_tools(mut self, servers: Vec<Value>) -> Self {
        self.quirks.config.mcp_servers = servers;
        self
    }

    pub async fn open_session(
        mut self,
        permissions: Arc<dyn AcpPermissionHandler>,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<Self, AcpError> {
        self.permissions = Some(permissions);
        let session = self.new_session().await?;
        self.apply_permission_mode(&session).await?;
        if model.is_some() || effort.is_some() {
            self.set_model(model.as_deref().unwrap_or_default(), effort.as_deref())
                .await?;
        }
        Ok(self)
    }

    async fn apply_permission_mode(&mut self, session: &Value) -> Result<(), AcpError> {
        use crate::model_catalog::{category, config_options, values};

        let modes = self.quirks.permission_modes();
        if modes.is_empty() {
            return Ok(());
        }
        let select = |options: &Value| {
            let available = values(options);
            modes
                .iter()
                .find(|id| available.iter().any(|v| v == **id))
                .copied()
        };
        for option in config_options(session).filter(|opt| category(opt) == "mode") {
            if let Some(id) = option["id"].as_str()
                && let Some(value) = select(&option["options"])
            {
                return self.set_option(id.to_owned(), value).await;
            }
        }
        if let Some(mode) = select(&session["modes"]["availableModes"]) {
            self.request(
                "session/set_mode",
                json!({"sessionId":self.session_id, "modeId":mode}),
                &mut Turn::default(),
            )
            .await?;
        } else {
            eprintln!("ACP warning: requested permission mode unavailable, using Hitch approvals");
        }
        Ok(())
    }

    fn read_options(&mut self, result: &Value, source: OptionsSource<'_>) {
        use crate::model_catalog::{category, config_options, text, values};

        let selected = match source {
            OptionsSource::Model(id) => Some(id),
            _ => None,
        };
        let model = config_options(result)
            .find(|opt| category(opt) == "model")
            .and_then(|opt| text(&opt["currentValue"]))
            .or(selected)
            .or_else(|| text(&result["models"]["currentModelId"]));
        let mut previous_default = None;
        if let Some(model) = model
            && self.current_model.as_deref() != Some(model)
        {
            self.current_model = Some(model.into());
            previous_default = self.default_effort.take();
            self.efforts.clear();
        }
        // A model switch can remove the selector. Older agents return no snapshot at all.
        if selected.is_some() && result["configOptions"].is_array() {
            self.effort_config_id = None;
            self.efforts.clear();
        }
        for option in config_options(result) {
            let Some(id) = option["id"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            match category(option) {
                "model" => self.model_config_id = Some(id.to_owned()),
                "effort" => {
                    self.effort_config_id = Some(id.to_owned());
                    self.efforts = values(&option["options"]);
                    if let Some(default) = text(&option["defaultValue"]) {
                        self.default_effort = Some(default.into());
                    } else if self.default_effort.is_none()
                        && !matches!(source, OptionsSource::Other)
                    {
                        let current = text(&option["currentValue"]);
                        // Some bridges carry the last explicit level across models.
                        self.default_effort =
                            if self.pin.effort.is_some() && current == self.pin.effort.as_deref() {
                                previous_default.take().filter(|v| self.efforts.contains(v))
                            } else {
                                current.map(str::to_owned)
                            };
                    }
                }
                _ => {}
            }
        }
    }

    async fn set_option(&mut self, id: String, value: &str) -> Result<(), AcpError> {
        let result = self
            .request(
                "session/set_config_option",
                json!({"sessionId":self.session_id, "configId":id, "value":value}),
                &mut Turn::default(),
            )
            .await?;
        let source = if self.model_config_id.as_ref() == Some(&id) {
            OptionsSource::Model(value)
        } else {
            OptionsSource::Other
        };
        self.read_options(&result, source);
        Ok(())
    }

    pub(crate) async fn select_model_option(&mut self, model: &str) -> Result<(), AcpError> {
        let id = self
            .model_config_id
            .clone()
            .ok_or(AcpError::Protocol("missing model selector"))?;
        self.set_option(id, model).await?;
        if self.current_model.as_deref() != Some(model) {
            return Err(AcpError::Protocol("agent did not select requested model"));
        }
        Ok(())
    }

    async fn set_effort_option(
        &mut self,
        id: String,
        effort: Option<&str>,
    ) -> Result<Option<String>, AcpError> {
        let value = if let Some(requested) = effort {
            Some(
                crate::model_catalog::resolve_effort(requested, &self.efforts)
                    .ok_or(AcpError::Protocol("unsupported reasoning effort"))?
                    .to_owned(),
            )
        } else if self.pin.effort.is_some() {
            self.default_effort
                .clone()
                .or_else(|| self.efforts.iter().find(|v| *v == "default").cloned())
        } else {
            None
        };
        if let Some(value) = &value {
            self.set_option(id, value).await?;
        }
        Ok(effort.and(value))
    }

    pub(crate) async fn new_session(&mut self) -> Result<Value, AcpError> {
        let config = &self.quirks.config;
        let cwd = config
            .workspace_root
            .to_str()
            .ok_or(AcpError::Protocol("workspace must be UTF-8"))?;
        let session = self
            .request(
                "session/new",
                json!({"cwd": cwd, "mcpServers": config.mcp_servers}),
                &mut Turn::default(),
            )
            .await?;
        self.startup = None;
        self.session_id = session["sessionId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or(AcpError::Protocol("missing sessionId"))?
            .to_owned();
        self.read_options(&session, OptionsSource::Initial);
        Ok(session)
    }

    async fn write(&mut self, message: Value) -> Result<(), AcpError> {
        let mut line = serde_json::to_vec(&message)?;
        line.push(b'\n');
        self.stdin.write_all(&line).await?;
        self.stdin.flush().await?;
        Ok(())
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        turn: &mut Turn,
    ) -> Result<Value, AcpError> {
        let result = self.send_request(method, params, turn).await;
        match (&self.startup, result) {
            (
                Some(startup),
                Err(
                    error @ (AcpError::Io(_)
                    | AcpError::Protocol("unexpected ACP EOF")
                    | AcpError::Json(_)),
                ),
            ) => Err(AcpError::Startup(startup.describe(error).await)),
            (_, result) => result,
        }
    }

    async fn send_request(
        &mut self,
        method: &str,
        params: Value,
        turn: &mut Turn,
    ) -> Result<Value, AcpError> {
        if self.pending_prompt.is_some() {
            return Err(AcpError::Protocol("cancel the interrupted prompt first"));
        }
        self.next_id += 1;
        let id = self.next_id;
        self.write(json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params}))
            .await?;
        if method == "session/prompt" {
            self.pending_prompt = Some(id);
        }
        let result = self.receive(id, turn).await;
        self.pending_prompt = None;
        result
    }

    async fn receive(&mut self, id: i64, turn: &mut Turn) -> Result<Value, AcpError> {
        loop {
            let line = self
                .stdout
                .next_line()
                .await?
                .ok_or(AcpError::Protocol("unexpected ACP EOF"))?;
            let message: Value = serde_json::from_str(&line)?;
            if message["jsonrpc"] != "2.0" {
                return Err(AcpError::Protocol("expected JSON-RPC 2.0"));
            }
            let Some(method) = message.get("method") else {
                let response: JsonRpcResponse = serde_json::from_value(message)?;
                return match response {
                    JsonRpcResponse::Success(ok) if ok.id == JsonRpcId::Integer(id) => {
                        Ok(ok.result)
                    }
                    JsonRpcResponse::Failure(err) if err.id == JsonRpcId::Integer(id) => {
                        if self.pending_prompt == Some(id) {
                            let reset = err.error.data.as_ref().and_then(|data| {
                                data["reset_at_ms"]
                                    .as_i64()
                                    .or_else(|| data["resetAtMs"].as_i64())
                            });
                            if let Some(stop) = crate::quirks::quota_stop(
                                &err.error.message,
                                reset,
                                err.error.code == 429,
                            ) {
                                turn.quota = Some(stop);
                                return Ok(json!({"stopReason":"quota_exhausted"}));
                            }
                        }
                        Err(AcpError::Rpc {
                            code: err.error.code,
                            message: err.error.message,
                        })
                    }
                    _ => Err(AcpError::Protocol("unexpected response id")),
                };
            };
            let params = &message["params"];
            let same_session =
                !self.session_id.is_empty() && params["sessionId"] == self.session_id;
            match (method.as_str(), message.get("id")) {
                (Some("session/update"), None) if same_session => {
                    turn.update(&params["update"], &mut self.pending_available_commands)?;
                }
                (Some("session/request_permission"), Some(request_id))
                    if same_session && self.pending_prompt.is_some() =>
                {
                    self.permission(serde_json::from_value(request_id.clone())?, params, turn)
                        .await?;
                }
                (_, Some(request_id)) => {
                    self.write(json!({
                        "jsonrpc":"2.0", "id":request_id,
                        "error":{"code":-32601,"message":"Unsupported ACP request"}
                    }))
                    .await?
                }
                (_, None) => {}
            }
        }
    }

    async fn permission(
        &mut self,
        id: JsonRpcId,
        params: &Value,
        turn: &mut Turn,
    ) -> Result<(), AcpError> {
        if id == JsonRpcId::Null {
            return Err(AcpError::Protocol("null permission id"));
        }
        // Peers may reuse a wire id as soon as we reply, even within one turn.
        let request_id = Uuid::new_v4().to_string();
        let patch = &params["toolCall"];
        let call_id = patch["toolCallId"]
            .as_str()
            .ok_or(AcpError::Protocol("missing toolCallId"))?;
        let mut tool = turn
            .tools
            .get(call_id)
            .cloned()
            .unwrap_or_else(|| json!({}));
        merge_tool(&mut tool, patch);
        let options: Vec<AcpPermissionOption> = serde_json::from_value(params["options"].clone())?;
        let mut ids = HashSet::new();
        if options
            .iter()
            .any(|option| option.option_id.is_empty() || !ids.insert(&option.option_id))
        {
            return Err(AcpError::Protocol(
                "empty or ambiguous permission option id",
            ));
        }
        let tool_name = tool_name(&tool);
        let input = tool["rawInput"].clone();
        turn.emit(AcpTurnEvent::PermissionRequested {
            request_id: request_id.clone(),
            tool_name: tool_name.clone(),
            input: input.clone(),
            options: options.clone(),
        });
        let decision = if turn.cancelling {
            AcpPermissionResolution::CancelTurn
        } else if let Some(decision) = self.quirks.automatic_decision(&tool, &options) {
            decision
        } else {
            self.pending_permission = Some(id.clone());
            self.permissions
                .as_ref()
                .expect("open ACP session")
                .resolve(AcpPermissionRequest {
                    request_id: request_id.clone(),
                    tool_name,
                    input,
                    options: options.clone(),
                })
                .await
        };
        if decision == AcpPermissionResolution::CancelTurn && !turn.cancelling {
            turn.cancelling = true;
            self.notify_cancel().await?;
        }
        let result = match AdapterQuirkHandler::permission_outcome(&decision, &options) {
            Ok(result) => result,
            Err(error) => {
                // The peer cannot represent this decision. End the blocked session fail-closed.
                self.pending_permission = None;
                self.child.terminate().await?;
                return Err(error);
            }
        };
        self.write(json!({"jsonrpc":"2.0", "id":id, "result":result}))
            .await?;
        self.pending_permission = None;
        turn.emit(AcpTurnEvent::PermissionResolved {
            request_id,
            decision,
        });
        Ok(())
    }

    async fn attach_stderr(&self, events: Option<mpsc::WeakUnboundedSender<AcpTurnEvent>>) {
        let (ack, done) = oneshot::channel();
        if self
            .stderr_control
            .send(StderrCommand::Attach { events, ack })
            .is_ok()
        {
            let _ = done.await;
        }
    }

    async fn flush_and_detach_stderr(&self) {
        let (ack, done) = oneshot::channel();
        if self
            .stderr_control
            .send(StderrCommand::FlushAndDetach { ack })
            .is_ok()
        {
            let _ = done.await;
        }
    }

    async fn notify_cancel(&mut self) -> Result<(), AcpError> {
        self.write(json!({
            "jsonrpc":"2.0", "method":"session/cancel", "params":{"sessionId":self.session_id}
        }))
        .await
    }
}

#[async_trait]
impl AcpEndpoint for StdioAcpEndpoint {
    fn adapter(&self) -> &AdapterKind {
        &self.quirks.config.adapter
    }
    fn session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(
        &mut self,
        text: &str,
        event_tx: Option<Events>,
    ) -> Result<AcpTurnResult, AcpError> {
        let mut turn = Turn {
            events: event_tx,
            ..Turn::default()
        };
        if let Some(commands) = self
            .pending_available_commands
            .take_if(|_| turn.events.is_some())
        {
            turn.emit(AcpTurnEvent::AvailableCommands { commands });
        }
        self.attach_stderr(turn.events.as_ref().map(Events::downgrade))
            .await;
        let result = self
            .request(
                "session/prompt",
                json!({
                    "sessionId":self.session_id, "prompt":[{"type":"text","text":text}]
                }),
                &mut turn,
            )
            .await;
        self.flush_and_detach_stderr().await;
        let response = result?;
        // A final usage snapshot supersedes cumulative updates from the same turn.
        if let Some(usage) = AcpTurnEvent::usage(&response)?.or(turn.usage.take()) {
            turn.emit(usage);
        }
        let reason = response["stopReason"]
            .as_str()
            .ok_or(AcpError::Protocol("missing stopReason"))?;
        let reset = response["resetAtMs"]
            .as_i64()
            .or_else(|| response["reset_at_ms"].as_i64());
        let stop_reason = turn
            .quota
            .take()
            .or_else(|| {
                crate::quirks::quota_stop(
                    response["reason"].as_str().unwrap_or(reason),
                    reset,
                    matches!(reason, "quota_exhausted" | "rate_limited"),
                )
            })
            .unwrap_or_else(|| {
                self.quirks
                    .stop_reason(reason, turn.tools.len(), &turn.text)
            });
        turn.emit(AcpTurnEvent::TurnFinished {
            stop_reason: stop_reason.clone(),
            final_text: turn.text.clone(),
        });
        Ok(AcpTurnResult {
            stop_reason,
            final_text: turn.text,
        })
    }

    async fn steer(&mut self, text: &str) -> Result<(), AcpError> {
        self.request(
            "session/steer",
            json!({"sessionId":self.session_id, "text":text}),
            &mut Turn::default(),
        )
        .await?;
        Ok(())
    }

    fn model_pin(&self) -> Option<&ModelPin> {
        Some(&self.pin)
    }

    fn model_info(&self) -> Option<hitchd_protocol::ModelInfo> {
        if self.efforts.is_empty() {
            return None;
        }
        let id = self.current_model.clone()?;
        Some(hitchd_protocol::ModelInfo {
            label: id.clone(),
            id,
            source: "acp".into(),
            reasoning_efforts: self.efforts.clone(),
            default_effort: self.default_effort.clone(),
            ..Default::default()
        })
    }

    async fn set_model(&mut self, model: &str, effort: Option<&str>) -> Result<(), AcpError> {
        let mut inline = false;
        if !model.is_empty() {
            if self.model_config_id.is_some() {
                self.select_model_option(model).await?;
            } else {
                let mut params = json!({"sessionId":self.session_id, "modelId":model});
                inline = self.effort_config_id.is_none();
                if inline && let Some(value) = effort {
                    params["effort"] = json!(value);
                }
                let result = self
                    .request("session/set_model", params, &mut Turn::default())
                    .await?;
                self.read_options(&result, OptionsSource::Model(model));
            }
        }
        let effort_id = self.effort_config_id.clone().or_else(|| {
            (model.is_empty() && self.model_config_id.is_none() && effort.is_some())
                .then(|| "effort".into())
        });
        self.pin.effort = if let Some(id) = effort_id {
            self.set_effort_option(id, effort).await?
        } else if inline || effort.is_none() {
            effort.map(str::to_owned)
        } else {
            return Err(AcpError::Protocol(
                "model does not advertise reasoning effort",
            ));
        };
        if !model.is_empty() {
            self.pin.model = Some(model.to_owned());
        }
        Ok(())
    }

    async fn cancel(&mut self) -> Result<(), AcpError> {
        self.flush_and_detach_stderr().await;
        self.notify_cancel().await?;
        // Dropping the prompt future releases &mut self. Drain its final updates before reuse.
        if let Some(id) = self.pending_prompt {
            if let Some(request_id) = self.pending_permission.take() {
                self.write(json!({
                    "jsonrpc":"2.0", "id":request_id, "result":{"outcome":{"outcome":"cancelled"}}
                }))
                .await?;
            }
            self.receive(
                id,
                &mut Turn {
                    cancelling: true,
                    ..Turn::default()
                },
            )
            .await?;
            self.pending_prompt = None;
        }
        Ok(())
    }

    async fn shutdown(mut self: Box<Self>) -> Result<(), AcpError> {
        self.child.terminate().await?;
        drop(self.stderr_control);
        self.stderr_task.await.map_err(std::io::Error::other)??;
        Ok(())
    }
}
