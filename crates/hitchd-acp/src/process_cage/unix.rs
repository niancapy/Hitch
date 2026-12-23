use nix::errno::Errno;
use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;

use super::{
    Command, ManagedChild, ManagedCommandSpec, OsSandboxPolicy, ProcessCageError, io, timeout,
};
use crate::TERMINATION_SIGNALS;

impl ManagedChild {
    pub(super) fn launch(
        mut command: Command,
        spec: &ManagedCommandSpec,
    ) -> Result<Self, ProcessCageError> {
        let child = command.process_group(0).spawn().map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound
                && matches!(spec.os_sandbox, OsSandboxPolicy::LinuxBubblewrap { .. })
            {
                ProcessCageError::SandboxUnavailable
            } else {
                error.into()
            }
        })?;
        Ok(Self {
            pgid: child.id().map(|pid| Pid::from_raw(pid as i32)),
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
