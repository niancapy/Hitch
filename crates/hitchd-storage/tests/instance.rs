use command_group::{CommandGroup, GroupChild};
use hitchd_storage::{SecretRedactor, Storage, StorageError};
use std::fs;
use std::path::PathBuf;
use std::process::{self, Command};
use std::time::{Duration, Instant};
use tempfile::tempdir;

#[test]
fn same_process_lock() {
    let dir = tempdir().unwrap();
    let open = || Storage::open(dir.path(), SecretRedactor::default());
    let first = open().unwrap();
    let path = dir.path().join("state.sqlite.lock");

    let Err(StorageError::InstanceAlreadyLocked {
        lock_path,
        holder_pid,
    }) = open()
    else {
        panic!("expected lock contention");
    };
    assert_eq!(lock_path, path);
    #[cfg(unix)]
    assert_eq!(holder_pid, Some(process::id()));
    #[cfg(windows)]
    if let Some(pid) = holder_pid {
        assert_eq!(pid, process::id());
    }
    drop(first);
    assert_eq!(
        fs::read_to_string(path).unwrap().trim(),
        process::id().to_string()
    );
    open().unwrap();
}

// Test-only process owner until hitchd-acp provides ManagedChild.
struct ManagedChild(GroupChild);

impl Drop for ManagedChild {
    fn drop(&mut self) {
        if self.0.try_wait().unwrap().is_none() {
            self.0.kill().unwrap();
            self.0.wait().unwrap();
        }
    }
}

#[test]
fn cross_process_lock() {
    const CHILD_DIR: &str = "HITCH_TEST_LOCK_DIR";
    let deadline = Instant::now() + Duration::from_secs(15);
    if let Some(path) = std::env::var_os(CHILD_DIR) {
        let dir = PathBuf::from(path);
        let _storage = Storage::open(&dir, SecretRedactor::default()).unwrap();
        fs::write(dir.join("ready"), []).unwrap();
        while !dir.join("release").exists() {
            assert!(Instant::now() < deadline, "parent did not release child");
            std::thread::sleep(Duration::from_millis(10));
        }
        return;
    }

    let dir = tempdir().unwrap();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "cross_process_lock"])
        .env(CHILD_DIR, dir.path());
    let mut group = command.group();
    #[cfg(windows)]
    group.creation_flags(0x0800_0000).kill_on_drop(true);
    let mut child = ManagedChild(group.spawn().unwrap());
    while !dir.path().join("ready").exists() {
        assert!(
            child.0.try_wait().unwrap().is_none(),
            "lock helper exited early"
        );
        assert!(Instant::now() < deadline, "lock helper timed out");
        std::thread::sleep(Duration::from_millis(10));
    }

    let open = || Storage::open(dir.path(), SecretRedactor::default());
    let start = Instant::now();
    let Err(StorageError::InstanceAlreadyLocked { holder_pid, .. }) = open() else {
        panic!("child's lock was bypassed");
    };
    assert!(start.elapsed() < Duration::from_secs(2));
    #[cfg(unix)]
    assert_eq!(holder_pid, Some(child.0.id()));
    #[cfg(windows)]
    if let Some(pid) = holder_pid {
        assert_eq!(pid, child.0.id());
    }
    fs::write(dir.path().join("release"), []).unwrap();
    loop {
        if let Some(status) = child.0.try_wait().unwrap() {
            assert!(status.success());
            break;
        }
        assert!(Instant::now() < deadline, "lock helper failed to exit");
        std::thread::sleep(Duration::from_millis(10));
    }
    open().unwrap();
}
