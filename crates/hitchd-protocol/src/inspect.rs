use crate::{
    AdapterKind, AutonomyMode, BotDeviceBinding, BotId, MountRole, NodeId, ProfileId, Project,
    ProjectId, ProjectMount, ProjectTakeover, WorkspaceStrategyKind,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Hard serialized UTF-8 JSON byte budget for [`WorkspaceInspectionSummary`].
pub const WORKSPACE_INSPECTION_MAX_JSON_BYTES: usize = 16_384;

fn default_takeover_role_label() -> String {
    "dev".to_owned()
}

fn default_takeover_autonomy() -> AutonomyMode {
    AutonomyMode::Supervised
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceInspectCandidateParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceDocExcerpt {
    pub path: String,
    pub excerpt: String,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceCommitSummary {
    pub oid: String,
    pub summary: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceInspectionSummary {
    pub node_id: NodeId,
    pub canonical_path: String,
    pub platform_tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub git_remote_normalized: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub git_branch: Option<String>,
    #[serde(default)]
    pub recent_commits: Vec<WorkspaceCommitSummary>,
    #[serde(default)]
    pub top_level_entries: Vec<String>,
    #[serde(default)]
    pub doc_excerpts: Vec<WorkspaceDocExcerpt>,
    #[serde(default)]
    pub suggested_verify_commands: Vec<String>,
    #[serde(default)]
    pub truncated: bool,
}

impl WorkspaceInspectionSummary {
    pub fn to_json_string(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }

    pub fn from_json_str(raw: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(raw)
    }

    pub fn serialized_json_bytes(&self) -> usize {
        serde_json::to_vec(self).map_or(usize::MAX, |bytes| bytes.len())
    }

    /// Trims lower-priority fields on UTF-8 character boundaries until the serialized JSON
    /// representation fits strictly within `max_bytes`.
    pub fn enforce_json_budget(&mut self, max_bytes: usize) {
        if self.serialized_json_bytes() <= max_bytes {
            return;
        }
        self.truncated = true;

        // 1. Trim doc_excerpts from lowest priority (end of list) first.
        while self.serialized_json_bytes() > max_bytes {
            let Some(last_idx) = self.doc_excerpts.len().checked_sub(1) else {
                break;
            };
            let current_len = self.doc_excerpts[last_idx].excerpt.len();
            if current_len == 0 {
                self.doc_excerpts.pop();
                continue;
            }
            let original = self.doc_excerpts[last_idx].excerpt.clone();
            self.doc_excerpts[last_idx].truncated = true;
            // Check if emptying this excerpt is even enough; if not, drop the entire excerpt entry.
            self.doc_excerpts[last_idx].excerpt.clear();
            if self.serialized_json_bytes() > max_bytes {
                self.doc_excerpts.pop();
                continue;
            }
            // Binary search the longest UTF-8 prefix that keeps total JSON <= max_bytes.
            let boundaries: Vec<usize> = original
                .char_indices()
                .map(|(i, _)| i)
                .chain(std::iter::once(original.len()))
                .collect();
            let mut lo = 0usize;
            let mut hi = boundaries.len() - 1;
            let mut best = 0usize;
            while lo <= hi {
                let mid = lo + (hi - lo) / 2;
                let end = boundaries[mid];
                self.doc_excerpts[last_idx].excerpt.clear();
                self.doc_excerpts[last_idx]
                    .excerpt
                    .push_str(&original[..end]);
                if self.serialized_json_bytes() <= max_bytes {
                    best = end;
                    lo = mid + 1;
                } else {
                    if mid == 0 {
                        break;
                    }
                    hi = mid - 1;
                }
            }
            if best == 0 {
                self.doc_excerpts.pop();
            } else {
                self.doc_excerpts[last_idx].excerpt.clear();
                self.doc_excerpts[last_idx]
                    .excerpt
                    .push_str(&original[..best]);
                break;
            }
        }

        // 2. Trim recent_commits from oldest (end of list).
        while self.serialized_json_bytes() > max_bytes && !self.recent_commits.is_empty() {
            self.recent_commits.pop();
        }

        // 3. Trim top_level_entries from end of list.
        while self.serialized_json_bytes() > max_bytes && !self.top_level_entries.is_empty() {
            self.top_level_entries.pop();
        }

        // 4. Trim suggested_verify_commands from end of list.
        while self.serialized_json_bytes() > max_bytes && !self.suggested_verify_commands.is_empty()
        {
            self.suggested_verify_commands.pop();
        }

        // 5. Fallback for pathological metadata sizes.
        if self.serialized_json_bytes() > max_bytes {
            self.git_branch = None;
        }
        if self.serialized_json_bytes() > max_bytes {
            self.git_remote_normalized = None;
        }
        while self.serialized_json_bytes() > max_bytes && !self.canonical_path.is_empty() {
            self.canonical_path.pop();
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TakeoverCandidateTarget {
    pub node_id: NodeId,
    pub canonical_path: String,
    pub platform_tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub git_remote_normalized: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub git_branch: Option<String>,
    pub mount_role: MountRole,
    pub workspace_strategy: WorkspaceStrategyKind,
    #[serde(default = "default_takeover_role_label")]
    pub role_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub preferred_adapter: Option<AdapterKind>,
    #[serde(default)]
    pub is_primary: bool,
    #[serde(default)]
    pub suggested_verify_commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TakeoverPlanDraft {
    pub bot_id: BotId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub existing_project_id: Option<ProjectId>,
    pub suggested_project_id: ProjectId,
    pub project_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub git_remote_normalized: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub conventions_path: Option<String>,
    #[serde(default)]
    pub verify_commands: Vec<String>,
    #[serde(default)]
    pub targets: Vec<TakeoverCandidateTarget>,
    #[serde(default)]
    pub merge_strategy: String,
    #[serde(default)]
    pub warnings: Vec<String>,
    #[serde(default)]
    pub memory_facts: Vec<String>,
    #[serde(default)]
    pub repo_overview_md: String,
    #[serde(default = "default_takeover_autonomy")]
    pub autonomy_mode: AutonomyMode,
    #[serde(default)]
    pub allowed_profiles: Vec<ProfileId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TakeoverExecutionReceipt {
    pub project: Project,
    pub mounts: Vec<ProjectMount>,
    pub bindings: Vec<BotDeviceBinding>,
    pub takeover: ProjectTakeover,
    pub visible_nodes: Vec<NodeId>,
    pub memory_facts_added: Vec<String>,
    pub repo_overview_written: bool,
    pub mind_updated: bool,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub executed_at_ms: i64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MAX_SAFE_INTEGER;
    use serde_json::{from_value, json, to_value};
    use ts_rs::TS;

    #[test]
    fn inspect_wire_types_round_trip_and_validate_safe_integers() {
        let params = WorkspaceInspectCandidateParams {
            target_node_id: Some(NodeId("node-b".into())),
            path: "/srv/hitch".into(),
        };
        let params_wire = to_value(&params).unwrap();
        assert_eq!(
            from_value::<WorkspaceInspectCandidateParams>(params_wire).unwrap(),
            params
        );

        let max = MAX_SAFE_INTEGER as i64;
        for ts in [-max, 0, max] {
            let commit = WorkspaceCommitSummary {
                oid: "abcdef123456".into(),
                summary: "feat: initial".into(),
                timestamp_ms: ts,
            };
            let wire = to_value(&commit).unwrap();
            assert_eq!(
                from_value::<WorkspaceCommitSummary>(wire).unwrap(),
                commit
            );
        }

        for bad in [i64::MIN, -(max + 1), max + 1, i64::MAX] {
            let bad_commit = WorkspaceCommitSummary {
                oid: "abcdef123456".into(),
                summary: "bad".into(),
                timestamp_ms: bad,
            };
            assert!(to_value(&bad_commit).is_err());
            assert!(
                from_value::<WorkspaceCommitSummary>(json!({
                    "oid": "abcdef123456",
                    "summary": "bad",
                    "timestamp_ms": bad
                }))
                .is_err()
            );
        }

        // Verify TS generation succeeds for all inspect & takeover protocol types.
        let cfg = ts_rs::Config::default();
        assert!(!WorkspaceInspectCandidateParams::export_to_string(&cfg).unwrap().is_empty());
        assert!(!WorkspaceInspectionSummary::export_to_string(&cfg).unwrap().is_empty());
        assert!(!WorkspaceDocExcerpt::export_to_string(&cfg).unwrap().is_empty());
        assert!(!WorkspaceCommitSummary::export_to_string(&cfg).unwrap().is_empty());
        assert!(!TakeoverCandidateTarget::export_to_string(&cfg).unwrap().is_empty());
        assert!(!TakeoverPlanDraft::export_to_string(&cfg).unwrap().is_empty());
        assert!(!TakeoverExecutionReceipt::export_to_string(&cfg).unwrap().is_empty());
    }

    #[test]
    fn enforce_json_budget_preserves_valid_utf8_within_16kib() {
        let mut summary = WorkspaceInspectionSummary {
            node_id: NodeId("node-a".into()),
            canonical_path: "/srv/hitch".into(),
            platform_tag: "linux-x86_64".into(),
            git_remote_normalized: Some("github.com/org/hitch".into()),
            git_branch: Some("main".into()),
            recent_commits: vec![WorkspaceCommitSummary {
                oid: "0123456789ab".into(),
                summary: "chore: init".into(),
                timestamp_ms: 1_700_000_000_000,
            }],
            top_level_entries: vec!["README.md".into(), "Cargo.toml".into()],
            doc_excerpts: vec![WorkspaceDocExcerpt {
                path: "README.md".into(),
                excerpt: "中文文档内容测试🚀".repeat(5_000),
                truncated: false,
            }],
            suggested_verify_commands: vec!["cargo test --workspace".into()],
            truncated: false,
        };
        assert!(summary.serialized_json_bytes() > WORKSPACE_INSPECTION_MAX_JSON_BYTES);
        summary.enforce_json_budget(WORKSPACE_INSPECTION_MAX_JSON_BYTES);
        let raw = summary.to_json_string().unwrap();
        assert!(raw.len() <= WORKSPACE_INSPECTION_MAX_JSON_BYTES);
        assert!(summary.truncated);
        assert_eq!(
            WorkspaceInspectionSummary::from_json_str(&raw).unwrap(),
            summary
        );
    }
}
