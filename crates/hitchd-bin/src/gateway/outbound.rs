use super::{
    GatewayState, RpcResult,
    groups::BotWake,
    m5::DEFAULT_BOT_TOKEN_TTL_MS,
    rpc::{error, internal, invalid},
    tool_router::Target,
};
use async_trait::async_trait;
use hitchd_orchestrator::channels::{
    ChannelRegistry, DeliveryContext, DeliveryReceipt, OutboundChannelAdapter,
    OutboundChannelKind as Channel, OutboundMessage, OutboundTarget,
};
use hitchd_protocol::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

const MAX_TEXT_BYTES: usize = 16_384;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BotDm {
    recipient: BotId,
    #[serde(default)]
    message_kind: GroupMessageKind,
    #[serde(default)]
    root: Option<super::groups::Root>,
    text: String,
    chain_depth: u8,
    delegation_chain: Vec<String>,
}

impl BotDm {
    fn validate_chain(&self, sender: &BotId) -> RpcResult<()> {
        let chain = &self.delegation_chain;
        if self.chain_depth > 3
            || chain.len() != usize::from(self.chain_depth)
            || chain.last() != Some(&sender.0)
            || chain.contains(&self.recipient.0)
            || chain
                .iter()
                .enumerate()
                .any(|(i, id)| id.is_empty() || chain[..i].contains(id))
        {
            return Err(error(403, "Invalid or recursive bot delegation"));
        }
        Ok(())
    }
}

struct Builtin {
    state: Arc<GatewayState>,
    turn: TurnId,
    channel: Channel,
    message_kind: GroupMessageKind,
}

#[async_trait]
impl OutboundChannelAdapter for Builtin {
    fn channel_kind(&self) -> Channel {
        self.channel
    }

    async fn deliver(
        &self,
        ctx: &DeliveryContext,
        target_id: Option<&str>,
        msg: &OutboundMessage,
    ) -> Result<DeliveryReceipt, String> {
        let thread = ThreadId(ctx.thread_id.clone().unwrap());
        let source = self.state.thread(&thread).map_err(|_| "scope_denied")?;
        if self.state.active_turn(&source).as_ref() != Some(&self.turn) {
            return Err("no_active_turn".into());
        }
        let sender = BotId(ctx.sender_bot_id.clone());
        let id = || target_id.unwrap().to_owned();
        let result = match self.channel {
            Channel::UserDm => {
                // An explicit message to the owner has its own public identity.
                let turn = if super::groups::room_scope(&self.turn).is_some() {
                    TurnId(Uuid::new_v4().to_string())
                } else {
                    self.turn.clone()
                };
                self.state
                    .hub
                    .append(
                        &thread,
                        &turn,
                        ThreadEventKind::AssistantDelta,
                        &json!({"text":msg.text, "channel":"user_dm"}),
                    )
                    .map(|e| e.seq.to_string())
                    .map_err(internal)
            }
            Channel::Group => self
                .state
                .post_group_message(
                    GroupPostMessageParams {
                        group_id: GroupId(id()),
                        message_id: None,
                        request_id: None,
                        message_kind: Some(self.message_kind),
                        body_md: msg.text.clone(),
                        mentions: Some(msg.mentions.clone()),
                        reply_to_id: msg.reply_to.clone().map(GroupMessageId),
                    },
                    Some((&sender, &self.turn)),
                )
                .map(|m| m.message.message_id.0),
            Channel::BotDm => {
                self.state
                    .send_bot_dm(
                        &sender,
                        BotId(id()),
                        &self.turn,
                        &msg.text,
                        self.message_kind,
                    )
                    .await
            }
            Channel::External => unreachable!(),
        };
        let message_id = result.map_err(|err| {
            match err.code {
                403 => "scope_denied",
                404 => "unknown_target",
                -32602 => "invalid_arguments",
                _ => "delivery_failed",
            }
            .to_owned()
        })?;
        Ok(DeliveryReceipt::success(
            self.channel,
            None,
            Some(message_id),
        ))
    }
}

impl GatewayState {
    pub(super) async fn send_messages(
        self: &Arc<Self>,
        bot: &BotRecord,
        thread: &ThreadId,
        turn: TurnId,
        targets: Vec<Target>,
        text: String,
        (mentions, message_kind): (Vec<String>, GroupMessageKind),
    ) -> Result<Value, &'static str> {
        if targets.len() > hitchd_orchestrator::channels::MAX_DISPATCH_TARGETS
            || text.trim().is_empty()
            || text.len() > MAX_TEXT_BYTES
            || targets.iter().any(|t| {
                t.text.as_ref().is_some_and(|s| s.len() > MAX_TEXT_BYTES)
                    || (t.channel == Channel::UserDm && t.id.is_some())
            })
        {
            return Err("invalid_arguments");
        }
        let ctx = DeliveryContext {
            sender_bot_id: bot.bot_id.0.clone(),
            sender_bot_name: bot.name.clone(),
            origin_node_id: bot.host_node_id.0.clone(),
            thread_id: Some(thread.0.clone()),
            chain_depth: self
                .group_turns
                .lock()
                .unwrap()
                .get(&turn)
                .map_or(0, |c| u32::from(c.depth)),
        };
        let mut registry = ChannelRegistry::new(self.redactor.clone());
        for channel in [Channel::UserDm, Channel::Group, Channel::BotDm] {
            registry.register(Arc::new(Builtin {
                state: self.clone(),
                turn: turn.clone(),
                message_kind,
                channel,
            }));
        }
        let (targets, messages): (Vec<_>, Vec<_>) = targets
            .into_iter()
            .map(|t| {
                (
                    OutboundTarget {
                        channel: t.channel,
                        id: t.id,
                    },
                    OutboundMessage {
                        text: t.text.unwrap_or_else(|| text.clone()),
                        mentions: t.mentions.unwrap_or_else(|| mentions.clone()),
                        reply_to: t.reply_to.map(|id| id.0),
                    },
                )
            })
            .unzip();
        let report = registry
            .dispatch_each(&ctx, &targets, |i| &messages[i])
            .await
            .map_err(|_| "invalid_arguments")?;
        let mut result = json!(report);
        // Preserve the original single-owner receipt for existing tool clients.
        if let [receipt] = report.receipts.as_slice()
            && receipt.channel == Channel::UserDm
            && receipt.ok
        {
            result["delivered"] = json!("user_dm");
            result["seq"] = json!(receipt.message_id.as_ref().unwrap().parse::<u64>().unwrap());
        }
        Ok(result)
    }

    async fn send_bot_dm(
        self: &Arc<Self>,
        sender: &BotId,
        recipient: BotId,
        turn: &TurnId,
        text: &str,
        message_kind: GroupMessageKind,
    ) -> RpcResult<String> {
        let target = self
            .bots
            .get_bot(&recipient)
            .map_err(|_| invalid())?
            .ok_or_else(|| error(404, "Unknown bot"))?;
        let (chain_depth, delegation_chain) = self.next_bot_hop(sender, turn)?;
        let dm = BotDm {
            root: self
                .group_turns
                .lock()
                .unwrap()
                .get(turn)
                .and_then(|t| t.root.clone()),
            message_kind,
            delegation_chain,
            recipient,
            text: text.into(),
            chain_depth,
        };
        dm.validate_chain(sender)?;
        let local = self.mesh.identity.node_id();
        let reply = if &target.host_node_id == local {
            self.receive_bot_dm(local, sender, dm)?
        } else {
            let token = self.issue_bot_token(sender, None, DEFAULT_BOT_TOKEN_TTL_MS)?;
            if !token.visible_nodes.contains(&target.host_node_id) {
                return Err(error(403, "Bot host outside scope"));
            }
            self.dispatch_bot_frame(
                &target.host_node_id,
                json!({"bot_id":sender,"token":token,"bot_dm":dm}),
            )
            .await?
        };
        serde_json::from_value(reply).map_err(|_| invalid())
    }

    pub(super) fn receive_bot_dm(
        self: &Arc<Self>,
        origin: &NodeId,
        sender: &BotId,
        dm: BotDm,
    ) -> RpcResult<Value> {
        self.require_bots()?;
        if dm.text.trim().is_empty() || dm.text.len() > MAX_TEXT_BYTES {
            return Err(invalid());
        }
        dm.validate_chain(sender)?;
        let denied = || error(403, "Invalid Bot DM scope");
        let source = self
            .bots
            .get_bot(sender)
            .map_err(|_| denied())?
            .ok_or_else(denied)?;
        let target = self
            .bots
            .get_bot(&dm.recipient)
            .map_err(|_| denied())?
            .ok_or_else(denied)?;
        let thread_id = target.home_thread_id.ok_or_else(denied)?;
        let local = self.mesh.identity.node_id();
        let thread = self.thread(&thread_id)?;
        if sender == &dm.recipient
            || &source.host_node_id != origin
            || &target.host_node_id != local
            || &thread.origin_node_id != local
            || thread.thread_kind != ThreadKind::BotHome
            || thread.bot_id.as_ref() != Some(&dm.recipient)
            || (origin != local
                && (!source.visible_nodes.contains(local)
                    || !target.visible_nodes.contains(origin)))
        {
            return Err(denied());
        }
        let turn = dm.root.as_ref().map_or_else(
            || TurnId(Uuid::new_v4().to_string()),
            |root| {
                TurnId(format!(
                    "room_dm-{}_{}",
                    hex::encode(&root.group_id.0),
                    Uuid::new_v4()
                ))
            },
        );
        let event_thread = self.hub.turn_thread(&thread, &turn).map_err(internal)?;
        let event = self.hub.append(&event_thread,&turn,ThreadEventKind::UserMessage,
            &json!({"channel":"bot_dm","message_kind":dm.message_kind,"sender_id":sender,"chain_depth":dm.chain_depth,"delegation_chain":dm.delegation_chain,"text":self.redactor.redact_str(&dm.text)}))
            .map_err(internal)?;
        if dm.message_kind == GroupMessageKind::Status {
            return Ok(json!(turn));
        }
        self.schedule_bot_wake(
            dm.recipient,
            BotWake::Direct(
                Box::new(event),
                dm.chain_depth,
                dm.delegation_chain,
                dm.root,
            ),
        );
        Ok(json!(turn))
    }
}

#[test]
fn delegation_chain_has_exact_depth_and_authenticated_tail() {
    let sender = BotId("c".into());
    let check = |chain: &[&str], depth, target: &str| {
        BotDm {
            recipient: BotId(target.into()),
            root: None,
            message_kind: GroupMessageKind::Message,
            text: "question".into(),
            chain_depth: depth,
            delegation_chain: chain.iter().map(|s| s.to_string()).collect(),
        }
        .validate_chain(&sender)
    };
    check(&["a", "b", "c"], 3, "d").unwrap();
    for (chain, depth, target) in [
        (&["x", "a", "b", "c"][..], 4, "d"),
        (&["b", "c"], 3, "d"),
        (&["b", "b", "c"], 3, "d"),
        (&["a", "b", "c"], 3, "a"),
        (&["a", "b"], 2, "d"),
        (&[], 0, "d"),
    ] {
        assert_eq!(check(chain, depth, target).unwrap_err().code, 403);
    }
}
