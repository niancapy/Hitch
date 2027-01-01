//! Discovery never prompts an agent. Only model fields cross the configuration boundary.
use crate::{
    AcpEndpoint, AcpError, AcpSessionConfig, AdapterKind,
    env_path::{effective_path, hydrated_path, is_path_env_key},
    permission_broker::{PiPermissionDecider, PiPermissionDecision, PiPermissionRequest},
    pi_rpc::PiRpcTransport,
    probe::{
        DefaultProbeRunner, ProbeCommandRunner, ProbeProgram, parse_version_from_output,
        resolve_binary,
    },
    process_cage::{ManagedChild, ManagedCommandSpec, StdioMode, spawn_and_capture},
    registry::NodeAgentRegistry,
    stdio_acp::StdioAcpEndpoint,
};
use hitchd_protocol::{ModelInfo, NodeAgentSlotConfig, PermissionMode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs, io,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    time::{Instant, timeout, timeout_at},
};

#[derive(Default)]
pub struct ModelCatalog {
    pub models: Vec<ModelInfo>,
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
    pub modes: Vec<String>,
    pub version: Option<String>,
    pub failure: Option<&'static str>,
    session_efforts: Vec<String>,
}

pub(crate) fn text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn field<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| text(&value[*key]))
}

fn items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

pub(crate) fn config_options(result: &Value) -> impl Iterator<Item = &Value> {
    items(&result["configOptions"])
}

pub(crate) fn category(option: &Value) -> &'static str {
    for key in ["category", "id"] {
        match text(&option[key]) {
            Some("model") => return "model",
            Some("mode") => return "mode",
            Some(
                "thought_level" | "reasoning_effort" | "reasoningEffort" | "effort" | "thinking"
                | "thinking_level",
            ) => return "effort",
            _ => {}
        }
    }
    ""
}

fn choices(value: &Value) -> impl Iterator<Item = &Value> {
    items(value).flat_map(|v| {
        v["options"]
            .as_array()
            .map_or_else(|| std::slice::from_ref(v), Vec::as_slice)
    })
}

pub(crate) fn values(value: &Value) -> Vec<String> {
    let mut result = Vec::new();
    for choice in choices(value) {
        if let Some(s) = text(choice).or_else(|| {
            field(
                choice,
                &["value", "effort", "reasoningEffort", "id", "modeId"],
            )
        }) && !result.iter().any(|v| v == s)
        {
            result.push(s.to_owned());
        }
    }
    result
}

pub(crate) fn resolve_effort<'a>(requested: &'a str, supported: &'a [String]) -> Option<&'a str> {
    if supported.is_empty() || supported.iter().any(|v| v == requested) {
        return Some(requested);
    }
    if matches!(requested, "off" | "none") {
        return supported
            .iter()
            .find(|v| matches!(v.as_str(), "none" | "off"))
            .map(String::as_str);
    }
    let levels = [
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "ultra",
        "persistent",
    ];
    let rank = levels.iter().position(|&v| v == requested)?;
    levels[rank..]
        .iter()
        .chain(levels[..rank].iter().rev())
        .copied()
        .find(|level| supported.iter().any(|v| v == level))
}

#[test]
fn effort_matching_preserves_off_and_custom_levels() {
    let options = ["xhigh", "low", "custom", "high"].map(str::to_owned);
    assert_eq!(resolve_effort("custom", &options), Some("custom"));
    assert_eq!(resolve_effort("off", &options), None);
    assert_eq!(resolve_effort("none", &options), None);
    assert_eq!(resolve_effort("medium", &options), Some("high"));
    assert_eq!(resolve_effort("max", &options), Some("xhigh"));
}

fn model(value: &Value, source: &str) -> Option<ModelInfo> {
    if value["visibility"] == "hide" || value["hidden"] == true {
        return None;
    }
    let id = text(value).or_else(|| field(value, &["slug", "modelId", "value", "id"]))?;
    let mut efforts = Vec::new();
    for name in [
        "supported_reasoning_levels",
        "reasoning_efforts",
        "reasoningEfforts",
        "supportedReasoningEfforts",
        "thinkingLevels",
    ] {
        if value[name].is_array() {
            efforts = values(&value[name]);
            break;
        }
    }
    Some(ModelInfo {
        id: id.to_owned(),
        label: field(value, &["display_name", "displayName", "name", "label"])
            .unwrap_or(id)
            .to_owned(),
        source: source.into(),
        description: text(&value["description"]).map(str::to_owned),
        reasoning_efforts: efforts,
        default_effort: field(
            value,
            &[
                "default_reasoning_level",
                "default_effort",
                "defaultReasoningEffort",
                "defaultEffort",
            ],
        )
        .map(str::to_owned),
        context_window: value["context_window"]
            .as_u64()
            .or_else(|| value["contextWindow"].as_u64())
            .and_then(|n| n.try_into().ok()),
    })
}

impl ModelCatalog {
    fn add(&mut self, mut info: ModelInfo) {
        if let Some(prev) = self.models.iter_mut().find(|m| m.id == info.id) {
            if info.label == info.id {
                info.label.clone_from(&prev.label);
            }
            if info.reasoning_efforts.is_empty() && info.source != "pi_rpc" {
                info.reasoning_efforts = std::mem::take(&mut prev.reasoning_efforts);
            }
            info.description = info.description.or(prev.description.take());
            info.default_effort = info.default_effort.or(prev.default_effort.take());
            info.context_window = info.context_window.or(prev.context_window);
            *prev = info;
        } else {
            self.models.push(info);
        }
    }

    fn acp(&mut self, result: &Value) {
        let models = &result["models"];
        if let Some(id) = text(&models["currentModelId"]) {
            self.default_model = Some(id.into());
        }
        for list in [
            models,
            &models["availableModels"],
            &result["availableModels"],
        ] {
            for info in items(list).filter_map(|m| model(m, "acp")) {
                self.add(info);
            }
        }
        let modes = values(&result["modes"]["availableModes"]);
        if !modes.is_empty() {
            self.modes = modes;
        }
        for option in config_options(result) {
            let current = text(&option["currentValue"]).map(str::to_owned);
            match category(option) {
                "model" => {
                    if current.is_some() {
                        self.default_model = current;
                    }
                    for info in choices(&option["options"]).filter_map(|m| model(m, "acp")) {
                        self.add(info);
                    }
                }
                "effort" => {
                    self.session_efforts = values(&option["options"]);
                    if current.is_some() {
                        self.default_effort = current;
                    }
                }
                "mode" => self.modes = values(&option["options"]),
                _ => {}
            }
        }
    }

    fn pi(&mut self, provider: &str, value: &Value, source: &str) {
        let Some(mut info) = model(value, source) else {
            return;
        };
        if provider.is_empty() {
            return;
        }
        if !info.id.starts_with(&format!("{provider}/")) {
            info.id = format!("{provider}/{}", info.id);
        }
        if value["reasoning"] == true && info.reasoning_efforts.is_empty() {
            let map = &value["thinkingLevelMap"];
            info.reasoning_efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
                .into_iter()
                .filter(|&level| match map.get(level) {
                    Some(v) => !v.is_null(),
                    None => !matches!(level, "xhigh" | "max"),
                })
                .map(str::to_owned)
                .collect();
        }
        self.add(info);
    }

    fn local(
        &mut self,
        registry: &NodeAgentRegistry,
        slot: &NodeAgentSlotConfig,
    ) -> io::Result<()> {
        let override_path = |key: &str| {
            slot.extra_env
                .get(key)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        };
        let home = override_path(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
        let location = |key: &str, relative: &str| {
            override_path(key)
                .or_else(|| {
                    if home.is_none() {
                        env::var_os(key)
                            .filter(|v| !v.is_empty())
                            .map(PathBuf::from)
                    } else {
                        None
                    }
                })
                .or_else(|| {
                    home.clone()
                        .or_else(env::home_dir)
                        .map(|p| p.join(relative))
                })
                .ok_or(io::ErrorKind::NotFound)
        };
        match slot.adapter {
            AdapterKind::Codex => {
                let dir = location("CODEX_HOME", ".codex")?;
                let config = read_file(&dir.join("config.toml"))
                    .and_then(|s| toml::from_str::<CodexDefaults>(&s).map_err(io::Error::other));
                if let Ok(defaults) = &config {
                    self.default_model.clone_from(&defaults.model);
                    self.default_effort
                        .clone_from(&defaults.model_reasoning_effort);
                }
                let cache = read_models(&dir.join("models_cache.json"))?;
                if cache.models.iter().any(|m| {
                    m["visibility"] == "hide" && text(&m["slug"]) == self.default_model.as_deref()
                }) {
                    self.default_model = None;
                    self.default_effort = None;
                }
                for info in cache.models.iter().filter_map(|v| model(v, "codex_cache")) {
                    self.add(info);
                }
                config?;
            }
            AdapterKind::Claude | AdapterKind::Antigravity => {
                let claude = slot.adapter == AdapterKind::Claude;
                let dir = if claude {
                    location("CLAUDE_CONFIG_DIR", ".claude")?
                } else {
                    home.or_else(env::home_dir)
                        .ok_or(io::ErrorKind::NotFound)?
                        .join(".gemini/antigravity-cli")
                };
                let settings = read_models(&dir.join("settings.json"))?;
                self.default_model = settings.model;
                self.default_effort = settings.effort_level;
                let aliases = claude && settings.available_models.is_none();
                let mut options = settings.available_models.unwrap_or_default();
                if aliases {
                    options.extend(["sonnet", "opus", "haiku"].map(Value::from));
                }
                if let Some(id) = &self.default_model
                    && (aliases || !claude)
                {
                    options.insert(0, Value::from(id.clone()));
                }
                for value in options {
                    let Some(mut info) = model(&value, "settings") else {
                        continue;
                    };
                    if aliases && matches!(info.id.as_str(), "sonnet" | "opus" | "haiku") {
                        info.source = "claude_alias".into();
                    }
                    if claude && !info.id.contains("haiku") && info.reasoning_efforts.is_empty() {
                        info.reasoning_efforts =
                            ["low", "medium", "high", "max"].map(String::from).to_vec();
                    }
                    self.add(info);
                }
            }
            AdapterKind::BuiltinPi | AdapterKind::SystemPi => {
                let dir = if slot.adapter == AdapterKind::BuiltinPi {
                    registry.home.builtin_pi_agent_dir()
                } else {
                    location("PI_CODING_AGENT_DIR", ".pi/agent")?
                };
                for (name, provider) in read_models(&dir.join("models.json"))?.providers {
                    for value in provider.models {
                        self.pi(&name, &value, "pi_config");
                    }
                }
            }
            AdapterKind::Omp | AdapterKind::CustomAcp { .. } => {}
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct CodexDefaults {
    model: Option<String>,
    model_reasoning_effort: Option<String>,
}

// Deliberately ignore provider credentials, environment, auth and other settings.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ModelFile {
    model: Option<String>,
    effort_level: Option<String>,
    available_models: Option<Vec<Value>>,
    models: Vec<Value>,
    providers: BTreeMap<String, PiProvider>,
}

#[derive(Deserialize)]
struct PiProvider {
    #[serde(default)]
    models: Vec<Value>,
}

fn read_file(path: &Path) -> io::Result<String> {
    match fs::metadata(path) {
        Ok(m) if m.is_file() && m.len() <= 16 * 1024 * 1024 => fs::read_to_string(path),
        Ok(_) => Err(io::ErrorKind::InvalidData.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e),
    }
}

fn read_models(path: &Path) -> io::Result<ModelFile> {
    let data = read_file(path)?;
    if data.is_empty() {
        return Ok(ModelFile::default());
    }
    serde_json::from_str(&data).map_err(io::Error::other)
}

struct DenyTools;

#[async_trait::async_trait]
impl PiPermissionDecider for DenyTools {
    async fn decide(&self, _: PiPermissionRequest) -> PiPermissionDecision {
        PiPermissionDecision {
            approved: false,
            reason: Some("Model discovery".into()),
        }
    }
}

async fn probe_model_efforts(
    endpoint: &mut StdioAcpEndpoint,
    session: &Value,
    catalog: &mut ModelCatalog,
    deadline: Instant,
) {
    let Some(selector) =
        config_options(session).find(|opt| category(opt) == "model" && text(&opt["id"]).is_some())
    else {
        return;
    };
    let ids = values(&selector["options"]);
    if ids.len() < 2 {
        return;
    }
    let deadline = deadline.min(Instant::now() + Duration::from_secs(4));
    let mut remaining = 24;
    for id in ids {
        if remaining == 0 || Instant::now() >= deadline {
            break;
        }
        let Some(info) = catalog.models.iter_mut().find(|m| m.id == id) else {
            continue;
        };
        if !info.reasoning_efforts.is_empty()
            || (text(&selector["currentValue"]) == Some(&id) && !catalog.session_efforts.is_empty())
        {
            continue;
        }
        remaining -= 1;
        match timeout_at(deadline, endpoint.select_model_option(&id)).await {
            Err(_) | Ok(Err(AcpError::Rpc { code: -32601, .. })) => break,
            Ok(Err(_)) => continue,
            Ok(Ok(())) => {
                if let Some(observed) = endpoint.model_info().filter(|m| m.id == id) {
                    info.reasoning_efforts = observed.reasoning_efforts;
                    info.default_effort = observed.default_effort;
                }
            }
        }
    }
}

async fn live(
    registry: &NodeAgentRegistry,
    adapter: &AdapterKind,
    catalog: &mut ModelCatalog,
    deadline: Instant,
) -> Result<(), &'static str> {
    let workspace = tempfile::tempdir().map_err(|_| "workspace_unavailable")?;
    if matches!(adapter, AdapterKind::SystemPi | AdapterKind::BuiltinPi) {
        let pi = PiRpcTransport::spawn_with_options(
            registry,
            adapter.clone(),
            workspace.path(),
            PermissionMode::Ask,
            Arc::new(DenyTools),
            Default::default(),
            &[],
            None,
            true,
        )
        .await
        .map_err(|_| "pi_unavailable")?;
        let result = pi.available_models().await;
        pi.shutdown().await.map_err(|_| "pi_shutdown_failed")?;
        for value in items(&result.map_err(|_| "pi_models_failed")?["models"]) {
            if let Some(provider) = text(&value["provider"]) {
                catalog.pi(provider, value, "pi_rpc");
            }
        }
    } else {
        let config = AcpSessionConfig {
            adapter: adapter.clone(),
            workspace_root: workspace.path().into(),
            permission_mode: PermissionMode::Ask,
            is_trusted_worktree: false,
            model: None,
            effort: None,
            extra_args: vec![],
            os_sandbox: Default::default(),
            mcp_servers: vec![],
        };
        let (mut endpoint, init) = StdioAcpEndpoint::initialize(registry, config)
            .await
            .map_err(|_| "acp_initialize_failed")?;
        catalog.acp(&init);
        let session = endpoint
            .new_session()
            .await
            .map_err(|_| "acp_session_failed")?;
        catalog.acp(&session);
        probe_model_efforts(
            &mut endpoint,
            &session,
            catalog,
            deadline - Duration::from_millis(250),
        )
        .await;
        Box::new(endpoint)
            .shutdown()
            .await
            .map_err(|_| "acp_shutdown_failed")?;
    }
    if catalog.models.is_empty() {
        return Err("empty-model-catalog");
    }
    Ok(())
}

// An isolated app-server can return its bundled catalog even on the first offline launch.
async fn codex_models(program: &Path, path: &str) -> io::Result<Vec<ModelInfo>> {
    let dir = tempfile::tempdir()?;
    let spec = ManagedCommandSpec::new(program)
        .agent()
        .arg("app-server")
        .env("CODEX_HOME", dir.path())
        .env("PATH", path)
        .cwd(dir.path())
        .stderr(StdioMode::Null);
    let mut child = ManagedChild::spawn(spec).map_err(io::Error::other)?;
    let mut stdin = child.take_stdin().unwrap();
    let mut lines = BufReader::new(child.take_stdout().unwrap().take(4 * 1024 * 1024)).lines();
    let init = json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"hitchd","title":"Hitch","version":env!("CARGO_PKG_VERSION")}}});
    stdin.write_all(format!("{init}\n").as_bytes()).await?;
    while let Some(line) = lines.next_line().await? {
        let message: Value = serde_json::from_str(&line)?;
        if message.get("error").is_some() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if message["id"] == 1 {
            stdin.write_all(b"{\"method\":\"initialized\"}\n{\"id\":2,\"method\":\"model/list\",\"params\":{\"includeHidden\":false}}\n").await?;
        } else if message["id"] == 2 {
            let models = items(&message["result"]["data"])
                .filter_map(|m| model(m, "codex_app_server"))
                .collect();
            child.terminate().await.map_err(io::Error::other)?;
            return Ok(models);
        }
    }
    Err(io::ErrorKind::UnexpectedEof.into())
}

impl NodeAgentRegistry {
    pub fn local_models(&self, adapter: &AdapterKind) -> ModelCatalog {
        let Ok(resolved) = self.ensure_enabled(adapter) else {
            return ModelCatalog {
                failure: Some("slot_disabled"),
                ..Default::default()
            };
        };
        let slot = &resolved.config;
        let mut catalog = ModelCatalog::default();
        if catalog.local(self, slot).is_err() {
            catalog.failure = Some("invalid_model_config");
        }
        if let Some(id) = slot
            .default_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            catalog.default_model = Some(id.into());
        }
        if slot.default_effort.is_some() {
            catalog.default_effort.clone_from(&slot.default_effort);
        }
        if let Some(id) = &catalog.default_model
            && !catalog.models.iter().any(|m| m.id == *id)
            && (slot.default_model.is_some() || catalog.models.is_empty())
        {
            catalog.add(ModelInfo {
                id: id.clone(),
                label: id.clone(),
                source: "config".into(),
                ..Default::default()
            });
        }
        catalog
    }

    pub async fn discover_models(
        &self,
        adapter: &AdapterKind,
        mut catalog: ModelCatalog,
    ) -> ModelCatalog {
        let Ok(resolved) = self.ensure_enabled(adapter) else {
            return self.local_models(adapter);
        };
        let slot = &resolved.config;
        let hydrated = hydrated_path();
        let path = effective_path(&hydrated, &slot.extra_env);
        let binary = resolve_binary(&self.home, slot, path);
        let version = async {
            let program = ProbeProgram {
                path: binary.as_deref()?,
                isolated_agent_dir: None,
                path_env: Some(path),
            };
            let result = DefaultProbeRunner
                .run(program, &["--version"], Duration::from_secs(2))
                .await
                .ok()?;
            parse_version_from_output(&result)
        };
        let deadline = Instant::now() + Duration::from_secs(8);
        let fallback_budget = || {
            deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_secs(2))
        };
        let mut remote = ModelCatalog::default();
        let (ver, result) = tokio::join!(
            version,
            timeout_at(deadline, live(self, adapter, &mut remote, deadline))
        );
        catalog.version = ver;
        if let Err(reason) = result.unwrap_or(Err("model_probe_timeout")) {
            catalog.failure = Some(reason);
            if *adapter == AdapterKind::Codex
                && Instant::now() < deadline
                && remote.models.is_empty()
                && !catalog.models.iter().any(|m| m.source == "codex_cache")
                && slot.binary_path.is_none()
                && self.ensure_enabled(adapter).is_ok()
                && let Some(program) = &binary
                && let Ok(Ok(models)) =
                    timeout(fallback_budget(), codex_models(program, path)).await
            {
                remote.models = models;
            }
            if *adapter == AdapterKind::Antigravity
                && Instant::now() < deadline
                && self.ensure_enabled(adapter).is_ok()
                && let Some(program) = binary
            {
                let mut spec = ManagedCommandSpec::new(program)
                    .arg("models")
                    .env("PATH", path)
                    .stdin(StdioMode::Null);
                for (key, value) in &slot.extra_env {
                    if !is_path_env_key(key) {
                        spec = spec.env(key, value);
                    }
                }
                spec.env_remove.extend_from_slice(&self.env_remove);
                if let Ok(output) = spawn_and_capture(spec.agent(), fallback_budget()).await
                    && output.status.success()
                {
                    for line in String::from_utf8_lossy(&output.stdout).lines() {
                        if let Some((id, label)) = line.split_once('\t')
                            && !id.is_empty()
                            && !id.contains(char::is_whitespace)
                        {
                            let label = label.trim();
                            remote.add(ModelInfo {
                                id: id.into(),
                                label: if label.is_empty() { id } else { label }.into(),
                                source: "agy_models".into(),
                                ..Default::default()
                            });
                            catalog.failure = None;
                        }
                    }
                }
            }
        }
        if !remote.models.is_empty() {
            catalog.models.retain(|m| m.source != "claude_alias");
        }
        for info in remote.models {
            catalog.add(info);
        }
        for info in &mut catalog.models {
            if info.source != "acp" || remote.default_model.as_ref() != Some(&info.id) {
                continue;
            }
            // A session-wide selector is less specific than the CLI's per-model levels.
            if info.reasoning_efforts.is_empty() {
                info.reasoning_efforts.clone_from(&remote.session_efforts);
            }
            if info.default_effort.is_none()
                && let Some(effort) = &remote.default_effort
                && info.reasoning_efforts.contains(effort)
            {
                info.default_effort = Some(effort.clone());
            }
        }
        catalog.default_model = catalog.default_model.or(remote.default_model);
        catalog.default_effort = catalog.default_effort.or(remote.default_effort);
        // OMP's default/plan selector controls planning, not Hitch permissions.
        if *adapter != AdapterKind::Omp {
            catalog.modes = remote.modes;
        }
        catalog
    }
}
