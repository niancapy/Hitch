#![cfg(windows)]

use hitchd_acp::{
    config::{HitchHomePaths, NodeLocalConfig},
    registry::NodeAgentRegistry,
};
use hitchd_protocol::{AdapterKind, NodeId, PtySessionKind, PtySpawnRequest};
use hitchd_pty::{PtyError, PtySessionManager};
use hitchd_storage::{SecretRedactor, Storage};
use std::{
    fs,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::Arc,
    time::Duration,
};
use tokio::time::{sleep, timeout};
use windows_sys::Win32::{
    Foundation::{INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        Console::{GetConsoleMode, GetConsoleWindow, GetStdHandle, STD_OUTPUT_HANDLE},
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
        },
        Threading::{
            GetCurrentProcess, GetProcessHandleCount, OpenProcess, PROCESS_SYNCHRONIZE,
            WaitForSingleObject,
        },
    },
    UI::WindowsAndMessaging::IsWindowVisible,
};

// This integration binary runs alone so other tests cannot skew process-wide counts.
fn resources() -> (u32, usize) {
    unsafe {
        let mut handles = 0;
        assert_ne!(GetProcessHandleCount(GetCurrentProcess(), &mut handles), 0);
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        assert_ne!(snapshot, INVALID_HANDLE_VALUE);
        let _snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        assert_ne!(Thread32First(snapshot, &mut entry), 0);
        let mut threads = 0;
        loop {
            if entry.th32OwnerProcessID == std::process::id() {
                threads += 1;
            }
            if Thread32Next(snapshot, &mut entry) == 0 {
                break;
            }
        }
        (handles, threads)
    }
}

#[tokio::test]
async fn early_descendant_has_hidden_console_and_no_resources_leak() {
    if std::env::var_os("PTY_TEST_DESCENDANT").is_some() {
        unsafe {
            let mut mode = 0;
            assert_ne!(
                GetConsoleMode(GetStdHandle(STD_OUTPUT_HANDLE), &mut mode),
                0
            );
            assert_eq!(IsWindowVisible(GetConsoleWindow()), 0);
        }
        fs::write("child.tmp", std::process::id().to_string()).unwrap();
        fs::rename("child.tmp", "ready").unwrap();
        sleep(Duration::from_secs(60)).await;
        return;
    }

    let root = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(root.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    let slot = &mut config.agents.codex;
    slot.enabled = true;
    slot.extra_env.insert("=Z:".into(), r"Z:\".into());
    slot.tui_command = Some("node".into());
    slot.extra_env.insert(
        "PTY_TEST_DESCENDANT".into(),
        std::env::current_exe().unwrap().to_str().unwrap().into(),
    );
    let script = r#"
        require('node:child_process').spawn(process.env.PTY_TEST_DESCENDANT,
            ['--nocapture'], {stdio: 'inherit'});
    "#;
    let req = PtySpawnRequest {
        target_node_id: NodeId(config.node_id.clone()),
        session_kind: PtySessionKind::AgentTuiWorker {
            adapter: AdapterKind::Codex,
            model: None,
            effort: None,
            extra_args: vec!["-e".into(), script.into()],
        },
        cwd: Some(root.path().to_str().unwrap().into()),
        initial_cols: 80,
        initial_rows: 24,
        title: None,
        project_id: None,
        mount_id: None,
        issue_id: None,
        create_new_worktree: false,
    };
    let registry = Arc::new(NodeAgentRegistry::new(home.clone(), config));
    let storage = Arc::new(Storage::open(root.path(), SecretRedactor::default()).unwrap());
    let manager = PtySessionManager::new(home, registry, storage);
    let bad = root.path().join("bad.exe");
    fs::write(&bad, b"invalid executable").unwrap();
    let mut invalid = req.clone();
    invalid.session_kind = PtySessionKind::PlainShell {
        shell_override: Some(bad.to_str().unwrap().into()),
    };
    let ready = root.path().join("ready");
    let mut baseline = None;
    for round in 0..10 {
        assert!(matches!(
            manager.spawn(invalid.clone(), "A").await,
            Err(PtyError::Io(_))
        ));
        let id = manager.spawn(req.clone(), "A").await.unwrap().pty_id;
        timeout(Duration::from_secs(5), async {
            while !ready.exists() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let pid = fs::read_to_string(&ready).unwrap().parse().unwrap();
        fs::remove_file(&ready).unwrap();
        let child = unsafe {
            let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            assert!(!handle.is_null());
            assert_eq!(WaitForSingleObject(handle, 0), WAIT_TIMEOUT);
            OwnedHandle::from_raw_handle(handle)
        };
        timeout(Duration::from_secs(2), manager.kill(&id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            unsafe { WaitForSingleObject(child.as_raw_handle(), 1000) },
            WAIT_OBJECT_0
        );
        drop(child);
        // Warm up both blocking pool threads before measuring steady-state counts.
        if round < 2 {
            continue;
        }
        let (handles, threads) = resources();
        let (initial_handles, initial_threads) = *baseline.get_or_insert((handles, threads));
        assert!(
            handles <= initial_handles,
            "handles {initial_handles} -> {handles}"
        );
        assert!(
            threads <= initial_threads,
            "threads {initial_threads} -> {threads}"
        );
    }
}
