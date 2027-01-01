//! Pending items replay through inbox.list_proposals. Approval is single-use per ID.
//! Only owner-editable draft fields may be overridden at confirmation.
use crate::*;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProposalStatus {
    Pending,
    Approved,
    Rejected,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProposalResolutionAction {
    Approve,
    Reject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotDraftBindingSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mount_id: Option<MountId>,
    pub node_id: NodeId,
    pub local_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace_strategy: Option<WorkspaceStrategyKind>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotCreationDraft {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub suggested_bot_id: Option<BotId>,
    pub host_node_id: NodeId,
    pub default_profile: ProfileId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_adapter: Option<AdapterKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_name: Option<String>,
    pub bindings: Vec<BotDraftBindingSpec>,
    pub soul_md: String,
    #[serde(default)]
    pub memory_seed: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub visible_nodes: Option<Vec<NodeId>>,
}

pub type BotProposeDraftParams = BotCreationDraft;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TakeoverMountSpec {
    pub node_id: NodeId,
    pub local_path: String,
    pub strategy_kind: WorkspaceStrategyKind,
    #[serde(default)]
    pub verify_commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ProjectTakeoverPlan {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub git_remote_normalized: Option<String>,
    pub mounts: Vec<TakeoverMountSpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NeedsYouProposal {
    pub item: InboxItem,
    pub status: ProposalStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotDraftOverrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub soul_md: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct InboxResolveProposalParams {
    pub proposal_id: ProposalId,
    pub action: ProposalResolutionAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub overrides: Option<BotDraftOverrides>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub option: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProposalOutcome {
    pub bot_id: Option<BotId>,
    pub project_id: Option<ProjectId>,
    pub home_thread_id: Option<ThreadId>,
    pub option: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct InboxResolveProposalResult {
    pub proposal_id: ProposalId,
    pub status: ProposalStatus,
    pub already_resolved: bool,
    pub result: ProposalOutcome,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proposal_times_must_round_trip_through_javascript() {
        let mut value = serde_json::json!({"kind":"decision_gate","proposal_id":"p",
            "bot_id":"b","thread_id":"t","title":"Ship?","summary_md":"","options":[],
            "created_at_ms":MAX_SAFE_INTEGER});
        let item: InboxItem = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(item).unwrap()["created_at_ms"],
            MAX_SAFE_INTEGER
        );
        value["created_at_ms"] = serde_json::json!(MAX_SAFE_INTEGER + 1);
        assert!(serde_json::from_value::<InboxItem>(value).is_err());
    }
}
