//! Persistent Bot mind storage, SHA-256 wake deduplication, L0/L1/L2 progressive
//! context loading, and idle auto-sleep tracking.
//!
//! Layout under `mind_root` (typically `~/.hitch/mind`):
//! - `bots/<bot_id>/SOUL.md`
//! - `bots/<bot_id>/MEMORY.md`
//! - `bots/<bot_id>/memory/<topic>.md`

use crate::context_firewall::bounded;
use crate::{OrchestratorError, Result};
use hitchd_protocol::{BotId, MountId, MountRole, NodeId, ProjectId, ProjectMount, WorkspaceStrategyKind};
use hitchd_storage::SecretRedactor;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

/// Default idle threshold before an awake Bot automatically transitions to sleep (30 minutes).
pub const DEFAULT_IDLE_SLEEP_MS: i64 = 30 * 60 * 1000;
/// Default maximum UTF-8 byte budget for L0 context (SOUL.md + MEMORY.md + topic index).
pub const DEFAULT_L0_MAX_BYTES: usize = 16 * 1024;
/// Default maximum UTF-8 byte budget for L1 context (active mount matrix summary).
pub const DEFAULT_L1_MAX_BYTES: usize = 8 * 1024;

const MAX_SEGMENT_LEN: usize = 128;
const BOTS_DIR: &str = "bots";
const SOUL_FILE: &str = "SOUL.md";
const MEMORY_FILE: &str = "MEMORY.md";
const TOPICS_DIR: &str = "memory";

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

/// File-backed store for Bot mind documents (`SOUL.md`, `MEMORY.md`, `memory/<topic>.md`).
#[derive(Clone)]
pub struct BotMindStore {
    mind_root: PathBuf,
    redactor: SecretRedactor,
}

impl BotMindStore {
    pub fn new(mind_root: PathBuf, redactor: SecretRedactor) -> Self {
        Self {
            mind_root,
            redactor,
        }
    }

    pub fn mind_root(&self) -> &Path {
        &self.mind_root
    }

    pub fn redactor(&self) -> &SecretRedactor {
        &self.redactor
    }

    /// Validates `bot_id` and creates `<mind_root>/bots/<bot_id>/memory` safely.
    pub fn ensure_bot_dir(&self, bot_id: &BotId) -> Result<PathBuf> {
        validate_safe_segment(&bot_id.0, "invalid bot_id")?;
        let bots_dir = self.checked_path(&[BOTS_DIR])?;
        fs::create_dir_all(&bots_dir)?;
        ensure_no_symlink_or_reparse(&bots_dir)?;

        let bot_dir = self.checked_path(&[BOTS_DIR, &bot_id.0])?;
        fs::create_dir_all(&bot_dir)?;
        ensure_no_symlink_or_reparse(&bot_dir)?;

        let topics_dir = self.checked_path(&[BOTS_DIR, &bot_id.0, TOPICS_DIR])?;
        fs::create_dir_all(&topics_dir)?;
        ensure_no_symlink_or_reparse(&topics_dir)?;

        Ok(bot_dir)
    }

    /// Reads `SOUL.md`, `MEMORY.md`, their SHA-256 fingerprints, and sorted topic names.
    pub fn read_mind(&self, bot_id: &BotId) -> Result<BotMindSnapshot> {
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

    /// Redacts and atomically persists `SOUL.md` and/or `MEMORY.md`, returning the updated snapshot.
    pub fn write_mind(
        &self,
        bot_id: &BotId,
        soul_md: Option<&str>,
        memory_md: Option<&str>,
    ) -> Result<BotMindSnapshot> {
        self.ensure_bot_dir(bot_id)?;
        if let Some(soul) = soul_md {
            let clean = self.redactor.redact_str(soul);
            let soul_path = self.checked_path(&[BOTS_DIR, &bot_id.0, SOUL_FILE])?;
            atomic_write_file(&soul_path, clean.as_bytes())?;
        }
        if let Some(memory) = memory_md {
            let clean = self.redactor.redact_str(memory);
            let memory_path = self.checked_path(&[BOTS_DIR, &bot_id.0, MEMORY_FILE])?;
            atomic_write_file(&memory_path, clean.as_bytes())?;
        }
        self.read_mind(bot_id)
    }

    /// Reads a topic note at `<mind_root>/bots/<bot_id>/memory/<topic>.md`.
    pub fn read_topic(&self, bot_id: &BotId, topic: &str) -> Result<Option<String>> {
        validate_safe_segment(&bot_id.0, "invalid bot_id")?;
        validate_safe_segment(topic, "invalid topic name")?;
        let file_name = format!("{topic}.md");
        let topic_path = self.checked_path(&[BOTS_DIR, &bot_id.0, TOPICS_DIR, &file_name])?;
        read_optional_file(&topic_path)
    }

    /// Redacts and atomically writes `<mind_root>/bots/<bot_id>/memory/<topic>.md`.
    pub fn write_topic(
        &self,
        bot_id: &BotId,
        topic: &str,
        content: &str,
    ) -> Result<BotTopicSnapshot> {
        validate_safe_segment(&bot_id.0, "invalid bot_id")?;
        validate_safe_segment(topic, "invalid topic name")?;
        self.ensure_bot_dir(bot_id)?;
        let file_name = format!("{topic}.md");
        let topic_path = self.checked_path(&[BOTS_DIR, &bot_id.0, TOPICS_DIR, &file_name])?;
        let clean = self.redactor.redact_str(content);
        atomic_write_file(&topic_path, clean.as_bytes())?;
        let sha256 = sha256_hex(clean.as_bytes());
        Ok(BotTopicSnapshot {
            bot_id: bot_id.clone(),
            topic: topic.to_owned(),
            content_md: clean,
            sha256,
        })
    }

    fn checked_path(&self, segments: &[&str]) -> Result<PathBuf> {
        let mut current = self.mind_root.clone();
        for segment in segments {
            current.push(segment);
            ensure_no_symlink_or_reparse(&current)?;
        }
        Ok(current)
    }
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

    /// L0: injects only changed `SOUL.md` / `MEMORY.md` plus the topic file index (no topic bodies).
    pub fn build_l0(
        &self,
        snapshot: &BotMindSnapshot,
        decision: &WakeInjectionDecision,
    ) -> String {
        if !decision.needs_injection() {
            return String::new();
        }
        let mut out = String::new();
        if decision.inject_soul {
            out.push_str("## L0 SOUL.md\n");
            if snapshot.soul_md.trim().is_empty() {
                out.push_str("(empty)\n");
            } else {
                out.push_str(snapshot.soul_md.trim_end());
                out.push('\n');
            }
        }
        if decision.inject_memory {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str("## L0 MEMORY.md\n");
            if snapshot.memory_md.trim().is_empty() {
                out.push_str("(empty)\n");
            } else {
                out.push_str(snapshot.memory_md.trim_end());
                out.push('\n');
            }
            out.push_str("\n### Memory Topics\n");
            if snapshot.topic_files.is_empty() {
                out.push_str("- (none)\n");
            } else {
                for topic in &snapshot.topic_files {
                    out.push_str("- memory/");
                    out.push_str(topic);
                    out.push_str(".md\n");
                }
            }
        }
        let mut truncated = false;
        bounded(&out, self.l0_max_bytes, self.store.redactor(), &mut truncated)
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
        if lines.is_empty() {
            return String::new();
        }
        let mut out = String::from("## L1 Active Mount Matrix\n");
        for line in lines {
            out.push_str(&line);
            out.push('\n');
        }
        let mut truncated = false;
        bounded(&out, self.l1_max_bytes, self.store.redactor(), &mut truncated)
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

fn workspace_strategy_label(strategy: WorkspaceStrategyKind) -> &'static str {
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
