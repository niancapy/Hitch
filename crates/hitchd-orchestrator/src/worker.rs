use crate::{context_firewall::bounded, *};
use async_trait::async_trait;
use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, Storage};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    sync::{Mutex, oneshot, watch},
    task::JoinHandle,
};

#[derive(Clone, Default, Debug)]
pub struct CallerScope {
    pub mind_access_mode: BotMindAccessMode,
    pub depth: u8,
    pub parent_thread_id: Option<ThreadId>,
    pub visible_nodes: Option<Vec<NodeId>>,
    pub bot_id: Option<BotId>,
    pub project_id: Option<ProjectId>,
    pub bot_capability_token: Option<BotCapabilityToken>,
}

impl CallerScope {
    fn visible(&self, node: &NodeId) -> bool {
        self.visible_nodes
            .as_ref()
            .is_none_or(|nodes| nodes.contains(node))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerSpawnRequest {
    pub prompt: String,
    pub profile_id: Option<ProfileId>,
    pub node_id: Option<NodeId>,
    pub adapter: Option<AdapterKind>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub binding_id: Option<BindingId>,
    #[serde(default)]
    pub target_mount_id: Option<MountId>,
    #[serde(default)]
    pub workspace_strategy: Option<WorkspaceStrategyKind>,
}

#[derive(Debug, Clone)]
pub struct WorkerLaunchRequest {
    pub run_id: WorkerRunId,
    pub thread_id: ThreadId,
    pub parent_thread_id: Option<ThreadId>,
    pub profile_id: Option<ProfileId>,
    pub bot_id: Option<BotId>,
    pub project_id: Option<ProjectId>,
    pub bot_capability_token: Option<BotCapabilityToken>,
    pub node_id: NodeId,
    pub adapter: AdapterKind,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub prompt: String,
    pub system_prompt_prefix: Option<String>,
    pub max_turn_budget_usd: Option<f64>,
    pub workspace_path: Option<String>,
    pub target_mount_id: Option<MountId>,
    pub workspace_strategy: Option<WorkspaceStrategyKind>,
    pub depth: u8,
    pub strip_orchestration_mcp: bool,
}

#[derive(Debug)]
pub enum ApiUsage {
    Pending {
        provider_name: String,
        input_tokens: u64,
        output_tokens: u64,
        est_cost_usd: f64,
    },
    /// The execution node has already billed the individual usage events.
    Settled { spent_micros: i64 },
}

#[derive(Debug)]
pub enum WorkerRawOutcome {
    Completed {
        summary: String,
        changed_files: Vec<String>,
        diff_stats: Option<String>,
        api_usage: Option<ApiUsage>,
    },
    QuotaExhausted {
        reset_at_ms: i64,
        reason: String,
        /// None means unknown cost. A free attempt reports Settled with zero.
        api_usage: Option<ApiUsage>,
    },
    Failed {
        error: String,
    },
    Cancelled,
}

#[async_trait]
pub trait OrchestratorBackend: Send + Sync {
    /// Supply only enabled slots. Report probe availability and target-node quota state.
    async fn catalog(&self, visible_nodes: Option<&[NodeId]>) -> Result<Vec<WorkerCatalogEntry>>;
    /// One executor per run, dropped on any terminal result or cancellation.
    fn start_run(&self) -> Box<dyn WorkerExecutor + '_>;
}

#[async_trait]
pub trait WorkerExecutor: Send {
    /// Recheck ensure_enabled, strip orchestration tools and stop the turn on future drop.
    async fn execute_worker_turn(
        &mut self,
        req: WorkerLaunchRequest,
        mailbox: WorkerMailboxHandle,
    ) -> Result<WorkerRawOutcome>;
}

enum Shutdown {
    Legacy,
    Tracked(Option<oneshot::Sender<()>>),
}

struct ActiveRun {
    shutdown: Shutdown,
    task: JoinHandle<()>,
    reply: Option<oneshot::Sender<String>>,
    persistence_error: Option<String>,
}

#[derive(Clone)]
pub struct WorkerOrchestrator {
    pub(crate) storage: Arc<Storage>,
    pub(crate) redactor: SecretRedactor,
    backend: Arc<dyn OrchestratorBackend>,
    daily_cap_usd: f64,
    active: Arc<Mutex<HashMap<WorkerRunId, ActiveRun>>>,
    pub(crate) changes: watch::Sender<()>,
}

pub struct WorkerMailboxHandle {
    service: WorkerOrchestrator,
    run_id: WorkerRunId,
}

impl WorkerMailboxHandle {
    pub async fn ask(&self, prompt: impl Into<String>) -> Result<String> {
        let (tx, rx) = oneshot::channel();
        {
            let mut active = self.service.active.lock().await;
            let entry = active
                .get_mut(&self.run_id)
                .ok_or(OrchestratorError::Invalid("inactive worker"))?;
            let mut run = self.service.load(&self.run_id)?;
            if run.status != WorkerRunStatus::Running {
                return Err(OrchestratorError::Invalid("worker is not running"));
            }
            run.status = WorkerRunStatus::WaitingReply;
            let mut report = report_for(&run);
            report.pending_question = Some(WorkerQuestion {
                question_id: id(),
                prompt: prompt.into(),
                created_at_ms: now_ms(),
            });
            let report = sanitize_task_report(report, &self.service.redactor);
            run.pending_question = report.pending_question.clone();
            run.report = Some(report);
            self.service.save(&mut run)?;
            entry.reply = Some(tx);
        }
        rx.await
            .map_err(|_| OrchestratorError::Invalid("worker cancelled"))
    }
}

fn report_for(run: &WorkerRunSummary) -> WorkerTaskReport {
    WorkerTaskReport {
        run_id: run.run_id.clone(),
        status: run.status,
        executed_node_id: run.node_id.clone(),
        executed_adapter: run.adapter.clone(),
        fallback_used: run.report.as_ref().is_some_and(|r| r.fallback_used),
        summary: String::new(),
        changed_files: vec![],
        diff_stats: None,
        error_summary: None,
        pending_question: None,
        truncated: false,
        finished_at_ms: None,
    }
}

pub(crate) struct Plan {
    pub target: ResolvedCandidate,
    pub fallbacks: Vec<ResolvedCandidate>,
    pub profile: Option<WorkerProfile>,
    pub request: WorkerSpawnRequest,
}

impl WorkerOrchestrator {
    pub fn new(
        storage: Arc<Storage>,
        backend: Arc<dyn OrchestratorBackend>,
        redactor: SecretRedactor,
        daily_cap_usd: f64,
    ) -> Self {
        Self {
            storage,
            backend,
            redactor,
            daily_cap_usd,
            active: Default::default(),
            changes: watch::channel(()).0,
        }
    }

    pub fn notify_change(&self) {
        self.changes.send_replace(());
    }

    /// Register before polling the executor so cancellation can never miss a new process.
    pub async fn track_dispatch<F, Fut>(&self, run: WorkerRunId, start: F) -> bool
    where
        F: FnOnce(oneshot::Receiver<()>) -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send,
    {
        let mut active = self.active.lock().await;
        if active.contains_key(&run) {
            return false;
        }
        let (stop, cancel) = oneshot::channel();
        let service = self.clone();
        let key = run.clone();
        let task = tokio::spawn(async move {
            start(cancel).await;
            service.active.lock().await.remove(&key);
            service.notify_change();
        });
        active.insert(
            run,
            ActiveRun {
                task,
                shutdown: Shutdown::Tracked(Some(stop)),
                reply: None,
                persistence_error: None,
            },
        );
        true
    }

    pub async fn worker_catalog(&self, scope: &CallerScope) -> Result<Vec<WorkerCatalogEntry>> {
        let mut entries = self.backend.catalog(scope.visible_nodes.as_deref()).await?;
        entries.retain(|e| scope.visible(&e.node_id));
        let breaker = QuotaCircuitBreaker::new(self.storage.clone());
        let date = utc_date();
        let now = now_ms();
        for entry in &mut entries {
            let local = breaker.evaluate_quota_health(
                &entry.node_id,
                &entry.adapter,
                self.daily_cap_usd,
                &date,
                now,
            )?;
            if local != QuotaHealthState::Healthy {
                entry.quota_state = local
            }
            if let QuotaHealthState::Cooldown { reason, .. } = &mut entry.quota_state {
                *reason = bounded(reason, 4096, &self.redactor, &mut false);
            }
            entry.available &= entry.quota_state == QuotaHealthState::Healthy;
        }
        Ok(entries)
    }

    pub(crate) async fn plan(
        &self,
        scope: &CallerScope,
        request: WorkerSpawnRequest,
    ) -> Result<Plan> {
        let registry = WorkerProfileRegistry::new(self.storage.clone())
            .with_catalog(self.worker_catalog(scope).await?);
        Self::plan_with_registry(&registry, request)
    }

    pub(crate) fn plan_with_registry(
        registry: &WorkerProfileRegistry,
        request: WorkerSpawnRequest,
    ) -> Result<Plan> {
        let (candidates, profile) = match (&request.profile_id, &request.adapter) {
            (Some(id), None) => {
                let mut profile = registry
                    .get(id)?
                    .ok_or(OrchestratorError::Invalid("unknown profile"))?;
                if request.model.is_some() {
                    profile.default_model = request.model.clone();
                }
                if request.effort.is_some() {
                    profile.default_effort = request.effort.clone();
                }
                (
                    registry.resolve_execution_candidates(&profile, request.node_id.as_ref())?,
                    Some(profile),
                )
            }
            (None, Some(adapter)) => {
                let step = ProfileFallbackStep {
                    adapter: adapter.clone(),
                    node_id: request.node_id.clone(),
                    model: request.model.clone(),
                    effort: request.effort.clone(),
                };
                (registry.resolve(&step, &[])?, None)
            }
            _ => {
                return Err(OrchestratorError::Invalid(
                    "specify either profile_id or adapter",
                ));
            }
        };
        let mut candidates = candidates.into_iter();
        Ok(Plan {
            target: candidates.next().unwrap(),
            fallbacks: candidates.collect(),
            profile,
            request,
        })
    }

    fn load(&self, id: &WorkerRunId) -> Result<WorkerRunSummary> {
        self.storage
            .get_worker_run(id)?
            .ok_or(OrchestratorError::Invalid("unknown worker run"))
    }

    fn authorized(&self, scope: &CallerScope, id: &WorkerRunId) -> Result<WorkerRunSummary> {
        let run = self.load(id)?;
        if scope.depth != 0
            || scope.parent_thread_id != run.parent_thread_id
            || !scope.visible(&run.node_id)
        {
            return Err(OrchestratorError::Invalid("worker outside caller scope"));
        }
        Ok(run)
    }

    fn save(&self, run: &mut WorkerRunSummary) -> Result<()> {
        run.updated_at_ms = now_ms();
        self.storage.upsert_worker_run(run)?;
        self.changes.send_replace(());
        Ok(())
    }

    pub async fn worker_spawn(
        &self,
        scope: &CallerScope,
        mut request: WorkerSpawnRequest,
    ) -> Result<WorkerRunSummary> {
        if scope.depth != 0 {
            return Err(OrchestratorError::MaxDepthExceeded);
        }
        if request.prompt.trim().is_empty() {
            return Err(OrchestratorError::Invalid("empty prompt"));
        }
        if let Some(binding_id) = request.binding_id.clone() {
            let binding = self
                .storage
                .get_bot_device_binding(&binding_id)?
                .ok_or(OrchestratorError::Invalid("unknown bot device binding"))?;
            if scope.bot_id.as_ref() != Some(&binding.bot_id) {
                return Err(OrchestratorError::Invalid(
                    "binding does not belong to caller bot",
                ));
            }
            if !scope.visible(&binding.node_id) {
                return Err(OrchestratorError::Invalid(
                    "binding node outside caller scope",
                ));
            }
            if let Some(node_id) = &request.node_id
                && *node_id != binding.node_id
            {
                return Err(OrchestratorError::Invalid("binding node mismatch"));
            }
            if let Some(mount_id) = &request.target_mount_id
                && *mount_id != binding.mount_id
            {
                return Err(OrchestratorError::Invalid("binding mount mismatch"));
            }
            request.node_id = Some(binding.node_id);
            request.target_mount_id = Some(binding.mount_id);
            request.workspace_strategy = request
                .workspace_strategy
                .or(Some(binding.workspace_strategy));
            if request.profile_id.is_none() && request.adapter.is_none() {
                request.adapter = binding.preferred_adapter;
            }
        } else if let Some(mount_id) = &request.target_mount_id
            && let Some(mount) = self.storage.get_mount(mount_id)?
            && request
                .node_id
                .as_ref()
                .is_none_or(|node| node == &mount.node_id)
        {
            request.node_id = Some(mount.node_id);
            request.workspace_strategy = request.workspace_strategy.or(Some(mount.strategy_kind));
        }
        let plan = self.plan(scope, request).await?;
        self.start(scope, plan, WorkerRunId(id()), ThreadId(id()))
            .await
            .map(|(run, _)| run)
    }

    pub(crate) async fn start(
        &self,
        scope: &CallerScope,
        plan: Plan,
        run_id: WorkerRunId,
        thread_id: ThreadId,
    ) -> Result<(WorkerRunSummary, watch::Receiver<ResolvedCandidate>)> {
        let (target, selected) = watch::channel(plan.target.clone());
        let mut active = self.active.lock().await;
        let mut run = WorkerRunSummary {
            run_id: run_id.clone(),
            thread_id,
            parent_thread_id: scope.parent_thread_id.clone(),
            profile_id: plan.request.profile_id.clone(),
            node_id: plan.target.node_id.clone(),
            adapter: plan.target.adapter.clone(),
            depth: 1,
            status: WorkerRunStatus::Queued,
            workspace_path: plan.request.workspace_path.clone(),
            pending_question: None,
            report: None,
            created_at_ms: now_ms(),
            updated_at_ms: 0,
        };
        // The bot host owns replay even when the executor lives on another node.
        if let (Some(bot), Some(parent)) = (&scope.bot_id, &scope.parent_thread_id)
            && let Some(home) = self.storage.get_thread(parent)?
            && home.thread_kind == ThreadKind::BotHome
            && home.bot_id.as_ref() == Some(bot)
            && let Some(record) = self.storage.get_bot(bot)?
            && record.home_thread_id.as_ref() == Some(parent)
            && record.host_node_id == home.origin_node_id
        {
            let child = ThreadSummary {
                thread_id: run.thread_id.clone(),
                thread_kind: ThreadKind::WorkerRun,
                bot_id: None,
                adapter: run.adapter.clone(),
                workspace_path: run.workspace_path.clone(),
                mount_id: plan.request.target_mount_id.clone(),
                permission_mode: PermissionMode::Ask,
                status: ThreadStatus::Running,
                last_seq: 0,
                created_at_ms: run.created_at_ms,
                updated_at_ms: run.created_at_ms,
                ..home
            };
            self.storage.create_thread_with_message(
                &child,
                &TurnId(run.run_id.0.clone()),
                &serde_json::json!({"text":self.redactor.redact_credentials(&plan.request.prompt)}),
            )?;
        }
        self.save(&mut run)?;
        let service = self.clone();
        let scope = scope.clone();
        let mut running = run.clone();
        let task = tokio::spawn(async move {
            let result = service.execute(&scope, &mut running, plan, target).await;
            let mut active = service.active.lock().await;
            let Some(entry) = active.get_mut(&running.run_id) else {
                return;
            };
            let outcome = result.unwrap_or_else(|error| WorkerRawOutcome::Failed {
                error: error.to_string(),
            });
            match service.finish(&mut running, outcome) {
                Ok(()) => {
                    active.remove(&running.run_id);
                }
                Err(error) => {
                    entry.persistence_error = Some(error.to_string());
                    service.changes.send_replace(());
                }
            }
        });
        active.insert(
            run_id,
            ActiveRun {
                shutdown: Shutdown::Legacy,
                task,
                reply: None,
                persistence_error: None,
            },
        );
        Ok((run, selected))
    }

    async fn execute(
        &self,
        scope: &CallerScope,
        run: &mut WorkerRunSummary,
        plan: Plan,
        selected: watch::Sender<ResolvedCandidate>,
    ) -> Result<WorkerRawOutcome> {
        let Plan {
            mut target,
            request,
            profile,
            ..
        } = plan;
        // Recheck quota after waiting in the queue.
        let breaker = QuotaCircuitBreaker::new(self.storage.clone());
        let current = breaker.evaluate_quota_health(
            &target.node_id,
            &target.adapter,
            self.daily_cap_usd,
            &utc_date(),
            now_ms(),
        )?;
        if current != QuotaHealthState::Healthy {
            let Some(profile) = &profile else {
                return Err(OrchestratorError::Unavailable(format!("{current:?}")));
            };
            target = WorkerProfileRegistry::new(self.storage.clone())
                .with_catalog(self.worker_catalog(scope).await?)
                .resolve_execution_candidates(profile, request.node_id.as_ref())?
                .remove(0);
        }
        let max_turn_budget_usd = profile.as_ref().and_then(|p| p.max_turn_budget_usd);
        let mut budget = TurnBudget::new(max_turn_budget_usd)?;
        let mut executor = self.backend.start_run();
        let mut attempted = vec![];
        loop {
            {
                let active = self.active.lock().await;
                if !active.contains_key(&run.run_id) {
                    return Ok(WorkerRawOutcome::Cancelled);
                }
                selected.send_replace(target.clone());
                run.node_id = target.node_id.clone();
                run.adapter = target.adapter.clone();
                run.status = WorkerRunStatus::Running;
                run.report = Some(WorkerTaskReport {
                    fallback_used: target.fallback_used,
                    ..report_for(run)
                });
                self.save(run)?;
            }
            let launch = WorkerLaunchRequest {
                run_id: run.run_id.clone(),
                thread_id: run.thread_id.clone(),
                parent_thread_id: run.parent_thread_id.clone(),
                profile_id: run.profile_id.clone(),
                bot_id: scope.bot_id.clone(),
                project_id: scope.project_id.clone(),
                bot_capability_token: scope.bot_capability_token.clone(),
                node_id: target.node_id,
                adapter: target.adapter,
                model: target.model,
                effort: target.effort,
                prompt: request.prompt.clone(),
                system_prompt_prefix: profile
                    .as_ref()
                    .and_then(|p| p.system_prompt_prefix.clone()),
                max_turn_budget_usd: budget.remaining_usd(),
                workspace_path: run.workspace_path.clone(),
                target_mount_id: request.target_mount_id.clone(),
                workspace_strategy: request.workspace_strategy,
                depth: 1,
                strip_orchestration_mcp: true,
            };
            let mailbox = WorkerMailboxHandle {
                service: self.clone(),
                run_id: run.run_id.clone(),
            };
            let outcome = executor.execute_worker_turn(launch, mailbox).await?;
            match outcome {
                WorkerRawOutcome::QuotaExhausted {
                    reset_at_ms,
                    reason,
                    api_usage,
                } => {
                    breaker.record_quota_exhausted(
                        &run.node_id,
                        &run.adapter,
                        reset_at_ms,
                        bounded(&reason, 4096, &self.redactor, &mut false),
                        now_ms(),
                    )?;
                    if max_turn_budget_usd.is_some() && api_usage.is_none() {
                        return Err(OrchestratorError::Backend(
                            "remote worker omitted spent_micros for settled costs. Cannot verify remaining turn budget, refusing fallback".into(),
                        ));
                    }
                    self.charge_attempt(&run.adapter, &mut budget, api_usage.as_ref())?;
                    let Some(profile) = &profile else {
                        return Err(OrchestratorError::Unavailable(format!(
                            "QuotaExhausted: {reason}"
                        )));
                    };
                    attempted.push((run.node_id.clone(), run.adapter.clone()));
                    let mut catalog = self.worker_catalog(scope).await?;
                    for entry in &mut catalog {
                        if attempted.contains(&(entry.node_id.clone(), entry.adapter.clone())) {
                            entry.available = false;
                        }
                    }
                    target = WorkerProfileRegistry::new(self.storage.clone())
                        .with_catalog(catalog)
                        .resolve_execution_candidates(profile, request.node_id.as_ref())?
                        .into_iter()
                        .find(|c| c.fallback_used)
                        .ok_or_else(|| {
                            OrchestratorError::Unavailable(format!("QuotaExhausted: {reason}"))
                        })?;
                }
                WorkerRawOutcome::Completed { ref api_usage, .. } => {
                    self.charge_attempt(&run.adapter, &mut budget, api_usage.as_ref())?;
                    return Ok(outcome);
                }
                _ => return Ok(outcome),
            }
        }
    }

    fn charge_attempt(
        &self,
        adapter: &AdapterKind,
        budget: &mut TurnBudget,
        usage: Option<&ApiUsage>,
    ) -> Result<()> {
        match usage {
            None => Ok(()),
            Some(ApiUsage::Settled { spent_micros }) => budget.charge_micros(*spent_micros),
            Some(ApiUsage::Pending {
                provider_name,
                input_tokens,
                output_tokens,
                est_cost_usd,
            }) => {
                DailyBudgetGuard::new(self.storage.clone()).record_api_usage(
                    &utc_date(),
                    adapter,
                    provider_name,
                    *input_tokens,
                    *output_tokens,
                    *est_cost_usd,
                    self.daily_cap_usd,
                )?;
                budget.charge(*est_cost_usd)
            }
        }
    }

    fn finish(&self, run: &mut WorkerRunSummary, outcome: WorkerRawOutcome) -> Result<()> {
        let mut report = report_for(run);
        report.status = match outcome {
            WorkerRawOutcome::Completed {
                summary,
                changed_files,
                diff_stats,
                ..
            } => {
                report.summary = self.redactor.redact_credentials(&summary);
                report.changed_files = changed_files;
                report.diff_stats = diff_stats;
                WorkerRunStatus::Completed
            }
            WorkerRawOutcome::Cancelled => WorkerRunStatus::Cancelled,
            WorkerRawOutcome::Failed { error }
            | WorkerRawOutcome::QuotaExhausted { reason: error, .. } => {
                report.error_summary = Some(self.redactor.redact_credentials(&error));
                WorkerRunStatus::Failed
            }
        };
        if let Some(question) = self.storage.get_pending_worker_question(&run.run_id)? {
            self.storage
                .reply_worker_question(&question.question_id, "[cancelled]", now_ms())?;
        }
        report.finished_at_ms = Some(now_ms());
        run.pending_question = None;
        run.status = report.status;
        let report = sanitize_task_report(report, &self.redactor);
        if run.parent_thread_id.is_some()
            && let Some(child) = self.storage.get_thread(&run.thread_id)?
            && child.thread_kind == ThreadKind::WorkerRun
        {
            let (kind, status) = match run.status {
                WorkerRunStatus::Completed => {
                    (ThreadEventKind::TurnCompleted, ThreadStatus::Completed)
                }
                WorkerRunStatus::Cancelled => {
                    (ThreadEventKind::TurnCancelled, ThreadStatus::Cancelled)
                }
                _ => (ThreadEventKind::TurnFailed, ThreadStatus::Failed),
            };
            let now = now_ms();
            self.storage
                .update_thread_status(&run.thread_id, status, now)?;
            self.storage.append_thread_event(
                &run.thread_id,
                &TurnId(run.run_id.0.clone()),
                None,
                kind,
                &serde_json::json!({"final_text":report.summary,"error":report.error_summary}),
                now,
            )?;
        }
        run.report = Some(report);
        self.save(run)
    }

    pub async fn worker_inspect(
        &self,
        scope: &CallerScope,
        id: &WorkerRunId,
    ) -> Result<WorkerRunSummary> {
        let active = self.active.lock().await;
        let mut run = self.authorized(scope, id)?;
        if let Some(error) = active.get(id).and_then(|a| a.persistence_error.as_ref()) {
            return Err(OrchestratorError::Backend(error.clone()));
        }
        if let Some(report) = run.report.take() {
            run.report = Some(sanitize_task_report(report, &self.redactor));
        }
        if let Some(q) = &mut run.pending_question {
            q.prompt = bounded(&q.prompt, 4096, &self.redactor, &mut false);
        }
        run.workspace_path = run.workspace_path.map(|s| self.redactor.redact_str(&s));
        Ok(run)
    }

    pub async fn worker_wait(
        &self,
        scope: &CallerScope,
        run_ids: &[WorkerRunId],
        timeout_ms: u64,
    ) -> Result<Vec<WorkerTaskReport>> {
        let mut changes = self.changes.subscribe();
        let deadline = tokio::time::Instant::now()
            .checked_add(Duration::from_millis(timeout_ms))
            .ok_or(OrchestratorError::Invalid("timeout out of range"))?;
        loop {
            let mut reports = vec![];
            let any;
            let ids = if run_ids.is_empty() {
                any = self
                    .storage
                    .list_worker_runs()?
                    .into_iter()
                    .filter(|r| {
                        r.parent_thread_id == scope.parent_thread_id && scope.visible(&r.node_id)
                    })
                    .map(|r| r.run_id)
                    .collect::<Vec<_>>();
                &any[..]
            } else {
                run_ids
            };
            for id in ids {
                let run = self.worker_inspect(scope, id).await?;
                if !matches!(
                    run.status,
                    WorkerRunStatus::Running | WorkerRunStatus::Queued
                ) {
                    reports.push(
                        run.report
                            .ok_or(OrchestratorError::Invalid("missing worker report"))?,
                    );
                }
            }
            if !reports.is_empty() || tokio::time::Instant::now() >= deadline {
                return Ok(reports);
            }
            if tokio::time::timeout_at(deadline, changes.changed())
                .await
                .is_err()
            {
                return Ok(vec![]);
            }
        }
    }

    pub async fn worker_reply(
        &self,
        scope: &CallerScope,
        id: &WorkerRunId,
        question_id: &str,
        reply: &str,
    ) -> Result<()> {
        let mut active = self.active.lock().await;
        let mut run = self.authorized(scope, id)?;
        let sender = active
            .get_mut(id)
            .ok_or(OrchestratorError::Invalid("inactive worker"))?;
        let reply = self.redactor.redact_str(reply);
        if run
            .pending_question
            .as_ref()
            .is_none_or(|q| q.question_id != question_id)
            || sender.reply.is_none()
            || !self
                .storage
                .reply_worker_question(question_id, &reply, now_ms())?
        {
            return Err(OrchestratorError::Invalid("no matching pending question"));
        }
        run.status = WorkerRunStatus::Running;
        run.pending_question = None;
        run.report = Some(report_for(&run));
        let persisted = self.save(&mut run);
        sender
            .reply
            .take()
            .unwrap()
            .send(reply)
            .map_err(|_| OrchestratorError::Invalid("mailbox closed"))?;
        persisted
    }

    pub async fn wait_for_dispatch_exit(&self, id: &WorkerRunId) -> Result<()> {
        let mut changes = self.changes.subscribe();
        while self.active.lock().await.contains_key(id) {
            changes
                .changed()
                .await
                .map_err(|_| OrchestratorError::Invalid("dispatch closed"))?;
        }
        Ok(())
    }

    pub async fn worker_release(&self, scope: &CallerScope, id: &WorkerRunId) -> Result<()> {
        let mut active = self.active.lock().await;
        let mut run = self.authorized(scope, id)?;
        if let Some(ActiveRun {
            shutdown: Shutdown::Tracked(stop),
            ..
        }) = active.get_mut(id)
        {
            if let Some(stop) = stop.take() {
                let _ = stop.send(());
            }
            drop(active);
            return self.wait_for_dispatch_exit(id).await;
        }
        if !matches!(
            run.status,
            WorkerRunStatus::Completed | WorkerRunStatus::Failed | WorkerRunStatus::Cancelled
        ) {
            self.finish(&mut run, WorkerRawOutcome::Cancelled)?;
        }
        if let Some(entry) = active.remove(id) {
            entry.task.abort();
            drop(active);
            if let Err(error) = entry.task.await {
                if !error.is_cancelled() {
                    return Err(error.into());
                }
            }
        }
        Ok(())
    }
}
