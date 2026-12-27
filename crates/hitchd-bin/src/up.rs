use crate::{bootstrap, usage};
use futures::{SinkExt, StreamExt};
use hitchd_acp::{
    config::{HitchHomePaths, NodeLocalConfig},
    probe::DefaultProbeRunner,
    registry::NodeAgentRegistry,
};
use hitchd_bin::{
    gateway::{GatewayServer, GatewayState},
    watchdog::{HealthProbe, HttpHealthProbe},
};
use hitchd_protocol::{AgentAuthState, NodeAgentProbeStatus};
use serde_json::{Value, json};
use std::{
    env,
    error::Error,
    ffi::OsString,
    fs,
    io::{self, IsTerminal},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener},
    process::{Command, ExitCode, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::{connect_async, tungstenite::Message};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

pub async fn run(command: &str, mut args: impl Iterator<Item = OsString>) -> Result<ExitCode> {
    let mut home = None;
    let mut listen = None;
    let mut no_open = false;
    let mut pair = false;
    let mut background = false;
    let mut dry_run = false;
    let mut json = false;
    while let Some(arg) = args.next() {
        let mut value = || {
            args.next()
                .filter(|s| !s.is_empty() && !s.to_string_lossy().starts_with("--"))
                .ok_or("missing option value")
        };
        match (command, arg.to_str()) {
            (_, Some("--home")) if home.is_none() => home = Some(HitchHomePaths::new(value()?)),
            (_, Some("--listen")) if listen.is_none() => {
                listen = Some(
                    value()?
                        .to_str()
                        .ok_or("invalid listen address")?
                        .parse::<SocketAddr>()?,
                );
            }
            ("status", Some("--json")) if !json => json = true,
            ("up", Some("--pair")) if !pair => pair = true,
            ("up", Some("--no-open")) if !no_open => no_open = true,
            ("up", Some("--background")) if !background => background = true,
            ("up", Some("--dry-run")) if !dry_run => dry_run = true,
            _ => return Ok(usage()),
        }
    }
    let home = match home {
        Some(home) => home,
        None => HitchHomePaths::from_env()?,
    };
    let initial = if command == "up" {
        NodeLocalConfig::initialize(&home, &DefaultProbeRunner).await?
    } else {
        None
    };
    let registry = NodeAgentRegistry::load_readonly(home.clone())?;
    let config = registry.config();
    let addr = match listen {
        Some(addr) => addr,
        None => config.listen_addr.parse()?,
    };
    if !matches!(
        addr.ip(),
        IpAddr::V4(Ipv4Addr::LOCALHOST) | IpAddr::V6(Ipv6Addr::LOCALHOST)
    ) || addr.port() == 0
    {
        return Err("--listen requires 127.0.0.1 or [::1] and a non-zero port".into());
    }
    let probe = HttpHealthProbe::new(addr).with_expected_node_id(&config.node_id);
    let health = probe.check().await;
    if command == "pair" {
        health.map_err(|_| format!("No matching daemon at {addr}. Run hitchd up --pair"))?;
        print_pair(addr, &config.node_id).await?;
        return Ok(ExitCode::SUCCESS);
    }
    let probes = match initial {
        Some(probes) => probes,
        None => registry.probe_all_agents(&DefaultProbeRunner, None).await,
    };
    let online = health.is_ok();
    if command == "status" {
        let engines: Vec<_> = probes.iter().filter(|p| p.enabled).collect();
        if json {
            println!(
                "{}",
                json!({"online":online,"listen":addr,"display_name":config.display_name,"engines":engines})
            );
        } else {
            let state = if online { "online" } else { "offline" };
            let details = engines
                .iter()
                .map(|p| engine(p))
                .collect::<Vec<_>>()
                .join(" | ");
            println!("{} {state} at {addr}  {details}", config.display_name);
        }
        return Ok(ExitCode::SUCCESS);
    }

    if !online && TcpListener::bind(addr).is_err() {
        let free = TcpListener::bind("127.0.0.1:0")?.local_addr()?;
        return Err(format!(
            "{addr} is occupied by another process or node. Try hitchd up --listen {free}"
        )
        .into());
    }
    let mut server = None;
    let state = if online {
        "already running"
    } else if dry_run {
        "dry run"
    } else if background {
        bootstrap::start_background(&home, &probe).await?;
        "ready"
    } else {
        let gateway = GatewayServer::bind(addr, GatewayState::open(home.clone())?).await?;
        install_interrupt_handler()?;
        fs::write(
            home.state_sqlite().with_file_name("daemon.pid"),
            format!("{}\n", std::process::id()),
        )?;
        server = Some(gateway);
        "ready"
    };
    let present = async {
        let version = health
            .as_ref()
            .map(|s| s.daemon_version.as_str())
            .unwrap_or(env!("CARGO_PKG_VERSION"));
        let url = format!("http://{addr}/");
        println!(
            "Hitch v{version} {state} on {}\nWeb UI  {url}",
            config.display_name
        );
        for probe in &probes {
            println!("  {}", engine(probe));
        }
        println!(
            "Data  {}\nzero-touch: ~/.pi/agent untouched",
            home.node_local_toml().parent().unwrap().display()
        );
        if pair && !dry_run {
            print_pair(addr, &config.node_id).await?;
        }
        if !dry_run && !no_open && io::stdout().is_terminal() {
            // The printed URL is also usable when no desktop opener is installed.
            let _ = open_browser(&url);
        }
        Ok::<_, Box<dyn Error>>(())
    };
    if let Some(server) = server {
        server.state().warm_capabilities();
        let result: Result<()> = tokio::select! {
            result = server.serve() => result.map_err(Into::into),
            result = async {
                present.await?;
                while !INTERRUPTED.load(Ordering::Relaxed) {
                    sleep(Duration::from_millis(100)).await;
                }
                Ok(())
            } => result,
        };
        fs::remove_file(home.state_sqlite().with_file_name("daemon.pid"))?;
        result?;
    } else {
        present.await?;
    }
    Ok(ExitCode::SUCCESS)
}

fn engine(probe: &NodeAgentProbeStatus) -> String {
    let note = probe.detail_note.as_deref().unwrap_or("");
    let name = &probe.adapter;
    if !probe.binary_found {
        return format!("{name} missing  {note}");
    }
    let state = if probe.enabled { "enabled" } else { "disabled" };
    let auth = match probe.auth_state {
        AgentAuthState::Ready => "ready",
        AgentAuthState::Unknown => "unverified",
        AgentAuthState::MissingCredentials { .. } => "missing credentials",
    };
    let version = probe.version.as_deref().unwrap_or("-");
    format!("{name} {state} {version}  auth={auth}  {note}")
        .trim_end()
        .into()
}

async fn print_pair(addr: SocketAddr, node_id: &str) -> Result<()> {
    // create_access_link registers the nonce on the live daemon's in-memory identity.
    let link = timeout(Duration::from_secs(5), async {
        let (mut socket, _) = connect_async(format!("ws://{addr}/ws")).await?;
        let request = json!({"jsonrpc":"2.0","id":1,"method":"hosts.advertise_link_create","params":{"bind_addr":""}});
        socket.send(Message::text(request.to_string())).await?;
        while let Some(frame) = socket.next().await {
            let frame = frame?;
            if !frame.is_text() {
                continue;
            }
            let response: Value = serde_json::from_str(frame.to_text()?)?;
            if response["id"] == 1 {
                let link = response["result"]["access_link"].as_str().ok_or("daemon could not issue a pairing link")?;
                return Ok::<_, Box<dyn Error>>(link.to_owned());
            }
        }
        Err("daemon closed the pairing connection".into())
    }).await??;
    let payload = hitchd_mesh::access_link::parse_access_link(&link)?;
    if payload.node_id.0 != node_id {
        return Err("pairing node mismatch".into());
    }
    println!("Pair (5 min)  {link}");
    if payload.endpoint_url.starts_with("ws://127.")
        || payload.endpoint_url.starts_with("ws://[::1]")
    {
        println!(
            "Loopback only. Forward the mesh port via SSH or restart with hitchd daemon --mesh-listen <LAN-IP:port> and run hitchd pair."
        );
    }
    Ok(())
}

fn open_browser(url: &str) -> io::Result<()> {
    #[cfg(windows)]
    let mut command = Command::new("cmd.exe");
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = Command::new("xdg-open");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command
            .args(["/d", "/c", "start", ""])
            .creation_flags(hitchd_acp::BACKGROUND_CREATION_FLAGS);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    // Reap only the opener. ManagedChild would also kill the user's browser.
    let mut child = command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    std::thread::Builder::new().spawn(move || child.wait())?;
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
#[tokio::test]
async fn browser_survives_opener_exit() {
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    use std::os::unix::fs::PermissionsExt;

    // Isolate the fake xdg-open from other tests that use PATH.
    if env::var_os("HITCH_TEST_OPENER").is_some() {
        open_browser("http://127.0.0.1:9400/").unwrap();
        fs::write("returned", []).unwrap();
        timeout(Duration::from_secs(3), async {
            while !std::path::Path::new("visited").exists() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("browser died before open_browser returned");
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let opener = dir.path().join("xdg-open");
    fs::write(
        &opener,
        r#"#!/bin/sh
echo "$1" > url
(
    while kill -0 "$$" 2>/dev/null || [ ! -f returned ]; do
        [ -f xdg-open ] || exit 1
        /bin/sleep 0.01
    done
    : > visited
) &
"#,
    )
    .unwrap();
    fs::set_permissions(&opener, fs::Permissions::from_mode(0o700)).unwrap();
    let test = ManagedCommandSpec::new(env::current_exe().unwrap())
        .args(["--exact", "up::browser_survives_opener_exit", "--nocapture"])
        .cwd(dir.path())
        .env("HITCH_TEST_OPENER", "1")
        .env("PATH", dir.path());
    let result = spawn_and_capture(test, Duration::from_secs(10))
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join("url")).unwrap(),
        "http://127.0.0.1:9400/\n"
    );
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

static INTERRUPTED: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
fn install_interrupt_handler() -> io::Result<()> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetConsoleCtrlHandler(handler: extern "system" fn(u32) -> i32, add: i32) -> i32;
    }
    extern "system" fn interrupt(event: u32) -> i32 {
        if event > 1 {
            return 0;
        }
        INTERRUPTED.store(true, Ordering::Relaxed);
        1
    }
    // SAFETY: this process-lifetime handler only updates an atomic flag.
    if unsafe { SetConsoleCtrlHandler(interrupt, 1) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(unix)]
fn install_interrupt_handler() -> io::Result<()> {
    unsafe extern "C" {
        fn signal(number: i32, handler: extern "C" fn(i32)) -> usize;
    }
    extern "C" fn interrupt(_: i32) {
        INTERRUPTED.store(true, Ordering::Relaxed);
    }
    // SAFETY: the SIGINT handler only performs an async-signal-safe atomic store.
    if unsafe { signal(2, interrupt) } == usize::MAX {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
