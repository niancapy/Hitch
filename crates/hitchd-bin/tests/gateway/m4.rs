use super::*;
use hitchd_acp::config::NodeLocalConfig;
use std::{
    fs,
    path::{Path, PathBuf},
};

fn fixture(pi: bool) -> Arc<TempDir> {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    let program = dir
        .path()
        .join(if cfg!(windows) { "agent.cmd" } else { "agent" });
    fs::write(dir.path().join("engine.cjs"),r#"
const fs = require("node:fs");
if (process.argv.includes("--version")) {
    console.log("logged in 1.2.3");
    process.exit(0);
}
let model = "default";
let pending;
const send = value => console.log(JSON.stringify(value));
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
    const {id, method, params, type} = JSON.parse(line);
    if (type) {
        send({type:"response",id,command:type,success:true,data:{sessionId:"pi"}});
        if (type === "prompt") {
            const paid = {role:"assistant", provider:"lab", usage:{input:17, output:4, cost:{total:1.5}},content:[{type:"text",text:"paid"}]};
            send({type:"agent_end", messages: JSON.parse(line).message === "batch" ? [paid, paid] : [paid]});
        }
        return;
    }
    if (!method && id === "permission") {
        if (JSON.parse(line).result.outcome.optionId !== "yes") process.exit(2);
        send({jsonrpc:"2.0",id:pending,result:{stopReason:"end_turn"}});
        return;
    }
    let result = {};
    if (method === "session/cancel") {
        send({jsonrpc:"2.0",id:pending,result:{stopReason:"cancelled"}});
        return;
    }
    if (method === "initialize") result = {protocolVersion:1};
    if (method === "session/new") result = {sessionId:"s"};
    if (method === "session/set_model") model = params.modelId;
    if (method === "session/prompt") {
        const text = params.prompt[0].text;
        if (text.endsWith("wire check")) {
            fs.appendFileSync(__dirname + "/prompts.jsonl", JSON.stringify({pid:process.pid,text}) + "\n");
            const stop = text.match(/(cancelled|error) wire check$/);
            if (stop) {
                send({jsonrpc:"2.0",id,result:{stopReason:stop[1]}});
                return;
            }
        }
        if (text.startsWith("retry ")) {
            const primary = model === "limited";
            fs.writeFileSync(primary ? "a.txt" : "b.txt", "new\n");
            if (!primary && text === "retry restore") fs.unlinkSync("a.txt");
            if (text === "retry budget" || text === "retry cap") {
                const costUsd = text === "retry cap" ? 0.05 : 0.03;
                const usage = {inputTokens:3,outputTokens:1,costUsd,provider:"test"};
                send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"usage_update",usage}}});
            }
        }
        if (text === "throttle" || model === "limited") {
            if (text.includes("remote retry")) {
                send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"partial!"}}}});
            }
            send({jsonrpc:"2.0",id,error:{code:429,message:"quota exhausted",data:{reset_at_ms:4102444800000}}});
            return;
        }
        if (text === "report") {
            fs.writeFileSync("sample.txt", "updated\n");
            fs.writeFileSync("added.txt", "new\n");
            fs.unlinkSync("deleted.txt");
        }
        if (text === "edit") {
            if (process.argv.includes("worker-mcp") || process.env.HITCH_BOARD_MCP || !fs.existsSync("sample.txt")) process.exit(2);
            fs.writeFileSync("sample.txt", model + "\n");
        }
        if (text === "hang") {
            fs.writeFileSync("running", String(process.pid));
            return;
        }
        if (text === "ask") {
            pending = id;
            send({jsonrpc:"2.0",method:"session/request_permission",id:"permission",params:{
                sessionId:"s",toolCall:{toolCallId:"write",name:"write"},
                options:[{optionId:"yes",name:"Allow",kind:"allow_once"}]
            }});
            return;
        }
        if (text === "in progress") {
            pending = id;
            return;
        }
        if (text === "cancelled" || text === "error") {
            send({jsonrpc:"2.0",id,result:{stopReason:text}});
            return;
        }
        const reply = text.startsWith("<handoff_context>") ? model + " resumed " + text : "done";
        send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:reply}}}});
        result = {stopReason:"end_turn"};
        if (text === "live budget") {
            for (const costUsd of [0.03, 0.06]) {
                const usage = {inputTokens:3,outputTokens:1,costUsd,provider:"test"};
                send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"usage_update",usage}}});
            }
            return;
        }
        if (text === "budget") result.usage = {inputTokens:3,outputTokens:1,costUsd:0.06,provider:"test"};
        if (text === "meter") {
            result.usage = {inputTokens:100,outputTokens:5,costUsd:0.5,provider:"test"};
            send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"usage_update",usage:result.usage}}});
        }
        if (text === "cost only") {
            const update = {sessionUpdate:"usage_update",cost:{amount:0.25,currency:"USD"}};
            send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
        }
    }
    send({jsonrpc:"2.0",id,result});
});
"#).unwrap();
    #[cfg(windows)]
    fs::write(
        &program,
        "@echo off\r\nif \"%~1\"==\"--version\" (\r\necho logged in 1.2.3\r\nexit /b 0\r\n)\r\nnode \"%~dp0engine.cjs\" %*\r\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(
            &program,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'logged in 1.2.3'; exit 0; fi\nexec node \"$(dirname \"$0\")/engine.cjs\" \"$@\"\n",
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    }
    config.agents.codex.enabled = true;
    config.agents.codex.binary_path = Some(program.display().to_string());
    config
        .agents
        .codex
        .extra_env
        .insert("HITCH_BOARD_MCP".into(), "forbidden".into());
    config.agents.codex.args = vec!["--mcp".into(), "worker-mcp".into()];
    if pi {
        config.agents.builtin_pi.enabled = true;
        config.agents.builtin_pi.binary_path = Some(program.display().to_string());
        config.budget_and_safety.daily_api_cap_usd = 1.5;
        fs::create_dir_all(home.builtin_pi_agent_dir()).unwrap();
        fs::write(home.builtin_pi_agent_dir().join("auth.json"), "{}").unwrap();
    }
    config.save_atomic(&home).unwrap();
    dir
}

async fn start(dir: Arc<TempDir>) -> Server {
    let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    Server::bind(dir, state).await
}

fn repo(server: &Server) -> PathBuf {
    let root = server.dir.path().join("repo");
    let repo = git2::Repository::init(&root).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    fs::write(root.join("sample.txt"), "base\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("sample.txt")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let author = git2::Signature::now("Test", "test@example.invalid").unwrap();
    repo.commit(Some("HEAD"), &author, &author, "base", &tree, &[])
        .unwrap();
    root
}

async fn rpc(ws: &mut Client, method: &str, params: Value) -> Value {
    let response = call(ws, method, params).await;
    assert!(response.get("result").is_some(), "{method} {response}");
    response["result"].clone()
}

async fn update(ws: &mut Client, method: &str) -> Value {
    loop {
        let msg = next(ws).await;
        if msg["method"] == method {
            return msg["params"].clone();
        }
    }
}

fn profile() -> Value {
    json!({"profile_id":"review","name":"Review","description":"fixture","primary_adapter":{"slot":"claude"},
        "fallback_chain":[{"adapter":{"slot":"codex"},"model":"alternate"}],"updated_at_ms":42})
}

fn wire_prompts(server: &Server) -> Vec<Value> {
    fs::read_to_string(server.dir.path().join("prompts.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

async fn wire_turn(ws: &mut Client, live: &mut Client, id: &ThreadId, text: &str) {
    use ThreadEventKind::*;
    let turn = rpc(ws, "thread.prompt", json!({"thread_id":id,"text":text})).await;
    let mut body = String::new();
    loop {
        let next = event(live).await;
        assert_eq!(json!(next.turn_id), turn);
        match next.event_kind {
            AssistantDelta => body.push_str(next.payload["text"].as_str().unwrap()),
            TurnCompleted => {
                assert_eq!(body, "done");
                assert_eq!(next.payload["final_text"], body);
                break;
            }
            TurnFailed | TurnCancelled => panic!("{next:?}"),
            _ => {}
        }
    }
}

async fn bot_home(server: &Server, ws: &mut Client, visible: &[&str]) -> (ThreadId, PathBuf) {
    let mut params = server.create_params();
    params["thread_kind"] = json!("bot_home");
    params["bot_id"] = json!("resident");
    let thread = rpc(ws, "thread.create", params).await;
    let id: ThreadId = serde_json::from_value(thread["thread_id"].clone()).unwrap();
    rpc(
        ws,
        "bot.upsert",
        json!({
            "bot_id":"resident","name":"Resident","host_node_id":server.node,
            "visible_nodes":visible,"default_profile":"profile","home_thread_id":id
        }),
    )
    .await;
    (
        id,
        PathBuf::from(thread["workspace_path"].as_str().unwrap()),
    )
}

#[tokio::test]
async fn bot_mind_retries_cold_cancelled_turn() {
    retry_cold_bot_turn("cancelled", ThreadEventKind::TurnCancelled).await;
}

#[tokio::test]
async fn bot_mind_retries_cold_error_turn() {
    retry_cold_bot_turn("error", ThreadEventKind::TurnFailed).await;
}

async fn retry_cold_bot_turn(reason: &str, terminal: ThreadEventKind) {
    use ThreadEventKind::{TurnCancelled, TurnCompleted, TurnFailed};
    let server = start(fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, _) = bot_home(&server, &mut ws, &[&server.node]).await;
    let mind = HitchHomePaths::new(server.dir.path())
        .mind_dir()
        .join("bots/resident");
    fs::create_dir_all(&mind).unwrap();
    fs::write(mind.join("SOUL.md"), "steady soul").unwrap();
    fs::write(mind.join("MEMORY.md"), "before failure").unwrap();
    let mut live = server.connect().await;
    assert!(subscribe(&mut live, &id, 0).await.is_empty());
    wire_turn(&mut ws, &mut live, &id, "prior wire check").await;
    server.state.reap_idle_sessions_at(
        Instant::now() + Duration::from_secs(600),
        Default::default(),
    );

    let text = format!("{reason} wire check");
    let turn = rpc(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":text}),
    )
    .await;
    loop {
        let next = event(&mut live).await;
        assert_eq!(json!(next.turn_id), turn);
        if matches!(next.event_kind, TurnCompleted | TurnCancelled | TurnFailed) {
            assert_eq!(next.event_kind, terminal);
            assert_eq!(next.payload["stop_reason"], reason);
            break;
        }
    }
    fs::write(mind.join("MEMORY.md"), "after failure").unwrap();
    wire_turn(&mut ws, &mut live, &id, "again wire check").await;
    let log = wire_prompts(&server);
    let first = log[1]["text"].as_str().unwrap();
    assert!(first.contains("before failure") && first.contains("prior wire check"));
    let retry = log[2]["text"].as_str().unwrap();
    assert!(retry.starts_with("<bot_mind"), "{retry}");
    assert!(retry.contains("steady soul") && retry.contains("after failure"));
    assert!(retry.contains("</bot_mind>\n<history>") && retry.contains("prior wire check"));
    assert!(!retry.contains(&text));
    assert!(retry.ends_with("</history>\nagain wire check"));
}

#[tokio::test]
async fn bot_mind_wire_prefix_freezes_until_rebind_or_rebuild_and_excludes_child() {
    use hitchd_orchestrator::{CallerScope, WorkerSpawnRequest};
    let dir = fixture(false);
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.default_model = Some("initial".into());
    config.agents.codex.default_effort = Some("high".into());
    config.save_atomic(&home).unwrap();
    let server = start(dir).await;
    let peer = start(fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = bot_home(&server, &mut ws, &[&server.node, &peer.node]).await;
    let mind = home.mind_dir().join("bots/resident");
    let topics = mind.join("memory");
    fs::create_dir_all(&topics).unwrap();
    fs::write(topics.join("zulu.md"), "private topic body").unwrap();
    fs::write(topics.join("alpha.md"), "").unwrap();
    fs::write(mind.join("SOUL.md"), "steady soul").unwrap();
    fs::write(mind.join("MEMORY.md"), "memory-v1 fixture-private-42").unwrap();
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join(".env"), "TOKEN=fixture-private-42\n").unwrap();
    let mut live = server.connect().await;
    assert!(subscribe(&mut live, &id, 0).await.is_empty());
    wire_turn(&mut ws, &mut live, &id, "first wire check").await;
    let log = wire_prompts(&server);
    let first = log[0]["text"].as_str().unwrap();
    assert!(first.starts_with("<bot_mind"), "{first}");
    assert!(first.ends_with("</bot_mind>\nfirst wire check"));
    assert!(first.contains("steady soul") && first.contains("memory-v1 [REDACTED]"));
    assert!(!first.contains("fixture-private-42") && !first.contains("private topic body"));
    assert!(first.find("alpha").unwrap() < first.find("zulu").unwrap());

    fs::write(mind.join("MEMORY.md"), "memory-v2").unwrap();
    wire_turn(&mut ws, &mut live, &id, "second wire check").await;
    let log = wire_prompts(&server);
    assert_eq!(log[0]["pid"], log[1]["pid"]);
    assert_eq!(log[1]["text"], "second wire check");
    let binding = format!(
        "profile=profile|host={}|adapter=codex|mode=ask|model=initial|effort=high",
        server.node
    );
    let bot_id = BotId("resident".into());
    let frozen = server
        .state
        .bots()
        .get_or_freeze_mind_session(&bot_id, &id.0, &binding)
        .unwrap();
    assert_eq!(frozen.memory_md, "memory-v1 fixture-private-42");

    rpc(
        &mut ws,
        "thread.set_model",
        json!({
            "thread_id":id,"adapter":{"slot":"codex"},"model":"next","effort":"low"
        }),
    )
    .await;
    assert_eq!(
        event(&mut live).await.event_kind,
        ThreadEventKind::ModelChanged
    );
    wire_turn(&mut ws, &mut live, &id, "third wire check").await;
    let log = wire_prompts(&server);
    let third = log[2]["text"].as_str().unwrap();
    assert_eq!(log[1]["pid"], log[2]["pid"]);
    assert!(third.starts_with("<bot_mind") && third.contains("memory-v2"));
    assert!(!third.contains("memory-v1"));
    server.state.reap_idle_sessions_at(
        Instant::now() + Duration::from_secs(600),
        Default::default(),
    );
    wire_turn(&mut ws, &mut live, &id, "fourth wire check").await;
    let log = wire_prompts(&server);
    let fourth = log[3]["text"].as_str().unwrap();
    assert_eq!(
        fourth.split_once("</bot_mind>").unwrap().0,
        third.split_once("</bot_mind>").unwrap().0
    );
    assert!(fourth.contains("</bot_mind>\n<history>"));
    assert!(fourth.ends_with("</history>\nfourth wire check"));
    assert_eq!(fourth.matches("<bot_mind").count(), 1);

    let scope = CallerScope {
        parent_thread_id: Some(id.clone()),
        bot_id: Some(bot_id),
        ..Default::default()
    };
    let service = server.state.orchestrator();
    let child = service
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                adapter: Some(AdapterKind::Codex),
                prompt: "child wire check".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    service
        .worker_wait(&scope, &[child.run_id], 5000)
        .await
        .unwrap();
    assert_eq!(wire_prompts(&server)[4]["text"], "child wire check");

    mesh::pair(&mut ws, &peer).await;
    server.state.reap_idle_sessions_at(
        Instant::now() + Duration::from_secs(600),
        Default::default(),
    );
    server
        .hub
        .storage
        .update_thread_target(&id, &NodeId(peer.node.clone()), &AdapterKind::Codex)
        .unwrap();
    for text in ["remote one wire check", "remote two wire check"] {
        wire_turn(&mut ws, &mut live, &id, text).await;
    }
    let remote = wire_prompts(&peer);
    assert_eq!(remote.len(), 2);
    for entry in remote {
        let text = entry["text"].as_str().unwrap();
        assert!(text.starts_with("<bot_mind") && text.contains("memory-v2"));
        assert!(text.contains("</bot_mind>\n<history>"));
        assert_eq!(text.matches("<bot_mind").count(), 1);
    }
}

#[tokio::test]
async fn remote_wire_history_redacts_before_transfer_and_streams_once() {
    let caller = start(fixture(false)).await;
    let peer = start(fixture(false)).await;
    let mut ws = caller.connect().await;
    mesh::pair(&mut ws, &peer).await;
    let thread = rpc(&mut ws, "thread.create", caller.create_params()).await;
    let id: ThreadId = serde_json::from_value(thread["thread_id"].clone()).unwrap();
    caller
        .hub
        .storage
        .update_thread_target(&id, &NodeId(peer.node.clone()), &AdapterKind::Codex)
        .unwrap();
    let mut live = caller.connect().await;
    assert!(subscribe(&mut live, &id, 0).await.is_empty());
    let root = Path::new(thread["workspace_path"].as_str().unwrap());
    fs::create_dir_all(root).unwrap();
    fs::write(root.join(".env"), "TOKEN=caller-private-42\n").unwrap();
    let first = format!(
        "remember caller-private-42 rotated-value {} wire check",
        "界".repeat(51000)
    );
    wire_turn(&mut ws, &mut live, &id, &first).await;
    fs::write(root.join(".env"), "TOKEN=rotated-value\n").unwrap();
    wire_turn(&mut ws, &mut live, &id, "follow up wire check").await;
    let log = wire_prompts(&peer);
    assert_eq!(log.len(), 2);
    let second = log[1]["text"].as_str().unwrap();
    assert!(second.starts_with("<history>\n"), "{second}");
    assert!(!log[0]["text"].as_str().unwrap().contains("<history>"));
    assert!(
        !log[0]["text"]
            .as_str()
            .unwrap()
            .contains("caller-private-42")
    );
    let data = second
        .strip_prefix("<history>\n")
        .unwrap()
        .strip_suffix("\n</history>\nfollow up wire check")
        .unwrap();
    let messages: Vec<Value> = serde_json::from_str(data).unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["role"], "user");
    let user = messages[0]["text"].as_str().unwrap();
    assert!(user.starts_with("remember [REDACTED] [REDACTED] "));
    assert_eq!(user.chars().count(), 8000);
    assert_eq!(messages[1], json!({"role":"assistant","text":"done"}));
    let events = caller.hub.storage.query_events_after(&id, 0, None).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| e.event_kind == ThreadEventKind::TurnCompleted)
            .count(),
        2
    );
    let body: String = events
        .iter()
        .filter(|e| e.event_kind == ThreadEventKind::AssistantDelta)
        .map(|e| e.payload["text"].as_str().unwrap())
        .collect();
    assert_eq!(body, "donedone");
    assert!(!json!(events).to_string().contains("<history>"));
}

#[tokio::test]
async fn profiles_survive_daemon_restart() {
    let dir = fixture(false);
    let server = start(dir.clone()).await;
    let mut ws = server.connect().await;
    let mut p = profile();
    let saved = rpc(&mut ws, "profile.upsert", p.clone()).await;
    assert_eq!(saved["name"], "Review");
    p["name"] = json!("Edited");
    let edited = rpc(&mut ws, "profile.upsert", p).await;
    assert_eq!(edited["name"], "Edited");
    drop(ws);
    let storage = Arc::downgrade(&server.hub.storage);
    drop(server);
    timeout(Duration::from_secs(5), async {
        while storage.strong_count() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let server = start(dir).await;
    let mut ws = server.connect().await;
    assert_eq!(
        rpc(&mut ws, "profile.list", json!({})).await,
        json!([edited])
    );
    assert_eq!(
        rpc(&mut ws, "profile.delete", json!({"profile_id":"review"})).await,
        json!({"deleted":true})
    );
    assert_eq!(rpc(&mut ws, "profile.list", json!({})).await, json!([]));
}

#[tokio::test]
async fn remote_cooldown_clear_and_probe() {
    let a = start(fixture(false)).await;
    let b = start(fixture(false)).await;
    let mut client = a.connect().await;
    mesh::pair(&mut client, &b).await;
    let mut ws = b.connect().await;
    let mut events = b.connect().await;
    let thread = rpc(&mut ws, "thread.create", b.create_params()).await;
    let prompt = json!({"thread_id":thread["thread_id"],"text":"throttle"});
    rpc(&mut ws, "thread.prompt", prompt.clone()).await;
    let quota = update(&mut events, "event.quota_updated").await;
    assert_eq!(quota["cooldowns"][0]["reset_at_ms"], 4102444800000_i64);
    let target = json!({"target_node_id":b.node});
    assert_eq!(
        rpc(&mut client, "quota.status_get", target.clone()).await,
        quota
    );
    let probes = rpc(&mut client, "node.agents_probe", target).await;
    assert_eq!(probes[0]["quota_state"]["state"], "cooldown");
    assert_eq!(
        call(&mut ws, "thread.prompt", prompt).await["error"]["code"],
        429
    );
    let mut forwarded = a.connect().await;
    let cleared = rpc(
        &mut client,
        "quota.cooldown_clear",
        json!({"target_node_id":b.node,"adapter":{"slot":"codex"}}),
    )
    .await;
    assert_eq!(cleared["cooldowns"], json!([]));
    assert_eq!(update(&mut forwarded, "event.quota_updated").await, cleared);
    assert_eq!(rpc(&mut ws, "quota.status_get", json!({})).await, cleared);
    let mut billing = b.connect().await;
    rpc(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":thread["thread_id"],"text":"meter"}),
    )
    .await;
    let summary = update(&mut billing, "event.quota_updated").await;
    assert_eq!(summary["budget"]["today_spent_usd"], 0.5);
    assert_eq!(summary["budget"]["entries"][0]["input_tokens"], 100);
    let another = rpc(&mut ws, "thread.create", b.create_params()).await;
    rpc(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":another["thread_id"],"text":"cost only"}),
    )
    .await;
    let summary = update(&mut billing, "event.quota_updated").await;
    assert_eq!(summary["budget"]["today_spent_usd"], 0.75);
}

#[tokio::test]
async fn mcp_process_replies_and_releases_during_wait() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    use tokio::io::{AsyncBufReadExt, BufReader};
    let dir = fixture(false);
    let mut child = ManagedChild::spawn(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .env("HITCH_HOME", dir.path())
            .args(["worker-mcp"]),
    )
    .unwrap();
    let mut input = child.take_stdin().unwrap();
    let mut lines = BufReader::new(child.take_stdout().unwrap()).lines();
    let frame = |name: &str, arguments: Value| {
        let msg = json!({"jsonrpc":"2.0","id":name,"method":"tools/call","params":{"name":name,"arguments":arguments}});
        format!("{msg}\n")
    };
    macro_rules! call {
        ($method:expr, $args:expr) => {{
            input
                .write_all(frame($method, $args).as_bytes())
                .await
                .unwrap();
            let line = timeout(Duration::from_secs(5), lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let response: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(response["id"], $method);
            assert_ne!(response["result"]["isError"], true, "{response}");
            response["result"]["structuredContent"].clone()
        }};
    }
    let asking = call!(
        "worker_spawn",
        json!({"prompt":"ask","adapter":{"slot":"codex"}})
    );
    let asking_id = &asking["run_id"];
    let question = call!(
        "worker_wait",
        json!({"run_ids":[asking_id],"timeout_ms":5000})
    );
    let question_id = &question["reports"][0]["pending_question"]["question_id"];
    assert!(question_id.is_string(), "{question}");
    let blocked = call!(
        "worker_spawn",
        json!({"prompt":"in progress","adapter":{"slot":"codex"}})
    );
    let id = &blocked["run_id"];
    assert!(id.is_string(), "{blocked}");
    let reply = frame(
        "worker_reply",
        json!({"run_id":asking_id,"question_id":question_id,"reply":"allow_once"}),
    );
    let wait = frame("worker_wait", json!({"run_ids":[id],"timeout_ms":5000}));
    let release = frame("worker_release", json!({"run_id":id}));
    input
        .write_all(format!("{wait}{reply}{release}").as_bytes())
        .await
        .unwrap();
    let mut replies = std::collections::BTreeMap::new();
    timeout(Duration::from_millis(500), async {
        for _ in 0..3 {
            let msg: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            replies.insert(
                msg["id"].as_str().unwrap().to_owned(),
                msg["result"]["structuredContent"].clone(),
            );
        }
    })
    .await
    .expect("worker_wait blocked release");
    assert_eq!(replies["worker_reply"]["replied"], true);
    assert_eq!(replies["worker_release"]["released"], true);
    assert_eq!(replies["worker_wait"]["reports"][0]["status"], "cancelled");
    let done = call!(
        "worker_wait",
        json!({"run_ids":[asking_id],"timeout_ms":5000})
    );
    assert_eq!(done["reports"][0]["status"], "completed", "{done}");
    drop(input);
    assert!(
        child
            .wait_with_output_timeout(Duration::from_secs(5))
            .await
            .unwrap()
            .status
            .success()
    );
}

async fn retry_worker(prompt: &str, git: bool, expected_cost: f64) -> WorkerTaskReport {
    use hitchd_orchestrator::{CallerScope, WorkerSpawnRequest};
    let dir = fixture(false);
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.claude = config.agents.codex.clone();
    config.save_atomic(&home).unwrap();
    let root = dir.path().join("worker");
    if git {
        git2::Repository::init(&root).unwrap();
    }
    let state = Arc::new(GatewayState::open(home).unwrap());
    let mut limited = profile();
    limited["default_model"] = json!("limited");
    limited["max_turn_budget_usd"] = json!(0.05);
    state
        .hub
        .storage
        .upsert_worker_profile(&serde_json::from_value(limited).unwrap())
        .unwrap();
    let scope = CallerScope::default();
    let service = state.orchestrator();
    let run = service
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                profile_id: Some(ProfileId("review".into())),
                prompt: prompt.into(),
                workspace_path: Some(root.display().to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let report = service
        .worker_wait(&scope, &[run.run_id], 5000)
        .await
        .unwrap()
        .pop()
        .unwrap();
    let day = humantime::format_rfc3339_seconds(std::time::SystemTime::now()).to_string();
    assert_eq!(
        state
            .hub
            .storage
            .get_daily_api_cost_usd(&day[..10])
            .unwrap(),
        expected_cost,
        "{report:?}"
    );
    assert_eq!(
        root.join("b.txt").exists(),
        prompt != "retry cap",
        "{report:?}"
    );
    report
}

#[tokio::test]
async fn worker_429_charges_fallback_against_remaining_budget() {
    let report = retry_worker("retry budget", false, 0.06).await;
    assert_eq!(report.status, WorkerRunStatus::Failed, "{report:?}");
    assert!(report.fallback_used);
    let error = report.error_summary.unwrap();
    assert!(
        error.contains("TurnBudgetReached") && error.contains("cap_micros=20000"),
        "{error}"
    );
}

#[tokio::test]
async fn worker_429_at_cap_stops_before_fallback() {
    let report = retry_worker("retry cap", false, 0.05).await;
    assert_eq!(report.status, WorkerRunStatus::Failed, "{report:?}");
    assert!(!report.fallback_used);
    assert!(report.error_summary.unwrap().contains("TurnBudgetReached"));
}

#[tokio::test]
async fn worker_429_git_net_changes() {
    let report = retry_worker("retry files", true, 0.0).await;
    assert_eq!(report.status, WorkerRunStatus::Completed, "{report:?}");
    assert_eq!(report.changed_files, ["a.txt", "b.txt"]);
    assert_eq!(report.diff_stats.as_deref(), Some("2 files, +2 -0"));
}

#[tokio::test]
async fn worker_429_plain_net_changes() {
    let report = retry_worker("retry files", false, 0.0).await;
    assert_eq!(report.status, WorkerRunStatus::Completed, "{report:?}");
    assert_eq!(report.changed_files, ["a.txt", "b.txt"]);
    assert_eq!(report.diff_stats.as_deref(), Some("2 written, 0 deleted"));
}

#[tokio::test]
async fn worker_429_excludes_reverted_files() {
    for git in [false, true] {
        let report = retry_worker("retry restore", git, 0.0).await;
        assert_eq!(report.status, WorkerRunStatus::Completed, "{report:?}");
        assert_eq!(report.changed_files, ["b.txt"]);
        let stats = if git {
            "1 files, +1 -0"
        } else {
            "1 written, 0 deleted"
        };
        assert_eq!(report.diff_stats.as_deref(), Some(stats));
    }
}

#[tokio::test]
async fn worker_report_and_budget() {
    use hitchd_orchestrator::{CallerScope, WorkerSpawnRequest};
    let dir = fixture(false);
    let state = Arc::new(GatewayState::open(HitchHomePaths::new(dir.path())).unwrap());
    let service = state.orchestrator();
    let mut limited = profile();
    limited["primary_adapter"] = json!({"slot":"codex"});
    limited["max_turn_budget_usd"] = json!(0.05);
    state
        .hub
        .storage
        .upsert_worker_profile(&serde_json::from_value(limited).unwrap())
        .unwrap();
    let scope = CallerScope::default();
    let root = dir.path().join("worker");
    git2::Repository::init(&root).unwrap();
    for file in ["sample.txt", "deleted.txt", "unrelated.txt"] {
        fs::write(root.join(file), "original\n").unwrap();
    }
    for prompt in ["budget", "report", "live budget"] {
        let run = service
            .worker_spawn(
                &scope,
                WorkerSpawnRequest {
                    profile_id: Some(ProfileId("review".into())),
                    prompt: prompt.into(),
                    workspace_path: Some(root.display().to_string()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let report = service
            .worker_wait(&scope, &[run.run_id], 5000)
            .await
            .unwrap()
            .pop()
            .unwrap();
        if prompt == "report" {
            assert_eq!(report.status, WorkerRunStatus::Completed, "{report:?}");
            assert_eq!(
                report.changed_files,
                ["added.txt", "deleted.txt", "sample.txt"]
            );
            assert!(
                report
                    .diff_stats
                    .as_ref()
                    .is_some_and(|stats| stats.contains("+2") && stats.contains("-2")),
                "{report:?}"
            );
        } else {
            assert_eq!(report.status, WorkerRunStatus::Failed, "{report:?}");
            let error = report.error_summary.unwrap();
            assert!(
                error.contains("TurnBudgetReached")
                    && error.contains("spent_micros=60000")
                    && error.contains("cap_micros=50000"),
                "{error}"
            );
            let day = humantime::format_rfc3339_seconds(std::time::SystemTime::now()).to_string();
            assert_eq!(
                state
                    .hub
                    .storage
                    .get_daily_api_cost_usd(&day[..10])
                    .unwrap(),
                if prompt == "budget" { 0.06 } else { 0.12 }
            );
        }
    }
}

#[tokio::test]
async fn pi_turn_budget_bills_all_settled_messages() {
    use hitchd_orchestrator::{CallerScope, WorkerSpawnRequest};
    let dir = fixture(true);
    let state = Arc::new(GatewayState::open(HitchHomePaths::new(dir.path())).unwrap());
    let service = state.orchestrator();
    let mut limited = profile();
    limited["primary_adapter"] = json!({"slot":"builtin_pi"});
    limited["max_turn_budget_usd"] = json!(1.0);
    state
        .hub
        .storage
        .upsert_worker_profile(&serde_json::from_value(limited).unwrap())
        .unwrap();
    let scope = CallerScope::default();
    let run = service
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                profile_id: Some(ProfileId("review".into())),
                prompt: "batch".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let report = service
        .worker_wait(&scope, &[run.run_id], 5000)
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(report.status, WorkerRunStatus::Failed, "{report:?}");
    assert!(
        report
            .error_summary
            .unwrap()
            .contains("spent_micros=3000000")
    );
    let day = humantime::format_rfc3339_seconds(std::time::SystemTime::now()).to_string();
    assert_eq!(
        state
            .hub
            .storage
            .get_daily_api_cost_usd(&day[..10])
            .unwrap(),
        3.0
    );
}

#[tokio::test]
async fn pi_cost_hits_daily_cap_before_second_spawn() {
    let server = start(fixture(true)).await;
    let mut ws = server.connect().await;
    let mut events = server.connect().await;
    let mut params = server.create_params();
    params["adapter"] = json!({"slot":"builtin_pi"});
    let one = rpc(&mut ws, "thread.create", params.clone()).await;
    rpc(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":one["thread_id"],"text":"bill"}),
    )
    .await;
    let quota = update(&mut events, "event.quota_updated").await;
    assert_eq!(quota["budget"]["budget_reached"], true);
    assert_eq!(quota["budget"]["entries"][0]["input_tokens"], 17);
    assert_eq!(
        rpc(&mut ws, "node.settings_get", json!({})).await["today_api_spent_usd"],
        1.5
    );
    let two = rpc(&mut ws, "thread.create", params).await;
    let denied = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":two["thread_id"],"text":"blocked"}),
    )
    .await;
    assert_eq!(denied["error"]["code"], 429);
    assert_eq!(update(&mut events, "event.quota_updated").await, quota);
    assert!(!Path::new(two["workspace_path"].as_str().unwrap()).exists());
}

#[tokio::test]
async fn arena_real_worktrees_diff_adopt_and_discard() {
    let dir = fixture(false);
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.claude = config.agents.codex.clone();
    config.save_atomic(&home).unwrap();
    let server = start(dir).await;
    let peer = start(fixture(false)).await;
    let mut ws = server.connect().await;
    mesh::pair(&mut ws, &peer).await;
    let root = repo(&server);
    let mut events = server.connect().await;
    let mut create = json!({"source_repo_path":root,"title":"test","prompt":"edit","candidates":[
        {"profile_id":"limited","node_id":server.node},
        {"adapter":{"slot":"codex"},"model":"right","node_id":peer.node}
    ]});
    let mut fallback = profile();
    fallback["profile_id"] = json!("limited");
    fallback["default_model"] = json!("limited");
    fallback["fallback_chain"] =
        json!([{"node_id":server.node,"adapter":{"slot":"codex"},"model":"left","effort":"high"}]);
    rpc(&mut ws, "profile.upsert", fallback).await;
    let created = rpc(&mut ws, "arena.create", create.clone()).await;
    let params = json!({"arena_id":created["arena_id"]});
    let arena = loop {
        let update = update(&mut events, "event.arena_updated").await;
        let rows = update["candidates"].as_array().unwrap();
        assert!(!rows.iter().any(|c| c["status"] == "failed"), "{update}");
        if rows.iter().all(|c| c["status"] == "completed") {
            break update;
        }
    };
    assert_eq!(rpc(&mut ws, "arena.get", params.clone()).await, arena);
    assert_eq!(rpc(&mut ws, "arena.list", json!({})).await, json!([arena]));
    let rows = arena["candidates"].as_array().unwrap();
    assert_ne!(rows[0]["worktree_path"], rows[1]["worktree_path"]);
    assert_eq!(rows[0]["node_id"], server.node);
    assert_eq!(rows[1]["node_id"], peer.node);
    assert_eq!(rows[0]["adapter"]["slot"], "codex");
    assert_eq!(rows[0]["model"], "left");
    assert_eq!(rows[0]["effort"], "high");
    let quota = rpc(&mut ws, "quota.status_get", json!({})).await;
    assert_eq!(quota["cooldowns"][0]["adapter"]["slot"], "claude");
    let source = git2::Repository::open(&root).unwrap();
    for (row, expected) in rows.iter().zip(["left", "right"]) {
        let other = if expected == "left" {
            &rows[1]
        } else {
            &rows[0]
        };
        let sibling = source
            .find_worktree(&format!(
                "hitch-{}",
                other["candidate_id"].as_str().unwrap()
            ))
            .unwrap();
        sibling.lock(Some("other candidate busy")).unwrap();
        let id = &row["thread_id"];
        let diff = rpc(
            &mut ws,
            "workspace.diff",
            json!({"thread_id":id,"turn_id":id,"target_node_id":row["node_id"]}),
        )
        .await;
        assert_eq!(diff[0]["new_path"], "sample.txt");
        assert!(diff[0]["hunks"].to_string().contains(expected), "{diff}");
        assert_eq!(
            rpc(&mut ws, "workspace.diff", json!({"thread_id":id})).await,
            diff
        );
        sibling.unlock().unwrap();
    }
    let mut thread_params = server.create_params();
    thread_params["workspace_path"] = json!(root.join("."));
    let owner = rpc(&mut ws, "thread.create", thread_params).await;
    let thread_id = &owner["thread_id"];
    let turn = rpc(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":thread_id,"text":"in progress"}),
    )
    .await;
    let denied = call(
        &mut ws,
        "arena.adopt",
        json!({"arena_id":arena["arena_id"],"candidate_id":rows[1]["candidate_id"]}),
    )
    .await;
    assert_eq!(denied["error"]["code"], 409, "{denied}");
    assert_eq!(
        fs::read_to_string(root.join("sample.txt")).unwrap(),
        "base\n"
    );
    assert_eq!(rpc(&mut ws, "arena.get", params.clone()).await, arena);
    rpc(
        &mut ws,
        "thread.cancel",
        json!({"thread_id":thread_id,"turn_id":turn}),
    )
    .await;
    let owner_id: ThreadId = serde_json::from_value(thread_id.clone()).unwrap();
    let mut stream = server.connect().await;
    let mut history = subscribe(&mut stream, &owner_id, 0).await;
    while !history
        .iter()
        .any(|event| event.event_kind == ThreadEventKind::TurnCancelled)
    {
        history.push(event(&mut stream).await);
    }
    let adopted = rpc(
        &mut ws,
        "arena.adopt",
        json!({"arena_id":arena["arena_id"],"candidate_id":rows[1]["candidate_id"]}),
    )
    .await;
    assert_eq!(adopted["cleaned_worktrees"].as_array().unwrap().len(), 2);
    assert_eq!(
        fs::read_to_string(root.join("sample.txt")).unwrap(),
        "right\n"
    );
    for row in rows {
        assert!(!Path::new(row["worktree_path"].as_str().unwrap()).exists());
    }
    create["prompt"] = json!("hang");
    create["candidates"][0] =
        json!({"adapter":{"slot":"codex"},"model":"left","node_id":server.node});
    create["candidates"][1]["node_id"] = json!(server.node);
    let next = rpc(&mut ws, "arena.create", create).await;
    let paths: Vec<_> = next["candidates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| PathBuf::from(c["worktree_path"].as_str().unwrap()))
        .collect();
    timeout(Duration::from_secs(5), async {
        while !paths.iter().all(|p| p.join("running").exists()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let pids: Vec<u32> = paths
        .iter()
        .map(|p| {
            fs::read_to_string(p.join("running"))
                .unwrap()
                .parse()
                .unwrap()
        })
        .collect();
    let discarded = rpc(
        &mut ws,
        "arena.discard",
        json!({"arena_id":next["arena_id"]}),
    )
    .await;
    assert_eq!(discarded["discarded"], true);
    assert!(paths.iter().all(|p| !p.exists()));
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    let probe = ManagedCommandSpec::new("node").args(["-e",r#"
        const assert = require('node:assert/strict');
        for (const pid of JSON.parse(process.argv[1])) assert.throws(() => process.kill(pid, 0), {code:'ESRCH'});
    "#]).arg(json!(pids).to_string());
    let result = spawn_and_capture(probe, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[tokio::test]
async fn handoff_retries_after_first_turn_quota() {
    check_handoff_retry(false).await;
}

#[tokio::test]
async fn remote_stream_429_isolates_attempts() {
    check_handoff_retry(true).await;
}

async fn check_handoff_retry(remote: bool) {
    let dir = fixture(false);
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.claude = config.agents.codex.clone();
    config.save_atomic(&home).unwrap();
    let target = start(dir).await;
    let caller = if remote {
        Some(start(fixture(false)).await)
    } else {
        None
    };
    let server = caller.as_ref().unwrap_or(&target);
    let mut ws = server.connect().await;
    if remote {
        mesh::pair_agents(
            &mut ws,
            &target,
            json!([{"slot":"codex"},{"slot":"claude"}]),
        )
        .await;
    }
    let mut events = server.connect().await;
    let mut params = server.create_params();
    params["workspace_path"] = json!(repo(&server));
    let thread = rpc(&mut ws, "thread.create", params).await;
    let mut limited = profile();
    limited["default_model"] = json!("limited");
    rpc(&mut ws, "profile.upsert", limited).await;
    let mut request = json!({"thread_id":thread["thread_id"],"target_profile_id":"review","extra_instruction":"continue"});
    if remote {
        request["target_node_id"] = json!(target.node);
        request["extra_instruction"] = json!("remote retry");
    }
    let handoff = rpc(&mut ws, "thread.handoff", request).await;
    let id = serde_json::from_value(handoff["to_thread_id"].clone()).unwrap();
    let quota = update(&mut events, "event.quota_updated").await;
    assert_eq!(quota["cooldowns"][0]["adapter"]["slot"], "claude");
    let mut history = subscribe(&mut ws, &id, 0).await;
    while !history.iter().any(|e| {
        matches!(
            e.event_kind,
            ThreadEventKind::TurnCompleted | ThreadEventKind::TurnFailed
        )
    }) {
        history.push(event(&mut ws).await);
    }
    let last = history.last().unwrap();
    assert_eq!(
        last.event_kind,
        ThreadEventKind::TurnCompleted,
        "{history:?}"
    );
    assert!(
        last.payload["final_text"]
            .as_str()
            .unwrap()
            .starts_with("alternate resumed")
    );
    let changed = history
        .iter()
        .find(|e| e.event_kind == ThreadEventKind::ModelChanged)
        .unwrap();
    assert_eq!(changed.payload["model"], "alternate");
    assert_eq!(changed.payload["origin_node_id"], target.node);
    if remote {
        assert!(
            history
                .iter()
                .any(|e| e.event_kind == ThreadEventKind::AssistantDelta
                    && e.payload["text"] == "partial!")
        );
        let after: String = history
            .iter()
            .filter(|e| e.seq > changed.seq && e.event_kind == ThreadEventKind::AssistantDelta)
            .map(|e| e.payload["text"].as_str().unwrap())
            .collect();
        assert_eq!(after, last.payload["final_text"]);
        assert!(
            history
                .iter()
                .any(|e| e.event_kind == ThreadEventKind::ThoughtDelta
                    && e.payload["text"].as_str().unwrap().contains("429"))
        );
    }
    assert_eq!(
        server.hub.storage.get_thread(&id).unwrap().unwrap().adapter,
        AdapterKind::Codex
    );
    assert_eq!(
        history
            .iter()
            .filter(|e| e.event_kind == ThreadEventKind::UserMessage)
            .count(),
        1
    );
}

#[tokio::test]
async fn terminal_subscriber_can_immediately_prompt_and_handoff() {
    use ThreadEventKind::{TurnCancelled, TurnCompleted, TurnFailed, TurnStarted};

    let server = start(fixture(false)).await;
    let mut ws = server.connect().await;
    rpc(&mut ws, "profile.upsert", profile()).await;
    for (text, terminal) in [
        ("done", TurnCompleted),
        ("cancelled", TurnCancelled),
        ("error", TurnFailed),
    ] {
        let source = rpc(&mut ws, "thread.create", server.create_params()).await;
        let id: ThreadId = serde_json::from_value(source["thread_id"].clone()).unwrap();
        let mut stream = server.connect().await;
        assert!(subscribe(&mut stream, &id, 0).await.is_empty());
        let prompt = json!({"thread_id":id,"text":text});
        let handoff =
            json!({"thread_id":id,"target_node_id":server.node,"target_profile_id":"review"});
        let mut seq = 0;
        for _ in 0..20 {
            let turn = rpc(&mut ws, "thread.prompt", prompt.clone()).await;
            let start = event(&mut stream).await;
            assert_eq!(start.event_kind, TurnStarted);
            assert_eq!(start.seq, seq + 1);
            assert_eq!(json!(start.turn_id), turn);
            seq = start.seq;
            loop {
                let next = event(&mut stream).await;
                assert_eq!(next.seq, seq + 1);
                assert_eq!(next.turn_id, start.turn_id);
                seq = next.seq;
                if matches!(
                    next.event_kind,
                    TurnStarted | TurnCompleted | TurnCancelled | TurnFailed
                ) {
                    assert_eq!(next.event_kind, terminal);
                    break;
                }
            }
        }
        let result = rpc(&mut ws, "thread.handoff", handoff).await;
        let dest = serde_json::from_value(result["to_thread_id"].clone()).unwrap();
        let thread = server.hub.storage.get_thread(&dest).unwrap().unwrap();
        assert_eq!(json!(thread.workspace_path), source["workspace_path"]);
        let mut resumed = server.connect().await;
        let mut history = subscribe(&mut resumed, &dest, 0).await;
        while !history
            .iter()
            .any(|e| matches!(e.event_kind, TurnCompleted | TurnCancelled | TurnFailed))
        {
            history.push(event(&mut resumed).await);
        }
        assert_eq!(history.last().unwrap().event_kind, TurnCompleted);
    }
}

#[tokio::test]
async fn handoff_replays_one_redacted_context_and_continues_here_and_on_peer() {
    let server = start(fixture(false)).await;
    let mut ws = server.connect().await;
    let root = repo(&server);
    let mut params = server.create_params();
    params["workspace_path"] = json!(root);
    let thread = rpc(&mut ws, "thread.create", params).await;
    fs::write(root.join("sample.txt"), "local change\n").unwrap();
    fs::write(root.join(".env"), "TOKEN=fixture-secret-key-42\n").unwrap();
    fs::write(root.join(".git/info/exclude"), ".env\n").unwrap();
    rpc(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":thread["thread_id"],"text":"in progress"}),
    )
    .await;
    rpc(&mut ws, "profile.upsert", profile()).await;
    let peer = start(fixture(false)).await;
    mesh::pair(&mut ws, &peer).await;
    for target in [&server.node, &peer.node] {
        let result=rpc(&mut ws,"thread.handoff",json!({"thread_id":thread["thread_id"],"target_node_id":target,"target_profile_id":"review","extra_instruction":"continue fixture-secret-key-42"})).await;
        assert_eq!(result["to_node_id"], *target);
        assert_eq!(result["to_adapter"]["slot"], "codex");
        assert_eq!(result["handoff_context"]["goal_summary"], "in progress");
        assert_eq!(
            server
                .hub
                .storage
                .get_thread(&ThreadId(thread["thread_id"].as_str().unwrap().into()))
                .unwrap()
                .unwrap()
                .status,
            ThreadStatus::Cancelled
        );
        assert!(
            result["handoff_context"]["diff_excerpt"]
                .as_str()
                .unwrap()
                .contains("local change"),
            "{result}"
        );
        assert!(!result.to_string().contains("fixture-secret-key-42"));
        let id: ThreadId = serde_json::from_value(result["to_thread_id"].clone()).unwrap();
        let dest = server.hub.storage.get_thread(&id).unwrap().unwrap();
        assert_eq!(
            dest.workspace_path.as_ref().unwrap(),
            thread["workspace_path"].as_str().unwrap()
        );
        let mut stream = server.connect().await;
        let mut history = subscribe(&mut stream, &id, 0).await;
        while !history.iter().any(|e| {
            matches!(
                e.event_kind,
                ThreadEventKind::TurnCompleted | ThreadEventKind::TurnFailed
            )
        }) {
            history.push(event(&mut stream).await);
        }
        let last = history.last().unwrap();
        assert_eq!(
            last.event_kind,
            ThreadEventKind::TurnCompleted,
            "{history:?}"
        );
        assert!(
            last.payload["final_text"]
                .as_str()
                .unwrap()
                .starts_with("alternate resumed <handoff_context>")
        );
        assert_eq!(
            history
                .iter()
                .filter(|e| e.event_kind == ThreadEventKind::UserMessage)
                .count(),
            1
        );
        assert!(history.iter().all(|e| e.turn_id == last.turn_id));
        assert!(!json!(history).to_string().contains("fixture-secret-key-42"));
        assert_eq!(
            subscribe(&mut server.connect().await, &id, 0).await,
            history
        );
    }
}
