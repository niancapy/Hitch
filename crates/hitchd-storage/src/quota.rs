use crate::{Result, Storage, StorageError, adapter_slot};
use hitchd_protocol::{
    AdapterKind, DailyApiCostEntry, MAX_SAFE_INTEGER, NodeId, QuotaCooldownRecord,
};
use rusqlite::{Connection, TransactionBehavior, params};

/// Accept both the original adapter argument and pre-resolved ledger slot names.
pub trait ApiCostSlot {
    fn slot_name(&self) -> Result<String>;
}

impl ApiCostSlot for AdapterKind {
    fn slot_name(&self) -> Result<String> {
        adapter_slot(self)
    }
}

impl ApiCostSlot for str {
    fn slot_name(&self) -> Result<String> {
        Ok(self.to_owned())
    }
}

impl ApiCostSlot for String {
    fn slot_name(&self) -> Result<String> {
        Ok(self.clone())
    }
}

pub fn usd_to_micros(usd: f64) -> Result<i64> {
    let micros = (usd * 1_000_000.0).round();
    if !micros.is_finite() || usd < 0.0 || micros >= i64::MAX as f64 {
        return Err(StorageError::InvalidCost);
    }
    Ok(micros as i64)
}

pub fn micros_to_usd(micros: i64) -> f64 {
    micros as f64 / 1_000_000.0
}

fn daily_total(db: &Connection, utc_date: &str) -> Result<i64> {
    Ok(db.query_row(
        "SELECT coalesce(sum(cost_micros), 0) FROM daily_api_cost_ledger WHERE utc_date = ?1",
        [utc_date],
        |row| row.get(0),
    )?)
}

fn prune_expired(db: &Connection, now_ms: i64) -> Result<usize> {
    Ok(db.execute(
        "DELETE FROM quota_cooldowns WHERE reset_at_ms <= ?1",
        [now_ms],
    )?)
}

impl Storage {
    /// Add one usage increment and read the UTC day's total in the same transaction.
    pub fn record_api_cost(
        &self,
        utc_date: &str,
        adapter_slot: &(impl ApiCostSlot + ?Sized),
        provider_name: &str,
        input_tokens: u64,
        output_tokens: u64,
        est_cost_usd: f64,
    ) -> Result<f64> {
        self.record_api_cost_micros(
            utc_date,
            adapter_slot,
            provider_name,
            input_tokens,
            output_tokens,
            est_cost_usd,
        )
        .map(micros_to_usd)
    }

    pub fn record_api_cost_micros(
        &self,
        utc_date: &str,
        adapter_slot: &(impl ApiCostSlot + ?Sized),
        provider_name: &str,
        input_tokens: u64,
        output_tokens: u64,
        est_cost_usd: f64,
    ) -> Result<i64> {
        let cost_micros = usd_to_micros(est_cost_usd)?;
        let slot = adapter_slot.slot_name()?;
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (input, output): (u64, u64) = tx.query_row(
            "INSERT INTO daily_api_cost_ledger
             (utc_date, adapter_slot, provider_name, input_tokens, output_tokens, cost_micros)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (utc_date, adapter_slot, provider_name) DO UPDATE SET
                input_tokens = input_tokens + excluded.input_tokens,
                output_tokens = output_tokens + excluded.output_tokens,
                cost_micros = cost_micros + excluded.cost_micros
             RETURNING input_tokens, output_tokens",
            params![
                utc_date,
                slot,
                provider_name,
                input_tokens,
                output_tokens,
                cost_micros
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if input > MAX_SAFE_INTEGER || output > MAX_SAFE_INTEGER {
            return Err(StorageError::InvalidTokenCount);
        }
        let total = daily_total(&tx, utc_date)?;
        tx.commit()?;
        Ok(total)
    }

    pub fn get_daily_api_cost_usd(&self, utc_date: &str) -> Result<f64> {
        self.get_daily_api_cost_micros(utc_date).map(micros_to_usd)
    }

    pub fn get_daily_api_cost_micros(&self, utc_date: &str) -> Result<i64> {
        daily_total(&*self.db()?, utc_date)
    }

    pub fn list_daily_api_costs(&self, utc_date: &str) -> Result<Vec<DailyApiCostEntry>> {
        Ok(self.daily_api_costs(utc_date)?.1)
    }

    pub fn daily_api_costs(&self, utc_date: &str) -> Result<(i64, Vec<DailyApiCostEntry>)> {
        let db = self.db()?;
        let total = daily_total(&db, utc_date)?;
        let entries = db.prepare(
                "SELECT adapter_slot, provider_name, input_tokens, output_tokens, cost_micros
                 FROM daily_api_cost_ledger WHERE utc_date = ?1 ORDER BY adapter_slot, provider_name",
            )?
            .query_map([utc_date], |row| {
                Ok(DailyApiCostEntry {
                    adapter_slot: row.get(0)?,
                    provider_name: row.get(1)?,
                    input_tokens: row.get(2)?,
                    output_tokens: row.get(3)?,
                    est_cost_usd: micros_to_usd(row.get(4)?),
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok((total, entries))
    }

    /// Keys match the UI's adapterKey, including custom_acp:<slot_id>.
    pub fn upsert_quota_cooldown(
        &self,
        record: &QuotaCooldownRecord,
        updated_at_ms: i64,
    ) -> Result<()> {
        let key = match &record.adapter {
            AdapterKind::CustomAcp { slot_id } => format!("custom_acp:{slot_id}"),
            adapter => adapter_slot(adapter)?,
        };
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        prune_expired(&tx, updated_at_ms)?;
        tx.execute(
            "INSERT INTO quota_cooldowns (node_id, adapter_key, adapter_json, reset_at_ms, reason, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (node_id, adapter_key) DO UPDATE SET
                adapter_json = excluded.adapter_json, reset_at_ms = excluded.reset_at_ms,
                reason = excluded.reason, updated_at_ms = excluded.updated_at_ms",
            params![
                record.node_id.0,
                key,
                serde_json::to_string(&record.adapter)?,
                record.reset_at_ms,
                self.redactor.redact_str(&record.reason),
                updated_at_ms,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_active_quota_cooldowns(
        &self,
        node_id: &NodeId,
        now_ms: i64,
    ) -> Result<Vec<QuotaCooldownRecord>> {
        self.db()?
            .prepare(
                "SELECT adapter_json, reset_at_ms, reason FROM quota_cooldowns
                 WHERE node_id = ?1 AND reset_at_ms > ?2 ORDER BY adapter_key",
            )?
            .query_and_then(params![node_id.0, now_ms], |row| {
                Ok(QuotaCooldownRecord {
                    node_id: node_id.clone(),
                    adapter: serde_json::from_str(&row.get::<_, String>(0)?)?,
                    reset_at_ms: row.get(1)?,
                    reason: row.get(2)?,
                })
            })?
            .collect()
    }

    pub fn clear_quota_cooldown(&self, node_id: &NodeId, adapter_key: &str) -> Result<bool> {
        Ok(self.db()?.execute(
            "DELETE FROM quota_cooldowns WHERE node_id = ?1 AND adapter_key = ?2",
            params![node_id.0, adapter_key],
        )? != 0)
    }

    pub fn prune_expired_quota_cooldowns(&self, now_ms: i64) -> Result<usize> {
        let db = self.db()?;
        prune_expired(&db, now_ms)
    }
}
