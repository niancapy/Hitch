use super::*;
use std::collections::BTreeMap;

pub struct Args {
    pub path: &'static str,
    pub words: Vec<String>,
    options: BTreeMap<String, String>,
    pub explicit_request_id: bool,
}

impl Args {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.options.get(key).map(String::as_str)
    }
    pub fn has(&self, key: &str) -> bool {
        self.options.contains_key(key)
    }
    pub fn need(&self, key: &str) -> Result<&str> {
        self.get(key)
            .ok_or_else(|| usage(format!("Missing --{key}")))
    }
    pub fn number<T: std::str::FromStr + Default + PartialEq>(
        &self,
        key: &str,
        default: T,
    ) -> Result<T> {
        match self.get(key) {
            None => Ok(default),
            Some(s) => s
                .parse()
                .ok()
                .filter(|n| *n != T::default())
                .ok_or_else(|| usage(format!("Invalid --{key}"))),
        }
    }

    pub fn planning_write(&self, p: &mut Value) -> Result<()> {
        if let Some(id) = self.get("request-id") {
            p["request_id"] = json!(id);
        }
        if let Some(rev) = self.get("expected-revision") {
            p["expected_revision"] = json!(
                rev.parse::<u64>()
                    .map_err(|_| usage("Invalid --expected-revision"))?
            );
        }
        Ok(())
    }
    pub fn parse(raw: Vec<String>) -> Result<Self> {
        let mut words = vec![];
        let mut options: BTreeMap<String, String> = BTreeMap::new();
        let mut args = raw.into_iter();
        while let Some(arg) = args.next() {
            if arg == "--" {
                words.extend(args);
                break;
            }
            if matches!(arg.as_str(), "-h" | "--help") {
                options.insert("help".into(), String::new());
                continue;
            }
            let Some(key) = arg.strip_prefix("--") else {
                words.push(arg);
                continue;
            };
            let value = match key {
                "decision-gate" | "watch" | "offer" | "json" | "full" | "wait" | "force"
                | "online" | "to-chat" | "to-tui" => String::new(),
                _ => args
                    .next()
                    .filter(|s| !s.starts_with("--") && !s.is_empty())
                    .ok_or_else(|| usage(format!("Missing value for --{key}")))?,
            };
            if key == "mention"
                && let Some(previous) = options.get_mut(key)
            {
                previous.push(',');
                previous.push_str(&value);
                continue;
            }
            if options.insert(key.to_owned(), value).is_some() {
                return Err(usage(format!("Duplicate --{key}")));
            }
        }
        if words.first().is_some_and(|w| w == "group") {
            words[0] = "room".into()
        }
        if words.first().is_some_and(|w| w == "bot")
            && words.get(1).is_some_and(|w| w == "routines")
        {
            words[1] = "routine".into();
        }
        if options.contains_key("help") {
            let path = guide::COMMANDS
                .iter()
                .find_map(|&(path, _, _)| {
                    let mut args = words.iter();
                    if path
                        .split_whitespace()
                        .all(|part| args.next().is_some_and(|w| w == part))
                    {
                        Some(path)
                    } else {
                        path.split_once(' ')
                            .map(|p| p.0)
                            .filter(|&group| words == [group])
                    }
                })
                .or_else(|| words.is_empty().then_some(""))
                .ok_or_else(|| usage("Unknown command"))?;
            return Ok(Self {
                path,
                words,
                options,
                explicit_request_id: false,
            });
        }
        let &(path, params, _) = guide::COMMANDS
            .iter()
            .find(|(path, _, _)| {
                let mut it = words.iter();
                path.split_whitespace()
                    .all(|w| it.next().is_some_and(|s| s == w))
            })
            .ok_or_else(|| usage("Unknown command"))?;
        words.drain(..path.split_whitespace().count());
        for key in options.keys() {
            if !guide::options(guide::GLOBALS)
                .chain(guide::options(params))
                .any(|s| s == key)
            {
                return Err(usage(format!("Unexpected --{key} for {path}")));
            }
        }
        let explicit_request_id = options.contains_key("request-id");
        let verify = path == "mount lease" && words.first().is_some_and(|v| v == "verify");
        if verify && explicit_request_id {
            return Err(usage("Lease verification is read-only"));
        }
        if !verify && guide::options(params).any(|k| k == "request-id") {
            options
                .entry("request-id".into())
                .or_insert_with(|| uuid::Uuid::new_v4().to_string());
        }
        let a = Self {
            path,
            words,
            options,
            explicit_request_id,
        };
        if let Some(id) = a.get("request-id") {
            uuid::Uuid::parse_str(id).map_err(|_| usage("Expected UUID for --request-id"))?;
        }
        let file = a.has("file") || a.has("brief-file");
        let n = a.words.len();
        if path.starts_with("ticket ")
            && guide::options(params).any(|key| key == "expected-revision")
        {
            a.need("expected-revision")?;
        }
        let valid = match path {
            "ticket list" => n == 0,
            "ticket watch" => n <= 1,
            "ticket show" => n == 1 && (!a.has("after-host-seq") || a.has("watch")),
            "ticket create" => n == 0 && a.has("title") && !(a.has("description") && file),
            "ticket update" => n == 1 && !(a.has("description") && file),
            "ticket comment" | "ticket block" => n + usize::from(file) == 2,
            "ticket review" => {
                n >= 1
                    && n + usize::from(file) <= 2
                    && matches!(a.need("verdict")?, "approved" | "rejected")
            }
            "ticket hold" => n == 2 && matches!(a.words[1].as_str(), "on" | "off"),
            path if path.starts_with("ticket ") => n == 1,
            "send" | "project upsert" | "mount upsert" => n + usize::from(file) == 1,
            "workspace sync" => n + usize::from(file) <= 1,
            "mount lease" => {
                n == 1
                    && matches!(
                        a.words[0].as_str(),
                        "acquire" | "renew" | "verify" | "release"
                    )
            }
            "mount delete" | "project show" | "project delete" | "workspace inspect"
            | "worker show" | "pty export-excerpt" => n == 1,
            "thread send" | "thread steer" => n + usize::from(file) == 2,
            "thread show" | "thread watch" | "thread cancel" | "thread delete" | "hosts show"
            | "hosts ping" | "pty kill" | "pty remove" | "worker cancel" => n == 1,
            "worker hold" => n == 1 && matches!(a.words[0].as_str(), "on" | "off"),
            "handoff" => {
                a.has("from-thread") != a.has("from-pty")
                    && a.has("to-chat") != a.has("to-tui")
                    && (!a.has("from-node") || a.has("from-pty"))
                    && n + usize::from(a.has("file")) + usize::from(a.has("brief-file")) <= 1
            }
            "worker gate-resolve" => match a.need("decision")? {
                "reply" => n + usize::from(file) == 1,
                "allow_once" | "reject_once" => n == 0 && !file,
                _ => false,
            },
            "room goal set" => n + usize::from(file) == 2 && a.has("expected-revision"),
            "room goal clear" => n == 1 && a.has("expected-revision"),
            "room task add" => n == 1 && a.has("title"),
            "room task assign" => n == 3 && a.has("expected-revision"),
            "room task update" | "room task cancel" => n == 2 && a.has("expected-revision"),
            "bot routine list" => n == 1,
            "bot routine create" => {
                n + usize::from(file) == 2 && a.has("name") && a.has("kind") && a.has("expr")
            }
            "bot routine update" => match (n, file) {
                (3, false) | (2, true) => true,
                (2, false) => ["name", "kind", "expr", "timezone", "missed-policy", "enabled"]
                    .iter()
                    .any(|key| a.has(key)),
                _ => false,
            },
            path if path.starts_with("bot routine ") => n == 2,
            "room list" => n == 0,
            "room create" => n == 0 && a.has("name"),
            "room update" => {
                n == 1
                    && [
                        "name",
                        "description",
                        "reply-mode",
                        "default-bot",
                        "max-turns",
                    ]
                    .iter()
                    .any(|k| a.has(k))
            }
            "room post" => n + usize::from(file) == 2,
            path if path.starts_with("room member ") => n == 2,
            path if path.starts_with("room ") => n == 1,
            "bot create" => n == 0 && a.has("name") && !(a.has("soul") && a.has("soul-file")),
            "bot list" => n == 0,
            "bot send" | "bot ask" | "bot consult" | "bot soul set" | "bot memory set" => {
                n + usize::from(file) == 2
            }
            "bot memory search" | "bot memory forget" => n == 2,
            "bot update" => {
                n == 1
                    && [
                        "name",
                        "description",
                        "adapter",
                        "model",
                        "effort",
                        "visible-nodes",
                    ]
                    .iter()
                    .any(|key| a.has(key))
            }
            path if path.starts_with("bot ") => n == 1,
            "skills get" => n <= 1,
            _ => n == 0,
        };
        if !valid || a.words.iter().any(|s| s.trim().is_empty()) {
            return Err(usage(format!("Expected {path} {params}")));
        }
        if path.starts_with("worker ") || path == "workspace diff" {
            a.need("thread")?;
        }
        if path == "worker gate-resolve" {
            for k in ["dispatch", "run", "gate", "content"] {
                a.need(k)?;
            }
        }
        if matches!(
            path,
            "send"
                | "handoff"
                | "pty spawn"
                | "pty kill"
                | "pty remove"
                | "pty export-excerpt"
                | "workspace sync"
        ) {
            a.need("node")?;
        }
        if path == "mount lease" {
            a.need("mount")?;
            a.need("run")?;
            if (a.words[0] == "acquire") == a.has("epoch") {
                return Err(usage("Specify --epoch only for renew, verify and release"));
            }
            if a.has("ttl-ms") && !matches!(a.words[0].as_str(), "acquire" | "renew") {
                return Err(usage("Only acquire and renew accept --ttl-ms"));
            }
            a.number("ttl-ms", 60000u64)?;
        }
        if path == "workspace sync" {
            a.need("source-mount")?;
            a.need("target-mount")?;
            a.need("epoch")?;
        }
        if a.has("epoch") {
            a.number("epoch", 1u64)?;
        }
        if a.has("max-chars") {
            a.number("max-chars", 1u32)?;
        }
        if path == "handoff" {
            a.need("adapter")?;
        }
        if path == "pty spawn"
            && (a.has("adapter") && a.has("shell")
                || !a.has("adapter") && (a.has("model") || a.has("effort")))
        {
            return Err(usage("Choose a shell or an adapter"));
        }
        if a.has("limit") {
            a.number("limit", 1usize)?;
        }
        if a.has("adapter") {
            a.adapter()?;
        }
        Ok(a)
    }

    pub fn adapter(&self) -> Result<Value> {
        let name = self.need("adapter")?;
        let value = if let Some(id) = name.strip_prefix("custom_acp:").filter(|id| !id.is_empty()) {
            json!({"slot":"custom_acp","slot_id":id})
        } else {
            json!({"slot":name.replace('-',"_")})
        };
        serde_json::from_value::<hitchd_protocol::AdapterKind>(value.clone())
            .map_err(|_| usage("Unknown adapter"))?;
        Ok(value)
    }

    pub fn timeout(&self) -> Result<Duration> {
        let Some(s) = self.get("timeout") else {
            return Ok(
                if matches!(
                    self.path,
                    "thread watch" | "ticket watch" | "bot ask" | "bot consult"
                ) || self.has("wait")
                    || self.has("watch")
                {
                    Duration::from_secs(3600)
                } else {
                    Duration::from_secs(30)
                },
            );
        };
        let d = if let Ok(n) = s.parse::<u64>() {
            if matches!(self.path, "send" | "thread send") {
                Duration::from_secs(n)
            } else {
                Duration::from_millis(n)
            }
        } else {
            humantime::parse_duration(s).map_err(|_| usage("Invalid timeout"))?
        };
        if d.is_zero() || std::time::Instant::now().checked_add(d).is_none() {
            return Err(usage("Invalid timeout"));
        }
        Ok(d)
    }

    pub async fn text(&self) -> Result<String> {
        use std::io::Read;
        let path = self
            .get("file")
            .or_else(|| self.get("brief-file"))
            .or_else(|| self.get("soul-file"));
        let Some(path) = path else {
            return self
                .words
                .last()
                .cloned()
                .ok_or_else(|| usage("Missing text"));
        };
        let input = || Error::new("INPUT", "Cannot read UTF-8 input");
        let path = path.to_owned();
        let (tx, rx) = tokio::sync::oneshot::channel();
        // A blocked stdin read in Tokio's blocking pool would delay process exit on timeout.
        std::thread::Builder::new()
            .spawn(move || {
                let read = || {
                    let source: Box<dyn Read> = if path == "-" {
                        Box::new(std::io::stdin())
                    } else {
                        Box::new(std::fs::File::open(path).map_err(|_| input())?)
                    };
                    let mut body = String::new();
                    const MAX: u64 = 4 * 1024 * 1024;
                    source
                        .take(MAX + 1)
                        .read_to_string(&mut body)
                        .map_err(|_| input())?;
                    if body.len() as u64 > MAX || body.trim().is_empty() {
                        return Err(usage("Empty or oversized input"));
                    }
                    Ok(body)
                };
                let _ = tx.send(read());
            })
            .map_err(|_| input())?;
        rx.await.map_err(|_| input())?
    }
}
