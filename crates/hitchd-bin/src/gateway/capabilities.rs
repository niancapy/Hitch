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
            extend_efforts(&mut efforts, &info.reasoning_efforts);
        }
        catalog.modes.retain(valid);
        if catalog.modes.is_empty() && slot.enabled {
            catalog.modes = super::lody::DEFAULT_MODES.map(String::from).to_vec();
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

    pub(super) fn observe_model(
        self: &Arc<Self>,
        endpoint: &dyn hitchd_acp::AcpEndpoint,
        revision: u64,
    ) {
        let Some(info) = endpoint.model_info() else {
            return;
        };
        let adapter = endpoint.adapter().clone();
        let persist = move |state: &Self| {
            if state.registry.config().config_revision == revision
                && let Ok(slot) = state.registry.ensure_enabled(&adapter)
                && let Err(err) = state.merge_live_model(&slot.config, info)
            {
                eprintln!(
                    "model metadata update failed: {}",
                    state.redactor.redact_diagnostic(&err.message)
                );
            }
        };
        if let Ok(_guard) = self.lody.capability_refresh.try_lock() {
            persist(self);
        } else {
            // A slow discovery must not hold up the interactive session.
            let state = Arc::downgrade(self);
            tokio::spawn(async move {
                if let Some(state) = state.upgrade() {
                    let _guard = state.lody.capability_refresh.lock().await;
                    persist(&state);
                }
            });
        }
    }

    fn merge_live_model(&self, slot: &NodeAgentSlotConfig, info: ModelInfo) -> RpcResult<()> {
        let mut snapshot = ModelCatalog::default();
        snapshot.models.push(info);
        snapshot.failure = Some("session-only");
        let mut observed = self.catalog_entry(slot, snapshot);
        let Some(info) = observed.model_info.as_mut().unwrap().pop() else {
            return Ok(());
        };
        if info.reasoning_efforts.is_empty() {
            return Ok(());
        }
        let key = observed.adapter_slot.clone();
        let mut catalogs = self.read_catalogs();
        let previous = self
            .hub
            .storage
            .get_acp_capability_cache(&key)
            .map_err(internal)?;
        let mut entry = match &previous {
            // One observation cannot repair an incomplete catalog for the whole slot.
            Some(row) if !complete_catalog(row, &catalogs) => return Ok(()),
            Some(row) => cached_entry(row.clone(), &catalogs),
            None => observed,
        };
        if !entry.models.contains(&info.id) {
            entry.cached.models.push(info.id.clone());
        }
        let levels = entry.reasoning_efforts.get_or_insert_default();
        extend_efforts(levels, &info.reasoning_efforts);
        let models = entry.model_info.get_or_insert_default();
        if let Some(old) = models.iter_mut().find(|m| m.id == info.id) {
            extend_efforts(&mut old.reasoning_efforts, &info.reasoning_efforts);
            if info.default_effort.is_some() {
                old.default_effort = info.default_effort;
            }
        } else {
            models.push(info);
        }
        if catalogs.get(&key) == Some(&entry) {
            return Ok(());
        }
        if previous.as_ref() != Some(&entry.cached) {
            entry.cached = self
                .hub
                .storage
                .upsert_acp_capability_cache(&entry.cached)
                .map_err(internal)?
                .entry;
        }
        let degraded_slots = if entry.authority == CapabilityAuthority::Degraded {
            vec![key.clone()]
        } else {
            vec![]
        };
        catalogs.insert(key, entry.clone());
        self.save_catalogs(&catalogs)?;
        let _ = self
            .lody
            .capability_updates
            .send(AgentCapabilitiesRefreshResult {
                entries: vec![entry],
                degraded_slots,
            });
        Ok(())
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

fn extend_efforts(levels: &mut Vec<String>, additions: &[String]) {
    for value in additions {
        if !levels.contains(value) {
            levels.push(value.clone());
        }
    }
}

pub(super) fn complete_catalog(row: &CachedAgentCapability, catalogs: &Catalogs) -> bool {
    catalogs.get(&row.adapter_slot).is_some_and(|entry| {
        let Some(efforts) = &entry.reasoning_efforts else {
            return false;
        };
        entry.cached == *row
            && entry.model_info.as_ref().is_some_and(|info| {
                row.models.iter().eq(info.iter().map(|m| &m.id))
                    && info
                        .iter()
                        .all(|m| m.reasoning_efforts.iter().all(|v| efforts.contains(v)))
            })
    })
}

pub(super) fn retain_details(candidate: &mut AgentCapability, previous: &AgentCapability) {
    let Some(old) = &previous.model_info else {
        return;
    };
    for model in candidate.model_info.iter_mut().flatten() {
        let Some(known) = old.iter().find(|m| m.id == model.id) else {
            continue;
        };
        if model.source == "acp" && model.reasoning_efforts.is_empty() {
            model.reasoning_efforts.clone_from(&known.reasoning_efforts);
            extend_efforts(
                candidate.reasoning_efforts.get_or_insert_default(),
                &known.reasoning_efforts,
            );
        }
        if model.source == "acp"
            && model.default_effort.is_none()
            && known
                .default_effort
                .as_ref()
                .is_some_and(|v| model.reasoning_efforts.contains(v))
        {
            model.default_effort.clone_from(&known.default_effort);
        }
        if model.label == model.id {
            model.label.clone_from(&known.label);
        }
        model.context_window = model.context_window.or(known.context_window);
        if model.description.is_none() {
            model.description.clone_from(&known.description);
        }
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
        extend_efforts(
            kept.reasoning_efforts.get_or_insert_default(),
            &model.reasoning_efforts,
        );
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
