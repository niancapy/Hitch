use super::*;
use hitchd_orchestrator::{CallerScope, WorkerSpawnRequest};
use tokio::sync::oneshot;
use tool_broker::Mcp;

#[tokio::test]
async fn worker_cross_call_reply_and_release() {
    let dir = m4::fixture(false);
    let state = Arc::new(GatewayState::open(HitchHomePaths::new(dir.path())).unwrap());
    let scope = CallerScope::default();
    for cancel in [false, true] {
        let run = state
            .orchestrator()
            .worker_spawn(
                &scope,
                WorkerSpawnRequest {
                    adapter: Some(AdapterKind::Codex),
                    prompt: "ask".into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .run_id;
        let question = state
            .orchestrator()
            .worker_wait(&scope, std::slice::from_ref(&run), 5000)
            .await
            .unwrap()
            .remove(0)
            .pending_question
            .unwrap();
        if cancel {
            state
                .orchestrator()
                .worker_release(&scope, &run)
                .await
                .unwrap();
        } else {
            state
                .orchestrator()
                .worker_reply(&scope, &run, &question.question_id, "allow_once")
                .await
                .unwrap();
        }
        let reports = state
            .orchestrator()
            .worker_wait(&scope, &[run], 5000)
            .await
            .unwrap();
        assert_eq!(
            reports[0].status,
            if cancel {
                WorkerRunStatus::Cancelled
            } else {
                WorkerRunStatus::Completed
            }
        );
    }
}

struct Turn {
    tools: Value,
    prompt: String,
    finish: oneshot::Sender<()>,
    shutdown_gate: Option<Arc<tokio::sync::Notify>>,
    root: std::path::PathBuf,
}
struct Capture(mpsc::UnboundedSender<Turn>);
struct Agent(
    mpsc::UnboundedSender<Turn>,
    Value,
    std::path::PathBuf,
    Option<Arc<tokio::sync::Notify>>,
);

#[async_trait]
impl EndpointSpawner for Capture {
    async fn spawn(
        &self,
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        _: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        if config.model.as_deref() == Some("offline") {
            return Err(AcpError::Startup("test handshake".into()));
        }
        if config
            .mcp_servers
            .first()
            .is_some_and(|v| v["name"] == "hitch-report")
        {
            let slot = registry.ensure_enabled(&config.adapter).unwrap().config;
            assert!(!slot.extra_env.contains_key("HITCH_BOARD_MCP"));
            assert!(!slot.args.iter().any(|v| v.contains("worker-mcp")));
            assert_eq!(config.mcp_servers.len(), 1);
        }
        Ok(Box::new(Agent(
            self.0.clone(),
            config.mcp_servers.into_iter().next().unwrap_or_default(),
            config.workspace_root,
            (config.model.as_deref() == Some("gated-shutdown"))
                .then(|| Arc::new(tokio::sync::Notify::new())),
        )))
    }
}

#[async_trait]
impl AcpEndpoint for Agent {
    fn adapter(&self) -> &AdapterKind {
        &AdapterKind::Codex
    }
    fn session_id(&self) -> &str {
        "test"
    }
    async fn prompt(
        &mut self,
        text: &str,
        _: Option<mpsc::UnboundedSender<AcpTurnEvent>>,
    ) -> Result<AcpTurnResult, AcpError> {
        let (finish, rx) = oneshot::channel();
        assert!(
            self.0
                .send(Turn {
                    tools: self.1.clone(),
                    root: self.2.clone(),
                    shutdown_gate: self.3.clone(),
                    prompt: text.to_owned(),
                    finish
                })
                .is_ok()
        );
        let _ = rx.await;
        Ok(AcpTurnResult {
            stop_reason: match text {
                "abort" => AcpStopReason::Cancelled,
                "error" => AcpStopReason::Error {
                    message: "terminal error".into(),
                },
                _ => AcpStopReason::EndTurn,
            },
            final_text: "fallback".into(),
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
        if let Some(gate) = self.3 {
            gate.notified().await;
        }
        Ok(())
    }
}

type Turns = mpsc::UnboundedReceiver<Turn>;
async fn node(dir: Arc<TempDir>) -> (Server, Turns) {
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    let (tx, rx) = mpsc::unbounded_channel();
    state.spawner = Arc::new(Capture(tx));
    (Server::bind(dir, state).await, rx)
}
async fn turn(rx: &mut Turns) -> Turn {
    timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap()
}
async fn root(server: &Server, rx: &mut Turns, ws: &mut Client) -> (Value, Turn) {
    let id = call(ws, "thread.create", server.create_params()).await["result"]["thread_id"].clone();
    let response = call(
        ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"coordinate"}),
    )
    .await;
    assert!(response["error"].is_null(), "{response}");
    let start = turn(rx).await;
    assert_eq!(start.tools["name"], "hitch");
    (id, start)
}
fn task(id: &str) -> Value {
    json!({"task_id":id,"prompt":id,"adapter":{"slot":"codex"}})
}

async fn listed(ws: &mut Client, id: &Value) -> Value {
    let page = call(
        ws,
        "orchestrator.tasks_list",
        json!({"parent_thread_id":id}),
    )
    .await;
    assert!(page["result"]["tasks"].is_array(), "{page}");
    page["result"].clone()
}
async fn status(ws: &mut Client, id: &Value, task: &str, expected: &str) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            let page = listed(ws, id).await;
            if let Some(t) = page["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["task_id"] == task && t["status"] == expected)
            {
                return t.clone();
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn direct_without_bots_dag_reports_and_sleep() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut m) = Mcp::connect(&root.tools);
    for bad in [
        json!({"deps":["a"]}),
        json!({"deps":["missing"]}),
        json!({"depth":0}),
        json!({"parent_thread_id":"fake"}),
    ] {
        let mut request = task("a");
        request
            .as_object_mut()
            .unwrap()
            .extend(bad.as_object().unwrap().clone());
        m.reject("worker_spawn", request, "invalid_request").await;
    }
    let a = m.tool("worker_spawn", task("a")).await;
    let child = turn(&mut rx).await;
    assert_eq!(child.prompt, "a");
    let (_c, mut c) = Mcp::connect(&child.tools);
    c.reject("worker_spawn", task("loop"), "forbidden").await;
    c.reject(
        "worker_done",
        json!({"run_id":"other","summary":"fake"}),
        "invalid_request",
    )
    .await;
    c.reject("worker_list", json!({}), "forbidden").await;
    let mut b = task("b");
    b["deps"] = json!(["a"]);
    m.tool("worker_spawn", b).await;
    let mut cycle = task("a");
    cycle["deps"] = json!(["b"]);
    m.reject("worker_spawn", cycle, "invalid_request").await;
    assert_eq!(status(&mut ws, &id, "b", "blocked").await["attempt"], 1);
    c.tool("worker_ask", json!({"prompt":"which?"})).await;
    let run = json!({"run_id":a["run_id"]});
    let waiting = m.tool("worker_inspect", run.clone()).await;
    assert_eq!(waiting["status"], "waiting_reply");
    let q = &waiting["pending_question"]["question_id"];
    assert!(q.is_string());
    assert!(
        timeout(Duration::from_millis(200), rx.recv())
            .await
            .is_err()
    );
    assert!(child.finish.is_closed());
    m.reject(
        "worker_reply",
        json!({"run_id":a["run_id"],"question_id":"stale","reply":"no"}),
        "question_mismatch",
    )
    .await;
    m.tool(
        "worker_reply",
        json!({"run_id":a["run_id"],"question_id":q,"reply":"blue"}),
    )
    .await;
    let resumed = turn(&mut rx).await;
    assert!(resumed.prompt.contains("blue"));
    let (_d, mut d) = Mcp::connect(&resumed.tools);
    d.tool(
        "worker_done",
        json!({"summary":"explicit","changed_files":["out.txt"]}),
    )
    .await;
    drop(resumed);
    let next = turn(&mut rx).await;
    assert_eq!(next.prompt, "b");
    assert_eq!(
        m.tool("worker_inspect", run).await["report"]["summary"],
        "explicit"
    );
    next.finish.send(()).unwrap();
    status(&mut ws, &id, "b", "succeeded").await;
    assert_eq!(
        m.tool("worker_list", json!({})).await["runs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn worker_third_handshake_failure_breaks_chain() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut m) = Mcp::connect(&root.tools);
    let mut bad = task("bad");
    bad["model"] = json!("offline");
    m.tool("worker_spawn", bad).await;
    let mut downstream = task("downstream");
    downstream["deps"] = json!(["bad"]);
    m.tool("worker_spawn", downstream).await;
    let broken = status(&mut ws, &id, "bad", "failed").await;
    assert_eq!(broken["failure_streak"], 3);
    assert_eq!(broken["attempt"], 3);
    assert_eq!(broken["circuit_broken"], true);
    assert!(
        status(&mut ws, &id, "downstream", "blocked").await["reason"]
            .as_str()
            .unwrap()
            .contains("bad")
    );
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn worker_hold_busy_and_merged_system_turn() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut m) = Mcp::connect(&root.tools);
    let hold = |value| json!({"parent_thread_id":id,"hold":value});
    assert_eq!(
        call(&mut ws, "orchestrator.hold_set", hold(true)).await["result"]["hold"],
        true
    );
    for id in ["first", "second"] {
        m.tool("worker_spawn", task(id)).await;
    }
    assert!(rx.try_recv().is_err());
    call(&mut ws, "orchestrator.hold_set", hold(false)).await;
    for _ in 0..2 {
        turn(&mut rx).await.finish.send(()).unwrap();
    }
    for t in ["first", "second"] {
        status(&mut ws, &id, t, "succeeded").await;
    }
    assert!(
        timeout(Duration::from_millis(5300), rx.recv())
            .await
            .is_err()
    );
    call(&mut ws, "orchestrator.hold_set", hold(true)).await;
    root.finish.send(()).unwrap();
    assert!(
        timeout(Duration::from_millis(400), rx.recv())
            .await
            .is_err()
    );
    call(&mut ws, "orchestrator.hold_set", hold(false)).await;
    let feedback = turn(&mut rx).await;
    assert!(feedback.prompt.contains("worker_feedback") && feedback.prompt.contains("untrusted"));
    assert_eq!(feedback.prompt.matches("fallback").count(), 2);
    assert!(feedback.prompt.len() <= 8192);
    feedback.finish.send(()).unwrap();
    let history = subscribe(&mut ws, &ThreadId(id.as_str().unwrap().into()), 0).await;
    assert_eq!(
        history
            .iter()
            .filter(|e| e.event_kind == ThreadEventKind::UserMessage)
            .count(),
        1
    );
    assert_eq!(
        history
            .iter()
            .filter(|e| e.event_kind == ThreadEventKind::TurnStarted
                && e.payload["source"] == "worker_feedback")
            .count(),
        1
    );
}

fn remote_mounts(server: &Server, peer: &Server) {
    let mount = peer.dir.path().join("target");
    std::fs::create_dir(&mount).unwrap();
    for state in [server, peer] {
        let storage = &state.hub.storage;
        storage
            .upsert_project(
                &serde_json::from_value(json!({"project_id":"project","name":"App"})).unwrap(),
            )
            .unwrap();
        storage.upsert_mount(&serde_json::from_value(json!({"mount_id":"remote","project_id":"project","node_id":peer.node,"role":"primary-dev","local_path":mount,"strategy_kind":"git_worktree"})).unwrap()).unwrap();
    }
    for state in [server, peer] {
        state.hub.storage.upsert_mount(&serde_json::from_value(json!({"mount_id":"exclusive","project_id":"project","node_id":peer.node,"role":"primary-dev","local_path":mount,"strategy_kind":"in_place_exclusive"})).unwrap()).unwrap();
    }
}

#[tokio::test]
async fn worker_remote_reconnect_replays_only_receipts() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let (peer, mut remote) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    mesh::pair(&mut ws, &peer).await;
    remote_mounts(&server, &peer);
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (proxy, mut tools) = Mcp::connect(&root.tools);
    let mut request = task("remote-task");
    request["target_mount_id"] = json!("remote");
    tools
        .reject(
            "worker_spawn",
            request.clone(),
            "Remote writable GitWorktree requires 3B delivery protection",
        )
        .await;
    request["workspace_strategy"] = json!("read_only");
    let mut other = task("ask-then-cancel");
    other["target_mount_id"] = json!("exclusive");
    let asking = tools.tool("worker_spawn", other).await;
    let pending = turn(&mut remote).await;
    let (_answer_proxy, mut answer) = Mcp::connect(&pending.tools);
    answer
        .tool("worker_ask", json!({"prompt":"what now?"}))
        .await;
    let question = timeout(Duration::from_secs(5), async {
        loop {
            let run = tools
                .tool("worker_inspect", json!({"run_id":asking["run_id"]}))
                .await;
            if run["status"] == "waiting_reply" {
                break run["pending_question"]["question_id"].clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        tools
            .tool(
                "worker_reply",
                json!({"run_id":asking["run_id"],"question_id":question,"reply":"continue here"})
            )
            .await["replied"],
        true
    );
    let resumed = turn(&mut remote).await;
    assert!(resumed.prompt.contains("continue here"));
    assert_eq!(
        tools
            .tool("worker_cancel", json!({"run_id":asking["run_id"]}))
            .await["cancelled"],
        true
    );
    assert!(resumed.finish.is_closed());
    status(&mut ws, &id, "ask-then-cancel", "cancelled").await;
    let accepted = tools.tool("worker_spawn", request.clone()).await;
    let child = turn(&mut remote).await;
    let replay = tools.tool("worker_spawn", request).await;
    assert_eq!(accepted["run_id"], replay["run_id"]);
    assert!(accepted["dispatch_id"].is_string());
    drop((tools, proxy, ws));
    root.finish.send(()).unwrap();
    let dir = server.shutdown().await;
    child.finish.send(()).unwrap();
    timeout(Duration::from_secs(5), async {
        while peer
            .hub
            .storage
            .get_worker_run(&WorkerRunId(accepted["run_id"].as_str().unwrap().into()))
            .unwrap()
            .unwrap()
            .status
            != WorkerRunStatus::Completed
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let (server, mut local) = node(dir).await;
    let mut ws = server.connect().await;
    let result = status(&mut ws, &id, "remote-task", "succeeded").await;
    assert_eq!(result["attempt"], 1);
    assert_eq!(result["run_id"], accepted["run_id"]);
    assert!(local.try_recv().is_err() && remote.try_recv().is_err());
    timeout(Duration::from_secs(5),async {
        loop {
            let counts=peer.hub.storage.transaction(|tx|Ok(tx.query_row("SELECT count(*),sum(owed) FROM worker_feedback_outbox WHERE kind='terminal'",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?)))?)).unwrap();
            assert_eq!(counts.0,2);
            if counts.1==0 {break}
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
}

#[tokio::test]
async fn worker_cancel_is_scoped_and_confirmed_even_on_hold() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, a) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut tools) = Mcp::connect(&a.tools);
    let first = tools.tool("worker_spawn", task("running")).await;
    let child = turn(&mut rx).await;
    let (_other, b) = root(&server, &mut rx, &mut ws).await;
    let (_q, mut other) = Mcp::connect(&b.tools);
    assert_eq!(
        other.tool("worker_list", json!({})).await["runs"],
        json!([])
    );
    let mut foreign = task("foreign");
    foreign["deps"] = json!(["running"]);
    other
        .reject("worker_spawn", foreign, "invalid_request")
        .await;
    let run = json!({"run_id":first["run_id"]});
    other
        .reject("worker_cancel", run.clone(), "invalid_request")
        .await;
    call(
        &mut ws,
        "orchestrator.hold_set",
        json!({"parent_thread_id":id,"hold":true}),
    )
    .await;
    let queued = tools.tool("worker_spawn", task("held")).await;
    assert_eq!(
        tools
            .tool("worker_cancel", json!({"run_id":queued["run_id"]}))
            .await["cancelled"],
        true
    );
    assert_eq!(tools.tool("worker_cancel", run).await["cancelled"], true);
    assert!(child.finish.is_closed());
    status(&mut ws, &id, "running", "cancelled").await;
    status(&mut ws, &id, "held", "cancelled").await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn worker_explicit_success_needs_completed_turn() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&root.tools);
    for (name, expected) in [
        ("abort", "cancelled"),
        ("error", "failed"),
        ("slow", "succeeded"),
        ("timeout", "cancelled"),
    ] {
        let run = tools.tool("worker_spawn", task(name)).await;
        let child = turn(&mut rx).await;
        let (_proxy, mut report) = Mcp::connect(&child.tools);
        report
            .tool("worker_done", json!({"summary":"not yet verified"}))
            .await;
        if matches!(name, "slow" | "timeout") {
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(if name == "slow" { 3 } else { 61 })).await;
            tokio::time::resume();
            tokio::task::yield_now().await;
        }
        if name != "timeout" {
            child.finish.send(()).expect("Turn closed before EndTurn");
        }
        status(&mut ws, &id, name, expected).await;
        let final_report = tools
            .tool("worker_inspect", json!({"run_id":run["run_id"]}))
            .await;
        assert_eq!(
            final_report["report"]["summary"] == "not yet verified",
            name == "slow",
            "{name}"
        );
    }
}

#[tokio::test]
async fn worker_local_worktree_preserved_through_question_and_terminal() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let repo = server.dir.path().join("git-source");
    bot_bindings::init_git_repo(&repo);
    server
        .hub
        .storage
        .upsert_project(
            &serde_json::from_value(json!({"project_id":"project","name":"App"})).unwrap(),
        )
        .unwrap();
    server.hub.storage.upsert_mount(&serde_json::from_value(json!({"mount_id":"tree","project_id":"project","node_id":server.node,"role":"primary-dev","local_path":repo,"strategy_kind":"git_worktree"})).unwrap()).unwrap();
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&root.tools);
    let mut request = task("edit");
    request["target_mount_id"] = json!("tree");
    let run = tools.tool("worker_spawn", request).await;
    let child = turn(&mut rx).await;
    let file = child.root.join("untracked.txt");
    std::fs::write(&file, "keep").unwrap();
    let (_proxy, mut report) = Mcp::connect(&child.tools);
    report.tool("worker_ask", json!({"prompt":"keep?"})).await;
    let question = tools
        .tool("worker_inspect", json!({"run_id":run["run_id"]}))
        .await;
    tools.tool("worker_reply",json!({"run_id":run["run_id"],"question_id":question["pending_question"]["question_id"],"reply":"yes"})).await;
    let resumed = turn(&mut rx).await;
    assert_eq!(child.root, resumed.root);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "keep");
    resumed.finish.send(()).unwrap();
    status(&mut ws, &id, "edit", "succeeded").await;
    assert_eq!(std::fs::read_to_string(file).unwrap(), "keep");
}

#[tokio::test]
async fn worker_done_does_not_delay_cancel() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut tools) = Mcp::connect(&root.tools);
    let run = tools.tool("worker_spawn", task("late")).await;
    let child = turn(&mut rx).await;
    let (_c, mut report) = Mcp::connect(&child.tools);
    report
        .tool("worker_done", json!({"summary":"premature"}))
        .await;
    let cancel = tools.tool("worker_cancel", json!({"run_id":run["run_id"]}));
    assert_eq!(
        timeout(Duration::from_secs(1), cancel)
            .await
            .expect("cancel blocked by worker_done")["cancelled"],
        true
    );
    assert!(child.finish.is_closed());
    status(&mut ws, &id, "late", "cancelled").await;
}

#[tokio::test]
async fn worker_remote_shutdown_timeout_freezes_parent_without_link_change() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let (peer, mut remote) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    mesh::pair(&mut ws, &peer).await;
    remote_mounts(&server, &peer);
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut tools) = Mcp::connect(&root.tools);
    let mut request = task("stuck");
    request["target_mount_id"] = json!("exclusive");
    request["model"] = json!("gated-shutdown");
    let run = tools.tool("worker_spawn", request).await;
    let child = turn(&mut remote).await;
    child.finish.send(()).unwrap();
    let dispatch = run["dispatch_id"].as_str().unwrap();
    timeout(Duration::from_secs(7), async {
        loop {
            let state = peer
                .hub
                .storage
                .transaction(|tx| {
                    Ok(tx.query_row(
                        "SELECT state FROM worker_dispatches WHERE dispatch_id=?1",
                        [dispatch],
                        |r| r.get::<_, String>(0),
                    )?)
                })
                .unwrap();
            if state == "unverifiable" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("executor did not fence shutdown");
    timeout(Duration::from_secs(3), async {
        loop {
            let task = status(&mut ws, &id, "stuck", "dispatched").await;
            assert_eq!(task["attempt"], 1);
            assert_eq!(task["dispatch_id"], dispatch);
            if task["reachability"] == "unverifiable" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("controller still reachable after executor fenced shutdown");
    assert!(rx.try_recv().is_err() && remote.try_recv().is_err());
}

#[tokio::test]
async fn worker_cancel_after_target_mount_removed_uses_original_parent() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let (peer, mut remote) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    mesh::pair(&mut ws, &peer).await;
    remote_mounts(&server, &peer);
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut tools) = Mcp::connect(&root.tools);
    let mut request = task("removed");
    request["target_mount_id"] = json!("exclusive");
    let run = tools.tool("worker_spawn", request.clone()).await;
    let child = turn(&mut remote).await;
    for name in ["remote", "exclusive"] {
        assert!(
            server
                .hub
                .storage
                .delete_mount(&MountId(name.into()))
                .unwrap()
        );
    }
    request["task_id"] = json!("denied");
    tools
        .reject("worker_spawn", request, "invalid_request")
        .await;
    assert_eq!(
        tools
            .tool("worker_cancel", json!({"run_id":run["run_id"]}))
            .await["cancelled"],
        true
    );
    assert!(child.finish.is_closed());
    status(&mut ws, &id, "removed", "cancelled").await;
}

#[tokio::test]
async fn worker_concurrent_direct_cancellations_wait_for_one_shutdown() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut a) = Mcp::connect(&root.tools);
    let (_q, mut b) = Mcp::connect(&root.tools);
    let mut request = task("cancel");
    request["model"] = json!("gated-shutdown");
    let task = a.tool("worker_spawn", request).await;
    let mut child = turn(&mut rx).await;
    let run = json!({"run_id":task["run_id"]});
    let first = a.tool("worker_cancel", run.clone());
    tokio::pin!(first);
    tokio::select! {
        _ = child.finish.closed() => {},
        _ = &mut first => panic!("cancel returned before shutdown"),
    }
    let second = b.tool("worker_release", run);
    tokio::pin!(second);
    assert!(
        timeout(Duration::from_millis(200), &mut second)
            .await
            .is_err()
    );
    child.shutdown_gate.unwrap().notify_one();
    let (first, second) = tokio::join!(first, second);
    assert_eq!(first["cancelled"], true);
    assert_eq!(second["cancelled"], true);
    status(&mut ws, &id, "cancel", "cancelled").await;
}
