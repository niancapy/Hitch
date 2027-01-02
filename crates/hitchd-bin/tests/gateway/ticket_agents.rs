use super::*;
use group_chat::rpc;
use tickets::write;
use uuid::Uuid;

async fn host(dir: Arc<TempDir>) -> (Server, Turns) {
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_enabled_for_test();
    let (tx, rx) = mpsc::unbounded_channel();
    state.spawner = Arc::new(Capture(tx));
    (Server::bind(dir, state).await, rx)
}

async fn bot(ws: &mut Client, name: &str, model: &str) -> Value {
    rpc(
        ws,
        "bot.create",
        json!({"name":name,"adapter":{"slot":"codex"},"model":model}),
    )
    .await
}

fn create() -> Value {
    json!({"title":"Repair queue","acceptance_md":"Restart exactly once","request_id":Uuid::new_v4().to_string()})
}

fn assign(b: &Value) -> Value {
    json!({"assignee_kind":"bot","assignee_id":b["bot_id"],"assignee_node_id":b["host_node_id"]})
}

fn reviewer(b: &Value) -> Value {
    json!({"reviewer_kind":"bot","reviewer_id":b["bot_id"],"reviewer_node_id":b["host_node_id"]})
}

fn action(name: &str, payload: Value) -> Value {
    json!({"pack":"ticket","action":format!("ticket_{name}"),"payload":payload})
}

async fn denied(m: &mut Mcp, name: &str, args: Value, code: i64) {
    let r = m
        .request("tools/call", json!({"name":name,"arguments":args}))
        .await;
    assert_eq!(r["isError"], true, "{r}");
    assert_eq!(r["structuredContent"]["code"], code, "{r}");
}

async fn seat(rx: &mut Turns) -> (Turn, hitchd_acp::process_cage::ManagedChild, Mcp) {
    let start = turn(rx).await;
    let (proxy, mut m) = Mcp::connect(&start.tools);
    m.tool("capability_load", json!({"pack":"ticket"})).await;
    (start, proxy, m)
}

#[tokio::test]
async fn ticket_pack_and_bound_identity() {
    let (s, _ws, _, _proxy, mut m) = bot_factory::setup(None).await;
    let tools = m.request("tools/list", json!({})).await;
    assert_eq!(tools["tools"].as_array().unwrap().len(), 7);
    assert!(tools["tools"].to_string().contains("\"ticket\""));
    m.reject(
        "hitch_action",
        action("create", create()),
        "capability_load_required",
    )
    .await;
    let guide = m.tool("capability_load", json!({"pack":"ticket"})).await;
    let actions = guide["actions"].as_object().unwrap();
    assert_eq!(actions.len(), 11);
    for name in [
        "list",
        "get",
        "create",
        "claim",
        "start",
        "comment",
        "block",
        "submit_review",
        "review",
        "transfer",
        "cancel",
    ] {
        assert!(actions[&format!("ticket_{name}")]["properties"].is_object());
    }
    for key in [
        "actor_id",
        "bot_id",
        "node_id",
        "root_id",
        "root_ticket_id",
        "depth",
        "ticket_depth",
        "visible_nodes",
        "delegation_chain",
        "seat",
    ] {
        let mut p = create();
        p[key] = json!("forge");
        denied(&mut m, "hitch_action", action("create", p), 403).await;
    }
    let mut invalid = create();
    invalid["mount_id"] = json!("outside");
    denied(&mut m, "hitch_action", action("create", invalid), 403).await;
    let t = m.tool("hitch_action", action("create", create())).await;
    assert_eq!(t["creator_kind"], "bot");
    assert_eq!(t["creator_id"], "lead");
    assert_eq!(t["creator_node_id"], s.node);
    assert_eq!(t["root_ticket_id"], t["ticket_id"]);
    assert_eq!(t["ticket_depth"], 0);
}

#[tokio::test]
async fn ticket_direct_disabled_and_child_isolation() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, start) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut m) = Mcp::connect(&start.tools);
    let list = m.request("tools/list", json!({})).await;
    let names: Vec<_> = list["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["name"].as_str()?.strip_prefix("ticket_"))
        .collect();
    assert_eq!(
        names,
        [
            "list",
            "get",
            "create",
            "update",
            "submit_review",
            "review",
            "link_run"
        ]
    );
    let t = m.tool("ticket_create", create()).await;
    assert_eq!(t["creator_kind"], "direct");
    assert_eq!(t["creator_id"], id);
    let t = m
        .tool("ticket_update", write(&t, json!({"title":"Link"})))
        .await;
    assert_eq!(t["title"], "Link");
    denied(
        &mut m,
        "ticket_submit_review",
        write(
            &t,
            json!({"reviewer_kind":"bot","reviewer_id":"x","reviewer_node_id":server.node}),
        ),
        -32004,
    )
    .await;
    denied(&mut m, "ticket_list", json!({"depth":1}), 403).await;
    let run = m.tool("worker_spawn", task("one")).await;
    let child = turn(&mut rx).await;
    let (_c, mut reporter) = Mcp::connect(&child.tools);
    let child_tools = reporter.request("tools/list", json!({})).await;
    assert_eq!(
        child_tools["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["worker_ask", "worker_done"]
    );
    denied(
        &mut reporter,
        "ticket_create",
        json!({"depth":0,"parent_thread_id":id}),
        403,
    )
    .await;
    let mut link = write(&t, json!({"linked_run_id":run["run_id"]}));
    link["linked_parent_thread_id"] = json!("other");
    denied(&mut m, "ticket_link_run", link, 403).await;
    let linked = m
        .tool(
            "ticket_link_run",
            write(&t, json!({"linked_orch_task_id":"one"})),
        )
        .await;
    assert_eq!(linked["linked_parent_thread_id"], id);
    assert_eq!(linked["linked_run_id"], run["run_id"]);
    child.finish.send(()).unwrap();
    start.finish.send(()).unwrap();
}

#[tokio::test]
async fn ticket_blind_review_firewall_rework_and_private_history() {
    let (s, mut rx) = host(m4::fixture(false)).await;
    let mut ws = s.connect().await;
    handoff::mount(&s, "source").await;
    let a = bot(&mut ws, "Builder", "gpt-5.1").await;
    let b = bot(&mut ws, "Twin", "gpt-5.2").await;
    let c = bot(&mut ws, "Auditor", "claude-sonnet-4").await;
    for (i, actor) in [&a, &b, &c].iter().enumerate() {
        rpc(
            &mut ws,
            "bot.binding_upsert",
            json!({
                "binding_id":format!("audit{i}"), "bot_id":actor["bot_id"], "mount_id":"source",
                "preferred_adapter":{"slot":"codex"}
            }),
        )
        .await;
    }
    let mut p = create();
    p["mount_id"] = json!("source");
    p["verify_commands"] = json!(["git status"]);
    p["description_md"] = json!(format!("secret sk-fixture123456 {}", "文".repeat(4000)));
    let mut t = rpc(&mut ws, "ticket.create", p).await;
    t = rpc(&mut ws, "ticket.assign", write(&t, assign(&a))).await;
    for i in 1..=3 {
        let (exec, _proxy, mut m) = seat(&mut rx).await;
        assert!(exec.prompt.contains("Repair queue"));
        m.reject(
            "mind_write",
            json!({"op":"update_soul","content":"forge"}),
            "ReadOnly",
        )
        .await;
        denied(
            &mut m,
            "hitch_action",
            action("review", write(&t, json!({"verdict":"approved"}))),
            403,
        )
        .await;
        if i == 1 {
            t = m
                .tool("hitch_action", action("claim", write(&t, json!({}))))
                .await;
        }
        t = m
            .tool("hitch_action", action("start", write(&t, json!({}))))
            .await;
        t = m
            .tool(
                "hitch_action",
                action(
                    "comment",
                    write(&t, json!({"body_md":"PRIVATE_EXECUTION_NOTES"})),
                ),
            )
            .await;
        for invalid in [&a, &b] {
            denied(
                &mut m,
                "hitch_action",
                action("submit_review", write(&t, reviewer(invalid))),
                409,
            )
            .await;
        }
        t = m
            .tool(
                "hitch_action",
                action("submit_review", write(&t, reviewer(&c))),
            )
            .await;
        exec.finish.send(()).unwrap();
        let (review, _proxy, mut m) = seat(&mut rx).await;
        assert!(
            review.prompt.contains("Restart exactly once")
                && review.prompt.contains("Repair queue")
        );
        assert!(review.prompt.len() <= 8192);
        let tree = t["latest_verify_receipt"]["git_tree_oid"].as_str().unwrap();
        assert!(!tree.is_empty() && review.prompt.contains(tree));
        for text in [
            "PRIVATE_EXECUTION_NOTES",
            "sk-fixture",
            "<bot_mind>",
            "<hitch_skills>",
            "prior findings",
        ] {
            assert!(!review.prompt.contains(text), "{text}");
        }
        denied(&mut m, "hitch_action", action("create", create()), 403).await;
        denied(
            &mut m,
            "hitch_action",
            action("transfer", write(&t, assign(&c))),
            403,
        )
        .await;
        let detail = m
            .tool(
                "hitch_action",
                action("get", json!({"ticket_id":t["ticket_id"]})),
            )
            .await;
        assert!(!detail.to_string().contains("prior findings"));
        assert!(detail["reviews"].is_null());
        t = m
            .tool(
                "hitch_action",
                action(
                    "review",
                    write(
                        &t,
                        json!({"verdict":"rejected","findings_md":"prior findings","p1_count":1}),
                    ),
                ),
            )
            .await;
        review.finish.send(()).unwrap();
        assert_eq!(t["rework_count"], i);
    }
    assert_eq!(t["block_kind"], "rework_exhausted");
    let owner = rpc(&mut ws, "ticket.get", json!({"ticket_id":t["ticket_id"]})).await;
    assert_eq!(owner["ticket"]["status"], "blocked");
    assert!(owner["ticket"]["active_proposal_id"].is_string());
    assert_eq!(
        rpc(&mut ws, "inbox.list_proposals", json!({})).await[0]["proposal_id"],
        owner["ticket"]["active_proposal_id"]
    );
    for b in [a, c] {
        let home = ThreadId(b["home_thread_id"].as_str().unwrap().into());
        assert!(subscribe(&mut ws, &home, 0).await.is_empty());
    }
    let seats: Vec<_> = s
        .hub
        .storage
        .list_threads()
        .unwrap()
        .into_iter()
        .filter(|t| t.thread_id.0.starts_with("room_seat_"))
        .collect();
    assert_eq!(seats.len(), 2);
    let public = rpc(&mut ws, "thread.list", json!({})).await;
    for t in seats {
        assert!(!public.to_string().contains(&t.thread_id.0));
        assert_eq!(
            call(
                &mut ws,
                "thread.subscribe",
                json!({"thread_id":t.thread_id,"after_seq":0})
            )
            .await["error"]["code"],
            404
        );
    }
}

fn wake_status(s: &Server, t: &Value) -> String {
    s.hub
        .storage
        .transaction(|tx| {
            Ok(tx.query_row(
                "SELECT coalesce((SELECT status FROM ticket_wakeups
              WHERE ticket_id=? ORDER BY event_seq DESC LIMIT 1),'missing')",
                [t["ticket_id"].as_str().unwrap()],
                |r| r.get(0),
            )?)
        })
        .unwrap()
}

#[tokio::test]
async fn ticket_pending_recovery_hold_and_duplicate_delivery() {
    let (s, mut rx) = host(m4::fixture(false)).await;
    let mut ws = s.connect().await;
    let a = bot(&mut ws, "Builder", "gpt").await;
    rpc(&mut ws, "bot.sleep", json!({"bot_id":a["bot_id"]})).await;
    let parent = rpc(&mut ws, "ticket.create", create()).await;
    let mut p = create();
    p["deps"] = json!([parent["ticket_id"]]);
    let t = rpc(&mut ws, "ticket.create", p).await;
    let t = rpc(&mut ws, "ticket.assign", write(&t, assign(&a))).await;
    assert_eq!(t["status"], "blocked");
    rpc(&mut ws, "ticket.close", write(&parent, json!({}))).await;
    let t = rpc(&mut ws, "ticket.get", json!({"ticket_id":t["ticket_id"]})).await["ticket"].clone();
    assert_eq!(t["status"], "open");
    assert_eq!(wake_status(&s, &t), "pending");
    let held = rpc(
        &mut ws,
        "ticket.hold_set",
        write(&t, json!({"paused":true})),
    )
    .await;
    rpc(&mut ws, "bot.wake", json!({"bot_id":a["bot_id"]})).await;
    assert!(rx.try_recv().is_err());
    drop(ws);
    let (s, mut rx) = host(s.shutdown().await).await;
    let mut ws = s.connect().await;
    assert!(
        timeout(Duration::from_millis(250), rx.recv())
            .await
            .is_err()
    );
    assert_eq!(wake_status(&s, &t), "pending");
    rpc(
        &mut ws,
        "ticket.hold_set",
        write(&held, json!({"paused":false})),
    )
    .await;
    let exec = turn(&mut rx).await;
    assert!(exec.prompt.contains("Restart exactly once"));
    exec.finish.send(()).unwrap();
    assert_eq!(wake_status(&s, &t), "delivered");
    s.hub
        .storage
        .transaction(|tx| {
            tx.execute(
                "UPDATE ticket_wakeups SET status='pending',retry_at_ms=0",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    drop(ws);
    let (s, mut rx) = host(s.shutdown().await).await;
    assert!(timeout(Duration::from_secs(1), rx.recv()).await.is_err());
    assert_eq!(wake_status(&s, &t), "delivered");
}

#[tokio::test]
async fn ticket_agent_transfer_chain_depth_budget_and_hold() {
    let (s, mut rx) = host(m4::fixture(false)).await;
    let mut ws = s.connect().await;
    let a = bot(&mut ws, "Builder", "gpt").await;
    let b = bot(&mut ws, "Tester", "other").await;
    let c = bot(&mut ws, "Last", "third").await;
    let t = rpc(&mut ws, "ticket.create", create()).await;
    let root = rpc(&mut ws, "ticket.assign", write(&t, assign(&a))).await;
    let (first, _p, mut m) = seat(&mut rx).await;
    denied(&mut m, "hitch_action", action("create", create()), 403).await;
    let mut sub = create();
    sub["parent_ticket_id"] = root["ticket_id"].clone();
    let sub = m.tool("hitch_action", action("create", sub)).await;
    let transfer = action("transfer", write(&root, assign(&b)));
    let t = m.tool("hitch_action", transfer.clone()).await;
    assert_eq!(m.tool("hitch_action", transfer).await, t);
    denied(
        &mut m,
        "hitch_action",
        action("transfer", write(&root, assign(&c))),
        403,
    )
    .await;
    first.finish.send(()).unwrap();
    let (second, _p, mut m) = seat(&mut rx).await;
    denied(
        &mut m,
        "hitch_action",
        action("transfer", write(&t, assign(&a))),
        409,
    )
    .await;
    let held = rpc(
        &mut ws,
        "ticket.hold_set",
        write(&t, json!({"paused":true})),
    )
    .await;
    denied(
        &mut m,
        "hitch_action",
        action("claim", write(&held, json!({}))),
        409,
    )
    .await;
    second.finish.send(()).unwrap();
    let mut root = rpc(
        &mut ws,
        "ticket.hold_set",
        write(&held, json!({"paused":false})),
    )
    .await;
    let sub = rpc(&mut ws, "ticket.assign", write(&sub, assign(&b))).await;
    let (third, _p, mut m) = seat(&mut rx).await;
    let mut p = create();
    p["parent_ticket_id"] = sub["ticket_id"].clone();
    let last = m.tool("hitch_action", action("create", p)).await;
    assert_eq!(last["ticket_depth"], 2);
    assert_eq!(last["root_ticket_id"], root["ticket_id"]);
    third.finish.send(()).unwrap();
    let last = rpc(&mut ws, "ticket.assign", write(&last, assign(&c))).await;
    let (fourth, _p, mut m) = seat(&mut rx).await;
    let mut p = create();
    p["parent_ticket_id"] = last["ticket_id"].clone();
    denied(&mut m, "hitch_action", action("create", p), 409).await;
    denied(
        &mut m,
        "hitch_action",
        action("reopen", write(&last, json!({}))),
        403,
    )
    .await;
    fourth.finish.send(()).unwrap();
    rpc(&mut ws, "bot.sleep", json!({"bot_id":b["bot_id"]})).await;
    for _ in 4..24 {
        root = rpc(&mut ws, "ticket.close", write(&root, json!({}))).await;
        root = rpc(&mut ws, "ticket.reopen", write(&root, json!({}))).await;
    }
    let budget = rpc(
        &mut ws,
        "ticket.get",
        json!({"ticket_id":root["ticket_id"]}),
    )
    .await;
    assert_eq!(budget["budget"]["hops_used"], 24);
    root = rpc(&mut ws, "ticket.close", write(&root, json!({}))).await;
    assert_eq!(
        call(&mut ws, "ticket.reopen", write(&root, json!({}))).await["error"]["code"],
        409
    );
}

#[tokio::test]
async fn ticket_remote_wake_after_reconnect_and_authenticated_bot_action() {
    let (a, _rx) = host(m4::fixture(false)).await;
    let (b, mut other) = host(m4::fixture(false)).await;
    let mut ws = a.connect().await;
    mesh::pair(&mut ws, &b).await;
    let mut owner = b.connect().await;
    let auditor=rpc(&mut owner,"bot.create",json!({"name":"Auditor","adapter":{"slot":"codex"},"model":"claude-4","visible_nodes":[a.node,b.node]})).await;
    let worker=rpc(&mut ws,"bot.create",json!({"name":"Remote","model":"gpt-5","adapter":{"slot":"codex"},"visible_nodes":[a.node,b.node]})).await;
    let id = BotId(worker["bot_id"].as_str().unwrap().into());
    timeout(Duration::from_secs(5), async {
        while b.hub.storage.get_bot(&id).unwrap().is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    handoff::mount(&b, "source").await;
    for actor in [&worker, &auditor] {
        rpc(
            &mut owner,
            "bot.binding_upsert",
            json!({
                "bot_id":actor["bot_id"], "mount_id":"source",
                "preferred_adapter":{"slot":"codex"}
            }),
        )
        .await;
    }
    drop(ws);
    let dir = a.shutdown().await;
    let mut request = create();
    request["mount_id"] = json!("source");
    let t = rpc(&mut owner, "ticket.create", request).await;
    let t = rpc(&mut owner, "ticket.assign", write(&t, assign(&worker))).await;
    assert_eq!(wake_status(&b, &t), "pending");
    let (a, mut rx) = host(dir).await;
    let (exec, _p, mut m) = seat(&mut rx).await;
    assert_eq!(wake_status(&a, &t), "missing");
    let claim = m
        .tool("hitch_action", action("claim", write(&t, json!({}))))
        .await;
    assert_eq!(claim["assignee_node_id"], a.node);
    assert_eq!(claim["claimed_by_id"], worker["bot_id"]);
    assert_eq!(claim["host_node_id"], b.node);
    let started = m
        .tool("hitch_action", action("start", write(&claim, json!({}))))
        .await;
    let submitted = m
        .tool(
            "hitch_action",
            action("submit_review", write(&started, reviewer(&auditor))),
        )
        .await;
    assert_eq!(submitted["status"], "in_review");
    exec.finish.send(()).unwrap();
    let (review, _r, mut tools) = seat(&mut other).await;
    assert!(review.prompt.contains("Restart exactly once"));
    let approve = action("review", write(&submitted, json!({"verdict":"approved"})));
    let resolved = tools.tool("hitch_action", approve.clone()).await;
    assert_eq!(tools.tool("hitch_action", approve).await, resolved);
    assert!(resolved["creator_id"].is_null());
    assert_eq!(resolved["status"], "done");
    review.finish.send(()).unwrap();
    let page = rpc(&mut owner, "thread.list", json!({})).await;
    assert!(!page.to_string().contains("room_seat_"));
    assert_eq!(wake_status(&b, &t), "delivered");
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn ticket_direct_executor_cannot_use_unproven_same_engine_reviewer() {
    let (s, mut rx) = host(m4::fixture(false)).await;
    let mut ws = s.connect().await;
    let twin = bot(&mut ws, "Twin", "gpt-5").await;
    let (_, start) = root(&s, &mut rx, &mut ws).await;
    let (_p, mut m) = Mcp::connect(&start.tools);
    let t = m.tool("ticket_create", create()).await;
    assert_eq!(t["require_heterogeneous_review"], true);
    denied(
        &mut m,
        "ticket_submit_review",
        write(&t, reviewer(&twin)),
        409,
    )
    .await;
    start.finish.send(()).unwrap();
}

#[tokio::test]
async fn ticket_direct_review_is_bound_to_designated_thread() {
    let (s, mut rx) = node(m4::fixture(false)).await;
    let mut ws = s.connect().await;
    let id = rpc(&mut ws, "thread.create", s.create_params()).await["thread_id"].clone();
    let other = rpc(&mut ws, "thread.create", s.create_params()).await["thread_id"].clone();
    let pin =
        |id: &Value, model: &str| json!({"thread_id":id,"adapter":{"slot":"codex"},"model":model});
    rpc(&mut ws, "thread.set_model", pin(&id, "gpt-5.1")).await;
    rpc(&mut ws, "thread.set_model", pin(&other, "gpt-5.2")).await;
    rpc(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"execute"}),
    )
    .await;
    let start = turn(&mut rx).await;
    let (_p, mut m) = Mcp::connect(&start.tools);
    let t = m.tool("ticket_create", create()).await;
    let nomination = json!({"reviewer_kind":"human","reviewer_id":other,"reviewer_node_id":s.node});
    denied(
        &mut m,
        "ticket_submit_review",
        write(&t, nomination.clone()),
        409,
    )
    .await;
    rpc(&mut ws, "thread.set_model", pin(&other, "claude-4")).await;
    rpc(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":other,"text":"review"}),
    )
    .await;
    let review = turn(&mut rx).await;
    let (_r, mut reviewer) = Mcp::connect(&review.tools);
    let t = m.tool("ticket_submit_review", write(&t, nomination)).await;
    assert_eq!(t["assignee_id"], id);
    let p = write(&t, json!({"verdict":"approved"}));
    denied(&mut m, "ticket_review", p.clone(), 409).await;
    assert_eq!(reviewer.tool("ticket_review", p).await["status"], "done");
    start.finish.send(()).unwrap();
    review.finish.send(()).unwrap();
}

#[tokio::test]
async fn ticket_paused_room_does_not_run_or_echo_status() {
    let (s, mut rx) = host(m4::fixture(false)).await;
    let mut ws = s.connect().await;
    let a = bot(&mut ws, "Builder", "gpt").await;
    let room=rpc(&mut ws,"group.create",json!({"name":"Team","members":[a["bot_id"]],"default_bot_id":a["bot_id"],"reply_mode":"default_bot"})).await;
    rpc(&mut ws, "bot.sleep", json!({"bot_id":a["bot_id"]})).await;
    let mut p = create();
    p["group_id"] = room["group_id"].clone();
    let t = rpc(&mut ws, "ticket.create", p).await;
    let t = rpc(&mut ws, "ticket.assign", write(&t, assign(&a))).await;
    rpc(
        &mut ws,
        "group.update",
        json!({"group_id":room["group_id"],"paused":true}),
    )
    .await;
    rpc(&mut ws, "bot.wake", json!({"bot_id":a["bot_id"]})).await;
    assert!(
        timeout(Duration::from_millis(1250), rx.recv())
            .await
            .is_err()
    );
    assert_ne!(wake_status(&s, &t), "delivered");
    let rows = rpc(
        &mut ws,
        "group.list_messages",
        json!({"group_id":room["group_id"]}),
    )
    .await;
    assert_eq!(
        rows.as_array()
            .unwrap()
            .iter()
            .filter(|v| v["message_kind"] == "status"
                && v["body_md"].as_str().unwrap().contains("Repair queue"))
            .count(),
        1
    );
}

#[tokio::test]
async fn ticket_pi_extension_uses_the_direct_catalog() {
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    let (s, mut rx) = node(m4::fixture(false)).await;
    let (_, start) = root(&s, &mut rx, &mut s.connect().await).await;
    let script = r#"
        import register from './runtime-assets/pi-extensions/hitchd-agent-tools.ts';
        const tools = new Map();
        await register({registerTool: tool => tools.set(tool.name, tool)});
        const tickets = [...tools.keys()].filter(n => n.startsWith('ticket_'));
        const reply = await tools.get('ticket_list').execute('list',{});
        console.log(JSON.stringify({tickets,items:reply.details}));
    "#;
    let cmd = ManagedCommandSpec::new("node")
        .cwd(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .args(["--input-type=module", "-e", script])
        .env(
            "HITCH_TOOL_BROKER_URL",
            start.tools["args"][2].as_str().unwrap(),
        )
        .env(
            "HITCH_TOOL_BROKER_TOKEN",
            start.tools["env"][0]["value"].as_str().unwrap(),
        );
    let observed = spawn_and_capture(cmd, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(observed.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&observed.stdout).unwrap(),
        json!({"tickets":["ticket_list","ticket_get","ticket_create","ticket_update","ticket_submit_review","ticket_review","ticket_link_run"],"items":[]})
    );
    start.finish.send(()).unwrap();
}

#[tokio::test]
async fn ticket_remote_mount_and_visibility_cannot_be_forged() {
    let b = mesh::bot_node().await;
    let (a, _, _, _p, mut m) = bot_factory::setup(Some(&b)).await;
    let mut owner = b.connect().await;
    timeout(Duration::from_secs(5), async {
        while b
            .hub
            .storage
            .get_bot(&BotId("lead".into()))
            .unwrap()
            .is_none()
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    m.tool("capability_load", json!({"pack":"ticket"})).await;
    let mut p = create();
    p["host_node_id"] = json!(b.node);
    let t = m.tool("hitch_action", action("create", p.clone())).await;
    assert_eq!(t["creator_node_id"], a.node);
    assert_eq!(t["creator_id"], "lead");
    p["request_id"] = json!(Uuid::new_v4().to_string());
    p["mount_id"] = json!("forbidden");
    denied(&mut m, "hitch_action", action("create", p.clone()), 403).await;
    let hidden = rpc(&mut owner, "ticket.create", p).await;
    denied(
        &mut m,
        "hitch_action",
        action(
            "get",
            json!({"host_node_id":b.node,"ticket_id":hidden["ticket_id"]}),
        ),
        403,
    )
    .await;
    let rows = m
        .tool(
            "hitch_action",
            action("list", json!({"host_node_id":b.node})),
        )
        .await;
    assert_eq!(rows, json!([t]));
    let first = m
        .tool(
            "hitch_action",
            action("list", json!({"host_node_id":b.node,"limit":1})),
        )
        .await;
    assert_eq!(first, rows);
    denied(
        &mut m,
        "hitch_action",
        action("claim", write(&t, json!({"host_node_id":b.node}))),
        409,
    )
    .await;
    let fresh = rpc(&mut owner, "ticket.create", create()).await;
    let claimed = m
        .tool(
            "hitch_action",
            action("claim", write(&fresh, json!({"host_node_id":b.node}))),
        )
        .await;
    let target = bot(&mut owner, "Private", "other").await;
    let mut args = write(&claimed, assign(&target));
    args["host_node_id"] = json!(b.node);
    denied(&mut m, "hitch_action", action("transfer", args), 403).await;
}

#[tokio::test]
async fn ticket_hold_committed_before_admission_stops_the_prompt() {
    let (s, mut rx) = host(m4::fixture(false)).await;
    let mut ws = s.connect().await;
    let a = bot(&mut ws, "Builder", "gpt").await;
    let t = rpc(&mut ws, "ticket.create", create()).await;
    // Force Hold between the final context read and admission without racing the scheduler.
    s.hub
        .storage
        .transaction(|tx| {
            tx.execute_batch(
                "CREATE TEMP TRIGGER hold_at_admission AFTER INSERT ON main.threads
            WHEN NEW.thread_id LIKE 'room_seat_ticket_%' BEGIN
            UPDATE ticket_root_budgets SET paused=1;
            END;",
            )?;
            Ok(())
        })
        .unwrap();
    rpc(&mut ws, "ticket.assign", write(&t, assign(&a))).await;
    timeout(Duration::from_secs(5), async {
        while !s
            .hub
            .storage
            .ticket(&TicketId(t["ticket_id"].as_str().unwrap().into()))
            .unwrap()
            .budget
            .paused
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(
        timeout(Duration::from_millis(300), rx.recv())
            .await
            .is_err()
    );
    assert_eq!(wake_status(&s, &t), "pending");
}
