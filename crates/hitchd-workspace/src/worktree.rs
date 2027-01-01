use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use fs4::fs_std::FileExt;
use git2::{
    BranchType, Repository, Status, StatusOptions, WorktreeLockStatus, WorktreePruneOptions,
};
use globset::{GlobBuilder, GlobSetBuilder};
use hitchd_acp::process_cage::{ManagedCommandSpec, StdioMode, spawn_and_capture};
use hitchd_protocol::WorkerOmission;
use hitchd_storage::SecretRedactor;
use tempfile::NamedTempFile;

use crate::{Result, WorkspaceError, checked_path};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeState {
    Preparing,
    ApplyingIncludes,
    RunningSetup,
    Ready,
    Failed { reason: String },
}

pub struct WorktreeManager {
    pub source: PathBuf,
    pub worktree_root: PathBuf,
    pub setup_timeout: Duration,
    pub redactor: SecretRedactor,
}

pub fn worker_path_label<'a>(root: &Path, path: &'a Path) -> &'a str {
    let canonical = root.canonicalize().ok();
    let actual = canonical.as_deref().unwrap_or(root);
    let relative = path
        .strip_prefix(actual)
        .or_else(|_| path.strip_prefix(root))
        .unwrap_or(path);
    if relative.as_os_str().is_empty() {
        return ".";
    }
    if checked_path(actual, relative, false).is_err() {
        return "[outside or unverified path]";
    }
    relative.to_str().unwrap_or("[unverified path]")
}

fn safe_name(name: &str) -> Result<String> {
    if name.is_empty() || name.contains(['/', '\\', ':']) || name.contains("..") {
        return Err(WorkspaceError::UnsafePath);
    }
    Ok(name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect())
}

impl WorktreeManager {
    /// Commands are trusted mount configuration, never read from the checkout.
    /// Failure leaves the registered tree available for inspection and explicit removal.
    pub async fn prepare_worktree(
        &self,
        name: &str,
        include_patterns: &[String],
        setup_commands: &[String],
        mut report: impl FnMut(WorktreeState),
    ) -> Result<PathBuf> {
        report(WorktreeState::Preparing);
        let result: Result<PathBuf> = async {
            let name = safe_name(name)?;
            let source = self.source.clone();
            let root = self.worktree_root.clone();
            let path = tokio::task::spawn_blocking(move || -> Result<_> {
                let repo = Repository::open(source)?;
                fs::create_dir_all(&root)?;
                let path = checked_path(&root, Path::new(&name), false)?;
                if path.try_exists()? {
                    return Err(io::Error::from(io::ErrorKind::AlreadyExists).into());
                }
                let tree = repo.worktree(&format!("hitch-{name}"), &path, None)?;
                let linked = Repository::open(tree.path())?;
                fs::write(
                    linked.path().join("hitch-created"),
                    linked.head()?.peel_to_commit()?.id().to_string(),
                )?;
                Ok(path)
            })
            .await??;

            report(WorktreeState::ApplyingIncludes);
            let source = self.source.clone();
            let destination = path.clone();
            let patterns = include_patterns.to_vec();
            let redactor = self.redactor.clone();
            tokio::task::spawn_blocking(move || -> Result<()> {
                apply_includes(&source, &destination, &patterns)?;
                redactor.load_workspace_env_files(&destination)?;
                Ok(())
            })
            .await??;

            report(WorktreeState::RunningSetup);
            for (i, command) in setup_commands.iter().enumerate() {
                #[cfg(windows)]
                let spec = ManagedCommandSpec::new("cmd.exe").args(["/D", "/S", "/C", command]);
                #[cfg(unix)]
                let spec = ManagedCommandSpec::new("/bin/sh").args(["-c", command]);
                let spec = spec
                    .cwd(&path)
                    .stdin(StdioMode::Null)
                    .allow_gui_window(false);
                let output = spawn_and_capture(spec, self.setup_timeout).await?;
                if !output.status.success() {
                    let log = format!(
                        "{}\n{}",
                        String::from_utf8_lossy(&output.stdout),
                        String::from_utf8_lossy(&output.stderr)
                    );
                    return Err(WorkspaceError::SetupFailed {
                        step: i + 1,
                        status: output.status,
                        log: self.redactor.redact_str(log.trim()),
                    });
                }
            }
            Ok(path)
        }
        .await;
        report(match &result {
            Ok(_) => WorktreeState::Ready,
            Err(error) => WorktreeState::Failed {
                reason: self.redactor.redact_str(&error.to_string()),
            },
        });
        result
    }

    fn linked(&self, name: &str) -> Result<Repository> {
        let name = safe_name(name)?;
        let branch = format!("hitch-{name}");
        let repo = Repository::open(&self.source)?;
        let tree = repo.find_worktree(&branch)?;
        let path = checked_path(&self.worktree_root, Path::new(&name), false)?;
        tree.validate()?;
        if tree.path().canonicalize()? != path.canonicalize()? {
            return Err(WorkspaceError::UnsafePath);
        }
        let linked = Repository::open(&path)?;
        if linked.path().canonicalize()?
            != repo
                .commondir()
                .join("worktrees")
                .join(&branch)
                .canonicalize()?
        {
            return Err(WorkspaceError::UnsafePath);
        }
        if linked.head()?.name()? != format!("refs/heads/{branch}")
            || linked
                .workdir()
                .ok_or(WorkspaceError::UnsafePath)?
                .canonicalize()?
                != path.canonicalize()?
            || !path.join(".git").symlink_metadata()?.is_file()
        {
            return Err(WorkspaceError::UnsafePath);
        }
        Ok(linked)
    }

    pub fn worker_baseline(&self, name: &str) -> Result<String> {
        let linked = self.linked(name)?;
        let marker = linked.path().join("hitch-created");
        let metadata = marker.symlink_metadata()?;
        if !metadata.is_file() || metadata.len() != 40 {
            return Err(WorkspaceError::UnsafePath);
        }
        let id = git2::Oid::from_str(&fs::read_to_string(marker)?)?;
        Ok(linked.find_commit(id)?.id().to_string())
    }

    /// Commit only tracked changes. Never replace partially staged content.
    pub fn commit_worker(&self, name: &str, baseline: &str) -> Result<String> {
        let repo = self.linked(name)?;
        let head = repo.head()?;
        let parent = head.peel_to_commit()?;
        let initial = git2::Oid::from_str(baseline)?;
        if (parent.id() != initial && !repo.graph_descendant_of(parent.id(), initial)?)
            || repo.state() != git2::RepositoryState::Clean
            || repo.index()?.has_conflicts()
        {
            return Err(WorkspaceError::WorktreeBusy);
        }
        let root = repo.workdir().ok_or(WorkspaceError::UnsafePath)?;
        let mut index = repo.index()?;
        for entry in repo.statuses(None)?.iter() {
            let status = entry.status();
            if status == Status::WT_NEW {
                continue;
            }
            let path = entry.path()?;
            if path.split('/').any(crate::inspect::is_sensitive_filename)
                || (status.intersects(
                    Status::INDEX_MODIFIED
                        | Status::INDEX_NEW
                        | Status::INDEX_DELETED
                        | Status::INDEX_RENAMED
                        | Status::INDEX_TYPECHANGE,
                ) && status.intersects(
                    Status::WT_MODIFIED
                        | Status::WT_DELETED
                        | Status::WT_TYPECHANGE
                        | Status::WT_NEW,
                ))
            {
                return Err(WorkspaceError::WorktreeBusy);
            }
            let path = Path::new(path);
            // An ignored working copy after rm --cached does not set WT_NEW.
            if status.is_index_deleted()
                && !matches!(root.join(path).symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound)
            {
                return Err(WorkspaceError::WorktreeBusy);
            }
            if status.is_wt_deleted() {
                index.remove_path(path)?;
            } else if status.is_wt_modified() || status.is_wt_typechange() {
                checked_path(root, path, false)?;
                self.check_commit_bytes(&fs::read(root.join(path))?)?;
                index.add_path(path)?;
            }
        }
        let tree = repo.find_tree(index.write_tree()?)?;
        // A worker can commit before handing back a clean checkout.
        let base = repo.find_commit(initial)?.tree()?;
        for delta in repo
            .diff_tree_to_tree(Some(&base), Some(&tree), None)?
            .deltas()
        {
            if delta.status() == git2::Delta::Deleted {
                continue;
            }
            let file = delta.new_file();
            let path = file
                .path()
                .and_then(Path::to_str)
                .ok_or(WorkspaceError::UnsafePath)?;
            if path.split('/').any(crate::inspect::is_sensitive_filename) {
                return Err(WorkspaceError::UnsafePath);
            }
            self.check_commit_bytes(repo.find_blob(file.id())?.content())?;
        }
        if tree.id() == parent.tree_id() {
            return Ok(parent.id().to_string());
        }
        let sig = git2::Signature::now("Hitch Worker", "worker@hitch.invalid")?;
        let commit = repo.commit(None, &sig, &sig, "Worker delivery", &tree, &[&parent])?;
        // An endpoint may have switched HEAD. CAS only the named isolation ref.
        let branch = format!("refs/heads/hitch-{}", safe_name(name)?);
        if repo.head()?.name()? != branch {
            return Err(WorkspaceError::UnsafePath);
        }
        repo.reference_matching(&branch, commit, true, parent.id(), "Worker delivery")?;
        index.write()?;
        Ok(commit.to_string())
    }

    fn check_commit_bytes(&self, bytes: &[u8]) -> Result<()> {
        let text = String::from_utf8_lossy(bytes);
        if self.redactor.redact_credentials(&text) != text {
            return Err(WorkspaceError::UnsafePath);
        }
        Ok(())
    }

    pub fn worker_patch(
        &self,
        name: &str,
        baseline: &str,
    ) -> Result<(Vec<u8>, Vec<WorkerOmission>)> {
        const FILE_LIMIT: u64 = 1024 * 1024;
        const PATCH_LIMIT: usize = 8 * 1024 * 1024;
        let repo = self.linked(name)?;
        let base = repo.find_commit(git2::Oid::from_str(baseline)?)?.tree()?;
        let mut options = git2::DiffOptions::new();
        options
            .include_untracked(true)
            .recurse_untracked_dirs(true)
            .max_size(FILE_LIMIT as i64);
        let diff = repo.diff_tree_to_workdir_with_index(Some(&base), Some(&mut options))?;
        let mut bytes = Vec::new();
        let mut omitted = Vec::new();
        for (i, d) in diff.deltas().enumerate() {
            let file = d.new_file();
            let path = file
                .path()
                .and_then(Path::to_str)
                .ok_or(WorkspaceError::UnsafePath)?;
            let sensitive = path.contains(['\\', ':'])
                || path.len() > 4096
                || path.split('/').any(crate::inspect::is_sensitive_filename)
                || path.chars().any(char::is_control)
                || self.redactor.redact_credentials(path) != path;
            let reason = if sensitive {
                "sensitive"
            } else if d.status() == git2::Delta::Untracked {
                "untracked"
            } else if file.size() > FILE_LIMIT
                || d.old_file().size() > FILE_LIMIT
                || (!d.old_file().id().is_zero()
                    && repo.odb()?.read_header(d.old_file().id())?.0 as u64 > FILE_LIMIT)
            {
                "too_large"
            } else if let Some(mut patch) = git2::Patch::from_diff(&diff, i)? {
                let buf = patch.to_buf()?;
                if patch.delta().new_file().is_binary()
                    || patch.delta().old_file().is_binary()
                    || buf.contains(&0)
                {
                    "binary"
                } else if bytes.len() + buf.len() > PATCH_LIMIT {
                    "too_large"
                } else if let Ok(text) = std::str::from_utf8(&buf) {
                    if self.redactor.redact_credentials(text) == text {
                        bytes.extend_from_slice(&buf);
                        continue;
                    }
                    "sensitive"
                } else {
                    "binary"
                }
            } else {
                "binary"
            };
            // Omission metadata shares the bounded receipt frame with the task report.
            if omitted.len() == 128 {
                return Err(WorkspaceError::WorktreeBusy);
            }
            omitted.push(WorkerOmission {
                path: if sensitive {
                    "[REDACTED]".into()
                } else {
                    path.into()
                },
                reason: reason.into(),
            });
        }
        Ok((bytes, omitted))
    }

    pub fn remove_delivered_patch(&self, name: &str, baseline: &str) -> Result<()> {
        let linked = self.linked(name)?;
        let head = linked.head()?.peel_to_commit()?;
        if self.worker_baseline(name)? != baseline
            || head.id().to_string() != baseline
            || !linked
                .statuses(Some(
                    StatusOptions::new()
                        .include_untracked(true)
                        .include_ignored(true),
                ))?
                .is_empty()
            || crate::checkpoint::snapshot_workdir_tree_oid(
                linked.workdir().ok_or(WorkspaceError::UnsafePath)?,
            )? != head.tree_id().to_string()
        {
            return Err(WorkspaceError::WorktreeBusy);
        }
        self.prune_clean(name, true)
    }

    /// Explicit removal is for user-managed trees. Worker trees require a delivery ACK.
    pub fn remove_worktree(&self, name: &str) -> Result<()> {
        if name.starts_with("worker-") {
            return Err(WorkspaceError::WorktreeBusy);
        }
        self.prune_clean(name, false)
    }

    fn prune_clean(&self, name: &str, worker: bool) -> Result<()> {
        let linked = self.linked(name)?;
        let branch = format!("hitch-{}", safe_name(name)?);
        let repo = Repository::open(&self.source)?;
        let tree = repo.find_worktree(&branch)?;
        let initial = fs::read_to_string(linked.path().join("hitch-created"))?;
        if (worker && linked.head()?.peel_to_commit()?.id().to_string() != initial)
            || !matches!(tree.is_locked()?, WorktreeLockStatus::Unlocked)
            || !linked
                .statuses(Some(
                    StatusOptions::new()
                        .include_untracked(true)
                        .include_ignored(worker),
                ))?
                .is_empty()
        {
            return Err(WorkspaceError::WorktreeBusy);
        }
        drop(linked);
        tree.prune(Some(
            WorktreePruneOptions::new().valid(true).working_tree(true),
        ))?;
        let mut local = repo.find_branch(&branch, BranchType::Local)?;
        if local
            .get()
            .target()
            .is_some_and(|id| id.to_string() == initial)
        {
            local.delete()?;
        }
        Ok(())
    }
}

fn apply_includes(source: &Path, destination: &Path, custom: &[String]) -> Result<()> {
    let repo = Repository::open(source)?;
    let root = repo.workdir().ok_or(WorkspaceError::UnsafePath)?;
    let rules_path = checked_path(root, Path::new(".worktreeinclude"), false)?;
    let rules = match fs::read_to_string(rules_path) {
        Ok(rules) => rules,
        Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let mut builder = GlobSetBuilder::new();
    for pattern in rules
        .lines()
        .chain(custom.iter().map(String::as_str))
        .map(str::trim)
    {
        if pattern.is_empty() || pattern.starts_with('#') {
            continue;
        }
        if pattern.contains(['\\', ':'])
            || pattern
                .split('/')
                .any(|s| s.is_empty() || s == ".." || s == "." || s.eq_ignore_ascii_case(".git"))
        {
            return Err(WorkspaceError::UnsafePath);
        }
        let prefix: PathBuf = pattern
            .split('/')
            .take_while(|s| !s.contains(['*', '?', '[', '{']))
            .collect();
        checked_path(root, &prefix, false)?;
        builder.add(GlobBuilder::new(pattern).literal_separator(true).build()?);
    }
    let patterns = builder.build()?;
    if patterns.is_empty() {
        return Ok(());
    }
    let mut options = StatusOptions::new();
    options
        .include_ignored(true)
        .recurse_ignored_dirs(true)
        .include_untracked(false);
    let linked = Repository::open(destination)?;
    let index = linked.index()?;
    let mut files = Vec::new();
    let mut exclusions = BTreeSet::new();
    for entry in repo.statuses(Some(&mut options))?.iter() {
        if !entry.status().contains(Status::IGNORED) {
            continue;
        }
        let relative = entry.path()?;
        if !patterns.is_match(relative) {
            continue;
        }
        let path = Path::new(relative);
        let from = checked_path(root, path, false)?;
        let to = checked_path(destination, path, false)?;
        if !from.is_file()
            || to.try_exists()?
            || index.get_path(path, 0).is_some()
            || relative.contains(['\n', '\r', '\\'])
        {
            return Err(WorkspaceError::UnsafePath);
        }
        let mut literal = String::from("/");
        for ch in relative.chars() {
            if matches!(ch, '*' | '?' | '[' | ']' | ' ') {
                literal.push('\\');
            }
            literal.push(ch);
        }
        exclusions.insert(literal);
        files.push(relative.to_owned());
    }
    if files.is_empty() {
        return Ok(());
    }
    // Linked worktrees resolve info/exclude in the common Git directory.
    append_excludes(linked.commondir(), exclusions)?;
    for relative in &files {
        if !linked.is_path_ignored(relative)? {
            return Err(WorkspaceError::UnsafePath);
        }
        let from = checked_path(root, Path::new(relative), false)?;
        let to = checked_path(destination, Path::new(relative), false)?;
        let parent = to.parent().unwrap();
        fs::create_dir_all(parent)?;
        let mut temp = NamedTempFile::new_in(parent)?;
        io::copy(&mut File::open(from)?, &mut temp)?;
        temp.persist_noclobber(to).map_err(|e| e.error)?;
    }
    Ok(())
}

fn append_excludes(common: &Path, mut lines: BTreeSet<String>) -> Result<()> {
    let exclude = checked_path(common, Path::new("info/exclude"), false)?;
    let info = exclude.parent().unwrap();
    fs::create_dir_all(info)?;
    let lock = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(info.join("hitch-exclude.lock"))?;
    FileExt::lock_exclusive(&lock)?;
    let current = match fs::read(&exclude) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e.into()),
    };
    for line in String::from_utf8_lossy(&current).lines() {
        lines.remove(line);
    }
    if !lines.is_empty() {
        let mut temp = NamedTempFile::new_in(info)?;
        temp.write_all(&current)?;
        if !current.is_empty() && !current.ends_with(b"\n") {
            writeln!(temp)?;
        }
        for line in lines {
            writeln!(temp, "{line}")?;
        }
        temp.as_file().sync_all()?;
        temp.persist(exclude).map_err(|e| e.error)?;
    }
    Ok(())
}
