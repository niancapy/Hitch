use hitchd_protocol::*;
use serde_json::{from_value, json, to_value};

#[test]
fn m5_safe_integers_checked_on_send_and_receive() {
    let max_u64 = MAX_SAFE_INTEGER;
    let max_i64 = MAX_SAFE_INTEGER as i64;
    let min_i64 = -(MAX_SAFE_INTEGER as i64);

    // MountLease & MountLeaseVerifyResult
    let mut lease = MountLease {
        mount_id: MountId("m".into()),
        holder_run_id: RunId("r".into()),
        holder_node_id: NodeId("n".into()),
        lease_epoch: max_u64,
        expires_at_ms: min_i64,
    };
    let mut wire = to_value(&lease).unwrap();
    assert_eq!(from_value::<MountLease>(wire.clone()).unwrap(), lease);
    lease.lease_epoch = max_u64 + 1;
    assert!(to_value(&lease).is_err());
    wire["lease_epoch"] = json!(max_u64 + 1);
    assert!(from_value::<MountLease>(wire.clone()).is_err());
    lease.lease_epoch = 1;
    lease.expires_at_ms = max_i64 + 1;
    assert!(to_value(&lease).is_err());
    wire["lease_epoch"] = json!(1);
    wire["expires_at_ms"] = json!(min_i64 - 1);
    assert!(from_value::<MountLease>(wire).is_err());

    let mut verify = MountLeaseVerifyResult {
        valid: true,
        current_epoch: Some(max_u64),
        holder_run_id: Some(RunId("r".into())),
    };
    let mut wire = to_value(&verify).unwrap();
    assert_eq!(
        from_value::<MountLeaseVerifyResult>(wire.clone()).unwrap(),
        verify
    );
    verify.current_epoch = Some(u64::MAX);
    assert!(to_value(&verify).is_err());
    wire["current_epoch"] = json!(max_u64 + 1);
    assert!(from_value::<MountLeaseVerifyResult>(wire).is_err());

    // MountLeaseAcquireParams / Renew / Release / Verify
    for mut params in [
        json!({"mount_id":"m","run_id":"r","holder_node_id":"n","ttl_ms":max_i64}),
        json!({"mount_id":"m","run_id":"r","holder_node_id":"n","ttl_ms":min_i64}),
    ] {
        let parsed: MountLeaseAcquireParams = from_value(params.clone()).unwrap();
        assert_eq!(to_value(&parsed).unwrap(), params);
        params["ttl_ms"] = json!(max_i64 + 1);
        assert!(from_value::<MountLeaseAcquireParams>(params).is_err());
    }
    let mut renew = MountLeaseRenewParams {
        target_node_id: Some(NodeId("n".into())),
        mount_id: MountId("m".into()),
        run_id: RunId("r".into()),
        lease_epoch: max_u64,
        ttl_ms: max_i64,
    };
    assert!(to_value(&renew).is_ok());
    renew.lease_epoch += 1;
    assert!(to_value(&renew).is_err());

    // BotRecord & BotCapabilityToken
    let mut bot = BotRecord {
        bot_id: BotId("b".into()),
        name: "Ops".into(),
        host_node_id: NodeId("n".into()),
        visible_nodes: vec![NodeId("n".into())],
        default_profile: ProfileId("p".into()),
        soul_sha256: Some("a".repeat(64)),
        memory_sha256: None,
        home_thread_id: Some(ThreadId("t".into())),
        sleep_status: BotSleepStatus::Sleeping,
        last_active_at_ms: max_i64,
        last_hlc_key: "1".into(),
        deleted: false,
    };
    let mut wire = to_value(&bot).unwrap();
    assert_eq!(from_value::<BotRecord>(wire.clone()).unwrap(), bot);
    bot.last_active_at_ms = min_i64 - 1;
    assert!(to_value(&bot).is_err());
    wire["last_active_at_ms"] = json!(max_i64 + 1);
    assert!(from_value::<BotRecord>(wire).is_err());

    let mut token = BotCapabilityToken {
        token_id: "tok".into(),
        bot_id: BotId("b".into()),
        issuer_node_id: NodeId("n".into()),
        visible_nodes: vec![NodeId("n".into())],
        allowed_profiles: vec![ProfileId("p".into())],
        allowed_mount_ids: vec![MountId("m1".into())],
        issued_at_ms: min_i64,
        expires_at_ms: max_i64,
        signature_hex: "ab".repeat(64),
    };
    let mut wire = to_value(&token).unwrap();
    assert_eq!(
        from_value::<BotCapabilityToken>(wire.clone()).unwrap(),
        token
    );
    // Legacy token JSON without allowed_mount_ids defaults to empty Vec.
    let mut legacy_token_wire = wire.clone();
    legacy_token_wire
        .as_object_mut()
        .unwrap()
        .remove("allowed_mount_ids");
    let decoded_legacy: BotCapabilityToken = from_value(legacy_token_wire).unwrap();
    assert!(decoded_legacy.allowed_mount_ids.is_empty());
    token.issued_at_ms = i64::MIN;
    assert!(to_value(&token).is_err());
    wire["expires_at_ms"] = json!(max_i64 + 1);
    assert!(from_value::<BotCapabilityToken>(wire).is_err());

    // InboxItem LoopHalted & ReviewReady
    for mut item in [
        json!({"kind":"loop_halted","issue_id":"i","project_id":"p","title":"Fix","auto_retry_count":3,"reason":"gate failed","created_at_ms":max_i64}),
        json!({"kind":"review_ready","issue_id":"i","project_id":"p","title":"Fix","verify_receipt":null,"created_at_ms":min_i64}),
    ] {
        let parsed: InboxItem = from_value(item.clone()).unwrap();
        assert_eq!(to_value(&parsed).unwrap(), item);
        item["created_at_ms"] = json!(max_i64 + 1);
        assert!(from_value::<InboxItem>(item).is_err());
    }
}

#[test]
fn m5_board_issue_update_preserves_null_and_omission_separately() {
    let wire = json!({
        "issue_id": "i-1",
        "parent_issue_id": null,
        "title": "Updated",
        "target_mount_id": "m-1",
        "assigned_profile": null
    });
    let parsed: BoardIssueUpdateParams = from_value(wire.clone()).unwrap();
    assert_eq!(parsed.parent_issue_id, Some(None));
    assert_eq!(parsed.title.as_deref(), Some("Updated"));
    assert_eq!(parsed.description_md, None);
    assert_eq!(parsed.target_mount_id, Some(Some(MountId("m-1".into()))));
    assert_eq!(parsed.blocked_by, None);
    assert_eq!(parsed.assigned_profile, Some(None));
    assert_eq!(to_value(&parsed).unwrap(), wire);
}

#[test]
fn m5_rpc_requests_and_events_round_trip() {
    let _: BoardColumn = BoardColumnState::InReview;
    let _: MountStrategy = WorkspaceStrategyKind::InPlaceExclusive;
    let _: TakeoverAutonomyMode = AutonomyMode::Supervised;

    for (method, params) in [
        ("project.list", json!({})),
        ("project.get", json!({"project_id":"p"})),
        (
            "project.upsert",
            json!({"project_id":"p","name":"Hitch","conventions_path":"AGENTS.md","max_auto_cycles":3,"verify_commands":["cargo test"]}),
        ),
        ("project.delete", json!({"project_id":"p"})),
        ("mount.list", json!({})),
        ("mount.list", json!({"project_id":"p"})),
        (
            "mount.upsert",
            json!({"mount_id":"m","project_id":"p","node_id":"n","role":"primary-dev","local_path":"/repo","strategy_kind":"git_worktree","worktree_include":[".env"],"setup_commands":["pnpm i"],"verify_commands":["cargo test"]}),
        ),
        ("mount.delete", json!({"mount_id":"m"})),
        (
            "mount.lease_acquire",
            json!({"target_node_id":"n","mount_id":"m","run_id":"r","holder_node_id":"h","ttl_ms":60000}),
        ),
        (
            "mount.lease_renew",
            json!({"mount_id":"m","run_id":"r","lease_epoch":2,"ttl_ms":60000}),
        ),
        (
            "mount.lease_release",
            json!({"mount_id":"m","run_id":"r","lease_epoch":2}),
        ),
        (
            "mount.lease_verify",
            json!({"mount_id":"m","run_id":"r","lease_epoch":2}),
        ),
        ("board.issue_list", json!({})),
        (
            "board.issue_list",
            json!({"project_id":"p","column_state":"in_progress"}),
        ),
        ("board.issue_get", json!({"issue_id":"i"})),
        (
            "board.issue_create",
            json!({"project_id":"p","issue_id":"i","parent_issue_id":null,"title":"Task","description_md":"Do it","column_state":"todo","target_mount_id":"m","blocked_by":[],"assigned_profile":"prof"}),
        ),
        (
            "board.issue_update",
            json!({"issue_id":"i","title":"Renamed","assigned_profile":null}),
        ),
        (
            "board.issue_move",
            json!({"issue_id":"i","target_column":"in_review","bypass_gate_by_human":false,"reason":"ready"}),
        ),
        ("board.issue_delete", json!({"issue_id":"i"})),
        ("board.comment_list", json!({"issue_id":"i"})),
        (
            "board.comment_add",
            json!({"issue_id":"i","author_kind":"human","author_id":"owner","is_steer":true,"body_md":"fix edge case","artifact_ids":["a1"]}),
        ),
        ("board.verify_run", json!({"issue_id":"i"})),
        ("bot.list", json!({})),
        ("bot.get", json!({"bot_id":"b"})),
        (
            "bot.upsert",
            json!({"bot_id":"b","name":"Keeper","host_node_id":"n","visible_nodes":["n"],"default_profile":"prof","home_thread_id":null}),
        ),
        ("bot.delete", json!({"bot_id":"b"})),
        ("bot.mind_get", json!({"bot_id":"b"})),
        (
            "bot.mind_put",
            json!({"bot_id":"b","soul_md":"# Soul","memory_md":"# Memory"}),
        ),
        ("bot.wake", json!({"bot_id":"b"})),
        ("bot.sleep", json!({"bot_id":"b"})),
        ("bot.binding_list", json!({"bot_id":"b"})),
        (
            "bot.binding_upsert",
            json!({
                "binding_id":"bind-1",
                "bot_id":"b",
                "project_id":"p",
                "mount_id":"m",
                "node_id":"n",
                "local_path":"/repo",
                "platform_tag":"linux-x64",
                "role_label":"core-dev",
                "preferred_adapter":{"slot":"codex"},
                "workspace_strategy":"git_worktree",
                "is_primary":true
            }),
        ),
        ("bot.binding_upsert", json!({"bot_id":"b","mount_id":"m"})),
        ("bot.binding_delete", json!({"binding_id":"bind-1"})),
        ("takeover.list", json!({})),
        ("takeover.list", json!({"project_id":"p","bot_id":"b"})),
        (
            "takeover.bind",
            json!({"takeover_id":"tk","project_id":"p","bot_id":"b","role":"maintainer","autonomy_mode":"supervised","allowed_profiles":["prof"]}),
        ),
        ("takeover.unbind", json!({"takeover_id":"tk"})),
    ] {
        let wire = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params});
        let request: JsonRpcRequest = from_value(wire.clone()).unwrap();
        assert_eq!(to_value(&request).unwrap(), wire);
        assert_eq!(
            to_value(from_value::<RpcMethod>(json!(method)).unwrap()).unwrap(),
            method
        );
    }

    let issue = json!({
        "issue_id":"i","project_id":"p","parent_issue_id":null,"title":"Task",
        "description_md":"Body","column_state":"in_review","target_mount_id":"m",
        "blocked_by":[],"assigned_profile":"prof","auto_retry_count":1,
        "verify_receipt":{"mount_id":"m","executed_on_node":"n","git_tree_oid":"a".repeat(40),
            "commands_run":["cargo test"],"exit_code":0,"duration_ms":42,"stderr_tail":null},
        "last_hlc_key":"hlc-1","deleted":false
    });
    let comment = json!({
        "comment_id":"c","issue_id":"i","author_kind":"human","author_id":"u",
        "is_steer":true,"body_md":"hi","artifact_ids":["art"],"created_at_ms":10
    });
    let bot = json!({
        "bot_id":"b","name":"Keeper","host_node_id":"n","visible_nodes":["n"],
        "default_profile":"prof","soul_sha256":null,"memory_sha256":null,
        "home_thread_id":null,"sleep_status":"awake","last_active_at_ms":10,
        "last_hlc_key":"hlc-2","deleted":false
    });
    let takeover = json!({
        "takeover_id":"tk","project_id":"p","bot_id":"b","role":"maintainer",
        "autonomy_mode":"autonomous","allowed_profiles":["prof"],"active":true,
        "last_hlc_key":"hlc-3"
    });

    for (method, params) in [
        (
            "event.board_updated",
            json!({"project_id":"p","issue":issue,"latest_comment":comment}),
        ),
        ("event.bot_updated", bot),
        ("event.takeover_updated", takeover),
        (
            "event.inbox_item",
            json!({"kind":"loop_halted","issue_id":"i","project_id":"p","title":"Task","auto_retry_count":3,"reason":"failed 3x","created_at_ms":99}),
        ),
    ] {
        let wire = json!({"jsonrpc":"2.0","method":method,"params":params});
        let notification: JsonRpcNotification = from_value(wire.clone()).unwrap();
        assert_eq!(to_value(&notification).unwrap(), wire);
    }

    // BotKind and BotDeviceBinding defaults for backward compatibility.
    assert_eq!(BotKind::default(), BotKind::ProjectOwner);
    assert_eq!(to_value(BotKind::ProjectOwner).unwrap(), json!("project_owner"));
    assert_eq!(to_value(BotKind::Assistant).unwrap(), json!("assistant"));
    let legacy_binding: BotDeviceBinding = from_value(json!({
        "binding_id": "bind-legacy",
        "bot_id": "b",
        "mount_id": "m",
        "node_id": "n",
        "local_path": "/repo"
    }))
    .unwrap();
    assert_eq!(legacy_binding.role_label, "dev");
    assert_eq!(
        legacy_binding.workspace_strategy,
        WorkspaceStrategyKind::GitWorktree
    );
    assert!(!legacy_binding.is_primary);
    assert!(!legacy_binding.deleted);
    assert_eq!(legacy_binding.project_id, None);
    assert_eq!(legacy_binding.preferred_adapter, None);
}
