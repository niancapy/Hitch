use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null;

use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Threading::{
    CREATE_SUSPENDED, GetProcessIdOfThread, OpenThread, ResumeThread,
    THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME,
};

use super::{
    Command, ManagedChild, ManagedCommandSpec, ProcessCageError, effective_windows_creation_flags,
    io,
};

fn job_error(operation: &'static str) -> ProcessCageError {
    ProcessCageError::Job {
        operation,
        source: io::Error::last_os_error(),
    }
}

fn create_job() -> Result<OwnedHandle, ProcessCageError> {
    // Unnamed, non-inheritable: only this owner can keep the job alive.
    unsafe {
        let handle = CreateJobObjectW(null(), null());
        if handle.is_null() {
            return Err(job_error("CreateJobObjectW"));
        }
        let job = OwnedHandle::from_raw_handle(handle);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ) == 0
        {
            return Err(job_error("SetInformationJobObject"));
        }
        Ok(job)
    }
}

// Tokio exposes only the process handle. Find the initial thread while the
// process is still suspended so no descendant can escape job assignment.
fn resume_child(pid: u32) -> Result<(), ProcessCageError> {
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(job_error("CreateToolhelp32Snapshot"));
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = size_of_val(&entry) as u32;
        let mut found = Thread32First(snapshot.as_raw_handle(), &mut entry);
        while found != 0 {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(
                    THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                    0,
                    entry.th32ThreadID,
                );
                if thread.is_null() {
                    return Err(job_error("OpenThread"));
                }
                let thread = OwnedHandle::from_raw_handle(thread);
                // An external termination can release the thread ID after the snapshot.
                let owner = GetProcessIdOfThread(thread.as_raw_handle());
                if owner == 0 {
                    return Err(job_error("GetProcessIdOfThread"));
                }
                if owner == pid {
                    match ResumeThread(thread.as_raw_handle()) {
                        1 => return Ok(()),
                        u32::MAX => return Err(job_error("ResumeThread")),
                        _ => {}
                    }
                }
            }
            found = Thread32Next(snapshot.as_raw_handle(), &mut entry);
        }
        Err(job_error("enumerate suspended child thread"))
    }
}

impl ManagedChild {
    pub(super) fn launch(
        mut command: Command,
        spec: &ManagedCommandSpec,
    ) -> Result<Self, ProcessCageError> {
        let job = create_job()?;
        let flags = effective_windows_creation_flags(spec.allow_gui_window);
        let mut child = command.creation_flags(flags | CREATE_SUSPENDED).spawn()?;
        let process = child.raw_handle().expect("new child has a process handle");
        // Both handles remain live for the duration of the call. On failure
        // kill_on_drop also covers a child that never joined the job.
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process) } == 0 {
            let error = job_error("AssignProcessToJobObject (check nested job restrictions)");
            if child.try_wait()?.is_none() {
                return Err(error);
            }
        } else {
            resume_child(child.id().expect("new child has a pid"))?;
        }
        Ok(Self {
            child,
            job: Some(job),
        })
    }

    pub(super) fn force_kill(&self) -> Result<(), ProcessCageError> {
        if let Some(job) = &self.job {
            if unsafe { TerminateJobObject(job.as_raw_handle(), 1) } == 0 {
                return Err(job_error("TerminateJobObject"));
            }
        }
        Ok(())
    }

    pub(super) fn close_tree(&mut self) -> Result<(), ProcessCageError> {
        // OwnedHandle closes the job here or on Drop, including cancellation.
        self.job.take();
        Ok(())
    }

    pub async fn terminate(&mut self) -> Result<(), ProcessCageError> {
        self.force_kill()?;
        self.wait().await?;
        Ok(())
    }
}
