use hitchd_protocol::*;
use serde_json::{from_value, json, to_value};

#[test]
fn m6_self_upgrade_params_and_result_round_trip_with_safe_integers() {
    let max_u64 = MAX_SAFE_INTEGER;

    // Minimal local request (omits target_node_id and all optional fields)
    let local_wire = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "node.self_upgrade",
        "params": { "source": "/tmp/hitchd-next" }
    });
    let local_req: JsonRpcRequest = from_value(local_wire.clone()).unwrap();
    assert_eq!(to_value(&local_req).unwrap(), local_wire);
    let RpcCall::NodeSelfUpgrade(local_params) = local_req.call else {
        panic!("expected NodeSelfUpgrade");
    };
    assert_eq!(local_params.target_node_id, None);
    assert_eq!(local_params.source, "/tmp/hitchd-next");
    assert_eq!(local_params.observation_window_ms, None);

    // Legacy remote request (only target_node_id + source) remains compatible
    let legacy_wire = json!({
        "target_node_id": "remote-1",
        "source": "https://releases.example.com/hitchd-v2.tar.gz"
    });
    let legacy_params: NodeSelfUpgradeParams = from_value(legacy_wire.clone()).unwrap();
    assert_eq!(to_value(&legacy_params).unwrap(), legacy_wire);
    assert_eq!(legacy_params.target_node_id, Some(NodeId("remote-1".into())));

    // Full request with safe integer upper bound on observation_window_ms
    let mut full_params = NodeSelfUpgradeParams {
        target_node_id: Some(NodeId("node-a".into())),
        source: "cache://hitchd-0.6.0".into(),
        expected_sha256: Some("a".repeat(64)),
        expected_version: Some("0.6.0".into()),
        observation_window_ms: Some(max_u64),
    };
    let mut full_wire = to_value(&full_params).unwrap();
    assert_eq!(
        from_value::<NodeSelfUpgradeParams>(full_wire.clone()).unwrap(),
        full_params
    );

    // Unsafe observation_window_ms rejected on both send and receive
    for overflow in [max_u64 + 1, u64::MAX] {
        full_params.observation_window_ms = Some(overflow);
        let send_err = to_value(&full_params).unwrap_err();
        assert!(send_err.to_string().contains("safe integer"), "{send_err}");
        full_wire["observation_window_ms"] = json!(overflow);
        let recv_err = from_value::<NodeSelfUpgradeParams>(full_wire.clone()).unwrap_err();
        assert!(recv_err.to_string().contains("safe integer"), "{recv_err}");
    }

    // Unknown fields rejected
    assert!(from_value::<NodeSelfUpgradeParams>(json!({
        "source": "/bin/hitchd",
        "unexpected": true
    }))
    .is_err());

    // Outcome variants use snake_case
    for (outcome, wire) in [
        (SelfUpgradeOutcomeKind::Promoted, json!("promoted")),
        (SelfUpgradeOutcomeKind::RolledBack, json!("rolled_back")),
        (SelfUpgradeOutcomeKind::Rejected, json!("rejected")),
    ] {
        assert_eq!(to_value(outcome).unwrap(), wire);
        assert_eq!(from_value::<SelfUpgradeOutcomeKind>(wire).unwrap(), outcome);
    }

    // NodeSelfUpgradeResult round-trip & safe integer bounds
    let mut result = NodeSelfUpgradeResult {
        node_id: NodeId("node-a".into()),
        outcome: SelfUpgradeOutcomeKind::RolledBack,
        previous_version: "0.5.0".into(),
        active_version: "0.5.0".into(),
        observed_ms: max_u64,
        rollback_reason: Some("health check returned 503".into()),
    };
    let mut result_wire = to_value(&result).unwrap();
    assert_eq!(
        from_value::<NodeSelfUpgradeResult>(result_wire.clone()).unwrap(),
        result
    );
    for overflow in [max_u64 + 1, u64::MAX] {
        result.observed_ms = overflow;
        let send_err = to_value(&result).unwrap_err();
        assert!(send_err.to_string().contains("safe integer"), "{send_err}");
        result_wire["observed_ms"] = json!(overflow);
        let recv_err = from_value::<NodeSelfUpgradeResult>(result_wire.clone()).unwrap_err();
        assert!(recv_err.to_string().contains("safe integer"), "{recv_err}");
    }
}

#[test]
fn m6_trace_waterfall_types_and_safe_integers_round_trip() {
    let max_u64 = MAX_SAFE_INTEGER;
    let max_i64 = MAX_SAFE_INTEGER as i64;
    let min_i64 = -(MAX_SAFE_INTEGER as i64);

    for (kind, wire) in [
        (TraceSpanKind::Thread, json!("thread")),
        (TraceSpanKind::Turn, json!("turn")),
        (TraceSpanKind::WorkerRun, json!("worker_run")),
        (TraceSpanKind::VerifyGate, json!("verify_gate")),
        (TraceSpanKind::Artifact, json!("artifact")),
        (TraceSpanKind::Handoff, json!("handoff")),
    ] {
        assert_eq!(to_value(kind).unwrap(), wire);
        assert_eq!(from_value::<TraceSpanKind>(wire).unwrap(), kind);
    }

    let mut span = TraceSpan {
        span_id: "span-1".into(),
        parent_span_id: Some("span-0".into()),
        node_id: NodeId("node-a".into()),
        kind: TraceSpanKind::WorkerRun,
        label: "codex worker".into(),
        adapter: Some(AdapterKind::Codex),
        status: "completed".into(),
        started_at_ms: min_i64,
        ended_at_ms: max_i64,
        duration_ms: max_u64,
        detail: Some("exit 0".into()),
    };
    let mut span_wire = to_value(&span).unwrap();
    assert_eq!(from_value::<TraceSpan>(span_wire.clone()).unwrap(), span);

    // Check started_at_ms, ended_at_ms, duration_ms overflow on both send and receive
    span.started_at_ms = min_i64 - 1;
    assert!(to_value(&span).is_err());
    span_wire["started_at_ms"] = json!(min_i64 - 1);
    assert!(from_value::<TraceSpan>(span_wire.clone()).is_err());

    span.started_at_ms = 0;
    span.ended_at_ms = max_i64 + 1;
    assert!(to_value(&span).is_err());
    span_wire["started_at_ms"] = json!(0);
    span_wire["ended_at_ms"] = json!(max_i64 + 1);
    assert!(from_value::<TraceSpan>(span_wire.clone()).is_err());

    span.ended_at_ms = 100;
    span.duration_ms = max_u64 + 1;
    assert!(to_value(&span).is_err());
    span_wire["ended_at_ms"] = json!(100);
    span_wire["duration_ms"] = json!(max_u64 + 1);
    assert!(from_value::<TraceSpan>(span_wire).is_err());

    span.duration_ms = 100;
    let mut waterfall = TraceWaterfall {
        trace_id: TraceId("tr-1".into()),
        issue_id: Some(IssueId("iss-1".into())),
        started_at_ms: min_i64,
        ended_at_ms: max_i64,
        total_duration_ms: max_u64,
        nodes_involved: vec![NodeId("node-a".into()), NodeId("node-b".into())],
        spans: vec![span],
    };
    let mut wf_wire = to_value(&waterfall).unwrap();
    assert_eq!(
        from_value::<TraceWaterfall>(wf_wire.clone()).unwrap(),
        waterfall
    );

    waterfall.started_at_ms = max_i64 + 1;
    assert!(to_value(&waterfall).is_err());
    wf_wire["started_at_ms"] = json!(max_i64 + 1);
    assert!(from_value::<TraceWaterfall>(wf_wire.clone()).is_err());

    waterfall.started_at_ms = 0;
    waterfall.ended_at_ms = min_i64 - 1;
    assert!(to_value(&waterfall).is_err());
    wf_wire["started_at_ms"] = json!(0);
    wf_wire["ended_at_ms"] = json!(min_i64 - 1);
    assert!(from_value::<TraceWaterfall>(wf_wire.clone()).is_err());

    waterfall.ended_at_ms = 100;
    waterfall.total_duration_ms = max_u64 + 1;
    assert!(to_value(&waterfall).is_err());
    wf_wire["ended_at_ms"] = json!(100);
    wf_wire["total_duration_ms"] = json!(max_u64 + 1);
    assert!(from_value::<TraceWaterfall>(wf_wire).is_err());

    // TraceWaterfallParams accepts trace_id or issue_id and rejects unknown fields
    for params in [
        json!({"trace_id": "tr-1"}),
        json!({"issue_id": "iss-1", "include_remote_nodes": true}),
        json!({"trace_id": "tr-1", "issue_id": "iss-1", "include_remote_nodes": false}),
    ] {
        let parsed: TraceWaterfallParams = from_value(params.clone()).unwrap();
        assert_eq!(to_value(&parsed).unwrap(), params);
    }
    assert!(from_value::<TraceWaterfallParams>(json!({"unknown": 1})).is_err());
}

#[test]
fn m6_mesh_dashboard_types_and_safe_integers_round_trip() {
    let max_u64 = MAX_SAFE_INTEGER;
    let max_i64 = MAX_SAFE_INTEGER as i64;

    for (kind, wire) in [
        (QuotaAlertKind::Cooldown, json!("cooldown")),
        (
            QuotaAlertKind::DailyBudgetReached,
            json!("daily_budget_reached"),
        ),
    ] {
        assert_eq!(to_value(kind).unwrap(), wire);
        assert_eq!(from_value::<QuotaAlertKind>(wire).unwrap(), kind);
    }

    let mut alert = QuotaAlertSlot {
        node_id: NodeId("node-a".into()),
        node_name: "Workstation".into(),
        adapter: AdapterKind::Claude,
        kind: QuotaAlertKind::Cooldown,
        reason: "429 rate limited".into(),
        remaining_cooldown_ms: Some(max_u64),
        spent_usd: Some(4.25),
        cap_usd: Some(10.0),
    };
    let mut alert_wire = to_value(&alert).unwrap();
    assert_eq!(
        from_value::<QuotaAlertSlot>(alert_wire.clone()).unwrap(),
        alert
    );

    alert.remaining_cooldown_ms = Some(max_u64 + 1);
    assert!(to_value(&alert).is_err());
    alert_wire["remaining_cooldown_ms"] = json!(max_u64 + 1);
    assert!(from_value::<QuotaAlertSlot>(alert_wire).is_err());

    alert.remaining_cooldown_ms = None;
    let none_alert_wire = to_value(&alert).unwrap();
    assert_eq!(
        from_value::<QuotaAlertSlot>(none_alert_wire).unwrap(),
        alert
    );

    let mut snapshot = NodeResourceSnapshot {
        node_id: NodeId("node-a".into()),
        display_name: "Workstation".into(),
        online: true,
        utc_date: "2026-12-25".into(),
        daily_cap_usd: 20.0,
        today_spent_usd: 4.25,
        spent_micros: max_u64,
        cap_micros: max_u64,
        budget_reached: false,
        cost_entries: vec![DailyApiCostEntry {
            adapter_slot: "codex".into(),
            provider_name: "openai".into(),
            input_tokens: 1000,
            output_tokens: 500,
            est_cost_usd: 4.25,
        }],
        cooldowns: vec![QuotaCooldownRecord {
            node_id: NodeId("node-a".into()),
            adapter: AdapterKind::Claude,
            reset_at_ms: max_i64,
            reason: "429".into(),
        }],
        workload: NodeWorkloadSummary {
            active_threads: 2,
            running_workers: 1,
            open_issues: 5,
        },
    };
    let mut snap_wire = to_value(&snapshot).unwrap();
    assert_eq!(
        from_value::<NodeResourceSnapshot>(snap_wire.clone()).unwrap(),
        snapshot
    );

    snapshot.spent_micros = max_u64 + 1;
    assert!(to_value(&snapshot).is_err());
    snap_wire["spent_micros"] = json!(max_u64 + 1);
    assert!(from_value::<NodeResourceSnapshot>(snap_wire.clone()).is_err());

    snapshot.spent_micros = 4_250_000;
    snapshot.cap_micros = max_u64 + 1;
    assert!(to_value(&snapshot).is_err());
    snap_wire["spent_micros"] = json!(4_250_000);
    snap_wire["cap_micros"] = json!(max_u64 + 1);
    assert!(from_value::<NodeResourceSnapshot>(snap_wire).is_err());

    snapshot.cap_micros = 20_000_000;
    let mut dashboard = MeshResourceDashboard {
        utc_date: "2026-12-25".into(),
        total_spent_usd: 4.25,
        total_spent_micros: max_u64,
        online_nodes: 1,
        total_nodes: 2,
        alert_slots: vec![alert],
        nodes: vec![snapshot],
    };
    let mut dash_wire = to_value(&dashboard).unwrap();
    assert_eq!(
        from_value::<MeshResourceDashboard>(dash_wire.clone()).unwrap(),
        dashboard
    );

    dashboard.total_spent_micros = max_u64 + 1;
    assert!(to_value(&dashboard).is_err());
    dash_wire["total_spent_micros"] = json!(max_u64 + 1);
    assert!(from_value::<MeshResourceDashboard>(dash_wire).is_err());

    // MeshDashboardParams round-trip & deny_unknown_fields
    for params in [json!({}), json!({"utc_date": "2026-12-25"})] {
        let parsed: MeshDashboardParams = from_value(params.clone()).unwrap();
        assert_eq!(to_value(&parsed).unwrap(), params);
    }
    assert!(from_value::<MeshDashboardParams>(json!({"date": "2026-12-25"})).is_err());
}

#[test]
fn m6_rpc_methods_round_trip() {
    for (method, params) in [
        (
            "node.self_upgrade",
            json!({
                "target_node_id": "node-b",
                "source": "https://example.com/hitchd",
                "expected_sha256": "b".repeat(64),
                "expected_version": "0.6.0",
                "observation_window_ms": DEFAULT_SELF_UPGRADE_OBSERVATION_WINDOW_MS
            }),
        ),
        (
            "observability.trace_waterfall",
            json!({"issue_id": "iss-42", "include_remote_nodes": true}),
        ),
        ("observability.mesh_dashboard", json!({})),
        (
            "observability.mesh_dashboard",
            json!({"utc_date": "2026-12-25"}),
        ),
    ] {
        let wire = json!({"jsonrpc": "2.0", "id": 99, "method": method, "params": params});
        let req: JsonRpcRequest = from_value(wire.clone()).unwrap();
        assert_eq!(to_value(&req).unwrap(), wire);
        assert_eq!(
            to_value(from_value::<RpcMethod>(json!(method)).unwrap()).unwrap(),
            method
        );
    }
}
