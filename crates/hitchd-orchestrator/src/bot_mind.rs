//! Persistent Bot mind storage, automatic per-bot Git history & safe rollback,
//! session-scoped prompt cache freezing, read-only isolation, SHA-256 wake
//! deduplication, L0/L1/L2 progressive context loading, and idle auto-sleep tracking.
//!
//! Layout under `mind_root` (typically `~/.hitch/mind`):
//! - `bots/<bot_id>/.git/` (auto-initialized repo with local-only bot identity)
//! - `bots/<bot_id>/SOUL.md`
//! - `bots/<bot_id>/MEMORY.md`
//! - `bots/<bot_id>/MISTAKES.md`, `memory/mistakes/<id>.md` and `.tombstones.jsonl`
//! - `bots/<bot_id>/memory/<topic>.md`

use crate::context_firewall::bounded;
use crate::{OrchestratorError, Result};
use git2::{ConfigLevel, Index, IndexEntry, IndexTime, Oid, Repository, Signature, Sort};
use hitchd_protocol::{
    BotId, BotMemoryHit, BotMindAccessMode, BotMindCommitSummary, BotMindFileEntry,
    BotMindFileKind, BotMindTopicGetParams, BotMindTopicGetResult, MountId, MountRole, NodeId,
    ProjectId, ProjectMount, WorkspaceStrategyKind,
};
use hitchd_storage::SecretRedactor;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use thiserror::Error;

/// Default idle threshold before an awake Bot automatically transitions to sleep (30 minutes).
pub const DEFAULT_IDLE_SLEEP_MS: i64 = 30 * 60 * 1000;
/// Default maximum UTF-8 byte budget for L0 context (SOUL.md + MEMORY.md + topic index).
pub const DEFAULT_L0_MAX_BYTES: usize = 8_600;
/// Default maximum UTF-8 byte budget for L1 context (active mount matrix summary).
pub const DEFAULT_L1_MAX_BYTES: usize = 1_600;
/// Default commit count returned by [`BotMindStore::history`].
pub const DEFAULT_MIND_HISTORY_LIMIT: u32 = 20;
/// Maximum commit count returned by [`BotMindStore::history`].
pub const MAX_MIND_HISTORY_LIMIT: u32 = 100;

const MAX_SEGMENT_LEN: usize = 128;
const BOTS_DIR: &str = "bots";
const SOUL_FILE: &str = "SOUL.md";
const MEMORY_FILE: &str = "MEMORY.md";
const MISTAKES_FILE: &str = "MISTAKES.md";
const TOMBSTONES_FILE: &str = ".tombstones.jsonl";
const DETAILS_DIR: &str = "memory/mistakes";
const TOPICS_DIR: &str = "memory";
const GIT_DIR_NAME: &str = ".git";
const GIT_BOT_USER_NAME: &str = "Hitch Bot";
const GIT_BOT_USER_EMAIL: &str = "bot@hitch.local";

/// Errors produced by [`BotMindStore`] Git history, rollback, access control, and session cache APIs.
#[derive(Debug, Error)]
pub enum BotMindError {
    #[error("secret detected in bot mind input")]
    SecretDetected,
    #[error("fact was forgotten at {forgotten_at_ms}: {reason}")]
    ForgottenFactBlocked {
        reason: String,
        forgotten_at_ms: i64,
    },
    #[error("invalid bot mind tombstone: {0}")]
    Tombstone(#[from] serde_json::Error),
    #[error("read-only access denied for bot mind mutation")]
    ReadOnlyAccessDenied,
    #[error("invalid bot mind request: {0}")]
    Invalid(&'static str),
    #[error("bot mind commit not found: {0}")]
    CommitNotFound(String),
    #[error("bot mind operation failed: {0}")]
    Backend(String),
    #[error(transparent)]
    Git(#[from] git2::Error),
    #[error(transparent)]
    Io(#[from] io::Error),
}

pub(crate) fn mind_err_to_orchestrator(err: BotMindError) -> OrchestratorError {
    match err {
        BotMindError::Invalid(msg) => OrchestratorError::Invalid(msg),
        other => OrchestratorError::BotMind(other),
    }
}

pub(crate) fn orchestrator_err_to_mind(err: OrchestratorError) -> BotMindError {
    match err {
        OrchestratorError::Invalid(msg) => BotMindError::Invalid(msg),
        OrchestratorError::BotMind(inner) => inner,
        OrchestratorError::Git(inner) => BotMindError::Git(inner),
        OrchestratorError::Io(inner) => BotMindError::Io(inner),
        other => BotMindError::Backend(other.to_string()),
    }
}

type MindResult<T> = std::result::Result<T, BotMindError>;

pub enum MindReadTarget<'a> {
    Soul,
    Memory,
    MemorySearch(&'a str),
    Mistakes,
    /// Topic stem, or `mistakes/<id>` for a detailed incident report.
    Topic(&'a str),
}

pub struct Mistake<'a> {
    pub mistake_id: &'a str,
    pub symptom: &'a str,
    pub root_cause: &'a str,
    pub rule: &'a str,
    pub detail: Option<&'a str>,
}

#[derive(Serialize, Deserialize)]
struct Tombstone {
    id: String,
    normalized_key: String,
    tokens: BTreeSet<String>,
    reason: String,
    forgotten_at_ms: i64,
}

fn extract_memory_fact_set(memory_md: &str) -> HashSet<String> {
    let mut facts = HashSet::new();
    for line in memory_md.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("- [")
            && let Some((_, body)) = rest.split_once("] ")
        {
            facts.insert(body.trim().to_owned());
        }
    }
    facts
}

fn normalize(text: &str) -> String {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn tokens(key: &str) -> BTreeSet<String> {
    key.split_whitespace()
        .filter(|word| {
            !matches!(
                *word,
                "a" | "an" | "the" | "is" | "to" | "of" | "and" | "的" | "了" | "是"
            )
        })
        .map(str::to_owned)
        .collect()
}

impl Tombstone {
    fn blocks(&self, key: &str, words: &BTreeSet<String>) -> bool {
        let phrase = self.normalized_key.as_str();
        if !phrase.is_empty() && key == phrase {
            return true;
        }
        if phrase.chars().nth(1).is_some() {
            let bytes = key.as_bytes();
            let left = phrase.as_bytes()[0].is_ascii_alphanumeric();
            let right = phrase.as_bytes()[phrase.len() - 1].is_ascii_alphanumeric();
            // A rejected occurrence may overlap a valid one, e.g. "go go" in "cargo go go".
            for (start, window) in bytes.windows(phrase.len()).enumerate() {
                let end = start + phrase.len();
                if window == phrase.as_bytes()
                    && (!left || start == 0 || !bytes[start - 1].is_ascii_alphanumeric())
                    && (!right || end == bytes.len() || !bytes[end].is_ascii_alphanumeric())
                {
                    return true;
                }
            }
        }
        let common = self.tokens.intersection(words).count();
        common >= 3 && common * 100 >= 72 * (self.tokens.len() + words.len() - common)
    }
}

fn parse_mistake(line: &str) -> Option<(&str, &str, u64, &str)> {
    let (date, rest) = line.strip_prefix("- [")?.split_once("] [")?;
    let (id, rest) = rest.split_once("] [seen:")?;
    let (seen, body) = rest.split_once("] ")?;
    Some((date, id, seen.parse().ok()?, body))
}

fn detail_path(id: &str) -> MindResult<String> {
    validate_safe_segment_mind(id, "invalid mistake id")?;
    Ok(format!("{DETAILS_DIR}/{}.md", id.to_ascii_lowercase()))
}

/// Point-in-time snapshot of a Bot's file-backed mind repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotMindSnapshot {
    pub bot_id: BotId,
    pub soul_md: String,
    pub memory_md: String,
    pub soul_sha256: String,
    pub memory_sha256: String,
    pub topic_files: Vec<String>,
}

/// Snapshot returned after atomically persisting a topic note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotTopicSnapshot {
    pub bot_id: BotId,
    pub topic: String,
    pub content_md: String,
    pub sha256: String,
}

/// Decision describing which L0 mind documents must be injected upon Bot wake.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WakeInjectionDecision {
    pub inject_soul: bool,
    pub inject_memory: bool,
    pub next_soul_sha256: String,
    pub next_memory_sha256: String,
}

impl WakeInjectionDecision {
    /// Returns `true` when at least one L0 document needs to be injected.
    pub fn needs_injection(&self) -> bool {
        self.inject_soul || self.inject_memory
    }
}

/// Active project mount summary projected into a Bot's L1 context matrix.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotMountSummary {
    pub mount_id: MountId,
    pub project_id: ProjectId,
    pub node_id: NodeId,
    pub role: MountRole,
    pub strategy_kind: WorkspaceStrategyKind,
    pub path_summary: String,
    pub active: bool,
}

impl From<&ProjectMount> for BotMountSummary {
    fn from(mount: &ProjectMount) -> Self {
        Self {
            mount_id: mount.mount_id.clone(),
            project_id: mount.project_id.clone(),
            node_id: mount.node_id.clone(),
            role: mount.role,
            strategy_kind: mount.strategy_kind,
            path_summary: mount.local_path.clone(),
            active: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct FrozenSessionKey {
    bot_id: BotId,
    session_key: String,
}

#[derive(Debug, Clone)]
struct FrozenSessionEntry {
    binding_key: String,
    snapshot: BotMindSnapshot,
}

/// Thread-safe session-scoped Bot mind cache that freezes the snapshot loaded at session start
/// so mid-session disk edits or rollbacks do not invalidate LLM prompt caches.
#[derive(Debug, Clone, Default)]
pub struct FrozenMindSessionCache {
    entries: Arc<Mutex<HashMap<FrozenSessionKey, FrozenSessionEntry>>>,
}

impl FrozenMindSessionCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the frozen [`BotMindSnapshot`] for `(bot_id, session_key)` while `binding_key`
    /// remains unchanged; loads and freezes a fresh snapshot on new sessions or `binding_key` changes.
    pub fn get_or_freeze_session(
        &self,
        bot_id: &BotId,
        session_key: &str,
        binding_key: &str,
        loader: impl FnOnce() -> std::result::Result<BotMindSnapshot, BotMindError>,
    ) -> std::result::Result<BotMindSnapshot, BotMindError> {
        self.freeze_session(bot_id, session_key, binding_key, loader)
            .map(|(snapshot, _)| snapshot)
    }

    /// Only the caller installing the binding should inject its prefix.
    pub(crate) fn freeze_session(
        &self,
        bot_id: &BotId,
        session_key: &str,
        binding_key: &str,
        loader: impl FnOnce() -> std::result::Result<BotMindSnapshot, BotMindError>,
    ) -> std::result::Result<(BotMindSnapshot, bool), BotMindError> {
        if bot_id.0.trim().is_empty() {
            return Err(BotMindError::Invalid("bot_id must not be empty"));
        }
        if session_key.trim().is_empty() {
            return Err(BotMindError::Invalid("session_key must not be empty"));
        }
        if binding_key.trim().is_empty() {
            return Err(BotMindError::Invalid("binding_key must not be empty"));
        }

        let key = FrozenSessionKey {
            bot_id: bot_id.clone(),
            session_key: session_key.to_owned(),
        };

        {
            let guard = self
                .entries
                .lock()
                .map_err(|_| BotMindError::Backend("frozen session cache lock poisoned".into()))?;
            if let Some(entry) = guard.get(&key)
                && entry.binding_key == binding_key
            {
                return Ok((entry.snapshot.clone(), false));
            }
        }

        let loaded = loader()?;

        let mut guard = self
            .entries
            .lock()
            .map_err(|_| BotMindError::Backend("frozen session cache lock poisoned".into()))?;
        if let Some(existing) = guard.get(&key)
            && existing.binding_key == binding_key
        {
            return Ok((existing.snapshot.clone(), false));
        }
        guard.insert(
            key,
            FrozenSessionEntry {
                binding_key: binding_key.to_owned(),
                snapshot: loaded.clone(),
            },
        );
        Ok((loaded, true))
    }

    /// Releases a frozen session snapshot when the session ends.
    pub fn release_session(&self, bot_id: &BotId, session_key: &str) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.remove(&FrozenSessionKey {
                bot_id: bot_id.clone(),
                session_key: session_key.to_owned(),
            });
        }
    }

    /// Retires all frozen session snapshots belonging to `bot_id` (e.g. on binding change or delete).
    pub fn invalidate_bot(&self, bot_id: &BotId) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.retain(|k, _| &k.bot_id != bot_id);
        }
    }

    /// Returns `true` when at least one active frozen session exists for `bot_id`.
    pub fn has_frozen_session(&self, bot_id: &BotId) -> bool {
        self.entries
            .lock()
            .map(|guard| guard.keys().any(|k| &k.bot_id == bot_id))
            .unwrap_or(false)
    }
}

/// File-backed store for Bot mind documents (`SOUL.md`, `MEMORY.md`, `memory/<topic>.md`)
/// with per-bot write serialization, automatic Git history, safe rollback, read-only isolation,
/// and session-scoped prompt cache freezing.
#[derive(Clone)]
pub struct BotMindStore {
    mind_root: PathBuf,
    redactor: SecretRedactor,
    bot_locks: Arc<Mutex<HashMap<BotId, Arc<Mutex<()>>>>>,
    session_cache: FrozenMindSessionCache,
}

impl BotMindStore {
    pub fn new(mind_root: PathBuf, redactor: SecretRedactor) -> Self {
        Self {
            mind_root,
            redactor,
            bot_locks: Arc::new(Mutex::new(HashMap::new())),
            session_cache: FrozenMindSessionCache::new(),
        }
    }

    pub fn mind_root(&self) -> &Path {
        &self.mind_root
    }

    pub fn redactor(&self) -> &SecretRedactor {
        &self.redactor
    }

    pub fn session_cache(&self) -> &FrozenMindSessionCache {
        &self.session_cache
    }

    /// Returns the frozen snapshot for `(bot_id, session_key)` while `binding_key` is unchanged,
    /// loading from disk on first access or after `binding_key` changes.
    pub fn get_or_freeze_session(
        &self,
        bot_id: &BotId,
        session_key: &str,
        binding_key: &str,
    ) -> std::result::Result<BotMindSnapshot, BotMindError> {
        self.session_cache
            .get_or_freeze_session(bot_id, session_key, binding_key, || {
                self.read_mind(bot_id).map_err(orchestrator_err_to_mind)
            })
    }

    /// Releases a single frozen session snapshot for `(bot_id, session_key)`.
    pub fn release_session(&self, bot_id: &BotId, session_key: &str) {
        self.session_cache.release_session(bot_id, session_key);
    }

    /// Retires all frozen session snapshots for `bot_id`.
    pub fn invalidate_bot(&self, bot_id: &BotId) {
        self.session_cache.invalidate_bot(bot_id);
    }

    /// Returns `true` when `bot_id` currently has at least one active frozen session snapshot.
    pub fn has_frozen_session(&self, bot_id: &BotId) -> bool {
        self.session_cache.has_frozen_session(bot_id)
    }

    /// Validates `bot_id`, creates `<mind_root>/bots/<bot_id>/memory`, and ensures a local Git
    /// repository with bot-scoped identity is initialized inside the bot directory.
    pub fn ensure_bot_dir(&self, bot_id: &BotId) -> Result<PathBuf> {
        validate_safe_segment(&bot_id.0, "invalid bot_id")?;
        let bot_lock = self.lock_for_bot(bot_id).map_err(mind_err_to_orchestrator)?;
        let _guard = bot_lock
            .lock()
            .map_err(|_| OrchestratorError::Backend("bot mind lock poisoned".into()))?;
        self.ensure_bot_dir_and_repo_unlocked(bot_id)
            .map(|(dir, _repo)| dir)
            .map_err(mind_err_to_orchestrator)
    }

    /// Reads `SOUL.md`, `MEMORY.md`, their SHA-256 fingerprints, and sorted topic names.
    pub fn read_mind(&self, bot_id: &BotId) -> Result<BotMindSnapshot> {
        let lock = self.lock_for_bot(bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        self.read_mind_unlocked(bot_id)
    }

    pub(crate) fn read_session_documents(
        &self,
        bot_id: &BotId,
    ) -> Result<(BotMindSnapshot, String)> {
        let lock = self.lock_for_bot(bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        Ok((
            self.read_mind_unlocked(bot_id)?,
            self.read_document(bot_id, MISTAKES_FILE)?,
        ))
    }

    /// Redacts, atomically persists, and commits `SOUL.md` and/or `MEMORY.md` under `ReadWrite`
    /// access, returning the updated snapshot.
    pub fn write_mind(
        &self,
        bot_id: &BotId,
        soul_md: Option<&str>,
        memory_md: Option<&str>,
    ) -> Result<BotMindSnapshot> {
        self.put_mind_with_access(bot_id, soul_md, memory_md, BotMindAccessMode::ReadWrite)
            .map_err(mind_err_to_orchestrator)
    }

    /// Access-controlled write of `SOUL.md` and/or `MEMORY.md` with per-bot serialization,
    /// redaction, atomic persistence, and path-scoped Git commit.
    pub fn put_mind_with_access(
        &self,
        bot_id: &BotId,
        soul_md: Option<&str>,
        memory_md: Option<&str>,
        access_mode: BotMindAccessMode,
    ) -> std::result::Result<BotMindSnapshot, BotMindError> {
        if access_mode == BotMindAccessMode::ReadOnly {
            return Err(BotMindError::ReadOnlyAccessDenied);
        }
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;

        let bot_lock = self.lock_for_bot(bot_id)?;
        let _guard = bot_lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;

        let (bot_dir, repo) = self.ensure_bot_dir_and_repo_unlocked(bot_id)?;
        let mut documents = BTreeMap::new();
        let mut names = Vec::new();
        for (name, content) in [(SOUL_FILE, soul_md), (MEMORY_FILE, memory_md)] {
            if let Some(content) = content {
                self.check_forgotten(bot_id, content)?;
                let clean = redact_document(&self.redactor, content);
                documents.insert(name.to_owned(), Some(clean.into_bytes()));
                names.push(name);
            }
        }
        let message = format!("mind: update {}", names.join(", "));
        commit_documents(&repo, &bot_dir, documents, &message, false)?;

        self.read_mind_unlocked(bot_id)
            .map_err(orchestrator_err_to_mind)
    }

    /// Keep the new repository private to this writer until the caller commits SQLite.
    pub fn bootstrap_bot<T>(
        &self,
        bot_id: &BotId,
        soul: &str,
        memory: &str,
        persist: impl FnOnce(&BotMindSnapshot) -> Result<T>,
    ) -> Result<T> {
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        self.reject_secrets(soul)?;
        self.reject_secrets(memory)?;
        let lock = self.lock_for_bot(bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        let bots = self.checked_path(&[BOTS_DIR])?;
        fs::create_dir_all(&bots)?;
        let dir = self.checked_path(&[BOTS_DIR, &bot_id.0])?;
        // Exclusive creation ensures compensation can never remove a pre-existing mind.
        fs::create_dir(&dir)?;
        let outcome = (|| {
            let (_, repo) = self.ensure_bot_dir_and_repo_unlocked(bot_id)?;
            let documents = BTreeMap::from([
                (SOUL_FILE.to_owned(), Some(soul.as_bytes().to_vec())),
                (MEMORY_FILE.to_owned(), Some(memory.as_bytes().to_vec())),
            ]);
            commit_documents(&repo, &dir, documents, "mind: bootstrap bot", false)?;
            persist(&self.read_mind_unlocked(bot_id)?)
        })();
        if outcome.is_err() {
            fs::remove_dir_all(dir)?;
        }
        outcome
    }

    pub fn reject_secrets(&self, text: &str) -> MindResult<()> {
        if self.redactor.redact_str(text) != text || contains_inline_secret(&self.redactor, text) {
            return Err(BotMindError::SecretDetected);
        }
        Ok(())
    }

    pub fn list_mind_files(&self, bot: &BotId) -> Result<Vec<BotMindFileEntry>> {
        validate_safe_segment(&bot.0, "invalid bot_id")?;
        let lock = self.lock_for_bot(bot)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        let root = self.checked_path(&[BOTS_DIR, &bot.0])?;
        let topics = list_topic_files(&root.join(TOPICS_DIR))?;
        let paths = [SOUL_FILE, MEMORY_FILE, MISTAKES_FILE]
            .map(str::to_owned)
            .into_iter()
            .chain(topics.into_iter().map(|name| format!("memory/{name}.md")));
        let mut files = Vec::new();
        for path in paths {
            let file = root.join(&path);
            let meta = match file.symlink_metadata() {
                Ok(meta) if meta.is_file() => meta,
                Ok(_) => continue,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            };
            ensure_no_symlink_or_reparse(&file)?;
            let (kind, editable) = public_document(&path)?;
            files.push(BotMindFileEntry {
                path,
                kind,
                editable,
                size_bytes: meta.len(),
            });
        }
        Ok(files)
    }

    pub fn get_mind_file(
        &self,
        p: BotMindTopicGetParams,
        host_node_id: NodeId,
    ) -> Result<BotMindTopicGetResult> {
        validate_safe_segment(&p.bot_id.0, "invalid bot_id")?;
        let (_, editable) = public_document(&p.path)?;
        let lock = self.lock_for_bot(&p.bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        let root = self.checked_path(&[BOTS_DIR, &p.bot_id.0])?;
        if !root.try_exists()? {
            return Err(OrchestratorError::Invalid("mind file not found"));
        }
        let (text, _, truncated) = hitchd_workspace::preview::read_text_prefix(
            &root.canonicalize()?,
            &p.path,
            128 * 1024,
            &self.redactor,
        )
        .map_err(|err| match err {
            hitchd_workspace::WorkspaceError::UnsafePath => {
                OrchestratorError::Invalid("unsafe mind path")
            }
            hitchd_workspace::WorkspaceError::Io(e) if e.kind() == io::ErrorKind::NotFound => {
                OrchestratorError::Invalid("mind file not found")
            }
            other => other.into(),
        })?;
        let content = text.ok_or(OrchestratorError::Invalid("invalid Markdown encoding"))?;
        Ok(BotMindTopicGetResult {
            bot_id: p.bot_id,
            host_node_id,
            path: p.path,
            content,
            truncated,
            editable,
        })
    }

    fn read_document(&self, bot_id: &BotId, relative: &str) -> MindResult<String> {
        let path = self
            .checked_path_mind(&[BOTS_DIR, &bot_id.0])?
            .join(relative);
        ensure_no_symlink_or_reparse_mind(path.parent().unwrap())?;
        read_optional_file(&path)
            .map(Option::unwrap_or_default)
            .map_err(orchestrator_err_to_mind)
    }

    pub fn read_mind_target(
        &self,
        bot_id: &BotId,
        target: MindReadTarget<'_>,
        max_bytes: usize,
    ) -> MindResult<String> {
        Ok(self
            .read_mind_target_with_status(bot_id, target, max_bytes)?
            .map(|(text, _)| text)
            .unwrap_or_default())
    }

    /// Preserve absent topics and report truncation after redaction at a UTF-8 boundary.
    pub fn read_mind_target_with_status(
        &self,
        bot_id: &BotId,
        target: MindReadTarget<'_>,
        max_bytes: usize,
    ) -> MindResult<Option<(String, bool)>> {
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        let lock = self.lock_for_bot(bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        let content = match target {
            MindReadTarget::Soul => self.read_document(bot_id, SOUL_FILE)?,
            MindReadTarget::Mistakes => self.read_document(bot_id, MISTAKES_FILE)?,
            MindReadTarget::Memory | MindReadTarget::MemorySearch(_) => {
                self.read_document(bot_id, MEMORY_FILE)?
            }
            MindReadTarget::Topic(name) => {
                if let Some(id) = name.strip_prefix("mistakes/") {
                    self.checked_path_mind(&[BOTS_DIR, &bot_id.0, TOPICS_DIR])?;
                    self.read_document(bot_id, &detail_path(id)?)?
                } else {
                    let Some(topic) = self
                        .read_topic(bot_id, name)
                        .map_err(orchestrator_err_to_mind)?
                    else {
                        return Ok(None);
                    };
                    topic
                }
            }
        };
        let mut text = redact_document(&self.redactor, &content);
        if let MindReadTarget::MemorySearch(query) = target {
            let needle = query.to_lowercase();
            text = text
                .lines()
                .filter(|line| line.to_lowercase().contains(&needle))
                .collect::<Vec<_>>()
                .join("\n");
        }
        let truncated = text.len() > max_bytes;
        truncate_utf8(&mut text, max_bytes);
        Ok(Some((text, truncated)))
    }

    pub fn update_soul(&self, bot_id: &BotId, text: &str) -> MindResult<BotMindSnapshot> {
        self.reject_secrets(text)?;
        self.put_mind_with_access(bot_id, Some(text), None, BotMindAccessMode::ReadWrite)
    }

    /// The per-bot lock spans matching tombstones, prepending the fact and publishing Git HEAD.
    fn remember_message(
        &self,
        bot_id: &BotId,
        key: &str,
        override_forgotten: bool,
    ) -> MindResult<String> {
        let tombstones = self.read_document(bot_id, TOMBSTONES_FILE)?;
        Self::check_tombstones(&tombstones, key, override_forgotten)
    }

    fn check_tombstones(
        tombstones: &str,
        key: &str,
        override_forgotten: bool,
    ) -> MindResult<String> {
        let words = tokens(key);
        let mut message = "mind: remember".to_owned();
        for line in tombstones.lines().rev() {
            let tombstone: Tombstone = serde_json::from_str(line)?;
            if tombstone.blocks(key, &words) {
                if !override_forgotten {
                    return Err(BotMindError::ForgottenFactBlocked {
                        reason: tombstone.reason,
                        forgotten_at_ms: tombstone.forgotten_at_ms,
                    });
                }
                message.push_str(" (override forgotten)");
                break;
            }
        }
        Ok(message)
    }

    fn takeover_memory(
        &self,
        bot_id: &BotId,
        facts: &[String],
        mut content: String,
    ) -> Result<(String, Vec<String>)> {
        let mut known = extract_memory_fact_set(&content);
        let mut added = Vec::new();
        for fact in facts {
            if !known.insert(fact.clone()) {
                continue;
            }
            self.reject_secrets(fact)?;
            let key = normalize(fact);
            if key.is_empty() || fact.contains(['\r', '\n']) {
                return Err(BotMindError::Invalid("expected a single nonempty fact").into());
            }
            self.remember_message(bot_id, &key, false)?;
            content.insert_str(0, &format!("- [{}] {fact}\n", crate::utc_date()));
            added.push(fact.clone());
        }
        if !added.is_empty() {
            self.reject_secrets(&content)?;
        }
        Ok((content, added))
    }

    /// Check the exact proposed facts without creating a mind directory or Git repository.
    pub fn preflight_takeover(
        &self,
        bot_id: &BotId,
        facts: &[String],
        overview: &str,
    ) -> Result<()> {
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        let lock = self.lock_for_bot(bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        self.takeover_memory(bot_id, facts, self.read_document(bot_id, MEMORY_FILE)?)?;
        self.reject_secrets(overview)?;
        Ok(())
    }

    /// Commit both takeover documents under one mind lock. Restore only the touched
    /// files if the owner's projection and receipt transaction fails.
    pub fn commit_takeover<T>(
        &self,
        bot_id: &BotId,
        facts: &[String],
        overview: &str,
        persist: impl FnOnce(&BotMindSnapshot, bool) -> Result<T>,
    ) -> Result<(T, Vec<String>, bool)> {
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        let lock = self.lock_for_bot(bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        let (dir, repo) = self.ensure_bot_dir_and_repo_unlocked(bot_id)?;
        let memory = read_optional_file(&dir.join(MEMORY_FILE))?;
        let (content, added) =
            self.takeover_memory(bot_id, facts, memory.clone().unwrap_or_default())?;
        let mut changes = BTreeMap::new();
        let mut original = BTreeMap::new();
        if !added.is_empty() {
            changes.insert(MEMORY_FILE.to_owned(), Some(content.into_bytes()));
            original.insert(MEMORY_FILE.to_owned(), memory.map(String::into_bytes));
        }
        let old = self.read_topic(bot_id, "repo-overview")?;
        let written = !overview.is_empty() && old.as_deref() != Some(overview);
        if written {
            self.reject_secrets(overview)?;
            let path = format!("{TOPICS_DIR}/repo-overview.md");
            changes.insert(path.clone(), Some(overview.as_bytes().to_vec()));
            original.insert(path, old.map(String::into_bytes));
        }
        let changed = !changes.is_empty();
        if changed {
            commit_documents(&repo, &dir, changes, "mind: project takeover", false)?;
        }
        let result = self
            .read_mind_unlocked(bot_id)
            .and_then(|snapshot| persist(&snapshot, changed));
        if result.is_err() && changed {
            commit_documents(
                &repo,
                &dir,
                original,
                "mind: restore failed takeover",
                false,
            )?;
        }
        Ok((result?, added, written))
    }

    pub fn remember(&self, bot_id: &BotId, fact: &str, override_forgotten: bool) -> MindResult<()> {
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        self.reject_secrets(fact)?;
        let fact = fact.trim();
        let key = normalize(fact);
        if key.is_empty() || fact.contains(['\r', '\n']) {
            return Err(BotMindError::Invalid("expected a single nonempty fact"));
        }
        let lock = self.lock_for_bot(bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        let message = self.remember_message(bot_id, &key, override_forgotten)?;
        let previous = self.read_document(bot_id, MEMORY_FILE)?;
        self.reject_secrets(&previous)?;
        let content = format!("- [{}] {fact}\n{previous}", crate::utc_date());
        let (dir, repo) = self.ensure_bot_dir_and_repo_unlocked(bot_id)?;
        commit_documents(
            &repo,
            &dir,
            [(MEMORY_FILE.into(), Some(content.into_bytes()))].into(),
            &message,
            false,
        )?;
        Ok(())
    }

    pub fn record_mistake(&self, bot_id: &BotId, mistake: Mistake<'_>) -> MindResult<()> {
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        let Mistake {
            mistake_id,
            symptom,
            root_cause,
            rule,
            detail,
        } = mistake;
        let path = detail_path(mistake_id)?;
        for field in [mistake_id, symptom, root_cause, rule] {
            self.reject_secrets(field)?;
            if field.trim().is_empty() || field.contains(['\r', '\n']) {
                return Err(BotMindError::Invalid("expected single-line mistake fields"));
            }
        }
        if let Some(detail) = detail {
            self.reject_secrets(detail)?;
        }
        let lock = self.lock_for_bot(bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        for field in [symptom, root_cause, rule, detail.unwrap_or_default()] {
            self.check_forgotten(bot_id, field)?;
        }
        let previous = self.read_document(bot_id, MISTAKES_FILE)?;
        self.reject_secrets(&previous)?;
        let mut seen = 0;
        let mut rest = String::new();
        for line in previous.lines() {
            if let Some((_, id, count, _)) = parse_mistake(line)
                && id.eq_ignore_ascii_case(mistake_id)
            {
                seen = seen.max(count);
            } else {
                rest.push_str(line);
                rest.push('\n');
            }
        }
        let seen = seen
            .checked_add(1)
            .ok_or(BotMindError::Invalid("mistake count overflow"))?;
        let (dir, repo) = self.ensure_bot_dir_and_repo_unlocked(bot_id)?;
        let details = self.checked_path_mind(&[BOTS_DIR, &bot_id.0, TOPICS_DIR, "mistakes"])?;
        let mut changes = BTreeMap::new();
        let mut line = format!(
            "- [{}] [{mistake_id}] [seen:{seen}] {symptom} | 根因: {root_cause} | 守则: {rule}",
            crate::utc_date()
        );
        if let Some(detail) = detail {
            fs::create_dir_all(&details)?;
            changes.insert(path.clone(), Some(detail.as_bytes().to_vec()));
        }
        ensure_no_symlink_or_reparse_mind(&dir.join(&path))?;
        if detail.is_some() || dir.join(&path).try_exists()? {
            line.push_str(&format!(" (detail: {path})"));
        }
        changes.insert(
            MISTAKES_FILE.into(),
            Some(format!("{line}\n{rest}").into_bytes()),
        );
        commit_documents(&repo, &dir, changes, "mind: record mistake", false)?;
        Ok(())
    }

    fn check_forgotten(&self, bot: &BotId, text: &str) -> MindResult<()> {
        let log = self.read_document(bot, TOMBSTONES_FILE)?;
        if !log.is_empty() {
            for line in text.lines() {
                Self::check_tombstones(&log, &normalize(line), false)?;
            }
        }
        Ok(())
    }

    fn memory_paths(&self, bot: &BotId, details: bool) -> MindResult<Vec<String>> {
        let mut paths = vec![MEMORY_FILE.to_owned(), MISTAKES_FILE.to_owned()];
        let dir = self.checked_path_mind(&[BOTS_DIR, &bot.0, TOPICS_DIR])?;
        for name in list_topic_files(&dir).map_err(orchestrator_err_to_mind)? {
            paths.push(format!("{TOPICS_DIR}/{name}.md"));
        }
        if details {
            for name in list_topic_files(&dir.join("mistakes")).map_err(orchestrator_err_to_mind)? {
                paths.push(format!("{DETAILS_DIR}/{name}.md"));
            }
        }
        Ok(paths)
    }

    pub fn search(&self, bot: &BotId, query: &str) -> MindResult<Vec<BotMemoryHit>> {
        validate_safe_segment_mind(&bot.0, "invalid bot_id")?;
        self.reject_secrets(query)?;
        let query = query.trim().to_lowercase();
        if query.is_empty() {
            return Err(BotMindError::Invalid("empty search query"));
        }
        let lock = self.lock_for_bot(bot)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        let mut hits = Vec::new();
        let mut paths = self.memory_paths(bot, true)?;
        paths.push(SOUL_FILE.into());
        for path in paths {
            if self.reject_secrets(&path).is_err() {
                continue;
            }
            let content = redact_document(&self.redactor, &self.read_document(bot, &path)?);
            for line in content.lines() {
                if let Some(offset) = line.to_lowercase().find(&query) {
                    let mut start = offset.saturating_sub(96).min(line.len());
                    while !line.is_char_boundary(start) {
                        start -= 1;
                    }
                    let mut snippet = line[start..].to_owned();
                    truncate_utf8(&mut snippet, 512);
                    hits.push(BotMemoryHit {
                        path: path.clone(),
                        snippet,
                    });
                    if hits.len() == 50 {
                        return Ok(hits);
                    }
                }
            }
        }
        Ok(hits)
    }

    pub fn forget(&self, bot_id: &BotId, pattern_or_id: &str, reason: &str) -> MindResult<()> {
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        self.reject_secrets(pattern_or_id)?;
        self.reject_secrets(reason)?;
        let pattern = pattern_or_id.trim().to_lowercase();
        if pattern.is_empty() || reason.trim().is_empty() {
            return Err(BotMindError::Invalid(
                "forget requires a pattern and reason",
            ));
        }
        let lock = self.lock_for_bot(bot_id)?;
        let _guard = lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;
        let mistakes = self.read_document(bot_id, MISTAKES_FILE)?;
        let by_id = mistakes
            .lines()
            .filter_map(parse_mistake)
            .any(|(_, id, _, _)| id.eq_ignore_ascii_case(&pattern));
        let mut changes = BTreeMap::new();
        let mut log = self.read_document(bot_id, TOMBSTONES_FILE)?;
        self.reject_secrets(&log)?;
        if !log.is_empty() && !log.ends_with('\n') {
            log.push('\n');
        }
        for name in self.memory_paths(bot_id, false)? {
            let original = self.read_document(bot_id, &name)?;
            let topic = name
                .strip_prefix("memory/")
                .and_then(|n| n.strip_suffix(".md"));
            let whole_topic = !by_id && topic.is_some_and(|t| t.eq_ignore_ascii_case(&pattern));
            let mut kept = String::new();
            for line in original.split_inclusive('\n') {
                let item = if name == MISTAKES_FILE {
                    parse_mistake(line)
                } else {
                    None
                };
                let matched = if by_id {
                    item.is_some_and(|(_, id, _, _)| id.eq_ignore_ascii_case(&pattern))
                } else {
                    whole_topic || line.to_lowercase().contains(&pattern)
                };
                if !matched {
                    kept.push_str(line);
                    continue;
                }
                self.reject_secrets(line)?;
                let fact = if let Some((_, id, _, body)) = item {
                    changes.insert(detail_path(id)?, None);
                    body.split_once(" | 根因: ")
                        .map_or(body, |(symptom, _)| symptom)
                } else {
                    line.strip_prefix("- [")
                        .and_then(|s| s.split_once("] "))
                        .map_or(line, |(_, fact)| fact)
                };
                let normalized_key = normalize(fact);
                let tombstone = Tombstone {
                    id: format!("tb_{}", crate::id()),
                    tokens: tokens(&normalized_key),
                    normalized_key,
                    reason: reason.to_owned(),
                    forgotten_at_ms: crate::now_ms(),
                };
                log.push_str(&serde_json::to_string(&tombstone)?);
                log.push('\n');
            }
            if whole_topic {
                changes.insert(name, None);
            } else if kept != original {
                self.reject_secrets(&kept)?;
                changes.insert(name, Some(kept.into_bytes()));
            }
        }
        if changes.is_empty() {
            return Err(BotMindError::Invalid("no matching bot mind entry"));
        }
        changes.insert(TOMBSTONES_FILE.into(), Some(log.into_bytes()));
        let (dir, repo) = self.ensure_bot_dir_and_repo_unlocked(bot_id)?;
        commit_documents(&repo, &dir, changes, "mind: forget", false)?;
        Ok(())
    }

    /// Reads a topic note at `<mind_root>/bots/<bot_id>/memory/<topic>.md`.
    pub fn read_topic(&self, bot_id: &BotId, topic: &str) -> Result<Option<String>> {
        validate_safe_segment(&bot_id.0, "invalid bot_id")?;
        validate_safe_segment(topic, "invalid topic name")?;
        let file_name = format!("{topic}.md");
        let topic_path = self.checked_path(&[BOTS_DIR, &bot_id.0, TOPICS_DIR, &file_name])?;
        read_optional_file(&topic_path)
    }

    /// Rejects credentials, atomically writes, and commits `<mind_root>/bots/<bot_id>/memory/<topic>.md`
    /// under `ReadWrite` access.
    pub fn write_topic(
        &self,
        bot_id: &BotId,
        topic: &str,
        content: &str,
    ) -> Result<BotTopicSnapshot> {
        self.write_topic_with_access(bot_id, topic, content, BotMindAccessMode::ReadWrite)
            .map_err(mind_err_to_orchestrator)
    }

    /// Access-controlled write of `<mind_root>/bots/<bot_id>/memory/<topic>.md` with per-bot
    /// serialization, credential rejection, atomic persistence, and path-scoped Git commit.
    pub fn write_topic_with_access(
        &self,
        bot_id: &BotId,
        topic: &str,
        content: &str,
        access_mode: BotMindAccessMode,
    ) -> std::result::Result<BotTopicSnapshot, BotMindError> {
        if access_mode == BotMindAccessMode::ReadOnly {
            return Err(BotMindError::ReadOnlyAccessDenied);
        }
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        validate_safe_segment_mind(topic, "invalid topic name")?;
        self.reject_secrets(topic)?;
        self.reject_secrets(content)?;

        let bot_lock = self.lock_for_bot(bot_id)?;
        let _guard = bot_lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;

        let (bot_dir, repo) = self.ensure_bot_dir_and_repo_unlocked(bot_id)?;
        self.check_forgotten(bot_id, content)?;
        let rel_path = format!("{TOPICS_DIR}/{topic}.md");
        let message = format!("mind: update {rel_path}");
        let documents = [(rel_path, Some(content.as_bytes().to_vec()))].into();
        commit_documents(&repo, &bot_dir, documents, &message, false)?;

        let sha256 = sha256_hex(content.as_bytes());
        Ok(BotTopicSnapshot {
            bot_id: bot_id.clone(),
            topic: topic.to_owned(),
            content_md: content.to_owned(),
            sha256,
        })
    }

    /// Returns commit summaries in reverse chronological/topological order (newest first).
    ///
    /// `limit` is clamped to `1..=100` (with `0` treated as the default `20`).
    /// Returns an empty list if the bot mind directory or Git history has not been initialized yet.
    pub fn history(
        &self,
        bot_id: &BotId,
        limit: u32,
    ) -> std::result::Result<Vec<BotMindCommitSummary>, BotMindError> {
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        let effective_limit = normalize_history_limit(limit);

        let bot_lock = self.lock_for_bot(bot_id)?;
        let _guard = bot_lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;

        let bot_dir = self.checked_path_mind(&[BOTS_DIR, &bot_id.0])?;
        let git_dir = bot_dir.join(GIT_DIR_NAME);
        ensure_no_symlink_or_reparse_mind(&git_dir)?;
        if !bot_dir.exists() || !git_dir.exists() {
            return Ok(Vec::new());
        }

        let repo = Repository::open(&bot_dir)?;
        if repo.is_bare() {
            return Err(BotMindError::Invalid("bot mind git repository must not be bare"));
        }
        let head = match repo.head() {
            Ok(head) => head,
            Err(err)
                if matches!(
                    err.code(),
                    git2::ErrorCode::UnbornBranch | git2::ErrorCode::NotFound
                ) =>
            {
                return Ok(Vec::new());
            }
            Err(err) => return Err(err.into()),
        };
        let Some(head_oid) = head.target() else {
            return Ok(Vec::new());
        };

        let mut revwalk = repo.revwalk()?;
        revwalk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME)?;
        revwalk.push(head_oid)?;

        let mut commits = Vec::new();
        for oid_res in revwalk.take(effective_limit) {
            let oid = oid_res?;
            let commit = repo.find_commit(oid)?;
            let tree = commit.tree()?;
            let parent_tree = if commit.parent_count() > 0 {
                Some(commit.parent(0)?.tree()?)
            } else {
                None
            };
            let diff = repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)?;
            let mut changed_set = BTreeSet::new();
            for delta in diff.deltas() {
                if let Some(path) = delta.new_file().path().or_else(|| delta.old_file().path()) {
                    changed_set.insert(path_to_posix(path));
                }
            }
            let message = commit
                .summary()
                .ok()
                .flatten()
                .or_else(|| commit.message().ok())
                .unwrap_or_default()
                .trim()
                .to_owned();
            let timestamp_ms = commit.time().seconds().saturating_mul(1000);
            commits.push(BotMindCommitSummary {
                commit_oid: oid.to_string(),
                message,
                timestamp_ms,
                changed_paths: changed_set.into_iter().collect(),
            });
        }

        Ok(commits)
    }

    /// Restores the mind documents, tombstones, topics and mistake details from `commit_oid` and records
    /// a new forward rollback commit (`mind: rollback to <short_oid>`), preserving append-only
    /// Git history and leaving `.git` and any unrelated external files untouched.
    ///
    /// Returns `(resolved_target_oid, new_commit_oid)`.
    pub fn rollback(
        &self,
        bot_id: &BotId,
        commit_oid: &str,
        access_mode: BotMindAccessMode,
    ) -> std::result::Result<(String, String), BotMindError> {
        if access_mode == BotMindAccessMode::ReadOnly {
            return Err(BotMindError::ReadOnlyAccessDenied);
        }
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        validate_commit_oid(commit_oid)?;

        let bot_lock = self.lock_for_bot(bot_id)?;
        let _guard = bot_lock
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock poisoned".into()))?;

        let bot_dir = self.checked_path_mind(&[BOTS_DIR, &bot_id.0])?;
        let git_dir = bot_dir.join(GIT_DIR_NAME);
        ensure_no_symlink_or_reparse_mind(&git_dir)?;
        if !bot_dir.exists() || !git_dir.exists() {
            return Err(BotMindError::CommitNotFound(commit_oid.to_owned()));
        }

        let repo = Repository::open(&bot_dir)?;
        if repo.is_bare() {
            return Err(BotMindError::Invalid("bot mind git repository must not be bare"));
        }
        ensure_local_git_identity(&repo)?;

        let target_commit = resolve_commit_by_hex(&repo, commit_oid)?;
        let resolved_target_oid = target_commit.id().to_string();
        let short_oid = &resolved_target_oid[..7];
        let target_tree = target_commit.tree()?;

        let topics_dir = self.checked_path_mind(&[BOTS_DIR, &bot_id.0, TOPICS_DIR])?;
        let details_dir = self.checked_path_mind(&[BOTS_DIR, &bot_id.0, TOPICS_DIR, "mistakes"])?;
        let mut changes = BTreeMap::new();
        for name in [SOUL_FILE, MEMORY_FILE, MISTAKES_FILE, TOMBSTONES_FILE] {
            changes.insert(name.into(), read_blob_from_tree(&repo, &target_tree, name)?);
        }
        let head_tree = read_head_commit(&repo)?
            .map(|commit| commit.tree())
            .transpose()?;
        for (relative, dir) in [(TOPICS_DIR, topics_dir), (DETAILS_DIR, details_dir)] {
            for name in list_topic_files(&dir).map_err(orchestrator_err_to_mind)? {
                changes.insert(format!("{relative}/{name}.md"), None);
            }
            if let Some(head) = &head_tree {
                for name in read_topics_from_tree(&repo, head, relative)?.into_keys() {
                    changes.insert(format!("{relative}/{name}.md"), None);
                }
            }
            for (name, bytes) in read_topics_from_tree(&repo, &target_tree, relative)? {
                changes.insert(format!("{relative}/{name}.md"), Some(bytes));
            }
        }
        let message = format!("mind: rollback to {short_oid}");
        let new_commit_oid = commit_documents(&repo, &bot_dir, changes, &message, true)?
            .ok_or_else(|| BotMindError::Backend("rollback failed to create commit".into()))?;

        Ok((resolved_target_oid, new_commit_oid))
    }

    fn lock_for_bot(&self, bot_id: &BotId) -> std::result::Result<Arc<Mutex<()>>, BotMindError> {
        let mut table = self
            .bot_locks
            .lock()
            .map_err(|_| BotMindError::Backend("bot mind lock table poisoned".into()))?;
        Ok(table
            .entry(bot_id.clone())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone())
    }

    fn ensure_bot_dir_and_repo_unlocked(
        &self,
        bot_id: &BotId,
    ) -> std::result::Result<(PathBuf, Repository), BotMindError> {
        validate_safe_segment_mind(&bot_id.0, "invalid bot_id")?;
        let bots_dir = self.checked_path_mind(&[BOTS_DIR])?;
        fs::create_dir_all(&bots_dir)?;
        ensure_no_symlink_or_reparse_mind(&bots_dir)?;

        let bot_dir = self.checked_path_mind(&[BOTS_DIR, &bot_id.0])?;
        fs::create_dir_all(&bot_dir)?;
        ensure_no_symlink_or_reparse_mind(&bot_dir)?;

        let topics_dir = self.checked_path_mind(&[BOTS_DIR, &bot_id.0, TOPICS_DIR])?;
        fs::create_dir_all(&topics_dir)?;
        ensure_no_symlink_or_reparse_mind(&topics_dir)?;

        let repo = ensure_git_repo_unlocked(&bot_dir)?;
        Ok((bot_dir, repo))
    }

    fn read_mind_unlocked(&self, bot_id: &BotId) -> Result<BotMindSnapshot> {
        validate_safe_segment(&bot_id.0, "invalid bot_id")?;
        let soul_path = self.checked_path(&[BOTS_DIR, &bot_id.0, SOUL_FILE])?;
        let memory_path = self.checked_path(&[BOTS_DIR, &bot_id.0, MEMORY_FILE])?;
        let topics_dir = self.checked_path(&[BOTS_DIR, &bot_id.0, TOPICS_DIR])?;

        let soul_md = read_optional_file(&soul_path)?.unwrap_or_default();
        let memory_md = read_optional_file(&memory_path)?.unwrap_or_default();
        let soul_sha256 = sha256_hex(soul_md.as_bytes());
        let memory_sha256 = sha256_hex(memory_md.as_bytes());
        let topic_files = list_topic_files(&topics_dir)?;

        Ok(BotMindSnapshot {
            bot_id: bot_id.clone(),
            soul_md,
            memory_md,
            soul_sha256,
            memory_sha256,
            topic_files,
        })
    }

    fn checked_path(&self, segments: &[&str]) -> Result<PathBuf> {
        let mut current = self.mind_root.clone();
        ensure_no_symlink_or_reparse(&current)?;
        for segment in segments {
            current.push(segment);
            ensure_no_symlink_or_reparse(&current)?;
        }
        Ok(current)
    }

    fn checked_path_mind(&self, segments: &[&str]) -> std::result::Result<PathBuf, BotMindError> {
        self.checked_path(segments).map_err(orchestrator_err_to_mind)
    }
}

/// Validates that `commit_oid` is a 7-40 character ASCII hexadecimal string (rejecting flags such
/// as `--all`, non-hex characters, and ref expressions).
pub fn validate_commit_oid(commit_oid: &str) -> std::result::Result<(), BotMindError> {
    if commit_oid.len() < 7
        || commit_oid.len() > 40
        || commit_oid.starts_with('-')
        || !commit_oid.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(BotMindError::Invalid(
            "invalid commit_oid: must be 7-40 hexadecimal characters",
        ));
    }
    Ok(())
}

fn normalize_history_limit(limit: u32) -> usize {
    if limit == 0 {
        DEFAULT_MIND_HISTORY_LIMIT as usize
    } else {
        limit.clamp(1, MAX_MIND_HISTORY_LIMIT) as usize
    }
}

fn validate_safe_segment_mind(
    segment: &str,
    message: &'static str,
) -> std::result::Result<(), BotMindError> {
    validate_safe_segment(segment, message).map_err(orchestrator_err_to_mind)
}

fn ensure_no_symlink_or_reparse_mind(path: &Path) -> std::result::Result<(), BotMindError> {
    ensure_no_symlink_or_reparse(path).map_err(orchestrator_err_to_mind)
}

fn atomic_write_file_mind(target: &Path, bytes: &[u8]) -> std::result::Result<(), BotMindError> {
    atomic_write_file(target, bytes).map_err(orchestrator_err_to_mind)
}

fn ensure_git_repo_unlocked(bot_dir: &Path) -> std::result::Result<Repository, BotMindError> {
    let git_dir = bot_dir.join(GIT_DIR_NAME);
    ensure_no_symlink_or_reparse_mind(&git_dir)?;
    let repo = if git_dir.exists() {
        Repository::open(bot_dir)?
    } else {
        Repository::init(bot_dir)?
    };
    if repo.is_bare() {
        return Err(BotMindError::Invalid("bot mind git repository must not be bare"));
    }
    ensure_local_git_identity(&repo)?;
    Ok(repo)
}

fn ensure_local_git_identity(repo: &Repository) -> std::result::Result<(), BotMindError> {
    let mut local_cfg = repo.config()?.open_level(ConfigLevel::Local)?;
    if local_cfg.get_string("user.name").is_err() {
        local_cfg.set_str("user.name", GIT_BOT_USER_NAME)?;
    }
    if local_cfg.get_string("user.email").is_err() {
        local_cfg.set_str("user.email", GIT_BOT_USER_EMAIL)?;
    }
    Ok(())
}

fn bot_git_signature(repo: &Repository) -> std::result::Result<Signature<'static>, BotMindError> {
    let (name, email) = repo
        .config()
        .and_then(|cfg| cfg.open_level(ConfigLevel::Local))
        .map(|local| {
            let name = local
                .get_string("user.name")
                .unwrap_or_else(|_| GIT_BOT_USER_NAME.to_owned());
            let email = local
                .get_string("user.email")
                .unwrap_or_else(|_| GIT_BOT_USER_EMAIL.to_owned());
            (name, email)
        })
        .unwrap_or_else(|_| (GIT_BOT_USER_NAME.to_owned(), GIT_BOT_USER_EMAIL.to_owned()));
    Ok(Signature::now(&name, &email)?)
}

fn read_head_commit<'repo>(
    repo: &'repo Repository,
) -> std::result::Result<Option<git2::Commit<'repo>>, BotMindError> {
    match repo.head() {
        Ok(head) => Ok(Some(head.peel_to_commit()?)),
        Err(err)
            if matches!(
                err.code(),
                git2::ErrorCode::UnbornBranch | git2::ErrorCode::NotFound
            ) =>
        {
            Ok(None)
        }
        Err(err) => Err(err.into()),
    }
}

fn resolve_commit_by_hex<'repo>(
    repo: &'repo Repository,
    commit_oid: &str,
) -> std::result::Result<git2::Commit<'repo>, BotMindError> {
    let lower = commit_oid.to_ascii_lowercase();
    let full_oid = if lower.len() == 40 {
        Oid::from_str(&lower)
            .map_err(|_| BotMindError::Invalid("invalid commit_oid: malformed hex"))?
    } else {
        let padded = format!("{lower:0<40}");
        let prefix = Oid::from_str(&padded)
            .map_err(|_| BotMindError::Invalid("invalid commit_oid: malformed hex prefix"))?;
        repo.odb()?.exists_prefix(prefix, lower.len()).map_err(|err| {
            if matches!(
                err.code(),
                git2::ErrorCode::NotFound | git2::ErrorCode::Ambiguous
            ) {
                BotMindError::CommitNotFound(commit_oid.to_owned())
            } else {
                BotMindError::Git(err)
            }
        })?
    };

    repo.find_commit(full_oid).map_err(|err| {
        if err.code() == git2::ErrorCode::NotFound {
            BotMindError::CommitNotFound(commit_oid.to_owned())
        } else {
            BotMindError::Git(err)
        }
    })
}

fn replace_document(path: &Path, content: Option<&[u8]>) -> MindResult<()> {
    if let Some(bytes) = content {
        atomic_write_file_mind(path, bytes)?;
    } else {
        remove_regular_file_if_exists(path)?;
    }
    Ok(())
}

/// Preflight all paths before the first rename. Under the bot lock, restore original
/// worktree bytes (including uncommitted edits) on a failed replacement or Git commit.
fn commit_documents(
    repo: &Repository,
    dir: &Path,
    changes: BTreeMap<String, Option<Vec<u8>>>,
    message: &str,
    allow_empty: bool,
) -> MindResult<Option<String>> {
    let mut previous = BTreeMap::new();
    for path in changes.keys() {
        let target = dir.join(path);
        ensure_no_symlink_or_reparse_mind(target.parent().unwrap())?;
        ensure_no_symlink_or_reparse_mind(&target)?;
        let bytes = match fs::read(target) {
            Ok(bytes) => Some(bytes),
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };
        previous.insert(path.clone(), bytes);
    }

    let mut paths = Vec::new();
    let result = (|| {
        for (path, content) in changes {
            if content.is_some() {
                fs::create_dir_all(dir.join(&path).parent().unwrap())?;
            }
            replace_document(&dir.join(&path), content.as_deref())?;
            paths.push(path);
        }
        stage_and_commit_paths_unlocked(repo, dir, &paths, message, allow_empty)
    })();
    if let Err(cause) = &result {
        for path in paths.iter().rev() {
            replace_document(&dir.join(path), previous[path].as_deref()).map_err(|err| {
                BotMindError::Backend(format!("{cause}; failed to restore {path}: {err}"))
            })?;
        }
    }
    result
}

fn stage_and_commit_paths_unlocked(
    repo: &Repository,
    bot_dir: &Path,
    rel_paths: &[String],
    message: &str,
    allow_empty: bool,
) -> std::result::Result<Option<String>, BotMindError> {
    if rel_paths.is_empty() && !allow_empty {
        return Ok(None);
    }

    let head_commit = read_head_commit(repo)?;
    let head_tree = match &head_commit {
        Some(commit) => Some(commit.tree()?),
        None => None,
    };

    // Build the commit tree from HEAD + only `rel_paths` in an isolated in-memory index so
    // untracked or externally staged unrelated files are never swept into mind commits.
    let mut mem_index = Index::new()?;
    if let Some(tree) = &head_tree {
        mem_index.read_tree(tree)?;
    }

    let mut real_index = repo.index()?;
    let unique_paths: BTreeSet<&str> = rel_paths.iter().map(String::as_str).collect();
    for rel_path in unique_paths {
        let disk_path = bot_dir.join(rel_path);
        ensure_no_symlink_or_reparse_mind(&disk_path)?;
        if disk_path.exists() {
            let bytes = fs::read(&disk_path)?;
            let blob_oid = repo.blob(&bytes)?;
            let entry = IndexEntry {
                ctime: IndexTime::new(0, 0),
                mtime: IndexTime::new(0, 0),
                dev: 0,
                ino: 0,
                mode: 0o100644,
                uid: 0,
                gid: 0,
                file_size: bytes.len().min(u32::MAX as usize) as u32,
                id: blob_oid,
                flags: 0,
                flags_extended: 0,
                path: rel_path.as_bytes().to_vec(),
            };
            mem_index.add(&entry)?;
            real_index.add_path(Path::new(rel_path))?;
        } else {
            remove_index_path_if_present(&mut mem_index, Path::new(rel_path))?;
            remove_index_path_if_present(&mut real_index, Path::new(rel_path))?;
        }
    }
    real_index.write()?;

    let new_tree_oid = mem_index.write_tree_to(repo)?;
    if !allow_empty {
        if let Some(tree) = &head_tree {
            if tree.id() == new_tree_oid {
                return Ok(None);
            }
        } else if mem_index.is_empty() {
            return Ok(None);
        }
    }

    let new_tree = repo.find_tree(new_tree_oid)?;
    let sig = bot_git_signature(repo)?;
    let parents: Vec<&git2::Commit<'_>> = head_commit.iter().collect();
    let commit_oid = repo.commit(Some("HEAD"), &sig, &sig, message, &new_tree, &parents)?;
    Ok(Some(commit_oid.to_string()))
}

fn remove_index_path_if_present(
    index: &mut Index,
    rel_path: &Path,
) -> std::result::Result<(), BotMindError> {
    if index.get_path(rel_path, 0).is_some() {
        index.remove_path(rel_path)?;
    }
    Ok(())
}

fn read_blob_from_tree(
    repo: &Repository,
    tree: &git2::Tree<'_>,
    name: &str,
) -> std::result::Result<Option<Vec<u8>>, BotMindError> {
    let Some(entry) = tree.get_name(name) else {
        return Ok(None);
    };
    let object = entry.to_object(repo)?;
    let Some(blob) = object.as_blob() else {
        return Ok(None);
    };
    Ok(Some(blob.content().to_vec()))
}

fn read_topics_from_tree(
    repo: &Repository,
    tree: &git2::Tree<'_>,
    directory: &str,
) -> std::result::Result<BTreeMap<String, Vec<u8>>, BotMindError> {
    let mut out = BTreeMap::new();
    let entry = match tree.get_path(Path::new(directory)) {
        Ok(entry) => entry,
        Err(err) if err.code() == git2::ErrorCode::NotFound => return Ok(out),
        Err(err) => return Err(err.into()),
    };
    let object = entry.to_object(repo)?;
    let Some(subtree) = object.as_tree() else {
        return Ok(out);
    };
    for child in subtree.iter() {
        let Ok(name) = child.name() else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".md") else {
            continue;
        };
        if validate_safe_segment(stem, "invalid topic name").is_err() {
            continue;
        }
        let child_obj = child.to_object(repo)?;
        if let Some(blob) = child_obj.as_blob() {
            out.insert(stem.to_owned(), blob.content().to_vec());
        }
    }
    Ok(out)
}

fn remove_regular_file_if_exists(path: &Path) -> std::result::Result<bool, BotMindError> {
    ensure_no_symlink_or_reparse_mind(path)?;
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.is_file() {
                return Err(BotMindError::Invalid("mind path must refer to a regular file"));
            }
            fs::remove_file(path)?;
            Ok(true)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.into()),
    }
}

fn path_to_posix(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Evaluates whether `SOUL.md` and/or `MEMORY.md` must be injected on Bot wake.
///
/// When both SHA-256 fingerprints match the previously injected hashes,
/// `needs_injection()` returns `false` so zero redundant tokens are injected.
pub fn evaluate_wake_injection(
    snapshot: &BotMindSnapshot,
    last_injected_soul_sha: Option<&str>,
    last_injected_memory_sha: Option<&str>,
) -> WakeInjectionDecision {
    let inject_soul =
        last_injected_soul_sha.is_none_or(|prev| !prev.eq_ignore_ascii_case(&snapshot.soul_sha256));
    let inject_memory = last_injected_memory_sha
        .is_none_or(|prev| !prev.eq_ignore_ascii_case(&snapshot.memory_sha256));
    WakeInjectionDecision {
        inject_soul,
        inject_memory,
        next_soul_sha256: snapshot.soul_sha256.clone(),
        next_memory_sha256: snapshot.memory_sha256.clone(),
    }
}

fn truncate_utf8(text: &mut String, limit: usize) {
    let mut end = limit.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
}

// Diagnostic redaction recognizes short credentials and key/value pairs, but folds
// controls and stops at 512 characters. Overlap windows to cover split keys.
fn contains_inline_secret(redactor: &SecretRedactor, text: &str) -> bool {
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut tail = normalized.as_str();
    while !tail.is_empty() {
        let end = tail.char_indices().nth(512).map_or(tail.len(), |(i, _)| i);
        if redactor.redact_diagnostic(&tail[..end]) != tail[..end] {
            return true;
        }
        if end == tail.len() {
            break;
        }
        tail = &tail[tail.char_indices().nth(384).unwrap().0..];
    }
    false
}

fn redact_document(redactor: &SecretRedactor, text: &str) -> String {
    let clean = redactor.redact_str(text);
    if !contains_inline_secret(redactor, &clean) {
        return clean;
    }
    let lines = clean
        .lines()
        .map(|line| {
            if contains_inline_secret(redactor, line) {
                "[REDACTED]"
            } else {
                line
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    // A credential assignment may span multiple lines in an externally edited file.
    if contains_inline_secret(redactor, &lines) {
        return "[REDACTED]".into();
    }
    lines
}

fn prompt_text(redactor: &SecretRedactor, text: &str) -> String {
    redact_document(redactor, text).replace('<', "\\u003c")
}

fn append_lines(out: &mut String, lines: &[&str], limit: usize, total: usize) {
    for (i, line) in lines.iter().enumerate() {
        let remaining = total - i - 1;
        let reserve = if remaining > 0 {
            format!("(+{remaining} older lines; use mind_read)\n").len()
        } else {
            0
        };
        if out.len() + line.len() + 1 + reserve > limit {
            out.push_str(&format!("(+{} older lines; use mind_read)\n", total - i));
            return;
        }
        out.push_str(line);
        out.push('\n');
    }
    if total > lines.len() {
        out.push_str(&format!(
            "(+{} older lines; use mind_read)\n",
            total - lines.len()
        ));
    }
}

fn render_l0(
    snapshot: &BotMindSnapshot,
    decision: &WakeInjectionDecision,
    mistakes: &str,
    redactor: &SecretRedactor,
) -> String {
    let mut out = String::new();
    if decision.inject_soul {
        const HINT: &str = "\nuse mind_read(target=\"soul\")\n";
        out.push_str("## L0 SOUL.md\n");
        out.push_str(prompt_text(redactor, &snapshot.soul_md).trim_end());
        if out.len() >= 2500 {
            truncate_utf8(&mut out, 2500 - HINT.len());
            out.push_str(HINT);
        } else {
            out.push('\n');
        }
    }
    if !decision.inject_memory {
        return out;
    }
    let memory = prompt_text(redactor, &snapshot.memory_md);
    let lines: Vec<_> = memory.lines().collect();
    let limit = out.len() + 3500;
    out.push_str("## L0 MEMORY.md\n");
    append_lines(&mut out, &lines, limit, lines.len());

    let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(30 * 86_400);
    let cutoff = humantime::format_rfc3339_seconds(cutoff).to_string();
    let mistakes = prompt_text(redactor, mistakes);
    let mut ranked = Vec::new();
    for line in mistakes.lines() {
        if let Some((date, id, seen, body)) = parse_mistake(line)
            && (seen >= 2 || date >= &cutoff[..10])
        {
            let rule = body.split_once(" | 守则: ").map_or(body, |(_, rule)| rule);
            let rule = rule.split_once(" (detail: ").map_or(rule, |(rule, _)| rule);
            let mut summary = format!("- [{id}] [seen:{seen}] {rule}");
            truncate_utf8(&mut summary, 112);
            ranked.push((seen, summary));
        }
    }
    ranked.sort_by_key(|(seen, _)| std::cmp::Reverse(*seen));
    let summaries: Vec<_> = ranked
        .iter()
        .take(15)
        .map(|(_, text)| text.as_str())
        .collect();
    let limit = out.len() + 1800;
    out.push_str("## L0 MISTAKES.md\n");
    append_lines(&mut out, &summaries, limit, mistakes.lines().count());

    let limit = out.len() + 800;
    out.push_str("### Memory Topics\nPacks: bot_factory / takeover / group_admin\n");
    out.push_str("msg_send(text, targets): user_dm (owner), group/bot_dm/external (id required). Each target may override text; group mentions use bot IDs or all. After explicit group delivery return NO_REPLY.\n");
    for topic in &snapshot.topic_files {
        let line = format!("- memory/{}.md\n", prompt_text(redactor, topic));
        if out.len() + line.len() > limit {
            break;
        }
        out.push_str(&line);
    }
    out
}

fn render_bindings(lines: &[String], redactor: &SecretRedactor) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let mut out = String::from("## L1 Active Mount Matrix\n");
    for line in lines {
        let mut line = prompt_text(redactor, line).replace(['\r', '\n'], " ");
        truncate_utf8(&mut line, 120);
        if out.len() + line.len() + 1 > DEFAULT_L1_MAX_BYTES {
            break;
        }
        out.push_str(&line);
        out.push('\n');
    }
    out
}

/// L0 -> L1 -> L2 progressive context builder with secret redaction and UTF-8 byte bounds.
#[derive(Clone)]
pub struct ProgressiveContextBuilder {
    store: BotMindStore,
    visible_nodes: Option<Vec<NodeId>>,
    l0_max_bytes: usize,
    l1_max_bytes: usize,
}

impl ProgressiveContextBuilder {
    pub fn new(store: BotMindStore) -> Self {
        Self {
            store,
            visible_nodes: None,
            l0_max_bytes: DEFAULT_L0_MAX_BYTES,
            l1_max_bytes: DEFAULT_L1_MAX_BYTES,
        }
    }

    /// Restricts L1 mount summaries to mounts located on `visible_nodes`.
    pub fn with_visible_nodes(mut self, visible_nodes: Vec<NodeId>) -> Self {
        self.visible_nodes = Some(visible_nodes);
        self
    }

    pub fn with_l0_max_bytes(mut self, max_bytes: usize) -> Self {
        self.l0_max_bytes = max_bytes;
        self
    }

    pub fn with_l1_max_bytes(mut self, max_bytes: usize) -> Self {
        self.l1_max_bytes = max_bytes;
        self
    }

    /// Read the snapshot and mistake index under one lock. Binding lines are supplied
    /// by the caller after applying the bot's visible_nodes filter.
    pub fn build_cold_start(&self, bot_id: &BotId, bindings: &[String]) -> Result<String> {
        let (snapshot, mistakes) = self.store.read_session_documents(bot_id)?;
        Ok(Self::render_cold_start(
            &snapshot,
            &mistakes,
            bindings,
            self.store.redactor(),
        ))
    }

    pub fn render_cold_start(
        snapshot: &BotMindSnapshot,
        mistakes: &str,
        bindings: &[String],
        redactor: &SecretRedactor,
    ) -> String {
        let decision = evaluate_wake_injection(snapshot, None, None);
        let mut prefix = render_l0(snapshot, &decision, mistakes, redactor);
        prefix.push_str(&render_bindings(bindings, redactor));
        prefix
    }

    /// L0 for incremental wake injection with the original two-document fingerprints.
    pub fn build_l0(&self, snapshot: &BotMindSnapshot, decision: &WakeInjectionDecision) -> String {
        let mut out = render_l0(snapshot, decision, "", self.store.redactor());
        truncate_utf8(&mut out, self.l0_max_bytes);
        out
    }

    /// L1: summarizes active project mounts restricted to `visible_nodes`.
    pub fn build_l1(&self, mounts: &[BotMountSummary]) -> String {
        let mut lines = Vec::new();
        for mount in mounts {
            if !mount.active {
                continue;
            }
            if !self
                .visible_nodes
                .as_ref()
                .is_none_or(|allowed| allowed.contains(&mount.node_id))
            {
                continue;
            }
            lines.push(format!(
                "- project={} mount={} node={} role={} strategy={} path={}",
                mount.project_id.0,
                mount.mount_id.0,
                mount.node_id.0,
                mount_role_label(mount.role),
                workspace_strategy_label(mount.strategy_kind),
                mount.path_summary,
            ));
        }
        let mut out = render_bindings(&lines, self.store.redactor());
        truncate_utf8(&mut out, self.l1_max_bytes);
        out
    }

    /// L2: on-demand loader for requested `memory/<topic>.md` notes and optional local diff excerpt.
    pub fn build_l2(
        &self,
        snapshot: &BotMindSnapshot,
        requested_topics: &[String],
        local_diff_excerpt: Option<&str>,
        max_bytes: usize,
    ) -> Result<String> {
        validate_safe_segment(&snapshot.bot_id.0, "invalid bot_id")?;
        for topic in requested_topics {
            validate_safe_segment(topic, "invalid topic name")?;
        }

        let mut out = String::new();
        let mut seen = HashSet::new();
        for topic in requested_topics {
            if !seen.insert(topic.as_str()) {
                continue;
            }
            if let Some(content) = self.store.read_topic(&snapshot.bot_id, topic)? {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str("## L2 Topic: memory/");
                out.push_str(topic);
                out.push_str(".md\n");
                out.push_str(content.trim_end());
                out.push('\n');
            }
        }
        if let Some(diff) = local_diff_excerpt.filter(|d| !d.trim().is_empty()) {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str("## L2 Local Diff Excerpt\n");
            out.push_str(diff.trim_end());
            out.push('\n');
        }
        if out.is_empty() {
            return Ok(String::new());
        }
        let mut truncated = false;
        Ok(bounded(&out, max_bytes, self.store.redactor(), &mut truncated))
    }
}

/// Per-Bot liveness record tracked by [`BotIdleTracker`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotIdleState {
    pub last_active_at_ms: i64,
    pub awake: bool,
}

/// Tracks Bot activity timestamps and transitions idle Bots to sleep after `idle_timeout_ms`.
#[derive(Debug, Clone)]
pub struct BotIdleTracker {
    idle_timeout_ms: i64,
    bots: BTreeMap<BotId, BotIdleState>,
}

impl Default for BotIdleTracker {
    fn default() -> Self {
        Self {
            idle_timeout_ms: DEFAULT_IDLE_SLEEP_MS,
            bots: BTreeMap::new(),
        }
    }
}

impl BotIdleTracker {
    pub fn new(idle_timeout_ms: i64) -> Result<Self> {
        if idle_timeout_ms <= 0 {
            return Err(OrchestratorError::Invalid(
                "idle timeout must be positive",
            ));
        }
        Ok(Self {
            idle_timeout_ms,
            bots: BTreeMap::new(),
        })
    }

    pub fn idle_timeout_ms(&self) -> i64 {
        self.idle_timeout_ms
    }

    pub fn state(&self, bot_id: &BotId) -> Option<&BotIdleState> {
        self.bots.get(bot_id)
    }

    /// Marks the Bot active at `now_ms`, waking it if asleep and resetting its idle deadline.
    pub fn mark_active(&mut self, bot_id: &BotId, now_ms: i64) {
        self.bots
            .entry(bot_id.clone())
            .and_modify(|state| {
                if !state.awake || now_ms >= state.last_active_at_ms {
                    state.last_active_at_ms = now_ms;
                }
                state.awake = true;
            })
            .or_insert(BotIdleState {
                last_active_at_ms: now_ms,
                awake: true,
            });
    }

    /// Wakes the Bot and sets its last active timestamp to `now_ms`.
    pub fn wake(&mut self, bot_id: &BotId, now_ms: i64) {
        self.bots.insert(
            bot_id.clone(),
            BotIdleState {
                last_active_at_ms: now_ms,
                awake: true,
            },
        );
    }

    /// Returns whether the Bot is currently awake.
    pub fn is_awake(&self, bot_id: &BotId) -> bool {
        self.bots.get(bot_id).is_some_and(|state| state.awake)
    }

    /// Immediately transitions the Bot to sleep if tracked.
    pub fn force_sleep(&mut self, bot_id: &BotId) {
        if let Some(state) = self.bots.get_mut(bot_id) {
            state.awake = false;
        }
    }

    /// Collects all awake Bots whose idle time at `now_ms` has reached `idle_timeout_ms`
    /// and transitions them to sleeping state.
    pub fn collect_idle_bots(&mut self, now_ms: i64) -> Vec<BotId> {
        let mut sleeping = Vec::new();
        for (bot_id, state) in &mut self.bots {
            if state.awake && now_ms.saturating_sub(state.last_active_at_ms) >= self.idle_timeout_ms
            {
                state.awake = false;
                sleeping.push(bot_id.clone());
            }
        }
        sleeping
    }
}

/// Validates a path segment (`bot_id` or `topic`) against traversal, separators, hidden names,
/// and reserved OS device names.
pub fn validate_safe_segment(segment: &str, message: &'static str) -> Result<()> {
    if segment.is_empty() || segment.len() > MAX_SEGMENT_LEN {
        return Err(OrchestratorError::Invalid(message));
    }
    if !segment
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(OrchestratorError::Invalid(message));
    }
    if is_reserved_os_name(segment) {
        return Err(OrchestratorError::Invalid(message));
    }
    Ok(())
}

fn is_reserved_os_name(segment: &str) -> bool {
    let upper = segment.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "CLOCK$"
            | "COM0"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT0"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn ensure_no_symlink_or_reparse(path: &Path) -> Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    if meta.file_type().is_symlink() {
        return Err(OrchestratorError::Invalid("symlink path is not allowed"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(OrchestratorError::Invalid(
                "reparse point path is not allowed",
            ));
        }
    }
    Ok(())
}

fn read_optional_file(path: &Path) -> Result<Option<String>> {
    ensure_no_symlink_or_reparse(path)?;
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    if !file.metadata()?.is_file() {
        return Err(OrchestratorError::Invalid(
            "mind path must refer to a regular file",
        ));
    }
    let mut content = String::new();
    file.read_to_string(&mut content)?;
    Ok(Some(content))
}

fn public_document(path: &str) -> Result<(BotMindFileKind, bool)> {
    Ok(match path {
        SOUL_FILE => (BotMindFileKind::Soul, true),
        MEMORY_FILE => (BotMindFileKind::Memory, true),
        MISTAKES_FILE => (BotMindFileKind::Mistakes, false),
        other => {
            let topic = other
                .strip_prefix("memory/")
                .and_then(|file| file.strip_suffix(".md"))
                .ok_or(OrchestratorError::Invalid("invalid mind path"))?;
            validate_safe_segment(topic, "invalid topic name")?;
            (BotMindFileKind::Topic, false)
        }
    })
}

fn list_topic_files(topics_dir: &Path) -> Result<Vec<String>> {
    ensure_no_symlink_or_reparse(topics_dir)?;
    let entries = match fs::read_dir(topics_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.into()),
    };
    let mut topics = Vec::new();
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if ensure_no_symlink_or_reparse(&path).is_err() {
            continue;
        }
        let file_type = entry.file_type()?;
        if !file_type.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let Some(stem) = name.strip_suffix(".md") else {
            continue;
        };
        if validate_safe_segment(stem, "invalid topic name").is_ok() {
            topics.push(stem.to_owned());
        }
    }
    topics.sort();
    Ok(topics)
}

fn atomic_write_file(target: &Path, bytes: &[u8]) -> Result<()> {
    let parent = target
        .parent()
        .ok_or(OrchestratorError::Invalid("target path has no parent directory"))?;
    ensure_no_symlink_or_reparse(parent)?;
    if let Ok(meta) = fs::symlink_metadata(target) {
        ensure_no_symlink_or_reparse(target)?;
        if !meta.is_file() {
            return Err(OrchestratorError::Invalid(
                "mind target must be a regular file",
            ));
        }
    }

    let tmp_path = parent.join(format!(".tmp-{}.md", uuid::Uuid::new_v4()));
    let write_result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, target)?;
        #[cfg(unix)]
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
        Ok(())
    })();

    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    Ok(())
}

fn mount_role_label(role: MountRole) -> &'static str {
    match role {
        MountRole::PrimaryDev => "primary-dev",
        MountRole::WindowsDebug => "windows-debug",
        MountRole::ReadonlySpec => "readonly-spec",
    }
}

pub fn workspace_strategy_label(strategy: WorkspaceStrategyKind) -> &'static str {
    match strategy {
        WorkspaceStrategyKind::GitWorktree => "git_worktree",
        WorkspaceStrategyKind::InPlaceExclusive => "in_place_exclusive",
        WorkspaceStrategyKind::ReadOnly => "read_only",
    }
}

/// Computes the canonical lowercase hexadecimal SHA-256 digest (FIPS 180-4) of `data`.
pub fn sha256_hex(data: &[u8]) -> String {
    const H_INIT: [u32; 8] = [
        0x6a09_e667, 0xbb67_ae85, 0x3c6e_f372, 0xa54f_f53a, 0x510e_527f, 0x9b05_688c,
        0x1f83_d9ab, 0x5be0_cd19,
    ];
    const K: [u32; 64] = [
        0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1,
        0x923f_82a4, 0xab1c_5ed5, 0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3,
        0x72be_5d74, 0x80de_b1fe, 0x9bdc_06a7, 0xc19b_f174, 0xe49b_69c1, 0xefbe_4786,
        0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f, 0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da,
        0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7, 0xc6e0_0bf3, 0xd5a7_9147,
        0x06ca_6351, 0x1429_2967, 0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc, 0x5338_0d13,
        0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85, 0xa2bf_e8a1, 0xa81a_664b,
        0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070,
        0x19a4_c116, 0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a,
        0x5b9c_ca4f, 0x682e_6ff3, 0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208,
        0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7, 0xc671_78f2,
    ];

    let mut state = H_INIT;
    let bit_len = (data.len() as u64).wrapping_mul(8);

    let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, chunk) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    let mut hex = String::with_capacity(64);
    for word in state {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{word:08x}");
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_nist_test_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn validate_safe_segment_rejects_reserved_and_unsafe_names() {
        for ok in ["bot_1", "bot-alpha", "A0_b-9", "topic2026"] {
            assert!(validate_safe_segment(ok, "bad").is_ok(), "should accept {ok}");
        }
        for bad in [
            "",
            ".",
            "..",
            ".hidden",
            "../etc",
            "a/b",
            r"a\b",
            "bot name",
            "bot.md",
            "CON",
            "nul",
            "com1",
            "LPT9",
            "clock$",
        ] {
            assert!(
                validate_safe_segment(bad, "bad").is_err(),
                "should reject {bad:?}"
            );
        }
        let too_long = "a".repeat(MAX_SEGMENT_LEN + 1);
        assert!(validate_safe_segment(&too_long, "bad").is_err());
    }
}
