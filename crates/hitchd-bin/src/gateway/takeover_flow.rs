//! Cross-device candidate inspection, git-remote project merging, and atomic idempotent
//! takeover execution for resident bots.

use super::{
    GatewayState, RpcResult,
    lody::lody_bot_error,
    now_ms,
    rpc::{error, internal, invalid},
};
use hitchd_mesh::oplog::MeshOplogStore;
use hitchd_orchestrator::{
    OrchestratorError,
    bot_host::BotMindProvider,
    bot_mind::{BotMindError, MindReadTarget},
};
use hitchd_protocol::{
    AutonomyMode, BindingId, BotId, BotMindAccessMode, BotUpsertParams, MountId, MountRole,
    MountUpsertParams, NodeId, Project, ProjectId, ProjectUpsertParams, TakeoverBindParams,
    TakeoverCandidateTarget, TakeoverExecutionReceipt, TakeoverId, TakeoverListParams,
    TakeoverPlanDraft, WorkspaceInspectionSummary, WorkspaceStrategyKind,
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

const CONVENTIONS_CANDIDATES: &[&str] = &[
    "AGENTS.md",
    "CLAUDE.md",
    "ARCHITECTURE.md",
    "README.md",
];
const REPO_OVERVIEW_TOPIC: &str = "repo-overview";

impl GatewayState {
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
        let (merge_strategy, merged_remote) =
            if distinct_remotes.len() == 1 && missing_remote_count == 0 {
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

    /// Atomically and idempotently executes a human-approved [`TakeoverPlanDraft`]:
    /// 1. Validates inputs and rejects any residual secrets before mutating disk or SQLite;
    /// 2. Acquires the shared [`BotHostManager`] write lock to append non-duplicate `MEMORY.md`
    ///    facts and persist `memory/repo-overview.md` with Git commits;
    /// 3. Creates or reuses `Project`, `ProjectMount`s, `BotDeviceBinding`s, and
    ///    `ProjectTakeover(role="owner")`, expands `bot.visible_nodes`, and appends all mutations
    ///    to `mesh_oplog` for mesh-wide replication.
    pub async fn execute_takeover_plan(
        &self,
        plan: &TakeoverPlanDraft,
    ) -> RpcResult<TakeoverExecutionReceipt> {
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
        let overview_draft = plan.repo_overview_md.trim().to_owned();
        let executed_at_ms = now_ms();

        // Phase 2: Write MEMORY.md incremental facts & memory/repo-overview.md under BotHostManager lock.
        let bot_id = plan.bot_id.clone();
        let bots = self.bots.clone();
        let tool_mind = self.tool_mind.clone();
        let (memory_facts_added, repo_overview_written) = tokio::task::spawn_blocking(move || {
            let mut added_facts = Vec::new();
            let mut overview_written = false;
            bots.edit_mind_checked(&bot_id, access_mode, executed_at_ms, |_bot| {
                let existing_memory = tool_mind
                    .read_mind_target(&bot_id, MindReadTarget::Memory, usize::MAX)
                    .map_err(OrchestratorError::BotMind)?;
                let existing_fact_set = extract_memory_fact_set(&existing_memory);

                for fact in &clean_facts {
                    if !existing_fact_set.contains(fact) {
                        tool_mind
                            .remember(&bot_id, fact, false)
                            .map_err(OrchestratorError::BotMind)?;
                        added_facts.push(fact.clone());
                    }
                }

                if !overview_draft.is_empty() {
                    let existing_overview = tool_mind.read_topic(&bot_id, REPO_OVERVIEW_TOPIC)?;
                    if existing_overview.as_deref() != Some(overview_draft.as_str()) {
                        tool_mind
                            .write_topic_with_access(
                                &bot_id,
                                REPO_OVERVIEW_TOPIC,
                                &overview_draft,
                                access_mode,
                            )
                            .map_err(OrchestratorError::BotMind)?;
                        overview_written = true;
                    }
                }

                BotMindProvider::read_mind(tool_mind.as_ref(), &bot_id)
            })?;
            Ok::<_, OrchestratorError>((added_facts, overview_written))
        })
        .await
        .map_err(internal)?
        .map_err(map_takeover_mind_error)?;

        let mind_updated = !memory_facts_added.is_empty() || repo_overview_written;

        // Phase 3: Idempotently upsert Project, ProjectMounts, BotDeviceBindings, ProjectTakeover,
        // expand bot.visible_nodes, and record all changes to mesh_oplog.
        let project_id = plan
            .existing_project_id
            .clone()
            .unwrap_or_else(|| plan.suggested_project_id.clone());

        let mut broadcast_ops = Vec::new();
        let mut any_state_changed = mind_updated;

        // 3a. Project create/reuse (scoped store so no SQLite connection crosses .await)
        let existing_project = self
            .hub
            .storage
            .get_project(&project_id)
            .map_err(internal)?;
        let desired_project = match existing_project {
            Some(ref prev) => {
                let mut merged_cmds = prev.verify_commands.clone();
                for cmd in &plan.verify_commands {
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
                verify_commands: plan.verify_commands.clone(),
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
        if project_changed {
            let mut store = MeshOplogStore::open(
                &self.data_dir(),
                &self.hub.storage,
                self.mesh.identity.node_id().clone(),
                self.redactor.clone(),
            )
            .map_err(internal)?;
            let op = store
                .record_local_op(
                    "project",
                    &desired_project.project_id.0,
                    "upsert",
                    json!({
                        "name": desired_project.name,
                        "conventions_path": desired_project.conventions_path,
                        "max_auto_cycles": desired_project.max_auto_cycles,
                        "verify_commands": desired_project.verify_commands,
                    }),
                )
                .map_err(internal)?;
            broadcast_ops.push(op);
            any_state_changed = true;
        }
        let saved_project = self
            .hub
            .storage
            .get_project(&project_id)
            .map_err(internal)?
            .ok_or_else(|| error(500, "Failed to load persisted project"))?;

        // 3b. Resolve mount IDs and authoritatively upsert remote mounts on their owning peer nodes.
        // Each node owns its own `project_mounts` under the mesh oplog mount fence, so remote
        // mounts must be created via authenticated RPC on `target.node_id` rather than forged in
        // this node's oplog.
        let existing_mounts = self
            .hub
            .storage
            .list_mounts(Some(&project_id))
            .map_err(internal)?;
        let existing_bindings = self
            .hub
            .storage
            .list_bot_device_bindings(&plan.bot_id)
            .map_err(internal)?;

        let mut resolved_targets = Vec::with_capacity(plan.targets.len());

        for target in &plan.targets {
            let prev_mount = existing_mounts.iter().find(|m| {
                m.node_id == target.node_id && m.local_path == target.canonical_path
            });
            let mount_id = prev_mount.map(|m| m.mount_id.clone()).unwrap_or_else(|| {
                deterministic_mount_id(&project_id, &target.node_id, &target.canonical_path)
            });
            let mount_verify_cmds = if !target.suggested_verify_commands.is_empty() {
                target.suggested_verify_commands.clone()
            } else {
                plan.verify_commands.clone()
            };
            let mount_changed = prev_mount.is_none_or(|prev| {
                prev.role != target.mount_role
                    || prev.strategy_kind != target.workspace_strategy
                    || prev.verify_commands != mount_verify_cmds
            });

            if mount_changed && self.remote(&target.node_id) {
                let project_params = ProjectUpsertParams {
                    project_id: saved_project.project_id.clone(),
                    name: saved_project.name.clone(),
                    conventions_path: saved_project.conventions_path.clone(),
                    max_auto_cycles: saved_project.max_auto_cycles,
                    verify_commands: saved_project.verify_commands.clone(),
                };
                let mount_params = MountUpsertParams {
                    mount_id: mount_id.clone(),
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
                    verify_commands: mount_verify_cmds.clone(),
                };
                let remote_mount = self
                    .remote_ensure_takeover_mount(&target.node_id, &project_params, &mount_params)
                    .await?;
                self.hub
                    .storage
                    .upsert_mount(&remote_mount)
                    .map_err(internal)?;
                any_state_changed = true;
            }

            resolved_targets.push((target, prev_mount, mount_id, mount_verify_cmds, mount_changed));
        }

        // 3c. Record local mounts, all BotDeviceBindings, ProjectTakeover, and Bot updates in mesh_oplog.
        let mut store = MeshOplogStore::open(
            &self.data_dir(),
            &self.hub.storage,
            self.mesh.identity.node_id().clone(),
            self.redactor.clone(),
        )
        .map_err(internal)?;

        let mut saved_mounts = Vec::with_capacity(plan.targets.len());
        let mut saved_bindings = Vec::with_capacity(plan.targets.len());

        for (target, prev_mount, mount_id, mount_verify_cmds, mount_changed) in resolved_targets {
            if mount_changed && !self.remote(&target.node_id) {
                let op = store
                    .record_local_op(
                        "mount",
                        &mount_id.0,
                        "upsert",
                        json!({
                            "project_id": project_id,
                            "node_id": target.node_id,
                            "role": target.mount_role,
                            "local_path": target.canonical_path,
                            "strategy_kind": target.workspace_strategy,
                            "worktree_include": prev_mount.map(|m| m.worktree_include.clone()).unwrap_or_default(),
                            "setup_commands": prev_mount.map(|m| m.setup_commands.clone()).unwrap_or_default(),
                            "verify_commands": mount_verify_cmds,
                        }),
                    )
                    .map_err(internal)?;
                broadcast_ops.push(op);
                any_state_changed = true;
            }
            let mount = self
                .hub
                .storage
                .get_mount(&mount_id)
                .map_err(internal)?
                .ok_or_else(|| error(500, "Failed to load persisted mount"))?;

            let prev_binding = existing_bindings.iter().find(|b| b.mount_id == mount_id);
            let binding_id = prev_binding
                .map(|b| b.binding_id.clone())
                .unwrap_or_else(|| deterministic_binding_id(&plan.bot_id, &mount_id));
            let role_label = if target.role_label.trim().is_empty() {
                "dev".to_owned()
            } else {
                target.role_label.trim().to_owned()
            };
            let binding_changed = prev_binding.is_none_or(|prev| {
                prev.project_id.as_ref() != Some(&project_id)
                    || prev.node_id != target.node_id
                    || prev.local_path != target.canonical_path
                    || prev.platform_tag != target.platform_tag
                    || prev.role_label != role_label
                    || prev.preferred_adapter != target.preferred_adapter
                    || prev.workspace_strategy != target.workspace_strategy
                    || prev.is_primary != target.is_primary
            });
            if binding_changed {
                let op = store
                    .record_local_op(
                        "bot_binding",
                        &binding_id.0,
                        "upsert",
                        json!({
                            "bot_id": plan.bot_id,
                            "project_id": project_id,
                            "mount_id": mount_id,
                            "node_id": target.node_id,
                            "local_path": target.canonical_path,
                            "platform_tag": target.platform_tag,
                            "role_label": role_label,
                            "preferred_adapter": target.preferred_adapter,
                            "workspace_strategy": target.workspace_strategy,
                            "is_primary": target.is_primary,
                        }),
                    )
                    .map_err(internal)?;
                broadcast_ops.push(op);
                any_state_changed = true;
            }
            let binding = self
                .hub
                .storage
                .get_bot_device_binding(&binding_id)
                .map_err(internal)?
                .ok_or_else(|| error(500, "Failed to load persisted bot device binding"))?;

            saved_mounts.push(mount);
            saved_bindings.push(binding);
        }

        // 3c. ProjectTakeover(role="owner") (idempotent reuse if already active with matching fields)
        let existing_owner = self
            .takeovers
            .list(TakeoverListParams {
                project_id: Some(project_id.clone()),
                bot_id: Some(plan.bot_id.clone()),
            })
            .map_err(lody_bot_error)?
            .into_iter()
            .find(|t| t.active && t.role == "owner");

        let saved_takeover = match existing_owner {
            Some(existing)
                if existing.autonomy_mode == plan.autonomy_mode
                    && existing.allowed_profiles == plan.allowed_profiles =>
            {
                existing
            }
            existing => {
                let takeover_id = existing
                    .map(|t| t.takeover_id)
                    .unwrap_or_else(|| deterministic_takeover_id(&project_id, &plan.bot_id));
                let (takeover, deactivated) = self
                    .takeovers
                    .bind_with_deactivated(
                        TakeoverBindParams {
                            takeover_id: Some(takeover_id),
                            project_id: project_id.clone(),
                            bot_id: plan.bot_id.clone(),
                            role: "owner".to_owned(),
                            autonomy_mode: plan.autonomy_mode,
                            allowed_profiles: plan.allowed_profiles.clone(),
                        },
                        executed_at_ms,
                    )
                    .map_err(lody_bot_error)?;
                for old in deactivated {
                    self.bots.invalidate_mind_sessions(&old.bot_id);
                    let op = store
                        .record_local_op("takeover", &old.takeover_id.0, "delete", json!({}))
                        .map_err(internal)?;
                    broadcast_ops.push(op);
                    if let Some(updated) = self
                        .hub
                        .storage
                        .get_project_takeover(&old.takeover_id)
                        .map_err(internal)?
                    {
                        self.takeovers.publish_update(updated);
                    }
                }
                let op = store
                    .record_local_op("takeover", &takeover.takeover_id.0, "upsert", json!(takeover))
                    .map_err(internal)?;
                broadcast_ops.push(op);
                any_state_changed = true;
                let saved = self
                    .hub
                    .storage
                    .get_project_takeover(&takeover.takeover_id)
                    .map_err(internal)?
                    .unwrap_or(takeover);
                self.takeovers.publish_update(saved.clone());
                saved
            }
        };

        // 3d. Explicitly expand bot.visible_nodes with taken-over nodes (human-approved only).
        let current_bot = self
            .hub
            .storage
            .get_bot(&plan.bot_id)
            .map_err(internal)?
            .ok_or_else(|| error(404, "Unknown bot"))?;
        let mut next_visible_nodes = current_bot.visible_nodes.clone();
        if !next_visible_nodes.contains(&current_bot.host_node_id) {
            next_visible_nodes.push(current_bot.host_node_id.clone());
        }
        for target in &plan.targets {
            if !next_visible_nodes.contains(&target.node_id) {
                next_visible_nodes.push(target.node_id.clone());
            }
        }
        let visible_nodes_changed = next_visible_nodes != current_bot.visible_nodes;
        if visible_nodes_changed {
            let updated_bot = self
                .bots
                .upsert_bot(
                    BotUpsertParams {
                        bot_id: current_bot.bot_id.clone(),
                        name: current_bot.name.clone(),
                        host_node_id: current_bot.host_node_id.clone(),
                        visible_nodes: next_visible_nodes.clone(),
                        default_profile: current_bot.default_profile.clone(),
                        home_thread_id: current_bot.home_thread_id.clone(),
                    },
                    executed_at_ms,
                )
                .map_err(lody_bot_error)?;
            let op = store
                .record_local_op("bot", &updated_bot.bot_id.0, "upsert", json!(updated_bot))
                .map_err(internal)?;
            broadcast_ops.push(op);
            any_state_changed = true;
        } else if mind_updated {
            // Replicate updated soul/memory SHA-256 fingerprints on the bot record.
            let op = store
                .record_local_op("bot", &current_bot.bot_id.0, "upsert", json!(current_bot))
                .map_err(internal)?;
            broadcast_ops.push(op);
        }

        if any_state_changed {
            self.bots.invalidate_mind_sessions(&plan.bot_id);
            if let Some(saved_bot) = self.hub.storage.get_bot(&plan.bot_id).map_err(internal)? {
                self.bots.publish_update(saved_bot);
            }
        }

        if !broadcast_ops.is_empty() {
            self.mesh.broadcast_oplog_ops(broadcast_ops);
        }

        Ok(TakeoverExecutionReceipt {
            project: saved_project,
            mounts: saved_mounts,
            bindings: saved_bindings,
            takeover: saved_takeover,
            visible_nodes: next_visible_nodes,
            memory_facts_added,
            repo_overview_written,
            mind_updated,
            executed_at_ms,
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
            error(-32602, "Candidate workspace path must be an existing directory")
        }
        WorkspaceError::Io(io_err) if io_err.kind() == ErrorKind::PermissionDenied => {
            error(403, "Permission denied reading candidate workspace path")
        }
        other => internal(other),
    }
}

fn map_takeover_mind_error(err: OrchestratorError) -> hitchd_protocol::JsonRpcError {
    match err {
        OrchestratorError::BotMind(BotMindError::SecretDetected) => {
            error(400, "secret_detected: residual secret blocked in takeover mind draft")
        }
        OrchestratorError::BotMind(BotMindError::ForgottenFactBlocked { reason, .. }) => error(
            409,
            &format!("forgotten_fact_blocked: takeover fact blocked by tombstone ({reason})"),
        ),
        other => lody_bot_error(other),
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

fn extract_memory_fact_set(memory_md: &str) -> HashSet<String> {
    let mut facts = HashSet::new();
    for line in memory_md.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("- [")
            && let Some((_, body)) = rest.split_once("] ")
        {
            facts.insert(body.trim().to_owned());
        }
    }
    facts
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

fn deterministic_mount_id(project_id: &ProjectId, node_id: &NodeId, canonical_path: &str) -> MountId {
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
