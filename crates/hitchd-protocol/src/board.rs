use crate::{
    AdapterKind, ArtifactId, BotId, CommentId, IssueId, MountId, NodeId, PermissionMode,
    PermissionRequest, ProfileId, ProjectId, TakeoverId, ThreadId, VerifyGateReceipt,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

fn default_max_auto_cycles() -> u32 {
    3
}

fn default_comment_author_kind() -> BoardCommentAuthorKind {
    BoardCommentAuthorKind::Human
}

mod patch_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    // Serde calls this only for present keys. A missing key uses the outer None.
    pub fn deserialize<'de, T, D>(d: D) -> Result<Option<Option<T>>, D::Error>
    where
        T: Deserialize<'de>,
        D: Deserializer<'de>,
    {
        Option::<T>::deserialize(d).map(Some)
    }

    pub fn serialize<T, S>(value: &Option<Option<T>>, s: S) -> Result<S::Ok, S::Error>
    where
        T: Serialize,
        S: Serializer,
    {
        value.serialize(s)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Project {
    pub project_id: ProjectId,
    pub name: String,
    pub conventions_path: Option<String>,
    #[serde(default = "default_max_auto_cycles")]
    pub max_auto_cycles: u32,
    #[serde(default)]
    pub verify_commands: Vec<String>,
    #[serde(default)]
    pub last_hlc_key: String,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectSummary {
    pub project_id: ProjectId,
    pub name: String,
    pub conventions_path: Option<String>,
    pub max_auto_cycles: u32,
    pub verify_commands: Vec<String>,
    #[serde(default)]
    pub mount_count: u32,
    #[serde(default)]
    pub active_issue_count: u32,
    #[serde(default)]
    pub last_hlc_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ProjectUpsertParams {
    pub project_id: ProjectId,
    pub name: String,
    #[serde(default)]
    pub conventions_path: Option<String>,
    #[serde(default = "default_max_auto_cycles")]
    pub max_auto_cycles: u32,
    #[serde(default)]
    pub verify_commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ProjectGetParams {
    pub project_id: ProjectId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ProjectDeleteParams {
    pub project_id: ProjectId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProjectDeleteResult {
    pub deleted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BoardColumnState {
    Backlog,
    Todo,
    InProgress,
    Blocked,
    InReview,
    Done,
}

pub type BoardColumn = BoardColumnState;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BoardIssue {
    pub issue_id: IssueId,
    pub project_id: ProjectId,
    pub parent_issue_id: Option<IssueId>,
    pub title: String,
    pub description_md: String,
    pub column_state: BoardColumnState,
    pub target_mount_id: Option<MountId>,
    #[serde(default)]
    pub blocked_by: Vec<IssueId>,
    pub assigned_profile: Option<ProfileId>,
    #[serde(default)]
    pub auto_retry_count: u32,
    pub verify_receipt: Option<VerifyGateReceipt>,
    #[serde(default)]
    pub last_hlc_key: String,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BoardCommentAuthorKind {
    Human,
    Bot,
    Worker,
    System,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BoardComment {
    pub comment_id: CommentId,
    pub issue_id: IssueId,
    pub author_kind: BoardCommentAuthorKind,
    pub author_id: String,
    pub is_steer: bool,
    pub body_md: String,
    #[serde(default)]
    pub artifact_ids: Vec<ArtifactId>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BoardUpdateEvent {
    pub project_id: ProjectId,
    pub issue: BoardIssue,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub latest_comment: Option<BoardComment>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BoardIssueCreateParams {
    pub project_id: ProjectId,
    #[serde(default)]
    pub issue_id: Option<IssueId>,
    #[serde(default)]
    pub parent_issue_id: Option<IssueId>,
    pub title: String,
    #[serde(default)]
    pub description_md: String,
    #[serde(default)]
    pub column_state: Option<BoardColumnState>,
    #[serde(default)]
    pub target_mount_id: Option<MountId>,
    #[serde(default)]
    pub blocked_by: Vec<IssueId>,
    #[serde(default)]
    pub assigned_profile: Option<ProfileId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BoardIssueUpdateParams {
    pub issue_id: IssueId,
    #[serde(
        default,
        with = "patch_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional = nullable, as = "Option<IssueId>")]
    pub parent_issue_id: Option<Option<IssueId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description_md: Option<String>,
    #[serde(
        default,
        with = "patch_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional = nullable, as = "Option<MountId>")]
    pub target_mount_id: Option<Option<MountId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub blocked_by: Option<Vec<IssueId>>,
    #[serde(
        default,
        with = "patch_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional = nullable, as = "Option<ProfileId>")]
    pub assigned_profile: Option<Option<ProfileId>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BoardIssueListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub column_state: Option<BoardColumnState>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BoardIssueGetParams {
    pub issue_id: IssueId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BoardIssueDeleteParams {
    pub issue_id: IssueId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BoardIssueDeleteResult {
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BoardIssueMoveParams {
    pub issue_id: IssueId,
    pub target_column: BoardColumnState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bypass_gate_by_human: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BoardIssueMoveResult {
    pub issue: BoardIssue,
    pub gate_passed: Option<bool>,
    pub receipt: Option<VerifyGateReceipt>,
    pub loop_halted: bool,
    pub unlocked_issue_ids: Vec<IssueId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BoardCommentAddParams {
    pub issue_id: IssueId,
    #[serde(default = "default_comment_author_kind")]
    pub author_kind: BoardCommentAuthorKind,
    #[serde(default)]
    pub author_id: String,
    #[serde(default)]
    pub is_steer: bool,
    pub body_md: String,
    #[serde(default)]
    pub artifact_ids: Vec<ArtifactId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BoardCommentListParams {
    pub issue_id: IssueId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BoardVerifyRunParams {
    pub issue_id: IssueId,
}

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
