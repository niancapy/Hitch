use hitchd_acp::{
    config::{HitchHomePaths, NodeLocalConfig},
    registry::{NodeAgentRegistry, RegistryError},
};
use hitchd_protocol::*;
use hitchd_pty::{PtyAttachStream, PtyError, PtySessionManager};
use hitchd_storage::{PtySessionStatus, PtySessionType, SecretRedactor, Storage};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::time::{sleep, timeout};

struct Fixture {
    manager: PtySessionManager,
    storage: Arc<Storage>,
    registry: Arc<NodeAgentRegistry>,
    home: HitchHomePaths,
    dir: tempfile::TempDir,
}

impl Fixture {
    fn new(configure: impl FnOnce(&mut NodeLocalConfig, &Path)) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(dir.path());
        let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
        config.node_id = "local".into();
        config.agents.codex.enabled = true;
        config.agents.codex.tui_command = Some("node".into());
        configure(&mut config, dir.path());
        let registry = Arc::new(NodeAgentRegistry::new(home.clone(), config));
        let storage = Arc::new(Storage::open(dir.path(), SecretRedactor::default()).unwrap());
        let manager = PtySessionManager::new(home.clone(), registry.clone(), storage.clone());
        Self {
            manager,
            storage,
            registry,
            home,
            dir,
        }
    }

    fn request(&self, script: &str) -> PtySpawnRequest {
        PtySpawnRequest {
            target_node_id: NodeId("local".into()),
            session_kind: PtySessionKind::AgentTuiWorker {
                adapter: AdapterKind::Codex,
                model: None,
                effort: None,
                extra_args: vec!["-e".into(), script.into()],
            },
            title: Some("test".into()),
            project_id: Some(ProjectId("project".into())),
            mount_id: Some(MountId("mount".into())),
            issue_id: None,
            cwd: Some(self.dir.path().to_str().unwrap().into()),
            create_new_worktree: false,
            initial_cols: 120,
            initial_rows: 30,
        }
    }

    async fn attach(&self, id: &PtySessionId, client: &str, offset: u64) -> PtyAttachStream {
        self.manager
            .attach(
                PtyAttachParams {
                    pty_id: id.clone(),
                    target_node_id: NodeId("local".into()),
                    last_byte_offset: offset,
                },
                client,
            )
            .await
            .unwrap()
    }

    async fn until(&self, id: &PtySessionId, marker: &str) -> String {
        let mut stream = self.attach(id, "A", 0).await;
        timeout(Duration::from_secs(10), async {
            let mut bytes = stream.snapshot_bytes;
            while !String::from_utf8_lossy(&bytes).contains(marker) {
                let (end, frame) = stream.output_rx.recv().await.unwrap();
                assert!(frame.len() <= 32768);
                assert_eq!(end, stream.current_byte_offset + frame.len() as u64);
                stream.current_byte_offset = end;
                bytes.extend(frame);
            }
            String::from_utf8(bytes).unwrap()
        })
        .await
        .unwrap_or_else(|_| panic!("missing output {marker}"))
    }
}

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(ERROR_INVALID_PARAMETER as i32)
            );
            return false;
        }
        let _owned = OwnedHandle::from_raw_handle(handle);
        match WaitForSingleObject(handle, 0) {
            WAIT_OBJECT_0 => false,
            WAIT_TIMEOUT => true,
            _ => panic!("{}", std::io::Error::last_os_error()),
        }
    }
}

#[cfg(unix)]
fn alive(pid: u32) -> bool {
    use nix::{errno::Errno, sys::signal::kill, unistd::Pid};
    match kill(Pid::from_raw(pid as i32), None) {
        Ok(()) => true,
        Err(Errno::ESRCH) => false,
        Err(error) => panic!("{error}"),
    }
}

#[tokio::test]
async fn kill_reaps_three_generations() {
    let f = Fixture::new(|_, _| {});
    let req = f.request(r#"
        const sub = require('node:child_process').spawn(process.execPath, ['-e',
            "const leaf = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},60000)'], {stdio:'ignore',windowsHide:true}); console.log(leaf.pid)"
        ], {windowsHide:true});
        sub.stdout.once('data', pid => console.log('tree=' + [process.pid,sub.pid,Number(pid)].join(',') + '!'));
    "#);
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    let text = f.until(&id, "!").await;
    let pids: Vec<u32> = text
        .split_once("tree=")
        .unwrap()
        .1
        .split_once('!')
        .unwrap()
        .0
        .split(',')
        .map(|id| id.parse().unwrap())
        .collect();
    assert_eq!(pids.len(), 3);
    assert!(pids.iter().copied().all(alive));
    timeout(Duration::from_secs(2), async {
        let (first, second) = tokio::join!(f.manager.kill(&id), f.manager.kill(&id));
        assert_eq!(first.unwrap(), second.unwrap());
        while pids.iter().copied().any(alive) {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(f.registry.active_session_count(), 0);
}

#[tokio::test]
async fn flood_and_reattach_after_lag_and_natural_exit() {
    let f = Fixture::new(|_, _| {});
    let mut exits = f.manager.subscribe_exits();
    let req = f.request(
        r#"
        process.stdin.once('data', () => {
            const bytes = Buffer.alloc(65536);
            for(let i=0;i<bytes.length;i++) bytes[i]=65+(i%26);
            for(let i=0;i<160;i++) process.stdout.write(bytes);
            process.stdout.write('FLOOD_END', () => process.exit(7));
        });
        console.log('ready');
    "#,
    );
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    f.until(&id, "ready").await;
    let mut stalled = f.attach(&id, "slow", 0).await;
    f.manager.write_input(&id, "A", b"go\r").await.unwrap();
    let exit = timeout(Duration::from_secs(60), exits.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(exit.pty_id, id);
    assert_eq!(exit.exit_code, Some(7));
    assert!(matches!(
        stalled.output_rx.recv().await,
        Err(tokio::sync::broadcast::error::RecvError::Lagged(_))
    ));
    let full = f.attach(&id, "A", 0).await;
    assert!(!full.running);
    assert_eq!(full.exit_code, Some(7));
    assert_eq!(full.snapshot_bytes.len(), 2 * 1024 * 1024);
    assert!(full.current_byte_offset > 2 * 1024 * 1024);
    assert!(String::from_utf8_lossy(&full.snapshot_bytes).contains("FLOOD_END"));
    let old = f.attach(&id, "B", 1).await;
    assert_eq!(old.snapshot_bytes, full.snapshot_bytes);
    let delta = f.attach(&id, "B", full.current_byte_offset - 123).await;
    assert_eq!(
        delta.snapshot_bytes,
        full.snapshot_bytes[full.snapshot_bytes.len() - 123..]
    );
    assert_eq!(delta.current_byte_offset, full.current_byte_offset);
    assert!(
        f.attach(&id, "A", full.current_byte_offset)
            .await
            .snapshot_bytes
            .is_empty()
    );
    assert!(matches!(
        f.storage.get_pty_session(&id).unwrap().unwrap().status,
        PtySessionStatus::Exited {
            exit_code: Some(7),
            ..
        }
    ));
}

#[tokio::test]
async fn input_claims_control_and_detach_releases_without_killing() {
    let f = Fixture::new(|config, _| {
        config.terminal_and_surface.default_shell = "node".into();
        config.terminal_and_surface.default_shell_args = vec!["-e".into(), r#"
            process.stdin.on('data', () => {
                const size = [];
                process.stdout._handle.getWindowSize(size);
                console.log('size=' + size.join('x'));
            });
            console.log([process.env.HITCH_PROJECT_ID, process.env.HITCH_MOUNT_ID, process.env.TERM, process.env.COLORTERM, process.env.LANG].join('/'));
        "#.into()];
    });
    let mut req = f.request("");
    req.session_kind = PtySessionKind::PlainShell {
        shell_override: None,
    };
    let id = f.manager.spawn(req, "B").await.unwrap().pty_id;
    let _a = f.attach(&id, "A", 0).await;
    let _b = f.attach(&id, "B", 0).await;
    f.until(&id, "project/mount/xterm-256color/truecolor/en_US.UTF-8")
        .await;
    f.manager.write_input(&id, "A", b"check\r").await.unwrap();
    f.until(&id, "size=120x30").await;
    let mut params = PtyResizeParams {
        target_node_id: NodeId("local".into()),
        pty_id: id.clone(),
        cols: 91,
        rows: 23,
        take_control: Some(false),
    };
    let refused = f.manager.resize(params.clone(), "B").await.unwrap();
    assert_eq!(
        (refused.is_controller, refused.cols, refused.rows),
        (false, 120, 30)
    );
    params.take_control = Some(true);
    let applied = f.manager.resize(params.clone(), "B").await.unwrap();
    assert_eq!(
        (applied.is_controller, applied.cols, applied.rows),
        (true, 91, 23)
    );
    f.manager.write_input(&id, "B", b"check\r").await.unwrap();
    f.until(&id, "size=91x23").await;
    f.manager.detach(&id, "B").await.unwrap();
    params.take_control = None;
    params.cols = 85;
    assert!(f.manager.resize(params, "A").await.unwrap().is_controller);
    assert!(f.attach(&id, "A", 0).await.running);
    assert_eq!(f.storage.get_pty_session(&id).unwrap().unwrap().cols, 85);
    f.manager.kill(&id).await.unwrap();
}

#[tokio::test]
async fn missing_tui_command_reports_the_engine_without_private_settings() {
    let f = Fixture::new(|config, dir| {
        let slot = &mut config.agents.codex;
        slot.tui_command = Some(dir.join("private-command").to_str().unwrap().into());
        slot.extra_env.insert("PATH".into(), "private-path".into());
    });
    let err = f.manager.spawn(f.request(""), "A").await.unwrap_err();
    let message = err.to_string();
    assert!(matches!(err, PtyError::Io(ref cause) if cause.kind() == std::io::ErrorKind::NotFound));
    assert!(message.contains("codex") && message.contains("设备设置"));
    assert!(!message.contains("private-"));
    assert_eq!(f.registry.active_session_count(), 0);
    assert!(f.storage.list_pty_sessions(None, false).unwrap().is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn missing_script_interpreter_reports_executable_failure_after_resolution() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new(|config, dir| {
        fs::create_dir(dir.join("tools")).unwrap();
        let path = dir.join("tools/private-launcher");
        fs::write(&path, "#!/missing-fixture-interpreter\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        config.agents.codex.tui_command = Some("tools/private-launcher".into());
    });
    let err = f.manager.spawn(f.request(""), "A").await.unwrap_err();
    let message = err.launch_diagnostic().unwrap();
    let sessions = f.dir.path().join("runtimes/session-skills");
    assert_eq!(fs::read_dir(sessions).unwrap().count(), 0);
    assert!(message.contains("codex") && message.contains("解释器"));
    assert!(!message.contains("private-"));
    assert!(matches!(err, PtyError::Io(cause) if cause.kind() == std::io::ErrorKind::NotFound));
}

#[cfg(unix)]
#[tokio::test]
async fn gui_path_reaches_tui_shell_and_system_pi_children() {
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    use std::os::unix::fs::PermissionsExt;

    // The hydrated PATH is process-cached. Isolate it from concurrent tests.
    if std::env::var_os("HITCH_PTY_GUI_TEST").is_none() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        let slot_bin = home.path().join("work:1/slot");
        fs::create_dir_all(&slot_bin).unwrap();
        fs::create_dir_all(&bin).unwrap();
        for (dir, marker) in [(&bin, "hydrated"), (&slot_bin, "override")] {
            for (name, script) in [
                (
                    "fixture-cli",
                    format!("printf {marker}-; exec fixture-helper"),
                ),
                ("fixture-helper", format!("echo {marker}; exec /bin/cat")),
            ] {
                let path = dir.join(name);
                fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
                fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
            }
        }
        let spec = ManagedCommandSpec::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "gui_path_reaches_tui_shell_and_system_pi_children",
            ])
            .env("HITCH_PTY_GUI_TEST", "1")
            .env_remove("HITCH_DISABLE_PATH_HYDRATION")
            .env_remove("PI_CODING_AGENT_DIR")
            .env("HOME", home.path())
            .env("HITCH_HOME", home.path())
            .env("SHELL", "/bin/sh")
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        let output = spawn_and_capture(spec, Duration::from_secs(30))
            .await
            .unwrap();
        let report = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && report.contains("1 passed"),
            "{report}"
        );
        return;
    }

    let f = Fixture::new(|config, _| {
        config.agents.codex.tui_command = Some("fixture-cli".into());
        let pi = &mut config.agents.system_pi;
        pi.enabled = true;
        pi.tui_command = Some("fixture-cli".into());
        pi.extra_env.insert("PATH".into(), "slot:/usr/bin".into());
    });
    let mut req = f.request("");
    let shell = PtySessionKind::PlainShell {
        shell_override: Some("fixture-cli".into()),
    };
    let pi = PtySessionKind::AgentTuiWorker {
        adapter: AdapterKind::SystemPi,
        model: None,
        effort: None,
        extra_args: vec![],
    };
    let home = std::env::home_dir().unwrap();
    for (kind, cwd, marker) in [
        (req.session_kind.clone(), None, "hydrated-hydrated"),
        (shell, None, "hydrated-hydrated"),
        (pi, Some(home.join("work:1")), "override-override"),
    ] {
        req.session_kind = kind;
        req.cwd = cwd.as_ref().map(|p| p.to_str().unwrap().into());
        let session = f.manager.spawn(req.clone(), "A").await.unwrap();
        assert_eq!(Path::new(&session.cwd), cwd.as_ref().unwrap_or(&home));
        assert_eq!(f.until(&session.pty_id, marker).await.trim(), marker);
        f.manager.kill(&session.pty_id).await.unwrap();
    }
}

#[tokio::test]
async fn disabled_slot_is_rejected_before_worktree_creation() {
    let f = Fixture::new(|config, _| config.agents.codex.enabled = false);
    let mut req = f.request("require('fs').writeFileSync('started', 'yes')");
    req.create_new_worktree = true;
    assert!(matches!(
        f.manager.spawn(req, "A").await,
        Err(PtyError::Registry(RegistryError::AdapterDisabled(
            AdapterKind::Codex
        )))
    ));
    assert!(!f.home.worktrees_dir().exists());
    assert!(!f.dir.path().join("started").exists());
    assert_eq!(f.registry.active_session_count(), 0);
    assert!(f.storage.list_pty_sessions(None, false).unwrap().is_empty());
}

#[tokio::test]
async fn builtin_pi_edits_an_isolated_worktree_and_only_metadata_is_stored() {
    let f = Fixture::new(|config, _| {
        let pi = &mut config.agents.builtin_pi;
        pi.enabled = true;
        pi.tui_command = Some("node".into());
        pi.tui_extra_args = vec!["-e".into(), r#"
            const fs = require('node:fs');
            fs.writeFileSync('file.txt', 'updated\n');
            fs.writeFileSync('env.txt', [process.env.PI_CODING_AGENT_DIR,...process.argv.slice(1)].join('\n'));
            console.log('edit-finished');
            setTimeout(()=>{}, 60000);
        "#.into(), "--".into(), "slot-arg".into()];
        pi.extra_env
            .insert("PI_CODING_AGENT_DIR".into(), "wrong".into());
    });
    let source = f.dir.path().join("source");
    let repo = git2::Repository::init(&source).unwrap();
    fs::write(source.join("file.txt"), "initial\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("file.txt")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = git2::Signature::now("Fixture", "test@example.invalid").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "initial", &tree, &[])
        .unwrap();
    let mut req = f.request("");
    req.cwd = Some(source.to_str().unwrap().into());
    req.title = None;
    req.create_new_worktree = true;
    req.session_kind = PtySessionKind::AgentTuiWorker {
        adapter: AdapterKind::BuiltinPi,
        model: Some("test-model".into()),
        effort: Some("medium".into()),
        extra_args: vec!["request-arg".into()],
    };
    let session = f.manager.spawn(req, "A").await.unwrap();
    let id = &session.pty_id;
    f.until(id, "edit-finished").await;
    assert_eq!(f.registry.active_session_count(), 1);
    let cwd = Path::new(&session.cwd);
    assert_ne!(source, cwd);
    let env = fs::read_to_string(cwd.join("env.txt")).unwrap();
    let (dir, args) = env.split_once('\n').unwrap();
    assert_eq!(Path::new(dir), f.home.builtin_pi_agent_dir());
    assert_eq!(
        args,
        format!(
            "slot-arg\n--model\ntest-model\n--thinking\nmedium\n--skill\n{}\nrequest-arg",
            f.dir
                .path()
                .canonicalize()
                .unwrap()
                .join("runtimes/session-skills")
                .join(&id.0)
                .display()
        )
    );
    assert_eq!(
        fs::read_to_string(source.join("file.txt")).unwrap(),
        "initial\n"
    );
    let diff = hitchd_workspace::workspace_diff(cwd, None).unwrap();
    let file = diff
        .iter()
        .find(|file| file.new_path.as_deref() == Some("file.txt"))
        .unwrap();
    assert!(
        file.hunks[0]
            .lines
            .iter()
            .any(|line| line.content.trim() == "updated" && line.new_line == Some(1))
    );
    let record = f.storage.get_pty_session(id).unwrap().unwrap();
    assert_eq!(record.status, PtySessionStatus::Running);
    assert_eq!(record.cwd, session.cwd);
    assert_eq!(
        record.session_kind,
        PtySessionType::AgentTuiWorker(AdapterKind::BuiltinPi)
    );
    assert_eq!(record.command_line, "node");
    assert_eq!(record.title, "node");
    assert_eq!(session.title, "node");
    assert!(record.transcript_path.is_none());
    let list = |running| PtyListParams {
        project_id: session.project_id.clone(),
        target_node_id: NodeId("local".into()),
        running_only: Some(running),
    };
    assert_eq!(f.manager.list(list(true)).await.unwrap().len(), 1);
    f.manager.kill(id).await.unwrap();
    assert!(f.manager.list(list(true)).await.unwrap().is_empty());
    assert_eq!(f.manager.list(list(false)).await.unwrap().len(), 1);
    let db = rusqlite::Connection::open(f.home.state_sqlite()).unwrap();
    let events: i64 = db
        .query_row("SELECT COUNT(*) FROM thread_events", [], |row| row.get(0))
        .unwrap();
    assert_eq!(events, 0);
}

#[tokio::test]
async fn system_pi_preserves_assets_and_removes_its_private_copy() {
    let f = Fixture::new(|config, root| {
        let pi = &mut config.agents.system_pi;
        pi.enabled = true;
        pi.tui_command = Some("node".into());
        pi.tui_extra_args = vec![
            "-e".into(),
            r#"
            const fs = require('node:fs');
            const dir = process.env.PI_CODING_AGENT_DIR;
            if (!process.argv.includes('--no-session')) process.exit(2);
            fs.writeFileSync('path.txt', dir);
            for (const name of ['skills/a','extensions/b','models.json']) {
                if (fs.readFileSync(dir+'/'+name, 'utf8') !== 'original') process.exit(3);
                fs.writeFileSync(dir+'/'+name,'edited');
            }
            console.log('isolated');
            setTimeout(()=>{}, 60000);
        "#
            .into(),
            "--".into(),
        ];
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        pi.extra_env
            .insert(key.into(), root.to_str().unwrap().into());
    });
    let source = f.dir.path().join(".pi/agent");
    let assets = ["skills/a", "extensions/b", "models.json"];
    for name in assets {
        let path = source.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "original").unwrap();
    }
    let mut req = f.request("");
    req.session_kind = PtySessionKind::AgentTuiWorker {
        adapter: AdapterKind::SystemPi,
        model: None,
        effort: None,
        extra_args: vec![],
    };
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    f.until(&id, "isolated").await;
    let mirror = PathBuf::from(fs::read_to_string(f.dir.path().join("path.txt")).unwrap());
    assert!(mirror.starts_with(f.dir.path().join("runtimes/pi/system-mirror")));
    for name in assets {
        assert_eq!(fs::read_to_string(source.join(name)).unwrap(), "original");
        assert_eq!(fs::read_to_string(mirror.join(name)).unwrap(), "edited");
    }
    f.manager.kill(&id).await.unwrap();
    assert!(!mirror.exists());
}

#[tokio::test]
async fn configured_ring_and_manager_drop() {
    let f = Fixture::new(|config, _| config.terminal_and_surface.scrollback_ring_bytes = 4096);
    let mut exits = f.manager.subscribe_exits();
    let req = f.request("console.log('x'.repeat(5000)+'ready');setTimeout(()=>{},60000)");
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    f.until(&id, "ready").await;
    let stream = f.attach(&id, "B", 0).await;
    assert_eq!(stream.snapshot_bytes.len(), 4096);
    assert!(stream.current_byte_offset > 4096);
    drop(f.manager);
    let exit = timeout(Duration::from_secs(5), exits.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(exit.pty_id, id);
    assert_eq!(f.registry.active_session_count(), 0);
}

#[cfg(windows)]
#[tokio::test]
async fn default_tui_title_and_command_exclude_pathext() {
    let f = Fixture::new(|config, dir| {
        fs::write(dir.join("codex.cmd"), "@echo shim-ready\r\n").unwrap();
        let slot = &mut config.agents.codex;
        slot.tui_command = None;
        slot.extra_env
            .insert("Path".into(), dir.to_str().unwrap().into());
    });
    let mut req = f.request("");
    req.title = None;
    let session = f.manager.spawn(req, "A").await.unwrap();
    f.until(&session.pty_id, "shim-ready").await;
    f.manager.kill(&session.pty_id).await.unwrap();
    let record = f.storage.get_pty_session(&session.pty_id).unwrap().unwrap();
    assert_eq!(session.title, "codex");
    assert_eq!(record.title, "codex");
    assert_eq!(record.command_line, "codex");
}

#[cfg(windows)]
#[tokio::test]
async fn batch_shim_and_failed_spawn() {
    let f = Fixture::new(|config, dir| {
        let shim = dir.join("agent shim.cmd");
        fs::write(&shim, "@echo off\r\necho arg=%~1\r\nexit /b 4\r\n").unwrap();
        config.agents.codex.tui_command = Some(shim.to_str().unwrap().into());
    });
    let mut req = f.request("");
    let PtySessionKind::AgentTuiWorker { extra_args, .. } = &mut req.session_kind else {
        unreachable!()
    };
    *extra_args = vec!["two words".into()];
    let mut exits = f.manager.subscribe_exits();
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    let code = timeout(Duration::from_secs(5), exits.recv())
        .await
        .unwrap()
        .unwrap()
        .exit_code;
    let bytes = f.attach(&id, "A", 0).await.snapshot_bytes;
    assert_eq!(code, Some(4), "{:?}", String::from_utf8_lossy(&bytes));
    assert!(String::from_utf8_lossy(&bytes).contains("arg=two words"));
    let record = f.storage.get_pty_session(&id).unwrap().unwrap();
    assert_eq!(record.command_line, "agent shim.cmd");
    assert_eq!(record.title, "test");
    assert!(!bytes.starts_with(b"\x1b[6n"));
    let mut req = f.request("");
    req.session_kind = PtySessionKind::PlainShell {
        shell_override: Some("missing-pty-fixture.exe".into()),
    };
    assert!(matches!(
        f.manager.spawn(req, "A").await,
        Err(PtyError::Io(_))
    ));
    assert_eq!(f.storage.list_pty_sessions(None, false).unwrap().len(), 1);
}

#[tokio::test]
async fn backpressure_does_not_block_kill_or_another_session() {
    let f = Fixture::new(|_, _| {});
    let req = f.request("console.log('ready');setTimeout(()=>{},60000)");
    let id = f.manager.spawn(req.clone(), "A").await.unwrap().pty_id;
    let other = f.manager.spawn(req, "B").await.unwrap().pty_id;
    f.until(&id, "ready").await;
    f.until(&other, "ready").await;
    let bytes = vec![b'x'; 256 * 1024];
    let start = std::time::Instant::now();
    let mut accepted = 0;
    for _ in 0..128 {
        match f.manager.write_input(&id, "A", &bytes).await {
            Ok(()) => accepted += 1,
            Err(PtyError::InputBackpressure) => break,
            Err(err) => panic!("{err}"),
        }
    }
    assert!((1..128).contains(&accepted));
    assert!(start.elapsed() < Duration::from_secs(1));
    f.manager
        .write_input(&other, "B", b"hello\r")
        .await
        .unwrap();
    timeout(Duration::from_millis(1000), f.manager.kill(&id))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        f.manager.write_input(&id, "A", b"x").await,
        Err(PtyError::Exited)
    ));
    f.manager.kill(&other).await.unwrap();
}

#[tokio::test]
async fn restart_reconciles_running_and_expires_diff_access() {
    let f = Fixture::new(|config, _| config.terminal_and_surface.exited_retention_secs = 1);
    let req = f.request("setTimeout(()=>{},60000)");
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    assert!(f.manager.is_session_accessible_for_diff(&id).unwrap());
    let mut record = f.storage.get_pty_session(&id).unwrap().unwrap();
    f.manager.kill(&id).await.unwrap();
    let mut recent = f.storage.get_pty_session(&id).unwrap().unwrap();
    recent.pty_id = PtySessionId("recent".into());
    f.storage.upsert_pty_session(&recent).unwrap();
    drop(f.manager);
    f.storage.upsert_pty_session(&record).unwrap();
    record.pty_id = PtySessionId("expired".into());
    record.status = PtySessionStatus::Exited {
        exit_code: Some(1),
        ended_at_ms: 1,
    };
    f.storage.upsert_pty_session(&record).unwrap();
    let manager = PtySessionManager::new(f.home.clone(), f.registry.clone(), f.storage.clone());
    assert!(f.storage.list_pty_sessions(None, true).unwrap().is_empty());
    assert!(matches!(
        f.storage.get_pty_session(&id).unwrap().unwrap().status,
        PtySessionStatus::Exited {
            exit_code: None,
            ended_at_ms: 0
        }
    ));
    assert!(!manager.is_session_accessible_for_diff(&id).unwrap());
    assert!(f.storage.get_pty_session(&record.pty_id).unwrap().is_none());
    assert!(
        !manager
            .is_session_accessible_for_diff(&record.pty_id)
            .unwrap()
    );
    drop(manager);
    let manager = PtySessionManager::new(f.home, f.registry, f.storage.clone());
    assert!(!manager.is_session_accessible_for_diff(&id).unwrap());
    assert!(
        manager
            .is_session_accessible_for_diff(&recent.pty_id)
            .unwrap()
    );
    sleep(Duration::from_millis(1050)).await;
    assert!(
        !manager
            .is_session_accessible_for_diff(&recent.pty_id)
            .unwrap()
    );
}

#[tokio::test]
async fn managed_system_pi_isolates_install_and_sweeps_only_abandoned_mirrors() {
    let f = Fixture::new(|config, root| {
        let agent = root.join(".pi/agent");
        let bin = agent.join("bin");
        let package =
            agent.join("install/releases/1.11.0/node_modules/@earendil-works/pi-coding-agent");
        fs::create_dir_all(&package).unwrap();
        fs::create_dir_all(&bin).unwrap();
        fs::write(agent.join("auth.json"), "{}").unwrap();
        fs::write(agent.join("install/current-version"), "1.11.0\n").unwrap();
        fs::write(package.join("package.json"), "{}").unwrap();
        fs::write(
            bin.join("pi-launcher.js"),
            r#"
            const fs = require('node:fs'), path = require('node:path');
            const pkg = process.env.PI_PACKAGE_DIR, dir = process.env.PI_CODING_AGENT_DIR;
            if (pkg !== path.join(dir,'package') || !fs.existsSync(path.join(pkg,'package.json'))) {
                fs.mkdirSync(path.join(__dirname,'../install/update.lock'));
                process.exit(1);
            }
            fs.writeFileSync(path.join(pkg,'package.json'),'edited');
            fs.writeFileSync('path.txt', dir);
            console.log('managed-ready');
            setTimeout(()=>{},60000);
        "#,
        )
        .unwrap();
        #[cfg(windows)]
        let program = bin.join("pi.cmd");
        #[cfg(windows)]
        fs::write(&program, "@node \"%~dp0pi-launcher.js\" %*\r\n").unwrap();
        #[cfg(unix)]
        let program = bin.join("pi");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::write(
                &program,
                "#!/bin/sh\nexec node \"$(dirname \"$0\")/pi-launcher.js\" \"$@\"\n",
            )
            .unwrap();
            fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let pi = &mut config.agents.system_pi;
        pi.enabled = true;
        pi.tui_command = Some(program.to_str().unwrap().into());
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        pi.extra_env
            .insert(key.into(), root.to_str().unwrap().into());
        for name in ["tui-old", "session-crashed"] {
            let path = root.join("runtimes/pi/system-mirror").join(name);
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join("auth.json"), "{}").unwrap();
            if name == "session-crashed" {
                fs::File::create(path.join(".lease.lock")).unwrap();
            }
        }
    });
    let root = f.dir.path();
    let base = root.join("runtimes/pi/system-mirror");
    assert_eq!(fs::read_dir(&base).unwrap().count(), 0);
    let mut req = f.request("");
    req.session_kind = PtySessionKind::AgentTuiWorker {
        adapter: AdapterKind::SystemPi,
        model: None,
        effort: None,
        extra_args: vec![],
    };
    let first = f.manager.spawn(req.clone(), "A").await.unwrap().pty_id;
    f.until(&first, "managed-ready").await;
    let copy = PathBuf::from(fs::read_to_string(root.join("path.txt")).unwrap());
    assert!(copy.starts_with(&base));
    assert!(copy.join(".lease.lock").exists());
    let second = f.manager.spawn(req, "B").await.unwrap().pty_id;
    f.until(&second, "managed-ready").await;
    f.manager.kill(&second).await.unwrap();
    assert!(copy.join("auth.json").exists());
    f.manager.kill(&first).await.unwrap();
    assert!(!copy.exists());
    let install = root.join(".pi/agent/install");
    assert!(!install.join("update.lock").exists());
    assert_eq!(
        fs::read(
            install
                .join("releases/1.11.0/node_modules/@earendil-works/pi-coding-agent/package.json")
        )
        .unwrap(),
        b"{}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn kill_reaps_background_group_holding_the_slave() {
    let f = Fixture::new(|config, _| config.agents.codex.tui_command = Some("/bin/bash".into()));
    let mut req = f.request("");
    let PtySessionKind::AgentTuiWorker { extra_args, .. } = &mut req.session_kind else {
        unreachable!()
    };
    *extra_args = vec![
        "-c".into(),
        r#"
        set -m
        /bin/sh -c 'trap "" HUP; echo "job=$$!"; exec sleep 60' &
        wait
    "#
        .into(),
    ];
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    let output = f.until(&id, "!").await;
    let pid: u32 = output
        .split_once("job=")
        .unwrap()
        .1
        .split_once('!')
        .unwrap()
        .0
        .parse()
        .unwrap();
    use nix::unistd::{Pid, getpgid, getsid};
    let job = Pid::from_raw(pid as i32);
    assert_eq!(getpgid(Some(job)).unwrap(), job);
    assert_ne!(getsid(Some(job)).unwrap(), job);
    timeout(Duration::from_secs(1), f.manager.kill(&id))
        .await
        .unwrap()
        .unwrap();
    timeout(Duration::from_secs(1), async {
        while alive(pid) {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn kill_finishes_even_when_another_session_keeps_the_slave_open() {
    use nix::{
        sys::signal::{Signal, kill},
        unistd::{Pid, getsid},
    };
    let f = Fixture::new(|_, _| {});
    let req = f.request(
        r#"
        require('node:child_process').spawn(process.execPath, ['-e',
            "console.log('sid='+process.pid+'!');setTimeout(()=>{},30000)"
        ], {detached:true,stdio:'inherit'});
    "#,
    );
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    let output = f.until(&id, "!").await;
    let pid = Pid::from_raw(
        output
            .split_once("sid=")
            .unwrap()
            .1
            .split_once('!')
            .unwrap()
            .0
            .parse()
            .unwrap(),
    );
    assert_eq!(getsid(Some(pid)).unwrap(), pid);
    let result = timeout(Duration::from_secs(1), f.manager.kill(&id)).await;
    kill(pid, Signal::SIGKILL).unwrap();
    result.unwrap().unwrap();
}

#[tokio::test]
async fn omp_native_tui_uses_thinking_and_round_trips_the_stored_slot() {
    let f = Fixture::new(|config, _| {
        let slot = &mut config.agents.omp;
        slot.enabled = true;
        slot.binary_path = Some("node".into());
        slot.tui_extra_args = vec![
            "-e".into(),
            // Frame the complete argv separately from ConPTY's startup and cursor sequences.
            "console.log('argv='+JSON.stringify(process.argv.slice(1))+'!'); setInterval(()=>{},1000)"
                .into(),
            "--".into(),
        ];
    });
    let mut req = f.request("");
    req.session_kind = PtySessionKind::AgentTuiWorker {
        adapter: AdapterKind::Omp,
        model: Some("lab/model".into()),
        effort: Some("high".into()),
        extra_args: vec!["end".into()],
    };
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    let output = f.until(&id, "]!").await;
    let (_, args) = output.split_once("argv=").unwrap();
    assert_eq!(
        args.split_once('!').unwrap().0,
        format!(
            r#"["--no-session","--model","lab/model","--thinking","high","--skill","{}","end"]"#,
            f.dir
                .path()
                .canonicalize()
                .unwrap()
                .join("runtimes/session-skills")
                .join(&id.0)
                .display()
                .to_string()
                .replace('\\', r"\\")
        )
    );
    assert_eq!(
        f.storage
            .get_pty_session(&id)
            .unwrap()
            .unwrap()
            .session_kind,
        PtySessionType::AgentTuiWorker(AdapterKind::Omp)
    );
    f.manager.kill(&id).await.unwrap();
}

#[tokio::test]
async fn remove_requires_force_and_reaps_before_forgetting() {
    let f = Fixture::new(|_, _| {});
    let req = f.request("console.log('pid='+process.pid+'!'); setTimeout(()=>{},60000)");
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    let text = f.until(&id, "!").await;
    let pid = text
        .split_once("pid=")
        .unwrap()
        .1
        .split_once('!')
        .unwrap()
        .0
        .parse()
        .unwrap();
    assert!(matches!(
        f.manager.remove(&id, false).await,
        Err(PtyError::Running)
    ));
    assert!(alive(pid));
    assert!(f.manager.remove(&id, true).await.unwrap().removed);
    assert!(!alive(pid));
    assert_eq!(f.registry.active_session_count(), 0);
    assert!(f.storage.get_pty_session(&id).unwrap().is_none());
    assert!(!f.manager.remove(&id, true).await.unwrap().removed);
}

#[tokio::test]
async fn remove_exited_is_idempotent_even_with_immediate_retention_cleanup() {
    for retention in [3600, 0] {
        let f = Fixture::new(|cfg, _| cfg.terminal_and_surface.exited_retention_secs = retention);
        let mut exits = f.manager.subscribe_exits();
        let id = f
            .manager
            .spawn(f.request("process.exit(3)"), "A")
            .await
            .unwrap()
            .pty_id;
        assert_eq!(
            timeout(Duration::from_secs(5), exits.recv())
                .await
                .unwrap()
                .unwrap()
                .exit_code,
            Some(3)
        );
        let (a, b) = tokio::join!(f.manager.remove(&id, false), f.manager.remove(&id, false));
        let removed = [a.unwrap().removed, b.unwrap().removed];
        assert!(!removed[0] || !removed[1]);
        if retention > 0 {
            assert!(removed.contains(&true));
        }
        assert!(
            f.manager
                .list(PtyListParams {
                    target_node_id: NodeId("local".into()),
                    project_id: None,
                    running_only: None
                })
                .await
                .unwrap()
                .is_empty()
        );
        assert!(f.storage.get_pty_session(&id).unwrap().is_none());
    }
}

#[tokio::test]
async fn handoff_private_brief_lives_only_with_the_tui() {
    let f = Fixture::new(|c, _| {
        c.agents.codex.tui_extra_args = vec![
            "-e".into(),
            "console.log(process.argv.slice(1)); setInterval(()=>{},1000)".into(),
        ];
    });
    let repo = f.dir.path().join("project");
    git2::Repository::init(&repo).unwrap();
    let mut request = f.request("");
    request.cwd = Some(repo.to_string_lossy().into());
    let PtySessionKind::AgentTuiWorker { extra_args, .. } = &mut request.session_kind else {
        unreachable!()
    };
    extra_args.clear();
    let (session, relative) = f
        .manager
        .spawn_handoff(request.clone(), "approved brief".into())
        .await
        .unwrap();
    let path = f.dir.path().join(&relative);
    assert_eq!(path.parent().unwrap(), f.dir.path().join("handoff-briefs"));
    assert_eq!(fs::read_to_string(&path).unwrap(), "approved brief");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let out = f.until(&session.pty_id, ".md").await;
    let skills = f
        .dir
        .path()
        .join("runtimes/session-skills")
        .join(&session.pty_id.0);
    for name in [
        "hitch-cli",
        "hitch-bots",
        "hitch-rooms",
        "hitch-tickets",
        "hitch-orchestration",
    ] {
        assert!(
            fs::read_to_string(skills.join(name).join("SKILL.md"))
                .unwrap()
                .contains(&format!("name: {name}"))
        );
    }
    assert!(out.contains("session-skills"));
    assert!(!out.contains("approved brief"));
    assert_eq!(session.session_kind, request.session_kind);
    assert_eq!(
        f.storage
            .get_pty_session(&session.pty_id)
            .unwrap()
            .unwrap()
            .command_line,
        "node"
    );
    f.manager.kill(&session.pty_id).await.unwrap();
    assert!(!skills.exists());
    assert!(!path.exists());
    request.cwd = Some(f.dir.path().to_string_lossy().into());
    assert!(
        f.manager
            .spawn_handoff(request, "private".into())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn handoff_refuses_custom_acp_without_tui() {
    let f = Fixture::new(|c, _| {
        c.agents
            .custom_acp
            .push(hitchd_acp::config::CustomAcpSlotConfig {
                slot_id: "test".into(),
                label: "Test".into(),
                enabled: true,
                command: "node".into(),
                args: vec![],
                extra_env: Default::default(),
                opens_as: Default::default(),
                default_provider: None,
                default_model: None,
                default_effort: None,
                tui_command: None,
                tui_extra_args: vec![],
            })
    });
    let mut req = f.request("");
    let root = tempfile::tempdir().unwrap();
    req.cwd = Some(root.path().to_string_lossy().into());
    req.session_kind = PtySessionKind::AgentTuiWorker {
        adapter: AdapterKind::CustomAcp {
            slot_id: "test".into(),
        },
        model: None,
        effort: None,
        extra_args: vec![],
    };
    assert!(
        matches!(f.manager.spawn_handoff(req, "private".into()).await,
        Err(PtyError::Invalid(message)) if message.contains("TUI"))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn agent_tui_drops_inherited_control_credentials() {
    use hitchd_acp::process_cage::{ManagedCommandSpec, spawn_and_capture};
    if std::env::var_os("HITCH_TUI_FIXTURE").is_none() {
        let dir = tempfile::tempdir().unwrap();
        // ManagedChild itself scrubs owner tokens. Inject only into the isolated launcher fixture.
        let spec = ManagedCommandSpec::new("/usr/bin/env")
            .env("HITCH_TUI_FIXTURE", "1")
            .env("HOME", dir.path())
            .env("HITCH_HOME", dir.path())
            .args([
                "HITCH_CLI_TOKEN=fixture",
                "HITCH_WORKER_MCP_TICKET=fixture",
                "HITCH_TOOL_BROKER_TOKEN=fixture",
            ])
            .arg(std::env::current_exe().unwrap())
            .args(["--exact", "agent_tui_drops_inherited_control_credentials"]);
        let report = spawn_and_capture(spec, Duration::from_secs(20))
            .await
            .unwrap();
        let stdout = String::from_utf8_lossy(&report.stdout);
        assert!(
            report.status.success() && stdout.contains("1 passed"),
            "{stdout}"
        );
        return;
    }
    assert!(std::env::var_os("HITCH_CLI_TOKEN").is_some());
    let f = Fixture::new(|_, _| {});
    let req = f.request(
        r#"console.log(`scope ${["HITCH_CLI_TOKEN","HITCH_WORKER_MCP_TICKET","HITCH_TOOL_BROKER_TOKEN"].some(k=>k in process.env)} ${process.env.HITCH_AGENT_CONTEXT} ready`);setInterval(()=>{},1000)"#,
    );
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    let output = f.until(&id, "ready").await;
    f.manager.kill(&id).await.unwrap();
    assert!(output.contains("scope false 1 ready"), "{output}");
}
