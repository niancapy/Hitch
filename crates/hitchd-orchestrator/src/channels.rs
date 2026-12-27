//! Thin outbound delivery primitives (`OutboundChannelAdapter` + `ChannelRegistry`).
//!
//! Keeps bot delivery composable (single / dual / multi-target in one turn) while enforcing
//! central secret redaction, target deduplication, target validation, and graceful per-target
//! error isolation for unconfigured external channels.

use async_trait::async_trait;
use hitchd_storage::SecretRedactor;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::sync::Arc;
use thiserror::Error;

/// Maximum number of targets accepted in a single [`ChannelRegistry::dispatch`] call.
pub const MAX_DISPATCH_TARGETS: usize = 16;

/// Supported outbound delivery channel categories.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboundChannelKind {
    /// Direct message to the human owner's home thread for the sender bot.
    UserDm,
    /// Cross-device bot group chat channel.
    Group,
    /// Direct message routed to another bot's host node.
    BotDm,
    /// Extensible external connector (e.g. `feishu:oc_xxx`, Slack, Telegram, Webhook).
    External,
}

impl OutboundChannelKind {
    /// Canonical wire name matching the JSON `snake_case` representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UserDm => "user_dm",
            Self::Group => "group",
            Self::BotDm => "bot_dm",
            Self::External => "external",
        }
    }

    /// Whether targets on this channel must carry a non-empty target identifier.
    pub const fn requires_target_id(self) -> bool {
        matches!(self, Self::Group | Self::BotDm | Self::External)
    }
}

impl fmt::Display for OutboundChannelKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One destination passed to `msg_send`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboundTarget {
    pub channel: OutboundChannelKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

impl OutboundTarget {
    pub fn user_dm() -> Self {
        Self {
            channel: OutboundChannelKind::UserDm,
            id: None,
        }
    }

    pub fn group(id: impl Into<String>) -> Self {
        Self {
            channel: OutboundChannelKind::Group,
            id: Some(id.into()),
        }
    }

    pub fn bot_dm(id: impl Into<String>) -> Self {
        Self {
            channel: OutboundChannelKind::BotDm,
            id: Some(id.into()),
        }
    }

    pub fn external(id: impl Into<String>) -> Self {
        Self {
            channel: OutboundChannelKind::External,
            id: Some(id.into()),
        }
    }
}

/// Outbound payload delivered to each target after central redaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboundMessage {
    pub text: String,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
}

/// Metadata identifying the bot turn initiating an outbound delivery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeliveryContext {
    pub sender_bot_id: String,
    pub sender_bot_name: String,
    pub origin_node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub chain_depth: u32,
}

/// Per-target delivery result returned to the caller / model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeliveryReceipt {
    pub channel: OutboundChannelKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl DeliveryReceipt {
    pub fn success(
        channel: OutboundChannelKind,
        target_id: Option<String>,
        message_id: Option<String>,
    ) -> Self {
        Self {
            channel,
            target_id,
            ok: true,
            message_id,
            error: None,
        }
    }

    pub fn failure(
        channel: OutboundChannelKind,
        target_id: Option<String>,
        error: impl Into<String>,
    ) -> Self {
        Self {
            channel,
            target_id,
            ok: false,
            message_id: None,
            error: Some(error.into()),
        }
    }
}

/// Aggregated report for a single-target or multi-target dispatch turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MultiDeliveryReport {
    pub receipts: Vec<DeliveryReceipt>,
    pub all_ok: bool,
}

/// Request-level validation errors rejected before attempting delivery.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ChannelDispatchError {
    #[error("targets must not be empty")]
    EmptyTargets,
    #[error("too many targets: {count} exceeds maximum {max}")]
    TooManyTargets { count: usize, max: usize },
    #[error("message text must not be empty")]
    EmptyMessage,
}

/// Thin adapter contract implemented by built-in and future external channels.
#[async_trait]
pub trait OutboundChannelAdapter: Send + Sync {
    fn channel_kind(&self) -> OutboundChannelKind;

    async fn deliver(
        &self,
        ctx: &DeliveryContext,
        target_id: Option<&str>,
        msg: &OutboundMessage,
    ) -> Result<DeliveryReceipt, String>;
}

/// Central dispatcher routing redacted outbound messages across registered adapters.
#[derive(Clone, Default)]
pub struct ChannelRegistry {
    redactor: SecretRedactor,
    adapters: BTreeMap<OutboundChannelKind, Arc<dyn OutboundChannelAdapter>>,
}

impl fmt::Debug for ChannelRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChannelRegistry")
            .field(
                "channels",
                &self.adapters.keys().copied().collect::<Vec<_>>(),
            )
            .finish()
    }
}

impl ChannelRegistry {
    pub fn new(redactor: SecretRedactor) -> Self {
        Self {
            redactor,
            adapters: BTreeMap::new(),
        }
    }

    pub fn register(
        &mut self,
        adapter: Arc<dyn OutboundChannelAdapter>,
    ) -> Option<Arc<dyn OutboundChannelAdapter>> {
        self.adapters.insert(adapter.channel_kind(), adapter)
    }

    pub fn with_adapter(mut self, adapter: Arc<dyn OutboundChannelAdapter>) -> Self {
        self.register(adapter);
        self
    }

    pub fn has_channel(&self, kind: OutboundChannelKind) -> bool {
        self.adapters.contains_key(&kind)
    }

    pub fn registered_channels(&self) -> Vec<OutboundChannelKind> {
        self.adapters.keys().copied().collect()
    }

    pub fn redactor(&self) -> &SecretRedactor {
        &self.redactor
    }

    /// Dispatch one message to one or more targets in order.
    ///
    /// - Rejects empty target lists, oversized batches (`> MAX_DISPATCH_TARGETS`), and blank text.
    /// - Redacts `msg.text` via [`SecretRedactor`] once before invoking any adapter.
    /// - Deduplicates `(channel, normalized_id)` pairs while preserving order.
    /// - Isolates per-target validation, missing-adapter, and adapter errors into individual
    ///   [`DeliveryReceipt`] items without aborting remaining targets.
    pub async fn dispatch(
        &self,
        ctx: &DeliveryContext,
        targets: &[OutboundTarget],
        msg: &OutboundMessage,
    ) -> Result<MultiDeliveryReport, ChannelDispatchError> {
        self.dispatch_each(ctx, targets, |_| msg).await
    }

    /// Per-target bodies share the same validation, deduplication and redaction path.
    pub async fn dispatch_each<'a>(
        &self,
        ctx: &DeliveryContext,
        targets: &[OutboundTarget],
        message: impl Fn(usize) -> &'a OutboundMessage,
    ) -> Result<MultiDeliveryReport, ChannelDispatchError> {
        if targets.is_empty() {
            return Err(ChannelDispatchError::EmptyTargets);
        }
        if targets.len() > MAX_DISPATCH_TARGETS {
            return Err(ChannelDispatchError::TooManyTargets {
                count: targets.len(),
                max: MAX_DISPATCH_TARGETS,
            });
        }
        if (0..targets.len()).any(|i| message(i).text.trim().is_empty()) {
            return Err(ChannelDispatchError::EmptyMessage);
        }

        let mut seen = HashSet::with_capacity(targets.len());
        let mut receipts = Vec::with_capacity(targets.len());

        for (index, target) in targets.iter().enumerate() {
            let normalized_id = target
                .id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_owned);

            let dedup_key = (target.channel, normalized_id.clone());
            if !seen.insert(dedup_key) {
                continue;
            }

            if target.channel.requires_target_id() && normalized_id.is_none() {
                receipts.push(DeliveryReceipt::failure(
                    target.channel,
                    None,
                    "invalid_target_id",
                ));
                continue;
            }

            let Some(adapter) = self.adapters.get(&target.channel) else {
                receipts.push(DeliveryReceipt::failure(
                    target.channel,
                    normalized_id,
                    format!("channel_not_configured: {}", target.channel.as_str()),
                ));
                continue;
            };

            let mut redacted_msg = message(index).clone();
            redacted_msg.text = self.redactor.redact_str(&redacted_msg.text);
            match adapter
                .deliver(ctx, normalized_id.as_deref(), &redacted_msg)
                .await
            {
                Ok(mut receipt) => {
                    receipt.channel = target.channel;
                    if receipt.target_id.is_none() {
                        receipt.target_id = normalized_id;
                    }
                    if let Some(err) = receipt.error.as_deref() {
                        receipt.error = Some(self.redactor.redact_str(err));
                    } else if !receipt.ok {
                        receipt.error = Some("delivery_failed".into());
                    }
                    receipts.push(receipt);
                }
                Err(err) => {
                    receipts.push(DeliveryReceipt::failure(
                        target.channel,
                        normalized_id,
                        self.redactor.redact_str(&err),
                    ));
                }
            }
        }

        let all_ok = !receipts.is_empty() && receipts.iter().all(|receipt| receipt.ok);
        Ok(MultiDeliveryReport { receipts, all_ok })
    }
}
