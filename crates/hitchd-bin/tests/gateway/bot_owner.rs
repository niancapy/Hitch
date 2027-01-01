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
