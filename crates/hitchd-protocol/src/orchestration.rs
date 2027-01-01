//! Worker selection, quota snapshots and the bounded child-to-parent report.
use crate::*;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProfileFallbackStep {
    pub adapter: AdapterKind,
    pub node_id: Option<NodeId>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkerProfile {
    pub profile_id: ProfileId,
    pub name: String,
    pub description: String,
    pub primary_adapter: AdapterKind,
    pub default_node_id: Option<NodeId>,
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
    pub system_prompt_prefix: Option<String>,
    pub fallback_chain: Vec<ProfileFallbackStep>,
    pub max_turn_budget_usd: Option<f64>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct QuotaCooldownRecord {
    pub node_id: NodeId,
    pub adapter: AdapterKind,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub reset_at_ms: i64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DailyApiCostEntry {
    pub adapter_slot: String,
    pub provider_name: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub input_tokens: u64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub output_tokens: u64,
    pub est_cost_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DailyBudgetStatus {
    pub node_id: NodeId,
    pub utc_date: String,
    pub daily_cap_usd: f64,
    pub today_spent_usd: f64,
    pub budget_reached: bool,
    pub entries: Vec<DailyApiCostEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeQuotaSummary {
    pub node_id: NodeId,
    pub cooldowns: Vec<QuotaCooldownRecord>,
    pub budget: DailyBudgetStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkerRunStatus {
    Queued,
    Running,
    WaitingReply,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkerCatalogEntry {
    pub node_id: NodeId,
    pub node_name: String,
    pub adapter: AdapterKind,
    pub label: String,
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
    pub quota_state: QuotaHealthState,
    // Requires an enabled slot, a detected binary, ready authentication and healthy quota.
    pub available: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkerQuestion {
    pub question_id: String,
    pub prompt: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkerTaskReport {
    pub run_id: WorkerRunId,
    pub status: WorkerRunStatus,
    pub executed_node_id: NodeId,
    pub executed_adapter: AdapterKind,
    pub fallback_used: bool,
    // Up to 8192 UTF-8 bytes. Producers set truncated when shortening the report.
    #[serde(with = "report_bounds")]
    #[ts(type = "string")]
    pub summary: String,
    // Up to 128 paths of at most 4096 UTF-8 bytes each.
    #[serde(with = "report_bounds")]
    #[ts(type = "Array<string>")]
    pub changed_files: Vec<String>,
    pub diff_stats: Option<String>,
    pub error_summary: Option<String>,
    pub pending_question: Option<WorkerQuestion>,
    pub truncated: bool,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number | null")]
    pub finished_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkerRunSummary {
    pub run_id: WorkerRunId,
    pub parent_thread_id: Option<ThreadId>,
    pub thread_id: ThreadId,
    pub profile_id: Option<ProfileId>,
    pub node_id: NodeId,
    pub adapter: AdapterKind,
    pub depth: u8,
    pub status: WorkerRunStatus,
    pub workspace_path: Option<String>,
    // Live mailbox projection. The report records a point-in-time snapshot.
    pub pending_question: Option<WorkerQuestion>,
    pub report: Option<WorkerTaskReport>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ProfileDeleteParams {
    pub profile_id: ProfileId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProfileDeleteResult {
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct QuotaStatusGetParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct QuotaCooldownClearParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub adapter: AdapterKind,
}

mod report_bounds {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub(super) trait Bounded {
        fn within_limit(&self) -> bool;
    }

    impl Bounded for String {
        fn within_limit(&self) -> bool {
            self.len() <= 8192
        }
    }

    impl Bounded for Vec<String> {
        fn within_limit(&self) -> bool {
            self.len() <= 128 && self.iter().all(|path| path.len() <= 4096)
        }
    }

    const ERROR: &str = "worker report summary or changed files exceed limit";

    pub(super) fn serialize<T: Bounded + Serialize, S: Serializer>(
        value: &T,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        if !value.within_limit() {
            return Err(serde::ser::Error::custom(ERROR));
        }
        value.serialize(serializer)
    }

    pub(super) fn deserialize<'de, T: Bounded + Deserialize<'de>, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<T, D::Error> {
        let value = T::deserialize(deserializer)?;
        if !value.within_limit() {
            return Err(serde::de::Error::custom(ERROR));
        }
        Ok(value)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct HandoffContext {
    pub from_thread_id: ThreadId,
    pub from_node_id: NodeId,
    pub from_adapter: AdapterKind,
    pub goal_summary: String,
    pub completed_steps: Vec<String>,
    pub touched_files: Vec<String>,
    pub diff_excerpt: Option<String>,
    pub next_instruction: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadHandoffResult {
    pub from_thread_id: ThreadId,
    pub to_thread_id: ThreadId,
    pub to_node_id: NodeId,
    pub to_adapter: AdapterKind,
    pub handoff_context: HandoffContext,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ThreadHandoffParams {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_adapter: Option<AdapterKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_profile_id: Option<ProfileId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub extra_instruction: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum HandoffSource {
    Chat {
        thread_id: ThreadId,
    },
    Terminal {
        origin_node_id: NodeId,
        pty_id: PtySessionId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        label: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum HandoffTargetKind {
    Chat,
    Tui,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceHandoffParams {
    pub source: HandoffSource,
    pub target_kind: HandoffTargetKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_profile_id: Option<ProfileId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_adapter: Option<AdapterKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_mount_id: Option<MountId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub confirmed_brief: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub extra_instruction: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub handoff_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkspaceHandoffSummary {
    pub goal_summary: String,
    pub completed_steps: Vec<String>,
    pub touched_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub git_status_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_instruction: Option<String>,
    pub source_label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkspaceHandoffResult {
    pub source: HandoffSource,
    pub from_node_id: NodeId,
    pub to_node_id: NodeId,
    pub to_adapter: AdapterKind,
    pub target_kind: HandoffTargetKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub to_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub to_pty_id: Option<PtySessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub brief_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub requires_manual_copy: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub handoff_id: Option<String>,
    pub handoff_context: WorkspaceHandoffSummary,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct OrchestratorTasksListParams {
    pub parent_thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct OrchestratorHoldSetParams {
    pub parent_thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub hold: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum OrchestrationTaskStatus {
    Blocked,
    Ready,
    Dispatched,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkerReachability {
    Reachable,
    Unreachable,
    Unverifiable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct OrchestrationTask {
    pub parent_thread_id: ThreadId,
    pub adapter: AdapterKind,
    pub pending_gate: Option<WorkerGate>,
    pub last_answer: Option<String>,
    pub summary: String,
    pub delivery_mode: WorkerDeliveryMode,
    pub delivery: Option<WorkerDelivery>,
    pub previous_deliveries: Vec<WorkerDelivery>,
    pub task_id: String,
    pub deps: Vec<String>,
    pub dispatch_id: String,
    pub run_id: WorkerRunId,
    pub node_id: NodeId,
    pub target_mount_id: Option<MountId>,
    pub status: OrchestrationTaskStatus,
    pub reason: Option<String>,
    pub attempt: u32,
    pub failure_streak: u8,
    pub circuit_broken: bool,
    pub reachability: WorkerReachability,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct OrchestratorSnapshot {
    pub parent_thread_id: ThreadId,
    pub hold: bool,
    pub tasks: Vec<OrchestrationTask>,
    pub runs: Vec<WorkerRunSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkerGateKind {
    Question,
    Permission,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct WorkerGate {
    pub request_version: u32,
    pub dispatch_id: String,
    pub run_id: WorkerRunId,
    pub request_id: String,
    pub content_id: String,
    pub kind: WorkerGateKind,
    pub requires_human: bool,
    pub node_id: NodeId,
    pub adapter: AdapterKind,
    pub action: String,
    pub impact: String,
    pub summary: String,
    pub options: Vec<String>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkerGateDecision {
    AllowOnce,
    RejectOnce,
    Reply,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct OrchestratorGateResolveParams {
    pub parent_thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub dispatch_id: String,
    pub run_id: WorkerRunId,
    pub request_id: String,
    pub content_id: String,
    pub decision: WorkerGateDecision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reply: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct OrchestratorGateResolveResult {
    pub resolved: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct OrchestratorTaskCancelParams {
    pub parent_thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub dispatch_id: String,
    pub run_id: WorkerRunId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct OrchestratorTaskCancelResult {
    pub cancelled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct OrchestratorUpdatedNotification {
    pub parent_thread_id: ThreadId,
    pub origin_node_id: NodeId,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkerDeliveryMode {
    #[default]
    KeepWorktree,
    Patch,
    Commit,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkerOmission {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct WorkerDelivery {
    pub run_id: WorkerRunId,
    pub exec_node_id: NodeId,
    pub mount_id: MountId,
    pub worktree_path_ref: String,
    pub branch: String,
    pub retained: bool,
    pub baseline_sha: Option<String>,
    pub commit_sha: Option<String>,
    pub artifact: Option<RunArtifact>,
    pub verified: bool,
    pub omitted: Vec<WorkerOmission>,
}
