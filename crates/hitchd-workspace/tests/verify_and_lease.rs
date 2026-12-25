use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Barrier;
use std::time::{Duration, Instant};

use git2::{IndexAddOption, IndexEntryFlag, Oid, Repository, Signature};
use hitchd_protocol::{MountId, NodeId, RunId, VerifyGateReceipt};
use hitchd_storage::{SecretRedactor, Storage};
use hitchd_workspace::{
    DEFAULT_MAX_STDERR_BYTES, LeaseStore, VERIFY_TIMEOUT_EXIT_CODE, VerifyCommandSpec,
    VerifyRunner, WorkspaceError, run_verify_commands,
};
use tempfile::tempdir;

fn init_repo(path: &Path, files: &[(&str, &[u8])]) -> Repository {
    let repo = Repository::init(path).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    for (file, bytes) in files {
        let full = path.join(file);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(full, bytes).unwrap();
    }
    let mut index = repo.index().unwrap();
    index.add_all(["*"], IndexAddOption::DEFAULT, None).unwrap();
    index.write().unwrap();
    let sig = Signature::now("Fixture", "test@example.invalid").unwrap();
    let oid = index.write_tree().unwrap();
    repo.commit(
        Some("HEAD"),
        &sig,
        &sig,
        "initial",
        &repo.find_tree(oid).unwrap(),
        &[],
    )
    .unwrap();
    repo
}

fn is_valid_git_oid_hex(oid: &str) -> bool {
    oid.len() == 40 && oid.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn process_is_alive(pid: u32) -> bool {
    let status = Command::new("node")
        .args([
            "-e",
            "try { process.kill(Number(process.argv[1]), 0); process.exit(0); } catch { process.exit(1); }",
            &pid.to_string(),
        ])
        .status()
        .expect("node must be available in test environment");
    status.success()
}

#[tokio::test]
async fn verify_commands_all_succeed_captures_tree_oid_without_touching_head_or_index() {
    let dir = tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    let repo = init_repo(
        &repo_dir,
        &[
            (".gitignore", b"verify.log\n*.ignored\n"),
            ("src/lib.rs", b"pub fn answer() -> u32 { 42 }\n"),
        ],
    );
    fs::write(repo_dir.join("untracked.txt"), b"hello worktree\n").unwrap();
    fs::write(repo_dir.join("cache.ignored"), b"ignored bytes\n").unwrap();

    let head_before = repo.head().unwrap().target().unwrap();
    let index_before = fs::read(repo.path().join("index")).unwrap();

    let commands = vec![
        "echo step-1>verify.log".to_string(),
        "echo step-2>>verify.log".to_string(),
        "echo step-3>>verify.log".to_string(),
    ];
    let spec = VerifyCommandSpec {
        mount_id: "mount-alpha".into(),
        executed_on_node: NodeId("node-local".into()),
        workdir: repo_dir.clone(),
        commands: commands.clone(),
        timeout_per_command: Duration::from_secs(10),
        max_stderr_bytes: DEFAULT_MAX_STDERR_BYTES,
    };

    let runner = VerifyRunner::new(SecretRedactor::default());
    let outcome = runner.run(&spec).await.unwrap();

    assert!(outcome.passed());
    assert_eq!(outcome.exit_code, 0);
    assert_eq!(outcome.mount_id, MountId("mount-alpha".into()));
    assert_eq!(outcome.executed_on_node, NodeId("node-local".into()));
    assert_eq!(outcome.commands_run, commands);
    assert_eq!(outcome.stderr_tail, None);
    assert!(
        is_valid_git_oid_hex(&outcome.git_tree_oid),
        "unexpected git_tree_oid: {}",
        outcome.git_tree_oid
    );

    // Tree OID must resolve in the repository ODB without mutating HEAD or index.
    let tree_oid = Oid::from_str(&outcome.git_tree_oid).unwrap();
    let tree = repo.find_tree(tree_oid).unwrap();
    assert!(tree.get_name("untracked.txt").is_some());
    assert!(tree.get_name("cache.ignored").is_none());
    assert!(tree.get_name("verify.log").is_none());
    assert_eq!(repo.head().unwrap().target(), Some(head_before));
    assert_eq!(fs::read(repo.path().join("index")).unwrap(), index_before);

    // Commands ran sequentially inside workdir.
    let log_lines: Vec<String> = fs::read_to_string(repo_dir.join("verify.log"))
        .unwrap()
        .lines()
        .map(|line| line.trim().to_owned())
        .collect();
    assert_eq!(log_lines, ["step-1", "step-2", "step-3"]);

    // Verify exact alignment with VerifyGateReceipt.
    let receipt: VerifyGateReceipt = outcome.to_receipt();
    assert_eq!(receipt.mount_id, MountId("mount-alpha".into()));
    assert_eq!(receipt.executed_on_node, NodeId("node-local".into()));
    assert_eq!(receipt.git_tree_oid, outcome.git_tree_oid);
    assert_eq!(receipt.commands_run, outcome.commands_run);
    assert_eq!(receipt.exit_code, 0);
    assert_eq!(receipt.duration_ms, outcome.duration_ms);
    assert_eq!(receipt.stderr_tail, None);
}

#[tokio::test]
async fn verify_commands_short_circuits_on_failure_and_redacts_env_secrets() {
    let dir = tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    init_repo(
        &repo_dir,
        &[
            (".gitignore", b".env\nshould_not_exist.flag\n"),
            ("README.md", b"fixture\n"),
        ],
    );
    let env_api_secret = "hitch-super-secret-env-value-987654";
    let env_db_secret = "postgres://admin:topsecret_db_pw_777@db.internal/hitch";
    fs::write(
        repo_dir.join(".env"),
        format!("API_KEY={env_api_secret}\nDATABASE_URL={env_db_secret}\n"),
    )
    .unwrap();

    // Helper script outside the repo so it does not pollute git_tree_oid.
    let scripts_dir = dir.path().join("scripts");
    fs::create_dir(&scripts_dir).unwrap();
    let leak_script = scripts_dir.join("fail_with_secret.js");
    fs::write(
        &leak_script,
        format!(
            "process.stderr.write('错误前缀: {env_api_secret}\\n');\n\
             process.stderr.write('连接失败: {env_db_secret} 🚀 结尾\\n');\n\
             process.exit(7);\n"
        ),
    )
    .unwrap();
    let warn_script = scripts_dir.join("warn_ok.js");
    fs::write(
        &warn_script,
        "process.stderr.write('warn token sk-1234567890abcdef\\n');\n",
    )
    .unwrap();

    let commands = vec![
        format!("node {}", warn_script.display()),
        format!("node {}", leak_script.display()),
        "echo unreachable>should_not_exist.flag".to_string(),
    ];
    let spec = VerifyCommandSpec {
        mount_id: "mount-beta".into(),
        executed_on_node: NodeId("node-win".into()),
        workdir: repo_dir.clone(),
        commands: commands.clone(),
        timeout_per_command: Duration::from_secs(10),
        max_stderr_bytes: DEFAULT_MAX_STDERR_BYTES,
    };

    // Fresh default redactor must automatically load `.env` from workdir.
    let outcome = run_verify_commands(&spec, &SecretRedactor::default())
        .await
        .unwrap();

    assert!(!outcome.passed());
    assert_eq!(outcome.exit_code, 7);
    assert_eq!(outcome.commands_run, commands[..2]);
    assert!(
        !repo_dir.join("should_not_exist.flag").exists(),
        "third command must not run after second command failed"
    );
    assert!(is_valid_git_oid_hex(&outcome.git_tree_oid));

    let tail = outcome
        .stderr_tail
        .as_deref()
        .expect("expected redacted stderr_tail");
    assert!(tail.contains("[REDACTED]"), "tail={tail:?}");
    assert!(
        !tail.contains(env_api_secret),
        "API secret leaked: {tail:?}"
    );
    assert!(!tail.contains(env_db_secret), "DB secret leaked: {tail:?}");
    assert!(
        !tail.contains("topsecret_db_pw_777"),
        "DB password leaked: {tail:?}"
    );
    assert!(
        !tail.contains("sk-1234567890abcdef"),
        "credential pattern leaked: {tail:?}"
    );

    // Tight byte budget across multi-byte UTF-8 and a boundary-straddling secret:
    // redaction must run BEFORE truncation so no suffix of the secret ever leaks.
    let boundary_script = scripts_dir.join("boundary_secret.js");
    fs::write(
        &boundary_script,
        format!("process.stderr.write('前导填充内容' + '{env_api_secret}' + '尾部你好🚀'); process.exit(3);\n"),
    )
    .unwrap();
    let tight_budget = 24;
    let tight_spec = VerifyCommandSpec {
        mount_id: "mount-beta".into(),
        executed_on_node: NodeId("node-win".into()),
        workdir: repo_dir.clone(),
        commands: vec![format!("node {}", boundary_script.display())],
        timeout_per_command: Duration::from_secs(10),
        max_stderr_bytes: tight_budget,
    };
    let tight_outcome = run_verify_commands(&tight_spec, &SecretRedactor::default())
        .await
        .unwrap();
    assert_eq!(tight_outcome.exit_code, 3);
    let tight_tail = tight_outcome
        .stderr_tail
        .as_deref()
        .expect("expected truncated stderr_tail");
    assert!(
        tight_tail.len() <= tight_budget,
        "len {} exceeded budget {tight_budget}: {tight_tail:?}",
        tight_tail.len()
    );
    assert!(
        !tight_tail.contains("987654"),
        "secret suffix leaked across truncation cut: {tight_tail:?}"
    );
}

#[tokio::test]
async fn verify_commands_timeout_reaps_process_tree_and_returns_non_zero() {
    let dir = tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    init_repo(
        &repo_dir,
        &[(".gitignore", b"late.flag\n"), ("a.txt", b"1\n")],
    );

    let scripts_dir = dir.path().join("scripts");
    fs::create_dir(&scripts_dir).unwrap();
    let pids_file = scripts_dir.join("pids.json");
    let hang_script = scripts_dir.join("spawn_and_hang.js");
    fs::write(
        &hang_script,
        r#"
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const pidsFile = process.argv[2];
const child = spawn(
  process.execPath,
  ['-e', 'setTimeout(() => {}, 60000)'],
  { stdio: 'ignore', windowsHide: true }
);
child.on('spawn', () => {
  fs.writeFileSync(pidsFile, JSON.stringify({ parent: process.pid, grandchild: child.pid }));
});
setTimeout(() => {}, 60000);
"#,
    )
    .unwrap();

    let spec = VerifyCommandSpec {
        mount_id: "mount-timeout".into(),
        executed_on_node: NodeId("node-win".into()),
        workdir: repo_dir.clone(),
        commands: vec![
            format!("node {} {}", hang_script.display(), pids_file.display()),
            "echo late>late.flag".to_string(),
        ],
        timeout_per_command: Duration::from_millis(800),
        max_stderr_bytes: DEFAULT_MAX_STDERR_BYTES,
    };

    let outcome = run_verify_commands(&spec, &SecretRedactor::default())
        .await
        .unwrap();

    assert!(!outcome.passed());
    assert_eq!(outcome.exit_code, VERIFY_TIMEOUT_EXIT_CODE);
    assert_eq!(outcome.commands_run.len(), 1);
    assert!(!repo_dir.join("late.flag").exists());
    assert!(
        outcome
            .stderr_tail
            .as_deref()
            .is_some_and(|tail| tail.contains("timed out")),
        "expected timeout message in stderr_tail: {:?}",
        outcome.stderr_tail
    );

    let pid_text = fs::read_to_string(&pids_file).expect(
        "timeout script should have spawned grandchild and written pids.json before timeout",
    );
    let parse_pid = |key: &str| -> u32 {
        let marker = format!("\"{key}\":");
        let rest = pid_text.split_once(&marker).unwrap().1;
        rest.chars()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse()
            .unwrap()
    };
    let parent_pid = parse_pid("parent");
    let grandchild_pid = parse_pid("grandchild");
    assert_ne!(parent_pid, grandchild_pid);

    let deadline = Instant::now() + Duration::from_secs(3);
    while process_is_alive(parent_pid) || process_is_alive(grandchild_pid) {
        assert!(
            Instant::now() < deadline,
            "timed-out process tree was not fully reaped: parent={parent_pid} alive={}, grandchild={grandchild_pid} alive={}",
            process_is_alive(parent_pid),
            process_is_alive(grandchild_pid)
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn verify_commands_updates_git_tree_oid_on_file_edits_and_validates_spec() {
    let dir = tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    let repo = init_repo(
        &repo_dir,
        &[("main.txt", b"v1\n"), ("assumed.txt", b"aaaa")],
    );

    // Mark assumed.txt as assume-unchanged (VALID flag) to prove zero-copy
    // shadow snapshot still detects same-size disk mutations.
    let mut index = repo.index().unwrap();
    let mut entry = index.get_path(Path::new("assumed.txt"), 0).unwrap();
    entry.flags |= IndexEntryFlag::VALID.bits();
    index.add(&entry).unwrap();
    index.write().unwrap();

    let redactor = SecretRedactor::default();
    let spec = VerifyCommandSpec::new(
        "mount-oid",
        NodeId("node-local".into()),
        repo_dir.clone(),
        vec!["echo ok".into()],
    );

    let oid_1 = run_verify_commands(&spec, &redactor)
        .await
        .unwrap()
        .git_tree_oid;
    assert!(is_valid_git_oid_hex(&oid_1));

    // Modify tracked file -> OID changes.
    fs::write(repo_dir.join("main.txt"), b"v2\n").unwrap();
    let oid_2 = run_verify_commands(&spec, &redactor)
        .await
        .unwrap()
        .git_tree_oid;
    assert_ne!(oid_2, oid_1);

    // Add untracked file -> OID changes again.
    fs::write(repo_dir.join("added.txt"), b"new file\n").unwrap();
    let oid_3 = run_verify_commands(&spec, &redactor)
        .await
        .unwrap()
        .git_tree_oid;
    assert_ne!(oid_3, oid_2);
    assert_ne!(oid_3, oid_1);

    // Same-size edit on assume-unchanged file -> OID still changes!
    fs::write(repo_dir.join("assumed.txt"), b"AAAA").unwrap();
    let oid_4 = run_verify_commands(&spec, &redactor)
        .await
        .unwrap()
        .git_tree_oid;
    assert_ne!(oid_4, oid_3);

    // Invalid specs must be rejected deterministically.
    let empty_spec = VerifyCommandSpec::new(
        "mount-oid",
        NodeId("node-local".into()),
        repo_dir.clone(),
        vec![],
    );
    assert!(matches!(
        run_verify_commands(&empty_spec, &redactor).await,
        Err(WorkspaceError::InvalidVerifySpec(_))
    ));

    let blank_spec = VerifyCommandSpec::new(
        "mount-oid",
        NodeId("node-local".into()),
        repo_dir.clone(),
        vec!["   ".into()],
    );
    assert!(matches!(
        run_verify_commands(&blank_spec, &redactor).await,
        Err(WorkspaceError::InvalidVerifySpec(_))
    ));

    let mut zero_timeout = spec.clone();
    zero_timeout.timeout_per_command = Duration::ZERO;
    assert!(matches!(
        run_verify_commands(&zero_timeout, &redactor).await,
        Err(WorkspaceError::InvalidVerifySpec(_))
    ));

    let missing_dir = VerifyCommandSpec::new(
        "mount-oid",
        NodeId("node-local".into()),
        dir.path().join("does-not-exist"),
        vec!["echo ok".into()],
    );
    assert!(matches!(
        run_verify_commands(&missing_dir, &redactor).await,
        Err(WorkspaceError::InvalidVerifySpec(_))
    ));

    let file_as_dir = VerifyCommandSpec::new(
        "mount-oid",
        NodeId("node-local".into()),
        repo_dir.join("main.txt"),
        vec!["echo ok".into()],
    );
    assert!(matches!(
        run_verify_commands(&file_as_dir, &redactor).await,
        Err(WorkspaceError::InvalidVerifySpec(_))
    ));

    let non_git_dir = dir.path().join("plain-dir");
    fs::create_dir(&non_git_dir).unwrap();
    let non_git_spec = VerifyCommandSpec::new(
        "mount-oid",
        NodeId("node-local".into()),
        non_git_dir,
        vec!["echo ok".into()],
    );
    assert!(matches!(
        run_verify_commands(&non_git_spec, &redactor).await,
        Err(WorkspaceError::NotAGitRepository { .. })
    ));
}

#[test]
fn lease_store_contention_queries_expiry_takeover_and_fencing() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let m1 = MountId("mount-1".into());
    let m2 = MountId("mount-2".into());
    let m3 = MountId("mount-3".into());
    let node_a = NodeId("node-a".into());
    let node_b = NodeId("node-b".into());

    let store = LeaseStore::open(dir.path(), &storage).unwrap();
    assert_eq!(store.get_lease(&m1).unwrap(), None);
    assert!(store.list_active_leases(100).unwrap().is_empty());
    drop(store);

    // 8-way concurrent contention on the same mount_id: exactly one winner, 7 MountLocked.
    let contender_count = 8usize;
    let barrier = Barrier::new(contender_count);
    let results: Vec<_> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..contender_count)
            .map(|idx| {
                let data_dir = dir.path();
                let storage_ref = &storage;
                let mount = &m1;
                let node = &node_a;
                let barrier = &barrier;
                scope.spawn(move || {
                    let mut leases = LeaseStore::open(data_dir, storage_ref).unwrap();
                    barrier.wait();
                    leases.acquire_exclusive_lease(
                        mount,
                        &RunId(format!("run-{idx}")),
                        node,
                        50,
                        100,
                    )
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });

    let mut winners = Vec::new();
    let mut locked = Vec::new();
    for res in results {
        match res {
            Ok(lease) => winners.push(lease),
            Err(err) => locked.push(err),
        }
    }
    assert_eq!(winners.len(), 1, "expected exactly 1 winner: {winners:?}");
    assert_eq!(locked.len(), contender_count - 1);
    let winner = winners.pop().unwrap();
    assert_eq!(winner.lease_epoch, 1);
    assert_eq!(winner.expires_at_ms, 150);
    assert!(winner.is_active(149));
    assert!(!winner.is_active(150));

    for err in locked {
        assert!(
            matches!(
                err,
                WorkspaceError::MountLocked {
                    ref holder_run_id,
                    ref holder_node_id,
                    lease_epoch: 1,
                    expires_at_ms: 150,
                } if *holder_run_id == winner.holder_run_id && *holder_node_id == node_a
            ),
            "unexpected contention error: {err:?}"
        );
    }

    // Query APIs: get_lease & list_active_leases across multiple mounts and timestamps.
    let mut store = LeaseStore::open(dir.path(), &storage).unwrap();
    assert_eq!(store.get_lease(&m1).unwrap().as_ref(), Some(&winner));

    let lease_m2 = store
        .acquire_exclusive_lease(&m2, &RunId("run-m2".into()), &node_b, 200, 100)
        .unwrap();
    let lease_m3 = store
        .acquire_exclusive_lease(&m3, &RunId("run-m3".into()), &node_b, 20, 100)
        .unwrap();

    assert_eq!(
        store.list_active_leases(110).unwrap(),
        vec![winner.clone(), lease_m2.clone(), lease_m3.clone()]
    );
    assert_eq!(
        store.list_active_leases(120).unwrap(),
        vec![winner.clone(), lease_m2.clone()]
    );
    assert_eq!(
        store.list_active_leases(150).unwrap(),
        vec![lease_m2.clone()]
    );

    // Active lease rejects re-acquisition even by the same run ID.
    assert!(matches!(
        store.acquire_exclusive_lease(&m1, &winner.holder_run_id, &node_a, 50, 140),
        Err(WorkspaceError::MountLocked { lease_epoch: 1, .. })
    ));

    // Renewal extends expiry without changing epoch; expired or mismatched renewals fail.
    let renewed = store
        .renew_lease(&m1, &winner.holder_run_id, 1, 60, 140)
        .unwrap();
    assert_eq!(renewed.lease_epoch, 1);
    assert_eq!(renewed.expires_at_ms, 200);
    assert_eq!(store.get_lease(&m1).unwrap(), Some(renewed));
    assert!(matches!(
        store.renew_lease(&m1, &RunId("intruder".into()), 1, 60, 140),
        Err(WorkspaceError::StaleLease)
    ));
    assert!(matches!(
        store.renew_lease(&m1, &winner.holder_run_id, 1, 60, 200),
        Err(WorkspaceError::StaleLease)
    ));

    // Expiry takeover strictly increments lease_epoch and 100% fences epoch 1.
    let successor = RunId("run-successor".into());
    let epoch2 = store
        .acquire_exclusive_lease(&m1, &successor, &node_b, 50, 200)
        .unwrap();
    assert_eq!(epoch2.lease_epoch, 2);
    assert_eq!(epoch2.expires_at_ms, 250);
    assert_eq!(store.get_lease(&m1).unwrap(), Some(epoch2.clone()));

    assert!(matches!(
        store.verify_fencing_epoch(&m1, &winner.holder_run_id, 1, 201),
        Err(WorkspaceError::StaleLease)
    ));
    assert!(matches!(
        store.verify_fencing_epoch(&m1, &successor, 1, 201),
        Err(WorkspaceError::StaleLease)
    ));
    assert!(matches!(
        store.verify_fencing_epoch(&m1, &successor, 0, 201),
        Err(WorkspaceError::StaleLease)
    ));
    assert!(matches!(
        store.verify_fencing_epoch(&m1, &successor, u64::MAX, 201),
        Err(WorkspaceError::StaleLease)
    ));
    assert!(matches!(
        store.release_lease(&m1, &winner.holder_run_id, 1),
        Err(WorkspaceError::StaleLease)
    ));
    store.verify_fencing_epoch(&m1, &successor, 2, 201).unwrap();

    // Release preserves epoch high-water mark as an inactive tombstone across reopen.
    store.release_lease(&m1, &successor, 2).unwrap();
    assert!(matches!(
        store.release_lease(&m1, &successor, 2),
        Err(WorkspaceError::StaleLease)
    ));
    assert!(
        !store
            .list_active_leases(201)
            .unwrap()
            .iter()
            .any(|lease| lease.mount_id == m1)
    );
    let tombstone = store.get_lease(&m1).unwrap().expect("tombstone preserved");
    assert_eq!(tombstone.lease_epoch, 2);
    assert!(!tombstone.is_active(201));

    drop(store);
    let mut reopened = LeaseStore::open(dir.path(), &storage).unwrap();
    let epoch3 = reopened
        .acquire_exclusive_lease(&m1, &winner.holder_run_id, &node_a, 50, 205)
        .unwrap();
    assert_eq!(epoch3.lease_epoch, 3);
    assert_eq!(reopened.get_lease(&m1).unwrap(), Some(epoch3));
    assert!(matches!(
        reopened.verify_fencing_epoch(&m1, &winner.holder_run_id, 1, 210),
        Err(WorkspaceError::StaleLease)
    ));
    assert!(matches!(
        reopened.verify_fencing_epoch(&m1, &successor, 2, 210),
        Err(WorkspaceError::StaleLease)
    ));
    reopened
        .verify_fencing_epoch(&m1, &winner.holder_run_id, 3, 210)
        .unwrap();
}

#[test]
fn p1_8_lease_rejects_expiry_exceeding_max_safe_integer_without_locking() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let mut store = LeaseStore::open(dir.path(), &storage).unwrap();
    let mount = MountId("mount-safe-int".into());
    let run = RunId("run-1".into());
    let node = NodeId("node-a".into());
    let max_safe = hitchd_protocol::MAX_SAFE_INTEGER as i64;

    // ttl_ms = MAX_SAFE_INTEGER with now_ms > 0 overflows MAX_SAFE_INTEGER -> rejected before write.
    let err = store
        .acquire_exclusive_lease(&mount, &run, &node, max_safe, 1_000)
        .unwrap_err();
    assert!(matches!(err, WorkspaceError::InvalidExpiry), "{err:?}");
    assert!(
        store.get_lease(&mount).unwrap().is_none(),
        "invalid expiry must not persist or lock the mount"
    );

    // Valid lease can still be acquired, and renew with overflowing ttl_ms is rejected without mutating.
    let lease = store
        .acquire_exclusive_lease(&mount, &run, &node, 5_000, 1_000)
        .unwrap();
    assert_eq!(lease.expires_at_ms, 6_000);
    let renew_err = store
        .renew_lease(&mount, &run, lease.lease_epoch, max_safe, 2_000)
        .unwrap_err();
    assert!(
        matches!(renew_err, WorkspaceError::InvalidExpiry),
        "{renew_err:?}"
    );
    assert_eq!(
        store.get_lease(&mount).unwrap().unwrap().expires_at_ms,
        6_000
    );
}
