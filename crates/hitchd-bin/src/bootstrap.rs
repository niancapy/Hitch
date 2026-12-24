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
use hitchd_protocol::NodeId;
use hitchd_storage::{SecretRedactor, Storage, StorageError};
use std::{
    env,
    ffi::OsString,
    fs,
    io::{self, Write},
    net::SocketAddr,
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
    let mut self_test = false;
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
            _ => return Err("invalid argument".into()),
        }
    }
    let home = match home {
        Some(home) => home,
        None => HitchHomePaths::from_env()?,
    };
    if let Some(expected) = expected_version {
        let spec = ManagedCommandSpec::new(env::current_exe()?).arg("--version");
        let version = spawn_and_capture(spec, Duration::from_secs(5)).await?;
        if !version.status.success()
            || std::str::from_utf8(&version.stdout)?.trim() != format!("hitchd {expected}")
        {
            return Err(format!("version mismatch, expected {expected}").into());
        }
    }
    match command {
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
                SecretRedactor::default(),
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
            if healthy(addr, &node).await? {
                return Ok(());
            }
            start_service(&home).await?;
            timeout(Duration::from_secs(20), async {
                loop {
                    if healthy(addr, &node).await? {
                        return Ok::<(), Box<dyn std::error::Error>>(());
                    }
                    sleep(Duration::from_millis(150)).await;
                }
            })
            .await??;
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

// ManagedChild reaps its whole process group on exit. The OS service manager
// must own the long-lived daemon after the SSH bootstrap command returns.
async fn start_service(home: &HitchHomePaths) -> Result<()> {
    let exe = env::current_exe()?;
    let dir = std::path::absolute(home.state_sqlite().parent().unwrap())?;
    #[cfg(target_os = "macos")]
    let spec = ManagedCommandSpec::new("launchctl")
        .args(["submit", "-l", "org.hitch.hitchd", "--"])
        .arg(exe)
        .args(["daemon", "--home"])
        .arg(dir);
    #[cfg(all(unix, not(target_os = "macos")))]
    let spec = ManagedCommandSpec::new("systemd-run")
        .args(["--user", "--collect", "--quiet", "--"])
        .arg(exe)
        .args(["daemon", "--home"])
        .arg(dir);
    #[cfg(windows)]
    let spec = ManagedCommandSpec::new("powershell.exe")
        .env("HITCH_DAEMON_BIN", exe)
        .env("HITCH_DAEMON_HOME", dir)
        .args(["-NoProfile", "-NonInteractive", "-Command", r#"
$ErrorActionPreference='Stop'
$name='Hitchd-'+[guid]::NewGuid()
$action=New-ScheduledTaskAction -Execute $env:HITCH_DAEMON_BIN -Argument ('daemon --home "'+$env:HITCH_DAEMON_HOME+'"')
$settings=New-ScheduledTaskSettingsSet -Hidden -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Settings $settings | Out-Null
try {
    Start-ScheduledTask -TaskName $name
    for($i=0;$i -lt 50;$i++){
        if ((Get-ScheduledTask -TaskName $name).State -eq 'Running') { break }
        Start-Sleep -Milliseconds 100
    }
} finally { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
"#]);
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
