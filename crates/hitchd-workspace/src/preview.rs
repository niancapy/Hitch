//! Bounded owner reads. The gateway resolves the mount on its owning node.
use crate::{Result, WorkspaceError, checked_path, inspect};
use hitchd_protocol::{
    WorkspaceDirEntry, WorkspaceEntryKind, WorkspaceListDirParams, WorkspaceListDirResult,
    WorkspaceReadFileParams, WorkspaceReadFileResult,
};
use hitchd_storage::{SecretRedactor, StreamingRedactor};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

fn resolve(root: &Path, relative: &str) -> Result<PathBuf> {
    if !relative.is_empty()
        && (relative.contains(['\\', ':', '\0'])
            || relative
                .split('/')
                .any(|s| s.is_empty() || s.ends_with(['.', ' '])))
    {
        return Err(WorkspaceError::UnsafePath);
    }
    let path = checked_path(root, Path::new(relative), false)?;
    if path.canonicalize()? != path {
        return Err(WorkspaceError::UnsafePath);
    }
    Ok(path)
}

pub fn list_dir(root: &Path, p: WorkspaceListDirParams) -> Result<WorkspaceListDirResult> {
    let relative = p.relative_path.unwrap_or_default();
    let dir = resolve(root, &relative)?;
    if !dir.is_dir() {
        return Err(WorkspaceError::UnsafePath);
    }
    let repo = inspect::local_repo(root);
    let include_ignored = p.include_ignored.unwrap_or(false);
    let ignored_dir = relative
        .split('/')
        .any(|s| matches!(s, "node_modules" | "target"));
    if ignored_dir && !include_ignored {
        return Ok(WorkspaceListDirResult {
            mount_id: p.mount_id,
            relative_path: relative,
            entries: vec![],
            truncated: false,
        });
    }
    let limit = p.limit.unwrap_or(500).min(1000) as usize;
    let mut entries = BTreeMap::new();
    let mut truncated = false;
    for child in fs::read_dir(dir)? {
        let child = child?;
        let Ok(name) = child.file_name().into_string() else {
            continue;
        };
        if name.eq_ignore_ascii_case(".git") {
            continue;
        }
        let relative_path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        let ignored = ignored_dir
            || matches!(name.as_str(), "node_modules" | "target")
            || repo
                .as_ref()
                .is_some_and(|r| r.is_path_ignored(&relative_path).unwrap_or(true));
        if ignored && !include_ignored {
            continue;
        }
        let ty = child.file_type()?;
        let kind = if ty.is_dir() {
            WorkspaceEntryKind::Dir
        } else if ty.is_file() {
            WorkspaceEntryKind::File
        } else if ty.is_symlink() {
            WorkspaceEntryKind::Symlink
        } else {
            continue;
        };
        // Keep only the first page in directory/name order, regardless of filesystem order.
        entries.insert((!ty.is_dir(), name), (relative_path, kind, ignored, child));
        if entries.len() > limit {
            entries.pop_last();
            truncated = true;
        }
    }
    let entries = entries
        .into_iter()
        .map(|((_, name), (relative_path, kind, ignored, child))| {
            Ok(WorkspaceDirEntry {
                name,
                relative_path,
                kind,
                ignored,
                size_bytes: if kind == WorkspaceEntryKind::File {
                    child.metadata()?.len()
                } else {
                    0
                },
            })
        })
        .collect::<Result<_>>()?;
    Ok(WorkspaceListDirResult {
        mount_id: p.mount_id,
        relative_path: relative,
        entries,
        truncated,
    })
}

pub fn read_file(
    root: &Path,
    p: WorkspaceReadFileParams,
    redactor: &SecretRedactor,
) -> Result<WorkspaceReadFileResult> {
    if p.relative_path
        .split('/')
        .any(inspect::is_sensitive_filename)
    {
        return Err(WorkspaceError::UnsafePath);
    }
    redactor.load_workspace_env_files(root)?;
    let limit = p.max_bytes.unwrap_or(64 * 1024).min(256 * 1024);
    let (content, size_bytes, truncated) =
        read_text_prefix(root, &p.relative_path, limit, redactor)?;
    Ok(WorkspaceReadFileResult {
        mount_id: p.mount_id,
        relative_path: p.relative_path,
        is_binary: content.is_none(),
        content: content.unwrap_or_default(),
        size_bytes,
        truncated,
    })
}

/// The caller applies its document allowlist. None denotes a binary prefix.
pub fn read_text_prefix(
    root: &Path,
    relative: &str,
    limit: u32,
    redactor: &SecretRedactor,
) -> Result<(Option<String>, u64, bool)> {
    let path = resolve(root, relative)?;
    let expected = path.symlink_metadata()?;
    if !expected.is_file() {
        return Err(WorkspaceError::UnsafePath);
    }
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(&path)?;
    let actual = file.metadata()?;
    if !actual.is_file() || resolve(root, relative)? != path {
        return Err(WorkspaceError::UnsafePath);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if actual.nlink() != 1 || (expected.dev(), expected.ino()) != (actual.dev(), actual.ino()) {
            return Err(WorkspaceError::UnsafePath);
        }
    }
    let size = actual.len();
    let mut bytes = Vec::new();
    file.take(u64::from(limit) + 1).read_to_end(&mut bytes)?;
    let limit = limit as usize;
    let truncated = bytes.len() > limit;
    let binary = Ok((None, size, truncated));
    if bytes.contains(&0) {
        return binary;
    }
    let text = match std::str::from_utf8(&bytes) {
        Ok(text) => text,
        Err(e) if e.error_len().is_none() && size > bytes.len() as u64 => {
            std::str::from_utf8(&bytes[..e.valid_up_to()]).unwrap()
        }
        Err(_) => return binary,
    };
    let mut content = redact_preview(text, truncated, redactor);
    let truncated = truncated || content.len() > limit;
    inspect::truncate_utf8_in_place(&mut content, limit);
    Ok((Some(content), size, truncated))
}

fn redact_preview(text: &str, truncated: bool, redactor: &SecretRedactor) -> String {
    let safe = if truncated {
        StreamingRedactor::default().push(text, redactor)
    } else {
        redactor.redact_str(text)
    };
    let mut prefix = inspect::redact_url_userinfo(&safe, truncated);
    // NUL cannot occur in text previews. Hide escaped quotes from the inline matcher.
    let escaped = prefix.contains("\\\"") || prefix.contains("\\'");
    if escaped {
        prefix = prefix
            .replace("\\\\", "\0b")
            .replace("\\\"", "\0d")
            .replace("\\'", "\0s");
    }
    if truncated {
        // Close either kind of unfinished value, including on an arbitrarily long line.
        prefix.push_str("\"'");
    }
    let mut content = redactor.redact_credentials(&prefix);
    if truncated {
        if content.ends_with("\"'") {
            content.truncate(content.len() - 2);
        } else if content.ends_with('\'') {
            content.pop();
        }
    }
    if escaped {
        content = content
            .replace("\0b", "\\\\")
            .replace("\0d", "\\\"")
            .replace("\0s", "\\'");
    }
    content
}
