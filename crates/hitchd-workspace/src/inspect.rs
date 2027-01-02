//! Strictly read-only candidate workspace inspector for cross-device project takeover.
//!
//! Security invariants:
//! - Never executes any command inside the inspected directory.
//! - Rejects missing or non-directory paths and skips any symlink/junction escaping `canonical_root`.
//! - Physically blacklists sensitive filenames (`.env*`, private keys, credentials, secrets, tokens).
//! - Redacts all extracted document excerpts, entries, branch names, and commit summaries via
//!   [`SecretRedactor`], and strips embedded credentials from normalized Git remote URLs.
//! - Strictly bounds serialized JSON output to [`WORKSPACE_INSPECTION_MAX_JSON_BYTES`] (16 KiB UTF-8).

use crate::{Result, WorkspaceError};
use git2::{Repository, RepositoryOpenFlags, Sort};
use hitchd_protocol::{
    MAX_SAFE_INTEGER, NodeId, WORKSPACE_INSPECTION_MAX_JSON_BYTES, WorkspaceCommitSummary,
    WorkspaceDocExcerpt, WorkspaceInspectionSummary,
};
use hitchd_storage::SecretRedactor;
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

const MAX_TOP_LEVEL_ENTRIES: usize = 64;
const MAX_RECENT_COMMITS: usize = 15;
const MAX_DOC_READ_BYTES: u64 = 32 * 1024;
const MAX_SINGLE_DOC_BYTES: usize = 3_072;
const MAX_COMMIT_SUMMARY_BYTES: usize = 200;
const MAX_VERIFY_COMMANDS: usize = 8;

/// Priority-ordered whitelist of repository documentation and manifest files.
const DOC_WHITELIST: &[&str] = &[
    "AGENTS.md",
    "CLAUDE.md",
    "README.md",
    "ARCHITECTURE.md",
    "Cargo.toml",
    "package.json",
    "pyproject.toml",
    "go.mod",
    "Makefile",
];

/// Returns `true` when `filename` matches the physical sensitive-file blacklist (case-insensitive).
pub fn is_sensitive_filename(filename: &str) -> bool {
    let trimmed = filename.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with(".env") {
        return true;
    }
    if lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".p12")
        || lower.ends_with(".pfx")
        || lower.ends_with(".ppk")
        || lower.ends_with(".jks")
        || lower.ends_with(".keystore")
    {
        return true;
    }
    if lower.starts_with("id_rsa")
        || lower.starts_with("id_ed25519")
        || lower.starts_with("id_ecdsa")
        || lower.starts_with("id_dsa")
        || lower.contains("credentials")
        || lower.contains("secret")
        || lower.contains("token")
    {
        return true;
    }
    matches!(
        lower.as_str(),
        "auth.json" | ".npmrc" | ".pypirc" | ".netrc" | ".git-credentials" | "kubeconfig"
    )
}

/// Normalizes SSH/HTTPS/Git remote URLs into lowercase `host/owner/repo` while stripping
/// all embedded credentials, query parameters, fragments, trailing slashes, and `.git` suffixes.
pub fn normalize_git_remote(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Strip query and fragment first because either may contain tokens.
    let without_qf = trimmed.split(['?', '#']).next()?.trim();
    if without_qf.is_empty() {
        return None;
    }

    let (scheme, host_and_port, raw_path) = if let Some((scheme_part, rest)) =
        without_qf.split_once("://")
    {
        let scheme = scheme_part.to_ascii_lowercase();
        if !matches!(
            scheme.as_str(),
            "https" | "http" | "ssh" | "git" | "git+ssh" | "ssh+git"
        ) {
            return None;
        }
        let (authority, path_part) = rest.split_once('/')?;
        // Strip any embedded `user[:pass]@` credentials completely.
        let host_port = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        (scheme, host_port, path_part)
    } else {
        // Reject Windows drive paths (`C:\...`) or absolute local paths (`/foo/bar`).
        if without_qf.starts_with('/') || without_qf.contains('\\') {
            return None;
        }
        let (left, path_part) = without_qf.split_once(':')?;
        // SCP-like syntax requires either `user@host:path` or `host.tld:path` (not single-letter drive).
        if left.len() <= 1 && left.chars().all(|c| c.is_ascii_alphabetic()) {
            return None;
        }
        let host_port = left.rsplit_once('@').map_or(left, |(_, host)| host);
        if host_port.is_empty() || (!left.contains('@') && !host_port.contains('.')) {
            return None;
        }
        ("ssh".to_owned(), host_port, path_part)
    };

    let host_port = normalize_host_port(&scheme, host_and_port)?;
    let path_segments: Vec<String> = raw_path
        .trim_matches('/')
        .split('/')
        .filter(|seg| !seg.is_empty())
        .map(|seg| seg.to_ascii_lowercase())
        .collect();
    if path_segments.is_empty() || path_segments.iter().any(|s| s == "." || s == "..") {
        return None;
    }

    let mut normalized_path = path_segments.join("/");
    if let Some(stripped) = normalized_path.strip_suffix(".git") {
        normalized_path = stripped.trim_end_matches('/').to_owned();
    }
    if normalized_path.is_empty() {
        return None;
    }

    Some(format!("{host_port}/{normalized_path}"))
}

fn normalize_host_port(scheme: &str, raw_host_port: &str) -> Option<String> {
    let trimmed = raw_host_port.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.contains(char::is_whitespace) || trimmed.contains('/') {
        return None;
    }
    let default_port = match scheme {
        "http" => Some("80"),
        "https" => Some("443"),
        "ssh" | "git+ssh" | "ssh+git" => Some("22"),
        "git" => Some("9418"),
        _ => None,
    };
    if let Some(rest) = trimmed.strip_prefix('[') {
        // Bracketed IPv6 host `[::1]:2222`
        let (addr, after) = rest.split_once(']')?;
        if addr.is_empty() {
            return None;
        }
        if let Some(port) = after.strip_prefix(':') {
            if !port.chars().all(|c| c.is_ascii_digit()) || port.is_empty() {
                return None;
            }
            if default_port == Some(port) {
                return Some(format!("[{addr}]"));
            }
            return Some(format!("[{addr}]:{port}"));
        }
        if !after.is_empty() {
            return None;
        }
        return Some(format!("[{addr}]"));
    }

    if let Some((host, port)) = trimmed.rsplit_once(':') {
        if host.is_empty() || port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        if default_port == Some(port) {
            Some(host.to_owned())
        } else {
            Some(format!("{host}:{port}"))
        }
    } else {
        Some(trimmed)
    }
}

/// Returns the current host platform tag (e.g. `windows-x86_64`, `macos-aarch64`, `linux-x86_64`).
pub fn current_platform_tag() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

/// Inspects a candidate workspace directory strictly read-only, enforcing symlink containment,
/// sensitive-file blacklisting, secret redaction, and the 16 KiB UTF-8 JSON budget.
pub fn inspect_candidate(
    node_id: &NodeId,
    path: &Path,
    redactor: &SecretRedactor,
) -> Result<WorkspaceInspectionSummary> {
    let raw_str = path.to_string_lossy();
    if raw_str.trim().is_empty() || raw_str.contains('\0') {
        return Err(WorkspaceError::UnsafePath);
    }

    let canonical_root = fs::canonicalize(path)?;
    let root_meta = fs::metadata(&canonical_root)?;
    if !root_meta.is_dir() {
        return Err(WorkspaceError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "candidate workspace path is not a directory",
        )));
    }

    let top_level_entries = collect_top_level_entries(&canonical_root, redactor)?;
    let (doc_excerpts, docs_truncated) = collect_doc_excerpts(&canonical_root, redactor);
    let (git_remote_normalized, git_branch, recent_commits) =
        inspect_git_metadata(&canonical_root, redactor);
    let suggested_verify_commands = infer_verify_commands(&canonical_root, redactor);

    let mut summary = WorkspaceInspectionSummary {
        node_id: node_id.clone(),
        canonical_path: format_display_path(&canonical_root),
        platform_tag: current_platform_tag(),
        git_remote_normalized,
        git_branch,
        recent_commits,
        top_level_entries,
        doc_excerpts,
        suggested_verify_commands,
        truncated: docs_truncated,
    };
    summary.enforce_json_budget(WORKSPACE_INSPECTION_MAX_JSON_BYTES);
    Ok(summary)
}

fn format_display_path(canonical_root: &Path) -> String {
    let raw = canonical_root.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_owned();
        }
    }
    raw.into_owned()
}

/// Resolves `candidate` and returns `Some(canonical_target)` ONLY when `candidate` exists
/// and resolves strictly inside `canonical_root` (blocking symlink & junction escapes).
fn resolve_contained_path(canonical_root: &Path, candidate: &Path) -> Option<PathBuf> {
    let _link_meta = candidate.symlink_metadata().ok()?;
    let resolved = fs::canonicalize(candidate).ok()?;
    if !resolved.starts_with(canonical_root) {
        return None;
    }
    Some(resolved)
}

fn collect_top_level_entries(
    canonical_root: &Path,
    redactor: &SecretRedactor,
) -> Result<Vec<String>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(canonical_root)? {
        let Ok(entry) = entry else {
            continue;
        };
        let name_os = entry.file_name();
        let name = name_os.to_string_lossy();
        if name == ".git" || is_sensitive_filename(&name) {
            continue;
        }
        let Some(resolved) = resolve_contained_path(canonical_root, &entry.path()) else {
            continue;
        };
        if resolved
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(is_sensitive_filename)
        {
            continue;
        }
        let Ok(meta) = fs::metadata(&resolved) else {
            continue;
        };
        let mut label = redactor.redact_str(&name);
        if meta.is_dir() {
            label.push('/');
        }
        entries.push(label);
    }
    entries.sort();
    entries.dedup();
    entries.truncate(MAX_TOP_LEVEL_ENTRIES);
    Ok(entries)
}

fn read_contained_text_file(
    canonical_root: &Path,
    relative_name: &str,
    max_read_bytes: u64,
) -> Option<(String, bool)> {
    if is_sensitive_filename(relative_name) {
        return None;
    }
    let candidate = canonical_root.join(relative_name);
    let resolved = resolve_contained_path(canonical_root, &candidate)?;
    if resolved
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(is_sensitive_filename)
    {
        return None;
    }
    let file = File::open(&resolved).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut buf = Vec::new();
    file.take(max_read_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .ok()?;
    let exceeded_cap = (buf.len() as u64) > max_read_bytes;
    if exceeded_cap {
        buf.truncate(max_read_bytes as usize);
    }
    let (decoded, trimmed_incomplete) = decode_utf8_prefix(&buf);
    Some((decoded, exceeded_cap || trimmed_incomplete))
}

fn decode_utf8_prefix(bytes: &[u8]) -> (String, bool) {
    match std::str::from_utf8(bytes) {
        Ok(valid) => (valid.to_owned(), false),
        Err(err) if err.error_len().is_none() => {
            // Cut in the middle of a trailing multi-byte UTF-8 sequence.
            let prefix = &bytes[..err.valid_up_to()];
            (
                String::from_utf8_lossy(prefix).into_owned(),
                err.valid_up_to() < bytes.len(),
            )
        }
        Err(_) => (String::from_utf8_lossy(bytes).into_owned(), false),
    }
}

fn collect_doc_excerpts(
    canonical_root: &Path,
    redactor: &SecretRedactor,
) -> (Vec<WorkspaceDocExcerpt>, bool) {
    let mut excerpts = Vec::new();
    let mut any_truncated = false;
    for &filename in DOC_WHITELIST {
        let Some((raw_text, mut truncated)) =
            read_contained_text_file(canonical_root, filename, MAX_DOC_READ_BYTES)
        else {
            continue;
        };
        let mut sanitized = sanitize_text_secrets(redactor, &raw_text);
        if sanitized.len() > MAX_SINGLE_DOC_BYTES {
            truncate_utf8_in_place(&mut sanitized, MAX_SINGLE_DOC_BYTES);
            truncated = true;
        }
        if truncated {
            any_truncated = true;
        }
        excerpts.push(WorkspaceDocExcerpt {
            path: filename.to_owned(),
            excerpt: sanitized,
            truncated,
        });
    }
    (excerpts, any_truncated)
}

fn sanitize_text_secrets(redactor: &SecretRedactor, text: &str) -> String {
    let redacted = redactor.redact_str(text);
    redact_url_userinfo(&redacted, false)
}

/// Strips `user:pass@` or `token@` credentials embedded in URLs inside freeform text.
pub(crate) fn redact_url_userinfo(input: &str, truncated: bool) -> String {
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some(rel_idx) = input[cursor..].find("://") {
        let scheme_end = cursor + rel_idx + 3;
        out.push_str(&input[cursor..scheme_end]);
        let rest = &input[scheme_end..];
        let authority_end = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"'))
            .unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        if truncated && authority_end == rest.len() {
            // A later @ could turn the entire unfinished authority into userinfo.
            out.push_str("[REDACTED]");
        } else if let Some((_, host)) = authority.rsplit_once('@') {
            out.push_str("[REDACTED]@");
            out.push_str(host);
        } else {
            out.push_str(authority);
        }
        cursor = scheme_end + authority_end;
    }
    out.push_str(&input[cursor..]);
    out
}

pub(crate) fn truncate_utf8_in_place(text: &mut String, max_bytes: usize) {
    if text.len() <= max_bytes {
        return;
    }
    let mut end = max_bytes;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
}

pub(crate) fn local_repo(canonical_root: &Path) -> Option<Repository> {
    // NTFS junctions can redirect .git without reporting a symlink.
    let dot_git = canonical_root.join(".git");
    if dot_git.symlink_metadata().is_ok()
        && resolve_contained_path(canonical_root, &dot_git).is_none()
    {
        return None;
    }
    Repository::open_ext(
        canonical_root,
        RepositoryOpenFlags::NO_SEARCH,
        std::iter::empty::<&Path>(),
    )
    .ok()
}

fn inspect_git_metadata(
    canonical_root: &Path,
    redactor: &SecretRedactor,
) -> (Option<String>, Option<String>, Vec<WorkspaceCommitSummary>) {
    let Some(repo) = local_repo(canonical_root) else {
        return (None, None, Vec::new());
    };

    let git_remote_normalized = repo
        .find_remote("origin")
        .ok()
        .and_then(|remote| remote.url().ok().and_then(normalize_git_remote));

    let git_branch = match repo.head() {
        Ok(head) => {
            if head.is_branch() {
                head.shorthand()
                    .ok()
                    .map(|s| sanitize_text_secrets(redactor, s))
            } else {
                head.target().map(|oid| {
                    let full = oid.to_string();
                    format!("detached@{}", &full[..full.len().min(7)])
                })
            }
        }
        Err(_) => repo
            .find_reference("HEAD")
            .ok()
            .and_then(|r| r.symbolic_target().ok().flatten().map(str::to_owned))
            .and_then(|target| target.strip_prefix("refs/heads/").map(str::to_owned))
            .map(|s| sanitize_text_secrets(redactor, &s)),
    };

    let mut recent_commits = Vec::new();
    if let Ok(mut walk) = repo.revwalk() {
        let _ = walk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME);
        if walk.push_head().is_ok() {
            let max_safe = MAX_SAFE_INTEGER as i64;
            for oid in walk.flatten().take(MAX_RECENT_COMMITS) {
                let Ok(commit) = repo.find_commit(oid) else {
                    continue;
                };
                let full_oid = oid.to_string();
                let short_oid = full_oid[..full_oid.len().min(12)].to_owned();
                let raw_summary = commit
                    .summary()
                    .ok()
                    .flatten()
                    .unwrap_or("")
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim();
                let mut summary = sanitize_text_secrets(redactor, raw_summary);
                truncate_utf8_in_place(&mut summary, MAX_COMMIT_SUMMARY_BYTES);
                let timestamp_ms = commit
                    .time()
                    .seconds()
                    .saturating_mul(1000)
                    .clamp(-max_safe, max_safe);
                recent_commits.push(WorkspaceCommitSummary {
                    oid: short_oid,
                    summary,
                    timestamp_ms,
                });
            }
        }
    }

    (git_remote_normalized, git_branch, recent_commits)
}

fn infer_verify_commands(canonical_root: &Path, redactor: &SecretRedactor) -> Vec<String> {
    let mut commands = Vec::new();
    let mut seen = HashSet::new();
    let mut push_cmd = |cmd: String| {
        let clean = sanitize_text_secrets(redactor, cmd.trim());
        if !clean.is_empty() && commands.len() < MAX_VERIFY_COMMANDS && seen.insert(clean.clone()) {
            commands.push(clean);
        }
    };

    // 1. Rust (Cargo.toml)
    if let Some((cargo_toml, _)) =
        read_contained_text_file(canonical_root, "Cargo.toml", MAX_DOC_READ_BYTES)
    {
        let is_workspace = cargo_toml
            .lines()
            .any(|line| line.trim() == "[workspace]" || line.trim().starts_with("[workspace."));
        if is_workspace {
            push_cmd("cargo test --workspace".into());
            push_cmd("cargo clippy --workspace -- -D warnings".into());
        } else {
            push_cmd("cargo test".into());
            push_cmd("cargo clippy --all-targets -- -D warnings".into());
        }
    }

    // 2. Node / TypeScript (package.json)
    if let Some((pkg_json, _)) =
        read_contained_text_file(canonical_root, "package.json", MAX_DOC_READ_BYTES)
        && let Some(parsed) = parse_package_json(&pkg_json)
    {
        let pm = detect_node_package_manager(canonical_root, parsed.package_manager.as_deref());
        for script_name in ["verify", "typecheck", "test", "lint", "check"] {
            if parsed.scripts.contains_key(script_name) {
                let cmd = match (pm, script_name) {
                    ("npm", "test") => "npm test".to_owned(),
                    ("npm", name) => format!("npm run {name}"),
                    ("bun", name) => format!("bun run {name}"),
                    (runner, name) => format!("{runner} {name}"),
                };
                push_cmd(cmd);
            }
        }
    }

    // 3. Go (go.mod)
    if read_contained_text_file(canonical_root, "go.mod", MAX_DOC_READ_BYTES).is_some() {
        push_cmd("go test ./...".into());
        push_cmd("go vet ./...".into());
    }

    // 4. Python (pyproject.toml)
    if let Some((pyproject, _)) =
        read_contained_text_file(canonical_root, "pyproject.toml", MAX_DOC_READ_BYTES)
    {
        let lower = pyproject.to_ascii_lowercase();
        if lower.contains("pytest") || !lower.contains("unittest") {
            push_cmd("pytest".into());
        }
        if lower.contains("ruff") {
            push_cmd("ruff check .".into());
        }
    }

    // 5. Makefile
    if let Some((makefile, _)) =
        read_contained_text_file(canonical_root, "Makefile", MAX_DOC_READ_BYTES)
    {
        let targets = extract_makefile_targets(&makefile);
        for candidate in ["verify", "test", "check", "lint"] {
            if targets.contains(candidate) {
                push_cmd(format!("make {candidate}"));
            }
        }
    }

    commands
}

fn detect_node_package_manager<'a>(
    canonical_root: &Path,
    package_manager_field: Option<&str>,
) -> &'a str {
    if let Some(pm) = package_manager_field {
        let lower = pm.to_ascii_lowercase();
        if lower.starts_with("pnpm") {
            return "pnpm";
        }
        if lower.starts_with("yarn") {
            return "yarn";
        }
        if lower.starts_with("bun") {
            return "bun";
        }
        if lower.starts_with("npm") {
            return "npm";
        }
    }
    if resolve_contained_path(canonical_root, &canonical_root.join("pnpm-lock.yaml")).is_some()
        || resolve_contained_path(canonical_root, &canonical_root.join("pnpm-workspace.yaml"))
            .is_some()
    {
        return "pnpm";
    }
    if resolve_contained_path(canonical_root, &canonical_root.join("yarn.lock")).is_some() {
        return "yarn";
    }
    if resolve_contained_path(canonical_root, &canonical_root.join("bun.lock")).is_some()
        || resolve_contained_path(canonical_root, &canonical_root.join("bun.lockb")).is_some()
    {
        return "bun";
    }
    "npm"
}

fn extract_makefile_targets(makefile: &str) -> HashSet<String> {
    let mut targets = HashSet::new();
    for line in makefile.lines() {
        if line.starts_with(['\t', ' ', '#']) {
            continue;
        }
        let Some((lhs, rhs)) = line.split_once(':') else {
            continue;
        };
        if rhs.starts_with('=') {
            continue;
        }
        for name in lhs.split_whitespace() {
            if !name.is_empty()
                && !name.starts_with('.')
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            {
                targets.insert(name.to_owned());
            }
        }
    }
    targets
}

struct ParsedPackageJson {
    package_manager: Option<String>,
    scripts: BTreeMap<String, String>,
}

/// Minimal RFC-8259 JSON parser to extract top-level `packageManager` and `scripts` from
/// `package.json` without adding extra crate dependencies to `hitchd-workspace`.
fn parse_package_json(input: &str) -> Option<ParsedPackageJson> {
    let mut parser = JsonParser::new(input);
    let root = parser.parse_value()?;
    let JsonVal::Object(map) = root else {
        return None;
    };
    let package_manager = match map.get("packageManager") {
        Some(JsonVal::String(s)) => Some(s.clone()),
        _ => None,
    };
    let mut scripts = BTreeMap::new();
    if let Some(JsonVal::Object(script_map)) = map.get("scripts") {
        for (k, v) in script_map {
            if let JsonVal::String(cmd) = v {
                scripts.insert(k.clone(), cmd.clone());
            }
        }
    }
    Some(ParsedPackageJson {
        package_manager,
        scripts,
    })
}

enum JsonVal {
    Null,
    Bool,
    Number,
    String(String),
    Array,
    Object(BTreeMap<String, JsonVal>),
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
    depth: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
            depth: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(&mut self) -> Option<JsonVal> {
        self.skip_ws();
        if self.depth > 32 {
            return None;
        }
        match self.peek()? {
            b'{' => self.parse_object(),
            b'[' => self.parse_array(),
            b'"' => self.parse_string().map(JsonVal::String),
            b't' => self.consume_lit(b"true").map(|()| JsonVal::Bool),
            b'f' => self.consume_lit(b"false").map(|()| JsonVal::Bool),
            b'n' => self.consume_lit(b"null").map(|()| JsonVal::Null),
            b'-' | b'0'..=b'9' => self.parse_number().map(|()| JsonVal::Number),
            _ => None,
        }
    }

    fn consume_lit(&mut self, lit: &[u8]) -> Option<()> {
        if self.bytes.get(self.pos..self.pos + lit.len()) == Some(lit) {
            self.pos += lit.len();
            Some(())
        } else {
            None
        }
    }

    fn parse_number(&mut self) -> Option<()> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        while self.pos < self.bytes.len()
            && matches!(
                self.bytes[self.pos],
                b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-'
            )
        {
            self.pos += 1;
        }
        (self.pos > start).then_some(())
    }

    fn parse_string(&mut self) -> Option<String> {
        if self.peek() != Some(b'"') {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Some(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = *self.bytes.get(self.pos)?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let hex = std::str::from_utf8(self.bytes.get(self.pos..self.pos + 4)?)
                            .ok()?;
                        self.pos += 4;
                        let code = u32::from_str_radix(hex, 16).ok()?;
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                        }
                    }
                    _ => return None,
                }
                continue;
            }
            // Copy UTF-8 character safely.
            let rest = std::str::from_utf8(&self.bytes[self.pos..]).ok()?;
            let ch = rest.chars().next()?;
            out.push(ch);
            self.pos += ch.len_utf8();
        }
        None
    }

    fn parse_array(&mut self) -> Option<JsonVal> {
        self.pos += 1;
        self.depth += 1;
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            self.depth -= 1;
            return Some(JsonVal::Array);
        }
        loop {
            self.parse_value()?;
            self.skip_ws();
            match self.peek()? {
                b',' => self.pos += 1,
                b']' => {
                    self.pos += 1;
                    self.depth -= 1;
                    return Some(JsonVal::Array);
                }
                _ => return None,
            }
        }
    }

    fn parse_object(&mut self) -> Option<JsonVal> {
        self.pos += 1;
        self.depth += 1;
        self.skip_ws();
        let mut map = BTreeMap::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            self.depth -= 1;
            return Some(JsonVal::Object(map));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return None;
            }
            self.pos += 1;
            let val = self.parse_value()?;
            map.insert(key, val);
            self.skip_ws();
            match self.peek()? {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    self.depth -= 1;
                    return Some(JsonVal::Object(map));
                }
                _ => return None,
            }
        }
    }
}
