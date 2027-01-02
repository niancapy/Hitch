mod args;
mod bots;
mod client;
mod guide;
mod hosts;
mod projects;
mod rooms;
mod threads;
mod tickets;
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
    retryable: bool,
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
            retryable: matches!(
                code,
                "TIMEOUT" | "CONNECTION_CLOSED" | "UNAVAILABLE" | "DAEMON_OFFLINE" | "NODE_OFFLINE"
            ),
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
        self.report_with_id(bin, json, None)
    }

    fn report_with_id(self, bin: &str, json: bool, request_id: Option<&str>) -> ExitCode {
        let (exit, next) = match self.code {
            "USAGE" => (2, "skills get"),
            "TIMEOUT" => (124, "status"),
            "NODE_OFFLINE" => (1, "hosts list --online"),
            "AMBIGUOUS" => (1, "mount list"),
            _ => (1, "doctor"),
        };
        let step = format!("{bin} {next}");
        if json {
            let mut output = json!({"ok":false,"error":{"code":self.code,"message":self.message,
                "retryable":self.retryable,"nextSteps":[step]}});
            if let Some(id) = request_id {
                output["request_id"] = json!(id);
            }
            println!("{output}");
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
    if env::var_os("HITCH_CLI_AS_HITCH").as_deref() == Some(std::ffi::OsStr::new("1")) {
        return "hitch";
    }
    let path = std::path::PathBuf::from(env::args_os().next().unwrap_or_default());
    match path.file_name().and_then(|s| s.to_str()) {
        Some("hitch" | "hitch.exe") => "hitch",
        _ => "hitchd",
    }
}

pub fn json_requested() -> bool {
    env::args_os()
        .skip(1)
        .take_while(|arg| arg != "--")
        .any(|arg| arg == "--json")
}

pub fn handles(cmd: &str) -> bool {
    cmd == "group"
        || cmd
            .strip_prefix("--")
            .is_some_and(|name| guide::options(guide::GLOBALS).any(|k| k == name))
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

#[tokio::test(start_paused = true)]
async fn cli_keepalive_stays_on_stderr() {
    let mut stderr = Vec::new();
    let command = async {
        tokio::time::sleep(Duration::from_secs(31)).await;
        Ok(Some(json!({"result":"done"})))
    };
    let stdout = wait_for_result(command, "send", Duration::from_secs(32), &mut stderr)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stdout, json!({"result":"done"}));
    let lines = String::from_utf8(stderr).unwrap();
    assert_eq!(lines.lines().count(), 2);
    for line in lines.lines() {
        assert_eq!(
            serde_json::from_str::<Value>(line).unwrap(),
            json!({"_keepalive":true,"command":"send"})
        );
    }
}

async fn wait_for_result(
    command: impl Future<Output = Result<Option<Value>>>,
    path: &str,
    duration: Duration,
    mut stderr: impl std::io::Write,
) -> Result<Option<Value>> {
    let mut tick = tokio::time::interval(Duration::from_secs(15));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    tick.tick().await;
    let command = tokio::time::timeout(duration, command);
    tokio::pin!(command);
    loop {
        tokio::select! {
            result=&mut command=>return result.map_err(|_|Error::timeout())?,
            _=tick.tick()=>{ let _=writeln!(stderr,"{}",json!({"_keepalive":true,"command":path})); }
        }
    }
}

pub async fn run(bin: &str) -> ExitCode {
    let raw: Vec<_> = env::args_os().skip(1).collect();
    let json = json_requested();
    let mut request_id = None;
    let mut streaming = false;
    let result: Result<()> = async {
        let args = Args::parse(
            raw.into_iter()
                .map(|s| {
                    s.into_string()
                        .map_err(|_| usage("Expected UTF-8 arguments"))
                })
                .collect::<Result<_>>()?,
        )?;
        if args.has("help") {
            guide::topic_help(bin, args.path, json);
            return Ok(());
        }
        streaming =
            args.path == "ticket watch" || (args.path == "ticket show" && args.has("watch"));
        let duration = args.timeout()?;
        request_id = args.get("request-id").map(str::to_owned);
        if let Some(value) =
            wait_for_result(execute(bin, &args), args.path, duration, std::io::stderr()).await?
        {
            print_result(&args, value);
        }
        Ok(())
    }
    .await;
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => e.report_with_id(bin, json && !streaming, request_id.as_deref()),
    }
}

fn print_result(args: &Args, mut value: Value) {
    if args.has("json") || args.path.starts_with("ticket ") {
        if let Some(id) = args.get("request-id") {
            if !value.is_object() {
                value = json!({"result":value});
            }
            value["request_id"] = json!(id);
        }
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
        if let Some(content) = value["content"].as_str() {
            print!("{content}");
            return;
        }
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
    if args.path == "skills get"
        && let Some(name) = args.words.first()
    {
        let alias = name == "tickets";
        if let Some(skill) = hitchd_acp::skills::get(if alias { "hitch-tickets" } else { name }) {
            let mut value = json!(skill);
            if alias {
                // Preserve the command catalog without guessing the daemon's live Bot setting.
                value["commands"] = guide::guide(bin, Some("tickets"), false)?["commands"].take();
            }
            return Ok(Some(value));
        }
    }
    let guide = matches!(args.path, "skills get" | "agent-context");
    if crate::restricted() && args.path.starts_with("ticket ") {
        return Err(Error::new(
            "FORBIDDEN",
            "Ticket commands require the owner CLI",
        ));
    }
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
        "skills" => {
            let node = hosts::node(&mut client, args.get("node").unwrap_or("local")).await?;
            let mut p = json!({"target_node_id":node});
            if args.path == "skills status" {
                client.call("node.skills_status", p).await?
            } else {
                if let Some(csv) = args.get("target") {
                    let targets = csv
                        .split(',')
                        .map(|s| {
                            serde_json::from_value::<hitchd_protocol::ExternalSkillTarget>(json!(
                                s.trim()
                            ))
                            .map_err(|_| usage("Unknown skill target"))
                        })
                        .collect::<Result<Vec<_>>>()?;
                    p["targets"] = json!(targets);
                }
                let settings = client
                    .call("node.settings_get", json!({"target_node_id":node}))
                    .await?;
                p["expected_revision"] = settings["config_revision"].clone();
                client
                    .write(
                        if args.path == "skills install" {
                            "node.skills_install"
                        } else {
                            "node.skills_uninstall"
                        },
                        p,
                    )
                    .await?
            }
        }
        "ticket" => return tickets::run(&mut client, args, &home).await,
        "room" => return rooms::run(&mut client, args, &home).await,
        "bot" => bots::run(&mut client, args).await?,
        "hosts" => hosts::run(&mut client, args).await?,
        "thread" | "send" => return threads::run(&mut client, args).await,
        _ => workspace::run(&mut client, args).await?,
    };
    Ok(Some(result))
}
