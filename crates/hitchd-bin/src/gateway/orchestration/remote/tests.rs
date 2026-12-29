use super::*;
use crate::gateway::rpc;
use hitchd_acp::config::HitchHomePaths;
use hitchd_acp::{AcpEndpoint, AcpError, AcpSessionConfig, config::NodeLocalConfig};
use hitchd_mesh::{access_link::create_access_link, relay::MeshRouter};
use hitchd_orchestrator::{CallerScope, WorkerSpawnRequest};
use tokio::net::TcpListener;
use tokio::sync::{Notify, broadcast, mpsc};

#[derive(Clone, Default)]
struct Gate(Arc<Notify>);

#[async_trait]
impl runtime::EndpointSpawner for Gate {
    async fn spawn(
        &self,
        _: &NodeAgentRegistry,
        config: AcpSessionConfig,
        _: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        std::fs::write(config.workspace_root.join(".env"), "TOKEN=target-only-密钥").unwrap();
        Ok(Box::new(self.clone()))
    }
}

#[async_trait]
impl AcpEndpoint for Gate {
    fn adapter(&self) -> &AdapterKind {
        &AdapterKind::Codex
    }
    fn session_id(&self) -> &str {
        "gate"
    }
    async fn prompt(
        &mut self,
        prompt: &str,
        tx: Option<mpsc::UnboundedSender<AcpTurnEvent>>,
    ) -> Result<AcpTurnResult, AcpError> {
        let tx = tx.unwrap();
        if prompt.ends_with("fail before streaming") {
            return Err(AcpError::Rpc {
                code: -32001,
                message: "failed with target-only-密钥".into(),
            });
        }
        if prompt.ends_with("burst") {
            tx.send(AcpTurnEvent::AssistantDelta {
                text: "恢复!".repeat(50_000),
            })
            .unwrap();
            return Ok(AcpTurnResult {
                stop_reason: AcpStopReason::EndTurn,
                final_text: String::new(),
            });
        }
        for text in ["first!target-", "only-密钥", " done!"] {
            tx.send(AcpTurnEvent::AssistantDelta { text: text.into() })
                .unwrap();
            if text == "first!target-" {
                tx.send(AcpTurnEvent::ApiUsage {
                    provisional: false,
                    provider_name: "test".into(),
                    input_tokens: 11,
                    output_tokens: 2,
                    est_cost_usd: 0.0,
                })
                .unwrap();
            }
        }
        self.0.notified().await;
        Ok(AcpTurnResult {
            stop_reason: AcpStopReason::EndTurn,
            final_text: "first!target-only-密钥 done! tail".into(),
        })
    }
    async fn steer(&mut self, _: &str) -> Result<(), AcpError> {
        unreachable!()
    }
    async fn set_model(&mut self, _: &str, _: Option<&str>) -> Result<(), AcpError> {
        unreachable!()
    }
    async fn cancel(&mut self) -> Result<(), AcpError> {
        Ok(())
    }
    async fn shutdown(self: Box<Self>) -> Result<(), AcpError> {
        Ok(())
    }
}

async fn stream_pair(
    gate: Option<Gate>,
) -> (
    tempfile::TempDir,
    Arc<GatewayState>,
    Arc<GatewayState>,
    ThreadId,
) {
    let root = tempfile::tempdir().unwrap();
    let open = |name: &str| {
        let home = HitchHomePaths::new(root.path().join(name));
        let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
        config.agents.codex.enabled = true;
        config.save_atomic(&home).unwrap();
        GatewayState::open(home).unwrap()
    };
    let local = Arc::new(open("caller"));
    local.mesh.bind(&local).unwrap();
    let mut peer = open("target");
    peer.spawner = Arc::new(gate.clone().unwrap_or_default());
    let peer = Arc::new(peer);
    if gate.is_some() {
        peer.mesh.bind(&peer).unwrap();
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let (link, _) = create_access_link(&peer.mesh.identity, "peer", &addr, &[]).unwrap();
    let (node, accepted) = tokio::join!(local.mesh.router.pair(&link), async {
        peer.mesh
            .router
            .accept_ws(listener.accept().await.unwrap().0)
            .await
    });
    accepted.unwrap();
    let params = serde_json::from_value(
        json!({"target_node_id":node.unwrap(), "adapter":{"slot":"codex"},
        "thread_kind":"direct","permission_mode":"ask","project_id":"project"}),
    )
    .unwrap();
    let id = local.create(params, None, None).unwrap().thread_id;
    (root, local, peer, id)
}

async fn next_event(
    frames: &mut broadcast::Receiver<(Route, MeshFrame)>,
    field: &str,
) -> (Route, Value) {
    loop {
        let (route, frame) = timeout(Duration::from_secs(4), frames.recv())
            .await
            .unwrap_or_else(|_| panic!("missing worker {field}"))
            .unwrap();
        if let MeshFrame::Event(msg) = frame {
            if msg.get(field).is_some() {
                return (route, msg);
            }
        }
    }
}

#[test]
fn remote_stream_busy_preserves_turn_and_retries_outcome() {
    // Freeze just the transport while the target runs on a separate executor.
    let network = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let (_dir, local, peer, id) = network.block_on(stream_pair(None));
    let mut request = peer.mesh.router.subscribe();
    let mut wire = local.mesh.router.subscribe();
    let mut live = local.hub.subscribe(&id);
    let (route, worker) = network.block_on(async {
        local
            .prompt(id, Prompt::Text("burst".into()))
            .await
            .unwrap();
        next_event(&mut request, "worker").await
    });
    // Leave exactly one bulk slot for ready. Both the first delta and outcome hit Busy.
    let fill = || {
        peer.mesh
            .router
            .reply_stream(&route, MeshFrame::Event(json!({})))
    };
    for _ in 0..15 {
        fill().unwrap();
    }
    let target = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    target.block_on(async {
        peer.receive_worker(route.clone(), worker);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(matches!(
            fill(),
            Err(hitchd_mesh::identity::MeshError::Busy)
        ));
    });
    network.block_on(async {
        let (_, msg) = next_event(&mut wire, "outcome").await;
        assert_eq!(msg["outcome"]["status"], "completed");
        assert_eq!(msg["outcome"]["stream_seq"], 0);
        assert_burst(&mut live).await;
    });
}

#[tokio::test]
async fn terminal_wake_observes_settled_thread_and_free_workspace() {
    use std::task::{Context, Wake, Waker};

    // Inspect the exact broadcast wake, before the sender can run its next instruction.
    struct Subscriber {
        state: Arc<GatewayState>,
        id: ThreadId,
        observed: mpsc::UnboundedSender<(ThreadStatus, RpcResult<()>)>,
    }
    impl Wake for Subscriber {
        fn wake(self: Arc<Self>) {
            let thread = self.state.thread(&self.id).unwrap();
            let claim = self.state.try_lock_session_and_workspace(&thread, false);
            self.observed
                .send((thread.status, claim.map(drop)))
                .unwrap();
        }
    }

    let (_dir, local, peer, id) = stream_pair(None).await;
    let mut requests = peer.mesh.router.subscribe();
    let (observed, mut checks) = mpsc::unbounded_channel();
    let waker = Waker::from(Arc::new(Subscriber {
        state: local.clone(),
        id: id.clone(),
        observed,
    }));
    for (reason, status, kind) in [
        (
            "end_turn",
            ThreadStatus::Completed,
            ThreadEventKind::TurnCompleted,
        ),
        (
            "cancelled",
            ThreadStatus::Cancelled,
            ThreadEventKind::TurnCancelled,
        ),
        ("error", ThreadStatus::Failed, ThreadEventKind::TurnFailed),
    ] {
        local
            .prompt(id.clone(), Prompt::Text("go".into()))
            .await
            .unwrap();
        let (route, request) = next_event(&mut requests, "worker").await;
        let mut live = local.hub.subscribe(&id);
        let mut next = std::pin::pin!(live.recv());
        assert!(
            next.as_mut()
                .poll(&mut Context::from_waker(&waker))
                .is_pending()
        );
        let response = json!({"transfer":request["transfer"],"outcome":{
            "quota":peer.quota_summary().unwrap(),"result":{"stop_reason":reason,"message":"fixture"}
        }});
        peer.mesh
            .router
            .reply_stream(&route, MeshFrame::Event(response))
            .unwrap();
        let (actual, claim) = timeout(Duration::from_secs(3), checks.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(next.await.unwrap().event_kind, kind);
        assert_eq!(actual, status, "{claim:?}");
        claim.unwrap();
    }
}

#[tokio::test]
async fn remote_stream_outcome_survives_flood_during_commit() {
    let (_dir, local, peer, id) = stream_pair(None).await;
    let mut requests = peer.mesh.router.subscribe();
    let mut wire = local.mesh.router.subscribe();
    let mut live = local.hub.subscribe(&id);
    local.prompt(id, Prompt::Text("go".into())).await.unwrap();
    let (route, request) = next_event(&mut requests, "worker").await;
    let token = &request["transfer"];
    let pause = local.hub.pause_appends();
    let send = |mut msg: Value| {
        msg["transfer"] = token.clone();
        peer.mesh
            .router
            .reply_stream(&route, MeshFrame::Event(msg))
            .unwrap();
    };
    send(json!({"ready":{"stream":true}}));
    for seq in 1..=80 {
        send(
            json!({"delta":{"attempt_id":token,"stream_seq":seq,"kind":"assistant_delta","text":"ok!"}}),
        );
        let (_, msg) = next_event(&mut wire, "delta").await;
        assert_eq!(msg["delta"]["stream_seq"], seq);
    }
    let expected = "ok!".repeat(80) + " tail!";
    send(
        json!({"outcome":{"attempt_id":token,"stream_seq":80,"quota":peer.quota_summary().unwrap(),
        "result":{"stop_reason":"end_turn","final_text":expected}}}),
    );
    next_event(&mut wire, "outcome").await;
    for _ in 0..128 {
        local
            .mesh
            .router
            .route_binary_stream(
                local.mesh.router.node_id(),
                MeshFrame::Event(json!({"transfer":"other"})),
            )
            .unwrap();
        tokio::task::yield_now().await;
    }
    drop(pause);
    let mut chunks = Vec::new();
    loop {
        let event = timeout(Duration::from_secs(3), live.recv())
            .await
            .expect("outcome evicted during commit")
            .unwrap();
        match event.event_kind {
            ThreadEventKind::AssistantDelta => {
                chunks.push(event.payload["text"].as_str().unwrap().to_owned())
            }
            ThreadEventKind::TurnCompleted => {
                assert_eq!(chunks[0], "ok!");
                assert_eq!(chunks.concat(), expected);
                assert_eq!(event.payload["final_text"], expected);
                break;
            }
            ThreadEventKind::TurnStarted | ThreadEventKind::UserMessage => (),
            _ => panic!("{event:?}"),
        }
    }
}

#[tokio::test]
async fn remote_stream_lag_fails_promptly() {
    let (_dir, local, peer, _id) = stream_pair(None).await;
    let router = &local.mesh.router;
    let mut incoming = Transfer::new(router, peer.mesh.router.node_id(), "lost");
    for _ in 0..65 {
        router
            .route_binary_stream(router.node_id(), MeshFrame::Event(json!({})))
            .unwrap();
    }
    let err = timeout(
        Duration::from_secs(1),
        incoming.next_any(&["outcome", "delta"]),
    )
    .await
    .expect("lag must fail before the worker deadline")
    .unwrap_err();
    assert_eq!(err.code, 502);
}

#[tokio::test]
async fn remote_stream_disconnect_ends_gated_turn() {
    let (_dir, local, peer, id) = stream_pair(Some(Gate::default())).await;
    let mut live = local.hub.subscribe(&id);
    local.prompt(id, Prompt::Text("go".into())).await.unwrap();
    loop {
        let event = timeout(Duration::from_secs(3), live.recv())
            .await
            .unwrap()
            .unwrap();
        match event.event_kind {
            ThreadEventKind::AssistantDelta if event.payload["text"] == "first!" => local
                .mesh
                .peers
                .remove_peer(peer.mesh.router.node_id())
                .unwrap(),
            ThreadEventKind::TurnFailed => break,
            ThreadEventKind::TurnCompleted => panic!("disconnected turn completed"),
            _ => {}
        }
    }
}

#[tokio::test]
async fn remote_stream_burst_recovers_after_slow_storage() {
    let (_dir, local, _peer, id) = stream_pair(Some(Gate::default())).await;
    let mut live = local.hub.subscribe(&id);
    local
        .prompt(id, Prompt::Text("burst".into()))
        .await
        .unwrap();
    assert_burst(&mut live).await;
}

async fn assert_burst(live: &mut broadcast::Receiver<ThreadEvent>) {
    let mut body = String::new();
    loop {
        let e = timeout(Duration::from_secs(10), live.recv())
            .await
            .unwrap()
            .unwrap();
        match e.event_kind {
            ThreadEventKind::AssistantDelta => body.push_str(e.payload["text"].as_str().unwrap()),
            ThreadEventKind::TurnCompleted => {
                assert_eq!(body.len(), 350_000);
                assert_eq!(body, "恢复!".repeat(50_000));
                assert_eq!(body, e.payload["final_text"]);
                break;
            }
            ThreadEventKind::TurnStarted | ThreadEventKind::UserMessage => (),
            _ => panic!("{e:?}"),
        }
    }
}

#[tokio::test]
async fn remote_stream_first_delta_before_outcome() {
    let gate = Gate::default();
    let (_dir, local, _peer, id) = stream_pair(Some(gate.clone())).await;
    let mut live = local.hub.subscribe(&id);
    local.prompt(id, Prompt::Text("go".into())).await.unwrap();
    let mut next = async || {
        timeout(Duration::from_secs(3), live.recv())
            .await
            .expect("remote prompt is still gated")
            .unwrap()
    };
    assert_eq!(next().await.event_kind, ThreadEventKind::TurnStarted);
    assert_eq!(next().await.event_kind, ThreadEventKind::UserMessage);
    let first = next().await;
    assert_eq!(first.event_kind, ThreadEventKind::AssistantDelta);
    assert_eq!(first.payload["text"], "first!");
    let second = next().await;
    assert_eq!(second.payload["text"], "[REDACTED] done!");
    gate.0.notify_one();
    assert_eq!(next().await.payload["text"], " tail");
    let end = next().await;
    assert_eq!(end.event_kind, ThreadEventKind::TurnCompleted);
    assert_eq!(end.payload["final_text"], "first![REDACTED] done! tail");
}

#[tokio::test]
async fn dogfood_remote_failure_masks_new_env_on_wire() {
    let (_dir, local, _peer, id) = stream_pair(Some(Gate::default())).await;
    let mut wire = local.mesh.router.subscribe();
    local
        .prompt(id, Prompt::Text("fail before streaming".into()))
        .await
        .unwrap();
    let (_, frame) = next_event(&mut wire, "outcome").await;
    let outcome = &frame["outcome"];
    assert_eq!(outcome["status"], "failed");
    assert!(!outcome.to_string().contains("target-only-密钥"));
    assert!(
        outcome["result"]["message"]
            .as_str()
            .unwrap()
            .contains("failed with [REDACTED]")
    );
}

#[tokio::test]
async fn remote_stream_redacted_wire() {
    let gate = Gate::default();
    gate.0.notify_one();
    let (_dir, local, _peer, id) = stream_pair(Some(gate)).await;
    let mut wire = local.mesh.router.subscribe();
    local.prompt(id, Prompt::Text("go".into())).await.unwrap();
    let mut body = String::new();
    let mut seq = 0;
    loop {
        let (_, frame) = timeout(Duration::from_secs(3), wire.recv())
            .await
            .unwrap()
            .unwrap();
        let MeshFrame::Event(msg) = frame else {
            continue;
        };
        assert!(!msg.to_string().contains("target-only-密钥"));
        if let Some(delta) = msg.get("delta") {
            seq += 1;
            assert_eq!(delta["stream_seq"], seq);
            assert_eq!(delta["attempt_id"], msg["transfer"]);
            assert_eq!(delta["kind"], "assistant_delta");
            body.push_str(delta["text"].as_str().unwrap());
        }
        if let Some(outcome) = msg.get("outcome") {
            assert_eq!(body, "first![REDACTED] done!");
            assert_eq!(outcome["stream_seq"], seq);
            assert_eq!(outcome["status"], "completed");
            assert_eq!(outcome["usage"]["spent_micros"], 0);
            assert_eq!(outcome["usage"]["input_tokens"], 11);
            assert_eq!(outcome["usage"]["output_tokens"], 2);
            assert_eq!(
                outcome["result"]["final_text"],
                "first![REDACTED] done! tail"
            );
            break;
        }
    }
}

#[tokio::test]
async fn remote_stream_legacy_duplicate_gap_and_stale_attempt() {
    let (_dir, local, peer, id) = stream_pair(None).await;
    let mut frames = peer.mesh.router.subscribe();
    let mut live = local.hub.subscribe(&id);
    let mut previous = Value::Null;
    for legacy in [true, false] {
        local
            .prompt(id.clone(), Prompt::Text("go".into()))
            .await
            .unwrap();
        let (route, request) = next_event(&mut frames, "worker").await;
        let token = &request["transfer"];
        let send = |mut msg: Value| {
            msg["transfer"] = token.clone();
            peer.mesh
                .router
                .reply_stream(&route, MeshFrame::Event(msg))
                .unwrap();
        };
        send(json!({"ready":true}));
        if !legacy {
            assert_ne!(token, &previous);
            for (attempt, seq, text) in [
                (&previous, 1, "stale"),
                (token, 2, "early"),
                (token, 1, "ok!"),
                (token, 1, "dup"),
                (token, 3, "gap"),
            ] {
                send(
                    json!({"delta":{"attempt_id":attempt,"stream_seq":seq,"kind":"assistant_delta","text":text}}),
                );
            }
        }
        let mut outcome = json!({"quota":peer.quota_summary().unwrap(),"result":{"stop_reason":"end_turn","final_text":"ok! done!"}});
        if !legacy {
            outcome["attempt_id"] = token.clone();
            outcome["stream_seq"] = json!(3);
        }
        send(json!({"outcome":outcome}));
        previous = token.clone();
        let mut chunks = vec![];
        loop {
            let e = timeout(Duration::from_secs(3), live.recv())
                .await
                .unwrap()
                .unwrap();
            match e.event_kind {
                ThreadEventKind::AssistantDelta => {
                    chunks.push(e.payload["text"].as_str().unwrap().to_owned())
                }
                ThreadEventKind::TurnCompleted => break,
                ThreadEventKind::TurnStarted | ThreadEventKind::UserMessage => (),
                _ => panic!("{e:?}"),
            }
        }
        if legacy {
            assert_eq!(chunks, ["ok! done!"]);
        } else {
            assert_eq!(chunks, ["ok!", " done!"]);
        }
    }
}

async fn remote_429(changes: Value, limit: Option<f64>) -> WorkerTaskReport {
    let root = tempfile::tempdir().unwrap();
    let local =
        Arc::new(GatewayState::open(HitchHomePaths::new(root.path().join("local"))).unwrap());
    let peer = GatewayState::open(HitchHomePaths::new(root.path().join("peer"))).unwrap();
    let mut settings = peer.settings(None).unwrap();
    let mut probes = vec![];
    for slot in &mut settings.agent_configs {
        slot.enabled = matches!(slot.adapter, AdapterKind::Claude | AdapterKind::Codex);
        if slot.enabled {
            probes.push(
                json!({"adapter":slot.adapter,"enabled":true,"binary_found":true,
                "auth_state":"ready","quota_state":{"state":"healthy"}}),
            );
        }
    }
    let router = MeshRouter::new(
        peer.mesh.identity.clone(),
        peer.mesh.peers.clone(),
        move |_, req| {
            let result = match req.call {
                RpcCall::NodeSettingsGet(_) => json!(settings),
                RpcCall::NodeAgentsProbe(_) => json!(probes),
                _ => panic!("unexpected remote request"),
            };
            async move { rpc::response(req.id, Ok(result)) }
        },
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let (link, _) = create_access_link(&peer.mesh.identity, "peer", &addr, &[]).unwrap();
    let (node, accepted) = tokio::join!(local.mesh.router.pair(&link), async {
        router.accept_ws(listener.accept().await.unwrap().0).await
    });
    accepted.unwrap();
    let node = node.unwrap();
    let scope = CallerScope {
        visible_nodes: Some(vec![node.clone()]),
        ..Default::default()
    };
    let profile: WorkerProfile = serde_json::from_value(json!({
        "profile_id":"review","name":"Review","description":"fixture",
        "primary_adapter":{"slot":"claude"},"fallback_chain":[{"adapter":{"slot":"codex"}}],
        "max_turn_budget_usd":limit,"updated_at_ms":42
    }))
    .unwrap();
    let store = &local.hub.storage;
    store.upsert_worker_profile(&profile).unwrap();
    let service = local.orchestrator();
    let mut frames = router.subscribe();
    let run = service
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                profile_id: Some(profile.profile_id),
                prompt: "review".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let ids = [run.run_id];
    let wait = service.worker_wait(&scope, &ids, 5000);
    tokio::pin!(wait);
    let mut attempts = vec![];
    let report = loop {
        let (route, frame) = tokio::select! {
            result = &mut wait => break result.unwrap().pop().expect("worker timeout"),
            frame = frames.recv() => frame.unwrap(),
        };
        let MeshFrame::Event(event) = frame else {
            continue;
        };
        let Some(worker) = event.get("worker") else {
            continue;
        };
        let launch: Launch = serde_json::from_value(worker.clone()).unwrap();
        assert!(!launch.stream);
        assert_eq!(launch.max_turn_budget_usd, limit);
        attempts.push(launch.adapter.clone());
        let (result, report) = match launch.adapter {
            AdapterKind::Claude => (
                json!({"stop_reason":"quota_exhausted","reason":"429"}),
                changes.clone(),
            ),
            AdapterKind::Codex => (
                json!({"stop_reason":"end_turn","final_text":"done"}),
                json!({"files":[],"spent_micros":0}),
            ),
            _ => panic!("unexpected adapter"),
        };
        let token = &event["transfer"];
        let outcome =
            json!({"result":result,"changes":report,"quota":peer.quota_summary().unwrap()});
        for reply in [
            json!({"transfer":token,"ready":true}),
            json!({"transfer":token,"outcome":outcome}),
        ] {
            router
                .reply_stream(&route, MeshFrame::Event(reply))
                .unwrap();
        }
    };
    let cooldowns = store
        .list_active_quota_cooldowns(&node, run.created_at_ms)
        .unwrap();
    assert_eq!(cooldowns[0].adapter, AdapterKind::Claude);
    if report.fallback_used {
        assert_eq!(attempts, [AdapterKind::Claude, AdapterKind::Codex]);
    } else {
        assert_eq!(attempts, [AdapterKind::Claude]);
    }
    report
}

#[tokio::test]
async fn remote_429_without_settlement_stops_only_budgeted_runs() {
    let legacy = json!({"files":[]});
    let report = remote_429(legacy.clone(), Some(0.05)).await;
    assert_eq!(report.status, WorkerRunStatus::Failed, "{report:?}");
    assert!(!report.fallback_used);
    let error = report.error_summary.unwrap();
    assert!(
        error.contains("remote worker omitted spent_micros")
            && error.contains("Cannot verify remaining turn budget")
            && error.contains("refusing fallback"),
        "{error}"
    );

    let unbounded = remote_429(legacy, None).await;
    assert_eq!(
        unbounded.status,
        WorkerRunStatus::Completed,
        "{unbounded:?}"
    );
    assert!(unbounded.fallback_used);
}

#[tokio::test]
async fn remote_429_explicit_zero_preserves_full_fallback_budget() {
    let zero: AttemptReport = serde_json::from_value(json!({"files":[],"spent_micros":0})).unwrap();
    let legacy: AttemptReport = serde_json::from_value(json!({"files":[]})).unwrap();
    let changes = json!(zero);
    assert_eq!(changes["spent_micros"], 0);
    assert!(json!(legacy)["spent_micros"].is_null());
    let report = remote_429(changes, Some(0.05)).await;
    assert_eq!(report.status, WorkerRunStatus::Completed, "{report:?}");
    assert!(report.fallback_used);
    assert_eq!(report.executed_adapter, AdapterKind::Codex);
    assert_eq!(report.summary, "done");
}
