use crate::PtyError;
use hitchd_acp::{
    config::{HitchHomePaths, SystemPiMirror, TerminalAndSurfaceConfig},
    env_path::{effective_path, hydrated_path, is_path_env_key, resolve_executable},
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
fn shell(path: &str) -> PathBuf {
    resolve_executable(&["pwsh.exe", "powershell.exe"], path).unwrap_or_else(|| "cmd.exe".into())
}

#[cfg(unix)]
fn shell(_path: &str) -> PathBuf {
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

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct LaunchDiagnostic(String);

fn diagnostic(kind: io::ErrorKind, message: impl Into<String>) -> PtyError {
    io::Error::new(kind, LaunchDiagnostic(message.into())).into()
}

impl PtyError {
    // Native PTY errors can include the entire PATH and configured command.
    pub fn launch_diagnostic(&self) -> Option<&str> {
        let Self::Io(err) = self else { return None };
        Some(&err.get_ref()?.downcast_ref::<LaunchDiagnostic>()?.0)
    }
}

fn command_name(kind: &PtySessionKind) -> &'static str {
    let PtySessionKind::AgentTuiWorker { adapter, .. } = kind else {
        return "Shell";
    };
    match adapter {
        AdapterKind::Codex => "codex",
        AdapterKind::Antigravity => "agy",
        AdapterKind::Claude => "claude",
        AdapterKind::BuiltinPi | AdapterKind::SystemPi => "pi",
        AdapterKind::Omp => "omp",
        AdapterKind::CustomAcp { .. } => "自定义 TUI",
    }
}

pub(super) fn launch_error(kind: &PtySessionKind, cause: io::ErrorKind) -> PtyError {
    let name = command_name(kind);
    let message = match cause {
        io::ErrorKind::NotFound => {
            format!("无法启动 {name}，请检查目标设备上的启动命令及其脚本解释器。")
        }
        io::ErrorKind::PermissionDenied => {
            format!("无法启动 {name}，请检查命令执行权限和工作目录访问权限。")
        }
        _ => format!("无法为 {name} 启动终端，请检查目标设备的终端资源和启动命令。"),
    };
    diagnostic(cause, message)
}

pub(super) fn user_home() -> Result<PathBuf, PtyError> {
    env::home_dir().ok_or_else(|| {
        diagnostic(
            io::ErrorKind::NotFound,
            "无法确定目标设备的主目录，请选择工作目录。",
        )
    })
}

fn resolve_program(mut program: PathBuf, cwd: &Path, path: &str) -> Option<PathBuf> {
    if program.is_relative() && program.components().nth(1).is_some() {
        program = cwd.join(program);
    }
    let entries = || env::split_paths(path).filter(|dir| !dir.as_os_str().is_empty());
    if program.is_absolute() || entries().all(|dir| dir.is_absolute()) {
        return resolve_executable(&[&program.to_string_lossy()], path);
    }
    // A session cwd can itself contain the PATH separator, so never join it back into PATH.
    entries().find_map(|dir| {
        let candidate = cwd.join(dir).join(&program);
        resolve_executable(&[&candidate.to_string_lossy()], "")
    })
}

fn positional_prompt(args: &[std::ffi::OsString]) -> Option<usize> {
    let mut args = args.iter().enumerate().skip(1);
    while let Some((i, s)) = args.next() {
        match s.to_str()? {
            "--" => return args.next().map(|(i, _)| i),
            "-c"
            | "--config"
            | "-m"
            | "--model"
            | "--effort"
            | "--thinking"
            | "--skill"
            | "--plugin-dir"
            | "--append-system-prompt"
            | "-C"
            | "--cd"
            | "-a"
            | "--ask-for-approval"
            | "-s"
            | "--sandbox"
            | "-p"
            | "--profile"
            | "--add-dir"
            | "--enable"
            | "--disable"
            | "-i"
            | "--image"
            | "--local-provider"
            | "--remote"
            | "--remote-auth-token-env" => {
                args.next()?;
            }
            "--full-auto"
            | "--no-session"
            | "--search"
            | "--no-alt-screen"
            | "--oss"
            | "--dangerously-bypass-approvals-and-sandbox" => {}
            flag if flag.starts_with('-') && flag.contains('=') => {}
            flag if flag.starts_with('-') => return None,
            _ => return Some(i),
        }
    }
    None
}

pub(super) fn guide(
    command: &mut CommandBuilder,
    adapter: &AdapterKind,
    dir: &Path,
    brief: Option<&Path>,
    extra: &[String],
) {
    let handoff = brief.map(|p| format!("Read the handoff brief at {} and continue.", p.display()));
    let guide_root = if *adapter == AdapterKind::Claude {
        dir.join("skills")
    } else {
        dir.to_owned()
    };
    let catalog = format!(
        "Hitch guides in {}: read hitch-{{orchestration,bots,rooms,tickets,cli}}/SKILL.md as needed. Restricted Agent: use only granted tools.",
        guide_root.display()
    );
    let args = command.get_argv_mut();
    let base = args.len() - extra.len();
    match adapter {
        AdapterKind::CustomAcp { .. } => return,
        AdapterKind::BuiltinPi | AdapterKind::SystemPi | AdapterKind::Omp => {
            args.splice(base..base, ["--skill".into(), dir.as_os_str().to_owned()]);
        }
        AdapterKind::Claude => {
            args.splice(
                base..base,
                [
                    "--plugin-dir".into(),
                    dir.as_os_str().to_owned(),
                    "--append-system-prompt".into(),
                    catalog.into(),
                ],
            );
        }
        AdapterKind::Codex | AdapterKind::Antigravity => {
            let prompt =
                handoff.map_or_else(|| catalog.clone(), |text| format!("{catalog} {text}"));
            if *adapter == AdapterKind::Antigravity {
                let start = args[..base]
                    .iter()
                    .rposition(|a| a == "--")
                    .map_or(1, |i| i + 1);
                let end = base + extra.iter().position(|a| a == "--").unwrap_or(extra.len());
                for i in start..end {
                    let Some(arg) = args[i].to_str() else {
                        continue;
                    };
                    let (flag, inline) =
                        arg.split_once('=').map_or((arg, false), |(f, _)| (f, true));
                    if !matches!(flag, "-i" | "--initial-prompt" | "--interactive") {
                        continue;
                    }
                    let index = if inline { i } else { i + 1 };
                    if index == end {
                        args.insert(end, prompt.into());
                    } else {
                        args[index].push(" ");
                        args[index].push(prompt);
                    }
                    return;
                }
                args.splice(base..base, ["-i".into(), prompt.into()]);
            } else if let Some(index) = positional_prompt(args) {
                args[index].push(" ");
                args[index].push(prompt);
            } else {
                command.arg(prompt);
            }
            return;
        }
    }
    if let Some(text) = handoff {
        if let Some(index) = positional_prompt(command.get_argv()) {
            let value = &mut command.get_argv_mut()[index];
            value.push(" ");
            value.push(text);
        } else {
            command.arg(text);
        }
    }
}

pub(super) fn launch(
    request: &PtySpawnRequest,
    cwd: &Path,
    home: &HitchHomePaths,
    config: &TerminalAndSurfaceConfig,
    lease: Option<&ActiveSessionLease>,
) -> Result<(CommandBuilder, Option<SystemPiMirror>, String), PtyError> {
    let metadata = cwd.metadata().map_err(|err| {
        diagnostic(
            err.kind(),
            "工作目录不存在或无法访问，请检查目标设备的挂载路径和权限。",
        )
    })?;
    if !metadata.is_dir() {
        return Err(PtyError::Invalid("工作目录指向了文件，请选择文件夹。"));
    }
    let hydrated = hydrated_path();
    let path = lease.map_or(hydrated.as_str(), |lease| {
        effective_path(&hydrated, &lease.slot.config.extra_env)
    });
    let build_command = |program: PathBuf| -> Result<_, PtyError> {
        // Windows PATHEXT may add a suffix that wasn't in the requested command.
        let display_program = program
            .file_name()
            .ok_or(PtyError::Invalid("missing command"))?
            .to_string_lossy()
            .into_owned();
        let executable = resolve_program(program, cwd, path).ok_or_else(|| {
            let name = command_name(&request.session_kind);
            diagnostic(
                io::ErrorKind::NotFound,
                format!(
                    "找不到或无法执行 {name}，请检查目标设备上的安装，或在设备设置中配置启动命令。"
                ),
            )
        })?;
        Ok((CommandBuilder::new(executable), display_program))
    };
    let mut mirror = None;
    let (mut cmd, display_program) = match &request.session_kind {
        PtySessionKind::PlainShell { shell_override } => {
            let program = shell_override
                .as_deref()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    (!config.default_shell.is_empty()).then_some(config.default_shell.as_str())
                })
                .map(PathBuf::from)
                .unwrap_or_else(|| shell(path));
            let (mut cmd, display_program) = build_command(program)?;
            cmd.args(&config.default_shell_args);
            #[cfg(unix)]
            if config.default_shell_args.is_empty() {
                cmd.arg("-l");
            }
            (cmd, display_program)
        }
        PtySessionKind::AgentTuiWorker {
            adapter,
            model,
            effort,
            extra_args,
        } => {
            let slot = &lease.unwrap().slot.config;
            let mut configured = slot.tui_command.as_deref().filter(|s| !s.trim().is_empty());
            if matches!(
                adapter,
                AdapterKind::BuiltinPi | AdapterKind::SystemPi | AdapterKind::Omp
            ) {
                configured = configured
                    .or_else(|| slot.binary_path.as_deref().filter(|s| !s.trim().is_empty()));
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
                None if *adapter == AdapterKind::BuiltinPi => {
                    std::path::absolute(home.builtin_pi_agent_dir())?
                        .parent()
                        .unwrap()
                        .join("node_modules/.bin/pi")
                }
                None if matches!(adapter, AdapterKind::CustomAcp { .. }) => {
                    return Err(PtyError::Invalid(
                        "请先在设备设置中配置自定义 TUI 的启动命令。",
                    ));
                }
                None => command_name(&request.session_kind).into(),
            };
            let (mut cmd, display_program) = build_command(executable)?;
            for (key, value) in &slot.extra_env {
                if is_path_env_key(key) {
                    continue;
                }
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
                    mirror = Some(SystemPiMirror::prepare(home, &mut spec, Some(path.as_ref()))
                        .map_err(|err| diagnostic(err.kind(), "无法准备 Pi 的隔离副本，请检查目标设备上的 Pi 安装和目录权限。"))?);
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
            // The TUI is an agent, even when its parent was launched from an owner shell.
            cmd.env_remove("HITCH_CLI_TOKEN");
            cmd.env_remove("HITCH_WORKER_MCP_TICKET");
            for key in [
                "HITCH_TOOL_BROKER_TOKEN",
                "HITCH_TOOL_BROKER_URL", "HITCH_BROKER_TOKEN", "HITCH_BROKER_URL",
                "HITCH_SESSION_TOKEN", "HITCH_WORKER_TOKEN", "HITCH_BOARD_TOKEN", "HITCH_BOT_TOKEN",
            ] {
                cmd.env_remove(key);
            }
            cmd.env("HITCH_AGENT_CONTEXT", "1");
            cmd.args(extra_args);
            (cmd, display_program)
        }
    };
    cmd.cwd(cwd);
    cmd.env("PATH", path);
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
    Ok((cmd, mirror, display_program))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn guided(adapter: AdapterKind, extra: &[&str]) -> Vec<String> {
        let mut command = CommandBuilder::new("agent");
        command.args(["--model", "default"]);
        let extra = extra.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        command.args(&extra);
        guide(
            &mut command,
            &adapter,
            Path::new("guides"),
            Some(Path::new("handoff.md")),
            &extra,
        );
        command.get_argv()[3..]
            .iter()
            .map(|v| v.to_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn guide_flags_follow_wrapper_and_precede_request_separator() {
        let extra = ["--".to_owned(), "prior".to_owned()];
        for (adapter, flag) in [
            (AdapterKind::BuiltinPi, "--skill"),
            (AdapterKind::SystemPi, "--skill"),
            (AdapterKind::Omp, "--skill"),
            (AdapterKind::Claude, "--plugin-dir"),
            (AdapterKind::Antigravity, "-i"),
        ] {
            let mut cmd = CommandBuilder::new("node");
            cmd.args(["-e", "...", "--"]);
            cmd.args(&extra);
            guide(&mut cmd, &adapter, Path::new("guides"), None, &extra);
            let args = cmd.get_argv();
            assert_eq!(args[1..5], ["-e", "...", "--", flag]);
            assert_eq!(args[args.len() - 2..], ["--", "prior"]);
        }
    }

    #[test]
    fn claude_plugin_options_precede_extra_args_and_separator() {
        for extra in [&["--", "prior"][..], &["prior"]] {
            let args = guided(AdapterKind::Claude, extra);
            assert_eq!(
                args[..3],
                ["--plugin-dir", "guides", "--append-system-prompt"]
            );
            assert!(args[3].contains("hitch-"));
            assert_eq!(args.len(), 4 + extra.len());
            if extra.len() == 2 {
                assert_eq!(args[4], "--");
            }
            let prompt = args.last().unwrap();
            assert!(prompt.starts_with("prior ") && prompt.contains("handoff.md"));
        }
    }

    #[test]
    fn antigravity_preserves_literal_arguments_after_separator() {
        for extra in [
            &["--", "-i", "literal"][..],
            &["--", "--initial-prompt=literal"],
            &["prior"],
        ] {
            let args = guided(AdapterKind::Antigravity, extra);
            assert_eq!(args[0], "-i");
            assert!(args[1].contains("guides") && args[1].contains("handoff.md"));
            assert_eq!(&args[2..], extra);
        }
    }

    #[test]
    fn antigravity_merges_only_the_option_before_separator() {
        for option in ["-i", "--initial-prompt", "--interactive"] {
            let args = guided(
                AdapterKind::Antigravity,
                &[option, "prior", "--", "-i=literal"],
            );
            assert_eq!(args[0], option);
            assert!(args[1].starts_with("prior ") && args[1].contains("handoff.md"));
            assert_eq!(args[2..], ["--", "-i=literal"]);
        }
        let args = guided(
            AdapterKind::Antigravity,
            &["--initial-prompt=prior", "--", "-i"],
        );
        assert!(args[0].starts_with("--initial-prompt=prior ") && args[0].contains("guides"));
        assert_eq!(args[1..], ["--", "-i"]);
        let args = guided(AdapterKind::Antigravity, &["-i", "--", "literal"]);
        assert!(args[1].contains("guides"));
        assert_eq!(args[2..], ["--", "literal"]);
    }

    #[test]
    fn handoff_extends_an_existing_native_prompt_after_flags() {
        for adapter in [
            AdapterKind::Codex,
            AdapterKind::Claude,
            AdapterKind::Omp,
            AdapterKind::BuiltinPi,
            AdapterKind::SystemPi,
        ] {
            let mut cmd = CommandBuilder::new("agent");
            cmd.args(["--model", "default"]);
            let extra = vec!["prior".to_owned()];
            cmd.args(&extra);
            guide(
                &mut cmd,
                &adapter,
                Path::new("guides"),
                Some(Path::new("handoff.md")),
                &extra,
            );
            let args = cmd.get_argv();
            let prompt = args[positional_prompt(args).unwrap()].to_str().unwrap();
            assert!(prompt.starts_with("prior ") && prompt.contains("handoff.md"));
            assert_eq!(args[2], "default");
            assert_eq!(
                args.iter()
                    .filter(|s| s.to_string_lossy().contains("handoff.md"))
                    .count(),
                1
            );
        }
    }

    #[test]
    fn native_skills_and_handoff_share_one_initial_prompt() {
        let dir = Path::new("private skills");
        let file = Path::new("handoff.md");
        for adapter in [
            AdapterKind::Antigravity,
            AdapterKind::Codex,
            AdapterKind::Claude,
            AdapterKind::Omp,
            AdapterKind::SystemPi,
            AdapterKind::BuiltinPi,
            AdapterKind::CustomAcp {
                slot_id: "custom".into(),
            },
        ] {
            let mut cmd = CommandBuilder::new("agent");
            let extra = match adapter {
                AdapterKind::Antigravity => vec!["-i".into(), "prior".into()],
                AdapterKind::Codex => vec!["prior".into()],
                _ => vec![],
            };
            cmd.args(&extra);
            guide(&mut cmd, &adapter, dir, Some(file), &extra);
            let args = cmd.get_argv()[1..]
                .iter()
                .map(|s| s.to_str().unwrap())
                .collect::<Vec<_>>();
            match adapter {
                AdapterKind::CustomAcp { .. } => assert!(args.is_empty()),
                AdapterKind::Claude => {
                    assert_eq!(
                        args[..3],
                        ["--plugin-dir", "private skills", "--append-system-prompt"]
                    );
                    assert!(args[3].contains("hitch-") && args[4].contains("handoff.md"));
                    assert_eq!(args.len(), 5);
                }
                AdapterKind::Antigravity | AdapterKind::Codex => {
                    if adapter == AdapterKind::Antigravity {
                        assert_eq!(args[0], "-i");
                        assert_eq!(args.len(), 2)
                    } else {
                        assert_eq!(args.len(), 1)
                    }
                    let text = args.last().unwrap();
                    assert!(
                        text.starts_with("prior ")
                            && text.contains("private skills")
                            && text.contains("handoff.md")
                    );
                }
                _ => {
                    assert_eq!(args[..2], ["--skill", "private skills"]);
                    assert_eq!(args.len(), 3);
                    assert!(args[2].contains("handoff.md"));
                }
            }
        }
    }
}
