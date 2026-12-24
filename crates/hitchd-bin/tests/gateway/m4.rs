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
            send({type:"agent_end", messages:[{role:"assistant", provider:"lab", usage:{input:17, output:4, cost:{total:1.5}},content:[{type:"text",text:"paid"}]}]});
        }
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
        if (text === "throttle" || model === "limited") {
            send({jsonrpc:"2.0",id,error:{code:429,message:"quota exhausted",data:{reset_at_ms:4102444800000}}});
            return;
        }
        if (text === "edit") {
            if (process.argv.includes("worker-mcp") || process.env.HITCH_BOARD_MCP || !fs.existsSync("sample.txt")) process.exit(2);
            fs.writeFileSync("sample.txt", model + "\n");
        }
        if (text === "hang") {
            fs.writeFileSync("running", String(process.pid));
            return;
        }
        if (text === "in progress") {
            pending = id;
            return;
        }
        const reply = text.startsWith("<handoff_context>") ? model + " resumed " + text : "done";
        send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:reply}}}});
        result = {stopReason:"end_turn"};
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
    fs::write(&program, "@echo off\r\nnode \"%~dp0engine.cjs\" %*\r\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(
            &program,
            "#!/bin/sh\nexec node \"$(dirname \"$0\")/engine.cjs\" \"$@\"\n",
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
        json!([{"node_id":server.node,"adapter":{"slot":"codex"},"model":"left"}]);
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
    let quota = rpc(&mut ws, "quota.status_get", json!({})).await;
    assert_eq!(quota["cooldowns"][0]["adapter"]["slot"], "claude");
    for (row, expected) in rows.iter().zip(["left", "right"]) {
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
