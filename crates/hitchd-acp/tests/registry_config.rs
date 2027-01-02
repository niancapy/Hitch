use async_trait::async_trait;
use hitchd_acp::{
    config::{ConfigError, HitchHomePaths, NodeLocalConfig},
    probe::{DefaultProbeRunner, ProbeCommandOutput, ProbeCommandRunner, ProbeProgram},
    registry::{NodeAgentRegistry, RegistryError},
};
use hitchd_protocol::{
    AdapterKind, AgentAuthState, AgentOpensAs, NodeId, NodeSettingsPatch, NodeSettingsPatchParams,
    QuotaHealthState,
};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Barrier},
    time::{Duration, SystemTime},
};
use tempfile::tempdir;

fn example() -> NodeLocalConfig {
    toml::from_str(include_str!(
        "../../../docs/examples/node.local.example.toml"
    ))
    .unwrap()
}

fn request(revision: u64, patch: NodeSettingsPatch) -> NodeSettingsPatchParams {
    NodeSettingsPatchParams {
        target_node_id: NodeId("node-linux-devbox".into()),
        expected_revision: revision,
        patch,
    }
}

#[test]
fn scrollback_bounds_apply_to_load_and_atomic_updates() {
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path());
    let mut config = example();
    for limit in [4096, 67_108_864] {
        config.terminal_and_surface.scrollback_ring_bytes = limit;
        config.save_atomic(&home).unwrap();
        assert_eq!(NodeLocalConfig::load_or_default(&home).unwrap(), config);
    }
    for rejected in [0, 4095, 67_108_865] {
        let original = fs::read(home.node_local_toml()).unwrap();
        config.terminal_and_surface.scrollback_ring_bytes = rejected;
        assert!(matches!(
            config.save_atomic(&home),
            Err(ConfigError::InvalidScrollback)
        ));
        assert_eq!(fs::read(home.node_local_toml()).unwrap(), original);
        fs::write(home.node_local_toml(), toml::to_string(&config).unwrap()).unwrap();
        assert!(matches!(
            NodeAgentRegistry::load(home.clone()),
            Err(ConfigError::InvalidScrollback)
        ));
    }
}

#[test]
fn v2_config_defaults_to_chat_and_keeps_acp_arguments_local() {
    let legacy = r#"
        config_revision = 7
        node_id = "node-linux-devbox"
        display_name = "Dev"
        listen_addr = "127.0.0.1:9400"
        worktree_root = "worktrees"
        [budget_and_safety]
        daily_api_cap_usd = 15.0
        enable_os_sandbox = false
        auto_allow_command_prefixes = []
        [agents.codex]
        enabled = true
        args = ["--acp"]
        [[agents.custom_acp]]
        slot_id = "local"
        label = "Local"
        command = "local-tool"
        enabled = true
        [ssh_preferences]
        auto_scan_ssh_config = true
        use_control_master_mux = true
        auto_install_remote_service = true
    "#;
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path());
    fs::write(home.node_local_toml(), legacy).unwrap();
    let registry = NodeAgentRegistry::load(home.clone()).unwrap();
    let config = registry.config();
    let terminal = &config.terminal_and_surface;
    assert_eq!(terminal.default_shell, "");
    assert!(terminal.default_shell_args.is_empty());
    assert_eq!(terminal.scrollback_ring_bytes, 2_097_152);
    assert_eq!(terminal.exited_retention_secs, 3600);
    let slots = registry.all_slot_configs();
    assert_eq!(slots.len(), 7);
    assert!(matches!(
        registry.ensure_enabled(&AdapterKind::Omp),
        Err(RegistryError::AdapterDisabled(AdapterKind::Omp))
    ));
    for slot in slots {
        assert_eq!(slot.opens_as, AgentOpensAs::FollowDefault);
        assert_eq!(slot.tui_command, None);
        assert!(slot.tui_extra_args.is_empty());
    }
    use serde_json::json;
    for (revision, changes, command) in [
        (
            7,
            json!({"opens_as":"terminal","tui_command":"demo","tui_extra_args":["-v"]}),
            Some("demo"),
        ),
        (8, json!({}), Some("demo")),
        (9, json!({"tui_command":null,"tui_extra_args":[]}), None),
    ] {
        let mut updates = Vec::new();
        for adapter in [
            json!({"slot":"codex"}),
            json!({"slot":"custom_acp","slot_id":"local"}),
        ] {
            let mut update = changes.clone();
            update["adapter"] = adapter;
            updates.push(update);
        }
        let patch = serde_json::from_value(json!({"agent_configs":updates})).unwrap();
        registry.patch_settings(request(revision, patch)).unwrap();
        let saved = NodeLocalConfig::load_or_default(&home).unwrap();
        assert_eq!(*registry.config(), saved);
        assert_eq!(saved.agents.codex.args, ["--acp"]);
        let slots = registry.enabled_adapters();
        assert_eq!(slots.len(), 2);
        for slot in slots {
            assert_eq!(slot.opens_as, AgentOpensAs::Terminal);
            assert_eq!(slot.tui_command.as_deref(), command);
            if revision == 9 {
                assert!(slot.tui_extra_args.is_empty());
            } else {
                assert_eq!(slot.tui_extra_args, ["-v"]);
            }
        }
    }
}

#[test]
fn example_and_home_paths_round_trip() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    let home = HitchHomePaths::new(root);
    assert_eq!(home.node_local_toml(), root.join("node.local.toml"));
    assert_eq!(home.state_sqlite(), root.join("state.sqlite"));
    assert_eq!(home.extensions_dir(), root.join("runtimes/extensions"));
    assert_eq!(
        home.builtin_pi_agent_dir(),
        root.join("runtimes/pi/agent-dir")
    );
    assert_eq!(home.worktrees_dir(), root.join("worktrees"));
    assert_eq!(home.mind_dir(), root.join("mind"));

    let config = example();
    assert_eq!(config.config_revision, 1);
    assert_eq!(config.node_id, "node-linux-devbox");
    assert_eq!(config.display_name, "Linux 开发机");
    assert_eq!(config.listen_addr, "127.0.0.1:9400");
    assert_eq!(config.worktree_root, "~/.hitch/worktrees");
    let safety = &config.budget_and_safety;
    assert_eq!(safety.daily_api_cap_usd, 15.0);
    assert!(!safety.enable_os_sandbox);
    assert_eq!(
        safety.auto_allow_command_prefixes,
        [
            "cargo check",
            "cargo test",
            "pnpm -r typecheck",
            "pnpm verify",
            "git status",
            "git diff"
        ]
    );
    let agents = &config.agents;
    assert!(agents.codex.enabled && agents.antigravity.enabled && agents.claude.enabled);
    assert_eq!(agents.codex.binary_path.as_deref(), Some(""));
    assert_eq!(agents.codex.default_model.as_deref(), Some(""));
    assert_eq!(agents.codex.default_effort.as_deref(), Some("high"));
    assert_eq!(agents.antigravity.binary_path.as_deref(), Some("agy"));
    assert_eq!(
        agents.antigravity.default_model.as_deref(),
        Some("gemini-4-neon")
    );
    assert_eq!(agents.claude.binary_path.as_deref(), Some(""));
    assert!(agents.builtin_pi.enabled && agents.system_pi.enabled);
    assert_eq!(
        agents.builtin_pi.default_provider.as_deref(),
        Some("anthropic")
    );
    assert_eq!(
        agents.builtin_pi.default_model.as_deref(),
        Some("claude-sonnet-4-5")
    );
    assert_eq!(agents.builtin_pi.default_effort.as_deref(), Some("medium"));
    assert_eq!(agents.system_pi.binary_path.as_deref(), Some("pi"));
    assert_eq!(agents.system_pi.default_model.as_deref(), Some(""));
    assert_eq!(agents.custom_acp.len(), 1);
    let custom = &agents.custom_acp[0];
    assert_eq!(custom.slot_id, "opencode-local");
    assert_eq!(custom.label, "OpenCode ACP");
    assert!(!custom.enabled);
    assert_eq!(custom.command, "opencode");
    assert_eq!(custom.args, ["acp"]);
    assert!(custom.extra_env.is_empty());
    let ssh = &config.ssh_preferences;
    assert!(
        ssh.auto_scan_ssh_config && ssh.use_control_master_mux && ssh.auto_install_remote_service
    );
    config.save_atomic(&home).unwrap();
    assert_eq!(NodeLocalConfig::load_or_default(&home).unwrap(), config);
}

#[test]
fn conflict_replacement_and_failed_persist_preserve_consistency() {
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path());
    example().save_atomic(&home).unwrap();
    let registry = NodeAgentRegistry::load(home.clone()).unwrap();
    let path = home.node_local_toml();
    let original = fs::read(&path).unwrap();
    let patch = NodeSettingsPatch {
        external_skill_sync: None,
        display_name: Some("node B".into()),
        worktree_root: Some("other".into()),
        daily_api_cap_usd: Some(2.5),
        enable_os_sandbox: Some(true),
        auto_allow_command_prefixes: Some(vec!["cargo check".into()]),
        agent_configs: None,
    };
    assert!(matches!(
        registry.patch_settings(request(0, patch.clone())),
        Err(ConfigError::RevisionConflict {
            expected: 0,
            actual: 1
        })
    ));
    let mut wrong = request(1, patch.clone());
    wrong.target_node_id = NodeId("another-node".into());
    assert!(matches!(
        registry.patch_settings(wrong),
        Err(ConfigError::WrongNode)
    ));
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(*registry.config(), example());
    for revision in 1..=4 {
        let next = registry
            .patch_settings(request(revision, patch.clone()))
            .unwrap();
        assert_eq!(next.config_revision, revision + 1);
        assert_eq!(*next, NodeLocalConfig::load_or_default(&home).unwrap());
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
    }
    let snapshot = registry.build_settings_snapshot("windows-x64", "2.0", 0.5, vec![]);
    assert_eq!(snapshot.config_revision, 5);
    assert_eq!(snapshot.os_arch, "windows-x64");
    assert_eq!(snapshot.daemon_version, "2.0");
    assert_eq!(snapshot.node_id, NodeId("node-linux-devbox".into()));
    assert_eq!(snapshot.display_name, "node B");
    assert_eq!(snapshot.worktree_root, "other");
    assert_eq!(snapshot.daily_api_cap_usd, 2.5);
    assert_eq!(snapshot.today_api_spent_usd, 0.5);
    assert!(snapshot.enable_os_sandbox);
    assert_eq!(snapshot.auto_allow_command_prefixes, ["cargo check"]);
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(matches!(
        registry.patch_settings(request(5, patch)),
        Err(ConfigError::Io(_))
    ));
    assert_eq!(registry.config().config_revision, 5);
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
}

#[test]
fn competing_patches_publish_one_revision() {
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path());
    let registry = Arc::new(NodeAgentRegistry::new(home.clone(), example()));
    let start = Arc::new(Barrier::new(2));
    let jobs = ["first", "second"].map(|name| {
        let registry = registry.clone();
        let start = start.clone();
        std::thread::spawn(move || {
            start.wait();
            registry.patch_settings(request(
                1,
                NodeSettingsPatch {
                    display_name: Some(name.into()),
                    ..Default::default()
                },
            ))
        })
    });
    let results = jobs.map(|job| job.join().unwrap());
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(results.iter().any(|r| matches!(
        r,
        Err(ConfigError::RevisionConflict {
            expected: 1,
            actual: 2
        })
    )));
    assert_eq!(
        *registry.config(),
        NodeLocalConfig::load_or_default(&home).unwrap()
    );
}

#[test]
fn slot_patch_preserves_omitted_fields_and_persists_explicit_clears() {
    use serde_json::json;
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path());
    let registry = NodeAgentRegistry::new(home.clone(), example());
    for (revision, fields, expected) in [
        (
            1,
            json!({"default_model":"gpt-5","binary_path":"codex","default_effort":"high"}),
            Some("gpt-5"),
        ),
        (2, json!({}), Some("gpt-5")),
        (
            3,
            json!({"default_model":null,"binary_path":"","default_effort":"  "}),
            None,
        ),
    ] {
        let mut slot = json!({"adapter":{"slot":"codex"},"label":"Codex","enabled":true});
        slot.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let patch = serde_json::from_value(json!({"agent_configs":[slot]})).unwrap();
        let config = registry.patch_settings(request(revision, patch)).unwrap();
        assert_eq!(config.config_revision, revision + 1);
        let slot = &config.agents.codex;
        assert_eq!(slot.default_model.as_deref(), expected);
        assert_eq!(slot.default_effort.as_deref(), expected.map(|_| "high"));
        assert_eq!(slot.binary_path.as_deref(), expected.map(|_| "codex"));
        assert_eq!(*config, NodeLocalConfig::load_or_default(&home).unwrap());
    }
}

#[test]
fn hot_disable_preserves_lease_and_private_slot_values() {
    let temp = tempdir().unwrap();
    let mut config = example();
    config.agents.custom_acp[0]
        .extra_env
        .insert("TOKEN".into(), "fixture".into());
    let registry = NodeAgentRegistry::new(HitchHomePaths::new(temp.path()), config);
    let lease = registry.acquire_session(&AdapterKind::Codex).unwrap();
    assert_eq!(registry.active_session_count(), 1);
    assert_eq!(registry.enabled_adapters().len(), 5);
    let mut slots = registry
        .build_settings_snapshot("linux", "2", 0.0, vec![])
        .agent_configs;
    assert_eq!(slots.len(), 7);
    assert_eq!(slots[3].label, "Hitch Agent");
    assert_eq!(slots[4].label, "Pi");
    assert_eq!(slots[6].extra_env["TOKEN"], "[REDACTED]");
    assert!(!serde_json::to_string(&slots).unwrap().contains("fixture"));
    slots[0].enabled = false;
    slots[0].binary_path = Some("new-codex".into());
    slots[0].default_model = Some("new-model".into());
    slots[0].default_effort = Some("low".into());
    slots[6].enabled = true;
    slots[6].binary_path = Some("custom".into());
    registry
        .patch_settings(request(
            1,
            serde_json::from_value(serde_json::json!({
                "agent_configs":[slots.remove(0), slots.pop().unwrap()]
            }))
            .unwrap(),
        ))
        .unwrap();
    assert!(lease.slot.config.enabled);
    assert_eq!(lease.slot.config.default_effort.as_deref(), Some("high"));
    assert_eq!(registry.active_session_count(), 1);
    assert!(matches!(
        registry.ensure_enabled(&AdapterKind::Codex),
        Err(RegistryError::AdapterDisabled(AdapterKind::Codex))
    ));
    assert!(registry.acquire_session(&AdapterKind::Codex).is_err());
    assert!(
        registry
            .enabled_adapters()
            .iter()
            .all(|slot| slot.adapter != AdapterKind::Codex)
    );
    let config = registry.config();
    assert_eq!(
        config.agents.codex.binary_path.as_deref(),
        Some("new-codex")
    );
    assert_eq!(
        config.agents.codex.default_model.as_deref(),
        Some("new-model")
    );
    assert_eq!(config.agents.codex.default_effort.as_deref(), Some("low"));
    assert_eq!(config.agents.custom_acp[0].command, "custom");
    assert_eq!(config.agents.custom_acp[0].extra_env["TOKEN"], "fixture");
    assert_eq!(
        registry.enabled_adapters().last().unwrap().extra_env["TOKEN"],
        "[REDACTED]"
    );
    let saved = NodeLocalConfig::load_or_default(&HitchHomePaths::new(temp.path())).unwrap();
    assert_eq!(saved.agents.custom_acp[0].extra_env["TOKEN"], "fixture");
    assert!(matches!(
        registry.ensure_enabled(&AdapterKind::CustomAcp {
            slot_id: "missing".into()
        }),
        Err(RegistryError::AdapterDisabled(_))
    ));
    drop(lease);
    assert_eq!(registry.active_session_count(), 0);
}

#[test]
fn first_load_persists_identity_and_parse_failure_does_not_reset() {
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path().join("home"));
    let config = NodeLocalConfig::load_or_default(&home).unwrap();
    assert_eq!(config.config_revision, 1);
    assert_eq!(NodeLocalConfig::load_or_default(&home).unwrap(), config);
    assert_eq!(
        *NodeAgentRegistry::load_readonly(home.clone())
            .unwrap()
            .config(),
        config
    );
    fs::write(home.node_local_toml(), "invalid = [").unwrap();
    assert!(matches!(
        NodeAgentRegistry::load_readonly(home.clone()),
        Err(ConfigError::Parse(_))
    ));
    assert!(matches!(
        NodeLocalConfig::load_or_default(&home),
        Err(ConfigError::Parse(_))
    ));
    assert_eq!(
        fs::read_to_string(home.node_local_toml()).unwrap(),
        "invalid = ["
    );
}

fn directory_snapshot(path: &Path) -> BTreeMap<PathBuf, (SystemTime, Vec<u8>)> {
    let mut files = BTreeMap::new();
    let metadata = fs::metadata(path).unwrap();
    let mut content = Vec::new();
    if metadata.is_dir() {
        for item in fs::read_dir(path).unwrap() {
            files.extend(directory_snapshot(&item.unwrap().path()));
        }
    } else {
        content = fs::read(path).unwrap();
    }
    files.insert(path.to_owned(), (metadata.modified().unwrap(), content));
    files
}

#[tokio::test]
async fn hot_disable_blocks_pending_version_and_login_probes() {
    struct DisableOnVersion<'a>(&'a NodeAgentRegistry);

    #[async_trait]
    impl ProbeCommandRunner for DisableOnVersion<'_> {
        async fn run(
            &self,
            _: ProbeProgram<'_>,
            args: &[&str],
            _: Duration,
        ) -> io::Result<ProbeCommandOutput> {
            assert_eq!(args, ["--version"]);
            let mut slots = self.0.enabled_adapters();
            assert_eq!(slots.len(), 2);
            for slot in &mut slots {
                slot.enabled = false;
            }
            self.0
                .patch_settings(request(
                    1,
                    serde_json::from_value(serde_json::json!({"agent_configs":slots})).unwrap(),
                ))
                .unwrap();
            tokio::task::yield_now().await;
            Ok(ProbeCommandOutput {
                exit_code: 0,
                stdout: "codex 1.2.3".into(),
                stderr: String::new(),
            })
        }
    }

    let temp = tempdir().unwrap();
    let mut config = example();
    config.agents = Default::default();
    for slot in [&mut config.agents.codex, &mut config.agents.claude] {
        slot.enabled = true;
        slot.binary_path = Some(
            std::env::current_exe()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        );
    }
    let registry = NodeAgentRegistry::new(HitchHomePaths::new(temp.path()), config);
    let probes = registry
        .probe_all_agents(&DisableOnVersion(&registry), Some(temp.path()))
        .await;
    assert_eq!(registry.config().config_revision, 2);
    for probe in [&probes[0], &probes[2]] {
        assert!(!probe.enabled);
        assert_eq!(probe.auth_state, AgentAuthState::Unknown);
        assert_eq!(probe.version, None);
    }
}

#[tokio::test]
async fn cold_start_probes_get_independent_deadlines() {
    struct ColdCli;
    #[async_trait]
    impl ProbeCommandRunner for ColdCli {
        async fn run(
            &self,
            _: ProbeProgram<'_>,
            args: &[&str],
            _: Duration,
        ) -> io::Result<ProbeCommandOutput> {
            tokio::time::sleep(Duration::from_millis(1600)).await;
            Ok(ProbeCommandOutput {
                exit_code: 0,
                stdout: match args {
                    ["--version"] => "codex 1.2.3",
                    ["login", "status"] => "Logged in",
                    _ => panic!("unexpected probe"),
                }
                .into(),
                stderr: String::new(),
            })
        }
    }
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.codex.binary_path =
        Some(std::env::current_exe().unwrap().to_str().unwrap().into());
    let registry = NodeAgentRegistry::new(home, config);
    let results = registry.probe_all_agents(&ColdCli, Some(temp.path())).await;
    assert_eq!(
        results[0].auth_state,
        AgentAuthState::Ready,
        "{:?}",
        results[0]
    );
    assert_eq!(results[0].version.as_deref(), Some("1.2.3"));
}

#[tokio::test]
async fn first_start_persists_only_usable_slots_once() {
    struct Installed;
    #[async_trait]
    impl ProbeCommandRunner for Installed {
        async fn run(
            &self,
            program: ProbeProgram<'_>,
            _: &[&str],
            _: Duration,
        ) -> io::Result<ProbeCommandOutput> {
            Ok(ProbeCommandOutput {
                exit_code: if program.isolated_agent_dir.is_some() {
                    0
                } else {
                    1
                },
                stdout: "1.2.3".into(),
                stderr: String::new(),
            })
        }
    }
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path());
    let bin = temp.path().join("runtimes/pi/node_modules/.bin");
    fs::create_dir_all(&bin).unwrap();
    fs::copy(
        std::env::current_exe().unwrap(),
        bin.join(format!("pi{}", std::env::consts::EXE_SUFFIX)),
    )
    .unwrap();
    fs::create_dir_all(home.builtin_pi_agent_dir()).unwrap();
    fs::write(
        home.builtin_pi_agent_dir().join("auth.json"),
        r#"{"openai":{"type":"api_key","key":"fixture"}}"#,
    )
    .unwrap();
    let probes = NodeLocalConfig::initialize(&home, &Installed)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(probes.iter().filter(|p| p.enabled).count(), 1);
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    assert!(config.agents.builtin_pi.enabled);
    if let Ok(host) = std::env::var(if cfg!(windows) {
        "COMPUTERNAME"
    } else {
        "HOSTNAME"
    }) && !host.trim().is_empty()
    {
        assert_eq!(config.display_name, host.trim());
    }
    config.agents.builtin_pi.enabled = false;
    config.save_atomic(&home).unwrap();
    assert!(
        NodeLocalConfig::initialize(&home, &Installed)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(NodeLocalConfig::load_or_default(&home).unwrap(), config);
}

struct MockRunner {
    started: tokio::sync::Barrier,
    managed: PathBuf,
}

#[async_trait]
impl ProbeCommandRunner for MockRunner {
    async fn run(
        &self,
        program: ProbeProgram<'_>,
        args: &[&str],
        timeout: Duration,
    ) -> io::Result<ProbeCommandOutput> {
        assert_eq!(timeout, Duration::from_secs(3));
        let name = program.path.file_stem().unwrap().to_str().unwrap();
        if name == "managed" {
            assert_eq!(program.isolated_agent_dir, Some(self.managed.as_path()));
        } else {
            assert!(program.isolated_agent_dir.is_none());
        }
        if args == ["login", "status"] {
            assert_eq!(name, "codex");
            return Ok(ProbeCommandOutput {
                exit_code: 0,
                stdout: "Logged in".into(),
                stderr: String::new(),
            });
        }
        assert_eq!(args, ["--version"]);
        self.started.wait().await;
        let (exit_code, stdout, stderr) = match name {
            "codex" => (0, "codex-cli 1.2.3\n", ""),
            "agy" => return Err(io::ErrorKind::TimedOut.into()),
            "claude" => (1, "", "Not logged in. token=fixture"),
            "managed" => (0, "v4.5.6", ""),
            "system" => (0, "", "pi 2.0.0"),
            "custom" => (
                1,
                "",
                r#"{"error":"rate_limit","reset_at_ms":1900000000000}"#,
            ),
            _ => panic!("unexpected executable"),
        };
        Ok(ProbeCommandOutput {
            exit_code,
            stdout: stdout.into(),
            stderr: stderr.into(),
        })
    }
}

#[tokio::test]
async fn parallel_probes_keep_pi_isolated_and_never_write_host_skills() {
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path().join("hitch"));
    let managed = home.builtin_pi_agent_dir();
    fs::create_dir_all(&managed).unwrap();
    fs::write(managed.join("models.json"), r#"{"providers":{"local":{"apiKey":"fixture","baseUrl":"http://localhost","api":"messages","models":[{"id":"small"}]}}}"#).unwrap();
    let host = temp.path().join(".pi/agent");
    for name in ["skill-a", "skill-b"] {
        let folder = host.join("skills").join(name);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("SKILL.md"), name).unwrap();
    }
    fs::create_dir(host.join("skills/other")).unwrap();
    let before = directory_snapshot(&host);
    let mut config = example();
    let executable = |name: &str| {
        let path = temp
            .path()
            .join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        fs::copy(std::env::current_exe().unwrap(), &path).unwrap();
        path.to_str().unwrap().to_owned()
    };
    let agents = &mut config.agents;
    agents.codex.binary_path = Some(executable("codex"));
    agents.antigravity.binary_path = Some(executable("agy"));
    agents.claude.binary_path = Some(executable("claude"));
    agents.builtin_pi.binary_path = Some(executable("managed"));
    agents.system_pi.binary_path = Some(executable("system"));
    agents.custom_acp[0].command = executable("custom");
    agents.custom_acp[0].enabled = true;
    let mut missing = agents.custom_acp[0].clone();
    missing.slot_id = "missing".into();
    missing.command = temp.path().join("missing").to_str().unwrap().into();
    agents.custom_acp.push(missing);
    let mut disabled = agents.custom_acp[0].clone();
    disabled.slot_id = "disabled".into();
    disabled.command = executable("disabled");
    disabled.enabled = false;
    agents.custom_acp.push(disabled);
    let registry = NodeAgentRegistry::new(home, config);
    assert_eq!(
        registry
            .ensure_enabled(&AdapterKind::BuiltinPi)
            .unwrap()
            .isolated_agent_dir
            .as_ref(),
        Some(&managed)
    );
    assert!(
        registry
            .ensure_enabled(&AdapterKind::SystemPi)
            .unwrap()
            .isolated_agent_dir
            .is_none()
    );
    let runner = MockRunner {
        started: tokio::sync::Barrier::new(6),
        managed,
    };
    let probes = tokio::time::timeout(
        Duration::from_secs(3),
        registry.probe_all_agents(&runner, Some(&host)),
    )
    .await
    .unwrap();
    assert_eq!(probes.len(), 9);
    assert_eq!(probes[5].adapter, AdapterKind::Omp);
    assert!(!probes[5].enabled);
    assert_eq!(probes[0].adapter, AdapterKind::Codex);
    assert_eq!(probes[0].version.as_deref(), Some("1.2.3"));
    assert_eq!(probes[0].auth_state, AgentAuthState::Ready);
    assert!(
        probes[0]
            .detail_note
            .as_deref()
            .unwrap()
            .contains("codex-acp")
    );
    assert!(
        probes[2]
            .detail_note
            .as_deref()
            .unwrap()
            .contains("claude-agent-acp")
    );
    assert_eq!(probes[0].quota_state, QuotaHealthState::Healthy);
    assert!(probes[1].binary_found);
    assert!(
        probes[1]
            .detail_note
            .as_ref()
            .unwrap()
            .contains("timed out")
    );
    assert!(matches!(
        probes[2].auth_state,
        AgentAuthState::MissingCredentials { .. }
    ));
    assert_eq!(probes[3].auth_state, AgentAuthState::Ready);
    assert_eq!(probes[3].version.as_deref(), Some("4.5.6"));
    assert_eq!(probes[4].adapter, AdapterKind::SystemPi);
    assert_eq!(probes[4].version.as_deref(), Some("2.0.0"));
    assert!(
        probes[4]
            .detail_note
            .as_ref()
            .unwrap()
            .contains("Detected 2 local skills")
    );
    assert!(matches!(
        probes[6].quota_state,
        QuotaHealthState::Cooldown {
            reset_at_ms: 1900000000000,
            ..
        }
    ));
    assert!(!probes[7].binary_found);
    assert!(probes[7].resolved_path.is_none());
    assert!(!probes[8].enabled && probes[8].binary_found);
    assert!(probes[8].version.is_none() && probes[8].detail_note.is_none());
    assert_eq!(directory_snapshot(&host), before);
    let snapshot = registry.build_settings_snapshot("linux", "2", 0.0, probes.clone());
    assert_eq!(snapshot.agent_probes, probes);
    assert_eq!(snapshot.builtin_pi_providers[0].name, "local");
    assert_eq!(snapshot.builtin_pi_providers[0].models, ["small"]);
    assert!(snapshot.builtin_pi_providers[0].has_api_key);
    assert!(
        !serde_json::to_string(&snapshot)
            .unwrap()
            .contains("fixture")
    );
}

#[tokio::test]
async fn default_runner_executes_local_fixture_without_a_shell() {
    let path = std::env::current_exe().unwrap();
    let program = ProbeProgram {
        path: &path,
        isolated_agent_dir: None,
        path_env: None,
    };
    let result = DefaultProbeRunner
        .run(program, &["--list"], Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(result.exit_code, 0);
    assert!(result.stdout.contains("example_and_home_paths_round_trip"));

    let temp = tempdir().unwrap();
    let node = which::which("node").unwrap();
    let isolated = ProbeProgram {
        path: &node,
        isolated_agent_dir: Some(temp.path()),
        path_env: None,
    };
    let env = DefaultProbeRunner
        .run(
            isolated,
            &["-e", "console.log(process.env.PI_CODING_AGENT_DIR)"],
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    assert_eq!(env.exit_code, 0);
    assert_eq!(Path::new(env.stdout.trim()), temp.path());
    let result = DefaultProbeRunner
        .run(
            isolated,
            &["-e", "setTimeout(() => {}, 10000)"],
            Duration::from_millis(100),
        )
        .await;
    assert!(matches!(result, Err(error) if error.kind() == io::ErrorKind::TimedOut));
}

#[test]
fn legacy_skill_defaults_patch_omission_and_restart() {
    use hitchd_protocol::{ExternalSkillSync, ExternalSkillTarget::*};
    let tmp = tempdir().unwrap();
    let home = HitchHomePaths::new(tmp.path());
    let config = example();
    let revision = config.config_revision;
    assert!(!config.external_skill_sync.enabled);
    assert_eq!(config.external_skill_sync.targets, [Shared]);
    let registry = NodeAgentRegistry::new(home.clone(), config);
    let sync = ExternalSkillSync {
        enabled: true,
        targets: vec![Codex, Omp, Claude, Antigravity],
    };
    registry
        .patch_settings(request(
            revision,
            NodeSettingsPatch {
                external_skill_sync: Some(sync.clone()),
                ..Default::default()
            },
        ))
        .unwrap();
    registry
        .patch_settings(request(revision + 1, Default::default()))
        .unwrap();
    assert!(matches!(
        registry.patch_settings(request(revision, Default::default())),
        Err(ConfigError::RevisionConflict { .. })
    ));
    assert_eq!(registry.config().external_skill_sync, sync);
    assert_eq!(
        NodeLocalConfig::load_or_default(&home)
            .unwrap()
            .external_skill_sync,
        sync
    );
}
