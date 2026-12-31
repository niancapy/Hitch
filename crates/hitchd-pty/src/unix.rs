use crate::manager::Process;
use nix::{
    errno::Errno,
    libc,
    sys::signal::{Signal, killpg},
    unistd::{Pid, getpgid, getsid},
};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::{
    collections::HashSet,
    io, thread,
    time::{Duration, Instant},
};

pub(super) type Master = Box<dyn MasterPty + Send>;

pub(super) struct ProcessTree {
    sid: Pid,
    child: Box<dyn Child + Send + Sync>,
}

// portable-pty closes Rust's exec error pipe before exec, hiding a missing shebang interpreter.
fn check_interpreter(program: &std::ffi::OsStr) -> io::Result<()> {
    use std::{
        io::Read,
        os::unix::{ffi::OsStrExt, fs::PermissionsExt},
        path::Path,
    };

    // Read one byte past macOS's 512-byte shebang limit to distinguish truncation from EOF.
    let mut header = [0; 513];
    let Ok(n) = std::fs::File::open(program).and_then(|mut file| file.read(&mut header)) else {
        return Ok(()); // Execute-only files need not be readable.
    };
    let first = header[..n]
        .split(|b| matches!(b, b'\r' | b'\n'))
        .next()
        .unwrap();
    let Some(line) = first.strip_prefix(b"#!") else {
        return Ok(());
    };
    let mut words = line.split(|b| matches!(b, b' ' | b'\t'));
    let Some(name) = words.find(|s| !s.is_empty()) else {
        return Ok(());
    };
    if first.len() == header.len() && words.next().is_none() {
        return Ok(());
    }
    let interpreter = Path::new(std::ffi::OsStr::from_bytes(name));
    if interpreter.is_absolute() {
        let meta = interpreter.metadata()?;
        if !meta.is_file() || meta.permissions().mode() & 0o111 == 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    Ok(())
}

pub(super) fn open(command: CommandBuilder, size: PtySize) -> io::Result<(Master, Process)> {
    check_interpreter(&command.get_argv()[0])?;
    let pair = native_pty_system()
        .openpty(size)
        .map_err(io::Error::other)?;
    // Both duplicated descriptors share the master's file status flags.
    let fd = pair
        .master
        .as_raw_fd()
        .ok_or_else(|| io::Error::other("missing PTY fd"))?;
    unsafe {
        let flags = Errno::result(libc::fcntl(fd, libc::F_GETFL))?;
        Errno::result(libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK))?;
    }
    #[cfg(target_os = "macos")]
    let reader = {
        use std::os::fd::BorrowedFd;
        let master = unsafe { BorrowedFd::borrow_raw(fd) };
        std::fs::File::from(master.try_clone_to_owned()?)
    };
    #[cfg(not(target_os = "macos"))]
    let reader = pair.master.try_clone_reader().map_err(io::Error::other)?;
    let writer = pair.master.take_writer().map_err(io::Error::other)?;
    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|err| err.downcast::<io::Error>().unwrap_or_else(io::Error::other))?;
    let Some(pid) = child.process_id() else {
        child.kill()?;
        child.wait()?;
        return Err(io::Error::other("missing PTY PID"));
    };
    // portable-pty calls setsid() before exec.
    let tree = ProcessTree {
        sid: Pid::from_raw(pid as i32),
        child,
    };
    Ok((
        pair.master,
        Process {
            tree,
            reader,
            writer,
        },
    ))
}

#[cfg(target_os = "macos")]
pub(super) fn wait_readable(reader: &std::fs::File, timeout: Duration) -> io::Result<()> {
    // Darwin's small PTY queue can empty many times per frame.
    use std::os::fd::AsRawFd;
    let mut fd = libc::pollfd {
        fd: reader.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    if unsafe { libc::poll(&raw mut fd, 1, timeout.as_millis() as i32) } < 0 {
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn process_ids() -> io::Result<Vec<i32>> {
    let mut pids = Vec::new();
    for entry in std::fs::read_dir("/proc")? {
        if let Ok(pid) = entry?.file_name().to_string_lossy().parse() {
            pids.push(pid);
        }
    }
    Ok(pids)
}

#[cfg(target_os = "macos")]
fn process_ids() -> io::Result<Vec<i32>> {
    let count = Errno::result(unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) })?;
    let mut pids = vec![0i32; count as usize + 64];
    let used = Errno::result(unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr().cast(),
            size_of_val(pids.as_slice()) as i32,
        )
    })?;
    pids.truncate(used as usize);
    Ok(pids)
}

impl ProcessTree {
    pub fn exited(&mut self) -> io::Result<bool> {
        Ok(self.child.try_wait()?.is_some())
    }

    fn session_groups(&self, master: &Master) -> io::Result<HashSet<Pid>> {
        let mut groups = HashSet::from([self.sid]);
        if let Some(foreground) = master.process_group_leader() {
            groups.insert(Pid::from_raw(foreground));
        }
        for pid in process_ids()? {
            let pid = Pid::from_raw(pid);
            if let Ok(group) = getpgid(Some(pid)) {
                if getsid(Some(pid)) == Ok(self.sid) {
                    groups.insert(group);
                }
            }
        }
        Ok(groups)
    }

    fn stop(&mut self, master: &Master) -> io::Result<()> {
        let groups = self.session_groups(master)?;
        for &group in &groups {
            signal(group, Some(Signal::SIGHUP))?;
        }
        let deadline = Instant::now() + Duration::from_millis(150);
        while Instant::now() < deadline {
            self.child.try_wait()?;
            let mut alive = false;
            for &group in &groups {
                alive |= signal(group, None)?;
            }
            if !alive {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        // A HUP handler can fork another background job during the grace period.
        for group in self.session_groups(master)? {
            signal(group, Some(Signal::SIGKILL))?;
        }
        Ok(())
    }

    pub fn terminate(mut self, master: &Master) -> io::Result<i32> {
        let stopped = self.stop(master);
        if stopped.is_err() {
            signal(self.sid, Some(Signal::SIGKILL))?;
            if let Some(group) = master.process_group_leader() {
                signal(Pid::from_raw(group), Some(Signal::SIGKILL))?;
            }
        }
        let status = self.child.wait()?;
        stopped?;
        Ok(status.exit_code() as i32)
    }
}

#[cfg(target_os = "macos")]
#[path = "../../macos_process_group.rs"]
mod macos_process_group;

fn signal(group: Pid, signal: Option<Signal>) -> io::Result<bool> {
    match killpg(group, signal) {
        Ok(()) => Ok(true),
        Err(Errno::ESRCH) => Ok(false),
        #[cfg(target_os = "macos")]
        Err(Errno::EPERM) if macos_process_group::exited(group) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

#[test]
fn shebang_checks_only_the_first_line_and_requires_an_executable_file() {
    use std::{fs, os::unix::fs::PermissionsExt};

    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("script");
    let check = |header: &str| {
        fs::write(&script, header).unwrap();
        check_interpreter(script.as_os_str()).map_err(|err| err.kind())
    };
    assert_eq!(check("#!\n/missing-interpreter\n"), Ok(()));
    assert_eq!(check("#! \t\r/missing-interpreter\n"), Ok(()));
    assert_eq!(check("#! \t/bin/sh -e\r\n"), Ok(()));
    assert_eq!(check(&format!("#!{}/bin/sh\n", "/.".repeat(127))), Ok(()));
    assert_eq!(check(&format!("#!{}/bin/sh\n", "/.".repeat(256))), Ok(()));
    assert_eq!(
        check(&format!("#!/missing-interpreter {}\n", "x".repeat(600))),
        Err(io::ErrorKind::NotFound)
    );
    assert_eq!(
        check(&format!("#!{}/missing-interpreter", "/.".repeat(127))),
        Err(io::ErrorKind::NotFound)
    );
    assert_eq!(
        check("#!/missing-interpreter"),
        Err(io::ErrorKind::NotFound)
    );
    assert_eq!(check("#!/\n"), Err(io::ErrorKind::PermissionDenied));
    fs::set_permissions(&script, fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(
        check(&format!("#!{}\n", script.display())),
        Err(io::ErrorKind::PermissionDenied)
    );
}
