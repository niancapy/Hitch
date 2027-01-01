mod args;
mod client;
mod guide;
mod hosts;
mod threads;
mod workspace;

use args::Args;
use client::{Client, Local};
use hitchd_acp::config::{HitchHomePaths, NodeLocalConfig};
use serde_json::{Value, json};
use std::{env, process::ExitCode, time::Duration};

type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub struct Error {
    code: &'static str,
    message: String,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for Error {}

impl Error {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn auth() -> Self {
        Self::new(
            "AUTH_FAILED",
            "Owner authentication failed or runtime is stale",
        )
    }
    fn offline() -> Self {
        Self::new("NODE_OFFLINE", "Target node is offline or unpaired")
    }
    fn timeout() -> Self {
        Self::new("TIMEOUT", "Command timed out")
    }

    pub fn report(self, bin: &str, json: bool) -> ExitCode {
        let (exit, next) = match self.code {
            "USAGE" => (2, "skills get"),
            "TIMEOUT" => (124, "status"),
            "NODE_OFFLINE" => (1, "hosts list --online"),
            "AMBIGUOUS" => (1, "mount list"),
            _ => (1, "doctor"),
        };
        let step = format!("{bin} {next}");
        if json {
            println!(
                "{}",
                json!({"ok":false,"error":{"code":self.code,"message":self.message,"nextSteps":[step]}})
            );
        } else {
            eprintln!("{bin}: {}. Try {step}", self.message);
        }
        ExitCode::from(exit)
    }
}
fn usage(message: impl Into<String>) -> Error {
    Error::new("USAGE", message)
}

pub fn bin() -> &'static str {
    let path = std::path::PathBuf::from(env::args_os().next().unwrap_or_default());
    match path.file_name().and_then(|s| s.to_str()) {
        Some("hitch" | "hitch.exe") => "hitch",
        _ => "hitchd",
    }
}

pub fn handles(cmd: &str) -> bool {
    cmd.starts_with("--")
        || guide::COMMANDS
            .iter()
            .any(|(path, _, _)| path.split_whitespace().next() == Some(cmd))
}

pub fn help(bin: &str) {
    guide::help(bin)
}

pub async fn pair(home: &HitchHomePaths, addr: std::net::SocketAddr) -> Result<Value> {
    let local = Local::discover(home, Some(&addr.to_string()))?;
    local
        .connect(&local.health().await?, None)
        .await?
        .write("hosts.advertise_link_create", json!({"bind_addr":""}))
        .await
}

pub async fn run(bin: &str) -> ExitCode {
    let raw: Vec<_> = env::args_os().skip(1).collect();
    let json = raw.iter().take_while(|s| *s != "--").any(|s| s == "--json");
    let result: Result<()> = async {
        let args = Args::parse(
            raw.into_iter()
                .map(|s| {
                    s.into_string()
                        .map_err(|_| usage("Expected UTF-8 arguments"))
                })
                .collect::<Result<_>>()?,
        )?;
        let duration = args.timeout()?;
        let mut tick = tokio::time::interval(Duration::from_secs(15));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        tick.tick().await;
        let command = tokio::time::timeout(duration, execute(bin, &args));
        tokio::pin!(command);
        loop {
            tokio::select! {
                result = &mut command => {
                    if let Some(value) = result.map_err(|_| Error::timeout())?? {
                        print_result(&args, value);
                    }
                    break Ok(());
                }
                _ = tick.tick() => eprintln!("{}", json!({"_keepalive":true,"command":args.path})),
            }
        }
    }
    .await;
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => e.report(bin, json),
    }
}

fn print_result(args: &Args, value: Value) {
    if args.has("json") {
        println!("{value}");
    } else if args.path == "status" && !args.has("full") {
        println!(
            "{} {} at {}  {}  bots={}  online nodes={}",
            value["display_name"].as_str().unwrap_or("Hitch"),
            if value["online"] == true {
                "online"
            } else {
                "offline"
            },
            value["listen"].as_str().unwrap_or("-"),
            serde_json::from_value::<Vec<hitchd_protocol::NodeAgentProbeStatus>>(
                value["engines"].clone()
            )
            .unwrap_or_default()
            .iter()
            .map(crate::up::engine)
            .collect::<Vec<_>>()
            .join(" | "),
            value["bots_enabled"],
            value["nodes"].as_array().map_or(0, |list| list
                .iter()
                .filter(|n| n["online"] == true)
                .count())
        );
    } else if args.path == "skills get" && !args.has("full") {
        println!("{}", value["guide"].as_str().unwrap());
        for command in value["commands"].as_array().unwrap() {
            println!(
                "{} {} {}\n    {}",
                bin(),
                command["path"].as_str().unwrap(),
                command["parameters"].as_str().unwrap(),
                command["example"].as_str().unwrap()
            );
        }
    } else if let Some(text) = value["final_text"].as_str().filter(|_| !args.has("full")) {
        println!("{text}");
    } else {
        println!("{value:#}");
    }
}

async fn execute(bin: &str, args: &Args) -> Result<Option<Value>> {
    let guide = matches!(args.path, "skills get" | "agent-context");
    if crate::restricted() && !guide {
        return Err(Error::auth());
    }
    let home = match args.get("home") {
        Some(path) => HitchHomePaths::new(path),
        None => HitchHomePaths::from_env()
            .map_err(|_| Error::new("CONFIG", "Missing home directory"))?,
    };
    let local = Local::discover(&home, args.get("listen"))?;
    if guide {
        let bots = if crate::restricted() {
            None
        } else {
            local
                .health()
                .await
                .ok()
                .and_then(|v| v["bots_enabled"].as_bool())
        };
        return guide::guide(
            bin,
            args.words.first().map(String::as_str),
            bots.unwrap_or_else(|| local.config.bots_enabled()),
        )
        .map(Some);
    }
    if matches!(args.path, "status" | "doctor") {
        return hosts::diagnose(&home, local, args).await.map(Some);
    }
    let mut client = local
        .connect(&local.health().await?, args.get("request-id"))
        .await?;
    let result = match args.path.split_whitespace().next().unwrap() {
        "hosts" => hosts::run(&mut client, args).await?,
        "thread" | "send" => return threads::run(&mut client, args).await,
        _ => workspace::run(&mut client, args).await?,
    };
    Ok(Some(result))
}
