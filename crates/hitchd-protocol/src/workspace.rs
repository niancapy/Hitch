use crate::{MountId, NodeId, ProjectId, RunId, ThreadId, TurnId};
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

pub type MountStrategy = WorkspaceStrategyKind;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MountStrategyConfig {
    #[serde(default)]
    pub worktree_include: Vec<String>,
    #[serde(default)]
    pub setup_commands: Vec<String>,
    #[serde(default)]
    pub verify_commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectMount {
    pub mount_id: MountId,
    // Clients fall back to the directory name when no workspace name is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    pub project_id: ProjectId,
    pub node_id: NodeId,
    pub role: MountRole,
    pub local_path: String,
    pub strategy_kind: WorkspaceStrategyKind,
    #[serde(default)]
    pub worktree_include: Vec<String>,
    #[serde(default)]
    pub setup_commands: Vec<String>,
    #[serde(default)]
    pub verify_commands: Vec<String>,
    #[serde(default)]
    pub last_hlc_key: String,
    #[serde(default)]
    pub deleted: bool,
}

impl ProjectMount {
    pub fn strategy_config(&self) -> MountStrategyConfig {
        MountStrategyConfig {
            worktree_include: self.worktree_include.clone(),
            setup_commands: self.setup_commands.clone(),
            verify_commands: self.verify_commands.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MountUpsertParams {
    pub mount_id: MountId,
    // Omit to keep the current name, or send a blank name to clear it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    pub project_id: ProjectId,
    pub node_id: NodeId,
    pub role: MountRole,
    pub local_path: String,
    pub strategy_kind: WorkspaceStrategyKind,
    #[serde(default)]
    pub worktree_include: Vec<String>,
    #[serde(default)]
    pub setup_commands: Vec<String>,
    #[serde(default)]
    pub verify_commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MountDeleteParams {
    pub mount_id: MountId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MountDeleteResult {
    pub deleted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MountListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MountLease {
    pub mount_id: MountId,
    pub holder_run_id: RunId,
    pub holder_node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub lease_epoch: u64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MountLeaseAcquireParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub mount_id: MountId,
    pub run_id: RunId,
    pub holder_node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub ttl_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MountLeaseRenewParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub mount_id: MountId,
    pub run_id: RunId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub lease_epoch: u64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub ttl_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MountLeaseReleaseParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub mount_id: MountId,
    pub run_id: RunId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub lease_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MountLeaseVerifyParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub mount_id: MountId,
    pub run_id: RunId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub lease_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MountLeaseVerifyResult {
    pub valid: bool,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number | null")]
    pub current_epoch: Option<u64>,
    pub holder_run_id: Option<RunId>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceListDirParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub mount_id: MountId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub relative_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub include_ignored: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkspaceListDirResult {
    pub mount_id: MountId,
    pub relative_path: String,
    pub entries: Vec<WorkspaceDirEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceEntryKind {
    Dir,
    File,
    Symlink,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkspaceDirEntry {
    pub name: String,
    pub relative_path: String,
    pub kind: WorkspaceEntryKind,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub size_bytes: u64,
    pub ignored: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceReadFileParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub mount_id: MountId,
    pub relative_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkspaceReadFileResult {
    pub mount_id: MountId,
    pub relative_path: String,
    pub content: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub size_bytes: u64,
    pub truncated: bool,
    pub is_binary: bool,
}
