use super::*;
use rusqlite::{OptionalExtension, params};
use sha2::{Digest, Sha256};

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(in crate::gateway) struct Delivery {
    #[serde(flatten)]
    pub room: RoomMessage,
    #[serde(default)]
    pub delegation_chain: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded: Option<Root>,
    #[serde(default)]
    pub hold_id: String,
    #[serde(default)]
    pub held: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(in crate::gateway) struct Page {
    pub(super) messages: Vec<Delivery>,
    pub(super) has_more: bool,
}

impl Page {
    pub(super) fn public(self) -> RoomPage {
        RoomPage {
            messages: self.messages.into_iter().map(|d| d.room).collect(),
            has_more: self.has_more,
        }
    }
}

pub(super) type Position = (i64, GroupMessageId);
pub(super) type Request = (String, Vec<u8>);

pub(super) fn request(p: &GroupPostMessageParams) -> RpcResult<Option<Request>> {
    let Some(id) = &p.request_id else {
        return Ok(None);
    };
    let key = Uuid::parse_str(id).map_err(|_| invalid())?.to_string();
    Ok(Some((
        key,
        Sha256::digest(serde_json::to_vec(p).map_err(internal)?).to_vec(),
    )))
}

const SELECT: &str =
    "SELECT message_id, group_id, sender_kind, sender_id, sender_name, body_md, mentions_json,
    reply_to_id, chain_depth, origin_node_id, created_at_ms, message_kind, seq, root_id,
    root_node_id, hold_id, held, request_digest
    FROM bot_group_messages";

fn advance(
    tx: &rusqlite::Transaction<'_>,
    peer: &NodeId,
    group: &GroupId,
    pos: &Position,
) -> hitchd_storage::Result<()> {
    tx.execute(
        "INSERT INTO bot_group_sync_cursors(peer_node_id, group_id, created_at_ms, message_id)
        VALUES(?,?,?,?)
        ON CONFLICT(peer_node_id, group_id) DO UPDATE SET created_at_ms=excluded.created_at_ms,
        message_id=excluded.message_id
        WHERE (created_at_ms, message_id)<(excluded.created_at_ms, excluded.message_id)",
        params![peer.0, group.0, pos.0, pos.1.0],
    )?;
    Ok(())
}

impl GatewayState {
    fn delivery(&self, r: &rusqlite::Row<'_>) -> hitchd_storage::Result<Delivery> {
        let targets: Value = serde_json::from_str(&r.get::<_, String>(6)?)?;
        let (mentions, delegation_chain, forwarded) = if targets.is_array() {
            (serde_json::from_value(targets)?, vec![], None)
        } else {
            (
                serde_json::from_value(targets["mentions"].clone())?,
                serde_json::from_value(targets["delegation_chain"].clone())?,
                serde_json::from_value(targets["forwarded"].clone())?,
            )
        };
        let message = BotGroupMessage {
            message_id: GroupMessageId(r.get(0)?),
            group_id: GroupId(r.get(1)?),
            sender_kind: serde_json::from_value(Value::String(r.get(2)?))?,
            sender_id: r.get(3)?,
            sender_name: self.redactor.redact_str(&r.get::<_, String>(4)?),
            body_md: self.redactor.redact_str(&r.get::<_, String>(5)?),
            mentions,
            reply_to_id: r.get::<_, Option<String>>(7)?.map(GroupMessageId),
            chain_depth: r.get(8)?,
            origin_node_id: NodeId(r.get(9)?),
            created_at_ms: r.get(10)?,
        };
        Ok(Delivery {
            room: RoomMessage {
                message,
                message_kind: serde_json::from_value(Value::String(r.get(11)?))?,
                seq: r.get(12)?,
                root_id: r.get::<_, Option<String>>(13)?.map(GroupMessageId),
                root_node_id: r.get::<_, Option<String>>(14)?.map(NodeId),
            },
            delegation_chain,
            forwarded,
            hold_id: r.get(15)?,
            held: r.get(16)?,
        })
    }

    pub(super) fn receipt(&self, req: &Request) -> RpcResult<Option<RoomMessage>> {
        self.hub
            .storage
            .transaction(|tx| {
                let mut q =
                    tx.prepare(&format!("{SELECT} WHERE origin_node_id=? AND request_id=?"))?;
                let mut rows = q.query(params![self.mesh.identity.node_id().0, req.0])?;
                let Some(row) = rows.next()? else {
                    return Ok(None);
                };
                if row.get::<_, Vec<u8>>(17)? != req.1 {
                    return Err(StorageError::InvalidGroupMessageId);
                }
                Ok(Some(self.delivery(row)?.room))
            })
            .map_err(|e| match e {
                StorageError::InvalidGroupMessageId => error(409, "Request ID conflict"),
                _ => internal(e),
            })
    }

    pub(super) fn save_delivery(
        &self,
        d: &mut Delivery,
        replay: bool,
        request: Option<&Request>,
    ) -> RpcResult<bool> {
        let m = &mut d.room.message;
        if m.mentions
            .iter()
            .chain(&d.delegation_chain)
            .chain([&m.sender_id, &m.origin_node_id.0])
            .any(|s| self.redactor.redact_str(s) != *s)
        {
            return Err(invalid());
        }
        m.sender_name = self.redactor.redact_str(&m.sender_name);
        m.body_md = self.redactor.redact_str(&m.body_md);
        self.hub
            .storage
            .transaction(|tx| self.insert_delivery(tx, d, replay, request))
            .map_err(internal)
    }

    pub(super) fn insert_delivery(
        &self,
        tx: &rusqlite::Transaction<'_>,
        d: &mut Delivery,
        replay: bool,
        request: Option<&Request>,
    ) -> hitchd_storage::Result<bool> {
        let m = &mut d.room.message;
        let targets = json!({"mentions":m.mentions,"delegation_chain":d.delegation_chain,"forwarded":d.forwarded});
        let local = &m.origin_node_id == self.mesh.identity.node_id();
        if local
            && m.sender_kind == GroupSenderKind::Bot
            && !tx.prepare("SELECT 1 FROM bot_groups g JOIN bot_group_members b USING(group_id)
                WHERE g.group_id=? AND g.hold_id=? AND g.paused=? AND g.deleted=0 AND b.member_kind='bot'
                AND b.member_id=? AND b.bot_host_node_id=? AND b.deleted=0")?.exists(params![
                m.group_id.0,
                d.hold_id,
                d.held,
                m.sender_id,
                m.origin_node_id.0
            ])?
        {
            return Err(StorageError::InvalidGroupMessageId);
        }
        if local {
            // A caller-supplied UUID or a clock rollback must not slip behind a served cursor.
            let last = tx
                .query_row(
                    "SELECT created_at_ms, message_id FROM bot_group_messages WHERE group_id=? AND
                        origin_node_id=? ORDER BY created_at_ms DESC, message_id DESC LIMIT 1",
                    params![m.group_id.0, m.origin_node_id.0],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()?;
            if let Some((ms, id)) = last {
                m.created_at_ms = m.created_at_ms.max(ms + i64::from(id >= m.message_id.0));
            }
        }
        let inserted = tx.execute(
            "INSERT INTO bot_group_messages(message_id, group_id, sender_kind, sender_id, sender_name,
                body_md, mentions_json,
                reply_to_id, chain_depth, origin_node_id, created_at_ms, message_kind, root_id,
                root_node_id, hold_id, held, request_id, request_digest)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
            params![
                m.message_id.0,
                m.group_id.0,
                json!(m.sender_kind).as_str(),
                m.sender_id,
                m.sender_name,
                m.body_md,
                targets.to_string(),
                m.reply_to_id.as_ref().map(|id| &id.0),
                m.chain_depth,
                m.origin_node_id.0,
                m.created_at_ms,
                json!(d.room.message_kind).as_str(),
                d.room.root_id.as_ref().map(|id| &id.0),
                d.room.root_node_id.as_ref().map(|id| &id.0),
                d.hold_id,
                d.held,
                request.map(|r| &r.0),
                request.map(|r| &r.1)
            ],
        )? == 1;
        if replay {
            advance(
                tx,
                &m.origin_node_id,
                &m.group_id,
                &(m.created_at_ms, m.message_id.clone()),
            )?
        }
        if inserted {
            d.room.seq = tx.query_row(
                "SELECT seq FROM bot_group_messages WHERE message_id=?",
                [&m.message_id.0],
                |row| row.get(0),
            )?;
        }
        Ok(inserted)
    }

    pub(super) fn existing(&self, group: &GroupId, id: &GroupMessageId) -> RpcResult<RoomMessage> {
        self.hub
            .storage
            .transaction(|tx| {
                let mut q = tx.prepare(&format!("{SELECT} WHERE group_id=? AND message_id=?"))?;
                let mut rows = q.query(params![group.0, id.0])?;
                Ok(self
                    .delivery(rows.next()?.ok_or(StorageError::InvalidGroupMessageId)?)?
                    .room)
            })
            .map_err(storage_error)
    }

    pub(super) fn cursor(&self, peer: &NodeId, id: &GroupId) -> RpcResult<Option<Position>> {
        self.hub
            .storage
            .transaction(|tx| {
                Ok(tx
                    .query_row("SELECT created_at_ms, message_id FROM bot_group_sync_cursors WHERE peer_node_id=? AND
                        group_id=?", params![peer.0, id.0], |row| {
                        Ok((row.get(0)?, GroupMessageId(row.get(1)?)))
                    })
                    .optional()?)
            })
            .map_err(internal)
    }

    pub(super) fn advance_cursor(
        &self,
        peer: &NodeId,
        id: &GroupId,
        pos: &Position,
    ) -> RpcResult<()> {
        self.hub
            .storage
            .transaction(|tx| advance(tx, peer, id, pos))
            .map_err(internal)
    }

    pub(in crate::gateway) fn room_messages(
        &self,
        p: GroupListMessagesParams,
        caller: Option<&BotId>,
    ) -> RpcResult<Vec<RoomMessage>> {
        if p.since.is_some() && p.after_message_id.is_some() {
            return Err(invalid());
        }
        Ok(self
            .page(
                GroupSyncSinceParams {
                    group_id: p.group_id,
                    after_message_id: p.after_message_id,
                    limit: p.limit,
                },
                None,
                p.since,
                caller,
            )?
            .public()
            .messages)
    }
    pub(in crate::gateway) fn group_page(
        &self,
        p: GroupSyncSinceParams,
        peer: Option<&NodeId>,
    ) -> RpcResult<Page> {
        if let Some(node) = peer {
            self.require_group_peer(node)?;
        }
        self.page(p, peer.map(|_| self.mesh.identity.node_id()), None, None)
    }

    fn page(
        &self,
        p: GroupSyncSinceParams,
        origin: Option<&NodeId>,
        since: Option<u64>,
        caller: Option<&BotId>,
    ) -> RpcResult<Page> {
        let limit = p.limit.unwrap_or(PAGE).clamp(1, 100) as usize;
        let origin = origin.map(|id| &id.0);
        self.hub
            .storage
            .transaction(|tx| {
                if !tx.prepare("SELECT 1 FROM bot_groups WHERE group_id=? AND deleted=0")?.exists([&p.group_id.0])? {
                    return Ok(None);
                }
                if let Some(bot) = caller
                    && !tx.prepare("SELECT 1 FROM bot_group_members m JOIN bots b ON b.bot_id=m.member_id AND b.host_node_id=m.bot_host_node_id
                        WHERE m.group_id=? AND m.member_kind='bot' AND m.member_id=? AND m.bot_host_node_id=?
                        AND m.deleted=0 AND b.deleted=0")?.exists(params![p.group_id.0, bot.0, self.mesh.identity.node_id().0])? {
                    return Ok(None);
                }
                let (ms, id) = if let Some(id) = p.after_message_id {
                    let ms = tx
                        .query_row("SELECT created_at_ms FROM bot_group_messages WHERE group_id=? AND message_id=? AND (?3 IS
                            NULL OR origin_node_id=?3)", params![p.group_id.0, id.0, origin], |r| {
                            r.get::<_, i64>(0)
                        })
                        .optional()?
                        .ok_or(StorageError::InvalidGroupMessageId)?;
                    (ms, id.0)
                } else {
                    (i64::MIN, String::new())
                };
                let order = if since.is_some() {
                    "seq"
                } else {
                    "created_at_ms,message_id"
                };
                let mut messages = tx
                    .prepare(&format!("{SELECT} WHERE group_id=?1 AND (created_at_ms, message_id)>(?2,?3)
                        AND (?4 IS NULL OR origin_node_id=?4) AND seq>?5 ORDER BY {order} LIMIT ?6"))?
                    .query_and_then(
                        params![p.group_id.0, ms, id, origin, since.unwrap_or(0), limit + 1],
                        |r| self.delivery(r),
                    )?
                    .collect::<hitchd_storage::Result<Vec<_>>>()?;
                let has_more = messages.len() > limit;
                messages.truncate(limit);
                Ok(Some(Page { messages, has_more }))
            })
            .map_err(storage_error)?
            .ok_or_else(|| {
                if caller.is_some() {
                    error(403, "Group membership required")
                } else {
                    error(404, "Unknown group")
                }
            })
    }
}

fn storage_error(e: StorageError) -> JsonRpcError {
    match e {
        StorageError::InvalidGroupMessageId => invalid(),
        _ => internal(e),
    }
}
