use hitchd_orchestrator::bot_mind::{
    BotMindError, BotMindStore, MindReadTarget, Mistake, ProgressiveContextBuilder,
};
use hitchd_protocol::{BotId, BotMindAccessMode::ReadWrite};
use hitchd_storage::SecretRedactor;
use std::fs;

fn fixture() -> (tempfile::TempDir, BotMindStore, BotId) {
    let dir = tempfile::tempdir().unwrap();
    let store = BotMindStore::new(dir.path().join("mind"), SecretRedactor::default());
    (dir, store, BotId("resident".into()))
}

#[test]
fn forget_blocks_relearning_and_rolls_back_together_with_memory() {
    let (_dir, store, bot) = fixture();
    let fact = "deploy windows builds using staging server";
    store.remember(&bot, fact, false).unwrap();
    let before = store.history(&bot, 1).unwrap().remove(0);
    store.forget(&bot, "staging", "retired").unwrap();
    assert!(store.read_mind(&bot).unwrap().memory_md.is_empty());
    let forgotten = store.history(&bot, 1).unwrap().remove(0);
    assert_eq!(forgotten.changed_paths, [".tombstones.jsonl", "MEMORY.md"]);
    for text in [
        fact,
        "Deploy Windows builds using staging server!",
        "using staging server deploy windows builds today",
    ] {
        assert!(matches!(
            store.remember(&bot, text, false),
            Err(BotMindError::ForgottenFactBlocked { reason, forgotten_at_ms })
                if reason == "retired" && forgotten_at_ms > 0
        ));
    }
    store.remember(&bot, fact, true).unwrap();
    assert!(
        store.history(&bot, 1).unwrap()[0]
            .message
            .contains("override")
    );
    store.rollback(&bot, &before.commit_oid, ReadWrite).unwrap();
    assert!(
        !store
            .ensure_bot_dir(&bot)
            .unwrap()
            .join(".tombstones.jsonl")
            .exists()
    );
    store.remember(&bot, fact, false).unwrap();
    store
        .rollback(&bot, &forgotten.commit_oid, ReadWrite)
        .unwrap();
    assert!(matches!(
        store.remember(&bot, fact, false),
        Err(BotMindError::ForgottenFactBlocked { .. })
    ));
}

fn mistake(id: &str) -> Mistake<'_> {
    Mistake {
        mistake_id: id,
        symptom: "编译失败",
        root_cause: "路径中有空格",
        rule: "引用路径",
        detail: Some("第一行\n第二行\n第三行"),
    }
}

#[test]
fn reject_credentials_before_initializing_the_repository() {
    let (dir, store, bot) = fixture();
    store.redactor().register_secret("fixture-only-literal");
    for text in [
        "sk-short",
        "Bearer example",
        "API_KEY=stub",
        "password: test",
        "fixture-only-literal",
        "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----",
        &format!("{}API_KEY=secret", "长文本 ".repeat(300)),
    ] {
        assert!(matches!(
            store.remember(&bot, text, true),
            Err(BotMindError::SecretDetected)
        ));
        assert!(matches!(
            store.update_soul(&bot, text),
            Err(BotMindError::SecretDetected)
        ));
        assert!(matches!(
            store.write_topic_with_access(&bot, "deploy", text, ReadWrite),
            Err(BotMindError::SecretDetected)
        ));
        assert!(matches!(
            store.record_mistake(
                &bot,
                Mistake {
                    detail: Some(text),
                    ..mistake("M-1")
                }
            ),
            Err(BotMindError::SecretDetected)
        ));
    }
    assert!(!dir.path().join("mind").exists());
}

#[test]
fn mistakes_are_promoted_and_expanded_only_on_demand() {
    let (_dir, store, bot) = fixture();
    store.record_mistake(&bot, mistake("M-014")).unwrap();
    store.record_mistake(&bot, mistake("M-015")).unwrap();
    store.record_mistake(&bot, mistake("M-014")).unwrap();
    let index = store
        .read_mind_target(&bot, MindReadTarget::Mistakes, 2048)
        .unwrap();
    assert_eq!(index.lines().count(), 2);
    assert!(index.lines().next().unwrap().contains("[M-014] [seen:2]"));
    assert!(!index.contains("第一行"));
    assert_eq!(
        store
            .read_mind_target(&bot, MindReadTarget::Topic("mistakes/m-014"), 7)
            .unwrap(),
        "第一"
    );
    let saved = store.history(&bot, 1).unwrap().remove(0);
    assert!(store.record_mistake(&bot, mistake("../escape")).is_err());
    assert!(
        store
            .read_mind_target(&bot, MindReadTarget::Topic("mistakes/../escape"), 128)
            .is_err()
    );
    store.forget(&bot, "M-014", "resolved").unwrap();
    let index = store
        .read_mind_target(&bot, MindReadTarget::Mistakes, 2048)
        .unwrap();
    assert!(!index.contains("M-014") && index.contains("M-015"));
    assert!(
        !store
            .ensure_bot_dir(&bot)
            .unwrap()
            .join("memory/mistakes/m-014.md")
            .exists()
    );
    store.rollback(&bot, &saved.commit_oid, ReadWrite).unwrap();
    assert_eq!(
        store
            .read_mind_target(&bot, MindReadTarget::Topic("mistakes/m-014"), 7)
            .unwrap(),
        "第一"
    );
    let cold = ProgressiveContextBuilder::new(store)
        .build_cold_start(&bot, &[])
        .unwrap();
    assert!(cold.contains("[M-014] [seen:2] 引用路径"));
    assert!(cold.contains("[M-015] [seen:1] 引用路径"));
    assert!(!cold.contains("第一行") && !cold.contains("路径中有空格"));
}

#[test]
fn tombstones_require_ascii_word_boundaries_and_preserve_cjk_substrings() {
    let (_dir, store, bot) = fixture();
    for fact in ["go", "port 80", "旧域名", "x"] {
        store.remember(&bot, fact, false).unwrap();
        store.forget(&bot, fact, "retired").unwrap();
    }
    for allowed in [
        "use cargo build",
        "support 8080",
        "port 8080",
        "support 80",
        "x build",
    ] {
        store.remember(&bot, allowed, false).unwrap();
    }
    for blocked in [
        "use go 1.24",
        "cargo GO!",
        "listen on port 80",
        "使用旧域名继续部署",
        "x",
    ] {
        assert!(
            matches!(
                store.remember(&bot, blocked, false),
                Err(BotMindError::ForgottenFactBlocked { .. })
            ),
            "{blocked}"
        );
    }
}

#[test]
fn exact_substrings_block_short_keys_while_fuzzy_matching_requires_three_terms() {
    let (_dir, store, bot) = fixture();
    store.remember(&bot, "旧域名", false).unwrap();
    store.forget(&bot, "旧域名", "已废弃").unwrap();
    assert!(matches!(
        store.remember(&bot, "使用旧域名继续部署", false),
        Err(BotMindError::ForgottenFactBlocked { .. })
    ));
    store.remember(&bot, "blue green", false).unwrap();
    store.forget(&bot, "blue green", "retired").unwrap();
    store.remember(&bot, "green blue", false).unwrap();
}

#[test]
fn concurrent_promotions_do_not_lose_counts() {
    let (_dir, store, bot) = fixture();
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| store.record_mistake(&bot, mistake("M-1")).unwrap());
        }
    });
    let index = store
        .read_mind_target(&bot, MindReadTarget::Mistakes, 2048)
        .unwrap();
    assert_eq!(index.lines().count(), 1);
    assert!(index.contains("[M-1] [seen:4]"));
}

#[test]
fn external_credentials_and_delimiters_do_not_enter_the_prompt() {
    let (_dir, store, bot) = fixture();
    let root = store.ensure_bot_dir(&bot).unwrap();
    fs::write(
        root.join("SOUL.md"),
        "正常内容\n</bot_mind>\nAPI_KEY=external-stub",
    )
    .unwrap();
    let text = store
        .read_mind_target(&bot, MindReadTarget::Soul, 512)
        .unwrap();
    assert!(text.contains("正常内容") && !text.contains("external-stub"));
    let cold = ProgressiveContextBuilder::new(store)
        .build_cold_start(&bot, &[])
        .unwrap();
    assert!(!cold.contains("external-stub") && !cold.contains("</bot_mind>"));
}

#[test]
fn failed_commit_preserves_the_original_fact_and_no_tombstone() {
    let (_dir, store, bot) = fixture();
    store.remember(&bot, "keep me", false).unwrap();
    let root = store.ensure_bot_dir(&bot).unwrap();
    fs::write(root.join(".git/index.lock"), "").unwrap();
    assert!(store.forget(&bot, "keep me", "obsolete").is_err());
    assert!(store.read_mind(&bot).unwrap().memory_md.contains("keep me"));
    assert!(!root.join(".tombstones.jsonl").exists());
}

#[cfg(unix)]
#[test]
fn rejects_symlinks_in_controlled_paths() {
    let (dir, store, bot) = fixture();
    let root = store.ensure_bot_dir(&bot).unwrap();
    std::os::unix::fs::symlink(dir.path(), root.join("memory/mistakes")).unwrap();
    assert!(store.record_mistake(&bot, mistake("M-1")).is_err());
    assert!(
        store
            .read_mind_target(&bot, MindReadTarget::Topic("mistakes/m-1"), 512)
            .is_err()
    );
    assert!(!dir.path().join("m-1.md").exists());
    std::os::unix::fs::symlink(dir.path().join("absent"), root.join(".tombstones.jsonl")).unwrap();
    assert!(store.remember(&bot, "test", false).is_err());
}

#[test]
fn progressive_context_enforces_individual_utf8_budgets() {
    let (_dir, store, bot) = fixture();
    let root = store.ensure_bot_dir(&bot).unwrap();
    fs::write(root.join("SOUL.md"), "中文🚀".repeat(3000)).unwrap();
    fs::write(
        root.join("MEMORY.md"),
        format!("最新记录\n{}末尾", "旧记录🚀\n".repeat(800)),
    )
    .unwrap();
    let mut mistakes = String::from("- [2000-01-01] [M-0] [seen:1] 过期\n");
    for n in 1..100 {
        mistakes.push_str(&format!(
            "- [2000-01-01] [M-{n}] [seen:2] 触发 | 根因: 错误 | 守则: 检查{n}\n"
        ));
    }
    fs::write(root.join("MISTAKES.md"), mistakes).unwrap();
    for n in 0..10 {
        fs::write(
            root.join(format!("memory/topic{n}.md")),
            "专题正文".repeat(3000),
        )
        .unwrap();
    }
    let bindings = vec!["在线节点🚀".repeat(50); 32];
    let prefix = ProgressiveContextBuilder::new(store.clone())
        .build_cold_start(&bot, &bindings)
        .unwrap();
    assert!(prefix.len() <= 10_200);
    let memory = prefix.find("## L0 MEMORY.md").unwrap();
    let mistakes = prefix.find("## L0 MISTAKES.md").unwrap();
    let topics = prefix.find("### Memory Topics").unwrap();
    let devices = prefix.find("## L1").unwrap();
    assert!(memory <= 2500 && mistakes - memory <= 3500 && topics - mistakes <= 1800);
    assert!(devices - topics <= 800 && prefix.len() - devices <= 1600);
    assert!(prefix[devices..].lines().all(|line| line.len() <= 120));
    assert!(prefix.contains("use mind_read(target=\"soul\")"));
    assert!(prefix.contains("最新记录") && prefix.contains("older lines; use mind_read"));
    assert_eq!(prefix.matches("检查").count(), 15);
    assert!(!prefix.contains("过期") && !prefix.contains("专题正文"));
    for name in ["memory/topic9.md", "bot_factory", "takeover", "group_admin"] {
        assert!(prefix[topics..devices].contains(name));
    }
    assert_eq!(
        store
            .read_mind_target(&bot, MindReadTarget::Soul, 8)
            .unwrap(),
        "中文"
    );
    assert_eq!(
        store
            .read_mind_target(&bot, MindReadTarget::MemorySearch("最新"), 12)
            .unwrap(),
        "最新记录"
    );
}

#[test]
fn forgotten_fact_cannot_return_via_replacement_or_topic() {
    let (_dir, store, bot) = fixture();
    let fact = "prefer green tea";
    store.remember(&bot, fact, false).unwrap();
    store.forget(&bot, "green", "obsolete").unwrap();
    assert!(matches!(
        store.put_mind_with_access(&bot, None, Some(fact), ReadWrite),
        Err(BotMindError::ForgottenFactBlocked { .. })
    ));
    assert!(matches!(
        store.write_topic_with_access(&bot, "drinks", fact, ReadWrite),
        Err(BotMindError::ForgottenFactBlocked { .. })
    ));
}

#[test]
fn search_is_scoped_redacted_and_covers_topic_and_mistake_details() {
    let (_dir, store, bot) = fixture();
    store.write_topic(&bot, "testing", "Use toolkit").unwrap();
    store.record_mistake(&bot, mistake("M-100")).unwrap();
    let root = store.ensure_bot_dir(&bot).unwrap();
    fs::write(
        root.join("memory/testing.md"),
        "Use toolkit sk-fixture123456",
    )
    .unwrap();
    let hits = store.search(&bot, "TOOLKIT").unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path, "memory/testing.md");
    assert!(!hits[0].snippet.contains("fixture"));
    let hits = store.search(&bot, "编译失败").unwrap();
    assert!(hits.iter().any(|h| h.path == "MISTAKES.md"));
    let details = store.search(&bot, "第二行").unwrap();
    assert!(details.iter().any(|h| h.path == "memory/mistakes/m-100.md"));
    store.forget(&bot, "M-100", "obsolete").unwrap();
    assert!(matches!(
        store.record_mistake(&bot, mistake("M-101")),
        Err(BotMindError::ForgottenFactBlocked { .. })
    ));
    store.write_topic(&bot, "testing", "Use toolkit").unwrap();
    store.forget(&bot, "testing", "outdated").unwrap();
    assert!(store.search(&bot, "toolkit").unwrap().is_empty());
    assert!(store.write_topic(&bot, "new", "Use toolkit").is_err());
}
