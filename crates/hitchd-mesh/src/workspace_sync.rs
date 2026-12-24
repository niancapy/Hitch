//! Each endpoint filters its own tree. A missing entry only means deletion if
//! both filters allow it. The host holds the exclusive mount lease during apply.
//! Validate the complete patch before I/O mutations. Each replacement is atomic
//! and a retry skips completed writes and already absent deletions.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

const PROTECTED: &[&str] = &[
    ".git",
    "target",
    "build",
    "dist",
    "node_modules",
    ".next",
    ".cargo",
    "__pycache__",
];

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Ignore(#[from] ignore::Error),
    #[error("unsafe or protected workspace path")]
    UnsafePath,
    #[error("missing or corrupt patch payload")]
    InvalidPayload,
}
type Result<T> = std::result::Result<T, SyncError>;

#[derive(Default)]
pub struct SyncOptions {
    /// Slash-separated paths relative to the workspace, including their subtrees.
    pub protected_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestEntry {
    pub rel_path: String,
    pub byte_size: u64,
    pub sha256_hex: String,
}

#[derive(Default, Debug)]
pub struct WorkspaceManifest {
    pub files: BTreeMap<String, ManifestEntry>,
    filters: Filters,
}

#[derive(Default, Debug, Clone, Serialize, Deserialize)]
pub struct SyncPlan {
    pub files_to_write: Vec<ManifestEntry>,
    pub files_to_delete: Vec<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct SyncApplyReport {
    pub written: usize,
    pub deleted: usize,
}

pub(crate) fn safe_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap()
        .trim_end()
        .to_ascii_uppercase();
    !name.is_empty()
        && !name.ends_with(['.', ' '])
        && !name.contains(['/', '\\', ':', '*', '?', '<', '>', '|', '"'])
        && !name.chars().any(char::is_control)
        && !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !matches!(
            stem.as_bytes(),
            [b'C', b'O', b'M', b'0'..=b'9'] | [b'L', b'P', b'T', b'0'..=b'9']
        )
}

pub(crate) fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

fn checked_root(root: &Path) -> Result<PathBuf> {
    let meta = root.symlink_metadata()?;
    if is_link(&meta) || !meta.is_dir() {
        return Err(SyncError::UnsafePath);
    }
    Ok(root.canonicalize()?)
}

#[derive(Default, Debug)]
struct Filters {
    protected: BTreeSet<String>,
    ignores: BTreeMap<PathBuf, Gitignore>,
}

impl Filters {
    fn new(options: &SyncOptions) -> Result<Self> {
        let mut filters = Self::default();
        for path in &options.protected_paths {
            let path = path.trim_end_matches('/');
            if !path.split('/').all(safe_name) {
                return Err(SyncError::UnsafePath);
            }
            filters.protected.insert(path_key(path));
        }
        Ok(filters)
    }

    fn load(&mut self, root: &Path, parent: &Path) -> Result<()> {
        if self.ignores.contains_key(parent) {
            return Ok(());
        }
        let path = root.join(parent).join(".gitignore");
        let mut builder = GitignoreBuilder::new(parent);
        builder.case_insensitive(cfg!(windows))?;
        match path.symlink_metadata() {
            Ok(meta) if is_link(&meta) || !meta.is_file() => return Err(SyncError::UnsafePath),
            Ok(_) => {
                for line in BufReader::new(open_file(&path)?).lines() {
                    builder.add_line(None, line?.trim_start_matches('\u{feff}'))?;
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
        self.ignores.insert(parent.to_owned(), builder.build()?);
        Ok(())
    }

    fn excluded(&self, path: &Path, is_dir: bool) -> bool {
        let name = path.file_name().unwrap().to_str().unwrap();
        if PROTECTED.iter().any(|p| name.eq_ignore_ascii_case(p))
            || self
                .protected
                .contains(&path_key(&path.to_str().unwrap().replace('\\', "/")))
        {
            return true;
        }
        for parent in path.ancestors().skip(1) {
            if let Some(ignore) = self.ignores.get(parent) {
                let matched = ignore.matched(path, is_dir);
                if !matched.is_none() {
                    return matched.is_ignore();
                }
            }
        }
        false
    }

    fn allows(&self, path: &str) -> bool {
        let relative = Path::new(path);
        relative
            .ancestors()
            .take_while(|p| !p.as_os_str().is_empty())
            .all(|p| !self.excluded(p, p != relative))
    }
}

pub fn build_workspace_manifest(root: &Path, options: &SyncOptions) -> Result<WorkspaceManifest> {
    let root = checked_root(root)?;
    let mut filters = Filters::new(options)?;
    let mut files = BTreeMap::new();
    let mut pending = vec![PathBuf::new()];
    while let Some(parent) = pending.pop() {
        filters.load(&root, &parent)?;
        for item in fs::read_dir(root.join(&parent))? {
            let entry = item?;
            let name = entry.file_name();
            let name = name
                .to_str()
                .filter(|n| safe_name(n))
                .ok_or(SyncError::UnsafePath)?;
            let relative = parent.join(name);
            let kind = entry.file_type()?;
            if filters.excluded(&relative, kind.is_dir()) {
                continue;
            }
            if is_link(&entry.metadata()?) {
                return Err(SyncError::UnsafePath);
            }
            if kind.is_dir() {
                pending.push(relative);
            } else if kind.is_file() {
                let rel_path = relative.to_str().unwrap().replace('\\', "/");
                let (byte_size, sha256_hex) = hash_file(&entry.path())?;
                files.insert(
                    rel_path.clone(),
                    ManifestEntry {
                        rel_path,
                        byte_size,
                        sha256_hex,
                    },
                );
            }
        }
    }
    Ok(WorkspaceManifest { files, filters })
}

pub fn compute_sync_diff(source: &WorkspaceManifest, target: &WorkspaceManifest) -> SyncPlan {
    let mut plan = SyncPlan::default();
    for (path, entry) in &source.files {
        if target.filters.allows(path)
            && target
                .files
                .get(path)
                .is_none_or(|old| old.sha256_hex != entry.sha256_hex)
        {
            plan.files_to_write.push(entry.clone());
        }
    }
    for path in target.files.keys() {
        if !source.files.contains_key(path) && source.filters.allows(path) {
            plan.files_to_delete.push(path.clone());
        }
    }
    plan
}

pub(crate) fn digest_hex(hash: sha2::digest::Output<Sha256>) -> String {
    use std::fmt::Write;
    let mut output = String::with_capacity(64);
    for byte in hash {
        write!(output, "{byte:02x}").unwrap();
    }
    output
}

// Check the opened descriptor, so a link swap between validation and open cannot redirect reads.
pub(crate) fn open_file(path: &Path) -> io::Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || is_link(&meta) {
        return Err(io::Error::other("unsafe file handle"));
    }
    #[cfg(target_os = "linux")]
    checked_descriptor(&file, path)?;
    Ok(file)
}

#[cfg(target_os = "linux")]
fn checked_descriptor(file: &File, path: &Path) -> io::Result<PathBuf> {
    use std::os::fd::AsRawFd;
    let fd_path = PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()));
    if fs::read_link(&fd_path)? != path {
        return Err(io::Error::other("file identity changed"));
    }
    Ok(fd_path)
}

pub(crate) fn hash_file(path: &Path) -> io::Result<(u64, String)> {
    let mut file = open_file(path)?;
    let mut hash = Sha256::new();
    let mut buf = [0; 32 * 1024];
    let mut size = 0;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            return Ok((size, digest_hex(hash.finalize())));
        }
        hash.update(&buf[..n]);
        size += n as u64;
    }
}

// Pin the validated parent through rename/unlink, even if the directory is moved.
#[cfg(target_os = "linux")]
fn pinned_target(path: &Path) -> io::Result<(File, PathBuf)> {
    let parent = path.parent().unwrap();
    let dir = File::open(parent)?;
    let target = checked_descriptor(&dir, parent)?.join(path.file_name().unwrap());
    Ok((dir, target))
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    let (_dir, ref path) = pinned_target(path)?;
    let mut tmp = NamedTempFile::new_in(path.parent().unwrap())?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

fn checked_target(root: &Path, path: &str, filters: &mut Filters) -> Result<Option<fs::Metadata>> {
    let mut parent = PathBuf::new();
    let mut parts = path.split('/').peekable();
    let mut meta = None;
    while let Some(name) = parts.next() {
        let directory = parts.peek().is_some();
        if !safe_name(name) {
            return Err(SyncError::UnsafePath);
        }
        filters.load(root, &parent)?;
        parent.push(name);
        if filters.excluded(&parent, directory) {
            return Err(SyncError::UnsafePath);
        }
        let full = root.join(&parent);
        meta = match full.symlink_metadata() {
            Ok(m) => {
                if is_link(&m) || (directory && !m.is_dir()) || (!directory && !m.is_file()) {
                    return Err(SyncError::UnsafePath);
                }
                #[cfg(windows)]
                if full.canonicalize()? != full {
                    return Err(SyncError::UnsafePath);
                }
                Some(m)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
    }
    Ok(meta)
}

fn path_key(name: &str) -> String {
    if cfg!(windows) {
        name.to_lowercase()
    } else {
        name.to_owned()
    }
}

pub fn apply_sync_patch(
    target_root: &Path,
    plan: &SyncPlan,
    payload_blobs: &BTreeMap<String, Vec<u8>>,
    options: &SyncOptions,
) -> Result<SyncApplyReport> {
    let root = checked_root(target_root)?;
    let mut filters = Filters::new(options)?;
    let mut seen = BTreeSet::new();
    let mut writes = Vec::new();
    let mut deletes = Vec::new();
    for entry in &plan.files_to_write {
        let name = &entry.rel_path;
        let current = checked_target(&root, name, &mut filters)?;
        let bytes = payload_blobs.get(name).ok_or(SyncError::InvalidPayload)?;
        if !seen.insert(path_key(name))
            || bytes.len() as u64 != entry.byte_size
            || digest_hex(Sha256::digest(bytes)) != entry.sha256_hex
        {
            return Err(SyncError::InvalidPayload);
        }
        if current.is_some_and(|m| m.len() == entry.byte_size)
            && hash_file(&root.join(name))?.1 == entry.sha256_hex
        {
            continue;
        }
        writes.push((name, bytes));
    }
    for name in &plan.files_to_delete {
        if !seen.insert(path_key(name)) {
            return Err(SyncError::UnsafePath);
        }
        if checked_target(&root, name, &mut filters)?.is_some() {
            deletes.push(name);
        }
    }
    for (name, bytes) in &writes {
        let path = root.join(name);
        checked_target(&root, name, &mut filters)?;
        fs::create_dir_all(path.parent().unwrap())?;
        atomic_write(&path, bytes)?;
    }
    for name in &deletes {
        checked_target(&root, name, &mut filters)?;
        let path = root.join(name);
        #[cfg(target_os = "linux")]
        let (_dir, path) = pinned_target(&path)?;
        fs::remove_file(path)?;
    }
    Ok(SyncApplyReport {
        written: writes.len(),
        deleted: deletes.len(),
    })
}
