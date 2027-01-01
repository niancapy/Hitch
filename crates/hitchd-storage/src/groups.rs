//! Oplog owns metadata writes. Only the first durable insert may trigger delivery.
use super::{Result, Storage, StorageError, threads::label};
use hitchd_protocol::*;
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Authenticated Mesh delivery only. Local RPC and UI events expose the message alone.
#[derive(Clone, Serialize, Deserialize)]
pub struct GroupDelivery {
    #[serde(flatten)]
    pub message: BotGroupMessage,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub delegation_chain: Vec<String>,
}

#[derive(Serialize, Deserialize)]
pub struct GroupDeliveryPage {
    pub messages: Vec<GroupDelivery>,
    pub has_more: bool,
}

impl From<GroupDeliveryPage> for GroupSyncSinceResult {
    fn from(page: GroupDeliveryPage) -> Self {
        Self {
            messages: page.messages.into_iter().map(|d| d.message).collect(),
            has_more: page.has_more,
        }
    }
}

// Older rows stored only the mention list. Multi-hop deliveries also need the
// authenticated ancestry so a replay cannot reset the private delegation budget.
#[derive(Deserialize)]
#[serde(untagged)]
enum GroupTargets {
    Mentions(Vec<String>),
    Routed {
        mentions: Vec<String>,
        delegation_chain: Vec<String>,
    },
}

const MESSAGES: &str = "SELECT message_id,group_id,sender_kind,sender_id,sender_name,
    body_md,mentions_json,reply_to_id,chain_depth,origin_node_id,created_at_ms
    FROM bot_group_messages";

impl Storage {
    pub fn group_turn_reply(&self, thread: &ThreadId, turn: &TurnId) -> Result<Option<String>> {
        Ok(self.db()?.query_row(
            "SELECT json_extract(payload_json,'$.final_text') FROM thread_events
             WHERE thread_id=?1 AND turn_id=?2 AND event_kind='turn_completed' ORDER BY seq DESC LIMIT 1",
            params![thread.0,turn.0],|r|r.get(0),
        ).optional()?)
    }

    pub fn list_groups(&self, group: Option<&GroupId>) -> Result<Vec<BotGroupRecord>> {
        let db = self.db()?;
        let mut groups = db.prepare(
            "SELECT group_id,name,description,created_at_ms,last_hlc_key FROM bot_groups
             WHERE deleted=0 AND (?1 IS NULL OR group_id=?1) ORDER BY created_at_ms,group_id",
        )?;
        let mut members = db.prepare(
            "SELECT member_kind,member_id,bot_host_node_id,muted,joined_at_ms,last_hlc_key
             FROM bot_group_members WHERE group_id=?1 AND deleted=0 ORDER BY member_kind,member_id",
        )?;
        let mut result = groups
            .query_map([group.map(|g| &g.0)], |row| {
                Ok(BotGroupRecord {
                    group_id: GroupId(row.get(0)?),
                    name: self.redactor.redact_str(&row.get::<_, String>(1)?),
                    description: self.redactor.redact_str(&row.get::<_, String>(2)?),
                    created_at_ms: row.get(3)?,
                    last_hlc_key: row.get(4)?,
                    deleted: false,
                    members: Vec::new(),
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for group in &mut result {
            group.members = members
                .query_and_then([&group.group_id.0], |r| -> Result<_> {
                    Ok(BotGroupMember {
                        group_id: group.group_id.clone(),
                        member_kind: serde_json::from_value(Value::String(r.get(0)?))?,
                        member_id: r.get(1)?,
                        bot_host_node_id: r.get::<_, Option<String>>(2)?.map(NodeId),
                        muted: r.get(3)?,
                        joined_at_ms: r.get(4)?,
                        last_hlc_key: r.get(5)?,
                        deleted: false,
                    })
                })?
                .collect::<Result<_>>()?;
        }
        Ok(result)
    }

    fn group_delivery(&self, row: &Row<'_>) -> Result<GroupDelivery> {
        let (mentions, delegation_chain) = match serde_json::from_str(&row.get::<_, String>(6)?)? {
            GroupTargets::Mentions(mentions) => (mentions, Vec::new()),
            GroupTargets::Routed {
                mentions,
                delegation_chain,
            } => (mentions, delegation_chain),
        };
        let message = BotGroupMessage {
            message_id: GroupMessageId(row.get(0)?),
            group_id: GroupId(row.get(1)?),
            sender_kind: serde_json::from_value(Value::String(row.get(2)?))?,
            sender_id: row.get(3)?,
            sender_name: self.redactor.redact_str(&row.get::<_, String>(4)?),
            body_md: self.redactor.redact_str(&row.get::<_, String>(5)?),
            mentions,
            reply_to_id: row.get::<_, Option<String>>(7)?.map(GroupMessageId),
            chain_depth: row.get(8)?,
            origin_node_id: NodeId(row.get(9)?),
            created_at_ms: row.get(10)?,
        };
        Ok(GroupDelivery {
            message,
            delegation_chain,
        })
    }

    pub fn group_message_exists(&self, group: &GroupId, id: &GroupMessageId) -> Result<bool> {
        Ok(self.db()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM bot_group_messages WHERE group_id=?1 AND message_id=?2)",
            params![group.0, id.0],
            |row| row.get(0),
        )?)
    }

    pub fn removed_group_bot_host(&self, msg: &BotGroupMessage) -> Result<bool> {
        Ok(self.db()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM bot_group_members WHERE group_id=?1 AND member_kind='bot'
             AND member_id=?2 AND bot_host_node_id=?3 AND deleted=1)",
            params![msg.group_id.0, msg.sender_id, msg.origin_node_id.0],
            |row| row.get(0),
        )?)
    }

    /// Replace a retry with the original receipt, never the uncommitted input.
    pub fn insert_group_message(&self, msg: &mut BotGroupMessage) -> Result<bool> {
        self.insert_group_delivery(msg, &[])
    }

    pub fn insert_group_delivery(
        &self,
        msg: &mut BotGroupMessage,
        chain: &[String],
    ) -> Result<bool> {
        if msg
            .mentions
            .iter()
            .chain(chain)
            .chain([&msg.sender_id, &msg.origin_node_id.0])
            .any(|v| self.redactor.sensitive_identifier(v))
        {
            return Err(StorageError::SensitiveIdentifier);
        }
        msg.body_md = self.redactor.redact_str(&msg.body_md);
        msg.sender_name = self.redactor.redact_str(&msg.sender_name);
        let targets = if chain.len() > 1 {
            serde_json::to_string(
                &serde_json::json!({"mentions":msg.mentions,"delegation_chain":chain}),
            )?
        } else {
            serde_json::to_string(&msg.mentions)?
        };
        let db = self.db()?;
        let inserted = db.execute(
            "INSERT OR IGNORE INTO bot_group_messages(message_id,group_id,sender_kind,sender_id,sender_name,
             body_md,mentions_json,reply_to_id,chain_depth,origin_node_id,created_at_ms)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![msg.message_id.0,msg.group_id.0,label(msg.sender_kind)?,msg.sender_id,msg.sender_name,
            msg.body_md,targets,msg.reply_to_id.as_ref().map(|id|&id.0),
            msg.chain_depth,msg.origin_node_id.0,msg.created_at_ms],
        )?;
        if inserted == 0 {
            let mut query =
                db.prepare(&format!("{MESSAGES} WHERE group_id=?1 AND message_id=?2"))?;
            let mut rows = query.query(params![msg.group_id.0, msg.message_id.0])?;
            *msg = self
                .group_delivery(rows.next()?.ok_or(StorageError::InvalidGroupMessageId)?)?
                .message;
        }
        Ok(inserted == 1)
    }

    /// A mesh peer serves only messages it originated, so a relay cannot assert another sender.
    pub fn group_messages_since(
        &self,
        group: &GroupId,
        after: Option<&GroupMessageId>,
        limit: u32,
        origin: Option<&NodeId>,
    ) -> Result<GroupSyncSinceResult> {
        self.group_deliveries_since(group, after, limit, origin)
            .map(Into::into)
    }

    pub fn group_deliveries_since(
        &self,
        group: &GroupId,
        after: Option<&GroupMessageId>,
        limit: u32,
        origin: Option<&NodeId>,
    ) -> Result<GroupDeliveryPage> {
        let limit = limit.clamp(1, 100) as usize;
        let db = self.db()?;
        let origin = origin.map(|id| &id.0);
        let (ms, id) = if let Some(after) = after {
            let ms = db
                .query_row(
                    "SELECT created_at_ms FROM bot_group_messages
                WHERE group_id=?1 AND message_id=?2 AND (?3 IS NULL OR origin_node_id=?3)",
                    params![group.0, after.0, origin],
                    |r| r.get::<_, i64>(0),
                )
                .map_err(|e| match e {
                    rusqlite::Error::QueryReturnedNoRows => StorageError::InvalidGroupMessageId,
                    other => other.into(),
                })?;
            (ms, after.0.as_str())
        } else {
            (i64::MIN, "")
        };
        let mut query = db.prepare(&format!(
            "{MESSAGES} WHERE group_id=?1
            AND (created_at_ms,message_id)>(?2,?3) AND (?4 IS NULL OR origin_node_id=?4)
            ORDER BY created_at_ms ASC,message_id ASC LIMIT ?5"
        ))?;
        let mut messages = query
            .query_and_then(params![group.0, ms, id, origin, limit + 1], |r| {
                self.group_delivery(r)
            })?
            .collect::<Result<Vec<_>>>()?;
        let has_more = messages.len() > limit;
        messages.truncate(limit);
        Ok(GroupDeliveryPage { messages, has_more })
    }
}
