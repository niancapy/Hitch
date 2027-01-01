use crate::{
    AdapterKind, BotId, IssueId, ItemId, MountId, NodeId, ProjectId, ThreadId, TraceId, TurnId,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ThreadKind {
    Direct,
    BotHome,
    WorkerRun,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ThreadStatus {
    Idle,
    Running,
    AwaitingPermission,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    #[default]
    #[serde(alias = "read_only")]
    Ask,
    Auto,
    FullAccess,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PermissionRequest {
    pub request_id: String,
    pub node_id: NodeId,
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
    pub tool_name: String,
    pub summary: String,
    pub options: Vec<PermissionDecision>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
    CancelTurn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ThreadEventKind {
    TurnStarted,
    UserMessage,
    AssistantDelta,
    ThoughtDelta,
    ToolCall,
    ToolResult,
    PermissionRequested,
    PermissionResolved,
    ModelChanged,
    TurnCompleted,
    TurnCancelled,
    TurnFailed,
    RolledBack,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TurnSource {
    WorkerFeedback,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
pub struct TurnStartedPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source: Option<TurnSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub batch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub watermarks: Option<std::collections::BTreeMap<String, u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub has_checkpoint: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub queue_id: Option<crate::QueuedMessageId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub frozen_config: Option<crate::QueuedMessageConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub continuation: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadEvent {
    pub thread_id: ThreadId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub seq: u64,
    pub turn_id: TurnId,
    pub item_id: Option<ItemId>,
    pub event_kind: ThreadEventKind,
    pub payload: Value,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TurnCheckpoint {
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub seq_before_turn: u64,
    pub git_tree_oid: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadSummary {
    pub thread_id: ThreadId,
    pub origin_node_id: NodeId,
    pub trace_id: TraceId,
    pub thread_kind: ThreadKind,
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mount_id: Option<MountId>,
    pub issue_id: Option<IssueId>,
    pub bot_id: Option<BotId>,
    pub adapter: AdapterKind,
    // Older daemons omit this field. The Rust decoder defaults to ask.
    #[serde(default)]
    #[ts(as = "Option<PermissionMode>", optional)]
    pub permission_mode: PermissionMode,
    pub workspace_path: Option<String>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub last_seq: u64,
    pub status: ThreadStatus,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}
