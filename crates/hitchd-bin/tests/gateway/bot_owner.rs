use super::*;
use super::{cli_workspace::cli, handoff::node_with_tui};

async fn ok(ws: &mut Client, method: &str, params: Value) -> Value {
    let reply = call(ws, method, params).await;
    assert!(reply.get("result").is_some(), "{method} {reply}");
    reply["result"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_creation_and_approval() {
    let a = node_with_tui().await;
    let mut ws = a.connect().await;
    let create =
        json!({"name":"Helper","slug":"helper","adapter":{"slot":"codex"},"soul":"Review Rust"});
    for bad in [
        json!({"slug":"Bad/slug"}),
        json!({"soul":"sk-fixture123456"}),
        json!({"adapter":{"slot":"claude"}}),
    ] {
        let mut p = create.clone();
        p.as_object_mut()
            .unwrap()
            .extend(bad.as_object().unwrap().clone());
        assert!(call(&mut ws, "bot.create", p).await.get("error").is_some());
    }
    let mut offer = create.clone();
    offer["offer"] = json!(true);
    for action in ["reject", "approve"] {
        let pending = ok(&mut ws, "bot.create", offer.clone()).await;
        assert!(a.hub.storage.list_bots().unwrap().is_empty());
        assert!(a.hub.storage.list_threads().unwrap().is_empty());
        let p = json!({"proposal_id":pending["proposal_id"],"action":action});
        let r = ok(&mut ws, "inbox.resolve_proposal", p.clone()).await;
        let replay = ok(&mut ws, "inbox.resolve_proposal", p).await;
        assert_eq!(r["result"], replay["result"]);
        assert_eq!(replay["already_resolved"], true);
    }
    assert_eq!(a.hub.storage.list_threads().unwrap().len(), 1);
    assert!(
        call(&mut ws, "bot.create", create)
            .await
            .get("error")
            .is_some()
    );
    let bot = ok(
        &mut ws,
        "bot.create",
        json!({"name":"Second","adapter":{"slot":"codex"}}),
    )
    .await;
    assert_eq!(bot["slug"], "second");
    assert_eq!(bot["host_node_id"], a.node);
    let removed = &bot["bot_id"];
    ok(&mut ws, "bot.delete", json!({"bot_id":removed})).await;
    let replacement = ok(
        &mut ws,
        "bot.create",
        json!({"name":"Replacement","slug":removed}),
    )
    .await;
    let stale = call(&mut ws, "bot.delete", json!({"bot_id":removed})).await;
    assert_eq!(stale["error"]["code"], 404, "{stale}");
    assert_eq!(
        ok(
            &mut ws,
            "bot.get",
            json!({"bot_id":format!("@{}",removed.as_str().unwrap())})
        )
        .await["bot_id"],
        replacement["bot_id"]
    );
    assert_eq!(
        cli(&a, &["bot", "ask", "@helper", "hello"]).await["final_text"],
        "done"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_chat_and_lifecycle() {
    let a = node_with_tui().await;
    let b = node_with_tui().await;
    mesh::pair(&mut a.connect().await, &b).await;
    let bot = cli(
        &a,
        &[
            "bot",
            "create",
            "--node",
            "lab",
            "--name",
            "Helper",
            "--slug",
            "helper",
            "--adapter",
            "codex",
            "--description",
            "Reviews",
            "--soul",
            "Check code",
        ],
    )
    .await;
    assert_eq!(bot["host_node_id"], b.node);
    assert_eq!(
        cli(&a, &["bot", "list", "--node", "lab"]).await[0]["slug"],
        "helper"
    );
    assert_eq!(
        cli(&a, &["bot", "show", "helper"]).await["description"],
        "Reviews"
    );
    assert_eq!(
        cli(&a, &["bot", "update", "@helper", "--name", "Reviewer"]).await["name"],
        "Reviewer"
    );
    let id = uuid::Uuid::new_v4().to_string();
    let send = [
        "bot",
        "send",
        "@helper",
        "--wait",
        "--request-id",
        &id,
        "one",
    ];
    let first = cli(&a, &send).await;
    assert_eq!(first["final_text"], "done");
    assert_eq!(first["turn_id"], cli(&a, &send).await["turn_id"]);
    assert_eq!(first["thread_id"], bot["home_thread_id"]);
    assert_eq!(
        cli(&a, &["bot", "ask", bot["bot_id"].as_str().unwrap(), "two"]).await["final_text"],
        "done"
    );
    let consult = cli(&a, &["bot", "consult", "helper", "private consultation"]).await;
    assert_eq!(consult["final_text"], "done");
    assert_ne!(consult["thread_id"], first["thread_id"]);
    let events = b
        .hub
        .storage
        .query_events_after(
            &ThreadId(first["thread_id"].as_str().unwrap().into()),
            0,
            None,
        )
        .unwrap();
    assert!(!json!(events).to_string().contains("private consultation"));
    assert_eq!(
        events
            .iter()
            .filter(|e| e.event_kind == ThreadEventKind::UserMessage)
            .count(),
        2
    );
    assert!(a.hub.storage.list_threads().unwrap().is_empty());
    assert_eq!(
        cli(&a, &["bot", "sleep", "helper"]).await["sleep_status"],
        "sleeping"
    );
    assert_eq!(
        cli(&a, &["bot", "wake", "helper"]).await["sleep_status"],
        "awake"
    );
    assert_eq!(cli(&a, &["bot", "delete", "helper"]).await["deleted"], true);
    assert!(b.hub.storage.list_bots().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_mind_forget_blocks_reintroduction() {
    let a = node_with_tui().await;
    let b = node_with_tui().await;
    let mut ws = a.connect().await;
    mesh::pair(&mut ws, &b).await;
    ok(
        &mut ws,
        "bot.create",
        json!({"name":"Memo","target_node_id":b.node,"adapter":{"slot":"codex"}}),
    )
    .await;
    cli(&a, &["bot", "soul", "set", "memo", "Rust reviewer"]).await;
    assert_eq!(
        cli(&a, &["bot", "soul", "get", "memo"]).await["soul_md"],
        "Rust reviewer"
    );
    let fact = "Prefer green tea";
    cli(&a, &["bot", "memory", "set", "memo", fact]).await;
    assert_eq!(
        cli(&a, &["bot", "memory", "get", "memo"]).await["memory_md"],
        fact
    );
    assert_eq!(
        cli(&a, &["bot", "memory", "search", "memo", "green"]).await[0]["path"],
        "MEMORY.md"
    );
    assert_eq!(
        cli(&a, &["bot", "memory", "search", "memo", "rust"]).await[0]["path"],
        "SOUL.md"
    );
    assert!(
        !cli(&a, &["bot", "memory", "history", "memo"]).await["commits"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    cli(&a, &["bot", "memory", "forget", "memo", fact]).await;
    assert_eq!(
        cli(&a, &["bot", "memory", "search", "memo", "green"]).await,
        json!([])
    );
    for text in [fact, "sk-fixture123456"] {
        let r = call(
            &mut ws,
            "bot.mind_put",
            json!({"bot_id":"@memo","memory_md":text}),
        )
        .await;
        assert!(r.get("error").is_some(), "{r}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn offers_stay_on_target_and_duplicate_slugs_require_id() {
    let a = node_with_tui().await;
    let b = node_with_tui().await;
    let mut ws = a.connect().await;
    let mut host = b.connect().await;
    mesh::pair(&mut ws, &b).await;
    let receipt = cli(
        &a,
        &[
            "bot", "create", "--offer", "--node", "lab", "--name", "Same", "--model", "model1",
            "--effort", "high",
        ],
    )
    .await;
    assert!(b.hub.storage.list_bots().unwrap().is_empty());
    assert!(a.hub.storage.pending_proposals().unwrap().is_empty());
    let decision = json!({"proposal_id":receipt["proposal_id"],"action":"approve"});
    let approved = ok(&mut host, "inbox.resolve_proposal", decision).await;
    let id = &approved["result"]["bot_id"];
    let local = ok(&mut ws, "bot.create", json!({"name":"Same"})).await;
    let ambiguous = call(&mut ws, "bot.delete", json!({"bot_id":"@same"})).await;
    assert_eq!(ambiguous["error"]["code"], 409, "{ambiguous}");
    for candidate in [id, &local["bot_id"]] {
        assert!(
            ambiguous["error"]["message"]
                .as_str()
                .unwrap()
                .contains(candidate.as_str().unwrap())
        );
    }
    let remote = ok(&mut ws, "bot.get", json!({"bot_id":id})).await;
    assert_eq!(remote["default_model"], "model1");
    assert_eq!(remote["default_effort"], "high");
    let key = uuid::Uuid::new_v4().to_string();
    let send = json!({"bot":id,"request_id":key,"text":"hello","mode":"send"});
    let accepted = ok(&mut ws, "bot.send", send.clone()).await;
    assert_eq!(accepted["accepted"], true);
    assert_eq!(accepted, ok(&mut ws, "bot.send", send.clone()).await);
    let mut conflict = send;
    conflict["text"] = json!("changed");
    assert_eq!(
        call(&mut ws, "bot.send", conflict).await["error"]["code"],
        409
    );
    let bad = call(
        &mut ws,
        "bot.create",
        json!({"name":"Wrong","target_node_id":"unpaired"}),
    )
    .await;
    assert_eq!(bad["error"]["code"], 403);
    assert_eq!(a.hub.storage.list_threads().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bootstrap_failure_and_quota_do_not_create_partial_bots() {
    let a = node_with_tui().await;
    let mut ws = a.connect().await;
    let mind = a.dir.path().join("mind/bots");
    std::fs::create_dir_all(mind.parent().unwrap()).unwrap();
    std::fs::write(&mind, "unrelated").unwrap();
    let p = json!({"name":"Broken","adapter":{"slot":"codex"}});
    assert_eq!(
        call(&mut ws, "bot.create", p.clone()).await["error"]["code"],
        -32603
    );
    assert_eq!(std::fs::read_to_string(&mind).unwrap(), "unrelated");
    std::fs::remove_file(&mind).unwrap();
    let db = &a.hub.storage;
    db.upsert_quota_cooldown(
        &QuotaCooldownRecord {
            node_id: NodeId(a.node.clone()),
            adapter: AdapterKind::Codex,
            reset_at_ms: 4102444800000,
            reason: "test".into(),
        },
        1,
    )
    .unwrap();
    assert_eq!(
        call(&mut ws, "bot.create", p).await["error"]["message"],
        "bot_quota_exhausted"
    );
    assert!(db.list_threads().unwrap().is_empty());
    assert!(db.list_bots().unwrap().is_empty());
    assert!(db.list_projects().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_rollback_and_revocation_recheck_host_authority() {
    let a = node_with_tui().await;
    let b = node_with_tui().await;
    let mut ws = a.connect().await;
    mesh::pair(&mut ws, &b).await;
    let created = ok(
        &mut ws,
        "bot.create",
        json!({"target_node_id":b.node,"name":"Tea","soul":"original"}),
    )
    .await;
    let id = &created["bot_id"];
    let history = ok(&mut ws, "bot.mind_history", json!({"bot_id":id})).await;
    ok(
        &mut ws,
        "bot.mind_put",
        json!({"bot_id":id,"soul_md":"new"}),
    )
    .await;
    ok(
        &mut ws,
        "bot.mind_rollback",
        json!({"bot_id":id,"commit_oid":history["commits"][0]["commit_oid"]}),
    )
    .await;
    let mind = ok(&mut ws, "bot.mind_get", json!({"bot_id":id})).await;
    assert_eq!(mind["soul_md"], "original");
    revoke(&b, &a);
    for (method, p) in [
        ("bot.mind_put", json!({"bot_id":id,"soul_md":"illegal"})),
        ("bot.delete", json!({"bot_id":id})),
        (
            "thread.subscribe",
            json!({"thread_id":created["home_thread_id"],"after_seq":0}),
        ),
    ] {
        let denied = call(&mut ws, method, p).await;
        assert_eq!(denied["error"]["code"], 403, "{method}: {denied}");
    }
    assert_eq!(
        ok(&mut b.connect().await, "bot.mind_get", json!({"bot_id":id})).await,
        mind
    );
    assert!(
        !a.dir
            .path()
            .join("mind/bots")
            .join(id.as_str().unwrap())
            .exists()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn approved_offer_cannot_recreate_a_removed_mount() {
    let a = node_with_tui().await;
    handoff::mount(&a, "chosen").await;
    let mut ws = a.connect().await;
    let pending = ok(
        &mut ws,
        "bot.create",
        json!({"name":"Review","mount_id":"chosen","offer":true}),
    )
    .await;
    ok(&mut ws, "mount.delete", json!({"mount_id":"chosen"})).await;
    let denied = call(
        &mut ws,
        "inbox.resolve_proposal",
        json!({"proposal_id":pending["proposal_id"],"action":"approve"}),
    )
    .await;
    assert!(denied.get("error").is_some(), "{denied}");
    assert!(a.hub.storage.list_bots().unwrap().is_empty());
    assert!(a.hub.storage.list_mounts(None).unwrap().is_empty());
    handoff::mount(&a, "next").await;
    let created = ok(
        &mut ws,
        "bot.create",
        json!({"name":"Review","mount_id":"next"}),
    )
    .await;
    let thread = a
        .hub
        .storage
        .get_thread(&ThreadId(
            created["home_thread_id"].as_str().unwrap().into(),
        ))
        .unwrap()
        .unwrap();
    assert_eq!(thread.mount_id, Some(MountId("next".into())));
    assert_eq!(thread.project_id, Some(ProjectId("project".into())));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn file_input_stdin_and_cli_timeout() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec, spawn_and_capture};
    let a = node_with_tui().await;
    let path = a.dir.path().join("seed.md");
    std::fs::write(&path, "file soul").unwrap();
    cli(
        &a,
        &[
            "bot",
            "create",
            "--name",
            "File",
            "--soul-file",
            path.to_str().unwrap(),
        ],
    )
    .await;
    let cmd = |args: &[&str]| {
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .env("HITCH_HOME", a.dir.path())
            .cwd(a.dir.path())
            .args(args.iter().copied())
            .arg("--json")
    };
    let mut child =
        ManagedChild::spawn(cmd(&["bot", "memory", "set", "@file", "--file", "-"])).unwrap();
    let mut stdin = child.take_stdin().unwrap();
    stdin.write_all(b"from stdin").await.unwrap();
    drop(stdin);
    let output = child
        .wait_with_output_timeout(Duration::from_secs(6))
        .await
        .unwrap();
    assert!(output.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["memory_md"],
        "from stdin"
    );
    assert_eq!(
        cli(&a, &["bot", "soul", "get", "file"]).await["soul_md"],
        "file soul"
    );
    let expired = spawn_and_capture(
        cmd(&["bot", "ask", "file", "--timeout", "1ns", "question"]),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(expired.status.code(), Some(124));
    let value = serde_json::from_slice::<Value>(&expired.stdout).unwrap();
    assert_eq!(value["error"]["code"], "TIMEOUT");
    assert!(value["request_id"].is_string());
}

pub(super) async fn expect_subscription_end(ws: &mut Client, host: &Server, thread: &ThreadId) {
    timeout(Duration::from_secs(3), async {
        loop {
            let msg = next(ws).await;
            if msg["method"] == "event.thread_deleted" {
                assert_eq!(
                    msg["params"],
                    json!({"thread_id":thread,"origin_node_id":host.node})
                );
                break;
            }
        }
    })
    .await
    .expect("subscription did not notify the waiting client");
}

fn revoke(host: &Server, controller: &Server) {
    hitchd_mesh::peer_store::PeerTrustStore::open(
        &HitchHomePaths::new(host.dir.path()),
        host.hub.storage.clone(),
    )
    .unwrap()
    .remove_peer(&NodeId(controller.node.clone()))
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn subscription_ends_on_revocation() {
    let a = node_with_tui().await;
    let b = node_with_tui().await;
    let mut ws = a.connect().await;
    mesh::pair(&mut ws, &b).await;
    let bot = ok(
        &mut ws,
        "bot.create",
        json!({"name":"Remote","target_node_id":b.node}),
    )
    .await;
    let id = serde_json::from_value(bot["home_thread_id"].clone()).unwrap();
    subscribe(&mut ws, &id, 0).await;
    revoke(&b, &a);
    expect_subscription_end(&mut ws, &b, &id).await;
    assert_eq!(
        ok(
            &mut b.connect().await,
            "bot.get",
            json!({"bot_id":bot["bot_id"]})
        )
        .await["name"],
        "Remote"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revoked_host_does_not_hide_healthy_catalog_entries() {
    let a = node_with_tui().await;
    let b = node_with_tui().await;
    let c = node_with_tui().await;
    let mut ws = a.connect().await;
    mesh::pair(&mut ws, &b).await;
    mesh::pair(&mut ws, &c).await;
    let local = ok(&mut ws, "bot.create", json!({"name":"Same"})).await;
    let remote = ok(
        &mut ws,
        "bot.create",
        json!({"name":"Same","target_node_id":b.node}),
    )
    .await;
    let healthy = ok(
        &mut ws,
        "bot.create",
        json!({"name":"Other","target_node_id":c.node}),
    )
    .await;
    group_chat::until(|| a.hub.storage.list_bots().unwrap().len() == 3).await;
    revoke(&b, &a);
    let list = ok(&mut ws, "bot.list", json!({})).await;
    let bots = list.as_array().unwrap();
    assert_eq!(bots.len(), 2, "{list}");
    for bot in [&local, &healthy] {
        assert!(bots.iter().any(|b| b["bot_id"] == bot["bot_id"]));
    }
    let blocked = call(&mut ws, "bot.delete", json!({"bot_id":"@same"})).await;
    assert_eq!(blocked["error"]["code"], 404, "{blocked}");
    let denied = call(&mut ws, "bot.delete", json!({"bot_id":remote["bot_id"]})).await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");
    assert_eq!(
        ok(&mut ws, "bot.get", json!({"bot_id":local["bot_id"]})).await["name"],
        "Same"
    );
}

#[tokio::test]
async fn derived_handle_trims_a_truncated_separator() {
    let a = node_with_tui().await;
    let mut ws = a.connect().await;
    for n in [63, 72] {
        let name = format!("{} later", "A".repeat(n));
        let bot = ok(&mut ws, "bot.create", json!({"name":name})).await;
        assert_eq!(bot["slug"], "a".repeat(n.min(64)));
    }
    assert_eq!(
        call(
            &mut ws,
            "bot.create",
            json!({"name":"Strict","slug":"b".repeat(65)})
        )
        .await["error"]["code"],
        -32602
    );
}

#[tokio::test]
async fn uuid_case_retries_reuse_turn() {
    let a = node_with_tui().await;
    let mut ws = a.connect().await;
    ok(&mut ws, "bot.create", json!({"name":"Case"})).await;
    let key = "fcf239af-ddff-469c-89ac-b06dca7d3a99";
    let send = |id: &str| json!({"bot":"case","mode":"ask","text":"once","request_id":id});
    let first = ok(&mut ws, "bot.send", send(&key.to_uppercase())).await;
    assert_eq!(first, ok(&mut ws, "bot.send", send(key)).await);
}

#[tokio::test]
async fn consult_shuts_down_engine_before_removing_workspace() {
    let mock = Arc::new(Mock {
        edit_workspace: true,
        ..Default::default()
    });
    let a = Server::start(mock.clone()).await;
    let mut ws = a.connect().await;
    a.create(&mut ws).await;
    ok(
        &mut ws,
        "bot.create",
        json!({"name":"Review","adapter":{"slot":"codex"}}),
    )
    .await;
    let result = ok(
        &mut ws,
        "bot.send",
        json!({"bot":"review","text":"hello","mode":"consult"}),
    )
    .await;
    let id = serde_json::from_value(result["thread_id"].clone()).unwrap();
    let events = subscribe(&mut ws, &id, 0).await;
    if !events
        .iter()
        .any(|e| e.event_kind == ThreadEventKind::TurnCompleted)
    {
        while event(&mut ws).await.event_kind != ThreadEventKind::TurnCompleted {}
    }
    group_chat::until(|| Arc::strong_count(&mock.observed) == 1).await;
    let observed = mock.observed.lock().unwrap();
    assert!(
        observed
            .iter()
            .any(|s| s.starts_with("Read-only consultation."))
    );
    assert_eq!(observed.last().unwrap(), "shutdown before cleanup = true");
}

#[tokio::test]
async fn expired_consult_notifies_resumed_subscriber() {
    let a = node_with_tui().await;
    let mut ws = a.connect().await;
    ok(&mut ws, "bot.create", json!({"name":"Brief"})).await;
    let answer = cli(&a, &["bot", "consult", "brief", "question"]).await;
    let id: ThreadId = serde_json::from_value(answer["thread_id"].clone()).unwrap();
    let events = subscribe(&mut ws, &id, 0).await;
    let last = events.last().unwrap();
    assert_eq!(last.event_kind, ThreadEventKind::TurnCompleted);
    assert!(subscribe(&mut ws, &id, last.seq).await.is_empty());
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(301)).await;
    tokio::time::resume();
    expect_subscription_end(&mut ws, &a, &id).await;
}

async fn inspector_bot(host: &Server) -> Value {
    ok(
        &mut host.connect().await,
        "bot.create",
        json!({
            "name":"Inspector", "adapter":{"slot":"codex"}, "soul":"Read code"
        }),
    )
    .await
}

fn inspector_run(host: &Server, parent: &ThreadId, id: &str, created: i64, updated: i64) {
    let mut child = host.hub.storage.get_thread(parent).unwrap().unwrap();
    child.thread_kind = ThreadKind::WorkerRun;
    child.thread_id = ThreadId(id.into());
    child.bot_id = None;
    child.last_seq = 0;
    let turn = TurnId("task".into());
    host.hub
        .storage
        .create_thread_with_message(
            &child,
            &turn,
            &json!({"text":format!("review password=private_value {}", "界".repeat(190))}),
        )
        .unwrap();
    host.hub
        .append(
            &child.thread_id,
            &turn,
            ThreadEventKind::UserMessage,
            &json!({"text":"later"}),
        )
        .unwrap();
    host.hub
        .storage
        .upsert_worker_run(&WorkerRunSummary {
            run_id: WorkerRunId(id.into()),
            thread_id: child.thread_id,
            parent_thread_id: Some(parent.clone()),
            profile_id: None,
            node_id: NodeId("executor".into()),
            adapter: child.adapter,
            depth: 1,
            status: WorkerRunStatus::Running,
            workspace_path: None,
            pending_question: None,
            report: None,
            created_at_ms: created,
            updated_at_ms: updated,
        })
        .unwrap();
}

#[tokio::test]
async fn inspector_worker_writes_are_rejected_before_any_side_effect() {
    let host = node_with_tui().await;
    let mut ws = host.connect().await;
    let bot = inspector_bot(&host).await;
    let home = serde_json::from_value(bot["home_thread_id"].clone()).unwrap();
    inspector_run(&host, &home, "child", 1, 2);
    for (method, mut params) in [
        ("thread.steer", json!({"text":"write"})),
        ("thread.prompt", json!({"text":"write"})),
        ("thread.cancel", json!({"turn_id":"task"})),
        ("thread.rollback", json!({"turn_id":"task"})),
        ("thread.delete", json!({"force":true})),
        (
            "thread.set_model",
            json!({"adapter":{"slot":"codex"},"model":"other"}),
        ),
        ("thread.handoff", json!({"target_adapter":{"slot":"codex"}})),
        ("thread.queue_enqueue", json!({"text":"write"})),
        ("turn.continuation_cancel", json!({})),
        (
            "workspace.submit_review_batch",
            json!({"turn_id":"task","git_tree_oid":"oid","annotations":[]}),
        ),
    ] {
        params["thread_id"] = json!("child");
        let response = call(&mut ws, method, params).await;
        assert_eq!(response["error"]["code"], 403, "{method} {response}");
    }
    assert_eq!(
        subscribe(&mut ws, &ThreadId("child".into()), 0).await.len(),
        2
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn inspector_worker_runs_replay_only_from_the_authoritative_home() {
    let host = node_with_tui().await;
    let controller = node_with_tui().await;
    let mut remote = controller.connect().await;
    mesh::pair(&mut remote, &host).await;
    let bot = inspector_bot(&host).await;
    let home = serde_json::from_value(bot["home_thread_id"].clone()).unwrap();
    for (name, created, updated) in [("first", 1, 12), ("second", 5, 10), ("third", 3, 10)] {
        inspector_run(&host, &home, name, created, updated);
    }
    let mut local = host.connect().await;
    let other = ok(
        &mut local,
        "bot.create",
        json!({"name":"Other","adapter":{"slot":"codex"}}),
    )
    .await;
    inspector_run(
        &host,
        &serde_json::from_value(other["home_thread_id"].clone()).unwrap(),
        "other",
        8,
        20,
    );
    for ws in [&mut local, &mut remote] {
        let page = ok(
            ws,
            "bot.worker_runs_list",
            json!({"bot_id":bot["bot_id"],"limit":2}),
        )
        .await;
        assert_eq!(page["host_node_id"], host.node);
        assert_eq!(page["bot_id"], bot["bot_id"]);
        let runs = page["runs"].as_array().unwrap();
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0]["run_id"], "first");
        assert_eq!(runs[1]["run_id"], "second");
        assert_eq!(runs[0]["node_id"], "executor");
        let title = runs[0]["title"].as_str().unwrap();
        assert!(title.starts_with("review [REDACTED]"), "{title}");
        assert_eq!(title.chars().count(), 160);
        let events = subscribe(ws, &ThreadId("first".into()), 1).await;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].seq, 2);
        assert_eq!(events[0].payload["text"], "later");
    }
    let child = ThreadId("first".into());
    host.hub
        .append(
            &child,
            &TurnId("task".into()),
            ThreadEventKind::AssistantDelta,
            &json!({"text":"progress"}),
        )
        .unwrap();
    for ws in [&mut local, &mut remote] {
        let delta = timeout(Duration::from_secs(3), async {
            loop {
                let msg = next(ws).await;
                if msg["method"] == "event.thread_event"
                    && msg["params"]["event"]["thread_id"] == "first"
                {
                    break msg["params"]["event"].clone();
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(delta["seq"], 3);
        assert_eq!(delta["payload"]["text"], "progress");
    }
    for method in [
        "thread.prompt",
        "thread.steer",
        "thread.delete",
        "thread.rollback",
    ] {
        let r = call(
            &mut remote,
            method,
            json!({"thread_id":"first","text":"bad","turn_id":"task"}),
        )
        .await;
        assert!(
            matches!(r["error"]["code"].as_i64(), Some(403 | 404)),
            "{method} {r}"
        );
    }
    let all = ok(
        &mut remote,
        "bot.worker_runs_list",
        json!({"bot_id":bot["bot_id"]}),
    )
    .await;
    assert_eq!(all["runs"].as_array().unwrap().len(), 3);
    host.hub
        .storage
        .update_thread_target(
            &ThreadId("first".into()),
            &NodeId("foreign".into()),
            &AdapterKind::Codex,
        )
        .unwrap();
    for ws in [&mut local, &mut remote] {
        let r = call(
            ws,
            "thread.subscribe",
            json!({"thread_id":"first","after_seq":0}),
        )
        .await;
        assert_eq!(r["error"]["code"], 403);
    }
    let mut moved = host
        .hub
        .storage
        .get_worker_run(&WorkerRunId("third".into()))
        .unwrap()
        .unwrap();
    moved.parent_thread_id = Some(ThreadId("first".into()));
    host.hub.storage.upsert_worker_run(&moved).unwrap();
    for ws in [&mut local, &mut remote] {
        let r = call(
            ws,
            "thread.subscribe",
            json!({"thread_id":"third","after_seq":0}),
        )
        .await;
        assert!(
            matches!(r["error"]["code"].as_i64(), Some(403 | 404)),
            "{r}"
        );
    }
    ok(&mut local, "bot.delete", json!({"bot_id":bot["bot_id"]})).await;
    for ws in [&mut local, &mut remote] {
        let r = call(
            ws,
            "thread.subscribe",
            json!({"thread_id":"second","after_seq":0}),
        )
        .await;
        assert!(
            matches!(r["error"]["code"].as_i64(), Some(403 | 404)),
            "{r}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn inspector_mind_files_are_limited_to_existing_public_documents() {
    use std::fs;
    let host = node_with_tui().await;
    let controller = node_with_tui().await;
    let mut remote = controller.connect().await;
    mesh::pair(&mut remote, &host).await;
    let bot = inspector_bot(&host).await;
    let id = &bot["bot_id"];
    let root = host.dir.path().join("mind/bots").join(id.as_str().unwrap());
    let memory = root.join("memory");
    fs::create_dir_all(&memory).unwrap();
    fs::write(root.join("MEMORY.md"), "facts").unwrap();
    fs::write(root.join("MISTAKES.md"), "history").unwrap();
    fs::write(memory.join("work.md"), "intro sk-fixture123456").unwrap();
    fs::write(memory.join("bad.name.md"), "no").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.join("MEMORY.md"), memory.join("link.md")).unwrap();
    let mut local = host.connect().await;
    for ws in [&mut local, &mut remote] {
        let page = ok(ws, "bot.mind_list_files", json!({"bot_id":id})).await;
        assert_eq!(page["host_node_id"], host.node);
        let files = page["files"].as_array().unwrap();
        assert_eq!(files.len(), 4, "{page}");
        for (path, kind, editable) in [
            ("SOUL.md", "soul", true),
            ("MEMORY.md", "memory", true),
            ("MISTAKES.md", "mistakes", false),
            ("memory/work.md", "topic", false),
        ] {
            let entry = files.iter().find(|e| e["path"] == path).unwrap();
            assert_eq!(entry["kind"], kind);
            assert_eq!(entry["editable"], editable);
            assert_eq!(
                entry["size_bytes"],
                fs::metadata(root.join(path)).unwrap().len()
            );
            let doc = ok(ws, "bot.mind_topic_get", json!({"bot_id":id,"path":path})).await;
            assert_eq!(doc["path"], path);
            assert_eq!(doc["editable"], editable);
            assert_eq!(doc["host_node_id"], host.node);
            assert_eq!(doc["truncated"], false);
            if kind == "topic" {
                assert_eq!(doc["content"], "intro [REDACTED]");
            }
        }
        for path in [
            "../SOUL.md",
            "memory/../SOUL.md",
            "memory//work.md",
            "memory/link.md",
            "memory/bad.name.md",
            "memory/CON.md",
            "memory/mistakes/a.md",
            ".tombstones.jsonl",
            "/MEMORY.md",
        ] {
            let r = call(ws, "bot.mind_topic_get", json!({"bot_id":id,"path":path})).await;
            assert!(r.get("error").is_some(), "{path} {r}");
        }
    }
    fs::write(memory.join("big.md"), "界".repeat(50000)).unwrap();
    let big = ok(
        &mut local,
        "bot.mind_topic_get",
        json!({"bot_id":id,"path":"memory/big.md"}),
    )
    .await;
    assert_eq!(big["truncated"], true);
    assert_eq!(big["content"].as_str().unwrap().len(), 131070);
    #[cfg(unix)]
    {
        fs::rename(&memory, root.join("hidden")).unwrap();
        std::os::unix::fs::symlink(root.join("hidden"), &memory).unwrap();
        let r = call(
            &mut remote,
            "bot.mind_topic_get",
            json!({"bot_id":id,"path":"memory/work.md"}),
        )
        .await;
        assert!(r.get("error").is_some(), "{r}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn inspector_workspace_reads_are_mount_scoped_even_without_bots() {
    use std::fs;
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.save_atomic(&home).unwrap();
    let state = GatewayState::open(home)
        .unwrap()
        .with_bots_disabled_for_test();
    let host = Server::bind(dir, state).await;
    let controller = node_with_tui().await;
    let mut remote = controller.connect().await;
    let mut local = host.connect().await;
    mesh::pair(&mut remote, &host).await;
    let root = host.dir.path().join("repo");
    m5::init_git_repo(&root);
    ok(
        &mut local,
        "project.upsert",
        json!({"project_id":"p","name":"Repo"}),
    )
    .await;
    ok(
        &mut local,
        "mount.upsert",
        json!({"project_id":"p","mount_id":"m","node_id":host.node,
        "role":"readonly-spec","local_path":root,"strategy_kind":"read_only"}),
    )
    .await;
    fs::create_dir(root.join("src")).unwrap();
    fs::create_dir(root.join("target")).unwrap();
    fs::write(root.join(".gitignore"), "*.log\n").unwrap();
    fs::write(root.join("src/a"), "hi sk-fixture123456").unwrap();
    fs::write(root.join(".env.local"), "API_KEY=workspace-private-fixture").unwrap();
    fs::write(root.join("echo"), "echo workspace-private-fixture").unwrap();
    fs::write(root.join("src/b.log"), "ignored").unwrap();
    fs::write(root.join("src/c"), "界a").unwrap();
    fs::write(root.join("nul"), b"x\0y").unwrap();
    fs::write(root.join("invalid"), [0xff]).unwrap();
    for name in [".env", "key.pem", "id_rsa.test"] {
        fs::write(root.join(name), "no").unwrap();
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(host.dir.path(), root.join("escape")).unwrap();
        std::os::unix::fs::symlink(root.join(".env"), root.join("alias")).unwrap();
    }
    for (method, path) in [
        ("workspace.list_dir", "src"),
        ("workspace.read_file", "src/a"),
    ] {
        let reply = call(
            &mut local,
            method,
            json!({"mount_id":"m","relative_path":path,"target_node_id":""}),
        )
        .await;
        assert_eq!(reply["error"]["code"], 404, "{method}");
    }
    for (ws, remote) in [(&mut local, false), (&mut remote, true)] {
        let mut p = json!({"mount_id":"m","limit":1});
        if remote {
            p["target_node_id"] = json!(host.node);
        }
        let page = ok(ws, "workspace.list_dir", p.clone()).await;
        assert_eq!(page["entries"].as_array().unwrap().len(), 1);
        assert_eq!(page["entries"][0]["name"], "src");
        assert_eq!(page["entries"][0]["kind"], "dir");
        assert_eq!(page["truncated"], true);
        p["limit"] = json!(1000);
        let page = ok(ws, "workspace.list_dir", p.clone()).await;
        let entries = page["entries"].as_array().unwrap();
        assert!(
            !entries
                .iter()
                .any(|e| e["name"] == "target" || e["name"] == ".git")
        );
        #[cfg(unix)]
        assert!(
            entries
                .iter()
                .any(|e| e["name"] == "escape" && e["kind"] == "symlink")
        );
        p["relative_path"] = json!("src");
        let page = ok(ws, "workspace.list_dir", p.clone()).await;
        assert_eq!(page["entries"].as_array().unwrap().len(), 2);
        p["include_ignored"] = json!(true);
        let page = ok(ws, "workspace.list_dir", p.clone()).await;
        assert_eq!(
            page["entries"][1],
            json!({"name":"b.log","relative_path":"src/b.log","kind":"file","ignored":true,"size_bytes":7})
        );
        assert_eq!(page["truncated"], false);
        p.as_object_mut().unwrap().remove("limit");
        p.as_object_mut().unwrap().remove("include_ignored");
        for path in ["../repo", "/tmp", "C:/work", "..\\repo", ".git", "escape"] {
            p["relative_path"] = json!(path);
            assert!(
                call(ws, "workspace.list_dir", p.clone())
                    .await
                    .get("error")
                    .is_some(),
                "{path}"
            );
        }
        for path in [
            "src",
            "../repo/README.md",
            "/tmp/x",
            ".git/config",
            "escape/repo/README.md",
            "alias",
            ".env",
            "key.pem",
            "id_rsa.test",
        ] {
            p["relative_path"] = json!(path);
            let r = call(ws, "workspace.read_file", p.clone()).await;
            assert!(
                matches!(r["error"]["code"].as_i64(), Some(403 | -32602 | 404)),
                "{path} {r}"
            );
        }
        for path in ["nul", "invalid"] {
            p["relative_path"] = json!(path);
            let r = ok(ws, "workspace.read_file", p.clone()).await;
            assert_eq!(r["is_binary"], true);
            assert_eq!(r["content"], "");
        }
        p["relative_path"] = json!("echo");
        let r = ok(ws, "workspace.read_file", p.clone()).await;
        assert_eq!(r["content"], "echo [REDACTED]");
        p["relative_path"] = json!("src/a");
        let r = ok(ws, "workspace.read_file", p.clone()).await;
        assert_eq!(r["content"], "hi [REDACTED]");
        assert_eq!(r["is_binary"], false);
        assert_eq!(r["truncated"], false);
        p["max_bytes"] = json!(6);
        let r = ok(ws, "workspace.read_file", p.clone()).await;
        assert_eq!(r["truncated"], true);
        assert!(!r["content"].as_str().unwrap().contains("sk-"));
        p["relative_path"] = json!("src/c");
        p["max_bytes"] = json!(2);
        let r = ok(ws, "workspace.read_file", p.clone()).await;
        assert_eq!(
            r,
            json!({"mount_id":"m","relative_path":"src/c","size_bytes":4,"content":"","truncated":true,"is_binary":false})
        );
        p["mount_id"] = json!("missing");
        assert!(
            call(ws, "workspace.read_file", p)
                .await
                .get("error")
                .is_some()
        );
    }
    revoke(&host, &controller);
    for (method, path) in [
        ("workspace.read_file", "README.md"),
        ("workspace.list_dir", "src"),
    ] {
        let r = call(
            &mut remote,
            method,
            json!({"target_node_id":host.node,"mount_id":"m","relative_path":path}),
        )
        .await;
        assert_eq!(r["error"]["code"], 403, "{method} {r}");
    }
}

#[tokio::test]
async fn inspector_worker_page_limits_preserve_legacy_runs_without_events() {
    let host = node_with_tui().await;
    let bot = inspector_bot(&host).await;
    let home = serde_json::from_value(bot["home_thread_id"].clone()).unwrap();
    inspector_run(&host, &home, "new", 210, 210);
    let db = &host.hub.storage;
    let mut run = db
        .get_worker_run(&WorkerRunId("new".into()))
        .unwrap()
        .unwrap();
    for i in 1..=200 {
        run.thread_id = ThreadId(format!("old-{i}"));
        run.run_id = WorkerRunId(format!("old-{i}"));
        run.created_at_ms = i;
        run.updated_at_ms = i;
        db.upsert_worker_run(&run).unwrap();
    }
    let mut ws = host.connect().await;
    let mut params = json!({"bot_id":bot["bot_id"]});
    let page = ok(&mut ws, "bot.worker_runs_list", params.clone()).await;
    assert_eq!(page["runs"].as_array().unwrap().len(), 50);
    assert_eq!(page["runs"][1]["title"], "");
    params["limit"] = json!(500);
    let page = ok(&mut ws, "bot.worker_runs_list", params).await;
    assert_eq!(page["runs"].as_array().unwrap().len(), 200);
    assert_eq!(page["runs"][199]["run_id"], "old-2");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn inspector_worker_hints_reject_reserved_ids() {
    let host = node_with_tui().await;
    let controller = node_with_tui().await;
    let mut ws = controller.connect().await;
    mesh::pair(&mut ws, &host).await;
    let bot = inspector_bot(&host).await;
    let home = serde_json::from_value(bot["home_thread_id"].clone()).unwrap();
    inspector_run(&host, &home, "child", 1, 2);
    let mut run = host
        .hub
        .storage
        .get_worker_run(&WorkerRunId("child".into()))
        .unwrap()
        .unwrap();
    for id in ["chat_forged", "home_x", "consult_x", "room_seat_x", ""] {
        run.thread_id = ThreadId(id.into());
        host.hub.storage.upsert_worker_run(&run).unwrap();
        let reply = call(
            &mut ws,
            "bot.worker_runs_list",
            json!({"bot_id":bot["bot_id"]}),
        )
        .await;
        assert_eq!(reply["error"]["code"], 403, "accepted {id:?}");
    }
    let reply = call(
        &mut ws,
        "thread.subscribe",
        json!({"thread_id":"chat_forged","after_seq":0}),
    )
    .await;
    assert_eq!(reply["error"]["code"], 404);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn inspector_worker_hints_stay_with_paired_host_until_revoked() {
    let controller = node_with_tui().await;
    let first = node_with_tui().await;
    let second = node_with_tui().await;
    let mut ws = controller.connect().await;
    let child = ThreadId("shared".into());
    let mut bots = vec![];
    for (host, name) in [(&first, "First"), (&second, "Second")] {
        mesh::pair(&mut ws, host).await;
        let bot = ok(
            &mut ws,
            "bot.create",
            json!({"name":name,"target_node_id":host.node}),
        )
        .await;
        let home = serde_json::from_value(bot["home_thread_id"].clone()).unwrap();
        inspector_run(host, &home, &child.0, 1, 2);
        host.hub
            .append(
                &child,
                &TurnId("task".into()),
                ThreadEventKind::AssistantDelta,
                &json!({"text":name}),
            )
            .unwrap();
        bots.push(json!({"bot_id":bot["bot_id"]}));
    }
    ok(&mut ws, "bot.worker_runs_list", bots[0].clone()).await;
    let conflict = call(&mut ws, "bot.worker_runs_list", bots[1].clone()).await;
    let events = subscribe(&mut ws, &child, 2).await;
    assert_eq!(events[0].payload["text"], "First");
    assert_eq!(conflict["error"]["code"], 403);
    revoke(&controller, &first);
    expect_subscription_end(&mut ws, &first, &child).await;
    let reply = call(
        &mut ws,
        "thread.subscribe",
        json!({"thread_id":child,"after_seq":0}),
    )
    .await;
    assert_eq!(reply["error"]["code"], 403);
    ok(&mut ws, "bot.worker_runs_list", bots[1].clone()).await;
    let events = subscribe(&mut ws, &child, 2).await;
    assert_eq!(events[0].payload["text"], "Second");
}
