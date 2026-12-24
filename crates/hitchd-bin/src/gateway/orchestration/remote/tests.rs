use super::*;
use crate::gateway::rpc;
use hitchd_acp::config::HitchHomePaths;
use hitchd_mesh::{access_link::create_access_link, relay::MeshRouter};
use hitchd_orchestrator::{CallerScope, WorkerSpawnRequest};
use tokio::net::TcpListener;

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
