use super::{
    GatewayState,
    rpc::{RpcResult, conflict, error, internal, invalid},
};
use hitchd_acp::config::{ConfigError, HitchHomePaths, NodeLocalConfig};
use hitchd_protocol::*;
use hitchd_storage::SecretRedactor;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, io, time::SystemTime};
use tempfile::NamedTempFile;

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Models {
    config_revision: Option<u64>,
    providers: BTreeMap<String, Provider>,
    #[serde(flatten)]
    other: BTreeMap<String, Value>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Provider {
    base_url: String,
    api: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_key: Option<String>,
    models: Vec<Value>,
    #[serde(flatten)]
    other: BTreeMap<String, Value>,
}

fn endpoint(url: &str) -> &str {
    let url = url.trim();
    if url.contains(['?', '#']) {
        url
    } else {
        url.trim_end_matches('/')
    }
}

impl GatewayState {
    pub(super) fn builtin_pi_models_revision(&self) -> Option<u64> {
        #[derive(Deserialize)]
        struct Revision {
            config_revision: Option<u64>,
        }
        let path = self.home.builtin_pi_agent_dir().join("models.json");
        let file = fs::File::open(path).ok()?;
        serde_json::from_reader::<_, Revision>(file).ok()?.config_revision
    }

    fn models(home: &HitchHomePaths) -> io::Result<Models> {
        let path = home.builtin_pi_agent_dir().join("models.json");
        let models: Models = match fs::File::open(path) {
            Ok(file) => serde_json::from_reader(file)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Models::default(),
            Err(e) => return Err(e),
        };
        for provider in models.providers.values() {
            if provider.models.iter().any(|m| !m["id"].is_string()) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid Pi model id",
                ));
            }
        }
        Ok(models)
    }

    fn register_provider_keys(redactor: &SecretRedactor, models: &Models) {
        for key in models
            .providers
            .values()
            .filter_map(|p| p.api_key.as_deref())
        {
            redactor.register_secret(key);
        }
    }

    // Daemon and offline peer bootstrap can both run data migrations.
    pub fn storage_redactor(
        home: &HitchHomePaths,
        config: &NodeLocalConfig,
    ) -> io::Result<SecretRedactor> {
        let redactor = SecretRedactor::default();
        let agents = &config.agents;
        for env in [
            &agents.codex,
            &agents.claude,
            &agents.antigravity,
            &agents.system_pi,
            &agents.omp,
            &agents.builtin_pi,
        ]
        .map(|slot| &slot.extra_env)
        .into_iter()
        .chain(agents.custom_acp.iter().map(|slot| &slot.extra_env))
        {
            for (name, value) in env {
                // Registering ordinary flags like NO_COLOR=1 would invalidate UUIDs in storage.
                let sensitive = name.to_ascii_uppercase().split('_').any(|part| {
                    matches!(
                        part,
                        "KEY"
                            | "APIKEY"
                            | "TOKEN"
                            | "SECRET"
                            | "PASSWORD"
                            | "PASS"
                            | "PASSWD"
                            | "PASSPHRASE"
                            | "PIN"
                            | "AUTH"
                            | "AUTHORIZATION"
                            | "CREDENTIALS"
                            | "PRIVATE"
                    )
                });
                if sensitive || value.len() >= 8 {
                    redactor.register_secret(value);
                }
            }
        }
        Self::register_provider_keys(&redactor, &Self::models(home)?);
        Ok(redactor)
    }

    pub(super) fn settings(
        &self,
        patch: Option<NodeSettingsPatchParams>,
    ) -> RpcResult<NodeSettingsSnapshot> {
        let date = humantime::format_rfc3339_seconds(SystemTime::now()).to_string();
        let spent = self
            .hub
            .storage
            .get_daily_api_cost_usd(&date[..10])
            .map_err(internal)?;
        let mut probes = self.probes.lock().unwrap();
        if let Some(params) = patch {
            self.registry.patch_settings(params).map_err(|e| match e {
                ConfigError::RevisionConflict { actual, .. } => conflict(actual),
                ConfigError::Io(_) | ConfigError::Serialize(_) => internal(e),
                _ => invalid(),
            })?;
            probes.clear();
        }
        for probe in probes.iter_mut() {
            probe.quota_state = self.health(&probe.adapter)?;
        }
        let daemon_version = self.daemon_version();
        let mut snapshot = self.registry.build_settings_snapshot(
            format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
            &daemon_version,
            spent,
            probes.clone(),
        );
        for slot in &mut snapshot.agent_configs {
            for arg in &mut slot.args {
                *arg = self.redactor.redact_str(arg);
            }
        }
        Ok(snapshot)
    }

    pub(super) fn providers(
        &self,
        put: Option<BuiltinPiProvidersPutParams>,
    ) -> RpcResult<BuiltinPiProvidersSnapshot> {
        // The key and its revision live in the same atomic replacement.
        let mut probes = self.probes.lock().unwrap();
        let mut file = Self::models(&self.home).map_err(internal)?;
        let config = self.registry.config();
        let mut revision = file.config_revision.unwrap_or(config.config_revision);
        if let Some(mut params) = put {
            if params.expected_revision != revision {
                return Err(conflict(revision));
            }
            if revision >= (1 << 53) - 1 {
                return Err(invalid());
            }
            let mut old = std::mem::take(&mut file.providers);
            for provider in params.providers {
                let name = provider.name;
                if name.trim().is_empty() || file.providers.contains_key(&name) {
                    return Err(invalid());
                }
                let mut entry = old.remove(&name).unwrap_or_default();
                let replacement = params.api_keys.remove(&name);
                if endpoint(&entry.base_url) != endpoint(&provider.base_url)
                    && entry.api_key.as_ref().is_some_and(|stored| {
                        !stored.is_empty()
                            && replacement
                                .as_ref()
                                .is_none_or(|key| !key.is_empty() && key.trim() == stored.trim())
                    })
                {
                    return Err(error(
                        -32602,
                        "Changing base_url requires a new api_key or an explicit empty key",
                    ));
                }
                if let Some(secret) = replacement {
                    if !secret.is_empty()
                        && (secret.trim().chars().count() < 6
                            || !secret.chars().any(char::is_alphanumeric))
                    {
                        return Err(invalid());
                    }
                    entry.api_key = (!secret.is_empty()).then_some(secret);
                }
                entry.api = provider.api;
                entry.base_url = provider.base_url;
                entry.models = provider
                    .models
                    .into_iter()
                    .map(|id| {
                        entry
                            .models
                            .iter()
                            .find(|m| m["id"] == id)
                            .cloned()
                            .unwrap_or_else(|| json!({"id":id}))
                    })
                    .collect();
                file.providers.insert(name, entry);
            }
            if !params.api_keys.is_empty() {
                return Err(invalid());
            }
            revision += 1;
            file.config_revision = Some(revision);
            let dir = self.home.builtin_pi_agent_dir();
            fs::create_dir_all(&dir).map_err(internal)?;
            let mut tmp = NamedTempFile::new_in(&dir).map_err(internal)?;
            serde_json::to_writer(&mut tmp, &file).map_err(internal)?;
            tmp.as_file().sync_all().map_err(internal)?;
            // Events must see the new redaction set as soon as Pi can read the new keys.
            let _pause = self.hub.pause_appends();
            tmp.persist(dir.join("models.json")).map_err(internal)?;
            Self::register_provider_keys(&self.redactor, &file);
            probes.retain(|probe| probe.adapter != AdapterKind::BuiltinPi);
            self.lody.invalidate_capability_slot("builtin_pi");
        } else {
            Self::register_provider_keys(&self.redactor, &file);
        }
        Ok(BuiltinPiProvidersSnapshot {
            node_id: NodeId(config.node_id.clone()),
            config_revision: revision,
            providers: file
                .providers
                .into_iter()
                .map(|(name, p)| BuiltinPiProviderConfig {
                    name,
                    base_url: p.base_url,
                    api: p.api,
                    has_api_key: p.api_key.is_some_and(|k| !k.is_empty()),
                    models: p
                        .models
                        .into_iter()
                        .map(|m| m["id"].as_str().unwrap().to_owned())
                        .collect(),
                })
                .collect(),
        })
    }
}

impl GatewayState {
    pub(super) fn skills(&self, call: hitchd_protocol::RpcCall) -> RpcResult<serde_json::Value> {
        use hitchd_acp::skills::SkillOperation::*;
        use hitchd_protocol::RpcCall::*;
        if let Some(node) = super::rpc::target(&call)? {
            self.local(node)?;
        }
        let (op, expected, targets) = match call {
            NodeSkillsStatus(_) => (Status, None, None),
            NodeSkillsInstall(p) => (Install, p.expected_revision, p.targets),
            NodeSkillsUninstall(p) => (Uninstall, p.expected_revision, p.targets),
            _ => return Err(invalid()),
        };
        let result = self
            .registry
            .external_skills(op, expected, targets)
            .map_err(|e| match e {
                ConfigError::RevisionConflict { actual, .. } => conflict(actual),
                _ => internal(e),
            })?;
        super::rpc::encode(result)
    }
}
