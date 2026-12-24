use hitchd_protocol::*;
use serde_json::{from_value, json, to_value};

#[test]
fn m4_safe_numbers_and_report_limits_apply_in_both_directions() {
    let mut cost = DailyApiCostEntry {
        adapter_slot: "codex".into(),
        provider_name: "a".into(),
        input_tokens: MAX_SAFE_INTEGER,
        output_tokens: MAX_SAFE_INTEGER,
        est_cost_usd: 0.5,
    };
    let mut wire = to_value(&cost).unwrap();
    assert_eq!(from_value::<DailyApiCostEntry>(wire.clone()).unwrap(), cost);
    wire["output_tokens"] = json!(9007199254740992_u64);
    assert!(from_value::<DailyApiCostEntry>(wire).is_err());
    cost.input_tokens += 1;
    assert!(to_value(cost).is_err());

    let mut wire = json!({
        "run_id":"r","status":"waiting_reply","executed_node_id":"n","executed_adapter":{"slot":"codex"},
        "fallback_used":false,"summary":"é".repeat(4096),"changed_files":vec!["file";128],
        "diff_stats":null,"error_summary":null,"pending_question":{
            "question_id":"q","prompt":"Continue?","created_at_ms":-9007199254740991_i64
        },"truncated":true,"finished_at_ms":9007199254740991_i64
    });
    let mut report: WorkerTaskReport = from_value(wire.clone()).unwrap();
    assert_eq!(to_value(&report).unwrap(), wire);
    for (field, value) in [
        ("summary", json!("é".repeat(4097))),
        ("changed_files", json!(vec!["file"; 129])),
        ("changed_files", json!(["a".repeat(4097)])),
        ("finished_at_ms", json!(-9007199254740992_i64)),
    ] {
        let mut invalid = wire.clone();
        invalid[field] = value;
        assert!(from_value::<WorkerTaskReport>(invalid).is_err(), "{field}");
    }
    wire["pending_question"]["created_at_ms"] = json!(9007199254740992_i64);
    assert!(from_value::<WorkerTaskReport>(wire).is_err());
    report.finished_at_ms = Some(i64::MIN);
    assert!(to_value(&report).is_err());
    report.finished_at_ms = None;
    report.changed_files.push("extra".into());
    assert!(to_value(&report).is_err());
    report.changed_files.clear();
    report.summary.push('!');
    assert!(to_value(report).is_err());
}

#[test]
fn m4_requests_and_notifications_round_trip() {
    let profile = json!({
        "profile_id":"p","name":"Review","description":"","primary_adapter":{"slot":"codex"},
        "default_node_id":null,"default_model":null,"default_effort":null,"system_prompt_prefix":null,
        "fallback_chain":[{"adapter":{"slot":"claude"},"node_id":"n","model":null,"effort":null}],
        "max_turn_budget_usd":1.5,"updated_at_ms":9007199254740991_i64
    });
    for (method, params) in [
        ("profile.list", json!({})),
        ("profile.upsert", profile),
        ("profile.delete", json!({"profile_id":"p"})),
        ("quota.status_get", json!({})),
        (
            "quota.cooldown_clear",
            json!({"target_node_id":"n","adapter":{"slot":"builtin_pi"}}),
        ),
        (
            "arena.create",
            json!({"title":"race","prompt":"fix","source_repo_path":"repo",
            "candidates":[{"profile_id":"p"},{"node_id":"n","adapter":{"slot":"codex"}}]}),
        ),
        ("arena.list", json!({})),
        ("arena.get", json!({"arena_id":"a"})),
        ("arena.adopt", json!({"arena_id":"a","candidate_id":"c"})),
        ("arena.discard", json!({"arena_id":"a"})),
        (
            "thread.handoff",
            json!({"thread_id":"t","target_profile_id":"p"}),
        ),
        (
            "bot.profile_upsert",
            json!({"name":"legacy","adapter":{"slot":"claude"},"model":null,
            "effort":null,"permission_mode":"ask","fallback_chain":[]}),
        ),
    ] {
        let wire = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params});
        let request: JsonRpcRequest = from_value(wire.clone()).unwrap();
        assert_eq!(to_value(request).unwrap(), wire);
        assert_eq!(
            to_value(from_value::<RpcMethod>(json!(method)).unwrap()).unwrap(),
            method
        );
    }
    for (method, params) in [
        (
            "event.quota_updated",
            json!({"node_id":"n","cooldowns":[],"budget":{"node_id":"n",
            "utc_date":"2026-12-24","daily_cap_usd":4.0,"today_spent_usd":0.0,"budget_reached":false,"entries":[]}}),
        ),
        (
            "event.arena_updated",
            json!({"arena_id":"a","title":"race","prompt":"fix","source_repo_path":"repo",
            "base_ref":"main","candidates":[],"adopted_candidate_id":null,"created_at_ms":0,"updated_at_ms":1}),
        ),
    ] {
        let wire = json!({"jsonrpc":"2.0","method":method,"params":params});
        assert_eq!(
            to_value(from_value::<JsonRpcNotification>(wire.clone()).unwrap()).unwrap(),
            wire
        );
    }
}
