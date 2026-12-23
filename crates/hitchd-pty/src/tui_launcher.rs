use crate::PtyError;
use hitchd_acp::{
    config::{HitchHomePaths, TerminalAndSurfaceConfig},
    registry::ActiveSessionLease,
};
use hitchd_protocol::{AdapterKind, PtySessionKind, PtySpawnRequest};
use portable_pty::CommandBuilder;
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};
use tempfile::TempDir;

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
        AdapterKind::CustomAcp { .. } => return Err(PtyError::Invalid("unsupported TUI adapter")),
    })
}

// Materialize linked assets as independent files, including linked skill directories.
fn copy_asset(from: &Path, to: &Path, ancestors: &mut Vec<PathBuf>) -> io::Result<()> {
    let metadata = from.metadata()?;
    if metadata.is_file() {
        fs::copy(from, to)?;
    } else if metadata.is_dir() {
        let real = from.canonicalize()?;
        if ancestors.contains(&real) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "recursive Pi asset",
            ));
        }
        ancestors.push(real);
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_asset(&entry.path(), &to.join(entry.file_name()), ancestors)?;
        }
        ancestors.pop();
    }
    Ok(())
}

fn system_mirror(
    home: &HitchHomePaths,
    cmd: &mut CommandBuilder,
    explicit_home: Option<&String>,
) -> io::Result<TempDir> {
    let source = match explicit_home {
        Some(dir) => PathBuf::from(dir).join(".pi/agent"),
        None => {
            let path = env::var_os("PI_CODING_AGENT_DIR")
                .filter(|dir| !dir.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("~/.pi/agent"));
            if let Ok(relative) = path.strip_prefix("~") {
                user_home()?.join(relative)
            } else {
                Path::new(cmd.get_cwd().unwrap()).join(path)
            }
        }
    };
    let base = std::path::absolute(home.builtin_pi_agent_dir().with_file_name("system-mirror"))?;
    fs::create_dir_all(&base)?;
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    // ACP sweeps session-* under this root. Keep live PTY copies independent.
    let mirror = builder.prefix("tui-").tempdir_in(base)?;
    let dir = mirror.path();
    let mut ancestors = vec![dir.canonicalize()?];
    for name in [
        "skills",
        "extensions",
        "git",
        "npm",
        "prompts",
        "themes",
        "models.json",
        "settings.json",
        "auth.json",
    ] {
        let asset = source.join(name);
        if asset.try_exists()? {
            copy_asset(&asset, &dir.join(name), &mut ancestors)?;
        }
    }
    cmd.env("PI_CODING_AGENT_DIR", dir);
    cmd.env("PI_CODING_AGENT_SESSION_DIR", dir.join("sessions"));
    cmd.env_remove("PI_MANAGED_INSTALL_ROOT");
    cmd.env_remove("PI_PACKAGE_DIR");
    cmd.arg("--no-session");
    Ok(mirror)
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
) -> Result<(CommandBuilder, Option<TempDir>), PtyError> {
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
            if matches!(adapter, AdapterKind::BuiltinPi | AdapterKind::SystemPi) {
                configured =
                    configured.or_else(|| slot.binary_path.as_deref().filter(|s| !s.is_empty()));
                if slot.tui_extra_args.iter().chain(extra_args).any(|arg| {
                    matches!(
                        arg.split('=').next(),
                        Some("--session" | "--session-dir" | "--agent-dir")
                    )
                }) {
                    return Err(PtyError::Invalid("Pi session paths are managed by Hitch"));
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
                AdapterKind::SystemPi => {
                    let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
                    let explicit = slot
                        .extra_env
                        .iter()
                        .find(|(key, _)| key.eq_ignore_ascii_case(home_key))
                        .map(|(_, value)| value);
                    cmd.cwd(cwd);
                    mirror = Some(system_mirror(home, &mut cmd, explicit)?);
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
                    AdapterKind::BuiltinPi | AdapterKind::SystemPi => {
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
