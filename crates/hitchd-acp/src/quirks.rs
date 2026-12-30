//! Adapter-specific launch, permission and stop-reason rules for stdio ACP.
use crate::endpoint::{
    AcpError, AcpPermissionOption, AcpPermissionResolution, AcpSessionConfig, AcpStopReason,
};
use crate::process_cage::ManagedCommandSpec;
use crate::registry::ActiveSessionLease;
use hitchd_protocol::{AdapterKind, PermissionMode};
use regex::Regex;
use serde_json::{Value, json};
use std::path::{Component, Path};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct AdapterQuirkHandler {
    pub(crate) config: AcpSessionConfig,
}

pub(crate) fn npx_in(hydrated_path: &str) -> which::Result<std::path::PathBuf> {
    // CreateProcess does not search PATHEXT for npm's .cmd shim.
    #[cfg(windows)]
    let candidates = ["npx.cmd", "npx"];
    #[cfg(not(windows))]
    let candidates = ["npx"];
    crate::env_path::resolve_executable(&candidates, hydrated_path)
        .ok_or(which::Error::CannotFindBinaryPath)
}

impl AdapterQuirkHandler {
    pub fn new(config: AcpSessionConfig) -> Self {
        Self { config }
    }

    pub fn build_command_for_test(
        &self,
        lease: &ActiveSessionLease,
    ) -> Result<ManagedCommandSpec, AcpError> {
        self.command(lease)
    }

    pub(crate) fn command(
        &self,
        lease: &ActiveSessionLease,
    ) -> Result<ManagedCommandSpec, AcpError> {
        let slot = &lease.slot.config;
        let hydrated = crate::env_path::hydrated_path();
        let path_env = crate::env_path::effective_path(&hydrated, &slot.extra_env);
        let binary = slot.binary_path.as_deref().filter(|s| !s.trim().is_empty());
        let mut spec = match (&slot.adapter, binary) {
            (AdapterKind::BuiltinPi | AdapterKind::SystemPi, _) => {
                return Err(AcpError::Protocol("Pi requires RPC mode"));
            }
            (AdapterKind::Omp, path) => {
                let path = path.unwrap_or("omp");
                let resolved = crate::env_path::resolve_executable(&[path], path_env)
                    .unwrap_or_else(|| path.into());
                ManagedCommandSpec::new(resolved)
                    .args(["acp", "--no-session"])
                    .env_remove("PI_CODING_AGENT_DIR")
                    .env_remove("PI_CODING_AGENT_SESSION_DIR")
            }
            (AdapterKind::Antigravity, Some(path)) => {
                let resolved = crate::env_path::resolve_executable(&[path], path_env)
                    .unwrap_or_else(|| std::path::PathBuf::from(path));
                ManagedCommandSpec::new(resolved).arg("acp")
            }
            (AdapterKind::Antigravity, None) => {
                let resolved =
                    crate::env_path::resolve_executable(&["agy", "antigravity"], path_env)
                        .unwrap_or_else(|| std::path::PathBuf::from("agy"));
                ManagedCommandSpec::new(resolved).arg("acp")
            }
            (_, Some(path)) => {
                let resolved = crate::env_path::resolve_executable(&[path], path_env)
                    .unwrap_or_else(|| std::path::PathBuf::from(path));
                ManagedCommandSpec::new(resolved)
            }
            (AdapterKind::CustomAcp { .. }, None) => {
                return Err(AcpError::Protocol("missing custom ACP binary"));
            }
            (adapter, None) => {
                let (bridge_bin, package) = if *adapter == AdapterKind::Codex {
                    ("codex-acp", "@agentclientprotocol/codex-acp")
                } else {
                    ("claude-agent-acp", "@agentclientprotocol/claude-agent-acp")
                };
                if let Some(resolved_bridge) =
                    crate::env_path::resolve_executable(&[bridge_bin], path_env)
                {
                    ManagedCommandSpec::new(resolved_bridge)
                } else {
                    let launcher = npx_in(path_env).map_err(|_| {
                        AcpError::Protocol("install Node.js with npx for the ACP bridge")
                    })?;
                    ManagedCommandSpec::new(launcher).args(["-y", package])
                }
            }
        };
        spec = spec.env("PATH", path_env);
        for (key, value) in &slot.extra_env {
            if !crate::env_path::is_path_env_key(key) {
                spec = spec.env(key, value);
            }
        }
        spec = spec.args(&slot.args).args(&self.config.extra_args);
        if slot.adapter == AdapterKind::Omp {
            if slot.args.iter().chain(&self.config.extra_args).any(|arg| {
                matches!(
                    arg.split('=').next(),
                    Some(
                        "--" | "--approval-mode" | "--auto-approve" | "--session-dir" | "--session"
                    )
                )
            }) {
                return Err(AcpError::Protocol(
                    "OMP approvals and sessions are managed by Hitch",
                ));
            }
            let approval = match self.config.permission_mode {
                PermissionMode::Ask | PermissionMode::Auto => "always-ask",
                PermissionMode::FullAccess => "yolo",
            };
            spec = spec.args(["--approval-mode", approval]);
        } else if self.config.permission_mode == PermissionMode::FullAccess {
            spec = match slot.adapter {
                AdapterKind::Antigravity => spec.arg("--dangerously-skip-permissions"),
                // codex-acp 2.x reads INITIAL_AGENT_MODE, not the codex CLI's -c flags.
                AdapterKind::Codex => spec.env("INITIAL_AGENT_MODE", "agent-full-access"),
                _ => spec,
            };
        }
        Ok(spec
            .cwd(&self.config.workspace_root)
            .os_sandbox(self.config.effective_sandbox()))
    }

    pub fn client_capabilities(&self) -> Value {
        // The agent reads through its own tools. This host exposes no filesystem RPCs.
        json!({"fs":{"writeTextFile": false}, "terminal": false})
    }

    pub(crate) fn permission_modes(&self) -> &'static [&'static str] {
        use AdapterKind::*;
        use PermissionMode::*;
        match (&self.config.adapter, self.config.permission_mode) {
            (Omp, _) => &[],
            (Claude, Ask) => &["default"],
            (Claude, Auto) => &["acceptEdits"],
            (Claude, FullAccess) => &[
                "bypassPermissions",
                "bypass",
                "yolo",
                "full",
                "full-access",
                "full_access",
            ],
            (Codex, FullAccess) => &[
                "agent-full-access",
                "full-access",
                "danger-full-access",
                "full_access",
                "bypassPermissions",
                "yolo",
            ],
            (_, FullAccess) => &[
                "yolo",
                "full_access",
                "full-access",
                "bypassPermissions",
                "bypass",
            ],
            _ => &[],
        }
    }

    pub(crate) fn automatic_decision(
        &self,
        tool: &Value,
        options: &[AcpPermissionOption],
    ) -> Option<AcpPermissionResolution> {
        let kind = tool["kind"].as_str().unwrap_or_default();
        if self.config.permission_mode == PermissionMode::FullAccess {
            return Some(if options.iter().any(|o| o.kind == "allow_always") {
                AcpPermissionResolution::AllowAlways
            } else {
                AcpPermissionResolution::AllowOnce
            });
        }
        if !self.config.is_trusted_worktree || !options.iter().any(|o| o.kind == "allow_once") {
            return None;
        }
        let root = &self.config.workspace_root;
        let allowed = if self.config.permission_mode == PermissionMode::Auto {
            auto_tool(tool, root).is_some()
        } else {
            self.config.adapter == AdapterKind::Antigravity
                && kind == "read"
                && read_targets(tool).is_some_and(|paths| {
                    !paths.is_empty() && paths.iter().all(|p| in_workspace(p, root, false))
                })
        };
        allowed.then_some(AcpPermissionResolution::AllowOnce)
    }

    pub fn permission_outcome(
        decision: &AcpPermissionResolution,
        options: &[AcpPermissionOption],
    ) -> Result<Value, AcpError> {
        use AcpPermissionResolution::*;
        let expected_kind = match decision {
            AllowOnce => "allow_once",
            AllowAlways => "allow_always",
            // ACP v1 returns the offered optionId only. A reason is local to the client.
            RejectOnce { .. } => "reject_once",
            CancelTurn => return Ok(json!({"outcome":{"outcome":"cancelled"}})),
        };
        let option = options
            .iter()
            .find(|o| o.kind == expected_kind)
            .ok_or_else(|| AcpError::MissingPermissionOption {
                expected_kind,
                available_kinds: options.iter().map(|o| o.kind.clone()).collect(),
            })?;
        Ok(json!({"outcome":{"outcome":"selected","optionId":option.option_id}}))
    }

    pub fn stop_reason(&self, reason: &str, tool_call_count: usize, text: &str) -> AcpStopReason {
        match reason {
            "end_turn"
                if self.config.adapter == AdapterKind::Antigravity
                    && tool_call_count == 0
                    && is_quota_error(text) =>
            {
                AcpStopReason::QuotaExhausted {
                    reset_at_ms: reset_at(text, SystemTime::now()),
                    reason: text.to_owned(),
                }
            }
            "end_turn" => AcpStopReason::EndTurn,
            "cancelled" => AcpStopReason::Cancelled,
            "max_tokens" => AcpStopReason::MaxTokens,
            _ => AcpStopReason::Error {
                message: reason.to_owned(),
            },
        }
    }
}

// Only recognize file tool schemas. A command with an in-tree cwd still needs approval.
fn read_targets(tool: &Value) -> Option<Vec<&str>> {
    let mut targets = Vec::new();
    if !tool["rawInput"].is_null() {
        for (key, value) in tool["rawInput"].as_object()? {
            match key.as_str() {
                "path" | "file_path" | "filePath" | "TargetFile" | "AbsolutePath" => {
                    targets.push(value.as_str()?);
                }
                "offset" | "limit" if value.is_u64() => {}
                _ => return None,
            }
        }
    }
    collect_reported_paths(tool, &mut targets)?;
    Some(targets)
}

fn collect_reported_paths<'a>(tool: &'a Value, targets: &mut Vec<&'a str>) -> Option<()> {
    for key in ["locations", "content"] {
        if let Some(items) = tool.get(key) {
            for item in items.as_array()? {
                if key == "locations" || item["type"] == "diff" || item.get("path").is_some() {
                    targets.push(item["path"].as_str()?);
                }
            }
        }
    }
    Some(())
}

fn auto_tool(tool: &Value, root: &Path) -> Option<()> {
    let mut targets = Vec::new();
    collect_reported_paths(tool, &mut targets)?;
    let kind = match tool.get("kind") {
        None => "",
        Some(k) => k.as_str()?,
    };
    match kind {
        "execute" => {
            safe_execution(&tool["rawInput"], root)?;
        }
        "read" | "search" | "edit" | "move" | "delete" | "" => {
            if !tool["rawInput"].is_null() {
                let strict = kind.is_empty() && targets.is_empty();
                if strict
                    && tool.get("name").is_some_and(|name| {
                        !matches!(
                            name.as_str().map(str::to_ascii_lowercase).as_deref(),
                            Some(
                                "read"
                                    | "write"
                                    | "edit"
                                    | "delete"
                                    | "move"
                                    | "search"
                                    | "read_file"
                                    | "write_file"
                                    | "edit_file"
                            )
                        )
                    })
                {
                    return None;
                }
                collect_files(&tool["rawInput"], &mut targets, strict)?;
            }
            if kind != "search" && targets.is_empty() {
                return None;
            }
        }
        _ => return None,
    }
    targets
        .iter()
        .all(|p| in_workspace(p, root, matches!(kind, "read" | "search" | "execute")))
        .then_some(())
}

// Use the same spelling and privilege rules at every nesting level.
fn checked_key(key: &str, value: &Value) -> Option<String> {
    let key = key.to_ascii_lowercase().replace(['_', '-'], "");
    let safe = match key.as_str() {
        "sandboxpermissions" => value == "use_default",
        "sandbox" => value == true,
        "dangerouslydisablesandbox"
        | "disablesandbox"
        | "bypasssandbox"
        | "skipsandbox"
        | "nosandbox"
        | "withescalatedpermissions"
        | "privileged"
        | "unsafe" => value == false,
        _ => !["sandbox", "escalat", "privileg", "danger", "unsafe"]
            .iter()
            .any(|part| key.contains(part)),
    };
    safe.then_some(key)
}

fn collect_files<'a>(input: &'a Value, targets: &mut Vec<&'a str>, strict: bool) -> Option<()> {
    for (key, value) in input.as_object()? {
        let key = checked_key(key, value)?;
        match key.as_str() {
            "command" | "cmd" | "shell" | "script" | "env" | "environment" => return None,
            "from" | "to" | "cwd" | "workdir" | "workingdirectory" if strict => return None,
            "path" | "filepath" | "targetfile" | "absolutepath" | "targetpath" | "destination"
            | "dest" | "dst" | "from" | "to" | "oldpath" | "newpath" | "directory" | "dir"
            | "directorypath" | "searchpath" | "searchdirectory" | "targetdir" | "basepath"
            | "root" | "source" | "src" | "file" | "target" | "cwd" | "workdir"
            | "workingdirectory" => targets.push(value.as_str()?),
            "edits" | "files" | "paths" => {
                for item in value.as_array()? {
                    if let Some(path) = item.as_str() {
                        targets.push(path);
                    } else if key != "paths" {
                        collect_files(item, targets, strict)?;
                    } else {
                        return None;
                    }
                }
            }
            "glob" => {
                let glob = value.as_str()?;
                if glob.starts_with(['/', '~', '@'])
                    || glob.contains("..")
                    || glob.contains([':', '\\'])
                {
                    return None;
                }
            }
            "description" | "content" | "oldstring" | "newstring" | "oldtext" | "newtext"
            | "codecontent" | "targetcontent" | "replacementcontent" | "instruction"
            | "encoding" | "query" | "pattern" | "filetype" | "outputmode"
                if value.is_string() => {}
            "offset" | "limit" | "startline" | "endline" | "headlimit" if value.is_u64() => {}
            "replaceall" | "overwrite" | "emptyfile" | "allowmultiple" | "multiline"
            | "caseinsensitive" | "createifmissing"
                if value.is_boolean() => {}
            _ if strict
                || [
                    "path", "dir", "file", "root", "target", "dest", "dst", "src", "source", "cwd",
                    "url", "uri", "host", "endpoint", "patch", "diff",
                ]
                .iter()
                .any(|part| key.contains(part)) =>
            {
                return None;
            }
            _ => collect_metadata(value, targets)?,
        }
    }
    Some(())
}

fn collect_metadata<'a>(value: &'a Value, targets: &mut Vec<&'a str>) -> Option<()> {
    match value {
        Value::Object(_) => collect_files(value, targets, false)?,
        Value::Array(items) => {
            for item in items {
                collect_metadata(item, targets)?;
            }
        }
        Value::String(s)
            if s.starts_with(['/', '~', '\\'])
                || s.contains("://")
                || s.as_bytes().get(1) == Some(&b':')
                || s.split(['/', '\\']).any(|part| part == "..") =>
        {
            return None;
        }
        _ => {}
    }
    Some(())
}

pub(crate) fn safe_execution(input: &Value, root: &Path) -> Option<()> {
    let (mut cwd, mut command, mut args) = (None, None, None);
    for (key, value) in input.as_object()? {
        match checked_key(key, value)?.as_str() {
            "cwd" | "workdir" | "workingdirectory" | "dir" | "directory" if cwd.is_none() => {
                let path = value.as_str()?;
                if !in_workspace(path, root, true) {
                    return None;
                }
                cwd = Some(root.join(path));
            }
            "command" | "cmd" if command.is_none() => command = Some(value),
            "args" if args.is_none() => args = Some(value),
            "description" | "justification" if value.is_string() => {}
            "timeout" | "timeoutms" if value.is_u64() => {}
            "runinbackground" if value.is_boolean() => {}
            "sandboxpermissions"
            | "sandbox"
            | "dangerouslydisablesandbox"
            | "disablesandbox"
            | "bypasssandbox"
            | "skipsandbox"
            | "nosandbox"
            | "withescalatedpermissions"
            | "privileged"
            | "unsafe" => {}
            _ => return None,
        }
    }
    let mut words = Vec::new();
    for field in [command, args].into_iter().flatten() {
        match field {
            Value::String(s) => words.extend(shell_words(s)?),
            Value::Array(args) => {
                for arg in args {
                    words.push(arg.as_str()?.to_owned());
                }
            }
            _ => return None,
        }
    }
    check_commands(&words, root, cwd.as_deref().unwrap_or(root), true)
}

// Parse only literal shell words. Expansions and unsupported operators need review.
fn shell_words(command: &str) -> Option<Vec<String>> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut chars = command.chars();
    while let Some(c) = chars.next() {
        match c {
            // Single quotes preserve literal Windows path separators.
            '\\' if cfg!(windows) && quote == Some('\'') => word.push(c),
            '$' | '`' | '\\' | '\n' | '\r' | '\0' => return None,
            _ if quote == Some(c) => quote = None,
            _ if quote.is_some() => word.push(c),
            '"' | '\'' => quote = Some(c),
            ' ' | '\t' | '&' | '|' => {
                if !word.is_empty() {
                    words.push(std::mem::take(&mut word));
                }
                if c == '&' {
                    if chars.next() != Some('&') {
                        return None;
                    }
                    words.push("&&".into());
                } else if c == '|' {
                    words.push("|".into());
                }
            }
            '>' => {
                // Accept only a complete null sink or stderr duplication, never a filename prefix.
                let tail = chars.as_str();
                let rest = if word == "2" && tail.starts_with("&1") {
                    &tail[2..]
                } else {
                    tail.trim_start_matches([' ', '\t'])
                        .strip_prefix("/dev/null")?
                };
                if !rest.is_empty() && !rest.starts_with([' ', '\t', '&', '|']) {
                    return None;
                }
                if word == "2" {
                    word.clear();
                }
                if !word.is_empty() {
                    words.push(std::mem::take(&mut word));
                }
                chars = rest.chars();
            }
            ';' | '<' | '(' | ')' | '{' | '}' => return None,
            _ => word.push(c),
        }
    }
    if !word.is_empty() {
        words.push(word);
    }
    quote.is_none().then_some(words)
}

fn normalize_program(name: &str) -> String {
    let mut name = name.to_ascii_lowercase();
    if name.ends_with(".exe") || name.ends_with(".cmd") || name.ends_with(".bat") {
        name.truncate(name.len() - 4);
    }
    name
}

fn executable(word: &str, root: &Path, dir: &Path) -> Option<String> {
    if word.starts_with('-')
        || matches!(word.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..])
        || word.contains("..")
        || word.contains(['~', '=', '\0', '$', '`', '\n', '\r'])
    {
        return None;
    }
    let absolute = word.starts_with('/')
        || matches!(
            word.as_bytes(),
            [b'a'..=b'z' | b'A'..=b'Z', b':', b'/' | b'\\', ..]
        );
    if !absolute && !in_workspace(dir.join(word).to_str()?, root, false) {
        return None;
    }
    let name = word.rsplit(['/', '\\']).next()?;
    (!name.is_empty() && name != ".").then(|| normalize_program(name))
}

fn blocked_program(name: &str) -> bool {
    matches!(
        name,
        "sudo"
            | "su"
            | "doas"
            | "mkfs"
            | "fdisk"
            | "diskutil"
            | "dd"
            | "shutdown"
            | "reboot"
            | "halt"
            | "poweroff"
            | "launchctl"
            | "systemctl"
            | "eval"
            | "exec"
            | "sh"
            | "bash"
            | "zsh"
            | "dash"
            | "ksh"
            | "csh"
            | "tcsh"
            | "fish"
            | "ash"
            | "pwsh"
            | "powershell"
            | "cmd"
            | "osascript"
    ) || name.starts_with("mkfs.")
}

fn check_commands(words: &[String], root: &Path, cwd: &Path, allow_shell: bool) -> Option<()> {
    let mut dir = cwd.to_owned();
    for pair in words.windows(2) {
        if pair[0] == "|"
            && !matches!(
                pair[1].as_str(),
                "head" | "tail" | "grep" | "rg" | "sort" | "uniq" | "wc" | "cut"
            )
        {
            return None;
        }
    }
    for segment in words.split(|s| s == "&&" || s == "|") {
        let (first, mut args) = segment.split_first()?;
        let mut program = executable(first, root, &dir)?;
        if program == "env" {
            let (next, rest) = args.split_first()?;
            program = executable(next, root, &dir)?;
            args = rest;
        }
        if matches!(program.as_str(), "sh" | "bash" | "zsh") {
            if !allow_shell || args.len() != 2 || !matches!(args[0].as_str(), "-c" | "-lc") {
                return None;
            }
            check_commands(&shell_words(&args[1])?, root, &dir, false)?;
            continue;
        }
        if blocked_program(&program) {
            return None;
        }
        check_arguments(&program, args, root, &dir)?;
        if program == "cd" {
            if args.len() != 1 || args[0] == "-" {
                return None;
            }
            dir = dir.join(&args[0]);
        }
    }
    Some(())
}

fn check_arguments(program: &str, args: &[String], root: &Path, dir: &Path) -> Option<()> {
    let git = program == "git";
    let push = git && args.iter().any(|a| a == "push");
    let subcommand = args.first().map(String::as_str);
    let destructive = matches!(program, "rm" | "chmod" | "chown");
    let interpreter = program.starts_with("python")
        || matches!(
            program,
            "node" | "bun" | "deno" | "perl" | "ruby" | "php" | "lua" | "awk"
        );
    let mut message = false;
    for word in args {
        if word.contains(['$', '`', '\n', '\r', '\0']) {
            return None;
        }
        if message {
            message = false;
            continue;
        }
        let option = word.starts_with('-');
        let (flag, argument) = word.split_once('=').unwrap_or((word, word));
        if option && (flag.contains(['/', '\\', '~', '@']) || flag.contains("..")) {
            return None;
        }
        if interpreter
            && ["-c", "-e", "--eval", "-E"]
                .iter()
                .any(|p| word.starts_with(p))
        {
            return None;
        }
        if git {
            if subcommand == Some("commit") && matches!(word.as_str(), "-m" | "--message") {
                message = true;
                continue;
            }
            if matches!(word.as_str(), "--ext-diff" | "--textconv" | "--paginate")
                || ["-c", "-C", "--output", "-o", "--config", "--exec"]
                    .iter()
                    .any(|p| word.starts_with(p))
                || (push
                    && (word.starts_with("--force")
                        || word.starts_with('+')
                        || (option && !word.starts_with("--") && word.contains('f'))))
            {
                return None;
            }
        }
        let value = if option { argument } else { word.as_str() };
        if !option && git && matches!(subcommand, Some("show" | "diff")) {
            if let Some((rev, path)) = word.split_once(':') {
                if rev.contains("..")
                    || rev.starts_with(['/', '~'])
                    || path.starts_with(['/', '\\', '~', '@'])
                    || !in_workspace(path, root, true)
                {
                    return None;
                }
                continue;
            }
        }
        if blocked_program(&normalize_program(value.rsplit(['/', '\\']).next()?)) {
            return None;
        }
        if value == "/dev/null" && !destructive {
            continue;
        }
        if value.contains("=/")
            || value.contains("=~")
            || value.contains("=../")
            || value.starts_with('~')
            || value.split(['/', '\\']).any(|part| part == "..")
            || (value.starts_with('@') && !value.contains('/'))
            || (destructive && matches!(value, "." | "*"))
        {
            return None;
        }
        let path = dir.join(value);
        if (value.contains(['/', '\\']) || path.symlink_metadata().is_ok())
            && !in_workspace(path.to_str()?, root, !destructive)
        {
            return None;
        }
    }
    (!message).then_some(())
}

fn in_workspace(path: &str, workspace: &Path, allow_root: bool) -> bool {
    if path.trim().is_empty()
        || path.starts_with(['~', '@'])
        || (path.contains(':')
            && !(cfg!(windows)
                && Path::new(path).is_absolute()
                && path.as_bytes().get(1) == Some(&b':')
                && !path[2..].contains(':')))
        || (!cfg!(windows) && path.contains('\\'))
        || Path::new(path)
            .components()
            .any(|c| c == Component::ParentDir)
    {
        return false;
    }
    let Ok(root) = workspace.canonicalize() else {
        return false;
    };
    let target = workspace.join(path);
    if !target.starts_with(workspace) && !target.starts_with(&root) {
        return false;
    }
    // A missing descendant may hide a dangling link. Inspect each ancestor before climbing.
    for ancestor in target.ancestors() {
        match ancestor.symlink_metadata() {
            Ok(_) => {
                return ancestor.canonicalize().is_ok_and(|p| {
                    p.starts_with(&root) && (allow_root || ancestor != target || p != root)
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return false,
        }
    }
    false
}

static QUOTA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^\s*(?:(?:api )?error[: ]+)?(?:",
        r"quota (?:exceeded|exhausted)|(?:rate[- ]|usage )limit (?:exceeded|reached)|",
        r"(?:you(?:'ve| have) )?exhausted your capacity|",
        r"(?:please )?try again in \d+\s*(?:hours?|minutes?|seconds?|[hms])\b|",
        r"配额已用尽|请求过于频繁|已触发限流)(?:$|[.,:!。！：，\n]| for | on | in )|",
        r"^\s*(?:(?:(?:api )?error[: ]+)?(?:http )?429[: ]+too many requests|",
        r"(?:api )?error[: ]+(?:http )?429)",
        r"(?:[.!,:\s]+(?:please )?(?:(?:retry|try again)(?: (?:later|now)\b| (?:after|in) \d|[.!]?\s*$)|",
        r"retry-after:\s*\d|(?:rate limit|quota) (?:exceeded|exhausted|reached)\b|",
        r"resets? (?:in|at) \d)[^\n]*)?[.!]?\s*$"
    ))
    .unwrap()
});

static EXPLANATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)\b(?:how\s+to|implement\w*|examples?|means?|guides?|documentation|tutorials?|",
        r"explained|explanation|sample code|what is|why|Q&A)\b|[?？]|~~~|\x60{3}|",
        r"如何|教程|示例|解释|文档|表示|意味着"
    ))
    .unwrap()
});

pub(crate) fn quota_stop(
    message: &str,
    reset: Option<i64>,
    explicit: bool,
) -> Option<AcpStopReason> {
    (explicit || reset.is_some() || is_quota_error(message)).then(|| {
        AcpStopReason::QuotaExhausted {
            reset_at_ms: reset.or_else(|| reset_at(message, SystemTime::now())),
            reason: message.to_owned(),
        }
    })
}

fn is_quota_error(text: &str) -> bool {
    static DOC_FOOTER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\s+see (?:the )?documentation(?: for (?:more )?details)?",
            r"[.:]?(?:\s+https?://\S+)?\s*$"
        ))
        .unwrap()
    });
    let message = DOC_FOOTER.replace(text, "");
    QUOTA.is_match(&message) && !EXPLANATION.is_match(&message)
}

fn reset_at(text: &str, now: SystemTime) -> Option<i64> {
    static ABSOLUTE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z)\b|",
            r"resets?(?:[ _]at)?(?:_ms)?[ :=]+(\d{10}|\d{13})\b"
        ))
        .unwrap()
    });
    static RELATIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:try again in|retry (?:in|after)|resets? in)\s+",
            r"((?:\d+\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)\b"
        ))
        .unwrap()
    });
    let reset = if let Some(captures) = ABSOLUTE.captures(text) {
        if let Some(epoch) = captures.get(2) {
            let value: i64 = epoch.as_str().parse().ok()?;
            return Some(if epoch.len() == 10 {
                value * 1000
            } else {
                value
            });
        }
        humantime::parse_rfc3339_weak(&captures[1]).ok()?
    } else {
        let duration = RELATIVE.captures(text)?[1].to_ascii_lowercase();
        now.checked_add(humantime::parse_duration(&duration).ok()?)?
    };
    reset
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn executable_recognizes_local_absolute_paths_on_every_host() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for (word, name) in [
            ("/bin/zsh", "zsh"),
            ("/usr/bin/git", "git"),
            ("/opt/homebrew/bin/pnpm", "pnpm"),
            (r"C:\Program Files\Git\cmd\git.exe", "git"),
        ] {
            assert_eq!(
                executable(word, root, root).as_deref(),
                Some(name),
                "{word}"
            );
        }
        for word in [
            "//server/share/cmd.exe",
            r"\\server\share\cmd.exe",
            r"/\server\share\git.exe",
            "../git",
            r"..\git.exe",
        ] {
            assert_eq!(executable(word, root, root), None, "{word}");
        }
    }

    #[test]
    fn permission_requires_exact_kind_except_explicit_cancel() {
        use AcpPermissionResolution::*;
        let options: Vec<AcpPermissionOption> = serde_json::from_value(json!([
            {"kind":"reject_always","optionId":"deny"},
            {"kind":"allow_always","optionId":"accept"}
        ]))
        .unwrap();
        let reject = RejectOnce { reason: None };
        let outcome = AdapterQuirkHandler::permission_outcome;
        for (decision, expected) in [(&reject, "reject_once"), (&AllowOnce, "allow_once")] {
            assert!(matches!(outcome(decision, &options),
                Err(AcpError::MissingPermissionOption { expected_kind, available_kinds })
                if expected_kind == expected && available_kinds == ["reject_always", "allow_always"]));
        }
        assert_eq!(
            outcome(&AllowAlways, &options).unwrap(),
            json!({"outcome":{"outcome":"selected","optionId":"accept"}})
        );
        let once = [AcpPermissionOption {
            kind: "allow_once".into(),
            option_id: "once".into(),
            name: String::new(),
        }];
        assert!(matches!(
            outcome(&AllowAlways, &once),
            Err(AcpError::MissingPermissionOption {
                expected_kind: "allow_always",
                ..
            })
        ));
        assert!(matches!(
            outcome(&reject, &once),
            Err(AcpError::MissingPermissionOption {
                expected_kind: "reject_once",
                ..
            })
        ));
        let cancelled = json!({"outcome":{"outcome":"cancelled"}});
        assert_eq!(outcome(&CancelTurn, &options).unwrap(), cancelled);
    }

    fn antigravity() -> AdapterQuirkHandler {
        AdapterQuirkHandler::new(AcpSessionConfig {
            adapter: AdapterKind::Antigravity,
            workspace_root: ".".into(),
            permission_mode: PermissionMode::Ask,
            is_trusted_worktree: true,
            model: None,
            effort: None,
            extra_args: vec![],
            os_sandbox: crate::process_cage::OsSandboxPolicy::Disabled,
            mcp_servers: vec![],
        })
    }

    #[test]
    fn retry_instructions_retain_reset_time_with_documentation_footer() {
        let quirks = antigravity();
        for text in [
            "HTTP 429 Too Many Requests. Please retry after 30 seconds.",
            "HTTP 429 Too Many Requests. Please retry after 30 seconds. See documentation for details.",
            "HTTP 429 Too Many Requests. Try again in 30s.\nSee documentation: https://example.org/limits",
        ] {
            assert!(
                matches!(
                    quirks.stop_reason("end_turn", 0, text),
                    AcpStopReason::QuotaExhausted {
                        reset_at_ms: Some(_),
                        ..
                    }
                ),
                "{text}"
            );
            assert_eq!(reset_at(text, UNIX_EPOCH), Some(30_000));
        }
    }

    #[test]
    fn quota_requires_a_service_error_not_an_explanation() {
        let quirks = antigravity();
        for text in [
            "HTTP 429",
            "HTTP 429 Too Many Requests: how to implement backoff",
            "HTTP 429 Too Many Requests: Retry-After header syntax",
            "HTTP 429 Too Many Requests: a history of this status code",
            "Error 429 means the server is busy.",
            "Error 429: example response",
            "Quota exceeded. See this guide to handling errors.",
            "Rate limit exceeded: documentation and code examples",
            "HTTP 429 Too Many Requests\n```js\nretry()\n```",
            "请求过于频繁。如何实现重试？",
            "HTTP 429 Too Many Requests means a client sent too many requests.",
            "HTTP 429 表示请求过多。下面介绍如何处理限流。",
            "Rate limit tutorial: handle error 429 and quota exceeded responses.",
        ] {
            assert_eq!(
                quirks.stop_reason("end_turn", 0, text),
                AcpStopReason::EndTurn,
                "{text}"
            );
        }
        for text in [
            "Quota exceeded. Try again in 2 minutes.",
            "Rate limit exceeded",
            "HTTP 429 Too Many Requests: quota exceeded. See documentation for details.",
            "HTTP 429 Too Many Requests: rate limit exceeded.",
            "Error 429: retry later",
            "HTTP 429 Too Many Requests",
            "HTTP 429 Too Many Requests. Please retry after 30 seconds.",
            "API error: HTTP 429: retry later",
            "You have exhausted your capacity for this model.",
            "Please try again in 30 seconds.",
            "配额已用尽。",
        ] {
            assert!(
                matches!(
                    quirks.stop_reason("end_turn", 0, text),
                    AcpStopReason::QuotaExhausted { .. }
                ),
                "{text}"
            );
        }
    }

    #[test]
    fn reset_hints_are_in_milliseconds() {
        assert_eq!(reset_at("try again in 1h 5m", UNIX_EPOCH), Some(3_900_000));
        assert_eq!(
            reset_at("resets at 2030-01-01T00:00:00Z", UNIX_EPOCH),
            Some(1_893_456_000_000)
        );
        assert_eq!(
            reset_at("reset_at_ms: 1893456000123", UNIX_EPOCH),
            Some(1_893_456_000_123)
        );
        assert_eq!(reset_at("429", UNIX_EPOCH), None);
    }
}
