//! New sessions read one published revision. A lease owns its original launch settings.
use crate::config::{ConfigError, HitchHomePaths, NodeLocalConfig};
use crate::probe::{builtin_providers, empty_status};
use arc_swap::ArcSwap;
use hitchd_protocol::{
    AdapterKind, NodeAgentProbeStatus, NodeAgentSlotConfig, NodeId, NodeSettingsPatchParams,
    NodeSettingsSnapshot,
};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
use thiserror::Error;

#[derive(Debug, Error, PartialEq)]
pub enum RegistryError {
    #[error("adapter disabled: {0}")]
    AdapterDisabled(AdapterKind),
}

pub struct ResolvedAgentSlot {
    pub config: NodeAgentSlotConfig,
    pub isolated_agent_dir: Option<PathBuf>,
}

pub struct ActiveSessionLease {
    pub slot: ResolvedAgentSlot,
    _active: Arc<()>,
}

pub struct NodeAgentRegistry {
    pub(crate) home: HitchHomePaths,
    pub(crate) env_remove: Vec<std::ffi::OsString>,
    filter: Option<fn(&mut NodeAgentSlotConfig)>,
    current: Arc<ArcSwap<NodeLocalConfig>>,
    writer: Mutex<()>,
    active: Arc<()>,
}

impl NodeAgentRegistry {
    pub fn load(home: HitchHomePaths) -> Result<Self, ConfigError> {
        let config = NodeLocalConfig::load_or_default(&home)?;
        Ok(Self::new(home, config))
    }

    pub fn load_readonly(home: HitchHomePaths) -> Result<Self, ConfigError> {
        let config = NodeLocalConfig::load_readonly_or_default(&home)?;
        Ok(Self::new(home, config))
    }

    pub fn new(home: HitchHomePaths, config: NodeLocalConfig) -> Self {
        Self {
            home,
            env_remove: Vec::new(),
            filter: None,
            current: Arc::new(ArcSwap::from_pointee(config)),
            writer: Mutex::new(()),
            active: Arc::new(()),
        }
    }

    pub fn config(&self) -> Arc<NodeLocalConfig> {
        self.current.load_full()
    }

    /// Scope child launch settings without publishing them to other sessions.
    pub fn scoped(
        &self,
        filter: fn(&mut NodeAgentSlotConfig),
        env_remove: Vec<std::ffi::OsString>,
    ) -> Self {
        let mut scoped = Self::new(self.home.clone(), (*self.config()).clone());
        scoped.filter = Some(filter);
        scoped.env_remove = env_remove;
        scoped
    }

    pub fn patch_settings(
        &self,
        params: NodeSettingsPatchParams,
    ) -> Result<Arc<NodeLocalConfig>, ConfigError> {
        let _writer = self.writer.lock().expect("settings writer poisoned");
        let next = Arc::new(self.current.load().patched(params)?);
        next.save_atomic(&self.home)?;
        self.current.store(next.clone());
        Ok(next)
    }

    pub fn ensure_enabled(
        &self,
        adapter: &AdapterKind,
    ) -> Result<ResolvedAgentSlot, RegistryError> {
        let mut config = self
            .current
            .load()
            .agents
            .slots()
            .find(|slot| &slot.adapter == adapter && slot.enabled)
            .ok_or_else(|| RegistryError::AdapterDisabled(adapter.clone()))?;
        if let Some(filter) = self.filter {
            filter(&mut config);
        }
        config.extra_env.retain(|key, _| !key.eq_ignore_ascii_case("HITCH_CLI_TOKEN"));
        Ok(ResolvedAgentSlot {
            config,
            isolated_agent_dir: (*adapter == AdapterKind::BuiltinPi)
                .then(|| self.home.builtin_pi_agent_dir()),
        })
    }

    pub fn acquire_session(
        &self,
        adapter: &AdapterKind,
    ) -> Result<ActiveSessionLease, RegistryError> {
        let mut slot = self.ensure_enabled(adapter)?;
        // Agent TUI filters HITCH_* overrides. Human shells never acquire an agent lease.
        slot.config.extra_env.retain(|k, _| !k.eq_ignore_ascii_case("HITCHD_AGENT_CONTEXT"));
        slot.config.extra_env.insert("HITCHD_AGENT_CONTEXT".into(), "1".into());
        Ok(ActiveSessionLease {
            slot,
            _active: self.active.clone(),
        })
    }

    pub fn active_session_count(&self) -> usize {
        Arc::strong_count(&self.active) - 1
    }

    fn public_slots(config: &NodeLocalConfig) -> impl Iterator<Item = NodeAgentSlotConfig> + '_ {
        config.agents.slots().map(|mut slot| {
            for value in slot.extra_env.values_mut() {
                *value = "[REDACTED]".into();
            }
            slot
        })
    }

    pub fn enabled_adapters(&self) -> Vec<NodeAgentSlotConfig> {
        Self::public_slots(&self.current.load())
            .filter(|slot| slot.enabled)
            .collect()
    }

    pub fn all_slot_configs(&self) -> Vec<NodeAgentSlotConfig> {
        Self::public_slots(&self.current.load()).collect()
    }

    pub(crate) fn raw_slot_configs(&self) -> Vec<NodeAgentSlotConfig> {
        self.current.load().agents.slots().collect()
    }

    pub fn build_settings_snapshot(
        &self,
        os_arch: impl Into<String>,
        daemon_version: impl Into<String>,
        today_api_spent_usd: f64,
        mut probes: Vec<NodeAgentProbeStatus>,
    ) -> NodeSettingsSnapshot {
        let config = self.current.load();
        let safety = &config.budget_and_safety;
        let builtin_pi_providers = match builtin_providers(&self.home) {
            Ok(providers) => providers,
            Err(_) => {
                let note = "Cannot read managed Pi models.json";
                if let Some(probe) = probes
                    .iter_mut()
                    .find(|p| p.adapter == AdapterKind::BuiltinPi)
                {
                    probe.auth_state = hitchd_protocol::AgentAuthState::Unknown;
                    probe.detail_note = Some(note.into());
                } else {
                    let mut probe =
                        empty_status(AdapterKind::BuiltinPi, config.agents.builtin_pi.enabled);
                    probe.detail_note = Some(note.into());
                    probes.push(probe);
                }
                Vec::new()
            }
        };
        NodeSettingsSnapshot {
            node_id: NodeId(config.node_id.clone()),
            display_name: config.display_name.clone(),
            os_arch: os_arch.into(),
            daemon_version: daemon_version.into(),
            config_revision: config.config_revision,
            worktree_root: config.worktree_root.clone(),
            daily_api_cap_usd: safety.daily_api_cap_usd,
            today_api_spent_usd,
            enable_os_sandbox: safety.enable_os_sandbox,
            auto_allow_command_prefixes: safety.auto_allow_command_prefixes.clone(),
            agent_configs: Self::public_slots(&config).collect(),
            agent_probes: probes,
            builtin_pi_providers,
        }
    }
}
