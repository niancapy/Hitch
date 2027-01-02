use super::*;
use hitchd_acp::{
    config::NodeLocalConfig,
    process_cage::{ManagedChild, ManagedCommandSpec},
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::TcpListener,
};

const HITCHD: &str = env!("CARGO_BIN_EXE_hitchd");

#[tokio::test]
async fn proxy_rejects_non_loopback_and_arbitrary_token_names() {
    for (url, key) in [
        ("http://192.0.2.1:1234", "HITCH_TOOL_BROKER_TOKEN"),
        ("http://127.0.0.1:1234@invalid", "HITCH_TOOL_BROKER_TOKEN"),
        ("http://127.0.0.1:1234", "OTHER"),
    ] {
        let mut child = ManagedChild::spawn(
            ManagedCommandSpec::new(HITCHD)
                .args(["tool-proxy", "--url", url, "--token-env", key])
                .env(key, "fixture"),
        )
        .unwrap();
        drop(child.take_stdin());
        assert!(
            !timeout(Duration::from_secs(5), child.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
    }
}

// Observe session/new in memory. Neither the fixture nor the proxy writes the token to disk.
const ACP: &str = r#"
import readline from 'node:readline';
import net from 'node:net';
let turn;
for await (const line of readline.createInterface({input:process.stdin})) {
    const {id,method,params} = JSON.parse(line);
    let result = {};
    if (method === 'initialize') result = {protocolVersion:1,agentCapabilities:{mcpCapabilities:{}}};
    if (method === 'session/new') {
        const channel = net.connect(Number(process.argv[2]), '127.0.0.1');
        turn = new Promise(resolve => channel.once('close', resolve));
        await new Promise(resolve => channel.end(JSON.stringify(params.mcpServers), resolve));
        result = {sessionId:'home'};
    }
    if (method === 'session/prompt') {
        await turn;
        result = {stopReason:'end_turn'};
    }
    if (id !== undefined) console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
"#;

#[tokio::test]
async fn daemon_holds_lock_and_serves_scoped_tools_through_real_proxy() {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let sink = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let script = dir.path().join("acp.mjs");
    std::fs::write(&script, ACP).unwrap();
    let mut cfg = NodeLocalConfig::load_or_default(&home).unwrap();
    cfg.agents.codex.enabled = true;
    cfg.agents.codex.binary_path = Some("node".into());
    cfg.agents.codex.extra_env.insert("CODEX_HOME".into(), dir.path().display().to_string());
    cfg.agents.codex.args = vec![
        script.display().to_string(),
        sink.local_addr().unwrap().port().to_string(),
    ];
    cfg.save_atomic(&home).unwrap();
    let gateway = Server::bind(
        dir,
        GatewayState::open(home.clone())
            .unwrap()
            .with_bots_enabled_for_test(),
    )
    .await;
    gateway.state.warm_capabilities();
    let mut ws = gateway.connect().await;
    assert!(GatewayState::open(home.clone()).is_err());
    // The daemon's discovery session runs before a bot owns any tool capability.
    let (mut warmup, _) = timeout(Duration::from_secs(5), sink.accept()).await.unwrap().unwrap();
    let mut warmup_bytes = Vec::new();
    warmup.read_to_end(&mut warmup_bytes).await.unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&warmup_bytes).unwrap(), json!([]));
    drop(warmup);
    let thread = call(
        &mut ws,
        "thread.create",
        json!({"target_node_id":cfg.node_id,"adapter":{"slot":"codex"},
        "thread_kind":"bot_home","permission_mode":"ask","bot_id":"owner"}),
    )
    .await;
    let id = thread["result"]["thread_id"].as_str().unwrap();
    for bot in ["owner", "other"] {
        let r = call(
            &mut ws,
            "bot.upsert",
            json!({
                "bot_id": bot, "name": bot, "host_node_id": cfg.node_id,
                "visible_nodes": [cfg.node_id], "default_profile": "p",
                "home_thread_id": (bot=="owner").then_some(id)
            }),
        )
        .await;
        assert!(r["result"].is_object(), "{r}");
    }
    let r = call(
        &mut ws,
        "bot.mind_put",
        json!({"bot_id":"other","soul_md":"private to other"}),
    )
    .await;
    assert!(r["result"].is_object(), "{r}");
    let home_thread = ThreadId(id.into());
    subscribe(&mut ws, &home_thread, 0).await;
    let r = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"hello"}),
    )
    .await;
    assert!(r.get("result").is_some(), "{r}");
    let (mut socket, _) = timeout(Duration::from_secs(5), sink.accept())
        .await
        .unwrap()
        .unwrap();
    let mut bytes = Vec::new();
    socket.read_to_end(&mut bytes).await.unwrap();
    let servers: Vec<Value> = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(servers.len(), 1);
    let server = &servers[0];
    let args: Vec<String> = serde_json::from_value(server["args"].clone()).unwrap();
    assert_eq!(args[0], "tool-proxy");
    assert_eq!(args[1], "--url");
    assert_eq!(args[3..], ["--token-env", "HITCH_TOOL_BROKER_TOKEN"]);
    let addr = args[2]
        .strip_prefix("http://127.0.0.1:")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let mut bad = TcpStream::connect(("127.0.0.1", addr)).await.unwrap();
    bad.write_all(b"GET /internal/bot-tools HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer wrong\r\nConnection: close\r\n\r\n").await.unwrap();
    let mut status = String::new();
    bad.read_to_string(&mut status).await.unwrap();
    assert!(status.starts_with("HTTP/1.1 401"));
    assert_eq!(server["command"], json!(std::env::current_exe().unwrap()));
    let (mut proxy, mut mcp) = Mcp::connect(server);
    let init = mcp
        .request("initialize", json!({"protocolVersion":"2025-06-18"}))
        .await;
    assert_eq!(init["protocolVersion"], "2025-06-18");
    mcp.stdin
        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
        .await
        .unwrap();
    let first = mcp.request("tools/list", json!({})).await;
    let names: Vec<_> = first["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "mind_read",
            "mind_write",
            "msg_send",
            "worker_dispatch",
            "needs_you",
            "capability_load",
            "hitch_action"
        ]
    );

    let list = json!({"pack":"bot_factory","action":"bots_summary","payload":{}});
    mcp.reject("hitch_action", list, "capability_load_required")
        .await;
    mcp.reject(
        "capability_load",
        json!({"pack":"board"}),
        "invalid_arguments",
    )
    .await;

    mcp.tool(
        "mind_write",
        json!({"op":"update_soul","content":"local soul"}),
    )
    .await;
    assert_eq!(
        mcp.tool("mind_read", json!({"target":"soul"})).await["content"],
        "local soul"
    );
    mcp.reject(
        "mind_read",
        json!({"target":"soul","bot_id":"other"}),
        "invalid_arguments",
    )
    .await;
    mcp.reject(
        "mind_write",
        json!({"op":"update_soul","content":"forged","bot_id":"other"}),
        "invalid_arguments",
    )
    .await;
    mcp.tool(
        "mind_write",
        json!({"op":"write_topic","topic":"plan","content":"ship"}),
    )
    .await;
    assert_eq!(
        mcp.tool("mind_read", json!({"target":"topic","topic":"plan"}))
            .await["content"],
        "ship"
    );
    mcp.reject(
        "mind_read",
        json!({"target":"topic","topic":"absent"}),
        "topic_not_found",
    )
    .await;
    let short = mcp
        .tool(
            "mind_read",
            json!({"target":"topic","topic":"plan","max_bytes":2}),
        )
        .await;
    assert_eq!(short, json!({"content":"sh","truncated":true}));
    mcp.tool("mind_write", json!({"op":"remember","fact":"a fact"}))
        .await;
    let found = mcp
        .tool(
            "mind_read",
            json!({"target":"memory_search","query":"fact"}),
        )
        .await;
    assert!(found["content"].as_str().unwrap().contains("a fact"));
    mcp.reject(
        "mind_write",
        json!({"op":"remember","fact":"sk-fixture123456"}),
        "secret_detected",
    )
    .await;
    mcp.reject(
        "worker_dispatch",
        json!({"op":"catalog","depth":0}),
        "invalid_arguments",
    )
    .await;
    assert!(mcp.tool("worker_dispatch", json!({"op":"catalog"})).await["entries"].is_array());
    mcp.tool("capability_load", json!({"pack":"bot_factory"}))
        .await;
    let bots = mcp
        .tool(
            "hitch_action",
            json!({"pack":"bot_factory","action":"bots_summary","payload":{}}),
        )
        .await;
    assert!(
        bots["bots"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["bot_id"] == "owner")
    );
    let hosts = mcp
        .tool(
            "hitch_action",
            json!({"pack":"bot_factory","action":"hosts_summary","payload":{}}),
        )
        .await;
    assert!(hosts["hosts"].is_array());
    let pending = mcp
        .tool("needs_you", json!({"kind":"decision","title":"choose"}))
        .await;
    assert_eq!(pending["status"], "pending_owner_decision");
    assert!(pending["proposal_id"].is_string());
    for (pack, action, reason) in [("takeover", "inspect_candidate", "invalid_arguments")] {
        mcp.tool("capability_load", json!({"pack":pack})).await;
        mcp.reject(
            "hitch_action",
            json!({"pack":pack,"action":action,"payload":{}}),
            reason,
        )
        .await;
    }
    let room = group_chat::rpc(&mut ws, "group.create", json!({"name":"Private"})).await;
    let key = json!({"group_id":room["group_id"]});
    let action =
        |name: &str, payload: Value| json!({"pack":"group_admin","action":name,"payload":payload});
    mcp.tool("capability_load", json!({"pack":"group_admin"}))
        .await;
    assert_eq!(
        mcp.tool("hitch_action", action("group_list", json!({})))
            .await["groups"],
        json!([])
    );
    for name in ["group_history", "group_members"] {
        let denied = mcp
            .request(
                "tools/call",
                json!({"name":"hitch_action","arguments":action(name,key.clone())}),
            )
            .await;
        assert_eq!(denied["structuredContent"]["code"], 403, "{denied}");
        assert_eq!(denied["isError"], true);
    }
    let member = json!({"group_id":room["group_id"],"member_kind":"bot","member_id":"owner"});
    group_chat::rpc(&mut ws, "group.add_member", member.clone()).await;
    group_chat::rpc(&mut ws,"group.post_message",json!({"group_id":room["group_id"],"message_kind":"status","body_md":"ok sk-fixture123456"})).await;
    assert_eq!(
        mcp.tool("hitch_action", action("group_members", key.clone()))
            .await["members"][0]["member_id"],
        "owner"
    );
    let history = mcp
        .tool("hitch_action", action("group_history", key.clone()))
        .await;
    assert_eq!(history["messages"][0]["body_md"], "ok [REDACTED]");
    group_chat::rpc(&mut ws, "group.remove_member", member).await;
    mcp.reject("hitch_action", action("group_history", key), "scope_denied")
        .await;
    let sent = mcp
        .tool(
            "msg_send",
            json!({"targets":[{"channel":"user_dm"}],"text":"ready sk-fixture123456"}),
        )
        .await;
    assert_eq!(sent["delivered"], "user_dm");
    let events = subscribe(&mut ws, &home_thread, 0).await;
    assert!(
        events
            .iter()
            .any(|event| event.event_kind == ThreadEventKind::AssistantDelta
                && event.payload["text"] == "ready [REDACTED]")
    );
    assert_eq!(mcp.request("tools/list", json!({})).await, first);

    let changed = call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": "owner", "name": "owner", "host_node_id": cfg.node_id,
            "visible_nodes": [], "default_profile": "p", "home_thread_id":id
        }),
    )
    .await;
    assert!(changed.get("result").is_some(), "{changed}");
    mcp.reject("mind_read", json!({"target":"soul"}), "scope_denied")
        .await;
    drop(mcp);
    drop(socket);
    assert!(
        timeout(Duration::from_secs(5), proxy.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
    assert_eq!(
        std::fs::read_to_string(home.mind_dir().join("bots/other/SOUL.md")).unwrap(),
        "private to other"
    );
    timeout(Duration::from_secs(5), async {
        while !subscribe(&mut ws, &home_thread, 0)
            .await
            .iter()
            .any(|e| e.event_kind == ThreadEventKind::TurnCompleted)
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let r = call(&mut ws, "bot.sleep", json!({"bot_id":"owner"})).await;
    assert!(r.get("result").is_some(), "{r}");
    timeout(Duration::from_secs(6), async {
        while TcpStream::connect(("127.0.0.1", addr)).await.is_ok() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

pub(super) struct Mcp {
    stdin: tokio::process::ChildStdin,
    stdout: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
}

impl Mcp {
    pub(super) fn connect(server: &Value) -> (ManagedChild, Self) {
        let args: Vec<String> = serde_json::from_value(server["args"].clone()).unwrap();
        let token = &server["env"][0];
        Self::spawn(ManagedCommandSpec::new(HITCHD).args(args).env(
            token["name"].as_str().unwrap(),
            token["value"].as_str().unwrap(),
        ))
    }

    fn spawn(spec: ManagedCommandSpec) -> (ManagedChild, Self) {
        let mut proxy = ManagedChild::spawn(spec).unwrap();
        let client = Self {
            stdin: proxy.take_stdin().unwrap(),
            stdout: BufReader::new(proxy.take_stdout().unwrap()).lines(),
        };
        (proxy, client)
    }

    pub(super) async fn request(&mut self, method: &str, params: Value) -> Value {
        self.request_with_timeout(method, params, Duration::from_secs(5)).await
    }

    pub(super) async fn request_with_timeout(
        &mut self,
        method: &str,
        params: Value,
        limit: Duration,
    ) -> Value {
        let req = json!({"jsonrpc":"2.0","id":"test","method":method,"params":params});
        self.stdin
            .write_all(format!("{req}\n").as_bytes())
            .await
            .unwrap();
        let line = timeout(limit, self.stdout.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(!line.contains("private to other"));
        let reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["id"], "test");
        assert!(reply.get("error").is_none(), "{reply}");
        reply["result"].clone()
    }

    pub(super) async fn tool(&mut self, name: &str, arguments: Value) -> Value {
        let result = self
            .request("tools/call", json!({"name":name,"arguments":arguments}))
            .await;
        assert_eq!(result["isError"], false, "{name}: {result}");
        result["structuredContent"].clone()
    }

    pub(super) async fn reject(&mut self, name: &str, arguments: Value, reason: &str) {
        let result = self
            .request("tools/call", json!({"name":name,"arguments":arguments}))
            .await;
        assert_eq!(result["isError"], true, "{name}: {result}");
        assert_eq!(result["structuredContent"]["error"], reason);
    }
}
