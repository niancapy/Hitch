use hitchd_protocol::*;
use serde_json::{from_value, json, to_value};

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
    let mut missing = wire;
    missing["params"]
        .as_object_mut()
        .unwrap()
        .remove("expected_revision");
    assert!(from_value::<JsonRpcRequest>(missing).is_err());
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
