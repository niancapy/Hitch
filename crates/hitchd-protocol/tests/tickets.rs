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
        assert_eq!(serde_json::to_value(parsed).unwrap(), wire);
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

#[test]
fn ticket_query_params_omit_absent_options() {
    for wire in [
        json!({"method":"ticket.list","params":{"offset":0}}),
        json!({"method":"ticket.get","params":{"ticket_id":"t"}}),
        json!({"method":"ticket.events","params":{"ticket_id":"t","after_seq":0,"limit":1}}),
    ] {
        let parsed: RpcCall = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), wire);
    }
}

#[test]
fn ticket_snapshot_review_and_budget_reject_unsafe_integers_both_ways() {
    let max = MAX_SAFE_INTEGER as i64;
    macro_rules! check {
        ($ty:ty, $wire:expr, $($field:ident => $bad:expr),+ $(,)?) => {{
            let wire = $wire;
            let record: $ty = serde_json::from_value(wire).unwrap();
            let safe = serde_json::to_value(&record).unwrap();
            assert_eq!(serde_json::from_value::<$ty>(safe.clone()).unwrap(), record);
            $(
                let mut invalid = record.clone();
                invalid.$field = $bad;
                assert!(serde_json::to_value(invalid).is_err(), stringify!($field));
                let mut invalid = safe.clone();
                invalid[stringify!($field)] = json!($bad);
                assert!(serde_json::from_value::<$ty>(invalid).is_err(), stringify!($field));
            )+
        }};
    }
    let overflow = MAX_SAFE_INTEGER + 1;
    check!(TicketRecord, json!({
        "ticket_id":"t","host_node_id":"a","display_seq":max,"root_ticket_id":"t",
        "ticket_depth":0,"creator_kind":"human","creator_id":"owner","creator_node_id":"a",
        "assignee_kind":"unassigned","reviewer_kind":"none","delegation_chain":[],
        "title":"Build","description_md":"","acceptance_md":"","kind":"task","priority":"p2",
        "deps":[],"verify_commands":[],"allowed_paths":[],"delivery_mode":"keep_worktree",
        "require_heterogeneous_review":true,"status":"open","rework_count":0,"max_reworks":3,
        "revision":max,"host_seq":max,"deleted":false,"claimed_at_ms":-max,
        "created_at_ms":-max,"updated_at_ms":max,"closed_at_ms":max
    }), display_seq => overflow, revision => overflow, host_seq => overflow,
        claimed_at_ms => Some(-max-1), closed_at_ms => Some(max+1),
        created_at_ms => -max-1, updated_at_ms => max+1);
    check!(TicketReviewRecord, json!({
        "review_id":"r","ticket_id":"t","round":1,"reviewer_kind":"human","reviewer_id":"reviewer",
        "reviewer_node_id":"a","verdict":"approved","findings_md":"","p0_count":0,"p1_count":0,
        "created_at_ms":-max,"resolved_at_ms":max
    }), created_at_ms => -max-1, resolved_at_ms => Some(max+1));
    check!(TicketRootBudget, json!({
        "root_ticket_id":"t","host_node_id":"a","max_depth":2,"max_total_subtickets":12,
        "created_subtickets":0,"max_total_hops":24,"hops_used":0,"spent_micros":max,
        "paused":false,"updated_at_ms":-max
    }), spent_micros => overflow, updated_at_ms => -max-1);
}
