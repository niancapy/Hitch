use std::fs;
use std::path::Path;
use std::sync::Barrier;
use std::time::{Duration, Instant};

use git2::{IndexAddOption, IndexEntryExtendedFlag, IndexEntryFlag, Repository, Signature};
use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, Storage};
use hitchd_workspace::*;
use tempfile::tempdir;

fn init(path: &Path, files: &[(&str, &[u8])]) -> Repository {
    let repo = Repository::init(path).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    for (file, bytes) in files {
        fs::write(path.join(file), bytes).unwrap();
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

fn thread(storage: &Storage) -> ThreadId {
    let id = ThreadId("thread".into());
    storage
        .create_thread(&ThreadSummary {
            mount_id: None,
            permission_mode: Default::default(),
            thread_id: id.clone(),
            origin_node_id: NodeId("local".into()),
            trace_id: TraceId("trace".into()),
            thread_kind: ThreadKind::WorkerRun,
            project_id: None,
            issue_id: None,
            bot_id: None,
            adapter: AdapterKind::BuiltinPi,
            workspace_path: None,
            last_seq: 0,
            status: ThreadStatus::Idle,
            created_at_ms: 0,
            updated_at_ms: 0,
        })
        .unwrap();
    id
}

#[test]
fn dogfood_prunes_only_new_empty_parents() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("repo");
    init(&path, &[(".gitignore", b"cache/\n")]);
    let storage = Storage::open(dir.path().join("data"), SecretRedactor::default()).unwrap();
    let manager = ShadowCheckpointManager::new(&storage);
    fs::create_dir_all(path.join("old/empty")).unwrap();
    let before = manager
        .capture_turn_checkpoint(&path, &thread(&storage), &TurnId("first".into()), 0, 1)
        .unwrap();
    for parent in ["old/empty/new/deep", "nested/new", "cache", "kept/cache"] {
        fs::create_dir_all(path.join(parent)).unwrap();
        fs::write(path.join(parent).join("file"), "temp").unwrap();
    }
    fs::write(path.join("kept/remove"), "temp").unwrap();
    manager.rollback_to_checkpoint(&path, &before).unwrap();
    assert!(path.join("old/empty").is_dir());
    assert!(path.join("kept/cache/file").is_file());
    assert!(path.join("cache/file").is_file());
    assert!(!path.join("kept/remove").exists());
    assert!(!path.join("old/empty/new").exists());
    assert!(!path.join("nested").exists());
}

#[test]
fn dogfood_subdirectory_checkpoint_is_scoped() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("repo");
    init(&path, &[("outside", b"before")]);
    let sub = path.join("app");
    fs::create_dir(&sub).unwrap();
    fs::write(sub.join("inside"), "before").unwrap();
    let storage = Storage::open(dir.path().join("data"), SecretRedactor::default()).unwrap();
    let manager = ShadowCheckpointManager::new(&storage);
    let before = manager
        .capture_turn_checkpoint(&sub, &thread(&storage), &TurnId("first".into()), 0, 1)
        .unwrap();
    fs::write(sub.join("inside"), "after").unwrap();
    fs::write(sub.join("new"), "after").unwrap();
    fs::write(path.join("outside"), "after").unwrap();
    fs::create_dir(path.join("app2")).unwrap();
    fs::write(path.join("app2/new"), "after").unwrap();
    assert!(manager.rollback_to_checkpoint(&path, &before).is_err());
    manager.rollback_to_checkpoint(&sub, &before).unwrap();
    assert_eq!(fs::read(sub.join("inside")).unwrap(), b"before");
    assert!(!sub.join("new").exists());
    assert_eq!(fs::read(path.join("outside")).unwrap(), b"after");
    assert!(path.join("app2/new").is_file());
}

#[test]
fn four_turns_restore_raw_bytes_without_touching_head_index_or_ignored_files() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("repo");
    let repo = init(
        &path,
        &[
            (".gitignore", b"target/\nnode_modules/\n*.cache\n"),
            ("existing", b"initial\n"),
            ("deleted", b"restore me\n"),
            ("gone", b"gone before second\n"),
        ],
    );
    let head = repo.head().unwrap().target().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let thread = thread(&storage);
    let manager = ShadowCheckpointManager::new(&storage);
    for folder in ["target", "node_modules", "sub"] {
        fs::create_dir(path.join(folder)).unwrap();
    }
    for file in ["target/cache.bin", "node_modules/pkg", "sub/local.cache"] {
        fs::write(path.join(file), b"\0cached").unwrap();
    }
    fs::write(path.join("existing"), b"staged\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("existing")).unwrap();
    index.write().unwrap();
    let real_index = fs::read(repo.path().join("index")).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", true)
        .unwrap();
    let mut turns = Vec::new();
    for n in 1..=4 {
        let start = Instant::now();
        let checkpoint = manager
            .capture_turn_checkpoint(&path, &thread, &TurnId(format!("turn-{n}")), n - 1, 100)
            .unwrap();
        eprintln!("turn {n} capture {:?}", start.elapsed());
        assert_eq!(
            repo.refname_to_id(&format!("refs/hitch/checkpoints/thread/turn-{n}"))
                .unwrap()
                .to_string(),
            checkpoint.git_tree_oid
        );
        turns.push(checkpoint);
        fs::write(path.join("existing"), format!("version {n}\n")).unwrap();
        fs::write(path.join(format!("sub/new{n}")), [n as u8, 0, 255]).unwrap();
        match n {
            1 => fs::remove_file(path.join("gone")).unwrap(),
            2 => fs::remove_file(path.join("deleted")).unwrap(),
            3 => fs::remove_file(path.join("sub/new1")).unwrap(),
            4 => fs::write(path.join("gone"), "resurrected").unwrap(),
            _ => unreachable!(),
        }
        assert_eq!(fs::read(repo.path().join("index")).unwrap(), real_index);
        assert_eq!(repo.head().unwrap().target(), Some(head));
    }
    assert_eq!(storage.list_turn_checkpoints(&thread).unwrap().len(), 4);
    let before_second = &turns[1];
    assert!(
        manager
            .capture_turn_checkpoint(&path, &thread, &before_second.turn_id, 9, 101)
            .is_err()
    );
    let report = manager
        .rollback_to_checkpoint(&path, before_second)
        .unwrap();
    assert_eq!(report.removed_files, 4);
    assert_eq!(fs::read(path.join("existing")).unwrap(), b"version 1\n");
    assert_eq!(fs::read(path.join("deleted")).unwrap(), b"restore me\n");
    assert_eq!(fs::read(path.join("sub/new1")).unwrap(), [1, 0, 255]);
    assert_eq!(
        fs::read(path.join(".gitignore")).unwrap(),
        b"target/\nnode_modules/\n*.cache\n"
    );
    for file in ["gone", "sub/new2", "sub/new3", "sub/new4"] {
        assert!(!path.join(file).exists());
    }
    for file in ["target/cache.bin", "node_modules/pkg", "sub/local.cache"] {
        assert_eq!(fs::read(path.join(file)).unwrap(), b"\0cached");
    }
    assert_eq!(fs::read(repo.path().join("index")).unwrap(), real_index);
    assert_eq!(repo.head().unwrap().target(), Some(head));
    assert_eq!(
        manager
            .rollback_to_checkpoint(&path, before_second)
            .unwrap()
            .removed_files,
        0
    );
    let missing = ThreadId("missing".into());
    assert!(
        manager
            .capture_turn_checkpoint(&path, &missing, &TurnId("turn".into()), 1, 101)
            .is_err()
    );
    assert!(
        repo.find_reference("refs/hitch/checkpoints/missing/turn")
            .is_err()
    );
}

#[test]
fn checkpoint_restores_same_size_edits_hidden_by_index_flags() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("repo");
    let repo = init(&path, &[("a.txt", b"aaaa"), ("b.txt", b"bbbb")]);
    let head = repo.refname_to_id("HEAD").unwrap();
    let mut index = repo.index().unwrap();
    let mut a = index.get_path(Path::new("a.txt"), 0).unwrap();
    let mut b = index.get_path(Path::new("b.txt"), 0).unwrap();
    a.flags |= IndexEntryFlag::VALID.bits();
    b.flags |= IndexEntryFlag::EXTENDED.bits();
    b.flags_extended |= IndexEntryExtendedFlag::SKIP_WORKTREE.bits();
    index.add(&a).unwrap();
    index.add(&b).unwrap();
    index.write().unwrap();
    index.read(true).unwrap();
    let a = index.get_path(Path::new("a.txt"), 0).unwrap();
    let b = index.get_path(Path::new("b.txt"), 0).unwrap();
    assert_ne!(a.flags & IndexEntryFlag::VALID.bits(), 0);
    assert_ne!(
        b.flags_extended & IndexEntryExtendedFlag::SKIP_WORKTREE.bits(),
        0
    );
    let real_index = fs::read(repo.path().join("index")).unwrap();

    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let manager = ShadowCheckpointManager::new(&storage);
    fs::write(path.join("a.txt"), b"AAAA").unwrap();
    fs::write(path.join("b.txt"), b"BBBB").unwrap();
    let before = manager
        .capture_turn_checkpoint(&path, &thread(&storage), &TurnId("turn-1".into()), 0, 1)
        .unwrap();
    assert_eq!(fs::read(repo.path().join("index")).unwrap(), real_index);
    assert_eq!(repo.refname_to_id("HEAD").unwrap(), head);

    fs::write(path.join("a.txt"), b"xxxx").unwrap();
    fs::write(path.join("b.txt"), b"yyyy").unwrap();
    let changes = workspace_diff(&path, Some(&before.git_tree_oid)).unwrap();
    manager.rollback_to_checkpoint(&path, &before).unwrap();
    assert_eq!(
        ["a.txt", "b.txt"].map(|name| fs::read_to_string(path.join(name)).unwrap()),
        ["AAAA", "BBBB"]
    );
    assert_eq!(changes.len(), 2);
    assert!(
        workspace_diff(&path, Some(&before.git_tree_oid))
            .unwrap()
            .is_empty()
    );
    assert_eq!(workspace_diff(&path, None).unwrap().len(), 2);
    assert_eq!(fs::read(repo.path().join("index")).unwrap(), real_index);
    assert_eq!(repo.refname_to_id("HEAD").unwrap(), head);
}

#[test]
fn rollback_preserves_dirty_ignore_rules_caches_and_staged_index() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("repo");
    let repo = init(
        &path,
        &[(".gitignore", b"target/\n"), ("text", b"initial\n")],
    );
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let id = thread(&storage);
    let manager = ShadowCheckpointManager::new(&storage);
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", true)
        .unwrap();
    fs::write(path.join("text"), b"initial\r\n").unwrap();
    fs::create_dir(path.join("target")).unwrap();
    fs::write(path.join("target/cache.bin"), b"cache").unwrap();
    let before = manager
        .capture_turn_checkpoint(&path, &id, &TurnId("turn/../1".into()), 1, 1)
        .unwrap();
    fs::write(path.join("staged"), b"new").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("staged")).unwrap();
    index.write().unwrap();
    let real_index = fs::read(repo.path().join("index")).unwrap();
    fs::write(path.join("text"), b"changed").unwrap();
    fs::remove_file(path.join(".gitignore")).unwrap();
    manager.rollback_to_checkpoint(&path, &before).unwrap();
    assert_eq!(fs::read(path.join("text")).unwrap(), b"initial\r\n");
    assert_eq!(fs::read(path.join(".gitignore")).unwrap(), b"target/\n");
    assert_eq!(fs::read(path.join("target/cache.bin")).unwrap(), b"cache");
    assert!(!path.join("staged").exists());
    assert_eq!(fs::read(repo.path().join("index")).unwrap(), real_index);
}

#[test]
fn concurrent_acquisition_and_stale_writers_are_fenced_across_reopen() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let mount = MountId("m".into());
    let node = NodeId("node".into());
    let barrier = Barrier::new(2);
    let acquire = |run: &str| {
        let mut leases = LeaseStore::open(dir.path(), &storage).unwrap();
        barrier.wait();
        leases.acquire_exclusive_lease(&mount, &RunId(run.into()), &node, 10, 0)
    };
    let (a, b) = std::thread::scope(|scope| {
        let a = scope.spawn(|| acquire("a"));
        let b = acquire("b");
        (a.join().unwrap(), b)
    });
    let (lease, error) = match (a, b) {
        (Ok(l), Err(e)) | (Err(e), Ok(l)) => (l, e),
        other => panic!("expected one winner: {other:?}"),
    };
    assert_eq!(lease.lease_epoch, 1);
    let first = lease.holder_run_id;
    assert!(
        matches!(error, WorkspaceError::MountLocked{holder_run_id, holder_node_id, lease_epoch:1, expires_at_ms:10} if holder_run_id == first && holder_node_id == node)
    );
    let second = RunId("next".into());
    let mut store = LeaseStore::open(dir.path(), &storage).unwrap();
    assert!(store.renew_lease(&mount, &second, 1, 10, 5).is_err());
    assert_eq!(
        store
            .renew_lease(&mount, &first, 1, 10, 5)
            .unwrap()
            .expires_at_ms,
        15
    );
    store.verify_fencing_epoch(&mount, &first, 1, 14).unwrap();
    assert!(store.verify_fencing_epoch(&mount, &first, 1, 15).is_err());
    assert!(store.renew_lease(&mount, &first, 1, 10, 15).is_err());
    assert_eq!(
        store
            .acquire_exclusive_lease(&mount, &second, &node, 10, 15)
            .unwrap()
            .lease_epoch,
        2
    );
    assert!(store.release_lease(&mount, &first, 2).is_err());
    store.release_lease(&mount, &second, 2).unwrap();
    assert!(store.verify_fencing_epoch(&mount, &second, 2, 16).is_err());
    drop(store);
    let mut store = LeaseStore::open(dir.path(), &storage).unwrap();
    assert_eq!(
        store
            .acquire_exclusive_lease(&mount, &first, &node, 10, 16)
            .unwrap()
            .lease_epoch,
        3
    );
    assert!(matches!(
        store.verify_fencing_epoch(&mount, &first, 1, 16),
        Err(WorkspaceError::StaleLease)
    ));
    assert!(matches!(
        store.renew_lease(&mount, &first, 1, 20, 16),
        Err(WorkspaceError::StaleLease)
    ));
    assert!(matches!(
        store.release_lease(&mount, &first, 1),
        Err(WorkspaceError::StaleLease)
    ));
    store.verify_fencing_epoch(&mount, &first, 3, 16).unwrap();
}

#[tokio::test]
async fn includes_are_excluded_before_serial_setup_and_pruned_safely() {
    let dir = tempdir().unwrap();
    let source = dir.path().join("source");
    let repo = init(
        &source,
        &[
            (".worktreeinclude", b"# local\n.env.local\n"),
            (".gitignore", b"setup.log\n"),
        ],
    );
    fs::write(
        source.join(".gitignore"),
        "setup.log\n.env.local\nconfig/\n",
    )
    .unwrap();
    fs::write(source.join(".env.local"), "API_KEY=private-fixture\n").unwrap();
    fs::create_dir(source.join("config")).unwrap();
    fs::write(source.join("config/test.ini"), "value").unwrap();
    let manager = WorktreeManager {
        source: source.clone(),
        worktree_root: dir.path().join("trees"),
        setup_timeout: Duration::from_secs(5),
        redactor: SecretRedactor::default(),
    };
    let mut states = Vec::new();
    let commands = [
        "echo first>setup.log".into(),
        "echo second>>setup.log".into(),
    ];
    let path = manager
        .prepare_worktree("test tree", &["config/*.ini".into()], &commands, |state| {
            states.push(state)
        })
        .await
        .unwrap();
    assert_eq!(
        states,
        [
            WorktreeState::Preparing,
            WorktreeState::ApplyingIncludes,
            WorktreeState::RunningSetup,
            WorktreeState::Ready
        ]
    );
    assert_eq!(path, manager.worktree_root.join("test_tree"));
    assert_eq!(
        fs::read(path.join(".env.local")).unwrap(),
        b"API_KEY=private-fixture\n"
    );
    assert_eq!(fs::read(path.join("config/test.ini")).unwrap(), b"value");
    assert_eq!(
        fs::read_to_string(path.join("setup.log"))
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        ["first", "second"]
    );
    let linked = Repository::open(&path).unwrap();
    assert!(linked.is_path_ignored(".env.local").unwrap());
    assert_eq!(
        linked.status_file(Path::new(".env.local")).unwrap(),
        git2::Status::IGNORED
    );
    let status = spawn_and_capture(
        ManagedCommandSpec::new("git")
            .args(["status", "--porcelain", "--untracked-files=all"])
            .cwd(&path),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert!(status.status.success());
    assert_eq!(status.stdout, b"");
    drop(linked);
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let checkpoints = ShadowCheckpointManager::new(&storage);
    let before = checkpoints
        .capture_turn_checkpoint(&path, &thread(&storage), &TurnId("turn".into()), 0, 1)
        .unwrap();
    fs::write(path.join(".env.local"), "API_KEY=updated\n").unwrap();
    fs::write(path.join("untracked"), "added").unwrap();
    checkpoints.rollback_to_checkpoint(&path, &before).unwrap();
    assert_eq!(
        fs::read(path.join(".env.local")).unwrap(),
        b"API_KEY=updated\n"
    );
    assert!(!path.join("untracked").exists());
    fs::write(path.join("local"), "retain").unwrap();
    assert!(matches!(
        manager.remove_worktree("test tree"),
        Err(WorkspaceError::WorktreeBusy)
    ));
    fs::remove_file(path.join("local")).unwrap();
    manager.remove_worktree("test tree").unwrap();
    assert!(!path.exists());
    assert_eq!(repo.worktrees().unwrap().len(), 0);
    let fail = if cfg!(windows) {
        "echo private-fixture & exit /b 9"
    } else {
        "echo private-fixture ; exit 9"
    };
    let err = manager
        .prepare_worktree(
            "test tree",
            &[],
            &[fail.into(), "echo late>setup.log".into()],
            |s| states.push(s),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(err, WorkspaceError::SetupFailed{step:1, status, log} if status.code()==Some(9) && log.contains("[REDACTED]") && !log.contains("private-fixture"))
    );
    assert!(matches!(states.last(), Some(WorktreeState::Failed { .. })));
    assert!(!path.join("setup.log").exists());
    manager.remove_worktree("test tree").unwrap();
    let exclude = fs::read_to_string(repo.path().join("info/exclude")).unwrap();
    assert_eq!(exclude.lines().filter(|l| *l == "/.env.local").count(), 1);
    assert!(exclude.lines().any(|l| l == "/config/test.ini"));
    fs::write(source.join(".worktreeinclude"), "../escape\n").unwrap();
    assert!(matches!(
        manager.prepare_worktree("bad", &[], &[], |_| {}).await,
        Err(WorkspaceError::UnsafePath)
    ));
    manager.remove_worktree("bad").unwrap();
    assert!(matches!(
        manager.prepare_worktree("../bad", &[], &[], |_| {}).await,
        Err(WorkspaceError::UnsafePath)
    ));
}

#[tokio::test]
async fn include_cannot_follow_a_directory_link_out_of_the_source() {
    let dir = tempdir().unwrap();
    let source = dir.path().join("repo");
    let outside = dir.path().join("outside");
    init(
        &source,
        &[
            (".worktreeinclude", b"linked/local\n"),
            (".gitignore", b"linked\n"),
        ],
    );
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("local"), b"outside").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, source.join("linked")).unwrap();
    #[cfg(windows)]
    {
        let result = spawn_and_capture(
            ManagedCommandSpec::new("cmd.exe")
                .args(["/D", "/C", "mklink /J linked ..\\outside"])
                .cwd(&source),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(result.status.success());
    }
    let manager = WorktreeManager {
        source,
        worktree_root: dir.path().join("trees"),
        setup_timeout: Duration::from_secs(5),
        redactor: SecretRedactor::default(),
    };
    assert!(matches!(
        manager.prepare_worktree("bad", &[], &[], |_| {}).await,
        Err(WorkspaceError::UnsafePath)
    ));
    assert!(!manager.worktree_root.join("bad/linked/local").exists());
    manager.remove_worktree("bad").unwrap();
    assert_eq!(fs::read(outside.join("local")).unwrap(), b"outside");
}

#[test]
fn diff_reports_paths_binary_ranges_and_side_specific_review_context() {
    let dir = tempdir().unwrap();
    let path = dir.path();
    let repo = init(
        path,
        &[
            ("edit", b"alpha\nold\nomega\n"),
            ("drop", b"remove\n"),
            ("before", b"same rename contents\n"),
            ("binary", b"\0\xff"),
        ],
    );
    let base = repo.head().unwrap().peel_to_tree().unwrap().id();
    fs::write(path.join("edit"), b"alpha\nnew\nomega\n").unwrap();
    fs::remove_file(path.join("drop")).unwrap();
    fs::rename(path.join("before"), path.join("after")).unwrap();
    fs::write(path.join("binary"), b"\0\xfe").unwrap();
    fs::create_dir(path.join("sub")).unwrap();
    fs::write(path.join("sub/add"), "first\nlast").unwrap();
    let files = workspace_diff(path, None).unwrap();
    assert_eq!(
        files,
        workspace_diff(path, Some(&base.to_string())).unwrap()
    );
    assert_eq!(files.len(), 5);
    let find = |old, new| {
        files
            .iter()
            .find(|f| f.old_path.as_deref() == old && f.new_path.as_deref() == new)
            .unwrap()
    };
    let edit = &find(Some("edit"), Some("edit")).hunks[0];
    assert_eq!(
        (
            edit.old_start,
            edit.old_lines,
            edit.new_start,
            edit.new_lines
        ),
        (1, 3, 1, 3)
    );
    use DiffLineKind::*;
    assert_eq!(
        edit.lines
            .iter()
            .map(|l| (l.kind, l.old_line, l.new_line, l.content.as_str()))
            .collect::<Vec<_>>(),
        [
            (Context, Some(1), Some(1), "alpha"),
            (Deletion, Some(2), None, "old"),
            (Addition, None, Some(2), "new"),
            (Context, Some(3), Some(3), "omega")
        ]
    );
    let add = &find(None, Some("sub/add")).hunks[0];
    assert_eq!(
        (add.old_lines, add.new_start, add.new_lines, add.lines.len()),
        (0, 1, 2, 2)
    );
    assert_eq!(add.lines[1].new_line, Some(2));
    assert_eq!(find(Some("drop"), None).hunks[0].lines[0].old_line, Some(1));
    let binary = find(Some("binary"), Some("binary"));
    assert!(binary.binary && binary.hunks.is_empty());
    assert!(find(Some("before"), Some("after")).hunks.is_empty());
    let note = |path: &str, side, body: &str| DiffReviewAnnotation {
        path: path.into(),
        side,
        start_line: 2,
        end_line: 2,
        body_md: body.into(),
    };
    let batch = ReviewBatchSubmission {
        thread_id: ThreadId("thread".into()),
        turn_id: TurnId("turn".into()),
        git_tree_oid: base.to_string(),
        annotations: vec![
            note("edit", DiffSide::Old, "restore"),
            note("sub/add", DiffSide::New, "adjust"),
        ],
    };
    let prompt = format_review_batch_prompt(&batch, &files);
    assert!(prompt.contains("edit (old lines 2-2)\nrestore\n    2 | old"));
    assert!(prompt.contains("sub/add (new lines 2-2)\nadjust\n    2 | last"));
    assert!(!prompt.contains("2 | new"));
}

#[test]
fn subdir_workspace_diff_isolates_siblings_and_cross_boundary_renames() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let app = root.join("packages/app");
    let app2 = root.join("packages/app2");
    let secret = root.join("packages/secret");
    let glob_dir = root.join("packages/[app]");
    for folder in [&app, &app2, &secret, &glob_dir] {
        fs::create_dir_all(folder).unwrap();
    }
    init(
        root,
        &[
            ("packages/app/main.rs", b"fn main() {}\n"),
            ("packages/app/inside_old.txt", b"rename inside subdir\n"),
            ("packages/app/moved_out.txt", b"leaving app boundary\n"),
            ("packages/app2/other.rs", b"sibling prefix collision\n"),
            ("packages/secret/token.txt", b"SECRET_SHOULD_NEVER_LEAK\n"),
            (
                "packages/secret/moved_in.txt",
                b"cross boundary secret payload\n",
            ),
            ("packages/[app]/glob.txt", b"literal bracket before\n"),
        ],
    );

    // Modify inside packages/app + add untracked file + in-subdir rename.
    fs::write(app.join("main.rs"), b"fn main() { println!(\"ok\"); }\n").unwrap();
    fs::create_dir_all(app.join("nested")).unwrap();
    fs::write(app.join("nested/added.rs"), b"pub fn added() {}\n").unwrap();
    fs::rename(app.join("inside_old.txt"), app.join("inside_new.txt")).unwrap();

    // Modify sibling directories that must NEVER appear in packages/app diff.
    fs::write(app2.join("other.rs"), b"modified app2 sibling\n").unwrap();
    fs::write(app2.join("untracked.rs"), b"untracked app2\n").unwrap();
    fs::write(secret.join("token.txt"), b"SECRET_UPDATED_VALUE\n").unwrap();
    fs::write(secret.join("new_secret.txt"), b"BRAND_NEW_SECRET\n").unwrap();

    // Cross-boundary renames:
    // 1. OUT -> IN: packages/secret/moved_in.txt -> packages/app/imported.txt
    //    Must appear ONLY as an addition of packages/app/imported.txt (old_path = None), never leaking packages/secret!
    fs::rename(secret.join("moved_in.txt"), app.join("imported.txt")).unwrap();
    // 2. IN -> OUT: packages/app/moved_out.txt -> packages/secret/hidden.txt
    //    Must appear ONLY as a deletion of packages/app/moved_out.txt (new_path = None), never leaking packages/secret!
    fs::rename(app.join("moved_out.txt"), secret.join("hidden.txt")).unwrap();

    let files = workspace_diff(&app, None).unwrap();
    let serialized = format!("{files:?}");
    assert!(
        !serialized.contains("packages/secret"),
        "sibling secret path leaked into subdir diff: {serialized}"
    );
    assert!(
        !serialized.contains("packages/app2"),
        "prefix-colliding sibling app2 leaked into subdir diff: {serialized}"
    );
    assert!(
        !serialized.contains("SECRET_UPDATED_VALUE") && !serialized.contains("BRAND_NEW_SECRET"),
        "sibling file content leaked into subdir diff: {serialized}"
    );

    let find = |old: Option<&str>, new: Option<&str>| {
        files
            .iter()
            .find(|f| f.old_path.as_deref() == old && f.new_path.as_deref() == new)
    };
    assert!(
        find(Some("packages/app/main.rs"), Some("packages/app/main.rs")).is_some(),
        "{files:?}"
    );
    assert!(
        find(None, Some("packages/app/nested/added.rs")).is_some(),
        "{files:?}"
    );
    assert!(
        find(
            Some("packages/app/inside_old.txt"),
            Some("packages/app/inside_new.txt")
        )
        .is_some(),
        "in-subdir rename should be preserved: {files:?}"
    );
    assert!(
        find(None, Some("packages/app/imported.txt")).is_some(),
        "cross-boundary OUT->IN rename must become pure addition without old_path: {files:?}"
    );
    assert!(
        find(Some("packages/app/moved_out.txt"), None).is_some(),
        "cross-boundary IN->OUT rename must become pure deletion without new_path: {files:?}"
    );
    assert_eq!(
        files.len(),
        5,
        "unexpected extra entries in subdir diff: {files:?}"
    );

    // Literal pathspec with glob characters (`[app]`) must match literally via disable_pathspec_match(true).
    fs::write(glob_dir.join("glob.txt"), b"literal bracket after\n").unwrap();
    let glob_files = workspace_diff(&glob_dir, None).unwrap();
    assert_eq!(glob_files.len(), 1, "{glob_files:?}");
    assert_eq!(
        glob_files[0].new_path.as_deref(),
        Some("packages/[app]/glob.txt")
    );
}

#[tokio::test]
async fn worker_cleanup_refuses_switched_branch() {
    let tmp = tempdir().unwrap();
    let source = tmp.path().join("source");
    let repo = init(&source, &[("file", b"original")]);
    let initial = repo.head().unwrap().peel_to_commit().unwrap();
    repo.branch("another", &initial, false).unwrap();
    let manager = WorktreeManager {
        source,
        worktree_root: tmp.path().join("worktrees"),
        redactor: SecretRedactor::default(),
        setup_timeout: Duration::from_secs(1),
    };
    let path = manager
        .prepare_worktree("worker-run", &[], &[], |_| {})
        .await
        .unwrap();
    let linked = Repository::open(&path).unwrap();
    assert!(manager.remove_worktree("worker-run").is_err());
    linked.set_head("refs/heads/another").unwrap();
    assert!(
        manager
            .remove_delivered_patch("worker-run", &initial.id().to_string())
            .is_err()
    );
    assert_eq!(fs::read(path.join("file")).unwrap(), b"original");
    assert_eq!(repo.head().unwrap().target(), Some(initial.id()));
}

#[tokio::test]
async fn worker_patch_names_omissions_and_keeps_ignored_and_untracked_data() {
    let tmp = tempdir().unwrap();
    let source = tmp.path().join("source");
    let repo = init(
        &source,
        &[
            ("text", b"old\n"),
            ("large", b"old"),
            ("binary", b"old"),
            ("credentials", b"old"),
            (".gitignore", b"ignored\n"),
        ],
    );
    let initial = repo.head().unwrap().target().unwrap().to_string();
    let manager = WorktreeManager {
        source,
        worktree_root: tmp.path().join("worktrees"),
        redactor: SecretRedactor::default(),
        setup_timeout: Duration::from_secs(1),
    };
    let path = manager
        .prepare_worktree("worker-patch", &[], &[], |_| {})
        .await
        .unwrap();
    fs::write(path.join("text"), "new\n").unwrap();
    fs::write(path.join("binary"), b"bytes\0raw").unwrap();
    fs::write(path.join("large"), vec![b'x'; 1024 * 1024 + 1]).unwrap();
    fs::write(path.join("credentials"), "private").unwrap();
    fs::write(path.join("untracked"), "personal").unwrap();
    let (bytes, omitted) = manager.worker_patch("worker-patch", &initial).unwrap();
    let text = String::from_utf8(bytes).unwrap();
    assert!(text.contains("--- a/text\n+++ b/text\n") && text.contains("-old\n+new\n"));
    assert!(!text.contains("private") && !text.contains("personal"));
    assert_eq!(
        omitted
            .iter()
            .map(|o| (o.path.as_str(), o.reason.as_str()))
            .collect::<Vec<_>>(),
        [
            ("binary", "binary"),
            ("[REDACTED]", "sensitive"),
            ("large", "too_large"),
            ("untracked", "untracked")
        ]
    );
    assert!(
        manager
            .remove_delivered_patch("worker-patch", &initial)
            .is_err()
    );
    assert_eq!(
        fs::read_to_string(path.join("untracked")).unwrap(),
        "personal"
    );
    for i in 0..129 {
        fs::write(path.join(format!("extra-{i}")), "kept").unwrap();
    }
    assert!(manager.worker_patch("worker-patch", &initial).is_err());
    assert!(path.join("extra-128").exists());
    let path = manager
        .prepare_worktree("worker-ignored", &[], &[], |_| {})
        .await
        .unwrap();
    fs::write(path.join("ignored"), "personal").unwrap();
    assert!(
        manager
            .remove_delivered_patch("worker-ignored", &initial)
            .is_err()
    );
    assert_eq!(
        fs::read_to_string(path.join("ignored")).unwrap(),
        "personal"
    );
    assert_eq!(repo.head().unwrap().target().unwrap().to_string(), initial);
}

#[tokio::test]
async fn worker_commit_rejects_staged_and_unstaged_credentials() {
    let tmp = tempdir().unwrap();
    let source = tmp.path().join("source");
    let repo = init(&source, &[("config.toml", b"original")]);
    let initial = repo.head().unwrap().target().unwrap();
    let manager = WorktreeManager {
        source,
        worktree_root: tmp.path().join("worktrees"),
        redactor: SecretRedactor::default(),
        setup_timeout: Duration::from_secs(1),
    };
    manager.redactor.register_secret("fixture-sample-value");
    let path = manager
        .prepare_worktree("worker-commit", &[], &[], |_| {})
        .await
        .unwrap();
    let linked = Repository::open(&path).unwrap();
    let file = std::path::Path::new("config.toml");
    fs::write(path.join(file), "key = 'fixture-sample-value'").unwrap();
    for staged in [false, true] {
        let mut index = linked.index().unwrap();
        if staged {
            index.add_path(file).unwrap();
            index.write().unwrap();
        }
        let before = index.write_tree().unwrap();
        assert!(
            manager
                .commit_worker("worker-commit", &initial.to_string())
                .is_err()
        );
        assert_eq!(linked.head().unwrap().target(), Some(initial));
        assert_eq!(linked.index().unwrap().write_tree().unwrap(), before);
        assert_eq!(
            fs::read_to_string(path.join(file)).unwrap(),
            "key = 'fixture-sample-value'"
        );
    }
}

#[test]
fn worker_gate_path_distinguishes_siblings_and_symlinks() {
    use hitchd_workspace::worktree::worker_path_label;
    let tmp = tempdir().unwrap();
    let root = tmp.path().join("project");
    fs::create_dir(&root).unwrap();
    assert_eq!(worker_path_label(&root, &root.join("file")), "file");
    for other in [
        tmp.path().join("project.backup/file"),
        root.join("../outside"),
    ] {
        assert_eq!(
            worker_path_label(&root, &other),
            "[outside or unverified path]"
        );
    }
    #[cfg(unix)]
    {
        let alias = tmp.path().join("alias");
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        assert_eq!(
            worker_path_label(&alias, &root.canonicalize().unwrap().join("new")),
            "new"
        );
        assert_eq!(worker_path_label(&alias, &alias.join("new")), "new");
        std::os::unix::fs::symlink(tmp.path(), root.join("link")).unwrap();
        assert_eq!(
            worker_path_label(&root, &root.join("link/outside")),
            "[outside or unverified path]"
        );
    }
}

#[tokio::test]
async fn worker_commit_refuses_index_deletion_with_working_copy() {
    let tmp = tempdir().unwrap();
    let source = tmp.path().join("source");
    let repo = init(&source, &[("config.toml", b"original")]);
    let initial = repo.head().unwrap().target().unwrap();
    let manager = WorktreeManager {
        source,
        worktree_root: tmp.path().join("trees"),
        redactor: SecretRedactor::default(),
        setup_timeout: Duration::from_secs(1),
    };
    let path = manager
        .prepare_worktree("worker-index", &[], &[], |_| {})
        .await
        .unwrap();
    let linked = Repository::open(&path).unwrap();
    let file = Path::new("config.toml");
    let mut index = linked.index().unwrap();
    index.remove_path(file).unwrap();
    index.write().unwrap();
    assert_eq!(
        linked.status_file(file).unwrap(),
        git2::Status::INDEX_DELETED | git2::Status::WT_NEW
    );
    assert!(matches!(
        manager.commit_worker("worker-index", &initial.to_string()),
        Err(WorkspaceError::WorktreeBusy)
    ));
    assert_eq!(linked.head().unwrap().target(), Some(initial));
    assert!(linked.index().unwrap().get_path(file, 0).is_none());
    assert_eq!(fs::read(path.join(file)).unwrap(), b"original");

    fs::write(path.join(".gitignore"), "config.toml\n").unwrap();
    assert!(linked.status_should_ignore(file).unwrap());
    assert!(matches!(
        manager.commit_worker("worker-index", &initial.to_string()),
        Err(WorkspaceError::WorktreeBusy)
    ));
    assert_eq!(linked.head().unwrap().target(), Some(initial));
    assert_eq!(fs::read(path.join(file)).unwrap(), b"original");

    fs::remove_file(path.join(file)).unwrap();
    let commit = manager
        .commit_worker("worker-index", &initial.to_string())
        .unwrap();
    assert_ne!(commit, initial.to_string());
    assert_eq!(repo.head().unwrap().target(), Some(initial));
}

#[tokio::test]
async fn worker_commit_scans_worker_created_commits_against_baseline() {
    let tmp = tempdir().unwrap();
    let source = tmp.path().join("source");
    let repo = init(&source, &[("config.toml", b"old"), ("other", b"old")]);
    let initial = repo.head().unwrap().target().unwrap();
    let manager = WorktreeManager {
        source,
        worktree_root: tmp.path().join("trees"),
        redactor: SecretRedactor::default(),
        setup_timeout: Duration::from_secs(1),
    };
    manager.redactor.register_secret("fixture-sample-value");
    for (name, file, data, extra) in [
        ("worker-env", ".env", "hidden", false),
        (
            "worker-secret",
            "config.toml",
            "key = 'fixture-sample-value'",
            true,
        ),
    ] {
        let path = manager
            .prepare_worktree(name, &[], &[], |_| {})
            .await
            .unwrap();
        let linked = Repository::open(&path).unwrap();
        fs::write(path.join(file), data).unwrap();
        let mut index = linked.index().unwrap();
        index.add_path(Path::new(file)).unwrap();
        index.write().unwrap();
        let tree = linked.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = Signature::now("Fixture", "test@example.invalid").unwrap();
        let tip = linked
            .commit(
                Some("HEAD"),
                &sig,
                &sig,
                "worker",
                &tree,
                &[&linked.find_commit(initial).unwrap()],
            )
            .unwrap();
        if extra {
            fs::write(path.join("other"), "local").unwrap();
        }
        assert!(matches!(
            manager.commit_worker(name, &initial.to_string()),
            Err(WorkspaceError::UnsafePath)
        ));
        assert_eq!(linked.head().unwrap().target(), Some(tip));
        assert_eq!(linked.index().unwrap().write_tree().unwrap(), tree.id());
        assert_eq!(fs::read_to_string(path.join(file)).unwrap(), data);
        assert_eq!(repo.head().unwrap().target(), Some(initial));
    }
}
