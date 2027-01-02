use futures::{SinkExt, StreamExt};
use hitchd_acp::{
    config::{HitchHomePaths, NodeLocalConfig},
    process_cage::{ManagedCommandSpec, spawn_and_capture},
};
use hitchd_mesh::{
    identity::NodeIdentity,
    peer_store::PeerTrustStore,
    ssh_bootstrap::{RemotePeer, SshTrustOperation},
};
use hitchd_bin::watchdog::{
    DualSlotPaths, HealthProbe, HealthStatus, HttpHealthProbe, PromoteOutcome, WatchdogConfig,
    promote_and_watch, stage_and_promote_and_watch, validate_observation_window_ms,
};
use hitchd_protocol::{DEFAULT_SELF_UPGRADE_OBSERVATION_WINDOW_MS, NodeId};
use hitchd_storage::{Storage, StorageError};
use sha2::{Digest, Sha256};
use std::{
    env,
    ffi::OsString,
    fs,
    io::{self, Read, Write},
    net::SocketAddr,
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::{sleep, timeout},
};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use tokio_util::codec::LengthDelimitedCodec;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub async fn run(command: &str, mut args: impl Iterator<Item = OsString>) -> Result<()> {
    let mut home = None;
    let mut node = None;
    let mut key = None;
    let mut alias = None;
    let mut print_self = false;
    let mut print_mesh_port = false;
    let mut self_test = false;
    let mut watch = false;
    let mut observation_ms: Option<u64> = None;
    let mut health_url: Option<String> = None;
    let mut expected_version = None;
    let mut expected_key = None;
    let mut attempt = None;
    let mut rollback = false;
    let mut confirm = false;
    let mut identity_only = false;
    let expected = match command {
        "peer" => {
            match args.next().as_deref().and_then(|arg| arg.to_str()) {
                Some("identity") => identity_only = true,
                Some("trust-upsert") => {}
                _ => return Err("invalid peer subcommand".into()),
            }
            None
        }
        "service" => Some("ensure-running"),
        _ => None,
    };
    if let Some(sub) = expected {
        if args.next().as_deref() != Some(std::ffi::OsStr::new(sub)) {
            return Err("invalid subcommand".into());
        }
    }
    while let Some(arg) = args.next() {
        let mut value = || {
            args.next()
                .filter(|s| !s.is_empty() && !s.to_string_lossy().starts_with("--"))
                .ok_or("missing argument")
        };
        match (command, arg.to_str()) {
            (_, Some("--home")) if home.is_none() => home = Some(HitchHomePaths::new(value()?)),
            ("service", Some("--print-mesh-port")) if !print_mesh_port => print_mesh_port = true,
            ("service" | "promote", Some("--expected-version")) if expected_version.is_none() => {
                expected_version = Some(value()?.into_string().map_err(|_| "invalid version")?);
            }
            ("peer", _) if identity_only => return Err("invalid identity argument".into()),
            ("peer", Some("--expected-key")) if expected_key.is_none() => {
                expected_key = Some(value()?.into_string().map_err(|_| "invalid key")?);
            }
            ("peer", Some("--attempt")) if attempt.is_none() => {
                attempt = Some(
                    uuid::Uuid::parse_str(value()?.to_str().ok_or("invalid attempt")?)?.to_string(),
                );
            }
            ("peer", Some("--rollback")) if !rollback && !confirm => rollback = true,
            ("peer", Some("--confirm")) if !rollback && !confirm => confirm = true,
            ("peer", Some("--node-id")) if node.is_none() => {
                node = Some(NodeId(
                    value()?.into_string().map_err(|_| "invalid node id")?,
                ))
            }
            ("peer", Some("--pubkey")) if key.is_none() => {
                key = Some(value()?.into_string().map_err(|_| "invalid key")?)
            }
            ("peer", Some("--alias")) if alias.is_none() => {
                alias = Some(value()?.into_string().map_err(|_| "invalid alias")?)
            }
            ("peer", Some("--print-self")) if !print_self => print_self = true,
            ("promote", Some("--self-test")) if !self_test => self_test = true,
            ("promote", Some("--watch")) if !watch => watch = true,
            ("promote", Some("--observation-ms")) if observation_ms.is_none() => {
                let raw = value()?.into_string().map_err(|_| "invalid observation-ms")?;
                let parsed: u64 = raw.parse().map_err(|_| "invalid observation-ms")?;
                validate_observation_window_ms(parsed)
                    .map_err(|err| format!("invalid --observation-ms: {err}"))?;
                observation_ms = Some(parsed);
            }
            ("promote", Some("--health-url")) if health_url.is_none() => {
                health_url = Some(value()?.into_string().map_err(|_| "invalid health-url")?);
            }
            _ => return Err("invalid argument".into()),
        }
    }
    let home = match home {
        Some(home) => home,
        None => HitchHomePaths::from_env()?,
    };
    if !watch && (observation_ms.is_some() || health_url.is_some()) {
        return Err("--observation-ms and --health-url require --watch".into());
    }
    if let Some(ref expected) = expected_version {
        let spec = ManagedCommandSpec::new(env::current_exe()?).arg("--version");
        let version = spawn_and_capture(spec, Duration::from_secs(5)).await?;
        if !version.status.success()
            || std::str::from_utf8(&version.stdout)?.trim() != format!("hitchd {expected}")
        {
            return Err(format!("version mismatch, expected {expected}").into());
        }
    }
    match command {
        "promote" if self_test && watch => {
            let paths = DualSlotPaths::from_home(&home);
            let current_exe = env::current_exe()?;
            let next_path = paths.next_path();
            let (default_addr, node_id) = endpoint(&home)?;
            let addr = match health_url.as_deref() {
                Some(url) => parse_loopback_health_url(url)?,
                None => default_addr,
            };
            let window_ms = observation_ms.unwrap_or(DEFAULT_SELF_UPGRADE_OBSERVATION_WINDOW_MS);
            let observation_window = validate_observation_window_ms(window_ms)?;
            let probe_interval = (observation_window / 4)
                .clamp(Duration::from_millis(50), Duration::from_secs(1));
            let config = WatchdogConfig {
                observation_window,
                probe_interval,
                probe_failure_budget: Duration::from_secs(10),
                expected_version,
                ..WatchdogConfig::default()
            };
            let home_dir = home
                .state_sqlite()
                .parent()
                .ok_or("invalid home directory")?
                .to_path_buf();
            let spawn_args = vec![
                OsString::from("daemon"),
                OsString::from("--listen"),
                OsString::from(addr.to_string()),
                OsString::from("--home"),
                home_dir.into_os_string(),
            ];
            let probe = HttpHealthProbe::new(addr).with_expected_node_id(&node_id);
            let mut watched = if current_exe != next_path {
                let sha = sha256_file(&current_exe)?;
                stage_and_promote_and_watch(
                    &paths,
                    current_exe.as_path(),
                    &sha,
                    &config,
                    &spawn_args,
                    &probe,
                )
                .await?
            } else {
                promote_and_watch(&paths, &config, &spawn_args, &probe).await?
            };

            // Gracefully stop the temporary watchdog-observed child before handing off
            // to a detached OS-managed daemon so CLI exit does not kill the live service.
            let observed_pid = watched.active_child.pid().unwrap_or(0);
            watched.active_child.terminate().await?;
            drop(watched.active_child);

            let pid_file = home.state_sqlite().with_file_name("daemon.pid");
            let _ = fs::remove_file(&pid_file);

            let expected_live_version = match &watched.outcome {
                PromoteOutcome::Promoted { version, .. } => {
                    version.as_deref().or(config.expected_version.as_deref())
                }
                PromoteOutcome::RolledBack { .. } => None,
            };
            start_service_with(&paths.stable_path(), &home, Some(addr)).await?;
            let live_status =
                wait_detached_healthy(&probe, expected_live_version, Duration::from_secs(20))
                    .await?;
            let live_pid = read_live_daemon_pid(&pid_file, observed_pid, Duration::from_secs(2))
                .await;

            match watched.outcome {
                PromoteOutcome::Promoted {
                    version,
                    observed_ms,
                    ..
                } => {
                    println!(
                        "{}",
                        serde_json::json!({
                            "outcome": "promoted",
                            "version": version.unwrap_or(live_status.daemon_version),
                            "pid": live_pid,
                            "observed_ms": observed_ms,
                        })
                    );
                }
                PromoteOutcome::RolledBack {
                    reason,
                    rollback_ms,
                    ..
                } => {
                    println!(
                        "{}",
                        serde_json::json!({
                            "outcome": "rolled_back",
                            "reason": reason.to_string(),
                            "restored_pid": live_pid,
                            "rollback_ms": rollback_ms,
                        })
                    );
                    return Err(format!("promotion rolled back: {reason}").into());
                }
            }
        }
        "promote" if self_test => {
            let bin = home.state_sqlite().with_file_name("bin");
            fs::create_dir_all(&bin)?;
            // SSH owns the directory through promotion. Consume its single-use ticket atomically.
            const DEPLOY_LOCK: &str = ".hitchd-deploy-lock";
            let _guard = if let Some(ticket) = env::var_os("HITCH_DEPLOY_TICKET") {
                let id = uuid::Uuid::parse_str(ticket.to_str().ok_or("invalid deploy ticket")?)?;
                fs::remove_file(bin.join(DEPLOY_LOCK).join(id.to_string()))?;
                None
            } else {
                Some(
                    tempfile::Builder::new()
                        .prefix(DEPLOY_LOCK)
                        .rand_bytes(0)
                        .tempdir_in(&bin)?,
                )
            };
            crate::self_test::run()?;
            let tmp = tempfile::NamedTempFile::new_in(&bin)?;
            fs::copy(env::current_exe()?, tmp.path())?;
            tmp.as_file().sync_all()?;
            tmp.persist(bin.join(format!("hitchd-stable{}", env::consts::EXE_SUFFIX)))?;
        }
        "peer" => {
            let identity = NodeIdentity::load_or_generate(&home)?;
            if identity_only {
                println!("{}|{}", identity.node_id().0, identity.public_key_hex());
                return Ok(());
            }
            if expected_key.is_some_and(|key| key != identity.public_key_hex()) {
                return Err("remote identity changed".into());
            }
            let operation = match attempt.as_deref() {
                None if confirm || rollback => return Err("missing --attempt".into()),
                Some(ticket) if confirm => SshTrustOperation::Confirm { ticket },
                ticket => SshTrustOperation::Upsert(ticket.map(|id| (id, rollback))),
            };
            let node_id = node.ok_or("missing --node-id")?;
            let alias = alias.unwrap_or_else(|| node_id.0.clone());
            let peer = RemotePeer {
                node_id,
                public_key_hex: key.ok_or("missing --pubkey")?,
                endpoints: vec![],
            };
            if identity.node_id() == &peer.node_id {
                return Err("cannot trust self".into());
            }
            match Storage::open(
                home.state_sqlite().parent().unwrap(),
                hitchd_bin::gateway::GatewayState::storage_redactor(
                    &home,
                    &NodeLocalConfig::load_readonly_or_default(&home)?,
                )?,
            ) {
                Ok(storage) => operation.apply(
                    &peer,
                    &PeerTrustStore::open(&home, Arc::new(storage))?,
                    &alias,
                )?,
                Err(StorageError::InstanceAlreadyLocked { .. }) => {
                    let (addr, node) = endpoint(&home)?;
                    if !healthy(addr, &node).await? {
                        return Err("daemon unavailable".into());
                    }
                    let ticket = uuid::Uuid::new_v4();
                    let path = home
                        .state_sqlite()
                        .with_file_name(format!("trust-{ticket}"));
                    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
                    tmp.write_all(&serde_json::to_vec(&(
                        peer.node_id,
                        peer.public_key_hex,
                        alias,
                        operation,
                    ))?)?;
                    tmp.into_temp_path().persist_noclobber(&path)?;
                    let result = http(addr, &format!("POST /local/trust/{ticket}")).await;
                    match fs::remove_file(path) {
                        Ok(()) => {}
                        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e.into()),
                    }
                    result?;
                }
                Err(e) => return Err(e.into()),
            }
            if print_self {
                println!("{}|{}", identity.node_id().0, identity.public_key_hex());
            }
        }
        "service" => {
            let (addr, node) = endpoint(&home)?;
            if !healthy(addr, &node).await? {
                start_service(&home).await?;
                timeout(Duration::from_secs(20), async {
                    while !healthy(addr, &node).await? {
                        sleep(Duration::from_millis(150)).await;
                    }
                    Ok::<(), Box<dyn std::error::Error>>(())
                })
                .await??;
            }
            if print_mesh_port {
                let ticket = uuid::Uuid::new_v4();
                let path = home
                    .state_sqlite()
                    .with_file_name(format!("mesh-port-{ticket}"));
                let file = fs::File::create_new(&path)?;
                drop(file);
                let response = http(addr, &format!("POST /local/mesh-port/{ticket}")).await;
                match fs::remove_file(&path) {
                    Ok(()) => {}
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                    Err(err) => return Err(err.into()),
                }
                let port = serde_json::from_slice::<u16>(&response?)?;
                if port == 0 || port == addr.port() {
                    return Err("unsafe mesh port".into());
                }
                println!(
                    "{}",
                    serde_json::json!({"v":1,"node_id":node,"mesh_port":port})
                );
            }
        }
        "stdio-bridge" => {
            let (addr, node) = endpoint(&home)?;
            if !healthy(addr, &node).await? {
                return Err("daemon unavailable".into());
            }
            bridge(addr).await?;
        }
        _ => return Err("promote requires --self-test".into()),
    }
    Ok(())
}

fn endpoint(home: &HitchHomePaths) -> Result<(SocketAddr, String)> {
    let config = NodeLocalConfig::load_or_default(home)?;
    let addr: SocketAddr = config.listen_addr.parse()?;
    if !addr.ip().is_loopback() || addr.port() == 0 {
        return Err("invalid local daemon address".into());
    }
    Ok((addr, config.node_id))
}

fn sha256_file(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn parse_loopback_health_url(url: &str) -> Result<SocketAddr> {
    let rest = url
        .trim()
        .strip_prefix("http://")
        .ok_or("health-url must start with http://")?;
    let authority = match rest.split_once('/') {
        Some((host_port, path)) if path.is_empty() || path == "health" => host_port,
        Some(_) => return Err("health-url path must be /health".into()),
        None => rest,
    };
    let normalized = if let Some(port) = authority.strip_prefix("localhost:") {
        format!("127.0.0.1:{port}")
    } else {
        authority.to_owned()
    };
    let addr: SocketAddr = normalized.parse().map_err(|_| "invalid health-url address")?;
    if !addr.ip().is_loopback() || addr.port() == 0 {
        return Err("health-url must target a loopback host and non-zero port".into());
    }
    Ok(addr)
}

async fn http(addr: SocketAddr, request: &str) -> io::Result<Vec<u8>> {
    timeout(Duration::from_secs(5), async {
        let mut tcp = TcpStream::connect(addr).await?;
        let headers = format!(
            "{request} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        );
        tcp.write_all(headers.as_bytes()).await?;
        let mut response = vec![];
        tcp.take(65536).read_to_end(&mut response).await?;
        let end = response.windows(4).position(|w| w == b"\r\n\r\n");
        match end {
            Some(end) if response.starts_with(b"HTTP/1.1 200 ") => Ok(response.split_off(end + 4)),
            _ => Err(io::Error::other("local daemon request rejected")),
        }
    })
    .await?
}

async fn healthy(addr: SocketAddr, node: &str) -> Result<bool> {
    let body = match http(addr, "GET /health").await {
        Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => return Ok(false),
        result => result?,
    };
    let health: serde_json::Value = serde_json::from_slice(&body)?;
    if health["status"] != "ok"
        || health["service"] != "hitchd"
        || health["protocol"] != "hitch-rpc-v2"
        || health["node_id"] != node
    {
        return Err("daemon identity mismatch".into());
    }
    if health["daemon_version"] != env!("CARGO_PKG_VERSION") {
        return Err(concat!(
            "daemon version mismatch, expected ",
            env!("CARGO_PKG_VERSION")
        )
        .into());
    }
    Ok(true)
}

async fn wait_detached_healthy(
    probe: &HttpHealthProbe,
    expected_version: Option<&str>,
    limit: Duration,
) -> Result<HealthStatus> {
    let mut last_error = String::from("detached daemon did not respond");
    timeout(limit, async {
        loop {
            match probe.check().await {
                Ok(status) => {
                    if let Some(expected) = expected_version
                        && status.daemon_version != expected
                    {
                        last_error = format!(
                            "detached daemon version mismatch: expected {expected}, got {}",
                            status.daemon_version
                        );
                    } else {
                        return Ok::<HealthStatus, Box<dyn std::error::Error>>(status);
                    }
                }
                Err(err) => last_error = err,
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .map_err(|_| format!("detached daemon failed health check within {limit:?}: {last_error}"))?
}

async fn read_live_daemon_pid(pid_file: &Path, previous_pid: u32, limit: Duration) -> u32 {
    let started = std::time::Instant::now();
    loop {
        if let Ok(raw) = fs::read_to_string(pid_file)
            && let Ok(pid) = raw.trim().parse::<u32>()
            && pid > 0
            && pid != previous_pid
        {
            return pid;
        }
        if started.elapsed() >= limit {
            return 0;
        }
        sleep(Duration::from_millis(50)).await;
    }
}

// ManagedChild reaps its whole process group on exit. The OS service manager
// must own the long-lived daemon after the SSH bootstrap or promote --watch command returns.
async fn start_service(home: &HitchHomePaths) -> Result<()> {
    start_service_with(&env::current_exe()?, home, None).await
}

async fn start_service_with(
    exe: &Path,
    home: &HitchHomePaths,
    listen: Option<SocketAddr>,
) -> Result<()> {
    let dir = std::path::absolute(home.state_sqlite().parent().unwrap())?;
    #[cfg(target_os = "macos")]
    let spec = {
        // submit retains exited jobs. Give each launch its own label and remove it
        // after the daemon exits, even if the promoting CLI has already gone away.
        let label = format!("org.hitch.hitchd.{}", uuid::Uuid::new_v4());
        let mut s = ManagedCommandSpec::new("/bin/launchctl")
            .args(["submit", "-l", &label, "--", "/bin/sh", "-c"])
            .arg(r#""$@"; exec /bin/launchctl remove "$0""#)
            .arg(label)
            .arg(exe)
            .arg("daemon");
        if let Some(addr) = listen {
            s = s.args(["--listen", &addr.to_string()]);
        }
        s.args(["--home"]).arg(dir)
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let spec = {
        let mut s = ManagedCommandSpec::new("systemd-run")
            .args(["--user", "--collect", "--quiet", "--"])
            .arg(exe)
            .arg("daemon");
        if let Some(addr) = listen {
            s = s.args(["--listen", &addr.to_string()]);
        }
        s.args(["--home"]).arg(dir)
    };
    #[cfg(windows)]
    let spec = {
        let mut s = ManagedCommandSpec::new("powershell.exe")
            .env("HITCH_DAEMON_BIN", exe)
            .env("HITCH_DAEMON_HOME", dir);
        if let Some(addr) = listen {
            s = s.env("HITCH_DAEMON_LISTEN", addr.to_string());
        }
        s.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            r#"
$ErrorActionPreference='Stop'
$name='Hitchd-'+[guid]::NewGuid()
$daemonArgs = if ($env:HITCH_DAEMON_LISTEN) { 'daemon --listen '+$env:HITCH_DAEMON_LISTEN+' --home "'+$env:HITCH_DAEMON_HOME+'"' } else { 'daemon --home "'+$env:HITCH_DAEMON_HOME+'"' }
$action=New-ScheduledTaskAction -Execute $env:HITCH_DAEMON_BIN -Argument $daemonArgs
$settings=New-ScheduledTaskSettingsSet -Hidden -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Settings $settings | Out-Null
try {
    Start-ScheduledTask -TaskName $name
    for($i=0;$i -lt 50;$i++){
        if ((Get-ScheduledTask -TaskName $name).State -eq 'Running') { break }
        Start-Sleep -Milliseconds 100
    }
} finally { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
"#,
        ])
    };
    let output = spawn_and_capture(spec, Duration::from_secs(15)).await?;
    if !output.status.success() {
        return Err("service manager failed to start hitchd".into());
    }
    Ok(())
}

async fn bridge(addr: SocketAddr) -> Result<()> {
    let (mut ws, _) = connect_async(format!("ws://{addr}/mesh")).await?;
    let mut stdin = LengthDelimitedCodec::builder()
        .max_frame_length(65535)
        .new_read(tokio::io::stdin());
    let mut stdout = tokio::io::stdout();
    loop {
        tokio::select! {
            frame = stdin.next() => match frame {
                Some(bytes) => ws.send(Message::Binary(bytes?.freeze())).await?,
                None => return Ok(()),
            },
            frame = ws.next() => match frame.transpose()? {
                Some(Message::Binary(bytes)) if bytes.len() <= 65535 => {
                    stdout.write_u32(bytes.len() as u32).await?;
                    stdout.write_all(&bytes).await?;
                    stdout.flush().await?;
                }
                Some(Message::Ping(_)) => ws.flush().await?,
                Some(Message::Pong(_)) => {},
                Some(Message::Close(_)) | None => return Ok(()),
                _ => return Err("invalid mesh record".into())
            }
        }
    }
}
