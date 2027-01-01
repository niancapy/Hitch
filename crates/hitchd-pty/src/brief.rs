use crate::PtyError;
use hitchd_acp::config::HitchHomePaths;
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tempfile::TempPath;

const DIRECTORY: &str = "handoff-briefs";

fn ignore_not_found<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn directory(home: &HitchHomePaths) -> io::Result<PathBuf> {
    let root = home.state_sqlite().parent().unwrap().canonicalize()?;
    let path = root.join(DIRECTORY);
    if let Some(meta) = ignore_not_found(path.symlink_metadata())?
        && (!meta.is_dir() || path.canonicalize()? != path)
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(path)
}

pub fn sweep(home: &HitchHomePaths) -> io::Result<()> {
    let Some(entries) = ignore_not_found(directory(home).and_then(fs::read_dir))? else {
        return Ok(());
    };
    for entry in entries {
        let Some(entry) = ignore_not_found(entry)? else {
            continue;
        };
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("brief-")
            && name.ends_with(".md")
            && let Some(meta) = ignore_not_found(entry.metadata())?
            && meta.is_file()
            && meta
                .modified()?
                .elapsed()
                .is_ok_and(|age| age >= Duration::from_secs(86400))
        {
            ignore_not_found(fs::remove_file(entry.path()))?;
        }
    }
    Ok(())
}

pub fn write(
    home: &HitchHomePaths,
    cwd: &Path,
    markdown: &str,
) -> Result<(TempPath, String), PtyError> {
    let dir = directory(home)?;
    if dir.starts_with(cwd.canonicalize()?) || dir.ancestors().any(|p| p.join(".git").exists()) {
        return Err(PtyError::Invalid("交接简报目录必须位于工作区外。"));
    }
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if let Err(e) = builder.create(&dir)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e.into());
    }
    sweep(home)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    }
    let mut file = tempfile::Builder::new()
        .prefix("brief-")
        .rand_bytes(24)
        .suffix(".md")
        .tempfile_in(&dir)?;
    if file.path().canonicalize()?.parent() != Some(dir.as_path()) {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied).into());
    }
    file.write_all(markdown.as_bytes())?;
    let name = format!(
        "{DIRECTORY}/{}",
        file.path().file_name().unwrap().to_string_lossy()
    );
    Ok((file.into_temp_path(), name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sweeps_only_expired_briefs_and_rejects_redirects() {
        let root = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(root.path());
        let dir = root.path().join(DIRECTORY);
        sweep(&HitchHomePaths::new(root.path().join("missing"))).unwrap();
        sweep(&home).unwrap();
        fs::create_dir(&dir).unwrap();
        for name in ["brief-old.md", "unrelated.md"] {
            fs::File::create(dir.join(name))
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000))
                .unwrap();
        }
        fs::write(dir.join("brief-new.md"), "fresh").unwrap();
        sweep(&home).unwrap();
        assert!(!dir.join("brief-old.md").exists());
        assert_eq!(
            fs::read_to_string(dir.join("brief-new.md")).unwrap(),
            "fresh"
        );
        assert!(dir.join("unrelated.md").exists());
        #[cfg(unix)]
        {
            fs::rename(&dir, root.path().join("original")).unwrap();
            let other = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(other.path().join("missing"), &dir).unwrap();
            assert_eq!(
                sweep(&home).unwrap_err().kind(),
                io::ErrorKind::PermissionDenied
            );
            fs::remove_file(&dir).unwrap();
            std::os::unix::fs::symlink(other.path(), dir).unwrap();
            assert!(write(&home, other.path(), "private").is_err());
            assert_eq!(fs::read_dir(other.path()).unwrap().count(), 0);
        }
    }
}
