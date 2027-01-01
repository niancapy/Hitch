//! Managed JSONL and command processes. A child owns its whole job or process
//! group until exit. Reaping the leader also stops descendants holding pipes.

use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Output, Stdio};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::time::timeout;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[derive(Debug, thiserror::Error)]
pub enum ProcessCageError {
    #[error("process I/O failed: {0}")]
    Io(#[from] io::Error),
    #[error("process timed out after {0:?}")]
    Timeout(Duration),
    #[error("Linux Bubblewrap sandbox unavailable: requires Linux and bwrap on PATH")]
    SandboxUnavailable,
    #[cfg(windows)]
    #[error("Windows job operation {operation} failed: {source}")]
    Job {
        operation: &'static str,
        source: io::Error,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum StdioMode {
    #[default]
    Piped,
    Null,
    Inherit,
}

impl From<StdioMode> for Stdio {
    fn from(mode: StdioMode) -> Self {
        match mode {
            StdioMode::Piped => Stdio::piped(),
            StdioMode::Null => Stdio::null(),
            StdioMode::Inherit => Stdio::inherit(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum OsSandboxPolicy {
    #[default]
    Disabled,
    LinuxBubblewrap {
        workspace_root: PathBuf,
        extra_ro_binds: Vec<PathBuf>,
    },
}

#[derive(Clone)]
pub struct ManagedCommandSpec {
    pub program: OsString,
    pub args: Vec<OsString>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<OsString, OsString>,
    pub env_remove: Vec<OsString>,
    pub stdin: StdioMode,
    pub stdout: StdioMode,
    pub stderr: StdioMode,
    pub allow_gui_window: bool,
    pub os_sandbox: OsSandboxPolicy,
    pub graceful_shutdown_timeout: Duration,
}

impl ManagedCommandSpec {
    pub fn new(program: impl Into<OsString>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            env_remove: Vec::new(),
            stdin: StdioMode::Piped,
            stdout: StdioMode::Piped,
            stderr: StdioMode::Piped,
            allow_gui_window: false,
            os_sandbox: OsSandboxPolicy::Disabled,
            graceful_shutdown_timeout: Duration::from_secs(3),
        }
    }

    pub fn arg(mut self, arg: impl Into<OsString>) -> Self {
        self.args.push(arg.into());
        self
    }

    pub fn args(mut self, args: impl IntoIterator<Item = impl Into<OsString>>) -> Self {
        self.args.extend(args.into_iter().map(Into::into));
        self
    }

    pub fn cwd(mut self, cwd: impl Into<PathBuf>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    pub fn env(mut self, key: impl Into<OsString>, value: impl Into<OsString>) -> Self {
        let key = key.into();
        self.env_remove.retain(|name| name != &key);
        self.env.insert(key, value.into());
        self
    }

    pub fn env_remove(mut self, key: impl Into<OsString>) -> Self {
        let key = key.into();
        self.env.remove(&key);
        self.env_remove.push(key);
        self
    }

    // Desktop includes this module via #[path] but never launches agents.
    #[allow(dead_code)]
    pub(crate) fn agent(self) -> Self {
        self.env_remove("HITCH_CLI_TOKEN")
            .env_remove("HITCH_WORKER_MCP_TICKET")
            .env("HITCH_AGENT_CONTEXT", "1")
    }

    pub fn stdin(mut self, mode: StdioMode) -> Self {
        self.stdin = mode;
        self
    }

    pub fn stdout(mut self, mode: StdioMode) -> Self {
        self.stdout = mode;
        self
    }

    pub fn stderr(mut self, mode: StdioMode) -> Self {
        self.stderr = mode;
        self
    }

    pub fn allow_gui_window(mut self, allow: bool) -> Self {
        self.allow_gui_window = allow;
        self
    }

    pub fn os_sandbox(mut self, policy: OsSandboxPolicy) -> Self {
        self.os_sandbox = policy;
        self
    }

    pub fn graceful_shutdown_timeout(mut self, duration: Duration) -> Self {
        self.graceful_shutdown_timeout = duration;
        self
    }
}

pub fn effective_windows_creation_flags(allow_gui_window: bool) -> u32 {
    #[cfg(windows)]
    use crate::BACKGROUND_CREATION_FLAGS;
    #[cfg(not(windows))]
    const BACKGROUND_CREATION_FLAGS: u32 = 0x0800_0000;
    if allow_gui_window {
        0
    } else {
        BACKGROUND_CREATION_FLAGS
    }
}

pub fn default_utf8_env() -> &'static [(&'static str, &'static str)] {
    &[
        ("PYTHONUTF8", "1"),
        ("PYTHONIOENCODING", "utf-8"),
        ("LANG", "C.UTF-8"),
    ]
}

pub fn build_bwrap_command(
    program: &OsStr,
    args: &[OsString],
    workspace_root: &Path,
    extra_ro_binds: &[PathBuf],
) -> (OsString, Vec<OsString>) {
    let mut wrapped = Vec::from(
        [
            "--die-with-parent",
            "--unshare-pid",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            "--tmpfs",
            "/tmp",
            "--ro-bind",
            "/usr",
            "/usr",
            "--ro-bind",
            "/etc",
            "/etc",
        ]
        .map(OsString::from),
    );
    for path in ["/bin", "/sbin", "/lib", "/lib64"] {
        wrapped.extend(["--ro-bind-try", path, path].map(OsString::from));
    }
    wrapped.extend([
        "--bind".into(),
        workspace_root.into(),
        workspace_root.into(),
    ]);
    for path in extra_ro_binds {
        wrapped.extend(["--ro-bind".into(), path.into(), path.into()]);
    }
    wrapped.extend(["--".into(), program.into()]);
    wrapped.extend_from_slice(args);
    ("bwrap".into(), wrapped)
}

pub struct ManagedChild {
    child: Child,
    #[cfg(windows)]
    job: Option<std::os::windows::io::OwnedHandle>,
    #[cfg(unix)]
    pgid: Option<nix::unistd::Pid>,
    #[cfg(unix)]
    watch: Option<unix::ParentWatch>,
    #[cfg(unix)]
    grace: Duration,
}

impl ManagedChild {
    pub fn spawn(spec: ManagedCommandSpec) -> Result<Self, ProcessCageError> {
        let mut command = match &spec.os_sandbox {
            OsSandboxPolicy::Disabled => {
                let mut command = Command::new(&spec.program);
                command.args(&spec.args);
                if let Some(cwd) = &spec.cwd {
                    command.current_dir(cwd);
                }
                command
            }
            OsSandboxPolicy::LinuxBubblewrap {
                workspace_root,
                extra_ro_binds,
            } => {
                if !cfg!(target_os = "linux") {
                    return Err(ProcessCageError::SandboxUnavailable);
                }
                let (program, args) =
                    build_bwrap_command(&spec.program, &spec.args, workspace_root, extra_ro_binds);
                let mut command = Command::new(program);
                command
                    .arg("--chdir")
                    .arg(spec.cwd.as_ref().unwrap_or(workspace_root))
                    .args(args);
                command
            }
        };
        command
            .stdin(spec.stdin)
            .stdout(spec.stdout)
            .stderr(spec.stderr)
            .kill_on_drop(true)
            .envs(default_utf8_env().iter().copied())
            .envs(&spec.env);
        for key in &spec.env_remove {
            command.env_remove(key);
        }
        // Inherited credentials and slot overrides must both be removed.
        command.env_remove("HITCH_CLI_TOKEN");
        Self::launch(command, &spec)
    }

    pub fn pid(&self) -> Option<u32> {
        self.child.id()
    }

    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }

    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    pub fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.child.stderr.take()
    }

    pub fn try_wait(&mut self) -> Result<Option<ExitStatus>, ProcessCageError> {
        let status = self.child.try_wait()?;
        if status.is_some() {
            self.close_tree()?;
        }
        Ok(status)
    }

    pub async fn wait(&mut self) -> Result<ExitStatus, ProcessCageError> {
        let status = self.child.wait().await?;
        self.close_tree()?;
        Ok(status)
    }

    pub async fn wait_with_output(mut self) -> Result<Output, ProcessCageError> {
        self.capture().await
    }

    pub async fn wait_with_output_timeout(
        mut self,
        limit: Duration,
    ) -> Result<Output, ProcessCageError> {
        match timeout(limit, self.capture()).await {
            Ok(result) => result,
            Err(_) => {
                self.force_kill()?;
                self.wait().await?;
                Err(ProcessCageError::Timeout(limit))
            }
        }
    }

    async fn capture(&mut self) -> Result<Output, ProcessCageError> {
        async fn read(pipe: Option<impl AsyncRead + Unpin>) -> Result<Vec<u8>, ProcessCageError> {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                pipe.read_to_end(&mut bytes).await?;
            }
            Ok(bytes)
        }

        let stdout = self.take_stdout();
        let stderr = self.take_stderr();
        let (status, stdout, stderr) = tokio::try_join!(self.wait(), read(stdout), read(stderr))?;
        Ok(Output {
            status,
            stdout,
            stderr,
        })
    }
}

pub async fn spawn_and_capture(
    spec: ManagedCommandSpec,
    timeout: Duration,
) -> Result<Output, ProcessCageError> {
    ManagedChild::spawn(spec)?
        .wait_with_output_timeout(timeout)
        .await
}
