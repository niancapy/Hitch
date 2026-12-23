use nix::errno::Errno;
use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;
use portable_pty::{Child, MasterPty};
use std::{
    io, thread,
    time::{Duration, Instant},
};

pub(super) struct ProcessTree(Pid);

fn signal(group: Pid, signal: Option<Signal>) -> io::Result<bool> {
    match killpg(group, signal) {
        Ok(()) => Ok(true),
        Err(Errno::ESRCH) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

impl ProcessTree {
    pub fn new() -> io::Result<Self> {
        Ok(Self(Pid::from_raw(0)))
    }

    pub fn bind(&mut self, child: &dyn Child) -> io::Result<()> {
        self.0 = Pid::from_raw(
            child
                .process_id()
                .ok_or_else(|| io::Error::other("missing PTY PID"))? as i32,
        );
        Ok(())
    }

    pub fn terminate(self, child: &mut dyn Child, master: &dyn MasterPty) -> io::Result<()> {
        // A login shell can move the foreground command into a separate process group.
        let mut groups = vec![self.0];
        if let Some(group) = master
            .process_group_leader()
            .map(Pid::from_raw)
            .filter(|id| *id != self.0)
        {
            groups.push(group);
        }
        for &group in &groups {
            signal(group, Some(Signal::SIGHUP))?;
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            child.try_wait()?;
            let mut alive = false;
            for &group in &groups {
                alive |= signal(group, None)?;
            }
            if !alive {
                return Ok(());
            }
            if Instant::now() >= deadline {
                for group in groups {
                    signal(group, Some(Signal::SIGKILL))?;
                }
                return Ok(());
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}
