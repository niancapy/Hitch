//! Pi runs migrations and takes auth locks even for --no-session.
use crate::{config::HitchHomePaths, process_cage::ManagedCommandSpec};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};
use tempfile::TempDir;

// The managed launcher sets PI_MANAGED_INSTALL_ROOT itself. Pi 1.11 takes an
// update lock there even for --version if PI_PACKAGE_DIR is under releases/.
pub(crate) fn managed_package(program: &Path) -> io::Result<Option<PathBuf>> {
    if program
        .file_stem()
        .is_none_or(|name| !name.eq_ignore_ascii_case("pi"))
    {
        return Ok(None);
    }
    let program = program.canonicalize()?;
    let bin = program.parent().unwrap();
    if !bin.join("pi-launcher.js").try_exists()? {
        return Ok(None);
    }
    let install = bin.parent().unwrap().join("install");
    let version = fs::read_to_string(install.join("current-version"))?;
    let version = version.trim();
    if matches!(version, "" | "." | "..")
        || !version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid managed Pi version",
        ));
    }
    Ok(Some(
        install
            .join("releases")
            .join(version)
            .join("node_modules/@earendil-works/pi-coding-agent"),
    ))
}

// Materialize links as independent files. Never give Pi a writable alias.
fn copy_asset(source: &Path, destination: &Path, parents: &mut Vec<PathBuf>) -> io::Result<()> {
    let metadata = source.metadata()?;
    if metadata.is_file() {
        fs::copy(source, destination)?;
    } else if metadata.is_dir() {
        let real = source.canonicalize()?;
        if parents.contains(&real) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "recursive Pi asset",
            ));
        }
        parents.push(real);
        fs::create_dir_all(destination)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_asset(&entry.path(), &destination.join(entry.file_name()), parents)?;
        }
        parents.pop();
    }
    Ok(())
}

pub(crate) fn mirror(home: &HitchHomePaths, spec: &mut ManagedCommandSpec) -> io::Result<TempDir> {
    let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let source = if let Some((_, dir)) = spec
        .env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(home_key))
    {
        // An explicit home must not import credentials from the daemon's account.
        PathBuf::from(dir).join(".pi/agent")
    } else {
        let dir = env::var_os("PI_CODING_AGENT_DIR")
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("~/.pi/agent"));
        if let Ok(relative) = dir.strip_prefix("~") {
            env::home_dir()
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "missing Pi home"))?
                .join(relative)
        } else {
            spec.cwd.as_ref().unwrap().join(dir)
        }
    };
    let base = std::path::absolute(home.root.join("runtimes/pi/system-mirror"))?;
    fs::create_dir_all(&base)?;
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let mirror = builder.prefix("session-").tempdir_in(base)?;
    let dir = mirror.path();
    let mut parents = vec![dir.canonicalize()?];
    for name in [
        "skills",
        "extensions",
        "prompts",
        "themes",
        "models.json",
        "settings.json",
        "auth.json",
    ] {
        let asset = source.join(name);
        if asset.try_exists()? {
            copy_asset(&asset, &dir.join(name), &mut parents)?;
        }
    }
    if let Some(package) = managed_package(Path::new(&spec.program))? {
        let dest = dir.join("package");
        fs::create_dir(&dest)?;
        for name in [
            "package.json",
            "README.md",
            "CHANGELOG.md",
            "docs",
            "examples",
            "dist/modes/interactive/theme",
            "dist/modes/interactive/assets",
            "dist/core/export-html",
        ] {
            let asset = package.join(name);
            if asset.try_exists()? {
                copy_asset(&asset, &dest.join(name), &mut parents)?;
            }
        }
        spec.env.insert("PI_PACKAGE_DIR".into(), dest.into());
    }
    Ok(mirror)
}
