use crate::{OrchestratorError, Result};
use hitchd_protocol::*;
use hitchd_storage::Storage;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedCandidate {
    pub node_id: NodeId,
    pub adapter: AdapterKind,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub fallback_used: bool,
    pub skipped: Vec<String>,
}

pub struct WorkerProfileRegistry {
    storage: Arc<Storage>,
    catalog: Vec<WorkerCatalogEntry>,
}

impl WorkerProfileRegistry {
    pub fn new(storage: Arc<Storage>) -> Self {
        Self {
            storage,
            catalog: vec![],
        }
    }
    /// Use a fresh, scope-filtered worker_catalog snapshot for each resolution.
    pub fn with_catalog(mut self, catalog: Vec<WorkerCatalogEntry>) -> Self {
        self.catalog = catalog;
        self
    }
    pub fn list(&self) -> Result<Vec<WorkerProfile>> {
        Ok(self.storage.list_worker_profiles()?)
    }
    pub fn get(&self, id: &ProfileId) -> Result<Option<WorkerProfile>> {
        Ok(self.storage.get_worker_profile(id)?)
    }
    pub fn upsert(&self, profile: WorkerProfile) -> Result<()> {
        if profile.profile_id.0.trim().is_empty()
            || profile.name.trim().is_empty()
            || profile
                .max_turn_budget_usd
                .is_some_and(|value| !value.is_finite() || value <= 0.0)
        {
            return Err(OrchestratorError::Invalid(
                "invalid profile id, name or turn budget",
            ));
        }
        Ok(self.storage.upsert_worker_profile(&profile)?)
    }
    pub fn delete(&self, id: &ProfileId) -> Result<bool> {
        Ok(self.storage.delete_worker_profile(id)?)
    }

    pub fn resolve_execution_candidates(
        &self,
        profile: &WorkerProfile,
        preferred_node: Option<&NodeId>,
    ) -> Result<Vec<ResolvedCandidate>> {
        let primary = ProfileFallbackStep {
            adapter: profile.primary_adapter.clone(),
            node_id: preferred_node.or(profile.default_node_id.as_ref()).cloned(),
            model: profile.default_model.clone(),
            effort: profile.default_effort.clone(),
        };
        self.resolve(&primary, &profile.fallback_chain)
    }

    pub(crate) fn resolve(
        &self,
        primary: &ProfileFallbackStep,
        fallbacks: &[ProfileFallbackStep],
    ) -> Result<Vec<ResolvedCandidate>> {
        let mut candidates: Vec<ResolvedCandidate> = vec![];
        let mut skipped = vec![];
        for (i, step) in std::iter::once(primary).chain(fallbacks).enumerate() {
            let node = step.node_id.as_ref().or(primary.node_id.as_ref());
            let mut matching = self
                .catalog
                .iter()
                .filter(|entry| {
                    entry.adapter == step.adapter && node.is_none_or(|n| *n == entry.node_id)
                })
                .peekable();
            if matching.peek().is_none() {
                skipped.push(format!("{:?} disabled or outside catalog", step.adapter));
            }
            for entry in matching {
                if !entry.available || entry.quota_state != QuotaHealthState::Healthy {
                    skipped.push(format!(
                        "{} {:?} unavailable ({:?})",
                        entry.node_id.0, entry.adapter, entry.quota_state
                    ));
                    continue;
                }
                let model = step.model.clone().or_else(|| entry.default_model.clone());
                let effort = step.effort.clone().or_else(|| entry.default_effort.clone());
                if !candidates.iter().any(|c| {
                    c.node_id == entry.node_id
                        && c.adapter == entry.adapter
                        && c.model == model
                        && c.effort == effort
                }) {
                    candidates.push(ResolvedCandidate {
                        node_id: entry.node_id.clone(),
                        adapter: entry.adapter.clone(),
                        model,
                        effort,
                        fallback_used: i != 0,
                        skipped: skipped.clone(),
                    });
                }
                break;
            }
        }
        if candidates.is_empty() {
            return Err(OrchestratorError::Unavailable(skipped.join("; ")));
        }
        Ok(candidates)
    }
}
