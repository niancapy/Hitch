use async_trait::async_trait;
use hitchd_orchestrator::*;
use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, Storage};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::{collections::BTreeMap, fs, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::Barrier,
};

const SECRET: &str = "private-test-literal";

fn node(name: &str) -> NodeId {
    NodeId(name.into())
}

struct Backend {
    barrier: Barrier,
    discoveries: AtomicUsize,
}

#[async_trait]
impl OrchestratorBackend for Backend {
    async fn catalog(&self, _: Option<&[NodeId]>) -> Result<Vec<WorkerCatalogEntry>> {
        self.discoveries.fetch_add(1, Ordering::Relaxed);
        Ok([
            ("a", AdapterKind::Antigravity),
            ("a", AdapterKind::Codex),
            ("b", AdapterKind::Claude),
            ("c", AdapterKind::BuiltinPi),
            ("c", AdapterKind::SystemPi),
        ]
        .into_iter()
        .map(|(name, adapter)| WorkerCatalogEntry {
            node_id: node(name),
            node_name: name.into(),
            label: name.into(),
            adapter,
            default_model: None,
            default_effort: None,
            available: true,
            quota_state: QuotaHealthState::Healthy,
        })
        .collect())
    }
    fn start_run(&self) -> Box<dyn WorkerExecutor + '_> {
        Box::new(self)
    }
}

#[async_trait]
impl WorkerExecutor for &Backend {
    async fn execute_worker_turn(
        &mut self,
        req: WorkerLaunchRequest,
        mailbox: WorkerMailboxHandle,
    ) -> Result<WorkerRawOutcome> {
        assert_eq!(req.depth, 1);
        assert!(req.strip_orchestration_mcp);
        if req.adapter == AdapterKind::Antigravity {
            return Ok(WorkerRawOutcome::QuotaExhausted {
                reset_at_ms: 0,
                reason: "exhausted".into(),
                api_usage: Some(if req.prompt == "paid quota" {
                    ApiUsage::Pending {
                        provider_name: "test".into(),
                        input_tokens: 1,
                        output_tokens: 2,
                        est_cost_usd: 0.05,
                    }
                } else {
                    ApiUsage::Settled { spent_micros: 0 }
                }),
            });
        }
        let mut changed_files = vec![];
        let summary = match req.prompt.as_str() {
            "question" => mailbox.ask(format!("continue {SECRET}?")).await?,
            "concurrent" | "verbose" => {
                if req.prompt == "concurrent" {
                    self.barrier.wait().await;
                }
                changed_files = (0..200).map(|i| format!("src/{i}-{SECRET}")).collect();
                format!("{SECRET}{}", "测".repeat(18000))
            }
            "block" => std::future::pending().await,
            "credential success" => "done password='test fixture'".into(),
            "credential failure" => {
                return Ok(WorkerRawOutcome::Failed {
                    error: "failed access_token=fixture".into(),
                });
            }
            "cost" => "billed".into(),
            _ => "done".into(),
        };
        Ok(WorkerRawOutcome::Completed {
            summary,
            changed_files,
            diff_stats: Some(SECRET.into()),
            api_usage: (req.prompt == "cost").then(|| ApiUsage::Pending {
                provider_name: "test".into(),
                input_tokens: 1,
                output_tokens: 2,
                est_cost_usd: 0.5,
            }),
        })
    }
}

fn setup(parties: usize) -> (tempfile::TempDir, Arc<Storage>, WorkerOrchestrator) {
    let (root, store, service, _) = setup_with_backend(parties);
    (root, store, service)
}

fn setup_with_backend(
    parties: usize,
) -> (
    tempfile::TempDir,
    Arc<Storage>,
    WorkerOrchestrator,
    Arc<Backend>,
) {
    let root = tempfile::tempdir().unwrap();
    let redactor = SecretRedactor::default();
    redactor.register_secret(SECRET);
    let store = Arc::new(Storage::open(root.path().join("db"), redactor.clone()).unwrap());
    let backend = Arc::new(Backend {
        barrier: Barrier::new(parties),
        discoveries: AtomicUsize::new(0),
    });
    let service = WorkerOrchestrator::new(store.clone(), backend.clone(), redactor, 1.0);
    (root, store, service, backend)
}

fn request(prompt: &str) -> WorkerSpawnRequest {
    WorkerSpawnRequest {
        prompt: prompt.into(),
        adapter: Some(AdapterKind::Codex),
        ..Default::default()
    }
}

fn profile() -> WorkerProfile {
    WorkerProfile {
        profile_id: ProfileId("review".into()),
        name: "Review".into(),
        description: String::new(),
        primary_adapter: AdapterKind::Antigravity,
        default_node_id: Some(node("a")),
        default_model: None,
        default_effort: None,
        system_prompt_prefix: None,
        fallback_chain: vec![ProfileFallbackStep {
            adapter: AdapterKind::Codex,
            node_id: None,
            model: None,
            effort: None,
        }],
        max_turn_budget_usd: Some(0.75),
        updated_at_ms: 1,
    }
}
async fn wait(service: &WorkerOrchestrator, id: &WorkerRunId) -> WorkerTaskReport {
    service
        .worker_wait(&CallerScope::default(), std::slice::from_ref(id), 5000)
        .await
        .unwrap()
        .pop()
        .expect("worker timeout")
}

#[tokio::test]
async fn quota_fallback_and_cooldown_are_persistent() {
    let (_dir, store, svc, backend) = setup_with_backend(1);
    let scope = CallerScope::default();
    let registry = WorkerProfileRegistry::new(store.clone());
    registry.upsert(profile()).unwrap();
    let req = WorkerSpawnRequest {
        profile_id: Some(profile().profile_id),
        prompt: "go".into(),
        ..Default::default()
    };
    let run = svc.worker_spawn(&scope, req).await.unwrap();
    let report = wait(&svc, &run.run_id).await;
    assert_eq!(report.executed_adapter, AdapterKind::Codex);
    assert_eq!(report.status, WorkerRunStatus::Completed);
    assert!(report.fallback_used);
    assert_eq!(backend.discoveries.load(Ordering::Relaxed), 2);
    let rows = store
        .list_active_quota_cooldowns(&node("a"), run.created_at_ms)
        .unwrap();
    assert_eq!(rows[0].adapter, AdapterKind::Antigravity);
    assert!(rows[0].reset_at_ms >= run.created_at_ms + 60000);
    assert_eq!(
        store.get_worker_run(&run.run_id).unwrap().unwrap().report,
        Some(report)
    );
    assert!(registry.delete(&profile().profile_id).unwrap());
}

#[tokio::test]
async fn paid_quota_at_or_over_budget_never_selects_a_fallback() {
    for limit in [0.05, 0.04] {
        let (_dir, store, svc) = setup(1);
        let mut limited = profile();
        limited.max_turn_budget_usd = Some(limit);
        store.upsert_worker_profile(&limited).unwrap();
        let run = svc
            .worker_spawn(
                &CallerScope::default(),
                WorkerSpawnRequest {
                    profile_id: Some(limited.profile_id),
                    prompt: "paid quota".into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let report = wait(&svc, &run.run_id).await;
        assert_eq!(report.status, WorkerRunStatus::Failed, "{report:?}");
        assert!(!report.fallback_used);
        assert!(report.error_summary.unwrap().contains("TurnBudgetReached"));
        let day = humantime::format_rfc3339_seconds(std::time::SystemTime::now()).to_string();
        assert_eq!(store.get_daily_api_cost_usd(&day[..10]).unwrap(), 0.05);
    }
}

#[tokio::test]
async fn decimal_usage_reaches_the_daily_cap_exactly() {
    let (_dir, store, _) = setup(1);
    let day = "2026-12-24";
    let guard = DailyBudgetGuard::new(store.clone());
    for i in 1..=10 {
        let charge = guard
            .record_api_usage(day, &AdapterKind::BuiltinPi, "lab", 1, 1, 0.1, 1.0)
            .unwrap();
        assert_eq!(charge.budget_reached, i == 10, "{charge:?}");
    }
    assert_eq!(store.get_daily_api_cost_usd(day).unwrap(), 1.0);
    let breaker = QuotaCircuitBreaker::new(store);
    let budget = breaker
        .node_quota_summary(&node("c"), 1.0, day, 1)
        .unwrap()
        .budget;
    assert!(budget.budget_reached);
    assert_eq!(budget.today_spent_usd, 1.0);
    assert!(matches!(
        breaker
            .evaluate_quota_health(&node("c"), &AdapterKind::SystemPi, 1.0, day, 1)
            .unwrap(),
        QuotaHealthState::DailyBudgetReached { spent_usd: 1.0, .. }
    ));
}

#[tokio::test]
async fn omp_uses_an_independent_acp_ledger_and_cooldown() {
    let (_dir, store, _) = setup(1);
    let day = "2026-12-24";
    DailyBudgetGuard::new(store.clone())
        .record_api_usage(day, &AdapterKind::Omp, "lab", 1, 2, 1.0, 1.0)
        .unwrap();
    let (cost, entries) = store.daily_api_costs(day).unwrap();
    assert_eq!(cost, 1_000_000);
    assert_eq!(entries[0].adapter_slot, "omp");
    let breaker = QuotaCircuitBreaker::new(store);
    let health = |adapter| {
        breaker
            .evaluate_quota_health(&node("c"), &adapter, 1.0, day, 1)
            .unwrap()
    };
    assert_eq!(health(AdapterKind::Omp), QuotaHealthState::Healthy);
    breaker
        .record_quota_exhausted(&node("c"), &AdapterKind::Omp, 100, "limit", 1)
        .unwrap();
    assert!(matches!(
        health(AdapterKind::Omp),
        QuotaHealthState::Cooldown {
            reset_at_ms: 100,
            ..
        }
    ));
    assert_eq!(health(AdapterKind::Codex), QuotaHealthState::Healthy);
    assert!(
        breaker
            .clear_cooldown(&node("c"), &AdapterKind::Omp)
            .unwrap()
    );
}

#[tokio::test]
async fn worker_turn_budget_charges_before_failure() {
    let (_dir, store, svc) = setup(1);
    let mut limited = profile();
    limited.primary_adapter = AdapterKind::Codex;
    limited.max_turn_budget_usd = Some(0.5);
    store.upsert_worker_profile(&limited).unwrap();
    let run = svc
        .worker_spawn(
            &CallerScope::default(),
            WorkerSpawnRequest {
                profile_id: Some(limited.profile_id),
                prompt: "cost".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let report = wait(&svc, &run.run_id).await;
    assert_eq!(report.status, WorkerRunStatus::Failed);
    assert!(report.error_summary.unwrap().contains("TurnBudgetReached"));
    let date = humantime::format_rfc3339_seconds(std::time::SystemTime::now()).to_string();
    assert_eq!(store.get_daily_api_cost_usd(&date[..10]).unwrap(), 0.5);
}

#[tokio::test]
async fn daily_cap_blocks_both_pi_and_quota_fallback() {
    let (_dir, store, svc) = setup(1);
    let scope = CallerScope::default();
    for _ in 0..2 {
        let req = WorkerSpawnRequest {
            adapter: Some(AdapterKind::BuiltinPi),
            ..request("cost")
        };
        let run = svc.worker_spawn(&scope, req).await.unwrap();
        assert_eq!(
            wait(&svc, &run.run_id).await.status,
            WorkerRunStatus::Completed
        );
    }
    for adapter in [AdapterKind::BuiltinPi, AdapterKind::SystemPi] {
        let catalog = svc.worker_catalog(&scope).await.unwrap();
        assert!(matches!(
            catalog
                .iter()
                .find(|x| x.adapter == adapter)
                .unwrap()
                .quota_state,
            QuotaHealthState::DailyBudgetReached { spent_usd: 1.0, .. }
        ));
        assert!(
            svc.worker_spawn(
                &scope,
                WorkerSpawnRequest {
                    adapter: Some(adapter),
                    ..request("go")
                }
            )
            .await
            .is_err()
        );
    }
    let mut p = profile();
    p.fallback_chain[0].adapter = AdapterKind::SystemPi;
    p.fallback_chain[0].node_id = Some(node("c"));
    store.upsert_worker_profile(&p).unwrap();
    let run = svc
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                profile_id: Some(p.profile_id),
                prompt: "go".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let report = wait(&svc, &run.run_id).await;
    assert_eq!(report.status, WorkerRunStatus::Failed);
    assert!(report.error_summary.unwrap().contains("DailyBudgetReached"));
}

#[tokio::test]
async fn child_cannot_orchestrate_and_scope_is_enforced() {
    let (_dir, _store, svc) = setup(1);
    let child = CallerScope {
        depth: 1,
        ..Default::default()
    };
    assert!(matches!(
        svc.worker_spawn(&child, request("go")).await,
        Err(OrchestratorError::MaxDepthExceeded)
    ));
    let scoped = CallerScope {
        visible_nodes: Some(vec![node("b")]),
        ..Default::default()
    };
    assert_eq!(svc.worker_catalog(&scoped).await.unwrap().len(), 1);
    assert!(svc.worker_spawn(&scoped, request("go")).await.is_err());
    let mut env: BTreeMap<_, _> = [
        "HITCH_WORKER_MCP_URL",
        "HITCH_ORCHESTRATOR_KEY",
        "hitch_board_mcp_token",
        "PATH",
    ]
    .map(|k| (k.to_string(), "x".to_string()))
    .into_iter()
    .collect();
    strip_orchestration_env(&mut env);
    assert_eq!(env.keys().collect::<Vec<_>>(), ["PATH"]);
    let mut args = [
        "--extension",
        "dir/coordinator-bridge.ts",
        "--mcp-server",
        "worker-mcp",
        "--mcp=board-mcp",
        "--extension",
        "hitchd-guard.ts",
    ]
    .map(str::to_owned)
    .to_vec();
    strip_orchestration_args(&mut args);
    assert_eq!(args, ["--extension", "hitchd-guard.ts"]);
}

#[tokio::test]
async fn bounded_reports_mailbox_reply_and_cancel() {
    let (_dir, store, svc) = setup(1);
    let scope = CallerScope::default();
    let run = svc.worker_spawn(&scope, request("verbose")).await.unwrap();
    let report = wait(&svc, &run.run_id).await;
    assert!(report.truncated && report.summary.len() <= 8192);
    assert_eq!(report.changed_files.len(), 128);
    assert!(!serde_json::to_string(&report).unwrap().contains(SECRET));
    let run = svc.worker_spawn(&scope, request("question")).await.unwrap();
    let report = wait(&svc, &run.run_id).await;
    assert_eq!(report.status, WorkerRunStatus::WaitingReply);
    let q = report.pending_question.unwrap();
    assert!(!q.prompt.contains(SECRET));
    assert!(
        svc.worker_reply(&scope, &run.run_id, "wrong", "ok")
            .await
            .is_err()
    );
    svc.worker_reply(
        &scope,
        &run.run_id,
        &q.question_id,
        &format!("yes {SECRET}"),
    )
    .await
    .unwrap();
    assert_eq!(wait(&svc, &run.run_id).await.summary, "yes [REDACTED]");
    let run = svc.worker_spawn(&scope, request("question")).await.unwrap();
    assert!(wait(&svc, &run.run_id).await.pending_question.is_some());
    svc.worker_release(&scope, &run.run_id).await.unwrap();
    svc.worker_release(&scope, &run.run_id).await.unwrap();
    assert_eq!(
        wait(&svc, &run.run_id).await.status,
        WorkerRunStatus::Cancelled
    );
    assert!(
        store
            .get_pending_worker_question(&run.run_id)
            .unwrap()
            .is_none()
    );
}

#[test]
fn no_terminal_dependency() {
    assert!(!include_str!("../Cargo.toml").contains("hitchd-pty"));
}

#[tokio::test]
async fn mcp_long_wait_allows_reply_and_release() {
    let (_dir, _store, svc) = setup(1);
    let scope = CallerScope::default();
    let blocked = svc
        .worker_spawn(&scope, request("block"))
        .await
        .unwrap()
        .run_id;
    let asking = svc
        .worker_spawn(&scope, request("question"))
        .await
        .unwrap()
        .run_id;
    let question = wait(&svc, &asking).await.pending_question.unwrap();
    let (client, server) = tokio::io::duplex(4096);
    let (read, write) = tokio::io::split(server);
    let task = tokio::spawn(serve_stdio(read, write, svc.clone(), scope));
    let (read, mut write) = tokio::io::split(client);
    let mut lines = BufReader::new(read).lines();
    let messages = [
        (
            "worker_wait",
            json!({"run_ids":[blocked],"timeout_ms":5000}),
        ),
        (
            "worker_reply",
            json!({"run_id":asking,"question_id":question.question_id,"reply":"yes"}),
        ),
        ("worker_inspect", json!({"run_id":blocked})),
        ("worker_release", json!({"run_id":blocked})),
    ];
    for (name, arguments) in messages {
        let msg = json!({"jsonrpc":"2.0","id":name,"method":"tools/call","params":{"name":name,"arguments":arguments}});
        write
            .write_all(format!("{msg}\n").as_bytes())
            .await
            .unwrap();
    }
    write.shutdown().await.unwrap();
    let mut replies = BTreeMap::new();
    tokio::time::timeout(Duration::from_millis(500), async {
        while let Some(line) = lines.next_line().await.unwrap() {
            let frame: Value = serde_json::from_str(&line).unwrap();
            assert_ne!(frame["result"]["isError"], true, "{line}");
            replies.insert(
                frame["id"].as_str().unwrap().to_owned(),
                frame["result"]["structuredContent"].clone(),
            );
        }
    })
    .await
    .expect("wait blocked control requests");
    task.await.unwrap().unwrap();
    assert_eq!(replies.len(), 4);
    assert_eq!(replies["worker_wait"]["reports"][0]["status"], "cancelled");
    assert_eq!(replies["worker_reply"]["replied"], true);
    assert_eq!(wait(&svc, &asking).await.summary, "yes");
}

#[tokio::test]
async fn mcp_stdio_three_parallel_nodes() {
    let (_dir, _store, svc) = setup(3);
    let (client, server) = tokio::io::duplex(4096);
    let (read, write) = tokio::io::split(server);
    let task = tokio::spawn(serve_stdio(read, write, svc, CallerScope::default()));
    let (read, mut write) = tokio::io::split(client);
    let mut lines = BufReader::new(read).lines();
    macro_rules! call {
        ($method:expr,$params:expr) => {{
            let msg=json!({"jsonrpc":"2.0","method":$method,"id":1,"params":$params});
            write.write_all(format!("{msg}\n").as_bytes()).await.unwrap();
            let line=tokio::time::timeout(Duration::from_secs(8),lines.next_line()).await.unwrap().unwrap().unwrap();
            let answer:Value=serde_json::from_str(&line).unwrap();
            assert_eq!(answer["id"],1);
            assert!(answer["error"].is_null() && answer["result"]["isError"]!=true,"{answer}");
            assert!(!line.contains(SECRET));
            answer["result"].clone()
        }}
    }
    assert!(
        call!("initialize", json!({"protocolVersion":"2025-11-25"}))["capabilities"]["tools"]
            .is_object()
    );
    write
        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
        .await
        .unwrap();
    let list = call!("tools/list", json!({}));
    let tools = list["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 6);
    let spawn = tools.iter().find(|t| t["name"] == "worker_spawn").unwrap();
    let slots =
        &spawn["inputSchema"]["properties"]["adapter"]["oneOf"][0]["properties"]["slot"]["enum"];
    assert!(slots.as_array().unwrap().contains(&json!("omp")));
    let result = call!(
        "tools/call",
        json!({"name":"worker_catalog","arguments":{}})
    );
    assert_eq!(
        result["structuredContent"]["entries"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    let mut ids = vec![];
    for (node, slot) in [("a", "codex"), ("b", "claude"), ("c", "builtin_pi")] {
        let result = call!(
            "tools/call",
            json!({"name":"worker_spawn","arguments":{"prompt":"concurrent","node_id":node,"adapter":{"slot":slot}}})
        );
        ids.push(result["structuredContent"]["run_id"].clone());
    }
    for id in ids {
        let result = call!(
            "tools/call",
            json!({"name":"worker_wait","arguments":{"run_ids":[id],"timeout_ms":5000}})
        );
        let report = &result["structuredContent"]["reports"][0];
        assert_eq!(report["status"], "completed");
        assert_eq!(report["truncated"], true);
        assert!(report["summary"].as_str().unwrap().len() <= 8192);
        for name in ["worker_inspect", "worker_release"] {
            let result = call!("tools/call", json!({"name":name,"arguments":{"run_id":id}}));
            assert!(result["content"][0]["text"].is_string());
        }
    }
    let run = call!(
        "tools/call",
        json!({"name":"worker_spawn","arguments":{"prompt":"question","adapter":{"slot":"codex"}}})
    );
    let id = &run["structuredContent"]["run_id"];
    let pending = call!(
        "tools/call",
        json!({"name":"worker_wait","arguments":{"run_ids":[id]}})
    );
    let question = &pending["structuredContent"]["reports"][0]["pending_question"]["question_id"];
    let replied = call!(
        "tools/call",
        json!({"name":"worker_reply","arguments":{"run_id":id,"question_id":question,"reply":"continue"}})
    );
    assert_eq!(replied["structuredContent"]["replied"], true);
    let done = call!(
        "tools/call",
        json!({"name":"worker_wait","arguments":{"run_ids":[id]}})
    );
    assert_eq!(
        done["structuredContent"]["reports"][0]["summary"],
        "continue"
    );
    write.shutdown().await.unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn bot_worker_replay_and_report_hide_inline_credentials() {
    let (_dir, store, svc) = setup(1);
    let home: ThreadSummary = serde_json::from_value(json!({
        "thread_id":"home", "origin_node_id":"a", "trace_id":"trace", "thread_kind":"bot_home",
        "bot_id":"bot", "adapter":{"slot":"codex"}, "status":"idle", "last_seq":0,
        "created_at_ms":1, "updated_at_ms":1
    }))
    .unwrap();
    store.create_thread(&home).unwrap();
    store.upsert_bot(&serde_json::from_value(json!({
        "bot_id":"bot", "name":"Bot", "host_node_id":"a", "default_profile":"p", "home_thread_id":"home"
    })).unwrap()).unwrap();
    let scope = CallerScope {
        parent_thread_id: Some(home.thread_id),
        bot_id: home.bot_id,
        ..Default::default()
    };
    for (prompt, field, expected) in [
        ("credential success", "final_text", "done [REDACTED]"),
        ("credential failure", "error", "failed [REDACTED]"),
    ] {
        let run = svc.worker_spawn(&scope, request(prompt)).await.unwrap();
        svc.worker_wait(&scope, std::slice::from_ref(&run.run_id), 5000)
            .await
            .unwrap();
        let events = store.query_events_after(&run.thread_id, 0, None).unwrap();
        let saved = store
            .get_worker_run(&run.run_id)
            .unwrap()
            .unwrap()
            .report
            .unwrap();
        assert_eq!(events.last().unwrap().payload[field], expected);
        assert_eq!(
            saved.error_summary.as_ref().unwrap_or(&saved.summary),
            expected
        );
        let child = store.get_thread(&run.thread_id).unwrap().unwrap();
        assert_eq!(child.thread_kind, ThreadKind::WorkerRun);
        assert_eq!(child.bot_id, None);
    }
}

#[tokio::test]
async fn handoff_inherits_context_without_secrets() {
    let (dir, store, svc) = setup(1);
    fs::write(dir.path().join(".env"), "TOKEN=workspace-secret\n").unwrap();
    let source = ThreadSummary {
        mount_id: None,
        permission_mode: Default::default(),
        thread_id: ThreadId("source".into()),
        origin_node_id: node("a"),
        trace_id: TraceId("trace".into()),
        thread_kind: ThreadKind::Direct,
        project_id: Some(ProjectId("project".into())),
        issue_id: Some(IssueId("issue".into())),
        bot_id: None,
        adapter: AdapterKind::Antigravity,
        workspace_path: Some(dir.path().to_str().unwrap().into()),
        last_seq: 0,
        status: ThreadStatus::Running,
        created_at_ms: 1,
        updated_at_ms: 1,
    };
    store.create_thread(&source).unwrap();
    for (kind, value) in [
        (
            ThreadEventKind::UserMessage,
            json!({"text":"fix workspace-secret"}),
        ),
        (
            ThreadEventKind::ToolCall,
            json!({"tool_name":"edit","input":{"path":"src/lib.rs"},"call_id":"edit"}),
        ),
        (
            ThreadEventKind::ToolResult,
            json!({"call_id":"edit","output":"raw stdout"}),
        ),
        (ThreadEventKind::TurnCompleted, json!({"summary":"ready"})),
        (ThreadEventKind::UserMessage, json!({"text":"continue"})),
    ] {
        store
            .append_thread_event(
                &source.thread_id,
                &TurnId("turn".into()),
                None,
                kind,
                &value,
                2,
            )
            .unwrap();
    }
    let engine = HandoffEngine::new(svc);
    let params = ThreadHandoffParams {
        thread_id: source.thread_id.clone(),
        target_node_id: Some(node("a")),
        target_adapter: Some(AdapterKind::Codex),
        target_profile_id: None,
        model: None,
        effort: None,
        extra_instruction: Some(format!("test {SECRET}")),
    };
    let result = engine
        .execute_handoff(
            params,
            Some(&format!("sk-testkey12345 {}", "文".repeat(5000))),
        )
        .await
        .unwrap();
    let context = &result.handoff_context;
    assert!(context.goal_summary.contains("fix"));
    assert!(!context.completed_steps.is_empty());
    assert_eq!(context.touched_files, ["src/lib.rs"]);
    assert!(context.diff_excerpt.as_ref().unwrap().len() <= 4096);
    let prompt = format_handoff_prompt(context);
    assert!(prompt.starts_with("<handoff_context>") && prompt.ends_with("</handoff_context>"));
    for secret in [SECRET, "workspace-secret", "sk-testkey12345", "raw stdout"] {
        assert!(!prompt.contains(secret));
    }
    let new = store.get_thread(&result.to_thread_id).unwrap().unwrap();
    assert_eq!(new.adapter, AdapterKind::Codex);
    assert_eq!(new.workspace_path, source.workspace_path);
    assert_eq!(new.project_id, source.project_id);
    assert_eq!(new.issue_id, source.issue_id);
    assert_eq!(new.trace_id, source.trace_id);
    assert!(new.last_seq > 0);
    store.upsert_worker_profile(&profile()).unwrap();
    QuotaCircuitBreaker::new(store.clone())
        .record_quota_exhausted(
            &node("a"),
            &AdapterKind::Antigravity,
            MAX_SAFE_INTEGER as i64,
            "busy",
            0,
        )
        .unwrap();
    let result = engine
        .execute_handoff(
            ThreadHandoffParams {
                thread_id: source.thread_id,
                target_node_id: None,
                target_adapter: None,
                target_profile_id: Some(profile().profile_id),
                model: None,
                effort: None,
                extra_instruction: None,
            },
            Some("diff --git a/.env b/.env\n+secret=unregistered"),
        )
        .await
        .unwrap();
    assert_eq!(result.to_adapter, AdapterKind::Codex);
    assert_eq!(result.handoff_context.diff_excerpt, None);
}

#[tokio::test]
async fn custom_slot_expiry_budget_and_profile_validation() {
    let (_dir, store, svc) = setup(1);
    let adapter = AdapterKind::CustomAcp {
        slot_id: "review".into(),
    };
    let breaker = QuotaCircuitBreaker::new(store.clone());
    let guard = DailyBudgetGuard::new(store.clone());
    let date = "2026-12-24";
    let node_id = node("a");
    breaker
        .record_quota_exhausted(&node_id, &adapter, 10, "busy", 10)
        .unwrap();
    assert!(matches!(
        breaker
            .evaluate_quota_health(&node_id, &adapter, 1.0, date, 11)
            .unwrap(),
        QuotaHealthState::Cooldown {
            reset_at_ms: 60010,
            ..
        }
    ));
    assert!(breaker.clear_cooldown(&node_id, &adapter).unwrap());
    breaker
        .record_quota_exhausted(&node_id, &adapter, 15, "busy", 10)
        .unwrap();
    assert_eq!(
        breaker
            .evaluate_quota_health(&node_id, &adapter, 1.0, date, 15)
            .unwrap(),
        QuotaHealthState::Healthy
    );
    let summary = breaker.node_quota_summary(&node_id, 1.0, date, 15).unwrap();
    assert!(summary.cooldowns.is_empty());
    assert_eq!(
        store
            .list_active_quota_cooldowns(&node_id, 14)
            .unwrap()
            .len(),
        1
    );
    breaker
        .record_quota_exhausted(&node("b"), &adapter, 20, "busy", 15)
        .unwrap();
    assert!(
        store
            .list_active_quota_cooldowns(&node_id, 0)
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.prune_expired_quota_cooldowns(20).unwrap(), 1);
    for cost in [f64::INFINITY, -1.0, f64::NAN] {
        assert!(
            guard
                .record_api_usage(date, &adapter, "test", 1, 1, cost, 1.0)
                .is_err()
        );
    }
    assert!(
        guard
            .record_api_usage(date, &adapter, "test", 1, 2, 1.0, 1.0)
            .unwrap()
            .budget_reached
    );
    let budget = breaker
        .node_quota_summary(&node_id, 1.0, date, 20)
        .unwrap()
        .budget;
    assert_eq!(budget.entries[0].adapter_slot, "custom_acp:review");
    assert_eq!(budget.today_spent_usd, 1.0);
    assert_eq!(
        breaker
            .evaluate_quota_health(&node_id, &AdapterKind::BuiltinPi, 1.0, "2026-12-25", 20)
            .unwrap(),
        QuotaHealthState::Healthy
    );
    let registry = WorkerProfileRegistry::new(store)
        .with_catalog(svc.worker_catalog(&CallerScope::default()).await.unwrap());
    for bad in [
        WorkerProfile {
            name: " ".into(),
            ..profile()
        },
        WorkerProfile {
            profile_id: ProfileId("".into()),
            ..profile()
        },
        WorkerProfile {
            max_turn_budget_usd: Some(0.0),
            ..profile()
        },
    ] {
        assert!(registry.upsert(bad).is_err());
    }
    let mut p = profile();
    p.fallback_chain.push(p.fallback_chain[0].clone());
    let candidates = registry.resolve_execution_candidates(&p, None).unwrap();
    assert_eq!(candidates.len(), 2);
    assert!(!candidates[0].fallback_used && candidates[1].fallback_used);
}

#[tokio::test]
async fn mcp_depth_errors_and_run_ownership() {
    let (_dir, _store, svc) = setup(1);
    let scope = CallerScope {
        parent_thread_id: Some(ThreadId("owner".into())),
        ..Default::default()
    };
    let msg = json!({"jsonrpc":"2.0","id":"nested","method":"tools/call","params":{"name":"worker_spawn","arguments":{"prompt":"x","adapter":{"slot":"codex"}}}});
    let response = handle_mcp_request(
        msg,
        &svc,
        &CallerScope {
            depth: 1,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(response["result"]["isError"], true);
    assert!(
        response["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("MaxDepthExceeded")
    );
    let run = svc.worker_spawn(&scope, request("block")).await.unwrap();
    assert!(
        svc.worker_wait(&scope, std::slice::from_ref(&run.run_id), 1)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        svc.worker_release(&CallerScope::default(), &run.run_id)
            .await
            .is_err()
    );
    svc.worker_release(&scope, &run.run_id).await.unwrap();
    assert_eq!(
        svc.worker_wait(&scope, &[], 0).await.unwrap()[0].status,
        WorkerRunStatus::Cancelled
    );
}

#[tokio::test]
async fn queued_turn_rechecks_budget_before_execution() {
    let (_dir, store, svc) = setup(1);
    let req = WorkerSpawnRequest {
        adapter: Some(AdapterKind::BuiltinPi),
        ..request("go")
    };
    let run = svc
        .worker_spawn(&CallerScope::default(), req)
        .await
        .unwrap();
    let now = humantime::format_rfc3339_seconds(std::time::SystemTime::now()).to_string();
    store
        .record_api_cost(&now[..10], &AdapterKind::SystemPi, "test", 1, 1, 1.0)
        .unwrap();
    let report = wait(&svc, &run.run_id).await;
    assert_eq!(report.status, WorkerRunStatus::Failed);
    assert!(report.error_summary.unwrap().contains("DailyBudgetReached"));
}

#[tokio::test]
async fn concurrent_worker_release_waits_for_tracked_exit() {
    let (_dir, store, svc) = setup(1);
    let scope = CallerScope::default();
    let id = WorkerRunId("tracked".into());
    store
        .upsert_worker_run(&WorkerRunSummary {
            run_id: id.clone(),
            parent_thread_id: None,
            thread_id: ThreadId("tracked".into()),
            profile_id: None,
            node_id: node("local"),
            adapter: AdapterKind::Codex,
            depth: 1,
            status: WorkerRunStatus::Running,
            workspace_path: None,
            pending_question: None,
            report: None,
            created_at_ms: 1,
            updated_at_ms: 1,
        })
        .unwrap();
    let (stopping, stopped) = tokio::sync::oneshot::channel();
    let (allow_exit, exit) = tokio::sync::oneshot::channel();
    assert!(
        svc.track_dispatch(id.clone(), move |cancel| async move {
            cancel.await.unwrap();
            stopping.send(()).unwrap();
            exit.await.unwrap();
        })
        .await
    );
    let first = svc.worker_release(&scope, &id);
    tokio::pin!(first);
    tokio::select! {
        _=stopped=>{},
        _=&mut first=>panic!("released before exit"),
    }
    let second = svc.worker_release(&scope, &id);
    tokio::pin!(second);
    tokio::select! {
        biased;
        _=&mut second=>panic!("concurrent release bypassed shutdown"),
        _=tokio::task::yield_now()=>{},
    }
    assert_eq!(
        store.get_worker_run(&id).unwrap().unwrap().status,
        WorkerRunStatus::Running
    );
    allow_exit.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        tokio::try_join!(first, second).unwrap();
    })
    .await
    .unwrap();
}
