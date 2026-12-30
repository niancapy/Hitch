use async_trait::async_trait;
use hitchd_acp::{
    config::{HitchHomePaths, NodeLocalConfig},
    env_path::{
        build_hydrated_path_from, hydrated_path, refresh_hydrated_path, resolve_executable,
    },
    probe::{ProbeCommandOutput, ProbeCommandRunner, ProbeEnvContext, ProbeProgram},
    quirks::AdapterQuirkHandler,
    registry::NodeAgentRegistry,
};
use hitchd_protocol::{AdapterKind, AgentAuthState, PermissionMode};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tempfile::tempdir;

fn make_fake_executable(dir: &Path, base_name: &str) -> PathBuf {
    fs::create_dir_all(dir).unwrap();
    #[cfg(windows)]
    let path = dir.join(format!("{base_name}.cmd"));
    #[cfg(unix)]
    let path = dir.join(base_name);

    #[cfg(windows)]
    fs::write(&path, "@echo off\r\necho ok\r\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(&path, "#!/bin/sh\necho ok\n").unwrap();
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).unwrap();
    }
    path
}

#[test]
fn minimal_gui_path_hydrates_extra_dirs_and_resolves_clis() {
    let temp = tempdir().unwrap();
    let fake_home = temp.path().join("home");
    let local_bin = fake_home.join(".local/bin");
    let cargo_bin = fake_home.join(".cargo/bin");
    let volta_bin = fake_home.join(".volta/bin");
    let nvm_old = fake_home.join(".nvm/versions/node/v18.20.0/bin");
    let nvm_latest = fake_home.join(".nvm/versions/node/v22.14.0/bin");
    let extra_shell_dir = temp.path().join("homebrew/bin");

    let codex_path = make_fake_executable(&local_bin, "codex");
    let agy_path = make_fake_executable(&extra_shell_dir, "agy");
    let pi_path = make_fake_executable(&cargo_bin, "pi");
    let _old_npx = make_fake_executable(&nvm_old, "npx");
    let latest_npx = make_fake_executable(&nvm_latest, "npx");
    let claude_alt = make_fake_executable(&volta_bin, "claude-code");

    // Simulate macOS GUI launch with minimal PATH="/usr/bin:/bin".
    let minimal_base = if cfg!(windows) {
        r"C:\Windows\System32"
    } else {
        "/usr/bin:/bin"
    };
    let shell_path = extra_shell_dir.to_string_lossy().into_owned();
    let hydrated = build_hydrated_path_from(
        Some(minimal_base),
        Some(&shell_path),
        Some(&fake_home),
        None,
        None,
    );

    assert_eq!(resolve_executable(&["codex"], &hydrated), Some(codex_path));
    assert_eq!(
        resolve_executable(&["agy", "antigravity"], &hydrated),
        Some(agy_path)
    );
    assert_eq!(resolve_executable(&["pi"], &hydrated), Some(pi_path));
    assert_eq!(
        resolve_executable(&["claude", "claude-code"], &hydrated),
        Some(claude_alt)
    );

    // On Unix, NVM latest version dir is automatically discovered from fake_home.
    #[cfg(unix)]
    assert_eq!(resolve_executable(&["npx"], &hydrated), Some(latest_npx));
    #[cfg(windows)]
    {
        // On Windows, verify APPDATA\npm and LOCALAPPDATA\Programs\Antigravity\bin hydration too.
        let _ = latest_npx;
        let appdata = temp.path().join("AppData/Roaming");
        let local_appdata = temp.path().join("AppData/Local");
        let npm_npx = make_fake_executable(&appdata.join("npm"), "npx");
        let win_agy = make_fake_executable(
            &local_appdata.join("Programs/Antigravity/bin"),
            "antigravity",
        );
        // Also plant a non-executable POSIX shell script `npx` without extension; Windows must skip it.
        fs::write(appdata.join("npm/npx"), "#!/bin/sh\necho posix\n").unwrap();
        let win_hydrated = build_hydrated_path_from(
            Some(minimal_base),
            None,
            Some(&fake_home),
            Some(&appdata),
            Some(&local_appdata),
        );
        assert_eq!(resolve_executable(&["npx"], &win_hydrated), Some(npm_npx));
        assert_eq!(
            resolve_executable(&["agy", "antigravity"], &win_hydrated),
            Some(win_agy)
        );
    }

    // Existing PATH priority and deduplication are strictly preserved.
    let override_dir = temp.path().join("override-first");
    let override_codex = make_fake_executable(&override_dir, "codex");
    let sep = if cfg!(windows) { ";" } else { ":" };
    let base_with_dup = format!(
        "{}{sep}{}{sep}{}",
        override_dir.display(),
        local_bin.display(),
        override_dir.display()
    );
    let merged = build_hydrated_path_from(
        Some(&base_with_dup),
        Some(&shell_path),
        Some(&fake_home),
        None,
        None,
    );
    assert_eq!(
        resolve_executable(&["codex"], &merged),
        Some(override_codex)
    );
    let entries: Vec<PathBuf> = std::env::split_paths(&merged).collect();
    let count = entries.iter().filter(|p| *p == &override_dir).count();
    assert_eq!(count, 1, "duplicate PATH entries must be deduplicated");

    // Process cache APIs are callable and return non-empty PATH.
    assert!(!hydrated_path().is_empty());
    assert!(!refresh_hydrated_path().is_empty());
}

struct SmartMockRunner {
    calls: Mutex<Vec<(String, Vec<String>)>>,
    responses: BTreeMap<(String, String), io::Result<ProbeCommandOutput>>,
}

impl SmartMockRunner {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            responses: BTreeMap::new(),
        }
    }

    fn insert(
        &mut self,
        stem: &str,
        args: &str,
        exit_code: i32,
        stdout: &str,
        stderr: &str,
    ) {
        self.responses.insert(
            (stem.to_ascii_lowercase(), args.to_owned()),
            Ok(ProbeCommandOutput {
                exit_code,
                stdout: stdout.into(),
                stderr: stderr.into(),
            }),
        );
    }
}

#[async_trait]
impl ProbeCommandRunner for SmartMockRunner {
    async fn run(
        &self,
        program: ProbeProgram<'_>,
        args: &[&str],
        _timeout: Duration,
    ) -> io::Result<ProbeCommandOutput> {
        let stem = program
            .path
            .file_stem()
            .unwrap()
            .to_string_lossy()
            .to_ascii_lowercase();
        let arg_key = args.join(" ");
        self.calls
            .lock()
            .unwrap()
            .push((stem.clone(), args.iter().map(|s| (*s).to_owned()).collect()));
        match self.responses.get(&(stem, arg_key)) {
            Some(Ok(out)) => Ok(ProbeCommandOutput {
                exit_code: out.exit_code,
                stdout: out.stdout.clone(),
                stderr: out.stderr.clone(),
            }),
            Some(Err(err)) => Err(io::Error::new(err.kind(), err.to_string())),
            None => Ok(ProbeCommandOutput {
                exit_code: 1,
                stdout: String::new(),
                stderr: "unmocked".into(),
            }),
        }
    }
}

#[tokio::test]
async fn smart_probe_detects_multi_candidates_global_bridges_and_readonly_auth() {
    let temp = tempdir().unwrap();
    let hitch_root = temp.path().join("hitch");
    let fake_home = temp.path().join("user-home");
    let bin_dir = fake_home.join(".local/bin");

    let codex_bin = make_fake_executable(&bin_dir, "codex");
    let _codex_acp = make_fake_executable(&bin_dir, "codex-acp");
    let claude_bin = make_fake_executable(&bin_dir, "claude-code");
    let _claude_acp = make_fake_executable(&bin_dir, "claude-agent-acp");
    let agy_bin = make_fake_executable(&bin_dir, "antigravity");
    let pi_bin = make_fake_executable(&bin_dir, "pi");

    // Seed read-only auth traces in fake_home (NEVER touches real user home or ~/.pi/agent).
    fs::create_dir_all(fake_home.join(".codex")).unwrap();
    fs::write(
        fake_home.join(".codex/auth.json"),
        r#"{"tokens":{"access_token":"dummy-token"}}"#,
    )
    .unwrap();
    fs::create_dir_all(fake_home.join(".claude")).unwrap();
    fs::write(
        fake_home.join(".claude/.credentials.json"),
        r#"{"claudeAiOauth":{"accessToken":"dummy"}}"#,
    )
    .unwrap();
    fs::create_dir_all(fake_home.join(".gemini")).unwrap();
    fs::write(
        fake_home.join(".gemini/oauth_creds.json"),
        r#"{"access_token":"dummy"}"#,
    )
    .unwrap();
    let host_pi = fake_home.join(".pi/agent");
    fs::create_dir_all(host_pi.join("skills/alpha")).unwrap();
    fs::write(host_pi.join("skills/alpha/SKILL.md"), "alpha").unwrap();
    fs::write(
        host_pi.join("models.json"),
        r#"{"providers":{"openai":{"apiKey":"dummy","baseUrl":"http://localhost","api":"openai","models":[{"id":"m1"}]}}}"#,
    )
    .unwrap();

    let home = HitchHomePaths::new(&hitch_root);
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.codex.binary_path = None;
    config.agents.claude.enabled = true;
    config.agents.claude.binary_path = None;
    config.agents.antigravity.enabled = true;
    config.agents.antigravity.binary_path = None;
    config.agents.system_pi.enabled = true;
    config.agents.system_pi.binary_path = None;
    config.agents.builtin_pi.enabled = false;

    let registry = NodeAgentRegistry::new(home, config);

    let mut runner = SmartMockRunner::new();
    runner.insert("codex", "--version", 0, "codex-cli 0.42.1", "");
    // Simulate codex login status exiting non-zero/unknown, so ~/.codex/auth.json fallback resolves Ready.
    runner.insert("codex", "login status", 2, "", "unknown subcommand");
    runner.insert("claude-code", "--version", 0, "claude-code 2.1.0", "");
    runner.insert("claude-code", "auth status", 2, "", "unsupported flag");
    runner.insert("antigravity", "--version", 0, "antigravity 1.9.3", "");
    runner.insert("pi", "--version", 0, "pi 3.4.5", "");

    // Hydrated PATH contains only bin_dir (NO npx present!), proving global codex-acp / claude-agent-acp suffice.
    let hydrated = bin_dir.to_string_lossy().into_owned();
    let ctx = ProbeEnvContext {
        hydrated_path: hydrated,
        user_home: Some(fake_home.clone()),
        host_pi_dir: Some(host_pi.clone()),
        env_overrides: BTreeMap::new(),
    };

    let probes = registry.probe_all_agents_with_context(&runner, &ctx).await;

    let codex = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Codex)
        .unwrap();
    assert!(codex.binary_found);
    assert_eq!(
        codex.resolved_path.as_deref(),
        Some(codex_bin.to_string_lossy().as_ref())
    );
    assert_eq!(codex.version.as_deref(), Some("0.42.1"));
    assert_eq!(codex.auth_state, AgentAuthState::Ready, "{codex:?}");

    let claude = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Claude)
        .unwrap();
    assert!(claude.binary_found);
    assert_eq!(
        claude.resolved_path.as_deref(),
        Some(claude_bin.to_string_lossy().as_ref())
    );
    assert_eq!(claude.version.as_deref(), Some("2.1.0"));
    assert_eq!(claude.auth_state, AgentAuthState::Ready, "{claude:?}");

    let agy = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Antigravity)
        .unwrap();
    assert!(agy.binary_found);
    assert_eq!(
        agy.resolved_path.as_deref(),
        Some(agy_bin.to_string_lossy().as_ref())
    );
    assert_eq!(agy.version.as_deref(), Some("1.9.3"));
    assert_eq!(agy.auth_state, AgentAuthState::Ready, "{agy:?}");

    let pi = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::SystemPi)
        .unwrap();
    assert!(pi.binary_found);
    assert_eq!(
        pi.resolved_path.as_deref(),
        Some(pi_bin.to_string_lossy().as_ref())
    );
    assert_eq!(pi.version.as_deref(), Some("3.4.5"));
    assert_eq!(pi.auth_state, AgentAuthState::Ready, "{pi:?}");
}

#[test]
fn quirks_command_injects_hydrated_path_into_spawn_env() {
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.antigravity.enabled = true;
    config.agents.antigravity.binary_path = Some("agy".into());
    let registry = NodeAgentRegistry::new(home, config);
    let lease = registry.acquire_session(&AdapterKind::Antigravity).unwrap();
    let handler = AdapterQuirkHandler::new(hitchd_acp::AcpSessionConfig {
        adapter: AdapterKind::Antigravity,
        workspace_root: temp.path().to_path_buf(),
        permission_mode: PermissionMode::Ask,
        is_trusted_worktree: true,
        model: None,
        effort: None,
        extra_args: vec![],
        os_sandbox: hitchd_acp::process_cage::OsSandboxPolicy::Disabled,
        mcp_servers: vec![],
    });
    let spec = handler.build_command_for_test(&lease).unwrap();
    assert!(
        spec.env.contains_key(std::ffi::OsStr::new("PATH")),
        "quirks command must inject hydrated PATH into child environment"
    );
}

#[test]
fn quirks_command_resolves_binary_against_slot_extra_env_path() {
    let temp = tempdir().unwrap();
    let custom_bin = temp.path().join("custom-bin");
    let expected_agy = make_fake_executable(&custom_bin, "agy");
    let expected_bridge = make_fake_executable(&custom_bin, "codex-acp");

    let home = HitchHomePaths::new(temp.path().join("hitch"));
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.antigravity.enabled = true;
    config.agents.antigravity.binary_path = None;
    config
        .agents
        .antigravity
        .extra_env
        .insert("PATH".into(), custom_bin.to_string_lossy().into_owned());
    config.agents.codex.enabled = true;
    config.agents.codex.binary_path = None;
    config
        .agents
        .codex
        .extra_env
        .insert("PATH".into(), custom_bin.to_string_lossy().into_owned());

    let registry = NodeAgentRegistry::new(home, config);

    let agy_lease = registry.acquire_session(&AdapterKind::Antigravity).unwrap();
    let agy_handler = AdapterQuirkHandler::new(hitchd_acp::AcpSessionConfig {
        adapter: AdapterKind::Antigravity,
        workspace_root: temp.path().to_path_buf(),
        permission_mode: PermissionMode::Ask,
        is_trusted_worktree: true,
        model: None,
        effort: None,
        extra_args: vec![],
        os_sandbox: hitchd_acp::process_cage::OsSandboxPolicy::Disabled,
        mcp_servers: vec![],
    });
    let agy_spec = agy_handler.build_command_for_test(&agy_lease).unwrap();
    assert_eq!(
        PathBuf::from(&agy_spec.program),
        expected_agy,
        "quirks must resolve agy using slot extra_env PATH, not before applying extra_env"
    );

    let codex_lease = registry.acquire_session(&AdapterKind::Codex).unwrap();
    let codex_handler = AdapterQuirkHandler::new(hitchd_acp::AcpSessionConfig {
        adapter: AdapterKind::Codex,
        workspace_root: temp.path().to_path_buf(),
        permission_mode: PermissionMode::Ask,
        is_trusted_worktree: true,
        model: None,
        effort: None,
        extra_args: vec![],
        os_sandbox: hitchd_acp::process_cage::OsSandboxPolicy::Disabled,
        mcp_servers: vec![],
    });
    let codex_spec = codex_handler.build_command_for_test(&codex_lease).unwrap();
    assert_eq!(
        PathBuf::from(&codex_spec.program),
        expected_bridge,
        "quirks must resolve codex-acp using slot extra_env PATH"
    );
}

#[tokio::test]
async fn pi_rpc_resolves_system_pi_from_effective_path_not_bare_which() {
    use hitchd_acp::permission_broker::{
        PiPermissionDecider, PiPermissionDecision, PiPermissionRequest,
    };
    use hitchd_acp::pi_rpc::PiRpcTransport;
    use std::sync::Arc;

    struct DenyAll;
    #[async_trait]
    impl PiPermissionDecider for DenyAll {
        async fn decide(&self, _: PiPermissionRequest) -> PiPermissionDecision {
            PiPermissionDecision {
                approved: false,
                reason: Some("test".into()),
            }
        }
    }

    let temp = tempdir().unwrap();
    let isolated_bin = temp.path().join("isolated-pi-bin");
    fs::create_dir_all(&isolated_bin).unwrap();
    // Create a minimal fake `pi` executable ONLY in `isolated_bin` (never on process PATH).
    let marker_file = temp.path().join("pi-spawned-from-effective-path.txt");
    #[cfg(windows)]
    {
        let script = format!(
            "@echo off\r\necho spawned>\"{}\"\r\nexit /b 0\r\n",
            marker_file.display()
        );
        fs::write(isolated_bin.join("pi.cmd"), script).unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let script = format!(
            "#!/bin/sh\necho spawned > \"{}\"\nexit 0\n",
            marker_file.display()
        );
        let pi_path = isolated_bin.join("pi");
        fs::write(&pi_path, script).unwrap();
        fs::set_permissions(&pi_path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let home = HitchHomePaths::new(temp.path().join("hitch"));
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.system_pi.enabled = true;
    config.agents.system_pi.binary_path = None;
    let sep = if cfg!(windows) { ";" } else { ":" };
    let base_path = std::env::var("PATH").unwrap_or_default();
    config.agents.system_pi.extra_env.insert(
        "PATH".into(),
        format!("{}{sep}{base_path}", isolated_bin.display()),
    );
    for key in ["HOME", "USERPROFILE"] {
        config
            .agents
            .system_pi
            .extra_env
            .insert(key.into(), temp.path().to_string_lossy().into_owned());
    }

    let registry = NodeAgentRegistry::new(home, config);
    let transport = PiRpcTransport::spawn(
        &registry,
        AdapterKind::SystemPi,
        temp.path(),
        PermissionMode::Ask,
        Arc::new(DenyAll),
    )
    .await
    .expect("PiRpcTransport must resolve `pi` from effective hydrated/extra_env PATH");
    // Wait briefly for the fake pi script to write its marker file, then shut down cleanly.
    for _ in 0..40 {
        if marker_file.is_file() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let _ = transport.shutdown().await;
    assert!(
        marker_file.is_file(),
        "fake pi from isolated effective PATH should have been launched"
    );
}

#[tokio::test]
async fn auth_probe_timeout_is_never_swallowed_and_empty_credential_files_are_rejected() {
    let temp = tempdir().unwrap();
    let hitch_root = temp.path().join("hitch");
    let fake_home = temp.path().join("user-home");
    let bin_dir = fake_home.join(".local/bin");

    let _codex = make_fake_executable(&bin_dir, "codex");
    let _codex_acp = make_fake_executable(&bin_dir, "codex-acp");
    let _claude = make_fake_executable(&bin_dir, "claude");
    let _claude_acp = make_fake_executable(&bin_dir, "claude-agent-acp");
    let _pi = make_fake_executable(&bin_dir, "pi");

    // Seed empty / credential-less JSON files: NONE of these may be treated as Ready!
    fs::create_dir_all(fake_home.join(".codex")).unwrap();
    fs::write(fake_home.join(".codex/auth.json"), r#"{"tokens":{}}"#).unwrap();
    fs::create_dir_all(fake_home.join(".claude")).unwrap();
    fs::write(
        fake_home.join(".claude/.credentials.json"),
        r#"{"claudeAiOauth":{"accessToken":""}}"#,
    )
    .unwrap();
    fs::write(fake_home.join(".claude.json"), r#"{"oauthAccount":{}}"#).unwrap();
    let host_pi = fake_home.join(".pi/agent");
    fs::create_dir_all(&host_pi).unwrap();
    fs::write(host_pi.join("auth.json"), "{}").unwrap();

    let home = HitchHomePaths::new(&hitch_root);
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.codex.binary_path = None;
    config.agents.claude.enabled = true;
    config.agents.claude.binary_path = None;
    config.agents.system_pi.enabled = true;
    config.agents.system_pi.binary_path = None;
    config.agents.antigravity.enabled = false;
    config.agents.builtin_pi.enabled = false;

    let registry = NodeAgentRegistry::new(home, config);

    let mut runner = SmartMockRunner::new();
    runner.insert("codex", "--version", 0, "codex-cli 0.42.1", "");
    runner.responses.insert(
        ("codex".into(), "login status".into()),
        Err(io::Error::from(io::ErrorKind::TimedOut)),
    );
    runner.insert("claude", "--version", 0, "claude 2.1.0", "");
    runner.responses.insert(
        ("claude".into(), "auth status".into()),
        Err(io::Error::from(io::ErrorKind::TimedOut)),
    );
    runner.insert("pi", "--version", 0, "pi 3.4.5", "");

    // Explicitly override OPENAI_API_KEY / ANTHROPIC_API_KEY to empty so host env cannot mask test.
    let mut env_overrides = BTreeMap::new();
    env_overrides.insert("OPENAI_API_KEY".into(), String::new());
    env_overrides.insert("ANTHROPIC_API_KEY".into(), String::new());
    let ctx = ProbeEnvContext {
        hydrated_path: bin_dir.to_string_lossy().into_owned(),
        user_home: Some(fake_home.clone()),
        host_pi_dir: Some(host_pi.clone()),
        env_overrides,
    };

    let probes = registry.probe_all_agents_with_context(&runner, &ctx).await;

    let codex = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Codex)
        .unwrap();
    assert_ne!(
        codex.auth_state,
        AgentAuthState::Ready,
        "empty tokens object + timed-out login status must not mark Codex Ready: {codex:?}"
    );
    assert!(
        codex
            .detail_note
            .as_deref()
            .is_some_and(|n| n.contains("超时") || n.contains("timed out")),
        "timed-out login status must be surfaced in detail_note, not swallowed: {codex:?}"
    );

    let claude = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Claude)
        .unwrap();
    assert_ne!(
        claude.auth_state,
        AgentAuthState::Ready,
        "empty accessToken + timed-out auth status must not mark Claude Ready: {claude:?}"
    );
    assert!(
        claude
            .detail_note
            .as_deref()
            .is_some_and(|n| n.contains("超时") || n.contains("timed out")),
        "timed-out auth status must be surfaced in detail_note, not swallowed: {claude:?}"
    );

    let pi = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::SystemPi)
        .unwrap();
    assert!(
        matches!(pi.auth_state, AgentAuthState::MissingCredentials { .. }),
        "empty {{}} in ~/.pi/agent/auth.json must not mark SystemPi Ready: {pi:?}"
    );
}

#[tokio::test]
async fn version_parser_rejects_credential_or_noise_suffixes() {
    let temp = tempdir().unwrap();
    let hitch_root = temp.path().join("hitch");
    let fake_home = temp.path().join("user-home");
    let bin_dir = fake_home.join(".local/bin");

    let _codex = make_fake_executable(&bin_dir, "codex");
    let _codex_acp = make_fake_executable(&bin_dir, "codex-acp");
    let _claude = make_fake_executable(&bin_dir, "claude");
    let _claude_acp = make_fake_executable(&bin_dir, "claude-agent-acp");
    let _agy = make_fake_executable(&bin_dir, "agy");

    let home = HitchHomePaths::new(&hitch_root);
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.codex.binary_path = None;
    config.agents.claude.enabled = true;
    config.agents.claude.binary_path = None;
    config.agents.antigravity.enabled = true;
    config.agents.antigravity.binary_path = None;
    config.agents.builtin_pi.enabled = false;
    config.agents.system_pi.enabled = false;

    let registry = NodeAgentRegistry::new(home, config);

    let mut runner = SmartMockRunner::new();
    runner.insert("codex", "--version", 0, "codex 1.2.3+token=dummy", "");
    runner.insert("codex", "login status", 0, "Logged in", "");
    runner.insert("claude", "--version", 0, "claude 2.3.4-alpha.1", "");
    runner.insert("claude", "auth status", 0, "Logged in", "");
    runner.insert("agy", "--version", 0, "agy 1.2.3-token=secret", "");

    let ctx = ProbeEnvContext {
        hydrated_path: bin_dir.to_string_lossy().into_owned(),
        user_home: Some(fake_home),
        host_pi_dir: None,
        env_overrides: BTreeMap::new(),
    };
    let probes = registry.probe_all_agents_with_context(&runner, &ctx).await;

    let codex = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Codex)
        .unwrap();
    assert_ne!(
        codex.version.as_deref(),
        Some("1.2.3+token=dummy"),
        "dirty +token=dummy suffix must never leak into version: {codex:?}"
    );
    assert!(
        codex
            .version
            .as_deref()
            .is_none_or(|v| !v.contains("token") && !v.contains('=')),
        "version must be sanitized: {codex:?}"
    );

    let claude = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Claude)
        .unwrap();
    assert_eq!(claude.version.as_deref(), Some("2.3.4-alpha.1"));

    let agy = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Antigravity)
        .unwrap();
    assert_eq!(
        agy.version, None,
        "prerelease suffix containing '=' must be rejected: {agy:?}"
    );
}

#[tokio::test]
async fn default_probe_runner_uses_unredacted_slot_extra_env_path_while_public_config_stays_redacted() {
    use hitchd_acp::probe::DefaultProbeRunner;

    let temp = tempdir().unwrap();
    let tool_bin = temp.path().join("slot-tool-bin");
    let helper_bin = temp.path().join("slot-helper-bin");
    fs::create_dir_all(&tool_bin).unwrap();
    fs::create_dir_all(&helper_bin).unwrap();

    #[cfg(windows)]
    let expected_agy = {
        let helper = helper_bin.join("hitch-probe-helper.cmd");
        fs::write(&helper, "@echo off\r\necho agy 9.8.7\r\nexit /b 0\r\n").unwrap();
        let agy = tool_bin.join("agy.cmd");
        fs::write(
            &agy,
            "@echo off\r\ncall hitch-probe-helper.cmd\r\nif errorlevel 1 exit /b 127\r\nexit /b 0\r\n",
        )
        .unwrap();
        agy
    };
    #[cfg(unix)]
    let expected_agy = {
        use std::os::unix::fs::PermissionsExt;
        let helper = helper_bin.join("hitch-probe-helper");
        fs::write(&helper, "#!/bin/sh\necho 'agy 9.8.7'\nexit 0\n").unwrap();
        fs::set_permissions(&helper, fs::Permissions::from_mode(0o755)).unwrap();
        let agy = tool_bin.join("agy");
        fs::write(&agy, "#!/bin/sh\nexec hitch-probe-helper\n").unwrap();
        fs::set_permissions(&agy, fs::Permissions::from_mode(0o755)).unwrap();
        agy
    };

    let sep = if cfg!(windows) { ";" } else { ":" };
    let sys_path = std::env::var("PATH").unwrap_or_default();
    let slot_custom_path = format!(
        "{}{sep}{}{sep}{sys_path}",
        tool_bin.display(),
        helper_bin.display()
    );

    let home = HitchHomePaths::new(temp.path().join("hitch"));
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.antigravity.enabled = true;
    config.agents.antigravity.binary_path = None;
    config
        .agents
        .antigravity
        .extra_env
        .insert("PATH".into(), slot_custom_path.clone());
    config
        .agents
        .antigravity
        .extra_env
        .insert("CUSTOM_SECRET".into(), "super-secret-value".into());
    config.agents.codex.enabled = false;
    config.agents.claude.enabled = false;
    config.agents.builtin_pi.enabled = false;
    config.agents.system_pi.enabled = false;

    let registry = NodeAgentRegistry::new(home, config);

    // Base hydrated_path intentionally omits both tool_bin and helper_bin.
    let ctx = ProbeEnvContext {
        hydrated_path: sys_path,
        user_home: Some(temp.path().join("empty-home")),
        host_pi_dir: None,
        env_overrides: BTreeMap::new(),
    };

    let probes = registry
        .probe_all_agents_with_context(&DefaultProbeRunner, &ctx)
        .await;
    let agy = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Antigravity)
        .unwrap();
    assert!(
        agy.binary_found,
        "probe must resolve binary using unredacted slot extra_env PATH: {agy:?}"
    );
    assert_eq!(
        agy.resolved_path.as_deref(),
        Some(expected_agy.to_string_lossy().as_ref())
    );
    assert_eq!(
        agy.version.as_deref(),
        Some("9.8.7"),
        "DefaultProbeRunner must pass slot effective PATH so probe child finds helper without exit 127: {agy:?}"
    );

    // Real launch via AdapterQuirkHandler must resolve the exact same binary and PATH.
    let lease = registry.acquire_session(&AdapterKind::Antigravity).unwrap();
    let handler = AdapterQuirkHandler::new(hitchd_acp::AcpSessionConfig {
        adapter: AdapterKind::Antigravity,
        workspace_root: temp.path().to_path_buf(),
        permission_mode: PermissionMode::Ask,
        is_trusted_worktree: true,
        model: None,
        effort: None,
        extra_args: vec![],
        os_sandbox: hitchd_acp::process_cage::OsSandboxPolicy::Disabled,
        mcp_servers: vec![],
    });
    let spec = handler.build_command_for_test(&lease).unwrap();
    assert_eq!(PathBuf::from(&spec.program), expected_agy);
    assert_eq!(
        spec.env.get(std::ffi::OsStr::new("PATH")),
        Some(&std::ffi::OsString::from(&slot_custom_path))
    );

    // Public slot configs & settings snapshot must remain redacted.
    let public_agy = registry
        .all_slot_configs()
        .into_iter()
        .find(|s| s.adapter == AdapterKind::Antigravity)
        .unwrap();
    assert_eq!(
        public_agy.extra_env.get("PATH").map(String::as_str),
        Some("[REDACTED]")
    );
    assert_eq!(
        public_agy.extra_env.get("CUSTOM_SECRET").map(String::as_str),
        Some("[REDACTED]")
    );
    let snapshot = registry.build_settings_snapshot("test", "2.0.0", 0.0, probes);
    let snap_agy = snapshot
        .agent_configs
        .iter()
        .find(|s| s.adapter == AdapterKind::Antigravity)
        .unwrap();
    assert_eq!(
        snap_agy.extra_env.get("PATH").map(String::as_str),
        Some("[REDACTED]")
    );
    assert_eq!(
        snap_agy.extra_env.get("CUSTOM_SECRET").map(String::as_str),
        Some("[REDACTED]")
    );
}

#[tokio::test]
async fn claude_account_uuid_metadata_and_auth_timeout_never_mark_ready() {
    let temp = tempdir().unwrap();
    let hitch_root = temp.path().join("hitch");
    let fake_home = temp.path().join("user-home");
    let bin_dir = fake_home.join(".local/bin");

    let _claude = make_fake_executable(&bin_dir, "claude");
    let _claude_acp = make_fake_executable(&bin_dir, "claude-agent-acp");

    // Case 1: ~/.claude.json contains ONLY account metadata (accountUuid/emailAddress/organizationUuid),
    // with no actual credential token or primaryApiKey.
    fs::create_dir_all(&fake_home).unwrap();
    fs::write(
        fake_home.join(".claude.json"),
        r#"{"oauthAccount":{"accountUuid":"acct-uuid-only","emailAddress":"user@example.invalid","organizationUuid":"org-uuid-only"}}"#,
    )
    .unwrap();

    let home = HitchHomePaths::new(&hitch_root);
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.claude.enabled = true;
    config.agents.claude.binary_path = None;
    config.agents.codex.enabled = false;
    config.agents.antigravity.enabled = false;
    config.agents.builtin_pi.enabled = false;
    config.agents.system_pi.enabled = false;
    let registry = NodeAgentRegistry::new(home, config);

    let mut runner_non_zero = SmartMockRunner::new();
    runner_non_zero.insert("claude", "--version", 0, "claude 2.1.0", "");
    runner_non_zero.insert("claude", "auth status", 2, "", "unsupported subcommand");

    let mut env_overrides = BTreeMap::new();
    env_overrides.insert("ANTHROPIC_API_KEY".into(), String::new());
    let ctx_meta_only = ProbeEnvContext {
        hydrated_path: bin_dir.to_string_lossy().into_owned(),
        user_home: Some(fake_home.clone()),
        host_pi_dir: None,
        env_overrides,
    };

    let probes = registry
        .probe_all_agents_with_context(&runner_non_zero, &ctx_meta_only)
        .await;
    let claude = probes
        .iter()
        .find(|p| p.adapter == AdapterKind::Claude)
        .unwrap();
    assert!(
        matches!(claude.auth_state, AgentAuthState::MissingCredentials { .. }),
        "pure oauthAccount.accountUuid metadata must not mark Claude Ready: {claude:?}"
    );

    // Case 2: auth probe times out -> must NEVER mark Ready even if local credentials or env key exist.
    fs::create_dir_all(fake_home.join(".claude")).unwrap();
    fs::write(
        fake_home.join(".claude/.credentials.json"),
        r#"{"claudeAiOauth":{"accessToken":"dummy-access-token"}}"#,
    )
    .unwrap();

    let mut runner_timeout = SmartMockRunner::new();
    runner_timeout.insert("claude", "--version", 0, "claude 2.1.0", "");
    runner_timeout.responses.insert(
        ("claude".into(), "auth status".into()),
        Err(io::Error::from(io::ErrorKind::TimedOut)),
    );

    let mut env_with_key = BTreeMap::new();
    env_with_key.insert("ANTHROPIC_API_KEY".into(), "sk-ant-dummy".into());
    let ctx_with_creds = ProbeEnvContext {
        hydrated_path: bin_dir.to_string_lossy().into_owned(),
        user_home: Some(fake_home),
        host_pi_dir: None,
        env_overrides: env_with_key,
    };

    let probes_timeout = registry
        .probe_all_agents_with_context(&runner_timeout, &ctx_with_creds)
        .await;
    let claude_timeout = probes_timeout
        .iter()
        .find(|p| p.adapter == AdapterKind::Claude)
        .unwrap();
    assert_ne!(
        claude_timeout.auth_state,
        AgentAuthState::Ready,
        "timed-out Claude auth probe must never mark Ready: {claude_timeout:?}"
    );
    assert!(
        claude_timeout
            .detail_note
            .as_deref()
            .is_some_and(|n| n.contains("超时") || n.contains("timed out")),
        "timed-out Claude auth probe must report timeout in detail_note: {claude_timeout:?}"
    );
}

#[tokio::test]
async fn omp_probe_uses_version_and_file_presence_without_reading_agent_data() {
    let temp = tempdir().unwrap();
    let home = HitchHomePaths::new(temp.path().join("hitch"));
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.omp.enabled = true;
    let registry = NodeAgentRegistry::new(home, config);
    let bin = temp.path().join("bin");
    let dir = temp.path().join(".omp/agent");
    fs::create_dir_all(&dir).unwrap();
    let ctx = ProbeEnvContext {
        hydrated_path: bin.display().to_string(),
        user_home: Some(temp.path().into()),
        host_pi_dir: None,
        env_overrides: [
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GEMINI_API_KEY",
            "OPENROUTER_API_KEY",
        ]
        .map(|k| (k.into(), String::new()))
        .into(),
    };
    let mut runner = SmartMockRunner::new();
    runner.insert("omp", "--version", 0, "omp/19.9.0\n", "");
    let probe = || async {
        registry
            .probe_all_agents_with_context(&runner, &ctx)
            .await
            .into_iter()
            .find(|p| p.adapter == AdapterKind::Omp)
            .unwrap()
    };
    assert!(probe().await.detail_note.unwrap().contains("oh-my-pi"));
    make_fake_executable(&bin, "omp");
    let missing = probe().await;
    assert_eq!(missing.version.as_deref(), Some("19.9.0"));
    assert!(
        matches!(missing.auth_state, AgentAuthState::MissingCredentials { hint } if hint.contains("omp login"))
    );
    fs::write(dir.join("agent.db"), [0xff]).unwrap();
    assert_eq!(probe().await.auth_state, AgentAuthState::Unknown);
    fs::write(dir.join("config.yml"), [0xff]).unwrap();
    assert_eq!(probe().await.auth_state, AgentAuthState::Ready);
    assert_eq!(fs::read(dir.join("agent.db")).unwrap(), [0xff]);
    assert!(
        runner
            .calls
            .lock()
            .unwrap()
            .iter()
            .all(|(name, args)| name == "omp" && args == &["--version"])
    );
}
