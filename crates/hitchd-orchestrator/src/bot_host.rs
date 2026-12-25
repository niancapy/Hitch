//! Resident Bot lifecycle management, sleep/wake fingerprinting, and visibility fencing.

use crate::{CallerScope, OrchestratorError, Result};
use hitchd_protocol::{
    BotId, BotMindDocuments, BotMindUpdateParams, BotRecord, BotSleepStatus, BotUpsertParams,
    MAX_SAFE_INTEGER, NodeId, ProjectTakeover, ThreadId, WorkerCatalogEntry,
};
use hitchd_storage::Storage;
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::broadcast;

/// Default idle timeout before an awake bot is put to sleep (30 minutes).
pub const DEFAULT_BOT_IDLE_THRESHOLD_MS: i64 = 30 * 60 * 1000;

/// Pluggable storage for per-bot `SOUL.md` and `MEMORY.md` documents.
pub trait BotMindProvider: Send + Sync {
    fn read_mind(&self, bot_id: &BotId) -> Result<BotMindDocuments>;
    fn write_mind(
        &self,
        bot_id: &BotId,
        soul_md: Option<&str>,
        memory_md: Option<&str>,
    ) -> Result<BotMindDocuments>;
}

/// Pluggable runtime hooks invoked when a resident bot sleeps or wakes.
pub trait BotRuntimeLifecycle: Send + Sync {
    fn on_sleep(&self, bot_id: &BotId);
    fn on_wake(&self, bot_id: &BotId, inject_soul: bool, inject_memory: bool);
}

/// No-op runtime lifecycle hook used by default when no external runtime is attached.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopBotRuntimeLifecycle;

impl BotRuntimeLifecycle for NoopBotRuntimeLifecycle {
    fn on_sleep(&self, _bot_id: &BotId) {}

    fn on_wake(&self, _bot_id: &BotId, _inject_soul: bool, _inject_memory: bool) {}
}

/// Lightweight in-memory mind provider for standalone testing and fallback wiring.
#[derive(Debug, Default)]
pub struct InMemoryBotMindProvider {
    docs: Mutex<HashMap<BotId, (String, String)>>,
}

impl InMemoryBotMindProvider {
    pub fn new() -> Self {
        Self::default()
    }
}

impl BotMindProvider for InMemoryBotMindProvider {
    fn read_mind(&self, bot_id: &BotId) -> Result<BotMindDocuments> {
        validate_bot_id(bot_id)?;
        let mut docs = self
            .docs
            .lock()
            .map_err(|_| OrchestratorError::Backend("mind provider lock poisoned".into()))?;
        let (soul, memory) = docs.entry(bot_id.clone()).or_default();
        Ok(build_mind_documents(bot_id, soul.clone(), memory.clone()))
    }

    fn write_mind(
        &self,
        bot_id: &BotId,
        soul_md: Option<&str>,
        memory_md: Option<&str>,
    ) -> Result<BotMindDocuments> {
        validate_bot_id(bot_id)?;
        let mut docs = self
            .docs
            .lock()
            .map_err(|_| OrchestratorError::Backend("mind provider lock poisoned".into()))?;
        let (soul, memory) = docs.entry(bot_id.clone()).or_default();
        if let Some(next_soul) = soul_md {
            *soul = next_soul.to_owned();
        }
        if let Some(next_memory) = memory_md {
            *memory = next_memory.to_owned();
        }
        Ok(build_mind_documents(bot_id, soul.clone(), memory.clone()))
    }
}

/// Lightweight filesystem-backed mind provider storing `<root>/<bot_id>/{SOUL,MEMORY}.md`.
#[derive(Debug, Clone)]
pub struct FsBotMindProvider {
    root: PathBuf,
    io_lock: Arc<Mutex<()>>,
}

impl FsBotMindProvider {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            io_lock: Arc::new(Mutex::new(())),
        }
    }

    fn bot_dir(&self, bot_id: &BotId) -> Result<PathBuf> {
        validate_bot_id(bot_id)?;
        Ok(self.root.join(&bot_id.0))
    }
}

impl BotMindProvider for FsBotMindProvider {
    fn read_mind(&self, bot_id: &BotId) -> Result<BotMindDocuments> {
        let _guard = self
            .io_lock
            .lock()
            .map_err(|_| OrchestratorError::Backend("fs mind provider lock poisoned".into()))?;
        let dir = self.bot_dir(bot_id)?;
        fs::create_dir_all(&dir)?;
        let soul_path = dir.join("SOUL.md");
        let memory_path = dir.join("MEMORY.md");
        if !soul_path.exists() {
            fs::write(&soul_path, "")?;
        }
        if !memory_path.exists() {
            fs::write(&memory_path, "")?;
        }
        let soul = fs::read_to_string(&soul_path)?;
        let memory = fs::read_to_string(&memory_path)?;
        Ok(build_mind_documents(bot_id, soul, memory))
    }

    fn write_mind(
        &self,
        bot_id: &BotId,
        soul_md: Option<&str>,
        memory_md: Option<&str>,
    ) -> Result<BotMindDocuments> {
        let _guard = self
            .io_lock
            .lock()
            .map_err(|_| OrchestratorError::Backend("fs mind provider lock poisoned".into()))?;
        let dir = self.bot_dir(bot_id)?;
        fs::create_dir_all(&dir)?;
        let soul_path = dir.join("SOUL.md");
        let memory_path = dir.join("MEMORY.md");
        if let Some(next_soul) = soul_md {
            fs::write(&soul_path, next_soul)?;
        } else if !soul_path.exists() {
            fs::write(&soul_path, "")?;
        }
        if let Some(next_memory) = memory_md {
            fs::write(&memory_path, next_memory)?;
        } else if !memory_path.exists() {
            fs::write(&memory_path, "")?;
        }
        let soul = fs::read_to_string(&soul_path)?;
        let memory = fs::read_to_string(&memory_path)?;
        Ok(build_mind_documents(bot_id, soul, memory))
    }
}

/// Result returned when waking a resident bot, indicating which mind documents changed.
#[derive(Debug, Clone, PartialEq)]
pub struct BotWakeOutcome {
    pub bot: BotRecord,
    pub inject_soul: bool,
    pub inject_memory: bool,
}

type DigestPair = (Option<String>, Option<String>);

/// Manages resident bot records, sleep/wake transitions, mind fingerprints, and visibility fences.
#[derive(Clone)]
pub struct BotHostManager {
    storage: Arc<Storage>,
    mind: Arc<dyn BotMindProvider>,
    lifecycle: Arc<dyn BotRuntimeLifecycle>,
    updates: broadcast::Sender<BotRecord>,
    takeover_updates: Option<broadcast::Sender<ProjectTakeover>>,
    sleep_baselines: Arc<Mutex<HashMap<BotId, DigestPair>>>,
    hlc_seq: Arc<AtomicU64>,
    write_lock: Arc<Mutex<()>>,
}

impl BotHostManager {
    pub fn new(
        storage: Arc<Storage>,
        mind: Arc<dyn BotMindProvider>,
        lifecycle: Arc<dyn BotRuntimeLifecycle>,
    ) -> Self {
        Self {
            storage,
            mind,
            lifecycle,
            updates: broadcast::channel(64).0,
            takeover_updates: None,
            sleep_baselines: Arc::new(Mutex::new(HashMap::new())),
            hlc_seq: Arc::new(AtomicU64::new(0)),
            write_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn with_defaults(storage: Arc<Storage>) -> Self {
        Self::new(
            storage,
            Arc::new(InMemoryBotMindProvider::new()),
            Arc::new(NoopBotRuntimeLifecycle),
        )
    }

    /// Attach a shared takeover broadcast channel so `delete_bot` emits deactivated takeovers.
    pub fn with_takeover_updates(mut self, sender: broadcast::Sender<ProjectTakeover>) -> Self {
        self.takeover_updates = Some(sender);
        self
    }

    pub fn subscribe(&self) -> broadcast::Receiver<BotRecord> {
        self.updates.subscribe()
    }

    pub fn upsert_bot(&self, params: BotUpsertParams, now_ms: i64) -> Result<BotRecord> {
        validate_bot_id(&params.bot_id)?;
        validate_timestamp(now_ms)?;
        let name = params.name.trim();
        if name.is_empty() {
            return Err(OrchestratorError::Invalid("bot name must not be empty"));
        }
        if params.host_node_id.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "bot host_node_id must not be empty",
            ));
        }
        if params.default_profile.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "bot default_profile must not be empty",
            ));
        }
        let visible_nodes = normalize_visible_nodes(params.visible_nodes)?;

        let _guard = self.lock_writes()?;
        let existing = self.storage.get_bot(&params.bot_id)?;
        let docs = self.mind.read_mind(&params.bot_id)?;

        let (soul_sha256, memory_sha256, sleep_status, last_active_at_ms) = match existing {
            Some(prev) => (
                prev.soul_sha256.or(Some(docs.soul_sha256)),
                prev.memory_sha256.or(Some(docs.memory_sha256)),
                prev.sleep_status,
                if prev.sleep_status == BotSleepStatus::Sleeping {
                    prev.last_active_at_ms
                } else {
                    now_ms
                },
            ),
            None => (
                Some(docs.soul_sha256),
                Some(docs.memory_sha256),
                BotSleepStatus::Awake,
                now_ms,
            ),
        };

        let record = BotRecord {
            bot_id: params.bot_id.clone(),
            name: name.to_owned(),
            host_node_id: params.host_node_id,
            visible_nodes,
            default_profile: params.default_profile,
            soul_sha256,
            memory_sha256,
            home_thread_id: params.home_thread_id,
            sleep_status,
            last_active_at_ms,
            last_hlc_key: self.next_hlc(now_ms),
            deleted: false,
        };
        self.storage.upsert_bot(&record)?;
        let saved = self
            .storage
            .get_bot(&record.bot_id)?
            .ok_or(OrchestratorError::Invalid("failed to load saved bot"))?;
        let _ = self.updates.send(saved.clone());
        Ok(saved)
    }

    pub fn get_bot(&self, bot_id: &BotId) -> Result<Option<BotRecord>> {
        validate_bot_id(bot_id)?;
        Ok(self.storage.get_bot(bot_id)?)
    }

    pub fn list_bots(&self) -> Result<Vec<BotRecord>> {
        Ok(self.storage.list_bots()?)
    }

    pub fn delete_bot(&self, bot_id: &BotId) -> Result<bool> {
        validate_bot_id(bot_id)?;
        let _guard = self.lock_writes()?;
        let existing = self.storage.get_bot(bot_id)?;
        let takeovers = self.storage.list_project_takeovers(None, Some(bot_id))?;
        let hlc_now = crate::now_ms();
        for takeover in takeovers {
            if takeover.active {
                let hlc = self.next_hlc(hlc_now);
                if self
                    .storage
                    .deactivate_project_takeover(&takeover.takeover_id.0, &hlc)?
                    && let Some(sender) = &self.takeover_updates
                    && let Some(updated) =
                        self.storage.get_project_takeover(&takeover.takeover_id)?
                {
                    let _ = sender.send(updated);
                }
            }
        }
        let deleted = self.storage.delete_bot(bot_id)?;
        if deleted {
            if let Ok(mut baselines) = self.sleep_baselines.lock() {
                baselines.remove(bot_id);
            }
            if let Some(mut bot) = existing {
                bot.deleted = true;
                let _ = self.updates.send(bot);
            }
        }
        Ok(deleted)
    }

    pub fn get_mind(&self, bot_id: &BotId) -> Result<BotMindDocuments> {
        validate_bot_id(bot_id)?;
        self.storage
            .get_bot(bot_id)?
            .ok_or(OrchestratorError::Invalid("unknown bot"))?;
        self.mind.read_mind(bot_id)
    }

    pub fn put_mind(&self, params: BotMindUpdateParams, now_ms: i64) -> Result<BotMindDocuments> {
        validate_bot_id(&params.bot_id)?;
        validate_timestamp(now_ms)?;
        let _guard = self.lock_writes()?;
        let mut bot = self
            .storage
            .get_bot(&params.bot_id)?
            .ok_or(OrchestratorError::Invalid("unknown bot"))?;
        if bot.sleep_status == BotSleepStatus::Sleeping {
            let mut baselines = self.lock_baselines()?;
            baselines
                .entry(params.bot_id.clone())
                .or_insert_with(|| (bot.soul_sha256.clone(), bot.memory_sha256.clone()));
        }
        let docs = self.mind.write_mind(
            &params.bot_id,
            params.soul_md.as_deref(),
            params.memory_md.as_deref(),
        )?;
        bot.soul_sha256 = Some(docs.soul_sha256.clone());
        bot.memory_sha256 = Some(docs.memory_sha256.clone());
        if bot.sleep_status == BotSleepStatus::Awake {
            bot.last_active_at_ms = now_ms;
        }
        bot.last_hlc_key = self.next_hlc(now_ms);
        self.storage.upsert_bot(&bot)?;
        let saved = self
            .storage
            .get_bot(&params.bot_id)?
            .ok_or(OrchestratorError::Invalid("failed to load updated bot"))?;
        let _ = self.updates.send(saved);
        Ok(docs)
    }

    pub fn wake_bot(&self, bot_id: &BotId, now_ms: i64) -> Result<BotWakeOutcome> {
        validate_bot_id(bot_id)?;
        validate_timestamp(now_ms)?;
        let (saved, inject_soul, inject_memory) = {
            let _guard = self.lock_writes()?;
            let mut bot = self
                .storage
                .get_bot(bot_id)?
                .ok_or(OrchestratorError::Invalid("unknown bot"))?;
            let docs = self.mind.read_mind(bot_id)?;
            let baseline = self.lock_baselines()?.remove(bot_id);
            let (prev_soul, prev_memory) =
                baseline.unwrap_or_else(|| (bot.soul_sha256.clone(), bot.memory_sha256.clone()));
            let inject_soul = prev_soul.as_deref() != Some(docs.soul_sha256.as_str());
            let inject_memory = prev_memory.as_deref() != Some(docs.memory_sha256.as_str());

            bot.soul_sha256 = Some(docs.soul_sha256);
            bot.memory_sha256 = Some(docs.memory_sha256);
            bot.sleep_status = BotSleepStatus::Awake;
            bot.last_active_at_ms = now_ms;
            bot.last_hlc_key = self.next_hlc(now_ms);
            self.storage.upsert_bot(&bot)?;
            let saved = self
                .storage
                .get_bot(bot_id)?
                .ok_or(OrchestratorError::Invalid("failed to load awakened bot"))?;
            let _ = self.updates.send(saved.clone());
            (saved, inject_soul, inject_memory)
        };
        self.lifecycle.on_wake(bot_id, inject_soul, inject_memory);
        Ok(BotWakeOutcome {
            bot: saved,
            inject_soul,
            inject_memory,
        })
    }

    pub fn sleep_bot(&self, bot_id: &BotId, now_ms: i64) -> Result<BotRecord> {
        validate_bot_id(bot_id)?;
        validate_timestamp(now_ms)?;
        let (saved, transitioned) = {
            let _guard = self.lock_writes()?;
            let mut bot = self
                .storage
                .get_bot(bot_id)?
                .ok_or(OrchestratorError::Invalid("unknown bot"))?;
            let was_awake = bot.sleep_status == BotSleepStatus::Awake;
            self.lock_baselines()?
                .entry(bot_id.clone())
                .or_insert_with(|| (bot.soul_sha256.clone(), bot.memory_sha256.clone()));
            bot.sleep_status = BotSleepStatus::Sleeping;
            bot.last_hlc_key = self.next_hlc(now_ms);
            self.storage.upsert_bot(&bot)?;
            let saved = self
                .storage
                .get_bot(bot_id)?
                .ok_or(OrchestratorError::Invalid("failed to load sleeping bot"))?;
            let _ = self.updates.send(saved.clone());
            (saved, was_awake)
        };
        if transitioned {
            self.lifecycle.on_sleep(bot_id);
        }
        Ok(saved)
    }

    pub fn sweep_idle_bots(&self, now_ms: i64, idle_threshold_ms: i64) -> Result<Vec<BotId>> {
        validate_timestamp(now_ms)?;
        if idle_threshold_ms < 0 {
            return Err(OrchestratorError::Invalid(
                "idle_threshold_ms must be non-negative",
            ));
        }
        let slept = {
            let _guard = self.lock_writes()?;
            let bots = self.storage.list_bots()?;
            let mut slept = Vec::new();
            for mut bot in bots {
                if bot.sleep_status == BotSleepStatus::Awake
                    && now_ms.saturating_sub(bot.last_active_at_ms) >= idle_threshold_ms
                {
                    self.lock_baselines()?
                        .entry(bot.bot_id.clone())
                        .or_insert_with(|| (bot.soul_sha256.clone(), bot.memory_sha256.clone()));
                    bot.sleep_status = BotSleepStatus::Sleeping;
                    bot.last_hlc_key = self.next_hlc(now_ms);
                    self.storage.upsert_bot(&bot)?;
                    let saved = self
                        .storage
                        .get_bot(&bot.bot_id)?
                        .ok_or(OrchestratorError::Invalid("failed to load swept bot"))?;
                    let _ = self.updates.send(saved);
                    slept.push(bot.bot_id);
                }
            }
            slept
        };
        for bot_id in &slept {
            self.lifecycle.on_sleep(bot_id);
        }
        Ok(slept)
    }

    pub fn sweep_idle_bots_default(&self, now_ms: i64) -> Result<Vec<BotId>> {
        self.sweep_idle_bots(now_ms, DEFAULT_BOT_IDLE_THRESHOLD_MS)
    }

    pub fn assert_node_visible(bot: &BotRecord, target_node_id: &NodeId) -> Result<()> {
        assert_node_visible(bot, target_node_id)
    }

    pub fn filter_catalog_for_bot(
        bot: &BotRecord,
        catalog: Vec<WorkerCatalogEntry>,
    ) -> Vec<WorkerCatalogEntry> {
        filter_catalog_for_bot(bot, catalog)
    }

    pub fn build_caller_scope(bot: &BotRecord, home_thread_id: Option<ThreadId>) -> CallerScope {
        build_caller_scope(bot, home_thread_id)
    }

    fn lock_writes(&self) -> Result<std::sync::MutexGuard<'_, ()>> {
        self.write_lock
            .lock()
            .map_err(|_| OrchestratorError::Backend("bot host write lock poisoned".into()))
    }

    fn lock_baselines(&self) -> Result<std::sync::MutexGuard<'_, HashMap<BotId, DigestPair>>> {
        self.sleep_baselines
            .lock()
            .map_err(|_| OrchestratorError::Backend("bot sleep baseline lock poisoned".into()))
    }

    fn next_hlc(&self, now_ms: i64) -> String {
        let seq = self.hlc_seq.fetch_add(1, Ordering::Relaxed);
        let physical = u64::try_from(now_ms.max(0)).unwrap_or(0);
        format!("{physical:016x}:{seq:08x}")
    }
}

/// Rejects dispatch if `target_node_id` is outside the bot's `visible_nodes` fence.
pub fn assert_node_visible(bot: &BotRecord, target_node_id: &NodeId) -> Result<()> {
    if bot.visible_nodes.iter().any(|n| n == target_node_id) {
        Ok(())
    } else {
        Err(OrchestratorError::Invalid(
            "target node is outside bot visible_nodes",
        ))
    }
}

/// Retains only catalog entries located on nodes inside `bot.visible_nodes`.
pub fn filter_catalog_for_bot(
    bot: &BotRecord,
    catalog: Vec<WorkerCatalogEntry>,
) -> Vec<WorkerCatalogEntry> {
    catalog
        .into_iter()
        .filter(|entry| bot.visible_nodes.iter().any(|n| n == &entry.node_id))
        .collect()
}

/// Constructs a root (`depth = 0`) caller scope bounded strictly to `bot.visible_nodes`.
pub fn build_caller_scope(bot: &BotRecord, home_thread_id: Option<ThreadId>) -> CallerScope {
    CallerScope {
        depth: 0,
        parent_thread_id: home_thread_id.or_else(|| bot.home_thread_id.clone()),
        visible_nodes: Some(bot.visible_nodes.clone()),
    }
}

pub(crate) fn validate_bot_id(bot_id: &BotId) -> Result<()> {
    let raw = bot_id.0.as_str();
    if raw.is_empty()
        || raw.trim() != raw
        || raw == "."
        || raw == ".."
        || raw.contains("..")
        || raw.contains('/')
        || raw.contains('\\')
        || raw.contains('\0')
        || raw.contains(':')
        || raw.chars().any(char::is_control)
    {
        return Err(OrchestratorError::Invalid(
            "invalid bot_id: must be non-empty and free of path traversal characters",
        ));
    }
    Ok(())
}

pub(crate) fn validate_timestamp(now_ms: i64) -> Result<()> {
    if now_ms.unsigned_abs() > MAX_SAFE_INTEGER {
        return Err(OrchestratorError::Invalid(
            "timestamp exceeds JavaScript safe integer range",
        ));
    }
    Ok(())
}

fn normalize_visible_nodes(nodes: Vec<NodeId>) -> Result<Vec<NodeId>> {
    let mut set = BTreeSet::new();
    for node in nodes {
        if node.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "visible_nodes contains empty node_id",
            ));
        }
        set.insert(node.0);
    }
    Ok(set.into_iter().map(NodeId).collect())
}

fn build_mind_documents(bot_id: &BotId, soul_md: String, memory_md: String) -> BotMindDocuments {
    let soul_sha256 = sha256_hex(soul_md.as_bytes());
    let memory_sha256 = sha256_hex(memory_md.as_bytes());
    BotMindDocuments {
        bot_id: bot_id.clone(),
        soul_md,
        memory_md,
        soul_sha256,
        memory_sha256,
    }
}

/// Computes lowercase hex-encoded SHA-256 (FIPS 180-4) without extra crate dependencies.
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{word:08x}");
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_nist_vectors() {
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
}
