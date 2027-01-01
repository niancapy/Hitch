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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum GroupReplyMode {
    Mentions,
    #[default]
    All,
    DefaultBot,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum GroupMessageKind {
    #[default]
    Message,
    Question,
    Handoff,
    Status,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RoomMember {
    #[serde(flatten)]
    pub member: BotGroupMember,
    pub slug: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RoomRecord {
    pub group_id: GroupId,
    pub name: String,
    pub description: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    pub last_hlc_key: String,
    pub deleted: bool,
    pub members: Vec<RoomMember>,
    #[serde(default)]
    pub reply_mode: GroupReplyMode,
    pub default_bot_id: Option<String>,
    #[serde(default = "default_turns")]
    pub max_root_turns: u32,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub hold_id: String,
}

fn default_turns() -> u32 {
    12
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RoomMessage {
    #[serde(flatten)]
    pub message: BotGroupMessage,
    #[serde(default)]
    pub message_kind: GroupMessageKind,
    #[serde(default, with = "crate::safe_int")]
    #[ts(type = "number")]
    pub seq: u64,
    pub root_id: Option<GroupMessageId>,
    pub root_node_id: Option<NodeId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RoomPage {
    pub messages: Vec<RoomMessage>,
    pub has_more: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupCreateParams {
    pub name: String,
    #[ts(optional)]
    pub description: Option<String>,
    #[ts(optional)]
    pub members: Option<Vec<String>>,
    #[ts(optional)]
    pub bot_id: Option<String>,
    #[ts(optional)]
    pub slug: Option<String>,
    #[ts(optional)]
    pub reply_mode: Option<GroupReplyMode>,
    #[ts(optional)]
    pub default_bot_id: Option<String>,
    #[ts(optional)]
    pub max_root_turns: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupListParams {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupGetParams {
    pub group_id: GroupId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupUpdateParams {
    pub group_id: GroupId,
    #[ts(optional)]
    pub name: Option<String>,
    #[ts(optional)]
    pub description: Option<String>,
    #[ts(optional)]
    pub reply_mode: Option<GroupReplyMode>,
    #[ts(optional)]
    pub default_bot_id: Option<String>,
    #[ts(optional)]
    pub max_root_turns: Option<u32>,
    #[ts(optional)]
    pub paused: Option<bool>,
    #[ts(optional)]
    pub expected_last_hlc_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupDeleteParams {
    pub group_id: GroupId,
    #[ts(optional)]
    pub expected_last_hlc_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupSetMemberMutedParams {
    pub group_id: GroupId,
    #[ts(optional)]
    pub bot_id: Option<String>,
    #[ts(optional)]
    pub slug: Option<String>,
    pub muted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupAddMemberParams {
    pub group_id: GroupId,
    #[ts(optional)]
    pub bot_id: Option<String>,
    #[ts(optional)]
    pub slug: Option<String>,
    #[ts(optional)]
    pub member_kind: Option<GroupMemberKind>,
    #[ts(optional)]
    pub member_id: Option<String>,
    #[ts(optional)]
    pub bot_host_node_id: Option<NodeId>,
    #[ts(optional)]
    pub muted: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupRemoveMemberParams {
    pub group_id: GroupId,
    #[ts(optional)]
    pub bot_id: Option<String>,
    #[ts(optional)]
    pub slug: Option<String>,
    #[ts(optional)]
    pub member_kind: Option<GroupMemberKind>,
    #[ts(optional)]
    pub member_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct GroupPostMessageParams {
    pub group_id: GroupId,
    #[ts(optional)]
    pub message_id: Option<GroupMessageId>,
    pub body_md: String,
    #[ts(optional)]
    pub message_kind: Option<GroupMessageKind>,
    #[ts(optional)]
    pub request_id: Option<String>,
    #[ts(optional)]
    pub mentions: Option<Vec<String>>,
    #[ts(optional)]
    pub reply_to_id: Option<GroupMessageId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct GroupListMessagesParams {
    #[serde(default, with = "crate::safe_int")]
    #[ts(optional, type = "number")]
    pub since: Option<u64>,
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
