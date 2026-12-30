use crate::PtyError;
use hitchd_acp::{
    config::{HitchHomePaths, SystemPiMirror, TerminalAndSurfaceConfig},
    process_cage::ManagedCommandSpec,
    registry::ActiveSessionLease,
};
use hitchd_protocol::{AdapterKind, PtySessionKind, PtySpawnRequest};
use portable_pty::CommandBuilder;
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

#[cfg(windows)]
fn shell() -> PathBuf {
    ["pwsh.exe", "powershell.exe"]
        .into_iter()
        .find_map(|name| which::which(name).ok())
        .unwrap_or_else(|| "cmd.exe".into())
}

#[cfg(unix)]
fn shell() -> PathBuf {
    env::var_os("SHELL")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            if Path::new("/bin/zsh").is_file() {
                "/bin/zsh"
            } else {
                "/bin/bash"
            }
            .into()
        })
}

fn program(adapter: &AdapterKind, home: &HitchHomePaths) -> Result<PathBuf, PtyError> {
    Ok(match adapter {
        AdapterKind::Codex => "codex".into(),
        AdapterKind::Antigravity => "agy".into(),
        AdapterKind::Claude => "claude".into(),
        AdapterKind::BuiltinPi => home
            .builtin_pi_agent_dir()
            .parent()
            .unwrap()
            .join("node_modules/.bin/pi"),
        AdapterKind::SystemPi => "pi".into(),
        AdapterKind::Omp => "omp".into(),
        AdapterKind::CustomAcp { .. } => return Err(PtyError::Invalid("unsupported TUI adapter")),
    })
}

pub(super) fn user_home() -> io::Result<PathBuf> {
    env::home_dir().ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "missing user home"))
}

pub(super) fn launch(
    request: &PtySpawnRequest,
    cwd: &Path,
    home: &HitchHomePaths,
    config: &TerminalAndSurfaceConfig,
    lease: Option<&ActiveSessionLease>,
) -> Result<(CommandBuilder, Option<SystemPiMirror>), PtyError> {
    if !cwd.metadata()?.is_dir() {
        return Err(PtyError::Invalid("cwd must be a directory"));
    }
    let mut mirror = None;
    let mut cmd = match &request.session_kind {
        PtySessionKind::PlainShell { shell_override } => {
            let path = shell_override
                .as_deref()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    (!config.default_shell.is_empty()).then_some(config.default_shell.as_str())
                })
                .map(PathBuf::from)
                .unwrap_or_else(shell);
            let mut cmd = CommandBuilder::new(path);
            cmd.args(&config.default_shell_args);
            #[cfg(unix)]
            if config.default_shell_args.is_empty() {
                cmd.arg("-l");
            }
            cmd
        }
        PtySessionKind::AgentTuiWorker {
            adapter,
            model,
            effort,
            extra_args,
        } => {
            let slot = &lease.unwrap().slot.config;
            let mut configured = slot.tui_command.as_deref().filter(|s| !s.is_empty());
            if matches!(
                adapter,
                AdapterKind::BuiltinPi | AdapterKind::SystemPi | AdapterKind::Omp
            ) {
                configured =
                    configured.or_else(|| slot.binary_path.as_deref().filter(|s| !s.is_empty()));
                if slot.tui_extra_args.iter().chain(extra_args).any(|arg| {
                    matches!(
                        arg.split('=').next(),
                        Some("--session" | "--session-dir" | "--agent-dir")
                    )
                }) {
                    return Err(PtyError::Invalid("Session paths are managed by Hitch"));
                }
            }
            let executable = match configured {
                Some(command) => PathBuf::from(command),
                None => program(adapter, home)?,
            };
            let mut cmd = CommandBuilder::new(executable);
            for (key, value) in &slot.extra_env {
                let name = key.to_ascii_uppercase();
                if !name.starts_with("HITCH_")
                    && !matches!(
                        name.as_str(),
                        "PI_CODING_AGENT_DIR" | "PI_CODING_AGENT_SESSION_DIR" | "PI_PACKAGE_DIR"
                    )
                {
                    cmd.env(key, value);
                }
            }
            cmd.args(&slot.tui_extra_args);
            match adapter {
                AdapterKind::BuiltinPi => {
                    let dir = std::path::absolute(home.builtin_pi_agent_dir())?;
                    fs::create_dir_all(&dir)?;
                    cmd.env("PI_CODING_AGENT_DIR", &dir);
                    cmd.env("PI_CODING_AGENT_SESSION_DIR", dir.join("sessions"));
                }
                AdapterKind::Omp => {
                    cmd.env_remove("PI_CODING_AGENT_DIR");
                    cmd.env_remove("PI_CODING_AGENT_SESSION_DIR");
                    cmd.arg("--no-session");
                }
                AdapterKind::SystemPi => {
                    let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
                    let mut spec = ManagedCommandSpec::new(&cmd.get_argv()[0]).cwd(cwd);
                    if let Some((key, value)) = slot
                        .extra_env
                        .iter()
                        .find(|(key, _)| key.eq_ignore_ascii_case(home_key))
                    {
                        spec = spec.env(key, value);
                    }
                    mirror = Some(SystemPiMirror::prepare(
                        home,
                        &mut spec,
                        cmd.get_env("PATH"),
                    )?);
                    cmd.get_argv_mut()[0] = spec.program;
                    cmd.env_remove("PI_MANAGED_INSTALL_ROOT");
                    for (key, value) in spec.env {
                        cmd.env(key, value);
                    }
                    cmd.arg("--no-session");
                }
                _ => {}
            }
            if let Some(model) = model {
                cmd.args(["--model", model]);
            }
            if let Some(effort) = effort {
                match adapter {
                    AdapterKind::Codex => {
                        cmd.arg("-c");
                        cmd.arg(format!("model_reasoning_effort={effort}"));
                    }
                    AdapterKind::BuiltinPi | AdapterKind::SystemPi | AdapterKind::Omp => {
                        cmd.args(["--thinking", effort])
                    }
                    _ => cmd.args(["--effort", effort]),
                }
            }
            cmd.args(extra_args);
            cmd
        }
    };
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("LANG", "en_US.UTF-8");
    #[cfg(windows)]
    cmd.env("PYTHONUTF8", "1");
    cmd.env("HITCH_HOME", home.state_sqlite().parent().unwrap());
    cmd.env_remove("HITCH_PROJECT_ID");
    cmd.env_remove("HITCH_MOUNT_ID");
    if let Some(project) = &request.project_id {
        cmd.env("HITCH_PROJECT_ID", &project.0);
    }
    if let Some(mount) = &request.mount_id {
        cmd.env("HITCH_MOUNT_ID", &mount.0);
    }
    Ok((cmd, mirror))
}
