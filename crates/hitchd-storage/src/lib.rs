//! Node-local SQLite storage. Share one `Arc<Storage>` per data directory.
//! Calls are synchronous. Use a blocking thread when calling from async tasks.
//! Only committed, redacted events are returned for broadcast and replay.

mod bots;
mod groups;
mod lody;
#[path = "../migrations/mod.rs"]
mod migrations;
mod profiles;
mod projects;
pub mod proposals;
mod pty;
mod quota;
mod redaction;
mod threads;
pub mod tickets;
mod workers;

pub use groups::{GroupDelivery, GroupDeliveryPage};
pub use hitchd_protocol::ThreadId;
pub use lody::CapabilityCacheUpsertOutcome;
pub use pty::{PtySessionRecord, PtySessionStatus, PtySessionType};
pub use quota::{ApiCostSlot, micros_to_usd, usd_to_micros};
pub use redaction::{SecretRedactor, StreamingRedactor};

use fs4::fs_std::FileExt;
use hitchd_protocol::AdapterKind;
use rusqlite::{Connection, TransactionBehavior};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("instance lock {lock_path:?} is held (PID {holder_pid:?})")]
    InstanceAlreadyLocked {
        lock_path: PathBuf,
        holder_pid: Option<u32>,
    },
    #[error("unsupported SQLite schema version {0}")]
    UnsupportedVersion(i64),
    #[error("SQLite migration left a foreign key violation")]
    ForeignKeyViolation,
    #[error("could not enable SQLite WAL")]
    WalUnavailable,
    #[error("thread does not exist")]
    ThreadNotFound,
    #[error("system or referenced thread cannot be deleted")]
    ProtectedThread,
    #[error("pending approval requires confirmation")]
    PendingApproval,
    #[error("queued message does not exist or is no longer queued")]
    QueuedMessageNotFound,
    #[error("invalid queued message identifier")]
    InvalidQueuedMessageId,
    #[error("thread queue position exceeded u32 range")]
    QueuePositionOverflow,
    #[error("project does not exist or was deleted")]
    ProjectNotFound,
    #[error("bot does not exist or was deleted")]
    BotNotFound,
    #[error("message identifier outside this group")]
    InvalidGroupMessageId,
    #[error("proposal_{0}")]
    ProposalUnavailable(String),
    #[error("PTY session does not exist")]
    PtySessionNotFound,
    #[error("invalid PTY session metadata")]
    InvalidPtySession,
    #[error("terminal line height must be finite")]
    InvalidLineHeight,
    #[error("a new thread must start at sequence zero")]
    InvalidInitialSequence,
    #[error("event identifier contains a secret")]
    SensitiveIdentifier,
    #[error("API cost must be finite and nonnegative")]
    InvalidCost,
    #[error("API token count exceeds JavaScript safe integer range")]
    InvalidTokenCount,
    #[error("worker question conflicts with an existing or answered question")]
    WorkerQuestionConflict,
    #[error("mount lease epoch is negative")]
    InvalidLeaseEpoch,
    #[error("version or request conflict")]
    Conflict,
    #[error("invalid planning parameters")]
    InvalidPlan,
    #[error("planning record not found")]
    PlanNotFound,
    #[error("storage mutex poisoned")]
    Poisoned,
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Sql(#[from] rusqlite::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

pub type Result<T> = std::result::Result<T, StorageError>;

struct InstanceLock(File);

impl Drop for InstanceLock {
    fn drop(&mut self) {
        // A concurrent fork can keep the open file description alive past close.
        let _ = FileExt::unlock(&self.0);
    }
}

pub struct Storage {
    connection: Mutex<Connection>,
    redactor: SecretRedactor,
    // Fields drop in order. Keep the OS lock until SQLite has closed.
    _lock: InstanceLock,
}

impl Storage {
    /// Hold state.sqlite.lock for the connection lifetime and migrate atomically.
    pub fn open(data_dir: impl AsRef<Path>, redactor: SecretRedactor) -> Result<Self> {
        let dir = data_dir.as_ref();
        fs::create_dir_all(dir)?;
        let lock_path = dir.join("state.sqlite.lock");
        let lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)?;
        if !FileExt::try_lock_exclusive(&lock)? {
            // Windows may deny reads of an exclusively locked byte range.
            let mut pid = String::new();
            let holder_pid = lock
                .take(16)
                .read_to_string(&mut pid)
                .ok()
                .and_then(|_| pid.trim().parse().ok());
            return Err(StorageError::InstanceAlreadyLocked {
                lock_path,
                holder_pid,
            });
        }
        let mut lock = InstanceLock(lock);
        lock.0.set_len(0)?;
        writeln!(lock.0, "{}", std::process::id())?;
        lock.0.sync_all()?;

        let mut db = Connection::open(dir.join("state.sqlite"))?;
        db.execute_batch("PRAGMA busy_timeout = 5000;")?;
        let mode: String = db.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
        if mode != "wal" {
            return Err(StorageError::WalUnavailable);
        }
        db.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        let latest = migrations::MIGRATIONS.len() as i64;
        if !(0..=latest).contains(&version) {
            return Err(StorageError::UnsupportedVersion(version));
        }
        if version < latest {
            // SQLite ignores foreign_keys changes inside a transaction. v12 rebuilds threads.
            if version < 12 {
                db.execute_batch("PRAGMA foreign_keys = OFF;")?;
            }
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for (idx, sql) in migrations::MIGRATIONS
                .iter()
                .enumerate()
                .skip(version as usize)
            {
                if idx == 18 {
                    tickets::redact_legacy_tasks(&tx, &redactor)?;
                }
                if idx == 8 {
                    apply_v9_migration_idempotent(&tx, sql)?;
                } else {
                    tx.execute_batch(sql)?;
                }
            }
            if tx.prepare("PRAGMA foreign_key_check")?.exists([])? {
                return Err(StorageError::ForeignKeyViolation);
            }
            tx.pragma_update(None, "user_version", latest)?;
            tx.commit()?;
            db.execute_batch("PRAGMA foreign_keys = ON;")?;
        }
        tickets::install_wakeups(&db)?;
        Ok(Self {
            connection: Mutex::new(db),
            redactor,
            _lock: lock,
        })
    }

    fn db(&self) -> Result<MutexGuard<'_, Connection>> {
        self.connection.lock().map_err(|_| StorageError::Poisoned)
    }

    fn redacted_json<T: serde::Serialize + serde::de::DeserializeOwned>(
        &self,
        value: &T,
    ) -> Result<String> {
        let redacted = self.redactor.redact_json(&serde_json::to_value(value)?);
        // A mask can change a typed field or expand a bounded string. Check before commit.
        let checked: T = serde_json::from_value(redacted)?;
        Ok(serde_json::to_string(&checked)?)
    }
}

// Built-ins use schema slot names. Custom ACP also needs its protocol slot_id.
fn adapter_slot(adapter: &AdapterKind) -> Result<String> {
    match adapter {
        AdapterKind::CustomAcp { .. } => Ok(serde_json::to_string(adapter)?),
        _ => Ok(serde_json::to_value(adapter)?["slot"]
            .as_str()
            .unwrap()
            .to_owned()),
    }
}

fn parse_adapter_slot(slot: String) -> Result<AdapterKind> {
    if slot.starts_with('{') {
        Ok(serde_json::from_str(&slot)?)
    } else {
        Ok(serde_json::from_value(serde_json::json!({ "slot": slot }))?)
    }
}

fn has_column(tx: &rusqlite::Transaction<'_>, table: &str, column: &str) -> Result<bool> {
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
        rusqlite::params![table, column],
        |row| row.get(0),
    )?;
    Ok(exists)
}

fn apply_v9_migration_idempotent(tx: &rusqlite::Transaction<'_>, sql: &str) -> Result<()> {
    let has_primary = has_column(tx, "bots", "primary_project_id")?;
    let has_kind = has_column(tx, "bots", "bot_kind")?;
    if !has_primary && !has_kind {
        tx.execute_batch(sql)?;
        return Ok(());
    }
    if !has_primary {
        tx.execute_batch("ALTER TABLE bots ADD COLUMN primary_project_id TEXT;")?;
    }
    if !has_kind {
        tx.execute_batch(
            "ALTER TABLE bots ADD COLUMN bot_kind TEXT NOT NULL DEFAULT 'project_owner';",
        )?;
    }
    let table_ddl = sql
        .find("CREATE TABLE")
        .map(|offset| &sql[offset..])
        .unwrap_or("");
    if !table_ddl.is_empty() {
        tx.execute_batch(table_ddl)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
