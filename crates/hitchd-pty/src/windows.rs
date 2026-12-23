use portable_pty::{Child, CommandBuilder, MasterPty};
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};

pub(super) struct ProcessTree(OwnedHandle);

pub(super) fn resolve_command(mut command: CommandBuilder) -> io::Result<CommandBuilder> {
    let path = which::which_in(
        &command.get_argv()[0],
        command.get_env("PATH"),
        command.get_cwd().unwrap(),
    )
    .map_err(|error| io::Error::new(io::ErrorKind::NotFound, error))?;
    let batch = path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    let argv = command.get_argv_mut();
    argv[0] = path.into();
    if batch {
        // npm publishes .cmd shims. CreateProcessW cannot execute them directly.
        if argv.iter().any(|arg| {
            arg.to_string_lossy()
                .contains(['\r', '\n', '"', '&', '|', '<', '>', '^', '%', '!', '(', ')'])
        }) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unsafe batch argument",
            ));
        }
        let shell =
            std::env::var_os("SystemRoot").ok_or_else(|| io::Error::other("missing SystemRoot"))?;
        let cmd = std::path::PathBuf::from(shell)
            .join("System32")
            .join("cmd.exe");
        argv.splice(
            ..0,
            [
                cmd.into_os_string(),
                "/d".into(),
                "/v:off".into(),
                "/c".into(),
                "call".into(),
            ],
        );
    }
    Ok(command)
}

impl ProcessTree {
    pub fn new() -> io::Result<Self> {
        // Unnamed and non-inheritable. Only the supervisor keeps the job open.
        unsafe {
            let handle = CreateJobObjectW(null(), null());
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = OwnedHandle::from_raw_handle(handle);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of_val(&limits) as u32,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(job))
        }
    }

    pub fn bind(&mut self, child: &dyn Child) -> io::Result<()> {
        child.process_id().ok_or_else(io::Error::last_os_error)?;
        // Bind the original ConPTY process handle to avoid reopening a recycled PID.
        let process = child.as_raw_handle().ok_or_else(io::Error::last_os_error)?;
        if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), process) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn terminate(self, _: &mut dyn Child, _: &dyn MasterPty) -> io::Result<()> {
        if unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}
