//! A/B dual-slot hot-upgrade watchdog for `hitchd`.
//!
//! Manages `hitchd-stable`, `hitchd-next`, and `hitchd-prev` binaries under
//! `HITCH_HOME/bin`, runs candidate preflight (`--self-test` and optional
//! `--version`) through [`ManagedChild`], atomically swaps slots under the
//! shared `.hitchd-deploy-lock` directory lock, monitors health probes across
//! the observation window, and automatically terminates and rolls back to
//! `hitchd-prev` on crash or probe timeout.

use async_trait::async_trait;
use hitchd_acp::{
    config::HitchHomePaths,
    process_cage::{
        ManagedChild, ManagedCommandSpec, ProcessCageError, StdioMode, spawn_and_capture,
    },
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    error::Error,
    ffi::OsString,
    fmt, fs,
    io::{self, Read, Write},
    net::SocketAddr,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::{sleep, timeout},
};

/// Shared deployment lock directory name under `HITCH_HOME/bin`.
pub const DEPLOY_LOCK_DIR: &str = ".hitchd-deploy-lock";
/// Minimum permitted watchdog observation window in milliseconds.
pub const MIN_SELF_UPGRADE_OBSERVATION_WINDOW_MS: u64 = 500;
/// Maximum permitted watchdog observation window in milliseconds.
pub const MAX_SELF_UPGRADE_OBSERVATION_WINDOW_MS: u64 = 300_000;

/// Validate an observation window in milliseconds against the unified safe bounds
/// (`[MIN_SELF_UPGRADE_OBSERVATION_WINDOW_MS, MAX_SELF_UPGRADE_OBSERVATION_WINDOW_MS]`).
pub fn validate_observation_window_ms(window_ms: u64) -> Result<Duration, WatchdogError> {
    if !(MIN_SELF_UPGRADE_OBSERVATION_WINDOW_MS..=MAX_SELF_UPGRADE_OBSERVATION_WINDOW_MS)
        .contains(&window_ms)
    {
        return Err(WatchdogError::InvalidConfig(
            "observation_window must be between 500ms and 300000ms",
        ));
    }
    Ok(Duration::from_millis(window_ms))
}

const STABLE_STEM: &str = "hitchd-stable";
const NEXT_STEM: &str = "hitchd-next";
const PREV_STEM: &str = "hitchd-prev";
const MAX_HEALTH_RESPONSE_BYTES: u64 = 65_536;
const DEFAULT_HTTP_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const ROLLBACK_POLL_CAP: Duration = Duration::from_millis(100);
const SWAP_RETRY_ATTEMPTS: usize = 20;
const SWAP_RETRY_DELAY: Duration = Duration::from_millis(25);

/// Error type returned by dual-slot staging, preflight, swap, and watchdog flows.
#[derive(Debug)]
pub enum WatchdogError {
    InvalidConfig(&'static str),
    InvalidSha256(String),
    ChecksumMismatch {
        expected: String,
        actual: String,
    },
    DeployLockBusy(PathBuf),
    NextBinaryMissing(PathBuf),
    StableBinaryMissing(PathBuf),
    SelfTestFailed {
        exit_code: Option<i32>,
        stderr: String,
    },
    SelfTestTimedOut(Duration),
    VersionMismatch {
        expected: String,
        actual: String,
    },
    SlotSwapFailed {
        detail: String,
    },
    SpawnFailed {
        path: PathBuf,
        source: ProcessCageError,
    },
    TerminateFailed(ProcessCageError),
    RollbackUnavailable {
        trigger: RollbackReason,
        detail: String,
    },
    RollbackFailed {
        trigger: RollbackReason,
        detail: String,
    },
    Io {
        operation: &'static str,
        path: Option<PathBuf>,
        source: io::Error,
    },
}

impl fmt::Display for WatchdogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfig(msg) => write!(f, "invalid watchdog configuration: {msg}"),
            Self::InvalidSha256(value) => {
                write!(f, "invalid expected SHA-256 hex digest: {value:?}")
            }
            Self::ChecksumMismatch { expected, actual } => write!(
                f,
                "staged binary SHA-256 mismatch: expected {expected}, got {actual}"
            ),
            Self::DeployLockBusy(path) => {
                write!(f, "deploy lock is already held at {}", path.display())
            }
            Self::NextBinaryMissing(path) => {
                write!(f, "candidate binary does not exist at {}", path.display())
            }
            Self::StableBinaryMissing(path) => {
                write!(f, "stable binary does not exist at {}", path.display())
            }
            Self::SelfTestFailed { exit_code, stderr } => write!(
                f,
                "candidate --self-test failed (exit_code={exit_code:?}): {stderr}"
            ),
            Self::SelfTestTimedOut(limit) => {
                write!(f, "candidate preflight timed out after {limit:?}")
            }
            Self::VersionMismatch { expected, actual } => write!(
                f,
                "candidate version mismatch: expected {expected}, got {actual}"
            ),
            Self::SlotSwapFailed { detail } => write!(f, "atomic slot swap failed: {detail}"),
            Self::SpawnFailed { path, source } => {
                write!(f, "failed to spawn {}: {source}", path.display())
            }
            Self::TerminateFailed(source) => write!(f, "failed to terminate daemon: {source}"),
            Self::RollbackUnavailable { trigger, detail } => write!(
                f,
                "rollback unavailable after {trigger}: {detail}"
            ),
            Self::RollbackFailed { trigger, detail } => {
                write!(f, "rollback failed after {trigger}: {detail}")
            }
            Self::Io {
                operation,
                path: Some(path),
                source,
            } => write!(f, "{operation} ({}): {source}", path.display()),
            Self::Io {
                operation,
                path: None,
                source,
            } => write!(f, "{operation}: {source}"),
        }
    }
}

impl Error for WatchdogError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::SpawnFailed { source, .. } | Self::TerminateFailed(source) => Some(source),
            Self::Io { source, .. } => Some(source),
            _ => None,
        }
    }
}

/// Source payload passed to [`DualSlotPaths::stage_next_binary`].
#[derive(Clone, Copy, Debug)]
pub enum BinarySource<'a> {
    Bytes(&'a [u8]),
    Path(&'a Path),
}

impl<'a> From<&'a [u8]> for BinarySource<'a> {
    fn from(bytes: &'a [u8]) -> Self {
        Self::Bytes(bytes)
    }
}

impl<'a> From<&'a Vec<u8>> for BinarySource<'a> {
    fn from(bytes: &'a Vec<u8>) -> Self {
        Self::Bytes(bytes.as_slice())
    }
}

impl<'a> From<&'a Path> for BinarySource<'a> {
    fn from(path: &'a Path) -> Self {
        Self::Path(path)
    }
}

impl<'a> From<&'a PathBuf> for BinarySource<'a> {
    fn from(path: &'a PathBuf) -> Self {
        Self::Path(path.as_path())
    }
}

/// Metadata for a candidate binary staged into `hitchd-next`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StagedBinary {
    pub path: PathBuf,
    pub sha256_hex: String,
    pub byte_size: u64,
}

/// Exclusive RAII guard for the `.hitchd-deploy-lock` directory.
#[derive(Debug)]
pub struct DeployLockGuard {
    path: PathBuf,
}

impl DeployLockGuard {
    /// Path to the locked `.hitchd-deploy-lock` directory.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for DeployLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.path);
    }
}

/// Cross-platform A/B binary slot paths under `HITCH_HOME/bin`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DualSlotPaths {
    bin_dir: PathBuf,
    exe_suffix: String,
}

impl DualSlotPaths {
    /// Create slot paths rooted at `bin_dir` using the host executable suffix.
    pub fn from_bin_dir(bin_dir: impl Into<PathBuf>) -> Self {
        Self::with_exe_suffix(bin_dir, std::env::consts::EXE_SUFFIX)
    }

    /// Create slot paths under `<HITCH_HOME>/bin` using the host executable suffix.
    pub fn from_home(home: &HitchHomePaths) -> Self {
        Self::from_bin_dir(home.state_sqlite().with_file_name("bin"))
    }

    /// Create slot paths with an explicit executable suffix (for example `".exe"` or `""`).
    pub fn with_exe_suffix(
        bin_dir: impl Into<PathBuf>,
        exe_suffix: impl Into<String>,
    ) -> Self {
        Self {
            bin_dir: bin_dir.into(),
            exe_suffix: exe_suffix.into(),
        }
    }

    /// Root `bin` directory holding the slot binaries and deploy lock.
    pub fn bin_dir(&self) -> &Path {
        &self.bin_dir
    }

    /// Executable suffix applied to slot filenames.
    pub fn exe_suffix(&self) -> &str {
        &self.exe_suffix
    }

    /// Active stable slot (`hitchd-stable` or `hitchd-stable.exe`).
    pub fn stable_path(&self) -> PathBuf {
        self.bin_dir
            .join(format!("{STABLE_STEM}{}", self.exe_suffix))
    }

    /// Candidate next slot (`hitchd-next` or `hitchd-next.exe`).
    pub fn next_path(&self) -> PathBuf {
        self.bin_dir.join(format!("{NEXT_STEM}{}", self.exe_suffix))
    }

    /// Previous backup slot (`hitchd-prev` or `hitchd-prev.exe`).
    pub fn prev_path(&self) -> PathBuf {
        self.bin_dir.join(format!("{PREV_STEM}{}", self.exe_suffix))
    }

    /// Shared deploy lock directory path (`.hitchd-deploy-lock`).
    pub fn deploy_lock_path(&self) -> PathBuf {
        self.bin_dir.join(DEPLOY_LOCK_DIR)
    }

    /// Acquire the exclusive `.hitchd-deploy-lock` directory lock.
    pub fn acquire_deploy_lock(&self) -> Result<DeployLockGuard, WatchdogError> {
        fs::create_dir_all(&self.bin_dir).map_err(|source| WatchdogError::Io {
            operation: "create bin directory",
            path: Some(self.bin_dir.clone()),
            source,
        })?;
        let lock_path = self.deploy_lock_path();
        match fs::create_dir(&lock_path) {
            Ok(()) => Ok(DeployLockGuard { path: lock_path }),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                Err(WatchdogError::DeployLockBusy(lock_path))
            }
            Err(source) => Err(WatchdogError::Io {
                operation: "acquire deploy lock",
                path: Some(lock_path),
                source,
            }),
        }
    }

    /// Stage a candidate binary into `next_path`: write to a same-directory temp
    /// file, verify SHA-256, `fsync`, set `0o755` on Unix, and atomically replace
    /// `hitchd-next`.
    pub fn stage_next_binary<'a>(
        &self,
        source: impl Into<BinarySource<'a>>,
        expected_sha256: &str,
    ) -> Result<StagedBinary, WatchdogError> {
        if expected_sha256.len() != 64
            || !expected_sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(WatchdogError::InvalidSha256(expected_sha256.to_owned()));
        }
        fs::create_dir_all(&self.bin_dir).map_err(|source| WatchdogError::Io {
            operation: "create bin directory",
            path: Some(self.bin_dir.clone()),
            source,
        })?;

        let mut tmp = tempfile::Builder::new()
            .prefix(".hitchd-next-stage-")
            .tempfile_in(&self.bin_dir)
            .map_err(|source| WatchdogError::Io {
                operation: "create staging temp file",
                path: Some(self.bin_dir.clone()),
                source,
            })?;

        let mut hasher = Sha256::new();
        let byte_size = match source.into() {
            BinarySource::Bytes(bytes) => {
                tmp.write_all(bytes).map_err(|source| WatchdogError::Io {
                    operation: "write staging temp file",
                    path: Some(tmp.path().to_path_buf()),
                    source,
                })?;
                hasher.update(bytes);
                bytes.len() as u64
            }
            BinarySource::Path(src_path) => {
                let mut reader = fs::File::open(src_path).map_err(|source| WatchdogError::Io {
                    operation: "open candidate source binary",
                    path: Some(src_path.to_path_buf()),
                    source,
                })?;
                let mut buf = [0u8; 64 * 1024];
                let mut total = 0u64;
                loop {
                    let n = reader.read(&mut buf).map_err(|source| WatchdogError::Io {
                        operation: "read candidate source binary",
                        path: Some(src_path.to_path_buf()),
                        source,
                    })?;
                    if n == 0 {
                        break;
                    }
                    tmp.write_all(&buf[..n]).map_err(|source| WatchdogError::Io {
                        operation: "write staging temp file",
                        path: Some(tmp.path().to_path_buf()),
                        source,
                    })?;
                    hasher.update(&buf[..n]);
                    total += n as u64;
                }
                total
            }
        };

        let actual_sha256 = hex::encode(hasher.finalize());
        if !actual_sha256.eq_ignore_ascii_case(expected_sha256) {
            return Err(WatchdogError::ChecksumMismatch {
                expected: expected_sha256.to_ascii_lowercase(),
                actual: actual_sha256,
            });
        }

        tmp.as_file().sync_all().map_err(|source| WatchdogError::Io {
            operation: "fsync staging temp file",
            path: Some(tmp.path().to_path_buf()),
            source,
        })?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o755)).map_err(
                |source| WatchdogError::Io {
                    operation: "chmod 0755 staged binary",
                    path: Some(tmp.path().to_path_buf()),
                    source,
                },
            )?;
        }

        let next_path = self.next_path();
        tmp.persist(&next_path).map_err(|err| WatchdogError::Io {
            operation: "persist staged binary to next slot",
            path: Some(next_path.clone()),
            source: err.error,
        })?;

        Ok(StagedBinary {
            path: next_path,
            sha256_hex: actual_sha256,
            byte_size,
        })
    }
}

/// Verified health snapshot returned by a [`HealthProbe`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthStatus {
    pub status: String,
    pub service: String,
    pub protocol: String,
    pub node_id: String,
    pub daemon_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

/// Injectable daemon health probe abstraction.
#[async_trait]
pub trait HealthProbe: Send + Sync {
    /// Perform a single health check against the target daemon.
    async fn check(&self) -> Result<HealthStatus, String>;
}

/// Default loopback HTTP `GET /health` probe matching the 5-field Hitch gateway contract.
#[derive(Clone, Debug)]
pub struct HttpHealthProbe {
    addr: SocketAddr,
    expected_node_id: Option<String>,
    request_timeout: Duration,
}

impl HttpHealthProbe {
    /// Construct a loopback HTTP `/health` probe for `addr`.
    pub fn new(addr: SocketAddr) -> Self {
        Self {
            addr,
            expected_node_id: None,
            request_timeout: DEFAULT_HTTP_PROBE_TIMEOUT,
        }
    }

    /// Require `/health` responses to report a specific `node_id`.
    pub fn with_expected_node_id(mut self, node_id: impl Into<String>) -> Self {
        self.expected_node_id = Some(node_id.into());
        self
    }

    /// Override the per-request I/O timeout for each `/health` attempt.
    pub fn with_request_timeout(mut self, request_timeout: Duration) -> Self {
        self.request_timeout = request_timeout;
        self
    }

    /// Loopback target address probed by this instance.
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub async fn inspect(&self) -> Result<serde_json::Value, String> {
        if !self.addr.ip().is_loopback() || self.addr.port() == 0 {
            return Err(format!("non-loopback health probe address: {}", self.addr));
        }
        let body = timeout(self.request_timeout, async {
            let mut tcp = TcpStream::connect(self.addr)
                .await
                .map_err(|e| format!("connect {} failed: {e}", self.addr))?;
            let request = format!(
                "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                self.addr
            );
            tcp.write_all(request.as_bytes())
                .await
                .map_err(|e| format!("write /health request failed: {e}"))?;
            let mut response = Vec::new();
            tcp.take(MAX_HEALTH_RESPONSE_BYTES)
                .read_to_end(&mut response)
                .await
                .map_err(|e| format!("read /health response failed: {e}"))?;
            let header_end = response
                .windows(4)
                .position(|w| w == b"\r\n\r\n")
                .ok_or_else(|| "malformed HTTP response from /health".to_owned())?;
            let status_line = std::str::from_utf8(&response[..header_end])
                .ok()
                .and_then(|headers| headers.lines().next())
                .unwrap_or_default();
            if !(status_line.starts_with("HTTP/1.1 200 ")
                || status_line == "HTTP/1.1 200"
                || status_line.starts_with("HTTP/1.0 200 ")
                || status_line == "HTTP/1.0 200")
            {
                return Err(format!("unexpected /health HTTP status: {status_line}"));
            }
            Ok::<Vec<u8>, String>(response.split_off(header_end + 4))
        })
        .await
        .map_err(|_| format!("HTTP /health probe timed out after {:?}", self.request_timeout))??;

        let payload: serde_json::Value = serde_json::from_slice(&body)
            .map_err(|e| format!("invalid /health JSON payload: {e}"))?;

        let status = payload["status"]
            .as_str()
            .ok_or_else(|| "missing /health field: status".to_owned())?;
        let service = payload["service"]
            .as_str()
            .ok_or_else(|| "missing /health field: service".to_owned())?;
        let protocol = payload["protocol"]
            .as_str()
            .ok_or_else(|| "missing /health field: protocol".to_owned())?;
        let node_id = payload["node_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "missing or empty /health field: node_id".to_owned())?;
        let daemon_version = payload["daemon_version"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "missing or empty /health field: daemon_version".to_owned())?;

        if status != "ok" || service != "hitchd" || protocol != "hitch-rpc-v2" {
            return Err(format!(
                "health identity mismatch: status={status}, service={service}, protocol={protocol}"
            ));
        }
        if let Some(expected_node) = &self.expected_node_id
            && node_id != expected_node
        {
            return Err(format!(
                "health node_id mismatch: expected {expected_node}, got {node_id}"
            ));
        }

        Ok(
            serde_json::json!({"status":status, "service":service, "protocol":protocol,
            "node_id":node_id, "daemon_version":daemon_version,
            "display_name":payload["display_name"].as_str(),
            "bots_enabled":payload["bots_enabled"].as_bool(), "pid":payload["pid"].as_u64(),
            "started_at_ms":payload["started_at_ms"].as_i64()}),
        )
    }
}

#[async_trait]
impl HealthProbe for HttpHealthProbe {
    async fn check(&self) -> Result<HealthStatus, String> {
        serde_json::from_value(self.inspect().await?).map_err(|e| e.to_string())
    }
}

/// Watchdog timing and preflight configuration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WatchdogConfig {
    /// Timeout for candidate `--self-test` and `--version` preflight commands.
    pub self_test_timeout: Duration,
    /// Total duration the promoted daemon must stay alive and healthy.
    pub observation_window: Duration,
    /// Interval between consecutive health probes during observation.
    pub probe_interval: Duration,
    /// Maximum continuous unhealthy duration before immediate rollback triggers.
    pub probe_failure_budget: Duration,
    /// Maximum time allowed for the restored `stable` daemon to become healthy.
    pub rollback_health_timeout: Duration,
    /// Optional expected daemon version verified via `--version` and `/health`.
    pub expected_version: Option<String>,
    /// Arguments passed to `hitchd-next` for preflight self-test (default `["--self-test"]`).
    pub self_test_args: Vec<OsString>,
    /// Whether to remove `hitchd-prev` once promotion succeeds.
    pub clean_prev_on_promote: bool,
    /// Optional working directory applied to spawned candidate/daemon processes.
    pub cwd: Option<PathBuf>,
    /// Optional environment overrides applied to spawned candidate/daemon processes.
    pub env: BTreeMap<OsString, OsString>,
}

impl Default for WatchdogConfig {
    fn default() -> Self {
        Self {
            self_test_timeout: Duration::from_secs(15),
            observation_window: Duration::from_secs(30),
            probe_interval: Duration::from_secs(1),
            probe_failure_budget: Duration::from_secs(10),
            rollback_health_timeout: Duration::from_secs(15),
            expected_version: None,
            self_test_args: vec![OsString::from("--self-test")],
            clean_prev_on_promote: false,
            cwd: None,
            env: BTreeMap::new(),
        }
    }
}

impl WatchdogConfig {
    fn validate(&self) -> Result<(), WatchdogError> {
        if self.self_test_timeout.is_zero() {
            return Err(WatchdogError::InvalidConfig(
                "self_test_timeout must be non-zero",
            ));
        }
        let min_window = Duration::from_millis(MIN_SELF_UPGRADE_OBSERVATION_WINDOW_MS);
        let max_window = Duration::from_millis(MAX_SELF_UPGRADE_OBSERVATION_WINDOW_MS);
        if self.observation_window < min_window || self.observation_window > max_window {
            return Err(WatchdogError::InvalidConfig(
                "observation_window must be between 500ms and 300000ms",
            ));
        }
        if self.probe_interval.is_zero() {
            return Err(WatchdogError::InvalidConfig(
                "probe_interval must be non-zero",
            ));
        }
        if self.probe_failure_budget.is_zero() {
            return Err(WatchdogError::InvalidConfig(
                "probe_failure_budget must be non-zero",
            ));
        }
        if self.rollback_health_timeout.is_zero() {
            return Err(WatchdogError::InvalidConfig(
                "rollback_health_timeout must be non-zero",
            ));
        }
        Ok(())
    }
}

/// Cause that triggered an automatic watchdog rollback.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum RollbackReason {
    ProcessExited {
        exit_code: Option<i32>,
        detail: String,
    },
    HealthProbeTimeout {
        elapsed_ms: u64,
        last_error: Option<String>,
    },
}

impl fmt::Display for RollbackReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ProcessExited { exit_code, detail } => {
                write!(f, "process exited prematurely (exit_code={exit_code:?}): {detail}")
            }
            Self::HealthProbeTimeout {
                elapsed_ms,
                last_error,
            } => write!(
                f,
                "health probe budget exhausted after {elapsed_ms}ms (last_error={last_error:?})"
            ),
        }
    }
}

/// Terminal decision produced by a watched promotion attempt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PromoteOutcome {
    Promoted {
        version: Option<String>,
        pid: u32,
        observed_ms: u64,
    },
    RolledBack {
        reason: RollbackReason,
        restored_pid: u32,
        rollback_ms: u64,
    },
}

/// Outcome paired with the live [`ManagedChild`] owned after a standalone
/// [`promote_and_watch`] call so the running daemon is not killed on return.
pub struct WatchedPromotion {
    pub outcome: PromoteOutcome,
    pub active_child: ManagedChild,
}

/// Stateful parent watchdog supervising the active `hitchd-stable` child across
/// atomic A/B upgrades and automatic rollbacks.
pub struct PromoteWatchdog {
    paths: DualSlotPaths,
    config: WatchdogConfig,
    active_child: Option<ManagedChild>,
}

impl PromoteWatchdog {
    /// Create a watchdog with no currently running daemon child.
    pub fn new(paths: DualSlotPaths, config: WatchdogConfig) -> Self {
        Self {
            paths,
            config,
            active_child: None,
        }
    }

    /// Create a watchdog taking ownership of an already-running `stable` child.
    pub fn with_running_child(
        paths: DualSlotPaths,
        config: WatchdogConfig,
        child: ManagedChild,
    ) -> Self {
        Self {
            paths,
            config,
            active_child: Some(child),
        }
    }

    /// Slot paths managed by this watchdog.
    pub fn paths(&self) -> &DualSlotPaths {
        &self.paths
    }

    /// Active watchdog configuration.
    pub fn config(&self) -> &WatchdogConfig {
        &self.config
    }

    /// Update watchdog configuration between promotion attempts.
    pub fn set_config(&mut self, config: WatchdogConfig) {
        self.config = config;
    }

    /// OS process ID of the currently supervised daemon, if any.
    pub fn active_pid(&self) -> Option<u32> {
        self.active_child.as_ref().and_then(ManagedChild::pid)
    }

    /// Shared reference to the currently supervised [`ManagedChild`].
    pub fn active_child(&self) -> Option<&ManagedChild> {
        self.active_child.as_ref()
    }

    /// Mutable reference to the currently supervised [`ManagedChild`].
    pub fn active_child_mut(&mut self) -> Option<&mut ManagedChild> {
        self.active_child.as_mut()
    }

    /// Transfer ownership of the currently supervised [`ManagedChild`] out of the watchdog.
    pub fn take_active_child(&mut self) -> Option<ManagedChild> {
        self.active_child.take()
    }

    /// Spawn the current `stable` binary under watchdog supervision.
    pub fn spawn_stable(&mut self, spawn_args: &[OsString]) -> Result<u32, WatchdogError> {
        let stable = self.paths.stable_path();
        if !stable.is_file() {
            return Err(WatchdogError::StableBinaryMissing(stable));
        }
        let child = spawn_daemon(&stable, spawn_args, &self.config)?;
        let pid = child.pid().unwrap_or(0);
        self.active_child = Some(child);
        Ok(pid)
    }

    /// Terminate the currently supervised daemon child, if present.
    pub async fn shutdown(&mut self) -> Result<(), WatchdogError> {
        if let Some(mut child) = self.active_child.take() {
            child
                .terminate()
                .await
                .map_err(WatchdogError::TerminateFailed)?;
        }
        Ok(())
    }

    /// Acquire `.hitchd-deploy-lock`, stage `source` into `hitchd-next` with
    /// mandatory SHA-256 verification, run preflight, atomically swap slots, and
    /// supervise observation/rollback — holding the deploy lock across the entire flow.
    pub async fn stage_and_promote_and_watch<'a, P: HealthProbe>(
        &mut self,
        source: impl Into<BinarySource<'a>>,
        expected_sha256: &str,
        spawn_args: &[OsString],
        probe: &P,
    ) -> Result<PromoteOutcome, WatchdogError> {
        self.config.validate()?;

        // 1. Acquire exclusive deploy lock BEFORE staging hitchd-next.
        let _lock = self.paths.acquire_deploy_lock()?;

        // 2. Stage candidate binary under the deploy lock.
        self.paths.stage_next_binary(source, expected_sha256)?;

        self.promote_and_watch_locked(spawn_args, probe).await
    }

    /// Run candidate preflight, atomically swap `next` into `stable`, launch the
    /// new daemon, and supervise it across `observation_window` with automatic
    /// rollback to `prev` on crash or probe timeout.
    pub async fn promote_and_watch<P: HealthProbe>(
        &mut self,
        spawn_args: &[OsString],
        probe: &P,
    ) -> Result<PromoteOutcome, WatchdogError> {
        self.config.validate()?;

        // 1. Acquire exclusive deploy lock.
        let _lock = self.paths.acquire_deploy_lock()?;

        self.promote_and_watch_locked(spawn_args, probe).await
    }

    async fn promote_and_watch_locked<P: HealthProbe>(
        &mut self,
        spawn_args: &[OsString],
        probe: &P,
    ) -> Result<PromoteOutcome, WatchdogError> {
        // 2. Verify candidate exists and passes --self-test (and optional --version).
        let next_path = self.paths.next_path();
        if !next_path.is_file() {
            return Err(WatchdogError::NextBinaryMissing(next_path));
        }
        run_preflight(&next_path, &self.config).await?;

        // Stop previously supervised stable daemon only after preflight succeeds.
        let had_running_previous = self.active_child.is_some();
        if let Some(mut previous) = self.active_child.take() {
            previous
                .terminate()
                .await
                .map_err(WatchdogError::TerminateFailed)?;
        }

        // 3. Atomically rotate stable -> prev and next -> stable.
        let had_stable = match swap_next_to_stable(&self.paths).await {
            Ok(had_stable) => had_stable,
            Err(err) => {
                if had_running_previous
                    && self.paths.stable_path().is_file()
                    && let Ok(restored) =
                        spawn_daemon(&self.paths.stable_path(), spawn_args, &self.config)
                {
                    self.active_child = Some(restored);
                }
                return Err(err);
            }
        };

        // 4. Spawn newly promoted stable binary and watch health across observation_window.
        let stable_path = self.paths.stable_path();
        let mut candidate_child = match spawn_daemon(&stable_path, spawn_args, &self.config) {
            Ok(child) => child,
            Err(spawn_err) => {
                let reason = RollbackReason::ProcessExited {
                    exit_code: None,
                    detail: format!("failed to start promoted binary: {spawn_err}"),
                };
                return self
                    .perform_rollback(had_stable, reason, spawn_args, probe)
                    .await;
            }
        };

        let watch_outcome = observe_candidate(&mut candidate_child, &self.config, probe).await;
        match watch_outcome {
            ObservationOutcome::Healthy {
                version,
                observed_ms,
            } => {
                let pid = candidate_child.pid().unwrap_or(0);
                self.active_child = Some(candidate_child);
                if self.config.clean_prev_on_promote {
                    let prev_path = self.paths.prev_path();
                    if prev_path.exists() {
                        let _ = remove_with_retry(&prev_path).await;
                    }
                }
                Ok(PromoteOutcome::Promoted {
                    version,
                    pid,
                    observed_ms,
                })
            }
            ObservationOutcome::Failed(reason) => {
                // Ensure the failed candidate process tree is fully reaped before rolling back files.
                let _ = candidate_child.terminate().await;
                drop(candidate_child);
                self.perform_rollback(had_stable, reason, spawn_args, probe)
                    .await
            }
        }
    }

    async fn perform_rollback<P: HealthProbe>(
        &mut self,
        had_stable: bool,
        reason: RollbackReason,
        spawn_args: &[OsString],
        probe: &P,
    ) -> Result<PromoteOutcome, WatchdogError> {
        let rollback_started = Instant::now();
        let prev_path = self.paths.prev_path();
        if !had_stable || !prev_path.is_file() {
            return Err(WatchdogError::RollbackUnavailable {
                trigger: reason,
                detail: format!("no previous backup binary at {}", prev_path.display()),
            });
        }

        if let Err(err) = restore_prev_to_stable(&self.paths).await {
            return Err(WatchdogError::RollbackFailed {
                trigger: reason,
                detail: err.to_string(),
            });
        }

        let stable_path = self.paths.stable_path();
        let mut restored = match spawn_daemon(&stable_path, spawn_args, &self.config) {
            Ok(child) => child,
            Err(err) => {
                return Err(WatchdogError::RollbackFailed {
                    trigger: reason,
                    detail: format!("failed to spawn restored stable binary: {err}"),
                });
            }
        };

        if let Err(detail) =
            wait_for_healthy(&mut restored, self.config.rollback_health_timeout, self.config.probe_interval, probe).await
        {
            let _ = restored.terminate().await;
            return Err(WatchdogError::RollbackFailed {
                trigger: reason,
                detail,
            });
        }

        let restored_pid = restored.pid().unwrap_or(0);
        let rollback_ms = rollback_started.elapsed().as_millis() as u64;
        self.active_child = Some(restored);
        Ok(PromoteOutcome::RolledBack {
            reason,
            restored_pid,
            rollback_ms,
        })
    }
}

/// Functional entry point for one-shot promotion and watching.
///
/// Returns both the [`PromoteOutcome`] and the live [`ManagedChild`] so the
/// promoted or restored daemon stays running under the caller's ownership.
pub async fn promote_and_watch<P: HealthProbe>(
    paths: &DualSlotPaths,
    config: &WatchdogConfig,
    spawn_args: &[OsString],
    probe: &P,
) -> Result<WatchedPromotion, WatchdogError> {
    let mut watchdog = PromoteWatchdog::new(paths.clone(), config.clone());
    let outcome = watchdog.promote_and_watch(spawn_args, probe).await?;
    let active_child = watchdog
        .take_active_child()
        .ok_or_else(|| WatchdogError::SlotSwapFailed {
            detail: "watchdog completed without an active daemon child".to_owned(),
        })?;
    Ok(WatchedPromotion {
        outcome,
        active_child,
    })
}

/// Functional entry point that acquires `.hitchd-deploy-lock`, stages `source`
/// into `hitchd-next`, and runs preflight + swap + observation/rollback under
/// the same exclusive lock.
pub async fn stage_and_promote_and_watch<'a, P: HealthProbe>(
    paths: &DualSlotPaths,
    source: impl Into<BinarySource<'a>>,
    expected_sha256: &str,
    config: &WatchdogConfig,
    spawn_args: &[OsString],
    probe: &P,
) -> Result<WatchedPromotion, WatchdogError> {
    let mut watchdog = PromoteWatchdog::new(paths.clone(), config.clone());
    let outcome = watchdog
        .stage_and_promote_and_watch(source, expected_sha256, spawn_args, probe)
        .await?;
    let active_child = watchdog
        .take_active_child()
        .ok_or_else(|| WatchdogError::SlotSwapFailed {
            detail: "watchdog completed without an active daemon child".to_owned(),
        })?;
    Ok(WatchedPromotion {
        outcome,
        active_child,
    })
}

enum ObservationOutcome {
    Healthy {
        version: Option<String>,
        observed_ms: u64,
    },
    Failed(RollbackReason),
}

async fn run_preflight(next_path: &Path, config: &WatchdogConfig) -> Result<(), WatchdogError> {
    let mut self_test_spec = ManagedCommandSpec::new(next_path).args(config.self_test_args.iter());
    apply_spawn_context(&mut self_test_spec, config);
    let self_test_out = match spawn_and_capture(self_test_spec, config.self_test_timeout).await {
        Ok(out) => out,
        Err(ProcessCageError::Timeout(limit)) => return Err(WatchdogError::SelfTestTimedOut(limit)),
        Err(source) => {
            return Err(WatchdogError::SpawnFailed {
                path: next_path.to_path_buf(),
                source,
            });
        }
    };
    if !self_test_out.status.success() {
        let stderr = String::from_utf8_lossy(&self_test_out.stderr)
            .trim()
            .to_owned();
        let detail = if stderr.is_empty() {
            String::from_utf8_lossy(&self_test_out.stdout)
                .trim()
                .to_owned()
        } else {
            stderr
        };
        return Err(WatchdogError::SelfTestFailed {
            exit_code: self_test_out.status.code(),
            stderr: detail,
        });
    }

    if let Some(expected) = &config.expected_version {
        let mut ver_spec = ManagedCommandSpec::new(next_path).arg("--version");
        apply_spawn_context(&mut ver_spec, config);
        let ver_out = match spawn_and_capture(ver_spec, config.self_test_timeout).await {
            Ok(out) => out,
            Err(ProcessCageError::Timeout(limit)) => {
                return Err(WatchdogError::SelfTestTimedOut(limit));
            }
            Err(source) => {
                return Err(WatchdogError::SpawnFailed {
                    path: next_path.to_path_buf(),
                    source,
                });
            }
        };
        let stdout = String::from_utf8_lossy(&ver_out.stdout).trim().to_owned();
        let prefixed = format!("hitchd {expected}");
        if !ver_out.status.success() || (stdout != prefixed && stdout != *expected) {
            return Err(WatchdogError::VersionMismatch {
                expected: expected.clone(),
                actual: stdout,
            });
        }
    }

    Ok(())
}

fn apply_spawn_context(spec: &mut ManagedCommandSpec, config: &WatchdogConfig) {
    if let Some(cwd) = &config.cwd {
        spec.cwd = Some(cwd.clone());
    }
    for (key, value) in &config.env {
        spec.env.insert(key.clone(), value.clone());
    }
}

fn spawn_daemon(
    binary: &Path,
    spawn_args: &[OsString],
    config: &WatchdogConfig,
) -> Result<ManagedChild, WatchdogError> {
    let mut spec = ManagedCommandSpec::new(binary)
        .args(spawn_args.iter())
        .stdin(StdioMode::Null)
        .stdout(StdioMode::Null)
        .stderr(StdioMode::Null);
    apply_spawn_context(&mut spec, config);
    ManagedChild::spawn(spec).map_err(|source| WatchdogError::SpawnFailed {
        path: binary.to_path_buf(),
        source,
    })
}

async fn observe_candidate<P: HealthProbe>(
    child: &mut ManagedChild,
    config: &WatchdogConfig,
    probe: &P,
) -> ObservationOutcome {
    let started = Instant::now();
    let mut unhealthy_since: Option<Instant> = Some(started);
    let mut ever_healthy = false;
    let mut last_version: Option<String> = None;
    let mut last_error: Option<String> = None;

    loop {
        if let Some(reason) = check_child_exited(child) {
            return ObservationOutcome::Failed(reason);
        }

        let now = Instant::now();
        if let Some(since) = unhealthy_since {
            let unhealthy_elapsed = now.saturating_duration_since(since);
            if unhealthy_elapsed >= config.probe_failure_budget {
                return ObservationOutcome::Failed(RollbackReason::HealthProbeTimeout {
                    elapsed_ms: unhealthy_elapsed.as_millis() as u64,
                    last_error,
                });
            }
        }

        let probe_started = Instant::now();
        let probe_deadline = match unhealthy_since {
            Some(since) => config
                .probe_failure_budget
                .saturating_sub(probe_started.saturating_duration_since(since)),
            None => config.probe_failure_budget,
        };
        if probe_deadline.is_zero() {
            return ObservationOutcome::Failed(RollbackReason::HealthProbeTimeout {
                elapsed_ms: unhealthy_since
                    .map(|s| s.elapsed().as_millis() as u64)
                    .unwrap_or(0),
                last_error,
            });
        }

        let probe_result = tokio::select! {
            exit = child.wait() => {
                return ObservationOutcome::Failed(exit_result_to_reason(exit));
            }
            res = timeout(probe_deadline, probe.check()) => res,
        };

        match probe_result {
            Ok(Ok(status)) => {
                if let Some(expected) = &config.expected_version
                    && status.daemon_version != *expected
                {
                    unhealthy_since.get_or_insert(probe_started);
                    last_error = Some(format!(
                        "health daemon_version mismatch: expected {expected}, got {}",
                        status.daemon_version
                    ));
                } else {
                    ever_healthy = true;
                    unhealthy_since = None;
                    last_error = None;
                    last_version = Some(status.daemon_version);
                }
            }
            Ok(Err(err)) => {
                unhealthy_since.get_or_insert(probe_started);
                last_error = Some(err);
            }
            Err(_) => {
                unhealthy_since.get_or_insert(probe_started);
                last_error = Some(format!(
                    "health probe timed out after {probe_deadline:?}"
                ));
            }
        }

        let after_probe = Instant::now();
        if let Some(since) = unhealthy_since {
            let unhealthy_elapsed = after_probe.saturating_duration_since(since);
            if unhealthy_elapsed >= config.probe_failure_budget {
                return ObservationOutcome::Failed(RollbackReason::HealthProbeTimeout {
                    elapsed_ms: unhealthy_elapsed.as_millis() as u64,
                    last_error,
                });
            }
        }

        let observed = after_probe.saturating_duration_since(started);
        if observed >= config.observation_window {
            if let Some(reason) = check_child_exited(child) {
                return ObservationOutcome::Failed(reason);
            }
            if ever_healthy && unhealthy_since.is_none() {
                return ObservationOutcome::Healthy {
                    version: last_version,
                    observed_ms: observed.as_millis() as u64,
                };
            }
            let elapsed_ms = unhealthy_since
                .map(|s| after_probe.saturating_duration_since(s).as_millis() as u64)
                .unwrap_or_else(|| observed.as_millis() as u64);
            return ObservationOutcome::Failed(RollbackReason::HealthProbeTimeout {
                elapsed_ms,
                last_error,
            });
        }

        let remaining_window = config.observation_window.saturating_sub(observed);
        let remaining_budget = match unhealthy_since {
            Some(since) => config
                .probe_failure_budget
                .saturating_sub(after_probe.saturating_duration_since(since)),
            None => config.probe_failure_budget,
        };
        let sleep_for = config
            .probe_interval
            .min(remaining_window)
            .min(remaining_budget);

        if !sleep_for.is_zero() {
            tokio::select! {
                exit = child.wait() => {
                    return ObservationOutcome::Failed(exit_result_to_reason(exit));
                }
                _ = sleep(sleep_for) => {}
            }
        }
    }
}

async fn wait_for_healthy<P: HealthProbe>(
    child: &mut ManagedChild,
    budget: Duration,
    probe_interval: Duration,
    probe: &P,
) -> Result<HealthStatus, String> {
    let started = Instant::now();
    let poll_interval = probe_interval.min(ROLLBACK_POLL_CAP);
    let mut last_error: Option<String> = None;

    loop {
        if let Some(reason) = check_child_exited(child) {
            return Err(format!("restored stable {reason}"));
        }
        let remaining = budget.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Err(format!(
                "restored stable did not become healthy within {budget:?} (last_error={last_error:?})"
            ));
        }

        let result = tokio::select! {
            exit = child.wait() => {
                return Err(format!("restored stable {}", exit_result_to_reason(exit)));
            }
            res = timeout(remaining, probe.check()) => res,
        };

        match result {
            Ok(Ok(status)) => return Ok(status),
            Ok(Err(err)) => last_error = Some(err),
            Err(_) => {
                return Err(format!(
                    "restored stable health probe timed out within {budget:?} (last_error={last_error:?})"
                ));
            }
        }

        let sleep_for = poll_interval.min(budget.saturating_sub(started.elapsed()));
        if !sleep_for.is_zero() {
            tokio::select! {
                exit = child.wait() => {
                    return Err(format!("restored stable {}", exit_result_to_reason(exit)));
                }
                _ = sleep(sleep_for) => {}
            }
        }
    }
}

fn check_child_exited(child: &mut ManagedChild) -> Option<RollbackReason> {
    match child.try_wait() {
        Ok(Some(status)) => Some(RollbackReason::ProcessExited {
            exit_code: status.code(),
            detail: format!("exit status {status}"),
        }),
        Ok(None) => None,
        Err(err) => Some(RollbackReason::ProcessExited {
            exit_code: None,
            detail: format!("failed to inspect process state: {err}"),
        }),
    }
}

fn exit_result_to_reason(
    result: Result<std::process::ExitStatus, ProcessCageError>,
) -> RollbackReason {
    match result {
        Ok(status) => RollbackReason::ProcessExited {
            exit_code: status.code(),
            detail: format!("exit status {status}"),
        },
        Err(err) => RollbackReason::ProcessExited {
            exit_code: None,
            detail: format!("wait failed: {err}"),
        },
    }
}

async fn swap_next_to_stable(paths: &DualSlotPaths) -> Result<bool, WatchdogError> {
    let stable = paths.stable_path();
    let next = paths.next_path();
    let prev = paths.prev_path();

    if prev.exists() {
        clear_stale_slot(&prev, paths.exe_suffix())
            .await
            .map_err(|err| WatchdogError::SlotSwapFailed {
                detail: format!("failed to clear stale prev slot {}: {err}", prev.display()),
            })?;
    }

    let had_stable = stable.exists();
    if had_stable {
        replace_file_atomically(&stable, &prev, paths.exe_suffix())
            .await
            .map_err(|err| WatchdogError::SlotSwapFailed {
                detail: format!("failed to rotate stable to prev: {err}"),
            })?;
    }

    if let Err(err) = replace_file_atomically(&next, &stable, paths.exe_suffix()).await {
        if had_stable {
            let _ = replace_file_atomically(&prev, &stable, paths.exe_suffix()).await;
        }
        return Err(WatchdogError::SlotSwapFailed {
            detail: format!("failed to move next into stable: {err}"),
        });
    }

    Ok(had_stable)
}

async fn restore_prev_to_stable(paths: &DualSlotPaths) -> Result<(), WatchdogError> {
    let prev = paths.prev_path();
    let stable = paths.stable_path();
    replace_file_atomically(&prev, &stable, paths.exe_suffix())
        .await
        .map_err(|err| WatchdogError::SlotSwapFailed {
            detail: format!("failed to restore prev into stable: {err}"),
        })
}

async fn clear_stale_slot(path: &Path, exe_suffix: &str) -> io::Result<()> {
    match remove_with_retry(path).await {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) if is_transient_lock_error(&err) => {
            let displaced = displaced_sibling(path, "stale", exe_suffix);
            rename_with_retry(path, &displaced).await?;
            let _ = fs::remove_file(&displaced);
            Ok(())
        }
        Err(err) => Err(err),
    }
}

async fn replace_file_atomically(from: &Path, to: &Path, exe_suffix: &str) -> io::Result<()> {
    match rename_with_retry(from, to).await {
        Ok(()) => Ok(()),
        Err(err) if is_transient_lock_error(&err) && to.exists() => {
            // On Windows a running or transiently held executable can still be
            // renamed aside even when overwriting it directly returns sharing/access errors.
            let displaced = displaced_sibling(to, "displaced", exe_suffix);
            rename_with_retry(to, &displaced).await?;
            match rename_with_retry(from, to).await {
                Ok(()) => {
                    let _ = fs::remove_file(&displaced);
                    Ok(())
                }
                Err(swap_err) => {
                    let _ = rename_with_retry(&displaced, to).await;
                    Err(swap_err)
                }
            }
        }
        Err(err) => Err(err),
    }
}

fn displaced_sibling(path: &Path, tag: &str, exe_suffix: &str) -> PathBuf {
    let name = format!(".hitchd-{tag}-{}{exe_suffix}", uuid::Uuid::new_v4());
    path.with_file_name(name)
}

async fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut attempt = 0usize;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) if is_transient_lock_error(&err) && attempt + 1 < SWAP_RETRY_ATTEMPTS => {
                attempt += 1;
                sleep(SWAP_RETRY_DELAY).await;
            }
            Err(err) => return Err(err),
        }
    }
}

async fn remove_with_retry(path: &Path) -> io::Result<()> {
    let mut attempt = 0usize;
    loop {
        match fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) if is_transient_lock_error(&err) && attempt + 1 < SWAP_RETRY_ATTEMPTS => {
                attempt += 1;
                sleep(SWAP_RETRY_DELAY).await;
            }
            Err(err) => return Err(err),
        }
    }
}

fn is_transient_lock_error(err: &io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(err.raw_os_error(), Some(5 | 32))
            || err.kind() == io::ErrorKind::PermissionDenied
    }
    #[cfg(not(windows))]
    {
        let _ = err;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dual_slot_paths_resolve_windows_and_unix_names() {
        let win = DualSlotPaths::with_exe_suffix(PathBuf::from("/tmp/hitch/bin"), ".exe");
        assert_eq!(win.stable_path(), PathBuf::from("/tmp/hitch/bin/hitchd-stable.exe"));
        assert_eq!(win.next_path(), PathBuf::from("/tmp/hitch/bin/hitchd-next.exe"));
        assert_eq!(win.prev_path(), PathBuf::from("/tmp/hitch/bin/hitchd-prev.exe"));
        assert_eq!(
            win.deploy_lock_path(),
            PathBuf::from("/tmp/hitch/bin/.hitchd-deploy-lock")
        );

        let unix = DualSlotPaths::with_exe_suffix(PathBuf::from("/tmp/hitch/bin"), "");
        assert_eq!(unix.stable_path(), PathBuf::from("/tmp/hitch/bin/hitchd-stable"));
        assert_eq!(unix.next_path(), PathBuf::from("/tmp/hitch/bin/hitchd-next"));
        assert_eq!(unix.prev_path(), PathBuf::from("/tmp/hitch/bin/hitchd-prev"));
    }

    #[test]
    fn stage_next_binary_verifies_sha256_and_replaces_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
        let payload = b"candidate-binary-v1";
        let sha = hex::encode(Sha256::digest(payload));

        let err = paths
            .stage_next_binary(payload.as_slice(), &"0".repeat(64))
            .unwrap_err();
        assert!(matches!(err, WatchdogError::ChecksumMismatch { .. }));
        assert!(!paths.next_path().exists());

        let staged = paths.stage_next_binary(payload.as_slice(), &sha).unwrap();
        assert_eq!(staged.path, paths.next_path());
        assert_eq!(staged.sha256_hex, sha);
        assert_eq!(staged.byte_size, payload.len() as u64);
        assert_eq!(fs::read(paths.next_path()).unwrap(), payload);

        let payload_v2 = b"candidate-binary-v2-longer";
        let sha_v2 = hex::encode(Sha256::digest(payload_v2));
        let staged_v2 = paths
            .stage_next_binary(payload_v2.as_slice(), &sha_v2)
            .unwrap();
        assert_eq!(staged_v2.sha256_hex, sha_v2);
        assert_eq!(fs::read(paths.next_path()).unwrap(), payload_v2);
    }
}
