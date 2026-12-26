//! Read-only CLI health checks. Never return raw command output or provider secrets.
use crate::{
    config::HitchHomePaths,
    process_cage::{ManagedCommandSpec, ProcessCageError, StdioMode, spawn_and_capture},
    registry::NodeAgentRegistry,
};
use async_trait::async_trait;
use futures::future::join_all;
use hitchd_protocol::{
    AdapterKind, AgentAuthState, BuiltinPiProviderConfig, NodeAgentProbeStatus,
    NodeAgentSlotConfig, QuotaHealthState,
};
use serde::Deserialize;
use std::{
    collections::BTreeMap,
    env, fs, io,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::time::timeout;

const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Copy)]
pub struct ProbeProgram<'a> {
    pub path: &'a Path,
    pub isolated_agent_dir: Option<&'a Path>,
}

pub struct ProbeCommandOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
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
            .args(args.iter().copied())
            .stdin(StdioMode::Null);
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
        self.probe_slots(runner, host_pi_dir, false).await
    }

    pub(crate) async fn discover(
        &self,
        runner: &dyn ProbeCommandRunner,
    ) -> Vec<NodeAgentProbeStatus> {
        self.probe_slots(runner, None, true).await
    }

    async fn probe_slots(
        &self,
        runner: &dyn ProbeCommandRunner,
        host_pi_dir: Option<&Path>,
        discover: bool,
    ) -> Vec<NodeAgentProbeStatus> {
        let host = host_pi_dir
            .map(Path::to_owned)
            .or_else(|| env::var_os("PI_CODING_AGENT_DIR").map(PathBuf::from))
            .or_else(|| env::home_dir().map(|dir| dir.join(".pi/agent")));
        join_all(
            self.all_slot_configs()
                .into_iter()
                .map(|slot| self.probe_slot(slot, runner, host.as_deref(), discover)),
        )
        .await
    }

    async fn probe_slot(
        &self,
        slot: NodeAgentSlotConfig,
        runner: &dyn ProbeCommandRunner,
        host: Option<&Path>,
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
                            || dir.join("auth.json").is_file()
                        {
                            AgentAuthState::Ready
                        } else {
                            missing_credentials(&slot.adapter)
                        };
                    }
                    Err(_) => notes.push("Cannot read Hitch Agent models.json".into()),
                }
                Some(dir)
            }
            AdapterKind::SystemPi => {
                if let Some(root) = host {
                    let skills = if root.ends_with("skills") {
                        root.to_owned()
                    } else {
                        root.join("skills")
                    };
                    match skill_count(&skills) {
                        Ok(count) => notes.push(format!(
                            "Detected {count} local skills in ~/.pi/agent/skills"
                        )),
                        Err(_) => notes.push("Cannot read local Pi skills".into()),
                    }
                    if root.join("auth.json").is_file() {
                        status.auth_state = AgentAuthState::Ready;
                    }
                }
                None
            }
            _ => None,
        };
        let mut usable = false;
        let mut bridge_ready = true;
        let binary = resolve_binary(&self.home, &slot);
        if matches!(slot.adapter, AdapterKind::Codex | AdapterKind::Claude) {
            if let Some(binary) = slot.binary_path.as_deref().filter(|s| !s.trim().is_empty()) {
                let (name, bridge) = if slot.adapter == AdapterKind::Codex {
                    ("codex", "codex-acp")
                } else {
                    ("claude", "claude-agent-acp")
                };
                if Path::new(binary)
                    .file_stem()
                    .is_some_and(|stem| stem.eq_ignore_ascii_case(name))
                {
                    notes.push(format!("binary_path requires {bridge}, not {name}. Clear it to use the npx ACP bridge"));
                }
            } else {
                bridge_ready = match crate::quirks::npx() {
                    Ok(path)
                        if binary.is_ok()
                            && slot.enabled
                            && self.ensure_enabled(&slot.adapter).is_ok() =>
                    {
                        let npx = ProbeProgram {
                            path: &path,
                            isolated_agent_dir: None,
                        };
                        matches!(run_probe(runner, npx, &["--version"]).await, Ok(output) if output.exit_code == 0)
                    }
                    Ok(_) => true,
                    Err(_) => false,
                };
                if !bridge_ready {
                    notes.push("Install Node.js with working npx for the ACP bridge".into());
                }
            }
        }
        match binary {
            Ok(path) => {
                status.resolved_path = Some(path.to_string_lossy().into_owned());
                status.binary_found = true;
                // A disabled slot can report file presence but must never launch a process.
                if slot.enabled {
                    let program = ProbeProgram {
                        path: &path,
                        isolated_agent_dir: isolated.as_deref(),
                    };
                    let result = check_cli(self, runner, program, &mut status).await;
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
                        Ok(Some(code)) => notes.push(format!("CLI probe exited with code {code}")),
                        Err(error) if error.kind() == io::ErrorKind::TimedOut => {
                            notes.push("CLI probe timed out".into())
                        }
                        Err(error) => notes.push(format!("CLI probe failed: {}", error.kind())),
                    }
                }
            }
            Err(which::Error::CannotFindBinaryPath) => {}
            Err(error) => notes.push(error.to_string()),
        }
        if discover {
            status.enabled = usable;
        }
        if !status.binary_found || (slot.enabled && !usable && bridge_ready) {
            notes.push(
                match slot.adapter {
                    AdapterKind::Codex => {
                        "Install Codex CLI (npm i -g @openai/codex), then run codex login"
                    }
                    AdapterKind::Claude => "Install Claude Code, then run claude auth login",
                    AdapterKind::Antigravity => "Install Antigravity CLI, then run agy to sign in",
                    AdapterKind::BuiltinPi => {
                        "Install Hitch Agent and configure its provider in Settings"
                    }
                    AdapterKind::SystemPi => {
                        "Install Pi CLI on PATH and run pi to configure a provider"
                    }
                    AdapterKind::CustomAcp { .. } => "Check the custom ACP command in Settings",
                }
                .into(),
            );
        } else if slot.adapter == AdapterKind::Antigravity
            && status.auth_state == AgentAuthState::Unknown
        {
            notes.push("Sign-in not verified. Run agy to check your account".into());
        }
        if !notes.is_empty() {
            status.detail_note = Some(notes.join(". "));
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

fn resolve_binary(home: &HitchHomePaths, slot: &NodeAgentSlotConfig) -> which::Result<PathBuf> {
    if let Some(name) = slot
        .binary_path
        .as_deref()
        .filter(|path| !path.trim().is_empty())
    {
        return which::which(name);
    }
    match slot.adapter {
        AdapterKind::Codex => which::which("codex"),
        AdapterKind::Antigravity => which::which("agy"),
        AdapterKind::Claude => which::which("claude"),
        AdapterKind::BuiltinPi => which::which(home.root.join("runtimes/pi/node_modules/.bin/pi")),
        AdapterKind::SystemPi => which::which("pi"),
        AdapterKind::CustomAcp { .. } => Err(which::Error::CannotFindBinaryPath),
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

fn missing_credentials(adapter: &AdapterKind) -> AgentAuthState {
    AgentAuthState::MissingCredentials {
        hint: match adapter {
            AdapterKind::Codex => "Run codex login",
            AdapterKind::Claude => "Run claude auth login",
            AdapterKind::Antigravity => "Run agy to sign in",
            AdapterKind::BuiltinPi => "Configure the Hitch Agent provider in Settings",
            AdapterKind::SystemPi => "Run pi to configure a provider",
            AdapterKind::CustomAcp { .. } => "Configure credentials on the target node",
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
    status: &mut NodeAgentProbeStatus,
) -> io::Result<Option<i32>> {
    if registry.ensure_enabled(&status.adapter).is_err() {
        return Ok(None);
    }
    let output = run_probe(runner, program, &["--version"]).await?;
    if output.exit_code == 0 {
        status.version = output
            .stdout
            .split_whitespace()
            .chain(output.stderr.split_whitespace())
            .map(|word| word.trim_start_matches('v'))
            .find(|word| {
                word.contains('.') && word.split('.').all(|part| part.parse::<u32>().is_ok())
            })
            .map(str::to_owned);
    }
    apply_health(status, &output);
    if output.exit_code == 0 && status.auth_state == AgentAuthState::Unknown {
        let args = match status.adapter {
            AdapterKind::Codex => ["login", "status"],
            AdapterKind::Claude => ["auth", "status"],
            _ => return Ok(Some(output.exit_code)),
        };
        if registry.ensure_enabled(&status.adapter).is_err() {
            return Ok(None);
        }
        let auth = run_probe(runner, program, &args).await?;
        apply_health(status, &auth);
        if auth.exit_code == 0 && status.auth_state == AgentAuthState::Unknown {
            status.auth_state = AgentAuthState::Ready;
        }
        return Ok(Some(auth.exit_code));
    }
    Ok(Some(output.exit_code))
}

fn apply_health(status: &mut NodeAgentProbeStatus, output: &ProbeCommandOutput) {
    for text in [&output.stdout, &output.stderr] {
        let lower = text.to_ascii_lowercase();
        if lower.contains("not logged in")
            || lower.contains("missing credentials")
            || lower.contains("unauthorized")
        {
            status.auth_state = missing_credentials(&status.adapter);
        } else if lower.contains("logged in") && status.auth_state == AgentAuthState::Unknown {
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
