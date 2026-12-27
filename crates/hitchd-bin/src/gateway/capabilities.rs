//! Rich model metadata accompanies the existing SQLite ID list. The sidecar is
//! disposable: only use a snapshot matching the committed row.
use super::{GatewayState, RpcResult, lody::canonical_adapter_slot, now_ms, rpc::internal};
use hitchd_acp::{build_cached_capability, model_catalog::ModelCatalog};
use hitchd_protocol::*;
use std::{collections::BTreeMap, fs, io, sync::Arc};

pub(super) type Catalogs = BTreeMap<String, AgentCapability>;

impl GatewayState {
    /// Queue startup discovery for the serving gateway, including before serve is polled.
    pub fn warm_capabilities(self: &Arc<Self>) {
        if !self.registry.enabled_adapters().is_empty() {
            self.capability_warmup.notify_one();
        }
    }

    pub(super) async fn run_capability_warmups(&self) {
        loop {
            self.capability_warmup.notified().await;
            match self
                .lody_capabilities_refresh(AgentCapabilitiesRefreshParams::default())
                .await
            {
                Ok(result) => {
                    let _ = self.lody.capability_updates.send(result);
                }
                Err(error) => eprintln!(
                    "capability warmup failed: {}",
                    self.redactor.redact_diagnostic(&error.message)
                ),
            }
        }
    }

    pub(super) fn read_catalogs(&self) -> Catalogs {
        let path = self
            .home
            .state_sqlite()
            .with_file_name("model-catalog.json");
        match fs::File::open(path)
            .and_then(|file| serde_json::from_reader(file).map_err(io::Error::other))
        {
            Ok(data) => data,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Catalogs::new(),
            Err(e) => {
                eprintln!("model metadata cache unavailable: {}", e.kind());
                Catalogs::new()
            }
        }
    }

    pub(super) fn save_catalogs(&self, catalogs: &Catalogs) -> RpcResult<()> {
        let path = self
            .home
            .state_sqlite()
            .with_file_name("model-catalog.json");
        let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(internal)?;
        serde_json::to_writer(&mut tmp, catalogs).map_err(internal)?;
        tmp.as_file().sync_all().map_err(internal)?;
        tmp.persist(path).map_err(internal)?;
        Ok(())
    }

    pub(super) fn catalog_entry(
        &self,
        slot: &NodeAgentSlotConfig,
        mut catalog: ModelCatalog,
    ) -> AgentCapability {
        let clean = |s: &str| self.redactor.redact_diagnostic(s);
        let valid = |s: &String| !s.trim().is_empty() && clean(s) == *s;
        let mut efforts = Vec::new();
        catalog.models.retain(|m| valid(&m.id));
        for info in &mut catalog.models {
            info.label = clean(&info.label);
            info.description = info.description.as_deref().map(clean);
            info.default_effort = info.default_effort.take().filter(valid);
            info.reasoning_efforts.retain(valid);
            for effort in &info.reasoning_efforts {
                if !efforts.contains(effort) {
                    efforts.push(effort.clone());
                }
            }
        }
        catalog.modes.retain(valid);
        if catalog.modes.is_empty() && slot.enabled {
            catalog.modes = ["read_only", "ask", "auto"].map(String::from).to_vec();
        }
        let mut cached = build_cached_capability(
            canonical_adapter_slot(&slot.adapter),
            catalog.version.unwrap_or_else(|| "unknown".into()),
            catalog.models.iter().map(|m| m.id.clone()).collect(),
            catalog.modes,
            slot.enabled,
            now_ms(),
        );
        if let Some(reason) = catalog.failure {
            cached.stale_reason = Some(reason.into());
            cached.authority = CapabilityAuthority::Degraded;
        }
        AgentCapability {
            cached,
            model_info: Some(catalog.models),
            reasoning_efforts: Some(efforts),
            default_model: catalog.default_model.filter(valid),
            default_effort: catalog.default_effort.filter(valid),
        }
    }

    pub(super) async fn probe_catalogs(
        &self,
        slots: &[(NodeAgentSlotConfig, Option<CachedAgentCapability>)],
        local_only: bool,
    ) -> RpcResult<Catalogs> {
        let adapters: Vec<_> = slots.iter().map(|(s, _)| s.adapter.clone()).collect();
        let registry = self.registry.clone();
        let local = tokio::task::spawn_blocking(move || {
            let catalogs: Vec<_> = adapters.iter().map(|a| registry.local_models(a)).collect();
            if !local_only {
                hitchd_acp::env_path::hydrated_path();
            }
            catalogs
        })
        .await
        .map_err(internal)?;
        let entries = futures::future::join_all(slots.iter().zip(local).map(
            |((slot, _), catalog)| async move {
                let catalog = if local_only || !slot.enabled {
                    catalog
                } else {
                    self.registry.discover_models(&slot.adapter, catalog).await
                };
                let entry = self.catalog_entry(slot, catalog);
                (entry.adapter_slot.clone(), entry)
            },
        ))
        .await;
        Ok(entries.into_iter().collect())
    }
}

pub(super) fn cached_entry(cached: CachedAgentCapability, catalogs: &Catalogs) -> AgentCapability {
    if let Some(entry) = catalogs.get(&cached.adapter_slot)
        && entry.cached == cached
    {
        return entry.clone();
    }
    AgentCapability {
        cached,
        model_info: None,
        reasoning_efforts: None,
        default_model: None,
        default_effort: None,
    }
}

// A failed bridge must not hide a new local catalog behind an older default-only row.
pub(super) fn retain_models(kept: &mut AgentCapability, candidate: AgentCapability) {
    for model in candidate.model_info.into_iter().flatten() {
        if !matches!(
            model.source.as_str(),
            "codex_cache" | "pi_config" | "settings"
        ) {
            continue;
        }
        let info = kept.model_info.get_or_insert_with(Vec::new);
        if info.iter().any(|old| old.id == model.id) {
            continue;
        }
        if !kept.cached.models.contains(&model.id) {
            kept.cached.models.push(model.id.clone());
        }
        let efforts = kept.reasoning_efforts.get_or_insert_with(Vec::new);
        for level in &model.reasoning_efforts {
            if !efforts.contains(level) {
                efforts.push(level.clone());
            }
        }
        info.push(model);
    }
    if candidate
        .default_model
        .as_ref()
        .is_some_and(|id| kept.models.contains(id))
    {
        kept.default_model = candidate.default_model;
        kept.default_effort = candidate.default_effort.or(kept.default_effort.take());
    }
}
