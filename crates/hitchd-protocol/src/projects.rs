use crate::ProjectId;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

fn default_max_auto_cycles() -> u32 {
    3
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectParams {
    pub project_id: ProjectId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Project {
    pub project_id: ProjectId,
    pub name: String,
    pub conventions_path: Option<String>,
    #[serde(default = "default_max_auto_cycles")]
    pub max_auto_cycles: u32,
    #[serde(default)]
    pub verify_commands: Vec<String>,
    #[serde(default)]
    pub last_hlc_key: String,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectSummary {
    pub project_id: ProjectId,
    pub name: String,
    pub conventions_path: Option<String>,
    pub max_auto_cycles: u32,
    pub verify_commands: Vec<String>,
    #[serde(default)]
    pub mount_count: u32,
    #[serde(default)]
    pub active_issue_count: u32,
    #[serde(default)]
    pub last_hlc_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ProjectUpsertParams {
    pub project_id: ProjectId,
    pub name: String,
    #[serde(default)]
    pub conventions_path: Option<String>,
    #[serde(default = "default_max_auto_cycles")]
    pub max_auto_cycles: u32,
    #[serde(default)]
    pub verify_commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ProjectGetParams {
    pub project_id: ProjectId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ProjectDeleteParams {
    pub project_id: ProjectId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProjectDeleteResult {
    pub deleted: bool,
}
