//! Hitch v2.2 Lody resilience, thread message queue, ACP capability cache, and Bot mind Git contracts.
use crate::{BotId, NodeId, ProfileId, ThreadId, TurnId};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;
use std::str::FromStr;
use ts_rs::TS;

pub const MAX_QUEUED_MESSAGE_ID_LEN: usize = 128;

fn validate_queued_message_id(value: &str) -> Result<(), &'static str> {
    if value.is_empty() {
        return Err("queued message id must not be empty");
    }
    if value.len() > MAX_QUEUED_MESSAGE_ID_LEN {
        return Err("queued message id exceeds maximum length of 128 bytes");
    }
    if value.trim() != value {
        return Err("queued message id must not have leading or trailing whitespace");
    }
    if value.chars().any(char::is_control) {
        return Err("queued message id must not contain control characters");
    }
    Ok(())
}

// ============================================================================
// 1. Interrupted Turn Continuation
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TurnContinuationStatus {
    Pending,
    Dispatched,
    Cancelled,
    Exhausted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TurnContinuationRecord {
    pub thread_id: ThreadId,
    pub interrupted_turn_id: TurnId,
    #[serde(default)]
    pub continuation_turn_id: Option<TurnId>,
    pub attempt_count: u32,
    pub status: TurnContinuationStatus,
    #[serde(default)]
    pub cancel_reason: Option<String>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TurnContinuationListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub thread_id: Option<ThreadId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TurnContinuationListResult {
    pub continuations: Vec<TurnContinuationRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TurnContinuationCancelParams {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TurnContinuationCancelResult {
    pub cancelled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TurnContinuationUpdatedNotification {
    pub record: TurnContinuationRecord,
    pub reason: String,
}

// ============================================================================
// 2. Thread Message Queue (Frozen Config + In-Place Editable)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, TS)]
pub struct QueuedMessageId(pub String);

impl QueuedMessageId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let value = value.into();
        validate_queued_message_id(&value)?;
        Ok(Self(value))
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        validate_queued_message_id(&self.0)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for QueuedMessageId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for QueuedMessageId {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::new(s)
    }
}

impl TryFrom<String> for QueuedMessageId {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl Serialize for QueuedMessageId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.validate().map_err(serde::ser::Error::custom)?;
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for QueuedMessageId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Self::new(value).map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct QueuedMessageConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent_slot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profile_id: Option<ProfileId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "queued_permission_mode"
    )]
    #[ts(optional)]
    pub permission_mode: Option<String>,
}

// The gateway validates free-form overrides, including blank values.
fn queued_permission_mode<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let mode = Option::<String>::deserialize(d)?;
    Ok(match mode.as_deref() {
        Some("read_only") => Some("ask".into()),
        _ => mode,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum QueuedMessageStatus {
    Queued,
    Dispatched,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct QueuedMessage {
    pub queue_id: QueuedMessageId,
    pub thread_id: ThreadId,
    pub position: u32,
    pub text: String,
    #[serde(default)]
    pub frozen_config: QueuedMessageConfig,
    #[serde(default)]
    pub attachments: Vec<String>,
    pub status: QueuedMessageStatus,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ThreadQueueListParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ThreadQueueListResult {
    pub thread_id: ThreadId,
    pub items: Vec<QueuedMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ThreadQueueEnqueueParams {
    pub thread_id: ThreadId,
    pub text: String,
    #[serde(default)]
    pub frozen_config: QueuedMessageConfig,
    #[serde(default)]
    pub attachments: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ThreadQueueEnqueueResult {
    pub item: QueuedMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ThreadQueueEditParams {
    pub thread_id: ThreadId,
    pub queue_id: QueuedMessageId,
    pub text: String,
    #[serde(default)]
    pub frozen_config: QueuedMessageConfig,
    #[serde(default)]
    pub attachments: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ThreadQueueEditResult {
    pub item: QueuedMessage,
    pub changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ThreadQueueRemoveParams {
    pub thread_id: ThreadId,
    pub queue_id: QueuedMessageId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ThreadQueueRemoveResult {
    pub removed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum QueueUpdatedReason {
    Enqueued,
    Edited,
    Removed,
    Dispatched,
    Cancelled,
    Snapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct QueueUpdatedNotification {
    pub thread_id: ThreadId,
    pub reason: QueueUpdatedReason,
    pub items: Vec<QueuedMessage>,
}

// ============================================================================
// 3. ACP Capability Cache
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityAuthority {
    Authoritative,
    Degraded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "StoredAgentCapability")]
pub struct CachedAgentCapability {
    pub adapter_slot: String,
    pub capability_source_version: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub modes: Vec<String>,
    pub has_model_select: bool,
    pub authority: CapabilityAuthority,
    #[serde(default)]
    pub stale_reason: Option<String>,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub probed_at_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct AgentCapabilitiesRefreshParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub adapter_slot: Option<String>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default)]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
    pub source: String,
    pub reasoning_efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub context_window: Option<u32>,
}

/// Keep the SQLite row and the legacy string IDs compatible with older daemons.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "CachedAgentCapability")]
pub struct AgentCapability {
    #[serde(flatten)]
    pub cached: CachedAgentCapability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model_info: Option<Vec<ModelInfo>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reasoning_efforts: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_effort: Option<String>,
}

impl std::ops::Deref for AgentCapability {
    type Target = CachedAgentCapability;

    fn deref(&self) -> &Self::Target {
        &self.cached
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AgentCapabilitiesRefreshResult {
    pub entries: Vec<AgentCapability>,
    pub degraded_slots: Vec<String>,
}

// ============================================================================
// 4. Bot Mind Git History & Read-Only Isolation
// ============================================================================

#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS,
)]
#[serde(rename_all = "snake_case")]
pub enum BotMindAccessMode {
    ReadWrite,
    #[default]
    ReadOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BotMindCommitSummary {
    pub commit_oid: String,
    pub message: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub timestamp_ms: i64,
    #[serde(default)]
    pub changed_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotMindHistoryParams {
    pub bot_id: BotId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BotMindHistoryResult {
    pub bot_id: BotId,
    pub session_frozen: bool,
    pub commits: Vec<BotMindCommitSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct BotMindRollbackParams {
    pub bot_id: BotId,
    pub commit_oid: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BotMindRollbackResult {
    pub bot_id: BotId,
    pub rolled_back_to: String,
    pub new_commit_oid: String,
    pub session_frozen: bool,
}
