use hitchd_protocol::*;
use serde_json::json;

#[test]
fn ticket_wire_requires_cas_and_rejects_spoofed_fields() {
    for (method, extra) in [
        ("create", json!({"title":"Build"})),
        ("update", json!({"title":"Test"})),
        (
            "assign",
            json!({"assignee_kind":"human","assignee_id":"owner","assignee_node_id":"a"}),
        ),
        ("claim", json!({})),
        ("start", json!({})),
        ("comment", json!({"body_md":"ok"})),
        ("block", json!({"reason":"waiting"})),
        (
            "submit_review",
            json!({"reviewer_kind":"human","reviewer_id":"owner","reviewer_node_id":"a"}),
        ),
        ("review", json!({"verdict":"approved"})),
        (
            "transfer",
            json!({"assignee_kind":"bot","assignee_id":"dev","assignee_node_id":"a"}),
        ),
        ("close", json!({})),
        ("reopen", json!({})),
        ("cancel", json!({})),
        ("hold_set", json!({"paused":true})),
    ] {
        let mut wire = json!({"method":format!("ticket.{method}"),"params":extra});
        if method != "create" {
            wire["params"]["ticket_id"] = json!("01900000-0000-7000-8000-000000000000");
            wire["params"]["expected_revision"] = json!(MAX_SAFE_INTEGER);
        }
        assert!(serde_json::from_value::<RpcCall>(wire.clone()).is_err());
        wire["params"]["request_id"] = json!("00000000-0000-4000-8000-000000000001");
        let parsed = serde_json::from_value::<RpcCall>(wire.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(parsed).unwrap()["method"],
            wire["method"]
        );
        if method != "create" {
            let mut bad = wire.clone();
            bad["params"]
                .as_object_mut()
                .unwrap()
                .remove("expected_revision");
            assert!(serde_json::from_value::<RpcCall>(bad.clone()).is_err());
            bad["params"]["expected_revision"] = json!(MAX_SAFE_INTEGER + 1);
            assert!(serde_json::from_value::<RpcCall>(bad).is_err());
        }
        wire["params"]["actor_id"] = json!("spoof");
        assert!(serde_json::from_value::<RpcCall>(wire).is_err());
    }
}

#[test]
fn ticket_integer_limits_apply_in_both_directions() {
    let max = MAX_SAFE_INTEGER as i64;
    let mut event = TicketEventRecord {
        ticket_id: TicketId("t".into()),
        seq: MAX_SAFE_INTEGER,
        host_seq: MAX_SAFE_INTEGER,
        host_node_id: NodeId("a".into()),
        actor_kind: TicketActorKind::Human,
        actor_id: "owner".into(),
        actor_node_id: NodeId("a".into()),
        event_kind: "created".into(),
        from_status: None,
        to_status: TicketStatus::Open,
        payload: json!({}),
        created_at_ms: -max,
    };
    let mut wire = serde_json::to_value(&event).unwrap();
    assert_eq!(
        serde_json::from_value::<TicketEventRecord>(wire.clone()).unwrap(),
        event
    );
    for n in [-max - 1, max + 1] {
        event.created_at_ms = n;
        assert!(serde_json::to_value(&event).is_err());
        wire["created_at_ms"] = json!(n);
        assert!(serde_json::from_value::<TicketEventRecord>(wire.clone()).is_err());
    }
    event.created_at_ms = max;
    wire["created_at_ms"] = json!(max);
    event.host_seq += 1;
    wire["host_seq"] = json!(MAX_SAFE_INTEGER + 1);
    assert!(serde_json::to_value(&event).is_err());
    assert!(serde_json::from_value::<TicketEventRecord>(wire).is_err());
}

#[test]
fn ticket_changes_and_cursors_reject_unsafe_outbound_integers() {
    let params =
        json!({"ticket_id":"t","request_id":"request","expected_revision":MAX_SAFE_INTEGER});
    let mut claim: TicketClaimParams = serde_json::from_value(params).unwrap();
    claim.expected_revision += 1;
    assert!(serde_json::to_value(claim).is_err());
    let mut sync = TicketSyncSinceParams {
        host_node_id: NodeId("host".into()),
        after_host_seq: MAX_SAFE_INTEGER,
        limit: 1,
    };
    let mut events = TicketEventsParams {
        host_node_id: None,
        ticket_id: TicketId("t".into()),
        after_seq: MAX_SAFE_INTEGER,
        limit: 1,
    };
    let mut sync_wire = serde_json::to_value(&sync).unwrap();
    let mut events_wire = serde_json::to_value(&events).unwrap();
    sync.after_host_seq += 1;
    events.after_seq += 1;
    assert!(serde_json::to_value(sync).is_err());
    assert!(serde_json::to_value(events).is_err());
    sync_wire["after_host_seq"] = json!(MAX_SAFE_INTEGER + 1);
    events_wire["after_seq"] = json!(MAX_SAFE_INTEGER + 1);
    assert!(serde_json::from_value::<TicketSyncSinceParams>(sync_wire).is_err());
    assert!(serde_json::from_value::<TicketEventsParams>(events_wire).is_err());
}
