//! Read-only CLI health checks. Never return raw command output or provider secrets.
use crate::{
    config::HitchHomePaths,
    env_path::{effective_path, hydrated_path, resolve_executable},
    process_cage::{ManagedCommandSpec, ProcessCageError, StdioMode, spawn_and_capture},
    registry::NodeAgentRegistry,
};
use async_trait::async_trait;
use futures::future::join_all;
use hitchd_protocol::{
    AdapterKind, AgentAuthState, BuiltinPiProviderConfig, NodeAgentProbeStatus,
    NodeAgentSlotConfig, QuotaHealthState,
};
use regex::Regex;
use serde::Deserialize;
use std::{
    collections::BTreeMap,
    env, fs, io,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};
use tokio::time::timeout;

const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Copy)]
pub struct ProbeProgram<'a> {
    pub path: &'a Path,
    pub isolated_agent_dir: Option<&'a Path>,
    pub path_env: Option<&'a str>,
}

pub struct ProbeCommandOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone)]
pub struct ProbeEnvContext {
    pub hydrated_path: String,
    pub user_home: Option<PathBuf>,
    pub host_pi_dir: Option<PathBuf>,
    pub env_overrides: BTreeMap<String, String>,
}

impl ProbeEnvContext {
    pub fn from_host(host_pi_dir: Option<&Path>) -> Self {
        let user_home = env::home_dir();
        let host = host_pi_dir
            .map(Path::to_owned)
            .or_else(|| env::var_os("PI_CODING_AGENT_DIR").map(PathBuf::from))
            .or_else(|| user_home.as_ref().map(|dir| dir.join(".pi/agent")));
        Self {
            hydrated_path: hydrated_path(),
            user_home,
            host_pi_dir: host,
            env_overrides: BTreeMap::new(),
        }
    }

    fn env_non_empty(&self, key: &str) -> bool {
        if let Some(value) = self.env_overrides.get(key) {
            return !value.trim().is_empty();
        }
        env::var(key).is_ok_and(|value| !value.trim().is_empty())
    }
}

#[async_trait]
pub trait ProbeCommandRunner: Send + Sync {
    async fn run(
        &self,
        program: ProbeProgram<'_>,
        args: &[&str],
        timeout: Duration,
    ) -> io::Result<ProbeCommandOutput>;
}

pub struct DefaultProbeRunner;

#[async_trait]
impl ProbeCommandRunner for DefaultProbeRunner {
    async fn run(
        &self,
        program: ProbeProgram<'_>,
        args: &[&str],
        limit: Duration,
    ) -> io::Result<ProbeCommandOutput> {
        let mut spec = ManagedCommandSpec::new(program.path)
            .agent()
            .args(args.iter().copied())
            .stdin(StdioMode::Null);
        if let Some(path_env) = program.path_env {
            spec = spec.env("PATH", path_env);
        } else {
            spec = spec.env("PATH", hydrated_path());
        }
        let probe;
        if let Some(dir) = program.isolated_agent_dir {
            spec = spec
                .env("PI_CODING_AGENT_DIR", dir)
                .env("PI_CODING_AGENT_SESSION_DIR", dir.join("sessions"));
        } else {
            probe = tempfile::tempdir()?;
            spec = spec
                .env("PI_CODING_AGENT_SESSION_DIR", probe.path())
                .env("PI_CODING_AGENT_DIR", probe.path());
            if let Some(package) = crate::system_pi::managed_package(program.path)? {
                fs::copy(
                    package.join("package.json"),
                    probe.path().join("package.json"),
                )?;
                spec = spec.env("PI_PACKAGE_DIR", probe.path());
            }
        }
        let output = spawn_and_capture(spec, limit)
            .await
            .map_err(|error| match error {
                ProcessCageError::Io(source) => source,
                ProcessCageError::Timeout(_) => io::ErrorKind::TimedOut.into(),
                other => io::Error::other(other),
            })?;
        Ok(ProbeCommandOutput {
            exit_code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }
}

impl NodeAgentRegistry {
    pub async fn probe_all_agents(
        &self,
        runner: &dyn ProbeCommandRunner,
        host_pi_dir: Option<&Path>,
    ) -> Vec<NodeAgentProbeStatus> {
        let ctx = ProbeEnvContext::from_host(host_pi_dir);
        self.probe_slots(runner, &ctx, false).await
    }

    pub async fn probe_all_agents_with_context(
        &self,
        runner: &dyn ProbeCommandRunner,
        ctx: &ProbeEnvContext,
    ) -> Vec<NodeAgentProbeStatus> {
        self.probe_slots(runner, ctx, false).await
    }

    pub(crate) async fn discover(
        &self,
        runner: &dyn ProbeCommandRunner,
    ) -> Vec<NodeAgentProbeStatus> {
        let ctx = ProbeEnvContext::from_host(None);
        self.probe_slots(runner, &ctx, true).await
    }

    async fn probe_slots(
        &self,
        runner: &dyn ProbeCommandRunner,
        ctx: &ProbeEnvContext,
        discover: bool,
    ) -> Vec<NodeAgentProbeStatus> {
        join_all(
            self.raw_slot_configs()
                .into_iter()
                .map(|slot| self.probe_slot(slot, runner, ctx, discover)),
        )
        .await
    }

    async fn probe_slot(
        &self,
        slot: NodeAgentSlotConfig,
        runner: &dyn ProbeCommandRunner,
        ctx: &ProbeEnvContext,
        discover: bool,
    ) -> NodeAgentProbeStatus {
        let mut status = empty_status(slot.adapter.clone(), slot.enabled);
        let mut notes = Vec::new();
        let isolated = match slot.adapter {
            AdapterKind::BuiltinPi => {
                let dir = self.home.builtin_pi_agent_dir();
                match builtin_providers(&self.home) {
                    Ok(providers) => {
                        status.auth_state = if providers.iter().any(|p| p.has_api_key)
                            || has_pi_auth_file(&dir.join("auth.json"))
                        {
                            AgentAuthState::Ready
                        } else {
                            missing_credentials(&slot.adapter)
                        };
                    }
                    Err(_) => notes.push("无法读取 Hitch Agent 的 models.json".into()),
                }
                Some(dir)
            }
            AdapterKind::SystemPi => {
                if let Some(root) = ctx.host_pi_dir.as_deref() {
                    let skills = if root.ends_with("skills") {
                        root.to_owned()
                    } else {
                        root.join("skills")
                    };
                    match skill_count(&skills) {
                        Ok(count) => notes.push(format!(
                            "Detected {count} local skills in ~/.pi/agent/skills"
                        )),
                        Err(_) => notes.push("无法读取本地 Pi skills 目录".into()),
                    }
                    if has_pi_credentials(root) {
                        status.auth_state = AgentAuthState::Ready;
                    }
                }
                None
            }
            _ => None,
        };
        let mut usable = false;
        let mut bridge_ready = true;
        let slot_path = effective_path(&ctx.hydrated_path, &slot.extra_env);
        let binary = resolve_binary(&self.home, &slot, slot_path);

        if matches!(slot.adapter, AdapterKind::Codex | AdapterKind::Claude) {
            let (name, bridge) = if slot.adapter == AdapterKind::Codex {
                ("codex", "codex-acp")
            } else {
                ("claude", "claude-agent-acp")
            };
            if let Some(explicit) = slot.binary_path.as_deref().filter(|s| !s.trim().is_empty()) {
                if Path::new(explicit)
                    .file_stem()
                    .is_some_and(|stem| stem.eq_ignore_ascii_case(name))
                {
                    notes.push(format!(
                        "binary_path 需要指向 {bridge} 而非 {name}，请清空以自动使用 ACP 桥接 (binary_path requires {bridge}, not {name}. Clear it to use the npx ACP bridge)"
                    ));
                }
            } else if resolve_executable(&[bridge], slot_path).is_some() {
                bridge_ready = true;
            } else {
                bridge_ready = match crate::quirks::npx_in(slot_path) {
                    Ok(path)
                        if binary.is_some()
                            && slot.enabled
                            && self.ensure_enabled(&slot.adapter).is_ok() =>
                    {
                        let npx = ProbeProgram {
                            path: &path,
                            isolated_agent_dir: None,
                            path_env: Some(slot_path),
                        };
                        matches!(run_probe(runner, npx, &["--version"]).await, Ok(output) if output.exit_code == 0)
                    }
                    Ok(_) => true,
                    Err(_) => false,
                };
                if !bridge_ready {
                    notes.push(format!(
                        "未检测到全局 {bridge} 或可用 npx，请安装 Node.js 或全局安装 {bridge}"
                    ));
                }
            }
        }

        if let Some(path) = binary {
            status.resolved_path = Some(path.to_string_lossy().into_owned());
            status.binary_found = true;
            // A disabled slot can report file presence but must never launch a process.
            if slot.enabled {
                let program = ProbeProgram {
                    path: &path,
                    isolated_agent_dir: isolated.as_deref(),
                    path_env: Some(slot_path),
                };
                let result = check_cli(self, runner, program, ctx, &mut status).await;
                if slot.adapter == AdapterKind::Omp && matches!(result, Ok(Some(0))) {
                    status.auth_state = omp_auth(&slot, ctx);
                }
                if self.ensure_enabled(&slot.adapter).is_err() {
                    return empty_status(slot.adapter, false);
                }
                match result {
                    Ok(None) => return empty_status(slot.adapter, false),
                    Ok(Some(0)) => {
                        usable = bridge_ready
                            && (slot.adapter != AdapterKind::BuiltinPi
                                || status.auth_state == AgentAuthState::Ready)
                            && !matches!(
                                status.auth_state,
                                AgentAuthState::MissingCredentials { .. }
                            )
                    }
                    Ok(Some(code)) => notes.push(format!("CLI 探测返回退出码 {code}")),
                    Err(error) if error.kind() == io::ErrorKind::TimedOut => {
                        notes.push("CLI 探测超时 (CLI probe timed out)".into())
                    }
                    Err(error) => notes.push(format!("CLI 探测失败: {}", error.kind())),
                }
            }
        }

        if discover {
            status.enabled = usable;
        }
        if !status.binary_found || (slot.enabled && !usable && bridge_ready) {
            notes.push(
                match slot.adapter {
                    AdapterKind::Codex => {
                        "未检测到可用 Codex CLI，请安装 npm i -g @openai/codex 并运行 codex login"
                    }
                    AdapterKind::Claude => {
                        "未检测到可用 Claude Code，请安装后运行 claude auth login"
                    }
                    AdapterKind::Antigravity => {
                        "未检测到可用 Antigravity CLI (agy/antigravity)，请安装并登录"
                    }
                    AdapterKind::BuiltinPi => {
                        "请安装内置 Hitch Agent 运行时并在设置中配置模型供应商与密钥"
                    }
                    AdapterKind::Omp
                        if status.binary_found
                            && matches!(
                                status.auth_state,
                                AgentAuthState::MissingCredentials { .. }
                            ) =>
                    {
                        "未发现 OMP 登录凭据，请运行 omp login"
                    }
                    AdapterKind::Omp => "未检测到可用 OMP CLI，请安装 oh-my-pi 并运行 omp login",
                    AdapterKind::SystemPi => {
                        "未检测到可用 Pi CLI，请确认 pi 在 PATH 中并运行 pi 配置模型供应商"
                    }
                    AdapterKind::CustomAcp { .. } => "请检查设置中的自定义 ACP 命令路径与参数",
                }
                .into(),
            );
        } else if slot.adapter == AdapterKind::Omp
            && slot.enabled
            && status.auth_state == AgentAuthState::Unknown
        {
            notes.push("OMP 登录状态未确认，请运行 omp login 核实".into());
        } else if slot.adapter == AdapterKind::Antigravity
            && slot.enabled
            && status.auth_state == AgentAuthState::Unknown
        {
            let ver = status
                .version
                .as_deref()
                .map(|v| format!(" (v{v})"))
                .unwrap_or_default();
            notes.push(format!(
                "已检测到 Antigravity CLI{ver}，尚未发现本地登录凭据，请运行 agy 确认账号状态"
            ));
        }

        if !notes.is_empty() && (slot.enabled || !status.binary_found) {
            status.detail_note = Some(notes.join("；"));
        }
        status
    }
}

pub(crate) fn empty_status(adapter: AdapterKind, enabled: bool) -> NodeAgentProbeStatus {
    NodeAgentProbeStatus {
        adapter,
        enabled,
        binary_found: false,
        resolved_path: None,
        version: None,
        auth_state: AgentAuthState::Unknown,
        quota_state: QuotaHealthState::Healthy,
        detail_note: None,
    }
}

pub(crate) fn resolve_binary(
    home: &HitchHomePaths,
    slot: &NodeAgentSlotConfig,
    hydrated_path: &str,
) -> Option<PathBuf> {
    if let Some(name) = slot
        .binary_path
        .as_deref()
        .filter(|path| !path.trim().is_empty())
    {
        return resolve_executable(&[name], hydrated_path);
    }
    match slot.adapter {
        AdapterKind::Codex => resolve_executable(&["codex"], hydrated_path),
        AdapterKind::Antigravity => resolve_executable(&["agy", "antigravity"], hydrated_path),
        AdapterKind::Claude => resolve_executable(&["claude", "claude-code"], hydrated_path),
        AdapterKind::BuiltinPi => {
            let managed = home.root.join("runtimes/pi/node_modules/.bin/pi");
            let managed_str = managed.to_string_lossy();
            resolve_executable(&[managed_str.as_ref()], hydrated_path)
        }
        AdapterKind::Omp => resolve_executable(&["omp"], hydrated_path),
        AdapterKind::SystemPi => resolve_executable(&["pi"], hydrated_path),
        AdapterKind::CustomAcp { .. } => None,
    }
}

fn skill_count(skills: &Path) -> io::Result<usize> {
    let entries = match fs::read_dir(skills) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut count = 0;
    for entry in entries {
        let entry = entry?;
        if entry.file_type()?.is_dir() && entry.path().join("SKILL.md").is_file() {
            count += 1;
        }
    }
    Ok(count)
}

fn omp_auth(slot: &NodeAgentSlotConfig, ctx: &ProbeEnvContext) -> AgentAuthState {
    let has_key = [
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GEMINI_API_KEY",
        "OPENROUTER_API_KEY",
    ]
    .iter()
    .any(|key| {
        slot.extra_env
            .get(*key)
            .map_or_else(|| ctx.env_non_empty(key), |v| !v.trim().is_empty())
    });
    if has_key {
        return AgentAuthState::Ready;
    }
    let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let dir = slot
        .extra_env
        .get("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            slot.extra_env
                .get(home)
                .map(PathBuf::from)
                .or_else(|| ctx.user_home.clone())
                .map(|p| p.join(".omp/agent"))
        });
    let Some(dir) = dir else {
        return AgentAuthState::Unknown;
    };
    // A clean ACP handshake creates agent.db even without a login.
    let db = dir.join("agent.db").is_file();
    let configured = dir.join("models.yml").is_file() || dir.join("config.yml").is_file();
    if db && configured {
        AgentAuthState::Ready
    } else if db || configured {
        AgentAuthState::Unknown
    } else {
        missing_credentials(&slot.adapter)
    }
}

fn missing_credentials(adapter: &AdapterKind) -> AgentAuthState {
    AgentAuthState::MissingCredentials {
        hint: match adapter {
            AdapterKind::Codex => "请运行 codex login 或配置 OPENAI_API_KEY",
            AdapterKind::Claude => "请运行 claude auth login 或配置 ANTHROPIC_API_KEY",
            AdapterKind::Antigravity => "请运行 agy 登录账号",
            AdapterKind::BuiltinPi => "请在设置中为 Hitch Agent 配置模型供应商与密钥",
            AdapterKind::Omp => "请运行 omp login 或配置模型供应商凭据",
            AdapterKind::SystemPi => "请运行 pi 配置本地模型供应商与凭据",
            AdapterKind::CustomAcp { .. } => "请在目标节点配置对应引擎凭据",
        }
        .into(),
    }
}

async fn run_probe(
    runner: &dyn ProbeCommandRunner,
    program: ProbeProgram<'_>,
    args: &[&str],
) -> io::Result<ProbeCommandOutput> {
    timeout(PROBE_TIMEOUT, runner.run(program, args, PROBE_TIMEOUT)).await?
}

async fn check_cli(
    registry: &NodeAgentRegistry,
    runner: &dyn ProbeCommandRunner,
    program: ProbeProgram<'_>,
    ctx: &ProbeEnvContext,
    status: &mut NodeAgentProbeStatus,
) -> io::Result<Option<i32>> {
    if registry.ensure_enabled(&status.adapter).is_err() {
        return Ok(None);
    }
    let output = run_probe(runner, program, &["--version"]).await?;
    if output.exit_code == 0 {
        status.version = parse_version_from_output(&output);
    }
    apply_health(status, &output);
    if output.exit_code != 0 {
        return Ok(Some(output.exit_code));
    }

    match status.adapter {
        AdapterKind::Codex => {
            if status.auth_state == AgentAuthState::Unknown {
                if registry.ensure_enabled(&status.adapter).is_err() {
                    return Ok(None);
                }
                match run_probe(runner, program, &["login", "status"]).await {
                    Ok(auth) => {
                        apply_health(status, &auth);
                        if auth.exit_code == 0 && status.auth_state == AgentAuthState::Unknown {
                            status.auth_state = AgentAuthState::Ready;
                        }
                        if ctx.env_non_empty("OPENAI_API_KEY") {
                            status.auth_state = AgentAuthState::Ready;
                            return Ok(Some(0));
                        }
                        if status.auth_state == AgentAuthState::Unknown {
                            if has_codex_auth_file(ctx.user_home.as_deref()) {
                                status.auth_state = AgentAuthState::Ready;
                                return Ok(Some(0));
                            }
                            if auth.exit_code != 0 {
                                status.auth_state = missing_credentials(&status.adapter);
                            }
                        }
                        return Ok(Some(if status.auth_state == AgentAuthState::Ready {
                            0
                        } else {
                            auth.exit_code
                        }));
                    }
                    Err(err) => {
                        if err.kind() == io::ErrorKind::TimedOut {
                            return Err(err);
                        }
                        if ctx.env_non_empty("OPENAI_API_KEY")
                            || has_codex_auth_file(ctx.user_home.as_deref())
                        {
                            status.auth_state = AgentAuthState::Ready;
                            return Ok(Some(0));
                        }
                        return Err(err);
                    }
                }
            }
        }
        AdapterKind::Claude => {
            if status.auth_state == AgentAuthState::Unknown {
                if registry.ensure_enabled(&status.adapter).is_err() {
                    return Ok(None);
                }
                match run_probe(runner, program, &["auth", "status"]).await {
                    Ok(auth) => {
                        apply_health(status, &auth);
                        if auth.exit_code == 0 && status.auth_state == AgentAuthState::Unknown {
                            status.auth_state = AgentAuthState::Ready;
                        }
                        if ctx.env_non_empty("ANTHROPIC_API_KEY") {
                            status.auth_state = AgentAuthState::Ready;
                            return Ok(Some(0));
                        }
                        if status.auth_state == AgentAuthState::Unknown {
                            if has_claude_credentials_file(ctx.user_home.as_deref()) {
                                status.auth_state = AgentAuthState::Ready;
                                return Ok(Some(0));
                            }
                            if auth.exit_code != 0 {
                                status.auth_state = missing_credentials(&status.adapter);
                            }
                        }
                        return Ok(Some(if status.auth_state == AgentAuthState::Ready {
                            0
                        } else {
                            auth.exit_code
                        }));
                    }
                    Err(err) => {
                        if err.kind() == io::ErrorKind::TimedOut {
                            return Err(err);
                        }
                        if ctx.env_non_empty("ANTHROPIC_API_KEY")
                            || has_claude_credentials_file(ctx.user_home.as_deref())
                        {
                            status.auth_state = AgentAuthState::Ready;
                            return Ok(Some(0));
                        }
                        return Err(err);
                    }
                }
            }
        }
        AdapterKind::Antigravity => {
            if status.auth_state == AgentAuthState::Unknown
                && has_antigravity_auth_trace(ctx)
            {
                status.auth_state = AgentAuthState::Ready;
            }
        }
        AdapterKind::SystemPi => {
            if status.auth_state == AgentAuthState::Unknown {
                if ctx.host_pi_dir.as_deref().is_some_and(has_pi_credentials) {
                    status.auth_state = AgentAuthState::Ready;
                } else {
                    status.auth_state = missing_credentials(&status.adapter);
                }
            }
        }
        AdapterKind::Omp | AdapterKind::BuiltinPi | AdapterKind::CustomAcp { .. } => {}
    }

    Ok(Some(output.exit_code))
}

pub(crate) fn parse_version_from_output(output: &ProbeCommandOutput) -> Option<String> {
    static VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$").unwrap()
    });
    static BUILD_META_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-9A-Za-z.-]+$").unwrap());

    output
        .stdout
        .split_whitespace()
        .chain(output.stderr.split_whitespace())
        .map(|word| word.trim_matches(|c: char| matches!(c, ',' | ';' | '(' | ')')))
        .map(|word| {
            word.strip_prefix("omp/")
                .unwrap_or(word)
                .trim_start_matches('v')
        })
        .find_map(|word| {
            if word.is_empty()
                || word.len() > 64
                || word
                    .chars()
                    .any(|c| matches!(c, '=' | '?' | '&' | '@' | ':' | '/' | '\\'))
            {
                return None;
            }
            let base = if let Some((head, meta)) = word.split_once('+') {
                if meta.is_empty() || !BUILD_META_RE.is_match(meta) {
                    return None;
                }
                head
            } else {
                word
            };
            VERSION_RE.is_match(base).then(|| base.to_owned())
        })
}

fn non_empty_str(value: Option<&serde_json::Value>) -> bool {
    value
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty())
}

fn json_has_non_empty_credential_key(
    value: &serde_json::Value,
    keys: &[&str],
    depth: usize,
) -> bool {
    if depth > 4 {
        return false;
    }
    match value {
        serde_json::Value::Object(map) => map.iter().any(|(k, v)| {
            (keys.iter().any(|allowed| allowed == k) && non_empty_str(Some(v)))
                || json_has_non_empty_credential_key(v, keys, depth + 1)
        }),
        serde_json::Value::Array(items) => items
            .iter()
            .any(|item| json_has_non_empty_credential_key(item, keys, depth + 1)),
        _ => false,
    }
}

fn json_file_has_credential_keys(path: &Path, keys: &[&str]) -> bool {
    let Ok(text) = fs::read_to_string(path) else {
        return false;
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return false;
    };
    json_has_non_empty_credential_key(&json, keys, 0)
}

fn has_codex_auth_file(home: Option<&Path>) -> bool {
    let Some(home) = home else {
        return false;
    };
    json_file_has_credential_keys(
        &home.join(".codex").join("auth.json"),
        &[
            "OPENAI_API_KEY",
            "access_token",
            "refresh_token",
            "id_token",
            "api_key",
            "apiKey",
        ],
    )
}

fn has_claude_credentials_file(home: Option<&Path>) -> bool {
    let Some(home) = home else {
        return false;
    };
    if json_file_has_credential_keys(
        &home.join(".claude").join(".credentials.json"),
        &[
            "accessToken",
            "access_token",
            "refreshToken",
            "refresh_token",
            "apiKey",
            "api_key",
            "primaryApiKey",
        ],
    ) {
        return true;
    }
    let claude_json = home.join(".claude.json");
    let Ok(text) = fs::read_to_string(claude_json) else {
        return false;
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
        return false;
    };
    non_empty_str(json.get("primaryApiKey"))
        || non_empty_str(json.get("apiKey"))
        || non_empty_str(json.get("api_key"))
        || json.get("oauthAccount").is_some_and(|v| {
            json_has_non_empty_credential_key(
                v,
                &[
                    "accessToken",
                    "access_token",
                    "refreshToken",
                    "refresh_token",
                ],
                0,
            )
        })
}

fn has_antigravity_auth_trace(ctx: &ProbeEnvContext) -> bool {
    if ctx.env_non_empty("GEMINI_API_KEY")
        || ctx.env_non_empty("GOOGLE_API_KEY")
        || ctx.env_non_empty("ANTIGRAVITY_API_KEY")
    {
        return true;
    }
    let Some(home) = ctx.user_home.as_deref() else {
        return false;
    };
    let candidates = [
        home.join(".gemini").join("oauth_creds.json"),
        home.join(".gemini").join("google_accounts.json"),
        home.join(".config").join("antigravity").join("auth.json"),
        home.join(".config")
            .join("antigravity")
            .join("credentials.json"),
        home.join(".config")
            .join("antigravity")
            .join("session.json"),
        home.join("Library")
            .join("Application Support")
            .join("Antigravity")
            .join("auth.json"),
        home.join("Library")
            .join("Application Support")
            .join("Antigravity")
            .join("credentials.json"),
        home.join("AppData")
            .join("Roaming")
            .join("Antigravity")
            .join("auth.json"),
    ];
    candidates.iter().any(|path| {
        json_file_has_credential_keys(
            path,
            &[
                "access_token",
                "accessToken",
                "refresh_token",
                "refreshToken",
                "id_token",
                "idToken",
                "token",
                "api_key",
                "apiKey",
                "session_token",
                "sessionToken",
                "active",
            ],
        )
    })
}

fn has_pi_auth_file(path: &Path) -> bool {
    json_file_has_credential_keys(
        path,
        &[
            "key",
            "apiKey",
            "api_key",
            "access",
            "accessToken",
            "access_token",
            "refresh",
            "refreshToken",
            "refresh_token",
            "token",
        ],
    )
}

fn has_pi_credentials(root: &Path) -> bool {
    if has_pi_auth_file(&root.join("auth.json")) {
        return true;
    }
    let Ok(file) = fs::File::open(root.join("models.json")) else {
        return false;
    };
    let Ok(models) = serde_json::from_reader::<_, Models>(file) else {
        return false;
    };
    models
        .providers
        .values()
        .any(|provider| provider.api_key.as_deref().is_some_and(|k| !k.trim().is_empty()))
}

fn apply_health(status: &mut NodeAgentProbeStatus, output: &ProbeCommandOutput) {
    for text in [&output.stdout, &output.stderr] {
        let lower = text.to_ascii_lowercase();
        if lower.contains("not logged in")
            || lower.contains("missing credentials")
            || lower.contains("unauthorized")
        {
            status.auth_state = missing_credentials(&status.adapter);
        } else if (lower.contains("logged in") || lower.contains("api key configured"))
            && status.auth_state == AgentAuthState::Unknown
        {
            status.auth_state = AgentAuthState::Ready;
        }
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(text) {
            if let Some(logged_in) = json["loggedIn"].as_bool() {
                status.auth_state = if logged_in {
                    AgentAuthState::Ready
                } else {
                    missing_credentials(&status.adapter)
                };
            }
            if json["error"] == "rate_limit" {
                if let Some(reset_at_ms) = json["reset_at_ms"].as_i64() {
                    status.quota_state = QuotaHealthState::Cooldown {
                        reset_at_ms,
                        reason: "Rate limited".into(),
                    };
                }
            }
        }
    }
}

#[derive(Deserialize)]
struct Models {
    #[serde(default)]
    providers: BTreeMap<String, Provider>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Provider {
    base_url: String,
    api: String,
    api_key: Option<String>,
    models: Vec<Model>,
}

#[derive(Deserialize)]
struct Model {
    id: String,
}

pub(crate) fn builtin_providers(home: &HitchHomePaths) -> io::Result<Vec<BuiltinPiProviderConfig>> {
    let file = match fs::File::open(home.builtin_pi_agent_dir().join("models.json")) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let models: Models = serde_json::from_reader(file)?;
    Ok(models
        .providers
        .into_iter()
        .map(|(name, provider)| BuiltinPiProviderConfig {
            name,
            base_url: provider.base_url,
            api: provider.api,
            models: provider.models.into_iter().map(|model| model.id).collect(),
            has_api_key: provider.api_key.is_some_and(|key| !key.is_empty()),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::NodeLocalConfig;

    struct TimeoutAuthRunner;

    #[async_trait]
    impl ProbeCommandRunner for TimeoutAuthRunner {
        async fn run(
            &self,
            _: ProbeProgram<'_>,
            args: &[&str],
            _: Duration,
        ) -> io::Result<ProbeCommandOutput> {
            match args {
                ["--version"] => Ok(ProbeCommandOutput {
                    exit_code: 0,
                    stdout: "1.2.3".into(),
                    stderr: String::new(),
                }),
                ["login", "status"] | ["auth", "status"] => Err(io::ErrorKind::TimedOut.into()),
                _ => Ok(ProbeCommandOutput {
                    exit_code: 1,
                    stdout: String::new(),
                    stderr: String::new(),
                }),
            }
        }
    }

    #[tokio::test]
    async fn discover_does_not_enable_slot_when_auth_probe_times_out_without_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(dir.path().join("hitch"));
        let fake_home = dir.path().join("user-home");
        let bin = dir.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(fake_home.join(".codex")).unwrap();
        fs::write(fake_home.join(".codex/auth.json"), "{}").unwrap();
        fs::create_dir_all(fake_home.join(".claude")).unwrap();
        fs::write(fake_home.join(".claude/.credentials.json"), "{}").unwrap();

        #[cfg(windows)]
        let ext = ".cmd";
        #[cfg(not(windows))]
        let ext = "";
        for name in ["codex", "codex-acp", "claude", "claude-agent-acp"] {
            let p = bin.join(format!("{name}{ext}"));
            fs::write(&p, "#!/bin/sh\necho ok\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            }
        }

        let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
        config.agents.codex.enabled = true;
        config.agents.codex.binary_path = None;
        config.agents.claude.enabled = true;
        config.agents.claude.binary_path = None;
        config.agents.antigravity.enabled = false;
        config.agents.builtin_pi.enabled = false;
        config.agents.system_pi.enabled = false;
        let registry = NodeAgentRegistry::new(home, config);

        let mut env_overrides = BTreeMap::new();
        env_overrides.insert("OPENAI_API_KEY".into(), String::new());
        env_overrides.insert("ANTHROPIC_API_KEY".into(), String::new());
        let ctx = ProbeEnvContext {
            hydrated_path: bin.to_string_lossy().into_owned(),
            user_home: Some(fake_home),
            host_pi_dir: None,
            env_overrides,
        };

        let probes = registry.probe_slots(&TimeoutAuthRunner, &ctx, true).await;
        let codex = probes
            .iter()
            .find(|p| p.adapter == AdapterKind::Codex)
            .unwrap();
        assert!(
            !codex.enabled,
            "first-start discover must not enable Codex when login status timed out: {codex:?}"
        );
        let claude = probes
            .iter()
            .find(|p| p.adapter == AdapterKind::Claude)
            .unwrap();
        assert!(
            !claude.enabled,
            "first-start discover must not enable Claude when auth status timed out: {claude:?}"
        );
    }

    #[tokio::test]
    async fn discover_does_not_enable_claude_on_account_uuid_metadata_or_auth_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(dir.path().join("hitch"));
        let fake_home = dir.path().join("user-home");
        let bin = dir.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&fake_home).unwrap();
        fs::write(
            fake_home.join(".claude.json"),
            r#"{"oauthAccount":{"accountUuid":"acct-uuid-123","emailAddress":"a@b.invalid","organizationUuid":"org-1"}}"#,
        )
        .unwrap();

        #[cfg(windows)]
        let ext = ".cmd";
        #[cfg(not(windows))]
        let ext = "";
        for name in ["claude", "claude-agent-acp"] {
            let p = bin.join(format!("{name}{ext}"));
            fs::write(&p, "#!/bin/sh\necho ok\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            }
        }

        let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
        config.agents.claude.enabled = true;
        config.agents.claude.binary_path = None;
        config.agents.codex.enabled = false;
        config.agents.antigravity.enabled = false;
        config.agents.builtin_pi.enabled = false;
        config.agents.system_pi.enabled = false;
        let registry = NodeAgentRegistry::new(home, config);

        let mut env_overrides = BTreeMap::new();
        env_overrides.insert("ANTHROPIC_API_KEY".into(), String::new());
        let ctx = ProbeEnvContext {
            hydrated_path: bin.to_string_lossy().into_owned(),
            user_home: Some(fake_home.clone()),
            host_pi_dir: None,
            env_overrides,
        };

        let probes = registry.probe_slots(&TimeoutAuthRunner, &ctx, true).await;
        let claude = probes
            .iter()
            .find(|p| p.adapter == AdapterKind::Claude)
            .unwrap();
        assert_ne!(
            claude.auth_state,
            AgentAuthState::Ready,
            "oauthAccount.accountUuid + timed-out auth probe must never mark Claude Ready: {claude:?}"
        );
        assert!(
            !claude.enabled,
            "first-start discover must not auto-enable Claude on accountUuid metadata + timeout: {claude:?}"
        );

        // Even with real credentials present, a timed-out auth probe must not auto-enable on first start.
        fs::create_dir_all(fake_home.join(".claude")).unwrap();
        fs::write(
            fake_home.join(".claude/.credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"dummy-token"}}"#,
        )
        .unwrap();
        let probes_with_creds = registry.probe_slots(&TimeoutAuthRunner, &ctx, true).await;
        let claude_with_creds = probes_with_creds
            .iter()
            .find(|p| p.adapter == AdapterKind::Claude)
            .unwrap();
        assert_ne!(
            claude_with_creds.auth_state,
            AgentAuthState::Ready,
            "timed-out auth probe must never mark Claude Ready: {claude_with_creds:?}"
        );
        assert!(
            !claude_with_creds.enabled,
            "first-start discover must not auto-enable Claude when auth probe times out: {claude_with_creds:?}"
        );
    }

    #[test]
    fn parse_version_sanitizes_build_metadata_and_rejects_credentials() {
        let parse = |stdout: &str| {
            parse_version_from_output(&ProbeCommandOutput {
                exit_code: 0,
                stdout: stdout.into(),
                stderr: String::new(),
            })
        };
        assert_eq!(parse("codex 1.2.3+token=dummy"), None);
        assert_eq!(parse("codex 1.2.3-token=dummy"), None);
        assert_eq!(parse("127.0.0.1"), None);
        assert_eq!(parse("codex 1.2.3+build.42"), Some("1.2.3".into()));
        assert_eq!(parse("v2.3.4-beta.1"), Some("2.3.4-beta.1".into()));
        assert_eq!(parse("tool 1.2"), Some("1.2".into()));
    }
}
