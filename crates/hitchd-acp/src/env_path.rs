//! Cross-platform login shell PATH capture, multi-path hydration cache, and executable resolution.

use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    sync::{OnceLock, RwLock},
};

#[cfg(windows)]
use std::ffi::OsString;

#[cfg(unix)]
use std::{
    io::Read,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_millis(1500);
#[cfg(unix)]
const MAX_SHELL_STDOUT_BYTES: usize = 64 * 1024;
#[cfg(unix)]
const PATH_START_MARKER: &str = "__HITCH_PATH_START__";
#[cfg(unix)]
const PATH_END_MARKER: &str = "__HITCH_PATH_END__";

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

fn compute_hydrated_path() -> String {
    let current = env::var("PATH").ok();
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
        current.as_deref(),
        shell_path.as_deref(),
        home.as_deref(),
        appdata.as_deref(),
        local_appdata.as_deref(),
    )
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
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        if let Some(captured) = run_login_shell_probe(&shell, remaining) {
            return Some(captured);
        }
    }
    None
}

#[cfg(unix)]
fn run_login_shell_probe(shell: &str, timeout: Duration) -> Option<String> {
    use std::os::unix::process::CommandExt;

    let script = format!("printf -- '{PATH_START_MARKER}%s{PATH_END_MARKER}' \"$PATH\"");
    let mut cmd = Command::new(shell);
    cmd.args(["-lc", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Put the shell in its own process group so timeout cleanup reaps any profile subcommands.
    unsafe {
        cmd.pre_exec(|| {
            nix::unistd::setpgid(nix::unistd::Pid::from_raw(0), nix::unistd::Pid::from_raw(0))
                .map_err(|err| std::io::Error::from_raw_os_error(err as i32))?;
            Ok(())
        });
    }
    let mut child = cmd.spawn().ok()?;
    let pid = child.id() as i32;
    let stdout = child.stdout.take()?;
    let reader = thread::spawn(move || {
        let mut buf = Vec::new();
        let mut limited = stdout.take(MAX_SHELL_STDOUT_BYTES as u64);
        let _ = limited.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    let exited_ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = nix::sys::signal::killpg(
                        nix::unistd::Pid::from_raw(pid),
                        nix::sys::signal::Signal::SIGKILL,
                    );
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    return None;
                }
                thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                let _ = nix::sys::signal::killpg(
                    nix::unistd::Pid::from_raw(pid),
                    nix::sys::signal::Signal::SIGKILL,
                );
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return None;
            }
        }
    };

    let bytes = reader.join().ok()?;
    if !exited_ok {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    extract_marked_path(&text).map(str::to_owned)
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
}
