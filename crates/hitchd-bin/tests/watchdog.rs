//! Real-process integration tests for the A/B dual-slot hot-upgrade watchdog.
//!
//! Compiles tiny standalone native fixture executables once per test binary run
//! via `rustc` so every slot (`hitchd-stable`, `hitchd-next`, `hitchd-prev`) is
//! an actual OS executable spawned and reaped through `ManagedChild`.

use async_trait::async_trait;
use hitchd_bin::watchdog::{
    DualSlotPaths, HealthProbe, HealthStatus, HttpHealthProbe,
    MAX_SELF_UPGRADE_OBSERVATION_WINDOW_MS, MIN_SELF_UPGRADE_OBSERVATION_WINDOW_MS,
    PromoteOutcome, PromoteWatchdog, RollbackReason, WatchdogConfig, WatchdogError,
    promote_and_watch, stage_and_promote_and_watch, validate_observation_window_ms,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs,
    net::{SocketAddr, TcpListener},
    path::{Path, PathBuf},
    process::Command,
    sync::OnceLock,
    time::{Duration, Instant},
};

const FIXTURE_SOURCE: &str = r##"
use std::env;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::ExitCode;
use std::thread;
use std::time::Duration;

const VERSION: &str = env!("FIXTURE_VERSION");
const MODE: &str = env!("FIXTURE_MODE");

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version") {
        println!("hitchd {VERSION}");
        return ExitCode::SUCCESS;
    }
    if args.iter().any(|a| a == "--self-test") {
        if MODE == "bad_selftest" {
            eprintln!("fixture self-test deliberately failed");
            return ExitCode::from(17);
        }
        println!(r#"{{"self_test":"ok","version":"{VERSION}"}}"#);
        return ExitCode::SUCCESS;
    }

    let mut listen: Option<String> = None;
    let mut node_id = String::from("node-test");
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--listen" if i + 1 < args.len() => {
                listen = Some(args[i + 1].clone());
                i += 2;
            }
            "--node-id" if i + 1 < args.len() => {
                node_id = args[i + 1].clone();
                i += 2;
            }
            _ => i += 1,
        }
    }

    match MODE {
        "crash_fast" => {
            thread::sleep(Duration::from_millis(200));
            eprintln!("fixture crashed after 200ms");
            ExitCode::from(42)
        }
        "hang_unresponsive" => {
            // Stay alive and optionally accept TCP connections without ever replying.
            let _listener = listen.as_deref().and_then(|addr| TcpListener::bind(addr).ok());
            if let Some(ref listener) = _listener {
                let mut held = Vec::new();
                for stream in listener.incoming().flatten() {
                    held.push(stream);
                }
            }
            loop {
                thread::sleep(Duration::from_secs(60));
            }
        }
        "healthy" => {
            let addr = listen.expect("healthy fixture requires --listen <addr>");
            let listener = TcpListener::bind(&addr).expect("bind fixture health listener");
            for mut stream in listener.incoming().flatten() {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut req = [0u8; 1024];
                let _ = stream.read(&mut req);
                let body = format!(
                    r#"{{"status":"ok","service":"hitchd","protocol":"hitch-rpc-v2","node_id":"{node_id}","display_name":"Watchdog Fixture","daemon_version":"{VERSION}"}}"#
                );
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
            ExitCode::SUCCESS
        }
        other => {
            eprintln!("unknown fixture mode: {other}");
            ExitCode::from(2)
        }
    }
}
"##;

struct FixtureBinaries {
    _dir: tempfile::TempDir,
    stable_v1: PathBuf,
    bad_selftest_v2: PathBuf,
    crash_v2: PathBuf,
    hang_v2: PathBuf,
    healthy_v2: PathBuf,
}

fn fixtures() -> &'static FixtureBinaries {
    static FIXTURES: OnceLock<FixtureBinaries> = OnceLock::new();
    FIXTURES.get_or_init(|| {
        let dir = tempfile::tempdir().expect("create fixture build tempdir");
        let src_path = dir.path().join("fixture.rs");
        fs::write(&src_path, FIXTURE_SOURCE).expect("write fixture source");

        let build = |name: &str, version: &str, mode: &str| -> PathBuf {
            let out = dir
                .path()
                .join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
            let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| OsString::from("rustc"));
            let output = Command::new(rustc)
                .arg("--edition=2024")
                .arg("-C")
                .arg("debuginfo=0")
                .arg("-C")
                .arg("opt-level=0")
                .arg(&src_path)
                .arg("-o")
                .arg(&out)
                .env("FIXTURE_VERSION", version)
                .env("FIXTURE_MODE", mode)
                .output()
                .expect("invoke rustc to compile fixture binary");
            assert!(
                output.status.success(),
                "failed to compile fixture {name}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            out
        };

        let stable_v1 = build("fixture_stable_v1", "1.0.0", "healthy");
        let bad_selftest_v2 = build("fixture_bad_selftest_v2", "2.0.0", "bad_selftest");
        let crash_v2 = build("fixture_crash_v2", "2.0.0", "crash_fast");
        let hang_v2 = build("fixture_hang_v2", "2.0.0", "hang_unresponsive");
        let healthy_v2 = build("fixture_healthy_v2", "2.0.0", "healthy");

        FixtureBinaries {
            _dir: dir,
            stable_v1,
            bad_selftest_v2,
            crash_v2,
            hang_v2,
            healthy_v2,
        }
    })
}

fn sha256_of_file(path: &Path) -> (Vec<u8>, String) {
    let bytes = fs::read(path).expect("read fixture binary");
    let sha = hex::encode(Sha256::digest(&bytes));
    (bytes, sha)
}

fn reserve_loopback_addr() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback port");
    listener.local_addr().expect("ephemeral local addr")
}

fn daemon_args(addr: SocketAddr, node_id: &str) -> Vec<OsString> {
    vec![
        OsString::from("--listen"),
        OsString::from(addr.to_string()),
        OsString::from("--node-id"),
        OsString::from(node_id),
    ]
}

async fn wait_probe_ready(probe: &HttpHealthProbe, timeout_limit: Duration) -> hitchd_bin::watchdog::HealthStatus {
    let started = Instant::now();
    loop {
        if let Ok(status) = probe.check().await {
            return status;
        }
        assert!(
            started.elapsed() < timeout_limit,
            "initial stable daemon failed to become healthy within {timeout_limit:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn install_initial_stable(paths: &DualSlotPaths, source: &Path) -> Vec<u8> {
    fs::create_dir_all(paths.bin_dir()).expect("create bin dir");
    fs::copy(source, paths.stable_path()).expect("install initial stable");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(paths.stable_path(), fs::Permissions::from_mode(0o755))
            .expect("chmod stable");
    }
    fs::read(paths.stable_path()).expect("read installed stable")
}

fn fast_config(expected_version: Option<&str>) -> WatchdogConfig {
    WatchdogConfig {
        self_test_timeout: Duration::from_secs(5),
        observation_window: Duration::from_millis(800),
        probe_interval: Duration::from_millis(100),
        probe_failure_budget: Duration::from_millis(700),
        rollback_health_timeout: Duration::from_secs(5),
        expected_version: expected_version.map(str::to_owned),
        ..WatchdogConfig::default()
    }
}

#[tokio::test]
async fn bad_self_test_rejects_promotion_and_preserves_stable() {
    let fx = fixtures();
    let dir = tempfile::tempdir().unwrap();
    let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
    let original_bytes = install_initial_stable(&paths, &fx.stable_v1);

    let (_, bad_sha) = sha256_of_file(&fx.bad_selftest_v2);
    paths
        .stage_next_binary(&fx.bad_selftest_v2, &bad_sha)
        .unwrap();

    let addr = reserve_loopback_addr();
    let args = daemon_args(addr, "node-selftest");
    let probe = HttpHealthProbe::new(addr)
        .with_expected_node_id("node-selftest")
        .with_request_timeout(Duration::from_millis(300));

    let mut watchdog = PromoteWatchdog::new(paths.clone(), fast_config(Some("2.0.0")));
    let initial_pid = watchdog.spawn_stable(&args).unwrap();
    let initial_health = wait_probe_ready(&probe, Duration::from_secs(5)).await;
    assert_eq!(initial_health.daemon_version, "1.0.0");

    let err = watchdog
        .promote_and_watch(&args, &probe)
        .await
        .expect_err("bad --self-test candidate must be rejected");
    match err {
        WatchdogError::SelfTestFailed { exit_code, stderr } => {
            assert_eq!(exit_code, Some(17));
            assert!(stderr.contains("deliberately failed"), "stderr={stderr}");
        }
        other => panic!("expected SelfTestFailed, got {other:?}"),
    }

    // Stable binary bytes are untouched, deploy lock is released, and original stable stayed online.
    assert_eq!(fs::read(paths.stable_path()).unwrap(), original_bytes);
    assert!(!paths.deploy_lock_path().exists());
    assert_eq!(watchdog.active_pid(), Some(initial_pid));
    let still_healthy = probe.check().await.unwrap();
    assert_eq!(still_healthy.daemon_version, "1.0.0");

    watchdog.shutdown().await.unwrap();
}

#[tokio::test]
async fn crashing_candidate_triggers_automatic_rollback_and_restores_stable_health() {
    let fx = fixtures();
    let dir = tempfile::tempdir().unwrap();
    let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
    let original_bytes = install_initial_stable(&paths, &fx.stable_v1);
    let (crash_bytes, crash_sha) = sha256_of_file(&fx.crash_v2);
    assert_ne!(original_bytes, crash_bytes);

    paths.stage_next_binary(&fx.crash_v2, &crash_sha).unwrap();

    let addr = reserve_loopback_addr();
    let args = daemon_args(addr, "node-crash");
    let probe = HttpHealthProbe::new(addr)
        .with_expected_node_id("node-crash")
        .with_request_timeout(Duration::from_millis(300));

    let mut watchdog = PromoteWatchdog::new(paths.clone(), fast_config(Some("2.0.0")));
    watchdog.spawn_stable(&args).unwrap();
    let before = wait_probe_ready(&probe, Duration::from_secs(5)).await;
    assert_eq!(before.daemon_version, "1.0.0");

    let started = Instant::now();
    let outcome = watchdog
        .promote_and_watch(&args, &probe)
        .await
        .expect("crash must resolve cleanly via rollback");
    let total_elapsed = started.elapsed();

    match outcome {
        PromoteOutcome::RolledBack {
            reason,
            restored_pid,
            rollback_ms,
        } => {
            assert!(restored_pid > 0);
            assert!(
                total_elapsed < Duration::from_secs(3),
                "expected fast crash rollback < 3s, took {total_elapsed:?} (rollback_ms={rollback_ms})"
            );
            match reason {
                RollbackReason::ProcessExited { exit_code, .. } => {
                    assert_eq!(exit_code, Some(42));
                }
                other => panic!("expected ProcessExited rollback reason, got {other:?}"),
            }
            assert_eq!(watchdog.active_pid(), Some(restored_pid));
        }
        other => panic!("expected RolledBack, got {other:?}"),
    }

    // Original stable bytes and live loopback /health endpoint are both restored.
    assert_eq!(fs::read(paths.stable_path()).unwrap(), original_bytes);
    assert!(!paths.deploy_lock_path().exists());
    let after = probe.check().await.unwrap();
    assert_eq!(after.status, "ok");
    assert_eq!(after.service, "hitchd");
    assert_eq!(after.protocol, "hitch-rpc-v2");
    assert_eq!(after.node_id, "node-crash");
    assert_eq!(after.daemon_version, "1.0.0");

    watchdog.shutdown().await.unwrap();
}

#[tokio::test]
async fn hanging_candidate_exceeds_probe_budget_gets_killed_and_rolls_back() {
    let fx = fixtures();
    let dir = tempfile::tempdir().unwrap();
    let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
    let original_bytes = install_initial_stable(&paths, &fx.stable_v1);
    let (hang_bytes, hang_sha) = sha256_of_file(&fx.hang_v2);
    assert_ne!(original_bytes, hang_bytes);

    paths.stage_next_binary(&fx.hang_v2, &hang_sha).unwrap();

    let addr = reserve_loopback_addr();
    let args = daemon_args(addr, "node-hang");
    let probe = HttpHealthProbe::new(addr)
        .with_expected_node_id("node-hang")
        .with_request_timeout(Duration::from_millis(250));

    let mut config = fast_config(Some("2.0.0"));
    config.observation_window = Duration::from_secs(2);
    config.probe_failure_budget = Duration::from_millis(600);
    config.probe_interval = Duration::from_millis(100);

    let mut watchdog = PromoteWatchdog::new(paths.clone(), config);
    watchdog.spawn_stable(&args).unwrap();
    let before = wait_probe_ready(&probe, Duration::from_secs(5)).await;
    assert_eq!(before.daemon_version, "1.0.0");

    let started = Instant::now();
    let outcome = watchdog
        .promote_and_watch(&args, &probe)
        .await
        .expect("hung candidate must be killed and rolled back");
    let total_elapsed = started.elapsed();

    match outcome {
        PromoteOutcome::RolledBack {
            reason,
            restored_pid,
            ..
        } => {
            assert!(restored_pid > 0);
            assert!(
                total_elapsed < Duration::from_secs(4),
                "expected hang rollback well within budget, took {total_elapsed:?}"
            );
            match reason {
                RollbackReason::HealthProbeTimeout { elapsed_ms, .. } => {
                    assert!(elapsed_ms >= 500, "elapsed_ms={elapsed_ms}");
                }
                other => panic!("expected HealthProbeTimeout, got {other:?}"),
            }
            assert_eq!(watchdog.active_pid(), Some(restored_pid));
        }
        other => panic!("expected RolledBack, got {other:?}"),
    }

    // Because the hung process bound `addr`, the restored stable could only rebind `addr`
    // and answer /health after the hung candidate process tree was forcefully terminated.
    assert_eq!(fs::read(paths.stable_path()).unwrap(), original_bytes);
    assert!(!paths.deploy_lock_path().exists());
    let after = probe.check().await.unwrap();
    assert_eq!(after.daemon_version, "1.0.0");
    assert_eq!(after.node_id, "node-hang");

    watchdog.shutdown().await.unwrap();
}

#[tokio::test]
async fn healthy_candidate_promotes_and_replaces_stable() {
    let fx = fixtures();
    let dir = tempfile::tempdir().unwrap();
    let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
    let original_bytes = install_initial_stable(&paths, &fx.stable_v1);
    let (v2_bytes, v2_sha) = sha256_of_file(&fx.healthy_v2);
    assert_ne!(original_bytes, v2_bytes);

    paths.stage_next_binary(&fx.healthy_v2, &v2_sha).unwrap();

    let addr = reserve_loopback_addr();
    let args = daemon_args(addr, "node-promote");
    let probe = HttpHealthProbe::new(addr)
        .with_expected_node_id("node-promote")
        .with_request_timeout(Duration::from_millis(300));

    let mut config = fast_config(Some("2.0.0"));
    config.observation_window = Duration::from_millis(700);
    config.probe_interval = Duration::from_millis(100);
    config.probe_failure_budget = Duration::from_millis(600);

    let mut watchdog = PromoteWatchdog::new(paths.clone(), config);
    watchdog.spawn_stable(&args).unwrap();
    let before = wait_probe_ready(&probe, Duration::from_secs(5)).await;
    assert_eq!(before.daemon_version, "1.0.0");

    let outcome = watchdog
        .promote_and_watch(&args, &probe)
        .await
        .expect("healthy v2 candidate must promote");

    match outcome {
        PromoteOutcome::Promoted {
            version,
            pid,
            observed_ms,
        } => {
            assert_eq!(version.as_deref(), Some("2.0.0"));
            assert!(pid > 0);
            assert!(observed_ms >= 700, "observed_ms={observed_ms}");
            assert_eq!(watchdog.active_pid(), Some(pid));
        }
        other => panic!("expected Promoted, got {other:?}"),
    }

    assert_eq!(fs::read(paths.stable_path()).unwrap(), v2_bytes);
    assert_eq!(fs::read(paths.prev_path()).unwrap(), original_bytes);
    assert!(!paths.deploy_lock_path().exists());
    let after = probe.check().await.unwrap();
    assert_eq!(after.daemon_version, "2.0.0");
    assert_eq!(after.node_id, "node-promote");

    watchdog.shutdown().await.unwrap();
}

#[tokio::test]
async fn deploy_lock_blocks_concurrent_promotion_without_touching_stable() {
    let fx = fixtures();
    let dir = tempfile::tempdir().unwrap();
    let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
    let original_bytes = install_initial_stable(&paths, &fx.stable_v1);
    let (_, v2_sha) = sha256_of_file(&fx.healthy_v2);
    paths.stage_next_binary(&fx.healthy_v2, &v2_sha).unwrap();

    let _external_lock = paths.acquire_deploy_lock().unwrap();
    let addr = reserve_loopback_addr();
    let args = daemon_args(addr, "node-lock");
    let probe = HttpHealthProbe::new(addr);

    let mut watchdog = PromoteWatchdog::new(paths.clone(), fast_config(Some("2.0.0")));
    let err = watchdog
        .promote_and_watch(&args, &probe)
        .await
        .expect_err("held deploy lock must reject concurrent promotion");
    assert!(matches!(err, WatchdogError::DeployLockBusy(_)));
    assert_eq!(fs::read(paths.stable_path()).unwrap(), original_bytes);
}

#[tokio::test]
async fn version_mismatch_rejects_candidate_before_slot_swap() {
    let fx = fixtures();
    let dir = tempfile::tempdir().unwrap();
    let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
    let original_bytes = install_initial_stable(&paths, &fx.stable_v1);
    let (_, v2_sha) = sha256_of_file(&fx.healthy_v2);
    paths.stage_next_binary(&fx.healthy_v2, &v2_sha).unwrap();

    let addr = reserve_loopback_addr();
    let args = daemon_args(addr, "node-ver");
    let probe = HttpHealthProbe::new(addr).with_expected_node_id("node-ver");

    let mut watchdog = PromoteWatchdog::new(paths.clone(), fast_config(Some("9.9.9")));
    watchdog.spawn_stable(&args).unwrap();
    let before = wait_probe_ready(&probe, Duration::from_secs(5)).await;
    assert_eq!(before.daemon_version, "1.0.0");

    let err = watchdog
        .promote_and_watch(&args, &probe)
        .await
        .expect_err("version mismatch must reject promotion");
    match err {
        WatchdogError::VersionMismatch { expected, actual } => {
            assert_eq!(expected, "9.9.9");
            assert_eq!(actual, "hitchd 2.0.0");
        }
        other => panic!("expected VersionMismatch, got {other:?}"),
    }

    assert_eq!(fs::read(paths.stable_path()).unwrap(), original_bytes);
    assert_eq!(probe.check().await.unwrap().daemon_version, "1.0.0");
    watchdog.shutdown().await.unwrap();
}

struct CountingProbe {
    version: String,
    calls: AtomicUsize,
}

#[async_trait]
impl HealthProbe for CountingProbe {
    async fn check(&self) -> Result<HealthStatus, String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(HealthStatus {
            status: "ok".to_owned(),
            service: "hitchd".to_owned(),
            protocol: "hitch-rpc-v2".to_owned(),
            node_id: "node-custom".to_owned(),
            daemon_version: self.version.clone(),
            display_name: None,
        })
    }
}

#[tokio::test]
async fn standalone_promote_and_watch_supports_injected_health_probe() {
    let fx = fixtures();
    let dir = tempfile::tempdir().unwrap();
    let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
    let _original = install_initial_stable(&paths, &fx.stable_v1);
    let (v2_bytes, v2_sha) = sha256_of_file(&fx.healthy_v2);
    paths.stage_next_binary(&fx.healthy_v2, &v2_sha).unwrap();

    let addr = reserve_loopback_addr();
    let args = daemon_args(addr, "node-custom");
    let probe = CountingProbe {
        version: "2.0.0".to_owned(),
        calls: AtomicUsize::new(0),
    };
    let mut config = fast_config(Some("2.0.0"));
    config.observation_window = Duration::from_millis(500);
    config.probe_interval = Duration::from_millis(80);
    config.clean_prev_on_promote = true;

    let mut watched = promote_and_watch(&paths, &config, &args, &probe)
        .await
        .expect("injected probe promotion must succeed");

    assert!(matches!(
        watched.outcome,
        PromoteOutcome::Promoted {
            version: Some(ref v),
            ..
        } if v == "2.0.0"
    ));
    assert!(probe.calls.load(Ordering::SeqCst) >= 3);
    assert_eq!(fs::read(paths.stable_path()).unwrap(), v2_bytes);
    assert!(!paths.prev_path().exists());

    watched.active_child.terminate().await.unwrap();
}

#[tokio::test]
async fn stage_and_promote_and_watch_rejects_under_held_deploy_lock_without_overwriting_next() {
    let fx = fixtures();
    let dir = tempfile::tempdir().unwrap();
    let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
    let original_stable = install_initial_stable(&paths, &fx.stable_v1);
    let sentinel = b"untouched-next-slot-sentinel";
    fs::write(paths.next_path(), sentinel).unwrap();

    let (_, v2_sha) = sha256_of_file(&fx.healthy_v2);
    let _external_lock = paths.acquire_deploy_lock().unwrap();

    let addr = reserve_loopback_addr();
    let args = daemon_args(addr, "node-stage-lock");
    let probe = HttpHealthProbe::new(addr);
    let config = fast_config(Some("2.0.0"));

    let err = match stage_and_promote_and_watch(
        &paths,
        fx.healthy_v2.as_path(),
        &v2_sha,
        &config,
        &args,
        &probe,
    )
    .await
    {
        Ok(_) => panic!("held deploy lock must block stage_and_promote_and_watch"),
        Err(err) => err,
    };

    assert!(matches!(err, WatchdogError::DeployLockBusy(_)), "got {err:?}");
    assert_eq!(fs::read(paths.next_path()).unwrap(), sentinel);
    assert_eq!(fs::read(paths.stable_path()).unwrap(), original_stable);
}

#[tokio::test]
async fn observation_window_bounds_reject_underflow_and_overflow_in_watchdog_config() {
    assert_eq!(
        validate_observation_window_ms(MIN_SELF_UPGRADE_OBSERVATION_WINDOW_MS).unwrap(),
        Duration::from_millis(500)
    );
    assert_eq!(
        validate_observation_window_ms(MAX_SELF_UPGRADE_OBSERVATION_WINDOW_MS).unwrap(),
        Duration::from_millis(300_000)
    );
    for bad in [
        0,
        1,
        MIN_SELF_UPGRADE_OBSERVATION_WINDOW_MS - 1,
        MAX_SELF_UPGRADE_OBSERVATION_WINDOW_MS + 1,
        hitchd_protocol::MAX_SAFE_INTEGER,
    ] {
        assert!(
            matches!(
                validate_observation_window_ms(bad),
                Err(WatchdogError::InvalidConfig(_))
            ),
            "expected InvalidConfig for {bad}"
        );
    }

    let dir = tempfile::tempdir().unwrap();
    let paths = DualSlotPaths::from_bin_dir(dir.path().join("bin"));
    let addr = reserve_loopback_addr();
    let probe = HttpHealthProbe::new(addr);

    for bad_window in [
        Duration::from_millis(1),
        Duration::from_millis(hitchd_protocol::MAX_SAFE_INTEGER),
    ] {
        let mut config = fast_config(None);
        config.observation_window = bad_window;
        let mut watchdog = PromoteWatchdog::new(paths.clone(), config);
        let err = watchdog
            .promote_and_watch(&[], &probe)
            .await
            .expect_err("out-of-bounds observation_window must fail validation");
        assert!(matches!(err, WatchdogError::InvalidConfig(_)), "got {err:?}");
        assert!(!paths.deploy_lock_path().exists());
    }
}
