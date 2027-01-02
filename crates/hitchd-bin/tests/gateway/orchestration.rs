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
    permission: Arc<dyn AcpPermissionHandler>,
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
    Arc<dyn AcpPermissionHandler>,
    Option<mpsc::UnboundedSender<(std::path::PathBuf, bool)>>,
);

#[async_trait]
impl EndpointSpawner for Capture {
    async fn spawn(
        &self,
        registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        permission: Arc<dyn AcpPermissionHandler>,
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
            permission,
            None,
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
                    permission: self.4.clone(),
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
        if let Some(probe) = self.5 {
            let _ = probe.send((self.2.clone(), self.2.is_dir()));
        }
        if let Some(gate) = self.3 {
            gate.notified().await;
        }
        Ok(())
    }
}

type Turns = mpsc::UnboundedReceiver<Turn>;
async fn node(dir: Arc<TempDir>) -> (Server, Turns) {
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap().with_bots_disabled_for_test();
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
    let card = &m.tool("worker_list", json!({})).await["tasks"][0]["pending_gate"];
    assert_eq!(card["request_id"], *q);
    m.reject(
        "worker_reply",
        json!({"run_id":a["run_id"],"question_id":"stale","content_id":card["content_id"],"reply":"no"}),
        "question_mismatch",
    )
    .await;
    m.reject(
        "worker_reply",
        json!({"run_id":a["run_id"],"question_id":q,"reply":"blue"}),
        "question_mismatch",
    )
    .await;
    m.tool(
        "worker_reply",
        json!({"run_id":a["run_id"],"question_id":q,"content_id":card["content_id"],"reply":"blue"}),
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
            {
                let mut invalid = request.clone();
                invalid["target_mount_id"] = json!("exclusive");
                invalid["workspace_strategy"] = json!("git_worktree");
                invalid
            },
            "Mount outside parent scope",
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
    let card = gate(&mut ws, &id, &Value::Null).await;
    assert_eq!(
        tools
            .tool(
                "worker_reply",
                json!({"run_id":asking["run_id"],"question_id":question,"content_id":card["content_id"],"reply":"continue here"})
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
    assert_eq!(
        ask_permission(&child).await.unwrap(),
        AcpPermissionResolution::RejectOnce { reason: None }
    );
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
    let card = gate(&mut ws, &id, &Value::Null).await;
    tools.tool("worker_reply",json!({"run_id":run["run_id"],"question_id":question["pending_question"]["question_id"],"content_id":card["content_id"],"reply":"yes"})).await;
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

async fn gate(ws: &mut Client, id: &Value, previous: &Value) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            let card = listed(ws, id).await["tasks"][0]["pending_gate"].clone();
            if card.is_object() && card["content_id"] != *previous {
                return card;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("pending gate on parent")
}

fn ask_permission(child: &Turn) -> tokio::task::JoinHandle<AcpPermissionResolution> {
    permission_input(child, "edit".into(), json!({"path":"file"}))
}

fn permission_input(
    child: &Turn,
    tool_name: String,
    input: Value,
) -> tokio::task::JoinHandle<AcpPermissionResolution> {
    let handler = child.permission.clone();
    tokio::spawn(async move {
        handler
            .resolve(AcpPermissionRequest {
                request_id: "request".into(),
                tool_name,
                input,
                options: ["allow_once", "reject_once"]
                    .into_iter()
                    .map(|kind| AcpPermissionOption {
                        kind: kind.into(),
                        option_id: format!("option-{kind}"),
                        name: kind.into(),
                    })
                    .collect(),
            })
            .await
    })
}

#[tokio::test]
async fn worker_remote_live_permission_only_once_and_reject_continues() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let (peer, mut remote) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    mesh::pair(&mut ws, &peer).await;
    remote_mounts(&server, &peer);
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&root.tools);
    let mut request = task("permission");
    request["target_mount_id"] = json!("exclusive");
    let run = tools.tool("worker_spawn", request).await;
    let child = turn(&mut remote).await;
    let mut previous = Value::Null;
    for choice in ["reject_once", "allow_once", "revoked"] {
        let live = ask_permission(&child);
        let card = gate(&mut ws, &id, &previous).await;
        assert_eq!(card["kind"], "permission");
        assert_eq!(card["node_id"], peer.node);
        assert_eq!(card["action"], "edit");
        assert_eq!(card["options"], json!(["allow_once", "reject_once"]));
        assert_eq!(card["dispatch_id"], run["dispatch_id"]);
        assert_eq!(card["run_id"], run["run_id"]);
        assert_eq!(card["content_id"].as_str().unwrap().len(), 64);
        let params = json!({"parent_thread_id":id,"dispatch_id":run["dispatch_id"],"run_id":run["run_id"],"request_id":card["request_id"],"content_id":card["content_id"],"decision":if choice=="revoked" {"allow_once"}else{choice}});
        tools.reject("worker_reply",json!({"run_id":run["run_id"],"question_id":card["request_id"],"content_id":card["content_id"],"reply":"allow_once"}),"question_mismatch").await;
        for field in ["run_id", "dispatch_id", "content_id", "request_id"] {
            let mut wrong = params.clone();
            wrong[field] = if field == "content_id" && previous.is_string() {
                previous.clone()
            } else {
                json!("old")
            };
            assert_eq!(
                call(&mut ws, "orchestrator.gate_resolve", wrong).await["error"]["code"],
                409
            );
        }
        assert!(!live.is_finished());
        previous = card["content_id"].clone();
        if choice == "revoked" {
            peer.hub
                .storage
                .delete_mount(&MountId("exclusive".into()))
                .unwrap();
            assert_eq!(
                call(&mut ws, "orchestrator.gate_resolve", params.clone()).await["error"]["code"],
                403
            );
            assert!(!live.is_finished());
            peer.hub.storage.upsert_mount(&serde_json::from_value(json!({"mount_id":"exclusive","project_id":"project","node_id":peer.node,"role":"primary-dev","local_path":child.root,"strategy_kind":"in_place_exclusive"})).unwrap()).unwrap();
            assert_eq!(
                call(&mut ws, "orchestrator.gate_resolve", params).await["error"]["code"],
                403
            );
            let result=call(&mut ws,"orchestrator.task_cancel",json!({"parent_thread_id":id,"run_id":run["run_id"],"dispatch_id":run["dispatch_id"]})).await;
            assert_eq!(result["result"]["cancelled"], true, "{result}");
            assert_ne!(live.await.unwrap(), AcpPermissionResolution::AllowOnce);
            break;
        }
        let response = call(&mut ws, "orchestrator.gate_resolve", params.clone()).await;
        assert_eq!(response["result"]["resolved"], true, "{response}");
        assert_eq!(
            live.await.unwrap(),
            if choice == "allow_once" {
                AcpPermissionResolution::AllowOnce
            } else {
                AcpPermissionResolution::RejectOnce { reason: None }
            }
        );
        assert_eq!(
            call(&mut ws, "orchestrator.gate_resolve", params).await["error"]["code"],
            409
        );
        assert!(!child.finish.is_closed());
    }
    status(&mut ws, &id, "permission", "cancelled").await;
    let mut request = task("rebound");
    request["target_mount_id"] = json!("exclusive");
    tools.tool("worker_spawn", request).await;
    let child = turn(&mut remote).await;
    let mut mount = peer
        .hub
        .storage
        .get_mount(&MountId("exclusive".into()))
        .unwrap()
        .unwrap();
    mount.local_path = peer.dir.path().display().to_string();
    peer.hub.storage.upsert_mount(&mount).unwrap();
    assert_eq!(
        timeout(Duration::from_secs(2), ask_permission(&child))
            .await
            .unwrap()
            .unwrap(),
        AcpPermissionResolution::RejectOnce { reason: None }
    );
    child.finish.send(()).unwrap();
}

#[tokio::test]
async fn worker_remote_delivery_modes_keep_data_and_source_branch() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let (peer, mut remote) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    mesh::pair(&mut ws, &peer).await;
    remote_mounts(&server, &peer);
    let path = peer.dir.path().join("target");
    bot_bindings::init_git_repo(&path);
    let repo = git2::Repository::open(&path).unwrap();
    let initial = repo.head().unwrap().target().unwrap().to_string();
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&root.tools);
    for mode in ["keep_worktree", "patch", "commit"] {
        let mut request = task(mode);
        request["target_mount_id"] = json!("remote");
        request["delivery_mode"] = json!(mode);
        tools.tool("worker_spawn", request).await;
        let child = turn(&mut remote).await;
        std::fs::write(child.root.join("README.md"), "tracked edit\n").unwrap();
        std::fs::write(child.root.join("note"), "untracked").unwrap();
        child.finish.send(()).unwrap();
        let row = status(&mut ws, &id, mode, "succeeded").await;
        let d = &row["delivery"];
        assert_eq!(row["parent_thread_id"], id);
        assert_eq!(row["adapter"]["slot"], "codex");
        assert_eq!(row["delivery_mode"], mode);
        assert_eq!(d["baseline_sha"], initial);
        assert_eq!(d["retained"], true);
        assert_eq!(d["mount_id"], "remote");
        assert_eq!(
            d["worktree_path_ref"],
            child.root.file_name().unwrap().to_str().unwrap()
        );
        assert_eq!(
            std::fs::read_to_string(child.root.join("note")).unwrap(),
            "untracked"
        );
        assert_eq!(repo.head().unwrap().target().unwrap().to_string(), initial);
        assert_eq!(
            std::fs::read_to_string(path.join("README.md")).unwrap(),
            "initial\n"
        );
        if mode == "commit" {
            let tip = repo
                .find_branch(d["branch"].as_str().unwrap(), git2::BranchType::Local)
                .unwrap()
                .get()
                .target()
                .unwrap()
                .to_string();
            assert_ne!(tip, initial);
            assert_eq!(d["commit_sha"], tip);
        }
        if mode == "patch" {
            assert_eq!(d["verified"], true);
            assert_eq!(d["omitted"][0]["path"], "note");
            let items = call(&mut ws, "mesh.list_artifacts", json!({"thread_id":id})).await;
            assert_eq!(
                items["result"][0]["artifact_id"], d["artifact"]["artifact_id"],
                "{items}"
            );
            assert!(!items.to_string().contains("local_cache_path"));
            let (meta, data) =
                hitchd_mesh::artifacts::ArtifactStore::open(server.dir.path(), &server.hub.storage)
                    .unwrap()
                    .read_artifact_bytes(
                        &serde_json::from_value(d["artifact"]["artifact_id"].clone()).unwrap(),
                    )
                    .unwrap();
            assert_eq!(meta.byte_size, data.len() as u64);
            assert!(String::from_utf8(data).unwrap().contains("+tracked edit"));
        }
    }
}

#[tokio::test]
async fn worker_real_remote_acp_gate_survives_parent_restart() {
    for (prompt, decision) in [("ask", "reject_once"), ("approve", "allow_once")] {
        let (server, mut rx) = node(m4::fixture(false)).await;
        let dir = m4::fixture(false);
        let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
        let peer = Server::bind(dir, state).await;
        let mut ws = server.connect().await;
        mesh::pair(&mut ws, &peer).await;
        remote_mounts(&server, &peer);
        let (id, root) = root(&server, &mut rx, &mut ws).await;
        let (proxy, mut tools) = Mcp::connect(&root.tools);
        let mut request = task(prompt);
        request["target_mount_id"] = json!("exclusive");
        let run = tools.tool("worker_spawn", request).await;
        let first = gate(&mut ws, &id, &Value::Null).await;
        assert!(first["impact"].as_str().unwrap().contains("file"));
        drop((proxy, tools, ws));
        root.finish.send(()).unwrap();
        let dir = server.shutdown().await;
        let executor = peer
            .hub
            .storage
            .get_worker_run(&WorkerRunId(run["run_id"].as_str().unwrap().into()))
            .unwrap()
            .unwrap();
        assert_eq!(executor.status, WorkerRunStatus::Running);
        assert!(executor.pending_question.is_none());
        let (server, _) = node(dir).await;
        let mut ws = server.connect().await;
        timeout(Duration::from_secs(5), async {
            loop {
                let row = status(&mut ws, &id, prompt, "dispatched").await;
                if row["reachability"] == "reachable" {
                    assert_eq!(row["pending_gate"], first);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap();
        let response = call(
            &mut ws,
            "orchestrator.gate_resolve",
            json!({"parent_thread_id":id,"run_id":run["run_id"],"dispatch_id":run["dispatch_id"],
            "request_id":first["request_id"],"content_id":first["content_id"],"decision":decision}),
        )
        .await;
        assert_eq!(response["result"]["resolved"], true, "{response}");
        let row = status(&mut ws, &id, prompt, "succeeded").await;
        assert!(row["pending_gate"].is_null());
        assert_eq!(row["last_answer"], decision);
    }
}

#[tokio::test]
async fn worker_panel_events_escalation_and_hold_cancellation() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let (peer, mut remote) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    mesh::pair(&mut ws, &peer).await;
    remote_mounts(&server, &peer);
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&root.tools);
    let mut request = task("escalation");
    request["target_mount_id"] = json!("exclusive");
    let run = tools.tool("worker_spawn", request).await;
    let event = next(&mut ws).await;
    assert_eq!(event["method"], "event.orchestrator_updated");
    assert_eq!(
        event["params"],
        json!({"origin_node_id":server.node,"parent_thread_id":id})
    );
    let child = turn(&mut remote).await;
    let (_child_proxy, mut agent) = Mcp::connect(&child.tools);
    agent.tool("worker_ask",json!({"prompt":"Which migration?","action":"migration","irreversible":true,"options":["delay","proceed"]})).await;
    let card = gate(&mut ws, &id, &Value::Null).await;
    assert_eq!(card["kind"], "question");
    assert_eq!(card["requires_human"], true);
    tools
        .reject(
            "worker_reply",
            json!({"run_id":run["run_id"],"question_id":card["request_id"],"content_id":card["content_id"],"reply":"proceed"}),
            "question_mismatch",
        )
        .await;
    let mut choice = json!({"parent_thread_id":id,"dispatch_id":run["dispatch_id"],"run_id":run["run_id"],"request_id":card["request_id"],"content_id":card["content_id"],"decision":"reply","reply":"invalid"});
    assert_eq!(
        call(&mut ws, "orchestrator.gate_resolve", choice.clone()).await["error"]["code"],
        409
    );
    choice["reply"] = json!("delay");
    let result = call(&mut ws, "orchestrator.gate_resolve", choice.clone()).await;
    assert_eq!(result["result"]["resolved"], true, "{result}");
    assert_eq!(
        call(&mut ws, "orchestrator.gate_resolve", choice).await["error"]["code"],
        409
    );
    let next_turn = turn(&mut remote).await;
    assert!(next_turn.prompt.contains("delay"));
    let (_proxy2, mut reporter) = Mcp::connect(&next_turn.tools);
    reporter
        .tool("worker_ask", json!({"prompt":"Which time?"}))
        .await;
    let business = gate(&mut ws, &id, &card["content_id"]).await;
    assert_eq!(business["requires_human"], false);
    let escalated=tools.tool("worker_reply",json!({"run_id":run["run_id"],"question_id":business["request_id"],"content_id":business["content_id"],"escalate":true})).await;
    assert_eq!(escalated["escalated"], true);
    let updated = gate(&mut ws, &id, &business["content_id"]).await;
    assert_eq!(updated["requires_human"], true);
    let mut choice = json!({"parent_thread_id":id,"dispatch_id":run["dispatch_id"],"run_id":run["run_id"],
        "request_id":business["request_id"],"content_id":business["content_id"],"decision":"reply","reply":"tomorrow"});
    assert_eq!(
        call(&mut ws, "orchestrator.gate_resolve", choice.clone()).await["error"]["code"],
        409
    );
    choice["content_id"] = updated["content_id"].clone();
    assert_eq!(
        call(&mut ws, "orchestrator.gate_resolve", choice).await["result"]["resolved"],
        true
    );
    let next_turn = turn(&mut remote).await;
    assert!(next_turn.prompt.contains("tomorrow"));
    assert_eq!(
        call(
            &mut ws,
            "orchestrator.hold_set",
            json!({"parent_thread_id":id,"hold":true})
        )
        .await["result"]["hold"],
        true
    );
    let mut ws = server.connect().await;
    assert_eq!(listed(&mut ws, &id).await["hold"], true);
    let mut cancel =
        json!({"parent_thread_id":id,"dispatch_id":run["dispatch_id"],"run_id":"wrong"});
    assert_eq!(
        call(&mut ws, "orchestrator.task_cancel", cancel.clone()).await["error"]["code"],
        409
    );
    assert!(!next_turn.finish.is_closed());
    cancel["run_id"] = run["run_id"].clone();
    assert_eq!(
        call(&mut ws, "orchestrator.task_cancel", cancel).await["result"]["cancelled"],
        true
    );
    assert!(next_turn.finish.is_closed());
    let row = status(&mut ws, &id, "escalation", "cancelled").await;
    assert_eq!(row["last_answer"], "tomorrow");
    assert!(row["pending_gate"].is_null());
}

#[tokio::test]
async fn worker_delivery_only_prunes_confirmed_clean_patch() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let (peer, mut remote) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    mesh::pair(&mut ws, &peer).await;
    remote_mounts(&server, &peer);
    let repo = peer.dir.path().join("target");
    bot_bindings::init_git_repo(&repo);
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&root.tools);
    for (name, expected) in [
        ("error", "failed"),
        ("abort", "cancelled"),
        ("cancel", "cancelled"),
        ("dirty", "succeeded"),
        ("clean", "succeeded"),
    ] {
        let mut request = task(name);
        request["target_mount_id"] = json!("remote");
        request["delivery_mode"] = json!("patch");
        let run = tools.tool("worker_spawn", request).await;
        let child = turn(&mut remote).await;
        if name == "dirty" {
            std::fs::write(child.root.join("README.md"), "unsaved").unwrap();
        }
        if name == "cancel" {
            tools
                .tool("worker_cancel", json!({"run_id":run["run_id"]}))
                .await;
            assert!(child.finish.is_closed());
        } else {
            child.finish.send(()).unwrap();
        }
        let row = status(&mut ws, &id, name, expected).await;
        let reference = &row["delivery"];
        assert_eq!(reference["run_id"], run["run_id"]);
        if name == "clean" {
            assert_eq!(reference["verified"], true);
            timeout(Duration::from_secs(7), async {
                while status(&mut ws, &id, name, expected).await["delivery"]["retained"] != false {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .expect("clean checkout was not released");
            assert!(!child.root.exists());
        } else {
            assert_eq!(reference["retained"], true);
            assert!(child.root.exists());
            assert!(
                git2::Repository::open(&repo)
                    .unwrap()
                    .find_branch(
                        reference["branch"].as_str().unwrap(),
                        git2::BranchType::Local
                    )
                    .is_ok()
            );
            if name == "dirty" {
                assert_eq!(
                    std::fs::read_to_string(child.root.join("README.md")).unwrap(),
                    "unsaved"
                );
            }
        }
    }
}

async fn mounted_parent(host: &Server, ws: &mut Client) -> Value {
    let root = host.dir.path().join("parent");
    bot_bindings::init_git_repo(&root);
    host.hub
        .storage
        .upsert_mount(
            &serde_json::from_value(
                json!({"mount_id":"parent","project_id":"project","node_id":host.node,
        "role":"primary-dev","local_path":root,"strategy_kind":"git_worktree"}),
            )
            .unwrap(),
        )
        .unwrap();
    mesh::pair(ws, host).await;
    let mut create = host.create_params();
    create["mount_id"] = json!("parent");
    let id = call(ws, "thread.create", create).await["result"]["thread_id"].clone();
    assert!(id.is_string());
    id
}

#[tokio::test]
async fn worker_three_nodes_only_bound_controller_can_decide() {
    let (host, mut parent_turns) = node(m4::fixture(false)).await;
    let (executor, mut children) = node(m4::fixture(false)).await;
    let controller = mesh::node().await;
    let mut local = host.connect().await;
    mesh::pair(&mut local, &executor).await;
    remote_mounts(&host, &executor);
    let mut ws = controller.connect().await;
    let id = mounted_parent(&host, &mut ws).await;
    let started = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"coordinate"}),
    )
    .await;
    assert!(started["error"].is_null(), "{started}");
    let parent = turn(&mut parent_turns).await;
    let (_proxy, mut tools) = Mcp::connect(&parent.tools);
    let mut request = task("three");
    request["target_mount_id"] = json!("exclusive");
    let task = tools.tool("worker_spawn", request).await;
    let child = turn(&mut children).await;
    let live = ask_permission(&child);
    timeout(Duration::from_secs(5), async {
        loop {
            let event = next(&mut ws).await;
            if event["method"] == "event.orchestrator_updated" {
                assert_eq!(
                    event["params"],
                    json!({"origin_node_id":host.node,"parent_thread_id":id})
                );
                break;
            }
        }
    })
    .await
    .unwrap();
    let card = gate(&mut ws, &id, &Value::Null).await;
    let p = json!({"parent_thread_id":id,"target_node_id":host.node,"dispatch_id":task["dispatch_id"],"run_id":task["run_id"],
        "request_id":card["request_id"],"content_id":card["content_id"],"decision":"reject_once"});
    let mut other = executor.connect().await;
    assert_eq!(
        call(&mut other, "orchestrator.gate_resolve", p.clone()).await["error"]["code"],
        403
    );
    assert!(!live.is_finished());
    let response = call(&mut ws, "orchestrator.gate_resolve", p).await;
    assert_eq!(response["result"]["resolved"], true, "{response}");
    assert_eq!(
        live.await.unwrap(),
        AcpPermissionResolution::RejectOnce { reason: None }
    );
    let live = ask_permission(&child);
    let new = gate(&mut ws, &id, &card["content_id"]).await;
    let peers = hitchd_mesh::peer_store::PeerTrustStore::open(
        &HitchHomePaths::new(host.dir.path()),
        host.hub.storage.clone(),
    )
    .unwrap();
    peers.remove_peer(&NodeId(controller.node.clone())).unwrap();
    let denied=call(&mut ws,"orchestrator.gate_resolve",json!({"parent_thread_id":id,"target_node_id":host.node,
        "dispatch_id":task["dispatch_id"],"run_id":task["run_id"],"request_id":new["request_id"],"content_id":new["content_id"],"decision":"allow_once"})).await;
    assert_eq!(denied["error"]["code"], 403, "{denied}");
    assert!(!live.is_finished());
    child.finish.send(()).unwrap();
    assert_ne!(live.await.unwrap(), AcpPermissionResolution::AllowOnce);
}

#[tokio::test]
async fn worker_oversized_permission_keeps_live_handle_and_full_input_binding() {
    let (host, mut turns) = node(m4::fixture(false)).await;
    let (executor, mut workers) = node(m4::fixture(false)).await;
    let mut ws = host.connect().await;
    mesh::pair(&mut ws, &executor).await;
    remote_mounts(&host, &executor);
    let (id, root) = root(&host, &mut turns, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&root.tools);
    let mut request = task("long");
    request["target_mount_id"] = json!("exclusive");
    let run = tools.tool("worker_spawn", request).await;
    let child = turn(&mut workers).await;
    let mut previous = Value::Null;
    for suffix in ["one", "two"] {
        let tool = "动作".repeat(120);
        let input = json!({"data":format!("{}{suffix}","长".repeat(3000))});
        let mut live = permission_input(&child, tool.clone(), input.clone());
        let card = tokio::select! {
            card=gate(&mut ws,&id,&previous["content_id"])=>card,
            resolution=&mut live=>panic!("unexpected resolution before approval: {resolution:?}"),
        };
        for (field, limit) in [("action", 512), ("impact", 8192)] {
            let value = card[field].as_str().unwrap();
            assert!(value.len() <= limit && value.len() > limit - 4 && value.ends_with('…'));
            if previous.is_object() {
                assert_eq!(card[field], previous[field]);
            }
        }
        assert_ne!(card["content_id"], previous["content_id"]);
        // Different versions alone would also produce distinct IDs.
        use sha2::{Digest, Sha256};
        let mut unsigned: WorkerGate = serde_json::from_value(card.clone()).unwrap();
        unsigned.content_id.clear();
        let options = ["allow_once", "reject_once"].map(|k| (k, format!("option-{k}"), k));
        let wire = serde_json::to_vec(&(unsigned, 1, tool, input, options, "exclusive")).unwrap();
        assert_eq!(card["content_id"], hex::encode(Sha256::digest(wire)));
        let answer=call(&mut ws,"orchestrator.gate_resolve",json!({"parent_thread_id":id,"dispatch_id":run["dispatch_id"],
            "run_id":run["run_id"],"request_id":card["request_id"],"content_id":card["content_id"],"decision":"allow_once"})).await;
        assert_eq!(answer["result"]["resolved"], true, "{answer}");
        assert_eq!(live.await.unwrap(), AcpPermissionResolution::AllowOnce);
        previous = card;
    }
    child.finish.send(()).unwrap();
}

#[tokio::test]
async fn worker_ask_expansion_is_invalid_and_does_not_suspend() {
    let (server, mut turns) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut turns, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&root.tools);
    tools.tool("worker_spawn", task("ask")).await;
    let child = turn(&mut turns).await;
    let (_child_proxy, mut report) = Mcp::connect(&child.tools);
    for (key, limit) in [
        ("action", 512),
        ("impact", 8192),
        ("prompt", 8192),
        ("options", 512),
    ] {
        let text = format!("{} /x", "a".repeat(limit - 3));
        let mut ask = json!({"prompt":"choose"});
        ask[key] = if key == "options" {
            json!([text])
        } else {
            json!(text)
        };
        report.reject("worker_ask", ask, "invalid_request").await;
    }
    assert!(listed(&mut ws, &id).await["tasks"][0]["pending_gate"].is_null());
    report.tool("worker_ask", json!({"prompt":"retry"})).await;
    assert_eq!(gate(&mut ws, &id, &Value::Null).await["summary"], "retry");
}

fn artifact(source: &Server, origin: &str, thread: &Value) -> RunArtifact {
    hitchd_mesh::artifacts::ArtifactStore::open(source.dir.path(), &source.hub.storage)
        .unwrap()
        .store_artifact(
            NodeId(origin.into()),
            None,
            serde_json::from_value(thread.clone()).unwrap(),
            "note.txt",
            "text/plain",
            b"fixture",
            1,
        )
        .unwrap()
}

#[tokio::test]
async fn worker_artifact_list_is_controller_scoped() {
    let (host, executor, controller) = (mesh::node().await, mesh::node().await, mesh::node().await);
    remote_mounts(&host, &executor);
    let mut ws = controller.connect().await;
    let parent = mounted_parent(&host, &mut ws).await;
    let mut other = executor.connect().await;
    mesh::pair(&mut other, &host).await;
    let owned = artifact(&host, &executor.node, &parent);
    let local = call(
        &mut host.connect().await,
        "thread.create",
        host.create_params(),
    )
    .await["result"]["thread_id"]
        .clone();
    assert!(local.is_string());
    artifact(&host, &host.node, &local);
    let list = json!({"target_node_id":host.node,"thread_id":parent});
    assert_eq!(
        call(&mut ws, "mesh.list_artifacts", list.clone()).await["result"],
        json!([owned])
    );
    for (client, thread) in [(&mut other, parent.clone()), (&mut ws, local)] {
        let denied = call(
            client,
            "mesh.list_artifacts",
            json!({"target_node_id":host.node,"thread_id":thread}),
        )
        .await;
        assert_eq!(denied["error"]["code"], 403);
        assert_eq!(
            call(
                client,
                "mesh.list_artifacts",
                json!({"target_node_id":host.node,"thread_id":null})
            )
            .await["error"]["code"],
            403
        );
    }
    hitchd_mesh::peer_store::PeerTrustStore::open(
        &HitchHomePaths::new(host.dir.path()),
        host.hub.storage.clone(),
    )
    .unwrap()
    .remove_peer(&NodeId(controller.node.clone()))
    .unwrap();
    assert_eq!(
        call(&mut ws, "mesh.list_artifacts", list).await["error"]["code"],
        403
    );
}

#[tokio::test]
async fn worker_artifact_push_rejects_forged_peer_and_thread_before_storage() {
    let (host, other, controller) = (mesh::node().await, mesh::node().await, mesh::node().await);
    remote_mounts(&host, &other);
    let mut ws = controller.connect().await;
    let parent = mounted_parent(&host, &mut ws).await;
    let mut foreign = other.connect().await;
    mesh::pair(&mut foreign, &host).await;
    for (client, meta) in [
        (&mut ws, artifact(&controller, &other.node, &parent)),
        (&mut foreign, artifact(&other, &other.node, &parent)),
    ] {
        let denied = call(
            client,
            "mesh.push_artifact",
            json!({"target_node_id":host.node,"artifact":meta}),
        )
        .await;
        assert_eq!(denied["error"]["code"], 403);
    }
    let absent = json!(format!("{}-missing", parent.as_str().unwrap()));
    let forged = artifact(&controller, &controller.node, &absent);
    assert_eq!(
        call(
            &mut ws,
            "mesh.push_artifact",
            json!({"target_node_id":host.node,"artifact":forged})
        )
        .await["error"]["code"],
        403
    );
    let store =
        hitchd_mesh::artifacts::ArtifactStore::open(host.dir.path(), &host.hub.storage).unwrap();
    assert!(store.list_artifacts(None, None).unwrap().is_empty());
    let meta = artifact(&controller, &controller.node, &parent);
    assert_eq!(
        call(
            &mut ws,
            "mesh.push_artifact",
            json!({"target_node_id":host.node,"artifact":meta})
        )
        .await["result"],
        json!(meta)
    );
    hitchd_mesh::peer_store::PeerTrustStore::open(
        &HitchHomePaths::new(host.dir.path()),
        host.hub.storage.clone(),
    )
    .unwrap()
    .remove_peer(&NodeId(controller.node.clone()))
    .unwrap();
    let denied = artifact(&controller, &controller.node, &parent);
    assert_eq!(
        call(
            &mut ws,
            "mesh.push_artifact",
            json!({"target_node_id":host.node,"artifact":denied})
        )
        .await["error"]["code"],
        403
    );
    assert_eq!(store.list_artifacts(None, None).unwrap(), vec![meta]);
}

#[tokio::test]
async fn cli_worker_gate_and_cancel_match_live_dispatch() {
    use super::cli_workspace::cli;
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, parent) = root(&server, &mut rx, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&parent.tools);
    let run = tools.tool("worker_spawn", task("permission")).await;
    let child = turn(&mut rx).await;
    let live = ask_permission(&child);
    let card = gate(&mut ws, &id, &Value::Null).await;
    let id = id.as_str().unwrap();
    let response = cli(
        &server,
        &[
            "worker",
            "gate-resolve",
            "--thread",
            id,
            "--dispatch",
            run["dispatch_id"].as_str().unwrap(),
            "--run",
            run["run_id"].as_str().unwrap(),
            "--gate",
            card["request_id"].as_str().unwrap(),
            "--content",
            card["content_id"].as_str().unwrap(),
            "--decision",
            "reject_once",
        ],
    )
    .await;
    assert_eq!(response["resolved"], true);
    assert_eq!(
        live.await.unwrap(),
        AcpPermissionResolution::RejectOnce { reason: None }
    );
    let dispatch = run["dispatch_id"].as_str().unwrap();
    let shown = cli(
        &server,
        &[
            "worker",
            "show",
            "permission",
            "--thread",
            id,
            "--dispatch",
            dispatch,
        ],
    )
    .await;
    assert_eq!(shown["run_id"], run["run_id"]);
    assert_eq!(
        cli(
            &server,
            &[
                "worker",
                "cancel",
                "permission",
                "--thread",
                id,
                "--dispatch",
                dispatch
            ]
        )
        .await["cancelled"],
        true
    );
    assert!(child.finish.is_closed());
}

#[tokio::test]
async fn collaboration_skills_direct_disabled_and_hot_turn() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, start) = root(&server, &mut rx, &mut ws).await;
    assert!(start.prompt.contains("hitch-tickets"));
    assert!(start.prompt.contains("skill_read") && !start.prompt.contains("bot_ask"));
    assert!(start.prompt.ends_with("coordinate"));
    let (_p, mut m) = Mcp::connect(&start.tools);
    for name in [
        "hitch-bots",
        "hitch-orchestration",
        "hitch-rooms",
        "hitch-tickets",
        "hitch-cli",
    ] {
        let skill = m.tool("skill_read", json!({"name":name})).await;
        assert_eq!(
            skill["sha256"],
            hitchd_acp::skills::get(name).unwrap().sha256
        );
        assert!(
            skill["content"]
                .as_str()
                .unwrap()
                .contains(&format!("name: {name}"))
        );
    }
    m.reject(
        "skill_read",
        json!({"name":"../hitch-cli"}),
        "invalid_request",
    )
    .await;
    let hosts = m.tool("hosts_list", json!({})).await;
    assert_eq!(hosts["hosts"][0]["node_id"], server.node);
    for field in ["ssh", "relay", "token", "extra_env"] {
        assert!(!hosts.to_string().to_lowercase().contains(field));
    }
    for tool in [
        "bot_list",
        "bot_consult",
        "bot_ask",
        "bot_offer",
        "room_list",
        "room_messages",
        "room_post",
        "room_goal_get",
        "room_goal_set",
        "room_goal_clear",
    ] {
        m.reject(tool, json!({}), "Bot subsystem is disabled").await;
    }
    start.finish.send(()).unwrap();
    let id: ThreadId = serde_json::from_value(id).unwrap();
    bot_bindings::wait_for_turns(&mut ws, &id, 1).await;
    let history = json!(subscribe(&mut ws, &id, 0).await);
    assert!(
        history.to_string().contains("coordinate") && !history.to_string().contains("skill_read"),
        "{history}"
    );
    call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"again"}),
    )
    .await;
    let next = turn(&mut rx).await;
    assert_eq!(next.prompt, "again");
    next.finish.send(()).unwrap();
}

#[tokio::test]
async fn collaboration_skills_direct_owner_actions() {
    let dir = m4::fixture(false);
    let mut state = GatewayState::open(HitchHomePaths::new(dir.path()))
        .unwrap()
        .with_bots_enabled_for_test();
    let (tx, mut rx) = mpsc::unbounded_channel();
    state.spawner = Arc::new(Capture(tx));
    let server = Server::bind(dir, state).await;
    let mut ws = server.connect().await;
    let (_, start) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut m) = Mcp::connect(&start.tools);
    assert!(start.prompt.contains("bot_ask"));
    m.tool(
        "bot_offer",
        json!({"name":"Future","offer":false,"adapter":{"slot":"codex"}}),
    )
    .await;
    assert_eq!(server.hub.storage.pending_proposals().unwrap().len(), 1);
    let made = call(
        &mut ws,
        "bot.create",
        json!({"name":"Helper","adapter":{"slot":"codex"}}),
    )
    .await;
    assert!(made["error"].is_null(), "{made}");
    let bots = m.tool("bot_list", json!({})).await;
    assert!(
        bots.to_string().contains("Helper") && !bots.to_string().contains("Future"),
        "{bots}"
    );
    let consult = m.tool(
        "bot_consult",
        json!({"bot":"helper","text":"check sk-secret12345678"}),
    );
    let (result, ()) = tokio::join!(consult, async {
        let read = turn(&mut rx).await;
        assert!(read.tools.is_null() && !read.prompt.contains("skill_read"));
        assert!(read.prompt.ends_with("check [REDACTED]"));
        read.finish.send(()).unwrap();
    });
    assert_eq!(result["final_text"], "fallback");
    let ask = m
        .tool("bot_ask", json!({"bot":"helper","text":"work"}))
        .await;
    assert_eq!(ask["accepted"], true);
    turn(&mut rx).await.finish.send(()).unwrap();
    let group =
        call(&mut ws, "group.create", json!({"name":"Team"})).await["result"]["group_id"].clone();
    assert!(
        m.tool("room_list", json!({}))
            .await
            .to_string()
            .contains("Team")
    );
    let post = json!({"group_id":group,"body_md":"status sk-secret12345678","request_id":uuid::Uuid::new_v4().to_string()});
    let receipt = m.tool("room_post", post.clone()).await;
    assert_eq!(m.tool("room_post", post).await, receipt);
    let page = m
        .tool("room_messages", json!({"group_id":group,"limit":1}))
        .await;
    assert!(page.to_string().contains("[REDACTED]"), "{page}");
    assert_eq!(
        m.tool("room_goal_get", json!({"group_id":group})).await["revision"],
        0
    );
    assert_eq!(m.tool("room_goal_set",json!({"group_id":group,"goal_md":"ship","expected_revision":0,"request_id":uuid::Uuid::new_v4().to_string()})).await["revision"],1);
    assert_eq!(m.tool("room_goal_clear",json!({"group_id":group,"expected_revision":1,"request_id":uuid::Uuid::new_v4().to_string()})).await["revision"],2);
    let peer = handoff::node_with_tui().await;
    mesh::pair(&mut ws, &peer).await;
    let mut remote = peer.connect().await;
    let reviewer = group_chat::rpc(
        &mut remote,
        "bot.create",
        json!({"name":"Reviewer","adapter":{"slot":"codex"}}),
    )
    .await;
    let hosts = m.tool("hosts_list", json!({})).await;
    let paired = hosts["hosts"][1].as_object().unwrap();
    assert_eq!(paired["node_id"], peer.node);
    assert!(paired.keys().all(|k| matches!(
        k.as_str(),
        "node_id" | "alias" | "enabled_agents" | "online" | "mounts"
    )));
    let question = json!({"bot":reviewer["bot_id"],"text":"review"});
    assert_eq!(
        m.tool("bot_consult", question.clone()).await["final_text"],
        "done"
    );
    let receipt = m.tool("bot_ask", question).await;
    assert_eq!(receipt["host_node_id"], peer.node);
    assert_eq!(receipt["accepted"], true);
    start.finish.send(()).unwrap();
}

#[tokio::test]
async fn collaboration_skills_system_pi_uses_private_files_without_broker() {
    let dir = m4::fixture(false);
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.system_pi.enabled = true;
    config.save_atomic(&home).unwrap();
    let (server, mut rx) = node(dir).await;
    let mut ws = server.connect().await;
    let mut params = server.create_params();
    params["adapter"] = json!({"slot":"system_pi"});
    let created = call(&mut ws, "thread.create", params).await;
    let id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();
    for (i, text) in ["/compact", "first", "warm"].into_iter().enumerate() {
        let response = call(
            &mut ws,
            "thread.prompt",
            json!({"thread_id":id,"text":text}),
        )
        .await;
        assert!(response["error"].is_null(), "{response}");
        let t = turn(&mut rx).await;
        assert!(t.tools.is_null());
        assert!(!t.prompt.contains("skill_read"));
        if i == 1 {
            assert!(t.prompt.contains("SystemPi:") && t.prompt.ends_with("first"));
            let root = server.dir.path().join("runtimes/session-skills");
            let folder = std::fs::read_dir(root)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            assert!(folder.join("hitch-cli/SKILL.md").is_file());
            assert!(
                t.prompt
                    .contains(folder.canonicalize().unwrap().to_str().unwrap())
            );
        } else {
            assert_eq!(t.prompt, text);
        }
        t.finish.send(()).unwrap();
        bot_bindings::wait_for_turns(&mut ws, &id, i + 1).await;
    }
    server.state.reap_idle_sessions_at(
        Instant::now() + Duration::from_secs(600),
        Default::default(),
    );
    assert_eq!(
        std::fs::read_dir(server.dir.path().join("runtimes/session-skills"))
            .unwrap()
            .count(),
        0
    );
}

#[tokio::test]
async fn ticket_cancel_requires_dispatch_exit() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_p, mut tools) = Mcp::connect(&root.tools);
    let mut request = task("cancel");
    request["model"] = json!("gated-shutdown");
    let task = tools.tool("worker_spawn", request).await;
    let mut child = turn(&mut rx).await;
    let t = tickets::claimed(&mut ws, json!({})).await;
    let t = group_chat::rpc(
        &mut ws,
        "ticket.start",
        tickets::write(
            &t,
            json!({"linked_parent_thread_id":id,"linked_run_id":task["run_id"]}),
        ),
    )
    .await;
    assert_eq!(t["status"], "in_progress");
    let req = tickets::write(&t, json!({}));
    let mut second = server.connect().await;
    let cancel = group_chat::rpc(&mut ws, "ticket.cancel", req.clone());
    tokio::pin!(cancel);
    tokio::select! {
        _ = child.finish.closed() => {},
        _ = &mut cancel => panic!("cancel returned before shutdown"),
    }
    let key = json!({"ticket_id":t["ticket_id"]});
    assert_eq!(
        group_chat::rpc(&mut second, "ticket.get", key).await["ticket"]["status"],
        "in_progress"
    );
    child.shutdown_gate.unwrap().notify_one();
    let result = cancel.await;
    assert_eq!(result["status"], "cancelled");
    assert_eq!(
        group_chat::rpc(&mut second, "ticket.cancel", req).await,
        result
    );
    status(&mut second, &id, "cancel", "cancelled").await;
}

#[tokio::test]
async fn ticket_cancel_after_confirmed_worker_failure() {
    let (server, mut rx) = node(m4::fixture(false)).await;
    let mut ws = server.connect().await;
    let (id, root) = root(&server, &mut rx, &mut ws).await;
    let (_proxy, mut tools) = Mcp::connect(&root.tools);
    let job = tools.tool("worker_spawn", task("error")).await;
    let child = turn(&mut rx).await;
    let t = tickets::claimed(&mut ws, json!({})).await;
    let running = group_chat::rpc(
        &mut ws,
        "ticket.start",
        tickets::write(
            &t,
            json!({"linked_parent_thread_id":id,"linked_run_id":job["run_id"]}),
        ),
    )
    .await;
    assert_eq!(running["status"], "in_progress");
    child.finish.send(()).unwrap();
    status(&mut ws, &id, "error", "failed").await;
    let detail = group_chat::rpc(&mut ws, "ticket.get", json!({"ticket_id":t["ticket_id"]})).await;
    assert_eq!(detail["ticket"]["block_kind"], "failure");
    let cancelled = group_chat::rpc(
        &mut ws,
        "ticket.cancel",
        tickets::write(&detail["ticket"], json!({})),
    )
    .await;
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["linked_run_id"], job["run_id"]);
}

#[path = "ticket_agents.rs"]
mod ticket_agents;
