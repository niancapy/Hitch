use super::*;
use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
use std::fs;

#[tokio::test]
async fn diff_after_restart_rejects_stale_running_and_expired_sessions() {
    use hitchd_storage::{PtySessionRecord, PtySessionStatus, PtySessionType};
    use std::time::{SystemTime, UNIX_EPOCH};

    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let repo = dir.path().join("repo");
    git2::Repository::init(&repo).unwrap();
    fs::write(repo.join("edit.txt"), "retained").unwrap();
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.terminal_and_surface.exited_retention_secs = 60;
    config.save_atomic(&home).unwrap();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let previous = GatewayState::open(home.clone()).unwrap();
    let mut record = PtySessionRecord {
        pty_id: PtySessionId("stale".into()),
        origin_node_id: NodeId(config.node_id.clone()),
        session_kind: PtySessionType::PlainShell,
        project_id: None,
        mount_id: None,
        issue_id: None,
        title: "shell".into(),
        cwd: repo.to_str().unwrap().into(),
        command_line: "shell".into(),
        cols: 80,
        rows: 24,
        status: PtySessionStatus::Running,
        transcript_path: None,
        created_at_ms: now - 120_000,
    };
    previous.hub.storage.upsert_pty_session(&record).unwrap();
    drop(previous);
    let first = GatewayState::open(home.clone()).unwrap();
    let storage = &first.hub.storage;
    assert!(matches!(
        storage
            .get_pty_session(&record.pty_id)
            .unwrap()
            .unwrap()
            .status,
        PtySessionStatus::Exited {
            exit_code: None,
            ended_at_ms: 0
        }
    ));
    drop(first);
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let storage = &server.hub.storage;
    record.pty_id = PtySessionId("missing".into());
    storage.upsert_pty_session(&record).unwrap();
    for (id, ended_at_ms) in [("expired", now - 60_000), ("recent", now)] {
        record.pty_id = PtySessionId(id.into());
        record.status = PtySessionStatus::Exited {
            exit_code: Some(0),
            ended_at_ms,
        };
        storage.upsert_pty_session(&record).unwrap();
    }
    let mut ws = server.connect().await;
    for id in ["stale", "missing", "expired", "recent"] {
        let diff = call(
            &mut ws,
            "workspace.diff",
            json!({"thread_id":id,"turn_id":id}),
        )
        .await;
        if id == "recent" {
            assert_eq!(diff["result"][0]["new_path"], "edit.txt", "{diff}");
        } else {
            assert_eq!(diff["error"]["code"], 404, "{id}: {diff}");
        }
    }
}

#[tokio::test]
async fn full_pty_writer_returns_input_error_on_the_control_channel() {
    full_writer(false).await;
}

#[tokio::test]
async fn remote_full_writer_reports_binary_and_confirmed_input_errors() {
    full_writer(true).await;
}

async fn full_writer(remote: bool) {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = remote;
    config.terminal_and_surface.default_shell_args = vec![
        "-e".into(),
        r#"
        process.stdin.setRawMode(true);
        process.stdin.once('data', () => {
            process.stdin.pause();
            console.log('paused');
        });
        console.log('ready');
        setTimeout(()=>{},60000);
        "#
        .into(),
    ];
    config.save_atomic(&home).unwrap();
    let state = GatewayState::open(home).unwrap();
    let pty = state.pty.clone().unwrap();
    let server = Server::bind(dir, state).await;
    let source;
    let mut ws = if remote {
        source = Server::start(Arc::default()).await;
        let mut client = source.connect().await;
        mesh::pair(&mut client, &server).await;
        client
    } else {
        server.connect().await
    };
    let spawned = call(
        &mut ws,
        "pty.spawn",
        json!({
            "target_node_id":server.node, "cwd":server.dir.path(), "create_new_worktree":false,
            "session_kind":{"kind":"plain_shell","shell_override":"node"},
            "initial_cols":80,"initial_rows":24
        }),
    )
    .await;
    let id: PtySessionId = serde_json::from_value(spawned["result"]["pty_id"].clone()).unwrap();
    let attach = json!({"target_node_id":server.node,"pty_id":id,"last_byte_offset":0});
    assert_eq!(
        call(&mut ws, "pty.attach", attach).await["result"]["running"],
        true
    );
    let mut offset = 0;
    output_until(&mut ws, &id.0, &mut offset, "ready").await;

    // Wait for the writer to dequeue its first frame before filling the queue behind it.
    let bytes = vec![b'x'; 256 * 1024];
    pty.write_input(&id, "producer", &bytes).await.unwrap();
    output_until(&mut ws, &id.0, &mut offset, "paused").await;

    // Fill the writer directly so a full WebSocket command queue cannot produce the 429.
    let mut accepted = 0;
    for _ in 0..128 {
        match pty.write_input(&id, "producer", &bytes).await {
            Ok(()) => accepted += 1,
            Err(error) => {
                assert_eq!(error.code, 429);
                break;
            }
        }
    }
    assert!((1..128).contains(&accepted));
    send(&mut ws, "pty.write_input", json!({"pty_id":id,"data":"x"})).await;
    input(&mut ws, &id.0, "x").await;
    let mut replies = Vec::new();
    while replies.len() < 2 {
        if let Message::Text(text) = receive(&mut ws).await {
            replies.push(serde_json::from_str::<Value>(&text).unwrap());
        }
    }
    pty.kill(&id).await.unwrap();
    assert_eq!(
        replies[0],
        json!({"jsonrpc":"2.0","id":"req","error":{"code":429,"message":"PTY input queue full"}})
    );
    assert_eq!(
        replies[1],
        json!({
            "jsonrpc":"2.0","id":null,
            "error":{"code":429,"message":"PTY input queue full",
                     "data":{"pty_id":id,"kind":"pty_input_failed"}}
        })
    );
}

pub(super) async fn input(ws: &mut Client, id: &str, command: &str) {
    let mut frame = vec![0x01];
    frame.extend_from_slice(&(id.len() as u16).to_be_bytes());
    frame.extend_from_slice(id.as_bytes());
    frame.extend_from_slice(command.as_bytes());
    frame.push(b'\r');
    ws.send(Message::binary(frame)).await.unwrap();
}

pub(super) async fn output_until(
    ws: &mut Client,
    id: &str,
    offset: &mut u64,
    marker: &str,
) -> Vec<u8> {
    let mut output = Vec::new();
    while !String::from_utf8_lossy(&output).contains(marker) {
        let Message::Binary(bytes) = receive(ws).await else {
            panic!("expected PTY output");
        };
        assert_eq!(bytes[0], 0x01);
        let len = u16::from_be_bytes(bytes[1..3].try_into().unwrap()) as usize;
        assert_eq!(&bytes[3..3 + len], id.as_bytes());
        let end = u64::from_be_bytes(bytes[3 + len..11 + len].try_into().unwrap());
        let payload = &bytes[11 + len..];
        assert!(!payload.is_empty());
        assert_eq!(end, *offset + payload.len() as u64);
        *offset = end;
        output.extend_from_slice(payload);
    }
    output
}

#[tokio::test]
async fn tui_spawn_diagnoses_missing_cli_and_invalid_cwd_without_echoing_paths() {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.codex.tui_command = Some("private-missing-cli".into());
    config.agents.codex.extra_env.insert(
        "PATH".into(),
        dir.path().join("private-bin").to_str().unwrap().into(),
    );
    config.save_atomic(&home).unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let mut params = json!({
        "target_node_id":server.node, "cwd":server.dir.path(), "create_new_worktree":false,
        "session_kind":{"kind":"agent_tui_worker","adapter":{"slot":"codex"},"extra_args":[]},
        "initial_cols":100,"initial_rows":30
    });
    let reply = call(&mut ws, "pty.spawn", params.clone()).await;
    assert_eq!(reply["error"]["code"], -32603);
    let message = reply["error"]["message"].as_str().unwrap();
    assert!(
        message.contains("codex") && message.contains("设备设置"),
        "{message}"
    );
    assert!(!reply.to_string().contains("private-"));
    let file = server.dir.path().join("private-file");
    fs::write(&file, "").unwrap();
    for (cwd, code) in [
        (json!(server.dir.path().join("private-missing")), -32603),
        (json!(file), -32602),
        (json!(""), -32602),
    ] {
        params["cwd"] = cwd;
        let reply = call(&mut ws, "pty.spawn", params.clone()).await;
        assert_eq!(reply["error"]["code"], code);
        assert!(
            reply["error"]["message"]
                .as_str()
                .unwrap()
                .contains("工作目录")
        );
        assert!(!reply.to_string().contains("private-"));
    }
    assert!(
        server
            .hub
            .storage
            .list_pty_sessions(None, false)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn shell_reconnect_diff_and_tree_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let repo = dir.path().join("repo");
    git2::Repository::init(&repo).unwrap();
    fs::write(
        repo.join(".git/edit.cjs"),
        r#"
        const fs = require('node:fs');
        fs.writeFileSync('.git/pids', JSON.stringify([process.ppid, process.pid]));
        fs.writeFileSync('edit.txt', 'from terminal\n');
        console.log('EDIT_COMPLETE');
        process.stdin.on('data', () => console.log('STILL_ALIVE'));
    "#,
    )
    .unwrap();
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    #[cfg(windows)]
    let (shell, args) = ("cmd.exe", vec!["/d".into(), "/q".into()]);
    #[cfg(unix)]
    let (shell, args) = ("/bin/sh", vec!["-i".into()]);
    config.terminal_and_surface.default_shell_args = args;
    config.save_atomic(&home).unwrap();
    let server = Server::bind(dir, GatewayState::open(home.clone()).unwrap()).await;
    let mut ws = server.connect().await;
    let spawned = call(
        &mut ws,
        "pty.spawn",
        json!({
            "target_node_id":server.node, "cwd":repo, "create_new_worktree":false,
            "session_kind":{"kind":"plain_shell","shell_override":shell},
            "initial_cols":120,"initial_rows":30
        }),
    )
    .await;
    assert_eq!(spawned["result"]["running"], true, "{spawned}");
    let id = spawned["result"]["pty_id"].as_str().unwrap();
    let target = json!({"target_node_id":server.node, "pty_id":id});
    let mut attach = target.clone();
    attach["last_byte_offset"] = json!(0);
    assert_eq!(
        call(&mut ws, "pty.attach", attach.clone()).await["result"]["running"],
        true
    );
    let mut offset = 0;
    input(&mut ws, id, "echo READY").await;
    output_until(&mut ws, id, &mut offset, "READY").await;
    let saved = offset;
    input(&mut ws, id, "node .git/edit.cjs").await;
    let original = output_until(&mut ws, id, &mut offset, "EDIT_COMPLETE").await;
    ws.close(None).await.unwrap();
    drop(ws);

    let mut ws = server.connect().await;
    attach["last_byte_offset"] = json!(saved);
    let resumed = call(&mut ws, "pty.attach", attach).await;
    assert_eq!(resumed["result"]["running"], true);
    assert!(resumed["result"]["current_byte_offset"].as_u64().unwrap() >= offset);
    let mut cursor = saved;
    let replay = output_until(&mut ws, id, &mut cursor, "EDIT_COMPLETE").await;
    assert!(replay.starts_with(&original));
    input(&mut ws, id, "ping").await;
    output_until(&mut ws, id, &mut cursor, "STILL_ALIVE").await;

    let mut control = server.connect().await;
    let diff = call(
        &mut control,
        "workspace.diff",
        json!({"thread_id":id,"turn_id":id}),
    )
    .await;
    let files: Vec<DiffFile> = serde_json::from_value(diff["result"].clone()).unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].new_path.as_deref(), Some("edit.txt"));
    let line = &files[0].hunks[0].lines[0];
    assert_eq!(line.new_line, Some(1));
    assert_eq!(line.content.trim(), "from terminal");

    send(&mut control, "pty.kill", target).await;
    let first = next(&mut control).await;
    let second = next(&mut control).await;
    let (reply, event) = if first["id"] == "req" {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(reply["result"]["pty_id"], id);
    let code = &reply["result"]["exit_code"];
    assert!(code.is_number());
    assert_eq!(event["method"], "event.pty_exited");
    assert_eq!(event["params"]["pty_id"], id);
    assert_eq!(event["params"]["exit_code"], *code);
    let probe = ManagedCommandSpec::new("node").cwd(&repo).args([
        "-e",
        r#"
        const assert = require('node:assert/strict');
        const pids = JSON.parse(require('node:fs').readFileSync('.git/pids'));
        for (const pid of pids) assert.throws(() => process.kill(pid, 0), {code:'ESRCH'});
    "#,
    ]);
    let result = spawn_and_capture(probe, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let db = rusqlite::Connection::open(home.state_sqlite()).unwrap();
    let count: i64 = db
        .query_row("SELECT COUNT(*) FROM thread_events", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn workspace_diff_handles_non_git_empty_commit_subdir_and_corrupt_repo() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let _ = server.create(&mut ws).await;

    // 1. Non-Git plain directory -> returns empty diff list instead of -32603 Internal error.
    let plain_dir = tempfile::tempdir().unwrap();
    fs::write(plain_dir.path().join("notes.txt"), "not a git repo\n").unwrap();
    let mut params = server.create_params();
    params["workspace_path"] = json!(plain_dir.path());
    let plain_thread: ThreadId = serde_json::from_value(
        call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone(),
    )
    .unwrap();
    let plain_diff = call(
        &mut ws,
        "workspace.diff",
        json!({"thread_id": plain_thread, "turn_id": "latest"}),
    )
    .await;
    assert_eq!(
        plain_diff["result"],
        json!([]),
        "non-Git directory must return empty diff list, not error: {plain_diff}"
    );

    // 2. 0-commit (unborn HEAD) Git repository -> returns untracked file diff without error.
    let unborn_dir = tempfile::tempdir().unwrap();
    git2::Repository::init(unborn_dir.path()).unwrap();
    fs::write(unborn_dir.path().join("first.txt"), "hello unborn\n").unwrap();
    let mut params = server.create_params();
    params["workspace_path"] = json!(unborn_dir.path());
    let unborn_thread: ThreadId = serde_json::from_value(
        call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone(),
    )
    .unwrap();
    let unborn_diff = call(
        &mut ws,
        "workspace.diff",
        json!({"thread_id": unborn_thread, "turn_id": "latest"}),
    )
    .await;
    let unborn_files: Vec<DiffFile> =
        serde_json::from_value(unborn_diff["result"].clone()).expect("0-commit repo diff");
    assert_eq!(unborn_files.len(), 1, "{unborn_diff}");
    assert_eq!(unborn_files[0].new_path.as_deref(), Some("first.txt"));

    // 3. Git subdirectory workspace -> discovers parent repository and returns ONLY changes inside subdir.
    let repo_dir = tempfile::tempdir().unwrap();
    let repo = git2::Repository::init(repo_dir.path()).unwrap();
    let subdir = repo_dir.path().join("packages/app");
    let sibling_secret = repo_dir.path().join("packages/secret");
    fs::create_dir_all(&subdir).unwrap();
    fs::create_dir_all(&sibling_secret).unwrap();
    fs::write(subdir.join("main.rs"), "fn main() {}\n").unwrap();
    fs::write(sibling_secret.join("vault.txt"), "top-secret-before\n").unwrap();
    let mut index = repo.index().unwrap();
    index
        .add_path(std::path::Path::new("packages/app/main.rs"))
        .unwrap();
    index
        .add_path(std::path::Path::new("packages/secret/vault.txt"))
        .unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = git2::Signature::now("Test", "test@example.invalid").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
        .unwrap();
    fs::write(subdir.join("main.rs"), "fn main() { println!(\"hi\"); }\n").unwrap();
    fs::write(sibling_secret.join("vault.txt"), "top-secret-after\n").unwrap();
    fs::write(sibling_secret.join("leaked.txt"), "sibling-untracked\n").unwrap();

    let mut params = server.create_params();
    params["workspace_path"] = json!(&subdir);
    let subdir_thread: ThreadId = serde_json::from_value(
        call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone(),
    )
    .unwrap();
    let subdir_diff = call(
        &mut ws,
        "workspace.diff",
        json!({"thread_id": subdir_thread, "turn_id": "latest"}),
    )
    .await;
    let subdir_files: Vec<DiffFile> =
        serde_json::from_value(subdir_diff["result"].clone()).expect("subdir diff");
    assert_eq!(
        subdir_files.len(),
        1,
        "subdir diff must not leak sibling packages/secret changes: {subdir_diff}"
    );
    assert_eq!(
        subdir_files[0].new_path.as_deref(),
        Some("packages/app/main.rs")
    );

    // 4. Empty 0-commit (unborn HEAD) Git repository -> returns empty diff list without error.
    let empty_unborn_dir = tempfile::tempdir().unwrap();
    git2::Repository::init(empty_unborn_dir.path()).unwrap();
    let mut params = server.create_params();
    params["workspace_path"] = json!(empty_unborn_dir.path());
    let empty_unborn_thread: ThreadId = serde_json::from_value(
        call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone(),
    )
    .unwrap();
    let empty_unborn_diff = call(
        &mut ws,
        "workspace.diff",
        json!({"thread_id": empty_unborn_thread, "turn_id": "latest"}),
    )
    .await;
    assert_eq!(
        empty_unborn_diff["result"],
        json!([]),
        "empty 0-commit repo must return empty diff list: {empty_unborn_diff}"
    );

    // 5. Corrupted .git metadata -> returns redacted diagnostic message, never opaque "Internal error".
    let corrupt_dir = tempfile::tempdir().unwrap();
    fs::write(corrupt_dir.path().join(".git"), "gitdir: /nonexistent/corrupt\n").unwrap();
    let mut params = server.create_params();
    params["workspace_path"] = json!(corrupt_dir.path());
    let corrupt_thread: ThreadId = serde_json::from_value(
        call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone(),
    )
    .unwrap();
    let corrupt_diff = call(
        &mut ws,
        "workspace.diff",
        json!({"thread_id": corrupt_thread, "turn_id": "latest"}),
    )
    .await;
    let msg = corrupt_diff["error"]["message"]
        .as_str()
        .expect("corrupt repo should report diagnostic error");
    assert_ne!(msg, "Internal error", "{corrupt_diff}");
    assert!(
        msg.contains("Workspace diff"),
        "diagnostic error must include readable context: {corrupt_diff}"
    );

    // 6. Real filesystem IO errors (NotADirectory & PermissionDenied) -> must surface diagnostic error, never swallow as empty [].
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        // Always exercised even when running as root: create thread while directory exists,
        // then replace parent with a regular file so workspace.diff hits ENOTDIR (not NotFound).
        let file_dir = tempfile::tempdir().unwrap();
        let switch_path = file_dir.path().join("switch");
        let impossible_child = switch_path.join("child");
        fs::create_dir_all(&impossible_child).unwrap();
        let mut params = server.create_params();
        params["workspace_path"] = json!(&impossible_child);
        let enotdir_thread: ThreadId = serde_json::from_value(
            call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone(),
        )
        .unwrap();
        fs::remove_dir_all(&switch_path).unwrap();
        fs::write(&switch_path, "file").unwrap();
        let enotdir_diff = call(
            &mut ws,
            "workspace.diff",
            json!({"thread_id": enotdir_thread, "turn_id": "latest"}),
        )
        .await;
        let enotdir_msg = enotdir_diff["error"]["message"]
            .as_str()
            .expect("ENOTDIR must return diagnostic error, not empty []");
        assert!(
            enotdir_msg.contains("Workspace diff"),
            "ENOTDIR must include readable diagnostic context: {enotdir_diff}"
        );

        let locked_parent = tempfile::tempdir().unwrap();
        let blocked_workspace = locked_parent.path().join("blocked");
        fs::create_dir_all(&blocked_workspace).unwrap();
        let mut params = server.create_params();
        params["workspace_path"] = json!(&blocked_workspace);
        let blocked_thread: ThreadId = serde_json::from_value(
            call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone(),
        )
        .unwrap();
        fs::set_permissions(locked_parent.path(), fs::Permissions::from_mode(0o000)).unwrap();

        // Only assert when the OS enforces DAC permissions (e.g. non-root user; root bypasses chmod 000).
        let enforced = matches!(
            fs::metadata(&blocked_workspace),
            Err(ref err) if err.kind() == std::io::ErrorKind::PermissionDenied
        );
        if enforced {
            let blocked_diff = call(
                &mut ws,
                "workspace.diff",
                json!({"thread_id": blocked_thread, "turn_id": "latest"}),
            )
            .await;

            let _ = fs::set_permissions(locked_parent.path(), fs::Permissions::from_mode(0o755));

            let blocked_msg = blocked_diff["error"]["message"]
                .as_str()
                .expect("PermissionDenied must return diagnostic error, not empty []");
            assert!(
                blocked_msg.contains("Workspace diff"),
                "permission error must include readable diagnostic context: {blocked_diff}"
            );
        } else {
            let _ = fs::set_permissions(locked_parent.path(), fs::Permissions::from_mode(0o755));
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn workspace_diff_preserves_trailing_space_directory_without_reading_sibling() {
    let server = Server::start(Arc::default()).await;
    let mut ws = server.connect().await;
    let _ = server.create(&mut ws).await;

    let repo_dir = tempfile::tempdir().unwrap();
    let repo = git2::Repository::init(repo_dir.path()).unwrap();
    let sibling = repo_dir.path().join("app");
    let spaced = repo_dir.path().join("app ");
    fs::create_dir_all(&sibling).unwrap();
    fs::create_dir_all(&spaced).unwrap();
    fs::write(sibling.join("sibling.txt"), "sibling-before\n").unwrap();
    fs::write(spaced.join("scoped.txt"), "scoped-before\n").unwrap();

    let mut index = repo.index().unwrap();
    index.add_path(std::path::Path::new("app/sibling.txt")).unwrap();
    index.add_path(std::path::Path::new("app /scoped.txt")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = git2::Signature::now("Test", "test@example.invalid").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
        .unwrap();

    // Dirty only the sibling directory `app` while `app ` stays clean.
    fs::write(sibling.join("sibling.txt"), "sibling-after\n").unwrap();
    fs::write(sibling.join("leaked.txt"), "sibling-untracked\n").unwrap();

    let mut params = server.create_params();
    params["workspace_path"] = json!(&spaced);
    let spaced_thread: ThreadId = serde_json::from_value(
        call(&mut ws, "thread.create", params).await["result"]["thread_id"].clone(),
    )
    .unwrap();

    let clean_diff = call(
        &mut ws,
        "workspace.diff",
        json!({"thread_id": spaced_thread, "turn_id": "latest"}),
    )
    .await;
    assert_eq!(
        clean_diff["result"],
        json!([]),
        "trailing-space workspace `app ` must not be trimmed to sibling `app`: {clean_diff}"
    );

    // Dirty `app /scoped.txt` and ensure only `app /scoped.txt` is reported.
    fs::write(spaced.join("scoped.txt"), "scoped-after\n").unwrap();
    let scoped_diff = call(
        &mut ws,
        "workspace.diff",
        json!({"thread_id": spaced_thread, "turn_id": "latest"}),
    )
    .await;
    let scoped_files: Vec<DiffFile> =
        serde_json::from_value(scoped_diff["result"].clone()).expect("spaced dir diff");
    assert_eq!(
        scoped_files.len(),
        1,
        "trailing-space workspace diff must not include sibling changes: {scoped_diff}"
    );
    assert_eq!(
        scoped_files[0].new_path.as_deref(),
        Some("app /scoped.txt")
    );

    // Removing `app ` must return [] (NotFound), never fall back to sibling `app`.
    fs::remove_dir_all(&spaced).unwrap();
    let removed_diff = call(
        &mut ws,
        "workspace.diff",
        json!({"thread_id": spaced_thread, "turn_id": "latest"}),
    )
    .await;
    assert_eq!(
        removed_diff["result"],
        json!([]),
        "removed trailing-space workspace must not leak sibling `app`: {removed_diff}"
    );
}
