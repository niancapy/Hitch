use std::path::Path;
use std::time::Duration;

use hitchd_protocol::{MountId, NodeId, RunId};
use hitchd_storage::Storage;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params};

use crate::{Result, WorkspaceError};

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountLease {
    pub mount_id: MountId,
    pub holder_run_id: RunId,
    pub holder_node_id: NodeId,
    pub lease_epoch: u64,
    pub expires_at_ms: i64,
}

impl MountLease {
    pub fn is_active(&self, now_ms: i64) -> bool {
        self.expires_at_ms > now_ms
    }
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
        .filter(|end| *end > now_ms && *end <= hitchd_protocol::MAX_SAFE_INTEGER as i64)
        .ok_or(WorkspaceError::InvalidExpiry)
}

fn epoch_sql(epoch: u64) -> Result<i64> {
    i64::try_from(epoch).map_err(|_| WorkspaceError::StaleLease)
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
        db.busy_timeout(BUSY_TIMEOUT)?;
        Ok(Self {
            db,
            _storage: storage,
        })
    }

    /// Return the latest lease row for `mount` (including expired or released
    /// tombstones that preserve the monotonic `lease_epoch` high-water mark),
    /// or `None` if the mount has never been leased.
    pub fn get_lease(&self, mount: &MountId) -> Result<Option<MountLease>> {
        Ok(self
            .db
            .query_row(
                "SELECT mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms
                 FROM mount_exclusive_leases WHERE mount_id = ?1",
                [&mount.0],
                lease_row,
            )
            .optional()?)
    }

    /// List all leases strictly unexpired at `now_ms`, ordered by `mount_id`.
    pub fn list_active_leases(&self, now_ms: i64) -> Result<Vec<MountLease>> {
        let mut stmt = self.db.prepare(
            "SELECT mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms
             FROM mount_exclusive_leases
             WHERE expires_at_ms > ?1
             ORDER BY mount_id ASC",
        )?;
        let rows = stmt.query_map([now_ms], lease_row)?;
        let mut leases = Vec::new();
        for row in rows {
            leases.push(row?);
        }
        Ok(leases)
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
        let mut epoch: u64 = 1;
        if let Some(lease) = previous {
            if lease.expires_at_ms > now_ms {
                return Err(WorkspaceError::MountLocked {
                    holder_run_id: lease.holder_run_id,
                    holder_node_id: lease.holder_node_id,
                    lease_epoch: lease.lease_epoch,
                    expires_at_ms: lease.expires_at_ms,
                });
            }
            // SQLite INTEGER fits in i64. Reject overflow before writing.
            epoch = lease
                .lease_epoch
                .checked_add(1)
                .filter(|next| i64::try_from(*next).is_ok())
                .ok_or(WorkspaceError::InvalidExpiry)?;
        }
        tx.execute(
            "INSERT INTO mount_exclusive_leases
             (mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(mount_id) DO UPDATE SET holder_run_id=excluded.holder_run_id,
             holder_node_id=excluded.holder_node_id, lease_epoch=excluded.lease_epoch,
             expires_at_ms=excluded.expires_at_ms",
            params![mount.0, run.0, node.0, epoch as i64, end],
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
        self.renew_lease_checked(mount, run, None, epoch, ttl_ms, now_ms)
    }

    pub fn renew_lease_checked(
        &self,
        mount: &MountId,
        run: &RunId,
        expected_holder_node: Option<&NodeId>,
        epoch: u64,
        ttl_ms: i64,
        now_ms: i64,
    ) -> Result<MountLease> {
        let end = expiry(ttl_ms, now_ms)?;
        let epoch_i64 = epoch_sql(epoch)?;
        let result = match expected_holder_node {
            Some(holder) => self
                .db
                .query_row(
                    "UPDATE mount_exclusive_leases SET expires_at_ms=?4
                 WHERE mount_id=?1 AND holder_run_id=?2 AND holder_node_id=?6 AND lease_epoch=?3 AND expires_at_ms>?5
                 RETURNING mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms",
                    params![mount.0, run.0, epoch_i64, end, now_ms, holder.0],
                    lease_row,
                )
                .optional()?,
            None => self
                .db
                .query_row(
                    "UPDATE mount_exclusive_leases SET expires_at_ms=?4
                 WHERE mount_id=?1 AND holder_run_id=?2 AND lease_epoch=?3 AND expires_at_ms>?5
                 RETURNING mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms",
                    params![mount.0, run.0, epoch_i64, end, now_ms],
                    lease_row,
                )
                .optional()?,
        };
        result.ok_or(WorkspaceError::StaleLease)
    }

    /// An expired tombstone preserves the high-water mark across restarts.
    pub fn release_lease(&self, mount: &MountId, run: &RunId, epoch: u64) -> Result<()> {
        self.release_lease_checked(mount, run, None, epoch)
    }

    pub fn release_lease_checked(
        &self,
        mount: &MountId,
        run: &RunId,
        expected_holder_node: Option<&NodeId>,
        epoch: u64,
    ) -> Result<()> {
        let epoch_i64 = epoch_sql(epoch)?;
        let changed = match expected_holder_node {
            Some(holder) => self.db.execute(
                "UPDATE mount_exclusive_leases SET expires_at_ms=?4
                 WHERE mount_id=?1 AND holder_run_id=?2 AND holder_node_id=?5 AND lease_epoch=?3 AND expires_at_ms>?4",
                params![mount.0, run.0, epoch_i64, i64::MIN, holder.0],
            )?,
            None => self.db.execute(
                "UPDATE mount_exclusive_leases SET expires_at_ms=?4
                 WHERE mount_id=?1 AND holder_run_id=?2 AND lease_epoch=?3 AND expires_at_ms>?4",
                params![mount.0, run.0, epoch_i64, i64::MIN],
            )?,
        };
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
        let epoch_i64 = epoch_sql(epoch)?;
        self.db
            .query_row(
                "SELECT 1 FROM mount_exclusive_leases WHERE mount_id=?1 AND holder_run_id=?2
             AND lease_epoch=?3 AND expires_at_ms>?4",
                params![mount.0, run.0, epoch_i64, now_ms],
                |_| Ok(()),
            )
            .optional()?
            .ok_or(WorkspaceError::StaleLease)
    }
}
