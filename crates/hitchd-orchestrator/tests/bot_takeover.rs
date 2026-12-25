use async_trait::async_trait;
use hitchd_orchestrator::{
    OrchestratorBackend, OrchestratorError, Result, WorkerExecutor, WorkerOrchestrator,
    bot_host::{
        BotHostManager, BotMindProvider, BotRuntimeLifecycle, DEFAULT_BOT_IDLE_THRESHOLD_MS,
        FsBotMindProvider, InMemoryBotMindProvider, assert_node_visible, build_caller_scope,
        filter_catalog_for_bot, sha256_hex,
    },
    bot_mind::{BotMindError, BotMindStore},
    takeover::ProjectTakeoverManager,
};
use hitchd_protocol::{
    AdapterKind, AutonomyMode, BotId, BotMindAccessMode, BotMindUpdateParams, BotSleepStatus,
    BotUpsertParams, NodeId, ProfileId, Project, ProjectId, QuotaHealthState, TakeoverBindParams,
    TakeoverId, TakeoverListParams, TakeoverUnbindParams, ThreadId, WorkerCatalogEntry,
};
use hitchd_storage::{SecretRedactor, Storage};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct RecordingLifecycle {
    sleeps: Mutex<Vec<BotId>>,
    wakes: Mutex<Vec<(BotId, bool, bool)>>,
}

impl RecordingLifecycle {
    fn sleeps(&self) -> Vec<BotId> {
        self.sleeps.lock().unwrap().clone()
    }

    fn wakes(&self) -> Vec<(BotId, bool, bool)> {
        self.wakes.lock().unwrap().clone()
    }
}

impl BotRuntimeLifecycle for RecordingLifecycle {
    fn on_sleep(&self, bot_id: &BotId) {
        self.sleeps.lock().unwrap().push(bot_id.clone());
    }

    fn on_wake(&self, bot_id: &BotId, inject_soul: bool, inject_memory: bool) {
        self.wakes
            .lock()
            .unwrap()
            .push((bot_id.clone(), inject_soul, inject_memory));
    }
}

fn open_storage() -> (tempfile::TempDir, Arc<Storage>) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(Storage::open(dir.path().join("db"), SecretRedactor::default()).unwrap());
    (dir, storage)
}

fn seed_project(storage: &Storage, project_id: &str, name: &str) {
    storage
        .upsert_project(&Project {
            project_id: ProjectId(project_id.into()),
            name: name.into(),
            conventions_path: None,
            max_auto_cycles: 3,
            verify_commands: vec![],
            last_hlc_key: "hlc-project-init".into(),
            deleted: false,
        })
        .unwrap();
}

fn bot_params(bot_id: &str, name: &str, visible_nodes: &[&str]) -> BotUpsertParams {
    BotUpsertParams {
        bot_id: BotId(bot_id.into()),
        name: name.into(),
        host_node_id: NodeId("node-mac".into()),
        visible_nodes: visible_nodes.iter().map(|n| NodeId((*n).into())).collect(),
        default_profile: ProfileId("architect".into()),
        home_thread_id: Some(ThreadId(format!("thread-{bot_id}"))),
    }
}

fn catalog_entry(node: &str, adapter: AdapterKind) -> WorkerCatalogEntry {
    WorkerCatalogEntry {
        node_id: NodeId(node.into()),
        node_name: node.into(),
        label: format!("{node}-{adapter:?}"),
        adapter,
        default_model: None,
        default_effort: None,
        available: true,
        quota_state: QuotaHealthState::Healthy,
    }
}

struct StaticCatalogBackend(Vec<WorkerCatalogEntry>);

#[async_trait]
impl OrchestratorBackend for StaticCatalogBackend {
    async fn catalog(&self, _: Option<&[NodeId]>) -> Result<Vec<WorkerCatalogEntry>> {
        Ok(self.0.clone())
    }

    fn start_run(&self) -> Box<dyn WorkerExecutor + '_> {
        unreachable!("catalog-only backend does not execute runs")
    }
}

#[test]
fn bot_crud_validation_and_delete_deactivates_active_takeovers() {
    let (_dir, storage) = open_storage();
    seed_project(&storage, "proj-alpha", "Alpha");
    seed_project(&storage, "proj-beta", "Beta");

    let takeovers = ProjectTakeoverManager::new(storage.clone());
    let mut takeover_rx = takeovers.subscribe();
    let bots = BotHostManager::with_defaults(storage.clone())
        .with_takeover_updates(takeovers.update_sender());
    let mut bot_rx = bots.subscribe();

    // Reject path traversal and empty identifiers/names.
    for bad_id in ["", " ", ".", "..", "../escape", "a/b", "a\\b", "c:bot"] {
        let err = bots
            .upsert_bot(bot_params(bad_id, "Bad", &["node-mac"]), 1_000)
            .unwrap_err();
        assert!(matches!(err, OrchestratorError::Invalid(_)), "{bad_id}");
    }
    let empty_name_err = bots
        .upsert_bot(bot_params("bot-valid", "   ", &["node-mac"]), 1_000)
        .unwrap_err();
    assert!(matches!(empty_name_err, OrchestratorError::Invalid(_)));

    // Create bot with unsorted duplicate visible_nodes; verify dedup, sort, initial digests, broadcast.
    let created = bots
        .upsert_bot(
            bot_params(
                "bot-lead",
                "Lead Bot",
                &["node-linux", "node-mac", "node-linux"],
            ),
            10_000,
        )
        .unwrap();
    assert_eq!(
        created.visible_nodes,
        vec![NodeId("node-linux".into()), NodeId("node-mac".into())]
    );
    assert_eq!(created.sleep_status, BotSleepStatus::Awake);
    assert_eq!(created.last_active_at_ms, 10_000);
    assert_eq!(created.soul_sha256.as_deref(), Some(sha256_hex(b"").as_str()));
    assert_eq!(
        created.memory_sha256.as_deref(),
        Some(sha256_hex(b"").as_str())
    );
    assert_eq!(bot_rx.try_recv().unwrap().bot_id, BotId("bot-lead".into()));

    // Read & list.
    assert_eq!(
        bots.get_bot(&BotId("bot-lead".into())).unwrap().unwrap(),
        created
    );
    assert_eq!(bots.list_bots().unwrap().len(), 1);

    // Update name and visible nodes.
    let updated = bots
        .upsert_bot(bot_params("bot-lead", "Lead Bot v2", &["node-mac"]), 20_000)
        .unwrap();
    assert_eq!(updated.name, "Lead Bot v2");
    assert_eq!(updated.visible_nodes, vec![NodeId("node-mac".into())]);
    assert_eq!(bot_rx.try_recv().unwrap().name, "Lead Bot v2");

    // Bind two active takeovers on two projects for this bot.
    let t1 = takeovers
        .bind(
            TakeoverBindParams {
                takeover_id: Some(TakeoverId("tk-1".into())),
                project_id: ProjectId("proj-alpha".into()),
                bot_id: BotId("bot-lead".into()),
                role: "lead".into(),
                autonomy_mode: AutonomyMode::Autonomous,
                allowed_profiles: vec![ProfileId("architect".into())],
            },
            21_000,
        )
        .unwrap();
    let t2 = takeovers
        .bind(
            TakeoverBindParams {
                takeover_id: Some(TakeoverId("tk-2".into())),
                project_id: ProjectId("proj-beta".into()),
                bot_id: BotId("bot-lead".into()),
                role: "reviewer".into(),
                autonomy_mode: AutonomyMode::Supervised,
                allowed_profiles: vec![],
            },
            22_000,
        )
        .unwrap();
    assert!(t1.active && t2.active);
    let _ = takeover_rx.try_recv().unwrap();
    let _ = takeover_rx.try_recv().unwrap();

    // Deleting the bot must deactivate all active takeovers and broadcast deactivation.
    assert!(bots.delete_bot(&BotId("bot-lead".into())).unwrap());
    assert!(bots.get_bot(&BotId("bot-lead".into())).unwrap().is_none());
    assert!(bots.list_bots().unwrap().is_empty());
    assert!(!bots.delete_bot(&BotId("bot-lead".into())).unwrap());

    let remaining = takeovers
        .list(TakeoverListParams {
            project_id: None,
            bot_id: Some(BotId("bot-lead".into())),
        })
        .unwrap();
    assert_eq!(remaining.len(), 2);
    assert!(remaining.iter().all(|t| !t.active));

    let ev1 = takeover_rx.try_recv().unwrap();
    let ev2 = takeover_rx.try_recv().unwrap();
    assert!(!ev1.active && !ev2.active);

    let bot_del_ev = bot_rx.try_recv().unwrap();
    assert_eq!(bot_del_ev.bot_id, BotId("bot-lead".into()));
    assert!(bot_del_ev.deleted);
}

#[test]
fn idle_sweep_sleeps_bots_after_30_minutes_and_invokes_on_sleep() {
    let (_dir, storage) = open_storage();
    let lifecycle = Arc::new(RecordingLifecycle::default());
    let bots = BotHostManager::new(
        storage,
        Arc::new(InMemoryBotMindProvider::new()),
        lifecycle.clone(),
    );
    let mut rx = bots.subscribe();

    let t0 = 1_000_000_i64;
    bots.upsert_bot(bot_params("bot-idle", "Idle Bot", &["node-mac"]), t0)
        .unwrap();
    bots.upsert_bot(
        bot_params("bot-busy", "Busy Bot", &["node-mac"]),
        t0 + 10 * 60 * 1000,
    )
    .unwrap();
    let _ = rx.try_recv().unwrap();
    let _ = rx.try_recv().unwrap();

    // 1 ms before 30 minutes: nobody sleeps.
    let early = bots
        .sweep_idle_bots(
            t0 + DEFAULT_BOT_IDLE_THRESHOLD_MS - 1,
            DEFAULT_BOT_IDLE_THRESHOLD_MS,
        )
        .unwrap();
    assert!(early.is_empty());
    assert!(lifecycle.sleeps().is_empty());

    // Exactly at 30 minutes for bot-idle: only bot-idle sleeps and triggers on_sleep.
    let swept = bots
        .sweep_idle_bots_default(t0 + DEFAULT_BOT_IDLE_THRESHOLD_MS)
        .unwrap();
    assert_eq!(swept, vec![BotId("bot-idle".into())]);
    assert_eq!(lifecycle.sleeps(), vec![BotId("bot-idle".into())]);

    let idle_record = bots.get_bot(&BotId("bot-idle".into())).unwrap().unwrap();
    let busy_record = bots.get_bot(&BotId("bot-busy".into())).unwrap().unwrap();
    assert_eq!(idle_record.sleep_status, BotSleepStatus::Sleeping);
    assert_eq!(busy_record.sleep_status, BotSleepStatus::Awake);

    let sleep_ev = rx.try_recv().unwrap();
    assert_eq!(sleep_ev.bot_id, BotId("bot-idle".into()));
    assert_eq!(sleep_ev.sleep_status, BotSleepStatus::Sleeping);

    // Sweeping again at the same time must NOT double-trigger on_sleep for already sleeping bot.
    let repeat = bots
        .sweep_idle_bots_default(t0 + DEFAULT_BOT_IDLE_THRESHOLD_MS + 1_000)
        .unwrap();
    assert!(repeat.is_empty());
    assert_eq!(lifecycle.sleeps(), vec![BotId("bot-idle".into())]);
}

#[test]
fn wake_uses_sha256_fingerprints_for_zero_duplicate_injection() {
    let (dir, storage) = open_storage();
    let mind = Arc::new(FsBotMindProvider::new(dir.path().join("mind")));
    let lifecycle = Arc::new(RecordingLifecycle::default());
    let bots = BotHostManager::new(storage.clone(), mind.clone(), lifecycle.clone());

    let bot_id = BotId("bot-mind".into());
    bots.upsert_bot(bot_params("bot-mind", "Mind Bot", &["node-mac"]), 1_000)
        .unwrap();

    // Seed initial SOUL.md and MEMORY.md while awake.
    let initial = bots
        .put_mind(
            BotMindUpdateParams {
                bot_id: bot_id.clone(),
                soul_md: Some("# Soul v1\nStay concise.".into()),
                memory_md: Some("# Memory v1\nInitial note.".into()),
            },
            2_000,
        )
        .unwrap();
    assert_eq!(
        bots.get_mind(&bot_id).unwrap(),
        initial
    );

    // Put bot to sleep and wake with zero changes -> no duplicate context injection.
    let sleeping = bots.sleep_bot(&bot_id, 3_000).unwrap();
    assert_eq!(sleeping.sleep_status, BotSleepStatus::Sleeping);

    let wake_unchanged = bots.wake_bot(&bot_id, 4_000).unwrap();
    assert_eq!(wake_unchanged.bot.sleep_status, BotSleepStatus::Awake);
    assert_eq!(wake_unchanged.bot.last_active_at_ms, 4_000);
    assert!(!wake_unchanged.inject_soul);
    assert!(!wake_unchanged.inject_memory);

    // Sleep again, modify ONLY MEMORY.md externally on disk, wake -> only inject_memory == true.
    bots.sleep_bot(&bot_id, 5_000).unwrap();
    let updated_memory = mind
        .write_mind(&bot_id, None, Some("# Memory v2\nLearned rule X."))
        .unwrap();
    let wake_memory_only = bots.wake_bot(&bot_id, 6_000).unwrap();
    assert!(!wake_memory_only.inject_soul);
    assert!(wake_memory_only.inject_memory);
    assert_eq!(
        wake_memory_only.bot.soul_sha256.as_deref(),
        Some(initial.soul_sha256.as_str())
    );
    assert_eq!(
        wake_memory_only.bot.memory_sha256.as_deref(),
        Some(updated_memory.memory_sha256.as_str())
    );

    // Sleep again, modify ONLY MEMORY.md via put_mind, wake -> still detects inject_memory == true.
    bots.sleep_bot(&bot_id, 7_000).unwrap();
    let updated_via_api = bots
        .put_mind(
            BotMindUpdateParams {
                bot_id: bot_id.clone(),
                soul_md: None,
                memory_md: Some("# Memory v3\nUpdated via RPC while sleeping.".into()),
            },
            7_500,
        )
        .unwrap();
    let wake_after_put = bots.wake_bot(&bot_id, 8_000).unwrap();
    assert!(!wake_after_put.inject_soul);
    assert!(wake_after_put.inject_memory);
    assert_eq!(
        wake_after_put.bot.memory_sha256.as_deref(),
        Some(updated_via_api.memory_sha256.as_str())
    );

    // Simulate daemon restart (fresh BotHostManager with empty in-memory baseline):
    // external SOUL.md change while sleeping must still trigger inject_soul == true only.
    bots.sleep_bot(&bot_id, 9_000).unwrap();
    let updated_soul = mind
        .write_mind(&bot_id, Some("# Soul v2\nPrefer strict verification."), None)
        .unwrap();
    let restarted = BotHostManager::new(storage, mind, lifecycle.clone());
    let wake_restarted = restarted.wake_bot(&bot_id, 10_000).unwrap();
    assert!(wake_restarted.inject_soul);
    assert!(!wake_restarted.inject_memory);
    assert_eq!(
        wake_restarted.bot.soul_sha256.as_deref(),
        Some(updated_soul.soul_sha256.as_str())
    );

    assert_eq!(
        lifecycle.wakes(),
        vec![
            (bot_id.clone(), false, false),
            (bot_id.clone(), false, true),
            (bot_id.clone(), false, true),
            (bot_id, true, false),
        ]
    );
}

#[tokio::test]
async fn visibility_fence_filters_catalog_rejects_unselected_nodes_and_builds_caller_scope() {
    let (_dir, storage) = open_storage();
    let bots = BotHostManager::with_defaults(storage.clone());

    let bot = bots
        .upsert_bot(
            bot_params("bot-mac-only", "Mac Only", &["node-mac", "node-linux"]),
            1_000,
        )
        .unwrap();

    // Allowed nodes pass; unchecked node-win is rejected.
    assert!(assert_node_visible(&bot, &NodeId("node-mac".into())).is_ok());
    assert!(BotHostManager::assert_node_visible(&bot, &NodeId("node-linux".into())).is_ok());
    let denied = assert_node_visible(&bot, &NodeId("node-win".into())).unwrap_err();
    assert!(matches!(denied, OrchestratorError::Invalid(_)));

    // Catalog filtering hides node-win completely.
    let full_catalog = vec![
        catalog_entry("node-mac", AdapterKind::Codex),
        catalog_entry("node-win", AdapterKind::Claude),
        catalog_entry("node-linux", AdapterKind::BuiltinPi),
    ];
    let filtered = filter_catalog_for_bot(&bot, full_catalog.clone());
    assert_eq!(filtered.len(), 2);
    assert!(filtered.iter().all(|e| e.node_id != NodeId("node-win".into())));

    // CallerScope binds depth=0 and visible_nodes=Some(...) and works seamlessly with WorkerOrchestrator.
    let scope = build_caller_scope(&bot, None);
    assert_eq!(scope.depth, 0);
    assert_eq!(scope.parent_thread_id, Some(ThreadId("thread-bot-mac-only".into())));
    assert_eq!(
        scope.visible_nodes,
        Some(vec![NodeId("node-linux".into()), NodeId("node-mac".into())])
    );

    let orchestrator = WorkerOrchestrator::new(
        storage,
        Arc::new(StaticCatalogBackend(full_catalog)),
        SecretRedactor::default(),
        50.0,
    );
    let visible_entries = orchestrator.worker_catalog(&scope).await.unwrap();
    assert_eq!(visible_entries.len(), 2);
    assert!(
        visible_entries
            .iter()
            .all(|entry| entry.node_id != NodeId("node-win".into()))
    );

    // Empty visible_nodes produces Some(vec![]) (zero visibility, never unrestricted None).
    let blind_bot = bots
        .upsert_bot(bot_params("bot-blind", "Blind Bot", &[]), 2_000)
        .unwrap();
    let blind_scope = BotHostManager::build_caller_scope(&blind_bot, Some(ThreadId("t-override".into())));
    assert_eq!(blind_scope.depth, 0);
    assert_eq!(blind_scope.parent_thread_id, Some(ThreadId("t-override".into())));
    assert_eq!(blind_scope.visible_nodes, Some(vec![]));
    assert!(
        orchestrator
            .worker_catalog(&blind_scope)
            .await
            .unwrap()
            .is_empty()
    );
}

#[test]
fn takeover_bind_handoff_unbind_and_dispatch_authorization() {
    let (_dir, storage) = open_storage();
    seed_project(&storage, "proj-hitch", "Hitch");

    let bots = BotHostManager::with_defaults(storage.clone());
    let takeovers = ProjectTakeoverManager::new(storage.clone());
    let mut rx = takeovers.subscribe();

    bots.upsert_bot(bot_params("bot-a", "Bot A", &["node-mac"]), 1_000)
        .unwrap();
    bots.upsert_bot(
        bot_params("bot-b", "Bot B", &["node-mac", "node-win"]),
        1_000,
    )
    .unwrap();

    // Reject binding to unknown project, unknown bot, or empty role.
    assert!(matches!(
        takeovers
            .bind(
                TakeoverBindParams {
                    takeover_id: None,
                    project_id: ProjectId("missing-proj".into()),
                    bot_id: BotId("bot-a".into()),
                    role: "lead".into(),
                    autonomy_mode: AutonomyMode::Supervised,
                    allowed_profiles: vec![],
                },
                2_000,
            )
            .unwrap_err(),
        OrchestratorError::Invalid(_)
    ));
    assert!(matches!(
        takeovers
            .bind(
                TakeoverBindParams {
                    takeover_id: None,
                    project_id: ProjectId("proj-hitch".into()),
                    bot_id: BotId("missing-bot".into()),
                    role: "lead".into(),
                    autonomy_mode: AutonomyMode::Supervised,
                    allowed_profiles: vec![],
                },
                2_000,
            )
            .unwrap_err(),
        OrchestratorError::Invalid(_)
    ));
    assert!(matches!(
        takeovers
            .bind(
                TakeoverBindParams {
                    takeover_id: None,
                    project_id: ProjectId("proj-hitch".into()),
                    bot_id: BotId("bot-a".into()),
                    role: "  ".into(),
                    autonomy_mode: AutonomyMode::Supervised,
                    allowed_profiles: vec![],
                },
                2_000,
            )
            .unwrap_err(),
        OrchestratorError::Invalid(_)
    ));

    // Bind bot-a as lead with restricted allowed_profiles.
    let tk_a = takeovers
        .bind(
            TakeoverBindParams {
                takeover_id: Some(TakeoverId("tk-a".into())),
                project_id: ProjectId("proj-hitch".into()),
                bot_id: BotId("bot-a".into()),
                role: "lead".into(),
                autonomy_mode: AutonomyMode::Supervised,
                allowed_profiles: vec![ProfileId("coder".into()), ProfileId("reviewer".into())],
            },
            3_000,
        )
        .unwrap();
    assert!(tk_a.active);
    assert_eq!(rx.try_recv().unwrap(), tk_a);

    // Also bind bot-a as qa (distinct role must stay active when lead changes).
    let tk_qa = takeovers
        .bind(
            TakeoverBindParams {
                takeover_id: Some(TakeoverId("tk-qa".into())),
                project_id: ProjectId("proj-hitch".into()),
                bot_id: BotId("bot-a".into()),
                role: "qa".into(),
                autonomy_mode: AutonomyMode::Manual,
                allowed_profiles: vec![ProfileId("qa-runner".into())],
            },
            3_500,
        )
        .unwrap();
    assert!(tk_qa.active);
    assert_eq!(rx.try_recv().unwrap(), tk_qa);

    // Dispatch checks for bot-a:
    // - allowed node + allowed profile -> ok
    let matched = takeovers
        .assert_bot_can_dispatch(
            &ProjectId("proj-hitch".into()),
            &BotId("bot-a".into()),
            &ProfileId("coder".into()),
            &NodeId("node-mac".into()),
        )
        .unwrap();
    assert_eq!(matched.takeover_id, TakeoverId("tk-a".into()));

    // - unchecked node-win -> rejected
    assert!(matches!(
        takeovers
            .assert_bot_can_dispatch(
                &ProjectId("proj-hitch".into()),
                &BotId("bot-a".into()),
                &ProfileId("coder".into()),
                &NodeId("node-win".into()),
            )
            .unwrap_err(),
        OrchestratorError::Invalid(_)
    ));

    // - profile outside allowed_profiles -> rejected
    assert!(matches!(
        takeovers
            .assert_bot_can_dispatch(
                &ProjectId("proj-hitch".into()),
                &BotId("bot-a".into()),
                &ProfileId("deployer".into()),
                &NodeId("node-mac".into()),
            )
            .unwrap_err(),
        OrchestratorError::Invalid(_)
    ));

    // One-click handoff: bind bot-b to same (proj-hitch, lead).
    // Previous lead takeover tk-a must automatically become active = false and broadcast first.
    let tk_b = takeovers
        .bind(
            TakeoverBindParams {
                takeover_id: Some(TakeoverId("tk-b".into())),
                project_id: ProjectId("proj-hitch".into()),
                bot_id: BotId("bot-b".into()),
                role: "lead".into(),
                autonomy_mode: AutonomyMode::Autonomous,
                allowed_profiles: vec![],
            },
            4_000,
        )
        .unwrap();
    assert!(tk_b.active);

    let deactivated_ev = rx.try_recv().unwrap();
    assert_eq!(deactivated_ev.takeover_id, TakeoverId("tk-a".into()));
    assert!(!deactivated_ev.active);
    let activated_ev = rx.try_recv().unwrap();
    assert_eq!(activated_ev, tk_b);

    // Verify stored states: tk-a inactive, tk-qa still active, tk-b active.
    assert!(!takeovers.get(&TakeoverId("tk-a".into())).unwrap().unwrap().active);
    assert!(takeovers.get(&TakeoverId("tk-qa".into())).unwrap().unwrap().active);
    assert!(takeovers.get(&TakeoverId("tk-b".into())).unwrap().unwrap().active);

    // bot-a can no longer dispatch "coder" (lead was handed off), only "qa-runner" via tk-qa.
    assert!(matches!(
        takeovers
            .assert_bot_can_dispatch(
                &ProjectId("proj-hitch".into()),
                &BotId("bot-a".into()),
                &ProfileId("coder".into()),
                &NodeId("node-mac".into()),
            )
            .unwrap_err(),
        OrchestratorError::Invalid(_)
    ));
    assert_eq!(
        takeovers
            .assert_bot_can_dispatch(
                &ProjectId("proj-hitch".into()),
                &BotId("bot-a".into()),
                &ProfileId("qa-runner".into()),
                &NodeId("node-mac".into()),
            )
            .unwrap()
            .takeover_id,
        TakeoverId("tk-qa".into())
    );

    // bot-b has empty allowed_profiles (any profile allowed) and can see node-win.
    assert_eq!(
        takeovers
            .assert_bot_can_dispatch(
                &ProjectId("proj-hitch".into()),
                &BotId("bot-b".into()),
                &ProfileId("any-profile".into()),
                &NodeId("node-win".into()),
            )
            .unwrap()
            .takeover_id,
        TakeoverId("tk-b".into())
    );

    // Unbind tk-b -> broadcasts active = false and blocks subsequent dispatch.
    assert!(
        takeovers
            .unbind(
                TakeoverUnbindParams {
                    takeover_id: TakeoverId("tk-b".into()),
                },
                5_000,
            )
            .unwrap()
    );
    let unbind_ev = rx.try_recv().unwrap();
    assert_eq!(unbind_ev.takeover_id, TakeoverId("tk-b".into()));
    assert!(!unbind_ev.active);

    // Second unbind is idempotent false.
    assert!(
        !takeovers
            .unbind(
                TakeoverUnbindParams {
                    takeover_id: TakeoverId("tk-b".into()),
                },
                5_001,
            )
            .unwrap()
    );

    assert!(matches!(
        takeovers
            .assert_bot_can_dispatch(
                &ProjectId("proj-hitch".into()),
                &BotId("bot-b".into()),
                &ProfileId("any-profile".into()),
                &NodeId("node-win".into()),
            )
            .unwrap_err(),
        OrchestratorError::Invalid(_)
    ));

    // List filters work as expected.
    let all_project = takeovers
        .list(TakeoverListParams {
            project_id: Some(ProjectId("proj-hitch".into())),
            bot_id: None,
        })
        .unwrap();
    assert_eq!(all_project.len(), 3);
    let only_b = takeovers
        .list(TakeoverListParams {
            project_id: Some(ProjectId("proj-hitch".into())),
            bot_id: Some(BotId("bot-b".into())),
        })
        .unwrap();
    assert_eq!(only_b.len(), 1);
    assert!(!only_b[0].active);
}

#[test]
fn p1_7_sleeping_put_mind_preserves_db_baseline_across_cold_restart() {
    let (dir, storage) = open_storage();
    let mind = Arc::new(FsBotMindProvider::new(dir.path().join("mind")));
    let lifecycle = Arc::new(RecordingLifecycle::default());
    let bots = BotHostManager::new(storage.clone(), mind.clone(), lifecycle.clone());

    let bot_id = BotId("bot-cold-mind".into());
    bots.upsert_bot(bot_params("bot-cold-mind", "Cold Mind", &["node-mac"]), 1_000)
        .unwrap();
    let v1 = bots
        .put_mind(
            BotMindUpdateParams {
                bot_id: bot_id.clone(),
                soul_md: Some("# Soul v1".into()),
                memory_md: Some("# Memory v1".into()),
            },
            2_000,
        )
        .unwrap();

    bots.sleep_bot(&bot_id, 3_000).unwrap();

    // Update SOUL.md via RPC while sleeping: disk gets v2, DB MUST preserve v1 injected baseline!
    let v2 = bots
        .put_mind(
            BotMindUpdateParams {
                bot_id: bot_id.clone(),
                soul_md: Some("# Soul v2 while sleeping".into()),
                memory_md: None,
            },
            4_000,
        )
        .unwrap();
    assert_ne!(v2.soul_sha256, v1.soul_sha256);
    let persisted_while_sleeping = storage.get_bot(&bot_id).unwrap().unwrap();
    assert_eq!(
        persisted_while_sleeping.soul_sha256.as_deref(),
        Some(v1.soul_sha256.as_str()),
        "DB must retain last-injected soul_sha256 baseline while bot is sleeping"
    );

    // Cold restart (brand new BotHostManager with empty in-memory state):
    // wake_bot MUST detect the sleeping put_mind change and return inject_soul == true!
    let restarted = BotHostManager::new(storage.clone(), mind, lifecycle);
    let wake = restarted.wake_bot(&bot_id, 5_000).unwrap();
    assert!(
        wake.inject_soul,
        "cold restart after sleeping put_mind must re-inject updated SOUL.md"
    );
    assert!(!wake.inject_memory);
    assert_eq!(
        wake.bot.soul_sha256.as_deref(),
        Some(v2.soul_sha256.as_str())
    );
}

#[test]
fn p1_6_concurrent_bot_delete_and_takeover_bind_maintain_invariants() {
    use std::sync::Barrier;

    let (_dir, storage) = open_storage();
    seed_project(&storage, "proj-race", "Race Project");

    let bots = BotHostManager::with_defaults(storage.clone());
    let takeovers = ProjectTakeoverManager::new(storage.clone());

    // 1. Concurrent bot.delete(B) vs takeover.bind(P, B, role) must never leave a dangling active takeover.
    for round in 0..30 {
        let bid = BotId(format!("bot-race-{round}"));
        bots.upsert_bot(
            bot_params(&bid.0, "Race Bot", &["node-mac"]),
            10_000 + round,
        )
        .unwrap();

        let barrier = Barrier::new(2);
        std::thread::scope(|s| {
            let bots_ref = &bots;
            let takeovers_ref = &takeovers;
            let bid_del = bid.clone();
            let bid_bind = bid.clone();
            let bar = &barrier;
            s.spawn(move || {
                bar.wait();
                let _ = bots_ref.delete_bot(&bid_del);
            });
            s.spawn(move || {
                bar.wait();
                let _ = takeovers_ref.bind(
                    TakeoverBindParams {
                        takeover_id: Some(TakeoverId(format!("tk-race-{round}"))),
                        project_id: ProjectId("proj-race".into()),
                        bot_id: bid_bind,
                        role: "lead".into(),
                        autonomy_mode: AutonomyMode::Supervised,
                        allowed_profiles: vec![],
                    },
                    20_000 + round,
                );
            });
        });

        assert!(
            storage.get_bot(&bid).unwrap().is_none(),
            "round {round}: bot must be deleted"
        );
        let active_for_deleted: Vec<_> = storage
            .list_project_takeovers(Some(&ProjectId("proj-race".into())), Some(&bid))
            .unwrap()
            .into_iter()
            .filter(|t| t.active)
            .collect();
        assert!(
            active_for_deleted.is_empty(),
            "round {round}: dangling active takeover left for deleted bot: {active_for_deleted:?}"
        );
    }

    // 2. Concurrent dual takeover.bind(P, *, same_role) must leave at most 1 active takeover for that role.
    bots.upsert_bot(bot_params("bot-c1", "C1", &["node-mac"]), 30_000)
        .unwrap();
    bots.upsert_bot(bot_params("bot-c2", "C2", &["node-mac"]), 30_001)
        .unwrap();
    for round in 0..30 {
        let barrier = Barrier::new(2);
        std::thread::scope(|s| {
            let t1 = &takeovers;
            let t2 = &takeovers;
            let bar = &barrier;
            s.spawn(move || {
                bar.wait();
                t1.bind(
                    TakeoverBindParams {
                        takeover_id: Some(TakeoverId(format!("tk-dual-a-{round}"))),
                        project_id: ProjectId("proj-race".into()),
                        bot_id: BotId("bot-c1".into()),
                        role: "architect".into(),
                        autonomy_mode: AutonomyMode::Supervised,
                        allowed_profiles: vec![],
                    },
                    40_000 + round,
                )
                .unwrap();
            });
            s.spawn(move || {
                bar.wait();
                t2.bind(
                    TakeoverBindParams {
                        takeover_id: Some(TakeoverId(format!("tk-dual-b-{round}"))),
                        project_id: ProjectId("proj-race".into()),
                        bot_id: BotId("bot-c2".into()),
                        role: "architect".into(),
                        autonomy_mode: AutonomyMode::Autonomous,
                        allowed_profiles: vec![],
                    },
                    40_000 + round,
                )
                .unwrap();
            });
        });

        let active_arch: Vec<_> = storage
            .list_project_takeovers(Some(&ProjectId("proj-race".into())), None)
            .unwrap()
            .into_iter()
            .filter(|t| t.active && t.role == "architect")
            .collect();
        assert_eq!(
            active_arch.len(),
            1,
            "round {round}: expected exactly 1 active takeover for role=architect, got {active_arch:?}"
        );
    }
}

#[test]
fn rebind_existing_takeover_preserves_deactivated_competitor_hlc_key() {
    let (_dir, storage) = open_storage();
    seed_project(&storage, "proj-rebind-hlc", "Rebind HLC");

    let bots = BotHostManager::with_defaults(storage.clone());
    let takeovers = ProjectTakeoverManager::new(storage.clone());
    let mut rx = takeovers.subscribe();

    bots.upsert_bot(bot_params("bot-1", "Bot 1", &["node-mac"]), 1_000)
        .unwrap();
    bots.upsert_bot(bot_params("bot-2", "Bot 2", &["node-mac"]), 1_000)
        .unwrap();

    // Seed existing inactive takeover T1 with hlc_1 and active competing takeover T2 with hlc_2
    // on the same (project_id, role).
    storage
        .upsert_project_takeover(&hitchd_protocol::ProjectTakeover {
            takeover_id: TakeoverId("tk-1".into()),
            project_id: ProjectId("proj-rebind-hlc".into()),
            bot_id: BotId("bot-1".into()),
            role: "lead".into(),
            autonomy_mode: AutonomyMode::Supervised,
            allowed_profiles: vec![],
            active: false,
            last_hlc_key: "hlc_1".into(),
        })
        .unwrap();
    storage
        .upsert_project_takeover(&hitchd_protocol::ProjectTakeover {
            takeover_id: TakeoverId("tk-2".into()),
            project_id: ProjectId("proj-rebind-hlc".into()),
            bot_id: BotId("bot-2".into()),
            role: "lead".into(),
            autonomy_mode: AutonomyMode::Autonomous,
            allowed_profiles: vec![],
            active: true,
            last_hlc_key: "hlc_2".into(),
        })
        .unwrap();

    // Rebinding T1 (which carries existing_hlc = hlc_1) overrides T2 without overwriting T2's hlc_2.
    let (saved, deactivated) = takeovers
        .bind_with_deactivated(
            TakeoverBindParams {
                takeover_id: Some(TakeoverId("tk-1".into())),
                project_id: ProjectId("proj-rebind-hlc".into()),
                bot_id: BotId("bot-1".into()),
                role: "lead".into(),
                autonomy_mode: AutonomyMode::Autonomous,
                allowed_profiles: vec![ProfileId("architect".into())],
            },
            2_000,
        )
        .unwrap();

    assert_eq!(saved.takeover_id, TakeoverId("tk-1".into()));
    assert!(saved.active);
    assert_eq!(saved.last_hlc_key, "hlc_1");

    assert_eq!(deactivated.len(), 1);
    assert_eq!(deactivated[0].takeover_id, TakeoverId("tk-2".into()));
    assert!(!deactivated[0].active);
    assert_eq!(
        deactivated[0].last_hlc_key, "hlc_2",
        "deactivated competing takeover must preserve its own last_hlc_key"
    );

    let stored_t2 = storage
        .get_project_takeover(&TakeoverId("tk-2".into()))
        .unwrap()
        .unwrap();
    assert!(!stored_t2.active);
    assert_eq!(stored_t2.last_hlc_key, "hlc_2");

    let active_leads: Vec<_> = takeovers
        .list(TakeoverListParams {
            project_id: Some(ProjectId("proj-rebind-hlc".into())),
            bot_id: None,
        })
        .unwrap()
        .into_iter()
        .filter(|t| t.active && t.role == "lead")
        .collect();
    assert_eq!(active_leads.len(), 1);
    assert_eq!(active_leads[0].takeover_id, TakeoverId("tk-1".into()));

    let ev_deactivated = rx.try_recv().unwrap();
    assert_eq!(ev_deactivated.takeover_id, TakeoverId("tk-2".into()));
    assert!(!ev_deactivated.active);
    assert_eq!(ev_deactivated.last_hlc_key, "hlc_2");
    let ev_saved = rx.try_recv().unwrap();
    assert_eq!(ev_saved, saved);
}

#[test]
fn bot_host_mind_history_rollback_session_freeze_and_read_only_isolation() {
    let (dir, storage) = open_storage();
    let mind_store = Arc::new(BotMindStore::new(
        dir.path().join("mind"),
        SecretRedactor::default(),
    ));
    let lifecycle = Arc::new(RecordingLifecycle::default());
    let bots = BotHostManager::new(storage.clone(), mind_store.clone(), lifecycle);

    let bot_id = BotId("bot-lody-mind".into());
    bots.upsert_bot(
        bot_params("bot-lody-mind", "Lody Mind Bot", &["node-mac"]),
        1_000,
    )
    .unwrap();

    // Write v1 and v2 via put_mind_checked (ReadWrite).
    let v1 = bots
        .put_mind_checked(
            BotMindUpdateParams {
                bot_id: bot_id.clone(),
                soul_md: Some("# Soul v1".into()),
                memory_md: Some("# Memory v1".into()),
            },
            BotMindAccessMode::ReadWrite,
            2_000,
        )
        .unwrap();
    let v2 = bots
        .put_mind_checked(
            BotMindUpdateParams {
                bot_id: bot_id.clone(),
                soul_md: Some("# Soul v2".into()),
                memory_md: Some("# Memory v2".into()),
            },
            BotMindAccessMode::ReadWrite,
            3_000,
        )
        .unwrap();

    // History initially reports session_frozen == false and 2 commits newest-first.
    let hist = bots.mind_history(&bot_id, Some(20)).unwrap();
    assert_eq!(hist.bot_id, bot_id);
    assert!(!hist.session_frozen);
    assert_eq!(hist.commits.len(), 2);
    let c1_oid = hist.commits[1].commit_oid.clone();

    // ReadOnly isolation blocks both put_mind_checked and rollback_mind without mutating state.
    assert!(matches!(
        bots.put_mind_checked(
            BotMindUpdateParams {
                bot_id: bot_id.clone(),
                soul_md: Some("# Blocked".into()),
                memory_md: None,
            },
            BotMindAccessMode::ReadOnly,
            3_500,
        ),
        Err(OrchestratorError::BotMind(
            BotMindError::ReadOnlyAccessDenied
        ))
    ));
    assert!(matches!(
        bots.rollback_mind(&bot_id, &c1_oid, BotMindAccessMode::ReadOnly, 3_600),
        Err(OrchestratorError::BotMind(
            BotMindError::ReadOnlyAccessDenied
        ))
    ));
    assert_eq!(bots.get_mind(&bot_id).unwrap(), v2);
    assert_eq!(bots.mind_history(&bot_id, None).unwrap().commits.len(), 2);

    // Freeze session s1 on binding b1 -> captures v2 and flips session_frozen to true.
    let frozen_s1 = bots
        .get_or_freeze_mind_session(&bot_id, "s1", "b1")
        .unwrap();
    assert_eq!(frozen_s1.soul_md, "# Soul v2");
    assert!(bots.has_frozen_session(&bot_id));
    assert!(bots.mind_history(&bot_id, None).unwrap().session_frozen);

    // Rollback to v1 while s1 is active: disk and DB update to v1, history appends commit #3,
    // and session_frozen remains true so s1 keeps its frozen v2 prompt cache.
    let rb = bots
        .rollback_mind(&bot_id, &c1_oid[..7], BotMindAccessMode::ReadWrite, 4_000)
        .unwrap();
    assert_eq!(rb.bot_id, bot_id);
    assert_eq!(rb.rolled_back_to, c1_oid);
    assert_ne!(rb.new_commit_oid, c1_oid);
    assert!(rb.session_frozen);

    let after_rb = bots.get_mind(&bot_id).unwrap();
    assert_eq!(after_rb, v1);
    let bot_record = bots.get_bot(&bot_id).unwrap().unwrap();
    assert_eq!(
        bot_record.soul_sha256.as_deref(),
        Some(v1.soul_sha256.as_str())
    );
    assert_eq!(
        bot_record.memory_sha256.as_deref(),
        Some(v1.memory_sha256.as_str())
    );
    assert_eq!(bots.mind_history(&bot_id, None).unwrap().commits.len(), 3);

    // Active session (s1, b1) still sees frozen v2; new session s2 or changed binding b2 sees v1.
    assert_eq!(
        bots.get_or_freeze_mind_session(&bot_id, "s1", "b1")
            .unwrap()
            .soul_md,
        "# Soul v2"
    );
    assert_eq!(
        bots.get_or_freeze_mind_session(&bot_id, "s2", "b1")
            .unwrap()
            .soul_md,
        "# Soul v1"
    );
    assert_eq!(
        bots.get_or_freeze_mind_session(&bot_id, "s1", "b2")
            .unwrap()
            .soul_md,
        "# Soul v1"
    );

    // Releasing sessions clears session_frozen.
    bots.release_mind_session(&bot_id, "s1");
    assert!(bots.has_frozen_session(&bot_id));
    bots.release_mind_session(&bot_id, "s2");
    assert!(!bots.has_frozen_session(&bot_id));
    assert!(!bots.mind_history(&bot_id, None).unwrap().session_frozen);

    // Sleeping rollback preserves DB baseline so subsequent wake_bot triggers re-injection.
    bots.sleep_bot(&bot_id, 5_000).unwrap();
    let c2_oid = bots.mind_history(&bot_id, None).unwrap().commits[1]
        .commit_oid
        .clone();
    bots.rollback_mind(&bot_id, &c2_oid, BotMindAccessMode::ReadWrite, 5_500)
        .unwrap();
    let wake = bots.wake_bot(&bot_id, 6_000).unwrap();
    assert!(wake.inject_soul);
    assert!(wake.inject_memory);
    assert_eq!(
        wake.bot.soul_sha256.as_deref(),
        Some(v2.soul_sha256.as_str())
    );

    // Deleting the bot invalidates any frozen sessions.
    bots.get_or_freeze_mind_session(&bot_id, "s3", "b3")
        .unwrap();
    assert!(bots.has_frozen_session(&bot_id));
    assert!(bots.delete_bot(&bot_id).unwrap());
    assert!(!bots.has_frozen_session(&bot_id));
}
