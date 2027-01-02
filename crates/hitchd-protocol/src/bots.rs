use crate::{
    AdapterKind, ArtifactId, BotId, IssueId, MountId, NodeId, PermissionMode, PermissionRequest,
    ProfileId, ProjectId, TakeoverId, ThreadId, VerifyGateReceipt, WorkerQuestion, WorkerRunId,
    WorkerRunStatus, WorkerTaskReport,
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
        draft: Box<crate::BotCreationDraft>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotCreateParams {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub adapter: Option<AdapterKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub visible_nodes: Option<Vec<NodeId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub soul: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mount_id: Option<MountId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub offer: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotUpdateParams {
    pub bot: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub adapter: Option<AdapterKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub visible_nodes: Option<Vec<NodeId>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotSendParams {
    pub bot: String,
    pub text: String,
    pub mode: BotSendMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotMemorySearchParams {
    pub bot: String,
    pub query: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotMemoryForgetParams {
    pub bot: String,
    pub fact_or_topic: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotDetails {
    #[serde(flatten)]
    pub record: BotRecord,
    pub slug: Option<String>,
    pub description: String,
    pub default_adapter: Option<AdapterKind>,
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum BotCreateResult {
    Created(Box<BotDetails>),
    Offered {
        proposal_id: crate::ProposalId,
        status: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BotSendMode {
    Send,
    Ask,
    Consult,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotSendResult {
    pub bot_id: BotId,
    pub slug: Option<String>,
    pub host_node_id: NodeId,
    pub thread_id: ThreadId,
    pub turn_id: crate::TurnId,
    pub accepted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotMemoryHit {
    pub path: String,
    pub snippet: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotMemoryForgetResult {
    pub forgotten: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotWorkerRunsListParams {
    pub bot_id: BotId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotWorkerRunsListResult {
    pub bot_id: BotId,
    pub host_node_id: NodeId,
    pub runs: Vec<BotWorkerRunItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotWorkerRunItem {
    pub run_id: WorkerRunId,
    pub thread_id: ThreadId,
    pub title: String,
    pub node_id: NodeId,
    pub adapter: AdapterKind,
    pub status: WorkerRunStatus,
    pub workspace_path: Option<String>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number | null")]
    pub finished_at_ms: Option<i64>,
    pub report: Option<WorkerTaskReport>,
    pub pending_question: Option<WorkerQuestion>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotMindListFilesParams {
    pub bot_id: BotId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotMindListFilesResult {
    pub bot_id: BotId,
    pub host_node_id: NodeId,
    pub files: Vec<BotMindFileEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BotMindFileKind {
    Soul,
    Memory,
    Mistakes,
    Topic,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotMindFileEntry {
    pub path: String,
    pub kind: BotMindFileKind,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub size_bytes: u64,
    pub editable: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotMindTopicGetParams {
    pub bot_id: BotId,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotMindTopicGetResult {
    pub bot_id: BotId,
    pub host_node_id: NodeId,
    pub path: String,
    pub content: String,
    pub truncated: bool,
    pub editable: bool,
}
