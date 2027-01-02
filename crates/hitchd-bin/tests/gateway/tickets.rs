use super::*;
use group_chat::rpc;
use uuid::Uuid;

pub(super) fn write(t: &Value, mut p: Value) -> Value {
    p["ticket_id"] = t["ticket_id"].clone();
    p["expected_revision"] = t["revision"].clone();
    p["request_id"] = json!(Uuid::new_v4().to_string());
    p
}
pub(super) async fn claimed(ws: &mut Client, mut p: Value) -> Value {
    p["request_id"] = json!(Uuid::new_v4().to_string());
    p["title"] = json!("Test");
    let t = rpc(ws, "ticket.create", p).await;
    rpc(ws, "ticket.claim", write(&t, json!({}))).await
}

#[tokio::test]
async fn ticket_local_bots_off_and_ws() {
    let dir = tempfile::tempdir().unwrap();
    let state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_disabled_for_test();
    let host = Server::bind(dir, state).await;
    let mut ws = host.connect().await;
    let mut watch = host.connect().await;
    assert_eq!(rpc(&mut watch, "ticket.list", json!({})).await, json!([]));
    let t = rpc(
        &mut ws,
        "ticket.create",
        json!({"title":"Local","request_id":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(t["host_node_id"], host.node);
    let e = next(&mut watch).await;
    assert_eq!(e["method"], "event.ticket_updated");
    assert_eq!(e["params"]["snapshot"], t);
    let bot = write(
        &t,
        json!({"assignee_kind":"bot","assignee_id":"denied","assignee_node_id":host.node}),
    );
    assert_eq!(
        call(&mut ws, "ticket.assign", bot).await["error"]["code"],
        -32004
    );
    let hold = rpc(
        &mut ws,
        "ticket.hold_set",
        write(&t, json!({"paused":true})),
    )
    .await;
    assert_eq!(
        call(&mut ws, "ticket.claim", write(&hold, json!({}))).await["error"]["code"],
        409
    );
    let c = rpc(&mut ws, "ticket.cancel", write(&hold, json!({}))).await;
    assert_eq!(c["status"], "cancelled");
}

async fn cursor(node: &Server, peer: &Server, seq: u64) {
    let id = NodeId(peer.node.clone());
    timeout(Duration::from_secs(6), async {
        while node.hub.storage.ticket_cursor(&id).unwrap() != seq {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn ticket_authoritative_race_offline_and_reconnect() {
    let a = mesh::node().await;
    let b = mesh::node().await;
    let mut ws = a.connect().await;
    let mut owner = b.connect().await;
    mesh::pair(&mut ws, &b).await;
    let mut req =
        json!({"request_id":Uuid::new_v4().to_string(),"host_node_id":b.node,"title":"Remote"});
    let t = rpc(&mut ws, "ticket.create", req.clone()).await;
    assert_eq!(t["creator_node_id"], a.node);
    assert_eq!(t["host_node_id"], b.node);
    assert_eq!(rpc(&mut ws, "ticket.create", req.clone()).await, t);
    req["title"] = json!("other");
    assert_eq!(
        call(&mut ws, "ticket.create", req).await["error"]["code"],
        409
    );
    cursor(&a, &b, 1).await;
    let (first, second) = tokio::join!(
        call(&mut ws, "ticket.claim", write(&t, json!({}))),
        call(&mut owner, "ticket.claim", write(&t, json!({})))
    );
    let (win, lose) = if first.get("result").is_some() {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(lose["error"]["code"], 409, "{lose}");
    let t = &win["result"];
    assert_eq!(t["revision"], 2);
    cursor(&a, &b, 2).await;
    let id = json!({"ticket_id":t["ticket_id"]});
    let events = json!({"ticket_id":t["ticket_id"],"after_seq":0,"limit":100});
    assert_eq!(
        rpc(
            &mut ws,
            "ticket.sync_since",
            json!({"host_node_id":a.node,"after_host_seq":0,"limit":20})
        )
        .await,
        json!([])
    );
    drop(owner);
    let home = b.shutdown().await;
    assert_eq!(rpc(&mut ws, "ticket.get", id.clone()).await["ticket"], *t);
    assert_eq!(rpc(&mut ws, "ticket.list", json!({})).await[0], *t);
    assert_eq!(
        rpc(&mut ws, "ticket.events", events.clone())
            .await
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(
        call(
            &mut ws,
            "ticket.comment",
            write(t, json!({"body_md":"offline"}))
        )
        .await["error"]["code"]
            .is_number()
    );
    let cached =
        cli_workspace::cli(&a, &["ticket", "show", t["ticket_id"].as_str().unwrap()]).await;
    assert_eq!(cached["read_only"], true);
    assert_eq!(cached["host_status"], "offline_cached");
    let state = GatewayState::open(HitchHomePaths::new(home.path())).unwrap();
    let b = Server::bind(home, state).await;
    let mut owner = b.connect().await;
    let mut last = t.clone();
    for n in 1..=35 {
        last = rpc(
            &mut owner,
            "ticket.comment",
            write(&last, json!({"body_md":n.to_string()})),
        )
        .await;
    }
    mesh::pair(&mut ws, &b).await;
    cursor(&a, &b, 37).await;
    assert_eq!(rpc(&mut ws, "ticket.get", id).await["ticket"], last);
    let history = rpc(&mut ws, "ticket.events", events).await;
    for (i, e) in history.as_array().unwrap().iter().enumerate() {
        assert_eq!(e["seq"], i + 1);
    }
    assert_eq!(history[36]["payload"]["body_md"], "35");
}

#[tokio::test]
async fn ticket_gate_is_atomic_and_consumed_once() {
    let a = mesh::bot_node().await;
    let mut ws = a.connect().await;
    let t = claimed(&mut ws, json!({})).await;
    let p = write(&t, json!({"reason":"decision_gate: publish?"}));
    let blocked = rpc(&mut ws, "ticket.block", p.clone()).await;
    assert_eq!(blocked["block_kind"], "decision_gate");
    assert_eq!(rpc(&mut ws, "ticket.block", p).await, blocked);
    let gates = rpc(&mut ws, "inbox.list_proposals", json!({})).await;
    assert_eq!(gates.as_array().unwrap().len(), 1);
    assert_eq!(gates[0]["proposal_id"], blocked["active_proposal_id"]);
    let resolution = json!({"proposal_id":blocked["active_proposal_id"],"action":"approve"});
    for duplicate in [false, true] {
        assert_eq!(
            rpc(&mut ws, "inbox.resolve_proposal", resolution.clone()).await["already_resolved"],
            duplicate
        );
    }
    let t = rpc(&mut ws, "ticket.get", json!({"ticket_id":t["ticket_id"]})).await;
    assert_eq!(t["ticket"]["status"], "open");
    assert_eq!(t["ticket"]["revision"], 4);
    assert!(t["ticket"]["active_proposal_id"].is_null());
}

#[tokio::test]
async fn ticket_review_verifies_mount_and_tree() {
    let host = mesh::node().await;
    let remote = mesh::node().await;
    let mut ws = host.connect().await;
    mesh::pair(&mut ws, &remote).await;
    for node in [&host, &remote] {
        let id = if node.node == host.node {
            "local"
        } else {
            "remote"
        };
        handoff::mount(node, id).await;
        timeout(Duration::from_secs(6), async {
            while host
                .hub
                .storage
                .get_mount(&MountId(id.into()))
                .unwrap()
                .is_none()
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let t = claimed(
            &mut ws,
            json!({"mount_id":id,"project_id":"project","verify_commands":["exit 7"]}),
        )
        .await;
        let mut t = rpc(&mut ws, "ticket.start", write(&t, json!({}))).await;
        let submit = |t: &Value| {
            write(
                t,
                json!({"reviewer_kind":"human","reviewer_id":remote.node,"reviewer_node_id":remote.node}),
            )
        };
        for command in ["echo changed > modified", "git status"] {
            let err = call(&mut ws, "ticket.submit_review", submit(&t)).await;
            assert_eq!(err["error"]["code"], 409, "{err}");
            t = rpc(
                &mut ws,
                "ticket.update",
                write(&t, json!({"verify_commands":[command]})),
            )
            .await;
        }
        let req = submit(&t);
        let reviewed = rpc(&mut ws, "ticket.submit_review", req.clone()).await;
        assert_eq!(reviewed["status"], "in_review");
        assert_eq!(
            reviewed["latest_verify_receipt"]["executed_on_node"],
            node.node
        );
        assert_eq!(
            reviewed["latest_verify_receipt"]["commands_run"],
            json!(["git status"])
        );
        assert_eq!(rpc(&mut ws, "ticket.submit_review", req).await, reviewed);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ticket_cli_stdin_replay_and_watch_timeout() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    use tokio::io::AsyncBufReadExt;
    let node = mesh::node().await;
    let key = Uuid::new_v4().to_string();
    let dir = node.dir.clone();
    let base = || {
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .env("HITCH_HOME", dir.path())
            .cwd(dir.path())
    };
    let cmd = || base().args(["ticket", "--json"]);
    let mut id = String::new();
    for _ in 0..2 {
        let mut child = ManagedChild::spawn(cmd().args([
            "create",
            "--title",
            "T",
            "--file",
            "-",
            "--request-id",
            &key,
        ]))
        .unwrap();
        child
            .take_stdin()
            .unwrap()
            .write_all(b"Details")
            .await
            .unwrap();
        let out = child
            .wait_with_output_timeout(Duration::from_secs(5))
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(v["description_md"], "Details", "{v}");
        assert_eq!(v["request_id"], key);
        if id.is_empty() {
            id = v["ticket_id"].as_str().unwrap().into();
        }
        assert_eq!(v["ticket_id"], id);
    }
    node.shutdown().await;
    let mut daemon = ManagedChild::spawn(
        base()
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
    let mut watch =
        ManagedChild::spawn(cmd().args(["watch", &id, "--watch", "--timeout", "16s"])).unwrap();
    let mut lines = tokio::io::BufReader::new(watch.take_stdout().unwrap()).lines();
    let event = |s: String| serde_json::from_str::<Value>(&s).unwrap();
    assert_eq!(
        event(lines.next_line().await.unwrap().unwrap())["event_kind"],
        "created"
    );
    daemon.terminate().await.unwrap();
    let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    let host = Server::bind(dir.clone(), state).await;
    let comment = cli_workspace::cli(
        &host,
        &["ticket", "comment", &id, "--expected-revision", "1", "new"],
    )
    .await;
    assert!(Uuid::parse_str(comment["request_id"].as_str().unwrap()).is_ok());
    let row = event(lines.next_line().await.unwrap().unwrap());
    assert_eq!(row["seq"], 2);
    assert_eq!(row["payload"]["body_md"], "new");
    assert!(lines.next_line().await.unwrap().is_none());
    let mut err = String::new();
    watch
        .take_stderr()
        .unwrap()
        .read_to_string(&mut err)
        .await
        .unwrap();
    assert_eq!(watch.wait().await.unwrap().code(), Some(124));
    assert_eq!(err.matches("_keepalive").count(), 1, "{err}");
}
