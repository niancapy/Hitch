//! The log retains losing writes and tombstones so a third peer can replay them.
//! HLC ticks can jump, so each operation names its preceding actor tick.
//! Only contiguous operations enter SQLite. Unacknowledged pages can be
//! fetched again after a restart, including from a third peer.
//! Only paired rows receive watermarks. Receiving an op never establishes trust.
use std::{
    collections::BTreeMap,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use hitchd_protocol::NodeId;
use hitchd_storage::{SecretRedactor, Storage};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::hlc::{ClockError, HlcClock, HlcTimestamp};

pub type VersionVector = BTreeMap<NodeId, (u64, u32)>;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MeshOpRecord {
    pub op_id: String,
    pub hlc: HlcTimestamp,
    /// (0, 0) marks the first operation by this actor.
    pub previous_hlc: (u64, u32),
    pub entity_kind: String,
    pub entity_id: String,
    pub op_action: String,
    pub payload_json: Value,
    pub created_at_ms: u64,
}

#[derive(Default, Debug, PartialEq, Eq)]
pub struct ApplyOpsReport {
    pub applied: usize,
    pub stale: usize,
    pub duplicates: usize,
}

#[derive(Debug, thiserror::Error)]
pub enum OplogError {
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Clock(#[from] ClockError),
    #[error(transparent)]
    Time(#[from] std::time::SystemTimeError),
    #[error("invalid mesh operation")]
    InvalidOp,
}
type Result<T> = std::result::Result<T, OplogError>;

pub struct MeshOplogStore<'a> {
    db: Connection,
    _storage: &'a Storage,
    clock: HlcClock,
    redactor: SecretRedactor,
    pending: Vec<MeshOpRecord>,
}

impl<'a> MeshOplogStore<'a> {
    /// Use the same home and a clone of the live redactor passed to Storage::open.
    pub fn open(
        data_dir: &Path,
        storage: &'a Storage,
        actor: NodeId,
        redactor: SecretRedactor,
    ) -> Result<Self> {
        let db = Connection::open_with_flags(
            data_dir.join("state.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        db.execute_batch("PRAGMA foreign_keys = ON")?;
        Ok(Self {
            db,
            _storage: storage,
            clock: HlcClock::new(actor, 300_000),
            redactor,
            pending: Vec::new(),
        })
    }

    pub fn record_local_op(
        &mut self,
        entity_kind: &str,
        entity_id: &str,
        op_action: &str,
        payload_json: Value,
    ) -> Result<MeshOpRecord> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut clock = restored_clock(&tx, &self.clock)?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
        let mut op = MeshOpRecord {
            op_id: Uuid::now_v7().to_string(),
            previous_hlc: actor_head(&tx, clock.actor())?,
            hlc: clock.tick(now)?,
            entity_kind: entity_kind.into(),
            entity_id: entity_id.into(),
            op_action: op_action.into(),
            payload_json,
            created_at_ms: now,
        };
        append(&tx, &mut op, &self.redactor, None)?;
        tx.commit()?;
        self.clock = clock;
        Ok(op)
    }

    pub fn apply_remote_ops(&mut self, ops: &[MeshOpRecord]) -> Result<ApplyOpsReport> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut clock = restored_clock(&tx, &self.clock)?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
        let mut report = ApplyOpsReport::default();
        // On rollback refetch unacknowledged pages instead of retrying a bad page forever.
        let buffered = std::mem::take(&mut self.pending);
        let mut pending = Vec::new();
        let mut ordered: Vec<_> = buffered.iter().chain(ops).collect();
        ordered.sort_by_key(|op| &op.hlc);
        for op in ordered {
            if tx
                .prepare_cached("SELECT 1 FROM mesh_oplog WHERE op_id=?1")?
                .exists([&op.op_id])?
            {
                report.duplicates += 1;
                continue;
            }
            let head = actor_head(&tx, &op.hlc.actor_node_id)?;
            if op.previous_hlc >= (op.hlc.physical_ms, op.hlc.logical) || op.previous_hlc < head {
                return Err(OplogError::InvalidOp);
            }
            if op.previous_hlc != head {
                // Overflow stays unacknowledged and will be fetched via the vector.
                if pending.len() < 4096 && pending.last() != Some(op) {
                    pending.push(op.clone());
                }
                continue;
            }
            clock.receive(&op.hlc, now)?;
            if append(&tx, &mut op.clone(), &self.redactor, Some(clock.actor()))? {
                report.applied += 1;
            } else {
                report.stale += 1;
            }
            tx.execute(
                "UPDATE mesh_peers SET last_physical_ms=?1, last_logical=?2
                 WHERE peer_node_id=?3 AND (last_physical_ms,last_logical) < (?1,?2)",
                params![op.hlc.physical_ms, op.hlc.logical, op.hlc.actor_node_id.0],
            )?;
        }
        tx.commit()?;
        self.pending = pending;
        self.clock = clock;
        Ok(report)
    }

    pub fn version_vector(&self) -> Result<VersionVector> {
        let mut stmt = self.db.prepare(
            "SELECT actor_node_id,hlc_physical_ms,hlc_logical FROM (
               SELECT actor_node_id,hlc_physical_ms,hlc_logical,
                      row_number() OVER (PARTITION BY actor_node_id ORDER BY hlc_physical_ms DESC,hlc_logical DESC) AS pos
               FROM mesh_oplog
             ) WHERE pos=1")?;
        let rows = stmt.query_map([], |r| Ok((NodeId(r.get(0)?), (r.get(1)?, r.get(2)?))))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn export_ops_since(
        &self,
        version_vector: &VersionVector,
        limit: usize,
    ) -> Result<Vec<MeshOpRecord>> {
        let mut stmt = self.db.prepare(
            "WITH ordered AS (
                SELECT *,lag(hlc_physical_ms,1,0) OVER actor AS prev_ms,
                         lag(hlc_logical,1,0) OVER actor AS prev_logical
                FROM mesh_oplog WINDOW actor AS (PARTITION BY actor_node_id ORDER BY hlc_physical_ms,hlc_logical)
             )
             SELECT op_id,hlc_physical_ms,hlc_logical,actor_node_id,entity_kind,entity_id,op_action,payload_json,created_at_ms,prev_ms,prev_logical
             FROM ordered LEFT JOIN json_each(?1) v ON v.key=actor_node_id
             WHERE v.key IS NULL OR (hlc_physical_ms,hlc_logical) > (v.value ->> 0,v.value ->> 1)
             ORDER BY hlc_physical_ms,hlc_logical,actor_node_id LIMIT ?2")?;
        let mut rows = stmt.query(params![serde_json::to_string(version_vector)?, limit])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            result.push(MeshOpRecord {
                op_id: row.get(0)?,
                hlc: timestamp(row)?,
                previous_hlc: (row.get(9)?, row.get(10)?),
                entity_kind: row.get(4)?,
                entity_id: row.get(5)?,
                op_action: row.get(6)?,
                payload_json: serde_json::from_str(&row.get::<_, String>(7)?)?,
                created_at_ms: row.get(8)?,
            });
        }
        Ok(result)
    }
}

fn actor_head(db: &Connection, actor: &NodeId) -> Result<(u64, u32)> {
    Ok(db
        .prepare_cached(
            "SELECT hlc_physical_ms,hlc_logical FROM mesh_oplog WHERE actor_node_id=?1
         ORDER BY hlc_physical_ms DESC,hlc_logical DESC LIMIT 1",
        )?
        .query_row([&actor.0], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?
        .unwrap_or_default())
}

fn timestamp(row: &Row<'_>) -> rusqlite::Result<HlcTimestamp> {
    Ok(HlcTimestamp {
        physical_ms: row.get("hlc_physical_ms")?,
        logical: row.get("hlc_logical")?,
        actor_node_id: NodeId(row.get("actor_node_id")?),
    })
}

// Read inside the writer transaction so concurrent handles and restarts cannot reuse a tick.
fn restored_clock(db: &Connection, clock: &HlcClock) -> Result<HlcClock> {
    let mut clock = clock.clone();
    if let Some((ms, logical)) = db.query_row(
        "SELECT hlc_physical_ms,hlc_logical FROM mesh_oplog ORDER BY hlc_physical_ms DESC,hlc_logical DESC LIMIT 1",
        [], |r| Ok((r.get(0)?, r.get(1)?))).optional()? {
        clock.restore(ms, logical);
    }
    Ok(clock)
}

fn mask_credentials(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(mask_credentials),
        Value::Object(fields) => {
            for (key, value) in fields {
                let field = key.to_ascii_lowercase().replace(['-', '_'], "");
                if [
                    "apikey",
                    "password",
                    "token",
                    "secret",
                    "privatekey",
                    "authorization",
                ]
                .iter()
                .any(|suffix| field.ends_with(suffix))
                {
                    *value = Value::String("[REDACTED]".into());
                } else {
                    mask_credentials(value);
                }
            }
        }
        _ => {}
    }
}

fn append(
    db: &Connection,
    op: &mut MeshOpRecord,
    redactor: &SecretRedactor,
    receiving_node: Option<&NodeId>,
) -> Result<bool> {
    let actor = &op.hlc.actor_node_id.0;
    if !matches!(op.op_action.as_str(), "upsert" | "delete")
        || !matches!(Uuid::parse_str(&op.op_id), Ok(id) if id.get_version_num() == 7 && id.to_string() == op.op_id)
        || [actor.as_str(), op.entity_id.as_str()]
            .into_iter()
            .any(|id| id.is_empty() || redactor.redact_str(id) != id)
    {
        return Err(OplogError::InvalidOp);
    }
    if db
        .prepare_cached(
            "SELECT 1 FROM mesh_oplog WHERE (hlc_physical_ms,hlc_logical,actor_node_id)=(?1,?2,?3)",
        )?
        .exists(params![op.hlc.physical_ms, op.hlc.logical, actor])?
    {
        return Err(OplogError::InvalidOp);
    }
    mask_credentials(&mut op.payload_json);
    op.payload_json = redactor.redact_json(&op.payload_json);
    let payload = serde_json::to_string(&op.payload_json)?;
    db.execute(
        "INSERT INTO mesh_oplog(op_id,hlc_physical_ms,hlc_logical,actor_node_id,entity_kind,entity_id,op_action,payload_json,created_at_ms)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            op.op_id, op.hlc.physical_ms, op.hlc.logical, actor,
            op.entity_kind, op.entity_id, op.op_action, payload, op.created_at_ms
        ],
    )?;
    if let Some(local) = receiving_node.filter(|_| op.entity_kind == "mount") {
        if op.op_action == "upsert" && !op.payload_json["node_id"].is_string() {
            return Err(OplogError::InvalidOp);
        }
        // Check both owners so a reassignment or a tombstone cannot bypass the fence.
        if op.payload_json["node_id"] == local.0
            || db
                .prepare_cached("SELECT 1 FROM project_mounts WHERE mount_id=?1 AND node_id=?2")?
                .exists(params![op.entity_id, local.0])?
        {
            db.execute("UPDATE mount_exclusive_leases SET expires_at_ms=0, lease_epoch=lease_epoch+1 WHERE mount_id=?1", [&op.entity_id])?;
            return Ok(false);
        }
    }
    if db.prepare_cached(
        "SELECT 1 FROM mesh_oplog WHERE (hlc_physical_ms,hlc_logical,actor_node_id) > (?1,?2,?3)
         AND entity_kind=?4 AND entity_id=?5",
    )?.exists(params![op.hlc.physical_ms, op.hlc.logical, actor, op.entity_kind, op.entity_id])? {
        return Ok(false);
    }
    project(db, op, &payload)
}

// SQL identifiers and JSON mappings are fixed here. Peer values are bound parameters.
// Comments have no HLC column and profiles have no table in schema v2.
fn project(db: &Connection, op: &MeshOpRecord, payload: &str) -> Result<bool> {
    let (table, id, columns, values) = match op.entity_kind.as_str() {
        "project" => ("projects", "project_id", "name,conventions_path,board_cfg_json",
            "?2 ->> 'name', ?2 ->> 'conventions_path', coalesce(?2 ->> 'board_cfg_json', ?2)"),
        "mount" => ("project_mounts", "mount_id", "project_id,node_id,role,local_path,strategy_kind,strategy_json",
            "?2 ->> 'project_id', ?2 ->> 'node_id', ?2 ->> 'role', ?2 ->> 'local_path', ?2 ->> 'strategy_kind', coalesce(?2 ->> 'strategy_json', ?2)"),
        "issue" => ("board_issues", "issue_id", "project_id,parent_issue_id,title,description_md,column_state,target_mount_id,blocked_by_json,assigned_profile,auto_retry_count,verify_receipt",
            "?2 ->> 'project_id', ?2 ->> 'parent_issue_id', ?2 ->> 'title', ?2 ->> 'description_md', ?2 ->> 'column_state',
             ?2 ->> 'target_mount_id', coalesce(?2 ->> 'blocked_by','[]'), ?2 ->> 'assigned_profile', coalesce(?2 ->> 'auto_retry_count',0), ?2 ->> 'verify_receipt'"),
        "comment" => ("board_comments", "comment_id", "issue_id,author_kind,author_id,is_steer,body_md,artifacts_json,created_at_ms",
            "?2 ->> 'issue_id', ?2 ->> 'author_kind', ?2 ->> 'author_id', coalesce(?2 ->> 'is_steer',0), ?2 ->> 'body_md',
             coalesce(?2 ->> 'artifacts','[]'), ?2 ->> 'created_at_ms'"),
        "bot" => ("bots", "bot_id", "name,host_node_id,visible_nodes,default_profile,soul_sha256,memory_sha256,home_thread_id",
            "?2 ->> 'name', ?2 ->> 'host_node_id', ?2 ->> 'visible_nodes', ?2 ->> 'default_profile', ?2 ->> 'soul_sha256', ?2 ->> 'memory_sha256', ?2 ->> 'home_thread_id'"),
        "takeover" => ("project_takeovers", "takeover_id", "project_id,bot_id,role,autonomy_mode,allowed_profiles,active",
            "?2 ->> 'project_id', ?2 ->> 'bot_id', ?2 ->> 'role', ?2 ->> 'autonomy_mode', ?2 ->> 'allowed_profiles', ?2 ->> 'active'"),
        "profile" => return Ok(true),
        _ => return Err(OplogError::InvalidOp),
    };
    let key = op.hlc.canonical_key();
    let comment = op.entity_kind == "comment";
    if op.op_action == "delete" {
        if comment {
            db.execute(
                "DELETE FROM board_comments WHERE comment_id=?1",
                [&op.entity_id],
            )?;
        } else {
            let flag = if op.entity_kind == "takeover" {
                "active=0"
            } else {
                "deleted=1"
            };
            db.execute(
                &format!(
                    "UPDATE {table} SET {flag},last_hlc_key=?2 WHERE {id}=?1 AND last_hlc_key < ?2"
                ),
                params![op.entity_id, key],
            )?;
        }
        return Ok(true);
    }
    let assignments = columns
        .split(',')
        .map(|name| format!("{name}=excluded.{name}"))
        .collect::<Vec<_>>()
        .join(",");
    let (extra, stamp, update) = match op.entity_kind.as_str() {
        "comment" => ("", "", ""),
        "takeover" => (
            ",last_hlc_key",
            ",?3",
            ",last_hlc_key=?3 WHERE last_hlc_key < ?3",
        ),
        _ => (
            ",last_hlc_key",
            ",?3",
            ",last_hlc_key=?3,deleted=0 WHERE last_hlc_key < ?3",
        ),
    };
    let sql = format!(
        "INSERT INTO {table}({id},{columns}{extra}) VALUES(?1,{values}{stamp})
                       ON CONFLICT({id}) DO UPDATE SET {assignments}{update}"
    );
    let count = if comment {
        db.execute(&sql, params![op.entity_id, payload])?
    } else {
        db.execute(&sql, params![op.entity_id, payload, key])?
    };
    Ok(count == 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn memory_store<'a>(storage: &'a Storage, actor: &str) -> MeshOplogStore<'a> {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../hitchd-storage/migrations/0001_initial.sql"
        ))
        .unwrap();
        MeshOplogStore {
            db,
            _storage: storage,
            clock: HlcClock::new(NodeId(actor.into()), 300_000),
            redactor: SecretRedactor::default(),
            pending: Vec::new(),
        }
    }

    #[test]
    fn late_page_cannot_acknowledge_missing_actor_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let mut src = memory_store(&storage, "a");
        let mut dst = memory_store(&storage, "b");
        dst.db.execute("INSERT INTO mesh_peers(peer_node_id,alias,peer_source,public_key_hex,endpoints_json,updated_at_ms)
            VALUES ('a','peer','access_link','abcd','[]',1)", []).unwrap();
        for id in ["one", "two", "three"] {
            src.record_local_op("project", id, "upsert", json!({"name":id}))
                .unwrap();
        }
        let all = src.export_ops_since(&VersionVector::new(), 3).unwrap();
        dst.apply_remote_ops(&all[2..]).unwrap();
        assert!(dst.version_vector().unwrap().is_empty());
        assert_eq!(
            dst.db
                .query_row("SELECT last_physical_ms FROM mesh_peers", [], |r| r
                    .get::<_, u64>(0))
                .unwrap(),
            0
        );
        for op in &all[..2] {
            let next = src
                .export_ops_since(&dst.version_vector().unwrap(), 1)
                .unwrap();
            assert_eq!(&next[0], op);
            dst.apply_remote_ops(&next).unwrap();
        }
        assert_eq!(dst.version_vector().unwrap(), src.version_vector().unwrap());
        assert_eq!(dst.export_ops_since(&VersionVector::new(), 3).unwrap(), all);
    }

    #[test]
    fn remote_mount_cannot_replace_local_path_or_reuse_lease() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let mut src = memory_store(&storage, "a");
        let mut dst = memory_store(&storage, "b");
        let project = dst
            .record_local_op("project", "p", "upsert", json!({"name":"app"}))
            .unwrap();
        let mut payload = json!({"project_id":"p","node_id":"b","role":"primary-dev","local_path":"mine","strategy_kind":"git_worktree"});
        let mount = dst
            .record_local_op("mount", "m", "upsert", payload.clone())
            .unwrap();
        dst.db
            .execute(
                "INSERT INTO mount_exclusive_leases VALUES('m','run','a',7,9999999999999)",
                [],
            )
            .unwrap();
        src.apply_remote_ops(&[project, mount]).unwrap();
        payload["local_path"] = json!("theirs");
        let attack = src
            .record_local_op("mount", "m", "upsert", payload)
            .unwrap();
        assert_eq!(dst.apply_remote_ops(&[attack]).unwrap().applied, 0);
        let row: (String, i64, i64) = dst.db.query_row("SELECT local_path,lease_epoch,expires_at_ms FROM project_mounts JOIN mount_exclusive_leases USING(mount_id)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(row, ("mine".into(), 8, 0));
    }
}
