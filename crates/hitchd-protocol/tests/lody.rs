use hitchd_protocol::*;
use serde_json::{from_value, json, to_value};

#[test]
fn lody_turn_continuation_contracts_and_safe_integers() {
    let max_i64 = MAX_SAFE_INTEGER as i64;
    let min_i64 = -(MAX_SAFE_INTEGER as i64);

    for (status, wire) in [
        (TurnContinuationStatus::Pending, json!("pending")),
        (TurnContinuationStatus::Dispatched, json!("dispatched")),
        (TurnContinuationStatus::Cancelled, json!("cancelled")),
        (TurnContinuationStatus::Exhausted, json!("exhausted")),
    ] {
        assert_eq!(to_value(status).unwrap(), wire);
        assert_eq!(from_value::<TurnContinuationStatus>(wire).unwrap(), status);
    }

    let mut record = TurnContinuationRecord {
        thread_id: ThreadId("th-1".into()),
        interrupted_turn_id: TurnId("turn-1".into()),
        continuation_turn_id: Some(TurnId("turn-2".into())),
        attempt_count: 1,
        status: TurnContinuationStatus::Dispatched,
        cancel_reason: None,
        created_at_ms: min_i64,
        updated_at_ms: max_i64,
    };
    let mut wire = to_value(&record).unwrap();
    assert_eq!(
        from_value::<TurnContinuationRecord>(wire.clone()).unwrap(),
        record
    );

    for bad in [min_i64 - 1, max_i64 + 1, i64::MIN, i64::MAX] {
        record.created_at_ms = bad;
        assert!(to_value(&record).unwrap_err().to_string().contains("safe integer"));
        wire["created_at_ms"] = json!(bad);
        assert!(
            from_value::<TurnContinuationRecord>(wire.clone())
                .unwrap_err()
                .to_string()
                .contains("safe integer")
        );

        record.created_at_ms = 0;
        wire["created_at_ms"] = json!(0);
        record.updated_at_ms = bad;
        assert!(to_value(&record).unwrap_err().to_string().contains("safe integer"));
        wire["updated_at_ms"] = json!(bad);
        assert!(
            from_value::<TurnContinuationRecord>(wire.clone())
                .unwrap_err()
                .to_string()
                .contains("safe integer")
        );
        record.updated_at_ms = 0;
        wire["updated_at_ms"] = json!(0);
    }

    for params in [json!({}), json!({"thread_id": "th-1"})] {
        let parsed: TurnContinuationListParams = from_value(params.clone()).unwrap();
        assert_eq!(to_value(&parsed).unwrap(), params);
    }
    assert!(from_value::<TurnContinuationListParams>(json!({"extra": 1})).is_err());

    for params in [
        json!({"thread_id": "th-1"}),
        json!({"thread_id": "th-1", "reason": "human_prompt"}),
    ] {
        let parsed: TurnContinuationCancelParams = from_value(params.clone()).unwrap();
        assert_eq!(to_value(&parsed).unwrap(), params);
    }
    assert!(from_value::<TurnContinuationCancelParams>(json!({"thread_id": "th-1", "extra": true})).is_err());

    let notification = json!({
        "jsonrpc": "2.0",
        "method": "event.turn_continuation_updated",
        "params": {
            "record": {
                "thread_id": "th-1",
                "interrupted_turn_id": "turn-1",
                "continuation_turn_id": null,
                "attempt_count": 0,
                "status": "pending",
                "cancel_reason": null,
                "created_at_ms": 100,
                "updated_at_ms": 100
            },
            "reason": "scheduled"
        }
    });
    let parsed: JsonRpcNotification = from_value(notification.clone()).unwrap();
    assert_eq!(to_value(&parsed).unwrap(), notification);
}

#[test]
fn lody_thread_queue_contracts_id_validation_and_safe_integers() {
    let max_i64 = MAX_SAFE_INTEGER as i64;
    let min_i64 = -(MAX_SAFE_INTEGER as i64);

    // QueuedMessageId validation on both send and receive
    assert!(QueuedMessageId::new("q-valid_123").is_ok());
    assert!(QueuedMessageId::new("a".repeat(MAX_QUEUED_MESSAGE_ID_LEN)).is_ok());
    for invalid in [
        "".to_owned(),
        "   ".to_owned(),
        " q-1".to_owned(),
        "q-1 ".to_owned(),
        "q-1\n".to_owned(),
        "q-1\0".to_owned(),
        "a".repeat(MAX_QUEUED_MESSAGE_ID_LEN + 1),
    ] {
        assert!(QueuedMessageId::new(invalid.clone()).is_err(), "{invalid:?}");
        assert!(to_value(QueuedMessageId(invalid.clone())).is_err(), "{invalid:?}");
        assert!(from_value::<QueuedMessageId>(json!(invalid)).is_err());
    }

    for (status, wire) in [
        (QueuedMessageStatus::Queued, json!("queued")),
        (QueuedMessageStatus::Dispatched, json!("dispatched")),
        (QueuedMessageStatus::Cancelled, json!("cancelled")),
    ] {
        assert_eq!(to_value(status).unwrap(), wire);
        assert_eq!(from_value::<QueuedMessageStatus>(wire).unwrap(), status);
    }

    for (reason, wire) in [
        (QueueUpdatedReason::Enqueued, json!("enqueued")),
        (QueueUpdatedReason::Edited, json!("edited")),
        (QueueUpdatedReason::Removed, json!("removed")),
        (QueueUpdatedReason::Dispatched, json!("dispatched")),
        (QueueUpdatedReason::Cancelled, json!("cancelled")),
        (QueueUpdatedReason::Snapshot, json!("snapshot")),
    ] {
        assert_eq!(to_value(reason).unwrap(), wire);
        assert_eq!(from_value::<QueueUpdatedReason>(wire).unwrap(), reason);
    }

    // QueuedMessageConfig omits None fields and defaults missing fields
    assert_eq!(to_value(QueuedMessageConfig::default()).unwrap(), json!({}));
    assert_eq!(
        from_value::<QueuedMessageConfig>(json!({})).unwrap(),
        QueuedMessageConfig::default()
    );
    let partial_cfg = json!({
        "agent_slot": "codex",
        "model": "gpt-5"
    });
    let parsed_cfg: QueuedMessageConfig = from_value(partial_cfg.clone()).unwrap();
    assert_eq!(to_value(&parsed_cfg).unwrap(), partial_cfg);

    let mut msg = QueuedMessage {
        queue_id: QueuedMessageId::new("q-1").unwrap(),
        thread_id: ThreadId("th-1".into()),
        position: 0,
        text: "follow up".into(),
        frozen_config: QueuedMessageConfig {
            agent_slot: Some("codex".into()),
            profile_id: Some(ProfileId("prof-1".into())),
            model: Some("gpt-5".into()),
            effort: Some("high".into()),
            permission_mode: Some("ask".into()),
        },
        attachments: vec!["art-1".into()],
        status: QueuedMessageStatus::Queued,
        created_at_ms: min_i64,
        updated_at_ms: max_i64,
    };
    let mut wire = to_value(&msg).unwrap();
    assert_eq!(from_value::<QueuedMessage>(wire.clone()).unwrap(), msg);

    msg.created_at_ms = min_i64 - 1;
    assert!(to_value(&msg).is_err());
    wire["created_at_ms"] = json!(min_i64 - 1);
    assert!(from_value::<QueuedMessage>(wire.clone()).is_err());

    msg.created_at_ms = 10;
    wire["created_at_ms"] = json!(10);
    msg.updated_at_ms = max_i64 + 1;
    assert!(to_value(&msg).is_err());
    wire["updated_at_ms"] = json!(max_i64 + 1);
    assert!(from_value::<QueuedMessage>(wire).is_err());

    // Queue notification round-trip
    msg.updated_at_ms = 20;
    let event = JsonRpcNotification {
        jsonrpc: JsonRpcVersion::V2,
        event: RpcEvent::QueueUpdated(QueueUpdatedNotification {
            thread_id: ThreadId("th-1".into()),
            reason: QueueUpdatedReason::Edited,
            items: vec![msg],
        }),
    };
    let event_wire = to_value(&event).unwrap();
    assert_eq!(event_wire["method"], json!("event.queue_updated"));
    assert_eq!(
        from_value::<JsonRpcNotification>(event_wire).unwrap(),
        event
    );
}

#[test]
fn agent_capability_preserves_legacy_wire_and_safe_timestamps() {
    let mut wire = json!({
        "adapter_slot": "system_pi", "capability_source_version": "1.2.3",
        "models": ["lab/live"], "modes": ["ask"], "has_model_select": true,
        "authority": "authoritative", "stale_reason": null, "probed_at_ms": 0
    });
    let mut capability: AgentCapability = from_value(wire.clone()).unwrap();
    assert_eq!(capability.model_info, None);
    assert_eq!(capability.reasoning_efforts, None);
    assert_eq!(capability.default_model, None);
    assert_eq!(capability.default_effort, None);
    assert_eq!(to_value(&capability).unwrap(), wire);

    let max = MAX_SAFE_INTEGER as i64;
    for timestamp in [-max, max] {
        capability.cached.probed_at_ms = timestamp;
        wire["probed_at_ms"] = json!(timestamp);
        assert_eq!(to_value(&capability).unwrap(), wire);
        assert_eq!(
            from_value::<AgentCapability>(wire.clone()).unwrap(),
            capability
        );
    }
    for timestamp in [-max - 1, max + 1] {
        capability.cached.probed_at_ms = timestamp;
        wire["probed_at_ms"] = json!(timestamp);
        for error in [
            to_value(&capability).unwrap_err(),
            from_value::<AgentCapability>(wire.clone()).unwrap_err(),
        ] {
            assert!(error.to_string().contains("safe integer"), "{error}");
        }
    }
}

#[test]
fn minimal_model_info_omits_optional_fields() {
    let model: ModelInfo = from_value(json!({"id": "lab/live"})).unwrap();
    assert_eq!(model.description, None);
    assert_eq!(model.default_effort, None);
    assert_eq!(model.context_window, None);
    assert_eq!(
        to_value(model).unwrap(),
        json!({"id": "lab/live", "label": "", "source": "", "reasoning_efforts": []})
    );
}

#[test]
fn capabilities_updated_round_trips_model_metadata() {
    let wire = json!({
        "jsonrpc": "2.0", "method": "event.capabilities_updated",
        "params": {
            "entries": [{
                "adapter_slot": "system_pi", "capability_source_version": "1.2.3",
                "models": ["lab/live"], "modes": ["ask"], "has_model_select": true,
                "authority": "authoritative", "stale_reason": null, "probed_at_ms": 42,
                "model_info": [{
                    "id": "lab/live", "label": "Live", "source": "pi_rpc",
                    "reasoning_efforts": ["low", "high"], "default_effort": "low",
                    "description": "Lab model", "context_window": 8192
                }],
                "reasoning_efforts": ["low", "high"],
                "default_model": "lab/live", "default_effort": "low"
            }],
            "degraded_slots": ["codex"]
        }
    });
    let notification: JsonRpcNotification = from_value(wire.clone()).unwrap();
    assert!(matches!(
        notification.event,
        RpcEvent::CapabilitiesUpdated(_)
    ));
    assert_eq!(to_value(notification).unwrap(), wire);
}

#[test]
fn lody_capability_cache_and_bot_mind_contracts_and_safe_integers() {
    let max_i64 = MAX_SAFE_INTEGER as i64;
    let min_i64 = -(MAX_SAFE_INTEGER as i64);

    for (auth, wire) in [
        (CapabilityAuthority::Authoritative, json!("authoritative")),
        (CapabilityAuthority::Degraded, json!("degraded")),
    ] {
        assert_eq!(to_value(auth).unwrap(), wire);
        assert_eq!(from_value::<CapabilityAuthority>(wire).unwrap(), auth);
    }

    let mut cap = CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "0.9.1".into(),
        models: vec!["gpt-5".into()],
        modes: vec!["ask".into(), "auto".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Authoritative,
        stale_reason: None,
        probed_at_ms: max_i64,
    };
    let mut cap_wire = to_value(&cap).unwrap();
    assert_eq!(
        from_value::<CachedAgentCapability>(cap_wire.clone()).unwrap(),
        cap
    );

    cap.probed_at_ms = max_i64 + 1;
    assert!(to_value(&cap).is_err());
    cap_wire["probed_at_ms"] = json!(max_i64 + 1);
    assert!(from_value::<CachedAgentCapability>(cap_wire).is_err());

    for (mode, wire) in [
        (BotMindAccessMode::ReadWrite, json!("read_write")),
        (BotMindAccessMode::ReadOnly, json!("read_only")),
    ] {
        assert_eq!(to_value(mode).unwrap(), wire);
        assert_eq!(from_value::<BotMindAccessMode>(wire).unwrap(), mode);
    }

    let mut commit = BotMindCommitSummary {
        commit_oid: "a".repeat(40),
        message: "update soul".into(),
        timestamp_ms: min_i64,
        changed_paths: vec!["soul.md".into()],
    };
    let mut commit_wire = to_value(&commit).unwrap();
    assert_eq!(
        from_value::<BotMindCommitSummary>(commit_wire.clone()).unwrap(),
        commit
    );
    commit.timestamp_ms = min_i64 - 1;
    assert!(to_value(&commit).is_err());
    commit_wire["timestamp_ms"] = json!(min_i64 - 1);
    assert!(from_value::<BotMindCommitSummary>(commit_wire).is_err());
}

#[test]
fn lody_rpc_methods_round_trip() {
    for (method, params) in [
        ("thread.queue_list", json!({"thread_id": "th-1"})),
        (
            "thread.queue_enqueue",
            json!({
                "thread_id": "th-1",
                "text": "next step",
                "frozen_config": {"model": "gpt-5"},
                "attachments": ["a.png"]
            }),
        ),
        (
            "thread.queue_edit",
            json!({
                "thread_id": "th-1",
                "queue_id": "q-1",
                "text": "edited step",
                "frozen_config": {},
                "attachments": []
            }),
        ),
        (
            "thread.queue_remove",
            json!({"thread_id": "th-1", "queue_id": "q-1"}),
        ),
        ("turn.continuation_list", json!({})),
        ("turn.continuation_list", json!({"thread_id": "th-1"})),
        (
            "turn.continuation_cancel",
            json!({"thread_id": "th-1", "reason": "user_cancelled"}),
        ),
        (
            "agent.capabilities_refresh",
            json!({"node_id": "node-1", "adapter_slot": "codex", "force": true}),
        ),
        ("agent.capabilities_refresh", json!({"force": false})),
        ("bot.mind_history", json!({"bot_id": "bot-1", "limit": 20})),
        (
            "bot.mind_rollback",
            json!({"bot_id": "bot-1", "commit_oid": "0123456789abcdef"}),
        ),
    ] {
        let wire = json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params});
        let req: JsonRpcRequest = from_value(wire.clone()).unwrap();
        assert_eq!(to_value(&req).unwrap(), wire);
        assert_eq!(
            to_value(from_value::<RpcMethod>(json!(method)).unwrap()).unwrap(),
            method
        );
    }
}
