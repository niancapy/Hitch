use std::{env, ffi::OsStr, io, process};

fn forward() -> io::Result<i32> {
    // A second shim may have a different path or inode.
    if env::var_os("HITCH_CLI_AS_HITCH").as_deref() == Some(OsStr::new("1")) {
        return Err(io::Error::other("recursive hitch forwarding"));
    }
    let exe = env::current_exe()?.canonicalize()?;
    let name = format!("hitchd{}", env::consts::EXE_SUFFIX);
    let target = exe
        .ancestors()
        .skip(1)
        .take(2)
        .map(|dir| dir.join(&name))
        .find(|path| path.is_file())
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "hitchd not found"))?
        .canonicalize()?;
    if target == exe {
        return Err(io::Error::other("recursive hitchd target"));
    }
    #[cfg(windows)]
    if !target
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
    {
        return Err(io::Error::other("expected a native hitchd.exe target"));
    }
    let status = process::Command::new(&target)
        .env("HITCH_CLI_AS_HITCH", "1")
        .args(env::args_os().skip(1))
        .status()?;
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return Ok(128 + signal);
    }
    Ok(status.code().unwrap_or(1))
}

fn main() {
    process::exit(forward().unwrap_or_else(|err| {
        eprintln!("hitch: {err}");
        1
    }));
}
