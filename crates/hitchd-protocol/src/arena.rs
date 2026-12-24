//! Arena candidate selection, adoption and cross-engine handoff.
use crate::*;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ArenaCandidateStatus {
    Preparing,
    Running,
    Completed,
    Failed,
    Adopted,
    Discarded,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ArenaCandidate {
    pub candidate_id: String,
    pub profile_id: Option<ProfileId>,
    pub label: String,
    pub node_id: NodeId,
    pub adapter: AdapterKind,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub thread_id: ThreadId,
    pub worktree_path: Option<String>,
    pub status: ArenaCandidateStatus,
    pub summary: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ArenaSession {
    pub arena_id: ArenaId,
    pub title: String,
    pub prompt: String,
    pub source_repo_path: String,
    pub base_ref: String,
    pub candidates: Vec<ArenaCandidate>,
    pub adopted_candidate_id: Option<String>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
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

/// A profile reference or an explicit selection. The orchestrator resolves omitted fields.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ArenaCandidateSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profile_id: Option<ProfileId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub adapter: Option<AdapterKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ArenaCreateParams {
    pub title: String,
    pub prompt: String,
    pub source_repo_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub base_ref: Option<String>,
    pub candidates: Vec<ArenaCandidateSpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ArenaParams {
    pub arena_id: ArenaId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ArenaAdoptParams {
    pub arena_id: ArenaId,
    pub candidate_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ArenaAdoptResult {
    pub arena: ArenaSession,
    pub adopted_candidate_id: String,
    pub applied_files: Vec<String>,
    pub cleaned_worktrees: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ArenaDiscardResult {
    pub discarded: bool,
    pub cleaned_worktrees: Vec<String>,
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
