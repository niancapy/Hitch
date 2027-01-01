//! Metadata is HLC replicated. Group messages travel directly from the authoring
//! node, live or via the same authenticated origin on reconnect. SQLite dedupes
//! the two paths before any notification, model turn or further fanout.
use super::{
    GatewayState, RpcResult, now_ms,
    rpc::{encode, error, internal, invalid},
    runtime::PromptOverrides,
    workspace::Prompt,
};
use hitchd_acp::scheduling::is_whole_no_output_sentinel;
use hitchd_mesh::{relay::Route, transport::MeshFrame};
use hitchd_orchestrator::group_chat::{
    MAX_GROUP_BOT_CHAIN, decide_local_group_wakeups, group_prompt, group_reply,
};
use hitchd_protocol::*;
use hitchd_storage::{GroupDelivery, GroupDeliveryPage, StorageError};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::Arc};
use uuid::Uuid;

const PAGE: u32 = 64;

pub(super) struct BotChain {
    pub depth: u8,
    pub delegation_chain: Vec<String>,
    pub is_group: bool,
    pub decision: Option<ProposalId>,
}

pub(super) enum BotWake {
    Group(GroupDelivery),
    Direct(ThreadEvent, u8, Vec<String>),
}
pub(super) type SyncCursors = std::collections::HashMap<
    (NodeId, GroupId),
    Arc<tokio::sync::Mutex<Option<(i64, GroupMessageId)>>>,
>;

fn valid_id(id: &GroupMessageId) -> bool {
    Uuid::parse_str(&id.0).is_ok_and(|u| {
        u.get_version_num() == 7
            && u.get_variant() == uuid::Variant::RFC4122
            && u.to_string() == id.0
    })
}

fn member_host(group: &BotGroupRecord, id: &str, host: &NodeId) -> bool {
    group.members.iter().any(|m| {
        !m.deleted
            && m.member_kind == GroupMemberKind::Bot
            && m.member_id == id
            && m.bot_host_node_id.as_ref() == Some(host)
    })
}

impl GatewayState {
    fn require_group_peer(&self, node: &NodeId) -> RpcResult<()> {
        if self.mesh.peers.get_peer(node).map_err(internal)?.is_none() {
            return Err(error(403, "Trusted group peer required"));
        }
        Ok(())
    }

    pub(super) fn next_bot_hop(
        &self,
        sender: &BotId,
        turn: &TurnId,
    ) -> RpcResult<(u8, Vec<String>)> {
        let turns = self.group_turns.lock().unwrap();
        let parent = turns.get(turn);
        let depth = parent.map_or(0, |t| t.depth);
        if depth >= MAX_GROUP_BOT_CHAIN {
            return Err(error(409, "Group chain exhausted"));
        }
        let mut chain = parent
            .map(|t| t.delegation_chain.clone())
            .unwrap_or_default();
        chain.push(sender.0.clone());
        Ok((depth + 1, chain))
    }

    fn group(&self, id: &GroupId) -> RpcResult<BotGroupRecord> {
        self.hub
            .storage
            .list_groups(Some(id))
            .map_err(internal)?
            .pop()
            .ok_or_else(|| error(404, "Unknown group"))
    }

    pub(super) fn group_updated(&self, id: &GroupId) -> RpcResult<BotGroupRecord> {
        let group = self.group(id)?;
        let _ = self
            .group_updates
            .send(RpcEvent::GroupUpdated(group.clone()));
        Ok(group)
    }

    pub(super) fn dispatch_group(self: &Arc<Self>, call: RpcCall) -> RpcResult<Value> {
        match call {
            RpcCall::GroupCreate(p) => {
                let name = p.name.trim();
                if name.is_empty() {
                    return Err(invalid());
                }
                let id = GroupId(Uuid::now_v7().to_string());
                self.record_and_broadcast_op("bot_group",&id.0,"upsert",json!({
                    "name":name,"description":p.description.unwrap_or_default(),"created_at_ms":now_ms()
                }))?;
                encode(self.group_updated(&id)?)
            }
            RpcCall::GroupList(_) => encode(self.hub.storage.list_groups(None).map_err(internal)?),
            RpcCall::GroupAddMember(p) => {
                self.group(&p.group_id)?;
                let host = match p.member_kind {
                    GroupMemberKind::Bot => {
                        let bot = self
                            .hub
                            .storage
                            .get_bot(&BotId(p.member_id.clone()))
                            .map_err(internal)?
                            .ok_or_else(|| error(404, "Unknown bot"))?;
                        if p.bot_host_node_id
                            .as_ref()
                            .is_some_and(|id| id != &bot.host_node_id)
                        {
                            return Err(error(409, "Bot host changed"));
                        }
                        Some(bot.host_node_id)
                    }
                    GroupMemberKind::Human
                        if p.member_id == "owner" && p.bot_host_node_id.is_none() =>
                    {
                        None
                    }
                    _ => return Err(invalid()),
                };
                let key = serde_json::to_string(&(&p.group_id, p.member_kind, &p.member_id))
                    .map_err(internal)?;
                self.record_and_broadcast_op("bot_group_member",&key,"upsert",json!({
                    "group_id":p.group_id,"member_kind":p.member_kind,"member_id":p.member_id,
                    "bot_host_node_id":host,"joined_at_ms":now_ms(),"muted":p.muted.unwrap_or(false)
                }))?;
                encode(self.group_updated(&p.group_id)?)
            }
            RpcCall::GroupRemoveMember(p) => {
                self.group(&p.group_id)?;
                let key = serde_json::to_string(&(&p.group_id, p.member_kind, &p.member_id))
                    .map_err(internal)?;
                self.record_and_broadcast_op("bot_group_member", &key, "delete", json!(p))?;
                encode(self.group_updated(&p.group_id)?)
            }
            RpcCall::GroupPostMessage(p) => encode(self.post_group_message(p, None)?),
            RpcCall::GroupListMessages(p) => encode(
                GroupSyncSinceResult::from(self.group_page(
                    GroupSyncSinceParams {
                        group_id: p.group_id,
                        after_message_id: p.after_message_id,
                        limit: p.limit,
                    },
                    None,
                )?)
                .messages,
            ),
            RpcCall::GroupSyncSince(p) => {
                encode(GroupSyncSinceResult::from(self.group_page(p, None)?))
            }
            _ => Err(invalid()),
        }
    }

    pub(super) fn group_page(
        &self,
        p: GroupSyncSinceParams,
        peer: Option<&NodeId>,
    ) -> RpcResult<GroupDeliveryPage> {
        if let Some(node) = peer {
            self.require_group_peer(node)?;
        }
        self.group(&p.group_id)?;
        self.hub
            .storage
            .group_deliveries_since(
                &p.group_id,
                p.after_message_id.as_ref(),
                p.limit.unwrap_or(PAGE),
                peer.map(|_| self.mesh.identity.node_id()),
            )
            .map_err(|e| match e {
                StorageError::InvalidGroupMessageId => invalid(),
                other => internal(other),
            })
    }

    /// The caller supplies the authenticated BotHome turn, never a model-selected depth.
    pub(super) fn post_group_message(
        self: &Arc<Self>,
        p: GroupPostMessageParams,
        bot: Option<(&BotId, &TurnId)>,
    ) -> RpcResult<BotGroupMessage> {
        let group = self.group(&p.group_id)?;
        let local = self.mesh.identity.node_id();
        let (sender_kind, sender_id, sender_name, (chain_depth, delegation_chain)) = match bot {
            None => (
                GroupSenderKind::Human,
                "owner".to_owned(),
                "Owner".to_owned(),
                (0, Vec::new()),
            ),
            Some((id, turn)) => {
                let bot = self
                    .hub
                    .storage
                    .get_bot(id)
                    .map_err(internal)?
                    .ok_or_else(invalid)?;
                if &bot.host_node_id != local {
                    return Err(error(403, "Bot host changed"));
                }
                if !member_host(&group, &id.0, local) {
                    return Err(error(403, "Group membership required"));
                }
                (
                    GroupSenderKind::Bot,
                    id.0.clone(),
                    bot.name,
                    self.next_bot_hop(id, turn)?,
                )
            }
        };
        let msg = BotGroupMessage {
            group_id: p.group_id,
            message_id: p
                .message_id
                .unwrap_or_else(|| GroupMessageId(Uuid::now_v7().to_string())),
            sender_kind,
            sender_id,
            sender_name,
            chain_depth,
            body_md: p.body_md,
            mentions: p.mentions.unwrap_or_default(),
            reply_to_id: p.reply_to_id,
            origin_node_id: local.clone(),
            created_at_ms: now_ms(),
        };
        self.commit_group_message(
            &group,
            GroupDelivery {
                message: msg,
                delegation_chain,
            },
            false,
        )
    }

    fn commit_group_message(
        self: &Arc<Self>,
        group: &BotGroupRecord,
        mut delivery: GroupDelivery,
        replay: bool,
    ) -> RpcResult<BotGroupMessage> {
        let local = self.mesh.identity.node_id();
        if serde_json::to_vec(&delivery).map_err(internal)?.len() > 64 * 1024 {
            return Err(invalid());
        }
        let msg = &mut delivery.message;
        let chain = &mut delivery.delegation_chain;
        if !valid_id(&msg.message_id)
            || msg.group_id != group.group_id
            || msg.reply_to_id.as_ref().is_some_and(|id| !valid_id(id))
            || msg.body_md.trim().is_empty()
            || msg.created_at_ms < 0
        {
            return Err(invalid());
        }
        let inactive_sender = match msg.sender_kind {
            GroupSenderKind::Human if msg.sender_id == "owner" && msg.chain_depth == 0 => false,
            GroupSenderKind::Bot if (1..=MAX_GROUP_BOT_CHAIN).contains(&msg.chain_depth) => {
                !member_host(group, &msg.sender_id, &msg.origin_node_id)
            }
            _ => return Err(error(403, "Invalid group sender")),
        };
        // The first hop is fully determined by the authenticated group sender.
        if msg.chain_depth == 1 && chain.is_empty() {
            chain.push(msg.sender_id.clone());
        }
        let legacy = replay && msg.chain_depth > 1 && chain.is_empty();
        if !legacy
            && (chain.len() != usize::from(msg.chain_depth)
                || (msg.chain_depth > 0 && chain.last() != Some(&msg.sender_id))
                || chain.iter().any(String::is_empty))
        {
            return Err(error(403, "Invalid group delegation"));
        }
        if inactive_sender
            && (!replay
                || !self
                    .hub
                    .storage
                    .removed_group_bot_host(msg)
                    .map_err(internal)?)
        {
            return Err(error(403, "Invalid group sender"));
        }
        let peers = if &msg.origin_node_id == local {
            Some(self.mesh.peers.list_peers().map_err(internal)?)
        } else {
            None
        };
        let inserted = self
            .hub
            .storage
            .insert_group_delivery(msg, chain)
            .map_err(|e| match e {
                StorageError::InvalidGroupMessageId | StorageError::SensitiveIdentifier => {
                    invalid()
                }
                other => internal(other),
            })?;
        if !inserted || inactive_sender {
            return Ok(delivery.message);
        }
        let _ = self
            .group_updates
            .send(RpcEvent::GroupMessageReceived(msg.clone()));
        if let Some(peers) = peers {
            let payload = json!({"group_msg":delivery});
            let destinations: HashSet<_> = group
                .members
                .iter()
                .filter_map(|m| m.bot_host_node_id.as_ref())
                .chain(peers.iter().map(|p| &p.peer_node_id))
                .collect();
            for peer in destinations.into_iter().filter(|peer| *peer != local) {
                if self
                    .mesh
                    .router
                    .route_binary_stream(peer, MeshFrame::Event(payload.clone()))
                    .is_err()
                {
                    eprintln!("Group delivery deferred to sync");
                }
            }
        }
        // Legacy multi-hop history is readable but cannot prove a complete chain.
        if !legacy {
            for bot in decide_local_group_wakeups(local, &group.members, &delivery.message) {
                self.schedule_bot_wake(bot, BotWake::Group(delivery.clone()));
            }
        }
        Ok(delivery.message)
    }

    pub(super) fn receive_group_message(
        self: &Arc<Self>,
        route: Route,
        value: Value,
    ) -> RpcResult<()> {
        self.require_bots()?;
        if !(route.is_direct() || route.is_origin_verified()) {
            return Err(error(403, "Unverified group origin"));
        }
        let delivery: GroupDelivery = serde_json::from_value(value).map_err(|_| invalid())?;
        if delivery.message.origin_node_id != route.origin_node_id {
            return Err(error(403, "Group origin mismatch"));
        }
        self.require_group_peer(&route.origin_node_id)?;
        self.commit_group_message(&self.group(&delivery.message.group_id)?, delivery, false)?;
        Ok(())
    }

    pub(super) fn schedule_bot_wake(self: &Arc<Self>, id: BotId, wake: BotWake) {
        if !self.bots_enabled {
            return;
        }
        let state = self.clone();
        tokio::spawn(async move {
            if let Err(e) = state.wake_message_bot(id, wake).await {
                eprintln!("BotHome delivery turn failed ({})", e.code);
            }
        });
    }

    async fn wake_message_bot(self: &Arc<Self>, id: BotId, wake: BotWake) -> RpcResult<()> {
        let bot = self
            .hub
            .storage
            .get_bot(&id)
            .map_err(internal)?
            .ok_or_else(invalid)?;
        let thread_id = bot
            .home_thread_id
            .ok_or_else(|| error(409, "Bot has no home thread"))?;
        let local = self.mesh.identity.node_id();
        let thread = self.thread(&thread_id)?;
        if bot.host_node_id != *local
            || thread.origin_node_id != *local
            || thread.thread_kind != ThreadKind::BotHome
            || thread.bot_id.as_ref() != Some(&id)
        {
            return Err(error(403, "Invalid BotHome host"));
        }
        // A burst or a replay can deliver several messages for the same busy BotHome.
        let locked = loop {
            match self.try_lock_session_and_workspace(&thread, false) {
                Ok(locked) => break locked,
                Err(e)
                    if e.code == 409
                        && (e.message == "Thread busy"
                            || e.message
                                == format!("Workspace busy by thread {}", thread_id.0)) =>
                {
                    let session = self.sessions.lock().unwrap()[&thread_id].clone();
                    drop(session.endpoint.lock().await);
                }
                Err(e) => return Err(e),
            }
        };
        let current = self
            .hub
            .storage
            .get_bot(&id)
            .map_err(internal)?
            .ok_or_else(invalid)?;
        if current.host_node_id != *local
            || current.home_thread_id.as_ref() != Some(&thread_id)
            || match &wake {
                BotWake::Group(GroupDelivery { message: msg, .. }) => {
                    !decide_local_group_wakeups(local, &self.group(&msg.group_id)?.members, msg)
                        .contains(&id)
                }
                BotWake::Direct(event, ..) => event.thread_id != thread_id,
            }
        {
            return Ok(());
        }
        if current.sleep_status == BotSleepStatus::Sleeping {
            let awake = self.bots.wake_bot(&id, now_ms()).map_err(internal)?.bot;
            self.record_and_broadcast_op("bot", &id.0, "upsert", json!(awake))?;
            self.bots.publish_update(awake);
        }
        let session = locked.0.clone();
        let (turn, depth, prompt, mind_access_mode) = match &wake {
            BotWake::Group(GroupDelivery { message: msg, .. }) => (
                TurnId(Uuid::new_v4().to_string()),
                msg.chain_depth,
                Prompt::Text(group_prompt(msg)),
                if &msg.origin_node_id == local {
                    BotMindAccessMode::ReadWrite
                } else {
                    BotMindAccessMode::ReadOnly
                },
            ),
            BotWake::Direct(event, depth, _) => (
                event.turn_id.clone(),
                *depth,
                Prompt::StoredBotDm(format!("Bot direct message: {}", event.payload)),
                BotMindAccessMode::ReadOnly,
            ),
        };
        let overrides = PromptOverrides {
            turn_id: Some(turn.clone()),
            mind_access_mode,
            ..Default::default()
        };
        self.group_turns.lock().unwrap().insert(
            turn.clone(),
            BotChain {
                depth,
                delegation_chain: match &wake {
                    BotWake::Group(delivery) => delivery.delegation_chain.clone(),
                    BotWake::Direct(_, _, chain) => chain.clone(),
                },
                is_group: matches!(wake, BotWake::Group(_)),
                decision: None,
            },
        );
        let started = self
            .prompt_with_locked_overrides(thread_id.clone(), prompt, overrides, Some(locked))
            .await;
        if started.is_ok() {
            // The runtime releases this guard only after persisting the terminal event.
            drop(session.endpoint.lock().await);
        }
        let result = started.and_then(|_| {
            let BotWake::Group(GroupDelivery { message: msg, .. }) = wake else {
                return Ok(());
            };
            let Some(text) = self
                .hub
                .storage
                .group_turn_reply(&thread_id, &turn)
                .map_err(internal)?
            else {
                return Ok(());
            };
            if let Some(body) = group_reply(&text, is_whole_no_output_sentinel) {
                self.post_group_message(
                    GroupPostMessageParams {
                        group_id: msg.group_id,
                        message_id: None,
                        body_md: body.into(),
                        mentions: None,
                        reply_to_id: Some(msg.message_id),
                    },
                    Some((&id, &turn)),
                )?;
            }
            Ok(())
        });
        self.group_turns.lock().unwrap().remove(&turn);
        result
    }

    pub(super) fn sync_groups(self: &Arc<Self>) {
        let Ok(groups) = self.hub.storage.list_groups(None) else {
            eprintln!("Failed to load groups for sync");
            return;
        };
        if groups.is_empty() {
            return;
        }
        let Ok(peers) = self.mesh.peers.list_peers() else {
            eprintln!("Failed to load group sync peers");
            return;
        };
        for peer in peers {
            let peer = peer.peer_node_id;
            if self.mesh.router.route_to(&peer).is_err() {
                continue;
            }
            for group in &groups {
                let key = (peer.clone(), group.group_id.clone());
                let cursor = self
                    .group_sync
                    .lock()
                    .unwrap()
                    .entry(key)
                    .or_default()
                    .clone();
                let Ok(mut cursor) = cursor.try_lock_owned() else {
                    continue;
                };
                let state = self.clone();
                let peer = peer.clone();
                let id = group.group_id.clone();
                tokio::spawn(async move {
                    if let Err(err) = state.pull_group(&peer, &id, &mut cursor).await {
                        eprintln!("Group sync deferred ({})", err.code);
                    }
                });
            }
        }
    }

    async fn pull_group(
        self: &Arc<Self>,
        peer: &NodeId,
        id: &GroupId,
        after: &mut Option<(i64, GroupMessageId)>,
    ) -> RpcResult<()> {
        // Only ordered page receipts advance the cursor. A newer live event
        // must never move it past a gap from an earlier disconnect.
        loop {
            let p = GroupSyncSinceParams {
                group_id: id.clone(),
                after_message_id: after.as_ref().map(|(_, id)| id.clone()),
                limit: Some(PAGE),
            };
            let response = self
                .mesh
                .request(peer, JsonRpcId::Null, RpcCall::GroupSyncSince(p))
                .await?;
            let page: GroupDeliveryPage =
                serde_json::from_value(response).map_err(|_| invalid())?;
            if page.messages.len() > PAGE as usize || (page.has_more && page.messages.is_empty()) {
                return Err(invalid());
            }
            let group = self.group(id)?;
            for delivery in page.messages {
                let msg = &delivery.message;
                let position = (msg.created_at_ms, msg.message_id.clone());
                if &msg.origin_node_id != peer
                    || &msg.group_id != id
                    || after.as_ref().is_some_and(|prev| prev >= &position)
                {
                    return Err(invalid());
                }
                // Replays can predate a membership change. Only a new row needs authorization.
                if !self
                    .hub
                    .storage
                    .group_message_exists(id, &msg.message_id)
                    .map_err(internal)?
                    && let Err(err) = self.commit_group_message(&group, delivery, true)
                {
                    if !matches!(err.code, 403 | -32602) {
                        return Err(err);
                    }
                    eprintln!("Skipping rejected group history entry ({})", err.code);
                }
                *after = Some(position);
            }
            if !page.has_more {
                return Ok(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hitchd_acp::config::HitchHomePaths;
    use hitchd_mesh::ssh_bootstrap::RemotePeer;
    use tokio::time::{Duration, timeout};

    #[tokio::test]
    async fn group_chat_signed_one_hop_delivery_and_local_rpc_boundary() {
        let root = tempfile::tempdir().unwrap();
        let open = |name: &str| {
            let state = Arc::new(
                GatewayState::open(HitchHomePaths::new(root.path().join(name)))
                    .unwrap()
                    .with_bots_enabled_for_test(),
            );
            state.mesh.bind(&state).unwrap();
            state
        };
        let (a, b, c) = (open("source"), open("relay"), open("target"));
        for (left, right) in [(&a, &b), (&b, &c), (&a, &c)] {
            for (host, remote) in [(left, right), (right, left)] {
                let identity = &remote.mesh.identity;
                RemotePeer {
                    node_id: identity.node_id().clone(),
                    public_key_hex: identity.public_key_hex(),
                    endpoints: vec![],
                }
                .trust(&host.mesh.peers, "test", false)
                .unwrap();
            }
        }
        for (left, right) in [(&a, &b), (&b, &c)] {
            let (x, y) = tokio::io::duplex(65536);
            let (l, r) = tokio::join!(
                left.mesh
                    .router
                    .attach_stream(x, Some(right.mesh.identity.node_id())),
                right.mesh.router.attach_stream(y, None)
            );
            left.mesh.link(&l.unwrap()).unwrap();
            right.mesh.link(&r.unwrap()).unwrap();
        }
        let target = c.mesh.identity.node_id();
        let mut received = c.group_updates.subscribe();
        let mut source = a.group_updates.subscribe();
        b.record_and_broadcast_op(
            "bot_group",
            "g",
            "upsert",
            json!({"name":"g","created_at_ms":1}),
        )
        .unwrap();
        b.record_and_broadcast_op("bot_group_member",r#"["g","bot","c"]"#,"upsert",json!({
            "group_id":"g","member_kind":"bot","member_id":"c","muted":true,"joined_at_ms":1,"bot_host_node_id":target
        })).unwrap();
        timeout(Duration::from_secs(5), async {
            for events in [&mut received, &mut source] {
                loop {
                    if let RpcEvent::GroupUpdated(group) = events.recv().await.unwrap()
                        && group.members.len() == 1
                    {
                        break;
                    }
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(
            a.mesh.router.route_to(target).unwrap().via.as_ref(),
            Some(b.mesh.identity.node_id())
        );
        let params: GroupPostMessageParams =
            serde_json::from_value(json!({"group_id":"g","body_md":"relay"})).unwrap();
        let denied = a
            .mesh
            .request(
                target,
                JsonRpcId::Null,
                RpcCall::GroupPostMessage(params.clone()),
            )
            .await
            .unwrap_err();
        assert_eq!(denied.code, -32601);
        let original = a.post_group_message(params.clone(), None).unwrap();
        let mut spoof = original.clone();
        spoof.origin_node_id = b.mesh.identity.node_id().clone();
        spoof.message_id = GroupMessageId(Uuid::now_v7().to_string());
        for msg in [&original, &spoof] {
            a.mesh
                .router
                .route_binary_stream(target, MeshFrame::Event(json!({"group_msg":msg})))
                .unwrap();
        }
        let second = a.post_group_message(params, None).unwrap();
        for expected in [original, second] {
            let event = timeout(Duration::from_secs(5), received.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(event, RpcEvent::GroupMessageReceived(expected));
        }

        let route = b.mesh.router.route_to(target).unwrap();
        let key = r#"["g","bot","removed"]"#;
        let member = json!({
            "group_id":"g","member_kind":"bot","member_id":"removed",
            "bot_host_node_id":route.origin_node_id,"joined_at_ms":1
        });
        c.record_and_broadcast_op("bot_group_member", key, "upsert", member.clone())
            .unwrap();
        let live = json!({
            "group_id":"g","message_id":Uuid::now_v7().to_string(),
            "sender_kind":"bot","sender_id":"removed","sender_name":"Removed",
            "origin_node_id":route.origin_node_id,"body_md":"live","mentions":["all"],
            "chain_depth":1,"created_at_ms":now_ms()
        });
        for chain in [json!(["removed"]), json!(["removed", "spoof"])] {
            let mut invalid = live.clone();
            invalid["chain_depth"] = json!(2);
            invalid["delegation_chain"] = chain;
            assert_eq!(
                c.receive_group_message(route.clone(), invalid)
                    .unwrap_err()
                    .code,
                403
            );
        }
        c.record_and_broadcast_op("bot_group_member", key, "delete", member)
            .unwrap();
        assert_eq!(c.receive_group_message(route, live).unwrap_err().code, 403);
    }
}
