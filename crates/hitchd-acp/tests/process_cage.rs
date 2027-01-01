use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use hitchd_acp::probe::{DefaultProbeRunner, ProbeCommandRunner, ProbeProgram};
use hitchd_acp::process_cage::{
    ManagedChild, ManagedCommandSpec, OsSandboxPolicy, ProcessCageError, StdioMode,
    build_bwrap_command, effective_windows_creation_flags, spawn_and_capture,
};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::time::{sleep, timeout};

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    // A terminated process object can still exist while another handle is open.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(ERROR_INVALID_PARAMETER as i32)
            );
            return false;
        }
        let process = OwnedHandle::from_raw_handle(handle);
        match WaitForSingleObject(process.as_raw_handle(), 0) {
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
        Err(err) => panic!("pid {pid}: {err}"),
    }
}

async fn tree() -> (ManagedChild, u32, u32) {
    let script = r#"
        const child = require('node:child_process').spawn(
            process.execPath, ['-e', 'setTimeout(() => {}, 60000)'],
            {stdio: 'ignore', windowsHide: true}
        );
        child.on('spawn', () => console.log(child.pid));
    "#;
    let mut child =
        ManagedChild::spawn(ManagedCommandSpec::new("node").args(["-e", script])).unwrap();
    let parent = child.pid().unwrap();
    let mut lines = BufReader::new(child.take_stdout().unwrap()).lines();
    let pid = timeout(Duration::from_secs(5), lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let grandchild = pid.parse().unwrap();
    assert_ne!(parent, grandchild);
    assert!(alive(parent) && alive(grandchild));
    eprintln!("alive parent={parent} grandchild={grandchild}");
    (child, parent, grandchild)
}

async fn assert_gone(action: &str, start: Instant, parent: u32, grandchild: u32) {
    while alive(parent) || alive(grandchild) {
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "{action}: parent={parent} alive={} grandchild={grandchild} alive={}",
            alive(parent),
            alive(grandchild)
        );
        sleep(Duration::from_millis(10)).await;
    }
    assert!(start.elapsed() < Duration::from_secs(2));
    eprintln!(
        "{action}: exited parent={parent} grandchild={grandchild} elapsed={:?}",
        start.elapsed()
    );
}

#[tokio::test]
async fn terminate_tree() {
    let (mut child, parent, grandchild) = tree().await;
    let start = Instant::now();
    timeout(Duration::from_secs(2), child.terminate())
        .await
        .unwrap()
        .unwrap();
    assert!(child.try_wait().unwrap().is_some());
    assert_gone("terminate", start, parent, grandchild).await;
}

#[tokio::test]
async fn drop_tree() {
    let (child, parent, grandchild) = tree().await;
    let start = Instant::now();
    drop(child);
    assert_gone("drop", start, parent, grandchild).await;
}

#[tokio::test]
async fn timeout_tree() {
    let (child, parent, grandchild) = tree().await;
    let start = Instant::now();
    let limit = Duration::from_millis(250);
    let result = child.wait_with_output_timeout(limit).await;
    assert!(matches!(result, Err(ProcessCageError::Timeout(t)) if t == limit));
    assert!(start.elapsed() >= limit);
    assert_gone("timeout", start, parent, grandchild).await;
}

#[tokio::test]
async fn probe_timeout_kills_tree() {
    let dir = tempfile::tempdir().unwrap();
    let pids = dir.path().join("pids.json");
    let script = r#"
        // Avoid Node's own Windows job so only the probe runner owns the tree.
        const child = require('node:child_process').spawn(
            process.execPath, ['-e', 'setTimeout(() => {}, 6000)'],
            {stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32'}
        );
        require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));
    "#;
    let node = which::which("node").unwrap();
    let program = ProbeProgram {
        path: &node,
        isolated_agent_dir: None,
        path_env: None,
    };
    let result = DefaultProbeRunner
        .run(
            program,
            &["-e", script, pids.to_str().unwrap()],
            Duration::from_secs(1),
        )
        .await;
    assert!(matches!(result, Err(error) if error.kind() == std::io::ErrorKind::TimedOut));
    let [parent, grandchild]: [u32; 2] =
        serde_json::from_slice(&std::fs::read(pids).unwrap()).unwrap();
    assert_gone("probe timeout", Instant::now(), parent, grandchild).await;
}

#[cfg(unix)]
#[tokio::test]
async fn sigkill_of_owner_reaps_term_ignoring_group() {
    use nix::{
        sys::signal::{Signal, kill},
        unistd::Pid,
    };
    const OWNER: &str = "HITCH_TEST_CAGE_OWNER";
    if std::env::var_os(OWNER).is_some() {
        let spec = ManagedCommandSpec::new("sh")
            .args(["-c", "trap '' TERM; sleep 60 & echo $$ $!; wait"])
            .graceful_shutdown_timeout(Duration::from_millis(100));
        let mut child = ManagedChild::spawn(spec).unwrap();
        let mut lines = BufReader::new(child.take_stdout().unwrap()).lines();
        println!("tree {}", lines.next_line().await.unwrap().unwrap());
        child.wait().await.unwrap();
        return;
    }
    let spec = ManagedCommandSpec::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "sigkill_of_owner_reaps_term_ignoring_group",
            "--nocapture",
        ])
        .env(OWNER, "1");
    let mut owner = ManagedChild::spawn(spec).unwrap();
    let mut lines = BufReader::new(owner.take_stdout().unwrap()).lines();
    let (parent, grandchild) = timeout(Duration::from_secs(5), async {
        loop {
            let line = lines.next_line().await.unwrap().unwrap();
            if let Some(pids) = line.strip_prefix("tree ") {
                let (parent, grandchild) = pids.split_once(' ').unwrap();
                break (parent.parse().unwrap(), grandchild.parse().unwrap());
            }
        }
    })
    .await
    .unwrap();
    assert!(alive(parent) && alive(grandchild));
    let start = Instant::now();
    kill(Pid::from_raw(owner.pid().unwrap() as i32), Signal::SIGKILL).unwrap();
    assert!(!owner.wait().await.unwrap().success());
    assert_gone("owner SIGKILL", start, parent, grandchild).await;
    assert!(start.elapsed() >= Duration::from_millis(100));
}

#[cfg(unix)]
#[tokio::test]
async fn terminate_escalates_when_sigterm_is_ignored() {
    use std::os::unix::process::ExitStatusExt;
    let grace = Duration::from_millis(100);
    let spec = ManagedCommandSpec::new("sh")
        .args(["-c", "trap '' TERM; echo ready; exec sleep 60"])
        .graceful_shutdown_timeout(grace);
    let mut child = ManagedChild::spawn(spec).unwrap();
    let mut lines = BufReader::new(child.take_stdout().unwrap()).lines();
    assert_eq!(lines.next_line().await.unwrap().as_deref(), Some("ready"));
    let start = Instant::now();
    timeout(Duration::from_secs(2), child.terminate())
        .await
        .unwrap()
        .unwrap();
    assert!(start.elapsed() >= grace);
    assert_eq!(
        child.wait().await.unwrap().signal(),
        Some(nix::libc::SIGKILL)
    );
}

#[tokio::test]
async fn leader_exit_closes_inherited_pipes() {
    let spec = ManagedCommandSpec::new("node").args([
        "-e",
        r#"
        const child = require('node:child_process').spawn(
            process.execPath, ['-e', 'setTimeout(() => {}, 60000)'],
            {stdio: 'inherit', windowsHide: true}
        );
        console.log(child.pid);
        child.unref();
    "#,
    ]);
    let child = ManagedChild::spawn(spec).unwrap();
    let parent = child.pid().unwrap();
    let output = timeout(Duration::from_secs(5), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(output.status.success());
    let grandchild = String::from_utf8(output.stdout)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_gone("leader exit", Instant::now(), parent, grandchild).await;
}

#[test]
fn background_by_default() {
    let spec = ManagedCommandSpec::new("node");
    assert!(!spec.allow_gui_window);
    assert_eq!(effective_windows_creation_flags(false), 0x0800_0000);
    assert_eq!(effective_windows_creation_flags(true), 0);
    assert_eq!(spec.graceful_shutdown_timeout, Duration::from_secs(3));
    assert_eq!(
        [spec.stdin, spec.stdout, spec.stderr],
        [StdioMode::Piped; 3]
    );
}

#[tokio::test]
async fn capture_env_and_both_full_pipes() {
    let spec = ManagedCommandSpec::new("node")
        .args([
            "-e",
            r#"
        const { PYTHONUTF8, PYTHONIOENCODING, LANG, HITCH_REMOVED } = process.env;
        process.stdout.write([PYTHONUTF8, PYTHONIOENCODING, LANG, String(HITCH_REMOVED)].join(','));
        process.stderr.write('e'.repeat(262144));
        process.stdout.write('s'.repeat(262144));
    "#,
        ])
        .env("LANG", "caller")
        .env("HITCH_REMOVED", "value")
        .env_remove("HITCH_REMOVED");
    let output = spawn_and_capture(spec, Duration::from_secs(5))
        .await
        .unwrap();
    assert!(output.status.success());
    let prefix = b"1,utf-8,caller,undefined";
    assert!(output.stdout.starts_with(prefix));
    assert_eq!(output.stdout.len(), prefix.len() + 262144);
    assert_eq!(output.stderr.len(), 262144);
}

#[test]
fn bwrap_preserves_argument_boundaries_and_mount_modes() {
    let (program, args) = build_bwrap_command(
        Path::new("/usr/bin/node").as_os_str(),
        &["--bind".into(), "a b".into()],
        Path::new("/work space"),
        &[PathBuf::from("/shared data")],
    );
    assert_eq!(program, "bwrap");
    assert!(args.contains(&OsString::from("--die-with-parent")));
    for mount in [
        ["--ro-bind", "/usr", "/usr"],
        ["--ro-bind", "/shared data", "/shared data"],
        ["--bind", "/work space", "/work space"],
    ] {
        assert!(args.windows(3).any(|w| w == mount));
    }
    assert_eq!(
        args[args.len() - 4..],
        ["--", "/usr/bin/node", "--bind", "a b"]
    );
}

#[test]
fn missing_sandbox_never_runs_command_directly() {
    let spec = ManagedCommandSpec::new("node")
        .env("PATH", "/missing-bwrap")
        .os_sandbox(OsSandboxPolicy::LinuxBubblewrap {
            workspace_root: PathBuf::from("/work"),
            extra_ro_binds: vec![],
        });
    assert!(matches!(
        ManagedChild::spawn(spec),
        Err(ProcessCageError::SandboxUnavailable)
    ));
}

#[tokio::test]
async fn cli_owner_secret_never_reaches_managed_children() {
    let result = spawn_and_capture(
        ManagedCommandSpec::new("node")
            .env("HITCH_CLI_TOKEN", "fixture")
            .args([
                "-e",
                "process.exit('HITCH_CLI_TOKEN' in process.env ? 1 : 0)",
            ]),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert!(result.status.success());
}
