use crate::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

impl From<&TicketId> for IssueId {
    fn from(ticket: &TicketId) -> Self {
        Self(ticket.0.clone())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TicketStatus {
    Blocked,
    Open,
    Claimed,
    InProgress,
    InReview,
    Rework,
    Done,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TicketBlockKind {
    Deps,
    DecisionGate,
    ReworkExhausted,
    BudgetExhausted,
    Failure,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TicketKind {
    Task,
    Bug,
    Review,
    Research,
    Ops,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TicketPriority {
    P0,
    P1,
    P2,
    P3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TicketActorKind {
    Human,
    Bot,
    Direct,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TicketAssigneeKind {
    Unassigned,
    Bot,
    Human,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TicketReviewerKind {
    None,
    Bot,
    Human,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TicketVerdict {
    Pending,
    Approved,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketRecord {
    pub ticket_id: TicketId,
    pub host_node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub display_seq: u64,
    pub project_id: Option<ProjectId>,
    pub mount_id: Option<MountId>,
    pub group_id: Option<GroupId>,
    pub parent_ticket_id: Option<TicketId>,
    pub root_ticket_id: TicketId,
    pub ticket_depth: u8,
    pub origin_root_msg_id: Option<GroupMessageId>,
    pub origin_hold_id: Option<String>,
    pub creator_kind: TicketActorKind,
    pub creator_id: String,
    pub creator_node_id: NodeId,
    pub assignee_kind: TicketAssigneeKind,
    pub assignee_id: Option<String>,
    pub assignee_node_id: Option<NodeId>,
    pub reviewer_kind: TicketReviewerKind,
    pub reviewer_id: Option<String>,
    pub reviewer_node_id: Option<NodeId>,
    pub claimed_by_id: Option<String>,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number | null")]
    pub claimed_at_ms: Option<i64>,
    pub delegation_chain: Vec<(NodeId, BotId)>,
    pub title: String,
    pub description_md: String,
    pub acceptance_md: String,
    pub kind: TicketKind,
    pub priority: TicketPriority,
    pub deps: Vec<TicketId>,
    pub verify_commands: Vec<String>,
    pub allowed_paths: Vec<String>,
    pub delivery_mode: WorkerDeliveryMode,
    pub require_heterogeneous_review: bool,
    pub status: TicketStatus,
    pub block_kind: Option<TicketBlockKind>,
    pub blocked_reason: Option<String>,
    pub rework_count: u8,
    pub max_reworks: u8,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub revision: u64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub host_seq: u64,
    pub deleted: bool,
    pub linked_parent_thread_id: Option<ThreadId>,
    pub linked_orch_task_id: Option<String>,
    pub linked_run_id: Option<WorkerRunId>,
    pub active_proposal_id: Option<ProposalId>,
    pub latest_artifact_id: Option<ArtifactId>,
    pub latest_verify_receipt: Option<VerifyGateReceipt>,
    pub worktree_ref: Option<String>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number | null")]
    pub closed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketEventRecord {
    pub ticket_id: TicketId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub seq: u64,
    pub host_node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub host_seq: u64,
    pub event_kind: String,
    pub actor_kind: TicketActorKind,
    pub actor_id: String,
    pub actor_node_id: NodeId,
    pub from_status: Option<TicketStatus>,
    pub to_status: TicketStatus,
    pub payload: Value,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketReviewRecord {
    pub review_id: String,
    pub ticket_id: TicketId,
    pub round: u32,
    pub reviewer_kind: TicketReviewerKind,
    pub reviewer_id: String,
    pub reviewer_node_id: NodeId,
    pub executor_adapter_slot: Option<String>,
    pub reviewer_adapter_slot: Option<String>,
    pub verdict: TicketVerdict,
    pub verify_receipt: Option<VerifyGateReceipt>,
    pub findings_md: String,
    pub p0_count: u32,
    pub p1_count: u32,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number | null")]
    pub resolved_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketRootBudget {
    pub root_ticket_id: TicketId,
    pub host_node_id: NodeId,
    pub max_depth: u8,
    pub max_total_subtickets: u8,
    pub created_subtickets: u8,
    pub max_total_hops: u32,
    pub hops_used: u32,
    pub max_budget_usd: Option<f64>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub spent_micros: u64,
    pub paused: bool,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketChangedNotification {
    pub host_node_id: NodeId,
    pub ticket_id: TicketId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub revision: u64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub host_seq: u64,
    pub snapshot: TicketRecord,
    pub event: TicketEventRecord,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketGetResult {
    pub ticket: TicketRecord,
    pub budget: TicketRootBudget,
    pub reviews: Vec<TicketReviewRecord>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub host_node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub group_id: Option<GroupId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status: Option<TicketStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub assignee_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub offset: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketGetParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub host_node_id: Option<NodeId>,
    pub ticket_id: TicketId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketEventsParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub host_node_id: Option<NodeId>,
    pub ticket_id: TicketId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub after_seq: u64,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TicketSyncSinceParams {
    pub host_node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub after_host_seq: u64,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TicketCreateParams {
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub host_node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub group_id: Option<GroupId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mount_id: Option<MountId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent_ticket_id: Option<TicketId>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<TicketKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub priority: Option<TicketPriority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description_md: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub acceptance_md: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub deps: Option<Vec<TicketId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allowed_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verify_commands: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub delivery_mode: Option<WorkerDeliveryMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub require_heterogeneous_review: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_total_subtickets: Option<u8>,
}

macro_rules! change {
    ($name:ident { $($fields:tt)* }) => {
        #[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
        #[serde(deny_unknown_fields)]
        pub struct $name {
            #[serde(default, skip_serializing_if = "Option::is_none")]
            #[ts(optional)]
            pub host_node_id: Option<NodeId>,
            pub ticket_id: TicketId,
            pub request_id: String,
            #[serde(with = "crate::safe_int")]
            #[ts(type = "number")]
            pub expected_revision: u64,
            $($fields)*
        }
    }
}

change!(TicketUpdateParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mount_id: Option<MountId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description_md: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub acceptance_md: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub priority: Option<TicketPriority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub deps: Option<Vec<TicketId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allowed_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verify_commands: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub require_heterogeneous_review: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_total_subtickets: Option<u8>,
});
change!(TicketAssignParams {
    pub assignee_kind: TicketAssigneeKind,
    pub assignee_id: String,
    pub assignee_node_id: NodeId,
});
change!(TicketTransferParams {
    pub assignee_kind: TicketAssigneeKind,
    pub assignee_id: String,
    pub assignee_node_id: NodeId,
});
change!(TicketClaimParams {});
change!(TicketStartParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub linked_parent_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub linked_orch_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub linked_run_id: Option<WorkerRunId>,
});
change!(TicketCommentParams { pub body_md: String, });
change!(TicketBlockParams { pub reason: String, });
change!(TicketSubmitReviewParams {
    pub reviewer_kind: TicketReviewerKind,
    pub reviewer_id: String,
    pub reviewer_node_id: NodeId,
});
change!(TicketReviewParams {
    pub verdict: TicketVerdict,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub findings_md: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub p0_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub p1_count: Option<u32>,
});
change!(TicketCloseParams {});
change!(TicketReopenParams {});
change!(TicketCancelParams {});
change!(TicketHoldSetParams { pub paused: bool, });
