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
    AdapterKind, config::HitchHomePaths, probe::DefaultProbeRunner, registry::NodeAgentRegistry,
};
use hitchd_bin::gateway::{GatewayServer, GatewayState};
use std::{env, error::Error, process::ExitCode};

const USAGE: &str = "Usage: hitchd <command> | --version

Common commands
       hitchd up [--listen <addr>] [--home <dir>] [--no-open] [--pair] [--background] [--dry-run]
       hitchd status [--listen <addr>] [--home <dir>] [--json]
       hitchd probe [--home <dir>] [--json]
       hitchd daemon [--listen <addr>] [--mesh-listen <addr>] [--home <dir>]
       hitchd service ensure-running [--expected-version <ver>] [--home <dir>]
       hitchd pair [--listen <addr>] [--home <dir>]
       hitchd peer identity [--home <dir>]
       hitchd self-test

Internal / Plumbing commands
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
        Some("--version" | "-V") if args.next().is_none() => {
            println!("hitchd {}", env!("CARGO_PKG_VERSION"));
        }
        Some("--help" | "-h") => {
            println!("{USAGE}\nDefault port: {}", hitchd_protocol::DEFAULT_PORT)
        }
        Some("self-test" | "--self-test") if args.next().is_none() => self_test::run()?,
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
                        engine_name(&status.adapter),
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

fn engine_name(adapter: &AdapterKind) -> String {
    match adapter {
        AdapterKind::BuiltinPi => "Hitch Agent".into(),
        AdapterKind::SystemPi => "Pi".into(),
        other => format!("{other:?}"),
    }
}

fn usage() -> ExitCode {
    eprintln!("{USAGE}");
    ExitCode::from(2)
}
