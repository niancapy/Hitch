use super::rpc::{RpcResult, internal};
use hitchd_acp::scheduling::{
    AcpReplayBudget, REPLAY_DEFAULT_WINDOW, ReplayBudgetConfig, ReplayRole, ReplayTurnMessage,
    parse_compact_window, replay_budget_bytes_for_command,
};
use hitchd_orchestrator::format_handoff_prompt;
use hitchd_protocol::{
    AdapterKind, HandoffContext, NodeAgentSlotConfig, ThreadEventKind as Kind, ThreadId,
};
use hitchd_storage::{SecretRedactor, Storage};
use serde_json::json;

pub(super) fn window_override(slot: &NodeAgentSlotConfig) -> Option<usize> {
    const WINDOW: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
    slot.extra_env
        .get(WINDOW)
        .cloned()
        .or_else(|| std::env::var(WINDOW).ok())
        .as_deref()
        .and_then(parse_compact_window)
}

pub(super) fn window(configured: Option<usize>, model: Option<&str>) -> usize {
    configured
        .or_else(|| {
            let (_, raw) = model?.strip_suffix(']')?.rsplit_once('[')?;
            parse_compact_window(raw)
        })
        .unwrap_or(REPLAY_DEFAULT_WINDOW)
}

pub(super) fn budget(slot: &NodeAgentSlotConfig, context_window: usize) -> AcpReplayBudget {
    command_budget(&slot.adapter, slot.binary_path.as_deref(), context_window)
}

pub(super) fn command_budget(
    adapter: &AdapterKind,
    binary: Option<&str>,
    context_window: usize,
) -> AcpReplayBudget {
    let command = match binary.filter(|s| !s.trim().is_empty()) {
        Some(path) => path,
        None if *adapter == AdapterKind::Antigravity => "agy",
        None if *adapter == AdapterKind::Omp => "omp",
        None => "",
    };
    AcpReplayBudget::new(ReplayBudgetConfig {
        context_window,
        max_prompt_bytes: replay_budget_bytes_for_command(command, 0),
        ..Default::default()
    })
}

fn trim(budget: AcpReplayBudget, messages: &[ReplayTurnMessage]) -> Vec<ReplayTurnMessage> {
    let result = budget.trim(messages);
    if result.changed {
        eprintln!(
            "hitchd: ACP replay trimmed omitted_messages={} clipped_parts={}",
            result.omitted_messages, result.clipped_parts
        );
    }
    result.messages
}

// The handoff firewall already redacted and selected these fields. Never reload the source transcript.
pub(super) fn handoff(context: &HandoffContext, budget: AcpReplayBudget) -> String {
    let mut context = context.clone();
    let mut history = vec![ReplayTurnMessage::user(&context.goal_summary)];
    history.extend(
        context
            .completed_steps
            .iter()
            .map(ReplayTurnMessage::assistant),
    );
    history.extend(context.touched_files.iter().map(ReplayTurnMessage::tool));
    if let Some(diff) = &context.diff_excerpt {
        history.push(ReplayTurnMessage::tool(diff));
    }
    history.push(ReplayTurnMessage::user(&context.next_instruction));
    let kept = trim(budget, &history);
    if kept.len() == 1 {
        context.goal_summary.clear();
        context.completed_steps.clear();
        context.touched_files.clear();
        context.diff_excerpt = None;
    } else {
        let fields = std::iter::once(&mut context.goal_summary)
            .chain(&mut context.completed_steps)
            .chain(&mut context.touched_files)
            .chain(&mut context.diff_excerpt);
        for (field, message) in fields.zip(kept) {
            *field = message.text;
        }
    }
    format_handoff_prompt(&context)
}

pub(super) fn prompt(
    storage: &Storage,
    redactor: &SecretRedactor,
    thread: &ThreadId,
    room: Option<&str>,
    budget: AcpReplayBudget,
    prefix: &str,
    text: &str,
) -> RpcResult<String> {
    // Only settled dialogue is context. Replaying interrupted instructions would defeat Lody recovery.
    let mut history = Vec::new();
    let mut completed = None;
    let mut minimum_tokens = 0usize;
    let mut cursor = storage
        .get_thread(thread)
        .map_err(internal)?
        .unwrap()
        .last_seq;
    'pages: while cursor > 0 {
        let start = cursor.saturating_sub(128);
        let page = storage
            .query_events_after(thread, start, Some((cursor - start) as usize))
            .map_err(internal)?;
        for event in page.into_iter().rev() {
            if event.seq > cursor || super::groups::room_scope(&event.turn_id) != room {
                continue;
            }
            let before = history.len();
            let payload = event.payload;
            match event.event_kind {
                Kind::RolledBack => {
                    cursor = payload["seq_before_turn"]
                        .as_u64()
                        .ok_or_else(super::rpc::invalid)?;
                    completed = None;
                }
                Kind::TurnCompleted => {
                    completed = Some(event.turn_id);
                    if let Some(reply) = payload["final_text"].as_str().filter(|s| !s.is_empty()) {
                        history.push(ReplayTurnMessage::assistant(reply));
                    }
                }
                _ if completed.as_ref() != Some(&event.turn_id) => {}
                Kind::ToolResult if payload.get("output").is_some() => {
                    let output = &payload["output"];
                    history.push(ReplayTurnMessage::tool(
                        output
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| output.to_string()),
                    ));
                }
                Kind::UserMessage => {
                    if let Some(user) = payload["text"].as_str() {
                        history.push(ReplayTurnMessage::user(user));
                    }
                }
                _ => {}
            }
            // Even after clipping, the suffix alone no longer fits. Stop at a whole turn.
            if before < history.len() {
                let message = history.last().unwrap();
                minimum_tokens += message
                    .text
                    .chars()
                    .take(budget.config().part_char_cap)
                    .count()
                    .div_ceil(3);
                if minimum_tokens > budget.token_budget() && message.role == ReplayRole::User {
                    break 'pages;
                }
            }
        }
        cursor = cursor.min(start);
    }
    // Workspace keys may have rotated since persistence. Mask before clipping or escaping.
    for message in &mut history {
        message.text = redactor.redact_str(&message.text);
    }
    history.reverse();
    history.push(ReplayTurnMessage::user(format!("{prefix}{text}")));
    let mut kept = trim(budget, &history);
    kept.pop();
    if kept.is_empty() {
        return Ok(format!("{prefix}{text}"));
    }
    // Account for JSON escaping and framing without ever clipping serialized JSON.
    for message in &mut kept {
        let role = match message.role {
            ReplayRole::User => "user",
            ReplayRole::Assistant => "assistant",
            ReplayRole::Tool => "tool",
        };
        message.text = json!({"role":role, "text":message.text})
            .to_string()
            .replace('<', "\\u003c");
        message.text.push(',');
    }
    kept.push(ReplayTurnMessage::user(format!(
        "{prefix}<history>\n[]\n</history>\n{text}"
    )));
    let wire_budget = AcpReplayBudget::new(ReplayBudgetConfig {
        part_char_cap: usize::MAX,
        ..budget.config()
    });
    let mut wire = trim(wire_budget, &kept);
    wire.pop();
    if wire.is_empty() {
        return Ok(format!("{prefix}{text}"));
    }
    let mut data: String = wire.into_iter().map(|m| m.text).collect();
    data.pop();
    Ok(format!("{prefix}<history>\n[{data}]\n</history>\n{text}"))
}
