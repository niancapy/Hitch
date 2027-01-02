//! Only compiled-in entries may supply a skill name or body.
use crate::{capability_cache::sha256_hex, config::HitchHomePaths};
use serde::Serialize;
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};
use tempfile::TempDir;
use uuid::Uuid;

mod external;
pub use external::SkillOperation;

#[derive(Serialize)]
pub struct Skill {
    pub name: &'static str,
    pub content: &'static str,
    pub sha256: String,
}

pub static SKILLS: LazyLock<[Skill; 5]> = LazyLock::new(|| {
    [
        (
            "hitch-orchestration",
            include_str!("../../../runtime-assets/skills/hitch-orchestration/SKILL.md"),
        ),
        (
            "hitch-bots",
            include_str!("../../../runtime-assets/skills/hitch-bots/SKILL.md"),
        ),
        (
            "hitch-rooms",
            include_str!("../../../runtime-assets/skills/hitch-rooms/SKILL.md"),
        ),
        (
            "hitch-tickets",
            include_str!("../../../runtime-assets/skills/hitch-tickets/SKILL.md"),
        ),
        (
            "hitch-cli",
            include_str!("../../../runtime-assets/skills/hitch-cli/SKILL.md"),
        ),
    ]
    .map(|(name, content)| Skill {
        name,
        content,
        sha256: sha256_hex(content.as_bytes()),
    })
});

pub fn get(name: &str) -> Option<&'static Skill> {
    SKILLS.iter().find(|s| s.name == name)
}

fn private_dir(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

fn checked_dir(path: &Path, create: bool) -> io::Result<()> {
    if create
        && let Err(e) = private_dir(path)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e);
    }
    let meta = path.symlink_metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    if !meta.is_dir() || path.canonicalize()? != path {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

fn session_root(home: &HitchHomePaths, create: bool) -> io::Result<PathBuf> {
    let mut root = home.root.canonicalize()?;
    for name in ["runtimes", "session-skills"] {
        root.push(name);
        checked_dir(&root, create)?;
    }
    Ok(root)
}

pub fn session(home: &HitchHomePaths, id: Uuid, plugin: bool) -> io::Result<TempDir> {
    let root = session_root(home, true)?;
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let name = id.to_string();
    let dir = builder.prefix(&name).rand_bytes(0).tempdir_in(root)?;
    let mut base = dir.path().to_owned();
    if plugin {
        base.push("skills");
        private_dir(&base)?;
    }
    for s in SKILLS.iter() {
        let folder = base.join(s.name);
        private_dir(&folder)?;
        let mut file = tempfile::NamedTempFile::new_in(&folder)?;
        file.write_all(s.content.as_bytes())?;
        file.persist_noclobber(folder.join("SKILL.md"))?;
    }
    Ok(dir)
}

pub fn sweep(home: &HitchHomePaths) -> io::Result<()> {
    match session_root(home, false).and_then(fs::read_dir) {
        Ok(entries) => sweep_entries(entries),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn sweep_entries(entries: impl IntoIterator<Item = io::Result<fs::DirEntry>>) -> io::Result<()> {
    for entry in entries {
        if let Err(e) = entry.and_then(sweep_entry)
            && e.kind() != io::ErrorKind::NotFound
        {
            return Err(e);
        }
    }
    Ok(())
}

fn sweep_entry(entry: fs::DirEntry) -> io::Result<()> {
    if Uuid::parse_str(&entry.file_name().to_string_lossy()).is_ok()
        && entry
            .metadata()?
            .modified()?
            .elapsed()
            .is_ok_and(|d| d >= Duration::from_secs(86400))
        && checked_dir(&entry.path(), false).is_ok()
    {
        fs::remove_dir_all(entry.path())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn sweep_continues_after_entries_disappear() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        let vanished = root.join(Uuid::new_v4().to_string());
        private_dir(&vanished).unwrap();
        let stale = fs::read_dir(&root).unwrap().next().unwrap();
        fs::remove_dir(&vanished).unwrap();
        let expired = root.join(Uuid::new_v4().to_string());
        private_dir(&expired).unwrap();
        fs::File::open(&expired)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(86400))
            .unwrap();
        let entries = [stale, Err(io::ErrorKind::NotFound.into())]
            .into_iter()
            .chain(fs::read_dir(&root).unwrap());
        sweep_entries(entries).unwrap();
        assert!(!expired.exists());
        assert_eq!(
            sweep_entries([Err(io::ErrorKind::PermissionDenied.into())])
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
    }

    #[test]
    fn private_sessions_are_exclusive_and_sweep_only_expired_directories() {
        let home_dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(home_dir.path());
        let id = Uuid::new_v4();
        let active = session(&home, id, true).unwrap();
        assert!(session(&home, id, false).is_err());
        assert!(active.path().join("skills/hitch-bots/SKILL.md").is_file());
        let root = active.path().parent().unwrap();
        let expired = root.join(Uuid::new_v4().to_string());
        let unrelated = root.join("unrelated");
        for path in [&expired, &unrelated] {
            private_dir(path).unwrap();
            #[cfg(unix)]
            fs::File::open(path)
                .unwrap()
                .set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(86400))
                .unwrap();
        }
        sweep(&home).unwrap();
        #[cfg(unix)]
        assert!(!expired.exists());
        assert!(unrelated.is_dir());
        assert!(active.path().is_dir());
        #[cfg(unix)]
        {
            let link = home_dir.path().join("runtimes/session-skills");
            fs::rename(&link, home_dir.path().join("original")).unwrap();
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), link).unwrap();
            assert!(session(&home, Uuid::new_v4(), false).is_err());
            assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
        }
    }
}
