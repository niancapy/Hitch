use super::*;
use hitchd_acp::scheduling::NO_TOOL_RESULT_RECORDED;
use hitchd_bin::gateway::acp_pool::*;
use std::{fs, path::PathBuf};

pub(super) async fn fixture(window: &str, commands: &str) -> Server {
    fixture_with_defaults(window, commands, false).await
}

async fn fixture_with_defaults(window: &str, commands: &str, defaults: bool) -> Server {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    let script = dir.path().join("agent.cjs");
    fs::write(
        &script,
        r#"
const fs = require("node:fs");
const path = require("node:path");
const {setTimeout: delay} = require("node:timers/promises");
const log = path.join(__dirname, path.basename(process.cwd()) + ".jsonl");
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
const sessionId = String(process.pid);
const update = update => send({method:"session/update", params:{sessionId, update}});
const start = toolCallId => update({sessionUpdate:"tool_call", toolCallId, name:"read"});
const finish = (toolCallId, rawOutput) => update({
    sessionUpdate:"tool_call_update", toolCallId, status:"completed", rawOutput
});
const usage = input => update({sessionUpdate:"usage_update", input, cost:{amount:0}});
let advertised = false;
require("node:readline").createInterface({input:process.stdin}).on("line", async line => {
    const {method, id, params} = JSON.parse(line);
    if (method === "session/new") params.mcpServers = params.mcpServers.map(({name}) => name);
    if (["initialize","session/new","session/set_model"].includes(method))
        fs.appendFileSync(log + ".rpc", JSON.stringify({sessionId,method,params}) + "\n");
    if (method === "session/set_model" && params.modelId === "invalid")
        return send({id,error:{code:-32000,message:"model rejected"}});
    if (method === "initialize") return send({id,result:{protocolVersion:1}});
    if (method === "session/new") {
        const models = fs.existsSync(path.join(__dirname, "passive-model")) ? {currentModelId:"observed"} : undefined;
        return send({id,result:{sessionId,models}});
    }
    if (method === "session/set_model" && params.modelId === "initial" &&
        params.effort === "high" && !advertised) {
        advertised = true;
        update({sessionUpdate:"available_commands_update",availableCommands:[{name:"compact"}]});
    }
    if (method === "session/cancel") return fs.writeFileSync("cancelled", sessionId);
    if (method !== "session/prompt") return send({id,result:{}});
    const wire = params.prompt[0].text;
    const text = wire.replace(/^<hitch_skills>.*<\/hitch_skills>\n/, "");
    fs.appendFileSync(log, JSON.stringify({sessionId,text,wire}) + "\n");
    if (text === "burst") {
        const chunk = text => update({sessionUpdate:"agent_message_chunk",content:{text}});
        chunk("first!");
        while (!fs.existsSync("continue")) await delay(5);
        fs.writeFileSync(".env", "KEY=late-private-value\n");
        for (let i = 0; i < 128; i++) chunk("界");
        chunk("late-private-");
        chunk("value!");
        while (!fs.existsSync("finish")) await delay(5);
        chunk("y".repeat(2048));
        chunk("tail!");
        start("boundary");
        finish("boundary","ok");
        return send({id,result:{stopReason:"end_turn"}});
    }
    if (text.endsWith("hang")) return start("hang");
    if (text === "tools") {
        start("reused");
        finish("reused","old");
        start("reused");
        start("wire_dup_1");
        finish("wire","result_1");
        start("wire_dup_2");
        return send({id,error:{code:-32000,message:"interrupted"}});
    }
    if (text === "large") {
        start("large");
        finish("large","x".repeat(50000));
    }
    update({sessionUpdate:"agent_message_chunk",content:{text:"reply"}});
    if (text === "monitor") return usage(30);
    if (text === "echo" || text === "progress" || text === "slow tool") {
        if (text === "echo") {
            update({sessionUpdate:"usage_update",used:123,cost:{amount:0},
                _meta:{"_claude/origin":{kind:"task-notification"}}});
        } else if (text === "progress") {
            update({sessionUpdate:"usage_update",input:30});
        } else {
            update({sessionUpdate:"usage_update",cost:{amount:0}});
            start("slow");
            update({sessionUpdate:"usage_update",used:123,cost:{amount:0}});
        }
        await delay(200);
        if (text === "slow tool") finish("slow","done");
        update({sessionUpdate:"agent_message_chunk",content:{text:" complete"}});
    }
    if (text === "used") update({sessionUpdate:"usage_update",used:185000,size:200000});
    if (text === "used and cost") {
        update({sessionUpdate:"usage_update",used:185000,size:200000,cost:{amount:0.01}});
    }
    if (text === "commands") {
        update({sessionUpdate:"available_commands_update",availableCommands:[{name:"/compress"},{name:"compact"}]});
        usage(185000);
        update({sessionUpdate:"usage_update",cost:{amount:0}});
    }
    if (text === "full" || text === "reset") usage(900);
    if (text === "reset") update({sessionUpdate:"usage_update",used:0,input:900,cost:{amount:0}});
    if (text.endsWith("after switch")) {
        const previous = Number(fs.readFileSync("previous","utf8"));
        try { process.kill(previous,0); throw new Error("old engine still running"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    if (text.endsWith("after cancel")) {
        const previous = Number(fs.readFileSync("cancelled","utf8"));
        for (let retry = 0; ; retry++) {
            try {
                process.kill(previous,0);
            } catch (error) {
                if (error.code === "ESRCH") break;
                throw error;
            }
            if (retry === 50) throw new Error("cancelled agent still alive");
            await delay(20);
        }
    }
    send({id,result:{stopReason:"end_turn"}});
});
"#,
    )
    .unwrap();
    let slot = &mut config.agents.codex;
    slot.enabled = true;
    slot.binary_path = Some("node".into());
    slot.args = vec![script.to_str().unwrap().into()];
    slot.default_model = defaults.then(|| "initial".into());
    slot.default_effort = defaults.then(|| "high".into());
    slot.extra_env
        .insert("CLAUDE_CODE_AUTO_COMPACT_WINDOW".into(), window.into());
    slot.extra_env
        .insert("HITCH_ACP_ADVERTISED_COMMANDS".into(), commands.into());
    config.agents.claude = slot.clone();
    config.agents.claude.default_model = Some("claude-default".into());
    config.agents.claude.default_effort = Some("medium".into());
    config.agents.omp.enabled = false;
    config.save_atomic(&home).unwrap();
    let mut state = GatewayState::open(home)
        .unwrap()
        .with_bots_enabled_for_test();
    state.reply_end_grace = Duration::from_millis(40);
    Server::bind(dir, state).await
}

async fn create(server: &Server, ws: &mut Client, bot: bool) -> ThreadId {
    let mut params = server.create_params();
    if bot {
        params["thread_kind"] = json!("bot_home");
        params["bot_id"] = json!("bot");
    }
    let response = call(ws, "thread.create", params).await;
    let id: ThreadId = serde_json::from_value(response["result"]["thread_id"].clone()).unwrap();
    if bot {
        let bot = call(ws,"bot.upsert",json!({
            "bot_id":"bot","name":"Bot","host_node_id":server.node,"visible_nodes":[server.node],
            "default_profile":"profile","home_thread_id":id
        })).await;
        assert!(bot.get("result").is_some(), "{bot}");
    }
    id
}

fn root(server: &Server, id: &ThreadId) -> PathBuf {
    server
        .hub
        .storage
        .get_thread(id)
        .unwrap()
        .unwrap()
        .workspace_path
        .unwrap()
        .into()
}

fn prompts(server: &Server, id: &ThreadId) -> Vec<Value> {
    fs::read_to_string(server.dir.path().join(format!("{}.jsonl", id.0)))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

async fn start(ws: &mut Client, id: &ThreadId, text: &str) -> TurnId {
    let result = call(ws, "thread.prompt", json!({"thread_id":id,"text":text})).await;
    assert!(result["result"].is_string(), "{result}");
    serde_json::from_value(result["result"].clone()).unwrap()
}

async fn wait_for(
    server: &Server,
    id: &ThreadId,
    turn: &TurnId,
    kind: ThreadEventKind,
) -> Vec<ThreadEvent> {
    timeout(Duration::from_secs(7), async {
        loop {
            let events: Vec<_> = server
                .hub
                .storage
                .query_events_after(id, 0, None)
                .unwrap()
                .into_iter()
                .filter(|e| e.turn_id == *turn)
                .collect();
            if events.last().is_some_and(|e| e.event_kind == kind) {
                return events;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("missing {kind:?} for {turn:?}"))
}

async fn complete(server: &Server, ws: &mut Client, id: &ThreadId, text: &str) -> TurnId {
    let turn = start(ws, id, text).await;
    wait_for(server, id, &turn, ThreadEventKind::TurnCompleted).await;
    turn
}

#[tokio::test]
async fn wave1_first_safe_prefix_then_timed_batch_and_tool_boundary() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    let turn = start(&mut ws, &id, "burst").await;
    let events = wait_for(&server, &id, &turn, ThreadEventKind::AssistantDelta).await;
    assert_eq!(events.last().unwrap().payload["text"], "first!");
    fs::write(root(&server, &id).join("continue"), "").unwrap();
    timeout(Duration::from_secs(5), async {
        loop {
            let events = server.hub.storage.query_events_after(&id, 0, None).unwrap();
            if events.iter().any(|e| {
                e.payload["text"]
                    .as_str()
                    .is_some_and(|s| s.ends_with("[REDACTED]!"))
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    fs::write(root(&server, &id).join("finish"), "").unwrap();
    let events = wait_for(&server, &id, &turn, ThreadEventKind::TurnCompleted).await;
    let parts: Vec<_> = events
        .iter()
        .filter(|e| e.event_kind == ThreadEventKind::AssistantDelta)
        .map(|e| e.payload["text"].as_str().unwrap())
        .collect();
    assert!(parts.len() <= 8, "{} commits", parts.len());
    assert_eq!(
        parts[parts.len() - 2..],
        ["y".repeat(2048), "tail!".to_owned()]
    );
    let expected = format!(
        "first!{}[REDACTED]!{}tail!",
        "界".repeat(128),
        "y".repeat(2048)
    );
    assert_eq!(parts.concat(), expected);
    assert_eq!(events.last().unwrap().payload["final_text"], expected);
    let tool = events
        .iter()
        .position(|e| e.event_kind == ThreadEventKind::ToolCall)
        .unwrap();
    assert_eq!(events[tool - 1].payload["text"], "tail!");
}

fn handshake_log(server: &Server, id: &ThreadId) -> Vec<Value> {
    fs::read_to_string(server.dir.path().join(format!("{}.jsonl.rpc", id.0)))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

async fn select(
    ws: &mut Client,
    id: &ThreadId,
    slot: &str,
    model: &str,
    effort: Option<&str>,
) -> Value {
    call(
        ws,
        "thread.set_model",
        json!({
            "thread_id":id, "adapter":{"slot":slot}, "model":model, "effort":effort
        }),
    )
    .await
}

#[tokio::test]
async fn seamless_switch_retires_old_engine_and_replays_only_on_prompt() {
    let server = fixture("14k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    complete(&server, &mut ws, &id, &"旧".repeat(1800)).await;
    let before = server.hub.storage.get_thread(&id).unwrap().unwrap();
    let disabled = select(&mut ws, &id, "omp", "", None).await;
    assert_eq!(disabled["error"]["code"], 403, "{disabled}");
    assert_eq!(server.hub.storage.get_thread(&id).unwrap().unwrap(), before);
    complete(&server, &mut ws, &id, "large").await;
    let old = prompts(&server, &id);
    assert_eq!(old[0]["sessionId"], old[1]["sessionId"]);
    assert!(
        old[0]["wire"]
            .as_str()
            .unwrap()
            .starts_with("<hitch_skills>Direct:")
    );
    assert_eq!(old[1]["wire"], "large");
    fs::write(
        root(&server, &id).join("previous"),
        old[0]["sessionId"].as_str().unwrap(),
    )
    .unwrap();
    let reply = select(&mut ws, &id, "claude", "", None).await;
    let thread: ThreadSummary = serde_json::from_value(reply["result"].clone()).unwrap();
    assert_eq!(thread.thread_id, id);
    assert_eq!(thread.origin_node_id, before.origin_node_id);
    assert_eq!(thread.adapter, AdapterKind::Claude);
    assert_eq!(server.hub.storage.get_thread(&id).unwrap().unwrap(), thread);
    assert_eq!(server.state.registry.active_session_count(), 0);
    assert_eq!(handshake_log(&server, &id).len(), 2);
    let changes = server
        .hub
        .storage
        .query_events_after(&id, thread.last_seq - 1, None)
        .unwrap();
    assert_eq!(changes[0].event_kind, ThreadEventKind::ModelChanged);
    assert_eq!(
        changes[0].payload,
        json!({"thread_id":id,"adapter":{"slot":"claude"},"model":"claude-default","effort":"medium"})
    );
    complete(&server, &mut ws, &id, "after switch").await;
    let log = prompts(&server, &id);
    assert_ne!(log[2]["sessionId"], old[0]["sessionId"]);
    assert_eq!(
        log[2]["wire"]
            .as_str()
            .unwrap()
            .matches("skill_read(name)")
            .count(),
        1
    );
    let wire = log[2]["text"].as_str().unwrap();
    assert!(!wire.contains("旧"));
    assert!(
        wire.contains("large")
            && wire.contains("...[truncated]")
            && wire.ends_with("\nafter switch")
    );
    let calls = handshake_log(&server, &id);
    assert_eq!(calls[4]["params"]["modelId"], "claude-default");
    assert_eq!(calls[4]["params"]["effort"], "medium");
    let back = select(&mut ws, &id, "codex", "", None).await;
    assert_eq!(back["result"]["adapter"]["slot"], "codex");
    let latest = "完整🦀".repeat(4000);
    complete(&server, &mut ws, &id, &latest).await;
    assert_eq!(prompts(&server, &id)[3]["text"], latest);
    assert_eq!(handshake_log(&server, &id).len(), 7);
}

#[tokio::test]
async fn seamless_busy_does_not_interrupt_turn() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    let turn = start(&mut ws, &id, "burst").await;
    wait_for(&server, &id, &turn, ThreadEventKind::AssistantDelta).await;
    let reply = select(&mut ws, &id, "claude", "other", None).await;
    assert_eq!(reply["error"]["code"], 409, "{reply}");
    assert_eq!(reply["error"]["message"], "Thread busy");
    fs::write(root(&server, &id).join("continue"), "").unwrap();
    fs::write(root(&server, &id).join("finish"), "").unwrap();
    wait_for(&server, &id, &turn, ThreadEventKind::TurnCompleted).await;
    assert_eq!(
        server.hub.storage.get_thread(&id).unwrap().unwrap().adapter,
        AdapterKind::Codex
    );
}

#[tokio::test]
async fn permission_rebuild_uses_new_slot_default_over_passive_session_model() {
    let server = fixture("1k", "").await;
    fs::write(server.dir.path().join("passive-model"), "").unwrap();
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    complete(&server, &mut ws, &id, "first").await;
    let patch = call(
        &mut ws,
        "node.settings_patch",
        json!({"target_node_id":server.node,"expected_revision":1,
            "patch":{"agent_configs":[{"adapter":{"slot":"codex"},"default_model":"new-default"}]}}),
    )
    .await;
    assert_eq!(patch["result"]["config_revision"], 2, "{patch}");
    let reply = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"auto","permission_mode":"auto"}),
    )
    .await;
    let turn: TurnId = serde_json::from_value(reply["result"].clone()).unwrap();
    wait_for(&server, &id, &turn, ThreadEventKind::TurnCompleted).await;
    let calls = handshake_log(&server, &id);
    assert_ne!(calls[1]["sessionId"], calls[3]["sessionId"]);
    assert_eq!(calls[4]["method"], "session/set_model");
    assert_eq!(calls[4]["params"]["modelId"], "new-default");
}

#[tokio::test]
async fn seamless_pin_survives_restart_and_permission_rebuild() {
    let server = fixture_with_defaults("1k", "", true).await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    let reply = select(&mut ws, &id, "codex", "saved", Some("medium")).await;
    assert_eq!(reply["result"]["last_seq"], 1);
    drop(ws);
    let dir = server.shutdown().await;
    let home = HitchHomePaths::new(dir.path());
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    complete(&server, &mut ws, &id, "after restart").await;
    let reply = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"auto","permission_mode":"auto"}),
    )
    .await;
    let turn: TurnId = serde_json::from_value(reply["result"].clone()).unwrap();
    wait_for(&server, &id, &turn, ThreadEventKind::TurnCompleted).await;
    let calls = handshake_log(&server, &id);
    for index in [5, 8] {
        assert_ne!(calls[index]["sessionId"], calls[index - 3]["sessionId"]);
        assert_eq!(calls[index]["params"]["modelId"], "saved");
        assert_eq!(calls[index]["params"]["effort"], "medium");
    }
}

#[tokio::test]
async fn seamless_effort_only_and_cold_pin_override_slot_defaults() {
    let server = fixture_with_defaults("1k", "", true).await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    complete(&server, &mut ws, &id, "first").await;
    let reap = || {
        server
            .state
            .reap_idle_sessions_at(Instant::now() + ACP_IDLE_TTL, Default::default())
    };
    for (model, effort) in [("chosen", "medium"), ("", "low")] {
        let reply = select(&mut ws, &id, "codex", model, Some(effort)).await;
        assert!(reply["result"].is_object(), "{reply}");
        let calls = handshake_log(&server, &id);
        let last = calls.last().unwrap();
        assert_eq!(last["sessionId"], calls[0]["sessionId"]);
        assert_eq!(last["params"]["modelId"], "chosen");
        assert_eq!(last["params"]["effort"], effort);
    }
    assert_eq!(reap(), 1);
    complete(&server, &mut ws, &id, "second").await;
    let calls = handshake_log(&server, &id);
    assert_ne!(calls[7]["sessionId"], calls[0]["sessionId"]);
    assert_eq!(calls[7]["params"]["modelId"], "chosen");
    assert_eq!(calls[7]["params"]["effort"], "low");
    assert_eq!(reap(), 1);
    let reset = select(&mut ws, &id, "codex", "chosen", None).await;
    assert!(reset["result"].is_object(), "{reset}");
    assert_eq!(server.state.registry.active_session_count(), 0);
    complete(&server, &mut ws, &id, "third").await;
    let calls = handshake_log(&server, &id);
    assert_eq!(calls[10]["params"]["modelId"], "chosen");
    assert_eq!(calls[10]["params"].get("effort"), None);
}

#[tokio::test]
async fn wave1_cold_model_uses_one_final_request_and_reports_errors() {
    let server = fixture_with_defaults("1k", "", true).await;
    let mut ws = server.connect().await;
    for model in ["selected", "invalid"] {
        let id = create(&server, &mut ws, false).await;
        let response = call(
            &mut ws,
            "thread.set_model",
            json!({
                "thread_id":id, "adapter":{"slot":"codex"}, "model":model, "effort":"low"
            }),
        )
        .await;
        assert_eq!(
            response.get("error").is_some(),
            model == "invalid",
            "{response}"
        );
        let calls = handshake_log(&server, &id);
        assert_eq!(calls.len(), 3, "{calls:?}");
        assert_eq!(calls[2]["params"]["modelId"], model);
        assert_eq!(calls[2]["params"]["effort"], "low");
        assert_eq!(
            server
                .hub
                .storage
                .get_thread(&id)
                .unwrap()
                .unwrap()
                .last_seq,
            u64::from(model == "selected")
        );
    }
}

#[tokio::test]
async fn wave1_cold_explicit_model_omits_slot_effort() {
    let server = fixture_with_defaults("1k", "", true).await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    let response = call(
        &mut ws,
        "thread.set_model",
        json!({
            "thread_id":id, "adapter":{"slot":"codex"}, "model":"target-model", "effort":null
        }),
    )
    .await;
    assert!(response.get("result").is_some(), "{response}");
    let calls = handshake_log(&server, &id);
    assert_eq!(calls.len(), 3, "{calls:?}");
    assert_eq!(calls[2]["method"], "session/set_model");
    assert_eq!(calls[2]["params"]["modelId"], "target-model");
    assert_eq!(calls[2]["params"].get("effort"), None);
    let events = server.hub.storage.query_events_after(&id, 0, None).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event_kind, ThreadEventKind::ModelChanged);
    assert_eq!(events[0].payload["model"], "target-model");
    assert_eq!(events[0].payload.get("effort"), Some(&Value::Null));

    // A queued model override inherits the live session's spawned effort.
    let queued = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({"thread_id":id, "text":"next", "frozen_config":{"model":"next-model"}}),
    )
    .await;
    assert!(queued.get("result").is_some(), "{queued}");
    let turn = server
        .state
        .dispatch_next_queued_message(&id)
        .await
        .unwrap()
        .unwrap();
    wait_for(&server, &id, &turn, ThreadEventKind::TurnCompleted).await;
    let calls = handshake_log(&server, &id);
    assert_eq!(calls[3]["sessionId"], calls[2]["sessionId"]);
    assert_eq!(calls[3]["method"], "session/set_model");
    assert_eq!(calls[3]["params"]["modelId"], "next-model");
    assert_eq!(calls[3]["params"].get("effort"), None);
}

#[tokio::test]
async fn wave1_hot_turn_prewarms_only_initialize_and_reuses_pid() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    complete(&server, &mut ws, &id, "cold").await;
    complete(&server, &mut ws, &id, "hot").await;
    timeout(Duration::from_secs(4), async {
        while handshake_log(&server, &id).len() < 3 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("missing standby initialize");
    let calls = handshake_log(&server, &id);
    assert_eq!(calls[2]["method"], "initialize");
    assert_ne!(calls[2]["sessionId"], calls[0]["sessionId"]);
    assert_eq!(
        server.state.reap_idle_sessions_at(
            Instant::now(),
            AcpIdlePoolPolicy {
                ttl: Duration::ZERO,
                ..Default::default()
            }
        ),
        1
    );
    complete(&server, &mut ws, &id, "reopened").await;
    let calls = handshake_log(&server, &id);
    assert_eq!(calls.len(), 4);
    assert_eq!(calls[3]["method"], "session/new");
    assert_eq!(calls[3]["sessionId"], calls[2]["sessionId"]);
    assert_eq!(calls[3]["params"]["mcpServers"], json!(["hitch"]));
}

#[tokio::test]
async fn wave1_standby_caps_processes_and_reaps_by_age_and_revision() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let mut ids = Vec::new();
    for _ in 0..3 {
        let id = create(&server, &mut ws, false).await;
        complete(&server, &mut ws, &id, "cold").await;
        complete(&server, &mut ws, &id, "hot").await;
        ids.push(id);
    }
    timeout(Duration::from_secs(5), async {
        while ids[..2]
            .iter()
            .any(|id| handshake_log(&server, id).len() < 3)
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(server.state.registry.active_session_count(), 5);
    assert_eq!(handshake_log(&server, &ids[2]).len(), 2);
    server.state.reap_idle_sessions_at(
        Instant::now() + Duration::from_secs(121),
        Default::default(),
    );
    assert_eq!(server.state.registry.active_session_count(), 3);
    complete(&server, &mut ws, &ids[2], "refill").await;
    timeout(Duration::from_secs(5), async {
        while handshake_log(&server, &ids[2]).len() < 3 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let settings = call(
        &mut ws,
        "node.settings_get",
        json!({"target_node_id":server.node}),
    )
    .await;
    let mut slot = settings["result"]["agent_configs"][0].clone();
    slot["enabled"] = json!(false);
    let result = call(
        &mut ws,
        "node.settings_patch",
        json!({
            "target_node_id":server.node, "expected_revision":settings["result"]["config_revision"],
            "patch":{"agent_configs":[slot]}
        }),
    )
    .await;
    assert!(result.get("result").is_some(), "{result}");
    server
        .state
        .reap_idle_sessions_at(Instant::now(), Default::default());
    assert_eq!(server.state.registry.active_session_count(), 3);
}

#[tokio::test]
async fn pool_protects_recent_and_active_then_reaps_lru_and_ttl_with_mind() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let first = create(&server, &mut ws, true).await;
    complete(&server, &mut ws, &first, "oldest").await;
    let bot = BotId("bot".into());
    assert!(server.state.bots().has_frozen_session(&bot));
    for _ in 0..4 {
        let id = create(&server, &mut ws, false).await;
        complete(&server, &mut ws, &id, "recent").await;
    }
    let busy = create(&server, &mut ws, false).await;
    complete(&server, &mut ws, &busy, "before cancel").await;
    let turn = start(&mut ws, &busy, "hang").await;
    wait_for(&server, &busy, &turn, ThreadEventKind::ToolCall).await;
    let now = Instant::now();
    let reap = |age| {
        server
            .state
            .reap_idle_sessions_at(now + Duration::from_secs(age), Default::default())
    };
    assert_eq!(reap(15), 0);
    assert_eq!(reap(120), 1);
    assert!(!server.state.bots().has_frozen_session(&bot));
    assert_eq!(server.state.registry.active_session_count(), 5);
    assert_eq!(reap(600), 4);
    assert_eq!(server.state.registry.active_session_count(), 1);
    let cancel = call(
        &mut ws,
        "thread.cancel",
        json!({"thread_id":busy,"turn_id":turn}),
    )
    .await;
    assert_eq!(cancel.get("result"), Some(&Value::Null));
    let events = wait_for(&server, &busy, &turn, ThreadEventKind::TurnCancelled).await;
    assert_eq!(
        events[events.len() - 2].payload["output"],
        NO_TOOL_RESULT_RECORDED
    );
    // SQLite commits before endpoint release. Gateway replay observes both under the writer lock.
    let terminal = events.last().unwrap();
    let replay = subscribe(&mut server.connect().await, &busy, terminal.seq - 1).await;
    assert_eq!(replay.as_slice(), std::slice::from_ref(terminal));
    assert_eq!(server.state.registry.active_session_count(), 0);
    complete(&server, &mut ws, &busy, "after cancel").await;
    let log = prompts(&server, &busy);
    let resumed = log[2]["text"].as_str().unwrap();
    assert!(resumed.contains("before cancel") && resumed.ends_with("after cancel"));
    assert!(!resumed.contains("hang"));
}

#[tokio::test]
async fn fresh_replay_clips_tools_omits_whole_old_turns_and_protects_current_user() {
    let server = fixture("14k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    let old = "旧".repeat(1800);
    complete(&server, &mut ws, &id, &old).await;
    complete(&server, &mut ws, &id, "large").await;
    let reap = || {
        server
            .state
            .reap_idle_sessions_at(Instant::now() + ACP_IDLE_TTL, Default::default())
    };
    assert_eq!(reap(), 1);
    complete(&server, &mut ws, &id, "next").await;
    let log = prompts(&server, &id);
    let wire = log[2]["text"].as_str().unwrap();
    assert!(!wire.contains("旧"));
    assert!(wire.contains("large") && wire.contains("...[truncated]"));
    assert!(wire.ends_with("\nnext"));
    assert_eq!(reap(), 1);
    let latest = format!("  {}\n", "完整🦀".repeat(4000));
    let turn = complete(&server, &mut ws, &id, &latest).await;
    assert_eq!(prompts(&server, &id)[3]["text"], latest);
    let events = server.hub.storage.query_events_after(&id, 0, None).unwrap();
    assert!(events.iter().any(|e| e.turn_id == turn
        && e.event_kind == ThreadEventKind::UserMessage
        && e.payload["text"] == latest));
}

#[tokio::test]
async fn compact_precedes_user_and_zero_usage_clears_pressure() {
    let server = fixture("1k", "/compress,/compact").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    for text in ["full", "reset", "next"] {
        complete(&server, &mut ws, &id, text).await;
    }
    let log = prompts(&server, &id);
    assert_eq!(
        log.iter()
            .map(|p| p["text"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["full", "/compact", "reset", "next"]
    );
    assert!(
        log.iter()
            .all(|entry| entry["sessionId"] == log[0]["sessionId"])
    );
}

#[tokio::test]
async fn standard_used_without_billing_triggers_compaction() {
    assert_compacts("used", "/compact").await;
}

#[tokio::test]
async fn cost_snapshot_preserves_standard_used() {
    assert_compacts("used and cost", "/compact").await;
}

#[tokio::test]
async fn handshake_commands_compact_at_ninety_percent_without_replay() {
    let server = fixture_with_defaults("1k", "", true).await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    complete(&server, &mut ws, &id, "full").await;
    complete(&server, &mut ws, &id, "next").await;
    let log = prompts(&server, &id);
    assert_eq!(log[1]["text"], "/compact");
    assert_eq!(log[2]["text"], "next");
    assert_eq!(log[0]["sessionId"], log[1]["sessionId"]);
    assert_eq!(log[0]["sessionId"], log[2]["sessionId"]);
}

#[tokio::test]
async fn advertised_commands_prefer_compact_over_replay() {
    assert_compacts("commands", "").await;
}

async fn assert_compacts(text: &str, commands: &str) {
    let server = fixture("200k", commands).await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    complete(&server, &mut ws, &id, text).await;
    complete(&server, &mut ws, &id, "next").await;
    let log = prompts(&server, &id);
    assert_eq!(log[1]["text"], "/compact");
    assert_eq!(log[2]["text"], "next");
    assert_eq!(log[0]["sessionId"], log[2]["sessionId"]);
}

#[tokio::test]
async fn missing_command_and_rollback_rebuild_once_without_reverted_text() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    m5::init_git_repo(&root(&server, &id));
    complete(&server, &mut ws, &id, "full").await;
    let turn = complete(&server, &mut ws, &id, "undo me").await;
    let result = call(
        &mut ws,
        "thread.rollback",
        json!({"thread_id":id,"turn_id":turn}),
    )
    .await;
    assert!(result.get("result").is_some(), "{result}");
    complete(&server, &mut ws, &id, "new").await;
    complete(&server, &mut ws, &id, "reuse").await;
    let log = prompts(&server, &id);
    assert_eq!(log.len(), 4);
    assert_ne!(log[0]["sessionId"], log[1]["sessionId"]);
    assert_ne!(log[1]["sessionId"], log[2]["sessionId"]);
    assert_eq!(log[2]["sessionId"], log[3]["sessionId"]);
    assert!(log[1]["text"].as_str().unwrap().contains("full"));
    assert!(log[2]["text"].as_str().unwrap().contains("full"));
    assert!(!log[2]["text"].as_str().unwrap().contains("undo me"));
    assert_eq!(log[3]["text"], "reuse");
}

#[tokio::test]
async fn end_at_reply_finishes_background_monitor_and_drops_engine() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, true).await;
    let turn = start(&mut ws, &id, "monitor").await;
    let events = wait_for(&server, &id, &turn, ThreadEventKind::TurnCompleted).await;
    assert_eq!(events.last().unwrap().payload["final_text"], "reply");
    let quota = call(
        &mut ws,
        "quota.status_get",
        json!({"target_node_id":server.node}),
    )
    .await;
    assert_eq!(
        quota["result"]["budget"]["entries"][0]["input_tokens"], 30,
        "{quota}"
    );
    assert_eq!(server.state.registry.active_session_count(), 0);
    assert!(!server.state.bots().has_frozen_session(&BotId("bot".into())));
}

#[tokio::test]
async fn background_echo_and_costless_progress_do_not_end_reply() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, true).await;
    for text in ["echo", "progress"] {
        let turn = start(&mut ws, &id, text).await;
        let events = wait_for(&server, &id, &turn, ThreadEventKind::TurnCompleted).await;
        assert_eq!(
            events.last().unwrap().payload["final_text"],
            "reply complete",
            "{text}"
        );
    }
}

#[tokio::test]
async fn worker_tool_revokes_reply_grace_and_blocks_rearming_until_done() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let mut params = server.create_params();
    params["thread_kind"] = json!("worker_run");
    let response = call(&mut ws, "thread.create", params).await;
    let id = serde_json::from_value(response["result"]["thread_id"].clone()).unwrap();
    // Only the internal scheduler may start a WorkerRun turn.
    server
        .hub
        .storage
        .enqueue_thread_message(
            &QueuedMessageId::new("slow").unwrap(),
            &id,
            "slow tool",
            &QueuedMessageConfig::default(),
            &[],
            1,
        )
        .unwrap();
    let turn = server
        .state
        .dispatch_next_queued_message(&id)
        .await
        .unwrap()
        .unwrap();
    let events = wait_for(&server, &id, &turn, ThreadEventKind::TurnCompleted).await;
    let results: Vec<_> = events
        .iter()
        .filter(|e| e.event_kind == ThreadEventKind::ToolResult)
        .map(|e| &e.payload)
        .collect();
    assert_eq!(
        results,
        [&json!({"call_id":"slow","output":"done","is_error":false})]
    );
    assert_eq!(
        events.last().unwrap().payload["final_text"],
        "reply complete"
    );
}

#[tokio::test]
async fn dangling_calls_settle_before_failure_without_reusing_old_output() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    let turn = start(&mut ws, &id, "tools").await;
    let events = wait_for(&server, &id, &turn, ThreadEventKind::TurnFailed).await;
    let results: Vec<_> = events
        .iter()
        .filter(|e| e.event_kind == ThreadEventKind::ToolResult)
        .map(|e| &e.payload)
        .collect();
    assert_eq!(
        results,
        [
            &json!({"call_id":"reused","output":"old","is_error":false}),
            &json!({"call_id":"wire_dup_1","output":"result_1","is_error":false}),
            &json!({"call_id":"reused","output":NO_TOOL_RESULT_RECORDED,"is_error":true}),
            &json!({"call_id":"wire_dup_2","output":NO_TOOL_RESULT_RECORDED,"is_error":true}),
        ]
    );
}

#[tokio::test]
async fn thread_delete_excludes_new_work_and_reaps_a_hung_agent() {
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, false).await;
    let turn = start(&mut ws, &id, "hang").await;
    wait_for(&server, &id, &turn, ThreadEventKind::ToolCall).await;
    let dir = root(&server, &id);
    fs::write(dir.join("user.txt"), "keep").unwrap();
    let queued = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({"thread_id":id,"text":"queued"}),
    )
    .await;
    assert_eq!(queued["result"]["item"]["text"], "queued", "{queued}");
    let delete = json!({"thread_id":id,"force":true});
    let mut control = server.connect().await;
    send(&mut control, "thread.delete", delete.clone()).await;
    timeout(Duration::from_secs(3), async {
        while !dir.join("cancelled").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(server.hub.storage.get_thread(&id).unwrap().is_some());
    // Insert after deletion's own cancellation to isolate side effects of rejected writers.
    let pending = server
        .hub
        .storage
        .schedule_turn_continuation(&id, &TurnId("interrupted".into()), 1)
        .unwrap();
    let mut observer = server.connect().await;
    for method in [
        "thread.prompt",
        "thread.steer",
        "thread.cancel",
        "thread.rollback",
        "workspace.submit_review_batch",
        "thread.queue_enqueue",
        "thread.handoff",
        "thread.delete",
    ] {
        let params = if method == "thread.delete" {
            delete.clone()
        } else if matches!(method, "thread.rollback" | "thread.cancel") {
            json!({"thread_id":id,"turn_id":turn})
        } else if method == "workspace.submit_review_batch" {
            json!({"thread_id":id,"turn_id":turn,"git_tree_oid":"HEAD","annotations":[]})
        } else if method == "thread.handoff" {
            json!({"thread_id":id,"target_adapter":{"slot":"codex"}})
        } else {
            json!({"thread_id":id,"text":"late"})
        };
        let denied = call(&mut ws, method, params).await;
        assert_eq!(denied["error"]["code"], 409, "{method} {denied}");
        assert_eq!(
            server.hub.storage.list_pending_continuations().unwrap(),
            std::slice::from_ref(&pending),
            "{method}"
        );
    }
    loop {
        let msg = next(&mut observer).await;
        assert_ne!(msg["method"], "event.turn_continuation_updated", "{msg}");
        if msg["method"] == "event.thread_deleted" && msg["params"]["thread_id"] == json!(id) {
            break;
        }
    }
    loop {
        let reply = next(&mut control).await;
        if reply["id"] == "req" {
            assert_eq!(
                reply["result"],
                json!({"thread_id":id,"deleted":true}),
                "{reply}"
            );
            break;
        }
    }
    assert_eq!(fs::read_to_string(dir.join("user.txt")).unwrap(), "keep");
    assert_eq!(server.state.registry.active_session_count(), 0);
    assert!(
        server
            .hub
            .storage
            .query_events_after(&id, 0, None)
            .unwrap()
            .is_empty()
    );
    assert!(
        server
            .hub
            .storage
            .list_thread_queue(&id)
            .unwrap()
            .is_empty()
    );
    let probe = ManagedCommandSpec::new("node").cwd(&dir).args([
        "-e",
        r#"const pid = Number(require('node:fs').readFileSync('cancelled'));
        require('node:assert/strict').throws(() => process.kill(pid,0),{code:'ESRCH'});"#,
    ]);
    let status = spawn_and_capture(probe, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stderr)
    );
}

#[tokio::test]
async fn thread_delete_rejects_bot_home_even_when_forced() {
    let server = fixture("1k", "").await;
    let mut ws = server.connect().await;
    let id = create(&server, &mut ws, true).await;
    let reply = call(
        &mut ws,
        "thread.delete",
        json!({"thread_id":id,"force":true}),
    )
    .await;
    assert_eq!(reply["error"]["code"], 403, "{reply}");
    assert_eq!(
        server
            .hub
            .storage
            .get_thread(&id)
            .unwrap()
            .unwrap()
            .thread_kind,
        ThreadKind::BotHome
    );
}
