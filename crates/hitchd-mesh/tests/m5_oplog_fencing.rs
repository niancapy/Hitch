use std::{
    collections::BTreeMap,
    fs,
    sync::atomic::{AtomicUsize, Ordering},
};

use hitchd_mesh::{
    oplog::{MeshOplogStore, VersionVector},
    workspace_sync::{
        FencingCheck, FencingEpochValidator, FencingRejectReason, StorageFencingValidator,
        SyncApplyReport, SyncError, SyncOptions, apply_workspace_sync, build_workspace_manifest,
        compute_sync_diff,
    },
};
use hitchd_protocol::{
    AdapterKind, AutonomyMode, BotId, BotRecord, BotSleepStatus, MountId, MountRole, NodeId,
    ProfileFallbackStep, ProfileId, Project, ProjectId, ProjectMount, ProjectTakeover, RunId,
    TakeoverId, ThreadId, WorkerProfile, WorkspaceStrategyKind,
};
use hitchd_storage::{SecretRedactor, Storage};
use rusqlite::{Connection, params};
use serde_json::json;
use tempfile::tempdir;

fn seed_mount_and_lease(
    home: &std::path::Path,
    storage: &Storage,
    mount_id: &str,
    strategy_kind: WorkspaceStrategyKind,
    local_path: &std::path::Path,
    lease: Option<(&str, &str, u64, i64)>,
) {
    let project_id = ProjectId("proj-fencing".into());
    storage
        .upsert_project(&Project {
            project_id: project_id.clone(),
            name: "Fencing Repo".into(),
            conventions_path: None,
            max_auto_cycles: 3,
            verify_commands: vec![],
            last_hlc_key: "0000000000000001:00000000:node-host".into(),
            deleted: false,
        })
        .unwrap();
    storage
        .upsert_mount(&ProjectMount {
            label: None,
            mount_id: MountId(mount_id.into()),
            project_id,
            node_id: NodeId("node-host".into()),
            role: MountRole::WindowsDebug,
            local_path: local_path.to_string_lossy().into_owned(),
            strategy_kind,
            worktree_include: vec![],
            setup_commands: vec![],
            verify_commands: vec![],
            last_hlc_key: "0000000000000002:00000000:node-host".into(),
            deleted: false,
        })
        .unwrap();
    if let Some((run_id, holder_node, epoch, expires_at_ms)) = lease {
        let db = Connection::open(home.join("state.sqlite")).unwrap();
        db.execute(
            "INSERT OR REPLACE INTO mount_exclusive_leases
             (mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![mount_id, run_id, holder_node, epoch as i64, expires_at_ms],
        )
        .unwrap();
    }
}

fn prepare_sync_patch(
    src: &std::path::Path,
    dst: &std::path::Path,
) -> (
    hitchd_mesh::workspace_sync::SyncPlan,
    BTreeMap<String, Vec<u8>>,
) {
    fs::write(dst.join("existing.rs"), b"original-bytes").unwrap();
    fs::write(dst.join("to_delete.rs"), b"keep-until-valid-epoch").unwrap();
    fs::write(src.join("existing.rs"), b"updated-bytes").unwrap();
    fs::write(src.join("added.rs"), b"fresh-file").unwrap();
    let options = SyncOptions::default();
    let source = build_workspace_manifest(src, &options).unwrap();
    let target = build_workspace_manifest(dst, &options).unwrap();
    let plan = compute_sync_diff(&source, &target);
    let blobs = BTreeMap::from([
        ("existing.rs".into(), b"updated-bytes".to_vec()),
        ("added.rs".into(), b"fresh-file".to_vec()),
    ]);
    (plan, blobs)
}

#[test]
fn stale_fencing_epoch_rejected_with_zero_disk_mutations_and_active_epoch_applies() {
    let home = tempdir().unwrap();
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    let storage = Storage::open(home.path(), SecretRedactor::default()).unwrap();
    seed_mount_and_lease(
        home.path(),
        &storage,
        "mnt-exclusive",
        WorkspaceStrategyKind::InPlaceExclusive,
        dst.path(),
        Some(("run-2", "node-worker", 2, 2_000_000)),
    );
    let (plan, blobs) = prepare_sync_patch(src.path(), dst.path());
    let options = SyncOptions::default();
    let validator = StorageFencingValidator::new(&storage);

    // 1. Late packet from disconnected worker carrying old lease_epoch = 1 -> 100% rejected.
    let stale_check = FencingCheck::new(MountId("mnt-exclusive".into()), 1)
        .with_holder_node(NodeId("node-worker".into()))
        .with_now_ms(1_500_000);
    let err = apply_workspace_sync(
        dst.path(),
        &plan,
        &blobs,
        &options,
        Some((&validator, &stale_check)),
    )
    .unwrap_err();
    assert!(
        matches!(
            err,
            SyncError::FencingRejected {
                expected_epoch: 1,
                actual_epoch: Some(2),
                reason: FencingRejectReason::StaleEpoch,
                ..
            }
        ),
        "unexpected error: {err:?}"
    );
    assert_eq!(
        fs::read(dst.path().join("existing.rs")).unwrap(),
        b"original-bytes"
    );
    assert_eq!(
        fs::read(dst.path().join("to_delete.rs")).unwrap(),
        b"keep-until-valid-epoch"
    );
    assert!(!dst.path().join("added.rs").exists());

    // 2. Epoch 0 is always rejected.
    let zero_check = FencingCheck::new(MountId("mnt-exclusive".into()), 0).with_now_ms(1_500_000);
    assert!(matches!(
        apply_workspace_sync(
            dst.path(),
            &plan,
            &blobs,
            &options,
            Some((&validator, &zero_check))
        ),
        Err(SyncError::FencingRejected {
            reason: FencingRejectReason::StaleEpoch,
            ..
        })
    ));

    // 3. Matching epoch 2 but expired lease (boundary == and >) -> 100% rejected.
    for expired_now in [2_000_000, 2_500_000] {
        let expired_check =
            FencingCheck::new(MountId("mnt-exclusive".into()), 2).with_now_ms(expired_now);
        assert!(matches!(
            apply_workspace_sync(
                dst.path(),
                &plan,
                &blobs,
                &options,
                Some((&validator, &expired_check))
            ),
            Err(SyncError::FencingRejected {
                expected_epoch: 2,
                actual_epoch: Some(2),
                reason: FencingRejectReason::ExpiredLease,
                ..
            })
        ));
    }

    // 4. Matching epoch 2 & active lease, but mismatched holder node or run -> rejected.
    let wrong_holder = FencingCheck::new(MountId("mnt-exclusive".into()), 2)
        .with_holder_node(NodeId("node-rogue".into()))
        .with_now_ms(1_500_000);
    assert!(matches!(
        apply_workspace_sync(
            dst.path(),
            &plan,
            &blobs,
            &options,
            Some((&validator, &wrong_holder))
        ),
        Err(SyncError::FencingRejected {
            reason: FencingRejectReason::HolderMismatch,
            ..
        })
    ));
    let wrong_run = FencingCheck::new(MountId("mnt-exclusive".into()), 2)
        .with_holder_run(RunId("run-1".into()))
        .with_now_ms(1_500_000);
    assert!(matches!(
        apply_workspace_sync(
            dst.path(),
            &plan,
            &blobs,
            &options,
            Some((&validator, &wrong_run))
        ),
        Err(SyncError::FencingRejected {
            reason: FencingRejectReason::HolderMismatch,
            ..
        })
    ));

    // Target workspace still has zero mutations after every rejected attempt.
    assert_eq!(
        fs::read(dst.path().join("existing.rs")).unwrap(),
        b"original-bytes"
    );
    assert_eq!(
        fs::read(dst.path().join("to_delete.rs")).unwrap(),
        b"keep-until-valid-epoch"
    );
    assert!(!dst.path().join("added.rs").exists());

    // 5. Missing lease on another InPlaceExclusive mount -> rejected.
    seed_mount_and_lease(
        home.path(),
        &storage,
        "mnt-unleased",
        WorkspaceStrategyKind::InPlaceExclusive,
        dst.path(),
        None,
    );
    let missing_check = FencingCheck::new(MountId("mnt-unleased".into()), 1).with_now_ms(1_500_000);
    assert!(matches!(
        apply_workspace_sync(
            dst.path(),
            &plan,
            &blobs,
            &options,
            Some((&validator, &missing_check))
        ),
        Err(SyncError::FencingRejected {
            actual_epoch: None,
            reason: FencingRejectReason::MissingLease,
            ..
        })
    ));

    // 6. Active lease with matching epoch = 2, holder node, and holder run -> applies cleanly.
    let valid_check = FencingCheck::new(MountId("mnt-exclusive".into()), 2)
        .with_holder_node(NodeId("node-worker".into()))
        .with_holder_run(RunId("run-2".into()))
        .with_now_ms(1_500_000);
    let report = apply_workspace_sync(
        dst.path(),
        &plan,
        &blobs,
        &options,
        Some((&validator, &valid_check)),
    )
    .unwrap();
    assert_eq!(
        report,
        SyncApplyReport {
            written: 2,
            deleted: 1,
        }
    );
    assert_eq!(
        fs::read(dst.path().join("existing.rs")).unwrap(),
        b"updated-bytes"
    );
    assert_eq!(
        fs::read(dst.path().join("added.rs")).unwrap(),
        b"fresh-file"
    );
    assert!(!dst.path().join("to_delete.rs").exists());

    // 7. Released tombstone (i64::MIN clamped by Storage) -> rejected as ExpiredLease.
    let db = Connection::open(home.path().join("state.sqlite")).unwrap();
    db.execute(
        "UPDATE mount_exclusive_leases SET expires_at_ms = ?2 WHERE mount_id = ?1",
        params!["mnt-exclusive", i64::MIN],
    )
    .unwrap();
    assert!(matches!(
        apply_workspace_sync(
            dst.path(),
            &plan,
            &blobs,
            &options,
            Some((&validator, &valid_check))
        ),
        Err(SyncError::FencingRejected {
            expected_epoch: 2,
            actual_epoch: Some(2),
            reason: FencingRejectReason::ExpiredLease,
            ..
        })
    ));
}

#[test]
fn read_only_mount_rejected_worktree_policy_and_pre_mutation_recheck() {
    let home = tempdir().unwrap();
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    let storage = Storage::open(home.path(), SecretRedactor::default()).unwrap();
    let (plan, blobs) = prepare_sync_patch(src.path(), dst.path());
    let options = SyncOptions::default();
    let validator = StorageFencingValidator::new(&storage);

    // ReadOnly mount rejects writes even with a live lease row.
    seed_mount_and_lease(
        home.path(),
        &storage,
        "mnt-ro",
        WorkspaceStrategyKind::ReadOnly,
        dst.path(),
        Some(("run-1", "node-worker", 1, 9_999_999)),
    );
    let ro_check = FencingCheck::new(MountId("mnt-ro".into()), 1).with_now_ms(1_000);
    assert!(matches!(
        apply_workspace_sync(
            dst.path(),
            &plan,
            &blobs,
            &options,
            Some((&validator, &ro_check))
        ),
        Err(SyncError::ReadOnlyMount { .. })
    ));
    assert_eq!(
        fs::read(dst.path().join("existing.rs")).unwrap(),
        b"original-bytes"
    );

    // Pre-mutation TOCTOU check: validator passes on first check, then fails right before disk I/O.
    struct PreemptedMidFlight(AtomicUsize);
    impl FencingEpochValidator for PreemptedMidFlight {
        fn validate_fencing(&self, check: &FencingCheck) -> Result<(), SyncError> {
            if self.0.fetch_add(1, Ordering::SeqCst) == 0 {
                Ok(())
            } else {
                Err(SyncError::FencingRejected {
                    mount_id: check.mount_id.clone(),
                    expected_epoch: check.expected_epoch,
                    actual_epoch: Some(check.expected_epoch + 1),
                    reason: FencingRejectReason::StaleEpoch,
                })
            }
        }
    }
    let mid_flight = PreemptedMidFlight(AtomicUsize::new(0));
    let check = FencingCheck::new(MountId("mnt-ro".into()), 1);
    assert!(matches!(
        apply_workspace_sync(
            dst.path(),
            &plan,
            &blobs,
            &options,
            Some((&mid_flight, &check))
        ),
        Err(SyncError::FencingRejected {
            expected_epoch: 1,
            actual_epoch: Some(2),
            reason: FencingRejectReason::StaleEpoch,
            ..
        })
    ));
    assert_eq!(mid_flight.0.load(Ordering::SeqCst), 2);
    assert_eq!(
        fs::read(dst.path().join("existing.rs")).unwrap(),
        b"original-bytes"
    );
    assert_eq!(
        fs::read(dst.path().join("to_delete.rs")).unwrap(),
        b"keep-until-valid-epoch"
    );
    assert!(!dst.path().join("added.rs").exists());

    // GitWorktree without require_lease allows sync; with require_lease enforces lease.
    seed_mount_and_lease(
        home.path(),
        &storage,
        "mnt-wt",
        WorkspaceStrategyKind::GitWorktree,
        dst.path(),
        None,
    );
    let wt_required = FencingCheck::new(MountId("mnt-wt".into()), 1)
        .require_lease(true)
        .with_now_ms(1_000);
    assert!(matches!(
        apply_workspace_sync(
            dst.path(),
            &plan,
            &blobs,
            &options,
            Some((&validator, &wt_required))
        ),
        Err(SyncError::FencingRejected {
            reason: FencingRejectReason::MissingLease,
            ..
        })
    ));
    let wt_optional = FencingCheck::new(MountId("mnt-wt".into()), 0).with_now_ms(1_000);
    let report = apply_workspace_sync(
        dst.path(),
        &plan,
        &blobs,
        &options,
        Some((&validator, &wt_optional)),
    )
    .unwrap();
    assert_eq!(
        report,
        SyncApplyReport {
            written: 2,
            deleted: 1,
        }
    );
}

#[test]
fn m5_four_entities_and_profile_converge_across_offline_pages_with_storage_readback() {
    let dir_a = tempdir().unwrap();
    let dir_b = tempdir().unwrap();
    let storage_a = Storage::open(dir_a.path(), SecretRedactor::default()).unwrap();
    let storage_b = Storage::open(dir_b.path(), SecretRedactor::default()).unwrap();
    let mut node_a = MeshOplogStore::open(
        dir_a.path(),
        &storage_a,
        NodeId("node-a".into()),
        SecretRedactor::default(),
    )
    .unwrap();
    let mut node_b = MeshOplogStore::open(
        dir_b.path(),
        &storage_b,
        NodeId("node-b".into()),
        SecretRedactor::default(),
    )
    .unwrap();

    let project = Project {
        project_id: ProjectId("proj-m5".into()),
        name: "Hitch M5".into(),
        conventions_path: Some("AGENTS.md".into()),
        max_auto_cycles: 5,
        verify_commands: vec!["cargo test -p hitchd-mesh".into(), "pnpm verify".into()],
        last_hlc_key: String::new(),
        deleted: false,
    };
    let mount = ProjectMount {
        label: None,
        mount_id: MountId("mnt-a".into()),
        project_id: project.project_id.clone(),
        node_id: NodeId("node-a".into()),
        role: MountRole::PrimaryDev,
        local_path: "/repos/hitch-a".into(),
        strategy_kind: WorkspaceStrategyKind::GitWorktree,
        worktree_include: vec![".env.local".into()],
        setup_commands: vec!["pnpm install --frozen-lockfile".into()],
        verify_commands: vec!["cargo test".into()],
        last_hlc_key: String::new(),
        deleted: false,
    };
    let bot = BotRecord {
        bot_id: BotId("bot-guardian".into()),
        name: "Guardian Bot".into(),
        host_node_id: NodeId("node-a".into()),
        visible_nodes: vec![NodeId("node-a".into()), NodeId("node-b".into())],
        default_profile: ProfileId("prof-coder".into()),
        soul_sha256: Some("1".repeat(64)),
        memory_sha256: Some("2".repeat(64)),
        home_thread_id: Some(ThreadId("th-bot-home".into())),
        sleep_status: BotSleepStatus::Sleeping,
        last_active_at_ms: 1_700_000_009_999,
        last_hlc_key: String::new(),
        deleted: false,
    };
    let takeover = ProjectTakeover {
        takeover_id: TakeoverId("tk-1".into()),
        project_id: project.project_id.clone(),
        bot_id: bot.bot_id.clone(),
        role: "release-owner".into(),
        autonomy_mode: AutonomyMode::Autonomous,
        allowed_profiles: vec![
            ProfileId("prof-coder".into()),
            ProfileId("prof-review".into()),
        ],
        active: true,
        last_hlc_key: String::new(),
    };
    let profile = WorkerProfile {
        profile_id: ProfileId("prof-coder".into()),
        name: "M5 Coder".into(),
        description: "Runs Rust verification".into(),
        primary_adapter: AdapterKind::BuiltinPi,
        default_node_id: Some(NodeId("node-a".into())),
        default_model: Some("claude-sonnet-4-5".into()),
        default_effort: Some("high".into()),
        system_prompt_prefix: Some("Stay concise".into()),
        fallback_chain: vec![ProfileFallbackStep {
            adapter: AdapterKind::Codex,
            node_id: Some(NodeId("node-b".into())),
            model: Some("gpt-5".into()),
            effort: None,
        }],
        max_turn_budget_usd: Some(3.25),
        updated_at_ms: 1_700_000_000_555,
    };

    let op_proj = node_a
        .record_local_op(
            "project",
            &project.project_id.0,
            "upsert",
            serde_json::to_value(&project).unwrap(),
        )
        .unwrap();
    let op_mount = node_a
        .record_local_op(
            "mount",
            &mount.mount_id.0,
            "upsert",
            serde_json::to_value(&mount).unwrap(),
        )
        .unwrap();
    let op_bot = node_a
        .record_local_op(
            "bot",
            &bot.bot_id.0,
            "upsert",
            serde_json::to_value(&bot).unwrap(),
        )
        .unwrap();
    let op_takeover = node_a
        .record_local_op(
            "takeover",
            &takeover.takeover_id.0,
            "upsert",
            serde_json::to_value(&takeover).unwrap(),
        )
        .unwrap();
    let _op_profile = node_a
        .record_local_op(
            "profile",
            &profile.profile_id.0,
            "upsert",
            serde_json::to_value(&profile).unwrap(),
        )
        .unwrap();

    // Paginate offline oplog in small pages of 2 ops until converged.
    let mut pages = 0;
    let mut total_applied = 0;
    loop {
        let page = node_a
            .export_ops_since(&node_b.version_vector().unwrap(), 2)
            .unwrap();
        if page.is_empty() {
            break;
        }
        pages += 1;
        let report = node_b.apply_remote_ops(&page).unwrap();
        total_applied += report.applied;
        assert_eq!(report.stale, 0);
        assert_eq!(report.duplicates, 0);
    }
    assert_eq!(pages, 3);
    assert_eq!(total_applied, 5);
    assert_eq!(
        node_a.version_vector().unwrap(),
        node_b.version_vector().unwrap()
    );

    // Read back all 4 M5 entities + worker_profile via Node B's Storage.
    let mut expected_project = project;
    expected_project.last_hlc_key = op_proj.hlc.canonical_key();
    assert_eq!(
        storage_b.get_project(&expected_project.project_id).unwrap(),
        Some(expected_project)
    );

    let mut expected_mount = mount;
    expected_mount.last_hlc_key = op_mount.hlc.canonical_key();
    assert_eq!(
        storage_b.get_mount(&expected_mount.mount_id).unwrap(),
        Some(expected_mount)
    );

    let mut expected_bot = bot;
    expected_bot.last_hlc_key = op_bot.hlc.canonical_key();
    assert_eq!(
        storage_b.get_bot(&expected_bot.bot_id).unwrap(),
        Some(expected_bot)
    );

    let mut expected_takeover = takeover;
    expected_takeover.last_hlc_key = op_takeover.hlc.canonical_key();
    assert_eq!(
        storage_b
            .get_project_takeover(&expected_takeover.takeover_id)
            .unwrap(),
        Some(expected_takeover)
    );

    assert_eq!(
        storage_b.get_worker_profile(&profile.profile_id).unwrap(),
        Some(profile)
    );

    // Out-of-order & duplicate replay is 100% idempotent.
    let mut all_ops = node_a.export_ops_since(&VersionVector::new(), 20).unwrap();
    all_ops.reverse();
    let dup_report = node_b.apply_remote_ops(&all_ops).unwrap();
    assert_eq!(dup_report.applied, 0);
    assert_eq!(dup_report.stale, 0);
    assert_eq!(dup_report.duplicates, 5);
}

#[test]
fn m5_bidirectional_lww_convergence_tombstones_and_legacy_bot_compat() {
    let dir_a = tempdir().unwrap();
    let dir_b = tempdir().unwrap();
    let storage_a = Storage::open(dir_a.path(), SecretRedactor::default()).unwrap();
    let storage_b = Storage::open(dir_b.path(), SecretRedactor::default()).unwrap();
    let mut node_a = MeshOplogStore::open(
        dir_a.path(),
        &storage_a,
        NodeId("node-a".into()),
        SecretRedactor::default(),
    )
    .unwrap();
    let mut node_b = MeshOplogStore::open(
        dir_b.path(),
        &storage_b,
        NodeId("node-b".into()),
        SecretRedactor::default(),
    )
    .unwrap();

    // Seed shared base project, bot (legacy payload omitting sleep_status/last_active_at_ms), profile.
    node_a
        .record_local_op("project", "p1", "upsert", json!({"name": "Shared"}))
        .unwrap();
    node_a
        .record_local_op(
            "bot",
            "b1",
            "upsert",
            json!({
                "name": "LegacyBot",
                "host_node_id": "node-a",
                "visible_nodes": ["node-a"],
                "default_profile": "prof-1"
            }),
        )
        .unwrap();
    node_a
        .record_local_op(
            "profile",
            "prof-1",
            "upsert",
            json!({
                "name": "Initial Profile",
                "primary_adapter": {"slot": "builtin_pi"},
                "updated_at_ms": 100
            }),
        )
        .unwrap();
    let initial = node_a.export_ops_since(&VersionVector::new(), 10).unwrap();
    assert_eq!(node_b.apply_remote_ops(&initial).unwrap().applied, 3);

    // Legacy bot payload defaults to Awake and last_active_at_ms = 0.
    let legacy_bot = storage_b.get_bot(&BotId("b1".into())).unwrap().unwrap();
    assert_eq!(legacy_bot.sleep_status, BotSleepStatus::Awake);
    assert_eq!(legacy_bot.last_active_at_ms, 0);

    // Concurrent offline edits on A and B for bot + profile.
    let bot_a = node_a
        .record_local_op(
            "bot",
            "b1",
            "upsert",
            json!({
                "name": "BotFromA",
                "host_node_id": "node-a",
                "visible_nodes": ["node-a"],
                "default_profile": "prof-1",
                "sleep_status": "sleeping",
                "last_active_at_ms": 500
            }),
        )
        .unwrap();
    let bot_b = node_b
        .record_local_op(
            "bot",
            "b1",
            "upsert",
            json!({
                "name": "BotFromB",
                "host_node_id": "node-a",
                "visible_nodes": ["node-a", "node-b"],
                "default_profile": "prof-1",
                "sleep_status": "awake",
                "last_active_at_ms": 900
            }),
        )
        .unwrap();
    let prof_a = node_a
        .record_local_op(
            "profile",
            "prof-1",
            "upsert",
            json!({
                "name": "ProfileA",
                "primary_adapter": {"slot": "codex"},
                "updated_at_ms": 500
            }),
        )
        .unwrap();
    let prof_b = node_b
        .record_local_op(
            "profile",
            "prof-1",
            "upsert",
            json!({
                "name": "ProfileB",
                "primary_adapter": {"slot": "claude"},
                "updated_at_ms": 900
            }),
        )
        .unwrap();

    // Deliver B's ops out of order (second op before first) to verify pending buffer + LWW.
    let b_ops = node_b
        .export_ops_since(&node_a.version_vector().unwrap(), 10)
        .unwrap();
    assert_eq!(b_ops.len(), 2);
    node_a.apply_remote_ops(&b_ops[1..]).unwrap();
    node_a.apply_remote_ops(&b_ops[..1]).unwrap();

    let a_ops = node_a
        .export_ops_since(&node_b.version_vector().unwrap(), 10)
        .unwrap();
    node_b.apply_remote_ops(&a_ops).unwrap();

    let winning_bot_name = if bot_a.hlc > bot_b.hlc {
        "BotFromA"
    } else {
        "BotFromB"
    };
    let winning_prof_name = if prof_a.hlc > prof_b.hlc {
        "ProfileA"
    } else {
        "ProfileB"
    };
    assert_eq!(
        storage_a.get_bot(&BotId("b1".into())).unwrap(),
        storage_b.get_bot(&BotId("b1".into())).unwrap()
    );
    assert_eq!(
        storage_a
            .get_bot(&BotId("b1".into()))
            .unwrap()
            .unwrap()
            .name,
        winning_bot_name
    );
    assert_eq!(
        storage_a
            .get_worker_profile(&ProfileId("prof-1".into()))
            .unwrap(),
        storage_b
            .get_worker_profile(&ProfileId("prof-1".into()))
            .unwrap()
    );
    assert_eq!(
        storage_a
            .get_worker_profile(&ProfileId("prof-1".into()))
            .unwrap()
            .unwrap()
            .name,
        winning_prof_name
    );

    // Tombstones propagate across takeover, bot, profile, and project.
    node_a
        .record_local_op(
            "takeover",
            "tk1",
            "upsert",
            json!({"project_id":"p1","bot_id":"b1","role":"owner","autonomy_mode":"supervised","allowed_profiles":["prof-1"],"active":true}),
        )
        .unwrap();
    let created = node_a
        .export_ops_since(&node_b.version_vector().unwrap(), 10)
        .unwrap();
    assert_eq!(node_b.apply_remote_ops(&created).unwrap().applied, 1);

    node_a
        .record_local_op("takeover", "tk1", "delete", json!(null))
        .unwrap();
    node_a
        .record_local_op("bot", "b1", "delete", json!(null))
        .unwrap();
    node_a
        .record_local_op("profile", "prof-1", "delete", json!(null))
        .unwrap();
    node_a
        .record_local_op("project", "p1", "delete", json!(null))
        .unwrap();

    let deletes = node_a
        .export_ops_since(&node_b.version_vector().unwrap(), 20)
        .unwrap();
    assert_eq!(node_b.apply_remote_ops(&deletes).unwrap().applied, 4);

    assert!(
        !storage_b
            .get_project_takeover(&TakeoverId("tk1".into()))
            .unwrap()
            .unwrap()
            .active
    );
    assert!(storage_b.get_bot(&BotId("b1".into())).unwrap().is_none());
    assert!(
        storage_b
            .get_worker_profile(&ProfileId("prof-1".into()))
            .unwrap()
            .is_none()
    );
    assert!(
        storage_b
            .get_project(&ProjectId("p1".into()))
            .unwrap()
            .is_none()
    );
}

#[test]
fn mount_label_lww_converges_and_legacy_omission_only_inherits_live_labels() {
    let dir_a = tempdir().unwrap();
    let dir_b = tempdir().unwrap();
    let storage_a = Storage::open(dir_a.path(), SecretRedactor::default()).unwrap();
    let storage_b = Storage::open(dir_b.path(), SecretRedactor::default()).unwrap();
    let mut a = MeshOplogStore::open(
        dir_a.path(),
        &storage_a,
        NodeId("a".into()),
        SecretRedactor::default(),
    )
    .unwrap();
    let mut b = MeshOplogStore::open(
        dir_b.path(),
        &storage_b,
        NodeId("b".into()),
        SecretRedactor::default(),
    )
    .unwrap();
    let project = a
        .record_local_op("project", "p", "upsert", json!({"name":"App"}))
        .unwrap();
    b.apply_remote_ops(&[project]).unwrap();
    // Both replicas can project this mount without crossing the local ownership fence.
    let id = MountId("m".into());
    let legacy = json!({
        "project_id":"p", "node_id":"owner", "role":"primary-dev",
        "local_path":"workspace", "strategy_kind":"git_worktree"
    });
    let mut named = legacy.clone();
    named["label"] = json!("App");
    let mut cleared = legacy.clone();
    cleared["label"] = json!(null);
    let edit = a
        .record_local_op("mount", &id.0, "upsert", named.clone())
        .unwrap();
    let clear = b
        .record_local_op("mount", &id.0, "upsert", cleared)
        .unwrap();
    assert!(clear.hlc > edit.hlc);
    a.apply_remote_ops(&[clear]).unwrap();
    b.apply_remote_ops(&[edit]).unwrap();
    for storage in [&storage_a, &storage_b] {
        assert_eq!(storage.get_mount(&id).unwrap().unwrap().label, None);
    }

    a.record_local_op("mount", &id.0, "upsert", named).unwrap();
    a.record_local_op("mount", &id.0, "upsert", legacy.clone())
        .unwrap();
    assert_eq!(
        storage_a.get_mount(&id).unwrap().unwrap().label.as_deref(),
        Some("App")
    );
    a.record_local_op("mount", &id.0, "delete", json!({}))
        .unwrap();
    a.record_local_op("mount", &id.0, "upsert", legacy).unwrap();
    assert_eq!(storage_a.get_mount(&id).unwrap().unwrap().label, None);
}

#[test]
fn remote_mount_attack_preserves_local_path_and_fences_stale_workspace_sync() {
    let dir_a = tempdir().unwrap();
    let dir_b = tempdir().unwrap();
    let src_ws = tempdir().unwrap();
    let dst_ws = tempdir().unwrap();
    let storage_a = Storage::open(dir_a.path(), SecretRedactor::default()).unwrap();
    let storage_b = Storage::open(dir_b.path(), SecretRedactor::default()).unwrap();
    let mut node_a = MeshOplogStore::open(
        dir_a.path(),
        &storage_a,
        NodeId("node-a".into()),
        SecretRedactor::default(),
    )
    .unwrap();
    let mut node_b = MeshOplogStore::open(
        dir_b.path(),
        &storage_b,
        NodeId("node-b".into()),
        SecretRedactor::default(),
    )
    .unwrap();

    let local_path = dst_ws.path().to_string_lossy().into_owned();
    let proj = node_b
        .record_local_op("project", "p-own", "upsert", json!({"name": "Owned"}))
        .unwrap();
    let mount_payload = json!({
        "project_id": "p-own",
        "node_id": "node-b",
        "role": "windows-debug",
        "local_path": local_path,
        "strategy_kind": "in_place_exclusive"
    });
    let mount_op = node_b
        .record_local_op("mount", "mnt-b", "upsert", mount_payload.clone())
        .unwrap();

    // Active exclusive lease at epoch 2 held by node-a on node-b's mount.
    let db_b = Connection::open(dir_b.path().join("state.sqlite")).unwrap();
    db_b.execute(
        "INSERT INTO mount_exclusive_leases (mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms)
         VALUES ('mnt-b', 'run-2', 'node-a', 2, 9999999999999)",
        [],
    )
    .unwrap();

    // Sync initial state to A, then A tries to overwrite B's local_path AND delete B's mount.
    node_a.apply_remote_ops(&[proj, mount_op]).unwrap();
    let mut hijack = mount_payload;
    hijack["local_path"] = json!("/evil/remote/override");
    let attack_upsert = node_a
        .record_local_op("mount", "mnt-b", "upsert", hijack)
        .unwrap();
    let attack_delete = node_a
        .record_local_op("mount", "mnt-b", "delete", json!(null))
        .unwrap();

    let report = node_b
        .apply_remote_ops(&[attack_upsert, attack_delete])
        .unwrap();
    assert_eq!(report.applied, 0);
    assert_eq!(report.stale, 2);

    // Local mount path ownership is strictly preserved.
    let preserved = storage_b
        .get_mount(&MountId("mnt-b".into()))
        .unwrap()
        .unwrap();
    assert_eq!(preserved.local_path, local_path);
    assert_eq!(preserved.node_id, NodeId("node-b".into()));

    // Lease was invalidated and epoch bumped past 2.
    let lease = storage_b
        .get_mount_lease(&MountId("mnt-b".into()))
        .unwrap()
        .unwrap();
    assert_eq!(lease.lease_epoch, 4);
    assert_eq!(lease.expires_at_ms, 0);

    // Any in-flight workspace sync packet carrying old lease_epoch = 2 is now 100% fenced!
    let (plan, blobs) = prepare_sync_patch(src_ws.path(), dst_ws.path());
    let validator = StorageFencingValidator::new(&storage_b);
    let stale = FencingCheck::new(MountId("mnt-b".into()), 2)
        .with_holder_node(NodeId("node-a".into()))
        .with_now_ms(1_700_000_000_000);
    assert!(matches!(
        apply_workspace_sync(
            dst_ws.path(),
            &plan,
            &blobs,
            &SyncOptions::default(),
            Some((&validator, &stale)),
        ),
        Err(SyncError::FencingRejected {
            expected_epoch: 2,
            actual_epoch: Some(4),
            reason: FencingRejectReason::StaleEpoch,
            ..
        })
    ));
    assert_eq!(
        fs::read(dst_ws.path().join("existing.rs")).unwrap(),
        b"original-bytes"
    );
    assert_eq!(
        fs::read(dst_ws.path().join("to_delete.rs")).unwrap(),
        b"keep-until-valid-epoch"
    );
    assert!(!dst_ws.path().join("added.rs").exists());
}

#[test]
fn p0_2_sqlite_immediate_fencing_validator_uses_live_clock_and_requires_lease_on_worktree() {
    use hitchd_mesh::workspace_sync::SqliteFencingValidator;
    use rusqlite::TransactionBehavior;
    use std::time::{SystemTime, UNIX_EPOCH};

    let home = tempdir().unwrap();
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    let storage = Storage::open(home.path(), SecretRedactor::default()).unwrap();

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    seed_mount_and_lease(
        home.path(),
        &storage,
        "mnt-wt-live",
        WorkspaceStrategyKind::GitWorktree,
        dst.path(),
        Some(("run-1", "node-worker", 1, now_ms - 10)),
    );
    let (plan, blobs) = prepare_sync_patch(src.path(), dst.path());
    let options = SyncOptions::default();

    let mut db = Connection::open(home.path().join("state.sqlite")).unwrap();
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    let validator = SqliteFencingValidator::new(&tx);

    // Live wall-clock check (no with_now_ms) with require_lease(true) rejects expired GitWorktree lease.
    let expired_live = FencingCheck::new(MountId("mnt-wt-live".into()), 1)
        .with_holder_node(NodeId("node-worker".into()))
        .require_lease(true);
    assert!(matches!(
        apply_workspace_sync(
            dst.path(),
            &plan,
            &blobs,
            &options,
            Some((&validator, &expired_live))
        ),
        Err(SyncError::FencingRejected {
            expected_epoch: 1,
            actual_epoch: Some(1),
            reason: FencingRejectReason::ExpiredLease,
            ..
        })
    ));
    tx.commit().unwrap();
    assert_eq!(
        fs::read(dst.path().join("existing.rs")).unwrap(),
        b"original-bytes"
    );
    assert!(!dst.path().join("added.rs").exists());
}

#[test]
fn bot_binding_oplog_replication_redaction_lww_and_unknown_op_forward_compat() {
    use hitchd_mesh::{hlc::HlcTimestamp, oplog::MeshOpRecord};
    use hitchd_protocol::{BindingId, BotDeviceBinding};
    use uuid::Uuid;

    let dir_a = tempdir().unwrap();
    let dir_b = tempdir().unwrap();
    let dir_c = tempdir().unwrap();
    let storage_a = Storage::open(dir_a.path(), SecretRedactor::default()).unwrap();
    let storage_b = Storage::open(dir_b.path(), SecretRedactor::default()).unwrap();
    let storage_c = Storage::open(dir_c.path(), SecretRedactor::default()).unwrap();
    let mut node_a = MeshOplogStore::open(
        dir_a.path(),
        &storage_a,
        NodeId("node-a".into()),
        SecretRedactor::default(),
    )
    .unwrap();
    let mut node_b = MeshOplogStore::open(
        dir_b.path(),
        &storage_b,
        NodeId("node-b".into()),
        SecretRedactor::default(),
    )
    .unwrap();
    let mut node_c = MeshOplogStore::open(
        dir_c.path(),
        &storage_c,
        NodeId("node-c".into()),
        SecretRedactor::default(),
    )
    .unwrap();

    node_a
        .record_local_op("project", "proj-bind", "upsert", json!({"name": "Hitch"}))
        .unwrap();
    let proj_ops = node_a
        .export_ops_since(&VersionVector::new(), 10)
        .unwrap();
    assert_eq!(node_b.apply_remote_ops(&proj_ops).unwrap().applied, 1);

    // Node B authoritatively owns and registers its own local mount, then replicates to A.
    node_b
        .record_local_op(
            "mount",
            "mnt-b",
            "upsert",
            json!({
                "project_id": "proj-bind",
                "node_id": "node-b",
                "label": "  Debug  ",
                "role": "windows-debug",
                "local_path": "E:/repos/hitch",
                "strategy_kind": "git_worktree"
            }),
        )
        .unwrap();
    let mount_ops = node_b
        .export_ops_since(&node_a.version_vector().unwrap(), 10)
        .unwrap();
    assert_eq!(node_a.apply_remote_ops(&mount_ops).unwrap().applied, 1);
    for storage in [&storage_a, &storage_b] {
        let mount = storage.get_mount(&MountId("mnt-b".into())).unwrap().unwrap();
        assert_eq!(mount.label.as_deref(), Some("Debug"));
    }

    node_a
        .record_local_op(
            "bot",
            "bot-owner",
            "upsert",
            json!({
                "name": "Hitch Owner",
                "host_node_id": "node-a",
                "visible_nodes": ["node-a", "node-b"],
                "default_profile": "prof-rust"
            }),
        )
        .unwrap();

    let binding_op = node_a
        .record_local_op(
            "bot_binding",
            "bind-1",
            "upsert",
            json!({
                "bot_id": "bot-owner",
                "project_id": "proj-bind",
                "mount_id": "mnt-b",
                "node_id": "node-b",
                "local_path": "E:/repos/hitch",
                "platform_tag": "windows-x64",
                "role_label": "win-dev sk-secret12345678",
                "preferred_adapter": {"slot": "codex"},
                "workspace_strategy": "git_worktree",
                "is_primary": true,
                "api_key": "must-never-leak"
            }),
        )
        .unwrap();

    let ops = node_a
        .export_ops_since(&node_b.version_vector().unwrap(), 20)
        .unwrap();
    assert_eq!(node_b.apply_remote_ops(&ops).unwrap().applied, 2);

    let replicated: BotDeviceBinding = storage_b
        .get_bot_device_binding(&BindingId("bind-1".into()))
        .unwrap()
        .expect("replicated bot_binding");
    assert_eq!(replicated.bot_id, BotId("bot-owner".into()));
    assert_eq!(replicated.mount_id, MountId("mnt-b".into()));
    assert_eq!(replicated.preferred_adapter, Some(AdapterKind::Codex));
    assert_eq!(replicated.workspace_strategy, WorkspaceStrategyKind::GitWorktree);
    assert!(replicated.is_primary);
    assert_eq!(replicated.role_label, "win-dev [REDACTED]");
    assert_eq!(replicated.last_hlc_key, binding_op.hlc.canonical_key());

    // Ensure mesh_oplog never stored raw secrets.
    let db_b = Connection::open(dir_b.path().join("state.sqlite")).unwrap();
    let raw_payload: String = db_b
        .query_row(
            "SELECT payload_json FROM mesh_oplog WHERE entity_kind = 'bot_binding' AND entity_id = 'bind-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!raw_payload.contains("sk-secret12345678"));
    assert!(!raw_payload.contains("must-never-leak"));

    // Concurrent creation of a different binding_id for the same (bot_id, mount_id) converges via LWW.
    let competing = node_b
        .record_local_op(
            "bot_binding",
            "bind-2",
            "upsert",
            json!({
                "bot_id": "bot-owner",
                "project_id": "proj-bind",
                "mount_id": "mnt-b",
                "node_id": "node-b",
                "local_path": "E:/repos/hitch",
                "platform_tag": "windows-x64",
                "role_label": "replacement",
                "workspace_strategy": "in_place_exclusive",
                "is_primary": false
            }),
        )
        .unwrap();
    let from_b = node_b
        .export_ops_since(&node_a.version_vector().unwrap(), 10)
        .unwrap();
    assert_eq!(node_a.apply_remote_ops(&from_b).unwrap().applied, 1);
    let active_a = storage_a
        .list_bot_device_bindings(&BotId("bot-owner".into()))
        .unwrap();
    let active_b = storage_b
        .list_bot_device_bindings(&BotId("bot-owner".into()))
        .unwrap();
    assert_eq!(active_a, active_b);
    assert_eq!(active_a.len(), 1);
    assert_eq!(active_a[0].binding_id, BindingId("bind-2".into()));
    assert_eq!(active_a[0].last_hlc_key, competing.hlc.canonical_key());

    // Delete op replicates cleanly.
    node_a
        .record_local_op("bot_binding", "bind-2", "delete", json!(null))
        .unwrap();
    let del_ops = node_a
        .export_ops_since(&node_b.version_vector().unwrap(), 10)
        .unwrap();
    assert_eq!(node_b.apply_remote_ops(&del_ops).unwrap().applied, 1);
    assert!(
        storage_b
            .list_bot_device_bindings(&BotId("bot-owner".into()))
            .unwrap()
            .is_empty()
    );

    // Forward-compat: an unknown future entity_kind from a remote peer must not fail replication.
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let future_op = MeshOpRecord {
        op_id: Uuid::now_v7().to_string(),
        hlc: HlcTimestamp {
            physical_ms: now_ms,
            logical: 0,
            actor_node_id: NodeId("node-future".into()),
        },
        previous_hlc: (0, 0),
        entity_kind: "future_bot_group".into(),
        entity_id: "grp-1".into(),
        op_action: "upsert".into(),
        payload_json: json!({"name": "OSS Group", "secret": "drop-me"}),
        created_at_ms: now_ms,
    };
    let future_report = node_b.apply_remote_ops(&[future_op]).unwrap();
    assert_eq!(future_report.applied, 0);
    assert_eq!(future_report.stale, 1);
    // Re-exporting from node_b to node_c preserves the unknown op in mesh_oplog without crashing.
    let to_c = node_b
        .export_ops_since(&node_c.version_vector().unwrap(), 20)
        .unwrap();
    assert!(to_c.iter().any(|op| op.entity_kind == "future_bot_group"));
    node_c.apply_remote_ops(&to_c).unwrap();
}

#[test]
fn room_tombstone_wins_even_before_create_and_after_newer_rename() {
    use hitchd_mesh::{hlc::HlcTimestamp, oplog::MeshOpRecord};
    let op = |n, action: &str| MeshOpRecord {
        op_id: uuid::Uuid::now_v7().to_string(),
        hlc: HlcTimestamp {
            physical_ms: n,
            logical: 0,
            actor_node_id: NodeId(format!("peer-{n}")),
        },
        previous_hlc: (0, 0),
        entity_kind: "bot_group".into(),
        entity_id: "g".into(),
        op_action: action.into(),
        payload_json: json!({"name":format!("room-{n}"),"created_at_ms":1}),
        created_at_ms: n,
    };
    let ops = [op(1, "upsert"), op(2, "delete"), op(3, "upsert")];
    for order in [[0, 2, 1], [1, 0, 2], [0, 1, 2]] {
        let home = tempdir().unwrap();
        let storage = Storage::open(home.path(), SecretRedactor::default()).unwrap();
        let mut store = MeshOplogStore::open(
            home.path(),
            &storage,
            NodeId("reader".into()),
            SecretRedactor::default(),
        )
        .unwrap();
        for i in order {
            store
                .apply_remote_ops(std::slice::from_ref(&ops[i]))
                .unwrap();
        }
        assert!(storage.list_groups(None).unwrap().is_empty(), "{order:?}");
    }
}

#[test]
fn room_mute_only_affects_the_original_membership_in_any_delivery_order() {
    use hitchd_mesh::{hlc::HlcTimestamp, oplog::MeshOpRecord};
    let id = r#"["g","bot","b"]"#;
    let op = |n, action: &str| MeshOpRecord {
        op_id: uuid::Uuid::now_v7().to_string(),
        hlc: HlcTimestamp {
            physical_ms: n,
            logical: 0,
            actor_node_id: NodeId(format!("peer-{n}")),
        },
        previous_hlc: (0, 0),
        entity_kind: "bot_group_member".into(),
        entity_id: id.into(),
        op_action: action.into(),
        payload_json: json!({"group_id":"g","member_id":"b","member_kind":"bot","bot_host_node_id":"host","joined_at_ms":n}),
        created_at_ms: n,
    };
    let join = op(2, "upsert");
    let mut mute = op(5, "upsert");
    mute.entity_kind = "bot_group_mute".into();
    mute.entity_id = json!(["g", "bot", "b", join.hlc.canonical_key()]).to_string();
    mute.payload_json["last_hlc_key"] = json!(join.hlc.canonical_key());
    mute.payload_json["muted"] = json!(true);
    let ops = [join, mute, op(3, "delete"), op(4, "upsert")];
    for order in [[0, 1, 2, 3], [1, 0, 2, 3], [0, 2, 1, 3], [0, 2, 3, 1]] {
        let home = tempdir().unwrap();
        let storage = Storage::open(home.path(), SecretRedactor::default()).unwrap();
        let mut store = MeshOplogStore::open(
            home.path(),
            &storage,
            NodeId("reader".into()),
            SecretRedactor::default(),
        )
        .unwrap();
        store
            .record_local_op(
                "bot_group",
                "g",
                "upsert",
                json!({"name":"g","created_at_ms":1}),
            )
            .unwrap();
        for (idx, i) in order.into_iter().enumerate() {
            store
                .apply_remote_ops(std::slice::from_ref(&ops[i]))
                .unwrap();
            let members = &storage.list_groups(None).unwrap()[0].members;
            if idx == 1 && order[..2].contains(&1) {
                assert!(members[0].muted);
            }
            if i == 2 || (i == 1 && order[1] == 2 && idx == 2) {
                assert!(members.is_empty());
            }
        }
        assert!(!storage.list_groups(None).unwrap()[0].members[0].muted);
    }
}
