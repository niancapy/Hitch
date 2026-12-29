//! Cross-device candidate inspection, git-remote project merging, and atomic idempotent
//! takeover execution for resident bots.

use super::{
    GatewayState, RpcResult,
    lody::lody_bot_error,
    now_ms,
    rpc::{error, internal, invalid},
};
use hitchd_mesh::{hlc::HlcClock, oplog::MeshOplogStore};
use hitchd_orchestrator::{OrchestratorError, bot_mind::BotMindError};
use hitchd_protocol::{
    AutonomyMode, BindingId, BotId, BotMindAccessMode, BotSleepStatus, InboxItem,
    InboxResolveProposalParams, InboxResolveProposalResult, MountId, MountRole, MountUpsertParams,
    NodeId, Project, ProjectId, ProjectTakeoverPlan, ProposalId, ProposalOutcome,
    ProposalResolutionAction, TakeoverCandidateTarget, TakeoverExecutionReceipt, TakeoverId,
    TakeoverMountSpec, TakeoverPlanDraft, ThreadId, WorkspaceInspectionSummary,
    WorkspaceStrategyKind,
};
use hitchd_storage::SecretRedactor;
use hitchd_workspace::{WorkspaceError, inspect::inspect_candidate};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    io::ErrorKind,
    path::{Path, PathBuf},
};

const CONVENTIONS_CANDIDATES: &[&str] = &["AGENTS.md", "CLAUDE.md", "ARCHITECTURE.md", "README.md"];

pub(super) struct PreparedTakeover {
    project: Project,
    project_changed: bool,
    mounts: Vec<MountUpsertParams>,
    local_changes: HashSet<MountId>,
    facts: Vec<String>,
}

impl GatewayState {
    async fn local_mount_at(&self, path: &str) -> RpcResult<Option<hitchd_protocol::ProjectMount>> {
        let mounts = self.hub.storage.list_mounts(None).map_err(internal)?;
        let node = self.mesh.identity.node_id().clone();
        let path = PathBuf::from(path);
        tokio::task::spawn_blocking(move || {
            let canonical = path
                .canonicalize()
                .map_err(|_| error(404, "Target mount directory not found"))?;
            if !canonical.is_dir() {
                return Err(invalid());
            }
            Ok(mounts.into_iter().find(|mount| {
                mount.node_id == node
                    && Path::new(&mount.local_path)
                        .canonicalize()
                        .is_ok_and(|p| p == canonical)
            }))
        })
        .await
        .map_err(internal)?
    }

    async fn local_mount_plan(
        &self,
        project_id: ProjectId,
        path: &str,
    ) -> RpcResult<ProjectTakeoverPlan> {
        let summary = self.inspect_candidate_local(path).await?;
        let strategy_kind =
            if summary.git_remote_normalized.is_some() || summary.git_branch.is_some() {
                WorkspaceStrategyKind::GitWorktree
            } else {
                WorkspaceStrategyKind::InPlaceExclusive
            };
        Ok(ProjectTakeoverPlan {
            project_id,
            git_remote_normalized: summary.git_remote_normalized,
            mounts: vec![TakeoverMountSpec {
                node_id: summary.node_id,
                local_path: summary.canonical_path,
                strategy_kind,
                verify_commands: summary.suggested_verify_commands,
            }],
        })
    }

    pub(super) async fn request_local_mount(
        &self,
        peer: &NodeId,
        project: ProjectId,
        path: &str,
    ) -> RpcResult<serde_json::Value> {
        if let Some(mount) = self.local_mount_at(path).await? {
            return Ok(
                json!({"status":"existing_mount","mount_id":mount.mount_id,"project_id":mount.project_id}),
            );
        }
        let plan = self.local_mount_plan(project, path).await?;
        let proposal_id = ProposalId(format!("mount:{}", uuid::Uuid::now_v7()));
        let pending = self
            .propose(InboxItem::TakeoverConfirm {
                proposal_id,
                bot_id: BotId(peer.0.clone()),
                thread_id: ThreadId(format!("mesh:{}", peer.0)),
                plan,
                created_at_ms: now_ms(),
            })
            .map_err(|code| error(400, code))?;
        Ok(json!({"status":"pending_remote_approval","remote_proposal_id":pending["proposal_id"]}))
    }

    pub(super) async fn resolve_local_mount(
        &self,
        params: &InboxResolveProposalParams,
        plan: &ProjectTakeoverPlan,
    ) -> RpcResult<InboxResolveProposalResult> {
        if params.overrides.is_some() || params.option.is_some() {
            return Err(invalid());
        }
        let approve = params.action == ProposalResolutionAction::Approve;
        let [mount] = plan.mounts.as_slice() else {
            return Err(invalid());
        };
        if approve
            && (self
                .local_mount_plan(plan.project_id.clone(), &mount.local_path)
                .await?
                != *plan
                || self.local_mount_at(&mount.local_path).await?.is_some())
        {
            return Err(error(409, "Local mount changed since inspection"));
        }
        let mut ops = Vec::new();
        let mut clock = HlcClock::new(self.mesh.identity.node_id().clone(), 300_000);
        let reply = self.hub.storage.resolve_proposal(params, now_ms(), |tx, _| {
            if !approve {
                return Ok(ProposalOutcome::default());
            }
            let project = &plan.project_id;
            let id = deterministic_mount_id(project, &mount.node_id, &mount.local_path);
            if tx.prepare(
                "SELECT 1 FROM project_mounts WHERE deleted=0
                 AND (mount_id=? OR (node_id=? AND local_path=?))",
            )?.exists([&id.0, &mount.node_id.0, &mount.local_path])? {
                return Err(hitchd_storage::StorageError::ProposalUnavailable("mount_conflict".into()));
            }
            let mut record = |kind, id: &str, payload| -> hitchd_storage::Result<()> {
                ops.push(MeshOplogStore::record_local_op_in(
                    tx, &mut clock, &self.redactor, kind, id, "upsert", payload,
                ).map_err(std::io::Error::other)?);
                Ok(())
            };
            if !tx.prepare("SELECT 1 FROM projects WHERE project_id=? AND deleted=0")?
                .exists([&project.0])? {
                record("project", &project.0, json!({
                    "name": project, "max_auto_cycles": 3, "verify_commands": [],
                }))?;
            }
            record("mount", &id.0, json!({
                "project_id": project, "node_id": mount.node_id, "local_path": mount.local_path,
                "role": MountRole::PrimaryDev, "strategy_kind": mount.strategy_kind,
                "setup_commands": [], "verify_commands": mount.verify_commands,
            }))?;
            Ok(ProposalOutcome {
                project_id: Some(project.clone()),
                ..Default::default()
            })
        }).map_err(super::inbox::proposal_error)?;
        if !ops.is_empty() {
            self.mesh.broadcast_oplog_ops(ops);
        }
        Ok(reply)
    }

    pub(super) async fn inspect_candidate_local(
        &self,
        path: &str,
    ) -> RpcResult<WorkspaceInspectionSummary> {
        let trimmed = path.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err(invalid());
        }
        let local_node_id = self.mesh.identity.node_id().clone();
        let target_path = PathBuf::from(trimmed);
        let redactor = self.redactor.clone();
        tokio::task::spawn_blocking(move || {
            inspect_candidate(&local_node_id, &target_path, &redactor)
        })
        .await
        .map_err(internal)?
        .map_err(map_inspect_error)
    }

    /// Runs a strictly read-only workspace inspection locally or over the authenticated Mesh link.
    pub async fn inspect_candidate_on_node(
        &self,
        target_node_id: Option<&NodeId>,
        path: &str,
    ) -> RpcResult<WorkspaceInspectionSummary> {
        let trimmed = path.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err(invalid());
        }
        match target_node_id {
            Some(node) if self.remote(node) => self.remote_inspect_candidate(node, trimmed).await,
            _ => self.inspect_candidate_local(trimmed).await,
        }
    }

    pub(super) async fn scan_takeover<'a>(
        &self,
        bot_id: &BotId,
        mounts: impl Iterator<Item = (&'a NodeId, &'a str)>,
    ) -> RpcResult<(TakeoverPlanDraft, ProjectTakeoverPlan)> {
        hitchd_orchestrator::bot_host::validate_bot_id(bot_id).map_err(lody_bot_error)?;
        let mut summaries = Vec::new();
        for (node, path) in mounts {
            if node.0.trim().is_empty()
                || path.trim().is_empty()
                || node.0.chars().any(char::is_control)
                || path.chars().any(char::is_control)
            {
                return Err(invalid());
            }
            self.tool_mind
                .reject_secrets(path)
                .map_err(|_| error(400, "SecretDetected"))?;
            let summary = self.inspect_candidate_on_node(Some(node), path).await?;
            summaries.push(summary);
        }
        // Never let caller-supplied project IDs bypass the origin check.
        let draft = self.build_takeover_plan_draft(bot_id, &summaries, None)?;
        validate_takeover_plan(&draft)?;
        if draft.targets.len() != summaries.len() {
            return Err(invalid());
        }
        validate_and_check_mind_inputs(&self.redactor, &draft)?;
        let plan = ProjectTakeoverPlan {
            project_id: draft.suggested_project_id.clone(),
            git_remote_normalized: draft.git_remote_normalized.clone(),
            mounts: draft
                .targets
                .iter()
                .map(|target| TakeoverMountSpec {
                    node_id: target.node_id.clone(),
                    local_path: target.canonical_path.clone(),
                    strategy_kind: target.workspace_strategy,
                    verify_commands: target_commands(target, &draft),
                })
                .collect(),
        };
        let preview = json!(&plan);
        if self.redactor.redact_json(&preview) != preview {
            return Err(error(400, "SecretDetected"));
        }
        Ok((draft, plan))
    }

    /// Groups arbitrary cross-device inspection results by `git_remote_normalized` so matching
    /// remotes automatically merge into one [`TakeoverPlanDraft`], while differing or absent
    /// remotes stay separated to prevent accidental cross-repository merging.
    pub fn group_inspections_into_takeover_plans(
        &self,
        bot_id: &BotId,
        summaries: &[WorkspaceInspectionSummary],
    ) -> RpcResult<Vec<TakeoverPlanDraft>> {
        if summaries.is_empty() {
            return Err(invalid());
        }
        let _bot = self
            .bots
            .get_bot(bot_id)
            .map_err(lody_bot_error)?
            .ok_or_else(|| error(404, "Unknown bot"))?;

        let deduped = dedupe_summaries(summaries);
        let mut remote_groups: Vec<(Option<String>, Vec<WorkspaceInspectionSummary>)> = Vec::new();
        let mut remote_index: BTreeMap<String, usize> = BTreeMap::new();

        for summary in deduped {
            if let Some(remote) = summary
                .git_remote_normalized
                .as_deref()
                .map(str::trim)
                .filter(|r| !r.is_empty())
            {
                let key = remote.to_ascii_lowercase();
                if let Some(&idx) = remote_index.get(&key) {
                    remote_groups[idx].1.push(summary);
                } else {
                    let idx = remote_groups.len();
                    remote_index.insert(key.clone(), idx);
                    remote_groups.push((Some(key), vec![summary]));
                }
            } else {
                // Keep remote-less directories isolated so unrelated folders never mis-merge.
                remote_groups.push((None, vec![summary]));
            }
        }

        let mut drafts = Vec::with_capacity(remote_groups.len());
        for (_, group) in remote_groups {
            drafts.push(self.build_takeover_plan_draft(bot_id, &group, None)?);
        }
        Ok(drafts)
    }

    /// Builds a human-reviewable [`TakeoverPlanDraft`] from one or more device inspection
    /// summaries without mutating any storage, mind files, or `visible_nodes`.
    pub fn build_takeover_plan_draft(
        &self,
        bot_id: &BotId,
        summaries: &[WorkspaceInspectionSummary],
        existing_project_id: Option<&ProjectId>,
    ) -> RpcResult<TakeoverPlanDraft> {
        if summaries.is_empty() {
            return Err(invalid());
        }
        let bot = self
            .bots
            .get_bot(bot_id)
            .map_err(lody_bot_error)?
            .ok_or_else(|| error(404, "Unknown bot"))?;

        let deduped = dedupe_summaries(summaries);
        if deduped.is_empty() {
            return Err(invalid());
        }

        let distinct_remotes: BTreeSet<String> = deduped
            .iter()
            .filter_map(|s| {
                s.git_remote_normalized
                    .as_deref()
                    .map(str::trim)
                    .filter(|r| !r.is_empty())
                    .map(str::to_ascii_lowercase)
            })
            .collect();
        let missing_remote_count = deduped
            .iter()
            .filter(|s| {
                s.git_remote_normalized
                    .as_deref()
                    .map(str::trim)
                    .is_none_or(str::is_empty)
            })
            .count();

        let mut warnings = Vec::new();
        let (merge_strategy, merged_remote) = if distinct_remotes.len() == 1
            && missing_remote_count == 0
        {
            let remote = distinct_remotes.into_iter().next().unwrap();
            ("same_git_remote".to_owned(), Some(remote))
        } else if deduped.len() == 1 && missing_remote_count == 1 {
            warnings.push(
                    "No git origin remote detected; keeping directory isolated to prevent accidental cross-project merges."
                        .to_owned(),
                );
            ("no_git_remote".to_owned(), None)
        } else if existing_project_id.is_some() {
            if distinct_remotes.len() > 1 {
                warnings.push(format!(
                        "Targets have differing git remotes ({}); merging only because an explicit existing_project_id was supplied.",
                        distinct_remotes.into_iter().collect::<Vec<_>>().join(", ")
                    ));
            } else {
                warnings.push(
                        "One or more targets have no git origin remote; merging only because an explicit existing_project_id was supplied."
                            .to_owned(),
                    );
            }
            ("explicit_project_override".to_owned(), None)
        } else {
            return Err(error(
                409,
                "Candidate directories have differing or missing git remotes; use group_inspections_into_takeover_plans or pass existing_project_id to avoid accidental merge",
            ));
        };

        let matched_project = if let Some(pid) = existing_project_id {
            Some(
                self.hub
                    .storage
                    .get_project(pid)
                    .map_err(internal)?
                    .ok_or_else(|| error(404, "Unknown existing project"))?,
            )
        } else {
            self.find_matching_existing_project(merged_remote.as_deref(), &deduped)?
        };

        let suggested_project_id = matched_project
            .as_ref()
            .map(|p| p.project_id.clone())
            .unwrap_or_else(|| derive_project_id(merged_remote.as_deref(), &deduped[0]));
        let project_name = matched_project
            .as_ref()
            .map(|p| p.name.clone())
            .unwrap_or_else(|| derive_project_name(merged_remote.as_deref(), &deduped[0]));

        // Prefer the bot's host node as the primary target when present.
        let primary_idx = deduped
            .iter()
            .position(|s| s.node_id == bot.host_node_id)
            .unwrap_or(0);

        let mut targets = Vec::with_capacity(deduped.len());
        let mut verify_commands = Vec::new();
        let mut seen_verify = HashSet::new();
        for (idx, summary) in deduped.iter().enumerate() {
            let is_primary = idx == primary_idx;
            let is_windows = summary
                .platform_tag
                .to_ascii_lowercase()
                .starts_with("windows");
            let mount_role = if is_primary {
                MountRole::PrimaryDev
            } else if is_windows {
                MountRole::WindowsDebug
            } else {
                MountRole::PrimaryDev
            };
            let role_label = if is_primary {
                "primary".to_owned()
            } else if is_windows {
                "windows-dev".to_owned()
            } else {
                "remote-dev".to_owned()
            };
            let workspace_strategy =
                if summary.git_remote_normalized.is_some() || summary.git_branch.is_some() {
                    WorkspaceStrategyKind::GitWorktree
                } else {
                    WorkspaceStrategyKind::InPlaceExclusive
                };

            for cmd in &summary.suggested_verify_commands {
                let clean = self.redactor.redact_str(cmd.trim());
                if !clean.is_empty() && seen_verify.insert(clean.clone()) {
                    verify_commands.push(clean);
                }
            }

            targets.push(TakeoverCandidateTarget {
                node_id: summary.node_id.clone(),
                canonical_path: summary.canonical_path.clone(),
                platform_tag: summary.platform_tag.clone(),
                git_remote_normalized: summary.git_remote_normalized.clone(),
                git_branch: summary.git_branch.clone(),
                mount_role,
                workspace_strategy,
                role_label,
                preferred_adapter: None,
                is_primary,
                suggested_verify_commands: summary.suggested_verify_commands.clone(),
            });
        }

        let conventions_path = matched_project
            .as_ref()
            .and_then(|p| p.conventions_path.clone())
            .or_else(|| detect_conventions_path(&deduped));

        let memory_facts = build_memory_facts(
            &self.redactor,
            &project_name,
            &suggested_project_id,
            merged_remote.as_deref(),
            conventions_path.as_deref(),
            &targets,
            &verify_commands,
        );
        let repo_overview_md = build_repo_overview_markdown(
            &self.redactor,
            &project_name,
            &suggested_project_id,
            merged_remote.as_deref(),
            &merge_strategy,
            conventions_path.as_deref(),
            &targets,
            &verify_commands,
            &deduped[primary_idx],
        );

        Ok(TakeoverPlanDraft {
            bot_id: bot_id.clone(),
            existing_project_id: matched_project.map(|p| p.project_id),
            suggested_project_id,
            project_name,
            git_remote_normalized: merged_remote,
            conventions_path,
            verify_commands,
            targets,
            merge_strategy,
            warnings,
            memory_facts,
            repo_overview_md,
            autonomy_mode: AutonomyMode::Supervised,
            allowed_profiles: Vec::new(),
        })
    }

    /// Direct execution and Inbox approval share validation, remote registration
    /// and the same local transaction.
    pub async fn execute_takeover_plan(
        self: &std::sync::Arc<Self>,
        plan: &TakeoverPlanDraft,
    ) -> RpcResult<TakeoverExecutionReceipt> {
        let prepared = self.prepare_takeover_plan(plan).await?;
        let state = self.clone();
        let plan = plan.clone();
        tokio::task::spawn_blocking(move || {
            execute_takeover_plan(&state, &plan, prepared, None).map(|(receipt, _)| receipt)
        })
        .await
        .map_err(internal)?
    }

    pub(super) fn preflight_takeover(&self, plan: &TakeoverPlanDraft) -> RpcResult<Vec<String>> {
        let _writes = self.bots.lock_writes().map_err(internal)?;
        validate_takeover_plan(plan)?;

        let access_mode = self.bot_mind_access_mode_for_local(&plan.bot_id)?;
        if access_mode == BotMindAccessMode::ReadOnly {
            return Err(error(
                403,
                "Takeover execution requires read-write access on the bot host node",
            ));
        }

        if let Some(ref existing_pid) = plan.existing_project_id
            && self
                .hub
                .storage
                .get_project(existing_pid)
                .map_err(internal)?
                .is_none()
        {
            return Err(error(404, "Unknown existing project"));
        }

        // Verify all remote target nodes are reachable before mutating mind or SQLite.
        for target in &plan.targets {
            if self.remote(&target.node_id)
                && self.mesh.router.active_path(&target.node_id).is_none()
            {
                return Err(error(
                    404,
                    "Unknown or offline remote target node for takeover",
                ));
            }
        }

        // Pre-flight secret scan across ALL mind inputs before writing anything to disk or SQLite.
        let clean_facts = validate_and_check_mind_inputs(&self.redactor, plan)?;
        if plan
            .allowed_profiles
            .iter()
            .any(|id| id.0.trim().is_empty())
        {
            return Err(invalid());
        }
        self.tool_mind
            .preflight_takeover(&plan.bot_id, &clean_facts, plan.repo_overview_md.trim())
            .map_err(map_takeover_mind_error)?;
        Ok(clean_facts)
    }

    pub(super) async fn prepare_takeover_plan(
        &self,
        plan: &TakeoverPlanDraft,
    ) -> RpcResult<PreparedTakeover> {
        let clean_facts = self.preflight_takeover(plan)?;
        // Project defaults are inherited by mounts with no commands. Keep cross-node gates per mount.
        let project_commands = if plan
            .targets
            .iter()
            .any(|target| self.remote(&target.node_id))
        {
            Vec::new()
        } else {
            plan.verify_commands.clone()
        };
        let project_id = plan
            .existing_project_id
            .clone()
            .unwrap_or_else(|| plan.suggested_project_id.clone());

        let existing_project = self
            .hub
            .storage
            .get_project(&project_id)
            .map_err(internal)?;
        let desired_project = match existing_project {
            Some(ref prev) => {
                let mut merged_cmds = prev.verify_commands.clone();
                for cmd in &project_commands {
                    if !merged_cmds.contains(cmd) {
                        merged_cmds.push(cmd.clone());
                    }
                }
                Project {
                    project_id: prev.project_id.clone(),
                    name: prev.name.clone(),
                    conventions_path: prev
                        .conventions_path
                        .clone()
                        .or_else(|| plan.conventions_path.clone()),
                    max_auto_cycles: if prev.max_auto_cycles == 0 {
                        3
                    } else {
                        prev.max_auto_cycles
                    },
                    verify_commands: merged_cmds,
                    last_hlc_key: prev.last_hlc_key.clone(),
                    deleted: false,
                }
            }
            None => Project {
                project_id: project_id.clone(),
                name: plan.project_name.trim().to_owned(),
                conventions_path: plan.conventions_path.clone(),
                max_auto_cycles: 3,
                verify_commands: project_commands,
                last_hlc_key: String::new(),
                deleted: false,
            },
        };
        let project_changed = existing_project.as_ref().is_none_or(|prev| {
            prev.name != desired_project.name
                || prev.conventions_path != desired_project.conventions_path
                || prev.max_auto_cycles != desired_project.max_auto_cycles
                || prev.verify_commands != desired_project.verify_commands
        });
        let existing_mounts = self
            .hub
            .storage
            .list_mounts(Some(&project_id))
            .map_err(internal)?;
        let mut mounts = Vec::new();
        let mut local_changes = HashSet::new();
        for target in &plan.targets {
            if self.remote(&target.node_id) {
                let saved = self
                    .remote_ensure_takeover_mount(
                        &target.node_id,
                        &project_id,
                        &target.canonical_path,
                    )
                    .await?;
                mounts.push(MountUpsertParams {
                    mount_id: saved.mount_id,
                    label: saved.label,
                    project_id: saved.project_id,
                    node_id: saved.node_id,
                    role: saved.role,
                    local_path: saved.local_path,
                    strategy_kind: saved.strategy_kind,
                    worktree_include: saved.worktree_include,
                    setup_commands: saved.setup_commands,
                    verify_commands: saved.verify_commands,
                });
                continue;
            }
            let prev_mount = existing_mounts
                .iter()
                .find(|m| m.node_id == target.node_id && m.local_path == target.canonical_path);
            let mount_id = prev_mount.map(|m| m.mount_id.clone()).unwrap_or_else(|| {
                deterministic_mount_id(&project_id, &target.node_id, &target.canonical_path)
            });
            let mount_verify_cmds = target_commands(target, plan);
            let mount_changed = prev_mount.is_none_or(|prev| {
                prev.role != target.mount_role
                    || prev.strategy_kind != target.workspace_strategy
                    || prev.verify_commands != mount_verify_cmds
            });

            let mount_params = MountUpsertParams {
                mount_id: mount_id.clone(),
                label: prev_mount.and_then(|m| m.label.clone()),
                project_id: project_id.clone(),
                node_id: target.node_id.clone(),
                role: target.mount_role,
                local_path: target.canonical_path.clone(),
                strategy_kind: target.workspace_strategy,
                worktree_include: prev_mount
                    .map(|m| m.worktree_include.clone())
                    .unwrap_or_default(),
                setup_commands: prev_mount
                    .map(|m| m.setup_commands.clone())
                    .unwrap_or_default(),
                verify_commands: mount_verify_cmds,
            };
            if mount_changed {
                local_changes.insert(mount_id);
            }
            mounts.push(mount_params);
        }
        Ok(PreparedTakeover {
            project: desired_project,
            project_changed,
            mounts,
            local_changes,
            facts: clean_facts,
        })
    }

    fn find_matching_existing_project(
        &self,
        remote: Option<&str>,
        summaries: &[WorkspaceInspectionSummary],
    ) -> RpcResult<Option<Project>> {
        // 1. Check deterministic remote-derived project ID first.
        if let Some(remote) = remote {
            let candidate_id = derive_project_id(Some(remote), &summaries[0]);
            if let Some(proj) = self
                .hub
                .storage
                .get_project(&candidate_id)
                .map_err(internal)?
            {
                return Ok(Some(proj));
            }
        }
        // 2. Check existing mounts matching any (node_id, canonical_path).
        let all_mounts = self.hub.storage.list_mounts(None).map_err(internal)?;
        for summary in summaries {
            if let Some(found_mount) = all_mounts
                .iter()
                .find(|m| m.node_id == summary.node_id && m.local_path == summary.canonical_path)
                && let Some(proj) = self
                    .hub
                    .storage
                    .get_project(&found_mount.project_id)
                    .map_err(internal)?
            {
                return Ok(Some(proj));
            }
        }
        Ok(None)
    }
}

pub(super) fn execute_takeover_plan(
    state: &GatewayState,
    plan: &TakeoverPlanDraft,
    prepared: PreparedTakeover,
    approval: Option<(&InboxResolveProposalParams, &ThreadId)>,
) -> RpcResult<(TakeoverExecutionReceipt, Option<InboxResolveProposalResult>)> {
    let _writes = state.bots.lock_writes().map_err(internal)?;
    let storage = &state.hub.storage;
    let now = now_ms();
    let project = &prepared.project.project_id;
    let mut bot = storage
        .get_bot(&plan.bot_id)
        .map_err(internal)?
        .ok_or_else(|| error(404, "Unknown bot"))?;
    if state.remote(&bot.host_node_id)
        || approval.is_some_and(|(_, thread)| bot.home_thread_id.as_ref() != Some(thread))
    {
        return Err(error(403, "Bot host or home thread changed"));
    }
    let mut visible = bot.visible_nodes.clone();
    for node in std::iter::once(&bot.host_node_id).chain(plan.targets.iter().map(|t| &t.node_id)) {
        if !visible.contains(node) {
            visible.push(node.clone());
        }
    }
    let bindings = storage
        .list_bot_device_bindings(&plan.bot_id)
        .map_err(internal)?;
    let owners = storage
        .list_project_takeovers(Some(project), None)
        .map_err(internal)?
        .into_iter()
        .filter(|t| t.active && t.role == "owner")
        .collect::<Vec<_>>();
    let owner = owners.iter().find(|t| t.bot_id == plan.bot_id);
    let takeover_id = owner
        .map(|t| t.takeover_id.clone())
        .unwrap_or_else(|| deterministic_takeover_id(project, &plan.bot_id));
    let mut ops = Vec::new();
    let mut binding_ids = Vec::new();
    let mut clock = HlcClock::new(state.mesh.identity.node_id().clone(), 300_000);
    let mut persist = |tx: &rusqlite::Transaction<'_>,
                       mind: &hitchd_orchestrator::bot_mind::BotMindSnapshot,
                       changed: bool|
     -> hitchd_storage::Result<()> {
        let mut record =
            |kind: &str, id: &str, action: &str, value| -> hitchd_storage::Result<()> {
                let op = MeshOplogStore::record_local_op_in(
                    tx,
                    &mut clock,
                    &state.redactor,
                    kind,
                    id,
                    action,
                    value,
                )
                .map_err(std::io::Error::other)?;
                ops.push(op);
                Ok(())
            };
        if !tx
            .prepare("SELECT 1 FROM bots WHERE bot_id=? AND deleted=0 AND last_hlc_key=?")?
            .exists([&bot.bot_id.0, &bot.last_hlc_key])?
        {
            return Err(hitchd_storage::StorageError::BotNotFound);
        }
        if prepared.project_changed {
            record(
                "project",
                &project.0,
                "upsert",
                json!({
                    "name": prepared.project.name,
                    "conventions_path": prepared.project.conventions_path,
                    "max_auto_cycles": prepared.project.max_auto_cycles,
                    "verify_commands": prepared.project.verify_commands
                }),
            )?;
        }
        if !tx
            .prepare("SELECT 1 FROM projects WHERE project_id=? AND deleted=0")?
            .exists([&project.0])?
        {
            return Err(hitchd_storage::StorageError::ProjectNotFound);
        }
        for (mount, target) in prepared.mounts.iter().zip(&plan.targets) {
            if prepared.local_changes.contains(&mount.mount_id) {
                record("mount", &mount.mount_id.0, "upsert", json!(mount))?;
            }
            if !tx.prepare("SELECT 1 FROM project_mounts WHERE mount_id=? AND node_id=? AND project_id=? AND local_path=? AND deleted=0")?
                .exists([&mount.mount_id.0, &mount.node_id.0, &project.0, &mount.local_path])? {
                return Err(hitchd_storage::StorageError::ProjectNotFound);
            }
            let prev = bindings.iter().find(|b| b.mount_id == mount.mount_id);
            let id = prev
                .map(|b| b.binding_id.clone())
                .unwrap_or_else(|| deterministic_binding_id(&plan.bot_id, &mount.mount_id));
            let role = match target.role_label.trim() {
                "" => "dev",
                label => label,
            };
            if prev.is_none_or(|b| {
                b.project_id.as_ref() != Some(project)
                    || b.node_id != target.node_id
                    || b.local_path != mount.local_path
                    || b.platform_tag != target.platform_tag
                    || b.role_label != role
                    || b.preferred_adapter != target.preferred_adapter
                    || b.workspace_strategy != mount.strategy_kind
                    || b.is_primary != target.is_primary
            }) {
                record(
                    "bot_binding",
                    &id.0,
                    "upsert",
                    json!({
                        "bot_id": plan.bot_id, "project_id": project, "mount_id": mount.mount_id,
                        "node_id": target.node_id, "local_path": mount.local_path,
                        "platform_tag": target.platform_tag, "role_label": role,
                        "preferred_adapter": target.preferred_adapter,
                        "workspace_strategy": mount.strategy_kind, "is_primary": target.is_primary
                    }),
                )?;
            }
            binding_ids.push(id);
        }
        for old in owners.iter().filter(|t| t.bot_id != plan.bot_id) {
            record("takeover", &old.takeover_id.0, "delete", json!({}))?;
        }
        if owner.is_none_or(|t| {
            t.autonomy_mode != plan.autonomy_mode || t.allowed_profiles != plan.allowed_profiles
        }) {
            record(
                "takeover",
                &takeover_id.0,
                "upsert",
                json!({
                    "project_id": project, "bot_id": plan.bot_id, "role": "owner", "active": true,
                    "autonomy_mode": plan.autonomy_mode, "allowed_profiles": plan.allowed_profiles
                }),
            )?;
        }
        if bot.visible_nodes != visible || changed {
            bot.visible_nodes.clone_from(&visible);
            if bot.sleep_status == BotSleepStatus::Awake {
                bot.soul_sha256 = Some(mind.soul_sha256.clone());
                bot.memory_sha256 = Some(mind.memory_sha256.clone());
                bot.last_active_at_ms = now;
            }
            record("bot", &plan.bot_id.0, "upsert", json!(bot))?;
        }
        Ok(())
    };
    let (reply, memory_facts_added, repo_overview_written) = state
        .tool_mind
        .commit_takeover(
            &plan.bot_id,
            &prepared.facts,
            plan.repo_overview_md.trim(),
            |mind, changed| {
                if let Some((params, thread)) = approval {
                    state
                        .commit_resolution(thread, params, now, |tx, _| {
                            persist(tx, mind, changed)?;
                            let outcome = ProposalOutcome {
                                bot_id: Some(plan.bot_id.clone()),
                                project_id: Some(project.clone()),
                                ..Default::default()
                            };
                            let text = format!(
                                "已批准 {} 接管项目 {}，绑定 {} 个工作区",
                                plan.bot_id.0,
                                prepared.project.name,
                                prepared.mounts.len()
                            );
                            Ok((outcome, text))
                        })
                        .map(Some)
                } else {
                    storage.transaction(|tx| persist(tx, mind, changed))?;
                    Ok(None)
                }
            },
        )
        .map_err(map_takeover_mind_error)?;
    if !ops.is_empty() {
        state.mesh.broadcast_oplog_ops(ops);
        state.bots.invalidate_mind_sessions(&plan.bot_id);
        if let Some(saved) = storage.get_bot(&plan.bot_id).map_err(internal)? {
            state.bots.publish_update(saved);
        }
        for mut old in owners.into_iter().filter(|t| t.bot_id != plan.bot_id) {
            state.bots.invalidate_mind_sessions(&old.bot_id);
            old.active = false;
            state.takeovers.publish_update(old);
        }
    }
    let takeover = storage
        .get_project_takeover(&takeover_id)
        .map_err(internal)?
        .ok_or_else(invalid)?;
    state.takeovers.publish_update(takeover.clone());
    let mounts = prepared
        .mounts
        .iter()
        .map(|m| {
            storage
                .get_mount(&m.mount_id)
                .map_err(internal)?
                .ok_or_else(invalid)
        })
        .collect::<RpcResult<Vec<_>>>()?;
    let bindings = binding_ids
        .iter()
        .map(|id| {
            storage
                .get_bot_device_binding(id)
                .map_err(internal)?
                .ok_or_else(invalid)
        })
        .collect::<RpcResult<Vec<_>>>()?;
    Ok((
        TakeoverExecutionReceipt {
            project: storage
                .get_project(project)
                .map_err(internal)?
                .ok_or_else(invalid)?,
            mounts,
            bindings,
            takeover,
            visible_nodes: visible,
            mind_updated: !memory_facts_added.is_empty() || repo_overview_written,
            memory_facts_added,
            repo_overview_written,
            executed_at_ms: now,
        },
        reply,
    ))
}

fn map_inspect_error(err: WorkspaceError) -> hitchd_protocol::JsonRpcError {
    match err {
        WorkspaceError::UnsafePath => error(-32602, "Unsafe or invalid workspace candidate path"),
        WorkspaceError::Io(io_err) if io_err.kind() == ErrorKind::NotFound => {
            error(404, "Candidate workspace path not found")
        }
        WorkspaceError::Io(io_err)
            if matches!(
                io_err.kind(),
                ErrorKind::InvalidInput | ErrorKind::NotADirectory
            ) =>
        {
            error(
                -32602,
                "Candidate workspace path must be an existing directory",
            )
        }
        WorkspaceError::Io(io_err) if io_err.kind() == ErrorKind::PermissionDenied => {
            error(403, "Permission denied reading candidate workspace path")
        }
        other => internal(other),
    }
}

fn map_takeover_mind_error(err: OrchestratorError) -> hitchd_protocol::JsonRpcError {
    match err {
        OrchestratorError::BotMind(BotMindError::SecretDetected) => error(
            400,
            "secret_detected: residual secret blocked in takeover mind draft",
        ),
        OrchestratorError::BotMind(BotMindError::ForgottenFactBlocked { reason, .. }) => error(
            409,
            &format!("forgotten_fact_blocked: takeover fact blocked by tombstone ({reason})"),
        ),
        OrchestratorError::Storage(_) => error(
            500,
            "Takeover transaction failed. The proposal is still pending.",
        ),
        other => lody_bot_error(other),
    }
}

fn target_commands(target: &TakeoverCandidateTarget, plan: &TakeoverPlanDraft) -> Vec<String> {
    if target.suggested_verify_commands.is_empty() && plan.targets.len() == 1 {
        plan.verify_commands.clone()
    } else {
        target.suggested_verify_commands.clone()
    }
}

fn validate_takeover_plan(plan: &TakeoverPlanDraft) -> RpcResult<()> {
    if plan.bot_id.0.trim().is_empty()
        || plan.suggested_project_id.0.trim().is_empty()
        || plan.project_name.trim().is_empty()
        || plan.targets.is_empty()
    {
        return Err(invalid());
    }
    for target in &plan.targets {
        if target.node_id.0.trim().is_empty()
            || target.canonical_path.trim().is_empty()
            || target.canonical_path.contains('\0')
        {
            return Err(invalid());
        }
    }
    Ok(())
}

fn validate_and_check_mind_inputs(
    redactor: &SecretRedactor,
    plan: &TakeoverPlanDraft,
) -> RpcResult<Vec<String>> {
    let mut clean_facts = Vec::new();
    let mut seen = HashSet::new();
    for raw in &plan.memory_facts {
        let fact = raw.trim();
        if fact.is_empty() {
            continue;
        }
        if fact.contains(['\r', '\n']) {
            return Err(error(
                -32602,
                "Takeover memory_facts entries must be single-line strings",
            ));
        }
        if text_contains_secret(redactor, fact) {
            return Err(error(
                400,
                "secret_detected: residual secret blocked in takeover memory_facts",
            ));
        }
        if seen.insert(fact.to_owned()) {
            clean_facts.push(fact.to_owned());
        }
    }
    if text_contains_secret(redactor, &plan.repo_overview_md) {
        return Err(error(
            400,
            "secret_detected: residual secret blocked in takeover repo_overview_md",
        ));
    }
    Ok(clean_facts)
}

fn text_contains_secret(redactor: &SecretRedactor, text: &str) -> bool {
    if redactor.redact_str(text) != text {
        return true;
    }
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut tail = normalized.as_str();
    while !tail.is_empty() {
        let end = tail.char_indices().nth(512).map_or(tail.len(), |(i, _)| i);
        if redactor.redact_diagnostic(&tail[..end]) != tail[..end] {
            return true;
        }
        if end == tail.len() {
            break;
        }
        tail = &tail[tail.char_indices().nth(384).unwrap().0..];
    }
    false
}

fn dedupe_summaries(summaries: &[WorkspaceInspectionSummary]) -> Vec<WorkspaceInspectionSummary> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for s in summaries {
        let key = (s.node_id.0.clone(), s.canonical_path.clone());
        if seen.insert(key) {
            out.push(s.clone());
        }
    }
    out
}

fn detect_conventions_path(summaries: &[WorkspaceInspectionSummary]) -> Option<String> {
    for &candidate in CONVENTIONS_CANDIDATES {
        if summaries
            .iter()
            .any(|s| s.doc_excerpts.iter().any(|d| d.path == candidate))
        {
            return Some(candidate.to_owned());
        }
    }
    None
}

fn derive_project_name(remote: Option<&str>, primary: &WorkspaceInspectionSummary) -> String {
    if let Some(remote) = remote
        && let Some(last) = remote.rsplit('/').next()
        && !last.is_empty()
    {
        return last.to_owned();
    }
    Path::new(&primary.canonical_path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("workspace")
        .to_owned()
}

fn slugify_segment(raw: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 24 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        "repo".to_owned()
    } else {
        trimmed
    }
}

fn short_hash(parts: &[&str], hex_len: usize) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part.as_bytes());
        hasher.update([0u8]);
    }
    let digest = hex::encode(hasher.finalize());
    digest[..digest.len().min(hex_len)].to_owned()
}

fn derive_project_id(remote: Option<&str>, primary: &WorkspaceInspectionSummary) -> ProjectId {
    let name = derive_project_name(remote, primary);
    let slug = slugify_segment(&name);
    let hash = match remote {
        Some(r) => short_hash(&["remote", r], 8),
        None => short_hash(&["dir", &primary.node_id.0, &primary.canonical_path], 8),
    };
    ProjectId(format!("proj_{slug}_{hash}"))
}

fn deterministic_mount_id(
    project_id: &ProjectId,
    node_id: &NodeId,
    canonical_path: &str,
) -> MountId {
    MountId(format!(
        "mnt_{}",
        short_hash(&["mount", &project_id.0, &node_id.0, canonical_path], 16)
    ))
}

fn deterministic_binding_id(bot_id: &BotId, mount_id: &MountId) -> BindingId {
    BindingId(format!(
        "bind_{}",
        short_hash(&["binding", &bot_id.0, &mount_id.0], 16)
    ))
}

fn deterministic_takeover_id(project_id: &ProjectId, bot_id: &BotId) -> TakeoverId {
    TakeoverId(format!(
        "tk_{}",
        short_hash(&["takeover", &project_id.0, &bot_id.0, "owner"], 16)
    ))
}

fn strategy_label(strategy: WorkspaceStrategyKind) -> &'static str {
    match strategy {
        WorkspaceStrategyKind::GitWorktree => "git_worktree",
        WorkspaceStrategyKind::InPlaceExclusive => "in_place_exclusive",
        WorkspaceStrategyKind::ReadOnly => "read_only",
    }
}

fn build_memory_facts(
    redactor: &SecretRedactor,
    project_name: &str,
    project_id: &ProjectId,
    remote: Option<&str>,
    conventions_path: Option<&str>,
    targets: &[TakeoverCandidateTarget],
    verify_commands: &[String],
) -> Vec<String> {
    let mut facts = Vec::new();
    if let Some(remote) = remote {
        facts.push(format!(
            "Project {project_name} ({}) git remote: {remote}",
            project_id.0
        ));
    } else {
        facts.push(format!(
            "Project {project_name} ({}) managed without git origin remote",
            project_id.0
        ));
    }
    for target in targets {
        let branch = target.git_branch.as_deref().unwrap_or("none");
        facts.push(format!(
            "Mount {} [{}] ({}): {} (branch: {branch}, strategy: {})",
            project_name,
            target.node_id.0,
            target.platform_tag,
            target.canonical_path,
            strategy_label(target.workspace_strategy)
        ));
    }
    if let Some(conventions) = conventions_path {
        facts.push(format!(
            "Project {project_name} conventions document: {conventions}"
        ));
    }
    if !verify_commands.is_empty() {
        facts.push(format!(
            "Project {project_name} verify gates: {}",
            verify_commands.join("; ")
        ));
    }
    facts
        .into_iter()
        .map(|f| redactor.redact_str(&f).replace(['\r', '\n'], " "))
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn build_repo_overview_markdown(
    redactor: &SecretRedactor,
    project_name: &str,
    project_id: &ProjectId,
    remote: Option<&str>,
    merge_strategy: &str,
    conventions_path: Option<&str>,
    targets: &[TakeoverCandidateTarget],
    verify_commands: &[String],
    primary: &WorkspaceInspectionSummary,
) -> String {
    let mut md = String::new();
    md.push_str(&format!("# Repository Overview: {project_name}\n\n"));
    md.push_str(&format!("- **Project ID**: `{}`\n", project_id.0));
    md.push_str(&format!(
        "- **Git Remote**: {}\n",
        remote.map_or_else(|| "_none_".to_owned(), |r| format!("`{r}`"))
    ));
    md.push_str(&format!("- **Merge Strategy**: `{merge_strategy}`\n"));
    if let Some(conventions) = conventions_path {
        md.push_str(&format!("- **Conventions Doc**: `{conventions}`\n"));
    }

    md.push_str("\n## Bound Devices\n\n");
    for target in targets {
        let branch = target.git_branch.as_deref().unwrap_or("-");
        let primary_marker = if target.is_primary { " (primary)" } else { "" };
        md.push_str(&format!(
            "- `{}` ({}){} -> `{}` [branch: `{}`, strategy: `{}`]\n",
            target.node_id.0,
            target.platform_tag,
            primary_marker,
            target.canonical_path,
            branch,
            strategy_label(target.workspace_strategy)
        ));
    }

    if !verify_commands.is_empty() {
        md.push_str("\n## Suggested Verify Commands\n\n");
        for cmd in verify_commands {
            md.push_str(&format!("- `{cmd}`\n"));
        }
    }

    if !primary.top_level_entries.is_empty() {
        md.push_str("\n## Top-Level Layout\n\n");
        for entry in &primary.top_level_entries {
            md.push_str(&format!("- `{entry}`\n"));
        }
    }

    if !primary.recent_commits.is_empty() {
        md.push_str("\n## Recent Commits\n\n");
        for commit in primary.recent_commits.iter().take(10) {
            md.push_str(&format!("- `{}` {}\n", commit.oid, commit.summary));
        }
    }

    if !primary.doc_excerpts.is_empty() {
        md.push_str("\n## Key Documentation Excerpts\n\n");
        for doc in primary.doc_excerpts.iter().take(4) {
            md.push_str(&format!("### {}\n\n", doc.path));
            let snippet = doc.excerpt.trim();
            let preview: String = snippet.chars().take(600).collect();
            md.push_str(&preview);
            if doc.truncated || snippet.chars().count() > 600 {
                md.push_str("\n...(truncated)");
            }
            md.push_str("\n\n");
        }
    }

    redactor.redact_str(&md)
}
