//! Each endpoint filters its own tree. A missing entry only means deletion if
//! both filters allow it. The host holds the exclusive mount lease during apply.
//! Validate the complete patch before I/O mutations. Each replacement is atomic
//! and a retry skips completed writes and already absent deletions.
//! On case-insensitive volumes a folded write/delete pair is a rename only
//! if both resolve to the same entry. An alias without that deletion conflicts.
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use hitchd_protocol::{MAX_SAFE_INTEGER, MountId, MountLease, NodeId, RunId, WorkspaceStrategyKind};
use hitchd_storage::{Storage, StorageError};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use rusqlite::{Connection, OptionalExtension};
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FencingRejectReason {
    MissingLease,
    StaleEpoch,
    ExpiredLease,
    HolderMismatch,
}

impl fmt::Display for FencingRejectReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingLease => f.write_str("no active mount lease"),
            Self::StaleEpoch => f.write_str("stale or mismatched lease epoch"),
            Self::ExpiredLease => f.write_str("mount lease expired"),
            Self::HolderMismatch => f.write_str("lease holder mismatch"),
        }
    }
}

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
    #[error("workspace paths collide on the target volume")]
    CaseConflict,
    #[error("mount {mount_id:?} is read-only and rejects remote sync writes")]
    ReadOnlyMount { mount_id: MountId },
    #[error(
        "fencing epoch rejected for mount {mount_id:?}: expected active epoch {expected_epoch}, actual {actual_epoch:?} ({reason})"
    )]
    FencingRejected {
        mount_id: MountId,
        expected_epoch: u64,
        actual_epoch: Option<u64>,
        reason: FencingRejectReason,
    },
    #[error("storage error during fencing validation: {0}")]
    Storage(#[from] StorageError),
}
type Result<T> = std::result::Result<T, SyncError>;

/// Fencing claim carried by a remote workspace sync request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FencingCheck {
    pub mount_id: MountId,
    pub expected_epoch: u64,
    /// Optional expected lease holder node for authenticated peer binding.
    pub holder_node_id: Option<NodeId>,
    /// Optional expected lease holder run for per-run isolation.
    pub holder_run_id: Option<RunId>,
    /// Wall-clock milliseconds for expiry verification (`None` uses system time).
    pub now_ms: Option<i64>,
    /// Enforce exclusive lease validation even on non-`InPlaceExclusive` mounts.
    pub require_lease: bool,
}

impl FencingCheck {
    pub fn new(mount_id: MountId, expected_epoch: u64) -> Self {
        Self {
            mount_id,
            expected_epoch,
            holder_node_id: None,
            holder_run_id: None,
            now_ms: None,
            require_lease: false,
        }
    }

    pub fn with_holder_node(mut self, node_id: NodeId) -> Self {
        self.holder_node_id = Some(node_id);
        self
    }

    pub fn with_holder_run(mut self, run_id: RunId) -> Self {
        self.holder_run_id = Some(run_id);
        self
    }

    pub fn with_now_ms(mut self, now_ms: i64) -> Self {
        self.now_ms = Some(now_ms);
        self
    }

    pub fn require_lease(mut self, required: bool) -> Self {
        self.require_lease = required;
        self
    }
}

/// Validates fencing lease epochs before remote sync mutations touch disk.
pub trait FencingEpochValidator {
    fn validate_fencing(&self, check: &FencingCheck) -> Result<()>;
}

/// `Storage`-backed fencing validator querying `project_mounts` and `mount_exclusive_leases`.
pub struct StorageFencingValidator<'a> {
    storage: &'a Storage,
}

impl<'a> StorageFencingValidator<'a> {
    pub fn new(storage: &'a Storage) -> Self {
        Self { storage }
    }
}

fn validate_fencing_parts(
    check: &FencingCheck,
    strategy_kind: Option<WorkspaceStrategyKind>,
    lease: Option<MountLease>,
) -> Result<()> {
    let enforce_lease = match strategy_kind {
        Some(WorkspaceStrategyKind::ReadOnly) => {
            return Err(SyncError::ReadOnlyMount {
                mount_id: check.mount_id.clone(),
            });
        }
        Some(WorkspaceStrategyKind::InPlaceExclusive) => true,
        Some(WorkspaceStrategyKind::GitWorktree) => check.require_lease,
        // Fail closed when no active project_mounts row exists.
        None => true,
    };
    if !enforce_lease {
        return Ok(());
    }

    let Some(lease) = lease else {
        return Err(SyncError::FencingRejected {
            mount_id: check.mount_id.clone(),
            expected_epoch: check.expected_epoch,
            actual_epoch: None,
            reason: FencingRejectReason::MissingLease,
        });
    };

    if check.expected_epoch == 0 || lease.lease_epoch != check.expected_epoch {
        return Err(SyncError::FencingRejected {
            mount_id: check.mount_id.clone(),
            expected_epoch: check.expected_epoch,
            actual_epoch: Some(lease.lease_epoch),
            reason: FencingRejectReason::StaleEpoch,
        });
    }

    let now_ms = match check.now_ms {
        Some(ts) => ts,
        None => i64::try_from(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
        )
        .unwrap_or(i64::MAX),
    };
    if lease.expires_at_ms <= now_ms {
        return Err(SyncError::FencingRejected {
            mount_id: check.mount_id.clone(),
            expected_epoch: check.expected_epoch,
            actual_epoch: Some(lease.lease_epoch),
            reason: FencingRejectReason::ExpiredLease,
        });
    }

    if check
        .holder_node_id
        .as_ref()
        .is_some_and(|expected| expected != &lease.holder_node_id)
        || check
            .holder_run_id
            .as_ref()
            .is_some_and(|expected| expected != &lease.holder_run_id)
    {
        return Err(SyncError::FencingRejected {
            mount_id: check.mount_id.clone(),
            expected_epoch: check.expected_epoch,
            actual_epoch: Some(lease.lease_epoch),
            reason: FencingRejectReason::HolderMismatch,
        });
    }

    Ok(())
}

impl FencingEpochValidator for StorageFencingValidator<'_> {
    fn validate_fencing(&self, check: &FencingCheck) -> Result<()> {
        let strategy_kind = self
            .storage
            .get_mount(&check.mount_id)?
            .map(|m| m.strategy_kind);
        let lease = self.storage.get_mount_lease(&check.mount_id)?;
        validate_fencing_parts(check, strategy_kind, lease)
    }
}

/// SQLite connection/transaction-backed fencing validator for holding `TransactionBehavior::Immediate`
/// across final fencing validation and disk sync application without TOCTOU races.
pub struct SqliteFencingValidator<'a> {
    conn: &'a Connection,
}

impl<'a> SqliteFencingValidator<'a> {
    pub fn new(conn: &'a Connection) -> Self {
        Self { conn }
    }
}

impl FencingEpochValidator for SqliteFencingValidator<'_> {
    fn validate_fencing(&self, check: &FencingCheck) -> Result<()> {
        let strategy_raw: Option<String> = self
            .conn
            .query_row(
                "SELECT strategy_kind FROM project_mounts WHERE mount_id = ?1 AND deleted = 0",
                [&check.mount_id.0],
                |row| row.get(0),
            )
            .optional()
            .map_err(StorageError::from)?;
        let strategy_kind = match strategy_raw {
            Some(raw) => Some(
                serde_json::from_value::<WorkspaceStrategyKind>(serde_json::Value::String(raw))
                    .map_err(StorageError::from)?,
            ),
            None => None,
        };
        let lease = self
            .conn
            .query_row(
                "SELECT mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms
                 FROM mount_exclusive_leases WHERE mount_id = ?1",
                [&check.mount_id.0],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(StorageError::from)?
            .map(
                |(mount_id, holder_run_id, holder_node_id, raw_epoch, raw_expiry)| {
                    let lease_epoch = u64::try_from(raw_epoch)
                        .map_err(|_| StorageError::InvalidLeaseEpoch)?;
                    let limit = MAX_SAFE_INTEGER as i64;
                    Ok::<_, StorageError>(MountLease {
                        mount_id: MountId(mount_id),
                        holder_run_id: RunId(holder_run_id),
                        holder_node_id: NodeId(holder_node_id),
                        lease_epoch,
                        expires_at_ms: raw_expiry.clamp(-limit, limit),
                    })
                },
            )
            .transpose()?;
        validate_fencing_parts(check, strategy_kind, lease)
    }
}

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
    insensitive: bool,
    protected: BTreeSet<String>,
    ignores: BTreeMap<PathBuf, Gitignore>,
}

impl Filters {
    fn new(options: &SyncOptions, insensitive: bool) -> Result<Self> {
        let mut filters = Self {
            insensitive,
            ..Self::default()
        };
        for path in &options.protected_paths {
            let path = path.trim_end_matches('/');
            if !path.split('/').all(safe_name) {
                return Err(SyncError::UnsafePath);
            }
            filters.protected.insert(path_key(path, insensitive));
        }
        Ok(filters)
    }

    fn load(&mut self, root: &Path, parent: &Path) -> Result<()> {
        if self.ignores.contains_key(parent) {
            return Ok(());
        }
        let path = root.join(parent).join(".gitignore");
        let mut builder = GitignoreBuilder::new(parent);
        builder.case_insensitive(self.insensitive)?;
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
            || self.protected.contains(&path_key(
                &path.to_str().unwrap().replace('\\', "/"),
                self.insensitive,
            ))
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
    let mut filters = Filters::new(options, cfg!(windows))?;
    let mut files = BTreeMap::new();
    visit_workspace_files(&root, &mut filters, |rel_path, entry| {
        let (byte_size, sha256_hex) = hash_file(&entry.path())?;
        files.insert(
            rel_path.clone(),
            ManifestEntry {
                rel_path,
                byte_size,
                sha256_hex,
            },
        );
        Ok(())
    })?;
    Ok(WorkspaceManifest { files, filters })
}

fn visit_workspace_files(
    root: &Path,
    filters: &mut Filters,
    mut visit: impl FnMut(String, &fs::DirEntry) -> Result<()>,
) -> Result<()> {
    let mut pending = vec![PathBuf::new()];
    while let Some(parent) = pending.pop() {
        filters.load(root, &parent)?;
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
                visit(relative.to_str().unwrap().replace('\\', "/"), &entry)?;
            }
        }
    }
    Ok(())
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
                let resolved = full.canonicalize()?;
                #[cfg(windows)]
                if resolved != full
                    && (!filters.insensitive
                        || path_key(&resolved.to_string_lossy(), true)
                            != path_key(&full.to_string_lossy(), true))
                {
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

fn path_key(name: &str, insensitive: bool) -> String {
    if insensitive {
        // Lowercase joins e.g. ẞ/ß, then uppercase joins final and medial sigma (ς/σ).
        name.to_lowercase().to_uppercase()
    } else {
        name.to_owned()
    }
}

fn case_insensitive(root: &Path) -> io::Result<bool> {
    // Probe an existing entry or the workspace itself without touching its mtime.
    let entries = fs::read_dir(root)?.map(|entry| entry.map(|e| e.path()));
    for path in entries.chain(root.ancestors().map(|p| Ok(p.to_owned()))) {
        let path = path?;
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let alternate = if name.bytes().any(|c| c.is_ascii_uppercase()) {
            name.to_ascii_lowercase()
        } else {
            name.to_ascii_uppercase()
        };
        if alternate == name {
            continue;
        }
        match path.with_file_name(&alternate).symlink_metadata() {
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(err) => return Err(err),
            Ok(_) => {}
        }
        // Both spellings can be separate entries on a sensitive filesystem.
        for entry in fs::read_dir(path.parent().unwrap())? {
            if entry?.file_name() == std::ffi::OsStr::new(&alternate) {
                return Ok(false);
            }
        }
        return Ok(true);
    }
    Ok(cfg!(windows))
}

fn rename_case(old: &Path, new: &Path) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    let (_dir, ref old) = pinned_target(old)?;
    let new = old.with_file_name(new.file_name().unwrap());
    let temp = old.with_file_name(format!(".hitch-rename-{}", uuid::Uuid::new_v4()));
    fs::rename(old, &temp)?;
    if let Err(error) = fs::rename(&temp, new) {
        fs::rename(temp, old)?;
        return Err(error);
    }
    Ok(())
}

fn validate_retained_paths(
    root: &Path,
    plan: &SyncPlan,
    removed: &BTreeSet<&String>,
    filters: &mut Filters,
) -> Result<()> {
    let mut retained = BTreeSet::new();
    for entry in &plan.files_to_write {
        if !retained.insert(entry.rel_path.clone()) {
            return Err(SyncError::CaseConflict);
        }
    }
    // Sparse patches omit unchanged files. Only surviving files imply directories.
    if filters.insensitive {
        visit_workspace_files(root, filters, |name, _| {
            if !removed.contains(&name) {
                retained.insert(name);
            }
            Ok(())
        })?;
    }
    let mut seen = BTreeMap::new();
    for name in &retained {
        for (end, _) in name.match_indices('/') {
            let parent = &name[..end];
            if seen
                .insert(path_key(parent, filters.insensitive), (parent, true))
                .is_some_and(|previous| previous != (parent, true))
            {
                return Err(SyncError::CaseConflict);
            }
        }
        if seen
            .insert(path_key(name, filters.insensitive), (name.as_str(), false))
            .is_some()
        {
            return Err(SyncError::CaseConflict);
        }
    }
    Ok(())
}

pub fn apply_sync_patch(
    target_root: &Path,
    plan: &SyncPlan,
    payload_blobs: &BTreeMap<String, Vec<u8>>,
    options: &SyncOptions,
) -> Result<SyncApplyReport> {
    apply_workspace_sync(target_root, plan, payload_blobs, options, None)
}

/// Apply a remote workspace sync patch with optional fencing epoch protection.
///
/// When `fencing` is provided, the validator is checked both before any patch
/// inspection (fail-fast) and immediately before the first filesystem mutation
/// so stale or expired epochs never alter target bytes.
pub fn apply_workspace_sync(
    target_root: &Path,
    plan: &SyncPlan,
    payload_blobs: &BTreeMap<String, Vec<u8>>,
    options: &SyncOptions,
    fencing: Option<(&dyn FencingEpochValidator, &FencingCheck)>,
) -> Result<SyncApplyReport> {
    if let Some((validator, check)) = fencing {
        validator.validate_fencing(check)?;
    }
    let root = checked_root(target_root)?;
    let insensitive = case_insensitive(&root)?;
    let mut filters = Filters::new(options, insensitive)?;
    let removed: BTreeSet<_> = plan.files_to_delete.iter().collect();
    if removed.len() != plan.files_to_delete.len() {
        return Err(SyncError::CaseConflict);
    }
    let mut removals = BTreeMap::<_, Vec<_>>::new();
    for name in &plan.files_to_delete {
        if checked_target(&root, name, &mut filters)?.is_some() {
            removals
                .entry(path_key(name, insensitive))
                .or_default()
                .push(name);
        }
    }
    validate_retained_paths(&root, plan, &removed, &mut filters)?;
    let mut directories = BTreeMap::new();
    let mut empty_peers = Vec::new();
    let mut renames = Vec::new();
    let mut spellings = BTreeMap::new();
    let mut writes = Vec::new();
    for entry in &plan.files_to_write {
        let name = &entry.rel_path;
        if removed.contains(name) {
            return Err(SyncError::UnsafePath);
        }
        let current = checked_target(&root, name, &mut filters)?;
        // Unicode expansion can merge names the volume keeps distinct (ß and SS).
        if insensitive {
            for (end, _) in name.match_indices('/') {
                let parent = root.join(&name[..end]);
                if !directories.contains_key(&parent) && parent.try_exists()? {
                    let wanted = parent.file_name().unwrap().to_str().unwrap();
                    let wanted_key = path_key(wanted, true);
                    let resolved = parent.canonicalize()?;
                    let mut actual = None;
                    for entry in fs::read_dir(parent.parent().unwrap())? {
                        let entry = entry?;
                        if !entry
                            .file_name()
                            .to_str()
                            .is_some_and(|n| path_key(n, true) == wanted_key)
                        {
                            continue;
                        }
                        let meta = entry.metadata()?;
                        if !meta.is_dir() || is_link(&meta) {
                            continue;
                        }
                        let candidate = entry.path();
                        if candidate.canonicalize()? == resolved {
                            actual = Some(candidate);
                        } else if resolved.file_name() != parent.file_name()
                            && !filters.excluded(candidate.strip_prefix(&root).unwrap(), true)
                            && fs::read_dir(&candidate)?.next().transpose()?.is_none()
                        {
                            empty_peers.push(candidate);
                        }
                    }
                    directories.insert(parent, actual.ok_or(SyncError::CaseConflict)?);
                }
            }
        }
        if insensitive && current.is_some() {
            let path = root.join(name);
            let mut old = None;
            if let Some(candidates) = removals.get_mut(&path_key(name, true)) {
                let resolved = path.canonicalize()?;
                for &before in candidates.iter() {
                    if root.join(before).canonicalize()? != resolved {
                        continue;
                    }
                    if old.is_some() {
                        return Err(SyncError::CaseConflict);
                    }
                    old = Some(before);
                }
                candidates.retain(|before| Some(*before) != old);
            }
            let parent = path.parent().unwrap();
            if !spellings.contains_key(parent) {
                let names = fs::read_dir(parent)?
                    .map(|entry| entry.map(|e| e.file_name()))
                    .collect::<io::Result<BTreeSet<_>>>()?;
                spellings.insert(parent.to_owned(), names);
            }
            let names = &spellings[parent];
            if !names.contains(path.file_name().unwrap()) {
                let before = root.join(old.ok_or(SyncError::CaseConflict)?);
                if !names.contains(before.file_name().unwrap()) {
                    return Err(SyncError::CaseConflict);
                }
                renames.push((before, path));
            }
        }
        let bytes = payload_blobs.get(name).ok_or(SyncError::InvalidPayload)?;
        if bytes.len() as u64 != entry.byte_size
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
    directories.retain(|new, old| old.file_name() != new.file_name());
    if let Some((validator, check)) = fencing {
        validator.validate_fencing(check)?;
    }
    for peer in empty_peers {
        fs::remove_dir(peer)?;
    }
    for (new, old) in directories {
        rename_case(&old, &new)?;
    }
    for (old, new) in renames {
        rename_case(&old, &new)?;
    }
    for (name, bytes) in &writes {
        let path = root.join(name);
        checked_target(&root, name, &mut filters)?;
        fs::create_dir_all(path.parent().unwrap())?;
        atomic_write(&path, bytes)?;
    }
    let mut deleted = 0;
    for name in removals.into_values().flatten() {
        if checked_target(&root, name, &mut filters)?.is_none() {
            continue;
        }
        let path = root.join(name);
        #[cfg(target_os = "linux")]
        let (_dir, path) = pinned_target(&path)?;
        fs::remove_file(path)?;
        deleted += 1;
    }
    Ok(SyncApplyReport {
        written: writes.len(),
        deleted,
    })
}
