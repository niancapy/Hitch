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

use hitchd_protocol::{
    AdapterKind, AutonomyMode, BoardColumnState, BoardCommentAuthorKind, BotSleepStatus, MountRole,
    NodeId, ProfileFallbackStep, VerifyGateReceipt, WorkspaceStrategyKind,
};
use hitchd_storage::{SecretRedactor, Storage};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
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
        let mut clock = self.clock.clone();
        let op = Self::record_local_op_in(
            &tx, &mut clock, &self.redactor, entity_kind, entity_id, op_action, payload_json,
        )?;
        tx.commit()?;
        self.clock = clock;
        Ok(op)
    }

    /// Publish the returned operation only after the enclosing transaction commits.
    pub fn record_local_op_in(
        tx: &rusqlite::Transaction<'_>,
        clock: &mut HlcClock,
        redactor: &SecretRedactor,
        entity_kind: &str,
        entity_id: &str,
        op_action: &str,
        payload_json: Value,
    ) -> Result<MeshOpRecord> {
        *clock = restored_clock(tx, clock)?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
        let mut op = MeshOpRecord {
            op_id: Uuid::now_v7().to_string(),
            previous_hlc: actor_head(tx, clock.actor())?,
            hlc: clock.tick(now)?,
            entity_kind: entity_kind.into(),
            entity_id: entity_id.into(),
            op_action: op_action.into(),
            payload_json,
            created_at_ms: now,
        };
        append(tx, &mut op, redactor, None)?;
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
        || op.entity_kind.is_empty()
        || op.entity_kind.len() > 64
        || !op
            .entity_kind
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || [actor.as_str(), op.entity_id.as_str(), op.entity_kind.as_str()]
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
    // The mount fence above may have retained only the log entry. Its binding must
    // not materialize a remote path or roll back the rest of the replication page.
    if op.entity_kind == "bot_binding" && op.op_action == "upsert"
        && let Some(local) = receiving_node
        && op.payload_json["node_id"] == local.0
    {
        let obj = op.payload_json.as_object().ok_or(OplogError::InvalidOp)?;
        if !db.prepare_cached(
            "SELECT 1 FROM project_mounts WHERE mount_id=?1 AND node_id=?2 AND local_path=?3 AND deleted=0",
        )?.exists(params![req_str(obj, "mount_id")?, local.0, req_str(obj, "local_path")?])? {
            return Ok(false);
        }
    }
    if db.prepare_cached(
        "SELECT 1 FROM mesh_oplog WHERE (hlc_physical_ms,hlc_logical,actor_node_id) > (?1,?2,?3)
         AND entity_kind=?4 AND entity_id=?5",
    )?.exists(params![op.hlc.physical_ms, op.hlc.logical, actor, op.entity_kind, op.entity_id])? {
        return Ok(false);
    }
    project(db, op, receiving_node.is_some())
}

// SQL identifiers and JSON mappings are fixed here. Peer values are bound parameters.
// Comments and worker profiles carry no `last_hlc_key` column; LWW ordering for them is
// enforced by the `mesh_oplog` HLC check in `append()` before `project()` runs.
fn project(db: &Connection, op: &MeshOpRecord, allow_unknown_entity: bool) -> Result<bool> {
    let key = op.hlc.canonical_key();
    if op.entity_kind == "bot_group_member" {
        let obj = op.payload_json.as_object().ok_or(OplogError::InvalidOp)?;
        let group = req_str(obj, "group_id")?;
        let kind = req_enum_str::<hitchd_protocol::GroupMemberKind>(obj, "member_kind")?;
        let member = req_str(obj, "member_id")?;
        if op.entity_id != serde_json::to_string(&(group, kind, member))?
            || member.trim().is_empty()
        {
            return Err(OplogError::InvalidOp);
        }
        if op.op_action == "delete" {
            db.execute(
                "UPDATE bot_group_members SET deleted=1,last_hlc_key=?4
                 WHERE group_id=?1 AND member_kind=?2 AND member_id=?3 AND last_hlc_key < ?4",
                params![group, kind, member, key],
            )?;
            // append() retains the tombstone even if the join has not arrived yet.
            return Ok(true);
        }
        let host = opt_str(obj, "bot_host_node_id")?;
        if (kind == "bot") != host.is_some() || host.is_some_and(str::is_empty) {
            return Err(OplogError::InvalidOp);
        }
        let joined = group_time(obj, "joined_at_ms")?;
        let muted = opt_bool_int(obj, "muted", 0)?;
        return Ok(db.execute(
            "INSERT INTO bot_group_members(group_id,member_kind,member_id,bot_host_node_id,muted,joined_at_ms,last_hlc_key)
             VALUES(?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(group_id,member_kind,member_id) DO UPDATE SET
                bot_host_node_id=excluded.bot_host_node_id,muted=excluded.muted,joined_at_ms=excluded.joined_at_ms,
                last_hlc_key=excluded.last_hlc_key,deleted=0 WHERE last_hlc_key < ?7",
            params![group,kind,member,host,muted,joined,key],
        )? == 1);
    }
    if op.op_action == "delete" {
        return project_delete(db, op, &key, allow_unknown_entity);
    }
    let obj = op.payload_json.as_object().ok_or(OplogError::InvalidOp)?;
    match op.entity_kind.as_str() {
        "bot_group" => {
            let name = req_str(obj, "name")?;
            let description = opt_str(obj, "description")?.unwrap_or_default();
            let created = group_time(obj, "created_at_ms")?;
            Ok(db.execute(
                "INSERT INTO bot_groups(group_id,name,description,created_at_ms,last_hlc_key)
                 VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(group_id) DO UPDATE SET name=excluded.name,description=excluded.description,
                    created_at_ms=excluded.created_at_ms,last_hlc_key=excluded.last_hlc_key,deleted=0
                 WHERE last_hlc_key < ?5",
                params![op.entity_id,name,description,created,key],
            )? == 1)
        }
        "project" => {
            let name = req_str(obj, "name")?;
            let conventions_path = opt_str(obj, "conventions_path")?;
            let board_cfg_json = project_board_cfg_json(obj)?;
            let count = db.execute(
                "INSERT INTO projects(project_id,name,conventions_path,board_cfg_json,last_hlc_key,deleted)
                 VALUES(?1,?2,?3,?4,?5,0)
                 ON CONFLICT(project_id) DO UPDATE SET
                    name=excluded.name,
                    conventions_path=excluded.conventions_path,
                    board_cfg_json=excluded.board_cfg_json,
                    last_hlc_key=excluded.last_hlc_key,
                    deleted=0
                 WHERE last_hlc_key < ?5",
                params![op.entity_id, name, conventions_path, board_cfg_json, key],
            )?;
            Ok(count == 1)
        }
        "mount" => {
            let project_id = req_str(obj, "project_id")?;
            let node_id = req_str(obj, "node_id")?;
            let role = req_enum_str::<MountRole>(obj, "role")?;
            let local_path = req_str(obj, "local_path")?;
            let strategy_kind = req_enum_str::<WorkspaceStrategyKind>(obj, "strategy_kind")?;
            let strategy_json = mount_strategy_json(obj)?;
            let count = db.execute(
                "INSERT INTO project_mounts(mount_id,project_id,node_id,role,local_path,strategy_kind,strategy_json,last_hlc_key,deleted)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,0)
                 ON CONFLICT(mount_id) DO UPDATE SET
                    project_id=excluded.project_id,
                    node_id=excluded.node_id,
                    role=excluded.role,
                    local_path=excluded.local_path,
                    strategy_kind=excluded.strategy_kind,
                    strategy_json=excluded.strategy_json,
                    last_hlc_key=excluded.last_hlc_key,
                    deleted=0
                 WHERE last_hlc_key < ?8",
                params![
                    op.entity_id,
                    project_id,
                    node_id,
                    role,
                    local_path,
                    strategy_kind,
                    strategy_json,
                    key
                ],
            )?;
            Ok(count == 1)
        }
        "issue" => {
            let project_id = req_str(obj, "project_id")?;
            let parent_issue_id = opt_str(obj, "parent_issue_id")?;
            let title = req_str(obj, "title")?;
            let description_md = opt_str(obj, "description_md")?.unwrap_or("");
            let column_state = req_enum_str::<BoardColumnState>(obj, "column_state")?;
            let target_mount_id = opt_str(obj, "target_mount_id")?;
            let blocked_by_json = json_array_text(obj, &["blocked_by", "blocked_by_json"])?;
            let assigned_profile = opt_str(obj, "assigned_profile")?;
            let auto_retry_count = opt_u32(obj, "auto_retry_count", 0)? as i64;
            let verify_receipt = opt_typed_json_object::<VerifyGateReceipt>(obj, "verify_receipt")?;
            let count = db.execute(
                "INSERT INTO board_issues(issue_id,project_id,parent_issue_id,title,description_md,column_state,target_mount_id,blocked_by_json,assigned_profile,auto_retry_count,verify_receipt,last_hlc_key,deleted)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,0)
                 ON CONFLICT(issue_id) DO UPDATE SET
                    project_id=excluded.project_id,
                    parent_issue_id=excluded.parent_issue_id,
                    title=excluded.title,
                    description_md=excluded.description_md,
                    column_state=excluded.column_state,
                    target_mount_id=excluded.target_mount_id,
                    blocked_by_json=excluded.blocked_by_json,
                    assigned_profile=excluded.assigned_profile,
                    auto_retry_count=excluded.auto_retry_count,
                    verify_receipt=excluded.verify_receipt,
                    last_hlc_key=excluded.last_hlc_key,
                    deleted=0
                 WHERE last_hlc_key < ?12",
                params![
                    op.entity_id,
                    project_id,
                    parent_issue_id,
                    title,
                    description_md,
                    column_state,
                    target_mount_id,
                    blocked_by_json,
                    assigned_profile,
                    auto_retry_count,
                    verify_receipt,
                    key
                ],
            )?;
            Ok(count == 1)
        }
        "comment" => {
            let issue_id = req_str(obj, "issue_id")?;
            let author_kind = req_enum_str::<BoardCommentAuthorKind>(obj, "author_kind")?;
            let author_id = opt_str(obj, "author_id")?.unwrap_or("");
            let is_steer = opt_bool_int(obj, "is_steer", 0)?;
            let body_md = req_str(obj, "body_md")?;
            let artifacts_json =
                json_array_text(obj, &["artifact_ids", "artifacts", "artifacts_json"])?;
            let created_at_ms = opt_i64(obj, "created_at_ms", op.created_at_ms as i64)?;
            let count = db.execute(
                "INSERT INTO board_comments(comment_id,issue_id,author_kind,author_id,is_steer,body_md,artifacts_json,created_at_ms)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
                 ON CONFLICT(comment_id) DO UPDATE SET
                    issue_id=excluded.issue_id,
                    author_kind=excluded.author_kind,
                    author_id=excluded.author_id,
                    is_steer=excluded.is_steer,
                    body_md=excluded.body_md,
                    artifacts_json=excluded.artifacts_json,
                    created_at_ms=excluded.created_at_ms",
                params![
                    op.entity_id,
                    issue_id,
                    author_kind,
                    author_id,
                    is_steer,
                    body_md,
                    artifacts_json,
                    created_at_ms
                ],
            )?;
            Ok(count == 1)
        }
        "bot" => {
            let name = req_str(obj, "name")?;
            let host_node_id = req_str(obj, "host_node_id")?;
            let visible_nodes = json_array_text(obj, &["visible_nodes"])?;
            let default_profile = req_str(obj, "default_profile")?;
            let soul_sha256 = opt_str(obj, "soul_sha256")?;
            let memory_sha256 = opt_str(obj, "memory_sha256")?;
            let home_thread_id = opt_str(obj, "home_thread_id")?;
            let sleep_status = opt_enum_str::<BotSleepStatus>(obj, "sleep_status", "awake")?;
            let last_active_at_ms = opt_i64(obj, "last_active_at_ms", 0)?;
            let count = db.execute(
                "INSERT INTO bots(bot_id,name,host_node_id,visible_nodes,default_profile,soul_sha256,memory_sha256,home_thread_id,sleep_status,last_active_at_ms,last_hlc_key,deleted)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,0)
                 ON CONFLICT(bot_id) DO UPDATE SET
                    name=excluded.name,
                    host_node_id=excluded.host_node_id,
                    visible_nodes=excluded.visible_nodes,
                    default_profile=excluded.default_profile,
                    soul_sha256=excluded.soul_sha256,
                    memory_sha256=excluded.memory_sha256,
                    home_thread_id=excluded.home_thread_id,
                    sleep_status=excluded.sleep_status,
                    last_active_at_ms=excluded.last_active_at_ms,
                    last_hlc_key=excluded.last_hlc_key,
                    deleted=0
                 WHERE last_hlc_key < ?11",
                params![
                    op.entity_id,
                    name,
                    host_node_id,
                    visible_nodes,
                    default_profile,
                    soul_sha256,
                    memory_sha256,
                    home_thread_id,
                    sleep_status,
                    last_active_at_ms,
                    key
                ],
            )?;
            Ok(count == 1)
        }
        "takeover" => {
            let project_id = req_str(obj, "project_id")?;
            let bot_id = req_str(obj, "bot_id")?;
            let role = req_str(obj, "role")?;
            let autonomy_mode = req_enum_str::<AutonomyMode>(obj, "autonomy_mode")?;
            let allowed_profiles = json_array_text(obj, &["allowed_profiles"])?;
            let active = opt_bool_int(obj, "active", 1)?;
            let count = db.execute(
                "INSERT INTO project_takeovers(takeover_id,project_id,bot_id,role,autonomy_mode,allowed_profiles,active,last_hlc_key)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
                 ON CONFLICT(takeover_id) DO UPDATE SET
                    project_id=excluded.project_id,
                    bot_id=excluded.bot_id,
                    role=excluded.role,
                    autonomy_mode=excluded.autonomy_mode,
                    allowed_profiles=excluded.allowed_profiles,
                    active=excluded.active,
                    last_hlc_key=excluded.last_hlc_key
                 WHERE last_hlc_key < ?8",
                params![
                    op.entity_id,
                    project_id,
                    bot_id,
                    role,
                    autonomy_mode,
                    allowed_profiles,
                    active,
                    key
                ],
            )?;
            Ok(count == 1)
        }
        "profile" => {
            let name = req_str(obj, "name")?;
            let description = opt_str(obj, "description")?.unwrap_or("");
            let primary_adapter_json = req_typed_json_object::<AdapterKind>(
                obj,
                &["primary_adapter", "primary_adapter_json"],
            )?;
            let default_node_id = opt_str(obj, "default_node_id")?;
            let default_model = opt_str(obj, "default_model")?;
            let default_effort = opt_str(obj, "default_effort")?;
            let system_prompt_prefix = opt_str(obj, "system_prompt_prefix")?;
            let fallback_chain_json =
                json_array_text(obj, &["fallback_chain", "fallback_chain_json"])?;
            serde_json::from_str::<Vec<ProfileFallbackStep>>(&fallback_chain_json)
                .map_err(|_| OplogError::InvalidOp)?;
            let max_turn_budget_usd = match obj.get("max_turn_budget_usd") {
                None | Some(Value::Null) => None,
                Some(Value::Number(n)) => {
                    let v = n.as_f64().ok_or(OplogError::InvalidOp)?;
                    if !v.is_finite() || v < 0.0 {
                        return Err(OplogError::InvalidOp);
                    }
                    Some(v)
                }
                Some(_) => return Err(OplogError::InvalidOp),
            };
            let updated_at_ms = opt_i64(obj, "updated_at_ms", op.created_at_ms as i64)?;
            let count = db.execute(
                "INSERT INTO worker_profiles(profile_id,name,description,primary_adapter_json,default_node_id,default_model,default_effort,system_prompt_prefix,fallback_chain_json,max_turn_budget_usd,updated_at_ms,deleted)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,0)
                 ON CONFLICT(profile_id) DO UPDATE SET
                    name=excluded.name,
                    description=excluded.description,
                    primary_adapter_json=excluded.primary_adapter_json,
                    default_node_id=excluded.default_node_id,
                    default_model=excluded.default_model,
                    default_effort=excluded.default_effort,
                    system_prompt_prefix=excluded.system_prompt_prefix,
                    fallback_chain_json=excluded.fallback_chain_json,
                    max_turn_budget_usd=excluded.max_turn_budget_usd,
                    updated_at_ms=excluded.updated_at_ms,
                    deleted=0",
                params![
                    op.entity_id,
                    name,
                    description,
                    primary_adapter_json,
                    default_node_id,
                    default_model,
                    default_effort,
                    system_prompt_prefix,
                    fallback_chain_json,
                    max_turn_budget_usd,
                    updated_at_ms
                ],
            )?;
            Ok(count == 1)
        }
        "bot_binding" => {
            let bot_id = req_str(obj, "bot_id")?;
            let project_id = opt_str(obj, "project_id")?;
            let mount_id = req_str(obj, "mount_id")?;
            let node_id = req_str(obj, "node_id")?;
            let local_path = req_str(obj, "local_path")?;
            let platform_tag = opt_str(obj, "platform_tag")?.unwrap_or("");
            let role_label = opt_str(obj, "role_label")?.unwrap_or("dev");
            let preferred_adapter = opt_typed_json_object::<AdapterKind>(obj, "preferred_adapter")?;
            let workspace_strategy = opt_enum_str::<WorkspaceStrategyKind>(
                obj,
                "workspace_strategy",
                "git_worktree",
            )?;
            let is_primary = opt_bool_int(obj, "is_primary", 0)?;
            // Resolve concurrent active (bot_id, mount_id) bindings via HLC LWW before upsert
            // so the partial unique index idx_bot_bindings_bot_mount never aborts replication.
            if let Some((conflict_id, conflict_hlc)) = db
                .prepare_cached(
                    "SELECT binding_id, last_hlc_key FROM bot_device_bindings
                     WHERE bot_id = ?1 AND mount_id = ?2 AND deleted = 0 AND binding_id != ?3",
                )?
                .query_row(params![bot_id, mount_id, op.entity_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .optional()?
            {
                if conflict_hlc >= key {
                    return Ok(false);
                }
                db.execute(
                    "UPDATE bot_device_bindings SET deleted = 1, last_hlc_key = ?2
                     WHERE binding_id = ?1",
                    params![conflict_id, key],
                )?;
            }
            let count = db.execute(
                "INSERT INTO bot_device_bindings
                 (binding_id,bot_id,project_id,mount_id,node_id,local_path,platform_tag,role_label,preferred_adapter,workspace_strategy,is_primary,last_hlc_key,deleted)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,0)
                 ON CONFLICT(binding_id) DO UPDATE SET
                    bot_id=excluded.bot_id,
                    project_id=excluded.project_id,
                    mount_id=excluded.mount_id,
                    node_id=excluded.node_id,
                    local_path=excluded.local_path,
                    platform_tag=excluded.platform_tag,
                    role_label=excluded.role_label,
                    preferred_adapter=excluded.preferred_adapter,
                    workspace_strategy=excluded.workspace_strategy,
                    is_primary=excluded.is_primary,
                    last_hlc_key=excluded.last_hlc_key,
                    deleted=0
                 WHERE last_hlc_key < ?12",
                params![
                    op.entity_id,
                    bot_id,
                    project_id,
                    mount_id,
                    node_id,
                    local_path,
                    platform_tag,
                    role_label,
                    preferred_adapter,
                    workspace_strategy,
                    is_primary,
                    key
                ],
            )?;
            Ok(count == 1)
        }
        _ if allow_unknown_entity => Ok(false),
        _ => Err(OplogError::InvalidOp),
    }
}

fn project_delete(
    db: &Connection,
    op: &MeshOpRecord,
    key: &str,
    allow_unknown_entity: bool,
) -> Result<bool> {
    match op.entity_kind.as_str() {
        "comment" => {
            db.execute(
                "DELETE FROM board_comments WHERE comment_id=?1",
                [&op.entity_id],
            )?;
            Ok(true)
        }
        "profile" => {
            db.execute(
                "UPDATE worker_profiles SET deleted=1 WHERE profile_id=?1",
                [&op.entity_id],
            )?;
            Ok(true)
        }
        kind => {
            let (table, id, flag) = match kind {
                "project" => ("projects", "project_id", "deleted=1"),
                "mount" => ("project_mounts", "mount_id", "deleted=1"),
                "issue" => ("board_issues", "issue_id", "deleted=1"),
                "bot_group" => ("bot_groups", "group_id", "deleted=1"),
                "bot" => ("bots", "bot_id", "deleted=1"),
                "bot_binding" => ("bot_device_bindings", "binding_id", "deleted=1"),
                "takeover" => ("project_takeovers", "takeover_id", "active=0"),
                _ if allow_unknown_entity => return Ok(false),
                _ => return Err(OplogError::InvalidOp),
            };
            let changed = db.execute(
                &format!(
                    "UPDATE {table} SET {flag},last_hlc_key=?2 WHERE {id}=?1 AND last_hlc_key < ?2"
                ),
                params![op.entity_id, key],
            )?;
            if changed == 1 {
                return Ok(true);
            }
            let exists = db
                .prepare_cached(&format!("SELECT 1 FROM {table} WHERE {id}=?1"))?
                .exists([&op.entity_id])?;
            Ok(!exists)
        }
    }
}

fn req_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .ok_or(OplogError::InvalidOp)
}

fn opt_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(OplogError::InvalidOp),
    }
}

fn req_enum_str<'a, T: DeserializeOwned>(
    obj: &'a Map<String, Value>,
    key: &str,
) -> Result<&'a str> {
    let raw = req_str(obj, key)?;
    serde_json::from_value::<T>(Value::String(raw.to_owned()))
        .map_err(|_| OplogError::InvalidOp)?;
    Ok(raw)
}

fn opt_enum_str<'a, T: DeserializeOwned>(
    obj: &'a Map<String, Value>,
    key: &str,
    default: &'a str,
) -> Result<&'a str> {
    let raw = opt_str(obj, key)?.unwrap_or(default);
    serde_json::from_value::<T>(Value::String(raw.to_owned()))
        .map_err(|_| OplogError::InvalidOp)?;
    Ok(raw)
}

fn opt_bool_int(obj: &Map<String, Value>, key: &str, default: i64) -> Result<i64> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Bool(b)) => Ok(i64::from(*b)),
        Some(Value::Number(n)) => match n.as_i64() {
            Some(0) => Ok(0),
            Some(1) => Ok(1),
            _ => Err(OplogError::InvalidOp),
        },
        Some(_) => Err(OplogError::InvalidOp),
    }
}

fn group_time(obj: &Map<String, Value>, key: &str) -> Result<i64> {
    obj.get(key)
        .and_then(Value::as_u64)
        .filter(|ms| *ms <= hitchd_protocol::MAX_SAFE_INTEGER)
        .map(|ms| ms as i64)
        .ok_or(OplogError::InvalidOp)
}

fn opt_i64(obj: &Map<String, Value>, key: &str, default: i64) -> Result<i64> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Number(n)) => n.as_i64().ok_or(OplogError::InvalidOp),
        Some(_) => Err(OplogError::InvalidOp),
    }
}

fn opt_u32(obj: &Map<String, Value>, key: &str, default: u32) -> Result<u32> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Number(n)) => n
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .ok_or(OplogError::InvalidOp),
        Some(_) => Err(OplogError::InvalidOp),
    }
}

fn opt_string_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_owned)
                    .ok_or(OplogError::InvalidOp)
            })
            .collect(),
        Some(_) => Err(OplogError::InvalidOp),
    }
}

fn json_array_text(obj: &Map<String, Value>, keys: &[&str]) -> Result<String> {
    for key in keys {
        let Some(val) = obj.get(*key) else {
            continue;
        };
        return match val {
            Value::Null => continue,
            Value::Array(_) => Ok(serde_json::to_string(val)?),
            Value::String(s) => {
                let parsed: Value = serde_json::from_str(s).map_err(|_| OplogError::InvalidOp)?;
                if !parsed.is_array() {
                    return Err(OplogError::InvalidOp);
                }
                Ok(s.clone())
            }
            _ => Err(OplogError::InvalidOp),
        };
    }
    Ok("[]".into())
}

fn opt_typed_json_object<T: DeserializeOwned>(
    obj: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            serde_json::from_str::<T>(s).map_err(|_| OplogError::InvalidOp)?;
            Ok(Some(s.clone()))
        }
        Some(val @ Value::Object(_)) => {
            serde_json::from_value::<T>(val.clone()).map_err(|_| OplogError::InvalidOp)?;
            Ok(Some(serde_json::to_string(val)?))
        }
        Some(_) => Err(OplogError::InvalidOp),
    }
}

fn req_typed_json_object<T: DeserializeOwned>(
    obj: &Map<String, Value>,
    keys: &[&str],
) -> Result<String> {
    for key in keys {
        if let Some(encoded) = opt_typed_json_object::<T>(obj, key)? {
            return Ok(encoded);
        }
    }
    Err(OplogError::InvalidOp)
}

fn project_board_cfg_json(obj: &Map<String, Value>) -> Result<String> {
    if let Some(val) = obj.get("board_cfg_json") {
        if !val.is_null() {
            return match val {
                Value::String(s) => {
                    let parsed: Value =
                        serde_json::from_str(s).map_err(|_| OplogError::InvalidOp)?;
                    if !parsed.is_object() {
                        return Err(OplogError::InvalidOp);
                    }
                    Ok(s.clone())
                }
                Value::Object(_) => Ok(serde_json::to_string(val)?),
                _ => Err(OplogError::InvalidOp),
            };
        }
    }
    let max_auto_cycles = opt_u32(obj, "max_auto_cycles", 3)?;
    let verify_commands = opt_string_vec(obj, "verify_commands")?;
    Ok(serde_json::to_string(&json!({
        "max_auto_cycles": max_auto_cycles,
        "verify_commands": verify_commands,
    }))?)
}

fn mount_strategy_json(obj: &Map<String, Value>) -> Result<String> {
    if let Some(val) = obj.get("strategy_json") {
        if !val.is_null() {
            return match val {
                Value::String(s) => {
                    let parsed: Value =
                        serde_json::from_str(s).map_err(|_| OplogError::InvalidOp)?;
                    if !parsed.is_object() {
                        return Err(OplogError::InvalidOp);
                    }
                    Ok(s.clone())
                }
                Value::Object(_) => Ok(serde_json::to_string(val)?),
                _ => Err(OplogError::InvalidOp),
            };
        }
    }
    let worktree_include = opt_string_vec(obj, "worktree_include")?;
    let setup_commands = opt_string_vec(obj, "setup_commands")?;
    let verify_commands = opt_string_vec(obj, "verify_commands")?;
    Ok(serde_json::to_string(&json!({
        "worktree_include": worktree_include,
        "setup_commands": setup_commands,
        "verify_commands": verify_commands,
    }))?)
}

#[cfg(test)]
#[path = "../../hitchd-storage/migrations/mod.rs"]
mod migrations;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn memory_store<'a>(storage: &'a Storage, actor: &str) -> MeshOplogStore<'a> {
        let db = Connection::open_in_memory().unwrap();
        for sql in migrations::MIGRATIONS {
            db.execute_batch(sql).unwrap();
        }
        MeshOplogStore {
            db,
            _storage: storage,
            clock: HlcClock::new(NodeId(actor.into()), 300_000),
            redactor: SecretRedactor::default(),
            pending: Vec::new(),
        }
    }

    #[test]
    fn group_metadata_is_redacted_and_removal_wins_over_late_join() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let mut src = memory_store(&storage, "a");
        let mut dst = memory_store(&storage, "b");
        src.redactor.register_secret("test-private");
        let create = src
            .record_local_op(
                "bot_group",
                "team",
                "upsert",
                json!({"name":"team","description":"test-private","created_at_ms":1}),
            )
            .unwrap();
        assert_eq!(create.payload_json["description"], "[REDACTED]");
        dst.apply_remote_ops(&[create.clone()]).unwrap();
        let key = r#"["team","bot","one"]"#;
        let member = json!({"group_id":"team","member_kind":"bot","member_id":"one",
                            "bot_host_node_id":"a","joined_at_ms":2});
        let join = src
            .record_local_op("bot_group_member", key, "upsert", member.clone())
            .unwrap();
        dst.apply_remote_ops(&[join.clone()]).unwrap();
        let remove = dst
            .record_local_op("bot_group_member", key, "delete", member)
            .unwrap();
        let mut late = memory_store(&storage, "c");
        late.apply_remote_ops(&[create, remove]).unwrap();
        assert_eq!(late.apply_remote_ops(&[join]).unwrap().stale, 1);
        assert!(
            !late
                .db
                .prepare("SELECT 1 FROM bot_group_members WHERE deleted=0")
                .unwrap()
                .exists([])
                .unwrap()
        );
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
