//! Owner-approved drafts create a local BotHome. Remote paths are bindings, never
//! local filesystem inputs. Mesh projections and the resolution share one writer.
use super::GatewayState;
use hitchd_mesh::{
    hlc::HlcClock,
    oplog::{MeshOpRecord, MeshOplogStore},
};
use hitchd_orchestrator::{bot_host::validate_bot_id, bot_mind::BotMindSnapshot};
use hitchd_protocol::*;
use hitchd_storage::{StorageError, proposals::create_bot_home};
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use std::collections::HashSet;
use uuid::Uuid;

impl GatewayState {
    pub(super) fn validate_draft(&self, draft: &mut BotCreationDraft) -> Result<(), &'static str> {
        let invalid = |s: &str| s.trim().is_empty() || s.chars().any(char::is_control);
        if invalid(&draft.name)
            || invalid(&draft.default_profile.0)
            || draft.soul_md.trim().is_empty()
            || draft.bindings.is_empty()
            || draft.project_name.as_deref().is_some_and(invalid)
            || (draft.project_id.is_some() && draft.project_name.is_some())
            || draft.host_node_id != *self.mesh.identity.node_id()
        {
            return Err("invalid_arguments");
        }
        let payload = json!(draft);
        if self.redactor.redact_json(&payload) != payload
            || self.tool_mind.reject_secrets(&draft.soul_md).is_err()
            || self
                .tool_mind
                .reject_secrets(&draft.memory_seed.join("\n"))
                .is_err()
        {
            return Err("SecretDetected");
        }
        let storage = &self.hub.storage;
        if let Some(id) = &draft.suggested_bot_id {
            validate_bot_id(id).map_err(|_| "invalid_bot_id")?;
            if storage
                .get_bot_including_deleted(id)
                .map_err(|_| "bot_lookup_failed")?
                .is_some()
            {
                return Err("bot_id_in_use");
            }
        }
        let mounts = if let Some(id) = &draft.project_id {
            if invalid(&id.0)
                || storage
                    .get_project(id)
                    .map_err(|_| "project_lookup_failed")?
                    .is_none()
            {
                return Err("unknown_project");
            }
            if storage
                .list_project_takeovers(Some(id), None)
                .map_err(|_| "project_lookup_failed")?
                .iter()
                .any(|t| t.active && t.role == "owner")
            {
                return Err("project_already_owned");
            }
            storage
                .list_mounts(Some(id))
                .map_err(|_| "mount_lookup_failed")?
        } else {
            Vec::new()
        };
        let mut seen = HashSet::new();
        for binding in &mut draft.bindings {
            if invalid(&binding.node_id.0)
                || invalid(&binding.local_path)
                || !seen.insert((&binding.node_id, &binding.local_path))
            {
                return Err("invalid_arguments");
            }
            if self.remote(&binding.node_id)
                && self
                    .mesh
                    .peers
                    .get_peer(&binding.node_id)
                    .map_err(|_| "peer_lookup_failed")?
                    .is_none()
            {
                return Err("unknown_node");
            }
            if let Some(mount) = mounts
                .iter()
                .find(|m| m.node_id == binding.node_id && m.local_path == binding.local_path)
            {
                if binding
                    .workspace_strategy
                    .is_some_and(|s| s != mount.strategy_kind)
                {
                    return Err("mount_strategy_conflict");
                }
                binding.workspace_strategy = Some(mount.strategy_kind);
            }
            // Pin the preview so a later mount cannot silently change the approved strategy.
            binding
                .workspace_strategy
                .get_or_insert(WorkspaceStrategyKind::GitWorktree);
        }
        if draft.default_adapter.is_none() {
            draft.default_adapter = Some(
                storage
                    .get_worker_profile(&draft.default_profile)
                    .map_err(|_| "profile_lookup_failed")?
                    .map_or(AdapterKind::BuiltinPi, |p| p.primary_adapter),
            );
        }
        self.registry
            .ensure_enabled(draft.default_adapter.as_ref().unwrap())
            .map_err(|_| "adapter_disabled")?;
        Ok(())
    }

    pub(super) fn create_draft_bot(
        &self,
        tx: &Transaction<'_>,
        draft: &BotCreationDraft,
        mind: &BotMindSnapshot,
        now: i64,
        ops: &mut Vec<MeshOpRecord>,
    ) -> hitchd_storage::Result<ProposalOutcome> {
        let bot = &mind.bot_id;
        let host = &draft.host_node_id;
        let thread = ThreadId(format!("thread_{}", Uuid::now_v7()));
        let mut clock = HlcClock::new(host.clone(), 300_000);
        let mut upsert = |kind: &str, id: &str, payload: Value| -> hitchd_storage::Result<()> {
            let op = MeshOplogStore::record_local_op_in(
                tx,
                &mut clock,
                &self.redactor,
                kind,
                id,
                "upsert",
                payload,
            )
            .map_err(std::io::Error::other)?;
            ops.push(op);
            Ok(())
        };

        if tx
            .prepare("SELECT 1 FROM bots WHERE bot_id=?")?
            .exists([&bot.0])?
        {
            return Err(rusqlite::Error::InvalidQuery.into());
        }
        let project = if let Some(id) = &draft.project_id {
            if !tx
                .prepare("SELECT 1 FROM projects WHERE project_id=? AND deleted=0")?
                .exists([&id.0])?
            {
                return Err(StorageError::ProjectNotFound);
            }
            // Replacing a project's owner requires a separate takeover decision.
            if tx
                .prepare(
                    "SELECT 1 FROM project_takeovers
                WHERE project_id=? AND role='owner' AND active=1",
                )?
                .exists([&id.0])?
            {
                return Err(rusqlite::Error::InvalidQuery.into());
            }
            id.clone()
        } else {
            let id = ProjectId(format!("project_{}", Uuid::now_v7()));
            upsert(
                "project",
                &id.0,
                json!({
                    "name":draft.project_name.as_ref().unwrap_or(&draft.name),"max_auto_cycles":3,"verify_commands":[]
                }),
            )?;
            id
        };
        let mut visible = vec![host.clone()];
        for binding in &draft.bindings {
            if !visible.contains(&binding.node_id) {
                visible.push(binding.node_id.clone());
            }
        }
        create_bot_home(
            tx,
            bot,
            &thread,
            host,
            &project,
            draft.default_adapter.as_ref().unwrap(),
            now,
        )?;
        upsert(
            "bot",
            &bot.0,
            json!({
                "name":draft.name, "host_node_id":host, "visible_nodes":visible,
                "default_profile":draft.default_profile, "home_thread_id":thread,
                "soul_sha256":mind.soul_sha256, "memory_sha256":mind.memory_sha256, "last_active_at_ms":now
            }),
        )?;
        tx.execute(
            "UPDATE bots SET primary_project_id=? WHERE bot_id=?",
            [&project.0, &bot.0],
        )?;
        for (index, binding) in draft.bindings.iter().enumerate() {
            let strategy = binding.workspace_strategy.unwrap();
            let existing = tx
                .query_row(
                    "SELECT mount_id, strategy_kind FROM project_mounts
                 WHERE project_id=?1 AND node_id=?2 AND local_path=?3 AND deleted=0
                 ORDER BY mount_id LIMIT 1",
                    params![project.0, binding.node_id.0, binding.local_path],
                    |row| Ok((MountId(row.get(0)?), row.get::<_, String>(1)?)),
                )
                .optional()?;
            let mount = if let Some((id, kind)) = existing {
                if json!(strategy) != kind {
                    return Err(rusqlite::Error::InvalidQuery.into());
                }
                id
            } else {
                let id = MountId(format!("mount_{}", Uuid::now_v7()));
                let role = if strategy == WorkspaceStrategyKind::ReadOnly {
                    MountRole::ReadonlySpec
                } else {
                    MountRole::PrimaryDev
                };
                upsert(
                    "mount",
                    &id.0,
                    json!({
                        "project_id":project,"node_id":binding.node_id,"local_path":binding.local_path,
                        "role":role,"strategy_kind":strategy
                    }),
                )?;
                id
            };
            upsert(
                "bot_binding",
                &format!("bind_{}", Uuid::now_v7()),
                json!({
                    "bot_id":bot,"project_id":project,"mount_id":mount,"node_id":binding.node_id,
                    "local_path":binding.local_path, "workspace_strategy":strategy,"is_primary":index==0
                }),
            )?;
        }
        upsert(
            "takeover",
            &format!("takeover_{}", Uuid::now_v7()),
            json!({
                "project_id":project,"bot_id":bot,"role":"owner","autonomy_mode":AutonomyMode::Supervised,
                "allowed_profiles":[draft.default_profile],"active":true
            }),
        )?;
        Ok(ProposalOutcome {
            bot_id: Some(bot.clone()),
            project_id: Some(project),
            home_thread_id: Some(thread),
            option: None,
        })
    }
}
