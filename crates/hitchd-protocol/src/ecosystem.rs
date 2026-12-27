use crate::{AdapterKind, BindingId, BotId, MountId, NodeId, ProjectId, WorkspaceStrategyKind};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

fn default_role_label() -> String {
    "dev".to_owned()
}

fn default_workspace_strategy() -> WorkspaceStrategyKind {
    WorkspaceStrategyKind::GitWorktree
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BotKind {
    #[default]
    ProjectOwner,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotDeviceBinding {
    pub binding_id: BindingId,
    pub bot_id: BotId,
    #[serde(default)]
    pub project_id: Option<ProjectId>,
    pub mount_id: MountId,
    pub node_id: NodeId,
    pub local_path: String,
    #[serde(default)]
    pub platform_tag: String,
    #[serde(default = "default_role_label")]
    pub role_label: String,
    #[serde(default)]
    pub preferred_adapter: Option<AdapterKind>,
    #[serde(default = "default_workspace_strategy")]
    pub workspace_strategy: WorkspaceStrategyKind,
    #[serde(default)]
    pub is_primary: bool,
    #[serde(default)]
    pub last_hlc_key: String,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotBindingListParams {
    pub bot_id: BotId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotBindingUpsertParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub binding_id: Option<BindingId>,
    pub bot_id: BotId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub project_id: Option<ProjectId>,
    pub mount_id: MountId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub platform_tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub role_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub preferred_adapter: Option<AdapterKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub workspace_strategy: Option<WorkspaceStrategyKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub is_primary: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotBindingDeleteParams {
    pub binding_id: BindingId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BotBindingDeleteResult {
    pub deleted: bool,
}
