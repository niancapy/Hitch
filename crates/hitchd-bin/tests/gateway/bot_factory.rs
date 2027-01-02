use super::*;
use tool_broker::Mcp;

struct Capture(tokio::sync::mpsc::Sender<Value>, Mock);

#[async_trait]
impl EndpointSpawner for Capture {
    async fn spawn(
        &self,
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        handler: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        if config.mcp_servers.is_empty() {
            return self.1.spawn(registry, config, handler).await;
        }
        self.0.send(config.mcp_servers[0].clone()).await.unwrap();
        Mock::default().spawn(registry, config, handler).await
    }
}

type Setup = (
    Server,
    Client,
    ThreadId,
    hitchd_acp::process_cage::ManagedChild,
    Mcp,
);

pub(super) async fn setup(peer: Option<&Server>) -> Setup {
    setup_with_consult(peer, Mock::default()).await
}

async fn setup_with_consult(peer: Option<&Server>, consult: Mock) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.codex.binary_path = Some("node".into());
    config.save_atomic(&home).unwrap();
    let mut state = GatewayState::open(home)
        .unwrap()
        .with_bots_enabled_for_test();
    let (tx, mut rx) = mpsc::channel(1);
    state.spawner = Arc::new(Capture(tx, consult));
    let a = Server::bind(dir, state).await;
    let mut ws = a.connect().await;
    let mut visible = vec![a.node.clone()];
    if let Some(b) = peer {
        mesh::pair(&mut ws, b).await;
        visible.push(b.node.clone());
    }
    let thread = call(
        &mut ws,
        "thread.create",
        json!({"target_node_id":a.node,"adapter":{"slot":"codex"},
        "thread_kind":"bot_home","permission_mode":"ask","bot_id":"lead"}),
    )
    .await;
    let id: ThreadId = serde_json::from_value(thread["result"]["thread_id"].clone()).unwrap();
    let bot = call(
        &mut ws,
        "bot.upsert",
        json!({"bot_id":"lead","name":"Lead","host_node_id":a.node,
        "visible_nodes":visible,"default_profile":"default","home_thread_id":id}),
    )
    .await;
    assert_eq!(bot["result"]["bot_id"], "lead", "{bot}");
    let start = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"start"}),
    )
    .await;
    assert!(start.get("result").is_some(), "{start}");
    let (proxy, mcp) = Mcp::connect(
        &timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap(),
    );
    (a, ws, id, proxy, mcp)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_factory_approval_is_atomic_and_idempotent() {
    let (a, mut ws, _, _proxy, mut tools) = setup(None).await;
    let peer = mesh::bot_node().await;
    mesh::pair(&mut ws, &peer).await;
    let guide = tools
        .tool("capability_load", json!({"pack":"bot_factory"}))
        .await;
    assert!(guide["actions"]["propose_bot_draft"].is_object());
    let mut args = json!({"pack":"bot_factory","action":"propose_bot_draft","payload":{
        "name":"Miya","host_node_id":a.node,"default_profile":"default","default_adapter":{"slot":"codex"},
        "bindings":[{"node_id":a.node,"local_path":"/work/a"},{"node_id":peer.node,"local_path":"/work/b"}],
        "soul_md":"Maintain the repository","memory_seed":["Run checks"]
    }});
    for (field, value) in [
        ("soul_md", json!("sk-fixture123456")),
        ("memory_seed", json!(["sk-fixture123456"])),
    ] {
        let mut bad = args.clone();
        bad["payload"][field] = value;
        tools.reject("hitch_action", bad, "SecretDetected").await;
    }
    let mut bad = args.clone();
    bad["payload"]["bindings"][0]["node_id"] = json!("unpaired");
    tools.reject("hitch_action", bad, "unknown_node").await;
    let proposed = tools.tool("hitch_action", args.clone()).await;
    let list = call(&mut ws, "inbox.list_proposals", json!({})).await;
    assert_eq!(list["result"].as_array().unwrap().len(), 1);
    assert_eq!(list["result"][0]["proposal_id"], proposed["proposal_id"]);
    assert_eq!(
        list["result"][0]["draft"]["bindings"][0]["workspace_strategy"],
        "git_worktree"
    );
    let approve = json!({"proposal_id":proposed["proposal_id"],"action":"approve","overrides":{"name":"Editor"}});
    let mut unsafe_override = approve.clone();
    unsafe_override["overrides"]["soul_md"] = json!("sk-fixture123456");
    let failure = call(&mut ws, "inbox.resolve_proposal", unsafe_override).await;
    assert_eq!(failure["error"]["message"], "SecretDetected");
    let mut other = a.connect().await;
    let (one, two) = tokio::join!(
        call(&mut ws, "inbox.resolve_proposal", approve.clone()),
        call(&mut other, "inbox.resolve_proposal", approve)
    );
    assert_eq!(one["result"]["status"], "approved", "{one}");
    assert_eq!(one["result"]["result"], two["result"]["result"], "{two}");
    assert_ne!(
        one["result"]["already_resolved"],
        two["result"]["already_resolved"]
    );
    let result = &one["result"]["result"];
    let bot: BotId = serde_json::from_value(result["bot_id"].clone()).unwrap();
    let db = &a.hub.storage;
    let created = db.get_bot(&bot).unwrap().unwrap();
    assert_eq!(created.name, "Editor");
    assert_eq!(
        created.visible_nodes,
        vec![NodeId(a.node.clone()), NodeId(peer.node.clone())]
    );
    let home = db
        .get_thread(&created.home_thread_id.unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(home.bot_id.as_ref(), Some(&bot));
    let project = home.project_id.unwrap();
    assert_eq!(db.list_mounts(Some(&project)).unwrap().len(), 2);
    assert_eq!(db.list_bot_device_bindings(&bot).unwrap().len(), 2);
    assert_eq!(
        db.list_project_takeovers(Some(&project), Some(&bot))
            .unwrap()
            .len(),
        1
    );
    timeout(Duration::from_secs(6), async {
        while peer
            .hub
            .storage
            .list_project_takeovers(Some(&project), Some(&bot))
            .unwrap()
            .is_empty()
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let replicated = peer.hub.storage.list_bot_device_bindings(&bot).unwrap();
    assert_eq!(replicated.len(), 1);
    assert_eq!(replicated[0].node_id.0, a.node);
    let remote_mounts = peer.hub.storage.list_mounts(Some(&project)).unwrap();
    assert_eq!(remote_mounts.len(), 1);
    assert_eq!(remote_mounts[0].node_id.0, a.node);
    let remote_sql =
        rusqlite::Connection::open(HitchHomePaths::new(peer.dir.path()).state_sqlite()).unwrap();
    assert_eq!(
        remote_sql
            .query_row(
                "SELECT count(*) FROM mesh_oplog WHERE entity_kind='bot_binding'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        2
    );
    let history = call(&mut ws, "bot.mind_history", json!({"bot_id":bot})).await;
    let commits = history["result"]["commits"].as_array().unwrap();
    assert_eq!(commits.len(), 1);
    assert_eq!(commits[0]["message"], "mind: bootstrap bot");
    let mind = call(&mut ws, "bot.mind_get", json!({"bot_id":bot})).await;
    assert_eq!(mind["result"]["soul_md"], "Maintain the repository");
    assert!(
        mind["result"]["memory_md"]
            .as_str()
            .unwrap()
            .contains("Run checks")
    );
    let sql = rusqlite::Connection::open(HitchHomePaths::new(a.dir.path()).state_sqlite()).unwrap();
    for (kind, count) in [
        ("project", 1),
        ("mount", 2),
        ("bot", 1),
        ("bot_binding", 2),
        ("takeover", 1),
    ] {
        let actual: i64 = sql
            .query_row(
                "SELECT COUNT(*) FROM mesh_oplog WHERE entity_kind=? AND entity_id!='lead'",
                [kind],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(actual, count, "{kind}");
    }
    args["payload"]["project_name"] = json!("Fresh project");
    let proposal = tools.tool("hitch_action", args).await;
    let rejected = call(
        &mut ws,
        "inbox.resolve_proposal",
        json!({"proposal_id":proposal["proposal_id"],"action":"reject"}),
    )
    .await;
    assert_eq!(rejected["result"]["status"], "rejected");
    sql.execute(
        "UPDATE needs_you_proposals SET status='expired',result_json=NULL WHERE proposal_id=?",
        [proposal["proposal_id"].as_str().unwrap()],
    )
    .unwrap();
    let expired = call(
        &mut ws,
        "inbox.resolve_proposal",
        json!({"proposal_id":proposal["proposal_id"],"action":"approve"}),
    )
    .await;
    assert_eq!(expired["error"]["code"], 409);
    assert_eq!(expired["error"]["message"], "proposal_expired");
    assert_eq!(db.list_bots().unwrap().len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_factory_decision_returns_once_to_original_thread() {
    let (a, mut ws, id, _proxy, mut tools) = setup(None).await;
    let mut live = a.connect().await;
    let pending = tools
        .tool("needs_you", json!({"kind":"decision","title":"Release?"}))
        .await;
    assert_eq!(pending["status"], "pending_owner_decision");
    let notification = next(&mut live).await;
    assert_eq!(notification["method"], "event.proposal_updated");
    assert_eq!(notification["params"]["status"], "pending");
    let list = call(&mut ws, "inbox.list_proposals", json!({})).await;
    let gate = &list["result"][0];
    assert_eq!(gate["kind"], "decision_gate");
    assert_eq!(gate["thread_id"], json!(id));
    let params = json!({"proposal_id":pending["proposal_id"],"action":"approve","option":gate["options"][0]});
    let mut bad = params.clone();
    bad["option"] = gate["options"][1].clone();
    assert!(
        call(&mut ws, "inbox.resolve_proposal", bad)
            .await
            .get("error")
            .is_some()
    );
    for replay in [false, true] {
        let response = call(&mut ws, "inbox.resolve_proposal", params.clone()).await;
        assert_eq!(response["result"]["already_resolved"], replay, "{response}");
    }
    let events = a.hub.storage.query_events_after(&id, 0, None).unwrap();
    let receipts: Vec<_> = events
        .iter()
        .filter(|e| e.payload["proposal_id"] == pending["proposal_id"])
        .collect();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].payload["option"], gate["options"][0]);
    assert_eq!(next(&mut live).await["params"]["status"], "approved");
    assert_eq!(
        call(&mut ws, "inbox.list_proposals", json!({})).await["result"],
        json!([])
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_factory_rolls_back_mind_and_projections_then_retries_existing_project() {
    let (a, mut ws, _, _proxy, mut tools) = setup(None).await;
    let project = call(
        &mut ws,
        "project.upsert",
        json!({"project_id":"existing","name":"Original"}),
    )
    .await;
    assert_eq!(project["result"]["name"], "Original");
    let mount = call(
        &mut ws,
        "mount.upsert",
        json!({
            "project_id":"existing","mount_id":"original","node_id":a.node,
            "local_path":"/work/repo","strategy_kind":"read_only","role":"readonly-spec"
        }),
    )
    .await;
    assert_eq!(mount["result"]["mount_id"], "original", "{mount}");
    tools
        .tool("capability_load", json!({"pack":"bot_factory"}))
        .await;
    let args = json!({
        "pack": "bot_factory",
        "action": "propose_bot_draft",
        "payload": {
            "name": "Owner", "suggested_bot_id": "test-owner", "host_node_id": a.node,
            "project_id": "existing", "default_profile": "default", "default_adapter": {"slot": "codex"},
            "bindings": [{"node_id": a.node, "local_path": "/work/repo"}], "soul_md": "Maintain"
        }
    });
    let pending = tools.tool("hitch_action", args.clone()).await;
    let params = json!({"proposal_id":pending["proposal_id"],"action":"approve"});
    let home = HitchHomePaths::new(a.dir.path());
    let sql = rusqlite::Connection::open(home.state_sqlite()).unwrap();
    let before: i64 = sql
        .query_row("SELECT count(*) FROM mesh_oplog", [], |row| row.get(0))
        .unwrap();
    sql.execute_batch(
        "CREATE TRIGGER fail_resolution BEFORE UPDATE OF result_json ON needs_you_proposals
        BEGIN SELECT RAISE(ABORT,'simulated failure'); END;",
    )
    .unwrap();
    assert!(
        call(&mut ws, "inbox.resolve_proposal", params.clone())
            .await
            .get("error")
            .is_some()
    );
    let storage = &a.hub.storage;
    assert_eq!(storage.pending_proposals().unwrap().len(), 1);
    assert_eq!(storage.list_bots().unwrap().len(), 1);
    assert_eq!(storage.list_threads().unwrap().len(), 1);
    assert_eq!(storage.list_mounts(None).unwrap().len(), 1);
    assert_eq!(
        sql.query_row("SELECT count(*) FROM mesh_oplog", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        before
    );
    assert!(!home.mind_dir().join("bots/test-owner").exists());
    sql.execute_batch("DROP TRIGGER fail_resolution").unwrap();
    let reply = call(&mut ws, "inbox.resolve_proposal", params).await;
    assert_eq!(
        reply["result"]["result"]["project_id"], "existing",
        "{reply}"
    );
    assert_eq!(storage.list_projects().unwrap().len(), 1);
    assert_eq!(storage.list_projects().unwrap()[0].name, "Original");
    let bindings = storage
        .list_bot_device_bindings(&BotId("test-owner".into()))
        .unwrap();
    assert_eq!(bindings[0].mount_id.0, "original");
    assert_eq!(
        bindings[0].workspace_strategy,
        WorkspaceStrategyKind::ReadOnly
    );
    assert_eq!(storage.list_mounts(None).unwrap().len(), 1);
    let mut second = args;
    second["payload"]["suggested_bot_id"] = json!("other-owner");
    tools
        .reject("hitch_action", second, "project_already_owned")
        .await;
    assert!(storage.pending_proposals().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_owner_compact_draft_from_tool_always_needs_approval() {
    let (a, mut ws, _, _proxy, mut tools) = setup(None).await;
    tools
        .tool("capability_load", json!({"pack":"bot_factory"}))
        .await;
    let result=tools.tool("hitch_action",json!({"pack":"bot_factory","action":"propose_bot_draft","payload":{"name":"Reader","offer":false,"adapter":{"slot":"codex"}}})).await;
    assert_eq!(result["status"], "pending_owner_decision", "{result}");
    assert_eq!(a.hub.storage.list_bots().unwrap().len(), 1);
    let pending = call(&mut ws, "inbox.list_proposals", json!({})).await;
    assert_eq!(pending["result"][0]["proposer_bot_id"], "lead");
    let approved = call(
        &mut ws,
        "inbox.resolve_proposal",
        json!({"proposal_id":result["proposal_id"],"action":"approve"}),
    )
    .await;
    assert_eq!(approved["result"]["status"], "approved", "{approved}");
    assert_eq!(a.hub.storage.list_bots().unwrap().len(), 2);
}

#[tokio::test]
async fn bot_consult_redacts_registered_secrets_before_local_model_input() {
    use group_chat::rpc;
    let consult = Mock {
        edit_workspace: true,
        ..Default::default()
    };
    let observed = consult.observed.clone();
    let (server, mut ws, _, _proxy, mut tools) = setup_with_consult(None, consult).await;
    let key = "fixture-consult-value";
    rpc(&mut ws, "node.builtin_pi_providers_put", json!({
        "target_node_id":server.node, "expected_revision":1, "api_keys":{"test":key},
        "providers":[{"name":"test","base_url":"http://localhost","api":"test","models":[],"has_api_key":false}]
    })).await;
    let reviewer = rpc(
        &mut ws,
        "bot.create",
        json!({
            "name":"Reviewer","adapter":{"slot":"codex"},"visible_nodes":[server.node]
        }),
    )
    .await;
    tools
        .tool("capability_load", json!({"pack":"bot_consult"}))
        .await;
    let answer = tools
        .tool(
            "hitch_action",
            json!({
                "pack":"bot_consult","action":"bot_consult",
                "payload":{"bot":reviewer["bot_id"],"text":format!("review {key} now")}
            }),
        )
        .await;
    assert_eq!(answer["final_text"], "done");
    rpc(
        &mut ws,
        "bot.send",
        json!({
            "bot":reviewer["bot_id"], "mode":"consult", "text":format!("owner {key} now")
        }),
    )
    .await;
    group_chat::until(|| {
        observed
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.starts_with("Read-only consultation."))
            .count()
            == 2
    })
    .await;
    let prompts = observed.lock().unwrap();
    let inputs: Vec<_> = prompts
        .iter()
        .filter(|s| s.starts_with("Read-only consultation."))
        .collect();
    assert_eq!(inputs.len(), 2);
    assert!(!inputs[0].contains(key));
    assert!(inputs[0].ends_with("review [REDACTED] now"));
    assert!(!inputs[1].contains(key));
    assert!(inputs[1].ends_with("owner [REDACTED] now"));
}

#[tokio::test]
async fn collaboration_skills_bot_packs() {
    let (_a, mut ws, _thread, _proxy, mut tools) = setup(None).await;
    for (pack, action) in [
        ("skills", "skill_read"),
        ("room_goal", "goal_set"),
        ("bot_consult", "bot_consult"),
    ] {
        let guide = tools.tool("capability_load", json!({"pack":pack})).await;
        assert!(guide["actions"][action].is_object(), "{guide}");
    }
    let read = tools
        .tool(
            "hitch_action",
            json!({"pack":"skills","action":"skill_read","payload":{"name":"hitch-bots"}}),
        )
        .await;
    assert!(read["content"].as_str().unwrap().contains("bot_consult"));
    let g = call(&mut ws, "group.create", json!({"name":"outside"})).await["result"]["group_id"]
        .clone();
    tools
        .reject(
            "hitch_action",
            json!({"pack":"room_goal","action":"goal_get","payload":{"group_id":g}}),
            "not_room_member",
        )
        .await;
    tools.reject("hitch_action",json!({"pack":"bot_consult","action":"bot_consult","payload":{"bot":"lead","text":"loop"}}),"consult_forbidden").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn collaboration_skills_bot_remote_consult_and_goal() {
    use group_chat::rpc;
    let b = handoff::node_with_tui().await;
    let (a, mut ws, _, _p, mut tools) = setup(Some(&b)).await;
    let mut remote = b.connect().await;
    let target = rpc(
        &mut remote,
        "bot.create",
        json!({"name":"Reviewer","adapter":{"slot":"codex"},"visible_nodes":[a.node,b.node]}),
    )
    .await;
    let id = BotId(target["bot_id"].as_str().unwrap().into());
    timeout(Duration::from_secs(6), async {
        while a.state.bots().get_bot(&id).unwrap().is_none()
            || b.state
                .bots()
                .get_bot(&BotId("lead".into()))
                .unwrap()
                .is_none()
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    for pack in ["room_goal", "bot_consult"] {
        tools.tool("capability_load", json!({"pack":pack})).await;
    }
    let question =
        json!({"pack":"bot_consult","action":"bot_consult","payload":{"bot":id,"text":"check"}});
    assert_eq!(
        tools.tool("hitch_action", question.clone()).await["final_text"],
        "done"
    );
    let room = rpc(
        &mut remote,
        "group.create",
        json!({"name":"Goal","bot_id":"lead"}),
    )
    .await;
    let group = &room["group_id"];
    timeout(Duration::from_secs(6),async{
        while call(&mut ws,"group.get",json!({"group_id":group})).await["result"]["members"][0]["member_id"]!="lead" {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.unwrap();
    let set = json!({"pack":"room_goal","action":"goal_set","payload":{"group_id":group,"goal_md":"verify","request_id":uuid::Uuid::new_v4().to_string(),"expected_revision":0}});
    assert_eq!(tools.tool("hitch_action", set.clone()).await["revision"], 1);
    assert_eq!(tools.tool("hitch_action", set.clone()).await["revision"], 1);
    let mut stale = set;
    stale["payload"]["request_id"] = json!(uuid::Uuid::new_v4().to_string());
    tools
        .reject("hitch_action", stale, "revision_conflict")
        .await;
    assert_eq!(
        rpc(&mut remote, "group.goal_get", json!({"group_id":group})).await["goal_md"],
        "verify"
    );
    rpc(
        &mut remote,
        "bot.update",
        json!({"bot":id,"visible_nodes":[b.node]}),
    )
    .await;
    tools
        .reject("hitch_action", question, "consult_forbidden")
        .await;
}
