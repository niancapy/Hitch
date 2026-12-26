//! ACP scheduling primitives absorbed from Alma's production ACP runtime:
//! 1. Progress-tick heartbeat noise filtering (`is_acp_progress_tick`)
//! 2. Bounded replay history trimming (`AcpReplayBudget`, `trim_replay_history`)
//! 3. Proactive context compaction guard (`AcpCompactGuard`, `evaluate_compact_guard`)
//! 4. Turn cancel/reply-end grace guard (`AcpTurnGuardState`, `is_reply_usage_update`)
//! 5. Bounded LRU tool-result side channel & dangling settlement (`ToolResultSideChannel`)
//! 6. Background no-output sentinel detection (`is_no_output_sentinel`, `is_whole_no_output_sentinel`)

use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

// ============================================================================
// 1. ACP Heartbeat Progress-Tick Noise Filter
// ============================================================================

fn is_empty_json_value(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => true,
        Some(Value::String(text)) => text.trim().is_empty(),
        Some(Value::Array(items)) => items.is_empty(),
        Some(Value::Object(map)) => map.is_empty(),
        Some(Value::Bool(_)) | Some(Value::Number(_)) => false,
    }
}

/// Returns `true` when an ACP `session/update` payload is a pure progress-tick
/// heartbeat (`sessionUpdate == "tool_call_update"`, missing or `"in_progress"`
/// status, and empty `title`, `rawInput`/`input`, `content`, `rawOutput`/`output`).
///
/// Filtering these frames prevents adapters such as Claude Code from emitting
/// ghost `"toolu_01... heartbeat"` tool rows into downstream turn event streams.
pub fn is_acp_progress_tick(update: &Value) -> bool {
    let Some(obj) = update.as_object() else {
        return false;
    };
    if obj.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call_update") {
        return false;
    }
    let status_is_in_progress_or_missing = match obj.get("status") {
        None | Some(Value::Null) => true,
        Some(Value::String(status)) => {
            let trimmed = status.trim();
            trimmed.is_empty() || trimmed.eq_ignore_ascii_case("in_progress")
        }
        Some(_) => false,
    };
    if !status_is_in_progress_or_missing {
        return false;
    }
    is_empty_json_value(obj.get("title"))
        && is_empty_json_value(obj.get("rawInput"))
        && is_empty_json_value(obj.get("input"))
        && is_empty_json_value(obj.get("content"))
        && is_empty_json_value(obj.get("rawOutput"))
        && is_empty_json_value(obj.get("output"))
}

// ============================================================================
// 2. Bounded History Replay Budgeter
// ============================================================================

pub const REPLAY_WINDOW_SHARE: f64 = 0.25;
pub const REPLAY_DEFAULT_WINDOW: usize = 200_000;
pub const REPLAY_PART_CHAR_CAP: usize = 8_000;
pub const REPLAY_AGY_PROMPT_BYTES: usize = 160_000;
pub const REPLAY_AGY_MIN_HISTORY_BYTES: usize = 16_000;

const TRUNCATION_MARKER: &str = "\n...[truncated]";
const TRUNCATION_MARKER_CHARS: usize = 15;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReplayRole {
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayTurnMessage {
    pub role: ReplayRole,
    pub text: String,
}

impl ReplayTurnMessage {
    pub fn new(role: ReplayRole, text: impl Into<String>) -> Self {
        Self {
            role,
            text: text.into(),
        }
    }

    pub fn user(text: impl Into<String>) -> Self {
        Self::new(ReplayRole::User, text)
    }

    pub fn assistant(text: impl Into<String>) -> Self {
        Self::new(ReplayRole::Assistant, text)
    }

    pub fn tool(text: impl Into<String>) -> Self {
        Self::new(ReplayRole::Tool, text)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReplayBudgetConfig {
    pub context_window: usize,
    pub max_prompt_bytes: Option<usize>,
    pub part_char_cap: usize,
}

impl Default for ReplayBudgetConfig {
    fn default() -> Self {
        Self {
            context_window: REPLAY_DEFAULT_WINDOW,
            max_prompt_bytes: None,
            part_char_cap: REPLAY_PART_CHAR_CAP,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayTrimResult {
    pub messages: Vec<ReplayTurnMessage>,
    pub omitted_messages: usize,
    pub clipped_parts: usize,
    pub changed: bool,
}

/// Configurable bounded history replay budgeter for fresh ACP sessions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct AcpReplayBudget {
    config: ReplayBudgetConfig,
}

impl AcpReplayBudget {
    pub fn new(config: ReplayBudgetConfig) -> Self {
        Self { config }
    }

    pub fn config(&self) -> ReplayBudgetConfig {
        self.config
    }

    pub fn token_budget(&self) -> usize {
        effective_token_budget(self.config.context_window)
    }

    pub fn max_prompt_bytes(&self) -> Option<usize> {
        self.config.max_prompt_bytes
    }

    pub fn trim(&self, messages: &[ReplayTurnMessage]) -> ReplayTrimResult {
        trim_replay_history(messages, &self.config)
    }
}

fn effective_token_budget(context_window: usize) -> usize {
    let window = if context_window == 0 {
        REPLAY_DEFAULT_WINDOW
    } else {
        context_window
    };
    (((window as f64) * REPLAY_WINDOW_SHARE).floor() as usize).max(1)
}

#[cfg(test)]
thread_local! {
    static ESTIMATES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[test]
fn wave1_replay_counts_each_weight_once_and_keeps_exact_suffix() {
    let mut history = vec![ReplayTurnMessage::user("old"); 1024];
    history.extend([
        ReplayTurnMessage::user("abc"),
        ReplayTurnMessage::assistant("界界界界"),
        ReplayTurnMessage::user("untouched"),
    ]);
    ESTIMATES.set(0);
    let result = trim_replay_history(
        &history,
        &ReplayBudgetConfig {
            context_window: 24,
            max_prompt_bytes: Some(18),
            part_char_cap: 2,
        },
    );
    assert_eq!(result.omitted_messages, 1024);
    assert_eq!(result.clipped_parts, 2);
    assert_eq!(
        result.messages,
        [
            ReplayTurnMessage::user("ab"),
            ReplayTurnMessage::assistant("界界"),
            ReplayTurnMessage::user("untouched"),
        ]
    );
    assert!(
        ESTIMATES.get() <= 2 * history.len(),
        "{} estimates",
        ESTIMATES.get()
    );
}

/// Conservative CJK-aware token estimate (`~1/3` token per ASCII char, `~1` token
/// per non-ASCII/CJK scalar value).
pub fn estimate_replay_tokens(text: &str) -> usize {
    #[cfg(test)]
    ESTIMATES.set(ESTIMATES.get() + 1);
    if text.is_empty() {
        return 0;
    }
    let units: usize = text
        .chars()
        .map(|ch| if ch.is_ascii() { 1usize } else { 3usize })
        .sum();
    units.div_ceil(3)
}

fn byte_index_at_char(text: &str, char_limit: usize) -> usize {
    if char_limit == 0 {
        return 0;
    }
    text.char_indices()
        .nth(char_limit)
        .map(|(idx, _)| idx)
        .unwrap_or(text.len())
}

fn clip_utf8_text(text: &str, max_chars: usize) -> (String, bool) {
    let char_count = text.chars().count();
    if char_count <= max_chars {
        return (text.to_owned(), false);
    }
    if max_chars == 0 {
        return (String::new(), true);
    }
    if max_chars > TRUNCATION_MARKER_CHARS {
        let keep = max_chars - TRUNCATION_MARKER_CHARS;
        let end = byte_index_at_char(text, keep);
        let mut clipped = String::with_capacity(end + TRUNCATION_MARKER.len());
        clipped.push_str(&text[..end]);
        clipped.push_str(TRUNCATION_MARKER);
        return (clipped, true);
    }
    if char_count > max_chars + TRUNCATION_MARKER_CHARS {
        let end = byte_index_at_char(text, max_chars);
        let mut clipped = String::with_capacity(end + TRUNCATION_MARKER.len());
        clipped.push_str(&text[..end]);
        clipped.push_str(TRUNCATION_MARKER);
        return (clipped, true);
    }
    let end = byte_index_at_char(text, max_chars);
    (text[..end].to_owned(), true)
}

/// Trims replay history to fit within token and optional byte budgets.
///
/// Invariants:
/// - The final `ReplayRole::User` message is **never** modified or dropped.
/// - When over budget, older oversized messages are first clipped at UTF-8
///   character boundaries to `part_char_cap` with a clear truncation marker.
/// - If still over budget, oldest messages are omitted on `User` turn
///   boundaries so role alternation remains valid.
pub fn trim_replay_history(
    messages: &[ReplayTurnMessage],
    config: &ReplayBudgetConfig,
) -> ReplayTrimResult {
    if messages.is_empty() {
        return ReplayTrimResult {
            messages: Vec::new(),
            omitted_messages: 0,
            clipped_parts: 0,
            changed: false,
        };
    }

    let token_budget = effective_token_budget(config.context_window);
    let max_bytes = config.max_prompt_bytes;
    let part_char_cap = if config.part_char_cap == 0 {
        REPLAY_PART_CHAR_CAP
    } else {
        config.part_char_cap
    };

    let mut working: Vec<(ReplayTurnMessage, bool)> =
        messages.iter().cloned().map(|msg| (msg, false)).collect();
    let last_user_idx = working.iter().rposition(|(m, _)| m.role == ReplayRole::User);

    let mut weights: Vec<_> = working
        .iter()
        .map(|(msg, _)| estimate_replay_tokens(&msg.text))
        .collect();
    let mut tokens: usize = weights.iter().sum();
    let mut bytes: usize = working.iter().map(|(msg, _)| msg.text.len()).sum();
    let exceeds_budget = |tokens: usize, bytes: usize| {
        tokens > token_budget || max_bytes.is_some_and(|limit| bytes > limit)
    };
    if !exceeds_budget(tokens, bytes) {
        return ReplayTrimResult {
            messages: working.into_iter().map(|(m, _)| m).collect(),
            omitted_messages: 0,
            clipped_parts: 0,
            changed: false,
        };
    }

    // Phase 1: clip oversized parts on non-protected messages along UTF-8 boundaries.
    for (idx, (msg, clipped)) in working.iter_mut().enumerate() {
        if Some(idx) == last_user_idx {
            continue;
        }
        let (next_text, did_clip) = clip_utf8_text(&msg.text, part_char_cap);
        if did_clip {
            let weight = estimate_replay_tokens(&next_text);
            tokens = tokens - weights[idx] + weight;
            weights[idx] = weight;
            bytes = bytes - msg.text.len() + next_text.len();
            msg.text = next_text;
            *clipped = true;
        }
    }

    // Phase 2: omit oldest turns on `User` turn boundaries while never dropping
    // the turn containing the final `User` message.
    let mut start_idx = 0usize;
    let mut omitted_messages = 0usize;

    while exceeds_budget(tokens, bytes) {
        let slice = &working[start_idx..];
        let protected_rel = last_user_idx.map(|abs| abs - start_idx);
        let Some(drop_count) = next_omittable_turn_len(slice, protected_rel) else {
            break;
        };
        for idx in start_idx..start_idx + drop_count {
            tokens -= weights[idx];
            bytes -= working[idx].0.text.len();
        }
        start_idx += drop_count;
        omitted_messages += drop_count;
    }

    let kept = &working[start_idx..];
    let clipped_parts = kept.iter().filter(|(_, clipped)| *clipped).count();
    let changed = omitted_messages > 0 || clipped_parts > 0;

    ReplayTrimResult {
        messages: kept.iter().map(|(m, _)| m.clone()).collect(),
        omitted_messages,
        clipped_parts,
        changed,
    }
}

/// Computes how many leading messages belong to the oldest omittable turn.
///
/// Never includes the protected final `User` message index.
fn next_omittable_turn_len(
    slice: &[(ReplayTurnMessage, bool)],
    protected_user_idx: Option<usize>,
) -> Option<usize> {
    if slice.is_empty() {
        return None;
    }
    match protected_user_idx {
        Some(0) => None,
        Some(protected) => {
            // Find the next `User` message after index 0 up to and including `protected`.
            // If index 0 is a leading non-User orphan prefix, drop up to the first User;
            // if index 0 is a User, drop that entire User turn up to the next User.
            let next_user = slice[1..=protected]
                .iter()
                .position(|(m, _)| m.role == ReplayRole::User)
                .map(|offset| offset + 1)
                .unwrap_or(protected);
            (next_user > 0).then_some(next_user)
        }
        None => {
            // Degenerate history without any User message: drop oldest message.
            Some(1)
        }
    }
}

/// Returns the replay prompt byte budget for a CLI command.
///
/// For `agy` and `agy-acp` (regardless of directory prefix or Windows executable
/// suffix), returns `Some(max(REPLAY_AGY_MIN_HISTORY_BYTES, REPLAY_AGY_PROMPT_BYTES - system_prompt_bytes))`.
/// All other commands return `None`.
pub fn replay_budget_bytes_for_command(
    command: &str,
    system_prompt_bytes: usize,
) -> Option<usize> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    let basename = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    let stem = basename
        .strip_suffix(".exe")
        .or_else(|| basename.strip_suffix(".cmd"))
        .or_else(|| basename.strip_suffix(".bat"))
        .unwrap_or(&basename);
    if matches!(stem, "agy" | "agy-acp") {
        Some(
            REPLAY_AGY_PROMPT_BYTES
                .saturating_sub(system_prompt_bytes)
                .max(REPLAY_AGY_MIN_HISTORY_BYTES),
        )
    } else {
        None
    }
}

// ============================================================================
// 3. Proactive Context Compaction Guard
// ============================================================================

pub const COMPACT_AT_RATIO: f64 = 0.90;
pub const MIN_COMPACT_WINDOW: usize = 1_000;
pub const MAX_COMPACT_WINDOW: usize = 10_000_000;

/// Parses a human-friendly context window specification such as `"200k"`,
/// `"200K"`, `"1M"`, `"256_000"`, or `"1.5m"` within
/// `[MIN_COMPACT_WINDOW, MAX_COMPACT_WINDOW]`.
pub fn parse_compact_window(raw: &str) -> Option<usize> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (number_part, multiplier) = match trimmed.as_bytes().last().copied() {
        Some(b'k' | b'K') => (&trimmed[..trimmed.len() - 1], 1_000.0_f64),
        Some(b'm' | b'M') => (&trimmed[..trimmed.len() - 1], 1_000_000.0_f64),
        _ => (trimmed, 1.0_f64),
    };
    let num_trimmed = number_part.trim();
    if num_trimmed.is_empty() {
        return None;
    }
    let mut cleaned = String::with_capacity(num_trimmed.len());
    let mut seen_dot = false;
    let mut seen_digit = false;
    for ch in num_trimmed.chars() {
        match ch {
            '0'..='9' => {
                seen_digit = true;
                cleaned.push(ch);
            }
            '_' => {}
            '.' if !seen_dot => {
                seen_dot = true;
                cleaned.push(ch);
            }
            _ => return None,
        }
    }
    if !seen_digit {
        return None;
    }
    let value: f64 = cleaned.parse().ok()?;
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    let scaled = (value * multiplier).round();
    if !scaled.is_finite()
        || scaled < (MIN_COMPACT_WINDOW as f64)
        || scaled > (MAX_COMPACT_WINDOW as f64)
    {
        return None;
    }
    Some(scaled as usize)
}

/// Extracts `used` token count (including `0`) from a `usage_update` ACP frame.
pub fn extract_usage_used_tokens(update: &Value) -> Option<usize> {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("usage_update") {
        return None;
    }
    let used = update.get("used")?.as_u64()?;
    usize::try_from(used).ok()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompactDecision {
    None,
    SendSlashCommand(String),
    DropAndReplay,
}

fn select_compact_command(advertised_commands: &[String]) -> Option<String> {
    let mut has_compress = false;
    for command in advertised_commands {
        let normalized = command.trim().trim_start_matches('/').to_ascii_lowercase();
        if normalized == "compact" {
            return Some("/compact".to_owned());
        }
        if normalized == "compress" {
            has_compress = true;
        }
    }
    has_compress.then(|| "/compress".to_owned())
}

/// Evaluates whether an ACP session must be compacted or retired and replayed.
///
/// - If `session_compaction_mark != thread_compaction_mark`, the host thread
///   was already compacted externally and the old ACP session holds stale
///   uncompacted state -> immediately returns [`CompactDecision::DropAndReplay`].
/// - Otherwise, if `window_tokens > 0` and `used_tokens >= window_tokens * COMPACT_AT_RATIO`,
///   prefers `/compact` or `/compress` when advertised by the agent, falling
///   back to [`CompactDecision::DropAndReplay`].
pub fn evaluate_compact_guard(
    used_tokens: usize,
    window_tokens: usize,
    advertised_commands: &[String],
    session_compaction_mark: &str,
    thread_compaction_mark: &str,
) -> CompactDecision {
    if session_compaction_mark != thread_compaction_mark {
        return CompactDecision::DropAndReplay;
    }
    if window_tokens == 0 {
        return CompactDecision::None;
    }
    if (used_tokens as f64) >= (window_tokens as f64) * COMPACT_AT_RATIO {
        if let Some(cmd) = select_compact_command(advertised_commands) {
            return CompactDecision::SendSlashCommand(cmd);
        }
        return CompactDecision::DropAndReplay;
    }
    CompactDecision::None
}

/// Stateful helper encapsulating per-session compaction guard configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpCompactGuard {
    window_tokens: usize,
    advertised_commands: Vec<String>,
    session_compaction_mark: String,
}

impl AcpCompactGuard {
    pub fn new(window_tokens: usize, session_compaction_mark: impl Into<String>) -> Self {
        Self {
            window_tokens,
            advertised_commands: Vec::new(),
            session_compaction_mark: session_compaction_mark.into(),
        }
    }

    pub fn with_advertised_commands(mut self, commands: Vec<String>) -> Self {
        self.advertised_commands = commands;
        self
    }

    pub fn window_tokens(&self) -> usize {
        self.window_tokens
    }

    pub fn set_window_tokens(&mut self, window_tokens: usize) {
        self.window_tokens = window_tokens;
    }

    pub fn advertised_commands(&self) -> &[String] {
        &self.advertised_commands
    }

    pub fn set_advertised_commands(&mut self, commands: Vec<String>) {
        self.advertised_commands = commands;
    }

    pub fn session_compaction_mark(&self) -> &str {
        &self.session_compaction_mark
    }

    pub fn set_session_compaction_mark(&mut self, mark: impl Into<String>) {
        self.session_compaction_mark = mark.into();
    }

    pub fn evaluate(&self, used_tokens: usize, thread_compaction_mark: &str) -> CompactDecision {
        evaluate_compact_guard(
            used_tokens,
            self.window_tokens,
            &self.advertised_commands,
            &self.session_compaction_mark,
            thread_compaction_mark,
        )
    }

    pub fn evaluate_update(
        &self,
        update: &Value,
        thread_compaction_mark: &str,
    ) -> CompactDecision {
        if self.session_compaction_mark != thread_compaction_mark {
            return CompactDecision::DropAndReplay;
        }
        let Some(used_tokens) = extract_usage_used_tokens(update) else {
            return CompactDecision::None;
        };
        self.evaluate(used_tokens, thread_compaction_mark)
    }
}

// ============================================================================
// 4. TurnGuard: Cancel Grace & EndAtReply Signal Detection
// ============================================================================

pub const DEFAULT_CANCEL_GRACE_MS: u64 = 10_000;
pub const DEFAULT_REPLY_END_GRACE_MS: u64 = 2_000;

/// Returns `true` when `update` is a primary reply-completion `usage_update`
/// frame carrying a `cost` object and NOT originating from a Claude Code
/// background `task-notification` echo (`_meta._claude/origin.kind`).
pub fn is_reply_usage_update(update: &Value) -> bool {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("usage_update") {
        return false;
    }
    if !update.get("cost").is_some_and(Value::is_object) {
        return false;
    }
    let origin_kind = update
        .get("_meta")
        .and_then(|meta| meta.get("_claude/origin"))
        .and_then(|origin| origin.get("kind"))
        .and_then(Value::as_str);
    !origin_kind.is_some_and(|kind| kind.eq_ignore_ascii_case("task-notification"))
}

#[derive(Debug, Default)]
struct TurnGuardInner {
    in_flight: bool,
    cancel_requested_at: Option<Instant>,
    reply_noted_at: Option<Instant>,
    end_at_reply: bool,
}

/// Lightweight thread-safe turn guard state machine tracking active prompt
/// status, cancel grace deadlines, and `EndAtReply` completion grace windows.
#[derive(Debug, Default)]
pub struct AcpTurnGuardState {
    inner: Mutex<TurnGuardInner>,
}

impl AcpTurnGuardState {
    pub fn new(end_at_reply: bool) -> Self {
        Self {
            inner: Mutex::new(TurnGuardInner {
                in_flight: false,
                cancel_requested_at: None,
                reply_noted_at: None,
                end_at_reply,
            }),
        }
    }

    pub fn set_end_at_reply(&self, enabled: bool) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.end_at_reply = enabled;
    }

    pub fn end_at_reply(&self) -> bool {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.end_at_reply
    }

    pub fn mark_prompt_start(&self) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.in_flight = true;
        inner.cancel_requested_at = None;
        inner.reply_noted_at = None;
    }

    pub fn mark_prompt_settled(&self) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.in_flight = false;
        inner.cancel_requested_at = None;
        inner.reply_noted_at = None;
    }

    pub fn mark_cancel_requested(&self) {
        self.mark_cancel_requested_at(Instant::now());
    }

    pub fn mark_cancel_requested_at(&self, now: Instant) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inner.in_flight {
            inner.cancel_requested_at.get_or_insert(now);
        }
    }

    pub fn note_reply(&self) {
        self.note_reply_at(Instant::now());
    }

    pub fn clear_reply_note(&self) {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .reply_noted_at = None;
    }

    pub fn note_reply_at(&self, now: Instant) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inner.in_flight {
            inner.reply_noted_at.get_or_insert(now);
        }
    }

    pub fn is_in_flight(&self) -> bool {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.in_flight
    }

    pub fn cancel_requested_at(&self) -> Option<Instant> {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.cancel_requested_at
    }

    pub fn reply_noted_at(&self) -> Option<Instant> {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.reply_noted_at
    }

    pub fn cancel_grace_elapsed(&self, now: Instant, grace: Duration) -> bool {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.in_flight
            && inner
                .cancel_requested_at
                .and_then(|at| now.checked_duration_since(at))
                .is_some_and(|elapsed| elapsed >= grace)
    }

    pub fn reply_grace_elapsed(&self, now: Instant, grace: Duration) -> bool {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.in_flight
            && inner.end_at_reply
            && inner
                .reply_noted_at
                .and_then(|at| now.checked_duration_since(at))
                .is_some_and(|elapsed| elapsed >= grace)
    }
}

// ============================================================================
// 5. Bounded LRU Tool Result Side Channel & Dangling Settlement
// ============================================================================

pub const MAX_SIDE_CHANNEL_RESULTS: usize = 2000;
pub const NO_TOOL_RESULT_RECORDED: &str =
    "No result was recorded for this tool call (the turn ended before its output reached Hitch).";

/// Strips trailing deduplication suffixes of the form `_dup_<digits>` so
/// reused wire tool call IDs cannot bleed stale results across invocations.
pub fn strip_dup_suffix(tool_call_id: &str) -> &str {
    let mut current = tool_call_id;
    while let Some(pos) = current.rfind("_dup_") {
        let suffix = &current[pos + 5..];
        if !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()) {
            current = &current[..pos];
        } else {
            break;
        }
    }
    current
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolResultRecord {
    pub output: Value,
    pub is_error: bool,
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SettledToolCall {
    pub tool_call_id: String,
    pub output: Value,
    pub is_error: bool,
    pub from_side_channel: bool,
}

/// Bounded LRU side channel capturing tool call results that arrive out-of-band
/// or before an abnormal turn termination.
#[derive(Debug)]
pub struct ToolResultSideChannel {
    max_entries: usize,
    seq: u64,
    entries: HashMap<String, ToolResultRecord>,
    order: VecDeque<(String, u64)>,
}

impl Default for ToolResultSideChannel {
    fn default() -> Self {
        Self::new()
    }
}

impl ToolResultSideChannel {
    pub fn new() -> Self {
        Self::with_capacity(MAX_SIDE_CHANNEL_RESULTS)
    }

    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            seq: 0,
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    pub fn seq(&self) -> u64 {
        self.seq
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
    }

    /// Records (or refreshes) a tool result, incrementing the monotonic
    /// sequence counter and evicting the least-recently-recorded entries when
    /// capacity is exceeded.
    pub fn record(
        &mut self,
        tool_call_id: impl Into<String>,
        output: Value,
        is_error: bool,
    ) -> u64 {
        let id = tool_call_id.into();
        self.seq = self.seq.saturating_add(1);
        let seq = self.seq;
        self.entries.insert(
            id.clone(),
            ToolResultRecord {
                output,
                is_error,
                seq,
            },
        );
        self.order.push_back((id, seq));
        self.evict_excess();
        self.compact_order_if_needed();
        seq
    }

    /// Consumes a recorded result for `tool_call_id`, falling back to the
    /// `_dup_N`-stripped base ID when an exact match is absent.
    pub fn take(&mut self, tool_call_id: &str) -> Option<ToolResultRecord> {
        if let Some(record) = self.entries.remove(tool_call_id) {
            return Some(record);
        }
        let base = strip_dup_suffix(tool_call_id);
        if base != tool_call_id {
            return self.entries.remove(base);
        }
        None
    }

    /// Clears stale side-channel entries for `tool_call_id` and its
    /// `_dup_N`-stripped base ID so a reused tool ID cannot inherit stale output.
    pub fn delete_stale(&mut self, tool_call_id: &str) -> bool {
        let mut removed = self.entries.remove(tool_call_id).is_some();
        let base = strip_dup_suffix(tool_call_id);
        if base != tool_call_id {
            removed |= self.entries.remove(base).is_some();
        }
        removed
    }

    fn evict_excess(&mut self) {
        while self.entries.len() > self.max_entries {
            let Some((candidate_id, candidate_seq)) = self.order.pop_front() else {
                break;
            };
            if self
                .entries
                .get(&candidate_id)
                .is_some_and(|record| record.seq == candidate_seq)
            {
                self.entries.remove(&candidate_id);
            }
        }
    }

    fn compact_order_if_needed(&mut self) {
        let threshold = self.max_entries.saturating_mul(4).max(64);
        if self.order.len() <= threshold {
            return;
        }
        let entries = &self.entries;
        self.order.retain(|(id, seq)| {
            entries
                .get(id)
                .is_some_and(|record| record.seq == *seq)
        });
    }
}

/// Settles dangling tool calls when a turn terminates abnormally.
///
/// Prefers any result already captured in `side_channel`; otherwise settles the
/// tool call with [`NO_TOOL_RESULT_RECORDED`] and `is_error = true`.
pub fn settle_dangling_tool_calls(
    pending_ids: &[String],
    side_channel: &mut ToolResultSideChannel,
) -> Vec<SettledToolCall> {
    pending_ids
        .iter()
        .map(|id| {
            if let Some(record) = side_channel.take(id) {
                SettledToolCall {
                    tool_call_id: id.clone(),
                    output: record.output,
                    is_error: record.is_error,
                    from_side_channel: true,
                }
            } else {
                SettledToolCall {
                    tool_call_id: id.clone(),
                    output: Value::String(NO_TOOL_RESULT_RECORDED.to_owned()),
                    is_error: true,
                    from_side_channel: false,
                }
            }
        })
        .collect()
}

// ============================================================================
// 6. Background No-Output Sentinel Detection
// ============================================================================

const NO_OUTPUT_SENTINELS: &[&str] = &[
    "no output",
    "nothing to report",
    "无输出",
    "無輸出",
    "没有输出",
    "沒有輸出",
    "无内容",
    "無內容",
    "出力なし",
];

fn is_sentinel_wrapper_char(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '"' | '\''
                | '`'
                | '“'
                | '”'
                | '‘'
                | '’'
                | '「'
                | '」'
                | '『'
                | '』'
                | '《'
                | '》'
                | '('
                | ')'
                | '['
                | ']'
                | '{'
                | '}'
                | '<'
                | '>'
                | '（'
                | '）'
                | '【'
                | '】'
                | '〔'
                | '〕'
                | '.'
                | '!'
                | '?'
                | ','
                | ':'
                | ';'
                | '-'
                | '_'
                | '*'
                | '~'
                | '。'
                | '！'
                | '？'
                | '，'
                | '：'
                | '；'
                | '、'
                | '—'
                | '–'
                | '…'
        )
}

fn normalize_sentinel_candidate(raw: &str) -> String {
    let trimmed = raw.trim_matches(is_sentinel_wrapper_char);
    if trimmed.is_empty() {
        return String::new();
    }
    let mut normalized = String::with_capacity(trimmed.len());
    let mut pending_space = false;
    for ch in trimmed.chars() {
        if ch.is_whitespace() || ch == '_' || ch == '-' {
            pending_space = !normalized.is_empty();
        } else {
            if pending_space {
                normalized.push(' ');
                pending_space = false;
            }
            if ch.is_ascii() {
                normalized.push(ch.to_ascii_lowercase());
            } else {
                normalized.push(ch);
            }
        }
    }
    normalized
}

fn is_exact_sentinel_phrase(candidate: &str) -> bool {
    let normalized = normalize_sentinel_candidate(candidate);
    !normalized.is_empty() && NO_OUTPUT_SENTINELS.contains(&normalized.as_str())
}

/// Returns `true` when `text` is a no-output sentinel or concludes with a
/// standalone no-output sentinel line (English, Simplified/Traditional Chinese,
/// or Japanese, optionally wrapped in common punctuation, brackets, or quotes).
pub fn is_no_output_sentinel(text: &str) -> bool {
    if is_exact_sentinel_phrase(text) {
        return true;
    }
    let Some(last_non_empty) = text.lines().rev().find(|line| !line.trim().is_empty()) else {
        return false;
    };
    is_exact_sentinel_phrase(last_non_empty)
}

/// Strictly returns `true` ONLY when the **entire** message consists of a
/// no-output sentinel with no preceding or trailing substantive content.
///
/// Use this before silently suppressing a background turn reply so genuine
/// reports that happen to conclude with a sentinel line are never swallowed.
pub fn is_whole_no_output_sentinel(text: &str) -> bool {
    let mut non_empty_lines = text.lines().filter(|line| !line.trim().is_empty());
    let Some(only_line) = non_empty_lines.next() else {
        return false;
    };
    if non_empty_lines.next().is_some() {
        return false;
    }
    is_exact_sentinel_phrase(only_line)
}
