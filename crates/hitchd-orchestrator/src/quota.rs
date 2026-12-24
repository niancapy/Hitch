use crate::{OrchestratorError, Result};
use hitchd_protocol::*;
use hitchd_storage::{ApiCostSlot, Storage, micros_to_usd, usd_to_micros};
use std::sync::Arc;

fn slot(adapter: &AdapterKind) -> Result<String> {
    match adapter {
        AdapterKind::CustomAcp { slot_id } => Ok(format!("custom_acp:{slot_id}")),
        _ => Ok(adapter.slot_name()?),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DailyBudgetCheckResult {
    pub spent_usd: f64,
    pub budget_reached: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TurnBudget {
    cap: Option<i64>,
    spent: i64,
}

impl TurnBudget {
    pub fn new(limit: Option<f64>) -> Result<Self> {
        let cap = limit.map(usd_to_micros).transpose()?;
        if cap == Some(0) {
            return Err(OrchestratorError::Invalid(
                "turn budget below one microdollar",
            ));
        }
        Ok(Self { cap, spent: 0 })
    }

    pub fn charge(&mut self, cost: f64) -> Result<()> {
        self.charge_micros(usd_to_micros(cost)?)
    }

    pub fn spent_micros(&self) -> i64 {
        self.spent
    }

    pub(crate) fn remaining_usd(&self) -> Option<f64> {
        self.cap.map(|cap| micros_to_usd(cap - self.spent))
    }

    pub(crate) fn charge_micros(&mut self, micros: i64) -> Result<()> {
        if micros < 0 {
            return Err(OrchestratorError::Invalid("negative turn cost"));
        }
        self.spent = self
            .spent
            .checked_add(micros)
            .ok_or(OrchestratorError::Invalid("turn cost overflow"))?;
        if let Some(cap) = self.cap.filter(|cap| self.spent >= *cap) {
            return Err(OrchestratorError::TurnBudgetReached {
                spent_micros: self.spent,
                cap_micros: cap,
            });
        }
        Ok(())
    }
}

pub struct DailyBudgetGuard(Arc<Storage>);

impl DailyBudgetGuard {
    pub fn new(storage: Arc<Storage>) -> Self {
        Self(storage)
    }

    /// Storage returns the new total from the same transaction as the increment.
    #[allow(clippy::too_many_arguments)]
    pub fn record_api_usage(
        &self,
        utc_date: &str,
        adapter: &AdapterKind,
        provider_name: &str,
        input_tokens: u64,
        output_tokens: u64,
        est_cost_usd: f64,
        daily_cap_usd: f64,
    ) -> Result<DailyBudgetCheckResult> {
        let cap = usd_to_micros(daily_cap_usd)?;
        let spent = self.0.record_api_cost_micros(
            utc_date,
            &slot(adapter)?,
            provider_name,
            input_tokens,
            output_tokens,
            est_cost_usd,
        )?;
        Ok(DailyBudgetCheckResult {
            spent_usd: micros_to_usd(spent),
            budget_reached: daily_cap_usd > 0.0 && spent >= cap,
        })
    }
}

pub struct QuotaCircuitBreaker(Arc<Storage>);

impl QuotaCircuitBreaker {
    pub fn new(storage: Arc<Storage>) -> Self {
        Self(storage)
    }
    pub fn record_quota_exhausted(
        &self,
        node: &NodeId,
        adapter: &AdapterKind,
        reset_at_ms: i64,
        reason: impl Into<String>,
        now_ms: i64,
    ) -> Result<QuotaCooldownRecord> {
        let record = QuotaCooldownRecord {
            node_id: node.clone(),
            adapter: adapter.clone(),
            reason: reason.into(),
            reset_at_ms: if reset_at_ms <= now_ms {
                now_ms.saturating_add(60_000)
            } else {
                reset_at_ms
            },
        };
        self.0.upsert_quota_cooldown(&record, now_ms)?;
        Ok(record)
    }
    pub fn clear_cooldown(&self, node: &NodeId, adapter: &AdapterKind) -> Result<bool> {
        Ok(self.0.clear_quota_cooldown(node, &slot(adapter)?)?)
    }
    pub fn evaluate_quota_health(
        &self,
        node: &NodeId,
        adapter: &AdapterKind,
        daily_cap_usd: f64,
        utc_date: &str,
        now_ms: i64,
    ) -> Result<QuotaHealthState> {
        let cap = usd_to_micros(daily_cap_usd)?;
        self.0.prune_expired_quota_cooldowns(now_ms)?;
        if let Some(c) = self
            .0
            .list_active_quota_cooldowns(node, now_ms)?
            .into_iter()
            .find(|c| c.adapter == *adapter)
        {
            return Ok(QuotaHealthState::Cooldown {
                reset_at_ms: c.reset_at_ms,
                reason: c.reason,
            });
        }
        if daily_cap_usd > 0.0 && matches!(adapter, AdapterKind::BuiltinPi | AdapterKind::SystemPi)
        {
            let spent = self.0.get_daily_api_cost_micros(utc_date)?;
            if spent >= cap {
                return Ok(QuotaHealthState::DailyBudgetReached {
                    cap_usd: daily_cap_usd,
                    spent_usd: micros_to_usd(spent),
                });
            }
        }
        Ok(QuotaHealthState::Healthy)
    }
    pub fn node_quota_summary(
        &self,
        node: &NodeId,
        daily_cap_usd: f64,
        utc_date: &str,
        now_ms: i64,
    ) -> Result<NodeQuotaSummary> {
        let cap = usd_to_micros(daily_cap_usd)?;
        self.0.prune_expired_quota_cooldowns(now_ms)?;
        let (spent, entries) = self.0.daily_api_costs(utc_date)?;
        Ok(NodeQuotaSummary {
            node_id: node.clone(),
            cooldowns: self.0.list_active_quota_cooldowns(node, now_ms)?,
            budget: DailyBudgetStatus {
                node_id: node.clone(),
                utc_date: utc_date.into(),
                daily_cap_usd,
                today_spent_usd: micros_to_usd(spent),
                budget_reached: daily_cap_usd > 0.0 && spent >= cap,
                entries,
            },
        })
    }
}
