use crate::manager::Process;
use portable_pty::{CommandBuilder, PtySize};
use std::{
    ffi::OsStr,
    fs::File,
    io::{self, Write},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    ptr::{null, null_mut},
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::{
    Foundation::{INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        Console::{
            COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON, PSEUDOCONSOLE_INHERIT_CURSOR,
            ResizePseudoConsole,
        },
        LibraryLoader::{GetModuleHandleA, GetProcAddress},
        Pipes::CreatePipe,
        Threading::{
            CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
            DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess,
            INFINITE, InitializeProcThreadAttributeList, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
            ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW, TerminateProcess,
            UpdateProcThreadAttribute, WaitForSingleObject,
        },
    },
};

pub(super) struct ProcessTree {
    job: OwnedHandle,
    child: OwnedHandle,
}

pub(super) struct Master(HPCON);

fn coord(size: PtySize) -> COORD {
    COORD {
        X: size.cols as i16,
        Y: size.rows as i16,
    }
}

fn check_hr(hr: i32) -> io::Result<()> {
    if hr < 0 {
        Err(io::Error::other(format!("ConPTY HRESULT {hr:#x}")))
    } else {
        Ok(())
    }
}

impl Master {
    pub fn resize(&self, size: PtySize) -> io::Result<()> {
        check_hr(unsafe { ResizePseudoConsole(self.0, coord(size)) })
    }
}

impl Drop for Master {
    fn drop(&mut self) {
        unsafe {
            let kernel = GetModuleHandleA(c"kernel32.dll".as_ptr().cast());
            let legacy = GetProcAddress(kernel, c"ReleasePseudoConsole".as_ptr().cast()).is_none();
            // Pre-24H2 HPCON holds signal, reference, host. Build 22631 leaks the host.
            // Take it before close so a recycled handle can never be closed twice.
            // https://github.com/microsoft/terminal/discussions/19112
            let host = if legacy {
                let slot = (self.0 as *mut std::os::windows::io::RawHandle).add(2);
                let handle = slot.replace(null_mut());
                Some(OwnedHandle::from_raw_handle(handle))
            } else {
                None
            };
            ClosePseudoConsole(self.0);
            if let Some(host) = host {
                WaitForSingleObject(host.as_raw_handle(), INFINITE);
            }
        }
    }
}

fn resolve_command(mut command: CommandBuilder) -> io::Result<CommandBuilder> {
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

fn create_job() -> io::Result<OwnedHandle> {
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
        Ok(job)
    }
}

fn pipe() -> io::Result<(File, File)> {
    let (mut read, mut write) = (null_mut(), null_mut());
    unsafe {
        if CreatePipe(&mut read, &mut write, null(), 0) == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((File::from_raw_handle(read), File::from_raw_handle(write)))
    }
}

fn wide(value: &OsStr) -> io::Result<Vec<u16>> {
    let mut result: Vec<_> = value.encode_wide().collect();
    if result.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "embedded NUL"));
    }
    result.push(0);
    Ok(result)
}

fn command_line(command: &CommandBuilder) -> io::Result<Vec<u16>> {
    let mut line = Vec::new();
    for arg in command.get_argv() {
        if !line.is_empty() {
            line.push(b' ' as u16);
        }
        let units = wide(arg)?;
        let units = &units[..units.len() - 1];
        if !units.is_empty() && !units.iter().any(|c| matches!(c, 9..=13 | 32 | 34)) {
            line.extend_from_slice(units);
            continue;
        }
        // The Windows CRT doubles runs of backslashes before a literal or closing quote.
        line.push(b'"' as u16);
        let mut slashes = 0;
        for &unit in units {
            if unit == b'"' as u16 {
                line.extend(std::iter::repeat_n(b'\\' as u16, slashes + 1));
            }
            line.push(unit);
            slashes = if unit == b'\\' as u16 { slashes + 1 } else { 0 };
        }
        line.extend(std::iter::repeat_n(b'\\' as u16, slashes));
        line.push(b'"' as u16);
    }
    line.push(0);
    Ok(line)
}

pub(super) fn open(command: CommandBuilder, size: PtySize) -> io::Result<(Master, Process)> {
    let command = resolve_command(command)?;
    let program = wide(&command.get_argv()[0])?;
    let cwd = wide(command.get_cwd().unwrap())?;
    let mut line = command_line(&command)?;
    let mut env = Vec::new();
    for (key, value) in command.iter_full_env_as_str() {
        // cmd.exe passes hidden per-drive working directories such as "=C:".
        let name = key.strip_prefix('=').unwrap_or(key);
        if name.is_empty() || name.contains(['=', '\0']) || value.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid environment",
            ));
        }
        env.extend(key.encode_utf16());
        env.push(b'=' as u16);
        env.extend(value.encode_utf16());
        env.push(0);
    }
    env.push(0);
    let job = create_job()?;
    let (input, mut writer) = pipe()?;
    let (reader, output) = pipe()?;
    let mut console = 0;
    check_hr(unsafe {
        CreatePseudoConsole(
            coord(size),
            input.as_raw_handle(),
            output.as_raw_handle(),
            PSEUDOCONSOLE_INHERIT_CURSOR,
            &mut console,
        )
    })?;
    let master = Master(console);
    drop((input, output));
    // Even failed launches must answer the cursor query before ClosePseudoConsole.
    writer.write_all(b"\x1b[1;1R")?;

    unsafe {
        let mut bytes = 0;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut bytes);
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let attrs = storage.as_mut_ptr().cast();
        if InitializeProcThreadAttributeList(attrs, 1, 0, &mut bytes) == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut startup: STARTUPINFOEXW = std::mem::zeroed();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        // ConPTY owns the console. Do not inherit redirected daemon stdio.
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
        startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
        startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
        startup.lpAttributeList = attrs;
        let mut pi = std::mem::zeroed();
        let created = UpdateProcThreadAttribute(
            attrs,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            console as *const _,
            size_of::<HPCON>(),
            null_mut(),
            null(),
        ) != 0
            && CreateProcessW(
                program.as_ptr(),
                line.as_mut_ptr(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                env.as_ptr().cast(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut pi,
            ) != 0;
        let error = io::Error::last_os_error();
        DeleteProcThreadAttributeList(attrs);
        if !created {
            return Err(error);
        }
        let child = OwnedHandle::from_raw_handle(pi.hProcess);
        let _thread = OwnedHandle::from_raw_handle(pi.hThread);
        if AssignProcessToJobObject(job.as_raw_handle(), pi.hProcess) == 0
            || ResumeThread(pi.hThread) == u32::MAX
        {
            let error = io::Error::last_os_error();
            if TerminateProcess(pi.hProcess, 1) == 0 {
                return Err(io::Error::last_os_error());
            }
            WaitForSingleObject(pi.hProcess, INFINITE);
            return Err(error);
        }
        Ok((
            master,
            Process {
                tree: ProcessTree { job, child },
                reader: Box::new(reader),
                writer: Box::new(writer),
            },
        ))
    }
}

impl ProcessTree {
    pub fn exited(&mut self) -> io::Result<bool> {
        match unsafe { WaitForSingleObject(self.child.as_raw_handle(), 0) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }

    pub fn terminate(self, _: &Master) -> io::Result<i32> {
        unsafe {
            let stopped = TerminateJobObject(self.job.as_raw_handle(), 1);
            let error = io::Error::last_os_error();
            drop(self.job);
            let mut code = 0;
            if WaitForSingleObject(self.child.as_raw_handle(), INFINITE) != WAIT_OBJECT_0
                || GetExitCodeProcess(self.child.as_raw_handle(), &mut code) == 0
            {
                return Err(io::Error::last_os_error());
            }
            if stopped == 0 {
                return Err(error);
            }
            Ok(code as i32)
        }
    }
}
