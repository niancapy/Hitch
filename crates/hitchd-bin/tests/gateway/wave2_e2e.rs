use super::*;
use hitchd_mesh::{
    identity::NodeIdentity, peer_store::PeerTrustStore, relay::MeshRouter, transport::MeshFrame,
};
use std::fs;
use takeover_flow::{init_repo_with_remote, wait_until};

async fn paired_router(a: &Server, ws: &mut Client) -> (TempDir, Arc<MeshRouter>, NodeId) {
    let invite = call(
        ws,
        "hosts.advertise_link_create",
        json!({"bind_addr":a.addr.to_string()}),
    )
    .await;
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let identity = Arc::new(NodeIdentity::load_or_generate(&home).unwrap());
    let storage = Arc::new(hitchd_storage::Storage::open(dir.path(), Default::default()).unwrap());
    let peers = Arc::new(PeerTrustStore::open(&home, storage).unwrap());
    let router = MeshRouter::new(identity, peers, |_, _| async { panic!("unexpected RPC") });
    let node = router
        .pair(invite["result"]["access_link"].as_str().unwrap())
        .await
        .unwrap();
    (dir, router, node)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn new_mount_requires_target_approval() {
    check_mount_authority(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn existing_mount_is_read_only_to_peer() {
    check_mount_authority(true).await;
}

async fn check_mount_authority(existing: bool) {
    let target = mesh::node().await;
    let mut ws = target.connect().await;
    let dir = target.dir.path().join("checkout");
    init_repo_with_remote(&dir, Some("https://github.com/team/hitch"), &[]);
    let mut mount = json!({"mount_id":"chosen","project_id":"project","node_id":target.node,
        "role":"primary-dev","local_path":dir,"strategy_kind":"git_worktree",
        "setup_commands":["echo local"], "verify_commands":["echo local"]});
    if existing {
        call(
            &mut ws,
            "project.upsert",
            json!({"project_id":"project","name":"Original"}),
        )
        .await;
        let saved = call(&mut ws, "mount.upsert", mount.clone()).await;
        assert_eq!(saved["result"]["mount_id"], "chosen", "{saved}");
    }
    let db = &target.hub.storage;
    let before = db.list_mounts(None).unwrap();
    let projects = db.list_projects().unwrap();
    let (_dir, router, node) = paired_router(&target, &mut ws).await;
    let commands = json!(["echo test-disallowed"]);
    mount["setup_commands"] = commands.clone();
    mount["verify_commands"] = commands.clone();
    mount["local_path"] = json!(dir.join("."));
    let request = json!({"takeover_mount_req":{"request_id":"request",
        "project":{"project_id":"project","name":"Other","verify_commands":commands},"mount":mount}});
    let mut frames = router.subscribe();
    let mut replies = Vec::new();
    for (frame, key) in [
        (request, "takeover_mount_resp"),
        (
            json!({"board_verify":{
        "request_id":"check","mount_id":"chosen","commands":commands}}),
            "board_verify_reply",
        ),
    ] {
        router
            .route_binary_stream(&node, MeshFrame::Event(frame))
            .unwrap();
        let reply = timeout(Duration::from_secs(5), async {
            loop {
                if let (_, MeshFrame::Event(value)) = frames.recv().await.unwrap()
                    && let Some(reply) = value.get(key)
                {
                    break reply.clone();
                }
            }
        })
        .await
        .unwrap();
        replies.push(reply);
    }
    assert_eq!(db.list_mounts(None).unwrap(), before);
    assert_eq!(db.list_projects().unwrap(), projects);
    assert_eq!(
        replies[1]["error"]["code"],
        if existing { 403 } else { 404 }
    );
    let pending = db.pending_proposals().unwrap();
    if existing {
        assert_eq!(replies[0]["status"], "existing_mount");
        assert_eq!(replies[0]["mount_id"], "chosen");
        assert_eq!(replies[0]["project_id"], "project");
        assert!(pending.is_empty());
    } else {
        assert_eq!(replies[0]["status"], "pending_remote_approval");
        assert_eq!(pending.len(), 1);
        assert_eq!(
            json!(pending[0])["proposal_id"],
            replies[0]["remote_proposal_id"]
        );
        assert!(!json!(pending).to_string().contains("test-disallowed"));
        let params = json!({"proposal_id":replies[0]["remote_proposal_id"],"action":"reject"});
        let rejected = call(&mut ws, "inbox.resolve_proposal", params).await;
        assert_eq!(rejected["result"]["status"], "rejected", "{rejected}");
        assert!(db.list_mounts(None).unwrap().is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn broker_takeover_approval_and_replay() {
    let b = mesh::node().await;
    let (a, mut ws, thread, _proxy, mut tools) = bot_factory::setup(Some(&b)).await;
    let bot = BotId("lead".into());
    let local = a.dir.path().join("checkout");
    let remote = b.dir.path().join("checkout");
    init_repo_with_remote(&local, Some("git@github.com:team/hitch.git"), &[]);
    init_repo_with_remote(&remote, Some("https://github.com/team/hitch"), &[]);
    fs::write(remote.join(".env"), "API_KEY=PRIVATE_ENV_MARKER").unwrap();
    let outside = b.dir.path().join("outside");
    fs::write(&outside, "PRIVATE_LINK_MARKER").unwrap();
    let link = remote.join("AGENTS.md");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(&outside, &link).unwrap();

    let guide = tools
        .tool("capability_load", json!({"pack":"takeover"}))
        .await;
    assert!(guide["actions"]["inspect_candidate"].is_object(), "{guide}");
    assert!(guide["actions"]["propose_takeover"].is_object());
    let action = |name: &str, args: Value| json!({"pack":"takeover","action":name,"payload":args});
    tools
        .reject(
            "hitch_action",
            action(
                "inspect_candidate",
                json!({"target_node_id":"hidden","path":remote}),
            ),
            "scope_denied",
        )
        .await;
    let args = json!({"target_node_id":b.node,"path":remote});
    let summary = tools
        .tool("hitch_action", action("inspect_candidate", args.clone()))
        .await;
    assert_eq!(summary["node_id"], b.node);
    assert_eq!(summary["git_remote_normalized"], "github.com/team/hitch");
    assert!(!summary.to_string().contains("PRIVATE_"));
    assert!(!summary.to_string().contains("AGENTS.md"));
    let direct = call(&mut ws, "workspace.inspect_candidate", args).await;
    assert_eq!(direct["result"], summary);
    let plan = json!({"bot_id":bot,"mounts":[
        {"node_id":a.node,"local_path":local},
        {"node_id":b.node,"local_path":remote}
    ]});
    let propose = |payload| action("propose_takeover", payload);
    let mut bad = plan.clone();
    bad["bot_id"] = json!("other");
    tools
        .reject("hitch_action", propose(bad), "scope_denied")
        .await;
    let mut bad = plan.clone();
    bad["mounts"][0]["local_path"] = json!("sk-fixture123456");
    tools
        .reject("hitch_action", propose(bad), "SecretDetected")
        .await;
    let repo = git2::Repository::open(&remote).unwrap();
    repo.remote_set_url("origin", "https://github.com/team/other")
        .unwrap();
    tools
        .reject("hitch_action", propose(plan.clone()), "git_remote_mismatch")
        .await;
    repo.remote_set_url("origin", "https://github.com/team/hitch")
        .unwrap();
    let proposed = tools.tool("hitch_action", propose(plan)).await;
    let pending = call(&mut ws, "inbox.list_proposals", json!({})).await;
    assert_eq!(pending["result"].as_array().unwrap().len(), 1);
    assert_eq!(pending["result"][0]["kind"], "takeover_confirm");
    assert_eq!(pending["result"][0]["thread_id"], json!(thread));
    let approve = json!({"proposal_id":proposed["proposal_id"],"action":"approve"});
    let db = &a.hub.storage;
    let history = || {
        a.state
            .bots()
            .mind_history(&bot, Some(50))
            .unwrap()
            .commits
            .len()
    };
    let before = history();
    repo.remote_set_url("origin", "https://github.com/team/other")
        .unwrap();
    let failed = call(&mut ws, "inbox.resolve_proposal", approve.clone()).await;
    assert_eq!(failed["error"]["code"], 409, "{failed}");
    assert_eq!(db.pending_proposals().unwrap().len(), 1);
    assert!(db.list_projects().unwrap().is_empty());
    assert!(db.list_bot_device_bindings(&bot).unwrap().is_empty());
    assert_eq!(history(), before);
    repo.remote_set_url("origin", "https://github.com/team/hitch")
        .unwrap();
    let mut peer_ws = b.connect().await;
    let pid = &pending["result"][0]["plan"]["project_id"];
    call(
        &mut peer_ws,
        "project.upsert",
        json!({"project_id":pid,"name":"hitch"}),
    )
    .await;
    let original = call(
        &mut peer_ws,
        "mount.upsert",
        json!({
            "mount_id":"peer-owned","project_id":pid,"node_id":b.node,
            "local_path":remote,"role":"readonly-spec","strategy_kind":"read_only",
            "verify_commands":["echo allowed"],"setup_commands":["echo local"]
        }),
    )
    .await;
    assert_eq!(original["result"]["mount_id"], "peer-owned", "{original}");
    wait_until(|| async { db.list_mounts(None).unwrap().len() == 1 }).await;
    // The human confirmation must also grant the reviewed peer if no longer visible.
    let changed = call(
        &mut ws,
        "bot.upsert",
        json!({"bot_id":bot,"name":"Lead","host_node_id":a.node,
        "visible_nodes":[a.node],"default_profile":"default","home_thread_id":thread}),
    )
    .await;
    assert_eq!(changed["result"]["visible_nodes"], json!([a.node]));
    let mut other = a.connect().await;
    let (one, two) = tokio::join!(
        call(&mut ws, "inbox.resolve_proposal", approve.clone()),
        call(&mut other, "inbox.resolve_proposal", approve.clone())
    );
    assert_eq!(one["result"]["status"], "approved", "{one}");
    assert_eq!(one["result"]["result"], two["result"]["result"], "{two}");
    assert_ne!(
        one["result"]["already_resolved"],
        two["result"]["already_resolved"]
    );
    let projects = db.list_projects().unwrap();
    assert_eq!(projects.len(), 1);
    let project = &projects[0].project_id;
    assert_eq!(one["result"]["result"]["project_id"], json!(project));
    assert_eq!(db.list_mounts(Some(project)).unwrap().len(), 2);
    let mount = b
        .hub
        .storage
        .get_mount(&MountId("peer-owned".into()))
        .unwrap()
        .unwrap();
    assert_eq!(json!(mount), original["result"]);
    assert!(
        db.list_bot_device_bindings(&bot)
            .unwrap()
            .iter()
            .any(|binding| binding.mount_id == mount.mount_id
                && binding.workspace_strategy == WorkspaceStrategyKind::ReadOnly)
    );
    assert_eq!(db.list_bot_device_bindings(&bot).unwrap().len(), 2);
    let owners = db
        .list_project_takeovers(Some(project), Some(&bot))
        .unwrap();
    assert_eq!(owners.len(), 1);
    assert!(owners[0].active && owners[0].role == "owner");
    assert!(
        db.get_bot(&bot)
            .unwrap()
            .unwrap()
            .visible_nodes
            .contains(&NodeId(b.node.clone()))
    );
    let memory = a.state.bots().get_mind(&bot).unwrap().memory_md;
    assert!(memory.contains("github.com/team/hitch"));
    let mind = HitchHomePaths::new(a.dir.path())
        .mind_dir()
        .join("bots/lead");
    let repo = git2::Repository::open(mind).unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    for path in ["MEMORY.md", "memory/repo-overview.md"] {
        let blob = repo
            .find_blob(tree.get_path(path.as_ref()).unwrap().id())
            .unwrap();
        let contents = std::str::from_utf8(blob.content()).unwrap();
        assert!(contents.contains("github.com/team/hitch"));
        assert!(!contents.contains("PRIVATE_"));
    }
    let after = history();
    assert!(after > before);
    let replay = call(&mut ws, "inbox.resolve_proposal", approve).await;
    assert_eq!(replay["result"]["already_resolved"], true);
    assert_eq!(history(), after);
    assert_eq!(db.list_bot_device_bindings(&bot).unwrap().len(), 2);
    assert_eq!(
        subscribe(&mut ws, &thread, 0)
            .await
            .iter()
            .filter(|e| e.payload["proposal_id"] == proposed["proposal_id"]
                && e.payload["source"] == "system")
            .count(),
        1
    );
    wait_until(|| async {
        let peer = &b.hub.storage;
        peer.get_project(project).unwrap().is_some()
            && peer.list_bot_device_bindings(&bot).unwrap().len() == 2
            && peer
                .list_project_takeovers(Some(project), Some(&bot))
                .unwrap()
                .iter()
                .any(|t| t.active && t.role == "owner")
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takeover_checks_mind_before_remote_rescan() {
    let b = mesh::node().await;
    let (a, mut ws, _, _proxy, mut tools) = bot_factory::setup(Some(&b)).await;
    let remote = b.dir.path().join("checkout");
    init_repo_with_remote(&remote, Some("https://github.com/team/hitch"), &[]);
    tools
        .tool("capability_load", json!({"pack":"takeover"}))
        .await;
    let pending = tools
        .tool(
            "hitch_action",
            json!({"pack":"takeover","action":"propose_takeover",
        "payload":{"mounts":[{"node_id":b.node,"local_path":remote}]}}),
        )
        .await;
    let approve = json!({"proposal_id":pending["proposal_id"],"action":"approve"});
    // A rescan would fail with 404 before either local check.
    fs::rename(&remote, b.dir.path().join("moved")).unwrap();
    let mind = HitchHomePaths::new(a.dir.path())
        .mind_dir()
        .join("bots/lead");
    fs::create_dir_all(&mind).unwrap();
    fs::write(
        mind.join(".tombstones.jsonl"),
        json!({"id":"tb","normalized_key":"hitch",
        "tokens":["hitch"],"reason":"removed","forgotten_at_ms":1})
        .to_string(),
    )
    .unwrap();
    let blocked = call(&mut ws, "inbox.resolve_proposal", approve.clone()).await;
    assert_eq!(blocked["error"]["code"], 409, "{blocked}");
    assert!(
        blocked["error"]["message"]
            .as_str()
            .unwrap()
            .contains("forgotten_fact_blocked")
    );
    fs::remove_file(mind.join(".tombstones.jsonl")).unwrap();
    fs::write(mind.join("MEMORY.md"), "sk-fixture1234567890").unwrap();
    let secret = call(&mut ws, "inbox.resolve_proposal", approve).await;
    assert_eq!(secret["error"]["code"], 400, "{secret}");
    assert!(b.hub.storage.pending_proposals().unwrap().is_empty());
    assert!(b.hub.storage.list_mounts(None).unwrap().is_empty());
    assert_eq!(a.hub.storage.pending_proposals().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn factory_only_local_owner_may_approve() {
    let (a, mut ws, _, _proxy, mut tools) = bot_factory::setup(None).await;
    tools
        .tool("capability_load", json!({"pack":"bot_factory"}))
        .await;
    let pending = tools
        .tool(
            "hitch_action",
            json!({"pack":"bot_factory","action":"propose_bot_draft","payload":{
                "name":"Maintainer","host_node_id":a.node,"default_profile":"default","default_adapter":{"slot":"codex"},
                "bindings":[{"node_id":a.node,"local_path":"/work"}],"soul_md":"Maintain Hitch"
            }}),
        )
        .await;
    let params = json!({"proposal_id":pending["proposal_id"],"action":"approve"});
    let (_dir, router, node) = paired_router(&a, &mut ws).await;
    let req = serde_json::from_value(
        json!({"jsonrpc":"2.0","id":"approval","method":"inbox.resolve_proposal","params":params}),
    )
    .unwrap();
    let JsonRpcResponse::Failure(reply) = router.route_rpc(&node, req).await.unwrap() else {
        panic!("remote approval succeeded")
    };
    assert_eq!(reply.error.code, 403);
    assert_eq!(reply.error.message, "Local owner decisions only");
    assert_eq!(a.hub.storage.pending_proposals().unwrap().len(), 1);
    let approved = call(&mut ws, "inbox.resolve_proposal", params).await;
    assert_eq!(approved["result"]["status"], "approved", "{approved}");
    let bot: BotId =
        serde_json::from_value(approved["result"]["result"]["bot_id"].clone()).unwrap();
    assert_eq!(
        a.hub.storage.get_bot(&bot).unwrap().unwrap().name,
        "Maintainer"
    );
    assert_eq!(
        a.hub.storage.list_bot_device_bindings(&bot).unwrap().len(),
        1
    );
    assert_eq!(
        a.state.bots().get_mind(&bot).unwrap().soul_md,
        "Maintain Hitch"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_takeover_result_rolls_back_projection_receipt_and_mind() {
    let (a, mut ws, thread, _proxy, mut tools) = bot_factory::setup(None).await;
    let repo = a.dir.path().join("checkout");
    init_repo_with_remote(&repo, Some("https://github.com/team/example.git"), &[]);
    tools
        .tool("capability_load", json!({"pack":"takeover"}))
        .await;
    let proposal = tools
        .tool(
            "hitch_action",
            json!({
                "pack":"takeover","action":"propose_takeover","payload":{
                    "mounts":[{"node_id":a.node,"local_path":repo}]
                }
            }),
        )
        .await;
    let approve = json!({"proposal_id":proposal["proposal_id"],"action":"approve"});
    let home = HitchHomePaths::new(a.dir.path());
    let sql = rusqlite::Connection::open(home.state_sqlite()).unwrap();
    let bot = BotId("lead".into());
    let before = a.state.bots().get_mind(&bot).unwrap().memory_md;
    sql.execute_batch(
        "CREATE TRIGGER abort_result BEFORE UPDATE OF result_json ON needs_you_proposals
        BEGIN SELECT RAISE(ABORT,'simulated failure'); END;",
    )
    .unwrap();
    let failure = call(&mut ws, "inbox.resolve_proposal", approve.clone()).await;
    assert!(failure["error"]["code"].is_number(), "{failure}");
    let db = &a.hub.storage;
    assert_eq!(db.pending_proposals().unwrap().len(), 1);
    assert!(db.list_projects().unwrap().is_empty());
    assert!(db.list_mounts(None).unwrap().is_empty());
    assert!(db.list_bot_device_bindings(&bot).unwrap().is_empty());
    assert!(
        db.list_project_takeovers(None, Some(&bot))
            .unwrap()
            .is_empty()
    );
    assert_eq!(before, a.state.bots().get_mind(&bot).unwrap().memory_md);
    assert!(
        !home
            .mind_dir()
            .join("bots/lead/memory/repo-overview.md")
            .exists()
    );
    assert!(
        !subscribe(&mut ws, &thread, 0)
            .await
            .iter()
            .any(|e| e.payload["proposal_id"] == proposal["proposal_id"])
    );
    sql.execute_batch("DROP TRIGGER abort_result").unwrap();
    let approved = call(&mut ws, "inbox.resolve_proposal", approve).await;
    assert_eq!(approved["result"]["status"], "approved", "{approved}");
    assert_eq!(db.list_bot_device_bindings(&bot).unwrap().len(), 1);
}
