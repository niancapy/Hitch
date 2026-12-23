use hitchd_protocol::*;
use serde_json::{from_value, json, to_value};

#[test]
fn gateway_extensions_round_trip_with_optional_fields_and_safe_sequences() {
    for wire in [
        json!({"method":"thread.list","params":{}}),
        json!({"method":"thread.list","params":{"project_id":"p"}}),
        json!({"method":"inbox.resolve_permission","params":{
            "target_node_id":"n","request_id":"r","decision":"cancel_turn"}}),
        json!({"method":"inbox.resolve_permission","params":{
            "target_node_id":"n","request_id":"r","decision":"reject_once","reason":"retry"}}),
    ] {
        let call = from_value::<RpcCall>(wire.clone()).unwrap();
        assert_eq!(to_value(call).unwrap(), wire);
    }
    let mut thread = json!({"jsonrpc":"2.0","method":"event.thread_event","params":{"event":{
        "thread_id":"t","seq":1,"turn_id":"u","item_id":null,"event_kind":"turn_started",
        "payload":null,"created_at_ms":1
    }}});
    let inbox = json!({"jsonrpc":"2.0","method":"event.inbox_updated","params":{"pending":[]}});
    for wire in [&thread, &inbox] {
        let event = from_value::<JsonRpcNotification>(wire.clone()).unwrap();
        assert_eq!(&to_value(event).unwrap(), wire);
    }
    thread["params"]["event"]["seq"] = json!(9_007_199_254_740_992_u64);
    assert!(from_value::<JsonRpcNotification>(thread).is_err());
}

#[test]
fn thread_integers_round_trip_at_both_safe_limits() {
    for created_at_ms in [-9_007_199_254_740_991_i64, 9_007_199_254_740_991] {
        let wire = json!({
            "thread_id": "t", "seq": 9_007_199_254_740_991_u64, "turn_id": "u",
            "item_id": null, "event_kind": "turn_started", "payload": null,
            "created_at_ms": created_at_ms
        });
        let event: ThreadEvent = from_value(wire.clone()).unwrap();
        assert_eq!(to_value(event).unwrap(), wire);
        let id = JsonRpcId::Integer(created_at_ms);
        assert_eq!(to_value(&id).unwrap(), created_at_ms);
        assert_eq!(from_value::<JsonRpcId>(json!(created_at_ms)).unwrap(), id);
    }
}

#[test]
fn unsafe_cursors_are_rejected_on_send_and_receive() {
    for after_seq in [9_007_199_254_740_992_u64, 9_007_199_254_740_993, u64::MAX] {
        let params = ThreadSubscribeParams {
            thread_id: ThreadId("t".into()),
            after_seq,
        };
        let wire = json!({"thread_id":"t","after_seq":after_seq});
        let send = to_value(params).unwrap_err();
        let receive = from_value::<ThreadSubscribeParams>(wire).unwrap_err();
        for error in [send, receive] {
            assert!(error.to_string().contains("safe integer"), "{error}");
        }
    }
}

#[test]
fn unsafe_timestamps_and_rpc_ids_are_rejected_on_send_and_receive() {
    for timestamp in [
        i64::MIN,
        -9_007_199_254_740_992,
        9_007_199_254_740_992,
        9_007_199_254_740_993,
        i64::MAX,
    ] {
        let quota = QuotaHealthState::Cooldown {
            reset_at_ms: timestamp,
            reason: "limit".into(),
        };
        let wire = json!({"state":"cooldown","reset_at_ms":timestamp,"reason":"limit"});
        let send = to_value(quota).unwrap_err();
        let receive = from_value::<QuotaHealthState>(wire).unwrap_err();
        for error in [send, receive] {
            assert!(error.to_string().contains("safe integer"), "{error}");
        }
        assert!(to_value(JsonRpcId::Integer(timestamp)).is_err());
        let error = from_value::<JsonRpcId>(json!(timestamp)).unwrap_err();
        assert!(error.to_string().contains("safe integer"), "{error}");
        let response = json!({"jsonrpc":"2.0","id":timestamp,"result":null});
        let error = from_value::<JsonRpcResponse>(response).unwrap_err();
        assert!(error.to_string().contains("safe integer"), "{error}");
    }
}

#[test]
fn pi_slots_and_custom_slots_stay_distinct() {
    for (adapter, wire) in [
        (AdapterKind::BuiltinPi, json!({"slot": "builtin_pi"})),
        (AdapterKind::SystemPi, json!({"slot": "system_pi"})),
        (
            AdapterKind::CustomAcp {
                slot_id: "local".into(),
            },
            json!({"slot":"custom_acp","slot_id":"local"}),
        ),
    ] {
        assert_eq!(to_value(&adapter).unwrap(), wire);
        assert_eq!(from_value::<AdapterKind>(wire).unwrap(), adapter);
    }
}

#[test]
fn settings_patch_preserves_target_revision_and_omitted_fields() {
    let wire = json!({
        "jsonrpc": "2.0", "id": "req", "method": "node.settings_patch",
        "params": {"target_node_id":"remote", "expected_revision":7, "patch":{"enable_os_sandbox":false}}
    });
    let request: JsonRpcRequest = from_value(wire.clone()).unwrap();
    assert_eq!(to_value(&request).unwrap(), wire);
    let RpcCall::NodeSettingsPatch(params) = request.call else {
        panic!("incorrect method")
    };
    assert_eq!(params.target_node_id, NodeId("remote".into()));
    assert_eq!(params.expected_revision, 7);
    assert_eq!(params.patch.enable_os_sandbox, Some(false));
    assert_eq!(params.patch.daily_api_cap_usd, None);
    let mut overflow = wire.clone();
    overflow["params"]["expected_revision"] = json!(9_007_199_254_740_993_u64);
    assert!(from_value::<JsonRpcRequest>(overflow).is_err());
    let mut missing = wire;
    missing["params"]
        .as_object_mut()
        .unwrap()
        .remove("expected_revision");
    assert!(from_value::<JsonRpcRequest>(missing).is_err());
}

#[test]
fn slot_patch_round_trips_null_and_omission_separately() {
    let wire = json!({"agent_configs":[
        {"adapter":{"slot":"codex"},"enabled":true},
        {"adapter":{"slot":"claude"},"default_model":null,"default_effort":"high","binary_path":null}
    ]});
    let patch: NodeSettingsPatch = from_value(wire.clone()).unwrap();
    assert_eq!(to_value(patch).unwrap(), wire);
}

#[test]
fn json_rpc_envelopes_enforce_version_and_exclusive_outcomes() {
    let success = json!({"jsonrpc":"2.0","id":1,"result":null});
    let error =
        json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request"}});
    for wire in [success.clone(), error.clone()] {
        assert_eq!(
            to_value(from_value::<JsonRpcResponse>(wire.clone()).unwrap()).unwrap(),
            wire
        );
    }
    let mut both = success;
    both["error"] = error["error"].clone();
    assert!(from_value::<JsonRpcResponse>(both).is_err());
    assert!(from_value::<JsonRpcResponse>(json!({"jsonrpc":"2.0","result":null})).is_err());
    assert!(
        from_value::<JsonRpcResponse>(json!({"jsonrpc":"1.0","id":"x","result":true})).is_err()
    );
}

#[test]
fn ssh_notifications_round_trip_without_request_ids() {
    let mut event = json!({
        "jsonrpc":"2.0", "method":"event.ssh_bootstrap_progress",
        "params":{"target_id":"box","stage":"deploying_hitchd_binary","detail":"copy"}
    });
    let notification = from_value::<JsonRpcNotification>(event.clone()).unwrap();
    assert_eq!(to_value(notification).unwrap(), event);
    event["id"] = json!(1);
    assert!(from_value::<JsonRpcNotification>(event).is_err());
}

#[test]
fn stream_cursor_and_ssh_progress_have_stable_names() {
    let wire = json!({"jsonrpc":"2.0","id":1,"method":"thread.subscribe",
        "params":{"thread_id":"t","after_seq":42}});
    assert_eq!(
        to_value(from_value::<JsonRpcRequest>(wire.clone()).unwrap()).unwrap(),
        wire
    );
    assert_eq!(
        to_value(SshBootstrapStage::DeployingHitchdBinary).unwrap(),
        "deploying_hitchd_binary"
    );
    assert_eq!(
        to_value(RpcMethod::HostsSshTargetRestore).unwrap(),
        "hosts.ssh_target_restore"
    );
}
