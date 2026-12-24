use std::{collections::BTreeMap, fs, time::SystemTime};

use hitchd_mesh::{
    artifacts::ArtifactStore,
    hlc::{HlcClock, HlcTimestamp},
    oplog::{MeshOplogStore, VersionVector},
    workspace_sync::{
        SyncError, SyncOptions, SyncPlan, apply_sync_patch, build_workspace_manifest,
        compute_sync_diff,
    },
};
use hitchd_protocol::{IssueId, NodeId, RpcCall, ThreadId};
use hitchd_storage::{SecretRedactor, Storage};
use rusqlite::Connection;
use serde_json::json;
use tempfile::tempdir;

#[test]
fn clock_orders_rollback_ties_and_rejects_drift_without_advancing() {
    let mut clock = HlcClock::new(NodeId("a".into()), 10);
    let a = clock.tick(100).unwrap();
    assert_eq!(a.canonical_key(), "0000000000000064:00000000:a");
    let mut b = HlcTimestamp {
        actor_node_id: NodeId("b".into()),
        ..a.clone()
    };
    assert!(a < b && a.canonical_key() < b.canonical_key());
    assert_eq!(clock.tick(99).unwrap().logical, 1);
    b.logical = 4;
    assert_eq!(clock.receive(&b, 100).unwrap().logical, 5);
    b.physical_ms = 111;
    assert!(clock.receive(&b, 100).is_err());
    assert_eq!(clock.tick(100).unwrap().logical, 6);
    b.physical_ms = 110;
    assert_eq!(clock.receive(&b, 100).unwrap().physical_ms, 110);
    assert_eq!(clock.tick(120).unwrap().logical, 0);
    b.physical_ms = 120;
    b.logical = u32::MAX;
    let next = clock.receive(&b, 120).unwrap();
    assert_eq!((next.physical_ms, next.logical), (121, 0));
}

#[test]
fn offline_writers_converge_and_resume_by_actor_after_restart() {
    let a = tempdir().unwrap();
    let b = tempdir().unwrap();
    let secrets = SecretRedactor::default();
    secrets.register_secret("fixture-value");
    let sa = Storage::open(a.path(), secrets.clone()).unwrap();
    let sb = Storage::open(b.path(), SecretRedactor::default()).unwrap();
    let mut left =
        MeshOplogStore::open(a.path(), &sa, NodeId("a".into()), secrets.clone()).unwrap();
    let mut right =
        MeshOplogStore::open(b.path(), &sb, NodeId("b".into()), SecretRedactor::default()).unwrap();
    let db = Connection::open(a.path().join("state.sqlite")).unwrap();
    db.execute("INSERT INTO mesh_peers(peer_node_id,alias,peer_source,public_key_hex,endpoints_json,updated_at_ms)
                VALUES('b','peer','access_link','abcd','[]',1)", []).unwrap();

    let first = left.record_local_op("project", "p", "upsert",
        json!({"name":"left","notes":["fixture-value","sk-testonly0123456"],"api_key":"opaque"})).unwrap();
    let stored: String = db
        .query_row("SELECT payload_json FROM mesh_oplog", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&stored).unwrap(),
        json!({"name":"left","notes":["[REDACTED]","[REDACTED]"],"api_key":"[REDACTED]"})
    );
    assert_eq!(
        uuid::Uuid::parse_str(&first.op_id)
            .unwrap()
            .get_version_num(),
        7
    );
    left.record_local_op("project", "only-a", "upsert", json!({"name":"other"}))
        .unwrap();
    let other = right
        .record_local_op("project", "p", "upsert", json!({"name":"right"}))
        .unwrap();
    let winner = if first.hlc > other.hlc {
        &first
    } else {
        &other
    };
    let page = left
        .export_ops_since(&right.version_vector().unwrap(), 1)
        .unwrap();
    assert_eq!(page, [first.clone()]);
    let to_left = right
        .export_ops_since(&left.version_vector().unwrap(), 10)
        .unwrap();
    let l = left.apply_remote_ops(&to_left).unwrap();
    let r = right.apply_remote_ops(&page).unwrap();
    assert_eq!((l.applied + r.applied, l.stale + r.stale), (1, 1));
    assert_eq!(left.apply_remote_ops(&to_left).unwrap().duplicates, 1);
    let rest = left
        .export_ops_since(&right.version_vector().unwrap(), 10)
        .unwrap();
    assert_eq!(rest.len(), 1);
    assert_eq!(rest[0].entity_id, "only-a");
    right.apply_remote_ops(&rest).unwrap();
    assert_eq!(
        left.version_vector().unwrap(),
        right.version_vector().unwrap()
    );
    assert!(
        right
            .export_ops_since(&left.version_vector().unwrap(), 1)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        left.export_ops_since(&VersionVector::new(), 10).unwrap(),
        right.export_ops_since(&VersionVector::new(), 10).unwrap()
    );
    for root in [a.path(), b.path()] {
        let db = Connection::open(root.join("state.sqlite")).unwrap();
        let row: (String, String) = db
            .query_row(
                "SELECT name,last_hlc_key FROM projects WHERE project_id='p'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            (
                winner.payload_json["name"].as_str().unwrap().into(),
                winner.hlc.canonical_key()
            )
        );
    }
    let mark: (u64, u32) = db
        .query_row(
            "SELECT last_physical_ms,last_logical FROM mesh_peers WHERE peer_node_id='b'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(mark, (other.hlc.physical_ms, other.hlc.logical));
    drop(left);
    let mut left = MeshOplogStore::open(a.path(), &sa, NodeId("a".into()), secrets).unwrap();
    let delete = left
        .record_local_op("project", "p", "delete", json!(null))
        .unwrap();
    assert!(delete.hlc > winner.hlc);
    let mut invalid = delete.clone();
    invalid.op_id = uuid::Uuid::now_v7().to_string();
    invalid.hlc.physical_ms = u64::MAX;
    assert!(right.apply_remote_ops(&[delete.clone(), invalid]).is_err());
    assert_eq!(
        left.export_ops_since(&right.version_vector().unwrap(), 5)
            .unwrap(),
        [delete.clone()]
    );
    right.apply_remote_ops(&[delete]).unwrap();
    let db = Connection::open(b.path().join("state.sqlite")).unwrap();
    assert!(
        db.query_row(
            "SELECT deleted FROM projects WHERE project_id='p'",
            [],
            |r| r.get::<_, bool>(0)
        )
        .unwrap()
    );
}

#[test]
fn replays_related_entities_in_causal_order_and_redacts_remote_values() {
    let a = tempdir().unwrap();
    let b = tempdir().unwrap();
    let sa = Storage::open(a.path(), SecretRedactor::default()).unwrap();
    let secrets = SecretRedactor::default();
    secrets.register_secret("remote-only-secret");
    let sb = Storage::open(b.path(), secrets.clone()).unwrap();
    let mut src =
        MeshOplogStore::open(a.path(), &sa, NodeId("a".into()), SecretRedactor::default()).unwrap();
    let mut dst = MeshOplogStore::open(b.path(), &sb, NodeId("b".into()), secrets).unwrap();
    for (kind, id, payload) in [
        ("project", "p", json!({"name":"app"})),
        (
            "mount",
            "m",
            json!({"project_id":"p", "node_id":"a","role":"primary-dev","local_path":"work","strategy_kind":"git_worktree"}),
        ),
        (
            "issue",
            "i",
            json!({"project_id":"p","title":"test","description_md":"check","column_state":"todo","target_mount_id":"m","blocked_by":["x"]}),
        ),
        (
            "comment",
            "c",
            json!({"issue_id":"i","author_kind":"bot","author_id":"b","body_md":"remote-only-secret","created_at_ms":1}),
        ),
        (
            "bot",
            "b",
            json!({"name":"agent","host_node_id":"a","visible_nodes":["a"],"default_profile":"dev"}),
        ),
        (
            "takeover",
            "t",
            json!({"project_id":"p","bot_id":"b","role":"owner","autonomy_mode":"manual","allowed_profiles":["dev"],"active":true}),
        ),
    ] {
        src.record_local_op(kind, id, "upsert", payload).unwrap();
    }
    let mut ops = src.export_ops_since(&VersionVector::new(), 10).unwrap();
    ops.reverse();
    assert_eq!(dst.apply_remote_ops(&ops).unwrap().applied, 6);
    let db = Connection::open(b.path().join("state.sqlite")).unwrap();
    let row: (String, String, i64) = db
        .query_row(
            "SELECT c.body_md,i.blocked_by_json,t.active FROM board_comments c
         JOIN board_issues i USING(issue_id) JOIN project_mounts m ON i.target_mount_id=m.mount_id
         JOIN project_takeovers t ON m.project_id=t.project_id JOIN bots b ON b.bot_id=t.bot_id",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(row, ("[REDACTED]".into(), r#"["x"]"#.into(), 1));
    let persisted: String = db
        .query_row(
            "SELECT payload_json FROM mesh_oplog WHERE entity_kind='comment'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!persisted.contains("remote-only-secret"));
}

#[test]
fn case_only_rename_preserves_bytes_and_disk_spelling() {
    for contents in ["original", "updated"] {
        let src = tempdir().unwrap();
        let dst = tempdir().unwrap();
        fs::write(src.path().join("foo.rs"), contents).unwrap();
        fs::write(dst.path().join("Foo.rs"), "original").unwrap();
        let options = SyncOptions::default();
        let source = build_workspace_manifest(src.path(), &options).unwrap();
        let target = build_workspace_manifest(dst.path(), &options).unwrap();
        let plan = compute_sync_diff(&source, &target);
        let blobs = BTreeMap::from([("foo.rs".into(), contents.as_bytes().to_vec())]);
        for _ in 0..2 {
            apply_sync_patch(dst.path(), &plan, &blobs, &options).unwrap();
            let names: Vec<_> = fs::read_dir(dst.path())
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect();
            assert_eq!(names, ["foo.rs"]);
            assert_eq!(
                fs::read_to_string(dst.path().join("foo.rs")).unwrap(),
                contents
            );
        }
    }
}

#[test]
fn unicode_fold_expansion_keeps_distinct_disk_deletion() {
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    fs::write(src.path().join("STRASSE"), "new").unwrap();
    fs::write(dst.path().join("Straße"), "old").unwrap();
    let options = SyncOptions::default();
    let source = build_workspace_manifest(src.path(), &options).unwrap();
    let target = build_workspace_manifest(dst.path(), &options).unwrap();
    let plan = compute_sync_diff(&source, &target);
    let blobs = BTreeMap::from([("STRASSE".into(), b"new".to_vec())]);
    apply_sync_patch(dst.path(), &plan, &blobs, &options).unwrap();
    assert_eq!(fs::read_dir(dst.path()).unwrap().count(), 1);
    assert_eq!(fs::read(dst.path().join("STRASSE")).unwrap(), b"new");
}

#[test]
#[cfg(windows)]
fn ntfs_folded_siblings_rename_only_the_matching_file() {
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    fs::write(src.path().join("straße"), "new").unwrap();
    fs::write(dst.path().join("Straße"), "old").unwrap();
    fs::write(dst.path().join("STRASSE"), "other").unwrap();
    let options = SyncOptions::default();
    let source = build_workspace_manifest(src.path(), &options).unwrap();
    let target = build_workspace_manifest(dst.path(), &options).unwrap();
    assert_eq!(target.files.len(), 2);
    let plan = compute_sync_diff(&source, &target);
    let blobs = BTreeMap::from([("straße".into(), b"new".to_vec())]);
    let report = apply_sync_patch(dst.path(), &plan, &blobs, &options).unwrap();
    assert_eq!(report.deleted, 1);
    assert_eq!(
        build_workspace_manifest(dst.path(), &options)
            .unwrap()
            .files,
        source.files
    );
    assert_eq!(fs::read(dst.path().join("straße")).unwrap(), b"new");
    assert!(!dst.path().join("STRASSE").try_exists().unwrap());
}

#[test]
#[cfg(windows)]
fn ntfs_folded_siblings_rename_the_matching_directory_and_remove_empty_peer() {
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    fs::create_dir(src.path().join("straße")).unwrap();
    fs::write(src.path().join("straße/doc"), "same").unwrap();
    fs::create_dir(dst.path().join("Straße")).unwrap();
    fs::write(dst.path().join("Straße/doc"), "same").unwrap();
    fs::create_dir(dst.path().join("STRASSE")).unwrap();
    let options = SyncOptions::default();
    let source = build_workspace_manifest(src.path(), &options).unwrap();
    let target = build_workspace_manifest(dst.path(), &options).unwrap();
    let plan = compute_sync_diff(&source, &target);
    let blobs = BTreeMap::from([("straße/doc".into(), b"same".to_vec())]);
    let report = apply_sync_patch(dst.path(), &plan, &blobs, &options).unwrap();
    assert_eq!(report.written, 0);
    assert_eq!(
        build_workspace_manifest(dst.path(), &options)
            .unwrap()
            .files,
        source.files
    );
    assert_eq!(fs::read(dst.path().join("straße/doc")).unwrap(), b"same");
    assert!(!dst.path().join("STRASSE").try_exists().unwrap());
}

#[test]
#[cfg(windows)]
fn ntfs_sparse_patch_rejects_retained_file_against_renamed_parent() {
    assert_retained_file_conflict("Straße", "new");
}

#[test]
#[cfg(windows)]
fn ntfs_sparse_patch_rejects_retained_file_against_unchanged_parent() {
    assert_retained_file_conflict("straße", "old");
}

#[test]
#[cfg(windows)]
fn ntfs_sparse_patch_rejects_conflict_between_two_unchanged_entries() {
    assert_retained_file_conflict("straße", "new");
}

#[cfg(windows)]
fn assert_retained_file_conflict(target_dir: &str, target_doc: &str) {
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    for (root, dir, doc) in [
        (src.path(), "straße", "new"),
        (dst.path(), target_dir, target_doc),
    ] {
        fs::write(root.join("STRASSE"), "same").unwrap();
        fs::create_dir(root.join(dir)).unwrap();
        fs::write(root.join(dir).join("doc"), doc).unwrap();
    }
    fs::write(src.path().join("good.txt"), "new").unwrap();
    fs::write(dst.path().join("good.txt"), "old").unwrap();
    let options = SyncOptions::default();
    let source = build_workspace_manifest(src.path(), &options).unwrap();
    let target = build_workspace_manifest(dst.path(), &options).unwrap();
    let plan = compute_sync_diff(&source, &target);
    let mut blobs = BTreeMap::from([("good.txt".into(), b"new".to_vec())]);
    if target_dir == "Straße" || target_doc == "old" {
        blobs.insert("straße/doc".into(), b"new".to_vec());
    }
    assert_eq!(plan.files_to_write.len(), blobs.len());
    assert!(!plan.files_to_delete.iter().any(|path| path == "STRASSE"));
    let result = apply_sync_patch(dst.path(), &plan, &blobs, &options);
    let good = fs::read_to_string(dst.path().join("good.txt")).unwrap();
    assert!(
        matches!(result, Err(SyncError::CaseConflict)),
        "{result:?}, good.txt={good}"
    );
    assert_eq!(good, "old");
    assert_eq!(
        build_workspace_manifest(dst.path(), &options)
            .unwrap()
            .files,
        target.files
    );
}

#[test]
fn folded_source_collision_including_unchanged_file_is_rejected_before_writes() {
    let dst = tempdir().unwrap();
    fs::write(dst.path().join("A.txt"), "old").unwrap();
    let insensitive = dst.path().join("a.txt").exists();
    #[cfg(windows)]
    assert!(insensitive);
    let options = SyncOptions::default();
    let target = build_workspace_manifest(dst.path(), &options).unwrap();
    let mut source = build_workspace_manifest(dst.path(), &options).unwrap();
    let mut blobs = BTreeMap::new();
    for name in ["0.txt", "a.txt"] {
        let mut entry = source.files["A.txt"].clone();
        entry.rel_path = name.into();
        source.files.insert(name.into(), entry);
        blobs.insert(name.into(), b"old".to_vec());
    }
    let plan = compute_sync_diff(&source, &target);
    let result = apply_sync_patch(dst.path(), &plan, &blobs, &options);
    if insensitive {
        assert!(matches!(result, Err(SyncError::CaseConflict)));
        let empty = tempdir().unwrap();
        let plan = compute_sync_diff(&source, &Default::default());
        blobs.insert("A.txt".into(), b"old".to_vec());
        assert!(matches!(
            apply_sync_patch(empty.path(), &plan, &blobs, &options),
            Err(SyncError::CaseConflict)
        ));
        assert_eq!(fs::read_dir(empty.path()).unwrap().count(), 0);
    } else {
        result.unwrap();
    }
    assert_eq!(dst.path().join("0.txt").exists(), !insensitive);
    assert_eq!(fs::read_to_string(dst.path().join("A.txt")).unwrap(), "old");
}

#[test]
fn folded_parent_conflict_is_atomic() {
    assert_atomic_conflict(["Foo", "foo/child"]);
}

#[test]
fn unicode_file_conflict_is_atomic() {
    assert_atomic_conflict(["ΟΣ", "οσ"]);
}

#[test]
fn unicode_parent_conflict_is_atomic() {
    assert_atomic_conflict(["ΟΣ/child", "οσ"]);
}

fn assert_atomic_conflict(names: [&str; 2]) {
    let dst = tempdir().unwrap();
    let src = tempdir().unwrap();
    fs::write(dst.path().join("good.txt"), "old").unwrap();
    fs::write(src.path().join("good.txt"), "new").unwrap();
    let options = SyncOptions::default();
    let target = build_workspace_manifest(dst.path(), &options).unwrap();
    let mut source = build_workspace_manifest(src.path(), &options).unwrap();
    let mut blobs = BTreeMap::from([("good.txt".into(), b"new".to_vec())]);
    for name in names {
        let mut entry = source.files["good.txt"].clone();
        entry.rel_path = name.into();
        source.files.insert(name.into(), entry);
        blobs.insert(name.into(), b"new".to_vec());
    }
    let mut plan = compute_sync_diff(&source, &target);
    plan.files_to_write
        .sort_by_key(|entry| entry.rel_path != "good.txt");
    let result = apply_sync_patch(dst.path(), &plan, &blobs, &options);
    #[cfg(windows)]
    assert!(dst.path().join("GOOD.TXT").exists());
    if dst.path().join("GOOD.TXT").exists() {
        assert_eq!(fs::read(dst.path().join("good.txt")).unwrap(), b"old");
        assert_eq!(fs::read_dir(dst.path()).unwrap().count(), 1);
        assert!(matches!(result, Err(SyncError::CaseConflict)));
    } else {
        result.unwrap();
    }
}

#[test]
fn case_only_directory_rename_changes_disk_spelling() {
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    for (dir, name) in [(&src, "src/sub"), (&dst, "Src/Sub")] {
        let path = dir.path().join(name);
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("file"), "original").unwrap();
    }
    for (dir, folder, file) in [(&src, "οσ", "οσ"), (&dst, "ΟΣ", "ΟΣ")] {
        let path = dir.path().join(folder);
        fs::create_dir(&path).unwrap();
        fs::write(path.join(file), "same").unwrap();
    }
    let options = SyncOptions::default();
    let source = build_workspace_manifest(src.path(), &options).unwrap();
    let target = build_workspace_manifest(dst.path(), &options).unwrap();
    let plan = compute_sync_diff(&source, &target);
    let blobs = BTreeMap::from([
        ("src/sub/file".into(), b"original".to_vec()),
        ("οσ/οσ".into(), b"same".to_vec()),
    ]);
    apply_sync_patch(dst.path(), &plan, &blobs, &options).unwrap();
    let disk = build_workspace_manifest(dst.path(), &options).unwrap();
    assert!(disk.files.contains_key("οσ/οσ"));
    assert_eq!(fs::read(dst.path().join("οσ/οσ")).unwrap(), b"same");
    assert!(disk.files.contains_key("src/sub/file"));
    assert_eq!(
        fs::read(dst.path().join("src/sub/file")).unwrap(),
        b"original"
    );
}

#[test]
fn sparse_patch_preserves_48_mtimes_and_all_caches() {
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    let options = SyncOptions {
        protected_paths: vec!["local/state".into()],
    };
    let mut times = BTreeMap::new();
    for i in 0..50 {
        let name = format!("f{i}.rs");
        fs::write(src.path().join(&name), "same").unwrap();
        let path = dst.path().join(&name);
        fs::write(&path, "same").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000))
            .unwrap();
        times.insert(name, path.metadata().unwrap().modified().unwrap());
    }
    let caches = [
        "target/debug/incremental.bin",
        "node_modules/pkg/index.js",
        "build/cache",
        ".git/config",
        "nested/dist/archive",
        ".next/state",
        ".cargo/config",
        "__pycache__/a",
        "local/state/f",
        "output/test.log",
    ];
    for name in caches {
        let path = dst.path().join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "cache").unwrap();
    }
    fs::write(src.path().join(".gitignore"), "*.log\n").unwrap();
    fs::write(dst.path().join(".gitignore"), "*.log\n").unwrap();
    fs::write(dst.path().join("removed"), "old").unwrap();
    fs::create_dir(src.path().join("src")).unwrap();
    let blobs = ["f0.rs", "f1.rs", "src/new.rs"]
        .into_iter()
        .map(|name| {
            fs::write(src.path().join(name), "edit").unwrap();
            (name.to_owned(), b"edit".to_vec())
        })
        .collect::<BTreeMap<_, _>>();
    let source = build_workspace_manifest(src.path(), &options).unwrap();
    let target = build_workspace_manifest(dst.path(), &options).unwrap();
    assert_eq!(target.files.len(), 52);
    let plan = compute_sync_diff(&source, &target);
    assert_eq!(plan.files_to_write.len(), 3);
    assert_eq!(plan.files_to_delete, ["removed"]);
    let mut corrupt = blobs.clone();
    corrupt.get_mut("src/new.rs").unwrap()[0] ^= 1;
    assert!(apply_sync_patch(dst.path(), &plan, &corrupt, &options).is_err());
    assert_eq!(fs::read(dst.path().join("f0.rs")).unwrap(), b"same");
    let report = apply_sync_patch(dst.path(), &plan, &blobs, &options).unwrap();
    assert_eq!((report.written, report.deleted), (3, 1));
    assert_eq!(
        apply_sync_patch(dst.path(), &plan, &blobs, &options)
            .unwrap()
            .written,
        0
    );
    assert!(!dst.path().join("removed").exists());
    for name in blobs.keys() {
        assert_eq!(fs::read(dst.path().join(name)).unwrap(), b"edit");
    }
    for i in 2..50 {
        let name = format!("f{i}.rs");
        assert_eq!(
            dst.path()
                .join(&name)
                .metadata()
                .unwrap()
                .modified()
                .unwrap(),
            times[&name]
        );
    }
    for name in caches {
        let malicious = SyncPlan {
            files_to_delete: vec![name.into()],
            ..Default::default()
        };
        assert!(apply_sync_patch(dst.path(), &malicious, &blobs, &options).is_err());
        assert_eq!(fs::read(dst.path().join(name)).unwrap(), b"cache");
    }
}

#[test]
fn asymmetric_ignores_protect_both_sides_and_nested_negation_works() {
    let src = tempdir().unwrap();
    let dst = tempdir().unwrap();
    for root in [src.path(), dst.path()] {
        fs::create_dir(root.join("sub")).unwrap();
    }
    fs::write(src.path().join(".gitignore"), "*.local\n").unwrap();
    fs::write(src.path().join("sub/.gitignore"), "!keep.local\n").unwrap();
    fs::write(src.path().join("sub/keep.local"), "keep").unwrap();
    fs::write(src.path().join("sub/ignored.local"), "ignored").unwrap();
    fs::write(src.path().join("sub/state.txt"), "other").unwrap();
    fs::write(dst.path().join("sub/.gitignore"), "/state.txt\n").unwrap();
    fs::write(dst.path().join("sub/state.txt"), "local").unwrap();
    fs::write(dst.path().join("sub/only.local"), "local").unwrap();
    let options = SyncOptions::default();
    let source = build_workspace_manifest(src.path(), &options).unwrap();
    let target = build_workspace_manifest(dst.path(), &options).unwrap();
    let plan = compute_sync_diff(&source, &target);
    let writes: Vec<_> = plan
        .files_to_write
        .iter()
        .map(|entry| entry.rel_path.as_str())
        .collect();
    assert_eq!(writes, [".gitignore", "sub/.gitignore", "sub/keep.local"]);
    assert!(plan.files_to_delete.is_empty());
}

#[test]
fn rejects_traversal_and_directory_links() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("work");
    fs::create_dir(&root).unwrap();
    fs::write(dir.path().join("escape.txt"), "safe").unwrap();
    let options = SyncOptions::default();
    fs::write(root.join("file"), "edit").unwrap();
    let manifest = build_workspace_manifest(&root, &options).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.path(), root.join("out")).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(dir.path(), root.join("out")).unwrap();
    assert!(build_workspace_manifest(&root, &options).is_err());
    for path in [
        "../escape.txt",
        "out/escape.txt",
        "/escape.txt",
        "C:/escape.txt",
        r"..\escape.txt",
        "TARGET./cache",
        "nested/TARGET/cache",
        ".git/config",
        "build/file",
        "node_modules/pkg/index.js",
    ] {
        let plan = SyncPlan {
            files_to_delete: vec![path.into()],
            ..Default::default()
        };
        assert!(apply_sync_patch(&root, &plan, &BTreeMap::new(), &options).is_err());
        let mut entry = manifest.files["file"].clone();
        entry.rel_path = path.into();
        let write = SyncPlan {
            files_to_write: vec![entry],
            ..Default::default()
        };
        let blobs = BTreeMap::from([(path.into(), b"edit".to_vec())]);
        assert!(apply_sync_patch(&root, &write, &blobs, &options).is_err());
    }
    assert_eq!(fs::read(dir.path().join("escape.txt")).unwrap(), b"safe");
}

#[test]
fn pushed_artifact_lists_the_same_wire_metadata_without_local_paths() {
    let dir = tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let mut store = ArtifactStore::open(dir.path(), &storage).unwrap();
    let metadata = json!({
        "artifact_id":"a","thread_id":"t","issue_id":null,"origin_node_id":"src",
        "file_name":"test.txt","mime_type":"text/plain","byte_size":3,"created_at_ms":123,
        "sha256_hex":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    });
    let call = json!({"method":"mesh.push_artifact","params":{"target_node_id":"dst","artifact":metadata}});
    let RpcCall::MeshPushArtifact(push) = serde_json::from_value(call).unwrap() else {
        panic!("expected mesh.push_artifact");
    };
    store
        .receive_remote_artifact(&push.artifact, b"abc")
        .unwrap();
    let listed = store
        .list_artifacts(None, Some(&ThreadId("t".into())))
        .unwrap();
    assert_eq!(serde_json::to_value(listed).unwrap(), json!([metadata]));
}

#[test]
fn artifact_round_trip_is_idempotent_and_rejects_corruption() {
    let a = tempdir().unwrap();
    let b = tempdir().unwrap();
    let sa = Storage::open(a.path(), SecretRedactor::default()).unwrap();
    let sb = Storage::open(b.path(), SecretRedactor::default()).unwrap();
    let mut src = ArtifactStore::open(a.path(), &sa).unwrap();
    let mut dst = ArtifactStore::open(b.path(), &sb).unwrap();
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x04\0\0\0\xb5\x1c\x0c\x02\
        \0\0\0\x0bIDAT\x78\xda\x63\x64\xf8\x0f\0\x01\x05\x01\x01\x27\x18\xe3\x66\0\0\0\0IEND\xae\x42\x60\x82";
    let issue = IssueId("i".into());
    let thread = ThreadId("t".into());
    let meta = src
        .store_artifact(
            NodeId("a".into()),
            Some(issue.clone()),
            Some(thread.clone()),
            "screen.png",
            "image/png",
            png,
            123,
        )
        .unwrap();
    assert_eq!(
        meta.sha256_hex,
        "431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460"
    );
    let mut bad = *png;
    bad[0] ^= 1;
    assert!(dst.receive_remote_artifact(&meta, &bad).is_err());
    assert!(dst.receive_remote_artifact(&meta, &png[..7]).is_err());
    let mut evil = meta.clone();
    evil.file_name = "../evil.png".into();
    assert!(dst.receive_remote_artifact(&evil, png).is_err());
    evil = meta.clone();
    evil.byte_size = 50 * 1024 * 1024 + 1;
    assert!(matches!(
        dst.receive_remote_artifact(&evil, png),
        Err(hitchd_mesh::artifacts::ArtifactError::TooLarge)
    ));
    assert!(dst.list_artifacts(None, None).unwrap().is_empty());
    assert_eq!(dst.receive_remote_artifact(&meta, png).unwrap(), meta);
    let blob = b
        .path()
        .join("artifacts")
        .join(format!("{}.blob", meta.sha256_hex));
    let file = fs::File::options().write(true).open(&blob).unwrap();
    file.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000))
        .unwrap();
    let original = file.metadata().unwrap().modified().unwrap();
    drop(file);
    dst.receive_remote_artifact(&meta, png).unwrap();
    assert_eq!(blob.metadata().unwrap().modified().unwrap(), original);
    let mut conflict = meta.clone();
    conflict.file_name = "other.png".into();
    assert!(dst.receive_remote_artifact(&conflict, png).is_err());
    assert_eq!(
        dst.list_artifacts(Some(&issue), Some(&thread)).unwrap(),
        [meta.clone()]
    );
    assert!(
        dst.list_artifacts(Some(&IssueId("other".into())), None)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        dst.read_artifact_bytes(&meta.artifact_id).unwrap(),
        (meta.clone(), png.to_vec())
    );
    fs::write(&blob, bad).unwrap();
    assert!(dst.read_artifact_bytes(&meta.artifact_id).is_err());
    dst.receive_remote_artifact(&meta, png).unwrap();
    assert_eq!(fs::read(blob).unwrap(), png);
}
