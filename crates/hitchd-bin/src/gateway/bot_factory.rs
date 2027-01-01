//! Owner-approved drafts create a local BotHome. Remote paths are bindings, never
//! local filesystem inputs. Mesh projections and the resolution share one writer.
use super::{
    GatewayState, RpcResult, now_ms,
    rpc::{encode, error, internal, invalid},
    runtime::nonblank,
};
use hitchd_mesh::{
    hlc::HlcClock,
    oplog::{MeshOpRecord, MeshOplogStore},
};
use hitchd_orchestrator::{bot_host::validate_bot_id, bot_mind::BotMindSnapshot};
use hitchd_protocol::*;
use hitchd_storage::{Storage, StorageError, proposals::create_bot_home};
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
        if let Some(slug) = &draft.slug {
            if !(1..=64).contains(&slug.len())
                || !slug.as_bytes()[0].is_ascii_alphanumeric()
                || !slug.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_')
                })
            {
                return Err("invalid_slug");
            }
            if self
                .hub
                .storage
                .bot_details(None)
                .map_err(|_| "bot_lookup_failed")?
                .iter()
                .any(|b| {
                    b.record.host_node_id == draft.host_node_id && b.slug.as_ref() == Some(slug)
                })
            {
                return Err("slug_in_use");
            }
        }
        if let Some(nodes) = &mut draft.visible_nodes {
            self.check_bot_visibility(nodes)?;
        }
        draft.default_model = draft.default_model.as_deref().and_then(nonblank);
        draft.default_effort = draft.default_effort.as_deref().and_then(nonblank);
        let payload = json!(draft);
        if self.redactor.redact_json(&payload) != payload
            || [
                Some(&draft.name),
                draft.description.as_ref(),
                draft.default_model.as_ref(),
                draft.default_effort.as_ref(),
            ]
            .into_iter()
            .flatten()
            .any(|s| self.tool_mind.reject_secrets(s).is_err())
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
            if let Some(mount) = mounts.iter().find(|m| {
                m.node_id == binding.node_id
                    && m.local_path == binding.local_path
                    && binding.mount_id.as_ref().is_none_or(|id| id == &m.mount_id)
            }) {
                if binding
                    .workspace_strategy
                    .is_some_and(|s| s != mount.strategy_kind)
                {
                    return Err("mount_strategy_conflict");
                }
                binding.workspace_strategy = Some(mount.strategy_kind);
                binding.mount_id = Some(mount.mount_id.clone());
            } else if binding.mount_id.is_some() {
                return Err("mount_changed");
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
        self.check_quota(draft.default_adapter.as_ref().unwrap())
            .map_err(|_| "bot_quota_exhausted")?;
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
        let thread = ThreadId(format!("home_{}_{}", hex::encode(&host.0), Uuid::now_v7()));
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
        if let Some(nodes) = &draft.visible_nodes {
            visible.clone_from(nodes);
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
            "UPDATE bots SET primary_project_id=?1,slug=?2,description=?3,default_adapter=?4,default_model=?5,default_effort=?6 WHERE bot_id=?7",
            params![project.0,draft.slug,draft.description.as_deref().unwrap_or_default(),
                serde_json::to_string(&draft.default_adapter)?,draft.default_model,draft.default_effort,bot.0],
        )?;
        let root = std::path::Path::new(&self.registry.config().worktree_root).join(&thread.0);
        tx.execute(
            "UPDATE threads SET workspace_path=? WHERE thread_id=?",
            params![root.to_str().ok_or(StorageError::ThreadNotFound)?, thread.0],
        )?;
        for (index, binding) in draft.bindings.iter().enumerate() {
            let strategy = binding.workspace_strategy.unwrap();
            let existing = tx
                .query_row(
                    "SELECT mount_id, strategy_kind FROM project_mounts
                 WHERE project_id=?1 AND node_id=?2 AND local_path=?3 AND deleted=0
                 AND (?4 IS NULL OR mount_id=?4) ORDER BY mount_id LIMIT 1",
                    params![
                        project.0,
                        binding.node_id.0,
                        binding.local_path,
                        binding.mount_id.as_ref().map(|id| &id.0)
                    ],
                    |row| Ok((MountId(row.get(0)?), row.get::<_, String>(1)?)),
                )
                .optional()?;
            let mount = if let Some((id, kind)) = existing {
                if json!(strategy) != kind {
                    return Err(rusqlite::Error::InvalidQuery.into());
                }
                id
            } else {
                if binding.mount_id.is_some() {
                    return Err(rusqlite::Error::InvalidQuery.into());
                }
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
            if index == 0
                && binding.node_id == *host
                && strategy != WorkspaceStrategyKind::ReadOnly
                && (binding.mount_id.is_some()
                    || std::path::Path::new(&self.registry.config().worktree_root).join(&bot.0)
                        == std::path::Path::new(&binding.local_path))
            {
                tx.execute(
                    "UPDATE threads SET workspace_path=?,mount_id=? WHERE thread_id=?",
                    params![binding.local_path, mount.0, thread.0],
                )?;
            }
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

impl GatewayState {
    fn check_bot_visibility(&self, nodes: &mut Vec<NodeId>) -> Result<(), &'static str> {
        let host = self.mesh.identity.node_id();
        if !nodes.contains(host) {
            nodes.push(host.clone());
        }
        let mut seen = HashSet::new();
        for node in nodes {
            if !seen.insert(node.clone())
                || (node != host
                    && self
                        .mesh
                        .peers
                        .get_peer(node)
                        .map_err(|_| "peer_lookup_failed")?
                        .is_none())
            {
                return Err("invalid_visible_node");
            }
        }
        Ok(())
    }

    pub(super) fn prepare_bot_draft(&self, p: BotCreateParams) -> RpcResult<BotCreationDraft> {
        if let Some(target) = &p.target_node_id {
            self.local(target)?;
        }
        let host = self.mesh.identity.node_id();
        let bot = BotId(format!("bot_{}", Uuid::now_v7()));
        let slug = p.slug.unwrap_or_else(|| {
            let mut slug = p
                .name
                .split(|c: char| !c.is_ascii_alphanumeric())
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("-")
                .to_ascii_lowercase();
            slug.truncate(64);
            if slug.ends_with('-') {
                slug.pop();
            }
            if slug.is_empty() { bot.0.clone() } else { slug }
        });
        let adapter = p
            .adapter
            .or_else(|| {
                self.registry
                    .enabled_adapters()
                    .into_iter()
                    .next()
                    .map(|s| s.adapter)
            })
            .ok_or_else(|| error(-32602, "No enabled adapter on host"))?;
        let mut project = p.project_id;
        let binding = if let Some(id) = p.mount_id {
            let mount = self
                .hub
                .storage
                .get_mount(&id)
                .map_err(internal)?
                .ok_or_else(invalid)?;
            if mount.node_id != *host
                || project.as_ref().is_some_and(|id| id != &mount.project_id)
                || !std::path::Path::new(&mount.local_path).is_dir()
            {
                return Err(error(-32602, "Invalid host mount"));
            }
            project = Some(mount.project_id);
            BotDraftBindingSpec {
                mount_id: Some(id),
                node_id: host.clone(),
                local_path: mount.local_path,
                workspace_strategy: Some(mount.strategy_kind),
            }
        } else {
            let dir = std::path::Path::new(&self.registry.config().worktree_root).join(&bot.0);
            BotDraftBindingSpec {
                mount_id: None,
                node_id: host.clone(),
                local_path: dir.to_str().ok_or_else(invalid)?.into(),
                workspace_strategy: Some(WorkspaceStrategyKind::InPlaceExclusive),
            }
        };
        Ok(BotCreationDraft {
            soul_md: p.soul.unwrap_or_else(|| format!("# {}", p.name)),
            name: p.name,
            slug: Some(slug),
            description: p.description,
            default_model: p.model,
            default_effort: p.effort,
            visible_nodes: p.visible_nodes,
            default_adapter: Some(adapter),
            default_profile: ProfileId("default".into()),
            project_id: project,
            project_name: None,
            suggested_bot_id: Some(bot.clone()),
            host_node_id: host.clone(),
            memory_seed: vec![],
            bindings: vec![binding],
        })
    }

    pub(super) fn owner_create(&self, p: BotCreateParams) -> RpcResult<Value> {
        let offer = p.offer.unwrap_or(false);
        let mut draft = self.prepare_bot_draft(p)?;
        let bot = draft.suggested_bot_id.clone().unwrap();
        let validate = |draft: &mut BotCreationDraft| {
            self.validate_draft(draft)
                .map_err(|code| error(-32602, code))
        };
        if offer {
            validate(&mut draft)?;
            return self
                .propose(InboxItem::BotDraftConfirm {
                    proposal_id: ProposalId(Uuid::now_v7().to_string()),
                    proposer_bot_id: None,
                    thread_id: ThreadId(String::new()),
                    draft: Box::new(draft),
                    created_at_ms: now_ms(),
                })
                .map_err(|code| error(-32602, code));
        }
        let _writes = self.bots.lock_writes().map_err(internal)?;
        validate(&mut draft)?;
        let mut ops = vec![];
        self.tool_mind
            .bootstrap_bot(&bot, &draft.soul_md, "", |mind| {
                Ok(self.hub.storage.transaction(|tx| {
                    self.create_draft_bot(tx, &draft, mind, now_ms(), &mut ops)
                })?)
            })
            .map_err(|_| error(-32603, "Bot bootstrap failed"))?;
        self.mesh.broadcast_oplog_ops(ops);
        let saved = self.local_bot(&bot)?;
        self.bots.publish_update(saved.record.clone());
        for takeover in self
            .hub
            .storage
            .list_project_takeovers(None, Some(&bot))
            .map_err(internal)?
        {
            self.takeovers.publish_update(takeover);
        }
        encode(saved)
    }

    pub(super) fn owner_update(&self, p: BotUpdateParams) -> RpcResult<Value> {
        let _writes = self.bots.lock_writes().map_err(internal)?;
        let mut bot = self.local_bot(&BotId(p.bot))?;
        if let Some(name) = p.name {
            bot.record.name = name;
        }
        if bot.record.name.trim().is_empty() || bot.record.name.chars().any(char::is_control) {
            return Err(invalid());
        }
        if let Some(mut nodes) = p.visible_nodes {
            self.check_bot_visibility(&mut nodes)
                .map_err(|msg| error(-32602, msg))?;
            bot.record.visible_nodes = nodes;
        }
        if let Some(description) = p.description {
            bot.description = description;
        }
        if bot.default_adapter.is_none()
            && let Some(home) = &bot.record.home_thread_id
        {
            bot.default_adapter = Some(self.thread(home)?.adapter);
        }
        let change_adapter = p.adapter.is_some();
        if let Some(adapter) = p.adapter {
            self.registry
                .ensure_enabled(&adapter)
                .map_err(super::runtime::disabled)?;
            bot.default_adapter = Some(adapter);
        }
        if let Some(model) = p.model {
            bot.default_model = nonblank(&model);
        }
        if let Some(effort) = p.effort {
            bot.default_effort = nonblank(&effort);
        }
        for value in [
            Some(&bot.record.name),
            Some(&bot.description),
            bot.default_model.as_ref(),
            bot.default_effort.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            self.tool_mind
                .reject_secrets(value)
                .map_err(|_| error(-32602, "SecretDetected"))?;
        }
        let payload = json!(bot);
        if self.redactor.redact_json(&payload) != payload {
            return Err(error(-32602, "SecretDetected"));
        }
        let id = &bot.record.bot_id;
        let mut clock = HlcClock::new(bot.record.host_node_id.clone(), 300_000);
        let op = self
            .hub
            .storage
            .transaction(|tx| {
                Storage::save_bot_defaults(tx, &bot, change_adapter)?;
                MeshOplogStore::record_local_op_in(
                    tx,
                    &mut clock,
                    &self.redactor,
                    "bot",
                    &id.0,
                    "upsert",
                    json!(bot.record),
                )
                .map_err(|err| std::io::Error::other(err).into())
            })
            .map_err(internal)?;
        self.mesh.broadcast_oplog_ops(vec![op]);
        if let Some(thread) = &bot.record.home_thread_id {
            self.release_idle_endpoint(thread);
        }
        let saved = self.local_bot(id)?;
        self.bots.publish_update(saved.record.clone());
        encode(saved)
    }
}
