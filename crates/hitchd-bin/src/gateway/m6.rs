//! Milestone 6 gateway wiring: remote/local `node.self_upgrade` A/B watchdog
//! orchestration, cross-node `observability.trace_waterfall` aggregation, and
//! mesh-wide `observability.mesh_dashboard` aggregation with strict anti-recursion.

use super::{
    GatewayState, RpcResult, now_ms,
    rpc::{error, internal, invalid},
};
use crate::{
    observability::{
        aggregate_mesh_dashboard, build_local_issue_waterfall, build_local_resource_snapshot,
        build_local_trace_waterfall, merge_remote_waterfalls, offline_resource_snapshot,
    },
    watchdog::{
        DualSlotPaths, HttpHealthProbe, PromoteOutcome, PromoteWatchdog, WatchdogConfig,
        WatchdogError, validate_observation_window_ms,
    },
};
use hitchd_acp::{
    config::{HitchHomePaths, NodeLocalConfig},
    process_cage::{ManagedCommandSpec, spawn_and_capture},
};
use hitchd_protocol::*;
use std::{
    ffi::OsString,
    fs,
    net::{SocketAddr, TcpListener},
    path::{Component, Path, PathBuf},
    time::{Duration, Instant, SystemTime},
};
use tokio::time::timeout;

const REMOTE_TRACE_TIMEOUT: Duration = Duration::from_secs(5);
const REMOTE_DASHBOARD_TIMEOUT: Duration = Duration::from_secs(3);
const HTTPS_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);
const PROBE_FAILURE_BUDGET: Duration = Duration::from_secs(10);

pub(super) struct UpgradeController {
    watchdog: PromoteWatchdog,
    probe_addr: Option<SocketAddr>,
    canary_home: PathBuf,
}

impl UpgradeController {
    pub(super) fn new(home: &HitchHomePaths) -> Self {
        let paths = DualSlotPaths::from_home(home);
        let canary_home = home.state_sqlite().with_file_name("upgrade-canary");
        Self {
            watchdog: PromoteWatchdog::new(paths, WatchdogConfig::default()),
            probe_addr: None,
            canary_home,
        }
    }

    fn ensure_probe_addr(&mut self) -> Result<SocketAddr, std::io::Error> {
        if let Some(addr) = self.probe_addr {
            return Ok(addr);
        }
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        drop(listener);
        self.probe_addr = Some(addr);
        Ok(addr)
    }

    fn prepare_canary_home(
        &self,
        node_id: &str,
        display_name: &str,
        probe_addr: SocketAddr,
    ) -> Result<PathBuf, String> {
        fs::create_dir_all(&self.canary_home)
            .map_err(|err| format!("failed to prepare upgrade canary directory: {err}"))?;
        let canary = HitchHomePaths::new(&self.canary_home);
        let mut config = NodeLocalConfig::load_or_default(&canary)
            .map_err(|err| format!("failed to load upgrade canary config: {err}"))?;
        config.node_id = node_id.to_owned();
        config.display_name = display_name.to_owned();
        config.listen_addr = probe_addr.to_string();
        config
            .save_atomic(&canary)
            .map_err(|err| format!("failed to persist upgrade canary config: {err}"))?;
        Ok(self.canary_home.clone())
    }
}

fn utc_today() -> String {
    humantime::format_rfc3339_seconds(SystemTime::now()).to_string()[..10].to_owned()
}

fn validate_utc_date(date: &str) -> bool {
    let bytes = date.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let year: u32 = match date[0..4].parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let month: u32 = match date[5..7].parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let day: u32 = match date[8..10].parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    (1970..=9999).contains(&year) && (1..=12).contains(&month) && (1..=31).contains(&day)
}

enum ParsedUpgradeSource<'a> {
    Https(&'a str),
    CacheBin(&'a str),
}

fn parse_upgrade_source(source: &str) -> Result<ParsedUpgradeSource<'_>, String> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("upgrade source must not be empty".to_owned());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("upgrade source contains control characters".to_owned());
    }

    if let Some(rest) = trimmed.strip_prefix("https://") {
        if rest.is_empty()
            || rest.starts_with('/')
            || rest.chars().any(char::is_whitespace)
            || rest.contains("..")
        {
            return Err("invalid https:// upgrade source URL".to_owned());
        }
        return Ok(ParsedUpgradeSource::Https(trimmed));
    }

    if let Some(cache_name) = trimmed.strip_prefix("cache://") {
        if cache_name.is_empty()
            || cache_name.contains('/')
            || cache_name.contains('\\')
            || cache_name.contains("..")
            || cache_name.contains(':')
        {
            return Err("cache:// source must be a single safe filename".to_owned());
        }
        let rel = Path::new(cache_name);
        let mut components = rel.components();
        let single_normal = matches!(
            (components.next(), components.next()),
            (Some(Component::Normal(_)), None)
        );
        if !single_normal {
            return Err("cache:// source must be a single safe filename".to_owned());
        }
        return Ok(ParsedUpgradeSource::CacheBin(cache_name));
    }

    Err(
        "disallowed upgrade source (only cache://<name> under HITCH_HOME/cache/bins and https:// URLs are allowed)"
            .to_owned(),
    )
}

fn validate_expected_sha256(expected: Option<&str>) -> Result<String, String> {
    let raw = expected
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "expected_sha256 is required and must be a 64-character hex SHA-256 digest".to_owned()
        })?;
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("expected_sha256 must be a valid 64-character hex SHA-256 digest".to_owned());
    }
    Ok(raw.to_ascii_lowercase())
}

enum ResolvedSource {
    LocalFile(PathBuf),
    DownloadedTemp(tempfile::NamedTempFile),
}

impl ResolvedSource {
    fn path(&self) -> &Path {
        match self {
            Self::LocalFile(path) => path.as_path(),
            Self::DownloadedTemp(tmp) => tmp.path(),
        }
    }
}

async fn resolve_upgrade_source(
    parsed: ParsedUpgradeSource<'_>,
    home_dir: &Path,
    bin_dir: &Path,
) -> Result<ResolvedSource, String> {
    match parsed {
        ParsedUpgradeSource::Https(url) => {
            fs::create_dir_all(bin_dir)
                .map_err(|err| format!("failed to create bin directory: {err}"))?;
            let tmp = tempfile::Builder::new()
                .prefix(".hitchd-https-download-")
                .tempfile_in(bin_dir)
                .map_err(|err| format!("failed to allocate download temp file: {err}"))?;
            let spec = ManagedCommandSpec::new("curl")
                .args([
                    "-fsSL",
                    "--proto",
                    "=https",
                    "--proto-redir",
                    "=https",
                    "--tlsv1.2",
                    "--max-redirs",
                    "5",
                    "-o",
                ])
                .arg(tmp.path())
                .arg("--")
                .arg(url);
            let output = spawn_and_capture(spec, HTTPS_DOWNLOAD_TIMEOUT)
                .await
                .map_err(|err| format!("failed to download https:// upgrade source: {err}"))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
                return Err(format!(
                    "https:// upgrade download failed (exit={:?}): {stderr}",
                    output.status.code()
                ));
            }
            Ok(ResolvedSource::DownloadedTemp(tmp))
        }
        ParsedUpgradeSource::CacheBin(cache_name) => {
            let cache_root = home_dir.join("cache").join("bins");
            let candidate = cache_root.join(cache_name);
            let canonical_root = fs::canonicalize(&cache_root)
                .map_err(|_| "upgrade cache/bins directory does not exist".to_owned())?;
            let canonical_file = fs::canonicalize(&candidate)
                .map_err(|_| format!("cached upgrade binary not found: {cache_name}"))?;
            if !canonical_file.starts_with(&canonical_root) || !canonical_file.is_file() {
                return Err(
                    "cached upgrade binary escapes controlled cache/bins directory".to_owned(),
                );
            }
            Ok(ResolvedSource::LocalFile(canonical_file))
        }
    }
}

async fn probe_binary_version(binary: &Path) -> Option<String> {
    if !binary.is_file() {
        return None;
    }
    let spec = ManagedCommandSpec::new(binary).arg("--version");
    let out = spawn_and_capture(spec, Duration::from_secs(5)).await.ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if text.is_empty() {
        return None;
    }
    Some(text.strip_prefix("hitchd ").unwrap_or(&text).to_owned())
}

impl GatewayState {
    pub(super) async fn self_upgrade(
        &self,
        params: NodeSelfUpgradeParams,
    ) -> RpcResult<NodeSelfUpgradeResult> {
        if let Some(target) = &params.target_node_id {
            self.local(target)?;
        }

        // Validate observation_window_ms BEFORE acquiring any upgrade or deploy lock.
        let observation_window_ms = params
            .observation_window_ms
            .unwrap_or(DEFAULT_SELF_UPGRADE_OBSERVATION_WINDOW_MS);
        let observation_window = validate_observation_window_ms(observation_window_ms)
            .map_err(|err| error(-32602, &err.to_string()))?;

        let node_id = self.mesh.identity.node_id().clone();
        let display_name = self.registry.config().display_name.clone();
        let mut controller = self.upgrade.lock().await;

        let stable_path = controller.watchdog.paths().stable_path();
        let previous_version = if let Some(probed) = probe_binary_version(&stable_path).await {
            probed
        } else {
            self.daemon_version()
        };

        let rejected = |reason: String, observed_ms: u64| NodeSelfUpgradeResult {
            node_id: node_id.clone(),
            outcome: SelfUpgradeOutcomeKind::Rejected,
            previous_version: previous_version.clone(),
            active_version: previous_version.clone(),
            observed_ms,
            rollback_reason: Some(self.redactor.redact_str(&reason)),
        };

        let started = Instant::now();
        let parsed_source = match parse_upgrade_source(&params.source) {
            Ok(parsed) => parsed,
            Err(reason) => return Ok(rejected(reason, 0)),
        };
        let expected_sha256 = match validate_expected_sha256(params.expected_sha256.as_deref()) {
            Ok(sha) => sha,
            Err(reason) => return Ok(rejected(reason, 0)),
        };

        let resolved = match resolve_upgrade_source(
            parsed_source,
            &self.data_dir(),
            controller.watchdog.paths().bin_dir(),
        )
        .await
        {
            Ok(source) => source,
            Err(reason) => return Ok(rejected(reason, started.elapsed().as_millis() as u64)),
        };

        let probe_addr = match controller.ensure_probe_addr() {
            Ok(addr) => addr,
            Err(err) => {
                return Ok(rejected(
                    format!("failed to reserve loopback health probe port: {err}"),
                    started.elapsed().as_millis() as u64,
                ));
            }
        };
        let canary_home = match controller.prepare_canary_home(&node_id.0, &display_name, probe_addr)
        {
            Ok(path) => path,
            Err(reason) => return Ok(rejected(reason, started.elapsed().as_millis() as u64)),
        };

        let probe_interval = (observation_window / 4)
            .clamp(Duration::from_millis(50), Duration::from_secs(1));

        let mut config = WatchdogConfig {
            observation_window,
            probe_interval,
            probe_failure_budget: PROBE_FAILURE_BUDGET,
            expected_version: params.expected_version.clone(),
            ..WatchdogConfig::default()
        };
        config.env.insert(
            OsString::from("HITCH_UPGRADE_NODE_ID"),
            OsString::from(&node_id.0),
        );
        config.env.insert(
            OsString::from("HITCH_UPGRADE_LISTEN"),
            OsString::from(probe_addr.to_string()),
        );
        controller.watchdog.set_config(config);

        let spawn_args = vec![
            OsString::from("daemon"),
            OsString::from("--listen"),
            OsString::from(probe_addr.to_string()),
            OsString::from("--home"),
            canary_home.into_os_string(),
        ];
        let probe = HttpHealthProbe::new(probe_addr).with_expected_node_id(&node_id.0);

        match controller
            .watchdog
            .stage_and_promote_and_watch(resolved.path(), &expected_sha256, &spawn_args, &probe)
            .await
        {
            Ok(PromoteOutcome::Promoted {
                version,
                observed_ms,
                ..
            }) => {
                let active_version = version
                    .or(params.expected_version)
                    .unwrap_or_else(|| previous_version.clone());
                self.set_daemon_version(active_version.clone());
                Ok(NodeSelfUpgradeResult {
                    node_id,
                    outcome: SelfUpgradeOutcomeKind::Promoted,
                    previous_version,
                    active_version,
                    observed_ms,
                    rollback_reason: None,
                })
            }
            Ok(PromoteOutcome::RolledBack {
                reason,
                rollback_ms,
                ..
            }) => {
                self.set_daemon_version(previous_version.clone());
                Ok(NodeSelfUpgradeResult {
                    node_id,
                    outcome: SelfUpgradeOutcomeKind::RolledBack,
                    previous_version: previous_version.clone(),
                    active_version: previous_version,
                    observed_ms: rollback_ms,
                    rollback_reason: Some(self.redactor.redact_str(&reason.to_string())),
                })
            }
            Err(
                err @ (WatchdogError::InvalidConfig(_)
                | WatchdogError::InvalidSha256(_)
                | WatchdogError::ChecksumMismatch { .. }
                | WatchdogError::DeployLockBusy(_)
                | WatchdogError::NextBinaryMissing(_)
                | WatchdogError::SelfTestFailed { .. }
                | WatchdogError::SelfTestTimedOut(_)
                | WatchdogError::VersionMismatch { .. }),
            ) => Ok(rejected(
                err.to_string(),
                started.elapsed().as_millis() as u64,
            )),
            Err(err) => Ok(rejected(
                err.to_string(),
                started.elapsed().as_millis() as u64,
            )),
        }
    }

    pub(super) async fn trace_waterfall(
        &self,
        params: TraceWaterfallParams,
    ) -> RpcResult<TraceWaterfall> {
        let trace_id = params
            .trace_id
            .filter(|id| !id.0.trim().is_empty());
        let issue_id = params
            .issue_id
            .filter(|id| !id.0.trim().is_empty());
        if trace_id.is_none() && issue_id.is_none() {
            return Err(invalid());
        }

        let local_node_id = self.mesh.identity.node_id().clone();
        let artifacts = self.artifacts()?;
        let (mut local, resolved_trace_id) = match (&trace_id, &issue_id) {
            (Some(tid), _) => {
                let mut wf = build_local_trace_waterfall(
                    &self.hub.storage,
                    Some(&artifacts),
                    &local_node_id,
                    tid,
                    &self.redactor,
                )
                .map_err(internal)?;
                if wf.issue_id.is_none() {
                    wf.issue_id = issue_id.clone();
                }
                (wf, Some(tid.clone()))
            }
            (None, Some(iid)) => {
                match build_local_issue_waterfall(
                    &self.hub.storage,
                    Some(&artifacts),
                    &local_node_id,
                    iid,
                    &self.redactor,
                )
                .map_err(internal)?
                {
                    Some(wf) => {
                        let synthetic = format!("issue:{}", iid.0);
                        let real_tid = (wf.trace_id.0 != synthetic).then(|| wf.trace_id.clone());
                        (wf, real_tid)
                    }
                    None => (
                        TraceWaterfall {
                            trace_id: TraceId(format!("issue:{}", iid.0)),
                            issue_id: Some(iid.clone()),
                            started_at_ms: 0,
                            ended_at_ms: 0,
                            total_duration_ms: 0,
                            nodes_involved: Vec::new(),
                            spans: Vec::new(),
                        },
                        None,
                    ),
                }
            }
            (None, None) => unreachable!(),
        };

        if params.include_remote_nodes == Some(false) {
            return Ok(local);
        }

        let peers = self.mesh.peers.list_peers().map_err(internal)?;
        let remote_params = TraceWaterfallParams {
            trace_id: resolved_trace_id.clone(),
            issue_id: issue_id.clone().or_else(|| local.issue_id.clone()),
            // Strict single-node anti-recursion guard: peers must NEVER fan out again.
            include_remote_nodes: Some(false),
        };

        let queries = peers.into_iter().filter_map(|peer| {
            let peer_id = peer.peer_node_id;
            if peer_id == local_node_id || self.mesh.router.route_to(&peer_id).is_err() {
                return None;
            }
            let call = RpcCall::ObservabilityTraceWaterfall(remote_params.clone());
            Some(async move {
                match timeout(
                    REMOTE_TRACE_TIMEOUT,
                    self.mesh.request(&peer_id, JsonRpcId::Null, call),
                )
                .await
                {
                    Ok(Ok(value)) => serde_json::from_value::<TraceWaterfall>(value).ok(),
                    _ => None,
                }
            })
        });

        let mut remotes: Vec<TraceWaterfall> = futures::future::join_all(queries)
            .await
            .into_iter()
            .flatten()
            .collect();

        // If local node had no local thread for issue_id and synthesized a placeholder trace_id
        // ("issue:<id>"), normalize local (even when local.spans is non-empty, e.g. verify_gate
        // or artifact spans) and any synthetic peer waterfalls to the real trace_id discovered
        // on a remote peer before merging.
        if resolved_trace_id.is_none()
            && let Some(ref iid) = issue_id
        {
            let synthetic = format!("issue:{}", iid.0);
            let real_trace_id = remotes
                .iter()
                .filter(|wf| wf.trace_id.0 != synthetic && !wf.trace_id.0.starts_with("issue:"))
                .min_by(|a, b| {
                    a.spans
                        .is_empty()
                        .cmp(&b.spans.is_empty())
                        .then_with(|| a.started_at_ms.cmp(&b.started_at_ms))
                        .then_with(|| a.trace_id.cmp(&b.trace_id))
                })
                .map(|wf| wf.trace_id.clone());

            if let Some(real_tid) = real_trace_id {
                if local.trace_id.0 == synthetic {
                    local.trace_id = real_tid.clone();
                }
                for remote in &mut remotes {
                    if remote.trace_id.0 == synthetic {
                        remote.trace_id = real_tid.clone();
                    }
                }
            }
        }

        Ok(merge_remote_waterfalls(local, remotes))
    }

    pub(super) async fn mesh_dashboard(
        &self,
        params: MeshDashboardParams,
        fanout_remote: bool,
    ) -> RpcResult<MeshResourceDashboard> {
        let utc_date = match params.utc_date {
            Some(date) => {
                if !validate_utc_date(&date) {
                    return Err(error(-32602, "Invalid utc_date (expected YYYY-MM-DD)"));
                }
                date
            }
            None => utc_today(),
        };

        let now = now_ms();
        let config = self.registry.config();
        let local_node_id = self.mesh.identity.node_id().clone();
        let local_snapshot = build_local_resource_snapshot(
            &self.hub.storage,
            &local_node_id,
            &config.display_name,
            config.budget_and_safety.daily_api_cap_usd,
            &utc_date,
            now,
        )
        .map_err(internal)?;

        let mut snapshots = vec![local_snapshot];

        if fanout_remote {
            let peers = self.mesh.peers.list_peers().map_err(internal)?;
            let peer_queries = peers.into_iter().filter_map(|peer| {
                let peer_id = peer.peer_node_id;
                if peer_id == local_node_id {
                    return None;
                }
                let alias = peer.alias;
                let date = utc_date.clone();
                let online_route = self.mesh.router.route_to(&peer_id).is_ok();
                Some(async move {
                    if !online_route {
                        return offline_resource_snapshot(peer_id, &alias, &date);
                    }
                    let call = RpcCall::ObservabilityMeshDashboard(MeshDashboardParams {
                        utc_date: Some(date.clone()),
                    });
                    match timeout(
                        REMOTE_DASHBOARD_TIMEOUT,
                        self.mesh.request(&peer_id, JsonRpcId::Null, call),
                    )
                    .await
                    {
                        Ok(Ok(value)) => {
                            if let Ok(remote_dash) =
                                serde_json::from_value::<MeshResourceDashboard>(value)
                                && let Some(mut snap) = remote_dash
                                    .nodes
                                    .into_iter()
                                    .find(|n| n.node_id == peer_id)
                            {
                                snap.online = true;
                                return snap;
                            }
                            offline_resource_snapshot(peer_id, &alias, &date)
                        }
                        _ => offline_resource_snapshot(peer_id, &alias, &date),
                    }
                })
            });
            snapshots.extend(futures::future::join_all(peer_queries).await);
        }

        Ok(aggregate_mesh_dashboard(snapshots, &utc_date, now))
    }
}
