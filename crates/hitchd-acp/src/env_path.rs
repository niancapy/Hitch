//! Cross-platform login shell PATH capture, multi-path hydration cache, and executable resolution.

use std::{
    collections::{BTreeMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    sync::{OnceLock, RwLock},
};

#[cfg(windows)]
use std::ffi::OsString;

#[cfg(unix)]
use std::time::{Duration, Instant};

#[cfg(unix)]
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_millis(1500);
#[cfg(unix)]
const LOGIN_SHELL_CLEANUP_RESERVE: Duration = Duration::from_millis(250);
#[cfg(unix)]
const MAX_SHELL_STDOUT_BYTES: usize = 64 * 1024;
#[cfg(unix)]
const PATH_START_MARKER: &str = "__HITCH_PATH_START__";
#[cfg(unix)]
const PATH_END_MARKER: &str = "__HITCH_PATH_END__";

const DISABLE_PATH_HYDRATION_ENV: &str = "HITCH_DISABLE_PATH_HYDRATION";

static HYDRATED_PATH_CACHE: OnceLock<RwLock<String>> = OnceLock::new();

/// Return the process-cached hydrated `PATH`, capturing login shell PATH on Unix and merging
/// common developer tool locations across platforms.
pub fn hydrated_path() -> String {
    let lock = HYDRATED_PATH_CACHE.get_or_init(|| RwLock::new(compute_hydrated_path()));
    lock.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Recompute and update the process-cached hydrated `PATH`.
pub fn refresh_hydrated_path() -> String {
    let fresh = compute_hydrated_path();
    if let Some(lock) = HYDRATED_PATH_CACHE.get() {
        *lock.write().unwrap_or_else(|e| e.into_inner()) = fresh.clone();
    } else {
        let _ = HYDRATED_PATH_CACHE.set(RwLock::new(fresh.clone()));
    }
    fresh
}

fn is_path_hydration_disabled_value(value: Option<&str>) -> bool {
    value.is_some_and(|raw| {
        let trimmed = raw.trim();
        trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
    })
}

fn compute_hydrated_path_with(
    current: Option<&str>,
    disable_flag: Option<&str>,
    hydrate: impl FnOnce(Option<&str>) -> String,
) -> String {
    if is_path_hydration_disabled_value(disable_flag) {
        return current.unwrap_or_default().to_owned();
    }
    hydrate(current)
}

fn compute_hydrated_path() -> String {
    let current = env::var("PATH").ok();
    let disable_flag = env::var(DISABLE_PATH_HYDRATION_ENV).ok();
    compute_hydrated_path_with(current.as_deref(), disable_flag.as_deref(), |base| {
        #[cfg(unix)]
        let shell_path = capture_login_shell_path(LOGIN_SHELL_TIMEOUT);
        #[cfg(not(unix))]
        let shell_path: Option<String> = None;

        let home = env::home_dir();
        #[cfg(windows)]
        let appdata = env::var_os("APPDATA").map(PathBuf::from);
        #[cfg(not(windows))]
        let appdata: Option<PathBuf> = None;
        #[cfg(windows)]
        let local_appdata = env::var_os("LOCALAPPDATA").map(PathBuf::from);
        #[cfg(not(windows))]
        let local_appdata: Option<PathBuf> = None;

        build_hydrated_path_from(
            base,
            shell_path.as_deref(),
            home.as_deref(),
            appdata.as_deref(),
            local_appdata.as_deref(),
        )
    })
}

/// Return whether `key` refers to the `PATH` environment variable on this platform.
pub fn is_path_env_key(key: &str) -> bool {
    #[cfg(windows)]
    {
        key.eq_ignore_ascii_case("PATH")
    }
    #[cfg(not(windows))]
    {
        key == "PATH"
    }
}

/// Return the effective `PATH` for a slot, preferring any `PATH` override in `extra_env`
/// over `base_hydrated_path`.
pub fn effective_path<'a>(
    base_hydrated_path: &'a str,
    extra_env: &'a BTreeMap<String, String>,
) -> &'a str {
    extra_env
        .iter()
        .rev()
        .find(|(k, _)| is_path_env_key(k))
        .map(|(_, v)| v.as_str())
        .unwrap_or(base_hydrated_path)
}

/// Pure path merger used by both production hydration and isolated cross-platform tests.
/// Respects existing `base_path` priority first, then `shell_path`, then well-known tool dirs.
pub fn build_hydrated_path_from(
    base_path: Option<&str>,
    shell_path: Option<&str>,
    home_dir: Option<&Path>,
    appdata_dir: Option<&Path>,
    local_appdata_dir: Option<&Path>,
) -> String {
    let mut ordered = Vec::new();
    let mut seen = HashSet::new();

    let mut push_dir = |dir: PathBuf| {
        if dir.as_os_str().is_empty() {
            return;
        }
        let key = normalize_dedup_key(&dir);
        if !key.is_empty() && seen.insert(key) {
            ordered.push(dir);
        }
    };

    if let Some(base) = base_path {
        for dir in env::split_paths(base) {
            push_dir(dir);
        }
    }
    if let Some(shell) = shell_path {
        for dir in env::split_paths(shell) {
            push_dir(dir);
        }
    }
    for dir in discover_well_known_dirs(home_dir, appdata_dir, local_appdata_dir) {
        if dir.is_dir() {
            push_dir(dir);
        }
    }

    match env::join_paths(&ordered) {
        Ok(joined) => joined.to_string_lossy().into_owned(),
        Err(_) => {
            let sep = if cfg!(windows) { ";" } else { ":" };
            ordered
                .into_iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(sep)
        }
    }
}

fn normalize_dedup_key(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim().trim_matches('"');
    #[cfg(windows)]
    {
        let lowered = trimmed.replace('/', "\\").to_ascii_lowercase();
        let stripped = lowered.trim_end_matches('\\');
        if stripped.len() == 2 && stripped.ends_with(':') {
            format!("{stripped}\\")
        } else {
            stripped.to_owned()
        }
    }
    #[cfg(not(windows))]
    {
        if trimmed == "/" {
            "/".to_owned()
        } else {
            trimmed.trim_end_matches('/').to_owned()
        }
    }
}

fn discover_well_known_dirs(
    home_dir: Option<&Path>,
    appdata_dir: Option<&Path>,
    local_appdata_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();

    #[cfg(unix)]
    {
        let _ = (appdata_dir, local_appdata_dir);
        if let Some(home) = home_dir {
            dirs.push(home.join(".local/bin"));
            dirs.push(home.join(".cargo/bin"));
            dirs.push(home.join(".volta/bin"));
            dirs.push(home.join(".fnm/aliases/default/bin"));
            dirs.push(home.join(".asdf/shims"));
            dirs.push(home.join(".local/share/mise/shims"));
            dirs.push(home.join(".npm-global/bin"));
            dirs.push(home.join(".pnpm"));
            dirs.push(home.join(".local/share/pnpm"));
            dirs.push(home.join(".bun/bin"));
            if let Some(nvm_bin) = latest_nvm_node_bin(home) {
                dirs.push(nvm_bin);
            }
        }
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/sbin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from(
            "/Applications/Antigravity.app/Contents/Resources/app/bin",
        ));
    }

    #[cfg(windows)]
    {
        if let Some(appdata) = appdata_dir {
            dirs.push(appdata.join("npm"));
            dirs.push(appdata.join("nvm"));
        }
        if let Some(local) = local_appdata_dir {
            dirs.push(local.join("pnpm"));
            dirs.push(local.join("Programs").join("Antigravity").join("bin"));
            dirs.push(
                local
                    .join("Programs")
                    .join("Antigravity")
                    .join("resources")
                    .join("app")
                    .join("bin"),
            );
        }
        if let Some(home) = home_dir {
            dirs.push(home.join(".cargo").join("bin"));
            dirs.push(home.join(".local").join("bin"));
            dirs.push(home.join(".volta").join("bin"));
            dirs.push(home.join(".bun").join("bin"));
            dirs.push(home.join(".fnm").join("aliases").join("default"));
            dirs.push(home.join("scoop").join("shims"));
            // Also support nvm-style layouts under home if present.
            if let Some(nvm_bin) = latest_nvm_node_bin(home) {
                dirs.push(nvm_bin);
            }
        }
        dirs.push(PathBuf::from(r"C:\Program Files\nodejs"));
    }

    dirs
}

fn latest_nvm_node_bin(home: &Path) -> Option<PathBuf> {
    let versions_dir = home.join(".nvm").join("versions").join("node");
    let entries = fs::read_dir(versions_dir).ok()?;
    let mut versions: Vec<(Vec<u64>, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let bin = entry.path().join("bin");
        if bin.is_dir() {
            let parsed = parse_semver_key(&name);
            versions.push((parsed, name, bin));
        }
    }
    versions.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    versions.into_iter().next().map(|(_, _, bin)| bin)
}

fn parse_semver_key(name: &str) -> Vec<u64> {
    let core = name
        .trim_start_matches('v')
        .split(['-', '+'])
        .next()
        .unwrap_or_default();
    core.split('.')
        .map(|part| part.parse::<u64>().unwrap_or(0))
        .collect()
}

/// Resolve the first matching executable across `candidates` using `hydrated_path`.
/// - On Windows: honors `PATHEXT` (`.COM`, `.EXE`, `.BAT`, `.CMD`, etc.) and skips non-executable
///   extensionless POSIX shims.
/// - On Unix: verifies the target is a regular file with an executable permission bit set.
pub fn resolve_executable(candidates: &[&str], hydrated_path: &str) -> Option<PathBuf> {
    let dirs: Vec<PathBuf> = env::split_paths(hydrated_path).collect();
    #[cfg(windows)]
    let pathext = windows_pathext();

    for raw in candidates {
        let candidate = raw.trim();
        if candidate.is_empty() {
            continue;
        }
        if candidate.contains('/') || candidate.contains('\\') {
            #[cfg(windows)]
            if let Some(found) = resolve_file_candidate(Path::new(candidate), &pathext) {
                return Some(found);
            }
            #[cfg(not(windows))]
            if let Some(found) = resolve_file_candidate(Path::new(candidate)) {
                return Some(found);
            }
            continue;
        }
        for dir in &dirs {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let joined = dir.join(candidate);
            #[cfg(windows)]
            if let Some(found) = resolve_file_candidate(&joined, &pathext) {
                return Some(found);
            }
            #[cfg(not(windows))]
            if let Some(found) = resolve_file_candidate(&joined) {
                return Some(found);
            }
        }
    }
    None
}

#[cfg(unix)]
fn resolve_file_candidate(path: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let meta = fs::metadata(path).ok()?;
    if meta.is_file() && (meta.permissions().mode() & 0o111 != 0) {
        Some(path.to_path_buf())
    } else {
        None
    }
}

#[cfg(windows)]
fn windows_pathext() -> Vec<String> {
    let raw = env::var("PATHEXT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_owned());
    let mut exts: Vec<String> = raw
        .split(';')
        .map(str::trim)
        .filter(|ext| ext.starts_with('.') && ext.len() > 1)
        .map(|ext| ext.to_ascii_lowercase())
        .collect();
    if exts.is_empty() {
        exts = vec![".com".into(), ".exe".into(), ".bat".into(), ".cmd".into()];
    }
    exts
}

#[cfg(windows)]
fn resolve_file_candidate(path: &Path, pathext: &[String]) -> Option<PathBuf> {
    let has_exec_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            let dot_ext = format!(".{}", ext.to_ascii_lowercase());
            pathext.iter().any(|allowed| allowed == &dot_ext)
        });
    if has_exec_ext {
        return fs::metadata(path)
            .ok()
            .filter(|m| m.is_file())
            .map(|_| path.to_path_buf());
    }
    for ext in pathext {
        let mut with_ext = OsString::from(path.as_os_str());
        with_ext.push(ext);
        let candidate = PathBuf::from(with_ext);
        if fs::metadata(&candidate).is_ok_and(|m| m.is_file()) {
            return Some(candidate);
        }
    }
    None
}

#[cfg(unix)]
fn capture_login_shell_path(timeout: Duration) -> Option<String> {
    let deadline = Instant::now() + timeout;
    let mut shells = Vec::new();
    if let Ok(shell) = env::var("SHELL") {
        let trimmed = shell.trim();
        if !trimmed.is_empty() && resolve_file_candidate(Path::new(trimmed)).is_some() {
            shells.push(trimmed.to_owned());
        }
    }
    for fallback in ["/bin/zsh", "/bin/bash"] {
        if !shells.iter().any(|s| s == fallback)
            && resolve_file_candidate(Path::new(fallback)).is_some()
        {
            shells.push(fallback.to_owned());
        }
    }
    for shell in shells {
        if deadline.saturating_duration_since(Instant::now()) <= LOGIN_SHELL_CLEANUP_RESERVE {
            break;
        }
        if let Some(captured) = run_login_shell_probe_until(&shell, deadline) {
            return Some(captured);
        }
    }
    None
}

#[cfg(all(unix, test))]
fn run_login_shell_probe(shell: &str, timeout: Duration) -> Option<String> {
    run_login_shell_probe_until(shell, Instant::now() + timeout)
}

#[cfg(unix)]
fn run_login_shell_probe_until(shell: &str, deadline: Instant) -> Option<String> {
    let total_remaining = deadline.saturating_duration_since(Instant::now());
    if total_remaining.is_zero() {
        return None;
    }
    let cleanup_reserve = LOGIN_SHELL_CLEANUP_RESERVE.min(total_remaining / 3);
    let shell = shell.to_owned();
    std::thread::Builder::new()
        .name("hitch-env-path-probe".into())
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .ok()?;
            rt.block_on(run_login_shell_probe_async(
                &shell,
                deadline,
                cleanup_reserve,
            ))
        })
        .ok()?
        .join()
        .ok()?
}

#[cfg(unix)]
async fn run_login_shell_probe_async(
    shell: &str,
    deadline: Instant,
    cleanup_reserve: Duration,
) -> Option<String> {
    use crate::process_cage::{ManagedChild, ManagedCommandSpec, StdioMode};
    use tokio::io::AsyncReadExt;

    let capture_deadline = deadline.checked_sub(cleanup_reserve).unwrap_or(deadline);
    if Instant::now() >= capture_deadline {
        return None;
    }

    let script = format!("printf -- '{PATH_START_MARKER}%s{PATH_END_MARKER}' \"$PATH\"");
    let spec = ManagedCommandSpec::new(shell)
        .args(["-lc", &script])
        .stdin(StdioMode::Null)
        .stdout(StdioMode::Piped)
        .stderr(StdioMode::Piped)
        .graceful_shutdown_timeout(cleanup_reserve.min(Duration::from_millis(200)));

    let mut child = ManagedChild::spawn(spec).ok()?;
    let mut stdout = child.take_stdout()?;
    let mut stderr = child.take_stderr()?;

    let drain_stderr = async move {
        let mut sink = [0u8; 4096];
        while let Ok(n) = stderr.read(&mut sink).await {
            if n == 0 {
                break;
            }
        }
    };

    let capture = async {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut stdout_done = false;
        let mut exit_status: Option<std::process::ExitStatus> = None;

        tokio::pin!(drain_stderr);
        let mut stderr_done = false;

        loop {
            if let Some(captured) = extract_marked_path(&String::from_utf8_lossy(&buf)) {
                return Some(captured.to_owned());
            }
            if stdout_done {
                break;
            }
            tokio::select! {
                read_res = stdout.read(&mut chunk) => {
                    match read_res {
                        Ok(0) | Err(_) => {
                            stdout_done = true;
                        }
                        Ok(n) => {
                            let remaining = MAX_SHELL_STDOUT_BYTES.saturating_sub(buf.len());
                            if remaining > 0 {
                                buf.extend_from_slice(&chunk[..n.min(remaining)]);
                            }
                            if buf.len() >= MAX_SHELL_STDOUT_BYTES {
                                stdout_done = true;
                            }
                        }
                    }
                }
                _ = &mut drain_stderr, if !stderr_done => {
                    stderr_done = true;
                }
                status_res = child.wait(), if exit_status.is_none() => {
                    // ManagedChild::wait already invokes close_tree(), reaping descendants holding pipes.
                    exit_status = status_res.ok();
                }
            }
        }

        if let Some(captured) = extract_marked_path(&String::from_utf8_lossy(&buf)) {
            if exit_status.is_none_or(|s| s.success()) {
                return Some(captured.to_owned());
            }
        }
        None
    };

    let capture_limit = capture_deadline.saturating_duration_since(Instant::now());
    let result = if capture_limit.is_zero() {
        drop(capture);
        None
    } else {
        tokio::time::timeout(capture_limit, capture)
            .await
            .ok()
            .flatten()
    };
    let _ = child.close_tree();
    if !matches!(child.try_wait(), Ok(Some(_))) {
        let wait_remaining = deadline
            .saturating_duration_since(Instant::now())
            .saturating_sub(Duration::from_millis(10));
        if !wait_remaining.is_zero() {
            let _ = tokio::time::timeout(wait_remaining, child.wait()).await;
        }
    }
    result
}

#[cfg(any(unix, test))]
fn extract_marked_path(output: &str) -> Option<&str> {
    #[cfg(not(unix))]
    const PATH_START_MARKER: &str = "__HITCH_PATH_START__";
    #[cfg(not(unix))]
    const PATH_END_MARKER: &str = "__HITCH_PATH_END__";

    let after_start = output.split_once(PATH_START_MARKER)?.1;
    let captured = after_start.split_once(PATH_END_MARKER)?.0.trim();
    (!captured.is_empty()).then_some(captured)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_extraction_ignores_shell_profile_banners() {
        let noisy = "Welcome to zsh!\n__HITCH_PATH_START__/opt/homebrew/bin:/usr/local/bin:/usr/bin__HITCH_PATH_END__\nbye\n";
        assert_eq!(
            extract_marked_path(noisy),
            Some("/opt/homebrew/bin:/usr/local/bin:/usr/bin")
        );
        assert_eq!(extract_marked_path("no markers here"), None);
    }

    #[test]
    fn semver_key_sorts_numeric_versions_correctly() {
        assert!(parse_semver_key("v22.14.0") > parse_semver_key("v9.9.9"));
        assert!(parse_semver_key("v20.18.1") > parse_semver_key("v20.2.0"));
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_probe_reaps_background_sleep_holding_stdout_within_timeout() {
        use nix::errno::Errno;
        use nix::sys::signal::kill;
        use nix::unistd::Pid;
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("bg.pid");
        let fake_shell = dir.path().join("fake-shell.sh");
        let script = format!(
            "#!/bin/sh\nsleep 6 &\necho $! > \"{}\"\nprintf -- '{PATH_START_MARKER}/fake/shell/bin{PATH_END_MARKER}'\nexit 0\n",
            pid_file.display()
        );
        fs::write(&fake_shell, script).unwrap();
        fs::set_permissions(&fake_shell, fs::Permissions::from_mode(0o755)).unwrap();

        let started = Instant::now();
        let captured = run_login_shell_probe(
            fake_shell.to_str().unwrap(),
            Duration::from_millis(3500),
        );
        let elapsed = started.elapsed();

        assert_eq!(captured.as_deref(), Some("/fake/shell/bin"));
        assert!(
            elapsed < Duration::from_millis(3500),
            "background sleep holding stdout must not stall probe: elapsed={elapsed:?}"
        );

        let raw_pid: i32 = fs::read_to_string(&pid_file)
            .expect("background pid recorded")
            .trim()
            .parse()
            .expect("valid pid");
        let pid = Pid::from_raw(raw_pid);
        // Wait briefly for kernel process-group SIGKILL reap to settle.
        let mut alive = true;
        for _ in 0..20 {
            if matches!(kill(pid, None), Err(Errno::ESRCH)) {
                alive = false;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(
            !alive,
            "background descendant process {raw_pid} must be reaped after probe returns"
        );
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_probe_timeout_kills_hanging_shell_tree() {
        use nix::errno::Errno;
        use nix::sys::signal::kill;
        use nix::unistd::Pid;
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("hang.pid");
        let fake_shell = dir.path().join("hanging-shell.sh");
        let script = format!(
            "#!/bin/sh\nsleep 15 &\necho $! > \"{}\"\nsleep 15\n",
            pid_file.display()
        );
        fs::write(&fake_shell, script).unwrap();
        fs::set_permissions(&fake_shell, fs::Permissions::from_mode(0o755)).unwrap();

        let started = Instant::now();
        let captured = run_login_shell_probe(
            fake_shell.to_str().unwrap(),
            Duration::from_millis(350),
        );
        let elapsed = started.elapsed();

        assert_eq!(captured, None);
        assert!(
            elapsed < Duration::from_millis(1500),
            "hanging login shell must abort at timeout: elapsed={elapsed:?}"
        );

        if let Ok(text) = fs::read_to_string(&pid_file) {
            if let Ok(raw_pid) = text.trim().parse::<i32>() {
                let pid = Pid::from_raw(raw_pid);
                let mut alive = true;
                for _ in 0..20 {
                    if matches!(kill(pid, None), Err(Errno::ESRCH)) {
                        alive = false;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                assert!(
                    !alive,
                    "hanging descendant process {raw_pid} must be killed on timeout"
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_probe_hard_1500ms_deadline_reaps_term_ignoring_blocking_shell() {
        use nix::errno::Errno;
        use nix::sys::signal::kill;
        use nix::unistd::Pid;
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("block.pids");
        let fake_shell = dir.path().join("blocking-wait-shell.sh");
        // Ignore SIGTERM/SIGINT/SIGHUP in both parent shell and child so only SIGKILL/close_tree can reap.
        let script = format!(
            "#!/bin/sh\ntrap '' TERM INT HUP\n(trap '' TERM INT HUP; sleep 30) &\nchild=$!\nprintf '%s %s\\n' \"$$\" \"$child\" > \"{}\"\nwait \"$child\"\n",
            pid_file.display()
        );
        fs::write(&fake_shell, script).unwrap();
        fs::set_permissions(&fake_shell, fs::Permissions::from_mode(0o755)).unwrap();

        let started = Instant::now();
        let captured = run_login_shell_probe(fake_shell.to_str().unwrap(), LOGIN_SHELL_TIMEOUT);
        let elapsed = started.elapsed();

        assert_eq!(captured, None);
        assert!(
            elapsed <= LOGIN_SHELL_TIMEOUT,
            "login shell probe must stay strictly within 1500ms hard deadline even when fake shell blocks wait: elapsed={elapsed:?}"
        );

        let raw = fs::read_to_string(&pid_file).expect("blocking shell pids recorded");
        let pids: Vec<i32> = raw
            .split_whitespace()
            .map(|s| s.parse::<i32>().expect("valid pid"))
            .collect();
        assert_eq!(pids.len(), 2, "expected shell and child pids: {raw:?}");

        for raw_pid in pids {
            let pid = Pid::from_raw(raw_pid);
            let mut alive = true;
            for _ in 0..20 {
                if matches!(kill(pid, None), Err(Errno::ESRCH)) {
                    alive = false;
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            assert!(
                !alive,
                "process {raw_pid} must be reaped after hard deadline return"
            );
        }
    }

    #[test]
    fn path_hydration_opt_out_skips_shell_and_well_known_dirs() {
        for flag in ["1", " 1 ", "true", "TRUE", "True"] {
            let result = compute_hydrated_path_with(Some("/isolated/bin"), Some(flag), |_| {
                panic!("hydration must not run when {DISABLE_PATH_HYDRATION_ENV}={flag:?}");
            });
            assert_eq!(result, "/isolated/bin");
        }
        assert_eq!(
            compute_hydrated_path_with(None, Some("1"), |_| {
                panic!("hydration must not run when opt-out is set");
            }),
            ""
        );

        for flag in [None, Some(""), Some("0"), Some("false"), Some("yes")] {
            let mut called = false;
            let result = compute_hydrated_path_with(Some("/base/bin"), flag, |base| {
                called = true;
                format!("{}:/hydrated/bin", base.unwrap_or_default())
            });
            assert!(
                called,
                "hydration should run for non-opt-out flag {flag:?}"
            );
            assert_eq!(result, "/base/bin:/hydrated/bin");
        }
    }
}
