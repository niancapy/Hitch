//! Only the model is scripted. Each prompt drives the real scoped MCP proxy.
use super::*;
use group_chat::{rpc, until};
use tokio::sync::oneshot;
use tool_broker::Mcp;

struct Turn {
    prompt: String,
    server: Value,
    finish: oneshot::Sender<()>,
}

impl Turn {
    fn tools(&self) -> (hitchd_acp::process_cage::ManagedChild, Mcp) {
        Mcp::connect(&self.server)
    }
}

struct Model(mpsc::UnboundedSender<Turn>, Value);

#[async_trait]
impl EndpointSpawner for Model {
    async fn spawn(
        &self,
        _: &NodeAgentRegistry,
        config: AcpSessionConfig,
        _: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        Ok(Box::new(Self(
            self.0.clone(),
            config.mcp_servers[0].clone(),
        )))
    }
}

#[async_trait]
impl AcpEndpoint for Model {
    fn adapter(&self) -> &AdapterKind {
        &AdapterKind::Codex
    }
    fn session_id(&self) -> &str {
        "ecosystem"
    }
    async fn prompt(
        &mut self,
        text: &str,
        _: Option<mpsc::UnboundedSender<AcpTurnEvent>>,
    ) -> Result<AcpTurnResult, AcpError> {
        let (finish, done) = oneshot::channel();
        self.0
            .send(Turn {
                prompt: text.into(),
                server: self.1.clone(),
                finish,
            })
            .unwrap();
        let _ = done.await;
        Ok(AcpTurnResult {
            stop_reason: AcpStopReason::EndTurn,
            final_text: "NO_REPLY".into(),
        })
    }
    async fn steer(&mut self, _: &str) -> Result<(), AcpError> {
        Ok(())
    }
    async fn set_model(&mut self, _: &str, _: Option<&str>) -> Result<(), AcpError> {
        Ok(())
    }
    async fn cancel(&mut self) -> Result<(), AcpError> {
        Ok(())
    }
    async fn shutdown(self: Box<Self>) -> Result<(), AcpError> {
        Ok(())
    }
}

struct Host {
    server: Server,
    turns: mpsc::UnboundedReceiver<Turn>,
    thread: ThreadId,
}

impl Host {
    async fn new(label: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(dir.path());
        let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
        config.display_name = label.into();
        config.agents.codex.enabled = true;
        config.save_atomic(&home).unwrap();
        let mut state = GatewayState::open(home)
            .unwrap()
            .with_bots_enabled_for_test();
        let (tx, turns) = mpsc::unbounded_channel();
        state.spawner = Arc::new(Model(tx, Value::Null));
        Self {
            server: Server::bind(dir, state).await,
            turns,
            thread: ThreadId(String::new()),
        }
    }

    async fn bot(&self, id: &str, name: &str, visible: &[&str]) -> ThreadId {
        let mut ws = self.server.connect().await;
        let thread = rpc(&mut ws,"thread.create",json!({"target_node_id":self.server.node,
            "adapter":{"slot":"codex"},"thread_kind":"bot_home","bot_id":id,"permission_mode":"ask"})).await;
        rpc(&mut ws,"bot.upsert",json!({"bot_id":id,"name":name,"host_node_id":self.server.node,
            "visible_nodes":visible,"default_profile":"profile","home_thread_id":thread["thread_id"]})).await;
        serde_json::from_value(thread["thread_id"].clone()).unwrap()
    }

    async fn turn(&mut self, body: &str) -> Turn {
        let turn = timeout(Duration::from_secs(12), self.turns.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(turn.prompt.contains(body), "{}", turn.prompt);
        turn
    }

    fn events(&self) -> Vec<ThreadEvent> {
        self.server
            .hub
            .storage
            .query_events_after(&self.thread, 0, None)
            .unwrap()
    }

    fn bot_events(&self, home: &ThreadId) -> Vec<ThreadEvent> {
        let db = &self.server.hub.storage;
        let bot = db.get_thread(home).unwrap().unwrap().bot_id.unwrap();
        db.list_threads()
            .unwrap()
            .into_iter()
            .filter(|t| t.bot_id.as_ref() == Some(&bot))
            .flat_map(|t| db.query_events_after(&t.thread_id, 0, None).unwrap())
            .collect()
    }

    async fn completed(&self, count: usize) {
        until(|| {
            self.bot_events(&self.thread)
                .iter()
                .filter(|e| e.event_kind == ThreadEventKind::TurnCompleted)
                .count()
                >= count
        })
        .await;
        assert_eq!(
            self.bot_events(&self.thread)
                .iter()
                .filter(|e| e.event_kind == ThreadEventKind::TurnStarted)
                .count(),
            count
        );
        assert!(self.turns.is_empty());
    }

    async fn messages(&self, group: &Value, count: usize) -> Vec<BotGroupMessage> {
        let id: GroupId = serde_json::from_value(group.clone()).unwrap();
        let read = || {
            self.server
                .hub
                .storage
                .group_messages_since(&id, None, 64, None)
                .unwrap()
                .messages
        };
        until(|| read().len() >= count).await;
        let rows = read();
        assert_eq!(rows.len(), count);
        assert!(rows.iter().all(|m| m.body_md != "NO_REPLY"));
        rows
    }

    async fn start(&mut self) -> Turn {
        rpc(
            &mut self.server.connect().await,
            "thread.prompt",
            json!({"thread_id":self.thread,"text":"start"}),
        )
        .await;
        self.turn("start").await
    }
}

async fn team(name: &str, bots: [(&str, &str); 3]) -> ([Host; 3], Value) {
    let mut hosts = [
        Host::new("win-node").await,
        Host::new("mac-node").await,
        Host::new("linux-node").await,
    ];
    let [a, b, c] = &hosts;
    mesh::pair(&mut b.server.connect().await, &a.server).await;
    mesh::pair(&mut c.server.connect().await, &a.server).await;
    mesh::pair(&mut c.server.connect().await, &b.server).await;
    let nodes = hosts.each_ref().map(|h| h.server.node.clone());
    let visible = nodes.each_ref().map(String::as_str);
    for (host, (id, name)) in hosts.iter_mut().zip(bots) {
        host.thread = host.bot(id, name, &visible).await;
    }
    until(|| {
        hosts
            .iter()
            .all(|h| h.server.hub.storage.list_bots().unwrap().len() == 3)
    })
    .await;
    let mut ws = hosts[0].server.connect().await;
    let group = rpc(&mut ws, "group.create", json!({"name":name})).await["group_id"].clone();
    for (id, _) in bots {
        rpc(
            &mut ws,
            "group.add_member",
            json!({"group_id":group,"member_kind":"bot","member_id":id}),
        )
        .await;
    }
    until(|| {
        hosts.iter().all(|h| {
            h.server
                .hub
                .storage
                .list_groups(None)
                .unwrap()
                .first()
                .is_some_and(|g| g.members.len() == 3)
        })
    })
    .await;
    (hosts, group)
}

async fn gate(tools: &mut Mcp, host: &Host) {
    let pending = tools
        .tool("needs_you", json!({"kind":"decision","title":"批准发版？"}))
        .await;
    assert_eq!(pending["status"], "pending_owner_decision");
    let mut ws = host.server.connect().await;
    let gates = rpc(&mut ws, "inbox.list_proposals", json!({})).await;
    assert_eq!(gates[0]["kind"], "decision_gate");
    assert_eq!(gates[0]["proposal_id"], pending["proposal_id"]);
    let reply = rpc(
        &mut ws,
        "inbox.resolve_proposal",
        json!({"proposal_id":pending["proposal_id"],"action":"approve"}),
    )
    .await;
    assert_eq!(reply["status"], "approved");
}

fn mistake() -> Value {
    json!({"op":"record_mistake","mistake_id":"compat","symptom":"升级失败","root_cause":"版本不兼容","rule":"升级前检查协议"})
}

async fn record(tools: &mut Mcp, host: &Host, id: &str) {
    assert_eq!(tools.tool("mind_write", mistake()).await["written"], true);
    let path = host
        .server
        .dir
        .path()
        .join("mind/bots")
        .join(id)
        .join("MISTAKES.md");
    assert!(
        std::fs::read_to_string(path)
            .unwrap()
            .contains("升级前检查协议")
    );
}

async fn post(tools: &mut Mcp, group: &Value, text: &str, mentions: &[&str]) {
    let result = tools
        .tool(
            "msg_send",
            json!({"targets":[{"channel":"group","id":group,"mentions":mentions}],"text":text}),
        )
        .await;
    assert_eq!(result["all_ok"], true, "{result}");
    assert!(result["receipts"][0]["message_id"].is_string());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn oss_broadcast_targeted_private_log_and_removed_member() {
    let ([mut hitch, mut docs, mut cli], group) = team(
        "grp_oss",
        [
            ("hitch", "Hitch-Bot"),
            ("docs", "Docs-Bot"),
            ("cli", "CLI-Bot"),
        ],
    )
    .await;
    let mut owner = hitch.server.connect().await;
    rpc(
        &mut owner,
        "group.post_message",
        json!({"group_id":group,"body_md":"@all 换协议","mentions":["all"]}),
    )
    .await;
    let a = hitch.turn("换协议").await;
    let b = docs.turn("换协议").await;
    let c = cli.turn("换协议").await;
    let (_proxy, mut tools) = a.tools();
    gate(&mut tools, &hitch).await;
    assert!(hitch.events().is_empty(), "room approval leaked to Home");
    assert!(hitch.bot_events(&hitch.thread).iter().any(|event| {
        event.event_kind == ThreadEventKind::ToolResult
            && event.payload["tool_name"] == "needs_you"
            && event.payload["text"].as_str().unwrap().contains("批准发版")
    }));
    let dual = tools
        .tool(
            "msg_send",
            json!({
                "text":"正在迁移",
                "targets":[{"channel":"user_dm"},{"channel":"group","id":group}]
            }),
        )
        .await;
    assert_eq!(dual["all_ok"], true);
    assert_eq!(dual["receipts"].as_array().unwrap().len(), 2);
    for t in [a, b, c] {
        t.finish.send(()).unwrap();
    }
    for h in [&hitch, &docs, &cli] {
        h.completed(1).await;
        assert_eq!(h.messages(&group, 2).await[1].chain_depth, 1);
    }
    rpc(
        &mut cli.server.connect().await,
        "group.post_message",
        json!({"group_id":group,
        "body_md":"@CLI-Bot 详细日志私聊发我，群里报一句话结论","mentions":["cli"]}),
    )
    .await;
    let t = cli.turn("详细日志").await;
    let mut live = cli.server.connect().await;
    subscribe(&mut live, &cli.thread, 0).await;
    let (_proxy, mut tools) = t.tools();
    let report = tools
        .tool(
            "msg_send",
            json!({"text":"迁移通过","targets":[
        {"channel":"user_dm","text":"详细日志 sk-fixture123456"},
        {"channel":"external","id":"feishu:oc_test"},{"channel":"group","id":group}]}),
        )
        .await;
    assert_eq!(report["all_ok"], false);
    let receipts = report["receipts"].as_array().unwrap();
    assert_eq!(receipts.len(), 3);
    assert_eq!(receipts[0]["ok"], true);
    assert_eq!(receipts[1]["error"], "channel_not_configured: external");
    assert_eq!(receipts[2]["ok"], true);
    // The socket multiplexes the group and thread broadcasts independently.
    let frames = [next(&mut live).await, next(&mut live).await];
    let delivered = frames
        .iter()
        .find(|frame| frame["method"] == "event.thread_event")
        .unwrap();
    assert_eq!(delivered["params"]["event"]["thread_id"], json!(cli.thread));
    assert!(
        !delivered["params"]["event"]["turn_id"]
            .as_str()
            .unwrap()
            .starts_with("room_")
    );
    assert_eq!(
        delivered["params"]["event"]["event_kind"],
        "assistant_delta"
    );
    assert_eq!(
        delivered["params"]["event"]["payload"]["text"],
        "详细日志 [REDACTED]"
    );
    let published = frames
        .iter()
        .find(|frame| frame["method"] == "event.group_message_received")
        .unwrap();
    assert_eq!(published["params"]["message_id"], receipts[2]["message_id"]);
    assert_eq!(published["params"]["body_md"], "迁移通过");
    assert!(
        cli.events()
            .iter()
            .any(|e| e.event_kind == ThreadEventKind::AssistantDelta
                && e.payload["text"] == "详细日志 [REDACTED]")
    );
    record(&mut tools, &cli, "cli").await;
    rpc(
        &mut owner,
        "group.remove_member",
        json!({"group_id":group,"member_kind":"bot","member_id":"cli"}),
    )
    .await;
    until(|| {
        cli.server.hub.storage.list_groups(None).unwrap()[0]
            .members
            .len()
            == 2
    })
    .await;
    let denied = tools
        .tool(
            "msg_send",
            json!({"targets":[{"channel":"group","id":group}],"text":"forbidden"}),
        )
        .await;
    assert_eq!(denied["receipts"][0]["ok"], false);
    assert_eq!(denied["receipts"][0]["error"], "scope_denied");
    t.finish.send(()).unwrap();
    for (h, count) in [(&hitch, 1), (&docs, 1), (&cli, 2)] {
        h.completed(count).await;
        let rows = h.messages(&group, 4).await;
        assert_eq!(rows[3].body_md, "迁移通过");
        assert_eq!(rows[3].sender_id, "cli");
        assert_eq!(rows[3].chain_depth, 1);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ticket_read_only_scaffold_owner_approval_upgrade_silence_and_cutoff() {
    let ([mut miya, mut a, mut b], group) = team(
        "grp_scaffold",
        [
            ("miya", "Miya"),
            ("app-a", "AppA-Bot"),
            ("app-b", "AppB-Bot"),
        ],
    )
    .await;
    let t = a.start().await;
    let (_proxy, mut tools) = t.tools();
    post(&mut tools, &group, "脚手架不兼容", &["miya"]).await;
    t.finish.send(()).unwrap();
    let t = miya.turn("脚手架不兼容").await;
    let (_proxy, mut tools) = t.tools();
    tools.reject("mind_write", mistake(), "ReadOnly").await;
    tools
        .tool("capability_load", json!({"pack":"ticket"}))
        .await;
    assert_eq!(
        tools
            .tool(
                "hitch_action",
                json!({"pack":"ticket","action":"ticket_list","payload":{}})
            )
            .await,
        json!([])
    );
    let denied=tools.request("tools/call",json!({"name":"hitch_action","arguments":{"pack":"ticket","action":"ticket_create","payload":{"request_id":uuid::Uuid::new_v4().to_string(),"title":"forged"}}})).await;
    assert_eq!(denied["structuredContent"]["code"], 403);
    gate(&mut tools, &miya).await;
    tools
        .reject(
            "mind_write",
            json!({"op":"remember","fact":"cross node"}),
            "ReadOnly",
        )
        .await;
    record(&mut tools, &miya, "miya").await;
    // Four distinct senders reach the depth cap. The previous senders must not
    // receive another turn even when explicitly included in the fan-out.
    let mut owner = miya.server.connect().await;
    let next_a = a.bot("validator", "Validator", &[&a.server.node]).await;
    let next_m = miya.bot("closer", "Closer", &[&miya.server.node]).await;
    until(|| miya.server.hub.storage.list_bots().unwrap().len() == 5).await;
    for id in ["validator", "closer"] {
        rpc(
            &mut owner,
            "group.add_member",
            json!({"group_id":group,"bot_id":id}),
        )
        .await;
    }
    for h in [&a, &b] {
        until(|| {
            h.server.hub.storage.list_groups(None).unwrap()[0]
                .members
                .len()
                == 5
        })
        .await;
    }
    post(
        &mut tools,
        &group,
        "升级通知",
        &["app-a", "validator", "app-b"],
    )
    .await;
    t.finish.send(()).unwrap();
    let ta = a.turn("升级通知").await;
    let tb = b.turn("升级通知").await;
    tb.finish.send(()).unwrap();
    b.completed(1).await;
    let (_proxy, mut tools) = ta.tools();
    post(&mut tools, &group, "升级验证通过", &["miya", "closer"]).await;
    ta.finish.send(()).unwrap();
    let t = miya.turn("升级验证通过").await;
    let (_proxy, mut tools) = t.tools();
    tools.reject("mind_write", mistake(), "ReadOnly").await;
    post(&mut tools, &group, "已关闭", &["all"]).await;
    t.finish.send(()).unwrap();
    for host in [&miya, &a, &b] {
        let rows = host.messages(&group, 4).await;
        assert_eq!(
            rows.iter()
                .map(|m| (m.sender_id.as_str(), m.chain_depth))
                .collect::<Vec<_>>(),
            [("app-a", 1), ("miya", 2), ("validator", 3), ("closer", 4)]
        );
        host.completed(1).await;
    }
    a.thread = next_a;
    miya.thread = next_m;
    a.completed(1).await;
    miya.completed(1).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bot_dm_remote_and_local_share_depth_and_reject_self() {
    let ([mut a, mut b, mut c], _) = team(
        "dm",
        [("alpha", "Alpha"), ("beta", "Beta"), ("gamma", "Gamma")],
    )
    .await;
    let local = a.bot("local", "Local", &[&a.server.node]).await;
    let t = a.start().await;
    let (_proxy, mut tools) = t.tools();
    let report = tools
        .tool(
            "msg_send",
            json!({"text":"private sk-fixture123456","targets":[
        {"channel":"bot_dm","id":"alpha"},{"channel":"bot_dm","id":"missing"},
        {"channel":"bot_dm","id":"beta"},{"channel":"bot_dm","id":"local"}]}),
        )
        .await;
    assert_eq!(
        report["receipts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["ok"].as_bool().unwrap())
            .collect::<Vec<_>>(),
        [false, false, true, true]
    );
    t.finish.send(()).unwrap();
    let local_turn = a.turn("private [REDACTED]").await;
    assert!(
        a.server
            .hub
            .storage
            .query_events_after(&local, 0, None)
            .unwrap()
            .iter()
            .any(|e| e.payload["text"]
                .as_str()
                .is_some_and(|s| s.contains("private [REDACTED]")))
    );
    local_turn.finish.send(()).unwrap();
    let t = b.turn("private [REDACTED]").await;
    let (_proxy, mut tools) = t.tools();
    let r = tools
        .tool(
            "msg_send",
            json!({"text":"reply-2","targets":[
        {"channel":"bot_dm","id":"alpha"},{"channel":"bot_dm","id":"gamma"}]}),
        )
        .await;
    assert_eq!(r["receipts"][0]["ok"], false, "{r}");
    assert_eq!(r["receipts"][1]["ok"], true, "{r}");
    t.finish.send(()).unwrap();
    let t = c.turn("reply-2").await;
    assert!(c.events().iter().any(
        |e| e.payload["delegation_chain"] == json!(["alpha", "beta"])
            && e.payload["chain_depth"] == 2
    ));
    let (_proxy, mut tools) = t.tools();
    let r = tools
        .tool(
            "msg_send",
            json!({"text":"last","targets":[{"channel":"bot_dm","id":"alpha"}]}),
        )
        .await;
    assert_eq!(r["all_ok"], false);
    t.finish.send(()).unwrap();
    assert!(!a.events().iter().any(|e| e.payload["channel"] == "bot_dm"));
    a.completed(1).await;
    b.completed(1).await;
    c.completed(1).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bot_owner_delete_stops_active_home_and_keeps_history() {
    let mut host = Host::new("host").await;
    let mut ws = host.server.connect().await;
    let bot = rpc(
        &mut ws,
        "bot.create",
        json!({"name":"Busy","soul":"Keep this soul","adapter":{"slot":"codex"}}),
    )
    .await;
    host.thread = serde_json::from_value(bot["home_thread_id"].clone()).unwrap();
    let accepted = rpc(
        &mut ws,
        "bot.send",
        json!({"bot":"@busy","text":"hello","mode":"send"}),
    )
    .await;
    let t = host.turn("hello").await;
    assert!(t.prompt.contains("Keep this soul"));
    assert_eq!(
        rpc(&mut ws, "bot.delete", json!({"bot_id":"busy"})).await["deleted"],
        true
    );
    assert!(t.finish.is_closed());
    assert!(
        host.events()
            .iter()
            .any(|e| e.event_kind == ThreadEventKind::TurnCancelled
                && e.turn_id.0 == accepted["turn_id"])
    );
    let id = bot["bot_id"].as_str().unwrap();
    assert!(
        !host
            .server
            .state
            .bots()
            .has_frozen_session(&BotId(id.into()))
    );
    assert_eq!(
        std::fs::read_to_string(
            host.server
                .dir
                .path()
                .join("mind/bots")
                .join(id)
                .join("SOUL.md")
        )
        .unwrap(),
        "Keep this soul"
    );
    assert_eq!(
        call(
            &mut ws,
            "thread.prompt",
            json!({"thread_id":host.thread,"text":"again"})
        )
        .await["error"]["code"],
        404
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mixed_group_dm_preserves_ancestry_and_three_hop_limit() {
    let ([mut a, mut b, mut c], group) = team(
        "mixed",
        [("alpha", "Alpha"), ("beta", "Beta"), ("gamma", "Gamma")],
    )
    .await;
    let fourth = c.bot("delta", "Delta", &[&c.server.node]).await;
    let fifth = c.bot("epsilon", "Epsilon", &[&c.server.node]).await;
    let mut ws = a.server.connect().await;
    rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":group,"body_md":"start group","mentions":["alpha"]}),
    )
    .await;
    let t = a.turn("start group").await;
    let (_proxy, mut tools) = t.tools();
    post(&mut tools, &group, "ask beta", &["beta"]).await;
    t.finish.send(()).unwrap();
    let t = b.turn("ask beta").await;
    let (_proxy, mut tools) = t.tools();
    let report = tools
        .tool(
            "msg_send",
            json!({"text":"private question","targets":[
        {"channel":"bot_dm","id":"gamma"},{"channel":"bot_dm","id":"alpha"}]}),
        )
        .await;
    assert_eq!(report["receipts"][0]["ok"], true, "{report}");
    assert_eq!(report["receipts"][1]["ok"], false, "{report}");
    t.finish.send(()).unwrap();
    let t = c.turn("private question").await;
    assert!(
        c.bot_events(&c.thread)
            .iter()
            .any(
                |e| e.payload["delegation_chain"] == json!(["alpha", "beta"])
                    && e.payload["chain_depth"] == 2
            )
    );
    let (_proxy, mut tools) = t.tools();
    let report = tools
        .tool(
            "msg_send",
            json!({"text":"third hop","targets":[{"channel":"bot_dm","id":"delta"}]}),
        )
        .await;
    assert_eq!(report["all_ok"], true, "{report}");
    t.finish.send(()).unwrap();
    let t = c.turn("third hop").await;
    let (_proxy, mut tools) = t.tools();
    let report = tools
        .tool(
            "msg_send",
            json!({"text":"too far","targets":[{"channel":"bot_dm","id":"epsilon"}]}),
        )
        .await;
    assert_eq!(report["all_ok"], false, "{report}");
    assert!(c.bot_events(&fifth).is_empty());
    t.finish.send(()).unwrap();
    a.completed(1).await;
    b.completed(1).await;
    c.completed(1).await;

    let t = a.start().await;
    let (_proxy, mut tools) = t.tools();
    let report = tools
        .tool(
            "msg_send",
            json!({"text":"start private","targets":[{"channel":"bot_dm","id":"beta"}]}),
        )
        .await;
    assert_eq!(report["all_ok"], true, "{report}");
    t.finish.send(()).unwrap();
    let t = b.turn("start private").await;
    let (_proxy, mut tools) = t.tools();
    let dir = c.server.shutdown().await;
    post(&mut tools, &group, "ask gamma", &["gamma"]).await;
    t.finish.send(()).unwrap();
    // The group hop must survive an origin-only sync rather than a live notification.
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_enabled_for_test();
    let (tx, turns) = mpsc::unbounded_channel();
    state.spawner = Arc::new(Model(tx, Value::Null));
    c.turns = turns;
    c.server = Server::bind(dir, state).await;
    let t = c.turn("ask gamma").await;
    assert!(!t.prompt.contains("private question"));
    let (_proxy, mut tools) = t.tools();
    let report = tools
        .tool(
            "msg_send",
            json!({"text":"last hop","targets":[
        {"channel":"bot_dm","id":"alpha"},{"channel":"bot_dm","id":"delta"}]}),
        )
        .await;
    assert_eq!(report["receipts"][0]["ok"], false, "{report}");
    assert_eq!(report["receipts"][1]["ok"], true, "{report}");
    t.finish.send(()).unwrap();
    let t = c.turn("last hop").await;
    assert!(
        c.bot_events(&fourth)
            .iter()
            .any(|e| e.payload["text"] == "last hop"
                && e.payload["delegation_chain"] == json!(["alpha", "beta", "gamma"])
                && e.payload["chain_depth"] == 3)
    );
    t.finish.send(()).unwrap();
    a.completed(2).await;
    b.completed(2).await;
    c.completed(2).await;
    let page = rpc(&mut ws, "group.sync_since", json!({"group_id":group})).await;
    assert!(
        page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m.get("delegation_chain").is_none())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn active_remote_ask_subscription_ends_on_delete() {
    let caller = Host::new("caller").await;
    let mut host = Host::new("host").await;
    let mut ws = caller.server.connect().await;
    mesh::pair(&mut ws, &host.server).await;
    let bot = rpc(
        &mut ws,
        "bot.create",
        json!({"name":"Busy","target_node_id":host.server.node,"adapter":{"slot":"codex"}}),
    )
    .await;
    let sent = rpc(
        &mut ws,
        "bot.send",
        json!({"bot":bot["bot_id"],"mode":"ask","text":"hold"}),
    )
    .await;
    let t = host.turn("hold").await;
    let thread: ThreadId = serde_json::from_value(sent["thread_id"].clone()).unwrap();
    assert!(
        subscribe(&mut ws, &thread, 0)
            .await
            .iter()
            .any(|e| e.turn_id.0 == sent["turn_id"])
    );
    let deleted = rpc(
        &mut host.server.connect().await,
        "bot.delete",
        json!({"bot_id":bot["bot_id"]}),
    )
    .await;
    assert_eq!(deleted["deleted"], true);
    assert!(t.finish.is_closed());
    super::bot_owner::expect_subscription_end(&mut ws, &host.server, &thread).await;
    let late = call(
        &mut ws,
        "thread.subscribe",
        json!({"thread_id":thread,"after_seq":0}),
    )
    .await;
    assert_eq!(late["error"]["code"], 404, "{late}");
    assert_eq!(late["error"]["data"]["kind"], "thread_missing", "{late}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_hold_cancels_remote_turn_and_status_never_wakes() {
    let ([a, mut b, mut c], room) = team("Hold", [("a", "A"), ("b", "B"), ("c", "C")]).await;
    let mut ws = a.server.connect().await;
    rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":room,"body_md":"start","mentions":["b"]}),
    )
    .await;
    let old = b.turn("start").await;
    let (_proxy, mut tools) = old.tools();
    let report=tools.tool("msg_send",json!({"text":"quiet","message_kind":"status","targets":[{"channel":"group","id":room,"mentions":["c"]}]})).await;
    assert_eq!(report["all_ok"], true);
    c.messages(&room, 2).await;
    rpc(
        &mut ws,
        "group.update",
        json!({"group_id":room,"paused":true}),
    )
    .await;
    until(|| old.finish.is_closed()).await;
    rpc(
        &mut ws,
        "group.update",
        json!({"group_id":room,"paused":false}),
    )
    .await;
    rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":room,"body_md":"fresh","mentions":["c"]}),
    )
    .await;
    let fresh = c.turn("fresh").await;
    assert!(old.finish.send(()).is_err());
    fresh.finish.send(()).unwrap();
    c.completed(1).await;
    assert!(
        b.server
            .hub
            .storage
            .list_threads()
            .unwrap()
            .iter()
            .all(|t| t.thread_kind == ThreadKind::BotHome)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_cross_room_handoff_preserves_source_budget_and_hold() {
    let ([mut a, mut b, _c], room) = team("source", [("a", "A"), ("b", "B"), ("c", "C")]).await;
    let mut ws = a.server.connect().await;
    let other = rpc(
        &mut ws,
        "group.create",
        json!({"name":"target","members":["a","b"]}),
    )
    .await["group_id"]
        .clone();
    let msg = rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":room,"body_md":"start","mentions":["a"]}),
    )
    .await;
    let t = a.turn("start").await;
    let (_proxy, mut tools) = t.tools();
    post(&mut tools, &other, "forward", &["b"]).await;
    t.finish.send(()).unwrap();
    let forwarded = b.turn("forward").await;
    let db = rusqlite::Connection::open(a.server.dir.path().join("state.sqlite")).unwrap();
    let count: i64 = db
        .query_row(
            "SELECT turns FROM bot_group_root_turns WHERE root_id=?",
            [msg["message_id"].as_str().unwrap()],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 2);
    rpc(
        &mut ws,
        "group.remove_member",
        json!({"group_id":room,"bot_id":"b"}),
    )
    .await;
    rpc(
        &mut ws,
        "group.update",
        json!({"group_id":room,"paused":true}),
    )
    .await;
    assert!(forwarded.finish.is_closed());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_review_group_and_rooted_dm_never_enter_home_history() {
    let ([mut a, mut b, _c], group) = team(
        "seats",
        [("alpha", "Alpha"), ("beta", "Beta"), ("gamma", "Gamma")],
    )
    .await;
    let mut ws = a.server.connect().await;
    rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":group,"body_md":"seat question","mentions":["alpha"]}),
    )
    .await;
    let t = a.turn("seat question").await;
    // Mesh can start delivering while the startup recovery scan is in progress.
    a.server
        .state
        .recover_interrupted_turns_on_startup()
        .unwrap();
    assert!(
        !a.bot_events(&a.thread)
            .iter()
            .any(|e| e.event_kind == ThreadEventKind::TurnFailed)
    );
    let (_proxy, mut tools) = t.tools();
    let result = tools
        .tool(
            "msg_send",
            json!({"text":"seat handoff","targets":[{"channel":"bot_dm","id":"beta"}]}),
        )
        .await;
    assert_eq!(result["all_ok"], true, "{result}");
    t.finish.send(()).unwrap();
    b.turn("seat handoff").await.finish.send(()).unwrap();
    for (host, prefix) in [(&a, "room_"), (&b, "room_dm-")] {
        host.completed(1).await;
        let mut ws = host.server.connect().await;
        assert!(host.events().is_empty(), "{prefix} leaked to BotHome");
        assert!(subscribe(&mut ws, &host.thread, 0).await.is_empty());
        assert_eq!(
            cli_workspace::cli(&host.server, &["thread", "show", &host.thread.0]).await,
            json!([])
        );
        let storage = &host.server.hub.storage;
        let threads = storage.list_threads().unwrap();
        assert_eq!(threads.len(), 2);
        let seat = threads.iter().find(|t| t.thread_id != host.thread).unwrap();
        assert!(
            storage
                .query_events_after(&seat.thread_id, 0, None)
                .unwrap()
                .iter()
                .all(|e| e.turn_id.0.starts_with(prefix))
        );
        let diff = call(
            &mut ws,
            "workspace.diff",
            json!({"thread_id":seat.thread_id,"turn_id":"unknown"}),
        )
        .await;
        let bind = call(&mut ws,"bot.upsert",json!({"bot_id":seat.bot_id,"name":"Rebound","host_node_id":host.server.node,
            "visible_nodes":[host.server.node],"default_profile":"profile","home_thread_id":seat.thread_id})).await;
        assert_eq!(diff["error"]["code"], 404);
        assert_eq!(bind["error"]["code"], 404);
        let public = rpc(&mut ws, "thread.list", json!({})).await;
        assert_eq!(public.as_array().unwrap().len(), 1);
        assert_eq!(public[0]["thread_id"], json!(host.thread));
        assert_eq!(
            call(
                &mut ws,
                "thread.subscribe",
                json!({"thread_id":seat.thread_id,"after_seq":0})
            )
            .await["error"]["code"],
            404
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_held_while_waiting_for_home_does_not_wake_sleeping_recipient() {
    let ([mut a, mut b, _c], group) = team("wait", [("a", "A"), ("b", "B"), ("c", "C")]).await;
    let busy = b.start().await;
    let mut ws = b.server.connect().await;
    let sleeping = rpc(&mut ws, "bot.sleep", json!({"bot_id":"b"})).await;
    assert_eq!(sleeping["sleep_status"], "sleeping");
    rpc(
        &mut a.server.connect().await,
        "group.post_message",
        json!({"group_id":group,"body_md":"relay","mentions":["a"]}),
    )
    .await;
    let first = a.turn("relay").await;
    let (_proxy, mut tools) = first.tools();
    let report = tools
        .tool(
            "msg_send",
            json!({"text":"queued","targets":[{"channel":"bot_dm","id":"b"}]}),
        )
        .await;
    assert_eq!(report["all_ok"], true, "{report}");
    first.finish.send(()).unwrap();
    let db = rusqlite::Connection::open(a.server.dir.path().join("state.sqlite")).unwrap();
    let reserved = || {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM bot_group_reservations WHERE bot_id='b' AND active=1)",
            [],
            |r| r.get::<_, bool>(0),
        )
        .unwrap()
    };
    until(reserved).await;
    rpc(
        &mut ws,
        "group.update",
        json!({"group_id":group,"paused":true}),
    )
    .await;
    assert!(reserved());
    busy.finish.send(()).unwrap();
    until(|| !reserved()).await;
    let saved = b
        .server
        .hub
        .storage
        .get_bot(&BotId("b".into()))
        .unwrap()
        .unwrap();
    assert_eq!(saved.sleep_status, BotSleepStatus::Sleeping);
    assert_eq!(
        saved.last_hlc_key,
        sleeping["last_hlc_key"].as_str().unwrap()
    );
    b.completed(1).await;
}
