//! Node-local SQLite storage. Share one `Arc<Storage>` per data directory.
//! Calls are synchronous. Use a blocking thread when calling from async tasks.
//! Only committed, redacted events are returned for broadcast and replay.

mod pty;
mod redaction;
mod threads;

pub use hitchd_protocol::ThreadId;
pub use pty::{PtySessionRecord, PtySessionStatus, PtySessionType};
pub use redaction::{SecretRedactor, StreamingRedactor};

use fs4::fs_std::FileExt;
use hitchd_protocol::AdapterKind;
use rusqlite::{Connection, TransactionBehavior, params};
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
    #[error("could not enable SQLite WAL")]
    WalUnavailable,
    #[error("thread does not exist")]
    ThreadNotFound,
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

pub struct Storage {
    connection: Mutex<Connection>,
    redactor: SecretRedactor,
    // Fields drop in order. Keep the OS lock until SQLite has closed.
    _lock: File,
}

impl Storage {
    /// Hold state.sqlite.lock for the connection lifetime and migrate atomically.
    pub fn open(data_dir: impl AsRef<Path>, redactor: SecretRedactor) -> Result<Self> {
        let dir = data_dir.as_ref();
        fs::create_dir_all(dir)?;
        let lock_path = dir.join("state.sqlite.lock");
        let mut lock = File::options()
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
        lock.set_len(0)?;
        writeln!(lock, "{}", std::process::id())?;
        lock.sync_all()?;

        let mut db = Connection::open(dir.join("state.sqlite"))?;
        db.execute_batch("PRAGMA busy_timeout = 5000;")?;
        let mode: String = db.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
        if mode != "wal" {
            return Err(StorageError::WalUnavailable);
        }
        db.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        match version {
            0 | 1 => {
                if version == 0 {
                    tx.execute_batch(include_str!("../migrations/0001_initial.sql"))?;
                }
                tx.execute_batch(include_str!(
                    "../migrations/0002_ext_pty_and_surface_mode.sql"
                ))?;
                tx.execute_batch("PRAGMA user_version = 2;")?;
            }
            2 => {}
            version => return Err(StorageError::UnsupportedVersion(version)),
        }
        tx.commit()?;
        Ok(Self {
            connection: Mutex::new(db),
            redactor,
            _lock: lock,
        })
    }

    fn db(&self) -> Result<MutexGuard<'_, Connection>> {
        self.connection.lock().map_err(|_| StorageError::Poisoned)
    }

    /// Add one usage increment to a UTC day (YYYY-MM-DD), slot and provider.
    pub fn record_api_cost(
        &self,
        utc_date: &str,
        adapter: &AdapterKind,
        provider_name: &str,
        input_tokens: u64,
        output_tokens: u64,
        est_cost_usd: f64,
    ) -> Result<()> {
        if !est_cost_usd.is_finite() || est_cost_usd < 0.0 {
            return Err(StorageError::InvalidCost);
        }
        self.db()?.execute(
            "INSERT INTO daily_api_cost_ledger
             (utc_date, adapter_slot, provider_name, input_tokens, output_tokens, est_cost_usd)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (utc_date, adapter_slot, provider_name) DO UPDATE SET
                input_tokens = input_tokens + excluded.input_tokens,
                output_tokens = output_tokens + excluded.output_tokens,
                est_cost_usd = est_cost_usd + excluded.est_cost_usd",
            params![
                utc_date,
                adapter_slot(adapter)?,
                provider_name,
                input_tokens,
                output_tokens,
                est_cost_usd
            ],
        )?;
        Ok(())
    }

    /// Total across providers and slots for the daily spending cap.
    pub fn get_daily_api_cost_usd(&self, utc_date: &str) -> Result<f64> {
        Ok(self.db()?.query_row(
            "SELECT total(est_cost_usd) FROM daily_api_cost_ledger WHERE utc_date = ?1",
            [utc_date],
            |row| row.get(0),
        )?)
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

#[cfg(test)]
mod tests;
