use crate::{MountId, NodeId, ProjectId, ThreadId, TurnId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum MountRole {
    PrimaryDev,
    WindowsDebug,
    ReadonlySpec,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceStrategyKind {
    GitWorktree,
    InPlaceExclusive,
    ReadOnly,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectMount {
    pub mount_id: MountId,
    pub project_id: ProjectId,
    pub node_id: NodeId,
    pub role: MountRole,
    pub local_path: String,
    pub strategy_kind: WorkspaceStrategyKind,
    pub setup_commands: Vec<String>,
    pub verify_commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct VerifyGateReceipt {
    pub mount_id: MountId,
    pub executed_on_node: NodeId,
    pub git_tree_oid: String,
    pub commands_run: Vec<String>,
    pub exit_code: i32,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub duration_ms: u64,
    pub stderr_tail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Addition,
    Deletion,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DiffHunk {
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub header: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DiffFile {
    pub old_path: Option<String>,
    pub new_path: Option<String>,
    pub binary: bool,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DiffSide {
    Old,
    New,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DiffReviewAnnotation {
    pub path: String,
    pub side: DiffSide,
    pub start_line: u32,
    pub end_line: u32,
    pub body_md: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ReviewBatchSubmission {
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
    pub git_tree_oid: String,
    pub annotations: Vec<DiffReviewAnnotation>,
}
