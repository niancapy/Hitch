use super::*;
use mesh::{bot_node, node, pair};
use std::{fs, path::Path};

pub(super) fn init_git_repo(root: &Path) {
    fs::create_dir_all(root).unwrap();
    let repo = git2::Repository::init(root).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    fs::write(root.join("README.md"), "initial\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("README.md")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = git2::Signature::now("Hitch Test", "test@hitch.invalid").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
        .unwrap();
}

async fn wait_until<F, Fut>(mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    timeout(Duration::from_secs(6), async move {
        loop {
            if check().await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("timed out waiting for async replication");
}

async fn recv_event_matching<F>(ws: &mut Client, mut predicate: F) -> Value
where
    F: FnMut(&Value) -> bool,
{
    timeout(Duration::from_secs(6), async move {
        loop {
            let msg = next(ws).await;
            if predicate(&msg) {
                return msg;
            }
        }
    })
    .await
    .expect("timed out waiting for expected gateway notification")
}

async fn mount_remote_chat(
    caller: &Server,
    ws: &mut Client,
    peer: &Server,
) -> (ThreadSummary, Value) {
    pair(ws, peer).await;
    mount_paired_chat(caller, ws, peer).await
}

async fn mount_paired_chat(
    caller: &Server,
    ws: &mut Client,
    peer: &Server,
) -> (ThreadSummary, Value) {
    let mut remote = peer.connect().await;
    let root = peer.dir.path().join("remote");
    init_git_repo(&root);
    let project = call(
        &mut remote,
        "project.upsert",
        json!({
            "project_id":"project","name":"App","max_auto_cycles":3,"verify_commands":[]
        }),
    )
    .await;
    assert_eq!(project["result"]["project_id"], "project", "{project}");
    let mount = call(&mut remote, "mount.upsert", json!({
        "mount_id":"remote-dev","label":"Remote development","project_id":"project",
        "node_id":peer.node,"role":"primary-dev","local_path":root,"strategy_kind":"git_worktree"
    })).await;
    assert_eq!(mount["result"]["label"], "Remote development", "{mount}");
    let mut params = peer.create_params();
    params["mount_id"] = json!("remote-dev");
    params["workspace_path"] = json!(caller.dir.path());
    let created = call(ws, "thread.create", params.clone()).await;
    assert_eq!(created["result"]["mount_id"], "remote-dev", "{created}");
    (
        serde_json::from_value(created["result"].clone()).unwrap(),
        params,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_mount_chat_runs_and_replays_on_its_owner() {
    let caller = node().await;
    let mock = Arc::new(Mock {
        edit_workspace: true,
        ..Default::default()
    });
    let peer = Server::start(mock.clone()).await;
    let mut remote = peer.connect().await;
    let private = peer.create(&mut remote).await;
    let mut ws = caller.connect().await;
    let (thread, mut params) = mount_remote_chat(&caller, &mut ws, &peer).await;
    let root = peer.dir.path().join("remote");
    let id = thread.thread_id.clone();
    assert_eq!(thread.origin_node_id.0, peer.node);
    assert_eq!(thread.project_id, Some(ProjectId("project".into())));
    assert_eq!(
        thread.workspace_path.as_deref(),
        root.canonicalize().unwrap().to_str()
    );
    assert_eq!(peer.hub.storage.get_thread(&id).unwrap(), Some(thread));
    assert!(caller.hub.storage.get_thread(&id).unwrap().is_none());
    params["project_id"] = json!("wrong");
    let rejected = call(&mut ws, "thread.create", params.clone()).await;
    assert_eq!(rejected["error"]["code"], -32602, "{rejected}");
    params["project_id"] = json!("project");
    let mut bot = params.clone();
    bot["thread_kind"] = json!("bot_home");
    let rejected = call(&mut ws, "thread.create", bot).await;
    assert_eq!(rejected["error"]["code"], -32602, "{rejected}");
    let unrelated = call(
        &mut ws,
        "thread.list",
        json!({"mount_id":"remote-dev","project_id":"other"}),
    )
    .await;
    assert_eq!(unrelated["result"], json!([]), "{unrelated}");
    let mut live = caller.connect().await;
    assert!(subscribe(&mut live, &id, 0).await.is_empty());
    let model = call(
        &mut ws,
        "thread.set_model",
        json!({
            "thread_id":id,"adapter":{"slot":"codex"},"model":"test"
        }),
    )
    .await;
    assert_eq!(model["result"]["thread_id"], json!(id), "{model}");
    let reply = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"change sample"}),
    )
    .await;
    assert!(reply["result"].is_string(), "{reply}");
    let mut events = Vec::new();
    loop {
        let e = event(&mut live).await;
        assert_eq!(e.thread_id, id);
        assert_eq!(e.seq, events.len() as u64 + 1);
        let done = e.event_kind == ThreadEventKind::TurnCompleted;
        events.push(e);
        if done {
            break;
        }
    }
    assert_eq!(json!(events.last().unwrap().turn_id), reply["result"]);
    assert_eq!(
        fs::read(root.join("sample.txt")).unwrap(),
        b"first\nchanged\n"
    );
    assert!(!caller.dir.path().join("sample.txt").exists());
    assert_eq!(
        subscribe(&mut caller.connect().await, &id, 1).await,
        events[1..]
    );
    for filter in [
        json!({}),
        json!({"project_id":"project","mount_id":"remote-dev"}),
    ] {
        let listed = call(&mut ws, "thread.list", filter).await;
        assert_eq!(listed["result"].as_array().unwrap().len(), 1, "{listed}");
        assert_eq!(listed["result"][0]["thread_id"], json!(id));
        assert_eq!(listed["result"][0]["mount_id"], "remote-dev");
        assert_eq!(listed["result"][0]["last_seq"], events.len());
    }
    let mut approver = caller.connect().await;
    let turn = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"edit before approval"}),
    )
    .await;
    assert!(turn["result"].is_string(), "{turn}");
    let requests = pending(&mut approver).await;
    assert_eq!(requests[0]["thread_id"], json!(id));
    assert_eq!(requests[0]["node_id"], peer.node);
    assert_eq!(requests[0]["turn_id"], turn["result"]);
    assert_eq!(
        call(&mut ws, "inbox.list", json!({})).await["result"],
        requests
    );
    let decision = call(&mut ws, "inbox.resolve_permission", json!({
        "target_node_id":peer.node,"request_id":requests[0]["request_id"],"decision":"reject_once"
    })).await;
    assert_eq!(decision.get("result"), Some(&Value::Null), "{decision}");
    assert_eq!(pending(&mut approver).await, json!([]));
    recv_event_matching(&mut live, |msg| {
        msg["params"]["event"]["event_kind"] == "turn_completed"
    })
    .await;
    assert!(
        mock.observed
            .lock()
            .unwrap()
            .iter()
            .any(|s| s.contains("RejectOnce"))
    );

    // A paired controller cannot resolve an unrelated owner-local permission.
    let mut local_inbox = peer.connect().await;
    let turn = call(
        &mut remote,
        "thread.prompt",
        json!({"thread_id":private,"text":"edit before approval"}),
    )
    .await;
    assert!(turn["result"].is_string(), "{turn}");
    let local = pending(&mut local_inbox).await;
    assert_eq!(
        call(&mut ws, "inbox.list", json!({})).await["result"],
        json!([])
    );
    let resolve = json!({"target_node_id":peer.node,"request_id":local[0]["request_id"],"decision":"reject_once"});
    let denied = call(&mut ws, "inbox.resolve_permission", resolve.clone()).await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");
    let resolved = call(&mut remote, "inbox.resolve_permission", resolve).await;
    assert_eq!(resolved.get("result"), Some(&Value::Null), "{resolved}");

    let restricted = call(
        &mut remote,
        "mount.upsert",
        json!({
            "mount_id":"remote-dev","project_id":"project","node_id":peer.node,
            "role":"primary-dev","local_path":root,"strategy_kind":"read_only"
        }),
    )
    .await;
    assert_eq!(
        restricted["result"]["strategy_kind"], "read_only",
        "{restricted}"
    );
    let mut wrong = params.clone();
    wrong["project_id"] = json!("other");
    let invalid = call(&mut ws, "thread.create", wrong).await;
    assert_eq!(invalid["error"]["code"], -32602, "{invalid}");
    let denied = call(&mut ws, "thread.create", params.clone()).await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");
    let denied = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"blocked"}),
    )
    .await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");

    drop(local_inbox);
    drop(remote);
    drop(live);
    let _dir = peer.shutdown().await;
    wait_until(|| async {
        let offline = call(&mut caller.connect().await, "hosts.list", json!({})).await;
        offline["result"]["servers"][0]["online"] == false
    })
    .await;
    let offline = call(&mut ws, "thread.create", params).await;
    assert_eq!(offline["error"]["code"], 404, "{offline}");
    assert_eq!(
        offline["error"]["message"],
        "Unknown or offline target node"
    );
    let offline = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"offline"}),
    )
    .await;
    assert_eq!(
        offline["error"]["message"],
        "Unknown or offline target node"
    );
    assert!(caller.hub.storage.list_threads().unwrap().is_empty());
}

#[tokio::test]
async fn remote_mount_chat_rechecks_authority_before_grant_and_cancel() {
    let caller = node().await;
    let mock = Arc::new(Mock::default());
    let peer = Server::start(mock.clone()).await;
    let mut remote = peer.connect().await;
    peer.create(&mut remote).await;
    let mut ws = caller.connect().await;
    let (thread, _) = mount_remote_chat(&caller, &mut ws, &peer).await;
    let id = thread.thread_id;
    let other = node().await;
    let mut stranger = other.connect().await;
    pair(&mut stranger, &peer).await;
    let mut live = caller.connect().await;
    assert!(subscribe(&mut live, &id, 0).await.is_empty());
    let mut inbox = caller.connect().await;
    let prompt = json!({"thread_id":id,"text":"edit before approval"});
    let turn = call(&mut ws, "thread.prompt", prompt.clone()).await;
    assert!(turn["result"].is_string(), "{turn}");
    let request = pending(&mut inbox).await;
    assert_eq!(request[0]["turn_id"], turn["result"]);
    let cancel = json!({"thread_id":id,"turn_id":turn["result"]});
    let denied = call(&mut stranger, "thread.cancel", cancel.clone()).await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");
    let mut wrong_target = cancel.clone();
    wrong_target["target_node_id"] = json!(other.node);
    let denied = call(&mut ws, "thread.cancel", wrong_target).await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");
    let stopped = call(&mut ws, "thread.cancel", cancel).await;
    assert_eq!(stopped.get("result"), Some(&Value::Null), "{stopped}");
    recv_event_matching(&mut live, |msg| {
        msg["params"]["event"]["event_kind"] == "turn_cancelled"
            && msg["params"]["event"]["turn_id"] == turn["result"]
    })
    .await;
    assert!(mock.observed.lock().unwrap().iter().any(|s| s == "cancel"));
    assert_eq!(pending(&mut inbox).await, json!([]));
    assert_eq!(
        call(&mut ws, "inbox.list", json!({})).await["result"],
        json!([])
    );

    let turn = call(&mut ws, "thread.prompt", prompt).await;
    assert!(turn["result"].is_string(), "{turn}");
    let request = pending(&mut inbox).await;
    assert_eq!(request[0]["turn_id"], turn["result"]);
    let resolve = |decision: &str| {
        json!({
            "target_node_id":peer.node,"request_id":request[0]["request_id"],"decision":decision
        })
    };
    for decision in ["allow_once", "reject_once", "cancel_turn"] {
        let denied = call(&mut stranger, "inbox.resolve_permission", resolve(decision)).await;
        assert_eq!(denied["error"]["code"], 403, "{denied}");
    }
    // A second store commits the revocation without first tearing down the live link.
    let trust = hitchd_mesh::peer_store::PeerTrustStore::open(
        &HitchHomePaths::new(peer.dir.path()),
        peer.hub.storage.clone(),
    )
    .unwrap();
    let controller = NodeId(caller.node.clone());
    let pin = trust.get_peer(&controller).unwrap().unwrap();
    trust.remove_peer(&controller).unwrap();
    let denied = call(&mut ws, "inbox.resolve_permission", resolve("allow_once")).await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");
    trust.trust_upsert(&pin).unwrap();
    let restricted = call(&mut remote, "mount.upsert", json!({
        "mount_id":"remote-dev","project_id":"project","node_id":peer.node,
        "role":"primary-dev","local_path":peer.dir.path().join("remote"),"strategy_kind":"read_only"
    })).await;
    assert_eq!(
        restricted["result"]["strategy_kind"], "read_only",
        "{restricted}"
    );
    for deleted in [false, true] {
        if deleted {
            let removed = call(
                &mut remote,
                "mount.delete",
                json!({"mount_id":"remote-dev"}),
            )
            .await;
            assert_eq!(removed["result"]["deleted"], true, "{removed}");
        }
        for decision in ["allow_once", "allow_always"] {
            let denied = call(&mut ws, "inbox.resolve_permission", resolve(decision)).await;
            assert_eq!(denied["error"]["code"], 403, "{denied}");
        }
        assert_eq!(
            call(&mut remote, "inbox.list", json!({})).await["result"],
            request
        );
    }
    let denied = call(
        &mut ws,
        "thread.cancel",
        json!({
            "thread_id":id,"turn_id":turn["result"],"target_node_id":peer.node
        }),
    )
    .await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");
    let rejected = call(&mut ws, "inbox.resolve_permission", resolve("reject_once")).await;
    assert_eq!(rejected.get("result"), Some(&Value::Null), "{rejected}");
    assert_eq!(pending(&mut inbox).await, json!([]));
    assert_eq!(
        call(&mut ws, "inbox.list", json!({})).await["result"],
        json!([])
    );
}

// Terminate each test link separately so we can drop one snapshot without disconnecting.
pub(super) async fn paired_router(local: &Server, remote: &Server) -> Arc<hitchd_mesh::relay::MeshRouter> {
    use hitchd_mesh::{identity::NodeIdentity, peer_store::PeerTrustStore, relay::MeshRouter};
    let home = HitchHomePaths::new(local.dir.path());
    let identity = Arc::new(NodeIdentity::load_or_generate(&home).unwrap());
    let peers = Arc::new(PeerTrustStore::open(&home, local.hub.storage.clone()).unwrap());
    let router = MeshRouter::new(identity, peers, |_, _| async { unreachable!() });
    let ticket = call(
        &mut remote.connect().await,
        "hosts.advertise_link_create",
        json!({"bind_addr":remote.addr.to_string()}),
    )
    .await;
    router
        .pair(ticket["result"]["access_link"].as_str().unwrap())
        .await
        .unwrap();
    router
}

#[tokio::test]
async fn remote_mount_chat_retries_a_lost_empty_approval_snapshot() {
    use hitchd_mesh::transport::MeshFrame;

    let caller = node().await;
    let peer = Server::start(Arc::new(Mock::default())).await;
    let mut remote = peer.connect().await;
    let local = peer.create(&mut remote).await;
    let mut thread = peer.hub.storage.get_thread(&local).unwrap().unwrap();
    thread.thread_id = ThreadId(format!("chat_{}_{}_retry", caller.node, peer.node));
    peer.hub.storage.create_thread(&thread).unwrap();
    let from_peer = paired_router(&caller, &peer).await;
    let to_caller = paired_router(&peer, &caller).await;
    let mut frames = from_peer.subscribe();
    let mut snapshot = async || {
        timeout(Duration::from_secs(3), async {
            loop {
                if let (_, MeshFrame::Event(value)) = frames.recv().await.unwrap()
                    && value.get("chat_approvals").is_some()
                {
                    return value;
                }
            }
        })
        .await
        .expect("missing remote approval snapshot")
    };
    let forward = |value| {
        to_caller
            .route_binary_stream(from_peer.node_id(), MeshFrame::Event(value))
            .unwrap();
    };
    let mut inbox = caller.connect().await;
    let mut ws = caller.connect().await;
    let turn = call(
        &mut remote,
        "thread.prompt",
        json!({
            "thread_id":thread.thread_id,"text":"edit before approval"
        }),
    )
    .await;
    assert!(turn["result"].is_string(), "{turn}");
    forward(snapshot().await);
    let requests = pending(&mut inbox).await;
    assert_eq!(requests[0]["turn_id"], turn["result"]);

    let decision = call(&mut remote, "inbox.resolve_permission", json!({
        "target_node_id":peer.node,"request_id":requests[0]["request_id"],"decision":"reject_once"
    })).await;
    assert_eq!(decision.get("result"), Some(&Value::Null), "{decision}");
    assert_eq!(snapshot().await["chat_approvals"], json!([])); // Drop the first empty page.
    assert_eq!(
        call(&mut ws, "inbox.list", json!({})).await["result"],
        requests
    );

    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    let retry = snapshot().await;
    assert_eq!(retry["chat_approvals"], json!([]));
    forward(retry);
    assert_eq!(pending(&mut inbox).await, json!([]));
    assert_eq!(
        call(&mut ws, "inbox.list", json!({})).await["result"],
        json!([])
    );
}

#[tokio::test]
async fn remote_mount_chat_lag_recovers_and_offline_preserves_local_chat_and_pty() {
    use pty_shell::{input, output_until};
    let caller = node().await;
    let peer = node().await;
    let mut ws = caller.connect().await;
    let (thread, _) = mount_remote_chat(&caller, &mut ws, &peer).await;
    let local = call(&mut ws, "thread.create", caller.create_params()).await;
    let local: ThreadId = serde_json::from_value(local["result"]["thread_id"].clone()).unwrap();
    assert!(subscribe(&mut ws, &local, 0).await.is_empty());
    assert!(subscribe(&mut ws, &thread.thread_id, 0).await.is_empty());

    // With no yield on this runtime the 256-slot channel loses only the quiet thread's hint.
    let mut noisy = thread.clone();
    noisy.thread_id = ThreadId(format!("chat_offline_{}_busy", peer.node));
    peer.hub.storage.create_thread(&noisy).unwrap();
    let append = |server: &Server, id: &ThreadId| {
        server
            .hub
            .append(
                id,
                &TurnId("turn".into()),
                ThreadEventKind::AssistantDelta,
                &json!({"text":"live"}),
            )
            .unwrap()
    };
    let quiet = append(&peer, &thread.thread_id);
    for _ in 0..256 {
        append(&peer, &noisy.thread_id);
    }
    assert_eq!(event(&mut ws).await, quiet);

    let shell = if cfg!(windows) { "cmd.exe" } else { "/bin/sh" };
    let spawned = call(&mut ws, "pty.spawn", json!({
        "target_node_id":caller.node,"cwd":caller.dir.path(),"create_new_worktree":false,
        "session_kind":{"kind":"plain_shell","shell_override":shell},"initial_cols":120,"initial_rows":30
    })).await;
    assert_eq!(spawned["result"]["running"], true, "{spawned}");
    let id = spawned["result"]["pty_id"].as_str().unwrap();
    let attached = call(
        &mut ws,
        "pty.attach",
        json!({
            "target_node_id":caller.node,"pty_id":id,"last_byte_offset":0
        }),
    )
    .await;
    assert_eq!(attached["result"]["running"], true, "{attached}");
    let mut cursor = 0;
    input(&mut ws, id, "echo READY").await;
    output_until(&mut ws, id, &mut cursor, "READY").await;
    let _dir = peer.shutdown().await;
    wait_until(|| async {
        let hosts = call(&mut caller.connect().await, "hosts.list", json!({})).await;
        hosts["result"]["servers"][0]["online"] == false
    })
    .await;
    // Force the established subscription's recovery poll through the offline route.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    let offline = call(
        &mut caller.connect().await,
        "thread.subscribe",
        json!({"thread_id":thread.thread_id,"after_seq":1}),
    )
    .await;
    assert_eq!(offline["error"]["code"], 404, "{offline}");
    input(&mut ws, id, "echo STILL_ALIVE").await;
    output_until(&mut ws, id, &mut cursor, "STILL_ALIVE").await;
    let live = append(&caller, &local);
    loop {
        let frame = receive(&mut ws).await;
        if frame.is_binary() || frame.is_ping() {
            continue;
        }
        let msg: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        assert_eq!(msg["params"]["event"], json!(live));
        break;
    }
    let killed = call(
        &mut caller.connect().await,
        "pty.kill",
        json!({"target_node_id":caller.node,"pty_id":id}),
    )
    .await;
    assert_eq!(killed["result"]["pty_id"], id, "{killed}");
}

#[tokio::test]
async fn remote_mount_chat_timeout_and_bad_list_are_isolated() {
    use hitchd_mesh::{
        identity::NodeIdentity, peer_store::PeerTrustStore, relay::MeshRouter, transport::MeshFrame,
    };
    let caller = node().await;
    let healthy = node().await;
    let mut ws = caller.connect().await;
    let (thread, _) = mount_remote_chat(&caller, &mut ws, &healthy).await;
    let local = call(&mut ws, "thread.create", caller.create_params()).await;
    let local: ThreadId = serde_json::from_value(local["result"]["thread_id"].clone()).unwrap();
    let invite = call(
        &mut ws,
        "hosts.advertise_link_create",
        json!({"bind_addr":caller.addr.to_string()}),
    )
    .await;
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let identity = Arc::new(NodeIdentity::load_or_generate(&home).unwrap());
    let storage = Arc::new(hitchd_storage::Storage::open(dir.path(), Default::default()).unwrap());
    let peers = Arc::new(PeerTrustStore::open(&home, storage).unwrap());
    let bad = ThreadId(format!(
        "chat_{}_{}_test",
        caller.node,
        identity.node_id().0
    ));
    let (tx, mut requests) = mpsc::unbounded_channel();
    let router = MeshRouter::new(identity, peers, move |_, req| {
        let (reply, rx) = tokio::sync::oneshot::channel();
        tx.send((req.call, reply)).unwrap();
        async move {
            JsonRpcResponse::Success(JsonRpcSuccess {
                jsonrpc: JsonRpcVersion::V2,
                id: req.id,
                result: rx.await.unwrap(),
            })
        }
    });
    let target = router
        .pair(invite["result"]["access_link"].as_str().unwrap())
        .await
        .unwrap();
    let mut next_request = async || {
        timeout(Duration::from_secs(5), requests.recv())
            .await
            .unwrap()
            .unwrap()
    };
    let mut forged = thread.clone();
    forged.thread_id = bad.clone();
    forged.origin_node_id = router.node_id().clone();
    for field in ["thread_id", "origin_node_id"] {
        send(&mut ws, "thread.set_model", json!({
            "thread_id":bad,"adapter":{"slot":"codex"},"model":"model"
        })).await;
        let (request, reply) = next_request().await;
        assert!(matches!(request, RpcCall::ThreadSetModel(_)));
        let mut swapped = json!(forged);
        swapped[field] = json!(thread)[field].clone();
        reply.send(swapped).unwrap();
        assert_eq!(next(&mut ws).await["error"]["code"], 403, "{field}");
    }
    for page in [json!({"invalid":true}), json!([forged, thread])] {
        send(&mut ws, "thread.list", json!({})).await;
        let (request, reply) = next_request().await;
        assert!(matches!(request, RpcCall::ThreadList(_)));
        reply.send(page).unwrap();
        let list = next(&mut ws).await;
        let rows = list["result"].as_array().unwrap();
        assert_eq!(rows.len(), 2, "{list}");
        for id in [&thread.thread_id, &local] {
            assert!(
                rows.iter().any(|row| row["thread_id"] == json!(id)),
                "{list}"
            );
        }
    }

    assert!(subscribe(&mut ws, &thread.thread_id, 0).await.is_empty());
    send(
        &mut ws,
        "thread.subscribe",
        json!({"thread_id":bad,"after_seq":0}),
    )
    .await;
    let (request, reply) = next_request().await;
    assert!(matches!(request, RpcCall::ThreadSubscribe(_)));
    reply.send(json!([])).unwrap();
    assert_eq!(next(&mut ws).await["result"], json!([]));
    let hint = || {
        router
            .route_binary_stream(
                &target,
                MeshFrame::Event(json!({"chat_changed":bad,"seq":1})),
            )
            .unwrap()
    };
    hint();
    let (request, stalled) = next_request().await;
    assert!(matches!(request, RpcCall::ThreadSubscribe(_)));
    send(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":bad,"text":"timeout"}),
    )
    .await;
    let (request, prompt) = next_request().await;
    assert!(matches!(request, RpcCall::ThreadPrompt(_)));
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::time::resume();
    let timed_out = next(&mut ws).await;
    assert_eq!(timed_out["error"]["code"], 408, "{timed_out}");
    stalled.send(json!([])).unwrap();
    prompt.send(json!("late")).unwrap();
    let live = healthy
        .hub
        .append(
            &thread.thread_id,
            &TurnId("turn".into()),
            ThreadEventKind::AssistantDelta,
            &json!({"text":"still online"}),
        )
        .unwrap();
    assert_eq!(event(&mut ws).await, live);
    hint();
    let (request, reply) = next_request().await;
    assert!(
        matches!(request, RpcCall::ThreadSubscribe(p) if p.thread_id == bad && p.after_seq == 0)
    );
    reply.send(json!([])).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn labeled_mount_owns_threads_and_filters_within_project() {
    let server = node().await;
    let mut ws = server.connect().await;
    let project = call(
        &mut ws,
        "project.upsert",
        json!({"project_id":"project","name":"App","max_auto_cycles":3,"verify_commands":[]}),
    )
    .await;
    assert_eq!(project["result"]["project_id"], "project", "{project}");
    let mut mount = json!({
        "mount_id":"dev","label":"  Development  ","project_id":"project",
        "node_id":server.node,"role":"primary-dev","local_path":server.dir.path(),
        "strategy_kind":"git_worktree"
    });
    let saved = call(&mut ws, "mount.upsert", mount.clone()).await;
    assert_eq!(saved["result"]["label"], "Development", "{saved}");
    mount.as_object_mut().unwrap().remove("label");
    let legacy = call(&mut ws, "mount.upsert", mount.clone()).await;
    assert_eq!(legacy["result"]["label"], "Development", "{legacy}");

    let mut params = server.create_params();
    params["mount_id"] = json!("dev");
    params["project_id"] = json!("other");
    let rejected = call(&mut ws, "thread.create", params.clone()).await;
    assert_eq!(rejected["error"]["code"], -32602, "{rejected}");
    assert!(server.hub.storage.list_threads().unwrap().is_empty());
    params.as_object_mut().unwrap().remove("project_id");
    let created = call(&mut ws, "thread.create", params).await;
    assert_eq!(created["result"]["mount_id"], "dev", "{created}");
    assert_eq!(created["result"]["project_id"], "project", "{created}");
    let mut second = mount.clone();
    let path = server.dir.path().join("other");
    fs::create_dir(&path).unwrap();
    second["mount_id"] = json!("second");
    second["local_path"] = json!(path);
    second["label"] = json!("Second");
    let saved = call(&mut ws, "mount.upsert", second.clone()).await;
    assert_eq!(saved["result"]["mount_id"], "second", "{saved}");
    assert_eq!(saved["result"]["label"], "Second");
    let mut params = server.create_params();
    params["mount_id"] = json!("second");
    let other = call(&mut ws, "thread.create", params).await;
    assert_eq!(other["result"]["mount_id"], "second", "{other}");
    assert_eq!(other["result"]["project_id"], "project", "{other}");
    let all = call(&mut ws, "thread.list", json!({"project_id":"project"})).await;
    assert_eq!(all["result"].as_array().unwrap().len(), 2);
    let list = call(&mut ws, "thread.list", json!({"mount_id":"dev"})).await;
    assert_eq!(list["result"], json!([created["result"]]));
    let excluded = call(
        &mut ws,
        "thread.list",
        json!({"project_id":"other","mount_id":"dev"}),
    )
    .await;
    assert_eq!(excluded["result"], json!([]));
    mount["label"] = json!("  ");
    let cleared = call(&mut ws, "mount.upsert", mount).await;
    assert_eq!(cleared["result"]["mount_id"], "dev", "{cleared}");
    assert!(cleared["result"].get("label").is_none());

    let deleted = call(&mut ws, "mount.delete", json!({"mount_id":"second"})).await;
    assert_eq!(deleted["result"]["deleted"], true, "{deleted}");
    second.as_object_mut().unwrap().remove("label");
    let rebuilt = call(&mut ws, "mount.upsert", second).await;
    assert_eq!(rebuilt["result"]["mount_id"], "second", "{rebuilt}");
    assert!(rebuilt["result"].get("label").is_none());

    let ops = hitchd_mesh::oplog::MeshOplogStore::open(
        server.dir.path(),
        &server.hub.storage,
        NodeId(server.node.clone()),
        hitchd_storage::SecretRedactor::default(),
    )
    .unwrap()
    .export_ops_since(&Default::default(), 10)
    .unwrap();
    let labels: Vec<_> = ops
        .iter()
        .filter(|op| op.entity_kind == "mount" && op.op_action == "upsert")
        .map(|op| op.payload_json.get("label").unwrap())
        .collect();
    assert_eq!(
        json!(labels),
        json!(["Development", "Development", "Second", null, null])
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cross_node_mounts_fencing_lease_and_stale_epoch_rejection() {
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    let mut ws_b = b.connect().await;
    pair(&mut ws_a, &b).await;

    let src_dir = a.dir.path().join("src_repo");
    let dst_dir = b.dir.path().join("win_debug_repo");
    let ro_dir = b.dir.path().join("readonly_spec");
    fs::create_dir_all(&src_dir).unwrap();
    fs::create_dir_all(&dst_dir).unwrap();
    fs::create_dir_all(&ro_dir).unwrap();
    fs::write(src_dir.join("app.rs"), "pub fn v() -> u32 { 2 }\n").unwrap();
    fs::write(dst_dir.join("app.rs"), "pub fn v() -> u32 { 1 }\n").unwrap();
    fs::write(ro_dir.join("spec.md"), "# immutable\n").unwrap();

    // 1. Create project on node A and wait for oplog push to node B.
    let proj = call(
        &mut ws_a,
        "project.upsert",
        json!({
            "project_id": "proj-fencing",
            "name": "Fencing Project",
            "max_auto_cycles": 3,
            "verify_commands": []
        }),
    )
    .await;
    assert_eq!(proj["result"]["project_id"], "proj-fencing", "{proj}");

    wait_until(|| async {
        b.hub
            .storage
            .get_project(&ProjectId("proj-fencing".into()))
            .unwrap()
            .is_some()
    })
    .await;

    // 2. Register source mount on A, exclusive + readonly mounts on B.
    let m_a = call(
        &mut ws_a,
        "mount.upsert",
        json!({
            "mount_id": "mnt-src-a",
            "project_id": "proj-fencing",
            "node_id": a.node,
            "role": "primary-dev",
            "local_path": src_dir.to_str().unwrap(),
            "strategy_kind": "git_worktree"
        }),
    )
    .await;
    assert_eq!(m_a["result"]["mount_id"], "mnt-src-a", "{m_a}");

    let m_b = call(
        &mut ws_b,
        "mount.upsert",
        json!({
            "mount_id": "mnt-win-b",
            "project_id": "proj-fencing",
            "node_id": b.node,
            "role": "windows-debug",
            "local_path": dst_dir.to_str().unwrap(),
            "strategy_kind": "in_place_exclusive"
        }),
    )
    .await;
    assert_eq!(m_b["result"]["mount_id"], "mnt-win-b", "{m_b}");

    let m_ro = call(
        &mut ws_b,
        "mount.upsert",
        json!({
            "mount_id": "mnt-ro-b",
            "project_id": "proj-fencing",
            "node_id": b.node,
            "role": "readonly-spec",
            "local_path": ro_dir.to_str().unwrap(),
            "strategy_kind": "read_only"
        }),
    )
    .await;
    assert_eq!(m_ro["result"]["mount_id"], "mnt-ro-b", "{m_ro}");

    // Wait for B's mounts to replicate to A so A can transparently route lease RPCs.
    wait_until(|| async {
        a.hub
            .storage
            .get_mount(&MountId("mnt-win-b".into()))
            .unwrap()
            .is_some()
            && a.hub
                .storage
                .get_mount(&MountId("mnt-ro-b".into()))
                .unwrap()
                .is_some()
    })
    .await;

    // 3. Node A acquires exclusive lease on B's mount transparently -> epoch = 1.
    let lease1 = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "mount_id": "mnt-win-b",
            "run_id": "run-1",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(lease1["result"]["lease_epoch"], 1, "{lease1}");

    let verified1 = call(
        &mut ws_a,
        "mount.lease_verify",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-1",
            "lease_epoch": 1
        }),
    )
    .await;
    assert_eq!(verified1["result"]["valid"], true, "{verified1}");
    assert_eq!(verified1["result"]["current_epoch"], 1);

    let renewed1 = call(
        &mut ws_a,
        "mount.lease_renew",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-1",
            "lease_epoch": 1,
            "ttl_ms": 90_000
        }),
    )
    .await;
    assert_eq!(renewed1["result"]["lease_epoch"], 1, "{renewed1}");

    // Competing run cannot steal an active lease.
    let stolen = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-2",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(stolen["error"]["code"], 409, "{stolen}");

    // 4. Release epoch 1, second run acquires epoch 2.
    let rel = call(
        &mut ws_a,
        "mount.lease_release",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-1",
            "lease_epoch": 1
        }),
    )
    .await;
    assert_eq!(rel.get("result"), Some(&Value::Null), "{rel}");

    let lease2 = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-win-b",
            "run_id": "run-2",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(lease2["result"]["lease_epoch"], 2, "{lease2}");

    // 5. Stale epoch = 1 sync packet MUST be rejected by B with zero bytes modified on disk.
    let stale_sync = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-src-a",
            "target_mount_id": "mnt-win-b",
            "lease_epoch": 1,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(stale_sync["error"]["code"], 409, "{stale_sync}");
    assert_eq!(
        fs::read_to_string(dst_dir.join("app.rs")).unwrap(),
        "pub fn v() -> u32 { 1 }\n"
    );

    // 6. Read-only mount rejects both lease acquisition and remote sync writes.
    let ro_lease = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-ro-b",
            "run_id": "run-ro",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(ro_lease["error"]["code"], 403, "{ro_lease}");

    let ro_sync = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-src-a",
            "target_mount_id": "mnt-ro-b",
            "lease_epoch": 1,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(ro_sync["error"]["code"], 403, "{ro_sync}");
    assert_eq!(
        fs::read_to_string(ro_dir.join("spec.md")).unwrap(),
        "# immutable\n"
    );

    // 7. Current epoch = 2 sync succeeds and updates destination file.
    let good_sync = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-src-a",
            "target_mount_id": "mnt-win-b",
            "lease_epoch": 2,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(
        good_sync["result"]["changed_paths"],
        json!(["app.rs"]),
        "{good_sync}"
    );
    assert_eq!(
        fs::read_to_string(dst_dir.join("app.rs")).unwrap(),
        "pub fn v() -> u32 { 2 }\n"
    );
    fs::write(src_dir.join("app.rs"), "pub fn v() -> u32 { 3 }\n").unwrap();
    let synced = super::cli_workspace::cli(&a,&["workspace","sync","--node",&b.node,
        "--source-mount","mnt-src-a","--target-mount","mnt-win-b","--epoch","2"]).await;
    assert_eq!(synced["changed_paths"],json!(["app.rs"]));
    assert_eq!(fs::read_to_string(dst_dir.join("app.rs")).unwrap(),"pub fn v() -> u32 { 3 }\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bot_dual_fence_capability_token_wake_and_takeover_handoff() {
    let (a, b) = (bot_node().await, bot_node().await);
    let mut ws_a = a.connect().await;
    let mut events_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    let proj = call(
        &mut ws_a,
        "project.upsert",
        json!({"project_id": "proj-bot", "name": "Bot Project"}),
    )
    .await;
    assert_eq!(proj["result"]["project_id"], "proj-bot");

    // 1. Create two resident bots: one restricted to node A (node B NOT visible), one with both.
    let bot_restricted = call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-restricted",
            "name": "Local Only Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;
    assert_eq!(bot_restricted["result"]["bot_id"], "bot-restricted", "{bot_restricted}");

    let bot_ev = recv_event_matching(&mut events_a, |msg| {
        msg["method"] == "event.bot_updated" && msg["params"]["bot_id"] == "bot-restricted"
    })
    .await;
    assert_eq!(bot_ev["params"]["sleep_status"], "awake");

    let bot_all = call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-all",
            "name": "Cross Node Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;
    assert_eq!(bot_all["result"]["bot_id"], "bot-all", "{bot_all}");

    // 2. Persist mind files under ~/.hitch/mind/bots/<id>/ and test wake dedup (zero re-injection).
    let mind = call(
        &mut ws_a,
        "bot.mind_put",
        json!({
            "bot_id": "bot-restricted",
            "soul_md": "# Soul v1\nBe precise.",
            "memory_md": "# Memory v1\nKnown facts."
        }),
    )
    .await;
    assert_eq!(mind["result"]["soul_md"], "# Soul v1\nBe precise.", "{mind}");
    let soul_path = a
        .dir
        .path()
        .join("mind")
        .join("bots")
        .join("bot-restricted")
        .join("SOUL.md");
    assert_eq!(fs::read_to_string(&soul_path).unwrap(), "# Soul v1\nBe precise.");

    let slept = call(&mut ws_a, "bot.sleep", json!({"bot_id": "bot-restricted"})).await;
    assert_eq!(slept["result"]["sleep_status"], "sleeping");

    // An unchanged wake keeps both document hashes.
    let woke1 = call(&mut ws_a, "bot.wake", json!({"bot_id": "bot-restricted"})).await;
    assert_eq!(woke1["result"]["sleep_status"], "awake");
    assert_eq!(
        woke1["result"]["soul_sha256"],
        slept["result"]["soul_sha256"]
    );
    assert_eq!(
        woke1["result"]["memory_sha256"],
        slept["result"]["memory_sha256"]
    );
    call(&mut ws_a, "bot.sleep", json!({"bot_id": "bot-restricted"})).await;
    fs::write(&soul_path, "# Soul v2\nUpdated instructions.").unwrap();
    let woke = call(&mut ws_a, "bot.wake", json!({"bot_id": "bot-restricted"})).await;
    assert_eq!(woke["result"]["sleep_status"], "awake");
    assert_ne!(
        woke["result"]["soul_sha256"],
        woke1["result"]["soul_sha256"]
    );
    // 3. ProjectTakeover handoff: binding a new lead automatically deactivates the old lead.
    let t1 = call(
        &mut ws_a,
        "takeover.bind",
        json!({
            "takeover_id": "to-1",
            "project_id": "proj-bot",
            "bot_id": "bot-restricted",
            "role": "lead",
            "autonomy_mode": "supervised",
            "allowed_profiles": ["prof-rust"]
        }),
    )
    .await;
    assert_eq!(t1["result"]["active"], true, "{t1}");

    let t2 = call(
        &mut ws_a,
        "takeover.bind",
        json!({
            "takeover_id": "to-2",
            "project_id": "proj-bot",
            "bot_id": "bot-all",
            "role": "lead",
            "autonomy_mode": "autonomous",
            "allowed_profiles": ["prof-rust"]
        }),
    )
    .await;
    assert_eq!(t2["result"]["active"], true, "{t2}");

    let takeovers = call(
        &mut ws_a,
        "takeover.list",
        json!({"project_id": "proj-bot"}),
    )
    .await;
    let list = takeovers["result"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    let old = list.iter().find(|t| t["takeover_id"] == "to-1").unwrap();
    let cur = list.iter().find(|t| t["takeover_id"] == "to-2").unwrap();
    assert_eq!(old["active"], false);
    assert_eq!(cur["active"], true);

    let to_ev = recv_event_matching(&mut events_a, |msg| {
        msg["method"] == "event.takeover_updated" && msg["params"]["takeover_id"] == "to-2"
    })
    .await;
    assert_eq!(to_ev["params"]["active"], true);

    // 4. Dual-fence BotCapabilityToken enforcement across node A -> node B.
    let b_node = NodeId(b.node.clone());
    let probe_call = RpcCall::NodeAgentsProbe(NodeTarget {
        target_node_id: b_node.clone(),
    });

    // Fence 1 (host-side): bot-restricted cannot target node B.
    let err_host = a
        .state
        .dispatch_bot_remote_request(
            &b_node,
            &BotId("bot-restricted".into()),
            None,
            None,
            probe_call.clone(),
        )
        .await
        .unwrap_err();
    assert_eq!(err_host.code, 403);

    // Fence 2a (target-side): bypassing host check with a legitimately signed token whose
    // visible_nodes omits node B MUST be hard-rejected by node B.
    let restricted_token = a
        .state
        .issue_bot_token(&BotId("bot-restricted".into()), None, 60_000)
        .unwrap();
    let err_target_vis = a
        .state
        .dispatch_bot_remote_with_token(&b_node, restricted_token.clone(), None, probe_call.clone())
        .await
        .unwrap_err();
    assert_eq!(err_target_vis.code, 403);
    assert!(
        err_target_vis.message.contains("not visible"),
        "{}",
        err_target_vis.message
    );

    // Fence 2b (target-side): forging/tampering visible_nodes on the token breaks Ed25519 signature.
    let mut forged = restricted_token;
    forged.visible_nodes.push(b_node.clone());
    let err_forged = a
        .state
        .dispatch_bot_remote_with_token(&b_node, forged, None, probe_call.clone())
        .await
        .unwrap_err();
    assert_eq!(err_forged.code, 403);
    assert!(
        err_forged.message.contains("signature"),
        "{}",
        err_forged.message
    );

    // Fence 2c (target-side): authorized node B but disallowed profile is hard-rejected by node B.
    let scoped_token = a
        .state
        .issue_bot_token(
            &BotId("bot-all".into()),
            Some(&ProjectId("proj-bot".into())),
            60_000,
        )
        .unwrap();
    let err_profile = a
        .state
        .dispatch_bot_remote_with_token(
            &b_node,
            scoped_token.clone(),
            Some("prof-disallowed"),
            probe_call.clone(),
        )
        .await
        .unwrap_err();
    assert_eq!(err_profile.code, 403);
    assert!(
        err_profile.message.contains("not allowed"),
        "{}",
        err_profile.message
    );

    // Positive path: authorized bot-all with allowed profile succeeds on node B.
    let allowed = a
        .state
        .dispatch_bot_remote_request(
            &b_node,
            &BotId("bot-all".into()),
            Some(&ProjectId("proj-bot".into())),
            Some("prof-rust"),
            probe_call,
        )
        .await
        .unwrap();
    let probes = allowed.as_array().unwrap();
    assert_eq!(probes.len(), 6);
    assert!(probes.iter().any(|p| p["adapter"]["slot"] == "omp"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cold_restart_recovers_all_m5_persisted_entities() {
    let srv = bot_node().await;
    let dir = srv.dir.clone();
    let node_id = srv.node.clone();
    let repo_dir = dir.path().join("persist_repo");
    fs::create_dir_all(&repo_dir).unwrap();

    let mut ws = srv.connect().await;
    call(
        &mut ws,
        "project.upsert",
        json!({
            "project_id": "proj-persist",
            "name": "Persistent Project",
            "max_auto_cycles": 3,
            "verify_commands": ["echo ok"]
        }),
    )
    .await;
    call(
        &mut ws,
        "mount.upsert",
        json!({
            "mount_id": "mnt-persist",
            "project_id": "proj-persist",
            "node_id": node_id,
            "role": "primary-dev",
            "local_path": repo_dir.to_str().unwrap(),
            "strategy_kind": "in_place_exclusive"
        }),
    )
    .await;
    let lease = call(
        &mut ws,
        "mount.lease_acquire",
        json!({
            "mount_id": "mnt-persist",
            "run_id": "run-persist",
            "holder_node_id": node_id,
            "ttl_ms": 120_000
        }),
    )
    .await;
    assert_eq!(lease["result"]["lease_epoch"], 1, "{lease}");

    call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": "bot-persist",
            "name": "Persistent Bot",
            "host_node_id": node_id,
            "visible_nodes": [node_id],
            "default_profile": "prof-default"
        }),
    )
    .await;
    let mind_before = call(
        &mut ws,
        "bot.mind_put",
        json!({
            "bot_id": "bot-persist",
            "soul_md": "# Persistent Soul",
            "memory_md": "# Persistent Memory"
        }),
    )
    .await;
    call(
        &mut ws,
        "takeover.bind",
        json!({
            "takeover_id": "to-persist",
            "project_id": "proj-persist",
            "bot_id": "bot-persist",
            "role": "lead",
            "autonomy_mode": "supervised",
            "allowed_profiles": ["prof-default"]
        }),
    )
    .await;

    // Shut down server and wait for SQLite lock release.
    ws.close(None).await.unwrap();
    drop(ws);
    srv.shutdown().await;
    let reopened = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_enabled_for_test();
    let restarted = Server::bind(dir, reopened).await;
    let mut ws2 = restarted.connect().await;

    let proj = call(&mut ws2, "project.get", json!({"project_id": "proj-persist"})).await;
    assert_eq!(proj["result"]["name"], "Persistent Project");

    let mounts = call(&mut ws2, "mount.list", json!({"project_id": "proj-persist"})).await;
    assert_eq!(mounts["result"].as_array().unwrap().len(), 1);
    assert_eq!(mounts["result"][0]["mount_id"], "mnt-persist");

    let lease_check = call(
        &mut ws2,
        "mount.lease_verify",
        json!({
            "mount_id": "mnt-persist",
            "run_id": "run-persist",
            "lease_epoch": 1
        }),
    )
    .await;
    assert_eq!(lease_check["result"]["valid"], true, "{lease_check}");
    assert_eq!(lease_check["result"]["current_epoch"], 1);

    let bot = call(&mut ws2, "bot.get", json!({"bot_id": "bot-persist"})).await;
    assert_eq!(bot["result"]["name"], "Persistent Bot");

    let mind_after = call(&mut ws2, "bot.mind_get", json!({"bot_id": "bot-persist"})).await;
    assert_eq!(mind_after["result"], mind_before["result"]);

    let takeovers = call(&mut ws2, "takeover.list", json!({"project_id": "proj-persist"})).await;
    assert_eq!(takeovers["result"].as_array().unwrap().len(), 1);
    assert_eq!(takeovers["result"][0]["takeover_id"], "to-persist");
    assert_eq!(takeovers["result"][0]["active"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p0_2_git_worktree_requires_active_lease_and_rejects_expired_or_switched_epoch() {
    let (a, b) = (node().await, node().await);
    let mut ws_a = a.connect().await;
    let mut ws_b = b.connect().await;
    pair(&mut ws_a, &b).await;

    let src_dir = a.dir.path().join("wt_src");
    let dst_dir = b.dir.path().join("wt_dst");
    fs::create_dir_all(&src_dir).unwrap();
    fs::create_dir_all(&dst_dir).unwrap();
    fs::write(src_dir.join("main.rs"), "fn main() { println!(\"v2\"); }\n").unwrap();
    fs::write(dst_dir.join("main.rs"), "fn main() { println!(\"v1\"); }\n").unwrap();

    call(
        &mut ws_a,
        "project.upsert",
        json!({"project_id": "proj-p02", "name": "P0-2 Project"}),
    )
    .await;
    wait_until(|| async {
        b.hub
            .storage
            .get_project(&ProjectId("proj-p02".into()))
            .unwrap()
            .is_some()
    })
    .await;

    call(
        &mut ws_a,
        "mount.upsert",
        json!({
            "mount_id": "mnt-wt-src",
            "project_id": "proj-p02",
            "node_id": a.node,
            "role": "primary-dev",
            "local_path": src_dir.to_str().unwrap(),
            "strategy_kind": "git_worktree"
        }),
    )
    .await;
    call(
        &mut ws_b,
        "mount.upsert",
        json!({
            "mount_id": "mnt-wt-dst",
            "project_id": "proj-p02",
            "node_id": b.node,
            "role": "primary-dev",
            "local_path": dst_dir.to_str().unwrap(),
            "strategy_kind": "git_worktree"
        }),
    )
    .await;
    wait_until(|| async {
        a.hub
            .storage
            .get_mount(&MountId("mnt-wt-dst".into()))
            .unwrap()
            .is_some()
    })
    .await;

    // (a) GitWorktree without any lease (lease_epoch = 0) MUST be rejected with zero disk edits.
    let no_lease = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-wt-src",
            "target_mount_id": "mnt-wt-dst",
            "lease_epoch": 0,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(no_lease["error"]["code"], 409, "{no_lease}");
    assert_eq!(
        fs::read_to_string(dst_dir.join("main.rs")).unwrap(),
        "fn main() { println!(\"v1\"); }\n"
    );

    // (b) Short-lived lease that expires before sync -> rejected with zero disk edits.
    let short_lease = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-wt-dst",
            "run_id": "run-short",
            "holder_node_id": a.node,
            "ttl_ms": 50
        }),
    )
    .await;
    assert_eq!(short_lease["result"]["lease_epoch"], 1, "{short_lease}");
    tokio::time::sleep(Duration::from_millis(80)).await;
    let expired_sync = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-wt-src",
            "target_mount_id": "mnt-wt-dst",
            "lease_epoch": 1,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(expired_sync["error"]["code"], 409, "{expired_sync}");
    assert_eq!(
        fs::read_to_string(dst_dir.join("main.rs")).unwrap(),
        "fn main() { println!(\"v1\"); }\n"
    );

    // Acquire epoch 2, verify old epoch 1 is still rejected, then epoch 2 succeeds.
    let lease2 = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-wt-dst",
            "run_id": "run-2",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(lease2["result"]["lease_epoch"], 2, "{lease2}");
    let stale_sync = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-wt-src",
            "target_mount_id": "mnt-wt-dst",
            "lease_epoch": 1,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(stale_sync["error"]["code"], 409, "{stale_sync}");
    assert_eq!(
        fs::read_to_string(dst_dir.join("main.rs")).unwrap(),
        "fn main() { println!(\"v1\"); }\n"
    );

    let ok_sync = call(
        &mut ws_a,
        "mesh.sync_workspace",
        json!({
            "target_node_id": b.node,
            "source_mount_id": "mnt-wt-src",
            "target_mount_id": "mnt-wt-dst",
            "lease_epoch": 2,
            "hashes": {}
        }),
    )
    .await;
    assert_eq!(ok_sync["result"]["changed_paths"], json!(["main.rs"]), "{ok_sync}");
    assert_eq!(
        fs::read_to_string(dst_dir.join("main.rs")).unwrap(),
        "fn main() { println!(\"v2\"); }\n"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p1_8_remote_lease_enforces_origin_node_and_safe_integer_ttl() {
    let (a, b, c) = (node().await, node().await, node().await);
    let mut ws_a = a.connect().await;
    let mut ws_b = b.connect().await;
    let mut ws_c = c.connect().await;
    pair(&mut ws_a, &b).await;
    pair(&mut ws_c, &b).await;

    let repo_b = b.dir.path().join("lease_repo");
    fs::create_dir_all(&repo_b).unwrap();

    call(
        &mut ws_b,
        "project.upsert",
        json!({"project_id": "proj-p18", "name": "Lease Guard Project"}),
    )
    .await;
    call(
        &mut ws_b,
        "mount.upsert",
        json!({
            "mount_id": "mnt-p18",
            "project_id": "proj-p18",
            "node_id": b.node,
            "role": "windows-debug",
            "local_path": repo_b.to_str().unwrap(),
            "strategy_kind": "in_place_exclusive"
        }),
    )
    .await;

    // (a) ttl_ms = MAX_SAFE_INTEGER overflows safe integer expiry -> rejected & mount stays unlocked.
    let overflow = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-p18",
            "run_id": "run-overflow",
            "holder_node_id": a.node,
            "ttl_ms": hitchd_protocol::MAX_SAFE_INTEGER
        }),
    )
    .await;
    assert_eq!(overflow["error"]["code"], -32602, "{overflow}");

    // (b-1) Node C tries to impersonate Node A when acquiring a lease on B -> rejected 403.
    let spoof_acq = call(
        &mut ws_c,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-p18",
            "run_id": "run-spoof",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(spoof_acq["error"]["code"], 403, "{spoof_acq}");

    // Node A legitimately acquires epoch 1 on B.
    let lease_a = call(
        &mut ws_a,
        "mount.lease_acquire",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-p18",
            "run_id": "run-a",
            "holder_node_id": a.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(lease_a["result"]["lease_epoch"], 1, "{lease_a}");

    // (b-2) Node C tries to renew or release Node A's lease on B -> rejected 403.
    let hijack_renew = call(
        &mut ws_c,
        "mount.lease_renew",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-p18",
            "run_id": "run-a",
            "lease_epoch": 1,
            "ttl_ms": 60_000
        }),
    )
    .await;
    assert_eq!(hijack_renew["error"]["code"], 403, "{hijack_renew}");

    let hijack_release = call(
        &mut ws_c,
        "mount.lease_release",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-p18",
            "run_id": "run-a",
            "lease_epoch": 1
        }),
    )
    .await;
    assert_eq!(hijack_release["error"]["code"], 403, "{hijack_release}");

    // Node A's lease is still active and valid!
    let verify = call(
        &mut ws_a,
        "mount.lease_verify",
        json!({
            "target_node_id": b.node,
            "mount_id": "mnt-p18",
            "run_id": "run-a",
            "lease_epoch": 1
        }),
    )
    .await;
    assert_eq!(verify["result"]["valid"], true, "{verify}");
    assert_eq!(verify["result"]["current_epoch"], 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p0_4_bot_token_issuer_and_bot_id_checks_reject_spoofing_and_replay() {
    let (a, b, c) = (bot_node().await, bot_node().await, bot_node().await);
    let mut ws_a = a.connect().await;
    let mut ws_b = b.connect().await;
    let mut ws_c = c.connect().await;
    pair(&mut ws_a, &b).await;
    pair(&mut ws_c, &b).await;

    let repo_b = b.dir.path().join("repo_p04");
    init_git_repo(&repo_b);
    call(
        &mut ws_b,
        "project.upsert",
        json!({"project_id": "proj-p04", "name": "P0-4 Project", "verify_commands": ["exit 0"]}),
    )
    .await;
    call(
        &mut ws_b,
        "mount.upsert",
        json!({
            "mount_id": "mnt-p04",
            "project_id": "proj-p04",
            "node_id": b.node,
            "role": "primary-dev",
            "local_path": repo_b.to_str().unwrap(),
            "strategy_kind": "git_worktree"
        }),
    )
    .await;

    call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-a",
            "name": "Bot A",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;
    call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-b",
            "name": "Bot B",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;

    let b_node = NodeId(b.node.clone());
    let token_a = a
        .state
        .issue_bot_token(&BotId("bot-a".into()), None, 60_000)
        .unwrap();
    let token_b = a
        .state
        .issue_bot_token(&BotId("bot-b".into()), None, 60_000)
        .unwrap();
    let probe_call = RpcCall::NodeAgentsProbe(NodeTarget {
        target_node_id: b_node.clone(),
    });

    // (b) bot-a carrying bot-b's legitimately signed token -> MUST be rejected (bot_id mismatch).
    let spoof_bot_id = a
        .state
        .dispatch_bot_remote_with_token_as(
            &b_node,
            Some(&BotId("bot-a".into())),
            token_b.clone(),
            None,
            probe_call.clone(),
        )
        .await
        .unwrap_err();
    assert_eq!(spoof_bot_id.code, 403, "{spoof_bot_id:?}");

    // (c-1) Node C replays Node A's legitimately signed token to Node B via bot_dispatch -> MUST be rejected (issuer != origin).
    let replay_dispatch = c
        .state
        .dispatch_bot_remote_with_token(&b_node, token_a.clone(), None, probe_call)
        .await
        .unwrap_err();
    assert_eq!(replay_dispatch.code, 403, "{replay_dispatch:?}");
}

fn write_codex_probe_stub(dir: &std::path::Path) -> String {
    #[cfg(windows)]
    {
        let program = dir.join("fake-codex.cmd");
        std::fs::write(&program, "@echo off\r\necho logged in 1.0.0\r\n").unwrap();
        program.display().to_string()
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let program = dir.join("fake-codex");
        std::fs::write(&program, "#!/bin/sh\necho 'logged in 1.0.0'\n").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        program.display().to_string()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p0_4_real_cross_node_worker_spawn_enforces_bot_capability_token_end_to_end() {
    use hitchd_acp::config::NodeLocalConfig;
    use hitchd_orchestrator::{CallerScope, WorkerSpawnRequest, bot_host::build_caller_scope};

    let dir_a = tempfile::tempdir().unwrap();
    let home_a = HitchHomePaths::new(dir_a.path());
    let mut cfg_a = NodeLocalConfig::load_or_default(&home_a).unwrap();
    cfg_a.agents.codex.enabled = true;
    cfg_a.agents.codex.binary_path = Some(write_codex_probe_stub(dir_a.path()));
    cfg_a.save_atomic(&home_a).unwrap();
    let a = Server::bind(
        dir_a,
        GatewayState::open(home_a)
            .unwrap()
            .with_bots_enabled_for_test(),
    )
    .await;

    let dir_b = tempfile::tempdir().unwrap();
    let home_b = HitchHomePaths::new(dir_b.path());
    let mut cfg_b = NodeLocalConfig::load_or_default(&home_b).unwrap();
    cfg_b.agents.codex.enabled = true;
    cfg_b.agents.codex.binary_path = Some(write_codex_probe_stub(dir_b.path()));
    cfg_b.save_atomic(&home_b).unwrap();
    let mut state_b = GatewayState::open(home_b)
        .unwrap()
        .with_bots_enabled_for_test();
    state_b.spawner = Arc::new(Mock::default());
    let b = Server::bind(dir_b, state_b).await;

    let mut ws_a = a.connect().await;
    pair(&mut ws_a, &b).await;

    let b_node = NodeId(b.node.clone());
    call(
        &mut ws_a,
        "project.upsert",
        json!({"project_id": "proj-worker-cap", "name": "Worker Cap"}),
    )
    .await;
    call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-alpha",
            "name": "Bot Alpha",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-allowed"
        }),
    )
    .await;
    call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-beta",
            "name": "Bot Beta",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-allowed"
        }),
    )
    .await;
    call(
        &mut ws_a,
        "takeover.bind",
        json!({
            "takeover_id": "to-alpha",
            "project_id": "proj-worker-cap",
            "bot_id": "bot-alpha",
            "role": "lead",
            "autonomy_mode": "autonomous",
            "allowed_profiles": ["prof-allowed"]
        }),
    )
    .await;

    for pid in ["prof-allowed", "prof-disallowed"] {
        a.hub
            .storage
            .upsert_worker_profile(&WorkerProfile {
                profile_id: ProfileId(pid.into()),
                name: pid.into(),
                description: "test profile".into(),
                primary_adapter: AdapterKind::Codex,
                default_node_id: Some(b_node.clone()),
                default_model: None,
                default_effort: None,
                system_prompt_prefix: None,
                fallback_chain: vec![],
                max_turn_budget_usd: None,
                updated_at_ms: 1,
            })
            .unwrap();
    }

    let bot_alpha = a
        .state
        .bots()
        .get_bot(&BotId("bot-alpha".into()))
        .unwrap()
        .unwrap();
    let orchestrator = a.state.orchestrator();

    // 1. Authorized real cross-node worker_spawn with Bot -> remote_turn attaches BotCapabilityToken -> B verifies & executes.
    let mut ok_scope = build_caller_scope(&bot_alpha, None);
    ok_scope.project_id = Some(ProjectId("proj-worker-cap".into()));
    let run = orchestrator
        .worker_spawn(
            &ok_scope,
            WorkerSpawnRequest {
                prompt: "run authorized cross-node bot task".into(),
                profile_id: Some(ProfileId("prof-allowed".into())),
                node_id: Some(b_node.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let report = orchestrator
        .worker_wait(&ok_scope, &[run.run_id], 5_000)
        .await
        .unwrap()
        .pop()
        .expect("worker report");
    assert_eq!(report.status, WorkerRunStatus::Completed, "{report:?}");
    assert_eq!(report.executed_node_id, b_node);

    // 2. Target-node fence: bot-alpha carries bot-beta's signed token -> B's receive_worker rejects with 403.
    let token_beta = a
        .state
        .issue_bot_token(&BotId("bot-beta".into()), None, 60_000)
        .unwrap();
    let mismatched_bot_scope = CallerScope {
        mind_access_mode: BotMindAccessMode::ReadOnly,
        depth: 0,
        parent_thread_id: None,
        visible_nodes: Some(vec![b_node.clone()]),
        bot_id: Some(BotId("bot-alpha".into())),
        project_id: Some(ProjectId("proj-worker-cap".into())),
        bot_capability_token: Some(token_beta),
    };
    let bad_run1 = orchestrator
        .worker_spawn(
            &mismatched_bot_scope,
            WorkerSpawnRequest {
                prompt: "spoofed bot_id".into(),
                profile_id: Some(ProfileId("prof-allowed".into())),
                node_id: Some(b_node.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let bad_report1 = orchestrator
        .worker_wait(&mismatched_bot_scope, &[bad_run1.run_id], 5_000)
        .await
        .unwrap()
        .pop()
        .expect("bad worker report");
    assert_eq!(bad_report1.status, WorkerRunStatus::Failed, "{bad_report1:?}");
    assert!(
        bad_report1
            .error_summary
            .as_deref()
            .unwrap_or("")
            .contains("bot capability token"),
        "{bad_report1:?}"
    );

    // 3. Target-node fence: bot-alpha carries its scoped token (allowed_profiles=["prof-allowed"])
    //    but attempts to run prof-disallowed -> B's receive_worker rejects with 403!
    let scoped_token_alpha = a
        .state
        .issue_bot_token(
            &BotId("bot-alpha".into()),
            Some(&ProjectId("proj-worker-cap".into())),
            60_000,
        )
        .unwrap();
    let disallowed_profile_scope = CallerScope {
        mind_access_mode: BotMindAccessMode::ReadOnly,
        depth: 0,
        parent_thread_id: None,
        visible_nodes: Some(vec![b_node.clone()]),
        bot_id: Some(BotId("bot-alpha".into())),
        project_id: Some(ProjectId("proj-worker-cap".into())),
        bot_capability_token: Some(scoped_token_alpha),
    };
    let bad_run2 = orchestrator
        .worker_spawn(
            &disallowed_profile_scope,
            WorkerSpawnRequest {
                prompt: "disallowed profile".into(),
                profile_id: Some(ProfileId("prof-disallowed".into())),
                node_id: Some(b_node.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let bad_report2 = orchestrator
        .worker_wait(&disallowed_profile_scope, &[bad_run2.run_id], 5_000)
        .await
        .unwrap()
        .pop()
        .expect("disallowed profile report");
    assert_eq!(bad_report2.status, WorkerRunStatus::Failed, "{bad_report2:?}");
    assert!(
        bad_report2
            .error_summary
            .as_deref()
            .unwrap_or("")
            .contains("bot capability token"),
        "{bad_report2:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p1_5_remote_higher_hlc_bot_and_takeover_updates_not_dropped_after_local_writes() {
    use hitchd_mesh::{
        hlc::HlcTimestamp,
        oplog::{MeshOpRecord, MeshOplogStore},
    };
    use uuid::Uuid;

    let a = bot_node().await;
    let mut ws_a = a.connect().await;

    call(
        &mut ws_a,
        "project.upsert",
        json!({"project_id": "proj-hlc", "name": "HLC Project"}),
    )
    .await;

    // Direct local mutations via BotHostManager and ProjectTakeoverManager at the current millisecond
    // must NOT write a synthetic non-resetting pseudo-HLC that blocks same-ms canonical remote ops!
    let t_now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    for i in 0..6 {
        a.state
            .bots()
            .upsert_bot(
                BotUpsertParams {
                    bot_id: BotId("bot-hlc-direct".into()),
                    name: format!("Direct Local Bot v{i}"),
                    host_node_id: NodeId(a.node.clone()),
                    visible_nodes: vec![NodeId(a.node.clone())],
                    default_profile: ProfileId("prof-rust".into()),
                    home_thread_id: None,
                },
                t_now,
            )
            .unwrap();
        a.state
            .takeovers()
            .bind(
                TakeoverBindParams {
                    takeover_id: Some(TakeoverId("tk-hlc-direct".into())),
                    project_id: ProjectId("proj-hlc".into()),
                    bot_id: BotId("bot-hlc-direct".into()),
                    role: "lead".into(),
                    autonomy_mode: AutonomyMode::Supervised,
                    allowed_profiles: vec![ProfileId("prof-rust".into())],
                },
                t_now,
            )
            .unwrap();
    }
    let direct_remote_actor = NodeId("zzzz-remote-direct".into());
    let mut direct_oplog = MeshOplogStore::open(
        a.dir.path(),
        &a.hub.storage,
        NodeId(a.node.clone()),
        hitchd_storage::SecretRedactor::default(),
    )
    .unwrap();
    let direct_bot_op = MeshOpRecord {
        op_id: Uuid::now_v7().to_string(),
        hlc: HlcTimestamp {
            physical_ms: t_now as u64,
            logical: 1,
            actor_node_id: direct_remote_actor.clone(),
        },
        previous_hlc: (0, 0),
        entity_kind: "bot".into(),
        entity_id: "bot-hlc-direct".into(),
        op_action: "upsert".into(),
        payload_json: json!({
            "name": "Remote Direct Winner Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node],
            "default_profile": "prof-rust",
            "sleep_status": "awake",
            "last_active_at_ms": t_now
        }),
        created_at_ms: t_now as u64,
    };
    let direct_tk_op = MeshOpRecord {
        op_id: Uuid::now_v7().to_string(),
        hlc: HlcTimestamp {
            physical_ms: t_now as u64,
            logical: 2,
            actor_node_id: direct_remote_actor,
        },
        previous_hlc: (t_now as u64, 1),
        entity_kind: "takeover".into(),
        entity_id: "tk-hlc-direct".into(),
        op_action: "upsert".into(),
        payload_json: json!({
            "project_id": "proj-hlc",
            "bot_id": "bot-hlc-direct",
            "role": "remote-direct-role",
            "autonomy_mode": "autonomous",
            "allowed_profiles": ["prof-rust"],
            "active": true
        }),
        created_at_ms: t_now as u64,
    };
    let direct_report = direct_oplog
        .apply_remote_ops(&[direct_bot_op, direct_tk_op])
        .unwrap();
    assert_eq!(direct_report.applied, 2, "{direct_report:?}");
    assert_eq!(
        a.hub
            .storage
            .get_bot(&BotId("bot-hlc-direct".into()))
            .unwrap()
            .unwrap()
            .name,
        "Remote Direct Winner Bot"
    );
    assert_eq!(
        a.hub
            .storage
            .get_project_takeover(&TakeoverId("tk-hlc-direct".into()))
            .unwrap()
            .unwrap()
            .role,
        "remote-direct-role"
    );

    // Perform multiple consecutive local bot & takeover RPC mutations as well.
    for i in 0..6 {
        tokio::time::sleep(Duration::from_millis(2)).await;
        let bot_res = call(
            &mut ws_a,
            "bot.upsert",
            json!({
                "bot_id": "bot-hlc",
                "name": format!("Local Bot v{i}"),
                "host_node_id": a.node,
                "visible_nodes": [a.node],
                "default_profile": "prof-rust"
            }),
        )
        .await;
        assert_eq!(bot_res["result"]["bot_id"], "bot-hlc", "{bot_res}");
    }
    for i in 0..6 {
        tokio::time::sleep(Duration::from_millis(2)).await;
        let tk_res = call(
            &mut ws_a,
            "takeover.bind",
            json!({
                "takeover_id": "tk-hlc",
                "project_id": "proj-hlc",
                "bot_id": "bot-hlc",
                "role": "lead",
                "autonomy_mode": if i % 2 == 0 { "supervised" } else { "autonomous" },
                "allowed_profiles": ["prof-rust"]
            }),
        )
        .await;
        assert_eq!(tk_res["result"]["takeover_id"], "tk-hlc", "{tk_res}");
    }

    // Stored last_hlc_key MUST be canonical 3-part HLC key (physical:logical:node_id), never synthetic 2-part.
    let local_bot = a
        .hub
        .storage
        .get_bot(&BotId("bot-hlc".into()))
        .unwrap()
        .unwrap();
    let bot_parts: Vec<&str> = local_bot.last_hlc_key.split(':').collect();
    assert_eq!(
        bot_parts.len(),
        3,
        "bot.last_hlc_key must be canonical HLC format: {:?}",
        local_bot.last_hlc_key
    );
    assert_eq!(bot_parts[2], a.node);
    let bot_phys = u64::from_str_radix(bot_parts[0], 16).unwrap();
    let bot_log = u32::from_str_radix(bot_parts[1], 16).unwrap();

    let local_tk = a
        .hub
        .storage
        .get_project_takeover(&TakeoverId("tk-hlc".into()))
        .unwrap()
        .unwrap();
    let tk_parts: Vec<&str> = local_tk.last_hlc_key.split(':').collect();
    assert_eq!(
        tk_parts.len(),
        3,
        "takeover.last_hlc_key must be canonical HLC format: {:?}",
        local_tk.last_hlc_key
    );
    let tk_phys = u64::from_str_radix(tk_parts[0], 16).unwrap();
    let tk_log = u32::from_str_radix(tk_parts[1], 16).unwrap();

    // Apply same-millisecond remote winning updates (higher logical counter on remote actor).
    let remote_actor = NodeId("zzzz-remote-winner".into());
    let mut oplog = MeshOplogStore::open(
        a.dir.path(),
        &a.hub.storage,
        NodeId(a.node.clone()),
        hitchd_storage::SecretRedactor::default(),
    )
    .unwrap();
    let remote_bot_op = MeshOpRecord {
        op_id: Uuid::now_v7().to_string(),
        hlc: HlcTimestamp {
            physical_ms: bot_phys,
            logical: bot_log + 1,
            actor_node_id: remote_actor.clone(),
        },
        previous_hlc: (0, 0),
        entity_kind: "bot".into(),
        entity_id: "bot-hlc".into(),
        op_action: "upsert".into(),
        payload_json: json!({
            "name": "Remote Winning Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node],
            "default_profile": "prof-rust",
            "sleep_status": "awake",
            "last_active_at_ms": 9999
        }),
        created_at_ms: bot_phys,
    };
    let remote_tk_op = MeshOpRecord {
        op_id: Uuid::now_v7().to_string(),
        hlc: HlcTimestamp {
            physical_ms: tk_phys.max(bot_phys),
            logical: tk_log.max(bot_log + 1) + 1,
            actor_node_id: remote_actor,
        },
        previous_hlc: (bot_phys, bot_log + 1),
        entity_kind: "takeover".into(),
        entity_id: "tk-hlc".into(),
        op_action: "upsert".into(),
        payload_json: json!({
            "project_id": "proj-hlc",
            "bot_id": "bot-hlc",
            "role": "reviewer-remote",
            "autonomy_mode": "supervised",
            "allowed_profiles": ["prof-rust"],
            "active": true
        }),
        created_at_ms: tk_phys.max(bot_phys),
    };
    let report = oplog
        .apply_remote_ops(&[remote_bot_op, remote_tk_op])
        .unwrap();
    assert_eq!(report.applied, 2, "{report:?}");
    assert_eq!(report.stale, 0, "{report:?}");

    let winning_bot = a
        .hub
        .storage
        .get_bot(&BotId("bot-hlc".into()))
        .unwrap()
        .unwrap();
    assert_eq!(winning_bot.name, "Remote Winning Bot");
    let winning_tk = a
        .hub
        .storage
        .get_project_takeover(&TakeoverId("tk-hlc".into()))
        .unwrap()
        .unwrap();
    assert_eq!(winning_tk.role, "reviewer-remote");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p1_7_bot_on_sleep_releases_idle_home_thread_acp_endpoint() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingEndpoint {
        live: Arc<AtomicUsize>,
    }
    impl Drop for CountingEndpoint {
        fn drop(&mut self) {
            self.live.fetch_sub(1, Ordering::SeqCst);
        }
    }
    #[async_trait]
    impl hitchd_acp::AcpEndpoint for CountingEndpoint {
        fn adapter(&self) -> &AdapterKind {
            &AdapterKind::Codex
        }
        fn session_id(&self) -> &str {
            "counting-session"
        }
        async fn prompt(
            &mut self,
            _text: &str,
            _events: Option<mpsc::UnboundedSender<AcpTurnEvent>>,
        ) -> Result<AcpTurnResult, hitchd_acp::AcpError> {
            Ok(AcpTurnResult {
                stop_reason: AcpStopReason::EndTurn,
                final_text: "ok".into(),
            })
        }
        async fn cancel(&mut self) -> Result<(), hitchd_acp::AcpError> {
            Ok(())
        }
        async fn steer(&mut self, _text: &str) -> Result<(), hitchd_acp::AcpError> {
            Ok(())
        }
        async fn set_model(
            &mut self,
            _model: &str,
            _effort: Option<&str>,
        ) -> Result<(), hitchd_acp::AcpError> {
            Ok(())
        }
        async fn shutdown(self: Box<Self>) -> Result<(), hitchd_acp::AcpError> {
            Ok(())
        }
    }
    struct CountingSpawner {
        live: Arc<AtomicUsize>,
    }
    #[async_trait]
    impl EndpointSpawner for CountingSpawner {
        async fn spawn(
            &self,
            _registry: &NodeAgentRegistry,
            _config: hitchd_acp::AcpSessionConfig,
            _handler: Arc<dyn hitchd_acp::AcpPermissionHandler>,
        ) -> Result<Box<dyn hitchd_acp::AcpEndpoint>, hitchd_acp::AcpError> {
            self.live.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(CountingEndpoint {
                live: self.live.clone(),
            }))
        }
    }

    let live_endpoints = Arc::new(AtomicUsize::new(0));
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut cfg = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    cfg.agents.codex.enabled = true;
    cfg.save_atomic(&home).unwrap();
    let mut state = GatewayState::open(home)
        .unwrap()
        .with_bots_enabled_for_test();
    state.spawner = Arc::new(CountingSpawner {
        live: live_endpoints.clone(),
    });
    let server = Server::bind(dir, state).await;
    let mut ws = server.connect().await;

    // Create a local thread and run one prompt so an idle ACP endpoint is held in GatewayState.
    let created = call(
        &mut ws,
        "thread.create",
        json!({
            "target_node_id": server.node,
            "adapter": {"slot": "codex"},
            "thread_kind": "direct",
            "permission_mode": "ask"
        }),
    )
    .await;
    let home_thread_id: ThreadId =
        serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();
    let prompt_res = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id": home_thread_id, "text": "hello"}),
    )
    .await;
    assert!(prompt_res.get("error").is_none(), "{prompt_res}");
    wait_until(|| async {
        server
            .hub
            .storage
            .query_events_after(&home_thread_id, 0, None)
            .unwrap()
            .iter()
            .any(|ev| ev.event_kind == ThreadEventKind::TurnCompleted)
    })
    .await;
    assert_eq!(
        live_endpoints.load(Ordering::SeqCst),
        1,
        "idle ACP endpoint should be live after turn completes"
    );

    // Bind resident bot to home_thread_id and put it to sleep.
    call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": "bot-sleeper",
            "name": "Sleeper Bot",
            "host_node_id": server.node,
            "visible_nodes": [server.node],
            "default_profile": "prof-rust",
            "home_thread_id": home_thread_id
        }),
    )
    .await;
    let slept = call(&mut ws, "bot.sleep", json!({"bot_id": "bot-sleeper"})).await;
    assert_eq!(slept["result"]["sleep_status"], "sleeping", "{slept}");
    assert_eq!(
        live_endpoints.load(Ordering::SeqCst),
        0,
        "on_sleep must release the bot's idle home_thread_id ACP endpoint"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p1_5_ws_broadcasts_carry_monotonic_canonical_hlc_keys_for_bot_and_takeover() {
    fn assert_canonical_hlc(key: &str, expected_node: &str, ctx: &str) {
        let parts: Vec<&str> = key.split(':').collect();
        assert_eq!(
            parts.len(),
            3,
            "{ctx}: last_hlc_key must be canonical 3-part HLC, got {key:?}"
        );
        assert!(
            u64::from_str_radix(parts[0], 16).is_ok()
                && u32::from_str_radix(parts[1], 16).is_ok(),
            "{ctx}: invalid hex HLC components in {key:?}"
        );
        assert_eq!(
            parts[2], expected_node,
            "{ctx}: unexpected actor node in {key:?}"
        );
    }

    let a = bot_node().await;
    let mut ws = a.connect().await;
    let mut events = a.connect().await;

    call(
        &mut ws,
        "project.upsert",
        json!({"project_id": "proj-ws-hlc", "name": "WS HLC Project"}),
    )
    .await;

    // 1. Create bot -> first WS event.bot_updated carries canonical non-empty HLC matching snapshot.
    let created = call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": "bot-ws-hlc",
            "name": "Bot v1",
            "host_node_id": a.node,
            "visible_nodes": [a.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;
    let ev1 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.bot_updated" && msg["params"]["bot_id"] == "bot-ws-hlc"
    })
    .await;
    let hlc_bot_1 = ev1["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_canonical_hlc(&hlc_bot_1, &a.node, "bot create");
    assert_eq!(created["result"]["last_hlc_key"], hlc_bot_1);

    // 2. Rename bot -> next WS event.bot_updated has strictly greater canonical HLC (no empty pre-broadcast).
    let renamed = call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": "bot-ws-hlc",
            "name": "Bot v2",
            "host_node_id": a.node,
            "visible_nodes": [a.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;
    let ev2 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.bot_updated" && msg["params"]["bot_id"] == "bot-ws-hlc"
    })
    .await;
    let hlc_bot_2 = ev2["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_eq!(ev2["params"]["name"], "Bot v2");
    assert_canonical_hlc(&hlc_bot_2, &a.node, "bot update");
    assert!(
        hlc_bot_2 > hlc_bot_1,
        "bot update HLC {hlc_bot_2:?} must be strictly greater than {hlc_bot_1:?}"
    );
    assert_eq!(renamed["result"]["last_hlc_key"], hlc_bot_2);

    // 3. Update mind while awake -> strictly greater canonical HLC.
    call(
        &mut ws,
        "bot.mind_put",
        json!({
            "bot_id": "bot-ws-hlc",
            "soul_md": "# Soul updated"
        }),
    )
    .await;
    let ev3 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.bot_updated" && msg["params"]["bot_id"] == "bot-ws-hlc"
    })
    .await;
    let hlc_bot_3 = ev3["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_canonical_hlc(&hlc_bot_3, &a.node, "bot mind_put");
    assert!(
        hlc_bot_3 > hlc_bot_2,
        "bot mind_put HLC {hlc_bot_3:?} must be strictly greater than {hlc_bot_2:?}"
    );

    // 4. Sleep bot -> strictly greater canonical HLC.
    let slept = call(&mut ws, "bot.sleep", json!({"bot_id": "bot-ws-hlc"})).await;
    let ev4 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.bot_updated" && msg["params"]["bot_id"] == "bot-ws-hlc"
    })
    .await;
    let hlc_bot_4 = ev4["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_eq!(ev4["params"]["sleep_status"], "sleeping");
    assert_canonical_hlc(&hlc_bot_4, &a.node, "bot sleep");
    assert!(
        hlc_bot_4 > hlc_bot_3,
        "bot sleep HLC {hlc_bot_4:?} must be strictly greater than {hlc_bot_3:?}"
    );
    assert_eq!(slept["result"]["last_hlc_key"], hlc_bot_4);

    // 5. Wake bot -> strictly greater canonical HLC.
    let woke = call(&mut ws, "bot.wake", json!({"bot_id": "bot-ws-hlc"})).await;
    let ev5 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.bot_updated" && msg["params"]["bot_id"] == "bot-ws-hlc"
    })
    .await;
    let hlc_bot_5 = ev5["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_eq!(ev5["params"]["sleep_status"], "awake");
    assert_canonical_hlc(&hlc_bot_5, &a.node, "bot wake");
    assert!(
        hlc_bot_5 > hlc_bot_4,
        "bot wake HLC {hlc_bot_5:?} must be strictly greater than {hlc_bot_4:?}"
    );
    assert_eq!(woke["result"]["last_hlc_key"], hlc_bot_5);

    // 6. Bind takeover -> canonical HLC.
    let tk1 = call(
        &mut ws,
        "takeover.bind",
        json!({
            "takeover_id": "tk-ws-1",
            "project_id": "proj-ws-hlc",
            "bot_id": "bot-ws-hlc",
            "role": "lead",
            "autonomy_mode": "supervised",
            "allowed_profiles": ["prof-rust"]
        }),
    )
    .await;
    let tk_ev1 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.takeover_updated" && msg["params"]["takeover_id"] == "tk-ws-1"
    })
    .await;
    let hlc_tk1_1 = tk_ev1["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_canonical_hlc(&hlc_tk1_1, &a.node, "takeover bind");
    assert_eq!(tk1["result"]["last_hlc_key"], hlc_tk1_1);

    // 7. Update takeover -> strictly greater canonical HLC.
    let tk1_upd = call(
        &mut ws,
        "takeover.bind",
        json!({
            "takeover_id": "tk-ws-1",
            "project_id": "proj-ws-hlc",
            "bot_id": "bot-ws-hlc",
            "role": "lead",
            "autonomy_mode": "autonomous",
            "allowed_profiles": ["prof-rust"]
        }),
    )
    .await;
    let tk_ev2 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.takeover_updated" && msg["params"]["takeover_id"] == "tk-ws-1"
    })
    .await;
    let hlc_tk1_2 = tk_ev2["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_eq!(tk_ev2["params"]["autonomy_mode"], "autonomous");
    assert_canonical_hlc(&hlc_tk1_2, &a.node, "takeover update");
    assert!(
        hlc_tk1_2 > hlc_tk1_1,
        "takeover update HLC {hlc_tk1_2:?} must be strictly greater than {hlc_tk1_1:?}"
    );
    assert_eq!(tk1_upd["result"]["last_hlc_key"], hlc_tk1_2);

    // 8. Unbind takeover -> active=false with strictly greater canonical HLC.
    let unbound = call(
        &mut ws,
        "takeover.unbind",
        json!({"takeover_id": "tk-ws-1"}),
    )
    .await;
    assert_eq!(unbound["result"]["unbound"], true);
    let tk_ev3 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.takeover_updated" && msg["params"]["takeover_id"] == "tk-ws-1"
    })
    .await;
    let hlc_tk1_3 = tk_ev3["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_eq!(tk_ev3["params"]["active"], false);
    assert_canonical_hlc(&hlc_tk1_3, &a.node, "takeover unbind");
    assert!(
        hlc_tk1_3 > hlc_tk1_2,
        "takeover unbind HLC {hlc_tk1_3:?} must be strictly greater than {hlc_tk1_2:?}"
    );

    // 9. Bind second takeover, then delete bot -> both deactivated takeover and deleted bot carry strictly greater canonical HLCs.
    call(
        &mut ws,
        "takeover.bind",
        json!({
            "takeover_id": "tk-ws-2",
            "project_id": "proj-ws-hlc",
            "bot_id": "bot-ws-hlc",
            "role": "reviewer",
            "autonomy_mode": "supervised",
            "allowed_profiles": ["prof-rust"]
        }),
    )
    .await;
    let tk2_ev1 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.takeover_updated" && msg["params"]["takeover_id"] == "tk-ws-2"
    })
    .await;
    let hlc_tk2_1 = tk2_ev1["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_canonical_hlc(&hlc_tk2_1, &a.node, "takeover2 bind");

    let del = call(&mut ws, "bot.delete", json!({"bot_id": "bot-ws-hlc"})).await;
    assert_eq!(del["result"]["deleted"], true);

    let tk2_ev2 = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.takeover_updated" && msg["params"]["takeover_id"] == "tk-ws-2"
    })
    .await;
    let hlc_tk2_2 = tk2_ev2["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_eq!(tk2_ev2["params"]["active"], false);
    assert_canonical_hlc(&hlc_tk2_2, &a.node, "takeover2 deactivated by bot.delete");
    assert!(
        hlc_tk2_2 > hlc_tk2_1,
        "deactivated takeover HLC {hlc_tk2_2:?} must be strictly greater than {hlc_tk2_1:?}"
    );

    let bot_del_ev = recv_event_matching(&mut events, |msg| {
        msg["method"] == "event.bot_updated" && msg["params"]["bot_id"] == "bot-ws-hlc"
    })
    .await;
    let hlc_bot_del = bot_del_ev["params"]["last_hlc_key"].as_str().unwrap().to_owned();
    assert_eq!(bot_del_ev["params"]["deleted"], true);
    assert_canonical_hlc(&hlc_bot_del, &a.node, "bot delete");
    assert!(
        hlc_bot_del > hlc_bot_5,
        "bot delete HLC {hlc_bot_del:?} must be strictly greater than {hlc_bot_5:?}"
    );
}

#[tokio::test]
async fn thread_delete_idle_and_force_waits_for_turn_and_endpoint() {
    let mock = Arc::new(Mock::default());
    let server = Server::start(mock.clone()).await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    let mut live = server.connect().await;
    assert!(subscribe(&mut live, &id, 0).await.is_empty());
    let mut inbox = server.connect().await;
    let prompt = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"edit before approval"}),
    )
    .await;
    assert_eq!(pending(&mut inbox).await[0]["turn_id"], prompt["result"]);
    let refused = call(&mut ws, "thread.delete", json!({"thread_id":id})).await;
    assert_eq!(refused["error"]["code"], 409, "{refused}");
    assert!(server.hub.storage.get_thread(&id).unwrap().is_some());
    let deleted = call(
        &mut ws,
        "thread.delete",
        json!({"thread_id":id,"force":true}),
    )
    .await;
    assert_eq!(
        deleted["result"],
        json!({"thread_id":id,"deleted":true}),
        "{deleted}"
    );
    assert!(mock.observed.lock().unwrap().iter().any(|s| s == "cancel"));
    assert_eq!(Arc::strong_count(&mock.observed), 1);
    assert!(server.hub.storage.get_thread(&id).unwrap().is_none());
    assert_eq!(pending(&mut inbox).await, json!([]));
    let event = recv_event_matching(&mut live, |v| v["method"] == "event.thread_deleted").await;
    assert_eq!(
        event["params"],
        json!({"origin_node_id":server.node,"thread_id":id})
    );
    let idle =
        call(&mut ws, "thread.create", server.create_params()).await["result"]["thread_id"].clone();
    let result = call(&mut ws, "thread.delete", json!({"thread_id":idle})).await;
    assert_eq!(result["result"], json!({"thread_id":idle,"deleted":true}));
}

#[tokio::test]
async fn thread_delete_remote_requires_controller_and_owner_and_rejects_offline() {
    let (caller, peer, other) = (node().await, node().await, node().await);
    let mut ws = caller.connect().await;
    let (thread, params) = mount_remote_chat(&caller, &mut ws, &peer).await;
    let id = thread.thread_id;
    let mut stranger = other.connect().await;
    pair(&mut stranger, &peer).await;
    let delete = json!({"thread_id":id,"target_node_id":peer.node});
    assert_eq!(
        call(&mut stranger, "thread.delete", delete.clone()).await["error"]["code"],
        403
    );
    let wrong = json!({"thread_id":id,"target_node_id":other.node});
    assert_eq!(
        call(&mut ws, "thread.delete", wrong).await["error"]["code"],
        403
    );
    assert!(peer.hub.storage.get_thread(&id).unwrap().is_some());
    let trust = hitchd_mesh::peer_store::PeerTrustStore::open(
        &HitchHomePaths::new(peer.dir.path()),
        peer.hub.storage.clone(),
    )
    .unwrap();
    let controller = NodeId(caller.node.clone());
    let pin = trust.get_peer(&controller).unwrap().unwrap();
    trust.remove_peer(&controller).unwrap();
    assert_eq!(
        call(&mut ws, "thread.delete", delete.clone()).await["error"]["code"],
        403
    );
    trust.trust_upsert(&pin).unwrap();
    drop(trust);
    let mut live = caller.connect().await;
    subscribe(&mut live, &id, 0).await;
    let result = call(&mut ws, "thread.delete", delete).await;
    assert_eq!(
        result["result"],
        json!({"thread_id":id,"deleted":true}),
        "{result}"
    );
    assert!(peer.hub.storage.get_thread(&id).unwrap().is_none());
    let event = recv_event_matching(&mut live, |v| v["method"] == "event.thread_deleted").await;
    assert_eq!(
        event["params"],
        json!({"origin_node_id":peer.node,"thread_id":id})
    );
    assert_eq!(
        fs::read_to_string(peer.dir.path().join("remote/README.md")).unwrap(),
        "initial\n"
    );
    let id = call(&mut ws, "thread.create", params.clone()).await["result"]["thread_id"].clone();
    let mut host = peer.connect().await;
    let deleted = call(&mut host, "thread.delete", json!({"thread_id":id})).await;
    assert_eq!(deleted["result"]["deleted"], true, "{deleted}");
    let event = recv_event_matching(&mut live, |v| v["method"] == "event.thread_deleted").await;
    assert_eq!(event["params"]["thread_id"], id);
    drop(host);
    let id = call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone();
    let target = json!({"thread_id":id,"target_node_id":peer.node});
    drop(live);
    drop(stranger);
    let dir = peer.shutdown().await;
    let offline = call(&mut ws, "thread.delete", target).await;
    assert_eq!(offline["error"]["code"], 404, "{offline}");
    let db = hitchd_storage::Storage::open(dir.path(), hitchd_storage::SecretRedactor::default())
        .unwrap();
    assert!(
        db.get_thread(&serde_json::from_value(id).unwrap())
            .unwrap()
            .is_some()
    );
}

fn shell_on(peer: &Server) -> Value {
    json!({
        "target_node_id":peer.node,"cwd":peer.dir.path(),"create_new_worktree":false,
        "session_kind":{"kind":"plain_shell","shell_override":if cfg!(windows) {"cmd.exe"} else {"/bin/sh"}},"initial_cols":120,"initial_rows":30
    })
}

#[tokio::test]
async fn pty_remove_remote_conflict_force_and_disconnect() {
    let (caller, peer) = (node().await, node().await);
    let mut ws = caller.connect().await;
    pair(&mut ws, &peer).await;
    let spawn = shell_on(&peer);
    let id = call(&mut ws, "pty.spawn", spawn.clone()).await["result"]["pty_id"].clone();
    let mut live = caller.connect().await;
    let target = json!({"target_node_id":peer.node,"pty_id":id});
    let wrong = call(
        &mut ws,
        "pty.remove",
        json!({"target_node_id":caller.node,"pty_id":id,"force":true}),
    )
    .await;
    assert_eq!(wrong["error"]["code"], 409, "{wrong}");
    let refused = call(&mut ws, "pty.remove", target.clone()).await;
    assert_eq!(refused["error"]["code"], 409, "{refused}");
    let result = call(
        &mut ws,
        "pty.remove",
        json!({"target_node_id":peer.node,"pty_id":id,"force":true}),
    )
    .await;
    assert_eq!(
        result["result"],
        json!({"pty_id":id,"removed":true}),
        "{result}"
    );
    let event = recv_event_matching(&mut live, |v| v["method"] == "event.pty_removed").await;
    assert_eq!(
        event["params"],
        json!({"origin_node_id":peer.node,"pty_id":id})
    );
    assert!(
        peer.hub
            .storage
            .get_pty_session(&serde_json::from_value(id).unwrap())
            .unwrap()
            .is_none()
    );
    let mut host = peer.connect().await;
    let local = call(&mut host, "pty.spawn", spawn.clone()).await["result"]["pty_id"].clone();
    let removed = call(
        &mut host,
        "pty.remove",
        json!({"pty_id":local,"force":true}),
    )
    .await;
    assert_eq!(removed["result"]["removed"], true, "{removed}");
    let event = recv_event_matching(&mut live, |v| v["method"] == "event.pty_removed").await;
    assert_eq!(
        event["params"],
        json!({"origin_node_id":peer.node,"pty_id":local})
    );
    drop(host);
    let id = call(&mut ws, "pty.spawn", spawn).await["result"]["pty_id"].clone();
    let attach = json!({"target_node_id":peer.node,"pty_id":id,"last_byte_offset":0});
    assert_eq!(
        call(&mut live, "pty.attach", attach).await["result"]["running"],
        true
    );
    let _dir = peer.shutdown().await;
    loop {
        if let Message::Text(msg) = receive(&mut live).await {
            let event: Value = serde_json::from_str(&msg).unwrap();
            if event["method"] == "event.pty_exited" {
                assert_eq!(event["params"]["pty_id"], id);
                assert_eq!(event["params"]["reason"], "disconnected");
                break;
            }
        }
    }
    assert_eq!(
        call(&mut ws, "pty.remove", target).await["error"]["code"],
        404
    );
}

#[tokio::test]
async fn thread_delete_preserves_data_when_terminal_event_cannot_commit() {
    let server = Server::start(Arc::new(Mock::default())).await;
    let mut ws = server.connect().await;
    let id = server.create(&mut ws).await;
    let mut inbox = server.connect().await;
    let turn = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"edit before approval"}),
    )
    .await;
    assert_eq!(pending(&mut inbox).await[0]["turn_id"], turn["result"]);
    let sql = rusqlite::Connection::open(server.dir.path().join("state.sqlite")).unwrap();
    sql.execute_batch(
        "CREATE TRIGGER stop BEFORE INSERT ON thread_events
        WHEN NEW.event_kind = 'turn_cancelled' BEGIN SELECT RAISE(ABORT,'stop'); END;",
    )
    .unwrap();
    let reply = call(
        &mut ws,
        "thread.delete",
        json!({"thread_id":id,"force":true}),
    )
    .await;
    assert_eq!(reply["error"]["code"], 409, "{reply}");
    assert!(server.hub.storage.get_thread(&id).unwrap().is_some());
    assert!(
        !server
            .hub
            .storage
            .query_events_after(&id, 0, None)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn pty_remove_and_thread_delete_reject_valid_bot_dispatch() {
    let (caller, host) = (bot_node().await, bot_node().await);
    let mut ws = caller.connect().await;
    pair(&mut ws, &host).await;
    let bot = call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id":"bot","name":"Bot","host_node_id":caller.node,
            "visible_nodes":[caller.node,host.node],"default_profile":"profile"
        }),
    )
    .await;
    assert_eq!(bot["result"]["bot_id"], "bot");
    let token = caller
        .state
        .issue_bot_token(&BotId("bot".into()), None, 60_000)
        .unwrap();
    host.state.verify_incoming_bot_token(&token, None).unwrap();
    let node = NodeId(host.node.clone());
    let rpc = |method: &str, params: Value| {
        serde_json::from_value(json!({"method":method,"params":params})).unwrap()
    };
    for call in [
        rpc("node.skills_status", json!({"target_node_id":node})),
        rpc(
            "node.skills_install",
            json!({"target_node_id":node,"expected_revision":1}),
        ),
        rpc(
            "node.skills_uninstall",
            json!({"target_node_id":node,"expected_revision":1}),
        ),
        rpc(
            "node.settings_patch",
            json!({"target_node_id":node,"expected_revision":1,"patch":{"display_name":"hijacked"}}),
        ),
        rpc(
            "node.builtin_pi_providers_put",
            json!({"target_node_id":node,"expected_revision":1,"providers":[],"api_keys":{}}),
        ),
        rpc(
            "node.self_upgrade",
            json!({"target_node_id":node,"source":"missing"}),
        ),
        rpc(
            "pty.spawn",
            json!({"target_node_id":node,"session_kind":{"kind":"plain_shell"},"initial_cols":80,"initial_rows":24,"create_new_worktree":false}),
        ),
        rpc("pty.kill", json!({"target_node_id":node,"pty_id":"target"})),
        rpc(
            "pty.export_excerpt",
            json!({"target_node_id":node,"pty_id":"target"}),
        ),
        rpc(
            "bot.create",
            json!({"name":"illegal","target_node_id":node}),
        ),
        rpc("bot.update", json!({"bot":"bot","name":"illegal"})),
        rpc("ticket.list", json!({})),
        rpc(
            "ticket.create",
            json!({"title":"blocked","request_id":"00000000-0000-4000-8000-000000000001"}),
        ),
        rpc("group.goal_get", json!({"group_id":"g"})),
        rpc("group.task_list", json!({"group_id":"g"})),
        rpc("bot.routine_list", json!({"bot":"bot"})),
        rpc("bot.routine_get", json!({"bot":"bot","routine_id":"r"})),
        rpc("group.goal_set", json!({"group_id":"g","goal_md":"x","expected_revision":0,"request_id":"illegal"})),
        rpc("group.task_add", json!({"group_id":"g","title":"x","expected_revision":0,"request_id":"illegal"})),
        rpc("bot.routine_run", json!({"bot":"bot","routine_id":"r","request_id":"illegal"})),
        rpc("bot.routine_create", json!({"bot":"bot","name":"x","prompt":"x","schedule_kind":"every","schedule_expr":"60","request_id":"illegal"})),
        rpc(
            "bot.send",
            json!({"bot":"bot","mode":"ask","text":"illegal"}),
        ),
        rpc("bot.worker_runs_list", json!({"bot_id":"bot"})),
        rpc("bot.mind_list_files", json!({"bot_id":"bot"})),
        rpc(
            "bot.mind_topic_get",
            json!({"bot_id":"bot","path":"SOUL.md"}),
        ),
        rpc("workspace.list_dir", json!({"mount_id":"m"})),
        rpc(
            "workspace.read_file",
            json!({"mount_id":"m","relative_path":"README.md"}),
        ),
        rpc("bot.memory_search", json!({"bot":"bot","query":"illegal"})),
        rpc(
            "bot.memory_forget",
            json!({"bot":"bot","fact_or_topic":"illegal"}),
        ),
        rpc("hosts.relay_configure", json!({"enabled":false})),
        rpc("hosts.advertise_link_create", json!({"bind_addr":""})),
        rpc("hosts.ssh_scan_config", json!({})),
        rpc(
            "inbox.resolve_permission",
            json!({"target_node_id":node,"request_id":"approval","decision":"allow_once"}),
        ),
        rpc(
            "workspace.handoff",
            json!({"source":{"kind":"chat","thread_id":"target"},"target_kind":"chat"}),
        ),
        RpcCall::PtyRemove(PtyRemoveParams {
            pty_id: PtySessionId("target".into()),
            target_node_id: Some(node.clone()),
            force: Some(true),
        }),
        RpcCall::ThreadDelete(ThreadDeleteParams {
            thread_id: ThreadId("target".into()),
            target_node_id: Some(node.clone()),
            force: Some(true),
        }),
    ] {
        let rejected = caller
            .state
            .dispatch_bot_remote_with_token(&node, token.clone(), None, call)
            .await
            .unwrap_err();
        assert_eq!(rejected.code, 403, "{rejected:?}");
        assert_eq!(rejected.message, "Method not allowed for bot_dispatch");
    }
}

#[tokio::test]
async fn thread_delete_rechecks_trust_after_cancellation() {
    let caller = node().await;
    let peer = alma_scheduling::fixture("1k", "").await;
    let mut ws = caller.connect().await;
    mesh::pair_agents(&mut ws, &peer, json!([{"slot":"codex"},{"slot":"claude"}])).await;
    let (thread, _) = mount_paired_chat(&caller, &mut ws, &peer).await;
    let id = thread.thread_id;
    let mut live = caller.connect().await;
    subscribe(&mut live, &id, 0).await;
    let start = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"hang"}),
    )
    .await;
    assert!(start["result"].is_string(), "{start}");
    recv_event_matching(&mut live, |msg| {
        msg["params"]["event"]["event_kind"] == "tool_call"
    })
    .await;
    send(
        &mut ws,
        "thread.delete",
        json!({"thread_id":id,"force":true}),
    )
    .await;
    let marker = peer.dir.path().join("remote/cancelled");
    wait_until(|| async { marker.exists() }).await;
    let trust = hitchd_mesh::peer_store::PeerTrustStore::open(
        &HitchHomePaths::new(peer.dir.path()),
        peer.hub.storage.clone(),
    )
    .unwrap();
    trust.remove_peer(&NodeId(caller.node.clone())).unwrap();
    let denied = recv_event_matching(&mut ws, |msg| msg["id"] == "req").await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");
    assert!(peer.hub.storage.get_thread(&id).unwrap().is_some());
}

#[tokio::test]
async fn thread_delete_poll_recovers_a_lost_notification() {
    let (caller, peer) = (node().await, node().await);
    let mut ws = caller.connect().await;
    let (thread, _) = mount_remote_chat(&caller, &mut ws, &peer).await;
    let id = thread.thread_id;
    subscribe(&mut ws, &id, 0).await;
    // Bypass publication to reproduce a dropped mesh hint.
    assert!(peer.hub.storage.delete_thread(&id, true, None).unwrap());
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    let event = recv_event_matching(&mut ws, |e| e["method"] == "event.thread_deleted").await;
    assert_eq!(
        event["params"],
        json!({"origin_node_id":peer.node,"thread_id":id})
    );
}

#[tokio::test]
async fn pty_remove_retries_a_lost_hint_until_acknowledged() {
    use hitchd_mesh::transport::MeshFrame;
    let (caller, peer) = (node().await, node().await);
    let from_peer = paired_router(&caller, &peer).await;
    let to_caller = paired_router(&peer, &caller).await;
    let mut frames = from_peer.subscribe();
    let mut acks = to_caller.subscribe();
    let mut live = caller.connect().await;
    let mut host = peer.connect().await;
    let spawn = shell_on(&peer);
    let id = call(&mut host, "pty.spawn", spawn).await["result"]["pty_id"].clone();
    assert!(id.is_string());
    let result = call(&mut host, "pty.remove", json!({"pty_id":id,"force":true})).await;
    assert_eq!(result["result"]["removed"], true, "{result}");
    let mut hint = async || {
        loop {
            if let (_, MeshFrame::Event(event)) = frames.recv().await.unwrap()
                && event["pty_removed"] == id
            {
                return event;
            }
        }
    };
    timeout(Duration::from_secs(2), hint()).await.unwrap();
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    let retry = timeout(Duration::from_secs(2), hint())
        .await
        .expect("missing PTY removal retry");
    let forward = |event| {
        to_caller
            .route_binary_stream(from_peer.node_id(), MeshFrame::Event(event))
            .unwrap()
    };
    forward(retry.clone());
    let event = recv_event_matching(&mut live, |e| e["method"] == "event.pty_removed").await;
    assert_eq!(
        event["params"],
        json!({"origin_node_id":peer.node,"pty_id":id})
    );
    let ack = timeout(Duration::from_secs(2), async {
        loop {
            if let (_, MeshFrame::Event(event)) = acks.recv().await.unwrap()
                && event["pty_removed_ack"] == id
            {
                return event;
            }
        }
    })
    .await
    .unwrap();
    forward(retry);
    forward(json!({"pty_removed":"next"}));
    let next = recv_event_matching(&mut live, |e| e["method"] == "event.pty_removed").await;
    assert_eq!(next["params"]["pty_id"], "next");
    from_peer
        .route_binary_stream(to_caller.node_id(), MeshFrame::Event(ack))
        .unwrap();
    // A round trip on this link puts the acknowledgement ahead of the next tick.
    from_peer
        .route_binary_stream(
            to_caller.node_id(),
            MeshFrame::Event(json!({"pty_removed":"marker"})),
        )
        .unwrap();
    recv_event_matching(&mut host, |e| {
        e["method"] == "event.pty_removed" && e["params"]["pty_id"] == "marker"
    })
    .await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    timeout(Duration::from_secs(2), async {
        let mut after_marker = false;
        loop {
            if let (_, MeshFrame::Event(event)) = frames.recv().await.unwrap() {
                if event["pty_removed_ack"] == "marker" {
                    after_marker = true;
                }
                if after_marker {
                    assert_ne!(event["pty_removed"], id);
                    if event.get("mesh.oplog_sync").is_some() {
                        return;
                    }
                }
            }
        }
    })
    .await
    .expect("missing sync after acknowledgement");
}

#[tokio::test]
async fn bot_dispatch_rejects_mixed_actions() {
    use hitchd_mesh::transport::MeshFrame;

    let (caller, host) = (bot_node().await, bot_node().await);
    let router = paired_router(&caller, &host).await;
    let response = call(
        &mut caller.connect().await,
        "bot.upsert",
        json!({
            "bot_id":"mixed","name":"Bot","host_node_id":caller.node,
            "visible_nodes":[caller.node,host.node],"default_profile":"profile"
        }),
    )
    .await;
    assert_eq!(response["result"]["bot_id"], "mixed", "{response}");
    let token = caller
        .state
        .issue_bot_token(&BotId("mixed".into()), None, 60_000)
        .unwrap();
    host.state.verify_incoming_bot_token(&token, None).unwrap();
    let mut frames = router.subscribe();
    router.route_binary_stream(&NodeId(host.node.clone()), MeshFrame::Event(json!({
        "bot_dispatch":{"request_id":"mixed-request","bot_id":"mixed","token":token,
        "bot_dm":{},"call":{"method":"node.agents_probe","params":{"target_node_id":host.node}}}
    }))).unwrap();
    let error = timeout(Duration::from_secs(4), async {
        loop {
            let (_, frame) = frames.recv().await.unwrap();
            if let MeshFrame::Event(msg) = frame
                && msg["bot_dispatch_reply"]["request_id"] == "mixed-request"
            {
                break msg["bot_dispatch_reply"]["error"].clone();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(error["code"], 403, "{error}");
    assert_eq!(error["message"], "Ambiguous bot dispatch");
}

#[tokio::test]
async fn cli_settled_write_failure_is_not_retryable_after_reconnect() {
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    let (caller, peer) = (node().await, node().await);
    let mut ws = caller.connect().await;
    let (thread, _) = mount_remote_chat(&caller, &mut ws, &peer).await;
    let dir = peer.shutdown().await;
    wait_until(|| async {
        let hosts = call(&mut caller.connect().await, "hosts.list", json!({})).await;
        hosts["result"]["servers"][0]["online"] == false
    })
    .await;
    let attempt = async |key: &str| {
        let command = ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .env("HITCH_HOME", caller.dir.path())
            .args([
                "thread",
                "delete",
                &thread.thread_id.0,
                "--request-id",
                key,
                "--json",
            ]);
        let output = spawn_and_capture(command, Duration::from_secs(10))
            .await
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        let result: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(result["request_id"], key);
        assert_eq!(result["error"]["code"], "NODE_OFFLINE", "{result}");
        result
    };
    let key = uuid::Uuid::new_v4().to_string();
    let failure = attempt(&key).await;
    let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    let peer = Server::bind(dir, state).await;
    pair(&mut ws, &peer).await;
    assert_eq!(attempt(&key).await, failure);
    assert!(
        peer.hub
            .storage
            .get_thread(&thread.thread_id)
            .unwrap()
            .is_some()
    );
    assert_eq!(failure["error"]["retryable"], false);
}

#[tokio::test]
async fn ticket_dispatch_expired_token_and_disabled_host() {
    use hitchd_mesh::transport::MeshFrame;
    let dir = tempfile::tempdir().unwrap();
    let disabled = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_disabled_for_test();
    for (host, expected) in [
        (bot_node().await, 403),
        (Server::bind(dir, disabled).await, -32004),
    ] {
        let caller = bot_node().await;
        let router = paired_router(&caller, &host).await;
        group_chat::rpc(&mut caller.connect().await,"bot.upsert",json!({"bot_id":"author","name":"Bot","host_node_id":caller.node,"visible_nodes":[caller.node,host.node],"default_profile":"profile"})).await;
        let token = caller
            .state
            .issue_bot_token(
                &BotId("author".into()),
                None,
                if expected == 403 { 1 } else { 60_000 },
            )
            .unwrap();
        let mut frames = router.subscribe();
        if expected == 403 {
            tokio::time::sleep(Duration::from_millis(8)).await;
        }
        router.route_binary_stream(&NodeId(host.node.clone()),MeshFrame::Event(json!({
            "bot_dispatch":{"request_id":"ticket-test","bot_id":"author","token":token,
            "collaboration":{"action":"ticket_create","payload":{"title":"denied","request_id":uuid::Uuid::new_v4().to_string()}}}
        }))).unwrap();
        let e = timeout(Duration::from_secs(2), async {
            loop {
                if let (_, MeshFrame::Event(v)) = frames.recv().await.unwrap()
                    && v["bot_dispatch_reply"]["request_id"] == "ticket-test"
                {
                    break v["bot_dispatch_reply"]["error"].clone();
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(e["code"], expected, "{e}");
        if expected == 403 {
            assert!(
                e["message"]
                    .as_str()
                    .unwrap()
                    .to_lowercase()
                    .contains("expired")
            );
        }
        assert_eq!(
            host.hub
                .storage
                .ticket_head(&NodeId(host.node.clone()))
                .unwrap(),
            0
        );
    }
}
