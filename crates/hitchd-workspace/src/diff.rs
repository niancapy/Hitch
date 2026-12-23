use std::fmt::Write;
use std::path::Path;

use git2::{Delta, DiffFindOptions, DiffOptions, ErrorCode, Oid, Patch, Repository};
use hitchd_protocol::{
    DiffFile, DiffHunk, DiffLine, DiffLineKind, DiffSide, ReviewBatchSubmission,
};

use crate::{Result, WorkspaceError};

/// A missing old/new path denotes addition/deletion. Different paths denote a rename.
pub fn workspace_diff(repo_path: &Path, base_tree_oid: Option<&str>) -> Result<Vec<DiffFile>> {
    let repo = Repository::open(repo_path)?;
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
    let mut diff = repo.diff_tree_to_workdir(base.as_ref(), Some(&mut options))?;
    diff.find_similar(Some(
        DiffFindOptions::new().renames(true).for_untracked(true),
    ))?;
    let mut files = Vec::new();
    for (i, delta) in diff.deltas().enumerate() {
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
