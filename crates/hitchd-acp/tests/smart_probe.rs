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
