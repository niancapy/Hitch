//! Group metadata converges through the oplog. Messages use a separate, exclusive
//! (created_at_ms, message_id) cursor. Only the gateway assigns sender and depth.
use crate::{GroupId, GroupMessageId, NodeId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum GroupMemberKind {
    Human,
    Bot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum GroupSenderKind {
    Human,
    Bot,
    System,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotGroupRecord {
    pub group_id: GroupId,
    pub name: String,
    pub description: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    pub last_hlc_key: String,
    pub deleted: bool,
    pub members: Vec<BotGroupMember>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotGroupMember {
    pub group_id: GroupId,
    pub member_kind: GroupMemberKind,
    pub member_id: String,
    pub bot_host_node_id: Option<NodeId>,
    pub muted: bool,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub joined_at_ms: i64,
    pub last_hlc_key: String,
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotGroupMessage {
    pub message_id: GroupMessageId,
    pub group_id: GroupId,
    pub sender_kind: GroupSenderKind,
    pub sender_id: String,
    pub sender_name: String,
    pub body_md: String,
    pub mentions: Vec<String>,
    pub reply_to_id: Option<GroupMessageId>,
    pub chain_depth: u8,
    pub origin_node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupCreateParams {
    pub name: String,
    #[ts(optional)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupListParams {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupAddMemberParams {
    pub group_id: GroupId,
    pub member_kind: GroupMemberKind,
    pub member_id: String,
    #[ts(optional)]
    pub bot_host_node_id: Option<NodeId>,
    #[ts(optional)]
    pub muted: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupRemoveMemberParams {
    pub group_id: GroupId,
    pub member_kind: GroupMemberKind,
    pub member_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct GroupPostMessageParams {
    pub group_id: GroupId,
    #[ts(optional)]
    pub message_id: Option<GroupMessageId>,
    pub body_md: String,
    #[ts(optional)]
    pub mentions: Option<Vec<String>>,
    #[ts(optional)]
    pub reply_to_id: Option<GroupMessageId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupListMessagesParams {
    pub group_id: GroupId,
    #[ts(optional)]
    pub after_message_id: Option<GroupMessageId>,
    #[ts(optional)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupSyncSinceParams {
    pub group_id: GroupId,
    #[ts(optional)]
    pub after_message_id: Option<GroupMessageId>,
    #[ts(optional)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupSyncSinceResult {
    pub messages: Vec<BotGroupMessage>,
    pub has_more: bool,
}
