use hitchd_orchestrator::OrchestratorError;
use hitchd_orchestrator::bot_mind::{
    BotIdleTracker, BotMindError, BotMindSnapshot, BotMindStore, BotMountSummary,
    DEFAULT_IDLE_SLEEP_MS, FrozenMindSessionCache, ProgressiveContextBuilder,
    evaluate_wake_injection, sha256_hex, validate_commit_oid,
};
use hitchd_protocol::{
    BotId, BotMindAccessMode, MountId, MountRole, NodeId, ProjectId, WorkspaceStrategyKind,
};
use hitchd_storage::SecretRedactor;
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use tempfile::TempDir;

#[test]
fn atomic_mind_and_topic_roundtrip_and_path_traversal_rejected() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("bot_alpha-01".into());

    // Reading an uninitialized bot returns empty content with canonical empty SHA-256.
    let empty_sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let initial = store.read_mind(&bot_id).unwrap();
    assert_eq!(initial.soul_md, "");
    assert_eq!(initial.memory_md, "");
    assert_eq!(initial.soul_sha256, empty_sha);
    assert_eq!(initial.memory_sha256, empty_sha);
    assert!(initial.topic_files.is_empty());

    // Atomic creation and overwrite of SOUL.md, MEMORY.md, and topic notes.
    let bot_dir = store.ensure_bot_dir(&bot_id).unwrap();
    assert_eq!(bot_dir, dir.path().join("mind").join("bots").join("bot_alpha-01"));

    let snap1 = store
        .write_mind(
            &bot_id,
            Some("# Soul v1\nStay concise."),
            Some("# Memory v1\nTrack M5."),
        )
        .unwrap();
    assert_eq!(snap1.soul_md, "# Soul v1\nStay concise.");
    assert_eq!(snap1.memory_md, "# Memory v1\nTrack M5.");
    assert_eq!(snap1.soul_sha256, sha256_hex(b"# Soul v1\nStay concise."));
    assert_eq!(snap1.memory_sha256, sha256_hex(b"# Memory v1\nTrack M5."));

    // Overwriting only MEMORY.md preserves SOUL.md and leaves no stray temp files.
    let snap2 = store
        .write_mind(&bot_id, None, Some("# Memory v2\nUpdated index."))
        .unwrap();
    assert_eq!(snap2.soul_md, "# Soul v1\nStay concise.");
    assert_eq!(snap2.soul_sha256, snap1.soul_sha256);
    assert_eq!(snap2.memory_md, "# Memory v2\nUpdated index.");
    assert_ne!(snap2.memory_sha256, snap1.memory_sha256);

    let topic_a = store
        .write_topic(&bot_id, "rust_style", "Prefer small pure functions.")
        .unwrap();
    assert_eq!(topic_a.topic, "rust_style");
    assert_eq!(
        topic_a.sha256,
        sha256_hex(b"Prefer small pure functions.")
    );
    store
        .write_topic(&bot_id, "architecture", "Zero PTY in orchestrator.")
        .unwrap();
    // Overwrite an existing topic atomically.
    store
        .write_topic(&bot_id, "architecture", "Zero PTY in orchestrator v2.")
        .unwrap();

    assert_eq!(
        store.read_topic(&bot_id, "architecture").unwrap().as_deref(),
        Some("Zero PTY in orchestrator v2.")
    );
    assert_eq!(store.read_topic(&bot_id, "missing_topic").unwrap(), None);

    let snap3 = store.read_mind(&bot_id).unwrap();
    assert_eq!(snap3.topic_files, vec!["architecture", "rust_style"]);

    // Verify no leftover .tmp-* files in bot dir or memory subdir.
    for subdir in [bot_dir.clone(), bot_dir.join("memory")] {
        for entry in fs::read_dir(&subdir).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(
                !name.starts_with(".tmp-"),
                "unexpected leftover temp file: {name}"
            );
        }
    }

    // Path traversal, separators, hidden names, empty strings, and OS reserved names are rejected.
    let invalid_names = [
        "",
        "..",
        ".",
        ".hidden",
        "../etc",
        "..\\windows",
        "a/b",
        r"a\b",
        "nested/topic",
        "foo.md",
        "bot with spaces",
        "CON",
        "nul",
        "COM1",
        "LPT2",
    ];
    for bad in invalid_names {
        let bad_bot = BotId(bad.into());
        assert!(
            matches!(store.ensure_bot_dir(&bad_bot), Err(OrchestratorError::Invalid(_))),
            "ensure_bot_dir should reject {bad:?}"
        );
        assert!(
            matches!(store.read_mind(&bad_bot), Err(OrchestratorError::Invalid(_))),
            "read_mind should reject {bad:?}"
        );
        assert!(
            matches!(
                store.write_mind(&bad_bot, Some("x"), None),
                Err(OrchestratorError::Invalid(_))
            ),
            "write_mind should reject {bad:?}"
        );
        assert!(
            matches!(
                store.read_topic(&bot_id, bad),
                Err(OrchestratorError::Invalid(_))
            ),
            "read_topic should reject {bad:?}"
        );
        assert!(
            matches!(
                store.write_topic(&bot_id, bad, "x"),
                Err(OrchestratorError::Invalid(_))
            ),
            "write_topic should reject {bad:?}"
        );
    }
}

#[test]
fn writes_redact_credentials_before_persisting_to_disk() {
    let dir = TempDir::new().unwrap();
    let redactor = SecretRedactor::default();
    redactor.register_secret("my-custom-internal-secret-998877");
    let store = BotMindStore::new(dir.path().join("mind"), redactor);
    let bot_id = BotId("bot_sec".into());

    let raw_soul = "OpenAI key: sk-liveSecretToken1234567890\nCustom: my-custom-internal-secret-998877";
    let raw_memory = "Auth: Bearer abcdefghijklmnop123456==\nGH: ghp_1234567890abcdef";
    let raw_topic = "AWS: AKIAIOSFODNN7EXAMPLE\nCustom: my-custom-internal-secret-998877";

    let snap = store
        .write_mind(&bot_id, Some(raw_soul), Some(raw_memory))
        .unwrap();
    let before = store.history(&bot_id, 20).unwrap();
    let root = store.ensure_bot_dir(&bot_id).unwrap();
    assert!(matches!(
        store.write_topic(&bot_id, "secrets", raw_topic),
        Err(OrchestratorError::BotMind(BotMindError::SecretDetected))
    ));
    assert!(!root.join("memory/secrets.md").exists());
    assert_eq!(store.history(&bot_id, 20).unwrap(), before);
    let repo = git2::Repository::open(&root).unwrap();
    let blob = git2::Oid::hash_object(git2::ObjectType::Blob, raw_topic.as_bytes()).unwrap();
    assert!(!repo.odb().unwrap().exists(blob));
    let topic = store
        .write_topic(&bot_id, "secrets", "AWS: [REDACTED]\nCustom: [REDACTED]")
        .unwrap();

    // Check both in-memory snapshot and actual raw files on disk.
    let bot_dir = dir.path().join("mind").join("bots").join("bot_sec");
    let soul_disk = fs::read_to_string(bot_dir.join("SOUL.md")).unwrap();
    let memory_disk = fs::read_to_string(bot_dir.join("MEMORY.md")).unwrap();
    let topic_disk = fs::read_to_string(bot_dir.join("memory").join("secrets.md")).unwrap();

    for (label, text) in [
        ("soul_snap", snap.soul_md.as_str()),
        ("soul_disk", soul_disk.as_str()),
        ("memory_snap", snap.memory_md.as_str()),
        ("memory_disk", memory_disk.as_str()),
        ("topic_snap", topic.content_md.as_str()),
        ("topic_disk", topic_disk.as_str()),
    ] {
        assert!(
            text.contains("[REDACTED]"),
            "{label} should contain redaction marker: {text}"
        );
        for leaked in [
            "sk-liveSecretToken1234567890",
            "my-custom-internal-secret-998877",
            "abcdefghijklmnop123456==",
            "ghp_1234567890abcdef",
            "AKIAIOSFODNN7EXAMPLE",
        ] {
            assert!(
                !text.contains(leaked),
                "{label} leaked secret {leaked:?}: {text}"
            );
        }
    }

    // Fingerprints match the redacted persisted bytes.
    assert_eq!(snap.soul_sha256, sha256_hex(soul_disk.as_bytes()));
    assert_eq!(snap.memory_sha256, sha256_hex(memory_disk.as_bytes()));
    assert_eq!(topic.sha256, sha256_hex(topic_disk.as_bytes()));
}

#[test]
fn wake_injection_deduplicates_unchanged_mind_and_tracks_partial_updates() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let builder = ProgressiveContextBuilder::new(store.clone());
    let bot_id = BotId("bot_wake".into());

    store
        .write_topic(&bot_id, "deploy", "SECRET_TOPIC_BODY_NEVER_IN_L0")
        .unwrap();
    let snap1 = store
        .write_mind(
            &bot_id,
            Some("Soul persona content."),
            Some("Memory index v1."),
        )
        .unwrap();

    // 1. First wake: both SOUL and MEMORY must be injected.
    let first = evaluate_wake_injection(&snap1, None, None);
    assert!(first.inject_soul);
    assert!(first.inject_memory);
    assert!(first.needs_injection());

    let l0_first = builder.build_l0(&snap1, &first);
    assert!(l0_first.contains("Soul persona content."));
    assert!(l0_first.contains("Memory index v1."));
    assert!(l0_first.contains("memory/deploy.md"));
    assert!(
        !l0_first.contains("SECRET_TOPIC_BODY_NEVER_IN_L0"),
        "L0 must not expand topic file bodies"
    );

    // 2. Wake again without changes: neither SOUL nor MEMORY is injected; L0 is empty.
    let second = evaluate_wake_injection(
        &snap1,
        Some(&first.next_soul_sha256),
        Some(&first.next_memory_sha256),
    );
    assert!(!second.inject_soul);
    assert!(!second.inject_memory);
    assert!(!second.needs_injection());
    assert_eq!(builder.build_l0(&snap1, &second), "");

    // 3. Modify only MEMORY.md: only inject_memory is true, SOUL.md is omitted.
    let snap2 = store
        .write_mind(&bot_id, None, Some("Memory index v2 with new item."))
        .unwrap();
    let third = evaluate_wake_injection(
        &snap2,
        Some(&second.next_soul_sha256),
        Some(&second.next_memory_sha256),
    );
    assert!(!third.inject_soul);
    assert!(third.inject_memory);
    assert!(third.needs_injection());

    let l0_third = builder.build_l0(&snap2, &third);
    assert!(!l0_third.contains("Soul persona content."));
    assert!(l0_third.contains("Memory index v2 with new item."));
    assert!(l0_third.contains("memory/deploy.md"));
    assert!(!l0_third.contains("SECRET_TOPIC_BODY_NEVER_IN_L0"));

    // 4. Modify only SOUL.md: only inject_soul is true, MEMORY.md is omitted.
    let snap3 = store
        .write_mind(&bot_id, Some("Soul persona v2."), None)
        .unwrap();
    let fourth = evaluate_wake_injection(
        &snap3,
        Some(&third.next_soul_sha256),
        Some(&third.next_memory_sha256),
    );
    assert!(fourth.inject_soul);
    assert!(!fourth.inject_memory);
    assert!(fourth.needs_injection());

    let l0_fourth = builder.build_l0(&snap3, &fourth);
    assert!(l0_fourth.contains("Soul persona v2."));
    assert!(!l0_fourth.contains("Memory index v2 with new item."));
}

#[test]
fn progressive_context_l0_l1_l2_bounds_utf8_truncation_and_visible_nodes_filter() {
    let dir = TempDir::new().unwrap();
    let redactor = SecretRedactor::default();
    let store = BotMindStore::new(dir.path().join("mind"), redactor);
    let bot_id = BotId("bot_ctx".into());

    // Hand-write a raw secret directly to disk (simulating external edit) to verify
    // L0/L2 still redact on read/build.
    let bot_dir = store.ensure_bot_dir(&bot_id).unwrap();
    fs::write(
        bot_dir.join("SOUL.md"),
        "中文人格设定：保持简洁。密钥 sk-externalManualEdit1234567890",
    )
    .unwrap();
    fs::write(bot_dir.join("MEMORY.md"), "长期记忆：持续演进。").unwrap();
    fs::write(
        bot_dir.join("memory").join("notes.md"),
        "专题正文：🚀汉字多字节测试内容，包含敏感令牌 ghp_TopicSecretToken9876543210 以及后续长文本。",
    )
    .unwrap();

    let snapshot = store.read_mind(&bot_id).unwrap();
    let decision = evaluate_wake_injection(&snapshot, None, None);

    let builder = ProgressiveContextBuilder::new(store)
        .with_visible_nodes(vec![NodeId("node-mac".into()), NodeId("node-win".into())])
        .with_l0_max_bytes(96)
        .with_l1_max_bytes(1024);

    // L0: bounded by 96 UTF-8 bytes, redacted, valid UTF-8.
    let l0 = builder.build_l0(&snapshot, &decision);
    assert!(l0.len() <= 96, "L0 exceeded byte cap: {}", l0.len());
    assert!(!l0.contains("sk-externalManualEdit1234567890"));
    assert!(std::str::from_utf8(l0.as_bytes()).is_ok());

    // L1: filters out invisible nodes and inactive mounts, redacts path summaries.
    let mounts = vec![
        BotMountSummary {
            mount_id: MountId("mnt-1".into()),
            project_id: ProjectId("proj-hitch".into()),
            node_id: NodeId("node-mac".into()),
            role: MountRole::PrimaryDev,
            strategy_kind: WorkspaceStrategyKind::GitWorktree,
            path_summary: "/Users/dev/hitch".into(),
            active: true,
        },
        BotMountSummary {
            mount_id: MountId("mnt-2".into()),
            project_id: ProjectId("proj-hitch".into()),
            node_id: NodeId("node-win".into()),
            role: MountRole::WindowsDebug,
            strategy_kind: WorkspaceStrategyKind::InPlaceExclusive,
            path_summary: "E:/WorkSpace/hitch".into(),
            active: true,
        },
        BotMountSummary {
            mount_id: MountId("mnt-hidden".into()),
            project_id: ProjectId("proj-secret".into()),
            node_id: NodeId("node-private".into()),
            role: MountRole::ReadonlySpec,
            strategy_kind: WorkspaceStrategyKind::ReadOnly,
            path_summary: "/srv/private".into(),
            active: true,
        },
        BotMountSummary {
            mount_id: MountId("mnt-inactive".into()),
            project_id: ProjectId("proj-old".into()),
            node_id: NodeId("node-mac".into()),
            role: MountRole::ReadonlySpec,
            strategy_kind: WorkspaceStrategyKind::ReadOnly,
            path_summary: "/Users/dev/old".into(),
            active: false,
        },
    ];

    let l1 = builder.build_l1(&mounts);
    assert!(l1.contains("node=node-mac"));
    assert!(l1.contains("role=primary-dev"));
    assert!(l1.contains("strategy=git_worktree"));
    assert!(l1.contains("node=node-win"));
    assert!(l1.contains("role=windows-debug"));
    assert!(l1.contains("strategy=in_place_exclusive"));
    assert!(!l1.contains("node-private"));
    assert!(!l1.contains("mnt-hidden"));
    assert!(!l1.contains("mnt-inactive"));

    // L2: loads requested topic + diff excerpt, redacts secrets, safely truncates multi-byte UTF-8.
    let diff = "+const token = \"Bearer diffSecretBearerToken123456==\";\n+println!(\"你好世界🚀\");";
    let l2_full = builder
        .build_l2(&snapshot, &["notes".into(), "notes".into()], Some(diff), 4096)
        .unwrap();
    assert!(l2_full.contains("## L2 Topic: memory/notes.md"));
    assert!(l2_full.contains("## L2 Local Diff Excerpt"));
    assert!(l2_full.contains("[REDACTED]"));
    assert!(!l2_full.contains("ghp_TopicSecretToken9876543210"));
    assert!(!l2_full.contains("diffSecretBearerToken123456=="));
    // Duplicate requested topic should only appear once.
    assert_eq!(l2_full.matches("## L2 Topic: memory/notes.md").count(), 1);

    // Test every byte boundary from 0..=80 across multi-byte UTF-8 characters (Chinese + emoji).
    for limit in 0..=80 {
        let truncated = builder
            .build_l2(&snapshot, &["notes".into()], Some(diff), limit)
            .unwrap();
        assert!(
            truncated.len() <= limit,
            "L2 exceeded limit {limit}: got {} bytes",
            truncated.len()
        );
        assert!(std::str::from_utf8(truncated.as_bytes()).is_ok());
        assert!(!truncated.contains("ghp_TopicSecretToken9876543210"));
    }

    // L2 also rejects traversal topic names even when max_bytes == 0.
    let err = builder.build_l2(&snapshot, &["../SOUL".into()], None, 0);
    assert!(matches!(err, Err(OrchestratorError::Invalid(_))));
}

#[test]
fn idle_tracker_enforces_30_minute_default_and_resets_on_activity() {
    assert_eq!(DEFAULT_IDLE_SLEEP_MS, 30 * 60 * 1000);
    assert!(matches!(
        BotIdleTracker::new(0),
        Err(OrchestratorError::Invalid(_))
    ));
    assert!(matches!(
        BotIdleTracker::new(-100),
        Err(OrchestratorError::Invalid(_))
    ));

    let mut tracker = BotIdleTracker::default();
    assert_eq!(tracker.idle_timeout_ms(), DEFAULT_IDLE_SLEEP_MS);

    let bot_a = BotId("bot_a".into());
    let bot_b = BotId("bot_b".into());
    let t0: i64 = 1_700_000_000_000;

    assert!(!tracker.is_awake(&bot_a));
    tracker.wake(&bot_a, t0);
    tracker.wake(&bot_b, t0);
    assert!(tracker.is_awake(&bot_a));
    assert!(tracker.is_awake(&bot_b));

    // Activity heartbeat on bot_b at +10 min extends its idle deadline.
    tracker.mark_active(&bot_b, t0 + 10 * 60 * 1000);

    // 1 ms before the 30-minute threshold: neither bot sleeps.
    let just_before = tracker.collect_idle_bots(t0 + DEFAULT_IDLE_SLEEP_MS - 1);
    assert!(just_before.is_empty());
    assert!(tracker.is_awake(&bot_a));
    assert!(tracker.is_awake(&bot_b));

    // Exactly at 30 minutes: bot_a sleeps, bot_b stays awake.
    let at_threshold = tracker.collect_idle_bots(t0 + DEFAULT_IDLE_SLEEP_MS);
    assert_eq!(at_threshold, vec![bot_a.clone()]);
    assert!(!tracker.is_awake(&bot_a));
    assert!(tracker.is_awake(&bot_b));

    // Repeated collection does not report already-sleeping bot_a again.
    assert!(tracker.collect_idle_bots(t0 + DEFAULT_IDLE_SLEEP_MS + 1000).is_empty());

    // At +40 minutes (30 min after bot_b's heartbeat): bot_b sleeps.
    let bot_b_idle = tracker.collect_idle_bots(t0 + 40 * 60 * 1000);
    assert_eq!(bot_b_idle, vec![bot_b.clone()]);
    assert!(!tracker.is_awake(&bot_b));

    // Wake bot_a again and test force_sleep.
    tracker.wake(&bot_a, t0 + 41 * 60 * 1000);
    assert!(tracker.is_awake(&bot_a));
    tracker.force_sleep(&bot_a);
    assert!(!tracker.is_awake(&bot_a));
    assert!(tracker.collect_idle_bots(t0 + 100 * 60 * 1000).is_empty());

    // Custom timeout, mark_active waking a sleeping bot, and backward clock tolerance.
    let mut custom = BotIdleTracker::new(5_000).unwrap();
    assert_eq!(custom.idle_timeout_ms(), 5_000);
    custom.mark_active(&bot_a, 10_000);
    assert!(custom.is_awake(&bot_a));
    assert!(custom.collect_idle_bots(9_000).is_empty());
    assert!(custom.collect_idle_bots(14_999).is_empty());
    assert_eq!(custom.collect_idle_bots(15_000), vec![bot_a.clone()]);
    assert!(!custom.is_awake(&bot_a));
    custom.mark_active(&bot_a, 16_000);
    assert!(custom.is_awake(&bot_a));
    assert_eq!(custom.state(&bot_a).unwrap().last_active_at_ms, 16_000);
}

#[test]
fn l0_redacts_secret_crossing_truncation_boundary_and_empty_visible_nodes_hides_all_mounts() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("bot_boundary".into());

    // Simulate external disk edit placing a secret right across the truncation cut.
    let bot_dir = store.ensure_bot_dir(&bot_id).unwrap();
    fs::write(
        bot_dir.join("SOUL.md"),
        "0123456789sk-BoundarySecret1234567890tail",
    )
    .unwrap();
    fs::write(bot_dir.join("memory").join(".tmp-ignored.md"), "ignored").unwrap();
    fs::write(bot_dir.join("memory").join("readme.txt"), "ignored").unwrap();
    fs::create_dir_all(bot_dir.join("memory").join("subdir")).unwrap();
    store
        .write_topic(&bot_id, "valid_note", "Actual topic body.")
        .unwrap();

    let snapshot = store.read_mind(&bot_id).unwrap();
    assert_eq!(snapshot.topic_files, vec!["valid_note"]);

    let decision = evaluate_wake_injection(&snapshot, None, None);
    let builder = ProgressiveContextBuilder::new(store)
        .with_visible_nodes(vec![])
        .with_l0_max_bytes(28);

    let l0 = builder.build_l0(&snapshot, &decision);
    assert!(l0.len() <= 28);
    assert!(!l0.contains("sk-Boundary"));

    let mount = hitchd_protocol::ProjectMount {
        label: None,
        mount_id: MountId("mnt-a".into()),
        project_id: ProjectId("proj-a".into()),
        node_id: NodeId("node-a".into()),
        role: MountRole::PrimaryDev,
        local_path: "/repo/a".into(),
        strategy_kind: WorkspaceStrategyKind::GitWorktree,
        worktree_include: vec![],
        setup_commands: vec![],
        verify_commands: vec![],
        last_hlc_key: String::new(),
        deleted: false,
    };
    let summary = BotMountSummary::from(&mount);
    assert!(summary.active);
    assert_eq!(builder.build_l1(&[summary]), "");
}

#[test]
fn symlink_or_junction_inside_mind_root_is_rejected() {
    let dir = TempDir::new().unwrap();
    let outside = dir.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("leak.md"), "TOP_SECRET_OUTSIDE").unwrap();

    let mind_root = dir.path().join("mind");
    let store = BotMindStore::new(mind_root.clone(), SecretRedactor::default());
    let bot_id = BotId("bot_link".into());
    let bot_dir = mind_root.join("bots").join("bot_link");
    fs::create_dir_all(&bot_dir).unwrap();
    let memory_link = bot_dir.join("memory");

    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                memory_link.to_str().unwrap(),
                outside.to_str().unwrap(),
            ])
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J failed");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, &memory_link).unwrap();
    }

    assert!(matches!(
        store.read_mind(&bot_id),
        Err(OrchestratorError::Invalid(_))
    ));
    assert!(matches!(
        store.read_topic(&bot_id, "leak"),
        Err(OrchestratorError::Invalid(_))
    ));
    assert!(matches!(
        store.write_topic(&bot_id, "leak", "overwrite"),
        Err(OrchestratorError::Invalid(_))
    ));
    assert_eq!(
        fs::read_to_string(outside.join("leak.md")).unwrap(),
        "TOP_SECRET_OUTSIDE"
    );
}

#[test]
fn git_auto_init_commit_history_and_skip_unchanged_empty_commits() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("bot_git_hist".into());

    // Uninitialized bot has empty history without creating directories or .git.
    assert!(store.history(&bot_id, 20).unwrap().is_empty());
    let bot_dir = dir.path().join("mind").join("bots").join("bot_git_hist");
    assert!(!bot_dir.exists());

    // First write auto-initializes .git with local-only bot identity and creates commit #1.
    store
        .write_mind(
            &bot_id,
            Some("# Soul v1"),
            Some("# Memory v1"),
        )
        .unwrap();
    assert!(bot_dir.join(".git").is_dir());

    let repo = git2::Repository::open(&bot_dir).unwrap();
    let local_cfg = repo
        .config()
        .unwrap()
        .open_level(git2::ConfigLevel::Local)
        .unwrap();
    assert_eq!(local_cfg.get_string("user.name").unwrap(), "Hitch Bot");
    assert_eq!(
        local_cfg.get_string("user.email").unwrap(),
        "bot@hitch.local"
    );

    let h1 = store.history(&bot_id, 20).unwrap();
    assert_eq!(h1.len(), 1);
    assert_eq!(h1[0].message, "mind: update SOUL.md, MEMORY.md");
    assert_eq!(h1[0].changed_paths, vec!["MEMORY.md", "SOUL.md"]);
    assert!(h1[0].timestamp_ms > 0);
    assert_eq!(h1[0].commit_oid.len(), 40);

    // Writing identical content skips creating an empty commit.
    store
        .write_mind(
            &bot_id,
            Some("# Soul v1"),
            Some("# Memory v1"),
        )
        .unwrap();
    store.write_mind(&bot_id, None, None).unwrap();
    let h_after_noop = store.history(&bot_id, 20).unwrap();
    assert_eq!(h_after_noop.len(), 1);
    assert_eq!(h_after_noop[0].commit_oid, h1[0].commit_oid);

    // Updating MEMORY.md and writing a topic each append one commit in newest-first order.
    store
        .write_mind(&bot_id, None, Some("# Memory v2"))
        .unwrap();
    store
        .write_topic(&bot_id, "design", "Design v1")
        .unwrap();
    // Re-writing identical topic skips empty commit.
    store
        .write_topic(&bot_id, "design", "Design v1")
        .unwrap();

    let h_all = store.history(&bot_id, 0).unwrap();
    assert_eq!(h_all.len(), 3);
    assert_eq!(h_all[0].message, "mind: update memory/design.md");
    assert_eq!(h_all[0].changed_paths, vec!["memory/design.md"]);
    assert_eq!(h_all[1].message, "mind: update MEMORY.md");
    assert_eq!(h_all[1].changed_paths, vec!["MEMORY.md"]);
    assert_eq!(h_all[2].commit_oid, h1[0].commit_oid);

    // Limit clamping: limit=1 returns only newest, limit=500 does not fail.
    let h_one = store.history(&bot_id, 1).unwrap();
    assert_eq!(h_one.len(), 1);
    assert_eq!(h_one[0].commit_oid, h_all[0].commit_oid);
    assert_eq!(store.history(&bot_id, 500).unwrap().len(), 3);
}

#[test]
fn unrelated_dirty_and_manually_staged_files_are_never_staged_or_blocking() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("bot_dirty".into());

    store
        .write_mind(&bot_id, Some("# Soul v1"), Some("# Memory v1"))
        .unwrap();
    let bot_dir = dir.path().join("mind").join("bots").join("bot_dirty");

    // Place an untracked external file and a manually staged external file in the bot dir.
    let scratch_path = bot_dir.join("scratch.txt");
    let staged_unrelated_path = bot_dir.join("manual_staged.txt");
    fs::write(&scratch_path, "do not commit me").unwrap();
    fs::write(&staged_unrelated_path, "user manually staged this").unwrap();
    {
        let repo = git2::Repository::open(&bot_dir).unwrap();
        let mut idx = repo.index().unwrap();
        idx.add_path(std::path::Path::new("manual_staged.txt"))
            .unwrap();
        idx.write().unwrap();
    }

    // Writing MEMORY.md must succeed, commit ONLY MEMORY.md, and leave both unrelated files untouched.
    store
        .write_mind(&bot_id, None, Some("# Memory v2"))
        .unwrap();

    let history = store.history(&bot_id, 20).unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].message, "mind: update MEMORY.md");
    assert_eq!(history[0].changed_paths, vec!["MEMORY.md"]);

    let repo = git2::Repository::open(&bot_dir).unwrap();
    let head_tree = repo.head().unwrap().peel_to_tree().unwrap();
    assert!(head_tree.get_name("scratch.txt").is_none());
    assert!(head_tree.get_name("manual_staged.txt").is_none());
    assert!(head_tree.get_name("MEMORY.md").is_some());

    // Untracked scratch.txt remains untracked and intact on disk.
    let scratch_status = repo
        .status_file(std::path::Path::new("scratch.txt"))
        .unwrap();
    assert!(scratch_status.is_wt_new());
    assert!(!scratch_status.is_index_new());
    assert_eq!(fs::read_to_string(&scratch_path).unwrap(), "do not commit me");
    assert_eq!(
        fs::read_to_string(&staged_unrelated_path).unwrap(),
        "user manually staged this"
    );
}

#[test]
fn dot_git_access_and_malformed_commit_oid_injection_are_rejected() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("bot_guard".into());
    store
        .write_mind(&bot_id, Some("# Soul"), Some("# Memory"))
        .unwrap();

    // .git traversal and direct access rejected everywhere.
    for bad in [".git", "../.git", ".git/config", "a/.git", ".git\\HEAD"] {
        let bad_bot = BotId(bad.into());
        assert!(matches!(
            store.read_mind(&bad_bot),
            Err(OrchestratorError::Invalid(_))
        ));
        assert!(matches!(
            store.history(&bad_bot, 20),
            Err(BotMindError::Invalid(_))
        ));
        assert!(matches!(
            store.read_topic(&bot_id, bad),
            Err(OrchestratorError::Invalid(_))
        ));
        assert!(matches!(
            store.write_topic_with_access(&bot_id, bad, "x", BotMindAccessMode::ReadWrite),
            Err(BotMindError::Invalid(_))
        ));
    }

    // Invalid commit_oid values (too short, too long, git flags, ref specs, non-hex) rejected.
    let long_oid = "a".repeat(41);
    for bad_oid in [
        "",
        "abc123",
        long_oid.as_str(),
        "--all",
        "-f",
        "--exec=calc",
        "HEAD",
        "HEAD~1",
        "main",
        "123456g",
        "zzzzzzz",
        "abcdef1\n",
    ] {
        assert!(
            matches!(validate_commit_oid(bad_oid), Err(BotMindError::Invalid(_))),
            "validate_commit_oid should reject {bad_oid:?}"
        );
        assert!(
            matches!(
                store.rollback(&bot_id, bad_oid, BotMindAccessMode::ReadWrite),
                Err(BotMindError::Invalid(_))
            ),
            "rollback should reject {bad_oid:?}"
        );
    }

    // Syntactically valid hex OID absent from repo returns CommitNotFound.
    assert!(matches!(
        store.rollback(&bot_id, "deadbeef", BotMindAccessMode::ReadWrite),
        Err(BotMindError::CommitNotFound(_))
    ));
    assert!(matches!(
        store.rollback(
            &bot_id,
            "0123456789abcdef0123456789abcdef01234567",
            BotMindAccessMode::ReadWrite,
        ),
        Err(BotMindError::CommitNotFound(_))
    ));
}

#[test]
fn rollback_restores_soul_memory_and_topics_with_append_only_commit() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("bot_rollback".into());

    // C1: SOUL v1 + MEMORY v1
    store
        .write_mind(&bot_id, Some("# Soul v1"), Some("# Memory v1"))
        .unwrap();
    // C2: add topic alpha v1
    store
        .write_topic(&bot_id, "alpha", "Alpha content v1")
        .unwrap();
    let c2_oid = store.history(&bot_id, 20).unwrap()[0].commit_oid.clone();

    // C3: update SOUL v2 + MEMORY v2
    store
        .write_mind(&bot_id, Some("# Soul v2"), Some("# Memory v2"))
        .unwrap();
    // C4: modify alpha v2, C5: add topic beta v2
    store
        .write_topic(&bot_id, "alpha", "Alpha content v2")
        .unwrap();
    store
        .write_topic(&bot_id, "beta", "Beta content v2")
        .unwrap();

    // Place unrelated external files in bot dir and memory dir; rollback must not touch them.
    let bot_dir = dir.path().join("mind").join("bots").join("bot_rollback");
    fs::write(bot_dir.join("scratch.txt"), "keep external file").unwrap();
    fs::write(bot_dir.join("memory").join("notes.txt"), "keep non-md file").unwrap();

    assert_eq!(store.history(&bot_id, 20).unwrap().len(), 5);

    // Rollback to C2 using 7-char short OID.
    let short_c2 = &c2_oid[..7];
    let (resolved_oid, new_commit_oid) = store
        .rollback(&bot_id, short_c2, BotMindAccessMode::ReadWrite)
        .unwrap();
    assert_eq!(resolved_oid, c2_oid);
    assert_ne!(new_commit_oid, c2_oid);

    // Disk mind state matches C2 exactly (beta.md removed, alpha.md restored to v1).
    let snap = store.read_mind(&bot_id).unwrap();
    assert_eq!(snap.soul_md, "# Soul v1");
    assert_eq!(snap.memory_md, "# Memory v1");
    assert_eq!(snap.topic_files, vec!["alpha"]);
    assert_eq!(
        store.read_topic(&bot_id, "alpha").unwrap().as_deref(),
        Some("Alpha content v1")
    );
    assert_eq!(store.read_topic(&bot_id, "beta").unwrap(), None);

    // External unrelated files are preserved and excluded from the rollback commit.
    assert_eq!(
        fs::read_to_string(bot_dir.join("scratch.txt")).unwrap(),
        "keep external file"
    );
    assert_eq!(
        fs::read_to_string(bot_dir.join("memory").join("notes.txt")).unwrap(),
        "keep non-md file"
    );

    // History is append-only (6 commits total); newest is the forward rollback commit.
    let history = store.history(&bot_id, 20).unwrap();
    assert_eq!(history.len(), 6);
    assert_eq!(history[0].commit_oid, new_commit_oid);
    assert_eq!(history[0].message, format!("mind: rollback to {short_c2}"));
    assert!(history[0].changed_paths.contains(&"SOUL.md".to_owned()));
    assert!(history[0].changed_paths.contains(&"MEMORY.md".to_owned()));
    assert!(
        history[0]
            .changed_paths
            .contains(&"memory/alpha.md".to_owned())
    );
    assert!(
        history[0]
            .changed_paths
            .contains(&"memory/beta.md".to_owned())
    );
    assert!(!history[0].changed_paths.contains(&"scratch.txt".to_owned()));
    assert!(
        !history[0]
            .changed_paths
            .contains(&"memory/notes.txt".to_owned())
    );
}

#[test]
fn frozen_mind_session_cache_preserves_prompt_cache_until_new_session_or_rebinding() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("bot_freeze".into());

    store
        .write_mind(&bot_id, Some("# Soul v1"), Some("# Memory v1"))
        .unwrap();
    assert!(!store.has_frozen_session(&bot_id));

    // Direct FrozenMindSessionCache verification: loader runs once per frozen binding.
    let cache = FrozenMindSessionCache::new();
    let loads = AtomicUsize::new(0);
    let make_loader = |soul: &'static str| {
        let loads = &loads;
        let bot = bot_id.clone();
        move || -> std::result::Result<BotMindSnapshot, BotMindError> {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok(BotMindSnapshot {
                bot_id: bot,
                soul_md: soul.to_owned(),
                memory_md: String::new(),
                soul_sha256: sha256_hex(soul.as_bytes()),
                memory_sha256: sha256_hex(b""),
                topic_files: vec![],
            })
        }
    };

    let c1 = cache
        .get_or_freeze_session(&bot_id, "sess-1", "bind-1", make_loader("v1"))
        .unwrap();
    assert_eq!(c1.soul_md, "v1");
    assert!(cache.has_frozen_session(&bot_id));
    let c2 = cache
        .get_or_freeze_session(&bot_id, "sess-1", "bind-1", make_loader("v2-ignored"))
        .unwrap();
    assert_eq!(c2.soul_md, "v1");
    assert_eq!(loads.load(Ordering::SeqCst), 1);

    // Changing binding_key reloads immediately.
    let c3 = cache
        .get_or_freeze_session(&bot_id, "sess-1", "bind-2", make_loader("v2-rebound"))
        .unwrap();
    assert_eq!(c3.soul_md, "v2-rebound");
    assert_eq!(loads.load(Ordering::SeqCst), 2);

    // End-to-end store freezing across disk edits & rollback.
    let frozen_s1 = store
        .get_or_freeze_session(&bot_id, "session-a", "binding-1")
        .unwrap();
    assert_eq!(frozen_s1.soul_md, "# Soul v1");
    assert!(store.has_frozen_session(&bot_id));

    // Modify disk SOUL.md mid-session: same (session-a, binding-1) MUST still return v1.
    store
        .write_mind(&bot_id, Some("# Soul v2"), Some("# Memory v2"))
        .unwrap();
    let still_frozen = store
        .get_or_freeze_session(&bot_id, "session-a", "binding-1")
        .unwrap();
    assert_eq!(still_frozen.soul_md, "# Soul v1");
    assert_eq!(still_frozen.memory_md, "# Memory v1");

    // Opening a new session_key sees v2 immediately.
    let new_session = store
        .get_or_freeze_session(&bot_id, "session-b", "binding-1")
        .unwrap();
    assert_eq!(new_session.soul_md, "# Soul v2");
    assert_eq!(new_session.memory_md, "# Memory v2");

    // Changing binding_key on session-a also picks up v2 immediately.
    let rebound = store
        .get_or_freeze_session(&bot_id, "session-a", "binding-2")
        .unwrap();
    assert_eq!(rebound.soul_md, "# Soul v2");

    // Release session-a: session-b is still frozen so has_frozen_session stays true.
    store.release_session(&bot_id, "session-a");
    assert!(store.has_frozen_session(&bot_id));

    // Invalidate bot clears all remaining frozen sessions.
    store.invalidate_bot(&bot_id);
    assert!(!store.has_frozen_session(&bot_id));
}

#[test]
fn read_only_access_mode_blocks_writes_and_rollback_but_allows_reads_and_history() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("bot_ro".into());

    store
        .put_mind_with_access(
            &bot_id,
            Some("# Soul v1"),
            Some("# Memory v1"),
            BotMindAccessMode::ReadWrite,
        )
        .unwrap();
    store
        .put_mind_with_access(
            &bot_id,
            Some("# Soul v2"),
            None,
            BotMindAccessMode::ReadWrite,
        )
        .unwrap();
    let history_before = store.history(&bot_id, 20).unwrap();
    assert_eq!(history_before.len(), 2);
    let c1_oid = history_before[1].commit_oid.clone();

    // All write and rollback paths must fail with ReadOnlyAccessDenied.
    assert!(matches!(
        store.put_mind_with_access(
            &bot_id,
            Some("# Mutated"),
            Some("# Mutated"),
            BotMindAccessMode::ReadOnly,
        ),
        Err(BotMindError::ReadOnlyAccessDenied)
    ));
    assert!(matches!(
        store.write_topic_with_access(
            &bot_id,
            "blocked_topic",
            "nope",
            BotMindAccessMode::ReadOnly,
        ),
        Err(BotMindError::ReadOnlyAccessDenied)
    ));
    assert!(matches!(
        store.rollback(&bot_id, &c1_oid, BotMindAccessMode::ReadOnly),
        Err(BotMindError::ReadOnlyAccessDenied)
    ));

    // Read and history still work and reflect unchanged state.
    let snap = store.read_mind(&bot_id).unwrap();
    assert_eq!(snap.soul_md, "# Soul v2");
    assert_eq!(snap.memory_md, "# Memory v1");
    assert!(snap.topic_files.is_empty());
    let history_after = store.history(&bot_id, 20).unwrap();
    assert_eq!(history_after.len(), 2);
    assert_eq!(history_after[0].commit_oid, history_before[0].commit_oid);
}

#[test]
fn per_bot_mutex_serializes_concurrent_mind_writes_cleanly() {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("bot_concurrent".into());

    std::thread::scope(|scope| {
        for idx in 0..8 {
            let store = store.clone();
            let bot_id = bot_id.clone();
            scope.spawn(move || {
                let topic = format!("topic_{idx}");
                let body = format!("body for thread {idx}");
                store
                    .write_topic_with_access(&bot_id, &topic, &body, BotMindAccessMode::ReadWrite)
                    .unwrap();
            });
        }
    });

    let snap = store.read_mind(&bot_id).unwrap();
    assert_eq!(snap.topic_files.len(), 8);
    let history = store.history(&bot_id, 20).unwrap();
    assert_eq!(history.len(), 8);
}

#[test]
fn symlink_or_junction_dot_git_directory_is_rejected() {
    let dir = TempDir::new().unwrap();
    let outside_git = dir.path().join("outside_git");
    fs::create_dir_all(&outside_git).unwrap();

    let mind_root = dir.path().join("mind");
    let store = BotMindStore::new(mind_root.clone(), SecretRedactor::default());
    let bot_id = BotId("bot_git_link".into());
    let bot_dir = mind_root.join("bots").join("bot_git_link");
    fs::create_dir_all(&bot_dir).unwrap();
    let dot_git_link = bot_dir.join(".git");

    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                dot_git_link.to_str().unwrap(),
                outside_git.to_str().unwrap(),
            ])
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J failed");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside_git, &dot_git_link).unwrap();
    }

    assert!(matches!(
        store.ensure_bot_dir(&bot_id),
        Err(OrchestratorError::Invalid(_))
    ));
    assert!(matches!(
        store.put_mind_with_access(
            &bot_id,
            Some("# Soul"),
            None,
            BotMindAccessMode::ReadWrite,
        ),
        Err(BotMindError::Invalid(_))
    ));
    assert!(matches!(
        store.history(&bot_id, 20),
        Err(BotMindError::Invalid(_))
    ));
    assert!(matches!(
        store.rollback(&bot_id, "abcdef1", BotMindAccessMode::ReadWrite),
        Err(BotMindError::Invalid(_))
    ));
}

#[test]
fn mind_topic_hides_truncated_url_authority() {
    assert_safe_topic(&format!("https://user:{}@example.org", "!".repeat(150_000)));
}

#[test]
fn mind_topic_hides_truncated_quoted_password() {
    assert_safe_topic(&format!("password = \"first {}\"", "!".repeat(150_000)));
}

fn assert_safe_topic(value: &str) {
    let dir = TempDir::new().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    let bot_id = BotId("reader".into());
    let root = store.ensure_bot_dir(&bot_id).unwrap();
    let path = "memory/check.md";
    fs::write(root.join(path), format!("keep {value}")).unwrap();
    let topic = store
        .get_mind_file(
            hitchd_protocol::BotMindTopicGetParams {
                bot_id,
                path: path.into(),
            },
            NodeId("host".into()),
        )
        .unwrap();
    assert!(topic.truncated && topic.content.starts_with("keep "));
    assert!(!topic.content.contains('!'));
}
