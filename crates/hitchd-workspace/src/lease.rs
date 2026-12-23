use std::path::Path;

use hitchd_protocol::{MountId, NodeId, RunId};
use hitchd_storage::Storage;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params};

use crate::{Result, WorkspaceError};

#[derive(Debug, PartialEq, Eq)]
pub struct MountLease {
    pub mount_id: MountId,
    pub holder_run_id: RunId,
    pub holder_node_id: NodeId,
    pub lease_epoch: u64,
    pub expires_at_ms: i64,
}

fn lease_row(row: &Row<'_>) -> rusqlite::Result<MountLease> {
    Ok(MountLease {
        mount_id: MountId(row.get(0)?),
        holder_run_id: RunId(row.get(1)?),
        holder_node_id: NodeId(row.get(2)?),
        lease_epoch: row.get(3)?,
        expires_at_ms: row.get(4)?,
    })
}

fn expiry(ttl_ms: i64, now_ms: i64) -> Result<i64> {
    now_ms
        .checked_add(ttl_ms)
        .filter(|end| *end > now_ms)
        .ok_or(WorkspaceError::InvalidExpiry)
}

/// Keep the single-instance lock alive while accessing the migrated database.
pub struct LeaseStore<'a> {
    db: Connection,
    _storage: &'a Storage,
}

impl<'a> LeaseStore<'a> {
    /// Pass the same data directory used for Storage::open.
    pub fn open(data_dir: &Path, storage: &'a Storage) -> Result<Self> {
        let db = Connection::open_with_flags(
            data_dir.join("state.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        Ok(Self {
            db,
            _storage: storage,
        })
    }

    /// Acquisition never doubles as renewal, even for a repeated run ID.
    pub fn acquire_exclusive_lease(
        &mut self,
        mount: &MountId,
        run: &RunId,
        node: &NodeId,
        ttl_ms: i64,
        now_ms: i64,
    ) -> Result<MountLease> {
        let end = expiry(ttl_ms, now_ms)?;
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous = tx
            .query_row(
                "SELECT mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms
             FROM mount_exclusive_leases WHERE mount_id = ?1",
                [&mount.0],
                lease_row,
            )
            .optional()?;
        let mut epoch = 1;
        if let Some(lease) = previous {
            if lease.expires_at_ms > now_ms {
                return Err(WorkspaceError::MountLocked {
                    holder_run_id: lease.holder_run_id,
                    holder_node_id: lease.holder_node_id,
                    lease_epoch: lease.lease_epoch,
                    expires_at_ms: lease.expires_at_ms,
                });
            }
            // SQLite INTEGER fits in i64. Binding a larger epoch fails before writing.
            epoch = lease.lease_epoch + 1;
        }
        tx.execute(
            "INSERT INTO mount_exclusive_leases
             (mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(mount_id) DO UPDATE SET holder_run_id=excluded.holder_run_id,
             holder_node_id=excluded.holder_node_id, lease_epoch=excluded.lease_epoch,
             expires_at_ms=excluded.expires_at_ms",
            params![mount.0, run.0, node.0, epoch, end],
        )?;
        tx.commit()?;
        Ok(MountLease {
            mount_id: mount.clone(),
            holder_run_id: run.clone(),
            holder_node_id: node.clone(),
            lease_epoch: epoch,
            expires_at_ms: end,
        })
    }

    pub fn renew_lease(
        &self,
        mount: &MountId,
        run: &RunId,
        epoch: u64,
        ttl_ms: i64,
        now_ms: i64,
    ) -> Result<MountLease> {
        let end = expiry(ttl_ms, now_ms)?;
        self.db
            .query_row(
                "UPDATE mount_exclusive_leases SET expires_at_ms=?4
             WHERE mount_id=?1 AND holder_run_id=?2 AND lease_epoch=?3 AND expires_at_ms>?5
             RETURNING mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms",
                params![mount.0, run.0, epoch, end, now_ms],
                lease_row,
            )
            .optional()?
            .ok_or(WorkspaceError::StaleLease)
    }

    /// An expired tombstone preserves the high-water mark across restarts.
    pub fn release_lease(&self, mount: &MountId, run: &RunId, epoch: u64) -> Result<()> {
        let changed = self.db.execute(
            "UPDATE mount_exclusive_leases SET expires_at_ms=?4
             WHERE mount_id=?1 AND holder_run_id=?2 AND lease_epoch=?3 AND expires_at_ms>?4",
            params![mount.0, run.0, epoch, i64::MIN],
        )?;
        if changed == 0 {
            return Err(WorkspaceError::StaleLease);
        }
        Ok(())
    }

    pub fn verify_fencing_epoch(
        &self,
        mount: &MountId,
        run: &RunId,
        epoch: u64,
        now_ms: i64,
    ) -> Result<()> {
        self.db
            .query_row(
                "SELECT 1 FROM mount_exclusive_leases WHERE mount_id=?1 AND holder_run_id=?2
             AND lease_epoch=?3 AND expires_at_ms>?4",
                params![mount.0, run.0, epoch, now_ms],
                |_| Ok(()),
            )
            .optional()?
            .ok_or(WorkspaceError::StaleLease)
    }
}
