use crate::{Result, Storage, StorageError};
use hitchd_protocol::{NodeId, ProfileId, WorkerProfile};
use rusqlite::{Row, params};

const WORKER_PROFILES: &str =
    "SELECT profile_id, name, description, primary_adapter_json, default_node_id, default_model,
    default_effort, system_prompt_prefix, fallback_chain_json, max_turn_budget_usd,
    updated_at_ms
    FROM worker_profiles WHERE deleted = 0";

fn profile_row(row: &Row<'_>) -> Result<WorkerProfile> {
    Ok(WorkerProfile {
        profile_id: ProfileId(row.get(0)?),
        name: row.get(1)?,
        description: row.get(2)?,
        primary_adapter: serde_json::from_str(&row.get::<_, String>(3)?)?,
        default_node_id: row.get::<_, Option<String>>(4)?.map(NodeId),
        default_model: row.get(5)?,
        default_effort: row.get(6)?,
        system_prompt_prefix: row.get(7)?,
        fallback_chain: serde_json::from_str(&row.get::<_, String>(8)?)?,
        max_turn_budget_usd: row.get(9)?,
        updated_at_ms: row.get(10)?,
    })
}

impl Storage {
    pub fn upsert_worker_profile(&self, profile: &WorkerProfile) -> Result<()> {
        if profile
            .max_turn_budget_usd
            .is_some_and(|cost| !cost.is_finite() || cost < 0.0)
        {
            return Err(StorageError::InvalidCost);
        }
        self.db()?.execute(
            "INSERT INTO worker_profiles
             (profile_id, name, description, primary_adapter_json, default_node_id, default_model,
              default_effort, system_prompt_prefix, fallback_chain_json, max_turn_budget_usd,
              updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT (profile_id) DO UPDATE SET
                name = excluded.name, description = excluded.description,
                primary_adapter_json = excluded.primary_adapter_json,
                default_node_id = excluded.default_node_id, default_model = excluded.default_model,
                default_effort = excluded.default_effort,
                system_prompt_prefix = excluded.system_prompt_prefix,
                fallback_chain_json = excluded.fallback_chain_json,
                max_turn_budget_usd = excluded.max_turn_budget_usd,
                updated_at_ms = excluded.updated_at_ms,
                deleted = 0",
            params![
                profile.profile_id.0,
                profile.name,
                profile.description,
                serde_json::to_string(&profile.primary_adapter)?,
                profile.default_node_id.as_ref().map(|id| &id.0),
                profile.default_model,
                profile.default_effort,
                profile
                    .system_prompt_prefix
                    .as_deref()
                    .map(|text| self.redactor.redact_str(text)),
                serde_json::to_string(&profile.fallback_chain)?,
                profile.max_turn_budget_usd,
                profile.updated_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn get_worker_profile(&self, id: &ProfileId) -> Result<Option<WorkerProfile>> {
        self.db()?
            .prepare(&format!("{WORKER_PROFILES} AND profile_id = ?1"))?
            .query_and_then([&id.0], profile_row)?
            .next()
            .transpose()
    }

    pub fn list_worker_profiles(&self) -> Result<Vec<WorkerProfile>> {
        self.db()?
            .prepare(&format!(
                "{WORKER_PROFILES} ORDER BY updated_at_ms DESC, profile_id"
            ))?
            .query_and_then([], profile_row)?
            .collect()
    }

    pub fn delete_worker_profile(&self, id: &ProfileId) -> Result<bool> {
        Ok(self.db()?.execute(
            "UPDATE worker_profiles SET deleted = 1 WHERE profile_id = ?1 AND deleted = 0",
            [&id.0],
        )? != 0)
    }
}
