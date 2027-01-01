use std::fmt::Write;
use std::fs;
use std::path::{Component, Path, PathBuf};

use git2::{Delta, DiffFindOptions, DiffOptions, ErrorCode, Oid, Patch, Repository};
use hitchd_protocol::{
    DiffFile, DiffHunk, DiffLine, DiffLineKind, DiffSide, ReviewBatchSubmission,
};

use crate::{Result, WorkspaceError, checked_path};

fn open_workspace_repo(workspace_path: &Path) -> Result<(Repository, PathBuf)> {
    let canonical = fs::canonicalize(workspace_path)?;
    let mut git_root = None;
    for ancestor in canonical.ancestors() {
        if ancestor.join(".git").try_exists()? {
            git_root = Some(ancestor.to_path_buf());
            break;
        }
    }
    let Some(root_dir) = git_root else {
        return Err(WorkspaceError::NotAGitRepository {
            path: workspace_path.to_path_buf(),
            source: git2::Error::from_str("not a git repository"),
        });
    };
    let repo = Repository::open(&root_dir)?;
    if repo.is_bare() {
        return Err(WorkspaceError::NotAGitRepository {
            path: workspace_path.to_path_buf(),
            source: git2::Error::from_str("bare repository has no working tree"),
        });
    }
    let workdir = repo.workdir().ok_or(WorkspaceError::UnsafePath)?;
    let canonical_workdir = fs::canonicalize(workdir)?;
    let prefix = canonical
        .strip_prefix(&canonical_workdir)
        .map_err(|_| WorkspaceError::UnsafePath)?
        .to_owned();
    if !prefix.as_os_str().is_empty() {
        checked_path(workdir, &prefix, false)?;
    }
    Ok((repo, prefix))
}

fn git_relative_prefix(prefix: &Path) -> Result<Option<String>> {
    let mut parts = Vec::new();
    for component in prefix.components() {
        match component {
            Component::Normal(part) => {
                parts.push(part.to_str().ok_or(WorkspaceError::UnsafePath)?);
            }
            Component::CurDir => {}
            _ => return Err(WorkspaceError::UnsafePath),
        }
    }
    if parts.is_empty() {
        Ok(None)
    } else {
        Ok(Some(parts.join("/")))
    }
}

/// A missing old/new path denotes addition/deletion. Different paths denote a rename.
/// When `repo_path` is a subdirectory of a Git repository, the diff is strictly scoped
/// to that literal subdirectory prefix before rename detection runs.
pub fn workspace_diff(repo_path: &Path, base_tree_oid: Option<&str>) -> Result<Vec<DiffFile>> {
    let (repo, prefix) = open_workspace_repo(repo_path)?;
    let prefix_spec = git_relative_prefix(&prefix)?;
    let base = match base_tree_oid {
        Some(oid) => Some(repo.find_tree(Oid::from_str(oid)?)?),
        None => match repo.head() {
            Ok(head) => Some(head.peel_to_tree()?),
            Err(error) if error.code() == ErrorCode::UnbornBranch => None,
            Err(error) => return Err(error.into()),
        },
    };
    let mut options = DiffOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .show_untracked_content(true);
    if let Some(ref literal_prefix) = prefix_spec {
        options.disable_pathspec_match(true).pathspec(literal_prefix);
    }
    let mut diff = repo.diff_tree_to_workdir(base.as_ref(), Some(&mut options))?;
    diff.find_similar(Some(
        DiffFindOptions::new().renames(true).for_untracked(true),
    ))?;
    let mut files = Vec::new();
    for (i, delta) in diff.deltas().enumerate() {
        let in_scope = |file: git2::DiffFile<'_>| -> Result<bool> {
            let Some(file_path) = file.path() else {
                return Err(WorkspaceError::UnsafePath);
            };
            Ok(prefix.as_os_str().is_empty() || file_path.starts_with(&prefix))
        };
        let old_in_scope = match delta.status() {
            Delta::Added | Delta::Untracked => true,
            _ => in_scope(delta.old_file())?,
        };
        let new_in_scope = match delta.status() {
            Delta::Deleted => true,
            _ => in_scope(delta.new_file())?,
        };
        if !old_in_scope || !new_in_scope {
            continue;
        }
        let patch = Patch::from_diff(&diff, i)?;
        let path = |file: git2::DiffFile<'_>| {
            file.path()
                .and_then(Path::to_str)
                .map(str::to_owned)
                .ok_or(WorkspaceError::UnsafePath)
        };
        let old_path = match delta.status() {
            Delta::Added | Delta::Untracked => None,
            _ => Some(path(delta.old_file())?),
        };
        let new_path = match delta.status() {
            Delta::Deleted => None,
            _ => Some(path(delta.new_file())?),
        };
        let mut file = DiffFile {
            old_path,
            new_path,
            binary: delta.old_file().is_binary() || delta.new_file().is_binary(),
            hunks: Vec::new(),
        };
        if let Some(patch) = patch {
            for h in 0..patch.num_hunks() {
                let (hunk, count) = patch.hunk(h)?;
                let mut lines = Vec::with_capacity(count);
                for l in 0..count {
                    let line = patch.line_in_hunk(h, l)?;
                    let kind = match line.origin() {
                        ' ' => DiffLineKind::Context,
                        '+' => DiffLineKind::Addition,
                        '-' => DiffLineKind::Deletion,
                        _ => continue, // EOF markers have no source line.
                    };
                    lines.push(DiffLine {
                        kind,
                        old_line: line.old_lineno(),
                        new_line: line.new_lineno(),
                        content: String::from_utf8_lossy(line.content())
                            .trim_end_matches(['\r', '\n'])
                            .to_owned(),
                    });
                }
                file.hunks.push(DiffHunk {
                    old_start: hunk.old_start(),
                    old_lines: hunk.old_lines(),
                    new_start: hunk.new_start(),
                    new_lines: hunk.new_lines(),
                    header: String::from_utf8_lossy(hunk.header()).trim_end().to_owned(),
                    lines,
                });
            }
        }
        files.push(file);
    }
    Ok(files)
}

pub fn format_review_batch_prompt(batch: &ReviewBatchSubmission, files: &[DiffFile]) -> String {
    let mut prompt = format!(
        "Address these review comments for thread {}, turn {}, tree {}.\n",
        batch.thread_id.0, batch.turn_id.0, batch.git_tree_oid
    );
    for (i, note) in batch.annotations.iter().enumerate() {
        let old = note.side == DiffSide::Old;
        let side = if old { "old" } else { "new" };
        writeln!(
            prompt,
            "\n{}. {} ({side} lines {}-{})\n{}",
            i + 1,
            note.path,
            note.start_line,
            note.end_line,
            note.body_md
        )
        .unwrap();
        let file = files.iter().find(|f| {
            let path = if old { &f.old_path } else { &f.new_path };
            path.as_ref() == Some(&note.path)
        });
        if let Some(file) = file {
            for line in file.hunks.iter().flat_map(|h| &h.lines) {
                let number = if old { line.old_line } else { line.new_line };
                if let Some(n) = number.filter(|n| (note.start_line..=note.end_line).contains(n)) {
                    writeln!(prompt, "    {n} | {}", line.content).unwrap();
                }
            }
        }
    }
    prompt
}

/// Porcelain-style metadata only. Never materialize patches or refresh the on-disk index.
pub fn handoff_status(
    root: &Path,
    redactor: &hitchd_storage::SecretRedactor,
) -> Result<(Option<String>, Vec<String>)> {
    use git2::{Status, StatusOptions};
    let (repo, prefix) = match open_workspace_repo(root) {
        Err(WorkspaceError::NotAGitRepository { .. }) => return Ok((None, vec![])),
        other => other?,
    };
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .no_refresh(true)
        .update_index(false);
    if let Some(path) = git_relative_prefix(&prefix)? {
        opts.disable_pathspec_match(true).pathspec(path);
    }
    let mut summary = String::new();
    let mut files = vec![];
    for entry in repo.statuses(Some(&mut opts))?.iter() {
        let Some(path) = entry
            .path()
            .ok()
            .and_then(|s| Path::new(s).strip_prefix(&prefix).ok())
        else {
            continue;
        };
        let Some(name) = path.to_str() else { continue };
        if name.len() > 512
            || name.chars().any(char::is_control)
            || name
                .split(['/', '\\'])
                .any(crate::inspect::is_sensitive_filename)
            || checked_path(root, path, false).is_err()
            || redactor.redact_credentials(name) != name
        {
            continue;
        }
        if files.len() == 128 || summary.len() + name.len() + 8 > 4096 {
            summary.push('…');
            break;
        }
        let flags = entry.status();
        let code = if flags.is_conflicted() {
            "UU"
        } else if flags.contains(Status::WT_NEW) {
            "??"
        } else if flags.intersects(Status::WT_DELETED | Status::INDEX_DELETED) {
            "D"
        } else if flags.contains(Status::INDEX_NEW) {
            "A"
        } else {
            "M"
        };
        writeln!(summary, "{code} {name}").unwrap();
        files.push(name.to_owned());
    }
    Ok((Some(summary.trim_end().to_owned()), files))
}
