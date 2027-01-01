use crate::*;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleKind {
    At,
    Every,
    Cron,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MissedPolicy {
    Skip,
    CoalesceLatest,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RoomGoal {
    pub group_id: GroupId,
    pub goal_md: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub revision: u64,
    pub updated_by: Option<NodeId>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct GroupGoalSetParams {
    pub group_id: GroupId,
    pub goal_md: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expected_revision: u64,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct GroupGoalClearParams {
    pub group_id: GroupId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expected_revision: u64,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RoomGoalTask {
    pub task_id: String,
    pub group_id: GroupId,
    pub title: String,
    pub description: String,
    pub status: OrchestrationTaskStatus,
    pub assignee_bot_id: Option<BotId>,
    pub assignee_node_id: Option<NodeId>,
    pub deps: Vec<String>,
    pub linked_task_id: Option<String>,
    pub linked_run_id: Option<WorkerRunId>,
    pub artifact_id: Option<ArtifactId>,
    pub gate_pending: bool,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub revision: u64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct GroupTaskAddParams {
    pub group_id: GroupId,
    pub title: String,
    #[ts(optional)]
    pub description: Option<String>,
    #[ts(optional)]
    pub deps: Option<Vec<String>>,
    #[ts(optional)]
    pub linked_task_id: Option<String>,
    #[ts(optional)]
    pub linked_run_id: Option<WorkerRunId>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expected_revision: u64,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct GroupTaskAssignParams {
    pub group_id: GroupId,
    pub task_id: String,
    pub assignee_bot_id: BotId,
    #[ts(optional)]
    pub assignee_node_id: Option<NodeId>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expected_revision: u64,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct GroupTaskUpdateParams {
    pub group_id: GroupId,
    pub task_id: String,
    #[ts(optional)]
    pub title: Option<String>,
    #[ts(optional)]
    pub description: Option<String>,
    #[ts(optional)]
    pub deps: Option<Vec<String>>,
    #[ts(optional)]
    pub linked_task_id: Option<String>,
    #[ts(optional)]
    pub linked_run_id: Option<WorkerRunId>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expected_revision: u64,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct GroupTaskCancelParams {
    pub group_id: GroupId,
    pub task_id: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expected_revision: u64,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotRoutine {
    pub routine_id: String,
    pub bot_id: BotId,
    pub host_node_id: NodeId,
    pub name: String,
    pub prompt: String,
    pub schedule_kind: ScheduleKind,
    pub schedule_expr: String,
    pub timezone: String,
    pub missed_policy: MissedPolicy,
    pub enabled: bool,
    pub paused: bool,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number | null")]
    pub next_run_at_utc_ms: Option<i64>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number | null")]
    pub last_run_at_utc_ms: Option<i64>,
    pub last_status: Option<String>,
    pub last_error: Option<String>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub revision: u64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotRoutineListParams {
    pub bot: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotRoutineGetParams {
    pub bot: String,
    pub routine_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotRoutineCreateParams {
    pub bot: String,
    pub name: String,
    pub prompt: String,
    pub schedule_kind: ScheduleKind,
    pub schedule_expr: String,
    #[ts(optional)]
    pub timezone: Option<String>,
    #[ts(optional)]
    pub missed_policy: Option<MissedPolicy>,
    #[ts(optional)]
    pub enabled: Option<bool>,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotRoutineUpdateParams {
    pub bot: String,
    pub routine_id: String,
    #[ts(optional)]
    pub name: Option<String>,
    #[ts(optional)]
    pub prompt: Option<String>,
    #[ts(optional)]
    pub schedule_kind: Option<ScheduleKind>,
    #[ts(optional)]
    pub schedule_expr: Option<String>,
    #[ts(optional)]
    pub timezone: Option<String>,
    #[ts(optional)]
    pub missed_policy: Option<MissedPolicy>,
    #[ts(optional)]
    pub enabled: Option<bool>,
    pub request_id: String,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number")]
    #[ts(optional)]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotRoutineActionParams {
    pub bot: String,
    pub routine_id: String,
    pub request_id: String,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number")]
    #[ts(optional)]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotRoutineChanged {
    pub bot_id: BotId,
    pub routine_id: String,
}
