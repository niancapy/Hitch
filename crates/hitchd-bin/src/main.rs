mod bootstrap {
    include!("bootstrap.rs");

    pub(super) async fn start_background(
        home: &HitchHomePaths,
        probe: &HttpHealthProbe,
    ) -> Result<()> {
        start_service_with(&env::current_exe()?, home, Some(probe.addr())).await?;
        wait_detached_healthy(
            probe,
            Some(env!("CARGO_PKG_VERSION")),
            Duration::from_secs(20),
        )
        .await?;
        Ok(())
    }
}
mod self_test;
mod up;

use hitchd_acp::{
    config::HitchHomePaths, probe::DefaultProbeRunner, registry::NodeAgentRegistry,
};
use hitchd_bin::gateway::{GatewayServer, GatewayState};
use std::{env, error::Error, process::ExitCode};

const USAGE: &str = "Usage: hitchd <command> | --version

Common commands
       hitchd up [--listen <addr>] [--home <dir>] [--no-open] [--pair] [--background] [--dry-run]
       hitchd status [--listen <addr>] [--home <dir>] [--json]
       hitchd probe [--home <dir>] [--json]
       hitchd daemon [--listen <addr>] [--mesh-listen <addr>] [--home <dir>]
       hitchd relay [--listen <addr>] [--flow-stream-window-kb <KiB>] [--resume-grace-s <seconds>]
       hitchd service ensure-running [--print-mesh-port] [--expected-version <ver>] [--home <dir>]
       hitchd pair [--listen <addr>] [--home <dir>]
       hitchd peer identity [--home <dir>]
       hitchd self-test

Internal / Plumbing commands
       hitchd tool-proxy --url <loopback-url> --token-env HITCH_TOOL_BROKER_TOKEN
       hitchd worker-mcp [--depth <u8>] [--parent-thread <id>] [--visible-nodes <id1,id2>]
       hitchd board-mcp [--depth <u8>] [--bot-id <id>] [--visible-nodes <id1,id2>] [--home <dir>]
       hitchd peer trust-upsert --node-id <id> --pubkey <hex> [--alias <name>] [--print-self] [--attempt <uuid> [--rollback|--confirm]] [--expected-key <hex>] [--home <dir>]
       hitchd [mesh] stdio-bridge [--home <dir>]
       hitchd promote --self-test [--watch] [--observation-ms <ms>] [--health-url <url>] [--expected-version <ver>] [--home <dir>]";

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(code) => code,
        Err(error) => {
            eprintln!("hitchd: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<ExitCode, Box<dyn Error>> {
    let mut args = env::args_os().skip(1);
    match args.next().as_ref().and_then(|arg| arg.to_str()) {
        Some("relay") => run_relay(args).await?,
        Some("--version" | "-V") if args.next().is_none() => {
            println!("hitchd {}", env!("CARGO_PKG_VERSION"));
        }
        Some("--help" | "-h") => {
            println!("{USAGE}\nDefault port: {}", hitchd_protocol::DEFAULT_PORT)
        }
        Some("self-test" | "--self-test") if args.next().is_none() => self_test::run()?,
        Some("tool-proxy") => {
            use hitchd_acp::tool_broker::HITCH_TOOL_BROKER_TOKEN;
            let args = args.collect::<Vec<_>>();
            let [flag, url, key, name] = args.as_slice() else {
                return Ok(usage());
            };
            if flag != "--url" || key != "--token-env" || name != HITCH_TOOL_BROKER_TOKEN {
                return Ok(usage());
            }
            let addr: std::net::SocketAddrV4 = url
                .to_str()
                .and_then(|s| s.strip_prefix("http://"))
                .ok_or("invalid tool broker URL")?
                .parse()?;
            if !addr.ip().is_loopback() || addr.port() == 0 {
                return Err("expected a loopback tool broker".into());
            }
            let token = env::var(HITCH_TOOL_BROKER_TOKEN)?;
            if token.is_empty()
                || !token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err("invalid tool broker token".into());
            }
            tool_proxy(addr, &token).await?;
        }
        Some("worker-mcp") => {
            use hitchd_orchestrator::{CallerScope, serve_stdio};
            use hitchd_protocol::{BotId, NodeId, ProjectId, ThreadId};
            let mut scope = CallerScope::default();
            let mut depth = None;
            let mut bot_id: Option<BotId> = None;
            while let Some(arg) = args.next() {
                let Some(value) = args
                    .next()
                    .and_then(|s| s.into_string().ok())
                    .filter(|s| !s.trim().is_empty() && !s.starts_with("--"))
                else {
                    return Ok(usage());
                };
                match arg.to_str() {
                    Some("--depth") if depth.is_none() => depth = Some(value.parse()?),
                    Some("--parent-thread") if scope.parent_thread_id.is_none() => {
                        scope.parent_thread_id = Some(ThreadId(value))
                    }
                    Some("--bot-id") if bot_id.is_none() => bot_id = Some(BotId(value)),
                    Some("--project-id") if scope.project_id.is_none() => {
                        scope.project_id = Some(ProjectId(value))
                    }
                    Some("--visible-nodes") if scope.visible_nodes.is_none() => {
                        if value.split(',').any(|s| s.trim().is_empty()) {
                            return Ok(usage());
                        }
                        scope.visible_nodes =
                            Some(value.split(',').map(|s| NodeId(s.trim().into())).collect());
                    }
                    _ => return Ok(usage()),
                }
            }
            scope.depth = depth.unwrap_or(0);
            let state = std::sync::Arc::new(GatewayState::open(HitchHomePaths::from_env()?)?);
            if let Some(ref bid) = bot_id {
                let bot = state
                    .bots()
                    .get_bot(bid)?
                    .ok_or_else(|| format!("unknown bot_id: {}", bid.0))?;
                scope.bot_id = Some(bot.bot_id.clone());
                if scope.parent_thread_id.is_none() {
                    scope.parent_thread_id = bot.home_thread_id.clone();
                }
                scope.visible_nodes = match scope.visible_nodes {
                    Some(explicit) => Some(
                        explicit
                            .into_iter()
                            .filter(|n| bot.visible_nodes.contains(n))
                            .collect(),
                    ),
                    None => Some(bot.visible_nodes),
                };
            }
            serve_stdio(
                tokio::io::stdin(),
                tokio::io::stdout(),
                state.orchestrator(),
                scope,
            )
            .await?;
        }
        Some("board-mcp") => {
            use hitchd_orchestrator::{CallerScope, board_mcp::serve_board_mcp_stdio};
            use hitchd_protocol::{BotId, NodeId};
            let mut scope = CallerScope::default();
            let mut depth = None;
            let mut bot_id: Option<BotId> = None;
            let mut home: Option<HitchHomePaths> = None;
            while let Some(arg) = args.next() {
                let Some(value) = args
                    .next()
                    .and_then(|s| s.into_string().ok())
                    .filter(|s| !s.trim().is_empty() && !s.starts_with("--"))
                else {
                    return Ok(usage());
                };
                match arg.to_str() {
                    Some("--depth") if depth.is_none() => depth = Some(value.parse()?),
                    Some("--bot-id") if bot_id.is_none() => bot_id = Some(BotId(value)),
                    Some("--home") if home.is_none() => home = Some(HitchHomePaths::new(value)),
                    Some("--visible-nodes") if scope.visible_nodes.is_none() => {
                        if value.split(',').any(|s| s.trim().is_empty()) {
                            return Ok(usage());
                        }
                        scope.visible_nodes =
                            Some(value.split(',').map(|s| NodeId(s.trim().into())).collect());
                    }
                    _ => return Ok(usage()),
                }
            }
            scope.depth = depth.unwrap_or(0);
            let state = std::sync::Arc::new(GatewayState::open(match home {
                Some(home) => home,
                None => HitchHomePaths::from_env()?,
            })?);
            if let Some(ref bid) = bot_id {
                let bot = state
                    .bots()
                    .get_bot(bid)?
                    .ok_or_else(|| format!("unknown bot_id: {}", bid.0))?;
                scope.parent_thread_id = bot.home_thread_id.clone();
                scope.visible_nodes = match scope.visible_nodes {
                    Some(explicit) => Some(
                        explicit
                            .into_iter()
                            .filter(|n| bot.visible_nodes.contains(n))
                            .collect(),
                    ),
                    None => Some(bot.visible_nodes),
                };
            }
            serve_board_mcp_stdio(
                tokio::io::stdin(),
                tokio::io::stdout(),
                state.board(),
                scope,
            )
            .await?;
        }
        Some(command @ ("up" | "status" | "pair")) => return up::run(command, args).await,
        Some("daemon") => {
            let mut home = None;
            let mut listen = None;
            let mut mesh_listen = None;
            while let Some(arg) = args.next() {
                let Some(value) = args
                    .next()
                    .filter(|v| !v.is_empty() && !v.to_string_lossy().starts_with("--"))
                else {
                    return Ok(usage());
                };
                match arg.to_str() {
                    Some("--home") if home.is_none() => home = Some(HitchHomePaths::new(value)),
                    Some("--listen") if listen.is_none() => {
                        listen = Some(value.to_str().ok_or("invalid listen address")?.parse()?);
                    }
                    Some("--mesh-listen") if mesh_listen.is_none() => {
                        mesh_listen = Some(value.to_str().ok_or("invalid mesh address")?.parse()?);
                    }
                    _ => return Ok(usage()),
                }
            }
            let home = match home {
                Some(home) => home,
                None => HitchHomePaths::from_env()?,
            };
            hitchd_acp::config::NodeLocalConfig::initialize(&home, &DefaultProbeRunner).await?;
            let state = GatewayState::open(home.clone())?;
            let addr = match listen {
                Some(addr) => addr,
                None => state.registry.config().listen_addr.parse()?,
            };
            let server = GatewayServer::bind_with_mesh(addr, mesh_listen, state).await?;
            let pid_path = home.state_sqlite().with_file_name("daemon.pid");
            let _ = std::fs::write(pid_path, format!("{}\n", std::process::id()));
            println!("hitchd listening on {}", server.local_addr()?);
            server.state().warm_capabilities();
            server.serve().await?;
        }
        Some("probe") => {
            let mut home = None;
            let mut json = false;
            while let Some(arg) = args.next() {
                match arg.to_str() {
                    Some("--json") if !json => json = true,
                    Some("--home") if home.is_none() => {
                        let Some(path) = args
                            .next()
                            .filter(|p| !p.is_empty() && !p.to_string_lossy().starts_with("--"))
                        else {
                            return Ok(usage());
                        };
                        home = Some(HitchHomePaths::new(path));
                    }
                    _ => return Ok(usage()),
                }
            }
            let registry = NodeAgentRegistry::load_readonly(match home {
                Some(home) => home,
                None => HitchHomePaths::from_env()?,
            })?;
            let statuses = registry.probe_all_agents(&DefaultProbeRunner, None).await;
            if json {
                println!("{}", serde_json::to_string(&statuses)?);
            } else {
                for status in statuses {
                    let enabled = if status.enabled {
                        "enabled"
                    } else {
                        "disabled"
                    };
                    let binary = if status.binary_found {
                        "found"
                    } else {
                        "missing"
                    };
                    println!(
                        "{} {enabled}  binary={binary}  version={}  auth={:?}  {}",
                        status.adapter,
                        status.version.as_deref().unwrap_or("-"),
                        status.auth_state,
                        status.detail_note.as_deref().unwrap_or("")
                    );
                }
            }
        }
        Some("mesh") if args.next().as_deref() == Some(std::ffi::OsStr::new("stdio-bridge")) => {
            bootstrap::run("stdio-bridge", args).await?;
        }
        Some(command @ ("stdio-bridge" | "promote" | "peer" | "service")) => {
            bootstrap::run(command, args).await?;
        }
        _ => return Ok(usage()),
    }
    Ok(ExitCode::SUCCESS)
}

async fn run_relay(
    mut args: impl Iterator<Item = std::ffi::OsString>,
) -> Result<(), Box<dyn Error>> {
    use hitchd_relay::{
        auth::Auth,
        server::{Config, router},
    };
    use std::{net::SocketAddr, time::Duration};

    fn secret(name: &str) -> Result<Option<String>, Box<dyn Error>> {
        if let Some(path) = env::var_os(format!("{name}_FILE")) {
            return Ok(Some(
                std::fs::read_to_string(path)?
                    .trim_end_matches(['\r', '\n'])
                    .into(),
            ));
        }
        match env::var(name) {
            Ok(value) => Ok(Some(value)),
            Err(env::VarError::NotPresent) => Ok(None),
            Err(_) => Err("invalid relay secret encoding".into()),
        }
    }

    fn setting<T: std::str::FromStr>(name: &str, default: T) -> Result<T, String> {
        match env::var(name) {
            Ok(value) => value.parse().map_err(|_| format!("invalid {name}")),
            Err(env::VarError::NotPresent) => Ok(default),
            Err(_) => Err(format!("invalid {name}")),
        }
    }

    let mut listen = env::var_os("RELAY_LISTEN").unwrap_or_else(|| "127.0.0.1:8787".into());
    let mut window = env::var_os("FLOW_STREAM_WINDOW_KB").unwrap_or_else(|| "1024".into());
    let mut grace = env::var_os("RESUME_GRACE_S").unwrap_or_else(|| "30".into());
    while let Some(flag) = args.next() {
        let target = match flag.to_str() {
            Some("--listen") => &mut listen,
            Some("--flow-stream-window-kb") => &mut window,
            Some("--resume-grace-s") => &mut grace,
            _ => return Err("unknown relay option".into()),
        };
        *target = args.next().ok_or("missing relay option value")?;
    }
    let signed = secret("RELAY_TOKEN_SECRET")?;
    let shared = if signed.is_none() {
        secret("RELAY_REGISTRATION_KEY")?
    } else {
        None
    };
    let mut config = Config::new(Auth::new(signed, shared)?);
    config.window = window
        .to_string_lossy()
        .parse::<usize>()?
        .checked_mul(1024)
        .ok_or("window overflow")?;
    config.grace = Duration::from_secs(grace.to_string_lossy().parse()?);
    config.stall = Duration::from_secs(setting("STALL_TIMEOUT_S", config.stall.as_secs())?);
    config.max_agents = setting("MAX_AGENTS", config.max_agents)?;
    config.max_sockets = setting("MAX_SOCKETS_PER_AGENT", config.max_sockets)?;
    config.max_buffered_mb = setting("MAX_BUFFERED_MB", config.max_buffered_mb)?;
    let app = router(config)?;
    let listener =
        tokio::net::TcpListener::bind(listen.to_string_lossy().parse::<SocketAddr>()?).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

// Only the broker's two fixed routes are reachable. HTTP/1.0 closes after one full JSON body.
async fn broker_request(
    addr: std::net::SocketAddrV4,
    token: &str,
    call: Option<&serde_json::Value>,
) -> std::io::Result<serde_json::Value> {
    use hitchd_acp::tool_broker::MAX_TOOL_BYTES;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (route, body) = match call {
        Some(params) => ("POST /internal/bot-tool", params.to_string()),
        None => ("GET /internal/bot-tools", String::new()),
    };
    let mut socket = tokio::net::TcpStream::connect(addr).await?;
    let request = format!(
        "{route} HTTP/1.0\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(request.as_bytes()).await?;
    let mut response = String::new();
    socket
        .take((MAX_TOOL_BYTES + 4096) as u64)
        .read_to_string(&mut response)
        .await?;
    let (headers, body) = response
        .split_once("\r\n\r\n")
        .ok_or_else(|| std::io::Error::other("missing broker response"))?;
    if headers.split_ascii_whitespace().nth(1) != Some("200") || body.len() > MAX_TOOL_BYTES {
        return Err(std::io::Error::other("tool broker rejected request"));
    }
    Ok(serde_json::from_str(body)?)
}

async fn tool_proxy(addr: std::net::SocketAddrV4, token: &str) -> std::io::Result<()> {
    use hitchd_acp::tool_broker::MAX_TOOL_BYTES;
    use serde_json::{Value, json};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let mut input = BufReader::new(tokio::io::stdin());
    let mut output = tokio::io::stdout();
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = (&mut input)
            .take(MAX_TOOL_BYTES as u64 + 1)
            .read_until(b'\n', &mut line)
            .await?;
        if n == 0 {
            return Ok(());
        }
        if n > MAX_TOOL_BYTES {
            return Err(std::io::Error::other("MCP request too large"));
        }
        let request = serde_json::from_slice::<Value>(&line);
        let error = |id: &Value, code: i32, message: &str| json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}});
        let response = match request {
            Err(_) => error(&Value::Null, -32700, "Parse error"),
            Ok(r)
                if r["jsonrpc"] != "2.0"
                    || !r["method"].is_string()
                    || !(r["id"].is_null() || r["id"].is_number() || r["id"].is_string()) =>
            {
                error(&Value::Null, -32600, "Invalid Request")
            }
            Ok(r) if r.get("id").is_none() => continue,
            Ok(r) => {
                let id = &r["id"];
                let params = &r["params"];
                let ok = |result: Value| json!({"jsonrpc":"2.0","id":id,"result":result});
                match r["method"].as_str().unwrap() {
                    "initialize" => {
                        let version = params["protocolVersion"]
                            .as_str()
                            .filter(|v| matches!(*v, "2025-06-18" | "2025-03-26" | "2024-11-05"))
                            .unwrap_or("2025-11-25");
                        ok(
                            json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"hitch","version":env!("CARGO_PKG_VERSION")}}),
                        )
                    }
                    "ping" => ok(json!({})),
                    "tools/call"
                        if !params["name"].is_string()
                            || params.get("arguments").is_some_and(|a| !a.is_object()) =>
                    {
                        error(id, -32602, "Invalid tool arguments")
                    }
                    method @ ("tools/list" | "tools/call") => {
                        let call = (method == "tools/call").then(|| {
                            json!({
                                "name": params["name"],
                                "arguments": params.get("arguments").cloned().unwrap_or_else(|| json!({}))
                            })
                        });
                        match tokio::time::timeout(
                            std::time::Duration::from_secs(300),
                            broker_request(addr, token, call.as_ref()),
                        )
                        .await
                        {
                            Ok(Ok(value)) if call.is_none() => ok(value),
                            Ok(Ok(value)) => ok(json!({
                                "content": [{"type":"text","text":value.to_string()}],
                                "structuredContent": value,
                                "isError": value.get("error").is_some()
                            })),
                            Ok(Err(err)) => error(id, -32603, &err.to_string()),
                            Err(_) => error(id, -32603, "Tool broker timeout"),
                        }
                    }
                    _ => error(id, -32601, "Method not found"),
                }
            }
        };
        output.write_all(format!("{response}\n").as_bytes()).await?;
        output.flush().await?;
    }
}

fn usage() -> ExitCode {
    eprintln!("{USAGE}");
    ExitCode::from(2)
}
