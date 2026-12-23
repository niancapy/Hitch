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
        "slot-arg\n--model\ntest-model\n--thinking\nmedium\nrequest-arg"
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
    let f = Fixture::new(|config, _| config.terminal_and_surface.scrollback_ring_bytes = 32);
    let mut exits = f.manager.subscribe_exits();
    let req = f.request("console.log('x'.repeat(60)+'ready');setTimeout(()=>{},60000)");
    let id = f.manager.spawn(req, "A").await.unwrap().pty_id;
    f.until(&id, "ready").await;
    let stream = f.attach(&id, "B", 0).await;
    assert_eq!(stream.snapshot_bytes.len(), 32);
    assert!(stream.current_byte_offset > 32);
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
