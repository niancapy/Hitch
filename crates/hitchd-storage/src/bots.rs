use crate::{Result, Storage, StorageError, threads::label};
use hitchd_protocol::{
    AdapterKind, BindingId, BotDetails, BotDeviceBinding, BotId, BotRecord, MountId, NodeId,
    ProfileId, ProjectId, ProjectTakeover, TakeoverId, ThreadId, WorkspaceStrategyKind,
};
use rusqlite::{Row, TransactionBehavior, params};
use serde_json::Value;

const BOTS: &str = "SELECT bot_id, name, host_node_id, visible_nodes, default_profile,
    soul_sha256, memory_sha256, home_thread_id, sleep_status, last_active_at_ms,
    last_hlc_key, deleted, slug, description, default_adapter, default_model, default_effort
    FROM bots WHERE deleted = 0";

const TAKEOVERS: &str = "SELECT takeover_id, project_id, bot_id, role, autonomy_mode,
    allowed_profiles, active, last_hlc_key
    FROM project_takeovers";

const BINDINGS: &str = "SELECT binding_id, bot_id, project_id, mount_id, node_id, local_path,
    platform_tag, role_label, preferred_adapter, workspace_strategy, is_primary,
    last_hlc_key, deleted
    FROM bot_device_bindings WHERE deleted = 0";

fn bot_row(row: &Row<'_>) -> Result<BotRecord> {
    Ok(BotRecord {
        bot_id: BotId(row.get(0)?),
        name: row.get(1)?,
        host_node_id: NodeId(row.get(2)?),
        visible_nodes: serde_json::from_str(&row.get::<_, String>(3)?)?,
        default_profile: ProfileId(row.get(4)?),
        soul_sha256: row.get(5)?,
        memory_sha256: row.get(6)?,
        home_thread_id: row.get::<_, Option<String>>(7)?.map(ThreadId),
        sleep_status: serde_json::from_value(Value::String(row.get(8)?))?,
        last_active_at_ms: row.get(9)?,
        last_hlc_key: row.get(10)?,
        deleted: row.get::<_, i64>(11)? != 0,
    })
}

fn takeover_row(row: &Row<'_>) -> Result<ProjectTakeover> {
    Ok(ProjectTakeover {
        takeover_id: TakeoverId(row.get(0)?),
        project_id: ProjectId(row.get(1)?),
        bot_id: BotId(row.get(2)?),
        role: row.get(3)?,
        autonomy_mode: serde_json::from_value(Value::String(row.get(4)?))?,
        allowed_profiles: serde_json::from_str(&row.get::<_, String>(5)?)?,
        active: row.get::<_, i64>(6)? != 0,
        last_hlc_key: row.get(7)?,
    })
}

fn binding_row(row: &Row<'_>) -> Result<BotDeviceBinding> {
    let preferred_adapter = row
        .get::<_, Option<String>>(8)?
        .map(|raw| serde_json::from_str::<AdapterKind>(&raw))
        .transpose()?;
    let workspace_strategy: WorkspaceStrategyKind =
        serde_json::from_value(Value::String(row.get(9)?))?;
    Ok(BotDeviceBinding {
        binding_id: BindingId(row.get(0)?),
        bot_id: BotId(row.get(1)?),
        project_id: row.get::<_, Option<String>>(2)?.map(ProjectId),
        mount_id: MountId(row.get(3)?),
        node_id: NodeId(row.get(4)?),
        local_path: row.get(5)?,
        platform_tag: row.get(6)?,
        role_label: row.get(7)?,
        preferred_adapter,
        workspace_strategy,
        is_primary: row.get::<_, i64>(10)? != 0,
        last_hlc_key: row.get(11)?,
        deleted: row.get::<_, i64>(12)? != 0,
    })
}

impl Storage {
    pub fn upsert_bot(&self, bot: &BotRecord) -> Result<()> {
        self.db()?.execute(
            "INSERT INTO bots
             (bot_id, name, host_node_id, visible_nodes, default_profile, soul_sha256,
              memory_sha256, home_thread_id, sleep_status, last_active_at_ms, last_hlc_key, deleted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 0)
             ON CONFLICT (bot_id) DO UPDATE SET
                name = excluded.name,
                host_node_id = excluded.host_node_id,
                visible_nodes = excluded.visible_nodes,
                default_profile = excluded.default_profile,
                soul_sha256 = excluded.soul_sha256,
                memory_sha256 = excluded.memory_sha256,
                home_thread_id = excluded.home_thread_id,
                sleep_status = excluded.sleep_status,
                last_active_at_ms = excluded.last_active_at_ms,
                last_hlc_key = CASE WHEN excluded.last_hlc_key != '' THEN excluded.last_hlc_key ELSE bots.last_hlc_key END,
                deleted = 0",
            params![
                bot.bot_id.0,
                self.redactor.redact_str(&bot.name),
                bot.host_node_id.0,
                serde_json::to_string(&bot.visible_nodes)?,
                bot.default_profile.0,
                bot.soul_sha256,
                bot.memory_sha256,
                bot.home_thread_id.as_ref().map(|id| &id.0),
                label(bot.sleep_status)?,
                bot.last_active_at_ms,
                bot.last_hlc_key,
            ],
        )?;
        Ok(())
    }

    pub fn get_bot(&self, id: &BotId) -> Result<Option<BotRecord>> {
        self.db()?
            .prepare(&format!("{BOTS} AND bot_id = ?1"))?
            .query_and_then([&id.0], bot_row)?
            .next()
            .transpose()
    }

    pub fn get_bot_including_deleted(&self, id: &BotId) -> Result<Option<BotRecord>> {
        self.db()?
            .prepare(
                "SELECT bot_id, name, host_node_id, visible_nodes, default_profile,
                        soul_sha256, memory_sha256, home_thread_id, sleep_status,
                        last_active_at_ms, last_hlc_key, deleted
                 FROM bots WHERE bot_id = ?1",
            )?
            .query_and_then([&id.0], bot_row)?
            .next()
            .transpose()
    }

    pub fn list_bots(&self) -> Result<Vec<BotRecord>> {
        self.db()?
            .prepare(&format!("{BOTS} ORDER BY name ASC, bot_id ASC"))?
            .query_and_then([], bot_row)?
            .collect()
    }

    pub fn bot_thread_host(&self, thread: &ThreadId) -> Result<Option<NodeId>> {
        use rusqlite::OptionalExtension;
        Ok(self
            .db()?
            .query_row(
                "SELECT host_node_id FROM bots WHERE home_thread_id=? AND deleted=0",
                [&thread.0],
                |r| Ok(NodeId(r.get(0)?)),
            )
            .optional()?)
    }

    pub fn bot_details(&self, id: Option<&BotId>) -> Result<Vec<BotDetails>> {
        self.db()?
            .prepare(&format!(
                "{BOTS} AND (?1 IS NULL OR bot_id=?1) ORDER BY name, bot_id"
            ))?
            .query_and_then([id.map(|id| &id.0)], |row| {
                Ok(BotDetails {
                    record: bot_row(row)?,
                    slug: row.get(12)?,
                    description: row.get(13)?,
                    default_adapter: row
                        .get::<_, Option<String>>(14)?
                        .map(crate::parse_adapter_slot)
                        .transpose()?,
                    default_model: row.get(15)?,
                    default_effort: row.get(16)?,
                })
            })?
            .collect()
    }

    pub fn save_bot_defaults(
        tx: &rusqlite::Transaction<'_>,
        bot: &BotDetails,
        change_adapter: bool,
    ) -> Result<()> {
        let record = &bot.record;
        let adapter = bot
            .default_adapter
            .as_ref()
            .map(crate::adapter_slot)
            .transpose()?;
        if tx.execute("UPDATE bots SET slug=?1,description=?2,default_adapter=?3,default_model=?4,default_effort=?5
            WHERE bot_id=?6 AND host_node_id=?7 AND deleted=0", params![
            bot.slug, bot.description, adapter, bot.default_model, bot.default_effort, record.bot_id.0, record.host_node_id.0
        ])? != 1 {
            return Err(StorageError::BotNotFound);
        }
        if change_adapter && let (Some(thread), Some(slot)) = (&record.home_thread_id, adapter) {
            let changed = tx.execute(
                "UPDATE threads SET adapter_slot=?1 WHERE thread_id=?2 AND bot_id=?3
                 AND thread_kind='bot_home' AND origin_node_id=?4",
                params![slot, thread.0, record.bot_id.0, record.host_node_id.0],
            )?;
            if changed != 1 {
                return Err(StorageError::ThreadNotFound);
            }
        }
        Ok(())
    }

    pub fn delete_bot(&self, id: &BotId) -> Result<bool> {
        Ok(self.db()?.execute(
            "UPDATE bots SET deleted = 1 WHERE bot_id = ?1 AND deleted = 0",
            [&id.0],
        )? != 0)
    }

    /// Atomically soft-deletes `id` and deactivates all active project takeovers owned by that bot
    /// inside a single `TransactionBehavior::Immediate` SQLite transaction.
    pub fn delete_bot_and_deactivate_takeovers(
        &self,
        id: &BotId,
        last_hlc_key: &str,
    ) -> Result<(bool, Vec<ProjectTakeover>)> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let deleted = tx.execute(
            "UPDATE bots
             SET deleted = 1,
                 last_hlc_key = CASE WHEN ?2 != '' THEN ?2 ELSE last_hlc_key END
             WHERE bot_id = ?1 AND deleted = 0",
            params![id.0, last_hlc_key],
        )? != 0;
        let deactivated = if deleted {
            let mut stmt = tx.prepare(
                "UPDATE project_takeovers
                 SET active = 0,
                     last_hlc_key = CASE WHEN ?2 != '' THEN ?2 ELSE last_hlc_key END
                 WHERE bot_id = ?1 AND active = 1
                 RETURNING takeover_id, project_id, bot_id, role, autonomy_mode,
                           allowed_profiles, active, last_hlc_key",
            )?;
            let rows: Result<Vec<ProjectTakeover>> = stmt
                .query_and_then(params![id.0, last_hlc_key], takeover_row)?
                .collect();
            rows?
        } else {
            Vec::new()
        };
        tx.commit()?;
        Ok((deleted, deactivated))
    }

    /// Atomically verifies both project and bot are active, deactivates any competing active
    /// takeovers for the same `(project_id, role)`, and upserts `takeover` inside a single
    /// `TransactionBehavior::Immediate` SQLite transaction.
    pub fn bind_takeover_atomic(
        &self,
        takeover: &ProjectTakeover,
    ) -> Result<Vec<ProjectTakeover>> {
        let redacted_role = self.redactor.redact_str(&takeover.role);
        let autonomy_label = label(takeover.autonomy_mode)?;
        let allowed_profiles_json = serde_json::to_string(&takeover.allowed_profiles)?;
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let project_exists: bool = tx
            .prepare_cached("SELECT 1 FROM projects WHERE project_id = ?1 AND deleted = 0")?
            .exists([&takeover.project_id.0])?;
        if !project_exists {
            return Err(StorageError::ProjectNotFound);
        }
        let bot_exists: bool = tx
            .prepare_cached("SELECT 1 FROM bots WHERE bot_id = ?1 AND deleted = 0")?
            .exists([&takeover.bot_id.0])?;
        if !bot_exists {
            return Err(StorageError::BotNotFound);
        }

        let deactivated = {
            let mut stmt = tx.prepare(
                "UPDATE project_takeovers
                 SET active = 0
                 WHERE project_id = ?1 AND role = ?2 AND active = 1 AND takeover_id != ?3
                 RETURNING takeover_id, project_id, bot_id, role, autonomy_mode,
                           allowed_profiles, active, last_hlc_key",
            )?;
            let rows: Result<Vec<ProjectTakeover>> = stmt
                .query_and_then(
                    params![
                        takeover.project_id.0,
                        redacted_role,
                        takeover.takeover_id.0,
                    ],
                    takeover_row,
                )?
                .collect();
            rows?
        };

        tx.execute(
            "INSERT INTO project_takeovers
             (takeover_id, project_id, bot_id, role, autonomy_mode, allowed_profiles,
              active, last_hlc_key)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT (takeover_id) DO UPDATE SET
                project_id = excluded.project_id,
                bot_id = excluded.bot_id,
                role = excluded.role,
                autonomy_mode = excluded.autonomy_mode,
                allowed_profiles = excluded.allowed_profiles,
                active = excluded.active,
                last_hlc_key = CASE WHEN excluded.last_hlc_key != '' THEN excluded.last_hlc_key ELSE project_takeovers.last_hlc_key END",
            params![
                takeover.takeover_id.0,
                takeover.project_id.0,
                takeover.bot_id.0,
                redacted_role,
                autonomy_label,
                allowed_profiles_json,
                i64::from(takeover.active),
                takeover.last_hlc_key,
            ],
        )?;
        tx.commit()?;
        Ok(deactivated)
    }

    pub fn upsert_project_takeover(&self, takeover: &ProjectTakeover) -> Result<()> {
        self.db()?.execute(
            "INSERT INTO project_takeovers
             (takeover_id, project_id, bot_id, role, autonomy_mode, allowed_profiles,
              active, last_hlc_key)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT (takeover_id) DO UPDATE SET
                project_id = excluded.project_id,
                bot_id = excluded.bot_id,
                role = excluded.role,
                autonomy_mode = excluded.autonomy_mode,
                allowed_profiles = excluded.allowed_profiles,
                active = excluded.active,
                last_hlc_key = CASE WHEN excluded.last_hlc_key != '' THEN excluded.last_hlc_key ELSE project_takeovers.last_hlc_key END",
            params![
                takeover.takeover_id.0,
                takeover.project_id.0,
                takeover.bot_id.0,
                self.redactor.redact_str(&takeover.role),
                label(takeover.autonomy_mode)?,
                serde_json::to_string(&takeover.allowed_profiles)?,
                i64::from(takeover.active),
                takeover.last_hlc_key,
            ],
        )?;
        Ok(())
    }

    pub fn get_project_takeover(&self, id: &TakeoverId) -> Result<Option<ProjectTakeover>> {
        self.db()?
            .prepare(&format!("{TAKEOVERS} WHERE takeover_id = ?1"))?
            .query_and_then([&id.0], takeover_row)?
            .next()
            .transpose()
    }

    pub fn list_project_takeovers(
        &self,
        project_id: Option<&ProjectId>,
        bot_id: Option<&BotId>,
    ) -> Result<Vec<ProjectTakeover>> {
        let mut values: Vec<&str> = Vec::new();
        let mut clauses: Vec<String> = Vec::new();
        if let Some(pid) = project_id {
            values.push(&pid.0);
            clauses.push(format!("project_id = ?{}", values.len()));
        }
        if let Some(bid) = bot_id {
            values.push(&bid.0);
            clauses.push(format!("bot_id = ?{}", values.len()));
        }
        let where_clause = if clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", clauses.join(" AND "))
        };
        self.db()?
            .prepare(&format!("{TAKEOVERS}{where_clause} ORDER BY takeover_id ASC"))?
            .query_and_then(rusqlite::params_from_iter(values.iter()), takeover_row)?
            .collect()
    }

    pub fn deactivate_project_takeover(
        &self,
        takeover_id: &str,
        last_hlc_key: &str,
    ) -> Result<bool> {
        Ok(self.db()?.execute(
            "UPDATE project_takeovers
             SET active = 0,
                 last_hlc_key = CASE WHEN ?2 != '' THEN ?2 ELSE last_hlc_key END
             WHERE takeover_id = ?1 AND active = 1",
            params![takeover_id, last_hlc_key],
        )? != 0)
    }

    pub fn upsert_bot_device_binding(&self, binding: &BotDeviceBinding) -> Result<()> {
        let preferred_adapter = binding
            .preferred_adapter
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let strategy = label(binding.workspace_strategy)?;
        self.db()?.execute(
            "INSERT INTO bot_device_bindings
             (binding_id, bot_id, project_id, mount_id, node_id, local_path,
              platform_tag, role_label, preferred_adapter, workspace_strategy,
              is_primary, last_hlc_key, deleted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0)
             ON CONFLICT (binding_id) DO UPDATE SET
                bot_id = excluded.bot_id,
                project_id = excluded.project_id,
                mount_id = excluded.mount_id,
                node_id = excluded.node_id,
                local_path = excluded.local_path,
                platform_tag = excluded.platform_tag,
                role_label = excluded.role_label,
                preferred_adapter = excluded.preferred_adapter,
                workspace_strategy = excluded.workspace_strategy,
                is_primary = excluded.is_primary,
                last_hlc_key = CASE WHEN excluded.last_hlc_key != '' THEN excluded.last_hlc_key ELSE bot_device_bindings.last_hlc_key END,
                deleted = 0",
            params![
                binding.binding_id.0,
                binding.bot_id.0,
                binding.project_id.as_ref().map(|id| &id.0),
                binding.mount_id.0,
                binding.node_id.0,
                binding.local_path,
                self.redactor.redact_str(&binding.platform_tag),
                self.redactor.redact_str(&binding.role_label),
                preferred_adapter,
                strategy,
                i64::from(binding.is_primary),
                binding.last_hlc_key,
            ],
        )?;
        Ok(())
    }

    pub fn get_bot_device_binding(
        &self,
        binding_id: &BindingId,
    ) -> Result<Option<BotDeviceBinding>> {
        self.db()?
            .prepare(&format!("{BINDINGS} AND binding_id = ?1"))?
            .query_and_then([&binding_id.0], binding_row)?
            .next()
            .transpose()
    }

    pub fn list_bot_device_bindings(&self, bot_id: &BotId) -> Result<Vec<BotDeviceBinding>> {
        self.db()?
            .prepare(&format!(
                "{BINDINGS} AND bot_id = ?1 ORDER BY is_primary DESC, binding_id ASC"
            ))?
            .query_and_then([&bot_id.0], binding_row)?
            .collect()
    }

    pub fn delete_bot_device_binding(&self, binding_id: &BindingId) -> Result<bool> {
        Ok(self.db()?.execute(
            "UPDATE bot_device_bindings SET deleted = 1 WHERE binding_id = ?1 AND deleted = 0",
            [&binding_id.0],
        )? != 0)
    }
}
