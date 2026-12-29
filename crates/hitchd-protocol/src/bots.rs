use crate::{
    AdapterKind, ArtifactId, BotId, IssueId, MountId, NodeId, PermissionMode, PermissionRequest,
    ProfileId, ProjectId, TakeoverId, ThreadId, VerifyGateReceipt,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BotSleepStatus {
    #[default]
    Awake,
    Sleeping,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotRecord {
    pub bot_id: BotId,
    pub name: String,
    pub host_node_id: NodeId,
    #[serde(default)]
    pub visible_nodes: Vec<NodeId>,
    pub default_profile: ProfileId,
    pub soul_sha256: Option<String>,
    pub memory_sha256: Option<String>,
    pub home_thread_id: Option<ThreadId>,
    #[serde(default)]
    pub sleep_status: BotSleepStatus,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number")]
    pub last_active_at_ms: i64,
    #[serde(default)]
    pub last_hlc_key: String,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotDefinition {
    pub bot_id: BotId,
    pub name: String,
    pub host_node_id: NodeId,
    pub visible_nodes: Vec<NodeId>,
    pub default_profile: String,
    pub home_thread_id: Option<ThreadId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BotMindDocuments {
    pub bot_id: BotId,
    pub soul_md: String,
    pub memory_md: String,
    pub soul_sha256: String,
    pub memory_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotMindUpdateParams {
    pub bot_id: BotId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub soul_md: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub memory_md: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BotCapabilityToken {
    pub token_id: String,
    pub bot_id: BotId,
    pub issuer_node_id: NodeId,
    pub visible_nodes: Vec<NodeId>,
    pub allowed_profiles: Vec<ProfileId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_mount_ids: Vec<MountId>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub issued_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expires_at_ms: i64,
    pub signature_hex: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotUpsertParams {
    pub bot_id: BotId,
    pub name: String,
    pub host_node_id: NodeId,
    #[serde(default)]
    pub visible_nodes: Vec<NodeId>,
    pub default_profile: ProfileId,
    #[serde(default)]
    pub home_thread_id: Option<ThreadId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotGetParams {
    pub bot_id: BotId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotDeleteParams {
    pub bot_id: BotId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BotDeleteResult {
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotWakeParams {
    pub bot_id: BotId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotSleepParams {
    pub bot_id: BotId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AutonomyMode {
    Manual,
    Supervised,
    Autonomous,
}

pub type TakeoverAutonomyMode = AutonomyMode;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectTakeover {
    pub takeover_id: TakeoverId,
    pub project_id: ProjectId,
    pub bot_id: BotId,
    pub role: String,
    pub autonomy_mode: AutonomyMode,
    #[serde(default)]
    pub allowed_profiles: Vec<ProfileId>,
    pub active: bool,
    #[serde(default)]
    pub last_hlc_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TakeoverBindParams {
    #[serde(default)]
    pub takeover_id: Option<TakeoverId>,
    pub project_id: ProjectId,
    pub bot_id: BotId,
    pub role: String,
    pub autonomy_mode: AutonomyMode,
    #[serde(default)]
    pub allowed_profiles: Vec<ProfileId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TakeoverUnbindParams {
    pub takeover_id: TakeoverId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TakeoverUnbindResult {
    pub unbound: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TakeoverListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bot_id: Option<BotId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InboxItem {
    Permission(PermissionRequest),
    BotDraftConfirm {
        proposal_id: crate::ProposalId,
        proposer_bot_id: Option<BotId>,
        thread_id: ThreadId,
        draft: crate::BotCreationDraft,
        #[serde(with = "crate::safe_int")]
        #[ts(type = "number")]
        created_at_ms: i64,
    },
    TakeoverConfirm {
        proposal_id: crate::ProposalId,
        bot_id: BotId,
        thread_id: ThreadId,
        plan: crate::ProjectTakeoverPlan,
        #[serde(with = "crate::safe_int")]
        #[ts(type = "number")]
        created_at_ms: i64,
    },
    DecisionGate {
        proposal_id: crate::ProposalId,
        bot_id: BotId,
        project_id: Option<ProjectId>,
        thread_id: ThreadId,
        title: String,
        summary_md: String,
        options: Vec<String>,
        #[serde(with = "crate::safe_int")]
        #[ts(type = "number")]
        created_at_ms: i64,
    },
    LoopHalted {
        issue_id: IssueId,
        project_id: ProjectId,
        title: String,
        auto_retry_count: u32,
        reason: String,
        #[serde(with = "crate::safe_int")]
        #[ts(type = "number")]
        created_at_ms: i64,
    },
    ReviewReady {
        issue_id: IssueId,
        project_id: ProjectId,
        title: String,
        verify_receipt: Option<VerifyGateReceipt>,
        #[serde(with = "crate::safe_int")]
        #[ts(type = "number")]
        created_at_ms: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotProfile {
    pub name: String,
    pub adapter: AdapterKind,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: PermissionMode,
    pub fallback_chain: Vec<AdapterKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RunArtifact {
    pub artifact_id: ArtifactId,
    pub issue_id: Option<IssueId>,
    pub thread_id: Option<ThreadId>,
    pub origin_node_id: NodeId,
    pub file_name: String,
    pub mime_type: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub byte_size: u64,
    pub sha256_hex: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
}
