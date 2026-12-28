use nix::sys::signal::{Signal, killpg};
use nix::sys::wait::{WaitStatus, waitpid};
use nix::unistd::{ForkResult, Pid, fork};
use nix::{errno::Errno, libc};
use std::os::fd::{AsRawFd, OwnedFd};
use std::sync::Arc;
use std::time::Duration;

use super::{
    Command, ManagedChild, ManagedCommandSpec, OsSandboxPolicy, ProcessCageError, io, timeout,
};
use crate::TERMINATION_SIGNALS;

pub(super) struct ParentWatch {
    pid: Pid,
    control: Arc<OwnedFd>,
}

#[cfg(all(
    not(test),
    any(
        target_os = "linux",
        target_os = "android",
        target_os = "freebsd",
        target_os = "dragonfly",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "solaris",
        target_os = "illumos",
        target_os = "hurd",
        target_os = "redox",
        target_os = "emscripten",
    )
))]
mod pipes {
    use super::*;

    pub(super) fn control_pipe() -> io::Result<(OwnedFd, OwnedFd)> {
        Ok(nix::unistd::pipe2(nix::fcntl::OFlag::O_CLOEXEC)?)
    }

    pub(super) fn spawn_group(command: &mut Command) -> io::Result<tokio::process::Child> {
        command.process_group(0).spawn()
    }
}

// Exercise the fallback in unit tests. Integration tests use the native path.
#[cfg(any(
    test,
    not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "freebsd",
        target_os = "dragonfly",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "solaris",
        target_os = "illumos",
        target_os = "hurd",
        target_os = "redox",
        target_os = "emscripten",
    ))
))]
mod pipes {
    use super::*;
    static SPAWN_LOCK: std::sync::RwLock<()> = std::sync::RwLock::new(());

    pub(super) fn control_pipe() -> io::Result<(OwnedFd, OwnedFd)> {
        use nix::fcntl::{FcntlArg, FdFlag, fcntl};
        let _guard = SPAWN_LOCK.write().unwrap();
        let (reader, writer) = nix::unistd::pipe()?;
        for fd in [&writer, &reader] {
            fcntl(fd.as_raw_fd(), FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC))?;
        }
        Ok((reader, writer))
    }

    pub(super) fn spawn_group(command: &mut Command) -> io::Result<tokio::process::Child> {
        let _guard = SPAWN_LOCK.read().unwrap();
        command.process_group(0).spawn()
    }

    #[cfg(test)]
    #[tokio::test]
    async fn concurrent_spawn_cannot_inherit_an_unsealed_pipe() {
        use std::sync::mpsc;
        let (reader, writer) = control_pipe().unwrap();
        for fd in [reader, writer] {
            let flags = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFD) };
            assert_eq!(flags, libc::FD_CLOEXEC);
        }
        // Pause a fallback pipe creator between pipe() and F_SETFD.
        let (ready, started) = mpsc::channel();
        let (done, spawned) = mpsc::channel();
        let handle = tokio::runtime::Handle::current();
        let mut child = std::thread::scope(|scope| {
            let guard = SPAWN_LOCK.write().unwrap();
            let (_reader, writer) = nix::unistd::pipe().unwrap();
            let fd = writer.as_raw_fd();
            let worker = scope.spawn(move || {
                let _runtime = handle.enter();
                let mut cmd = Command::new("sh");
                cmd.args(["-c", &format!("test ! -p /dev/fd/{fd}")]);
                ready.send(()).unwrap();
                let child = spawn_group(&mut cmd).unwrap();
                done.send(()).unwrap();
                child
            });
            started.recv().unwrap();
            let _ = spawned.recv_timeout(Duration::from_millis(200));
            drop(writer);
            drop(guard);
            worker.join().unwrap()
        });
        assert!(
            child.wait().await.unwrap().success(),
            "writer leaked through exec"
        );
    }
}

impl ParentWatch {
    fn start(command: &mut Command, grace: Duration) -> io::Result<Self> {
        let (reader, writer) = pipes::control_pipe()?;
        let (ready_read, ready_write) = pipes::control_pipe()?;
        let max_fd = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) };
        if max_fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // The fork child uses only async-signal-safe operations and never unwinds.
        let pid = match unsafe { fork() }? {
            ForkResult::Child => {
                watch_parent(reader.as_raw_fd(), ready_write.as_raw_fd(), max_fd, grace)
            }
            ForkResult::Parent { child } => child,
        };
        drop(reader);
        drop(ready_write);

        // Wait until the watcher has detached into its own session (`setsid`)
        // and closed all inherited file descriptors (including our `writer`).
        // Without this barrier, killing the owner's process group immediately
        // after spawn (e.g. a nested ManagedChild) can kill the watcher before
        // `setsid()`, stranding the child's process group.
        let mut ack = [0u8; 1];
        let ready = read_exact_raw(ready_read.as_raw_fd(), &mut ack);
        drop(ready_read);
        if ready != Ok(1) || ack[0] != 1 {
            drop(writer);
            reap_child(pid);
            return Err(io::Error::other(
                "process group watch failed to detach and initialize",
            ));
        }

        let control = Arc::new(writer);
        let registration = control.clone();
        // Publish the group before exec, even if hitchd dies during spawn. The
        // target loses its copy of the writer on exec, leaving hitchd as owner.
        unsafe {
            command.pre_exec(move || {
                let pid = libc::getpid().to_ne_bytes();
                write_all_raw(registration.as_raw_fd(), &pid).map_err(io::Error::from)?;
                Ok(())
            });
        }
        Ok(Self { pid, control })
    }

    fn stop(self) -> io::Result<()> {
        let sent = write_all_raw(self.control.as_raw_fd(), &[1]);
        drop(self.control);
        loop {
            match waitpid(self.pid, None) {
                Err(Errno::EINTR) => continue,
                Ok(WaitStatus::Exited(_, 0)) => return sent.map_err(Into::into),
                Ok(_) => return Err(io::Error::other("process group watch failed")),
                Err(error) => return Err(error.into()),
            }
        }
    }
}

fn read_exact_raw(fd: i32, buf: &mut [u8]) -> Result<usize, Errno> {
    let mut offset = 0;
    while offset < buf.len() {
        let n = unsafe { libc::read(fd, buf[offset..].as_mut_ptr().cast(), buf.len() - offset) };
        if n == 0 {
            break;
        }
        if n < 0 {
            let err = Errno::last();
            if err == Errno::EINTR {
                continue;
            }
            return Err(err);
        }
        offset += n as usize;
    }
    Ok(offset)
}

fn write_all_raw(fd: i32, buf: &[u8]) -> Result<(), Errno> {
    let mut offset = 0;
    while offset < buf.len() {
        let n = unsafe { libc::write(fd, buf[offset..].as_ptr().cast(), buf.len() - offset) };
        if n < 0 {
            let err = Errno::last();
            if err == Errno::EINTR {
                continue;
            }
            return Err(err);
        }
        if n == 0 {
            return Err(Errno::EPIPE);
        }
        offset += n as usize;
    }
    Ok(())
}

fn reap_child(pid: Pid) {
    while let Err(Errno::EINTR) = waitpid(pid, None) {}
}

fn watch_parent(reader: i32, ready_write: i32, max_fd: libc::c_long, grace: Duration) -> ! {
    // Detach from the owner's process group/session and close every inherited
    // descriptor (other control pipes, child stdio, daemon locks) before
    // acknowledging readiness to the parent.
    unsafe {
        if libc::setsid() < 0 {
            libc::_exit(1);
        }
        let mut ready = ready_write;
        if ready == 0 {
            ready = libc::dup(ready);
            if ready < 0 {
                libc::_exit(1);
            }
        }
        if reader != 0 && libc::dup2(reader, 0) < 0 {
            libc::_exit(1);
        }
        if ready != 1 && libc::dup2(ready, 1) < 0 {
            libc::_exit(1);
        }
        #[cfg(target_os = "linux")]
        let closed = libc::syscall(
            libc::SYS_close_range,
            2usize,
            u32::MAX as usize,
            0usize,
        ) == 0;
        #[cfg(not(target_os = "linux"))]
        let closed = false;
        if !closed {
            for fd in 2..max_fd {
                libc::close(fd as i32);
            }
        }
        if write_all_raw(1, &[1]).is_err() {
            libc::_exit(1);
        }
        libc::close(1);
    }

    let mut pid = [0u8; size_of::<libc::pid_t>()];
    // A failed spawn may send only the disarm byte, with no group registration.
    if read_exact_raw(0, &mut pid) == Ok(pid.len()) {
        let mut disarm = [0u8; 1];
        let disarmed = read_exact_raw(0, &mut disarm) == Ok(1) && disarm[0] == 1;
        if !disarmed {
            let raw_group = libc::pid_t::from_ne_bytes(pid);
            if raw_group <= 0 {
                unsafe { libc::_exit(1) };
            }
            let group = Pid::from_raw(raw_group);
            match killpg(group, Signal::SIGTERM) {
                Err(Errno::ESRCH) => unsafe { libc::_exit(0) },
                Err(_) => unsafe { libc::_exit(1) },
                Ok(()) => {}
            }
            let mut delay = libc::timespec {
                tv_sec: grace.as_secs() as _,
                tv_nsec: grace.subsec_nanos().into(),
            };
            unsafe {
                while libc::nanosleep(&raw const delay, &raw mut delay) < 0
                    && Errno::last() == Errno::EINTR
                {}
            }
            match killpg(group, Signal::SIGKILL) {
                Ok(()) | Err(Errno::ESRCH) => {}
                Err(_) => unsafe { libc::_exit(1) },
            }
        }
    }
    unsafe { libc::_exit(0) }
}

#[cfg(test)]
#[tokio::test]
async fn watcher_is_already_detached_in_own_session_when_start_returns() {
    let mut cmd = Command::new("true");
    let watch = ParentWatch::start(&mut cmd, Duration::from_millis(50)).unwrap();
    let owner_pgid = unsafe { libc::getpgrp() };
    let watch_pid = watch.pid.as_raw();
    let watch_pgid = unsafe { libc::getpgid(watch_pid) };
    let watch_sid = unsafe { libc::getsid(watch_pid) };
    assert_eq!(watch_pgid, watch_pid);
    assert_eq!(watch_sid, watch_pid);
    assert_ne!(watch_pgid, owner_pgid);
    drop(cmd);
    watch.stop().unwrap();
}

#[cfg(target_os = "macos")]
#[path = "../../../macos_process_group.rs"]
mod macos_process_group;

#[cfg(all(test, target_os = "macos"))]
#[tokio::test]
async fn unreaped_child_group_can_be_closed() {
    let mut child = ManagedChild::spawn(ManagedCommandSpec::new("/usr/bin/true")).unwrap();
    let pid = child.pid().unwrap();
    let mut info = std::mem::MaybeUninit::uninit();
    // Observe the exit without reaping the group leader.
    let result = unsafe {
        libc::waitid(
            libc::P_PID,
            pid,
            info.as_mut_ptr(),
            libc::WEXITED | libc::WNOWAIT,
        )
    };
    assert_eq!(result, 0);
    assert!(macos_process_group::exited(Pid::from_raw(pid as i32)));
    child.force_kill().unwrap();
    assert!(child.wait().await.unwrap().success());
}

impl ManagedChild {
    pub(super) fn launch(
        mut command: Command,
        spec: &ManagedCommandSpec,
    ) -> Result<Self, ProcessCageError> {
        let watch = ParentWatch::start(&mut command, spec.graceful_shutdown_timeout)?;
        let result = pipes::spawn_group(&mut command);
        drop(command); // Release the registration writer before waiting on a failed spawn.
        let child = match result {
            Ok(child) => child,
            Err(error) => {
                watch.stop()?;
                if error.kind() == io::ErrorKind::NotFound
                    && matches!(spec.os_sandbox, OsSandboxPolicy::LinuxBubblewrap { .. })
                {
                    return Err(ProcessCageError::SandboxUnavailable);
                }
                return Err(error.into());
            }
        };
        Ok(Self {
            pgid: child.id().map(|pid| Pid::from_raw(pid as i32)),
            watch: Some(watch),
            child,
            grace: spec.graceful_shutdown_timeout,
        })
    }

    fn signal(&self, signal: Signal) -> Result<(), ProcessCageError> {
        if let Some(group) = self.pgid {
            match killpg(group, signal) {
                Ok(()) | Err(Errno::ESRCH) => {}
                #[cfg(target_os = "macos")]
                Err(Errno::EPERM) if macos_process_group::exited(group) => {}
                Err(error) => return Err(io::Error::from(error).into()),
            }
        }
        Ok(())
    }

    pub(super) fn force_kill(&self) -> Result<(), ProcessCageError> {
        self.signal(TERMINATION_SIGNALS[1])
    }

    pub(crate) fn close_tree(&mut self) -> Result<(), ProcessCageError> {
        self.force_kill()?;
        self.pgid = None;
        if let Some(watch) = self.watch.take() {
            watch.stop()?;
        }
        Ok(())
    }

    pub async fn terminate(&mut self) -> Result<(), ProcessCageError> {
        self.signal(TERMINATION_SIGNALS[0])?;
        match timeout(self.grace, self.wait()).await {
            Ok(status) => {
                status?;
            }
            Err(_) => {
                self.force_kill()?;
                self.wait().await?;
            }
        }
        Ok(())
    }
}

impl Drop for ManagedChild {
    fn drop(&mut self) {
        if let Err(error) = self.close_tree() {
            eprintln!("failed to kill managed process group: {error}");
        }
    }
}
