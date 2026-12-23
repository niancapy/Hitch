use nix::sys::signal::{Signal, killpg};
use nix::sys::wait::{WaitStatus, waitpid};
use nix::unistd::{ForkResult, Pid, fork, read, write};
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
        let max_fd = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) };
        if max_fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // The fork child uses only async-signal-safe operations and never unwinds.
        let pid = match unsafe { fork() }? {
            ForkResult::Child => watch_parent(reader.as_raw_fd(), max_fd, grace),
            ForkResult::Parent { child } => child,
        };
        let control = Arc::new(writer);
        let registration = control.clone();
        // Publish the group before exec, even if hitchd dies during spawn. The
        // target loses its copy of the writer on exec, leaving hitchd as owner.
        unsafe {
            command.pre_exec(move || {
                let pid = libc::getpid().to_ne_bytes();
                write(&registration, &pid)?;
                Ok(())
            });
        }
        Ok(Self { pid, control })
    }

    fn stop(self) -> io::Result<()> {
        let sent = write(&self.control, &[1]);
        drop(self.control);
        loop {
            match waitpid(self.pid, None) {
                Err(Errno::EINTR) => continue,
                Ok(WaitStatus::Exited(_, 0)) => return sent.map(|_| ()).map_err(Into::into),
                Ok(_) => return Err(io::Error::other("process group watch failed")),
                Err(error) => return Err(error.into()),
            }
        }
    }
}

fn watch_parent(reader: i32, max_fd: libc::c_long, grace: Duration) -> ! {
    // Do not pin other groups' control pipes, child stdio, or daemon locks.
    unsafe {
        if libc::setsid() < 0 || libc::dup2(reader, 0) < 0 {
            libc::_exit(1);
        }
        #[cfg(target_os = "linux")]
        let closed = libc::syscall(libc::SYS_close_range, 1u32, u32::MAX, 0u32) == 0;
        #[cfg(not(target_os = "linux"))]
        let closed = false;
        if !closed {
            for fd in 1..max_fd {
                libc::close(fd as i32);
            }
        }
    }
    let receive = |bytes: &mut [u8]| loop {
        match read(0, bytes) {
            Err(Errno::EINTR) => continue,
            result => break result,
        }
    };
    let mut pid = [0; size_of::<libc::pid_t>()];
    // A failed spawn may send only the disarm byte, with no group registration.
    if receive(&mut pid) == Ok(pid.len()) && receive(&mut [0]) != Ok(1) {
        let group = Pid::from_raw(libc::pid_t::from_ne_bytes(pid));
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
    unsafe { libc::_exit(0) }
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
                Err(error) => return Err(io::Error::from(error).into()),
            }
        }
        Ok(())
    }

    pub(super) fn force_kill(&self) -> Result<(), ProcessCageError> {
        self.signal(TERMINATION_SIGNALS[1])
    }

    pub(super) fn close_tree(&mut self) -> Result<(), ProcessCageError> {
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
