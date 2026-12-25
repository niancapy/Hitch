use std::fs;
use std::path::Path;

use git2::{
    Delta, DiffOptions, FileMode, Index, IndexEntry, IndexEntryExtendedFlag, IndexEntryFlag,
    IndexTime, Oid, Repository, build::CheckoutBuilder,
};
use hitchd_protocol::{ThreadId, TurnCheckpoint, TurnId};
use hitchd_storage::Storage;

use crate::{Result, WorkspaceError, checked_path};

pub struct ShadowCheckpointManager<'a> {
    storage: &'a Storage,
}

#[derive(Debug)]
pub struct RollbackReport {
    pub git_tree_oid: String,
    pub removed_files: usize,
}

fn checkpoint_ref(thread: &ThreadId, turn: &TurnId) -> String {
    // Escape arbitrary IDs injectively, including separators and Windows case aliases.
    fn component(id: &str) -> String {
        use std::fmt::Write;
        let mut name = String::new();
        for b in id.bytes() {
            if b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_') {
                name.push(b as char);
            } else {
                write!(name, "%{b:02x}").unwrap();
            }
        }
        name
    }
    format!(
        "refs/hitch/checkpoints/{}/{}",
        component(&thread.0),
        component(&turn.0)
    )
}

fn workdir_files(repo: &Repository) -> Result<git2::Diff<'_>> {
    let mut options = DiffOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_unmodified(true)
        .include_typechange(true);
    Ok(repo.diff_index_to_workdir(None, Some(&mut options))?)
}

fn snapshot(repo: &Repository) -> Result<Oid> {
    let root = repo.workdir().ok_or(WorkspaceError::UnsafePath)?;
    let files = workdir_files(repo)?;
    let index = repo.index()?;
    let odb = repo.odb()?;
    let mut shadow = Index::new()?;
    for delta in files.deltas() {
        if delta.status() == Delta::Deleted {
            continue;
        }
        let file = delta.new_file();
        let path = file.path().ok_or(WorkspaceError::UnsafePath)?;
        let indexed = delta.old_file().id();
        let id = match file.mode() {
            FileMode::Link => {
                let link = fs::read_link(checked_path(root, path, true)?)?;
                repo.blob(link.as_os_str().as_encoded_bytes())?
            }
            FileMode::Commit if delta.status() == Delta::Untracked => continue,
            FileMode::Commit => indexed,
            // Both flags can hide same-size edits. CRLF normalization can also change size.
            FileMode::Blob | FileMode::BlobExecutable
                if delta.status() == Delta::Unmodified
                    && index.get_path(path, 0).is_some_and(|entry| {
                        entry.flags & IndexEntryFlag::VALID.bits() == 0
                            && entry.flags_extended & IndexEntryExtendedFlag::SKIP_WORKTREE.bits()
                                == 0
                    })
                    && odb.read_header(indexed)?.0 as u64 == file.size() =>
            {
                indexed
            }
            FileMode::Blob | FileMode::BlobExecutable => {
                let absolute = checked_path(root, path, false)?;
                repo.blob(&fs::read(absolute)?)?
            }
            _ => return Err(WorkspaceError::UnsafePath),
        };
        shadow.add(&IndexEntry {
            path: file
                .path_bytes()
                .ok_or(WorkspaceError::UnsafePath)?
                .to_vec(),
            mode: file.mode().into(),
            id,
            ctime: IndexTime::new(0, 0),
            mtime: IndexTime::new(0, 0),
            dev: 0,
            ino: 0,
            uid: 0,
            gid: 0,
            file_size: 0,
            flags: 0,
            flags_extended: 0,
        })?;
    }
    Ok(shadow.write_tree_to(repo)?)
}

pub(crate) fn snapshot_workdir_tree_oid(root: &Path) -> Result<String> {
    let repo = Repository::open(root).map_err(|source| WorkspaceError::NotAGitRepository {
        path: root.to_path_buf(),
        source,
    })?;
    if repo.is_bare() || repo.workdir().is_none() {
        return Err(WorkspaceError::InvalidVerifySpec(format!(
            "workdir is a bare git repository: {}",
            root.display()
        )));
    }
    Ok(snapshot(&repo)?.to_string())
}

pub struct WorktreeSnapshot(Oid);

impl WorktreeSnapshot {
    pub fn capture(root: &Path) -> Result<Self> {
        Ok(Self(snapshot(&Repository::open(root)?)?))
    }

    pub fn tree_oid(&self) -> String {
        self.0.to_string()
    }

    pub fn changes(&self, root: &Path) -> Result<(Vec<String>, String)> {
        let repo = Repository::open(root)?;
        let before = repo.find_tree(self.0)?;
        let after = repo.find_tree(snapshot(&repo)?)?;
        let diff = repo.diff_tree_to_tree(Some(&before), Some(&after), None)?;
        let paths = diff
            .deltas()
            .map(|delta| {
                delta
                    .new_file()
                    .path()
                    .and_then(Path::to_str)
                    .map(str::to_owned)
                    .ok_or(WorkspaceError::UnsafePath)
            })
            .collect::<Result<Vec<_>>>()?;
        let stats = diff.stats()?;
        Ok((
            paths,
            format!(
                "{} files, +{} -{}",
                stats.files_changed(),
                stats.insertions(),
                stats.deletions()
            ),
        ))
    }
}

impl<'a> ShadowCheckpointManager<'a> {
    pub fn new(storage: &'a Storage) -> Self {
        Self { storage }
    }

    pub fn capture_turn_checkpoint(
        &self,
        repo_path: &Path,
        thread_id: &ThreadId,
        turn_id: &TurnId,
        seq_before_turn: u64,
        created_at_ms: i64,
    ) -> Result<TurnCheckpoint> {
        let repo = Repository::open(repo_path)?;
        let oid = snapshot(&repo)?;
        let checkpoint = TurnCheckpoint {
            thread_id: thread_id.clone(),
            turn_id: turn_id.clone(),
            seq_before_turn,
            git_tree_oid: oid.to_string(),
            created_at_ms,
        };
        let name = checkpoint_ref(thread_id, turn_id);
        let mut anchor = repo.reference(&name, oid, false, "Hitch turn checkpoint")?;
        if let Err(error) = self.storage.insert_turn_checkpoint(&checkpoint) {
            anchor.delete()?;
            return Err(error.into());
        }
        Ok(checkpoint)
    }

    /// Call with exclusive workspace access. Never recursively delete untracked directories.
    pub fn rollback_to_checkpoint(
        &self,
        repo_path: &Path,
        checkpoint: &TurnCheckpoint,
    ) -> Result<RollbackReport> {
        let repo = Repository::open(repo_path)?;
        let root = repo.workdir().ok_or(WorkspaceError::UnsafePath)?;
        let oid = Oid::from_str(&checkpoint.git_tree_oid)?;
        let name = checkpoint_ref(&checkpoint.thread_id, &checkpoint.turn_id);
        if repo.refname_to_id(&name)? != oid
            || self
                .storage
                .get_turn_checkpoint(&checkpoint.thread_id, &checkpoint.turn_id)?
                .as_ref()
                != Some(checkpoint)
        {
            return Err(WorkspaceError::InvalidCheckpoint);
        }
        let tree = repo.find_tree(oid)?;
        let mut target = Index::new()?;
        target.read_tree(&tree)?;
        let mut checkout = CheckoutBuilder::new();
        checkout
            .force()
            .update_index(false)
            .disable_filters(true)
            .overwrite_ignored(false)
            .disable_pathspec_match(true);
        let mut has_files = false;
        for entry in target.iter() {
            // A gitlink names a different repository. Leave its workdir alone.
            if entry.mode == u32::from(FileMode::Commit) {
                continue;
            }
            let path = Path::new(
                std::str::from_utf8(&entry.path).map_err(|_| WorkspaceError::UnsafePath)?,
            );
            let absolute = checked_path(root, path, true)?;
            if absolute.is_dir() || (absolute.try_exists()? && repo.is_path_ignored(path)?) {
                return Err(WorkspaceError::UnsafePath);
            }
            checkout.path(path);
            has_files = true;
        }
        let mut extra = Vec::new();
        for delta in workdir_files(&repo)?.deltas() {
            let file = delta.new_file();
            if delta.status() == Delta::Deleted || file.mode() == FileMode::Commit {
                continue;
            }
            let path = file.path().ok_or(WorkspaceError::UnsafePath)?;
            if target.get_path(path, 0).is_none() && !repo.is_path_ignored(path)? {
                extra.push(path.to_owned());
            }
        }
        if has_files {
            repo.checkout_index(Some(&mut target), Some(&mut checkout))?;
        }
        // A turn can delete .gitignore. Respect both the pre-rollback and restored rules.
        let restored = Repository::open(repo_path)?;
        let mut removed_files = 0;
        for path in extra {
            if !restored.is_path_ignored(&path)? {
                fs::remove_file(checked_path(root, &path, true)?)?;
                removed_files += 1;
            }
        }
        Ok(RollbackReport {
            git_tree_oid: oid.to_string(),
            removed_files,
        })
    }
}
