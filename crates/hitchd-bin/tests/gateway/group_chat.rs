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
        .insert_proposal(&InboxItem::DecisionGate {
            proposal_id: ProposalId("bot-decision".into()),
            bot_id: BotId("alpha".into()),
            project_id: None,
            thread_id: id.clone(),
            title: "Bot only".into(),
            summary_md: "Private".into(),
            options: vec!["Yes".into(), "No".into()],
            created_at_ms: now,
        })
        .unwrap();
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
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_disabled_for_test();
    state.spawner = Arc::new(recorder.clone());
    let server = Server::bind(dir, state).await;
    let mut ws = server.connect().await;
    let ticket = call(&mut ws, "ticket.list", json!({})).await;
    assert_eq!(ticket["result"], json!([]));
    assert!(ticket.get("error").is_none());
    assert_eq!(server.hub.storage.pending_proposals().unwrap().len(), 1);
    assert_eq!(
        rpc(&mut ws, "inbox.list_proposals", json!({})).await,
        json!([])
    );
    for (method, params) in [
        ("group.goal_get", json!({"group_id":"g"})),
        ("group.task_add", json!({})),
        ("bot.routine_run", json!({})),
        ("bot.routine_list", json!({"bot":"alpha"})),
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
        ("bot.worker_runs_list", json!({"bot_id":"alpha"})),
        ("bot.mind_list_files", json!({"bot_id":"alpha"})),
        (
            "bot.mind_topic_get",
            json!({"bot_id":"alpha","path":"MEMORY.md"}),
        ),
        ("bot.mind_history", json!({"bot_id":"alpha"})),
        ("group.list", json!({})),
        ("group.create", json!({"name":"g"})),
        ("group.get", json!({"group_id":"g"})),
        ("group.update", json!({"group_id":"g","paused":true})),
        ("group.delete", json!({"group_id":"g"})),
        ("group.add_member", json!({"group_id":"g","slug":"bot"})),
        ("group.remove_member", json!({"group_id":"g","bot_id":"b"})),
        (
            "group.set_member_muted",
            json!({"group_id":"g","slug":"bot","muted":true}),
        ),
        (
            "group.post_message",
            json!({"group_id":"g","body_md":"ok","message_kind":"status"}),
        ),
        ("group.list_messages", json!({"group_id":"g"})),
        ("group.sync_since", json!({"group_id":"g"})),
        ("takeover.list", json!({})),
        ("thread.prompt", json!({"thread_id":id, "text":"wake"})),
        (
            "thread.handoff",
            json!({"thread_id":id, "target_adapter":{"slot":"codex"}}),
        ),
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
    let cursor = || {
        c.hub.storage.transaction(|tx|Ok(tx.query_row("SELECT message_id FROM bot_group_sync_cursors WHERE peer_node_id=? AND group_id=?",rusqlite::params![a.node,id.as_str().unwrap()],|row|row.get::<_,String>(0))?)).unwrap()
    };
    assert_eq!(cursor(), expected.last().unwrap()["message_id"]);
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
    let second: RoomMessage = serde_json::from_value(second).unwrap();
    assert_eq!(rows[3], second.message);
    assert_eq!(second.message_kind, GroupMessageKind::Message);
    assert_eq!(second.root_id.as_ref(), Some(&rows[3].message_id));
    assert_eq!(second.seq, 5);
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_three_hosts_crud_mentions_and_fuse() {
    let logs = [
        Recorder::default(),
        Recorder::default(),
        Recorder::default(),
    ];
    let a = node("alpha", &logs[0]).await;
    let b = node("beta", &logs[1]).await;
    let c = node("gamma", &logs[2]).await;
    let mut ws = a.connect().await;
    for peer in [&b, &c] {
        mesh::pair(&mut peer.connect().await, &a).await;
    }
    until(|| a.hub.storage.list_bots().unwrap().len() == 3).await;
    let room = rpc(
        &mut ws,
        "group.create",
        json!({"name":"Review","members":["alpha","beta","gamma"],"max_root_turns":1}),
    )
    .await;
    assert_eq!(room["members"].as_array().unwrap().len(), 3);
    let id = &room["group_id"];
    let key = json!({"group_id":id});
    rpc(
        &mut ws,
        "group.set_member_muted",
        json!({"group_id":id,"bot_id":"gamma","muted":true}),
    )
    .await;
    rpc(
        &mut ws,
        "group.update",
        json!({"group_id":id,"name":"New","paused":true,"description":"hold"}),
    )
    .await;
    for peer in [&b, &c] {
        let mut remote = peer.connect().await;
        timeout(Duration::from_secs(6), async {
            loop {
                let r = call(&mut remote, "group.get", key.clone()).await;
                let g = &r["result"];
                if g["paused"] == true && g["members"][2]["muted"] == true {
                    assert_eq!(g["name"], "New");
                    assert_eq!(g["max_root_turns"], 1);
                    assert_eq!(g["members"][1]["bot_host_node_id"], b.node);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
    }
    rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":id,"body_md":"@all held"}),
    )
    .await;
    rpc(
        &mut ws,
        "group.update",
        json!({"group_id":id,"paused":false}),
    )
    .await;
    let s = rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":id,"body_md":"@everyone quiet","message_kind":"status"}),
    )
    .await;
    assert_eq!(s["mentions"], json!(["all"]));
    assert_eq!(s["message_kind"], "status");
    let root = rpc(
        &mut ws,
        "group.post_message",
        json!({"group_id":id,"body_md":"@all go"}),
    )
    .await;
    let group: GroupId = serde_json::from_value(id.clone()).unwrap();
    until(|| {
        messages(&a, &group).len() == 4 && logs.iter().any(|l| !l.0.lock().unwrap().is_empty())
    })
    .await;
    for host in [&a, &b, &c] {
        until(|| messages(host, &group).len() == 4).await;
        let rows = rpc(
            &mut host.connect().await,
            "group.list_messages",
            key.clone(),
        )
        .await;
        let hints: Vec<_> = rows
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["sender_kind"] == "system")
            .collect();
        assert_eq!(hints.len(), 1);
        assert_eq!(hints[0]["reply_to_id"], root["message_id"]);
    }
    let prompts: Vec<_> = logs
        .iter()
        .flat_map(|l| l.0.lock().unwrap().clone())
        .collect();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("@all go"));
    assert_eq!(
        rpc(&mut ws, "group.delete", key.clone()).await["deleted"],
        true
    );
    for host in [&a, &b, &c] {
        until(|| {
            host.hub
                .storage
                .list_groups(Some(&group))
                .unwrap()
                .is_empty()
        })
        .await;
        assert_eq!(
            call(&mut host.connect().await, "group.get", key.clone()).await["error"]["code"],
            404
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_slug_code_and_ambiguity() {
    let a = handoff::node_with_tui().await;
    let b = handoff::node_with_tui().await;
    let mut ws = a.connect().await;
    let p = json!({"name":"Review","slug":"review","adapter":{"slot":"codex"}});
    let first = rpc(&mut ws, "bot.create", p.clone()).await;
    let second = rpc(&mut b.connect().await, "bot.create", p).await;
    mesh::pair(&mut ws, &b).await;
    until(|| a.hub.storage.list_bots().unwrap().len() == 2).await;
    let room = rpc(
        &mut ws,
        "group.create",
        json!({"name":"Code","members":[first["bot_id"]]}),
    )
    .await;
    let id = &room["group_id"];
    let post = json!({"group_id":id,"body_md":"你@review看 `@ghost` x@email.test\n```rust\n@unknown\n```","message_kind":"status","mentions":[first["bot_id"]]});
    assert_eq!(
        rpc(&mut ws, "group.post_message", post.clone()).await["mentions"],
        json!([first["bot_id"]])
    );
    assert_eq!(
        call(
            &mut ws,
            "group.post_message",
            json!({"group_id":id,"body_md":"@ghost"})
        )
        .await["error"]["code"],
        404
    );
    rpc(
        &mut ws,
        "group.add_member",
        json!({"group_id":id,"bot_id":second["bot_id"]}),
    )
    .await;
    let mixed =
        json!({"group_id":id, "body_md":"review", "mentions":["ReViEw"],"message_kind":"status"});
    assert_eq!(
        call(&mut ws, "group.post_message", mixed).await["error"]["code"],
        409
    );
    let err = call(&mut ws, "group.post_message", post).await;
    assert_eq!(err["error"]["code"], 409, "{err}");
    for bot in [&first, &second] {
        assert!(
            err["error"]["message"]
                .as_str()
                .unwrap()
                .contains(bot["bot_id"].as_str().unwrap())
        );
    }
    assert_eq!(
        rpc(&mut ws, "group.list_messages", json!({"group_id":id}))
            .await
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_cli_and_group_alias() {
    use cli_workspace::cli;
    let a = handoff::node_with_tui().await;
    cli(
        &a,
        &[
            "bot",
            "create",
            "--name",
            "Scout",
            "--slug",
            "scout",
            "--adapter",
            "codex",
        ],
    )
    .await;
    for cmd in ["room", "group"] {
        let g = cli(
            &a,
            &[
                cmd,
                "create",
                "--name",
                "Team",
                "--members",
                "scout",
                "--reply-mode",
                "bot",
                "--default-bot",
                "@scout",
                "--max-turns",
                "3",
            ],
        )
        .await;
        assert_eq!(g["reply_mode"], "default_bot");
        let id = g["group_id"].as_str().unwrap();
        assert_eq!(cli(&a, &[cmd, "list"]).await[0]["group_id"], id);
        assert_eq!(
            cli(&a, &[cmd, "show", "Team"]).await["members"][0]["slug"],
            "scout"
        );
        assert_eq!(
            cli(
                &a,
                &[
                    cmd,
                    "update",
                    id,
                    "--description",
                    "Review",
                    "--reply-mode",
                    "all"
                ]
            )
            .await["description"],
            "Review"
        );
        for (action, paused) in [("pause", true), ("resume", false)] {
            assert_eq!(cli(&a, &[cmd, action, id]).await["paused"], paused);
        }
        for (action, muted) in [("mute", true), ("unmute", false)] {
            assert_eq!(
                cli(&a, &[cmd, "member", action, id, "@scout"]).await["members"][0]["muted"],
                muted
            );
        }
        assert_eq!(
            cli(&a, &[cmd, "member", "remove", id, "scout"]).await["members"],
            json!([])
        );
        assert_eq!(
            cli(&a, &[cmd, "member", "add", id, "scout"]).await["members"][0]["slug"],
            "scout"
        );
        let rid = uuid::Uuid::new_v4().to_string();
        let args = [
            cmd,
            "post",
            id,
            "--mention",
            "scout",
            "--mention",
            "all",
            "--kind",
            "status",
            "--request-id",
            &rid,
            "update",
        ];
        let m = cli(&a, &args).await;
        assert_eq!(cli(&a, &args).await["message_id"], m["message_id"]);
        let rows = cli(&a, &[cmd, "messages", id, "--since", "0", "--limit", "1"]).await;
        assert_eq!(rows[0]["message_kind"], "status");
        assert_eq!(rows[0]["message_id"], m["message_id"]);
        for _ in 0..2 {
            assert_eq!(cli(&a, &[cmd, "delete", id]).await["deleted"], true);
        }
    }
    let skills = cli(&a, &["skills", "get", "rooms"]).await;
    let ctx = cli(&a, &["agent-context"]).await;
    for sub in [
        "list",
        "show",
        "create",
        "update",
        "member add",
        "member remove",
        "member mute",
        "member unmute",
        "post",
        "messages",
        "pause",
        "resume",
        "delete",
    ] {
        let row = skills["commands"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["path"] == format!("room {sub}"))
            .unwrap();
        assert!(ctx["commands"].as_array().unwrap().contains(row));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_modes_context_isolation_and_retry_after_restart() {
    let log = Recorder::default();
    let host = node("alpha", &log).await;
    let mut ws = host.connect().await;
    let create = |name: &str, mode: &str| json!({"name":name,"reply_mode":mode,"members":["alpha"],"default_bot_id":"alpha"});
    let one = rpc(&mut ws, "group.create", create("One", "mentions")).await;
    let two = rpc(&mut ws, "group.create", create("Two", "default_bot")).await;
    let post = |g: &Value, text: &str| json!({"group_id":g["group_id"],"body_md":text});
    rpc(&mut ws, "group.post_message", post(&one, "unaddressed")).await;
    rpc(
        &mut ws,
        "group.post_message",
        post(&one, "@alpha answer-me room-one"),
    )
    .await;
    let first: GroupId = serde_json::from_value(one["group_id"].clone()).unwrap();
    until(|| messages(&host, &first).len() == 3).await;
    rpc(&mut ws, "bot.sleep", json!({"bot_id":"alpha"})).await;
    let mut question = post(&two, "room-two");
    question["request_id"] = json!(uuid::Uuid::new_v4().to_string());
    let receipt = rpc(&mut ws, "group.post_message", question.clone()).await;
    until(|| log.0.lock().unwrap().len() == 2).await;
    let prompts = log.0.lock().unwrap().clone();
    assert!(prompts[0].contains("room-one"));
    assert!(prompts[1].contains("room-two"));
    assert!(!prompts[1].contains("room-one"));
    let storage = &host.hub.storage;
    let thread = storage
        .get_bot(&BotId("alpha".into()))
        .unwrap()
        .unwrap()
        .home_thread_id
        .unwrap();
    let seats: Vec<_> = storage
        .list_threads()
        .unwrap()
        .into_iter()
        .filter(|t| t.thread_id != thread)
        .collect();
    assert_eq!(seats.len(), 2);
    until(|| {
        seats.iter().all(|seat| {
            storage
                .query_events_after(&seat.thread_id, 0, None)
                .unwrap()
                .iter()
                .filter(|e| e.event_kind == ThreadEventKind::TurnCompleted)
                .count()
                == 1
        })
    })
    .await;
    assert!(
        storage
            .query_events_after(&thread, 0, None)
            .unwrap()
            .is_empty()
    );
    rpc(&mut ws, "bot.sleep", json!({"bot_id":"alpha"})).await;
    rpc(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":thread,"text":"private"}),
    )
    .await;
    until(|| log.0.lock().unwrap().len() == 3).await;
    assert!(!log.0.lock().unwrap()[2].contains("room-two"));
    drop(ws);
    let dir = host.shutdown().await;
    let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    let host = Server::bind(dir, state).await;
    let mut ws = host.connect().await;
    assert_eq!(
        rpc(&mut ws, "group.post_message", question.clone()).await,
        receipt
    );
    question["body_md"] = json!("different");
    assert_eq!(
        call(&mut ws, "group.post_message", question).await["error"]["code"],
        409
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_watch_replays_then_streams_until_timeout() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    use tokio::io::AsyncBufReadExt;
    let host = handoff::node_with_tui().await;
    let mut ws = host.connect().await;
    let g = rpc(&mut ws, "group.create", json!({"name":"Updates"})).await;
    let id = g["group_id"].as_str().unwrap();
    let dir = host.dir.clone();
    let command = || {
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .env("HITCH_HOME", dir.path())
            .cwd(dir.path())
            .arg("--json")
    };
    let mut write = ManagedChild::spawn(
        command().args(["room", "post", id, "--file", "-", "--kind", "status"]),
    )
    .unwrap();
    write
        .take_stdin()
        .unwrap()
        .write_all(b"first")
        .await
        .unwrap();
    let out = write
        .wait_with_output_timeout(Duration::from_secs(5))
        .await
        .unwrap();
    assert!(out.status.success());
    let first: Value = serde_json::from_slice(&out.stdout).unwrap();
    drop(ws);
    host.shutdown().await;
    // Aborting the in-process listener leaves upgraded sockets alive.
    let mut daemon = ManagedChild::spawn(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .env("HITCH_HOME", dir.path())
            .env("HOME", dir.path())
            .env("USERPROFILE", dir.path())
            .env("HITCH_DISABLE_PATH_HYDRATION", "1")
            .args(["daemon", "--listen", "127.0.0.1:0"]),
    )
    .unwrap();
    let mut startup = tokio::io::BufReader::new(daemon.take_stdout().unwrap()).lines();
    assert!(
        timeout(Duration::from_secs(5), startup.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .starts_with("hitchd listening on ")
    );
    let mut watch = ManagedChild::spawn(command().args([
        "group",
        "messages",
        id,
        "--watch",
        "--limit",
        "1",
        "--timeout",
        "4s",
    ]))
    .unwrap();
    let mut lines = tokio::io::BufReader::new(watch.take_stdout().unwrap()).lines();
    let read = |s: String| serde_json::from_str::<Value>(&s).unwrap();
    let row = read(lines.next_line().await.unwrap().unwrap());
    assert_eq!(row["body_md"], "first");
    assert_eq!(row["message_id"], first["message_id"]);
    let other = handoff::node_with_tui().await;
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    assert_ne!(config.node_id, other.node);
    config.listen_addr = other.addr.to_string();
    config.save_atomic(&home).unwrap();
    // Forced shutdown can leave discovery behind on some platforms.
    std::fs::remove_file(dir.path().join("runtime.json")).unwrap();
    daemon.terminate().await.unwrap();
    tokio::time::sleep(Duration::from_millis(550)).await;
    let state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_enabled_for_test();
    let host = Server::bind(dir, state).await;
    let second = cli_workspace::cli(
        &host,
        &[
            "room",
            "post",
            id,
            "--kind",
            "question",
            "--reply-to",
            first["message_id"].as_str().unwrap(),
            "second",
        ],
    )
    .await;
    let row = read(lines.next_line().await.unwrap().unwrap());
    assert_eq!(row["message_id"], second["message_id"], "{row}");
    assert_eq!(row["reply_to_id"], first["message_id"]);
    assert_eq!(row["seq"], 2);
    let end = read(lines.next_line().await.unwrap().unwrap());
    assert_eq!(end["error"]["code"], "TIMEOUT");
    assert_eq!(watch.wait().await.unwrap().code(), Some(124));
}

#[path = "../../../hitchd-storage/migrations/mod.rs"]
mod migrations;

#[tokio::test]
async fn rooms_v16_upgrade_keeps_history_and_cursor_on_reopen() {
    use hitchd_storage::{SecretRedactor, Storage};
    let dir = tempfile::tempdir().unwrap();
    let db = rusqlite::Connection::open(dir.path().join("state.sqlite")).unwrap();
    for sql in &migrations::MIGRATIONS[..16] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch("PRAGMA user_version=16;
        INSERT INTO bot_groups(group_id,name,description,created_at_ms) VALUES('g','Legacy','keep',1);
        INSERT INTO bot_group_messages(message_id,group_id,sender_kind,sender_id,sender_name,body_md,origin_node_id,created_at_ms)
            VALUES('m','g','human','owner','Owner','legacy','remote',2);").unwrap();
    {
        let store = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        store
            .transaction(|tx| {
                tx.execute(
                    "INSERT INTO bot_group_sync_cursors VALUES('remote','g',2,'m')",
                    [],
                )?;
                Ok(())
            })
            .unwrap();
    }
    let _store = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))
            .unwrap(),
        19
    );
    let row = db.query_row(
        "SELECT description,reply_mode,max_root_turns,paused,message_kind,seq,body_md,c.message_id
         FROM bot_groups JOIN bot_group_messages m USING(group_id)
         JOIN bot_group_sync_cursors c USING(group_id)",
        [],
        |r| Ok((
            r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, u32>(2)?,
            r.get::<_, bool>(3)?, r.get::<_, String>(4)?, r.get::<_, i64>(5)?,
            r.get::<_, String>(6)?, r.get::<_, String>(7)?,
        )),
    ).unwrap();
    assert_eq!(
        row,
        (
            "keep".into(),
            "all".into(),
            12,
            false,
            "message".into(),
            1,
            "legacy".into(),
            "m".into()
        )
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_confirmed_hold_survives_reopen_and_retires_offline_origins() {
    let a = handoff::node_with_tui().await;
    let b = handoff::node_with_tui().await;
    let mut owner = a.connect().await;
    let mut remote = b.connect().await;
    mesh::pair(&mut remote, &a).await;
    let room = rpc(&mut owner, "group.create", json!({"name":"Empty"})).await;
    let id: GroupId = serde_json::from_value(room["group_id"].clone()).unwrap();
    until(|| !b.hub.storage.list_groups(Some(&id)).unwrap().is_empty()).await;
    rpc(
        &mut remote,
        "group.post_message",
        json!({"group_id":id,"body_md":"old batch"}),
    )
    .await;
    until(|| messages(&a, &id).len() == 1).await;
    rpc(
        &mut owner,
        "group.update",
        json!({"group_id":id,"paused":true}),
    )
    .await;
    drop(owner);
    drop(remote);
    let _offline = b.shutdown().await;
    let dir = a.shutdown().await;
    let state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_enabled_for_test();
    let a = Server::bind(dir, state).await;
    let mut owner = a.connect().await;
    for paused in [false, true, false] {
        let g = rpc(
            &mut owner,
            "group.update",
            json!({"group_id":id,"paused":paused}),
        )
        .await;
        assert_eq!(g["paused"], paused);
    }
}

#[tokio::test]
async fn rooms_confirmed_hold_reclaims_lost_release() {
    let a = handoff::node_with_tui().await;
    let mut owner = a.connect().await;
    let room = rpc(&mut owner, "group.create", json!({"name":"Idle"})).await;
    let id = room["group_id"].as_str().unwrap();
    let root = rpc(
        &mut owner,
        "group.post_message",
        json!({"group_id":id,"body_md":"old"}),
    )
    .await;
    let key = root["message_id"].as_str().unwrap();
    a.hub.storage.transaction(|tx| {
        tx.execute("INSERT INTO bot_group_root_turns(group_id,root_id,turns) VALUES(?,?,1)", [id, key])?;
        tx.execute("INSERT INTO bot_group_reservations(group_id,root_id,trigger_id,bot_id,host_node_id,via)
            VALUES(?,?,?,'removed',?,'[]')",[id, key, key, &a.node])?;
        Ok(())
    }).unwrap();
    rpc(
        &mut owner,
        "group.update",
        json!({"group_id":id,"paused":true}),
    )
    .await;
    let row = a
        .hub
        .storage
        .transaction(|tx| {
            Ok(tx.query_row(
                "SELECT turns,active FROM bot_group_reservations
             JOIN bot_group_root_turns USING(group_id,root_id)",
                [],
                |r| Ok((r.get::<_, u32>(0)?, r.get::<_, bool>(1)?)),
            )?)
        })
        .unwrap();
    assert_eq!(row, (1, false));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_review_explicit_mentions() {
    let a = handoff::node_with_tui().await;
    let mut ws = a.connect().await;
    let mut ids = vec![];
    for slug in ["scout", "alpha"] {
        let bot = rpc(
            &mut ws,
            "bot.create",
            json!({"name":slug,"slug":slug,"adapter":{"slot":"codex"}}),
        )
        .await;
        ids.push(bot["bot_id"].clone());
    }
    let g = rpc(
        &mut ws,
        "group.create",
        json!({"name":"Team","members":["scout","alpha"]}),
    )
    .await;
    let post = cli_workspace::cli(
        &a,
        &[
            "room",
            "post",
            "Team",
            "--mention",
            "Scout",
            "--mention",
            "scout, alpha",
            "--kind",
            "status",
            "check",
        ],
    )
    .await;
    assert_eq!(post["mentions"], json!(ids));
    let post = |key: &str| json!({"group_id":g["group_id"], "mentions":[key], "body_md":"check", "message_kind":"status"});
    for key in ["@All", "@Everyone"] {
        assert_eq!(
            rpc(&mut ws, "group.post_message", post(key)).await["mentions"],
            json!(["all"])
        );
    }
    assert_eq!(
        call(&mut ws, "group.post_message", post("  ")).await["error"]["code"],
        -32602
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rooms_review_hold_after_concurrent_default_removal() {
    let a = node("alpha", &Recorder::default()).await;
    let mut ws = a.connect().await;
    let g = rpc(&mut ws,"group.create",json!({"name":"Team","members":["alpha"],"default_bot_id":"alpha","reply_mode":"default_bot"})).await;
    let id = g["group_id"].as_str().unwrap();
    // Independent LWW keys can leave a member tombstone ahead of the room metadata.
    a.hub
        .storage
        .transaction(|tx| {
            assert_eq!(
                tx.execute(
                    "UPDATE bot_group_members SET deleted=1 WHERE group_id=? AND member_id='alpha'",
                    [id]
                )?,
                1
            );
            Ok(())
        })
        .unwrap();
    let stale = rpc(&mut ws, "group.get", json!({"group_id":id})).await;
    assert_eq!(stale["members"], json!([]));
    assert_eq!(stale["default_bot_id"], "alpha");
    for p in [
        json!({"group_id":id,"reply_mode":"default_bot"}),
        json!({"group_id":id,"default_bot_id":"alpha"}),
    ] {
        assert_eq!(call(&mut ws, "group.update", p).await["error"]["code"], 404);
    }
    let held = rpc(
        &mut ws,
        "group.update",
        json!({"group_id":id,"paused":true}),
    )
    .await;
    assert_eq!(held["paused"], true);
    assert!(held["default_bot_id"].is_null());
    assert_eq!(held["reply_mode"], "mentions");
    assert_eq!(
        rpc(&mut ws, "group.get", json!({"group_id":id})).await,
        held
    );
}

fn request() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p4_goal_authority_races_replay_and_task_dag() {
    let a = node("alpha", &Recorder::default()).await;
    let b = node("beta", &Recorder::default()).await;
    mesh::pair(&mut b.connect().await, &a).await;
    let mut host = a.connect().await;
    let mut remote = b.connect().await;
    let g = rpc(
        &mut host,
        "group.create",
        json!({"name":"Team","members":["alpha"]}),
    )
    .await;
    let id = &g["group_id"];
    until(|| !b.hub.storage.list_groups(None).unwrap().is_empty()).await;
    let mut updates = b.connect().await;
    let set = json!({"group_id":id,"expected_revision":0,"goal_md":"ship","request_id":request()});
    let mut other = set.clone();
    other["request_id"] = json!(request());
    let (left, right) = tokio::join!(
        call(&mut host, "group.goal_set", other),
        call(&mut remote, "group.goal_set", set.clone())
    );
    let (won, lost) = if left.get("result").is_some() {
        (left, right)
    } else {
        (right, left)
    };
    assert_eq!(won["result"]["revision"], 1, "{won}");
    assert_eq!(lost["error"]["code"], 409, "{lost}");
    loop {
        let event = next(&mut updates).await;
        if event["method"] == "event.group_goal_updated" {
            assert_eq!(event["params"], json!({"group_id":id}));
            break;
        }
    }
    assert_eq!(
        rpc(&mut remote, "group.goal_get", json!({"group_id":id})).await,
        won["result"]
    );
    let add = json!({"group_id":id,"title":"Build","expected_revision":0,"request_id":request()});
    let task = rpc(&mut remote, "group.task_add", add.clone()).await;
    assert_eq!(
        rpc(&mut host, "group.task_list", json!({"group_id":id})).await,
        json!([task])
    );
    assert_eq!(rpc(&mut remote, "group.task_add", add.clone()).await, task);
    let mut conflict = add;
    conflict["title"] = json!("different");
    assert_eq!(
        call(&mut remote, "group.task_add", conflict).await["error"]["code"],
        409
    );
    let t = &task["task_id"];
    let next=rpc(&mut remote,"group.task_add",json!({"group_id":id,"title":"Test","deps":[t],"expected_revision":0,"request_id":request()})).await;
    for dep in [next["task_id"].clone(), json!("missing"), t.clone()] {
        assert_eq!(call(&mut remote,"group.task_update",json!({"group_id":id,"task_id":t,"expected_revision":1,"deps":[dep],"request_id":request()})).await["error"]["code"],-32602);
    }
    let assign = |bot: &str| json!({"group_id":id,"task_id":t,"expected_revision":1,"assignee_bot_id":bot,"request_id":request()});
    assert_eq!(
        call(&mut remote, "group.task_assign", assign("beta")).await["error"]["code"],
        -32602
    );
    assert_eq!(
        rpc(&mut remote, "group.task_assign", assign("alpha")).await["assignee_node_id"],
        a.node
    );
    assert_eq!(
        cli_workspace::cli(&b, &["group", "goal", "show", "Team"]).await["goal_md"],
        "ship"
    );
    assert_eq!(
        cli_workspace::cli(&b, &["room", "task", "list", "Team"])
            .await
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let db = rusqlite::Connection::open(b.dir.path().join("state.sqlite")).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM room_goals", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        0
    );
    rpc(
        &mut host,
        "group.remove_member",
        json!({"group_id":id,"bot_id":"alpha"}),
    )
    .await;
    assert_eq!(
        call(&mut remote, "group.task_update", json!({
            "group_id":id,"task_id":t,"title":"stale","expected_revision":2,"request_id":request()
        })).await["error"]["code"],
        -32602
    );
    let cancelled = rpc(
        &mut remote,
        "group.task_cancel",
        json!({"group_id":id,"task_id":t,"expected_revision":2,"request_id":request()}),
    )
    .await;
    assert_eq!(cancelled["status"], "cancelled");
}

async fn register_test_key(ws: &mut Client, server: &Server, key: &str) {
    rpc(ws, "node.builtin_pi_providers_put", json!({
        "target_node_id":server.node,"expected_revision":1,
        "providers":[{"name":"acme","base_url":"https://api.acme.invalid/v1","api":"openai-completions","has_api_key":false,"models":["model-v1"]}],
        "api_keys":{"acme":key}
    })).await;
}

#[tokio::test]
async fn p4_routine_dynamic_secret_blocks_execution_preserves_stop() {
    let log = Recorder::default();
    let a = node("alpha", &log).await;
    let mut ws = a.connect().await;
    let key = "fixture-key-later";
    let create = json!({"bot":"alpha","name":"Check","prompt":key,"schedule_kind":"every","schedule_expr":"3600","request_id":request()});
    let r = rpc(&mut ws, "bot.routine_create", create.clone()).await;
    register_test_key(&mut ws, &a, key).await;
    let command = || json!({"bot":"alpha","routine_id":r["routine_id"],"request_id":request()});
    assert_eq!(
        call(&mut ws, "bot.routine_run", command()).await["error"]["code"],
        409
    );
    let get = rpc(
        &mut ws,
        "bot.routine_get",
        json!({"bot":"alpha","routine_id":r["routine_id"]}),
    )
    .await;
    assert_eq!(get["last_status"], "failed");
    for reply in [
        get,
        rpc(&mut ws, "bot.routine_list", json!({"bot":"alpha"})).await,
        rpc(&mut ws, "bot.routine_create", create).await,
        rpc(&mut ws, "bot.routine_pause", command()).await,
        rpc(&mut ws, "bot.routine_delete", command()).await,
    ] {
        assert!(!reply.to_string().contains(key));
    }
    assert!(log.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn p4_routine_rechecks_name_and_prompt_after_loading_home_environment() {
    for (name, prompt) in [
        ("Check", "fixture-env-value"),
        ("fixture-env-value", "hello"),
    ] {
        let log = Recorder::default();
        let a = node("alpha", &log).await;
        let mut ws = a.connect().await;
        let r=rpc(&mut ws,"bot.routine_create",json!({"bot":"alpha","name":name,"prompt":prompt,"schedule_kind":"every","schedule_expr":"3600","request_id":request()})).await;
        let home = a.hub.storage.list_threads().unwrap().pop().unwrap();
        let root = std::path::PathBuf::from(home.workspace_path.unwrap());
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join(".env"), "API_KEY=fixture-env-value\n").unwrap();
        let reply = call(
            &mut ws,
            "bot.routine_run",
            json!({"bot":"alpha","routine_id":r["routine_id"],"request_id":request()}),
        )
        .await;
        assert_eq!(reply["error"]["code"], 409, "{reply}");
        assert!(log.0.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn p4_routine_turn_id_avoids_fixed_secret_collision() {
    let a = node("alpha", &Recorder::default()).await;
    let mut ws = a.connect().await;
    let r=rpc(&mut ws,"bot.routine_create",json!({"bot":"alpha","name":"Check","prompt":"hello","schedule_kind":"every","schedule_expr":"3600","request_id":request()})).await;
    register_test_key(&mut ws, &a, "routine").await;
    let reply = rpc(
        &mut ws,
        "bot.routine_run",
        json!({"bot":"alpha","routine_id":r["routine_id"],"request_id":request()}),
    )
    .await;
    assert!(reply["turn_id"].is_string());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p4_routine_host_manual_replay_hold_quota() {
    let log = Recorder::default();
    let a = node("alpha", &log).await;
    let b = node("beta", &Recorder::default()).await;
    let mut ws = b.connect().await;
    mesh::pair(&mut ws, &a).await;
    until(|| b.hub.storage.list_bots().unwrap().len() == 2).await;
    let p = json!({"bot":"alpha","name":"Check","prompt":"run check","schedule_kind":"every","schedule_expr":"3600","request_id":request()});
    let mut updates = b.connect().await;
    let r = rpc(&mut ws, "bot.routine_create", p.clone()).await;
    loop {
        let event = next(&mut updates).await;
        if event["method"] == "event.bot_routine_updated" {
            assert_eq!(
                event["params"],
                json!({"bot_id":"alpha","routine_id":r["routine_id"]})
            );
            break;
        }
    }
    assert_eq!(r["missed_policy"], "skip");
    assert_eq!(r["host_node_id"], a.node);
    assert_eq!(rpc(&mut ws, "bot.routine_create", p).await, r);
    let id = r["routine_id"].as_str().unwrap();
    let command = || json!({"bot":"alpha","routine_id":id,"request_id":request()});
    let run = command();
    let first = rpc(&mut ws, "bot.routine_run", run.clone()).await;
    assert!(first["turn_id"].is_string(), "{first}");
    assert_eq!(rpc(&mut ws, "bot.routine_run", run).await, first);
    until(|| log.0.lock().unwrap().len() == 1).await;
    assert_eq!(
        rpc(&mut ws, "bot.routine_pause", command()).await["paused"],
        true
    );
    let blocked = command();
    assert_eq!(
        call(&mut ws, "bot.routine_run", blocked.clone()).await["error"]["code"],
        409
    );
    assert_eq!(
        cli_workspace::cli(&b, &["bot", "routines", "resume", "alpha", id]).await["paused"],
        false
    );
    assert_eq!(
        call(&mut ws, "bot.routine_run", blocked).await["error"]["code"],
        409
    );
    let mut host = a.connect().await;
    rpc(&mut host, "bot.sleep", json!({"bot_id":"alpha"})).await;
    assert_eq!(
        call(&mut ws, "bot.routine_run", command()).await["error"]["code"],
        409
    );
    rpc(&mut host, "bot.wake", json!({"bot_id":"alpha"})).await;
    rpc(
        &mut host,
        "node.settings_patch",
        json!({"target_node_id":a.node,"expected_revision":1,"patch":{"daily_api_cap_usd":1.0}}),
    )
    .await;
    let today = humantime::format_rfc3339_seconds(std::time::SystemTime::now()).to_string();
    a.hub
        .storage
        .record_api_cost(&today[..10], &AdapterKind::Codex, "test", 1, 1, 2.0)
        .unwrap();
    assert_eq!(
        call(&mut ws, "bot.routine_run", command()).await["error"]["code"],
        429
    );
    assert_eq!(log.0.lock().unwrap().len(), 1);
    let latest = rpc(
        &mut ws,
        "bot.routine_get",
        json!({"bot":"alpha","routine_id":id}),
    )
    .await;
    assert_eq!(latest["last_status"], "failed");
    assert_eq!(latest["last_error"], "DailyBudgetReached");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p4_routine_reopen_skip_coalesce_and_duplicate_slot() {
    let log = Recorder::default();
    let a = node("alpha", &log).await;
    for policy in ["skip", "coalesce_latest"] {
        rpc(&mut a.connect().await,"bot.routine_create",json!({"bot":"alpha","name":policy,"prompt":policy,"schedule_kind":"at","schedule_expr":"4102444800000","missed_policy":policy,"request_id":request()})).await;
    }
    let mut dir = a.shutdown().await;
    let db = rusqlite::Connection::open(dir.path().join("state.sqlite")).unwrap();
    for enabled in [false, true, true] {
        db.execute(
            "UPDATE bot_routines SET schedule_expr='1000',next_run_at_utc_ms=1000,enabled=1",
            [],
        )
        .unwrap();
        let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
        if !enabled {
            state = state.with_bots_disabled_for_test();
        }
        state.spawner = Arc::new(log.clone());
        let server = Server::bind(dir, state).await;
        if enabled {
            until(|| {
                db.query_row(
                    "SELECT count(*) FROM bot_routines WHERE next_run_at_utc_ms IS NOT NULL",
                    [],
                    |r| r.get::<_, u32>(0),
                )
                .unwrap()
                    == 0
            })
            .await;
            until(|| !log.0.lock().unwrap().is_empty()).await;
            assert_eq!(
                db.query_row(
                    "SELECT routine_id,scheduled_at_utc_ms FROM bot_routine_runs",
                    [],
                    |r| r.get::<_, i64>(1)
                )
                .unwrap(),
                1000
            );
        } else {
            assert_eq!(
                call(
                    &mut server.connect().await,
                    "bot.routine_list",
                    json!({"bot":"alpha"})
                )
                .await["error"]["code"],
                -32004
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM bot_routine_runs", [], |r| r
                    .get::<_, u32>(0))
                    .unwrap(),
                0
            );
        }
        dir = server.shutdown().await;
    }
    assert_eq!(
        db.query_row("SELECT count(*) FROM bot_routine_runs", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        1
    );
    let prompts = log.0.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("coalesce_latest"));
}

#[tokio::test]
async fn p4_task_feedback_is_a_projection_not_a_second_dispatch() {
    let a = node("alpha", &Recorder::default()).await;
    let mut ws = a.connect().await;
    let room = rpc(&mut ws, "group.create", json!({"name":"Tasks","members":["alpha"]})).await;
    let id = &room["group_id"];
    let parent = rpc(&mut ws, "thread.create", a.create_params()).await;
    let db = rusqlite::Connection::open(a.dir.path().join("state.sqlite")).unwrap();
    db.execute("INSERT INTO orchestration_tasks(parent_thread_id,task_id,deps_json,spec,node_id,dispatch_id,run_id,status,hold,retry_at) VALUES(?,'t','[]','{}',?,'d','r','dispatched',1,9223372036854775807)",rusqlite::params![parent["thread_id"].as_str(),a.node]).unwrap();
    db.execute("INSERT INTO worker_runs(run_id,thread_id,node_id,adapter_json,depth,status,created_at_ms,updated_at_ms)
        VALUES('r','worker','exec','{}',1,'waiting_reply',1,1)",[]).unwrap();
    db.execute(
        "INSERT INTO worker_gates(run_id,content_id,card) VALUES('r','c','private text')",
        [],
    )
    .unwrap();
    db.execute("INSERT INTO worker_deliveries(run_id,parent_thread_id,task_id,delivery)
        VALUES('r',?,'t',json_object('artifact',json_object('artifact_id','a'),'worktree_path_ref','private text'))",[parent["thread_id"].as_str()]).unwrap();
    let add = json!({"group_id":id,"title":"Review","linked_task_id":"t","linked_run_id":"r","expected_revision":0,"request_id":request()});
    let t = rpc(&mut ws, "group.task_add", add.clone()).await;
    assert_eq!(t["status"], "dispatched");
    assert_eq!(
        db.query_row(
            "SELECT status FROM tickets WHERE ticket_id=? AND group_id=?",
            rusqlite::params![t["task_id"].as_str(), id.as_str()],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "in_progress"
    );
    assert_eq!(t["artifact_id"], "a");
    assert_eq!(t["gate_pending"], true);
    assert!(!t.to_string().contains("private text"));
    db.execute(
        "UPDATE worker_gates SET answer='private text' WHERE run_id='r'",
        [],
    )
    .unwrap();
    let dependent=rpc(&mut ws,"group.task_add",json!({"group_id":id,"title":"Merge","deps":[t["task_id"]],"expected_revision":0,"request_id":request()})).await;
    assert_eq!(dependent["status"], "blocked");
    db.execute(
        "UPDATE orchestration_tasks SET run_id='retry',status='ready',attempt=2 WHERE run_id='r'",
        [],
    )
    .unwrap();
    assert_eq!(rpc(&mut ws, "group.task_add", add).await, t);
    for _ in 0..2 {
        db.execute("UPDATE orchestration_tasks SET status='succeeded',reason='private text' WHERE run_id='retry'",[]).unwrap();
        let page = rpc(&mut ws, "group.task_list", json!({"group_id":id})).await;
        assert_eq!(page[0]["revision"], 3);
        assert_eq!(page[0]["linked_run_id"], "retry");
        assert_eq!(page[0]["status"], "succeeded");
        assert_eq!(page[1]["status"], "ready");
        assert_eq!(page[1]["revision"], 2);
        assert_eq!(page[0]["gate_pending"], false);
        assert!(!page.to_string().contains("private text"));
    }
    assert_eq!(
        db.query_row(
            "SELECT count(DISTINCT host_seq) FROM ticket_events",
            [],
            |r| r.get::<_, u32>(0)
        )
        .unwrap(),
        5
    );
    let renamed = rpc(&mut ws, "group.task_update", json!({
        "group_id":id,"task_id":t["task_id"],"expected_revision":3,"title":"Reviewed","request_id":request()
    })).await;
    assert_eq!(renamed["title"],"Reviewed");
    assert_eq!(renamed["status"],"succeeded");
    let assigned = rpc(&mut ws,"group.task_assign", json!({
        "group_id":id,"task_id":t["task_id"],"expected_revision":4,"assignee_bot_id":"alpha","request_id":request()
    })).await;
    assert_eq!(assigned["linked_run_id"],"retry");
    assert_eq!(assigned["status"],"succeeded");
    assert_eq!(assigned["assignee_bot_id"],"alpha");
    assert_eq!(
        db.query_row("SELECT count(*) FROM orchestration_tasks", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p4_cli_edits_replay_across_reopen_and_delete() {
    use cli_workspace::cli;
    let log = Recorder::default();
    let a = node("alpha", &log).await;
    let mut ws = a.connect().await;
    rpc(
        &mut ws,
        "group.create",
        json!({"name":"Team","members":["alpha"]}),
    )
    .await;
    let key = request();
    let set = [
        "group",
        "goal",
        "set",
        "Team",
        "Ship",
        "--expected-revision",
        "0",
        "--request-id",
        &key,
    ];
    let goal = cli(&a, &set).await;
    assert_eq!(goal["request_id"], key);
    assert_eq!(goal["revision"], 1);
    let cleared = cli(
        &a,
        &["room", "goal", "clear", "Team", "--expected-revision", "1"],
    )
    .await;
    assert_eq!(cleared["revision"], 2);
    assert_eq!(cleared["goal_md"], "");
    let task = cli(&a, &["group", "task", "add", "Team", "--title", "Build"]).await;
    let t = task["task_id"].as_str().unwrap();
    let assigned = cli(
        &a,
        &[
            "room",
            "task",
            "assign",
            "Team",
            t,
            "alpha",
            "--expected-revision",
            "1",
        ],
    )
    .await;
    assert_eq!(assigned["assignee_node_id"], a.node);
    until(|| log.0.lock().unwrap().len() == 1).await;
    assert!(log.0.lock().unwrap()[0].contains(t));
    assert!(log.0.lock().unwrap()[0].contains("Build"));
    let update = cli(
        &a,
        &[
            "room",
            "task",
            "update",
            "Team",
            t,
            "--expected-revision",
            "2",
            "--title",
            "Test",
        ],
    )
    .await;
    assert_eq!(update["title"], "Test");
    assert_eq!(
        cli(
            &a,
            &[
                "room",
                "task",
                "cancel",
                "Team",
                t,
                "--expected-revision",
                "3"
            ]
        )
        .await["status"],
        "cancelled"
    );
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    let mut child = ManagedChild::spawn(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .env("HITCH_HOME", a.dir.path())
            .cwd(a.dir.path())
            .args([
                "bot",
                "routines",
                "create",
                "alpha",
                "--name",
                "Check",
                "--kind",
                "cron",
                "--expr",
                "0 10 * * *",
                "--timezone",
                "+08:00",
                "--file",
                "-",
                "--json",
            ]),
    )
    .unwrap();
    let mut stdin = child.take_stdin().unwrap();
    stdin.write_all(b"check").await.unwrap();
    drop(stdin);
    let out = child
        .wait_with_output_timeout(Duration::from_secs(8))
        .await
        .unwrap();
    assert!(out.status.success());
    let r: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(r["prompt"], "check");
    let id = r["routine_id"].as_str().unwrap();
    assert_eq!(
        cli(&a, &["bot", "routine", "list", "alpha"]).await[0]["name"],
        "Check"
    );
    assert_eq!(
        cli(
            &a,
            &[
                "bot",
                "routine",
                "update",
                "alpha",
                id,
                "--expr",
                "30 10 * * *",
                "--expected-revision",
                "1"
            ]
        )
        .await["revision"],
        2
    );
    assert_eq!(
        cli(&a, &["bot", "routine", "show", "alpha", id, "--full"]).await["schedule_expr"],
        "30 10 * * *"
    );
    assert_eq!(
        cli(&a, &["bot", "routine", "pause", "alpha", id]).await["paused"],
        true
    );
    assert_eq!(
        cli(&a, &["bot", "routine", "resume", "alpha", id]).await["paused"],
        false
    );
    let key = request();
    let run = ["bot", "routine", "run", "alpha", id, "--request-id", &key];
    let result = cli(&a, &run).await;
    assert!(result["turn_id"].is_string());
    until(|| log.0.lock().unwrap().len() == 2).await;
    assert!(log.0.lock().unwrap()[1].ends_with("check"));
    drop(ws);
    let dir = a.shutdown().await;
    let db = rusqlite::Connection::open(dir.path().join("state.sqlite")).unwrap();
    db.execute(
        "DELETE FROM thread_events WHERE turn_id=? AND event_kind='turn_completed'",
        [result["turn_id"].as_str()],
    )
    .unwrap();
    db.execute(
        "UPDATE threads SET status='running' WHERE thread_id=?",
        [result["thread_id"].as_str()],
    )
    .unwrap();
    db.execute(
        "UPDATE bot_routine_runs SET status='running' WHERE turn_id=?",
        [result["turn_id"].as_str()],
    )
    .unwrap();
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    state.spawner = Arc::new(log.clone());
    let reopened = Server::bind(dir, state).await;
    assert!(
        reopened
            .hub
            .storage
            .list_turn_continuations(None)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        db.query_row(
            "SELECT status FROM bot_routine_runs WHERE turn_id=?",
            [result["turn_id"].as_str()],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "failed"
    );
    assert_eq!(cli(&reopened, &run).await, result);
    assert_eq!(cli(&reopened, &set).await, goal);
    assert_eq!(
        cli(&reopened, &["room", "goal", "show", "Team"]).await["revision"],
        2
    );
    let prompts = log.0.lock().unwrap().clone();
    assert_eq!(prompts.len(), 2);
    assert_eq!(prompts.iter().filter(|p| p.ends_with("check")).count(), 1);
    assert_eq!(prompts.iter().filter(|p| p.contains(t)).count(), 1);
    assert_eq!(
        cli(&reopened, &["bot", "routine", "delete", "alpha", id]).await["enabled"],
        false
    );
    assert_eq!(
        cli(&reopened, &["bot", "routine", "list", "alpha"]).await,
        json!([])
    );
}

#[tokio::test]
async fn routine_update_requires_a_change_before_sending() {
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    let a = node("alpha", &Recorder::default()).await;
    let mut ws = a.connect().await;
    let params = json!({"bot":"alpha","name":"Check","prompt":"check","schedule_kind":"every","schedule_expr":"60","request_id":request()});
    let r = rpc(&mut ws, "bot.routine_create", params).await;
    let id = r["routine_id"].as_str().unwrap();
    for alias in ["routine", "routines"] {
        let status = spawn_and_capture(
            ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
                .cwd(a.dir.path())
                .env("HITCH_HOME", a.dir.path())
                .args([
                    "bot",
                    alias,
                    "update",
                    "alpha",
                    id,
                    "--expected-revision",
                    "1",
                    "--json",
                ]),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert_eq!(status.status.code(), Some(2));
        let error: Value = serde_json::from_slice(&status.stdout).unwrap();
        assert_eq!(error["error"]["code"], "USAGE");
    }
    let current = rpc(
        &mut ws,
        "bot.routine_get",
        json!({"bot":"alpha","routine_id":id}),
    )
    .await;
    assert_eq!(current, r);
}

#[tokio::test]
async fn planning_upgrade_registers_provider_keys_before_import() {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let db = rusqlite::Connection::open(home.state_sqlite()).unwrap();
    for sql in &migrations::MIGRATIONS[..18] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch("PRAGMA user_version=18;
        INSERT INTO bot_groups(group_id,name,created_at_ms) VALUES('g','Group',1);
        INSERT INTO room_goal_tasks VALUES('legacy','g','keep','sample-future-provider-key','ready',NULL,NULL,'[]',NULL,NULL,NULL,1,1,1)").unwrap();
    std::fs::create_dir_all(home.builtin_pi_agent_dir()).unwrap();
    std::fs::write(
        home.builtin_pi_agent_dir().join("models.json"),
        r#"{"providers":{"test":{"apiKey":"sample-future-provider-key"}}}"#,
    )
    .unwrap();
    let _state = GatewayState::open(home).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT description_md FROM tickets WHERE ticket_id='legacy'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "[REDACTED]"
    );
}

#[tokio::test]
async fn ticket_room_status_no_wakeup() {
    let recorder = Recorder::default();
    let host = node("alpha", &recorder).await;
    let mut ws = host.connect().await;
    let room = rpc(
        &mut ws,
        "group.create",
        json!({"name":"Tickets","members":["alpha"],"reply_mode":"all"}),
    )
    .await;
    use tickets::write;
    let id = &room["group_id"];
    let peer = mesh::bot_node().await;
    let mut remote = peer.connect().await;
    mesh::pair(&mut remote, &host).await;
    until(|| !peer.hub.storage.list_groups(None).unwrap().is_empty()).await;
    let p = json!({"host_node_id":peer.node,"group_id":id,"request_id":request(),"title":"@alpha audit"});
    let t = rpc(&mut remote, "ticket.create", p.clone()).await;
    assert_eq!(t["host_node_id"], host.node);
    assert_eq!(rpc(&mut remote, "ticket.create", p).await, t);
    let t = rpc(
        &mut remote,
        "ticket.comment",
        write(&t, json!({"body_md":"silent"})),
    )
    .await;
    let t = rpc(
        &mut remote,
        "ticket.block",
        write(&t, json!({"reason":"decision_gate: deploy?"})),
    )
    .await;
    rpc(
        &mut ws,
        "inbox.resolve_proposal",
        json!({"action":"approve","proposal_id":t["active_proposal_id"]}),
    )
    .await;
    let t = rpc(&mut ws, "ticket.get", json!({"ticket_id":t["ticket_id"]})).await;
    let t = rpc(
        &mut ws,
        "ticket.assign",
        write(
            &t["ticket"],
            json!({"assignee_kind":"human","assignee_node_id":host.node,"assignee_id":host.node}),
        ),
    )
    .await;
    let t = rpc(
        &mut remote,
        "ticket.transfer",
        write(
            &t,
            json!({"assignee_kind":"human","assignee_node_id":peer.node,"assignee_id":peer.node}),
        ),
    )
    .await;
    let t = rpc(&mut remote, "ticket.claim", write(&t, json!({}))).await;
    let mut t = rpc(&mut remote, "ticket.start", write(&t, json!({}))).await;
    for verdict in ["rejected", "rejected", "rejected", "approved"] {
        if t["block_kind"] == "rework_exhausted" {
            rpc(
                &mut ws,
                "inbox.resolve_proposal",
                json!({"action":"approve","proposal_id":t["active_proposal_id"]}),
            )
            .await;
            let detail = rpc(
                &mut remote,
                "ticket.get",
                json!({"ticket_id": t["ticket_id"]}),
            )
            .await;
            t = rpc(
                &mut remote,
                "ticket.claim",
                write(&detail["ticket"], json!({})),
            )
            .await;
            t = rpc(&mut remote, "ticket.start", write(&t, json!({}))).await;
        }
        let review =
            json!({"reviewer_kind":"human","reviewer_id":host.node,"reviewer_node_id":host.node});
        t = rpc(&mut remote, "ticket.submit_review", write(&t, review)).await;
        t = rpc(
            &mut ws,
            "ticket.review",
            write(&t, json!({"verdict":verdict})),
        )
        .await;
    }
    let t = rpc(&mut ws, "ticket.reopen", write(&t, json!({}))).await;
    rpc(&mut ws, "ticket.cancel", write(&t, json!({}))).await;
    let cards = rpc(&mut ws, "group.list_messages", json!({"group_id":id})).await;
    let expected = [
        "created",
        "decision_gate",
        "in_review",
        "rework",
        "in_review",
        "rework",
        "in_review",
        "rework_exhausted",
        "in_review",
        "done",
        "cancelled",
    ];
    assert_eq!(cards.as_array().unwrap().len(), expected.len(), "{cards}");
    for (i, label) in expected.iter().enumerate() {
        assert_eq!(cards[i]["message_kind"], "status");
        assert!(cards[i]["body_md"].as_str().unwrap().contains(label));
        assert_eq!(cards[i]["origin_node_id"], host.node);
    }
    assert!(recorder.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn ticket_disabled_bots_do_not_publish_room_status() {
    let recorder = Recorder::default();
    let host = node("alpha", &recorder).await;
    let mut ws = host.connect().await;
    let room = rpc(
        &mut ws,
        "group.create",
        json!({"name":"Tickets","members":["alpha"],"reply_mode":"all"}),
    )
    .await;
    let id = GroupId(room["group_id"].as_str().unwrap().into());
    let t = tickets::claimed(&mut ws, json!({"group_id":id})).await;
    let messages = |s: &Server| {
        s.hub
            .storage
            .group_messages_since(&id, None, 100, None)
            .unwrap()
            .messages
    };
    let before = messages(&host);
    assert_eq!(before.len(), 1);
    drop(ws);
    let dir = host.shutdown().await;
    let state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_disabled_for_test();
    let host = Server::bind(dir, state).await;
    let mut ws = host.connect().await;
    let blocked = rpc(
        &mut ws,
        "ticket.block",
        tickets::write(&t, json!({"reason":"decision_gate: ship?"})),
    )
    .await;
    assert_eq!(blocked["block_kind"], "decision_gate");
    let cancelled = rpc(
        &mut ws,
        "ticket.cancel",
        tickets::write(&blocked, json!({})),
    )
    .await;
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(messages(&host), before);
    assert!(recorder.0.lock().unwrap().is_empty());
}
