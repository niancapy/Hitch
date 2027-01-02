#[cfg(unix)]
use crate::unix as platform;
#[cfg(windows)]
use crate::windows as platform;
use crate::{PtyError, PtyRingBuffer, tui_launcher};
use hitchd_acp::{
    config::{HitchHomePaths, SystemPiMirror},
    registry::NodeAgentRegistry,
};
use hitchd_protocol::*;
use hitchd_storage::{PtySessionRecord, PtySessionStatus, PtySessionType, SecretRedactor, Storage};
use hitchd_workspace::WorktreeManager;
use portable_pty::PtySize;
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{broadcast, watch},
    task::spawn_blocking,
};
use uuid::Uuid;

const FRAME: Duration = Duration::from_millis(16);
const FRAME_BYTES: usize = 32 * 1024;
const QUEUE: usize = 32;
const INPUT_FRAMES: usize = 64;
const MAX_INPUT_BYTES: usize = 256 * 1024;

pub struct PtyAttachStream {
    pub pty_id: PtySessionId,
    pub snapshot_bytes: Vec<u8>,
    pub current_byte_offset: u64,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    pub exit_code: Option<i32>,
    /// Each frame contains the offset just after its final byte.
    pub output_rx: broadcast::Receiver<(u64, Vec<u8>)>,
}

pub struct PtySessionManager {
    home: HitchHomePaths,
    registry: Arc<NodeAgentRegistry>,
    storage: Arc<Storage>,
    sessions: Arc<Mutex<HashMap<PtySessionId, Arc<LivePtyHandle>>>>,
    exits: broadcast::Sender<PtyExitedNotification>,
}

struct LivePtyHandle {
    terminal: Arc<Terminal>,
    stop: mpsc::SyncSender<()>,
    done: watch::Receiver<Option<Result<Option<i32>, String>>>,
}

struct Terminal {
    state: Mutex<State>,
    input: Mutex<Option<mpsc::SyncSender<Vec<u8>>>>,
    owner: Mutex<Option<String>>,
    master: Mutex<Option<platform::Master>>,
}

#[cfg(target_os = "macos")]
type Reader = std::fs::File;
#[cfg(not(target_os = "macos"))]
type Reader = Box<dyn Read + Send>;

pub(super) struct Process {
    pub tree: platform::ProcessTree,
    pub reader: Reader,
    pub writer: Box<dyn Write + Send>,
}

struct State {
    summary: PtySessionSummary,
    ring: PtyRingBuffer,
    mirror: Option<SystemPiMirror>,
    pending: Vec<u8>,
    output: Option<broadcast::Sender<(u64, Vec<u8>)>>,
}

impl State {
    fn flush(&mut self) -> bool {
        if self.pending.is_empty() {
            return false;
        }
        let bytes = std::mem::take(&mut self.pending);
        let offset = self.ring.push_chunk(&bytes);
        self.summary.current_byte_offset = offset;
        let output = self.output.as_ref().unwrap();
        // A detached session still advances the ring, even with no subscribers.
        let _ = output.send((offset, bytes));
        output.len() >= QUEUE
    }
}

fn write_input(
    mut writer: Box<dyn Write + Send>,
    frames: mpsc::Receiver<Vec<u8>>,
    stopping: &AtomicBool,
) -> io::Result<()> {
    for frame in frames {
        let mut bytes = frame.as_slice();
        while !bytes.is_empty() {
            if stopping.load(Ordering::Acquire) {
                return Ok(());
            }
            match writer.write(bytes) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => bytes = &bytes[n..],
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                #[cfg(unix)]
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => thread::sleep(FRAME),
                Err(_) if stopping.load(Ordering::Acquire) => return Ok(()),
                Err(e) => return Err(e),
            }
        }
    }
    Ok(())
}

fn read_output(
    terminal: &Terminal,
    mut reader: Reader,
    #[cfg(unix)] stopped: &AtomicBool,
) -> io::Result<()> {
    let mut buffer = [0; FRAME_BYTES];
    #[cfg(windows)]
    let mut initial = true;
    #[cfg(unix)]
    let mut drain_deadline = None;
    loop {
        #[cfg(unix)]
        if stopped.load(Ordering::Acquire) {
            // Drain buffered output, but a new session may still be writing to the slave.
            let now = std::time::Instant::now();
            if now >= *drain_deadline.get_or_insert(now + Duration::from_millis(100)) {
                return Ok(());
            }
        }
        let count = match reader.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(count) => count,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            #[cfg(unix)]
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                if drain_deadline.is_some() {
                    return Ok(());
                }
                #[cfg(target_os = "macos")]
                platform::wait_readable(&reader, FRAME)?;
                #[cfg(not(target_os = "macos"))]
                thread::sleep(FRAME);
                continue;
            }
            // Match portable-pty's EOF handling when reading the raw master.
            #[cfg(target_os = "macos")]
            Err(e) if e.raw_os_error() == Some(nix::libc::EIO) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::BrokenPipe => return Ok(()),
            Err(e) => return Err(e),
        };
        let bytes = &buffer[..count];
        // ConPTY's initial cursor query was already answered before attach.
        #[cfg(windows)]
        let bytes = if std::mem::take(&mut initial) {
            bytes.strip_prefix(b"\x1b[6n").unwrap_or(bytes)
        } else {
            bytes
        };
        let mut state = terminal.state.lock().unwrap();
        let split = bytes.len().min(FRAME_BYTES - state.pending.len());
        state.pending.extend_from_slice(&bytes[..split]);
        if state.pending.len() == FRAME_BYTES {
            let congested = state.flush();
            state.pending.extend_from_slice(&bytes[split..]);
            drop(state);
            // Bound the pause so a stalled viewer can never prevent ConPTY teardown.
            if congested {
                thread::sleep(FRAME);
            }
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn size(cols: u16, rows: u16) -> Result<PtySize, PtyError> {
    if cols == 0 || rows == 0 || (cfg!(windows) && cols.max(rows) > i16::MAX as u16) {
        return Err(PtyError::Invalid("invalid terminal size"));
    }
    Ok(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })
}

impl Terminal {
    fn resize_arbitrated(
        &self,
        id: &PtySessionId,
        client: String,
        size: PtySize,
        take_control: bool,
        storage: &Storage,
    ) -> Result<PtyResizeResult, PtyError> {
        let master = self.master.lock().unwrap();
        let master = master.as_ref().ok_or(PtyError::Exited)?;
        let previous = self.owner.lock().unwrap().clone();
        let is_controller = take_control || previous.as_ref().is_none_or(|owner| owner == &client);
        if is_controller {
            master.resize(size).map_err(io::Error::other)?;
            // A write or detach can take effect while the OS is resizing.
            let mut owner = self.owner.lock().unwrap();
            if *owner == previous {
                *owner = Some(client);
            }
            drop(owner);
            {
                let mut state = self.state.lock().unwrap();
                state.summary.cols = size.cols;
                state.summary.rows = size.rows;
            }
            let mut record = storage.get_pty_session(id)?.ok_or(PtyError::NotFound)?;
            record.cols = size.cols;
            record.rows = size.rows;
            storage.upsert_pty_session(&record)?;
        }
        let state = self.state.lock().unwrap();
        Ok(PtyResizeResult {
            cols: state.summary.cols,
            rows: state.summary.rows,
            is_controller,
        })
    }

    fn open(
        command: portable_pty::CommandBuilder,
        mirror: Option<SystemPiMirror>,
        initial: PtySize,
        capacity: usize,
        summary: PtySessionSummary,
        owner: Option<String>,
    ) -> io::Result<(Arc<Self>, Process, mpsc::Receiver<Vec<u8>>)> {
        let ring = PtyRingBuffer::try_new(capacity)?;
        let (master, process) = platform::open(command, initial)?;
        let (input, frames) = mpsc::sync_channel(INPUT_FRAMES);
        let terminal = Self {
            state: Mutex::new(State {
                summary,
                ring,
                mirror,
                pending: Vec::new(),
                output: Some(broadcast::channel(QUEUE).0),
            }),
            input: Mutex::new(Some(input)),
            master: Mutex::new(Some(master)),
            owner: Mutex::new(owner),
        };
        Ok((Arc::new(terminal), process, frames))
    }

    fn supervise(
        &self,
        process: Process,
        frames: mpsc::Receiver<Vec<u8>>,
        stop: mpsc::Receiver<()>,
    ) -> io::Result<i32> {
        let Process {
            mut tree,
            reader,
            writer,
        } = process;
        let stopping = AtomicBool::new(false);
        #[cfg(unix)]
        let stopped = AtomicBool::new(false);
        thread::scope(|scope| {
            let drain = scope.spawn(|| {
                read_output(
                    self,
                    reader,
                    #[cfg(unix)]
                    &stopped,
                )
            });
            let input = scope.spawn(|| write_input(writer, frames, &stopping));
            let mut poll = Ok(false);
            while let Err(mpsc::RecvTimeoutError::Timeout) = stop.recv_timeout(FRAME) {
                self.state.lock().unwrap().flush();
                poll = tree.exited();
                if !matches!(poll, Ok(false)) || drain.is_finished() || input.is_finished() {
                    break;
                }
            }
            stopping.store(true, Ordering::Release);
            self.input.lock().unwrap().take();
            let master = self.master.lock().unwrap().take().unwrap();
            let status = tree.terminate(&master);
            // Keep draining until ClosePseudoConsole returns and unblocks pending writes.
            drop(master);
            #[cfg(unix)]
            stopped.store(true, Ordering::Release);
            let written = input.join().expect("PTY writer panicked");
            let output = drain.join().expect("PTY reader panicked");
            self.state.lock().unwrap().flush();
            poll?;
            written?;
            output?;
            status
        })
    }
}

impl PtySessionManager {
    pub fn new(
        home: HitchHomePaths,
        registry: Arc<NodeAgentRegistry>,
        storage: Arc<Storage>,
    ) -> Self {
        if hitchd_acp::skills::sweep(&home).is_err() {
            eprintln!("Session skill cleanup failed");
        }
        if crate::brief::sweep(&home).is_err() {
            eprintln!("Handoff brief cleanup failed");
        }
        if let Err(error) = SystemPiMirror::sweep(&home) {
            eprintln!("System Pi startup cleanup failed: {error}");
        }
        let manager = Self {
            home,
            registry,
            storage,
            sessions: Arc::default(),
            exits: broadcast::channel(128).0,
        };
        if let Err(error) = manager.reconcile() {
            eprintln!("PTY startup reconciliation failed: {error}");
        }
        manager
    }

    fn expired(&self, ended_at_ms: i64, now: i64) -> bool {
        if ended_at_ms == 0 {
            return true;
        }
        let retention = self
            .registry
            .config()
            .terminal_and_surface
            .exited_retention_secs;
        now.saturating_sub(ended_at_ms).max(0) as u64 >= retention.saturating_mul(1000)
    }

    fn reconcile(&self) -> Result<(), PtyError> {
        let now = now_ms();
        for record in self.storage.list_pty_sessions(None, false)? {
            let ended = match record.status {
                PtySessionStatus::Running => {
                    // A lost process has no known exit time. Never start a new retention window.
                    self.storage
                        .mark_pty_session_exited(&record.pty_id, None, 0)?;
                    continue;
                }
                PtySessionStatus::Exited { ended_at_ms, .. } => ended_at_ms,
            };
            if self.expired(ended, now) {
                self.storage.delete_pty_session(&record.pty_id)?;
            }
        }
        Ok(())
    }

    /// Recovered sessions have no in-memory timer. Check their deadline on each diff.
    pub fn is_session_accessible_for_diff(&self, pty_id: &PtySessionId) -> Result<bool, PtyError> {
        let Some(record) = self.storage.get_pty_session(pty_id)? else {
            return Ok(false);
        };
        Ok(match record.status {
            PtySessionStatus::Running => self.sessions.lock().unwrap().contains_key(pty_id),
            PtySessionStatus::Exited { ended_at_ms, .. } => !self.expired(ended_at_ms, now_ms()),
        })
    }

    fn session(&self, id: &PtySessionId) -> Result<Arc<LivePtyHandle>, PtyError> {
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or(PtyError::NotFound)
    }

    fn local(&self, id: &NodeId) -> Result<(), PtyError> {
        if id.0 != self.registry.config().node_id {
            return Err(PtyError::Invalid("wrong target node"));
        }
        Ok(())
    }

    pub async fn spawn(
        &self,
        request: PtySpawnRequest,
        client_id: &str,
    ) -> Result<PtySessionSummary, PtyError> {
        self.spawn_inner(request, Some(client_id.to_owned()), None)
            .await
            .map(|(session, _)| session)
    }

    pub async fn export_excerpt(
        &self,
        id: &PtySessionId,
        max_chars: Option<u32>,
        redactor: SecretRedactor,
    ) -> Result<(String, bool), PtyError> {
        if !self.is_session_accessible_for_diff(id)? {
            return Err(PtyError::NotFound);
        }
        let handle = self.session(id)?;
        let (bytes, end) = handle.terminal.state.lock().unwrap().ring.preview_tail();
        Ok(spawn_blocking(move || crate::ring::excerpt(&bytes, end, max_chars, &redactor)).await?)
    }

    pub async fn spawn_handoff(
        &self,
        request: PtySpawnRequest,
        brief: String,
    ) -> Result<(PtySessionSummary, String), PtyError> {
        if !matches!(&request.session_kind, PtySessionKind::AgentTuiWorker { extra_args, .. } if extra_args.is_empty())
        {
            return Err(PtyError::Invalid(
                "Expected an interactive TUI without extra arguments",
            ));
        }
        let (session, path) = self.spawn_inner(request, None, Some(brief)).await?;
        Ok((session, path.expect("brief created before TUI launch")))
    }

    async fn spawn_inner(
        &self,
        request: PtySpawnRequest,
        owner: Option<String>,
        brief: Option<String>,
    ) -> Result<(PtySessionSummary, Option<String>), PtyError> {
        self.local(&request.target_node_id)?;
        let initial = size(request.initial_cols, request.initial_rows)?;
        let lease = match &request.session_kind {
            PtySessionKind::PlainShell { .. } => None,
            PtySessionKind::AgentTuiWorker { adapter, .. } => {
                Some(self.registry.acquire_session(adapter)?)
            }
        };
        let session_id = Uuid::now_v7();
        let id = PtySessionId(session_id.to_string());
        let config = self.registry.config();
        let cwd = match request.cwd.as_deref() {
            Some(path) if Path::new(path).is_absolute() => PathBuf::from(path),
            Some(_) => return Err(PtyError::Invalid("工作目录必须是绝对路径。")),
            None if request.create_new_worktree => {
                return Err(PtyError::Invalid(
                    "创建工作树时请选择 Git 仓库作为工作目录。",
                ));
            }
            None => tui_launcher::user_home()?,
        };
        let cwd = if request.create_new_worktree {
            let root = Path::new(&config.worktree_root);
            let worktree_root = match root.strip_prefix("~") {
                Ok(relative) => tui_launcher::user_home()?.join(relative),
                Err(_) => root.to_owned(),
            };
            WorktreeManager {
                source: cwd,
                worktree_root,
                setup_timeout: Duration::from_secs(120),
                redactor: SecretRedactor::default(),
            }
            .prepare_worktree(&id.0, &[], &[], |_| {})
            .await?
        } else {
            cwd
        };
        let home = self.home.clone();
        let storage = self.storage.clone();
        let exits = self.exits.clone();
        let retention = config.terminal_and_surface.exited_retention_secs;
        let (summary, handle, brief_path) = spawn_blocking(move || -> Result<_, PtyError> {
            let settings = &config.terminal_and_surface;
            let (mut command, mirror, display_program) =
                tui_launcher::launch(&request, &cwd, &home, settings, lease.as_ref())?;
            let brief = brief
                .map(|text| crate::brief::write(&home, &cwd, &text))
                .transpose()?;
            let brief_path = brief.as_ref().map(|(_, name)| name.clone());
            let skills = if let PtySessionKind::AgentTuiWorker {
                adapter,
                extra_args,
                ..
            } = &request.session_kind
            {
                let dir = hitchd_acp::skills::session(
                    &home,
                    session_id,
                    *adapter == hitchd_protocol::AdapterKind::Claude,
                )?;
                tui_launcher::guide(
                    &mut command,
                    adapter,
                    dir.path(),
                    brief.as_ref().map(|(p, _)| p.as_ref()),
                    extra_args,
                );
                Some(dir)
            } else {
                None
            };
            let record = PtySessionRecord {
                pty_id: id.clone(),
                origin_node_id: request.target_node_id.clone(),
                session_kind: match &request.session_kind {
                    PtySessionKind::PlainShell { .. } => PtySessionType::PlainShell,
                    PtySessionKind::AgentTuiWorker { adapter, .. } => {
                        PtySessionType::AgentTuiWorker(adapter.clone())
                    }
                },
                project_id: request.project_id.clone(),
                mount_id: request.mount_id.clone(),
                issue_id: request.issue_id,
                title: request.title.unwrap_or_else(|| display_program.clone()),
                cwd: cwd.to_string_lossy().into_owned(),
                command_line: display_program,
                cols: initial.cols,
                rows: initial.rows,
                status: PtySessionStatus::Running,
                transcript_path: None,
                created_at_ms: now_ms(),
            };
            let summary = PtySessionSummary {
                pty_id: id.clone(),
                origin_node_id: request.target_node_id,
                session_kind: request.session_kind,
                title: record.title.clone(),
                project_id: request.project_id,
                mount_id: request.mount_id,
                cwd: record.cwd.clone(),
                cols: initial.cols,
                rows: initial.rows,
                current_byte_offset: 0,
                running: true,
                exit_code: None,
            };
            let (terminal, process, frames) = Terminal::open(
                command,
                mirror,
                initial,
                settings.scrollback_ring_bytes,
                summary.clone(),
                owner,
            )
            .map_err(|err| tui_launcher::launch_error(&summary.session_kind, err.kind()))?;
            let (stop, requests) = mpsc::sync_channel(1);
            let (finished, done) = watch::channel(None);
            let handle = LivePtyHandle {
                terminal: terminal.clone(),
                stop,
                done,
            };
            if let Err(error) = storage.upsert_pty_session(&record) {
                drop(handle);
                terminal.supervise(process, frames, requests)?;
                return Err(error.into());
            }
            spawn_blocking(move || {
                let status = terminal.supervise(process, frames, requests);
                drop(skills);
                drop(brief);
                drop(lease);
                let mirror = terminal.state.lock().unwrap().mirror.take();
                let cleanup = mirror.map(SystemPiMirror::close).transpose();
                let code = status.as_ref().ok().copied();
                let saved = storage.mark_pty_session_exited(&id, code, now_ms());
                let mut state = terminal.state.lock().unwrap();
                state.summary.running = false;
                state.summary.exit_code = code;
                state.output.take();
                let _ = exits.send(PtyExitedNotification {
                    reason: None,
                    origin_node_id: record.origin_node_id,
                    pty_id: id,
                    exit_code: code,
                });
                let result = status
                    .and(cleanup)
                    .map_err(PtyError::from)
                    .and(saved.map_err(PtyError::from))
                    .map(|_| code);
                if let Err(error) = &result {
                    eprintln!("PTY shutdown failed: {error}");
                }
                finished.send_replace(Some(result.map_err(|error| error.to_string())));
            });
            Ok((summary, Arc::new(handle), brief_path))
        })
        .await??;
        let id = summary.pty_id.clone();
        let mut done = handle.done.clone();
        self.sessions.lock().unwrap().insert(id.clone(), handle);
        let sessions = Arc::downgrade(&self.sessions);
        let storage = Arc::downgrade(&self.storage);
        tokio::spawn(async move {
            if done
                .wait_for(Option::is_some)
                .await
                .is_ok_and(|r| matches!(&*r, Some(Ok(_))))
            {
                tokio::time::sleep(Duration::from_secs(retention)).await;
                if let Some(sessions) = sessions.upgrade() {
                    sessions.lock().unwrap().remove(&id);
                    if let Some(storage) = storage.upgrade() {
                        spawn_blocking(move || {
                            if let Err(error) = storage.delete_pty_session(&id) {
                                eprintln!("PTY retention cleanup failed: {error}");
                            }
                        });
                    }
                }
            }
        });
        Ok((summary, brief_path))
    }

    pub async fn list(&self, params: PtyListParams) -> Result<Vec<PtySessionSummary>, PtyError> {
        self.local(&params.target_node_id)?;
        Ok(self
            .sessions
            .lock()
            .unwrap()
            .values()
            .filter_map(|session| {
                let state = session.terminal.state.lock().unwrap();
                let summary = &state.summary;
                let matches = params
                    .project_id
                    .as_ref()
                    .is_none_or(|id| summary.project_id.as_ref() == Some(id))
                    && (!params.running_only.unwrap_or(false) || summary.running);
                matches.then(|| summary.clone())
            })
            .collect())
    }

    pub async fn attach(
        &self,
        params: PtyAttachParams,
        _client_id: &str,
    ) -> Result<PtyAttachStream, PtyError> {
        self.local(&params.target_node_id)?;
        let handle = self.session(&params.pty_id)?;
        // Snapshot and subscription are atomic with respect to State::flush.
        let state = handle.terminal.state.lock().unwrap();
        let (snapshot_bytes, current_byte_offset) = state.ring.slice_since(params.last_byte_offset);
        let summary = &state.summary;
        Ok(PtyAttachStream {
            pty_id: params.pty_id,
            snapshot_bytes,
            current_byte_offset,
            cols: summary.cols,
            rows: summary.rows,
            running: summary.running,
            exit_code: summary.exit_code,
            output_rx: state
                .output
                .as_ref()
                .map_or_else(|| broadcast::channel(1).1, broadcast::Sender::subscribe),
        })
    }

    pub async fn detach(&self, pty_id: &PtySessionId, client_id: &str) -> Result<(), PtyError> {
        let handle = self.session(pty_id)?;
        let mut owner = handle.terminal.owner.lock().unwrap();
        if owner.as_deref() == Some(client_id) {
            *owner = None;
        }
        Ok(())
    }

    pub async fn write_input(
        &self,
        pty_id: &PtySessionId,
        client_id: &str,
        data: &[u8],
    ) -> Result<(), PtyError> {
        let handle = self.session(pty_id)?;
        if data.len() > MAX_INPUT_BYTES {
            return Err(PtyError::InputBackpressure);
        }
        let input = handle.terminal.input.lock().unwrap();
        let sender = input.as_ref().ok_or(PtyError::Exited)?;
        sender.try_send(data.to_vec()).map_err(|err| match err {
            mpsc::TrySendError::Full(_) => PtyError::InputBackpressure,
            mpsc::TrySendError::Disconnected(_) => PtyError::Exited,
        })?;
        *handle.terminal.owner.lock().unwrap() = Some(client_id.to_owned());
        Ok(())
    }

    pub async fn resize(
        &self,
        params: PtyResizeParams,
        client_id: &str,
    ) -> Result<PtyResizeResult, PtyError> {
        self.local(&params.target_node_id)?;
        let handle = self.session(&params.pty_id)?;
        let client = client_id.to_owned();
        let size = size(params.cols, params.rows)?;
        let storage = self.storage.clone();
        spawn_blocking(move || {
            handle.terminal.resize_arbitrated(
                &params.pty_id,
                client,
                size,
                params.take_control.unwrap_or(false),
                &storage,
            )
        })
        .await?
    }

    pub async fn kill(&self, pty_id: &PtySessionId) -> Result<PtyKillResult, PtyError> {
        let handle = self.session(pty_id)?;
        Self::stop_and_wait(pty_id, &handle).await
    }

    async fn stop_and_wait(
        pty_id: &PtySessionId,
        handle: &LivePtyHandle,
    ) -> Result<PtyKillResult, PtyError> {
        let mut done = handle.done.clone();
        // Concurrent kills and natural exit share one completion result.
        let _ = handle.stop.try_send(());
        let result = done
            .wait_for(Option::is_some)
            .await
            .map_err(|_| PtyError::Shutdown("supervisor stopped".into()))?;
        let exit_code = result
            .as_ref()
            .unwrap()
            .clone()
            .map_err(PtyError::Shutdown)?;
        Ok(PtyKillResult {
            pty_id: pty_id.clone(),
            exit_code,
        })
    }

    pub async fn remove(
        &self,
        pty_id: &PtySessionId,
        force: bool,
    ) -> Result<PtyRemoveResult, PtyError> {
        if let Ok(handle) = self.session(pty_id) {
            if !force && handle.terminal.state.lock().unwrap().summary.running {
                return Err(PtyError::Running);
            }
            Self::stop_and_wait(pty_id, &handle).await?;
        }
        let storage = self.storage.clone();
        let sessions = self.sessions.clone();
        let id = pty_id.clone();
        spawn_blocking(move || {
            let mut sessions = sessions.lock().unwrap();
            // Restart can leave retained metadata without a live handle.
            let record = storage.get_pty_session(&id)?;
            if matches!(
                record.as_ref().map(|r| &r.status),
                Some(PtySessionStatus::Running)
            ) {
                return Err(PtyError::Running);
            }
            storage.delete_pty_session(&id)?;
            let removed = sessions.remove(&id).is_some() || record.is_some();
            Ok(PtyRemoveResult {
                pty_id: id,
                removed,
            })
        })
        .await?
    }

    pub fn subscribe_exits(&self) -> broadcast::Receiver<PtyExitedNotification> {
        self.exits.subscribe()
    }
}
