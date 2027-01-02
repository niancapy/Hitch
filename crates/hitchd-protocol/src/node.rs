use crate::{AgentOpensAs, NodeId};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(tag = "slot", rename_all = "snake_case")]
pub enum AdapterKind {
    BuiltinPi,
    SystemPi,
    Omp,
    Codex,
    Antigravity,
    Claude,
    CustomAcp { slot_id: String },
}

impl std::fmt::Display for AdapterKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BuiltinPi => f.write_str("Hitch Agent"),
            Self::SystemPi => f.write_str("Pi"),
            Self::Omp => f.write_str("OMP"),
            other => write!(f, "{other:?}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeAgentSlotConfig {
    pub adapter: AdapterKind,
    pub label: String,
    pub enabled: bool,
    pub binary_path: Option<String>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeAgentProbeStatus {
    pub adapter: AdapterKind,
    pub enabled: bool,
    pub binary_found: bool,
    pub resolved_path: Option<String>,
    pub version: Option<String>,
    pub auth_state: AgentAuthState,
    pub quota_state: QuotaHealthState,
    pub detail_note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AgentAuthState {
    Ready,
    MissingCredentials { hint: String },
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum QuotaHealthState {
    Healthy,
    Cooldown {
        #[serde(with = "crate::safe_int")]
        #[ts(type = "number")]
        reset_at_ms: i64,
        reason: String,
    },
    DailyBudgetReached {
        cap_usd: f64,
        spent_usd: f64,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeSettingsSnapshot {
    #[serde(default)]
    pub external_skill_sync: ExternalSkillSync,
    pub node_id: NodeId,
    pub display_name: String,
    pub os_arch: String,
    pub daemon_version: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub config_revision: u64,
    pub worktree_root: String,
    pub daily_api_cap_usd: f64,
    pub today_api_spent_usd: f64,
    pub enable_os_sandbox: bool,
    pub auto_allow_command_prefixes: Vec<String>,
    // Snapshot producers must redact extra_env values before exposing these slots.
    pub agent_configs: Vec<NodeAgentSlotConfig>,
    pub agent_probes: Vec<NodeAgentProbeStatus>,
    pub builtin_pi_providers: Vec<BuiltinPiProviderConfig>,
}

mod slot_field {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    // Serde calls this only for present keys. A missing key uses the outer None.
    pub fn deserialize<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<Option<String>>, D::Error> {
        Option::<String>::deserialize(d).map(Some)
    }

    pub fn serialize<S: Serializer>(
        value: &Option<Option<String>>,
        s: S,
    ) -> Result<S::Ok, S::Error> {
        value.serialize(s)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeAgentSlotPatch {
    pub adapter: AdapterKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub enabled: Option<bool>,
    #[serde(default, with = "slot_field", skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "string | null")]
    pub binary_path: Option<Option<String>>,
    #[serde(default, with = "slot_field", skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "string | null")]
    pub default_provider: Option<Option<String>>,
    #[serde(default, with = "slot_field", skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "string | null")]
    pub default_model: Option<Option<String>>,
    #[serde(default, with = "slot_field", skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "string | null")]
    pub default_effort: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub opens_as: Option<AgentOpensAs>,
    #[serde(default, with = "slot_field", skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "string | null")]
    pub tui_command: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tui_extra_args: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct NodeSettingsPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub external_skill_sync: Option<ExternalSkillSync>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub worktree_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub daily_api_cap_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub enable_os_sandbox: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub auto_allow_command_prefixes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent_configs: Option<Vec<NodeAgentSlotPatch>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BuiltinPiProviderConfig {
    pub name: String,
    pub base_url: String,
    pub api: String,
    pub models: Vec<String>,
    pub has_api_key: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BuiltinPiProvidersSnapshot {
    pub node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub config_revision: u64,
    pub providers: Vec<BuiltinPiProviderConfig>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RemoteDaemonServerEntry {
    pub node_id: NodeId,
    pub alias: String,
    pub endpoint_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub active_path: Option<ActivePath>,
    pub online: bool,
    pub latency_ms: Option<u32>,
    pub daemon_version: Option<String>,
    pub enabled_agents: Vec<AdapterKind>,
    pub reconnect_on_launch: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AccessLinkPayload {
    pub node_id: NodeId,
    pub endpoint_url: String,
    pub public_key_hex: String,
    pub nonce: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SshHostTarget {
    pub target_id: String,
    pub label: String,
    pub source: SshTargetSource,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    pub identity_file: Option<String>,
    pub proxy_jump: Option<String>,
    pub use_multiplexing: bool,
    pub reconnect_on_launch: bool,
    pub bound_node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub transport_mode: Option<TransportMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub transport_revision: Option<u32>,
    pub connection_state: SshConnectionState,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SshTargetSource {
    SshConfig { alias: String },
    Manual,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SshConnectionState {
    Disconnected,
    Bootstrapping {
        stage: SshBootstrapStage,
        detail: String,
    },
    Connected {
        daemon_version: String,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SshBootstrapStage {
    VerifyingSshAndHostKey,
    ProbingRemotePlatform,
    DeployingHitchdBinary,
    PromotingWithSelfTest,
    ExchangingMeshTrustKeys,
    StartingServiceAndProbingAgents,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SshBootstrapProgressEvent {
    pub target_id: String,
    pub stage: SshBootstrapStage,
    pub detail: String,
}

pub const DEFAULT_SELF_UPGRADE_OBSERVATION_WINDOW_MS: u64 = 30_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct NodeSelfUpgradeParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_version: Option<String>,
    #[serde(
        default,
        with = "crate::safe_int",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional, type = "number")]
    pub observation_window_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SelfUpgradeOutcomeKind {
    Promoted,
    RolledBack,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NodeSelfUpgradeResult {
    pub node_id: NodeId,
    pub outcome: SelfUpgradeOutcomeKind,
    pub previous_version: String,
    pub active_version: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub observed_ms: u64,
    pub rollback_reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, Default)]
#[serde(rename_all = "snake_case")]
pub enum TransportMode {
    #[default]
    Auto,
    SshStdio,
    SshForward,
    BlindRelay,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActivePath {
    DirectWs,
    SshStdio,
    SshForward,
    BlindRelay,
    Via,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RelayStatus {
    Disabled,
    Registered,
    Reconnecting,
    Rejected,
    CredentialsRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ExternalSkillTarget {
    Shared,
    Codex,
    Claude,
    Omp,
    Antigravity,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(default, deny_unknown_fields)]
pub struct ExternalSkillSync {
    pub enabled: bool,
    pub targets: Vec<ExternalSkillTarget>,
}

impl Default for ExternalSkillSync {
    fn default() -> Self {
        Self {
            enabled: false,
            targets: vec![ExternalSkillTarget::Shared],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct NodeSkillsStatusParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct NodeSkillsChangeParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    #[serde(
        default,
        with = "crate::safe_int",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional, type = "number")]
    pub expected_revision: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub targets: Option<Vec<ExternalSkillTarget>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ExternalSkillState {
    Absent,
    Installed,
    Outdated,
    Modified,
    Conflict,
    Unsupported,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ExternalSkillStatus {
    pub name: String,
    pub status: ExternalSkillState,
    pub managed_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ExternalSkillTargetStatus {
    pub target: ExternalSkillTarget,
    pub path: String,
    pub status: ExternalSkillState,
    pub skills: Vec<ExternalSkillStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeSkillsResult {
    pub node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub config_revision: u64,
    pub targets: Vec<ExternalSkillTargetStatus>,
}
