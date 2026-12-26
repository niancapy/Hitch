use async_trait::async_trait;
use git2::{Repository, Signature};
use hitchd_orchestrator::*;
use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, Storage};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::{collections::BTreeMap, fs, path::Path, sync::Arc, time::Duration};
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
            "arena" => {
                let dir = Path::new(req.workspace_path.as_ref().unwrap());
                assert_eq!(fs::read_to_string(dir.join("edit"))?, "base");
                fs::write(dir.join("edit"), &req.node_id.0)?;
                fs::write(dir.join("new"), [0, 1, 2, 3])?;
                fs::remove_file(dir.join("delete"))?;
                self.barrier.wait().await;
                fs::read_to_string(dir.join("edit"))?
            }
            "fail" => {
                return Ok(WorkerRawOutcome::Failed {
                    error: "failed".into(),
                });
            }
            "block" => std::future::pending().await,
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
    assert_eq!(
        call!("tools/list", json!({}))["tools"]
            .as_array()
            .unwrap()
            .len(),
        6
    );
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

fn arena_params(path: &Path) -> ArenaCreateParams {
    ArenaCreateParams {
        source_repo_path: path.to_str().unwrap().into(),
        title: "compare".into(),
        prompt: "arena".into(),
        base_ref: None,
        candidates: [AdapterKind::Codex, AdapterKind::Claude]
            .into_iter()
            .map(|adapter| ArenaCandidateSpec {
                adapter: Some(adapter),
                node_id: None,
                profile_id: None,
                model: None,
                effort: None,
                label: None,
            })
            .collect(),
    }
}

#[tokio::test]
async fn arena_shares_discovery_and_isolates_unavailable_candidates() {
    let (dir, _, svc, backend) = setup_with_backend(1);
    let source = dir.path().join("repo");
    let _repo = arena_repo(&source);
    let manager = ArenaManager::new(svc, dir.path().join("trees"));
    let mut params = arena_params(&source);
    params.prompt = "block".into();
    params.candidates.extend_from_within(..);
    params.candidates[1].node_id = Some(node("offline"));
    let arena = manager.create_arena(params).await.unwrap();
    let nodes: Vec<_> = arena
        .candidates
        .iter()
        .map(|c| c.node_id.0.as_str())
        .collect();
    assert_eq!(nodes, ["a", "offline", "a", "b"]);
    assert_eq!(arena.candidates[1].status, ArenaCandidateStatus::Failed);
    assert_eq!(
        manager
            .discard_arena(&arena.arena_id)
            .await
            .unwrap()
            .cleaned_worktrees
            .len(),
        3
    );
    assert_eq!(backend.discoveries.load(Ordering::Relaxed), 1);
}

#[test]
fn arena_pending_diff_only_locks_its_own_session() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let (dir, _, svc) = setup(1);
        let source = dir.path().join("repo");
        let _repo = arena_repo(&source);
        let manager = ArenaManager::new(svc, dir.path().join("trees"));
        let mut params = arena_params(&source);
        params.prompt = "block".into();
        let arena = manager.create_arena(params).await.unwrap();
        // Occupy the only blocking thread so Git cannot finish between polls.
        let (release, wait) = tokio::sync::oneshot::channel();
        let blocked = tokio::task::spawn_blocking(move || wait.blocking_recv());
        let first = manager.candidate_diffs(&arena.arena_id);
        tokio::pin!(first);
        // Poll once to enter the blocking Git operation while retaining its session lock.
        tokio::select! {
            biased;
            _ = &mut first => panic!("diff completed synchronously"),
            _ = std::future::ready(()) => {}
        }
        let other = ArenaId("absent".into());
        tokio::select! {
            biased;
            result = manager.discard_arena(&other) => {
                assert!(matches!(result, Err(OrchestratorError::Invalid(_))));
            }
            _ = std::future::ready(()) => panic!("unrelated arena queued behind diff"),
        }
        release.send(()).unwrap();
        blocked.await.unwrap().unwrap();
        assert_eq!(first.await.unwrap().len(), 2);
        manager.discard_arena(&arena.arena_id).await.unwrap();
    });
}

#[tokio::test]
async fn arena_failed_candidates_release_their_trees() {
    let (dir, store, svc) = setup(1);
    let source = dir.path().join("repo");
    let _repo = arena_repo(&source);
    let manager = ArenaManager::new(svc, dir.path().join("trees"));
    let mut updates = manager.subscribe();
    let mut params = arena_params(&source);
    params.prompt = "fail".into();
    let started = manager.create_arena(params).await.unwrap();
    let failed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let state = updates.recv().await.unwrap();
            if state
                .candidates
                .iter()
                .all(|c| c.status == ArenaCandidateStatus::Failed)
            {
                break state;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(
        store.get_arena_session(&started.arena_id).unwrap().unwrap(),
        failed
    );
    for (before, after) in started.candidates.iter().zip(&failed.candidates) {
        assert!(after.worktree_path.is_none());
        assert!(!Path::new(before.worktree_path.as_ref().unwrap()).exists());
    }
}

#[tokio::test]
async fn arena_retry_cleans_only_recorded_paths_without_reapplying() {
    let (dir, store, svc) = setup(1);
    let source = dir.path().join("repo");
    let _repo = arena_repo(&source);
    let manager = ArenaManager::new(svc, dir.path().join("trees"));
    let mut updates = manager.subscribe();
    manager.create_arena(arena_params(&source)).await.unwrap();
    let mut arena = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let state = updates.recv().await.unwrap();
            if state
                .candidates
                .iter()
                .all(|c| c.status == ArenaCandidateStatus::Completed)
            {
                break state;
            }
        }
    })
    .await
    .unwrap();
    let winner = arena.candidates[0].candidate_id.clone();
    arena.adopted_candidate_id = Some(winner.clone());
    arena.candidates[0].status = ArenaCandidateStatus::Adopted;
    arena.candidates[1].status = ArenaCandidateStatus::Discarded;
    let remaining = arena.candidates[1].worktree_path.clone().unwrap();
    // A previously cleaned directory may have been reused.
    let reused = arena.candidates[0].worktree_path.take().unwrap();
    fs::write(source.join("edit"), "after adoption").unwrap();
    store.upsert_arena_session(&arena).unwrap();
    assert!(
        manager
            .adopt_candidate(&arena.arena_id, &arena.candidates[1].candidate_id)
            .await
            .is_err()
    );
    let result = manager
        .adopt_candidate(&arena.arena_id, &winner)
        .await
        .unwrap();
    assert!(result.applied_files.is_empty());
    assert_eq!(result.cleaned_worktrees, [remaining.clone()]);
    assert_eq!(
        fs::read_to_string(source.join("edit")).unwrap(),
        "after adoption"
    );
    assert!(Path::new(&reused).exists());
    assert!(!Path::new(&remaining).exists());
    assert!(
        result
            .arena
            .candidates
            .iter()
            .all(|c| c.worktree_path.is_none())
    );
    assert!(
        manager
            .adopt_candidate(&arena.arena_id, &winner)
            .await
            .is_err()
    );
}

fn arena_repo(source: &Path) -> Repository {
    let repo = Repository::init(source).unwrap();
    let mut index = repo.index().unwrap();
    for name in ["edit", "delete"] {
        fs::write(source.join(name), "base").unwrap();
        index.add_path(Path::new(name)).unwrap();
    }
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = Signature::now("test", "test@example.invalid").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "initial", &tree, &[])
        .unwrap();
    drop(tree);
    repo
}

#[tokio::test]
async fn arena_isolated_git_adopts_and_discards() {
    let (dir, store, svc) = setup(2);
    let source = dir.path().join("repo");
    let repo = arena_repo(&source);
    let head = repo.head().unwrap().target().unwrap();
    let manager = ArenaManager::new(svc.clone(), dir.path().join("trees"));
    let mut updates = manager.subscribe();
    let arena = manager.create_arena(arena_params(&source)).await.unwrap();
    let finished = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let state = updates.recv().await.unwrap();
            if state
                .candidates
                .iter()
                .all(|c| c.status == ArenaCandidateStatus::Completed)
            {
                break state;
            }
            assert!(
                state.candidates.iter().all(|c| c.error.is_none()),
                "{state:?}"
            );
        }
    })
    .await
    .unwrap();
    let paths: Vec<_> = finished
        .candidates
        .iter()
        .map(|c| Path::new(c.worktree_path.as_ref().unwrap()))
        .collect();
    assert_ne!(paths[0], paths[1]);
    for (path, expected) in paths.iter().zip(["a", "b"]) {
        assert_eq!(fs::read_to_string(path.join("edit")).unwrap(), expected);
    }
    assert_eq!(
        manager
            .candidate_diffs(&arena.arena_id)
            .await
            .unwrap()
            .len(),
        2
    );
    let winner = &finished.candidates[1].candidate_id;
    let loser = repo
        .find_worktree(&format!("hitch-{}", finished.candidates[0].candidate_id))
        .unwrap();
    loser.lock(Some("busy")).unwrap();
    assert!(
        manager
            .adopt_candidate(&arena.arena_id, winner)
            .await
            .is_err()
    );
    assert_eq!(fs::read_to_string(source.join("edit")).unwrap(), "base");
    assert!(source.join("delete").exists());
    loser.unlock().unwrap();
    drop(loser);
    fs::write(source.join("edit"), "unsaved").unwrap();
    assert!(
        manager
            .adopt_candidate(&arena.arena_id, winner)
            .await
            .is_err()
    );
    assert_eq!(fs::read_to_string(source.join("edit")).unwrap(), "unsaved");
    fs::write(source.join("edit"), "base").unwrap();
    let result = manager
        .adopt_candidate(&arena.arena_id, winner)
        .await
        .unwrap();
    assert_eq!(result.applied_files, ["delete", "edit", "new"]);
    assert_eq!(result.cleaned_worktrees.len(), 2);
    assert!(paths.iter().all(|path| !path.exists()));
    assert_eq!(fs::read_to_string(source.join("edit")).unwrap(), "b");
    assert_eq!(fs::read(source.join("new")).unwrap(), [0, 1, 2, 3]);
    assert!(!source.join("delete").exists());
    assert_eq!(repo.head().unwrap().target(), Some(head));
    assert!(
        manager
            .adopt_candidate(&arena.arena_id, winner)
            .await
            .is_err()
    );
    let mut params = arena_params(&source);
    params.prompt = "block".into();
    let arena = manager.create_arena(params).await.unwrap();
    let discarded = manager.discard_arena(&arena.arena_id).await.unwrap();
    assert!(discarded.discarded);
    assert_eq!(discarded.cleaned_worktrees.len(), 2);
    assert!(store.get_arena_session(&arena.arena_id).unwrap().is_none());
    assert!(repo.worktrees().unwrap().is_empty());
    let mut params = arena_params(&source);
    params.prompt = "go".into();
    params.candidates[1].node_id = Some(node("a"));
    let partial = manager.create_arena(params).await.unwrap();
    assert_eq!(partial.candidates[1].status, ArenaCandidateStatus::Failed);
    assert!(partial.candidates[1].error.is_some());
    assert_eq!(
        wait(
            &svc,
            &WorkerRunId(partial.candidates[0].candidate_id.clone())
        )
        .await
        .status,
        WorkerRunStatus::Completed
    );
    assert_eq!(
        manager
            .discard_arena(&partial.arena_id)
            .await
            .unwrap()
            .cleaned_worktrees
            .len(),
        1
    );
}

#[tokio::test]
async fn handoff_inherits_context_without_secrets() {
    let (dir, store, svc) = setup(1);
    fs::write(dir.path().join(".env"), "TOKEN=workspace-secret\n").unwrap();
    let source = ThreadSummary {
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
