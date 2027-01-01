use super::*;

#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Vec<String>>>);

#[async_trait]
impl EndpointSpawner for Recorder {
    async fn spawn(
        &self,
        _: &NodeAgentRegistry,
        _: AcpSessionConfig,
        _: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        Ok(Box::new(self.clone()))
    }
}

#[async_trait]
impl AcpEndpoint for Recorder {
    fn adapter(&self) -> &AdapterKind {
        &AdapterKind::Codex
    }
    fn session_id(&self) -> &str {
        "groups"
    }
    async fn prompt(
        &mut self,
        text: &str,
        _: Option<mpsc::UnboundedSender<AcpTurnEvent>>,
    ) -> Result<AcpTurnResult, AcpError> {
        self.0.lock().unwrap().push(text.into());
        Ok(AcpTurnResult {
            stop_reason: AcpStopReason::EndTurn,
            final_text: if text.contains("answer-me") {
                "answer"
            } else {
                "NO_REPLY"
            }
            .into(),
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

pub(super) async fn rpc(ws: &mut Client, method: &str, params: Value) -> Value {
    let reply = call(ws, method, params).await;
    assert!(reply.get("result").is_some(), "{method} {reply}");
    reply["result"].clone()
}

async fn node(id: &str, recorder: &Recorder) -> Server {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.save_atomic(&home).unwrap();
    let mut state = GatewayState::open(home)
        .unwrap()
        .with_bots_enabled_for_test();
    state.spawner = Arc::new(recorder.clone());
    let server = Server::bind(dir, state).await;
    let mut ws = server.connect().await;
    let mut params = server.create_params();
    params["thread_kind"] = json!("bot_home");
    params["bot_id"] = json!(id);
    let thread = rpc(&mut ws, "thread.create", params).await;
    rpc(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id":id, "name":id, "host_node_id":server.node, "visible_nodes":[server.node],
            "default_profile":"profile", "home_thread_id":thread["thread_id"]
        }),
    )
    .await;
    server
}

#[tokio::test]
async fn disabled_gateway_preserves_sleeping_bots_without_resuming_their_turns() {
    let recorder = Recorder::default();
    let first = node("alpha", &recorder).await;
    let mut ws = first.connect().await;
    let bot = rpc(&mut ws, "bot.sleep", json!({"bot_id":"alpha"})).await;
    let id: ThreadId = serde_json::from_value(bot["home_thread_id"].clone()).unwrap();
    let turn = TurnId("interrupted".into());
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let storage = &first.hub.storage;
    storage
        .append_thread_event(
            &id,
            &turn,
            None,
            ThreadEventKind::TurnStarted,
            &json!({}),
            now,
        )
        .unwrap();
    storage
        .append_thread_event(
            &id,
            &turn,
            None,
            ThreadEventKind::UserMessage,
            &json!({"text":"resume"}),
            now,
        )
        .unwrap();
    storage
        .update_thread_status(&id, ThreadStatus::Running, now)
        .unwrap();
    drop(ws);
    let dir = first.shutdown().await;
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap().with_bots_disabled_for_test();
    state.spawner = Arc::new(recorder.clone());
    let server = Server::bind(dir, state).await;
    let mut ws = server.connect().await;
    for (method, params) in [
        ("bot.list", json!({})),
        ("bot.create", json!({"name":"B"})),
        ("bot.update", json!({"bot":"alpha","name":"A"})),
        ("bot.send", json!({"bot":"alpha","text":"Hi","mode":"ask"})),
        ("bot.memory_search", json!({"bot":"alpha","query":"Hi"})),
        (
            "bot.memory_forget",
            json!({"bot":"alpha","fact_or_topic":"Hi"}),
        ),
        ("bot.wake", json!({"bot_id":"alpha"})),
        ("bot.mind_history", json!({"bot_id":"alpha"})),
        ("group.list", json!({})),
        ("takeover.list", json!({})),
        ("inbox.list_proposals", json!({})),
        ("thread.prompt", json!({"thread_id":id, "text":"wake"})),
        ("thread.handoff", json!({"thread_id":id, "target_adapter":{"slot":"codex"}})),
    ] {
        let response = call(&mut ws, method, params).await;
        assert_eq!(response["error"]["code"], -32004, "{method} {response}");
        assert_eq!(response["error"]["message"], "Bot subsystem is disabled");
    }
    let storage = &server.hub.storage;
    assert_eq!(storage.list_threads().unwrap().len(), 1);
    assert!(storage.list_pending_continuations().unwrap().is_empty());
    assert_eq!(storage.query_events_after(&id, 0, None).unwrap().len(), 2);
    assert_eq!(
        storage
            .get_bot(&BotId("alpha".into()))
            .unwrap()
            .unwrap()
            .sleep_status,
        BotSleepStatus::Sleeping
    );
    assert!(recorder.0.lock().unwrap().is_empty());
}

pub(super) async fn until(mut condition: impl FnMut() -> bool) {
    timeout(Duration::from_secs(10), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_chat_three_hosts_sync_wake_redact_and_recover() {
    let logs = [
        Recorder::default(),
        Recorder::default(),
        Recorder::default(),
    ];
    let a = node("alpha", &logs[0]).await;
    let b = node("beta", &logs[1]).await;
    let c = node("gamma", &logs[2]).await;
    let mut ws = a.connect().await;
    let group = rpc(&mut ws, "group.create", json!({"name":"Team"})).await;
    let id = &group["group_id"];
    mesh::pair(&mut b.connect().await, &a).await;
    mesh::pair(&mut c.connect().await, &a).await;
    until(|| a.hub.storage.list_bots().unwrap().len() == 3).await;
    for bot in ["alpha", "beta", "gamma"] {
        rpc(
            &mut ws,
            "group.add_member",
            json!({"group_id":id,"member_kind":"bot","member_id":bot}),
        )
        .await;
    }
    for server in [&b, &c] {
        let mut peer = server.connect().await;
        timeout(Duration::from_secs(10), async {
            loop {
                let rows = rpc(&mut peer, "group.list", json!({})).await;
                if rows[0]["members"].as_array().is_some_and(|m| m.len() == 3) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
    }
    let first = rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":id,"body_md":"hello sk-secret12345678","mentions":["all"]}),
    )
    .await;
    assert_eq!(first["body_md"], "hello [REDACTED]");
    assert_eq!(first["chain_depth"], 0);
    until(|| logs.iter().all(|log| log.0.lock().unwrap().len() == 1)).await;
    for log in &logs {
        let prompts = log.0.lock().unwrap();
        assert!(prompts[0].contains("hello [REDACTED]"));
        assert!(!prompts[0].contains("sk-secret12345678"));
    }
    let single = rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":id,"body_md":"only beta","mentions":["beta"]}),
    )
    .await;
    until(|| logs[1].0.lock().unwrap().len() == 2).await;
    let dir = c.shutdown().await;
    // Force the missed wakeup onto a second page while newer UUIDs arrive.
    let mut expected = vec![first.clone(), single.clone()];
    for i in 0..64 {
        let msg = rpc(
            &mut ws,
            "group.post_message",
            json!({
                "group_id":id,"body_md":format!("offline-{i}"),"mentions":["unassigned"]
            }),
        )
        .await;
        expected.push(msg);
    }
    let missed = json!({"group_id":id,"message_id":uuid::Uuid::now_v7().to_string(),"body_md":"offline","mentions":["gamma"]});
    let original = rpc(&mut ws, "group.post_message", missed.clone()).await;
    assert_eq!(rpc(&mut ws, "group.post_message", missed).await, original);
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_enabled_for_test();
    state.spawner = Arc::new(logs[2].clone());
    let c = Server::bind(dir, state).await;
    until(|| logs[2].0.lock().unwrap().len() == 2).await;
    let mut peer = c.connect().await;
    let page = rpc(
        &mut peer,
        "group.sync_since",
        json!({"group_id":id,"after_message_id":first["message_id"],"limit":1}),
    )
    .await;
    assert_eq!(page["messages"], json!([single]));
    assert_eq!(page["has_more"], true);
    expected.push(original);
    let all = rpc(
        &mut peer,
        "group.list_messages",
        json!({"group_id":id,"limit":100}),
    )
    .await;
    assert_eq!(all, json!(expected));
    assert_eq!(
        logs.each_ref().map(|log| log.0.lock().unwrap().len()),
        [1, 2, 2]
    );
    assert!(logs[2].0.lock().unwrap()[1].contains("offline"));
}

fn messages(server: &Server, group: &GroupId) -> Vec<BotGroupMessage> {
    server
        .hub
        .storage
        .group_messages_since(group, None, 10, None)
        .unwrap()
        .messages
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_chat_removed_sender_does_not_block_replay() {
    let a = node("alpha", &Recorder::default()).await;
    let log = Recorder::default();
    let b = node("beta", &log).await;
    let mut ws = a.connect().await;
    mesh::pair(&mut b.connect().await, &a).await;
    until(|| a.hub.storage.list_bots().unwrap().len() == 2).await;
    let id = rpc(&mut ws, "group.create", json!({"name":"Replay"})).await["group_id"].clone();
    let group: GroupId = serde_json::from_value(id.clone()).unwrap();
    let member = |bot: &str| json!({"group_id":id,"member_kind":"bot","member_id":bot});
    for bot in ["alpha", "beta"] {
        rpc(&mut ws, "group.add_member", member(bot)).await;
    }
    let members = || b.hub.storage.list_groups(Some(&group)).unwrap();
    until(|| members().first().is_some_and(|g| g.members.len() == 2)).await;
    rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":id,"body_md":"answer-me","mentions":["alpha"]}),
    )
    .await;
    until(|| messages(&b, &group).len() == 2).await;
    let first = messages(&b, &group).pop().unwrap();
    assert_eq!(first.sender_id, "alpha");
    rpc(&mut ws, "group.remove_member", member("alpha")).await;
    until(|| members()[0].members.len() == 1).await;
    let dir = b.shutdown().await;

    // Seed missed history on the origin only, including a mismatched host.
    let mut missed = first.clone();
    missed.message_id = GroupMessageId(uuid::Uuid::now_v7().to_string());
    missed.mentions = vec!["all".into()];
    assert!(a.hub.storage.insert_group_message(&mut missed).unwrap());
    let mut invalid = missed.clone();
    invalid.message_id = GroupMessageId(uuid::Uuid::now_v7().to_string());
    invalid.sender_id = "beta".into();
    assert!(a.hub.storage.insert_group_message(&mut invalid).unwrap());
    let second = rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":id,"body_md":"after removal","mentions":["beta"]}),
    )
    .await;
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_enabled_for_test();
    state.spawner = Arc::new(log.clone());
    let b = Server::bind(dir, state).await;
    until(|| {
        messages(&b, &group)
            .iter()
            .any(|m| m.body_md == "after removal")
    })
    .await;
    let rows = messages(&b, &group);
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[1], first);
    assert_eq!(rows[2], missed);
    assert_eq!(json!(rows[3]), second);
    until(|| !log.0.lock().unwrap().is_empty()).await;
    let prompts = log.0.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("after removal"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_chat_controller_receives_live_and_offline_bot_replies() {
    let a = mesh::bot_node().await;
    let logs = [Recorder::default(), Recorder::default()];
    let b = node("beta", &logs[0]).await;
    let c = node("gamma", &logs[1]).await;
    let mut ws = a.connect().await;
    for host in [&b, &c] {
        mesh::pair(&mut ws, host).await;
    }
    until(|| a.hub.storage.list_bots().unwrap().len() == 2).await;
    let id = rpc(&mut ws, "group.create", json!({"name":"Remote"})).await["group_id"].clone();
    let group: GroupId = serde_json::from_value(id.clone()).unwrap();
    for bot in ["beta", "gamma"] {
        rpc(
            &mut ws,
            "group.add_member",
            json!({"group_id":id,"member_kind":"bot","member_id":bot}),
        )
        .await;
    }
    for host in [&b, &c] {
        until(|| {
            host.hub
                .storage
                .list_groups(Some(&group))
                .unwrap()
                .first()
                .is_some_and(|g| g.members.len() == 2)
        })
        .await;
    }
    let mut events = a.connect().await;
    let question = rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":id,"body_md":"answer-me","mentions":["all"]}),
    )
    .await;
    until(|| logs.iter().all(|log| log.0.lock().unwrap().len() == 1)).await;
    let mut senders = Vec::new();
    for _ in 0..3 {
        let event = next(&mut events).await;
        assert_eq!(event["method"], "event.group_message_received");
        let msg = &event["params"];
        if msg != &question {
            assert_eq!(msg["reply_to_id"], question["message_id"]);
            assert_eq!(msg["body_md"], "answer");
            senders.push(msg["sender_id"].as_str().unwrap().to_owned());
        }
    }
    senders.sort();
    assert_eq!(senders, ["beta", "gamma"]);
    drop(events);
    drop(ws);
    let dir = a.shutdown().await;
    let missed = rpc(
        &mut b.connect().await,
        "group.post_message",
        json!({"group_id":id,"body_md":"answer-me offline","mentions":["beta"]}),
    )
    .await;
    let question_id: GroupMessageId = serde_json::from_value(missed["message_id"].clone()).unwrap();
    let reply = |server: &Server| {
        messages(server, &group)
            .into_iter()
            .find(|m| m.reply_to_id.as_ref() == Some(&question_id))
    };
    until(|| reply(&b).is_some()).await;
    let state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_enabled_for_test();
    let a = Server::bind(dir, state).await;
    until(|| reply(&a).is_some()).await;
    assert_eq!(reply(&a), reply(&b));
    assert_eq!(reply(&a).unwrap().sender_id, "beta");
    assert_eq!(
        logs.each_ref().map(|log| log.0.lock().unwrap().len()),
        [2, 1]
    );
}

#[tokio::test]
async fn group_chat_reply_depth_receipt_and_membership() {
    let log = Recorder::default();
    let server = node("alpha", &log).await;
    let mut ws = server.connect().await;
    let mut events = server.connect().await;
    let group = rpc(&mut ws, "group.create", json!({"name":"chat"})).await;
    let id = &group["group_id"];
    let update = next(&mut events).await;
    assert_eq!(update["method"], "event.group_updated");
    assert_eq!(update["params"], group);
    let member = json!({"group_id":id,"member_kind":"bot","member_id":"alpha"});
    rpc(&mut ws, "group.add_member", member.clone()).await;
    assert_eq!(
        next(&mut events).await["params"]["members"][0]["member_id"],
        "alpha"
    );
    for invalid in [
        json!({"group_id":id,"body_md":"bad","message_id":uuid::Uuid::new_v4().to_string()}),
        json!({"group_id":id,"body_md":"bad","sender_id":"alpha","chain_depth":1}),
        json!({"group_id":"absent","body_md":"bad"}),
    ] {
        assert!(
            call(&mut ws, "group.post_message", invalid)
                .await
                .get("error")
                .is_some()
        );
    }
    let question = rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":id,"body_md":"answer-me"}),
    )
    .await;
    let event = next(&mut events).await;
    assert_eq!(event["method"], "event.group_message_received");
    assert_eq!(event["params"], question);
    let response = next(&mut events).await;
    let reply = &response["params"];
    assert_eq!(reply["body_md"], "answer");
    assert_eq!(reply["reply_to_id"], question["message_id"]);
    assert_eq!(reply["sender_kind"], "bot");
    assert_eq!(reply["sender_id"], "alpha");
    assert_eq!(reply["chain_depth"], 1);
    assert!(reply["message_id"].as_str().unwrap() > question["message_id"].as_str().unwrap());
    let removed = rpc(&mut ws, "group.remove_member", member).await;
    assert_eq!(removed["members"], json!([]));
    assert_eq!(log.0.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn cli_default_bots_and_legacy_config() {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    let file = home.node_local_toml();
    let legacy = std::fs::read_to_string(&file)
        .unwrap()
        .replace("bots_enabled = true\n", "");
    std::fs::write(&file, &legacy).unwrap();
    let server = Server::bind(dir, GatewayState::open(home.clone()).unwrap()).await;
    let mut ws = server.connect().await;
    assert_eq!(rpc(&mut ws, "bot.list", json!({})).await, json!([]));
    drop(ws);
    let dir = server.shutdown().await;
    std::fs::write(file, format!("bots_enabled = false\n{legacy}")).unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    assert_eq!(
        call(&mut server.connect().await, "bot.list", json!({})).await["error"]["code"],
        -32004
    );
}
