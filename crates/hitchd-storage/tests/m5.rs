use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, Storage, StorageError};
use rusqlite::Connection;
use tempfile::tempdir;

#[path = "../migrations/mod.rs"]
mod migrations;

#[test]
fn migration_0005_upgrades_v4_idempotently_and_preserves_legacy_bots() {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    for sql in &migrations::MIGRATIONS[..4] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch(
        "PRAGMA user_version = 4;
         INSERT INTO bots (bot_id, name, host_node_id, visible_nodes, default_profile, last_hlc_key)
         VALUES ('b-legacy', 'Legacy', 'n-1', '[\"n-1\"]', 'prof-1', 'hlc-0');",
    )
    .unwrap();
    drop(db);

    for _ in 0..2 {
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let bot = storage
            .get_bot(&BotId("b-legacy".into()))
            .unwrap()
            .expect("legacy bot preserved");
        assert_eq!(bot.sleep_status, BotSleepStatus::Awake);
        assert_eq!(bot.last_active_at_ms, 0);
        assert_eq!(bot.visible_nodes, [NodeId("n-1".into())]);
        assert_eq!(bot.default_profile, ProfileId("prof-1".into()));
    }

    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        11
    );
    let idx_count: i64 = db
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='index' AND name IN (
                'idx_project_mounts_project',
                'idx_board_issues_project_col',
                'idx_board_comments_issue',
                'idx_project_takeovers_project_bot'
             )",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(idx_count, 4);
}

#[test]
fn m5_six_table_crud_redaction_leases_and_restart_recovery() {
    let dir = tempdir().unwrap();
    let redactor = SecretRedactor::default();
    redactor.register_secret("super-secret-value");
    let storage = Storage::open(dir.path(), redactor.clone()).unwrap();

    // 1. Projects
    let mut project = Project {
        project_id: ProjectId("proj-1".into()),
        name: "Hitch super-secret-value".into(),
        conventions_path: Some("AGENTS.md".into()),
        max_auto_cycles: 3,
        verify_commands: vec!["cargo test --token super-secret-value".into()],
        last_hlc_key: "hlc-1".into(),
        deleted: false,
    };
    storage.upsert_project(&project).unwrap();
    let other_project = Project {
        project_id: ProjectId("proj-2".into()),
        name: "Alpha".into(),
        conventions_path: None,
        max_auto_cycles: 2,
        verify_commands: vec![],
        last_hlc_key: "hlc-2".into(),
        deleted: false,
    };
    storage.upsert_project(&other_project).unwrap();

    let saved_proj = storage.get_project(&project.project_id).unwrap().unwrap();
    assert_eq!(saved_proj.name, "Hitch [REDACTED]");
    assert_eq!(saved_proj.verify_commands, ["cargo test --token [REDACTED]"]);

    // 2. Mounts
    let mut mount = ProjectMount {
        mount_id: MountId("mnt-1".into()),
        project_id: project.project_id.clone(),
        node_id: NodeId("node-a".into()),
        role: MountRole::PrimaryDev,
        local_path: "/repos/hitch".into(),
        strategy_kind: WorkspaceStrategyKind::GitWorktree,
        worktree_include: vec![".env.local".into()],
        setup_commands: vec!["export TOKEN=super-secret-value".into()],
        verify_commands: vec!["pnpm verify".into()],
        last_hlc_key: "hlc-3".into(),
        deleted: false,
    };
    storage.upsert_mount(&mount).unwrap();
    let mount_other = ProjectMount {
        mount_id: MountId("mnt-2".into()),
        project_id: other_project.project_id.clone(),
        node_id: NodeId("node-b".into()),
        role: MountRole::WindowsDebug,
        local_path: "C:\\repos\\alpha".into(),
        strategy_kind: WorkspaceStrategyKind::InPlaceExclusive,
        worktree_include: vec![],
        setup_commands: vec![],
        verify_commands: vec![],
        last_hlc_key: "hlc-4".into(),
        deleted: false,
    };
    storage.upsert_mount(&mount_other).unwrap();
    let saved_mount = storage.get_mount(&mount.mount_id).unwrap().unwrap();
    assert_eq!(saved_mount.setup_commands, ["export TOKEN=[REDACTED]"]);
    assert_eq!(saved_mount.strategy_config().worktree_include, [".env.local"]);
    assert_eq!(
        storage.list_mounts(Some(&project.project_id)).unwrap(),
        std::slice::from_ref(&saved_mount)
    );
    assert_eq!(storage.list_mounts(None).unwrap().len(), 2);

    // 3. Board Issues & Comments (including redaction verified via raw SQL)
    let issue_todo = BoardIssue {
        issue_id: IssueId("iss-1".into()),
        project_id: project.project_id.clone(),
        parent_issue_id: None,
        title: "Fix super-secret-value".into(),
        description_md: "Do not leak sk-proj-0123456789abcdef".into(),
        column_state: BoardColumnState::Todo,
        target_mount_id: Some(mount.mount_id.clone()),
        blocked_by: vec![],
        assigned_profile: Some(ProfileId("prof-coder".into())),
        auto_retry_count: 1,
        verify_receipt: Some(VerifyGateReceipt {
            mount_id: mount.mount_id.clone(),
            executed_on_node: NodeId("node-a".into()),
            git_tree_oid: "b".repeat(40),
            commands_run: vec!["cargo test".into()],
            exit_code: 1,
            duration_ms: 1200,
            stderr_tail: Some("failed with super-secret-value".into()),
        }),
        last_hlc_key: "hlc-5".into(),
        deleted: false,
    };
    let issue_done = BoardIssue {
        issue_id: IssueId("iss-2".into()),
        project_id: project.project_id.clone(),
        parent_issue_id: Some(issue_todo.issue_id.clone()),
        title: "Shipped".into(),
        description_md: "Complete".into(),
        column_state: BoardColumnState::Done,
        target_mount_id: None,
        blocked_by: vec![issue_todo.issue_id.clone()],
        assigned_profile: None,
        auto_retry_count: 0,
        verify_receipt: None,
        last_hlc_key: "hlc-6".into(),
        deleted: false,
    };
    storage.upsert_board_issue(&issue_todo).unwrap();
    storage.upsert_board_issue(&issue_done).unwrap();

    let saved_issue = storage.get_board_issue(&issue_todo.issue_id).unwrap().unwrap();
    assert_eq!(saved_issue.title, "Fix [REDACTED]");
    assert_eq!(saved_issue.description_md, "Do not leak [REDACTED]");
    assert_eq!(
        saved_issue
            .verify_receipt
            .as_ref()
            .unwrap()
            .stderr_tail
            .as_deref(),
        Some("failed with [REDACTED]")
    );
    assert_eq!(
        storage
            .list_board_issues(Some(&project.project_id), Some(BoardColumnState::Todo))
            .unwrap(),
        std::slice::from_ref(&saved_issue)
    );
    assert_eq!(
        storage
            .list_board_issues(None, Some(BoardColumnState::Done))
            .unwrap()
            .len(),
        1
    );
    assert_eq!(storage.list_board_issues(None, None).unwrap().len(), 2);

    // Summaries reflect mount & active (non-Done) issue counts
    let summaries = storage.list_project_summaries().unwrap();
    assert_eq!(summaries.len(), 2);
    let hitch_summary = summaries
        .iter()
        .find(|s| s.project_id == project.project_id)
        .unwrap();
    assert_eq!(hitch_summary.mount_count, 1);
    assert_eq!(hitch_summary.active_issue_count, 1);

    // Comments: redaction + ordering + sensitive identifier rejection
    let bad_comment = BoardComment {
        comment_id: CommentId("super-secret-value".into()),
        issue_id: issue_todo.issue_id.clone(),
        author_kind: BoardCommentAuthorKind::Human,
        author_id: "owner".into(),
        is_steer: true,
        body_md: "ok".into(),
        artifact_ids: vec![],
        created_at_ms: 100,
    };
    assert!(matches!(
        storage.insert_board_comment(&bad_comment),
        Err(StorageError::SensitiveIdentifier)
    ));

    let c2 = storage
        .insert_board_comment(&BoardComment {
            comment_id: CommentId("c-2".into()),
            issue_id: issue_todo.issue_id.clone(),
            author_kind: BoardCommentAuthorKind::Bot,
            author_id: "bot-1".into(),
            is_steer: false,
            body_md: "Found key ghp_0123456789abcdefghijklmnopqrstuvwxyz".into(),
            artifact_ids: vec![ArtifactId("art-1".into())],
            created_at_ms: 200,
        })
        .unwrap();
    let c1 = storage
        .insert_board_comment(&BoardComment {
            comment_id: CommentId("c-1".into()),
            issue_id: issue_todo.issue_id.clone(),
            author_kind: BoardCommentAuthorKind::Human,
            author_id: "owner".into(),
            is_steer: true,
            body_md: "Steer using super-secret-value".into(),
            artifact_ids: vec![],
            created_at_ms: 100,
        })
        .unwrap();
    assert_eq!(c1.body_md, "Steer using [REDACTED]");
    assert_eq!(c2.body_md, "Found key [REDACTED]");
    assert_eq!(
        storage.list_board_comments(&issue_todo.issue_id).unwrap(),
        [c1.clone(), c2.clone()]
    );

    // 4. Bots & Project Takeovers
    let bot = BotRecord {
        bot_id: BotId("bot-1".into()),
        name: "Guardian super-secret-value".into(),
        host_node_id: NodeId("node-a".into()),
        visible_nodes: vec![NodeId("node-a".into()), NodeId("node-b".into())],
        default_profile: ProfileId("prof-coder".into()),
        soul_sha256: Some("1".repeat(64)),
        memory_sha256: Some("2".repeat(64)),
        home_thread_id: Some(ThreadId("th-home".into())),
        sleep_status: BotSleepStatus::Sleeping,
        last_active_at_ms: 1_700_000_000_000,
        last_hlc_key: "hlc-7".into(),
        deleted: false,
    };
    storage.upsert_bot(&bot).unwrap();
    let saved_bot = storage.get_bot(&bot.bot_id).unwrap().unwrap();
    assert_eq!(saved_bot.name, "Guardian [REDACTED]");
    assert_eq!(saved_bot.sleep_status, BotSleepStatus::Sleeping);
    assert_eq!(saved_bot.last_active_at_ms, 1_700_000_000_000);

    let takeover = ProjectTakeover {
        takeover_id: TakeoverId("tk-1".into()),
        project_id: project.project_id.clone(),
        bot_id: bot.bot_id.clone(),
        role: "release-manager super-secret-value".into(),
        autonomy_mode: AutonomyMode::Autonomous,
        allowed_profiles: vec![ProfileId("prof-coder".into())],
        active: true,
        last_hlc_key: "hlc-8".into(),
    };
    storage.upsert_project_takeover(&takeover).unwrap();
    let saved_tk = storage
        .get_project_takeover(&takeover.takeover_id)
        .unwrap()
        .unwrap();
    assert_eq!(saved_tk.role, "release-manager [REDACTED]");
    assert_eq!(
        storage
            .list_project_takeovers(Some(&project.project_id), Some(&bot.bot_id))
            .unwrap(),
        std::slice::from_ref(&saved_tk)
    );
    assert!(
        storage
            .deactivate_project_takeover(&takeover.takeover_id.0, "hlc-9")
            .unwrap()
    );
    assert!(
        !storage
            .deactivate_project_takeover(&takeover.takeover_id.0, "hlc-10")
            .unwrap()
    );
    let inactive = storage
        .get_project_takeover(&takeover.takeover_id)
        .unwrap()
        .unwrap();
    assert!(!inactive.active);
    assert_eq!(inactive.last_hlc_key, "hlc-9");

    // 5. Mount leases query + clamping released tombstone i64::MIN to JS-safe range
    drop(storage);
    let raw_db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    let raw_comment: String = raw_db
        .query_row(
            "SELECT body_md FROM board_comments WHERE comment_id = 'c-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!raw_comment.contains("super-secret-value"));
    assert_eq!(raw_comment, "Steer using [REDACTED]");

    raw_db
        .execute(
            "INSERT INTO mount_exclusive_leases (mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms)
             VALUES ('mnt-1', 'run-1', 'node-a', 4, 1700000099999),
                    ('mnt-2', 'run-2', 'node-b', 2, ?1)",
            [i64::MIN],
        )
        .unwrap();
    drop(raw_db);

    // 6. Restart recovery + soft delete + restore-on-upsert
    let reopened = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    assert_eq!(
        reopened.get_project(&project.project_id).unwrap(),
        Some(saved_proj)
    );
    assert_eq!(
        reopened.get_mount(&mount.mount_id).unwrap(),
        Some(saved_mount)
    );
    assert_eq!(
        reopened.get_board_issue(&issue_todo.issue_id).unwrap(),
        Some(saved_issue)
    );
    assert_eq!(
        reopened.list_board_comments(&issue_todo.issue_id).unwrap(),
        [c1, c2]
    );
    assert_eq!(reopened.get_bot(&bot.bot_id).unwrap(), Some(saved_bot));
    assert_eq!(
        reopened
            .get_project_takeover(&takeover.takeover_id)
            .unwrap(),
        Some(inactive)
    );

    let lease1 = reopened.get_mount_lease(&mount.mount_id).unwrap().unwrap();
    assert_eq!(lease1.lease_epoch, 4);
    assert_eq!(lease1.expires_at_ms, 1_700_000_099_999);
    let lease2 = reopened
        .get_mount_lease(&mount_other.mount_id)
        .unwrap()
        .unwrap();
    assert_eq!(lease2.expires_at_ms, -(MAX_SAFE_INTEGER as i64));
    assert!(serde_json::to_value(&lease2).is_ok());
    assert_eq!(reopened.list_mount_leases().unwrap(), [lease1, lease2]);

    // Soft-deletes & restore on re-upsert
    assert!(reopened.delete_board_issue(&issue_done.issue_id).unwrap());
    assert!(!reopened.delete_board_issue(&issue_done.issue_id).unwrap());
    assert!(reopened.get_board_issue(&issue_done.issue_id).unwrap().is_none());
    reopened.upsert_board_issue(&issue_done).unwrap();
    assert!(reopened.get_board_issue(&issue_done.issue_id).unwrap().is_some());

    assert!(reopened.delete_mount(&mount.mount_id).unwrap());
    assert!(reopened.get_mount(&mount.mount_id).unwrap().is_none());
    mount.local_path = "/repos/hitch-v2".into();
    reopened.upsert_mount(&mount).unwrap();
    assert_eq!(
        reopened.get_mount(&mount.mount_id).unwrap().unwrap().local_path,
        "/repos/hitch-v2"
    );

    assert!(reopened.delete_bot(&bot.bot_id).unwrap());
    assert!(reopened.get_bot(&bot.bot_id).unwrap().is_none());
    assert!(reopened.list_bots().unwrap().is_empty());

    assert!(reopened.delete_project(&project.project_id).unwrap());
    assert!(!reopened.delete_project(&project.project_id).unwrap());
    assert!(reopened.get_project(&project.project_id).unwrap().is_none());
    project.name = "Restored".into();
    reopened.upsert_project(&project).unwrap();
    assert_eq!(
        reopened.get_project(&project.project_id).unwrap().unwrap().name,
        "Restored"
    );
}

#[test]
fn bind_takeover_atomic_deactivating_competitor_preserves_competitor_hlc_key() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();

    let project_id = ProjectId("proj-hlc".into());
    storage
        .upsert_project(&Project {
            project_id: project_id.clone(),
            name: "HLC Project".into(),
            conventions_path: None,
            max_auto_cycles: 3,
            verify_commands: vec![],
            last_hlc_key: "hlc-proj".into(),
            deleted: false,
        })
        .unwrap();

    for bot_id in ["bot-1", "bot-2"] {
        storage
            .upsert_bot(&BotRecord {
                bot_id: BotId(bot_id.into()),
                name: bot_id.into(),
                host_node_id: NodeId("node-a".into()),
                visible_nodes: vec![NodeId("node-a".into())],
                default_profile: ProfileId("prof-1".into()),
                soul_sha256: None,
                memory_sha256: None,
                home_thread_id: None,
                sleep_status: BotSleepStatus::Awake,
                last_active_at_ms: 1_000,
                last_hlc_key: format!("hlc-{bot_id}"),
                deleted: false,
            })
            .unwrap();
    }

    let t1_inactive = ProjectTakeover {
        takeover_id: TakeoverId("tk-1".into()),
        project_id: project_id.clone(),
        bot_id: BotId("bot-1".into()),
        role: "lead".into(),
        autonomy_mode: AutonomyMode::Supervised,
        allowed_profiles: vec![],
        active: false,
        last_hlc_key: "hlc_1".into(),
    };
    let t2_active = ProjectTakeover {
        takeover_id: TakeoverId("tk-2".into()),
        project_id: project_id.clone(),
        bot_id: BotId("bot-2".into()),
        role: "lead".into(),
        autonomy_mode: AutonomyMode::Autonomous,
        allowed_profiles: vec![],
        active: true,
        last_hlc_key: "hlc_2".into(),
    };
    storage.upsert_project_takeover(&t1_inactive).unwrap();
    storage.upsert_project_takeover(&t2_active).unwrap();

    let mut t1_rebind = t1_inactive.clone();
    t1_rebind.active = true;
    let deactivated = storage.bind_takeover_atomic(&t1_rebind).unwrap();

    assert_eq!(deactivated.len(), 1);
    assert_eq!(deactivated[0].takeover_id, TakeoverId("tk-2".into()));
    assert!(!deactivated[0].active);
    assert_eq!(deactivated[0].last_hlc_key, "hlc_2");

    let stored_t2 = storage
        .get_project_takeover(&TakeoverId("tk-2".into()))
        .unwrap()
        .unwrap();
    assert!(!stored_t2.active);
    assert_eq!(stored_t2.last_hlc_key, "hlc_2");

    let active_leads: Vec<_> = storage
        .list_project_takeovers(Some(&project_id), None)
        .unwrap()
        .into_iter()
        .filter(|t| t.active && t.role == "lead")
        .collect();
    assert_eq!(active_leads.len(), 1);
    assert_eq!(active_leads[0].takeover_id, TakeoverId("tk-1".into()));
    assert_eq!(active_leads[0].last_hlc_key, "hlc_1");
}

#[test]
fn v8_to_v9_idempotent_upgrade_and_bot_device_bindings_crud() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("state.sqlite");
    {
        let db = rusqlite::Connection::open(&db_path).unwrap();
        for sql in [
            include_str!("../migrations/0001_initial.sql"),
            include_str!("../migrations/0002_ext_pty_and_surface_mode.sql"),
            include_str!("../migrations/0003_m4_orchestrator_arena.sql"),
            include_str!("../migrations/0004_api_cost_micros.sql"),
            include_str!("../migrations/0005_m5_board_bots_takeovers.sql"),
            include_str!("../migrations/0006_lody_resilience_and_queue.sql"),
            include_str!("../migrations/0007_thread_permission_mode.sql"),
            include_str!("../migrations/0008_drop_arena.sql"),
        ] {
            db.execute_batch(sql).unwrap();
        }
        db.execute_batch(
            "PRAGMA user_version = 8;
             INSERT INTO projects (project_id, name, board_cfg_json, last_hlc_key)
             VALUES ('proj-v8', 'Legacy Project', '{}', 'hlc-p');
             INSERT INTO project_mounts (mount_id, project_id, node_id, role, local_path, strategy_kind, strategy_json, last_hlc_key)
             VALUES ('mnt-a', 'proj-v8', 'node-a', 'primary-dev', '/repo-a', 'git_worktree', '{}', 'hlc-ma'),
                    ('mnt-b', 'proj-v8', 'node-b', 'windows-debug', 'E:/repo-b', 'in_place_exclusive', '{}', 'hlc-mb');
             INSERT INTO bots (bot_id, name, host_node_id, visible_nodes, default_profile, sleep_status, last_active_at_ms, last_hlc_key)
             VALUES ('bot-v8', 'Owner Bot', 'node-a', '[\"node-a\",\"node-b\"]', 'prof-1', 'awake', 100, 'hlc-b');",
        )
        .unwrap();
    }

    // Open twice to prove v8 -> v9 migration and reopen are 100% idempotent.
    for _ in 0..2 {
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let legacy_bot = storage.get_bot(&BotId("bot-v8".into())).unwrap().unwrap();
        assert_eq!(legacy_bot.name, "Owner Bot");
        assert_eq!(legacy_bot.visible_nodes, [NodeId("node-a".into()), NodeId("node-b".into())]);
    }

    let db = rusqlite::Connection::open(&db_path).unwrap();
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        11
    );
    let (primary_project_id, bot_kind): (Option<String>, String) = db
        .query_row(
            "SELECT primary_project_id, bot_kind FROM bots WHERE bot_id = 'bot-v8'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(primary_project_id, None);
    assert_eq!(bot_kind, "project_owner");
    drop(db);

    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let mut b1 = hitchd_protocol::BotDeviceBinding {
        binding_id: hitchd_protocol::BindingId("bind-1".into()),
        bot_id: BotId("bot-v8".into()),
        project_id: Some(ProjectId("proj-v8".into())),
        mount_id: MountId("mnt-a".into()),
        node_id: NodeId("node-a".into()),
        local_path: "/repo-a".into(),
        platform_tag: "linux-x64".into(),
        role_label: "core-dev".into(),
        preferred_adapter: Some(AdapterKind::Codex),
        workspace_strategy: WorkspaceStrategyKind::GitWorktree,
        is_primary: true,
        last_hlc_key: "hlc-bind-1".into(),
        deleted: false,
    };
    let b2 = hitchd_protocol::BotDeviceBinding {
        binding_id: hitchd_protocol::BindingId("bind-2".into()),
        bot_id: BotId("bot-v8".into()),
        project_id: Some(ProjectId("proj-v8".into())),
        mount_id: MountId("mnt-b".into()),
        node_id: NodeId("node-b".into()),
        local_path: "E:/repo-b".into(),
        platform_tag: "windows-x64".into(),
        role_label: "win-pkg".into(),
        preferred_adapter: None,
        workspace_strategy: WorkspaceStrategyKind::InPlaceExclusive,
        is_primary: false,
        last_hlc_key: "hlc-bind-2".into(),
        deleted: false,
    };
    storage.upsert_bot_device_binding(&b1).unwrap();
    storage.upsert_bot_device_binding(&b2).unwrap();

    assert_eq!(
        storage.get_bot_device_binding(&b1.binding_id).unwrap(),
        Some(b1.clone())
    );
    assert_eq!(
        storage.list_bot_device_bindings(&BotId("bot-v8".into())).unwrap(),
        vec![b1.clone(), b2.clone()]
    );

    // Partial unique index rejects a second active binding on the same (bot_id, mount_id).
    let dup = hitchd_protocol::BotDeviceBinding {
        binding_id: hitchd_protocol::BindingId("bind-dup".into()),
        ..b1.clone()
    };
    assert!(storage.upsert_bot_device_binding(&dup).is_err());

    // Updating the same binding_id succeeds.
    b1.role_label = "lead-dev".into();
    b1.workspace_strategy = WorkspaceStrategyKind::ReadOnly;
    storage.upsert_bot_device_binding(&b1).unwrap();
    assert_eq!(
        storage.get_bot_device_binding(&b1.binding_id).unwrap().unwrap().role_label,
        "lead-dev"
    );

    // Soft delete returns true once, false on repeat, hides from get/list, and frees (bot_id, mount_id).
    assert!(storage.delete_bot_device_binding(&b1.binding_id).unwrap());
    assert!(!storage.delete_bot_device_binding(&b1.binding_id).unwrap());
    assert!(storage.get_bot_device_binding(&b1.binding_id).unwrap().is_none());
    assert_eq!(
        storage.list_bot_device_bindings(&BotId("bot-v8".into())).unwrap(),
        vec![b2]
    );
    storage.upsert_bot_device_binding(&dup).unwrap();
    assert!(storage.get_bot_device_binding(&dup.binding_id).unwrap().is_some());
}
