use crate::{
    AdapterKind, ArtifactId, BotId, CommentId, IssueId, MountId, NodeId, PermissionMode, ProjectId,
    TakeoverId, ThreadId, VerifyGateReceipt,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Project {
    pub project_id: ProjectId,
    pub name: String,
    pub conventions_path: Option<String>,
    pub max_auto_cycles: u32,
    pub verify_commands: Vec<String>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BoardIssue {
    pub issue_id: IssueId,
    pub project_id: ProjectId,
    pub parent_issue_id: Option<IssueId>,
    pub title: String,
    pub description_md: String,
    pub column_state: BoardColumnState,
    pub target_mount_id: Option<MountId>,
    pub blocked_by: Vec<IssueId>,
    pub assigned_profile: Option<String>,
    pub auto_retry_count: u32,
    pub verify_receipt: Option<VerifyGateReceipt>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BoardComment {
    pub comment_id: CommentId,
    pub issue_id: IssueId,
    pub author_kind: String,
    pub author_id: String,
    pub is_steer: bool,
    pub body_md: String,
    pub artifacts: Vec<ArtifactId>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AutonomyMode {
    Manual,
    Supervised,
    Autonomous,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectTakeover {
    pub takeover_id: TakeoverId,
    pub project_id: ProjectId,
    pub bot_id: BotId,
    pub role: String,
    pub autonomy_mode: AutonomyMode,
    pub allowed_profiles: Vec<String>,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkerProfile {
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
