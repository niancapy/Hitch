#[cfg(unix)]
use crate::unix::ProcessTree;
#[cfg(windows)]
use crate::windows::ProcessTree;
use crate::{PtyError, PtyRingBuffer, tui_launcher};
use hitchd_acp::{config::HitchHomePaths, registry::NodeAgentRegistry};
use hitchd_protocol::*;
use hitchd_storage::{PtySessionRecord, PtySessionStatus, PtySessionType, SecretRedactor, Storage};
use hitchd_workspace::WorktreeManager;
use portable_pty::{Child, MasterPty, PtySize, native_pty_system};
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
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
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    viewport: Mutex<Viewport>,
}

struct Process {
    child: Box<dyn Child + Send + Sync>,
    tree: ProcessTree,
    reader: Box<dyn Read + Send>,
}

struct Viewport {
    master: Option<Box<dyn MasterPty + Send>>,
    owner: Option<String>,
}

struct State {
    summary: PtySessionSummary,
    ring: PtyRingBuffer,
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

fn read_output(terminal: &Terminal, mut reader: Box<dyn Read + Send>) -> io::Result<()> {
    let mut buffer = [0; FRAME_BYTES];
    #[cfg(windows)]
    let mut initial = true;
    loop {
        let count = match reader.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(count) => count,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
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
        let mut viewport = self.viewport.lock().unwrap();
        let master = viewport.master.as_ref().ok_or(PtyError::Exited)?;
        let is_controller =
            take_control || viewport.owner.as_ref().is_none_or(|owner| owner == &client);
        if is_controller {
            master.resize(size).map_err(io::Error::other)?;
            viewport.owner = Some(client);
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
        initial: PtySize,
        capacity: usize,
        summary: PtySessionSummary,
        owner: String,
    ) -> io::Result<(Arc<Self>, Process)> {
        let ring = PtyRingBuffer::new(capacity);
        let mut tree = ProcessTree::new()?;
        let pair = native_pty_system()
            .openpty(initial)
            .map_err(io::Error::other)?;
        let reader = pair.master.try_clone_reader().map_err(io::Error::other)?;
        let writer = pair.master.take_writer().map_err(io::Error::other)?;
        let mut child = pair.slave.spawn_command(command);
        let bound = match &mut child {
            Ok(child) => tree.bind(&**child),
            Err(_) => Ok(()),
        };
        // INHERIT_CURSOR also needs a reply on spawn failure before closing ConPTY.
        #[cfg(windows)]
        let (writer, bound) = {
            let mut writer = writer;
            let reply = writer.write_all(b"\x1b[1;1R");
            (writer, bound.and(reply))
        };
        let mut child = child.map_err(io::Error::other)?;
        if let Err(error) = bound {
            child.kill()?;
            child.wait()?;
            return Err(error);
        }
        drop(pair.slave);
        let terminal = Self {
            state: Mutex::new(State {
                summary,
                ring,
                pending: Vec::new(),
                output: Some(broadcast::channel(QUEUE).0),
            }),
            writer: Mutex::new(Some(writer)),
            viewport: Mutex::new(Viewport {
                master: Some(pair.master),
                owner: Some(owner),
            }),
        };
        Ok((
            Arc::new(terminal),
            Process {
                child,
                tree,
                reader,
            },
        ))
    }

    fn supervise(&self, process: Process, stop: mpsc::Receiver<()>) -> io::Result<i32> {
        let Process {
            mut child,
            tree,
            reader,
        } = process;
        thread::scope(|scope| {
            let drain = scope.spawn(|| read_output(self, reader));
            let mut poll = Ok(None);
            while let Err(mpsc::RecvTimeoutError::Timeout) = stop.recv_timeout(FRAME) {
                self.state.lock().unwrap().flush();
                poll = child.try_wait();
                if !matches!(poll, Ok(None)) || drain.is_finished() {
                    break;
                }
            }
            // Keep draining on a separate thread until ClosePseudoConsole returns.
            let mut viewport = self.viewport.lock().unwrap();
            let master = viewport.master.take().unwrap();
            drop(viewport);
            let stopped = tree.terminate(&mut *child, &*master);
            self.writer.lock().unwrap().take();
            let status = child.wait();
            drop(master);
            let output = drain.join().expect("PTY reader panicked");
            self.state.lock().unwrap().flush();
            stopped?;
            poll?;
            output?;
            Ok(status?.exit_code() as i32)
        })
    }
}

impl PtySessionManager {
    pub fn new(
        home: HitchHomePaths,
        registry: Arc<NodeAgentRegistry>,
        storage: Arc<Storage>,
    ) -> Self {
        Self {
            home,
            registry,
            storage,
            sessions: Arc::default(),
            exits: broadcast::channel(128).0,
        }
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
        self.local(&request.target_node_id)?;
        let initial = size(request.initial_cols, request.initial_rows)?;
        let lease = match &request.session_kind {
            PtySessionKind::PlainShell { .. } => None,
            PtySessionKind::AgentTuiWorker { adapter, .. } => {
                Some(self.registry.acquire_session(adapter)?)
            }
        };
        let id = PtySessionId(Uuid::now_v7().to_string());
        let config = self.registry.config();
        let cwd = match request.cwd.as_deref() {
            Some(path) if Path::new(path).is_absolute() => PathBuf::from(path),
            Some(_) => return Err(PtyError::Invalid("absolute cwd required")),
            None if request.create_new_worktree => {
                return Err(PtyError::Invalid("repository cwd required"));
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
        let owner = client_id.to_owned();
        let retention = config.terminal_and_surface.exited_retention_secs;
        let (summary, handle) = spawn_blocking(move || -> Result<_, PtyError> {
            let settings = &config.terminal_and_surface;
            let (command, mirror) =
                tui_launcher::launch(&request, &cwd, &home, settings, lease.as_ref())?;
            let program = Path::new(&command.get_argv()[0])
                .file_name()
                .ok_or(PtyError::Invalid("missing command"))?
                .to_string_lossy()
                .into_owned();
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
                title: request.title.unwrap_or_else(|| program.clone()),
                cwd: cwd.to_string_lossy().into_owned(),
                command_line: program,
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
            #[cfg(windows)]
            let command = crate::windows::resolve_command(command)?;
            let (terminal, process) = Terminal::open(
                command,
                initial,
                settings.scrollback_ring_bytes,
                summary.clone(),
                owner,
            )?;
            let (stop, requests) = mpsc::sync_channel(1);
            let (finished, done) = watch::channel(None);
            let handle = LivePtyHandle {
                terminal: terminal.clone(),
                stop,
                done,
            };
            if let Err(error) = storage.upsert_pty_session(&record) {
                drop(handle);
                terminal.supervise(process, requests)?;
                return Err(error.into());
            }
            spawn_blocking(move || {
                let status = terminal.supervise(process, requests);
                drop(lease);
                let cleanup = mirror.map(tempfile::TempDir::close).transpose();
                let code = status.as_ref().ok().copied();
                let saved = storage.mark_pty_session_exited(&id, code, now_ms());
                let mut state = terminal.state.lock().unwrap();
                state.summary.running = false;
                state.summary.exit_code = code;
                state.output.take();
                let _ = exits.send(PtyExitedNotification {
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
            Ok((summary, Arc::new(handle)))
        })
        .await??;
        let id = summary.pty_id.clone();
        let mut done = handle.done.clone();
        self.sessions.lock().unwrap().insert(id.clone(), handle);
        let sessions = Arc::downgrade(&self.sessions);
        let storage = Arc::downgrade(&self.storage);
        tokio::spawn(async move {
            if done.wait_for(Option::is_some).await.is_ok() {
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
        Ok(summary)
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
        let client = client_id.to_owned();
        spawn_blocking(move || {
            let mut viewport = handle.terminal.viewport.lock().unwrap();
            if viewport.owner.as_deref() == Some(&client) {
                viewport.owner = None;
            }
        })
        .await?;
        Ok(())
    }

    pub async fn write_input(
        &self,
        pty_id: &PtySessionId,
        client_id: &str,
        data: &[u8],
    ) -> Result<(), PtyError> {
        let terminal = self.session(pty_id)?.terminal.clone();
        let client = client_id.to_owned();
        let bytes = data.to_vec();
        spawn_blocking(move || {
            let mut lock = terminal.writer.lock().unwrap();
            let writer = lock.as_mut().ok_or(PtyError::Exited)?;
            writer.write_all(&bytes)?;
            writer.flush()?;
            terminal.viewport.lock().unwrap().owner = Some(client);
            Ok(())
        })
        .await?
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

    pub fn subscribe_exits(&self) -> broadcast::Receiver<PtyExitedNotification> {
        self.exits.subscribe()
    }
}
