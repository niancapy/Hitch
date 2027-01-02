use hitchd_protocol::*;
use serde_json::{from_value, json, to_value};

#[test]
fn workspace_fields_round_trip_and_preserve_legacy_omissions() {
    let mut params = json!({
        "mount_id":"m","project_id":"p","node_id":"n","role":"primary-dev",
        "local_path":"/work","strategy_kind":"git_worktree",
        "worktree_include":[],"setup_commands":[],"verify_commands":[]
    });
    let mut mount = params.clone();
    mount["last_hlc_key"] = json!("");
    mount["deleted"] = json!(false);
    let mut thread = json!({
        "thread_id":"t","origin_node_id":"n","trace_id":"trace","thread_kind":"direct",
        "project_id":"p","issue_id":null,"bot_id":null,"adapter":{"slot":"codex"},
        "permission_mode":"ask","workspace_path":"/work","last_seq":0,"status":"idle",
        "created_at_ms":0,"updated_at_ms":0
    });
    let mut list = json!({"project_id":"p"});
    for name in [None, Some("Workspace")] {
        if let Some(name) = name {
            params["label"] = json!(name);
            mount["label"] = json!(name);
            thread["mount_id"] = json!("m");
            list["mount_id"] = json!("m");
        }
        let upsert: MountUpsertParams = from_value(params.clone()).unwrap();
        let saved: ProjectMount = from_value(mount.clone()).unwrap();
        let summary: ThreadSummary = from_value(thread.clone()).unwrap();
        let filter: ThreadListParams = from_value(list.clone()).unwrap();
        assert_eq!(upsert.label.as_deref(), name);
        assert_eq!(saved.label, upsert.label);
        assert_eq!(summary.mount_id, name.map(|_| MountId("m".into())));
        assert_eq!(filter.mount_id, summary.mount_id);
        assert_eq!(to_value(upsert).unwrap(), params);
        assert_eq!(to_value(saved).unwrap(), mount);
        assert_eq!(to_value(summary).unwrap(), thread);
        assert_eq!(to_value(filter).unwrap(), list);
    }
}

#[test]
fn permission_modes_normalize_legacy_input_and_round_trip() {
    assert_eq!(PermissionMode::default(), PermissionMode::Ask);
    assert_eq!(
        from_value::<PermissionMode>(json!("read_only")).unwrap(),
        PermissionMode::Ask
    );
    let frozen: QueuedMessageConfig = from_value(json!({"permission_mode": "read_only"})).unwrap();
    assert_eq!(json!(frozen), json!({"permission_mode": "ask"}));
    for (mode, label) in [
        (PermissionMode::Ask, "ask"),
        (PermissionMode::Auto, "auto"),
        (PermissionMode::FullAccess, "full_access"),
    ] {
        assert_eq!(to_value(mode).unwrap(), label);
        assert_eq!(from_value::<PermissionMode>(json!(label)).unwrap(), mode);
    }
}

#[test]
fn gateway_extensions_round_trip_with_optional_fields_and_safe_sequences() {
    for wire in [
        json!({"method":"thread.prompt","params":{"thread_id":"t","text":"hi"}}),
        json!({"method":"thread.prompt","params":{"thread_id":"t","text":"hi","permission_mode":"ask"}}),
        json!({"method":"orchestrator.tasks_list","params":{"parent_thread_id":"t"}}),
        json!({"method":"orchestrator.tasks_list","params":{"parent_thread_id":"t","target_node_id":"peer"}}),
        json!({"method":"orchestrator.hold_set","params":{"parent_thread_id":"t","hold":true}}),
        json!({"method":"orchestrator.hold_set","params":{"parent_thread_id":"t","target_node_id":"peer","hold":false}}),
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
        {"adapter":{"slot":"claude"},"default_model":null,"default_effort":"high","binary_path":null,"tui_command":null},
        {"adapter":{"slot":"system_pi"},"opens_as":"terminal","tui_command":"pi","tui_extra_args":[]}
    ]});
    let patch: NodeSettingsPatch = from_value(wire.clone()).unwrap();
    assert_eq!(to_value(patch).unwrap(), wire);
}

#[test]
fn old_wire_slots_inherit_the_workbench_default() {
    let slot: NodeAgentSlotConfig = from_value(json!({
        "adapter":{"slot":"codex"}, "label":"Codex", "enabled":true,
        "binary_path":null, "default_provider":null, "default_model":null,
        "default_effort":null, "args":["--acp"], "extra_env":{}
    }))
    .unwrap();
    assert_eq!(slot.opens_as, AgentOpensAs::FollowDefault);
    assert_eq!(slot.tui_command, None);
    assert!(slot.tui_extra_args.is_empty());
}

#[test]
fn launch_choice_overrides_slot_then_global_for_all_combinations() {
    use WorkerSurfaceMode::{Chat, Terminal};
    for (slot, global, expected) in [
        (AgentOpensAs::FollowDefault, Chat, Chat),
        (AgentOpensAs::FollowDefault, Terminal, Terminal),
        (AgentOpensAs::Chat, Chat, Chat),
        (AgentOpensAs::Chat, Terminal, Chat),
        (AgentOpensAs::Terminal, Chat, Terminal),
        (AgentOpensAs::Terminal, Terminal, Terminal),
    ] {
        assert_eq!(slot.resolve(None, global), expected);
        assert_eq!(slot.resolve(Some(Chat), global), Chat);
        assert_eq!(slot.resolve(Some(Terminal), global), Terminal);
    }
}

#[test]
fn pty_control_and_exit_round_trip() {
    for wire in [
        json!({"method":"pty.spawn","params":{
            "target_node_id":"n","session_kind":{"kind":"agent_tui_worker","adapter":{"slot":"codex"},
            "model":null,"effort":"high","extra_args":[]},
            "title":null,"project_id":"p","mount_id":"m","issue_id":null,"cwd":null,
            "create_new_worktree":true,"initial_cols":120,"initial_rows":32}}),
        json!({"method":"pty.list","params":{"target_node_id":"n"}}),
        json!({"method":"pty.attach","params":{"target_node_id":"n","pty_id":"t","last_byte_offset":0}}),
        json!({"method":"pty.detach","params":{"target_node_id":"n","pty_id":"t"}}),
        json!({"method":"pty.write_input","params":{"pty_id":"t","data":"批注"}}),
        json!({"method":"pty.resize","params":{"target_node_id":"n","pty_id":"t","cols":80,"rows":25}}),
        json!({"method":"pty.kill","params":{"target_node_id":"n","pty_id":"t"}}),
        json!({"method":"prefs.ui_surface_get","params":{}}),
        json!({"method":"prefs.ui_surface_put","params":{"prefs":UiSurfacePreferences::default()}}),
    ] {
        assert_eq!(
            to_value(from_value::<RpcCall>(wire.clone()).unwrap()).unwrap(),
            wire
        );
    }
    let wire = json!({"jsonrpc":"2.0","method":"event.pty_exited",
        "params":{"origin_node_id":"n","pty_id":"t","exit_code":null}});
    assert_eq!(
        to_value(from_value::<JsonRpcNotification>(wire.clone()).unwrap()).unwrap(),
        wire
    );
}

#[test]
fn pty_written_bytes_check_both_wire_directions() {
    let max = 9_007_199_254_740_991_u64;
    let result = PtyWriteInputResult { written_bytes: max };
    let wire = json!({"written_bytes":max});
    assert_eq!(to_value(&result).unwrap(), wire);
    assert_eq!(from_value::<PtyWriteInputResult>(wire).unwrap(), result);
    assert!(
        to_value(PtyWriteInputResult {
            written_bytes: max + 1
        })
        .is_err()
    );
    assert!(from_value::<PtyWriteInputResult>(json!({"written_bytes":max + 1})).is_err());
}

#[test]
fn pty_offsets_check_both_wire_directions() {
    let max = 9_007_199_254_740_991_u64;
    let mut request = json!({"target_node_id":"n","pty_id":"t","last_byte_offset":max});
    let mut response = json!({"pty_id":"t","snapshot_base64":"","current_byte_offset":max,
        "cols":80,"rows":25,"running":true,"exit_code":null});
    let mut summary = json!({"pty_id":"t","origin_node_id":"n","current_byte_offset":max,
        "session_kind":{"kind":"plain_shell","shell_override":null},"title":"shell",
        "project_id":null,"mount_id":null,"cwd":"/work","cols":80,"rows":25,"running":true,"exit_code":null});
    let mut attach: PtyAttachParams = from_value(request.clone()).unwrap();
    let mut result: PtyAttachResult = from_value(response.clone()).unwrap();
    let mut session: PtySessionSummary = from_value(summary.clone()).unwrap();
    assert_eq!(to_value(&attach).unwrap(), request);
    assert_eq!(to_value(&result).unwrap(), response);
    assert_eq!(to_value(&session).unwrap(), summary);
    for overflow in [max + 1, u64::MAX] {
        attach.last_byte_offset = overflow;
        result.current_byte_offset = overflow;
        session.current_byte_offset = overflow;
        assert!(to_value(&attach).is_err());
        assert!(to_value(&result).is_err());
        assert!(to_value(&session).is_err());
        request["last_byte_offset"] = json!(overflow);
        response["current_byte_offset"] = json!(overflow);
        summary["current_byte_offset"] = json!(overflow);
        assert!(from_value::<PtyAttachParams>(request.clone()).is_err());
        assert!(from_value::<PtyAttachResult>(response.clone()).is_err());
        assert!(from_value::<PtySessionSummary>(summary.clone()).is_err());
    }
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
fn mesh_calls_preserve_routes_filters_and_legacy_local_requests() {
    for wire in [
        json!({"method":"hosts.list","params":{}}),
        json!({"method":"mesh.sync_workspace","params":{"source_mount_id":"s","target_mount_id":"d","lease_epoch":2,"hashes":{}}}),
        json!({"method":"mesh.sync_workspace","params":{"target_node_id":"n","source_mount_id":"s","target_mount_id":"d","lease_epoch":2,"hashes":{}}}),
        json!({"method":"mesh.list_artifacts","params":{}}),
        json!({"method":"mesh.list_artifacts","params":{"target_node_id":"n","thread_id":"t","issue_id":"i"}}),
        json!({"method":"workspace.inspect_candidate","params":{"path":"/repo","target_node_id":"n"}}),
        json!({"method":"workspace.diff","params":{"thread_id":"t","turn_id":"u"}}),
        json!({"method":"workspace.diff","params":{"thread_id":"t","turn_id":"u","target_node_id":"n"}}),
        json!({"method":"pty.write_input","params":{"pty_id":"p","data":"x","target_node_id":"n"}}),
    ] {
        assert_eq!(
            to_value(from_value::<RpcCall>(wire.clone()).unwrap()).unwrap(),
            wire
        );
    }
    let hosts =
        json!({"local_node_id":"n","local_display_name":"Laptop","servers":[],"ssh_targets":[]});
    assert_eq!(
        to_value(from_value::<HostsListResult>(hosts.clone()).unwrap()).unwrap(),
        hosts
    );
}

#[test]
fn artifact_metadata_round_trips_with_digest_and_safe_integers() {
    let mut wire = json!({
        "artifact_id":"a","issue_id":null,"thread_id":"t","origin_node_id":"n",
        "file_name":"a.txt","mime_type":"text/plain","sha256_hex":"ab".repeat(32),
        "byte_size":9_007_199_254_740_991_u64,"created_at_ms":-9_007_199_254_740_991_i64
    });
    let mut artifact = from_value::<RunArtifact>(wire.clone()).unwrap();
    assert_eq!(to_value(&artifact).unwrap(), wire);
    artifact.byte_size += 1;
    assert!(to_value(&artifact).is_err());
    wire["byte_size"] = json!(artifact.byte_size);
    assert!(from_value::<RunArtifact>(wire.clone()).is_err());
    artifact.byte_size = 1;
    artifact.created_at_ms -= 1;
    assert!(to_value(&artifact).is_err());
    wire["byte_size"] = json!(1);
    wire["created_at_ms"] = json!(artifact.created_at_ms);
    assert!(from_value::<RunArtifact>(wire).is_err());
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

#[test]
fn omp_is_a_standard_adapter_slot() {
    let slot = json!({"slot": "omp"});
    assert_eq!(to_value(AdapterKind::Omp).unwrap(), slot);
    assert_eq!(from_value::<AdapterKind>(slot).unwrap(), AdapterKind::Omp);
    assert_eq!(AdapterKind::Omp.to_string(), "OMP");
}

#[test]
fn session_lifecycle_wire() {
    assert_eq!(to_value(RpcMethod::PtyRemove).unwrap(), "pty.remove");
    assert_eq!(to_value(RpcMethod::ThreadDelete).unwrap(), "thread.delete");
    let removed = json!({"pty_id":"p","removed":false});
    let deleted = json!({"thread_id":"t","deleted":true});
    assert_eq!(
        to_value(from_value::<PtyRemoveResult>(removed.clone()).unwrap()).unwrap(),
        removed
    );
    assert_eq!(
        to_value(from_value::<ThreadDeleteResult>(deleted.clone()).unwrap()).unwrap(),
        deleted
    );
    for wire in [
        json!({"method":"pty.remove","params":{"pty_id":"p"}}),
        json!({"method":"pty.remove","params":{"target_node_id":"n","pty_id":"p","force":true}}),
        json!({"method":"thread.delete","params":{"thread_id":"t"}}),
        json!({"method":"thread.delete","params":{"target_node_id":"n","thread_id":"t","force":false}}),
    ] {
        assert_eq!(
            to_value(from_value::<RpcCall>(wire.clone()).unwrap()).unwrap(),
            wire
        );
    }
    for wire in [
        json!({"jsonrpc":"2.0","method":"event.pty_removed","params":{"origin_node_id":"n","pty_id":"p"}}),
        json!({"jsonrpc":"2.0","method":"event.thread_deleted","params":{"origin_node_id":"n","thread_id":"t"}}),
        json!({"jsonrpc":"2.0","method":"event.pty_exited","params":{"origin_node_id":"n","pty_id":"p","exit_code":null,"reason":"disconnected"}}),
        json!({"jsonrpc":"2.0","method":"event.pty_exited","params":{"origin_node_id":"n","pty_id":"p","exit_code":1,"reason":"exited"}}),
    ] {
        assert_eq!(
            to_value(from_value::<JsonRpcNotification>(wire.clone()).unwrap()).unwrap(),
            wire
        );
    }
}

#[test]
fn worker_panel_wire_keeps_gate_identity_and_feedback() {
    let mut params =
        json!({"parent_thread_id":"p","target_node_id":"host","dispatch_id":"d","run_id":"r"});
    for method in ["orchestrator.task_cancel", "orchestrator.gate_resolve"] {
        if method.ends_with("resolve") {
            params["request_id"] = json!("q");
            params["content_id"] = json!("c");
            params["decision"] = json!("reject_once");
        }
        let raw = json!({"method":method,"params":params});
        assert_eq!(
            to_value(from_value::<RpcCall>(raw.clone()).unwrap()).unwrap(),
            raw
        );
    }
    let started =
        json!({"source":"worker_feedback","batch_id":"b","watermarks":{"d":42},"text":"untrusted"});
    assert_eq!(
        to_value(from_value::<TurnStartedPayload>(started.clone()).unwrap()).unwrap(),
        started
    );
    let update = json!({"method":"event.orchestrator_updated","params":{"parent_thread_id":"p","origin_node_id":"host"}});
    assert_eq!(
        to_value(from_value::<RpcEvent>(update.clone()).unwrap()).unwrap(),
        update
    );
}

#[test]
fn worker_gate_expiry_is_a_safe_integer_in_both_directions() {
    let mut wire = json!({"request_version":1,"dispatch_id":"d","run_id":"r","request_id":"q","content_id":"v",
        "kind":"permission","requires_human":true,"node_id":"n","adapter":{"slot":"codex"},"action":"write",
        "impact":"file","summary":"write","options":["allow_once","reject_once"],"expires_at_ms":0});
    for sign in [-1_i64, 1] {
        wire["expires_at_ms"] = json!(sign * 9_007_199_254_740_991);
        let mut gate = from_value::<WorkerGate>(wire.clone()).unwrap();
        assert_eq!(to_value(&gate).unwrap(), wire);
        gate.expires_at_ms += sign;
        wire["expires_at_ms"] = json!(gate.expires_at_ms);
        assert!(from_value::<WorkerGate>(wire.clone()).is_err());
        assert!(to_value(gate).is_err());
    }
}

#[test]
fn owner_bot_routes_survive_wire_roundtrip() {
    for (method, params) in [
        ("bot.list", json!({"target_node_id":"B"})),
        (
            "bot.create",
            json!({"name":"Code","target_node_id":"B","adapter":{"slot":"codex"},"offer":true}),
        ),
        ("bot.update", json!({"bot":"@code","description":"reviews"})),
        (
            "bot.send",
            json!({"bot":"code","mode":"consult","text":"check","request_id":"r"}),
        ),
        ("bot.memory_search", json!({"bot":"b","query":"topic"})),
        (
            "bot.memory_forget",
            json!({"bot":"b","fact_or_topic":"topic"}),
        ),
    ] {
        let value = json!({"method":method,"params":params});
        assert_eq!(
            to_value(from_value::<RpcCall>(value.clone()).unwrap()).unwrap(),
            value
        );
    }
}

#[test]
fn rooms_legacy_params_and_safe_sequence() {
    let member: GroupAddMemberParams =
        from_value(json!({"group_id":"g","member_kind":"bot","member_id":"a"})).unwrap();
    assert_eq!(member.member_id.as_deref(), Some("a"));
    assert_eq!(member.slug, None);
    let m = json!({"message_id":"m","group_id":"g","sender_kind":"human","sender_id":"owner","sender_name":"Owner","body_md":"hi","mentions":[],"chain_depth":0,"origin_node_id":"here","created_at_ms":1});
    let mut row: RoomMessage = from_value(m).unwrap();
    assert_eq!(row.message_kind, GroupMessageKind::Message);
    for seq in [9_007_199_254_740_991u64, 9_007_199_254_740_992] {
        let safe = seq == 9_007_199_254_740_991;
        row.seq = seq;
        assert_eq!(to_value(&row).is_ok(), safe);
        let page = json!({"group_id":"g","since":seq});
        assert_eq!(from_value::<GroupListMessagesParams>(page).is_ok(), safe);
    }
    assert!(
        from_value::<GroupPostMessageParams>(
            json!({"group_id":"g","body_md":"hi","message_kind":"system"})
        )
        .is_err()
    );
    assert!(
        from_value::<GroupPostMessageParams>(
            json!({"group_id":"g","body_md":"hi","root_id":"fake"})
        )
        .is_err()
    );
}

#[test]
fn planning_versions_and_utc_times_are_safe_in_both_directions() {
    for (method, params) in [
        (
            "group.goal_clear",
            json!({"group_id":"g","request_id":"id"}),
        ),
        (
            "bot.routine_run",
            json!({"bot":"b","routine_id":"r","request_id":"id"}),
        ),
    ] {
        let mut request = json!({"method":method,"params":params});
        request["params"]["expected_revision"] = json!(MAX_SAFE_INTEGER + 1);
        assert!(from_value::<RpcCall>(request.clone()).is_err());
        request["params"]["expected_revision"] = json!(MAX_SAFE_INTEGER);
        let mut call = from_value::<RpcCall>(request).unwrap();
        match &mut call {
            RpcCall::GroupGoalClear(p) => p.expected_revision += 1,
            RpcCall::BotRoutineRun(p) => p.expected_revision = Some(MAX_SAFE_INTEGER + 1),
            _ => unreachable!(),
        }
        assert!(to_value(call).is_err());
    }
    let mut goal = RoomGoal {
        group_id: GroupId("g".into()),
        goal_md: String::new(),
        revision: 0,
        updated_by: None,
        updated_at_ms: 0,
    };
    let mut value = to_value(&goal).unwrap();
    value["updated_at_ms"] = json!(i64::MIN);
    assert!(from_value::<RoomGoal>(value).is_err());
    goal.updated_at_ms = i64::MAX;
    assert!(to_value(goal).is_err());
}

#[test]
fn skill_routes_are_typed_bounded_and_reject_paths() {
    for method in [
        "node.skills_status",
        "node.skills_install",
        "node.skills_uninstall",
    ] {
        for params in [json!({}), json!({"target_node_id":"lab"})] {
            let wire = json!({"method":method,"params":params});
            let call = from_value::<RpcCall>(wire.clone()).unwrap();
            assert_eq!(to_value(call).unwrap(), wire);
        }
        assert!(from_value::<RpcCall>(json!({"method":method,"params":{"path":"/tmp"}})).is_err());
    }
    let mut p = NodeSkillsChangeParams {
        target_node_id: Some(NodeId("lab".into())),
        expected_revision: Some(9_007_199_254_740_991),
        targets: Some(vec![ExternalSkillTarget::Shared]),
    };
    let mut wire = to_value(&p).unwrap();
    assert_eq!(wire["targets"], json!(["shared"]));
    p.expected_revision = Some(9_007_199_254_740_992);
    wire["expected_revision"] = json!(9_007_199_254_740_992_u64);
    assert!(to_value(p).is_err());
    assert!(from_value::<NodeSkillsChangeParams>(wire).is_err());
    for target in ["../shared", "pi", "~/.pi/agent", "/tmp", ""] {
        assert!(from_value::<NodeSkillsChangeParams>(json!({"targets":[target]})).is_err());
    }
}

#[test]
fn skill_result_revision_is_an_unsigned_safe_integer() {
    let mut result = NodeSkillsResult {
        node_id: NodeId("lab".into()),
        config_revision: 0,
        targets: vec![],
    };
    for valid in [0, 9_007_199_254_740_991] {
        result.config_revision = valid;
        let wire = to_value(&result).unwrap();
        assert_eq!(wire["config_revision"], valid);
        assert_eq!(from_value::<NodeSkillsResult>(wire).unwrap(), result);
    }
    let mut wire = to_value(&result).unwrap();
    for invalid in [json!(-1), json!(9_007_199_254_740_992_u64), json!(u64::MAX)] {
        wire["config_revision"] = invalid;
        assert!(from_value::<NodeSkillsResult>(wire.clone()).is_err());
    }
    for invalid in [9_007_199_254_740_992, u64::MAX] {
        result.config_revision = invalid;
        assert!(to_value(&result).is_err());
    }
}

#[test]
fn inspector_requests_round_trip() {
    for wire in [
        json!({"method":"bot.worker_runs_list","params":{"bot_id":"b","limit":3}}),
        json!({"method":"bot.mind_list_files","params":{"bot_id":"b"}}),
        json!({"method":"bot.mind_topic_get","params":{"bot_id":"b","path":"memory/t.md"}}),
        json!({"method":"workspace.list_dir","params":{"mount_id":"m"}}),
        json!({"method":"workspace.list_dir","params":{"mount_id":"m","target_node_id":"h","relative_path":"src","limit":10,"include_ignored":true}}),
        json!({"method":"workspace.read_file","params":{"mount_id":"m","relative_path":"x"}}),
        json!({"method":"workspace.read_file","params":{"mount_id":"m","relative_path":"x","max_bytes":9,"target_node_id":"h"}}),
    ] {
        assert_eq!(
            to_value(from_value::<RpcCall>(wire.clone()).unwrap()).unwrap(),
            wire
        );
    }
}

#[test]
fn inspector_rejects_unscoped_paths_and_bot_target_overrides() {
    for wire in [
        json!({"method":"workspace.list_dir","params":{"mount_id":"m","path":"/tmp"}}),
        json!({"method":"workspace.read_file","params":{"relative_path":"file"}}),
        json!({"method":"bot.worker_runs_list","params":{"bot_id":"b","target_node_id":"other"}}),
    ] {
        assert!(from_value::<RpcCall>(wire).is_err());
    }
}

#[test]
fn inspector_times_and_sizes_require_safe_integers_in_both_directions() {
    let max = MAX_SAFE_INTEGER as i64;
    for sign in [-1, 1] {
        let wire = json!({"run_id":"r","thread_id":"t","node_id":"n","adapter":{"slot":"codex"},
            "title":"task","workspace_path":null,"status":"completed","report":null,"pending_question":null,
            "created_at_ms":sign*max,"updated_at_ms":sign*max,"finished_at_ms":sign*max});
        let run = from_value::<BotWorkerRunItem>(wire.clone()).unwrap();
        assert_eq!(to_value(&run).unwrap(), wire);
        for field in ["created_at_ms", "updated_at_ms", "finished_at_ms"] {
            let mut bad = wire.clone();
            let mut item = run.clone();
            let value = sign * (max + 1);
            bad[field] = json!(value);
            match field {
                "created_at_ms" => item.created_at_ms = value,
                "updated_at_ms" => item.updated_at_ms = value,
                _ => item.finished_at_ms = Some(value),
            }
            assert!(from_value::<BotWorkerRunItem>(bad).is_err());
            assert!(to_value(item).is_err());
        }
    }
    macro_rules! check_size {
        ($ty:ty, $data:expr) => {{
            let mut wire = $data;
            wire["size_bytes"] = json!(MAX_SAFE_INTEGER);
            let mut item = from_value::<$ty>(wire.clone()).unwrap();
            assert_eq!(to_value(&item).unwrap(), wire);
            item.size_bytes += 1;
            wire["size_bytes"] = json!(MAX_SAFE_INTEGER + 1);
            assert!(from_value::<$ty>(wire).is_err());
            assert!(to_value(item).is_err());
        }};
    }
    check_size!(
        BotMindFileEntry,
        json!({"kind":"soul","path":"SOUL.md","editable":true})
    );
    check_size!(
        WorkspaceDirEntry,
        json!({"kind":"file","name":"x","relative_path":"x","ignored":false})
    );
    check_size!(
        WorkspaceReadFileResult,
        json!({"mount_id":"m","relative_path":"x","content":"x","truncated":true,"is_binary":false})
    );
}
