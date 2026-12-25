//! Distributed trace waterfall and mesh-wide resource / quota dashboard contracts.
use crate::{AdapterKind, DailyApiCostEntry, IssueId, NodeId, QuotaCooldownRecord, TraceId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TraceSpanKind {
    Thread,
    Turn,
    WorkerRun,
    VerifyGate,
    Artifact,
    Handoff,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TraceSpan {
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub node_id: NodeId,
    pub kind: TraceSpanKind,
    pub label: String,
    pub adapter: Option<AdapterKind>,
    pub status: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub started_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub ended_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub duration_ms: u64,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TraceWaterfall {
    pub trace_id: TraceId,
    pub issue_id: Option<IssueId>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub started_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub ended_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub total_duration_ms: u64,
    pub nodes_involved: Vec<NodeId>,
    pub spans: Vec<TraceSpan>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TraceWaterfallParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub trace_id: Option<TraceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub issue_id: Option<IssueId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub include_remote_nodes: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum QuotaAlertKind {
    Cooldown,
    DailyBudgetReached,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct QuotaAlertSlot {
    pub node_id: NodeId,
    pub node_name: String,
    pub adapter: AdapterKind,
    pub kind: QuotaAlertKind,
    pub reason: String,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number | null")]
    pub remaining_cooldown_ms: Option<u64>,
    pub spent_usd: Option<f64>,
    pub cap_usd: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NodeWorkloadSummary {
    pub active_threads: u32,
    pub running_workers: u32,
    pub open_issues: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeResourceSnapshot {
    pub node_id: NodeId,
    pub display_name: String,
    pub online: bool,
    pub utc_date: String,
    pub daily_cap_usd: f64,
    pub today_spent_usd: f64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub spent_micros: u64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub cap_micros: u64,
    pub budget_reached: bool,
    pub cost_entries: Vec<DailyApiCostEntry>,
    pub cooldowns: Vec<QuotaCooldownRecord>,
    pub workload: NodeWorkloadSummary,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct MeshResourceDashboard {
    pub utc_date: String,
    pub total_spent_usd: f64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub total_spent_micros: u64,
    pub online_nodes: u32,
    pub total_nodes: u32,
    pub alert_slots: Vec<QuotaAlertSlot>,
    pub nodes: Vec<NodeResourceSnapshot>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct MeshDashboardParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub utc_date: Option<String>,
}
