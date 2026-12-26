use async_trait::async_trait;
use hitchd_acp::config::{AgentSlotConfig, HitchHomePaths, NodeLocalConfig};
use hitchd_acp::endpoint::{
    AcpPermissionHandler, AcpPermissionRequest, AcpPermissionResolution, AcpSessionConfig,
    AcpStopReason, AcpTurnEvent,
};
use hitchd_acp::process_cage::OsSandboxPolicy;
use hitchd_acp::registry::NodeAgentRegistry;
use hitchd_acp::scheduling::{
    AcpCompactGuard, AcpReplayBudget, AcpTurnGuardState, COMPACT_AT_RATIO, CompactDecision,
    DEFAULT_CANCEL_GRACE_MS, DEFAULT_REPLY_END_GRACE_MS, MAX_COMPACT_WINDOW,
    MAX_SIDE_CHANNEL_RESULTS, MIN_COMPACT_WINDOW, NO_TOOL_RESULT_RECORDED,
    REPLAY_AGY_MIN_HISTORY_BYTES, REPLAY_AGY_PROMPT_BYTES, REPLAY_DEFAULT_WINDOW,
    REPLAY_PART_CHAR_CAP, REPLAY_WINDOW_SHARE, ReplayBudgetConfig, ReplayRole, ReplayTurnMessage,
    SettledToolCall, ToolResultSideChannel, evaluate_compact_guard, extract_usage_used_tokens,
    is_acp_progress_tick, is_no_output_sentinel, is_reply_usage_update,
    is_whole_no_output_sentinel, parse_compact_window, replay_budget_bytes_for_command,
    settle_dangling_tool_calls, strip_dup_suffix, trim_replay_history,
};
use hitchd_acp::spawn_endpoint;
use hitchd_protocol::{AdapterKind, PermissionMode};
use serde_json::json;
use std::fs;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::tempdir;
use tokio::sync::mpsc;
use tokio::time::timeout;

// ============================================================================
// 1. ACP Heartbeat Progress-Tick Noise Filter (unit + stdio_acp integration)
// ============================================================================

#[test]
fn progress_tick_filter_identifies_pure_heartbeats_and_keeps_meaningful_updates() {
    // Pure heartbeat frames -> true
    for tick in [
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc"}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc", "status": "in_progress"}),
        json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "toolu_01abc",
            "status": "in_progress",
            "kind": "execute",
            "title": "   ",
            "rawInput": {},
            "input": null,
            "content": [],
            "rawOutput": "",
            "output": {}
        }),
        json!({
            "sessionUpdate": "tool_call_update",
            "status": "",
            "title": null,
            "content": []
        }),
    ] {
        assert!(is_acp_progress_tick(&tick), "expected heartbeat: {tick}");
    }

    // Meaningful frames -> false
    for meaningful in [
        json!({"sessionUpdate": "tool_call", "toolCallId": "toolu_01abc"}),
        json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hi"}}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc", "status": "completed"}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc", "status": "failed"}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc", "status": "in_progress", "title": "Running cargo test"}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc", "status": "in_progress", "rawInput": {"command": "ls"}}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc", "status": "in_progress", "input": {"path": "a.rs"}}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc", "status": "in_progress", "content": [{"type": "text", "text": "chunk"}]}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc", "status": "in_progress", "rawOutput": 0}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "toolu_01abc", "status": "in_progress", "output": false}),
        json!("not-an-object"),
    ] {
        assert!(
            !is_acp_progress_tick(&meaningful),
            "expected non-heartbeat: {meaningful}"
        );
    }
}

struct RejectAllHandler;

#[async_trait]
impl AcpPermissionHandler for RejectAllHandler {
    async fn resolve(&self, _req: AcpPermissionRequest) -> AcpPermissionResolution {
        AcpPermissionResolution::RejectOnce { reason: None }
    }
}

const HEARTBEAT_MOCK: &str = r#"
const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const sessionId = 'hb-session';
const update = data => send({ method: 'session/update', params: { sessionId, update: data } });

require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    const { id, method, params } = msg;
    if (method === 'initialize') {
        return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    }
    if (method === 'session/new') {
        return send({ id, result: { sessionId } });
    }
    if (method === 'session/prompt') {
        const scenario = params.prompt[0].text;
        if (scenario === 'quota-with-heartbeats') {
            // Pure heartbeat frames must not emit events or pollute turn.tools count.
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_ghost_1', status: 'in_progress' });
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_ghost_2', title: '', rawInput: {}, content: [], rawOutput: null });
            update({ sessionUpdate: 'tool_call_update', status: 'in_progress' });
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Quota exceeded. Try again in 2 minutes.' } });
            return send({ id, result: { stopReason: 'end_turn' } });
        }
        if (scenario === 'real-tool-with-heartbeats') {
            update({ sessionUpdate: 'tool_call', toolCallId: 'toolu_real', title: 'Read', kind: 'read', rawInput: { path: 'Cargo.toml' } });
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_real', status: 'in_progress' });
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_ghost_3', status: 'in_progress', content: [] });
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_real', status: 'completed' });
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
            return send({ id, result: { stopReason: 'end_turn' } });
        }
        return send({ id, result: { stopReason: 'end_turn' } });
    }
    send({ id, result: {} });
});
"#;

#[tokio::test]
async fn stdio_acp_filters_progress_tick_heartbeats_from_turn_events() {
    let root = tempdir().unwrap();
    fs::write(root.path().join("acp"), HEARTBEAT_MOCK).unwrap();

    let home = HitchHomePaths::new(root.path().join("home"));
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.antigravity = AgentSlotConfig {
        enabled: true,
        binary_path: Some("node".into()),
        ..Default::default()
    };
    let registry = NodeAgentRegistry::new(home, config);
    let session_cfg = AcpSessionConfig {
        adapter: AdapterKind::Antigravity,
        workspace_root: root.path().to_path_buf(),
        permission_mode: PermissionMode::Ask,
        is_trusted_worktree: true,
        model: None,
        effort: None,
        extra_args: vec![],
        os_sandbox: OsSandboxPolicy::Disabled,
        mcp_servers: vec![],
    };

    let mut endpoint = timeout(
        Duration::from_secs(10),
        spawn_endpoint(&registry, session_cfg, Arc::new(RejectAllHandler)),
    )
    .await
    .unwrap()
    .unwrap();

    // Turn 1: Heartbeat ticks during a zero-tool Antigravity quota turn must be dropped
    // completely (no tool events, and turn.tools remains empty so QuotaExhausted triggers).
    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let res1 = timeout(
        Duration::from_secs(10),
        endpoint.prompt("quota-with-heartbeats", Some(tx1)),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(matches!(
        res1.stop_reason,
        AcpStopReason::QuotaExhausted {
            reset_at_ms: Some(_),
            ..
        }
    ));
    let mut events1 = Vec::new();
    while let Ok(ev) = rx1.try_recv() {
        events1.push(ev);
    }
    assert!(
        !events1.iter().any(|ev| matches!(
            ev,
            AcpTurnEvent::ToolCallStarted { .. } | AcpTurnEvent::ToolCallCompleted { .. }
        )),
        "pure heartbeats leaked into turn events: {events1:?}"
    );

    // Turn 2: Real tool call interleaved with heartbeats still emits start + completion
    // (including a completed frame with empty output), while ghost heartbeat is dropped.
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let res2 = timeout(
        Duration::from_secs(10),
        endpoint.prompt("real-tool-with-heartbeats", Some(tx2)),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(res2.stop_reason, AcpStopReason::EndTurn);
    assert_eq!(res2.final_text, "done");
    let mut events2 = Vec::new();
    while let Ok(ev) = rx2.try_recv() {
        events2.push(ev);
    }
    let started: Vec<&str> = events2
        .iter()
        .filter_map(|ev| match ev {
            AcpTurnEvent::ToolCallStarted { call_id, .. } => Some(call_id.as_str()),
            _ => None,
        })
        .collect();
    let completed: Vec<&str> = events2
        .iter()
        .filter_map(|ev| match ev {
            AcpTurnEvent::ToolCallCompleted { call_id, .. } => Some(call_id.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(started, vec!["toolu_real"]);
    assert_eq!(completed, vec!["toolu_real"]);

    endpoint.shutdown().await.unwrap();
}

// ============================================================================
// 2. Bounded History Replay Budgeter
// ============================================================================

#[test]
fn replay_budget_constants_and_command_budgets() {
    assert!((REPLAY_WINDOW_SHARE - 0.25).abs() < f64::EPSILON);
    assert_eq!(REPLAY_DEFAULT_WINDOW, 200_000);
    assert_eq!(REPLAY_PART_CHAR_CAP, 8_000);
    assert_eq!(REPLAY_AGY_PROMPT_BYTES, 160_000);
    assert_eq!(REPLAY_AGY_MIN_HISTORY_BYTES, 16_000);

    assert_eq!(replay_budget_bytes_for_command("agy", 0), Some(160_000));
    assert_eq!(
        replay_budget_bytes_for_command("agy-acp", 20_000),
        Some(140_000)
    );
    assert_eq!(
        replay_budget_bytes_for_command(r"C:\Program Files\Hitch\AGY.EXE", 150_000),
        Some(16_000)
    );
    assert_eq!(
        replay_budget_bytes_for_command("/usr/local/bin/agy-acp", 500_000),
        Some(16_000)
    );
    assert_eq!(
        replay_budget_bytes_for_command("agy-acp.cmd", 10_000),
        Some(150_000)
    );
    assert_eq!(replay_budget_bytes_for_command("claude", 0), None);
    assert_eq!(replay_budget_bytes_for_command("codex-acp", 0), None);
    assert_eq!(replay_budget_bytes_for_command("my-agy-wrapper", 0), None);
    assert_eq!(replay_budget_bytes_for_command("   ", 0), None);
}

#[test]
fn replay_budget_leaves_in_budget_history_untouched() {
    let history = vec![
        ReplayTurnMessage::user("first question"),
        ReplayTurnMessage::assistant("first answer"),
        ReplayTurnMessage::user("latest question"),
    ];
    let budget = AcpReplayBudget::new(ReplayBudgetConfig::default());
    assert_eq!(budget.token_budget(), 50_000);

    let trimmed = budget.trim(&history);
    assert!(!trimmed.changed);
    assert_eq!(trimmed.omitted_messages, 0);
    assert_eq!(trimmed.clipped_parts, 0);
    assert_eq!(trimmed.messages, history);
}

#[test]
fn replay_budget_clips_older_multibyte_utf8_parts_before_omitting_turns() {
    // 100 CJK + emoji characters (> 300 bytes) in an older tool output.
    let multibyte_blob: String = "你好🦀世界🔥".repeat(25); // 150 chars
    let latest_user = "最新的用户问题必须完整保留";
    let history = vec![
        ReplayTurnMessage::user("old question"),
        ReplayTurnMessage::tool(multibyte_blob),
        ReplayTurnMessage::assistant("old summary"),
        ReplayTurnMessage::user(latest_user),
    ];

    // Window 280 => token budget 70. Original exceeds 70 tokens (150 CJK/emoji chars ~ 150 tokens),
    // but clipping the tool part to 30 chars brings the whole history under 70 tokens!
    let config = ReplayBudgetConfig {
        context_window: 280,
        max_prompt_bytes: None,
        part_char_cap: 30,
    };
    let trimmed = trim_replay_history(&history, &config);

    assert!(trimmed.changed);
    assert_eq!(trimmed.omitted_messages, 0);
    assert_eq!(trimmed.clipped_parts, 1);
    assert_eq!(trimmed.messages.len(), 4);
    assert!(trimmed.messages[1].text.contains("[truncated]"));
    assert!(trimmed.messages[1].text.chars().count() <= 30);
    // Valid UTF-8 by construction & starts with intact prefix.
    assert!(trimmed.messages[1].text.starts_with("你好🦀世界🔥"));
    assert_eq!(trimmed.messages[3].text, latest_user);
}

#[test]
fn replay_budget_omits_on_user_turn_boundaries_and_never_drops_or_mutates_last_user() {
    let huge_last_user = "最终问题🦀".repeat(200); // far larger than cap, token budget, and byte cap
    let history = vec![
        ReplayTurnMessage::assistant("orphan preamble"),
        ReplayTurnMessage::user("turn 1 user"),
        ReplayTurnMessage::tool("x".repeat(500)),
        ReplayTurnMessage::assistant("turn 1 assistant"),
        ReplayTurnMessage::user("turn 2 user"),
        ReplayTurnMessage::assistant("turn 2 assistant"),
        ReplayTurnMessage::user(huge_last_user.clone()),
    ];

    // Tight byte budget forces dropping orphan + turn 1 + turn 2, yet last User MUST stay verbatim.
    let config = ReplayBudgetConfig {
        context_window: 200,
        max_prompt_bytes: Some(64),
        part_char_cap: 40,
    };
    let trimmed = trim_replay_history(&history, &config);

    assert!(trimmed.changed);
    assert_eq!(trimmed.omitted_messages, 6);
    assert_eq!(trimmed.clipped_parts, 0);
    assert_eq!(trimmed.messages.len(), 1);
    assert_eq!(trimmed.messages[0].role, ReplayRole::User);
    assert_eq!(trimmed.messages[0].text, huge_last_user);

    // Medium budget drops turn 1 cleanly as an atomic User turn while keeping turn 2 + turn 3 intact.
    let history_two_turns = vec![
        ReplayTurnMessage::user("turn 1 user ".repeat(10)),
        ReplayTurnMessage::tool("tool 1 out ".repeat(10)),
        ReplayTurnMessage::assistant("turn 1 assistant ".repeat(10)),
        ReplayTurnMessage::user("turn 2 short"),
        ReplayTurnMessage::assistant("turn 2 reply"),
        ReplayTurnMessage::user("turn 3 latest"),
    ];
    let medium_cfg = ReplayBudgetConfig {
        context_window: 200_000,
        max_prompt_bytes: Some(80),
        part_char_cap: 500,
    };
    let trimmed_medium = trim_replay_history(&history_two_turns, &medium_cfg);
    assert!(trimmed_medium.changed);
    assert_eq!(trimmed_medium.omitted_messages, 3);
    assert_eq!(trimmed_medium.messages.len(), 3);
    assert_eq!(trimmed_medium.messages[0].role, ReplayRole::User);
    assert_eq!(trimmed_medium.messages[0].text, "turn 2 short");
    assert_eq!(trimmed_medium.messages[1].role, ReplayRole::Assistant);
    assert_eq!(trimmed_medium.messages[2].text, "turn 3 latest");
}

// ============================================================================
// 3. Proactive Context Compaction Guard
// ============================================================================

#[test]
fn compact_window_parser_handles_units_underscores_and_bounds() {
    assert!((COMPACT_AT_RATIO - 0.90).abs() < f64::EPSILON);
    assert_eq!(MIN_COMPACT_WINDOW, 1_000);
    assert_eq!(MAX_COMPACT_WINDOW, 10_000_000);

    assert_eq!(parse_compact_window("200k"), Some(200_000));
    assert_eq!(parse_compact_window("200K"), Some(200_000));
    assert_eq!(parse_compact_window("1M"), Some(1_000_000));
    assert_eq!(parse_compact_window("256_000"), Some(256_000));
    assert_eq!(parse_compact_window("1.5m"), Some(1_500_000));
    assert_eq!(parse_compact_window(" 1000 "), Some(1_000));
    assert_eq!(parse_compact_window("10_000_000"), Some(10_000_000));
    assert_eq!(parse_compact_window("10M"), Some(10_000_000));

    for invalid in [
        "",
        "   ",
        "0",
        "999",
        "10_000_001",
        "20M",
        "-200k",
        "+200k",
        "NaN",
        "inf",
        "infinity",
        "abc",
        "k",
        "1.2.3k",
        "1e6",
    ] {
        assert_eq!(
            parse_compact_window(invalid),
            None,
            "expected None for {invalid:?}"
        );
    }
}

#[test]
fn compact_guard_extracts_usage_and_enforces_mark_mismatch_and_thresholds() {
    assert_eq!(
        extract_usage_used_tokens(&json!({"sessionUpdate": "usage_update", "used": 0})),
        Some(0)
    );
    assert_eq!(
        extract_usage_used_tokens(
            &json!({"sessionUpdate": "usage_update", "used": 185_000, "size": 200_000})
        ),
        Some(185_000)
    );
    assert_eq!(
        extract_usage_used_tokens(&json!({"sessionUpdate": "agent_message_chunk", "used": 50})),
        None
    );
    assert_eq!(
        extract_usage_used_tokens(&json!({"sessionUpdate": "usage_update", "used": -1})),
        None
    );
    assert_eq!(
        extract_usage_used_tokens(&json!({"sessionUpdate": "usage_update"})),
        None
    );

    let with_both = vec!["/compress".to_owned(), "/compact".to_owned()];
    let with_compress_only = vec!["compress".to_owned()];
    let with_other = vec!["/help".to_owned()];

    // Host compaction mark mismatch ALWAYS triggers DropAndReplay even at 0 tokens.
    assert_eq!(
        evaluate_compact_guard(0, 200_000, &with_both, "mark-v1", "mark-v2"),
        CompactDecision::DropAndReplay
    );

    // Below 90% threshold -> None
    assert_eq!(
        evaluate_compact_guard(179_999, 200_000, &with_both, "m1", "m1"),
        CompactDecision::None
    );

    // Exactly at 90% threshold -> prefers /compact over /compress
    assert_eq!(
        evaluate_compact_guard(180_000, 200_000, &with_both, "m1", "m1"),
        CompactDecision::SendSlashCommand("/compact".into())
    );

    // Falls back to /compress when /compact is absent
    assert_eq!(
        evaluate_compact_guard(190_000, 200_000, &with_compress_only, "m1", "m1"),
        CompactDecision::SendSlashCommand("/compress".into())
    );

    // No advertised compact/compress command -> DropAndReplay
    assert_eq!(
        evaluate_compact_guard(190_000, 200_000, &with_other, "m1", "m1"),
        CompactDecision::DropAndReplay
    );

    // Zero window disables ratio trigger (while mark mismatch still wins above).
    assert_eq!(
        evaluate_compact_guard(999_999, 0, &with_both, "m1", "m1"),
        CompactDecision::None
    );

    // Stateful AcpCompactGuard wrapper
    let guard = AcpCompactGuard::new(200_000, "m1").with_advertised_commands(with_both);
    assert_eq!(
        guard.evaluate_update(
            &json!({"sessionUpdate": "usage_update", "used": 180_000}),
            "m1"
        ),
        CompactDecision::SendSlashCommand("/compact".into())
    );
    assert_eq!(
        guard.evaluate_update(
            &json!({"sessionUpdate": "agent_message_chunk"}),
            "m2"
        ),
        CompactDecision::DropAndReplay
    );
}

// ============================================================================
// 4. TurnGuard: Cancel Grace & EndAtReply Signal Detection
// ============================================================================

#[test]
fn reply_usage_update_filters_task_notification_echoes() {
    assert_eq!(DEFAULT_CANCEL_GRACE_MS, 10_000);
    assert_eq!(DEFAULT_REPLY_END_GRACE_MS, 2_000);

    // Primary reply usage_update with cost object -> true
    assert!(is_reply_usage_update(&json!({
        "sessionUpdate": "usage_update",
        "used": 12_345,
        "cost": { "amount": 0.015, "currency": "USD" }
    })));
    assert!(is_reply_usage_update(&json!({
        "sessionUpdate": "usage_update",
        "cost": { "total": 0.02 },
        "_meta": { "_claude/origin": { "kind": "assistant" } }
    })));

    // Background task-notification echo -> false!
    assert!(!is_reply_usage_update(&json!({
        "sessionUpdate": "usage_update",
        "cost": { "amount": 0.001, "currency": "USD" },
        "_meta": { "_claude/origin": { "kind": "task-notification" } }
    })));

    // Missing or non-object cost, or wrong sessionUpdate -> false
    assert!(!is_reply_usage_update(&json!({
        "sessionUpdate": "usage_update",
        "used": 12_345
    })));
    assert!(!is_reply_usage_update(&json!({
        "sessionUpdate": "usage_update",
        "cost": null
    })));
    assert!(!is_reply_usage_update(&json!({
        "sessionUpdate": "usage_update",
        "cost": 0.05
    })));
    assert!(!is_reply_usage_update(&json!({
        "sessionUpdate": "agent_message_chunk",
        "cost": { "amount": 0.05 }
    })));
}

#[test]
fn turn_guard_state_tracks_in_flight_cancel_grace_and_end_at_reply() {
    let guard = AcpTurnGuardState::new(false);
    let t0 = Instant::now();
    let cancel_grace = Duration::from_millis(DEFAULT_CANCEL_GRACE_MS);
    let reply_grace = Duration::from_millis(DEFAULT_REPLY_END_GRACE_MS);

    assert!(!guard.is_in_flight());
    assert!(!guard.end_at_reply());

    // Calling cancel/reply while idle must not arm grace timers.
    guard.mark_cancel_requested_at(t0);
    guard.note_reply_at(t0);
    assert_eq!(guard.cancel_requested_at(), None);
    assert_eq!(guard.reply_noted_at(), None);

    // Start prompt; test cancel grace window.
    guard.mark_prompt_start();
    assert!(guard.is_in_flight());
    guard.mark_cancel_requested_at(t0);
    // Repeated cancel must NOT push the deadline forward.
    guard.mark_cancel_requested_at(t0 + Duration::from_secs(5));
    assert_eq!(guard.cancel_requested_at(), Some(t0));
    assert!(!guard.cancel_grace_elapsed(t0 + Duration::from_millis(9_999), cancel_grace));
    assert!(guard.cancel_grace_elapsed(t0 + cancel_grace, cancel_grace));

    // When end_at_reply is false, noting a reply never triggers reply_grace_elapsed.
    guard.note_reply_at(t0);
    assert_eq!(guard.reply_noted_at(), Some(t0));
    assert!(!guard.reply_grace_elapsed(t0 + Duration::from_secs(60), reply_grace));

    // Enable end_at_reply: now reply grace triggers cleanly at >= 2s.
    guard.set_end_at_reply(true);
    // Second note_reply_at does not push original timestamp forward.
    guard.note_reply_at(t0 + Duration::from_secs(1));
    assert_eq!(guard.reply_noted_at(), Some(t0));
    assert!(!guard.reply_grace_elapsed(t0 + Duration::from_millis(1_999), reply_grace));
    assert!(guard.reply_grace_elapsed(t0 + reply_grace, reply_grace));

    // Settling prompt clears in_flight and timestamps while retaining end_at_reply config.
    guard.mark_prompt_settled();
    assert!(!guard.is_in_flight());
    assert!(guard.end_at_reply());
    assert_eq!(guard.cancel_requested_at(), None);
    assert_eq!(guard.reply_noted_at(), None);
    assert!(!guard.cancel_grace_elapsed(t0 + Duration::from_secs(100), cancel_grace));
    assert!(!guard.reply_grace_elapsed(t0 + Duration::from_secs(100), reply_grace));

    // Wall-clock convenience methods smoke test.
    guard.mark_prompt_start();
    guard.mark_cancel_requested();
    guard.note_reply();
    assert!(guard.cancel_requested_at().is_some());
    assert!(guard.reply_noted_at().is_some());
}

// ============================================================================
// 5. Bounded LRU Tool Result Side Channel & Dangling Settlement
// ============================================================================

#[test]
fn side_channel_enforces_lru_cap_monotonic_seq_and_dup_id_cleanup() {
    assert_eq!(MAX_SIDE_CHANNEL_RESULTS, 2000);
    assert_eq!(
        NO_TOOL_RESULT_RECORDED,
        "No result was recorded for this tool call (the turn ended before its output reached Hitch)."
    );

    assert_eq!(strip_dup_suffix("tool_1"), "tool_1");
    assert_eq!(strip_dup_suffix("tool_1_dup_1"), "tool_1");
    assert_eq!(strip_dup_suffix("tool_1_dup_12"), "tool_1");
    assert_eq!(strip_dup_suffix("tool_1_dup_1_dup_2"), "tool_1");
    assert_eq!(strip_dup_suffix("tool_1_dup_abc"), "tool_1_dup_abc");
    assert_eq!(strip_dup_suffix("tool_1_dup_"), "tool_1_dup_");

    // LRU cap enforcement at MAX_SIDE_CHANNEL_RESULTS (2000).
    let mut channel = ToolResultSideChannel::new();
    for i in 0..2005usize {
        let seq = channel.record(format!("call_{i}"), json!({"idx": i}), false);
        assert_eq!(seq, (i + 1) as u64);
    }
    assert_eq!(channel.seq(), 2005);
    assert_eq!(channel.len(), MAX_SIDE_CHANNEL_RESULTS);
    for evicted in 0..5 {
        assert!(channel.take(&format!("call_{evicted}")).is_none());
    }
    let kept = channel.take("call_5").expect("call_5 should remain in LRU");
    assert_eq!(kept.output, json!({"idx": 5}));

    // Re-recording an existing key refreshes its recency in LRU order.
    let mut small = ToolResultSideChannel::with_capacity(2);
    small.record("a", json!("a1"), false);
    small.record("b", json!("b1"), false);
    small.record("a", json!("a2"), false); // refreshes "a", making "b" the oldest
    small.record("c", json!("c1"), false); // must evict "b", keep "a" and "c"
    assert!(small.take("b").is_none());
    assert_eq!(small.take("a").unwrap().output, json!("a2"));
    assert_eq!(small.take("c").unwrap().output, json!("c1"));

    // Stale ID cleanup across _dup_N reuse prevents cross-call contamination.
    let mut reuse = ToolResultSideChannel::new();
    reuse.record("toolu_1", json!("stale-output"), false);
    assert!(reuse.delete_stale("toolu_1_dup_2"));
    assert!(reuse.take("toolu_1_dup_2").is_none());
    assert!(reuse.take("toolu_1").is_none());

    // After delete_stale, a fresh result recorded on the wire base ID resolves for _dup_2.
    reuse.record("toolu_1", json!("fresh-output"), false);
    let fresh = reuse.take("toolu_1_dup_2").unwrap();
    assert_eq!(fresh.output, json!("fresh-output"));
    assert!(!fresh.is_error);
}

#[test]
fn settle_dangling_tool_calls_uses_side_channel_first_and_marks_missing_as_error() {
    let mut channel = ToolResultSideChannel::new();
    channel.record("call_ok", json!({"stdout": "hello"}), false);
    channel.record("call_err", json!("boom"), true);

    let pending = vec![
        "call_ok".to_owned(),
        "call_err".to_owned(),
        "call_missing".to_owned(),
    ];
    let settled = settle_dangling_tool_calls(&pending, &mut channel);

    assert_eq!(
        settled,
        vec![
            SettledToolCall {
                tool_call_id: "call_ok".into(),
                output: json!({"stdout": "hello"}),
                is_error: false,
                from_side_channel: true,
            },
            SettledToolCall {
                tool_call_id: "call_err".into(),
                output: json!("boom"),
                is_error: true,
                from_side_channel: true,
            },
            SettledToolCall {
                tool_call_id: "call_missing".into(),
                output: json!(NO_TOOL_RESULT_RECORDED),
                is_error: true,
                from_side_channel: false,
            },
        ]
    );
    assert!(channel.is_empty());
}

// ============================================================================
// 6. Background No-Output Sentinel Detection
// ============================================================================

#[test]
fn no_output_sentinels_cover_multilingual_wrappers_without_swallowing_reports() {
    for sentinel in [
        "no output",
        "No Output.",
        "(no output.)",
        "`NO_OUTPUT`",
        "\"Nothing to report!\"",
        "nothing to report",
        "无输出",
        "【无输出！】",
        "「無輸出」",
        "（没有输出。）",
        "[沒有輸出]",
        "**无内容。**",
        "「出力なし。」",
        "  \n  (出力なし)  \n ",
    ] {
        assert!(
            is_no_output_sentinel(sentinel),
            "expected is_no_output_sentinel=true for {sentinel:?}"
        );
        assert!(
            is_whole_no_output_sentinel(sentinel),
            "expected is_whole_no_output_sentinel=true for {sentinel:?}"
        );
    }

    // Preceding substantive content followed by a trailing sentinel line:
    // is_no_output_sentinel detects the trailing sentinel, while
    // is_whole_no_output_sentinel strictly refuses to swallow the report!
    for report_with_trailing_sentinel in [
        "Checked 3 PRs and deployed v2.\n无输出",
        "All builds green, 0 alerts.\n\nNothing to report.",
        "Synced workspace cleanly.\n「出力なし」",
    ] {
        assert!(
            is_no_output_sentinel(report_with_trailing_sentinel),
            "expected trailing sentinel match for {report_with_trailing_sentinel:?}"
        );
        assert!(
            !is_whole_no_output_sentinel(report_with_trailing_sentinel),
            "must NOT swallow substantive report: {report_with_trailing_sentinel:?}"
        );
    }

    // Inline mentions, empty strings, punctuation-only, or sentinel followed by report -> false for both.
    for non_sentinel in [
        "",
        "   \n\t  ",
        "...",
        "【】",
        "Summary: 无输出",
        "No output from grep means no errors were found.",
        "Checked logs. Nothing to report.",
        "无输出\n但是发现了新的告警",
        "Task completed successfully.",
    ] {
        assert!(
            !is_no_output_sentinel(non_sentinel),
            "expected is_no_output_sentinel=false for {non_sentinel:?}"
        );
        assert!(
            !is_whole_no_output_sentinel(non_sentinel),
            "expected is_whole_no_output_sentinel=false for {non_sentinel:?}"
        );
    }
}
