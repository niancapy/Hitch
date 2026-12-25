//! Read-only observability engine: cross-node distributed `trace_id` waterfall builder
//! and mesh-wide daily resource / quota dashboard aggregator.

use hitchd_mesh::artifacts::{ArtifactError, ArtifactStore, RunArtifact};
use hitchd_protocol::{
    AdapterKind, BoardColumnState, BoardIssue, IssueId, NodeId, QuotaCooldownRecord, ThreadEvent,
    ThreadEventKind, ThreadId, ThreadKind, ThreadStatus, ThreadSummary, TraceId, TurnId,
    WorkerRunStatus, WorkerRunSummary,
};
use hitchd_storage::{SecretRedactor, Storage, StorageError, micros_to_usd, usd_to_micros};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    path::Path,
};

const RECENT_WINDOW_MS: i64 = 24 * 60 * 60 * 1_000;

#[derive(Debug)]
pub enum ObservabilityError {
    Storage(StorageError),
    Artifact(ArtifactError),
    Json(serde_json::Error),
}

impl fmt::Display for ObservabilityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Storage(err) => write!(f, "storage error: {err}"),
            Self::Artifact(err) => write!(f, "artifact error: {err}"),
            Self::Json(err) => write!(f, "serialization error: {err}"),
        }
    }
}

impl std::error::Error for ObservabilityError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Storage(err) => Some(err),
            Self::Artifact(err) => Some(err),
            Self::Json(err) => Some(err),
        }
    }
}

impl From<StorageError> for ObservabilityError {
    fn from(err: StorageError) -> Self {
        Self::Storage(err)
    }
}

impl From<ArtifactError> for ObservabilityError {
    fn from(err: ArtifactError) -> Self {
        Self::Artifact(err)
    }
}

impl From<serde_json::Error> for ObservabilityError {
    fn from(err: serde_json::Error) -> Self {
        Self::Json(err)
    }
}

pub type Result<T> = std::result::Result<T, ObservabilityError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceSpanKind {
    Thread,
    Turn,
    WorkerRun,
    VerifyGate,
    Artifact,
    Handoff,
}

impl TraceSpanKind {
    /// Causal ordering tie-breaker when two spans share an identical `started_at_ms`.
    fn causal_rank(self) -> u8 {
        match self {
            Self::Handoff => 0,
            Self::WorkerRun => 1,
            Self::Thread => 2,
            Self::Turn => 3,
            Self::VerifyGate => 4,
            Self::Artifact => 5,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TraceSpan {
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub node_id: NodeId,
    pub kind: TraceSpanKind,
    pub label: String,
    pub adapter: Option<AdapterKind>,
    pub status: String,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub duration_ms: u64,
    pub detail: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TraceWaterfall {
    pub trace_id: TraceId,
    pub issue_id: Option<IssueId>,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub total_duration_ms: u64,
    pub nodes_involved: Vec<NodeId>,
    pub spans: Vec<TraceSpan>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CostBreakdownEntry {
    pub adapter_slot: String,
    pub provider_name: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_micros: i64,
    pub est_cost_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActiveCooldownEntry {
    pub record: QuotaCooldownRecord,
    pub remaining_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeWorkloadSummary {
    pub total_threads: u32,
    pub active_threads: u32,
    pub awaiting_permission_threads: u32,
    pub total_worker_runs: u32,
    pub active_worker_runs: u32,
    pub completed_worker_runs: u32,
    pub failed_worker_runs: u32,
    pub cancelled_worker_runs: u32,
    pub recent_worker_runs_24h: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeResourceSnapshot {
    pub node_id: NodeId,
    pub display_name: String,
    pub utc_date: String,
    pub captured_at_ms: i64,
    pub online: bool,
    pub daily_cap_micros: i64,
    pub daily_cap_usd: f64,
    pub spent_micros: i64,
    pub spent_usd: f64,
    pub cap_utilization_ratio: Option<f64>,
    pub budget_reached: bool,
    pub cost_entries: Vec<CostBreakdownEntry>,
    pub active_cooldowns: Vec<ActiveCooldownEntry>,
    pub workload: NodeWorkloadSummary,
}

impl NodeResourceSnapshot {
    pub fn is_constrained(&self) -> bool {
        self.budget_reached || !self.active_cooldowns.is_empty()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaAlertKind {
    Cooldown,
    DailyBudgetReached,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaAlertSlot {
    pub node_id: NodeId,
    pub display_name: String,
    pub adapter_slot: String,
    pub adapter: Option<AdapterKind>,
    pub kind: QuotaAlertKind,
    pub remaining_cooldown_ms: Option<u64>,
    pub reset_at_ms: Option<i64>,
    pub spent_micros: Option<i64>,
    pub daily_cap_micros: Option<i64>,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MeshResourceDashboard {
    pub utc_date: String,
    pub total_spent_micros: i64,
    pub total_spent_usd: f64,
    pub total_daily_cap_micros: i64,
    pub total_daily_cap_usd: f64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_node_count: u32,
    pub online_node_count: u32,
    pub constrained_node_count: u32,
    pub alert_slots: Vec<QuotaAlertSlot>,
    pub workload: NodeWorkloadSummary,
    pub nodes: Vec<NodeResourceSnapshot>,
}

/// Resolve the canonical `TraceId` associated with an `IssueId` from local threads.
/// Selects the earliest thread referencing `issue_id` (tie-broken by `thread_id`).
pub fn resolve_trace_id_for_issue(storage: &Storage, issue_id: &IssueId) -> Result<Option<TraceId>> {
    let mut matching: Vec<ThreadSummary> = storage
        .list_threads()?
        .into_iter()
        .filter(|thread| thread.issue_id.as_ref() == Some(issue_id))
        .collect();
    matching.sort_by(|a, b| {
        a.created_at_ms
            .cmp(&b.created_at_ms)
            .then_with(|| a.thread_id.cmp(&b.thread_id))
    });
    Ok(matching.into_iter().next().map(|thread| thread.trace_id))
}

/// Build the local read-only `TraceWaterfall` for a `trace_id` from `Storage`
/// (and optionally `ArtifactStore`), redacting every span field with `SecretRedactor`.
pub fn build_local_trace_waterfall(
    storage: &Storage,
    artifacts: Option<&ArtifactStore<'_>>,
    node_id: &NodeId,
    trace_id: &TraceId,
    redactor: &SecretRedactor,
) -> Result<TraceWaterfall> {
    build_local_waterfall_inner(storage, artifacts, node_id, trace_id, None, redactor)
}

/// Reverse-lookup `trace_id` from `issue_id` and build the local `TraceWaterfall`.
/// Returns `Ok(None)` if neither local threads, `board_issues`, nor artifacts reference `issue_id`.
pub fn build_local_issue_waterfall(
    storage: &Storage,
    artifacts: Option<&ArtifactStore<'_>>,
    node_id: &NodeId,
    issue_id: &IssueId,
    redactor: &SecretRedactor,
) -> Result<Option<TraceWaterfall>> {
    if let Some(trace_id) = resolve_trace_id_for_issue(storage, issue_id)? {
        let waterfall = build_local_waterfall_inner(
            storage,
            artifacts,
            node_id,
            &trace_id,
            Some(issue_id),
            redactor,
        )?;
        return Ok(Some(waterfall));
    }

    let has_issue = storage.get_board_issue(issue_id)?.is_some();
    let has_artifacts = match artifacts {
        Some(store) => !store.list_artifacts(Some(issue_id), None)?.is_empty(),
        None => false,
    };
    if !has_issue && !has_artifacts {
        return Ok(None);
    }

    let fallback_trace = TraceId(format!("issue:{}", issue_id.0));
    let waterfall = build_local_waterfall_inner(
        storage,
        artifacts,
        node_id,
        &fallback_trace,
        Some(issue_id),
        redactor,
    )?;
    Ok(Some(waterfall))
}

/// Merge a local `TraceWaterfall` with remote peer waterfalls sharing the same `trace_id`.
/// Deduplicates spans by `span_id`, ignores mismatched `trace_id`s, sorts strictly by time,
/// and recomputes cross-node `started_at_ms`, `ended_at_ms`, `total_duration_ms`, and `nodes_involved`.
pub fn merge_remote_waterfalls(
    local: TraceWaterfall,
    remotes: Vec<TraceWaterfall>,
) -> TraceWaterfall {
    let target_trace_id = local.trace_id.clone();
    let mut issue_id = local.issue_id.clone();
    let mut merged_spans: BTreeMap<String, TraceSpan> = BTreeMap::new();
    let mut explicit_nodes: BTreeSet<NodeId> = BTreeSet::new();

    let mut ingest = |waterfall: TraceWaterfall| {
        if waterfall.trace_id != target_trace_id {
            return;
        }
        if let Some(candidate_issue) = waterfall.issue_id {
            match &issue_id {
                None => issue_id = Some(candidate_issue),
                Some(current) if candidate_issue < *current => issue_id = Some(candidate_issue),
                Some(_) => {}
            }
        }
        if !waterfall.spans.is_empty() {
            for node in waterfall.nodes_involved {
                explicit_nodes.insert(node);
            }
        }
        for span in waterfall.spans {
            insert_or_prefer_span(&mut merged_spans, span);
        }
    };

    ingest(local);
    for remote in remotes {
        ingest(remote);
    }

    let mut spans: Vec<TraceSpan> = merged_spans.into_values().collect();
    sort_spans(&mut spans);

    for span in &spans {
        explicit_nodes.insert(span.node_id.clone());
    }

    let (started_at_ms, ended_at_ms, total_duration_ms) = compute_time_bounds(&spans);
    TraceWaterfall {
        trace_id: target_trace_id,
        issue_id,
        started_at_ms,
        ended_at_ms,
        total_duration_ms,
        nodes_involved: explicit_nodes.into_iter().collect(),
        spans,
    }
}

/// Build a read-only local resource & quota snapshot for a single node on `utc_date`.
/// Uses fixed-point microdollars (`i64`) to prevent floating-point drift.
pub fn build_local_resource_snapshot(
    storage: &Storage,
    node_id: &NodeId,
    display_name: &str,
    daily_cap_usd: f64,
    utc_date: &str,
    now_ms: i64,
) -> Result<NodeResourceSnapshot> {
    let daily_cap_micros = usd_to_micros(daily_cap_usd)?;
    let (spent_micros, raw_entries) = storage.daily_api_costs(utc_date)?;
    let mut cost_entries = Vec::with_capacity(raw_entries.len());
    for entry in raw_entries {
        let cost_micros = usd_to_micros(entry.est_cost_usd)?;
        cost_entries.push(CostBreakdownEntry {
            adapter_slot: entry.adapter_slot,
            provider_name: entry.provider_name,
            input_tokens: entry.input_tokens,
            output_tokens: entry.output_tokens,
            cost_micros,
            est_cost_usd: micros_to_usd(cost_micros),
        });
    }

    let redactor = SecretRedactor::default();
    let active_cooldowns = storage
        .list_active_quota_cooldowns(node_id, now_ms)?
        .into_iter()
        .map(|mut record| {
            record.reason = redactor.redact_str(&record.reason);
            let remaining_ms = record.reset_at_ms.saturating_sub(now_ms).max(0) as u64;
            ActiveCooldownEntry {
                record,
                remaining_ms,
            }
        })
        .collect();

    let threads = storage.list_threads()?;
    let worker_runs = storage.list_worker_runs()?;
    let workload = summarize_workload(&threads, &worker_runs, now_ms);

    let budget_reached = daily_cap_micros > 0 && spent_micros >= daily_cap_micros;
    let cap_utilization_ratio = (daily_cap_micros > 0)
        .then(|| spent_micros as f64 / daily_cap_micros as f64);

    Ok(NodeResourceSnapshot {
        node_id: node_id.clone(),
        display_name: redactor.redact_str(display_name),
        utc_date: utc_date.to_owned(),
        captured_at_ms: now_ms,
        online: true,
        daily_cap_micros,
        daily_cap_usd: micros_to_usd(daily_cap_micros),
        spent_micros,
        spent_usd: micros_to_usd(spent_micros),
        cap_utilization_ratio,
        budget_reached,
        cost_entries,
        active_cooldowns,
        workload,
    })
}

/// Aggregate resource and quota snapshots from multiple mesh nodes into a unified dashboard.
/// Accumulates costs strictly in fixed-point microdollars (`i64`) so sums are drift-free.
pub fn aggregate_mesh_dashboard(
    snapshots: Vec<NodeResourceSnapshot>,
    utc_date: &str,
) -> MeshResourceDashboard {
    // Deduplicate by node_id (keep the latest snapshot for utc_date).
    let mut by_node: BTreeMap<NodeId, NodeResourceSnapshot> = BTreeMap::new();
    for snapshot in snapshots {
        if snapshot.utc_date != utc_date {
            continue;
        }
        match by_node.get(&snapshot.node_id) {
            Some(existing) if existing.captured_at_ms > snapshot.captured_at_ms => {}
            _ => {
                by_node.insert(snapshot.node_id.clone(), snapshot);
            }
        }
    }

    let nodes: Vec<NodeResourceSnapshot> = by_node.into_values().collect();
    let mut total_spent_micros: i64 = 0;
    let mut total_daily_cap_micros: i64 = 0;
    let mut total_input_tokens: u64 = 0;
    let mut total_output_tokens: u64 = 0;
    let mut online_node_count: u32 = 0;
    let mut constrained_node_count: u32 = 0;
    let mut workload = NodeWorkloadSummary::default();
    let mut alert_slots = Vec::new();

    for node in &nodes {
        total_spent_micros = total_spent_micros.saturating_add(node.spent_micros);
        total_daily_cap_micros = total_daily_cap_micros.saturating_add(node.daily_cap_micros);
        if node.online {
            online_node_count = online_node_count.saturating_add(1);
        }
        if node.is_constrained() {
            constrained_node_count = constrained_node_count.saturating_add(1);
        }

        workload.total_threads = workload
            .total_threads
            .saturating_add(node.workload.total_threads);
        workload.active_threads = workload
            .active_threads
            .saturating_add(node.workload.active_threads);
        workload.awaiting_permission_threads = workload
            .awaiting_permission_threads
            .saturating_add(node.workload.awaiting_permission_threads);
        workload.total_worker_runs = workload
            .total_worker_runs
            .saturating_add(node.workload.total_worker_runs);
        workload.active_worker_runs = workload
            .active_worker_runs
            .saturating_add(node.workload.active_worker_runs);
        workload.completed_worker_runs = workload
            .completed_worker_runs
            .saturating_add(node.workload.completed_worker_runs);
        workload.failed_worker_runs = workload
            .failed_worker_runs
            .saturating_add(node.workload.failed_worker_runs);
        workload.cancelled_worker_runs = workload
            .cancelled_worker_runs
            .saturating_add(node.workload.cancelled_worker_runs);
        workload.recent_worker_runs_24h = workload
            .recent_worker_runs_24h
            .saturating_add(node.workload.recent_worker_runs_24h);

        let mut billed_slots: BTreeSet<String> = BTreeSet::new();
        for entry in &node.cost_entries {
            total_input_tokens = total_input_tokens.saturating_add(entry.input_tokens);
            total_output_tokens = total_output_tokens.saturating_add(entry.output_tokens);
            billed_slots.insert(entry.adapter_slot.clone());
        }

        for cooldown in &node.active_cooldowns {
            alert_slots.push(QuotaAlertSlot {
                node_id: node.node_id.clone(),
                display_name: node.display_name.clone(),
                adapter_slot: adapter_slot_key(&cooldown.record.adapter),
                adapter: Some(cooldown.record.adapter.clone()),
                kind: QuotaAlertKind::Cooldown,
                remaining_cooldown_ms: Some(cooldown.remaining_ms),
                reset_at_ms: Some(cooldown.record.reset_at_ms),
                spent_micros: None,
                daily_cap_micros: None,
                reason: cooldown.record.reason.clone(),
            });
        }

        if node.budget_reached {
            let reason = format!(
                "Daily API budget reached (${:.6} / ${:.6})",
                node.spent_usd, node.daily_cap_usd
            );
            if billed_slots.is_empty() {
                alert_slots.push(QuotaAlertSlot {
                    node_id: node.node_id.clone(),
                    display_name: node.display_name.clone(),
                    adapter_slot: "daily_api_budget".to_owned(),
                    adapter: None,
                    kind: QuotaAlertKind::DailyBudgetReached,
                    remaining_cooldown_ms: None,
                    reset_at_ms: None,
                    spent_micros: Some(node.spent_micros),
                    daily_cap_micros: Some(node.daily_cap_micros),
                    reason,
                });
            } else {
                for slot in billed_slots {
                    alert_slots.push(QuotaAlertSlot {
                        node_id: node.node_id.clone(),
                        display_name: node.display_name.clone(),
                        adapter: parse_adapter_slot_key(&slot),
                        adapter_slot: slot,
                        kind: QuotaAlertKind::DailyBudgetReached,
                        remaining_cooldown_ms: None,
                        reset_at_ms: None,
                        spent_micros: Some(node.spent_micros),
                        daily_cap_micros: Some(node.daily_cap_micros),
                        reason: reason.clone(),
                    });
                }
            }
        }
    }

    alert_slots.sort_by(|a, b| {
        a.node_id
            .cmp(&b.node_id)
            .then_with(|| a.adapter_slot.cmp(&b.adapter_slot))
            .then_with(|| a.kind.cmp(&b.kind))
    });

    MeshResourceDashboard {
        utc_date: utc_date.to_owned(),
        total_spent_micros,
        total_spent_usd: micros_to_usd(total_spent_micros),
        total_daily_cap_micros,
        total_daily_cap_usd: micros_to_usd(total_daily_cap_micros),
        total_input_tokens,
        total_output_tokens,
        total_node_count: nodes.len() as u32,
        online_node_count,
        constrained_node_count,
        alert_slots,
        workload,
        nodes,
    }
}

fn build_local_waterfall_inner(
    storage: &Storage,
    artifacts: Option<&ArtifactStore<'_>>,
    _local_node_id: &NodeId,
    trace_id: &TraceId,
    extra_issue_id: Option<&IssueId>,
    redactor: &SecretRedactor,
) -> Result<TraceWaterfall> {
    let all_threads = storage.list_threads()?;
    let all_runs = storage.list_worker_runs()?;

    let threads_by_id: BTreeMap<ThreadId, ThreadSummary> = all_threads
        .iter()
        .cloned()
        .map(|t| (t.thread_id.clone(), t))
        .collect();

    let mut matched_thread_ids: BTreeSet<ThreadId> = all_threads
        .iter()
        .filter(|t| {
            t.trace_id == *trace_id
                || extra_issue_id.is_some_and(|issue| t.issue_id.as_ref() == Some(issue))
        })
        .map(|t| t.thread_id.clone())
        .collect();

    // Transitive closure over worker_runs linking parent_thread_id <-> thread_id.
    let mut matched_runs: BTreeMap<String, WorkerRunSummary> = BTreeMap::new();
    loop {
        let mut expanded = false;
        for run in &all_runs {
            let related = matched_thread_ids.contains(&run.thread_id)
                || run
                    .parent_thread_id
                    .as_ref()
                    .is_some_and(|parent| matched_thread_ids.contains(parent));
            if related && !matched_runs.contains_key(&run.run_id.0) {
                matched_runs.insert(run.run_id.0.clone(), run.clone());
                if threads_by_id.contains_key(&run.thread_id)
                    && matched_thread_ids.insert(run.thread_id.clone())
                {
                    expanded = true;
                }
            }
        }
        if !expanded {
            break;
        }
    }

    let matched_threads: Vec<ThreadSummary> = matched_thread_ids
        .iter()
        .filter_map(|id| threads_by_id.get(id).cloned())
        .collect();

    // Load any workspace .env secrets before extracting spans so nothing leaks.
    for thread in &matched_threads {
        load_workspace_env_best_effort(thread.workspace_path.as_deref(), redactor);
    }
    for run in matched_runs.values() {
        load_workspace_env_best_effort(run.workspace_path.as_deref(), redactor);
    }

    let mut matched_issue_ids: BTreeSet<IssueId> = BTreeSet::new();
    if let Some(issue) = extra_issue_id {
        matched_issue_ids.insert(issue.clone());
    }
    for thread in &matched_threads {
        if let Some(issue) = &thread.issue_id {
            matched_issue_ids.insert(issue.clone());
        }
    }

    // Map child thread_id -> spawning worker_run_id for parent_span_id attribution.
    let mut run_for_child_thread: BTreeMap<ThreadId, String> = BTreeMap::new();
    for run in matched_runs.values() {
        run_for_child_thread.insert(run.thread_id.clone(), run.run_id.0.clone());
    }

    let mut spans: BTreeMap<String, TraceSpan> = BTreeMap::new();
    let mut thread_end_by_node: BTreeMap<NodeId, (i64, ThreadId)> = BTreeMap::new();
    let mut root_thread_id: Option<ThreadId> = None;

    let mut ordered_threads = matched_threads.clone();
    ordered_threads.sort_by(|a, b| {
        a.created_at_ms
            .cmp(&b.created_at_ms)
            .then_with(|| a.thread_id.cmp(&b.thread_id))
    });
    if let Some(first) = ordered_threads.first() {
        root_thread_id = Some(first.thread_id.clone());
    }

    for thread in &ordered_threads {
        let events = storage.query_events_after(&thread.thread_id, 0, None)?;
        let checkpoints: BTreeMap<TurnId, String> = storage
            .list_turn_checkpoints(&thread.thread_id)?
            .into_iter()
            .map(|cp| (cp.turn_id, cp.git_tree_oid))
            .collect();

        // Detect handoff origin if present in events (e.g. from HandoffEngine).
        let mut handoff_parent: Option<String> = None;
        for event in &events {
            if let Some(from_thread) = detect_handoff_source(event) {
                let handoff_span_id = format!("handoff:{from_thread}->{}", thread.thread_id.0);
                if handoff_parent.is_none() {
                    handoff_parent = Some(handoff_span_id.clone());
                }
                let span = make_redacted_span(
                    TraceSpan {
                        span_id: handoff_span_id,
                        parent_span_id: Some(format!("thread:{from_thread}")),
                        node_id: thread.origin_node_id.clone(),
                        kind: TraceSpanKind::Handoff,
                        label: format!("handoff {from_thread} -> {}", thread.thread_id.0),
                        adapter: Some(thread.adapter.clone()),
                        status: "handed_off".to_owned(),
                        started_at_ms: event.created_at_ms,
                        ended_at_ms: event.created_at_ms,
                        duration_ms: 0,
                        detail: json!({
                            "from_thread_id": from_thread,
                            "to_thread_id": thread.thread_id.0,
                            "turn_id": event.turn_id.0,
                            "seq": event.seq,
                            "payload": event.payload,
                        }),
                    },
                    redactor,
                );
                insert_or_prefer_span(&mut spans, span);
            }
        }

        let first_event_ms = events.first().map(|e| e.created_at_ms);
        let last_event_ms = events.last().map(|e| e.created_at_ms);
        let thread_start = first_event_ms
            .map(|ts| thread.created_at_ms.min(ts))
            .unwrap_or(thread.created_at_ms);
        let thread_end = last_event_ms
            .map(|ts| thread.updated_at_ms.max(ts))
            .unwrap_or(thread.updated_at_ms)
            .max(thread_start);

        match thread_end_by_node.get(&thread.origin_node_id) {
            Some((prev_end, _)) if *prev_end > thread_end => {}
            _ => {
                thread_end_by_node.insert(
                    thread.origin_node_id.clone(),
                    (thread_end, thread.thread_id.clone()),
                );
            }
        }

        let parent_span_id = if let Some(run_id) = run_for_child_thread.get(&thread.thread_id) {
            Some(format!("worker_run:{run_id}"))
        } else {
            handoff_parent
        };

        let thread_span = make_redacted_span(
            TraceSpan {
                span_id: format!("thread:{}", thread.thread_id.0),
                parent_span_id,
                node_id: thread.origin_node_id.clone(),
                kind: TraceSpanKind::Thread,
                label: format!(
                    "thread {} ({})",
                    thread.thread_id.0,
                    thread_kind_label(thread.thread_kind)
                ),
                adapter: Some(thread.adapter.clone()),
                status: thread_status_label(thread.status).to_owned(),
                started_at_ms: thread_start,
                ended_at_ms: thread_end,
                duration_ms: duration_ms(thread_start, thread_end),
                detail: json!({
                    "thread_id": thread.thread_id.0,
                    "thread_kind": thread_kind_label(thread.thread_kind),
                    "project_id": thread.project_id.as_ref().map(|id| &id.0),
                    "issue_id": thread.issue_id.as_ref().map(|id| &id.0),
                    "bot_id": thread.bot_id.as_ref().map(|id| &id.0),
                    "workspace_path": thread.workspace_path,
                    "last_seq": thread.last_seq,
                    "event_count": events.len(),
                }),
            },
            redactor,
        );
        insert_or_prefer_span(&mut spans, thread_span);

        for turn_span in build_turn_spans(thread, &events, &checkpoints, redactor) {
            insert_or_prefer_span(&mut spans, turn_span);
        }
    }

    for run in matched_runs.values() {
        let span = build_worker_run_span(run, redactor);
        insert_or_prefer_span(&mut spans, span);
    }

    for issue_id in &matched_issue_ids {
        if let Some(issue) = storage.get_board_issue(issue_id)? {
            if let Some(span) = build_verify_gate_span(
                &issue,
                &thread_end_by_node,
                root_thread_id.as_ref(),
                redactor,
            ) {
                insert_or_prefer_span(&mut spans, span);
            }
        }
    }

    if let Some(store) = artifacts {
        let mut seen_artifacts: BTreeMap<String, RunArtifact> = BTreeMap::new();
        for issue_id in &matched_issue_ids {
            for artifact in store.list_artifacts(Some(issue_id), None)? {
                seen_artifacts.insert(artifact.artifact_id.0.clone(), artifact);
            }
        }
        for thread_id in &matched_thread_ids {
            for artifact in store.list_artifacts(None, Some(thread_id))? {
                seen_artifacts.insert(artifact.artifact_id.0.clone(), artifact);
            }
        }
        for artifact in seen_artifacts.into_values() {
            let span = build_artifact_span(&artifact, root_thread_id.as_ref(), redactor);
            insert_or_prefer_span(&mut spans, span);
        }
    }

    let mut span_list: Vec<TraceSpan> = spans.into_values().collect();
    sort_spans(&mut span_list);

    let nodes_involved: Vec<NodeId> = span_list
        .iter()
        .map(|s| s.node_id.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let (started_at_ms, ended_at_ms, total_duration_ms) = compute_time_bounds(&span_list);
    let primary_issue_id = extra_issue_id
        .cloned()
        .or_else(|| matched_issue_ids.into_iter().next());

    Ok(TraceWaterfall {
        trace_id: trace_id.clone(),
        issue_id: primary_issue_id,
        started_at_ms,
        ended_at_ms,
        total_duration_ms,
        nodes_involved,
        spans: span_list,
    })
}

fn build_turn_spans(
    thread: &ThreadSummary,
    events: &[ThreadEvent],
    checkpoints: &BTreeMap<TurnId, String>,
    redactor: &SecretRedactor,
) -> Vec<TraceSpan> {
    let mut turn_order: Vec<TurnId> = Vec::new();
    let mut grouped: BTreeMap<TurnId, Vec<&ThreadEvent>> = BTreeMap::new();
    for event in events {
        if !grouped.contains_key(&event.turn_id) {
            turn_order.push(event.turn_id.clone());
        }
        grouped.entry(event.turn_id.clone()).or_default().push(event);
    }

    let mut result = Vec::with_capacity(turn_order.len());
    for turn_id in turn_order {
        let Some(turn_events) = grouped.get(&turn_id) else {
            continue;
        };
        let started_at_ms = turn_events
            .iter()
            .map(|e| e.created_at_ms)
            .min()
            .unwrap_or(thread.created_at_ms);
        let ended_at_ms = turn_events
            .iter()
            .map(|e| e.created_at_ms)
            .max()
            .unwrap_or(started_at_ms)
            .max(started_at_ms);

        let mut milestones = Vec::new();
        let mut delta_count: u64 = 0;
        let mut tool_call_count: u64 = 0;
        let mut approval_count: u64 = 0;
        let mut rollback_count: u64 = 0;
        let mut error_count: u64 = 0;
        let mut has_handoff = false;
        let mut pending_approval = false;
        let mut terminal_status: Option<&'static str> = None;

        for event in turn_events {
            if detect_handoff_source(event).is_some() {
                has_handoff = true;
            }
            match event.event_kind {
                ThreadEventKind::AssistantDelta | ThreadEventKind::ThoughtDelta => {
                    delta_count += 1;
                }
                ThreadEventKind::TurnStarted => {
                    milestones.push(milestone_json(event, "turn_started"));
                }
                ThreadEventKind::UserMessage => {
                    milestones.push(milestone_json(event, "user_message"));
                }
                ThreadEventKind::ToolCall => {
                    tool_call_count += 1;
                    milestones.push(milestone_json(event, "tool_call"));
                }
                ThreadEventKind::ToolResult => {
                    if event.payload.get("is_error").and_then(Value::as_bool) == Some(true) {
                        error_count += 1;
                    }
                    milestones.push(milestone_json(event, "tool_result"));
                }
                ThreadEventKind::PermissionRequested => {
                    approval_count += 1;
                    pending_approval = true;
                    milestones.push(milestone_json(event, "permission_requested"));
                }
                ThreadEventKind::PermissionResolved => {
                    pending_approval = false;
                    milestones.push(milestone_json(event, "permission_resolved"));
                }
                ThreadEventKind::ModelChanged => {
                    milestones.push(milestone_json(event, "model_changed"));
                }
                ThreadEventKind::RolledBack => {
                    rollback_count += 1;
                    terminal_status = Some("rolled_back");
                    milestones.push(milestone_json(event, "rolled_back"));
                }
                ThreadEventKind::TurnCompleted => {
                    if terminal_status.is_none() {
                        terminal_status = Some("completed");
                    }
                    milestones.push(milestone_json(event, "turn_completed"));
                }
                ThreadEventKind::TurnCancelled => {
                    terminal_status = Some("cancelled");
                    milestones.push(milestone_json(event, "turn_cancelled"));
                }
                ThreadEventKind::TurnFailed => {
                    error_count += 1;
                    terminal_status = Some("failed");
                    milestones.push(milestone_json(event, "turn_failed"));
                }
            }
        }

        let status = match terminal_status {
            Some(status) => status,
            None if pending_approval => "awaiting_permission",
            None => "running",
        };

        let seq_start = turn_events.first().map(|e| e.seq).unwrap_or(0);
        let seq_end = turn_events.last().map(|e| e.seq).unwrap_or(seq_start);
        let checkpoint_oid = checkpoints.get(&turn_id).cloned();

        let span = make_redacted_span(
            TraceSpan {
                span_id: format!("turn:{}:{}", thread.thread_id.0, turn_id.0),
                parent_span_id: Some(format!("thread:{}", thread.thread_id.0)),
                node_id: thread.origin_node_id.clone(),
                kind: TraceSpanKind::Turn,
                label: format!("turn {} ({status})", turn_id.0),
                adapter: Some(thread.adapter.clone()),
                status: status.to_owned(),
                started_at_ms,
                ended_at_ms,
                duration_ms: duration_ms(started_at_ms, ended_at_ms),
                detail: json!({
                    "thread_id": thread.thread_id.0,
                    "turn_id": turn_id.0,
                    "seq_start": seq_start,
                    "seq_end": seq_end,
                    "event_count": turn_events.len(),
                    "delta_count": delta_count,
                    "tool_call_count": tool_call_count,
                    "approval_count": approval_count,
                    "rollback_count": rollback_count,
                    "error_count": error_count,
                    "has_handoff": has_handoff,
                    "checkpoint_git_tree_oid": checkpoint_oid,
                    "milestones": milestones,
                }),
            },
            redactor,
        );
        result.push(span);
    }
    result
}

fn milestone_json(event: &ThreadEvent, kind: &str) -> Value {
    json!({
        "seq": event.seq,
        "kind": kind,
        "item_id": event.item_id.as_ref().map(|id| &id.0),
        "created_at_ms": event.created_at_ms,
        "payload": event.payload,
    })
}

fn build_worker_run_span(run: &WorkerRunSummary, redactor: &SecretRedactor) -> TraceSpan {
    let executed_node = run
        .report
        .as_ref()
        .map(|r| r.executed_node_id.clone())
        .unwrap_or_else(|| run.node_id.clone());
    let executed_adapter = run
        .report
        .as_ref()
        .map(|r| r.executed_adapter.clone())
        .unwrap_or_else(|| run.adapter.clone());
    let started_at_ms = run.created_at_ms;
    let ended_at_ms = run
        .report
        .as_ref()
        .and_then(|r| r.finished_at_ms)
        .unwrap_or(run.updated_at_ms)
        .max(started_at_ms);
    let label = match &run.profile_id {
        Some(profile) => format!("worker {} ({})", run.run_id.0, profile.0),
        None => format!("worker {}", run.run_id.0),
    };

    make_redacted_span(
        TraceSpan {
            span_id: format!("worker_run:{}", run.run_id.0),
            parent_span_id: run
                .parent_thread_id
                .as_ref()
                .map(|parent| format!("thread:{}", parent.0)),
            node_id: executed_node,
            kind: TraceSpanKind::WorkerRun,
            label,
            adapter: Some(executed_adapter),
            status: worker_status_label(run.status).to_owned(),
            started_at_ms,
            ended_at_ms,
            duration_ms: duration_ms(started_at_ms, ended_at_ms),
            detail: json!({
                "run_id": run.run_id.0,
                "thread_id": run.thread_id.0,
                "parent_thread_id": run.parent_thread_id.as_ref().map(|id| &id.0),
                "profile_id": run.profile_id.as_ref().map(|id| &id.0),
                "target_node_id": run.node_id.0,
                "depth": run.depth,
                "workspace_path": run.workspace_path,
                "pending_question": run.pending_question,
                "report": run.report,
            }),
        },
        redactor,
    )
}

fn build_verify_gate_span(
    issue: &BoardIssue,
    thread_end_by_node: &BTreeMap<NodeId, (i64, ThreadId)>,
    root_thread_id: Option<&ThreadId>,
    redactor: &SecretRedactor,
) -> Option<TraceSpan> {
    let receipt = issue.verify_receipt.as_ref()?;
    let duration_i64 = i64::try_from(receipt.duration_ms).unwrap_or(i64::MAX);
    let (started_at_ms, ended_at_ms) = if let Some(hlc_ms) = parse_hlc_physical_ms(&issue.last_hlc_key) {
        let ended = hlc_ms;
        let started = ended.saturating_sub(duration_i64);
        (started, ended)
    } else if let Some((node_thread_end, _)) = thread_end_by_node.get(&receipt.executed_on_node) {
        (*node_thread_end, node_thread_end.saturating_add(duration_i64))
    } else if let Some(any_end) = thread_end_by_node.values().map(|(ts, _)| *ts).max() {
        (any_end, any_end.saturating_add(duration_i64))
    } else {
        (0, duration_i64)
    };

    let parent_span_id = thread_end_by_node
        .get(&receipt.executed_on_node)
        .map(|(_, tid)| format!("thread:{}", tid.0))
        .or_else(|| root_thread_id.map(|tid| format!("thread:{}", tid.0)));
    let status = if receipt.exit_code == 0 {
        "passed"
    } else {
        "failed"
    };

    Some(make_redacted_span(
        TraceSpan {
            span_id: format!(
                "verify_gate:{}:{}:{}",
                issue.issue_id.0, receipt.executed_on_node.0, receipt.git_tree_oid
            ),
            parent_span_id,
            node_id: receipt.executed_on_node.clone(),
            kind: TraceSpanKind::VerifyGate,
            label: format!(
                "verify_gate {} (exit {})",
                issue.issue_id.0, receipt.exit_code
            ),
            adapter: None,
            status: status.to_owned(),
            started_at_ms,
            ended_at_ms,
            duration_ms: receipt.duration_ms,
            detail: json!({
                "issue_id": issue.issue_id.0,
                "project_id": issue.project_id.0,
                "issue_title": issue.title,
                "column_state": board_column_label(issue.column_state),
                "auto_retry_count": issue.auto_retry_count,
                "mount_id": receipt.mount_id.0,
                "executed_on_node": receipt.executed_on_node.0,
                "git_tree_oid": receipt.git_tree_oid,
                "commands_run": receipt.commands_run,
                "exit_code": receipt.exit_code,
                "duration_ms": receipt.duration_ms,
                "stderr_tail": receipt.stderr_tail,
            }),
        },
        redactor,
    ))
}

fn build_artifact_span(
    artifact: &RunArtifact,
    root_thread_id: Option<&ThreadId>,
    redactor: &SecretRedactor,
) -> TraceSpan {
    let parent_span_id = artifact
        .thread_id
        .as_ref()
        .map(|tid| format!("thread:{}", tid.0))
        .or_else(|| root_thread_id.map(|tid| format!("thread:{}", tid.0)));

    make_redacted_span(
        TraceSpan {
            span_id: format!("artifact:{}", artifact.artifact_id.0),
            parent_span_id,
            node_id: artifact.origin_node_id.clone(),
            kind: TraceSpanKind::Artifact,
            label: format!("artifact {} ({} bytes)", artifact.file_name, artifact.byte_size),
            adapter: None,
            status: "stored".to_owned(),
            started_at_ms: artifact.created_at_ms,
            ended_at_ms: artifact.created_at_ms,
            duration_ms: 0,
            detail: json!({
                "artifact_id": artifact.artifact_id.0,
                "issue_id": artifact.issue_id.as_ref().map(|id| &id.0),
                "thread_id": artifact.thread_id.as_ref().map(|id| &id.0),
                "origin_node_id": artifact.origin_node_id.0,
                "file_name": artifact.file_name,
                "mime_type": artifact.mime_type,
                "byte_size": artifact.byte_size,
                "sha256_hex": artifact.sha256_hex,
            }),
        },
        redactor,
    )
}

fn make_redacted_span(mut span: TraceSpan, redactor: &SecretRedactor) -> TraceSpan {
    span.label = redactor.redact_str(&span.label);
    span.status = redactor.redact_str(&span.status);
    span.detail = redactor.redact_json(&span.detail);
    span
}

fn detect_handoff_source(event: &ThreadEvent) -> Option<&str> {
    if event.event_kind == ThreadEventKind::UserMessage {
        return event
            .payload
            .get("from_thread_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
    }
    None
}

fn parse_hlc_physical_ms(hlc_key: &str) -> Option<i64> {
    let mut parts = hlc_key.splitn(3, ':');
    let physical_hex = parts.next()?;
    let logical_hex = parts.next()?;
    let _actor = parts.next()?;
    if physical_hex.len() != 16 || logical_hex.len() != 8 {
        return None;
    }
    let physical_ms = u64::from_str_radix(physical_hex, 16).ok()?;
    let _logical = u32::from_str_radix(logical_hex, 16).ok()?;
    if physical_ms == 0 {
        return None;
    }
    i64::try_from(physical_ms).ok()
}

fn insert_or_prefer_span(map: &mut BTreeMap<String, TraceSpan>, candidate: TraceSpan) {
    match map.get(&candidate.span_id) {
        None => {
            map.insert(candidate.span_id.clone(), candidate);
        }
        Some(existing) if existing == &candidate => {}
        Some(existing) => {
            if prefer_candidate(existing, &candidate) {
                map.insert(candidate.span_id.clone(), candidate);
            }
        }
    }
}

fn prefer_candidate(existing: &TraceSpan, candidate: &TraceSpan) -> bool {
    let existing_detail_len = serde_json::to_string(&existing.detail)
        .map(|s| s.len())
        .unwrap_or(0);
    let candidate_detail_len = serde_json::to_string(&candidate.detail)
        .map(|s| s.len())
        .unwrap_or(0);

    let existing_rank = (
        existing.ended_at_ms,
        existing.duration_ms,
        existing.parent_span_id.is_some(),
        existing_detail_len,
    );
    let candidate_rank = (
        candidate.ended_at_ms,
        candidate.duration_ms,
        candidate.parent_span_id.is_some(),
        candidate_detail_len,
    );
    match candidate_rank.cmp(&existing_rank) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => {
            let existing_raw = serde_json::to_string(existing).unwrap_or_default();
            let candidate_raw = serde_json::to_string(candidate).unwrap_or_default();
            candidate_raw > existing_raw
        }
    }
}

fn sort_spans(spans: &mut [TraceSpan]) {
    spans.sort_by(|a, b| {
        a.started_at_ms
            .cmp(&b.started_at_ms)
            .then_with(|| a.kind.causal_rank().cmp(&b.kind.causal_rank()))
            .then_with(|| a.ended_at_ms.cmp(&b.ended_at_ms))
            .then_with(|| a.node_id.cmp(&b.node_id))
            .then_with(|| a.span_id.cmp(&b.span_id))
    });
}

fn compute_time_bounds(spans: &[TraceSpan]) -> (i64, i64, u64) {
    let Some(min_start) = spans.iter().map(|s| s.started_at_ms).min() else {
        return (0, 0, 0);
    };
    let max_end = spans
        .iter()
        .map(|s| s.ended_at_ms)
        .max()
        .unwrap_or(min_start)
        .max(min_start);
    (min_start, max_end, duration_ms(min_start, max_end))
}

fn duration_ms(started_at_ms: i64, ended_at_ms: i64) -> u64 {
    ended_at_ms.saturating_sub(started_at_ms).max(0) as u64
}

fn load_workspace_env_best_effort(workspace: Option<&str>, redactor: &SecretRedactor) {
    if let Some(root) = workspace.map(Path::new) {
        if root.is_dir() {
            let _ = redactor.load_workspace_env_files(root);
        }
    }
}

fn summarize_workload(
    threads: &[ThreadSummary],
    worker_runs: &[WorkerRunSummary],
    now_ms: i64,
) -> NodeWorkloadSummary {
    let mut summary = NodeWorkloadSummary {
        total_threads: threads.len() as u32,
        total_worker_runs: worker_runs.len() as u32,
        ..Default::default()
    };

    for thread in threads {
        match thread.status {
            ThreadStatus::Running => {
                summary.active_threads = summary.active_threads.saturating_add(1);
            }
            ThreadStatus::AwaitingPermission => {
                summary.active_threads = summary.active_threads.saturating_add(1);
                summary.awaiting_permission_threads =
                    summary.awaiting_permission_threads.saturating_add(1);
            }
            ThreadStatus::Idle
            | ThreadStatus::Completed
            | ThreadStatus::Failed
            | ThreadStatus::Cancelled => {}
        }
    }

    let cutoff = now_ms.saturating_sub(RECENT_WINDOW_MS);
    for run in worker_runs {
        match run.status {
            WorkerRunStatus::Queued | WorkerRunStatus::Running | WorkerRunStatus::WaitingReply => {
                summary.active_worker_runs = summary.active_worker_runs.saturating_add(1);
            }
            WorkerRunStatus::Completed => {
                summary.completed_worker_runs = summary.completed_worker_runs.saturating_add(1);
            }
            WorkerRunStatus::Failed => {
                summary.failed_worker_runs = summary.failed_worker_runs.saturating_add(1);
            }
            WorkerRunStatus::Cancelled => {
                summary.cancelled_worker_runs = summary.cancelled_worker_runs.saturating_add(1);
            }
        }
        if run.updated_at_ms >= cutoff && run.updated_at_ms <= now_ms {
            summary.recent_worker_runs_24h = summary.recent_worker_runs_24h.saturating_add(1);
        }
    }

    summary
}

fn adapter_slot_key(adapter: &AdapterKind) -> String {
    match adapter {
        AdapterKind::BuiltinPi => "builtin_pi".to_owned(),
        AdapterKind::SystemPi => "system_pi".to_owned(),
        AdapterKind::Codex => "codex".to_owned(),
        AdapterKind::Antigravity => "antigravity".to_owned(),
        AdapterKind::Claude => "claude".to_owned(),
        AdapterKind::CustomAcp { slot_id } => format!("custom_acp:{slot_id}"),
    }
}

fn parse_adapter_slot_key(slot: &str) -> Option<AdapterKind> {
    match slot {
        "builtin_pi" => Some(AdapterKind::BuiltinPi),
        "system_pi" => Some(AdapterKind::SystemPi),
        "codex" => Some(AdapterKind::Codex),
        "antigravity" => Some(AdapterKind::Antigravity),
        "claude" => Some(AdapterKind::Claude),
        other => other
            .strip_prefix("custom_acp:")
            .map(|slot_id| AdapterKind::CustomAcp {
                slot_id: slot_id.to_owned(),
            })
            .or_else(|| serde_json::from_str::<AdapterKind>(other).ok()),
    }
}

fn thread_kind_label(kind: ThreadKind) -> &'static str {
    match kind {
        ThreadKind::Direct => "direct",
        ThreadKind::BotHome => "bot_home",
        ThreadKind::WorkerRun => "worker_run",
    }
}

fn thread_status_label(status: ThreadStatus) -> &'static str {
    match status {
        ThreadStatus::Idle => "idle",
        ThreadStatus::Running => "running",
        ThreadStatus::AwaitingPermission => "awaiting_permission",
        ThreadStatus::Completed => "completed",
        ThreadStatus::Failed => "failed",
        ThreadStatus::Cancelled => "cancelled",
    }
}

fn worker_status_label(status: WorkerRunStatus) -> &'static str {
    match status {
        WorkerRunStatus::Queued => "queued",
        WorkerRunStatus::Running => "running",
        WorkerRunStatus::WaitingReply => "waiting_reply",
        WorkerRunStatus::Completed => "completed",
        WorkerRunStatus::Failed => "failed",
        WorkerRunStatus::Cancelled => "cancelled",
    }
}

fn board_column_label(column: BoardColumnState) -> &'static str {
    match column {
        BoardColumnState::Backlog => "backlog",
        BoardColumnState::Todo => "todo",
        BoardColumnState::InProgress => "in_progress",
        BoardColumnState::Blocked => "blocked",
        BoardColumnState::InReview => "in_review",
        BoardColumnState::Done => "done",
    }
}
