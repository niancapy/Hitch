//! Device-local settings. Only a missing file permits initialization.
pub use crate::system_pi::Mirror as SystemPiMirror;
use crate::{probe::ProbeCommandRunner, registry::NodeAgentRegistry};
use hitchd_protocol::{
    AdapterKind, AgentOpensAs, DEFAULT_PORT, HOME_ENV, NodeAgentProbeStatus, NodeAgentSlotConfig,
    NodeAgentSlotPatch, NodeSettingsPatchParams,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Write},
    path::PathBuf,
};
use tempfile::NamedTempFile;
use thiserror::Error;

#[derive(Debug, Clone)]
pub struct HitchHomePaths {
    pub(crate) root: PathBuf,
}

impl HitchHomePaths {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn from_env() -> io::Result<Self> {
        if let Some(root) = env::var_os(HOME_ENV).filter(|root| !root.is_empty()) {
            return Ok(Self::new(root));
        }
        let home = env::home_dir()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "missing home directory"))?;
        Ok(Self::new(home.join(".hitch")))
    }

    pub fn node_local_toml(&self) -> PathBuf {
        self.root.join("node.local.toml")
    }
    pub fn state_sqlite(&self) -> PathBuf {
        self.root.join("state.sqlite")
    }
    pub fn extensions_dir(&self) -> PathBuf {
        self.root.join("runtimes/extensions")
    }
    pub fn builtin_pi_agent_dir(&self) -> PathBuf {
        self.root.join("runtimes/pi/agent-dir")
    }
    pub fn worktrees_dir(&self) -> PathBuf {
        self.root.join("worktrees")
    }
    pub fn mind_dir(&self) -> PathBuf {
        self.root.join("mind")
    }
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("revision conflict: expected {expected}, actual {actual}")]
    RevisionConflict { expected: u64, actual: u64 },
    #[error("settings target a different node")]
    WrongNode,
    #[error("invalid or unknown agent slot")]
    InvalidSlot,
    #[error("invalid daily API cap")]
    InvalidCap,
    #[error("scrollback_ring_bytes must be between 4096 and 67108864")]
    InvalidScrollback,
    #[error("configuration revision exceeds the safe integer range")]
    RevisionOverflow,
    #[error("invalid node.local.toml")]
    Parse(#[from] toml::de::Error),
    #[error("cannot serialize node.local.toml")]
    Serialize(#[from] toml::ser::Error),
    #[error("configuration I/O failed: {0}")]
    Io(#[from] io::Error),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NodeLocalConfig {
    #[serde(default)]
    pub external_skill_sync: hitchd_protocol::ExternalSkillSync,
    #[serde(default = "default_true")]
    pub bots_enabled: bool,
    pub config_revision: u64,
    pub node_id: String,
    pub display_name: String,
    pub listen_addr: String,
    pub worktree_root: String,
    pub budget_and_safety: BudgetAndSafety,
    pub agents: Agents,
    pub ssh_preferences: SshPreferences,
    #[serde(default)]
    pub terminal_and_surface: TerminalAndSurfaceConfig,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TerminalAndSurfaceConfig {
    pub default_shell: String,
    pub default_shell_args: Vec<String>,
    pub scrollback_ring_bytes: usize,
    pub exited_retention_secs: u64,
}

pub const MIN_SCROLLBACK_RING_BYTES: usize = 4 * 1024;
pub const MAX_SCROLLBACK_RING_BYTES: usize = 64 * 1024 * 1024;

impl Default for TerminalAndSurfaceConfig {
    fn default() -> Self {
        Self {
            default_shell: String::new(),
            default_shell_args: Vec::new(),
            scrollback_ring_bytes: 2_097_152,
            exited_retention_secs: 3600,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BudgetAndSafety {
    pub daily_api_cap_usd: f64,
    pub enable_os_sandbox: bool,
    pub auto_allow_command_prefixes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SshPreferences {
    pub auto_scan_ssh_config: bool,
    pub use_control_master_mux: bool,
    pub auto_install_remote_service: bool,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Agents {
    pub codex: AgentSlotConfig,
    pub antigravity: AgentSlotConfig,
    pub claude: AgentSlotConfig,
    pub builtin_pi: AgentSlotConfig,
    pub system_pi: AgentSlotConfig,
    #[serde(default)]
    pub omp: AgentSlotConfig,
    pub custom_acp: Vec<CustomAcpSlotConfig>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AgentSlotConfig {
    pub enabled: bool,
    pub binary_path: Option<String>,
    pub default_provider: Option<String>,
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
    pub args: Vec<String>,
    pub extra_env: BTreeMap<String, String>,
    pub opens_as: AgentOpensAs,
    pub tui_command: Option<String>,
    pub tui_extra_args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CustomAcpSlotConfig {
    pub slot_id: String,
    pub label: String,
    pub enabled: bool,
    pub command: String,
    pub default_provider: Option<String>,
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub extra_env: BTreeMap<String, String>,
    #[serde(default)]
    pub opens_as: AgentOpensAs,
    #[serde(default)]
    pub tui_command: Option<String>,
    #[serde(default)]
    pub tui_extra_args: Vec<String>,
}

fn hostname() -> String {
    let key = if cfg!(windows) {
        "COMPUTERNAME"
    } else {
        "HOSTNAME"
    };
    let name = env::var(key).ok().filter(|name| !name.trim().is_empty());
    #[cfg(unix)]
    let name = name.or_else(|| fs::read_to_string("/etc/hostname").ok());
    name.as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("Hitch")
        .into()
}

fn default_true() -> bool {
    true
}

impl NodeLocalConfig {
    pub fn bots_enabled(&self) -> bool {
        self.bots_enabled && env::var_os("HITCH_DISABLE_BOTS").as_deref() != Some("1".as_ref())
    }

    /// Only first startup may run discovery. A competing creator owns its settings.
    pub async fn initialize(
        home: &HitchHomePaths,
        runner: &dyn ProbeCommandRunner,
    ) -> Result<Option<Vec<NodeAgentProbeStatus>>, ConfigError> {
        if home.node_local_toml().try_exists()? {
            return Ok(None);
        }
        let mut config = Self::defaults(home);
        config.agents.set_enabled(|_| true);
        let registry = NodeAgentRegistry::new(home.clone(), config.clone());
        let probes = registry.discover(runner).await;
        config
            .agents
            .set_enabled(|adapter| probes.iter().any(|p| p.adapter == adapter && p.enabled));
        Ok(config.create(home)?.then_some(probes))
    }

    pub fn load_or_default(home: &HitchHomePaths) -> Result<Self, ConfigError> {
        Self::load(home, true)
    }

    /// A probe can inspect an uninitialized home without creating a node identity on disk.
    pub fn load_readonly_or_default(home: &HitchHomePaths) -> Result<Self, ConfigError> {
        Self::load(home, false)
    }

    fn load(home: &HitchHomePaths, persist_default: bool) -> Result<Self, ConfigError> {
        match fs::read_to_string(home.node_local_toml()) {
            Ok(text) => {
                let config: Self = toml::from_str(&text)?;
                config.validate()?;
                Ok(config)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let config = Self::defaults(home);
                if persist_default && !config.create(home)? {
                    return Self::load(home, false);
                }
                Ok(config)
            }
            Err(error) => Err(error.into()),
        }
    }

    fn defaults(home: &HitchHomePaths) -> Self {
        Self {
            external_skill_sync: Default::default(),
            bots_enabled: true,
            config_revision: 1,
            node_id: uuid::Uuid::new_v4().to_string(),
            display_name: hostname(),
            listen_addr: format!("127.0.0.1:{DEFAULT_PORT}"),
            worktree_root: home.worktrees_dir().to_string_lossy().into_owned(),
            budget_and_safety: BudgetAndSafety {
                daily_api_cap_usd: 15.0,
                enable_os_sandbox: false,
                auto_allow_command_prefixes: Vec::new(),
            },
            agents: Agents::default(),
            ssh_preferences: SshPreferences::default(),
            terminal_and_surface: TerminalAndSurfaceConfig::default(),
        }
    }

    fn validate(&self) -> Result<(), ConfigError> {
        if self.config_revision > (1 << 53) - 1 {
            return Err(ConfigError::RevisionOverflow);
        }
        if !(MIN_SCROLLBACK_RING_BYTES..=MAX_SCROLLBACK_RING_BYTES)
            .contains(&self.terminal_and_surface.scrollback_ring_bytes)
        {
            return Err(ConfigError::InvalidScrollback);
        }
        let cap = self.budget_and_safety.daily_api_cap_usd;
        if !cap.is_finite() || cap < 0.0 {
            return Err(ConfigError::InvalidCap);
        }
        let mut ids = std::collections::HashSet::new();
        for slot in &self.agents.custom_acp {
            if slot.slot_id.trim().is_empty()
                || !ids.insert(&slot.slot_id)
                || slot.command.trim().is_empty()
            {
                return Err(ConfigError::InvalidSlot);
            }
        }
        Ok(())
    }

    fn stage(&self, home: &HitchHomePaths) -> Result<NamedTempFile, ConfigError> {
        self.validate()?;
        let text = toml::to_string_pretty(self)?;
        fs::create_dir_all(&home.root)?;
        let mut file = NamedTempFile::new_in(&home.root)?;
        file.write_all(text.as_bytes())?;
        file.as_file().sync_all()?;
        Ok(file)
    }

    fn create(&self, home: &HitchHomePaths) -> Result<bool, ConfigError> {
        match self.stage(home)?.persist_noclobber(home.node_local_toml()) {
            Ok(_) => Ok(true),
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            Err(error) => Err(error.error.into()),
        }
    }

    pub fn save_atomic(&self, home: &HitchHomePaths) -> Result<(), ConfigError> {
        self.stage(home)?
            .persist(home.node_local_toml())
            .map_err(|error| error.error)?;
        Ok(())
    }

    pub(crate) fn patched(&self, params: NodeSettingsPatchParams) -> Result<Self, ConfigError> {
        if params.expected_revision != self.config_revision {
            return Err(ConfigError::RevisionConflict {
                expected: params.expected_revision,
                actual: self.config_revision,
            });
        }
        if params.target_node_id.0 != self.node_id {
            return Err(ConfigError::WrongNode);
        }
        let patch = params.patch;
        let mut next = self.clone();
        next.config_revision = self
            .config_revision
            .checked_add(1)
            .ok_or(ConfigError::RevisionOverflow)?;
        if let Some(sync) = patch.external_skill_sync {
            next.external_skill_sync = sync;
        }
        if let Some(name) = patch.display_name {
            next.display_name = name;
        }
        if let Some(root) = patch.worktree_root {
            next.worktree_root = root;
        }
        let safety = &mut next.budget_and_safety;
        if let Some(cap) = patch.daily_api_cap_usd {
            safety.daily_api_cap_usd = cap;
        }
        if let Some(enabled) = patch.enable_os_sandbox {
            safety.enable_os_sandbox = enabled;
        }
        if let Some(prefixes) = patch.auto_allow_command_prefixes {
            safety.auto_allow_command_prefixes = prefixes;
        }
        for slot in patch.agent_configs.unwrap_or_default() {
            next.agents.update(slot)?;
        }
        Ok(next)
    }
}

impl Agents {
    fn set_enabled(&mut self, enabled: impl Fn(AdapterKind) -> bool) {
        self.codex.enabled = enabled(AdapterKind::Codex);
        self.claude.enabled = enabled(AdapterKind::Claude);
        self.antigravity.enabled = enabled(AdapterKind::Antigravity);
        self.system_pi.enabled = enabled(AdapterKind::SystemPi);
        self.omp.enabled = enabled(AdapterKind::Omp);
        self.builtin_pi.enabled = enabled(AdapterKind::BuiltinPi);
    }

    pub(crate) fn slots(&self) -> impl Iterator<Item = NodeAgentSlotConfig> + '_ {
        let standard = [
            (AdapterKind::Codex, &self.codex),
            (AdapterKind::Antigravity, &self.antigravity),
            (AdapterKind::Claude, &self.claude),
            (AdapterKind::BuiltinPi, &self.builtin_pi),
            (AdapterKind::SystemPi, &self.system_pi),
            (AdapterKind::Omp, &self.omp),
        ]
        .into_iter()
        .map(|(adapter, slot)| NodeAgentSlotConfig {
            label: adapter.to_string(),
            adapter,
            enabled: slot.enabled,
            binary_path: slot.binary_path.clone(),
            default_provider: slot.default_provider.clone(),
            default_model: slot.default_model.clone(),
            default_effort: slot.default_effort.clone(),
            args: slot.args.clone(),
            extra_env: slot.extra_env.clone(),
            opens_as: slot.opens_as,
            tui_command: slot.tui_command.clone(),
            tui_extra_args: slot.tui_extra_args.clone(),
        });
        standard.chain(self.custom_acp.iter().map(|slot| NodeAgentSlotConfig {
            adapter: AdapterKind::CustomAcp {
                slot_id: slot.slot_id.clone(),
            },
            label: slot.label.clone(),
            enabled: slot.enabled,
            binary_path: Some(slot.command.clone()),
            default_provider: slot.default_provider.clone(),
            default_model: slot.default_model.clone(),
            default_effort: slot.default_effort.clone(),
            args: slot.args.clone(),
            extra_env: slot.extra_env.clone(),
            opens_as: slot.opens_as,
            tui_command: slot.tui_command.clone(),
            tui_extra_args: slot.tui_extra_args.clone(),
        }))
    }

    fn update(&mut self, patch: NodeAgentSlotPatch) -> Result<(), ConfigError> {
        // ACP arguments and environment secrets stay local.
        fn apply(target: &mut Option<String>, value: Option<Option<String>>) {
            if let Some(value) = value {
                *target = value.filter(|s| !s.trim().is_empty());
            }
        }
        let slot = match patch.adapter {
            AdapterKind::Codex => &mut self.codex,
            AdapterKind::Antigravity => &mut self.antigravity,
            AdapterKind::Claude => &mut self.claude,
            AdapterKind::BuiltinPi => &mut self.builtin_pi,
            AdapterKind::SystemPi => &mut self.system_pi,
            AdapterKind::Omp => &mut self.omp,
            AdapterKind::CustomAcp { slot_id } => {
                let custom = self
                    .custom_acp
                    .iter_mut()
                    .find(|s| s.slot_id == slot_id)
                    .ok_or(ConfigError::InvalidSlot)?;
                if let Some(enabled) = patch.enabled {
                    custom.enabled = enabled;
                }
                if let Some(path) = patch.binary_path {
                    custom.command = path.ok_or(ConfigError::InvalidSlot)?;
                }
                apply(&mut custom.default_provider, patch.default_provider);
                apply(&mut custom.default_model, patch.default_model);
                apply(&mut custom.default_effort, patch.default_effort);
                apply(&mut custom.tui_command, patch.tui_command);
                if let Some(mode) = patch.opens_as {
                    custom.opens_as = mode;
                }
                if let Some(args) = patch.tui_extra_args {
                    custom.tui_extra_args = args;
                }
                return Ok(());
            }
        };
        if let Some(enabled) = patch.enabled {
            slot.enabled = enabled;
        }
        apply(&mut slot.binary_path, patch.binary_path);
        apply(&mut slot.default_provider, patch.default_provider);
        apply(&mut slot.default_model, patch.default_model);
        apply(&mut slot.default_effort, patch.default_effort);
        apply(&mut slot.tui_command, patch.tui_command);
        if let Some(mode) = patch.opens_as {
            slot.opens_as = mode;
        }
        if let Some(args) = patch.tui_extra_args {
            slot.tui_extra_args = args;
        }
        Ok(())
    }
}
