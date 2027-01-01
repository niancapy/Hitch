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
mod control;
mod history;
mod metadata;
pub(super) use control::Root;
use history::{Delivery, Page};
use hitchd_storage::StorageError;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::Arc};
use uuid::Uuid;

const PAGE: u32 = 64;

// The durable turn key partitions replay even after the in-memory wake has gone.
pub(super) fn room_turn(group: &GroupId) -> TurnId {
    TurnId(format!("room_{}_{}", hex::encode(&group.0), Uuid::new_v4()))
}
pub(super) fn room_scope(turn: &TurnId) -> Option<&str> {
    turn.0
        .strip_prefix("room_")?
        .split_once('_')
        .map(|(group, _)| group)
}

pub(super) struct BotChain {
    pub depth: u8,
    pub delegation_chain: Vec<String>,
    pub is_group: bool,
    pub root: Option<Root>,
    pub thread: ThreadId,
    pub stopped: bool,
    pub decision: Option<ProposalId>,
}

pub(super) enum BotWake {
    Group(Box<Delivery>),
    Direct(Box<ThreadEvent>, u8, Vec<String>, Option<Root>),
}
pub(super) type SyncLocks =
    std::collections::HashMap<(NodeId, GroupId), Arc<tokio::sync::Mutex<()>>>;

fn valid_id(id: &GroupMessageId) -> bool {
    Uuid::parse_str(&id.0).is_ok_and(|u| {
        u.get_version_num() == 7
            && u.get_variant() == uuid::Variant::RFC4122
            && u.to_string() == id.0
    })
}

pub(super) fn member_host(group: &RoomRecord, id: &str, host: &NodeId) -> bool {
    group.members.iter().map(|m| &m.member).any(|m| {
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
        if chain.contains(&sender.0) || parent.is_some_and(|t| t.stopped) {
            return Err(error(409, "Room turn stopped or recursive"));
        }
        chain.push(sender.0.clone());
        Ok((depth + 1, chain))
    }

    /// The caller supplies the authenticated BotHome turn, never a model-selected depth.
    pub(super) fn post_group_message(
        self: &Arc<Self>,
        p: GroupPostMessageParams,
        bot: Option<(&BotId, &TurnId)>,
    ) -> RpcResult<RoomMessage> {
        if p.body_md.len() > 64 * 1024 {
            return Err(invalid());
        }
        let group = self.group(&p.group_id)?;
        let request = history::request(&p)?;
        if let Some(req) = &request
            && let Some(receipt) = self.receipt(req)?
        {
            return Ok(receipt);
        }
        if let Some(reply) = &p.reply_to_id
            && !self
                .hub
                .storage
                .group_message_exists(&p.group_id, reply)
                .map_err(internal)?
        {
            return Err(invalid());
        }
        let mentions = metadata::mentions(
            &group,
            if bot.is_none() { &p.body_md } else { "" },
            p.mentions.unwrap_or_default(),
        )?;
        let inherited = bot.and_then(|(_, turn)| {
            self.group_turns
                .lock()
                .unwrap()
                .get(turn)
                .and_then(|t| t.root.clone())
        });
        if let Some(root) = &inherited
            && !root.live(self)?
        {
            return Err(error(409, "Room stopped"));
        }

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
            mentions,
            reply_to_id: p.reply_to_id,
            origin_node_id: local.clone(),
            created_at_ms: now_ms(),
        };
        let mut root = inherited.unwrap_or_else(|| Root {
            root_id: msg.message_id.clone(),
            node: local.clone(),
            group_id: group.group_id.clone(),
            hold_id: group.hold_id.clone(),
            via: vec![],
        });
        if root.hold_for(&group.group_id).is_none() {
            root.via
                .push((group.group_id.clone(), group.hold_id.clone()));
        }
        self.commit_group_message(
            &group,
            Delivery {
                forwarded: (!root.via.is_empty()).then(|| root.clone()),
                room: RoomMessage {
                    message: msg,
                    seq: 0,
                    message_kind: p.message_kind.unwrap_or_default(),
                    root_id: Some(root.root_id),
                    root_node_id: Some(root.node),
                },
                delegation_chain,
                hold_id: group.hold_id.clone(),
                held: group.paused,
            },
            false,
            request.as_ref(),
        )
    }

    fn wake_targets(&self, g: &RoomRecord, d: &Delivery) -> Vec<BotId> {
        if g.paused
            || g.deleted
            || d.held
            || g.hold_id != d.hold_id
            || d.room.message_kind == GroupMessageKind::Status
        {
            return vec![];
        }
        let m = &d.room.message;
        let members = g
            .members
            .iter()
            .map(|m| m.member.clone())
            .collect::<Vec<_>>();
        let mut ids = decide_local_group_wakeups(self.mesh.identity.node_id(), &members, m);
        ids.retain(|id| {
            !d.delegation_chain.contains(&id.0)
                && (!m.mentions.is_empty()
                    || match g.reply_mode {
                        GroupReplyMode::Mentions => false,
                        GroupReplyMode::All => true,
                        GroupReplyMode::DefaultBot => g.default_bot_id.as_ref() == Some(&id.0),
                    })
        });
        ids
    }

    fn commit_group_message(
        self: &Arc<Self>,
        group: &RoomRecord,
        mut delivery: Delivery,
        replay: bool,
        request: Option<&history::Request>,
    ) -> RpcResult<RoomMessage> {
        if serde_json::to_vec(&delivery).map_err(internal)?.len() > 64 * 1024 {
            return Err(invalid());
        }
        let msg = &mut delivery.room.message;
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
            GroupSenderKind::System
                if msg.sender_id == "system"
                    && msg.chain_depth == 0
                    && delivery.room.message_kind == GroupMessageKind::Status
                    && delivery.room.root_node_id.as_ref() == Some(&msg.origin_node_id) =>
            {
                false
            }
            GroupSenderKind::Human if msg.sender_id == "owner" && msg.chain_depth == 0 => {
                if delivery
                    .room
                    .root_id
                    .as_ref()
                    .is_some_and(|id| id != &msg.message_id)
                    || delivery
                        .room
                        .root_node_id
                        .as_ref()
                        .is_some_and(|n| n != &msg.origin_node_id)
                {
                    return Err(invalid());
                }
                false
            }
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
                || chain
                    .iter()
                    .enumerate()
                    .any(|(i, id)| id.is_empty() || chain[..i].contains(id)))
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
        if delivery
            .room
            .root_id
            .as_ref()
            .is_some_and(|id| !valid_id(id))
            || delivery.room.root_node_id.is_some() != delivery.room.root_id.is_some()
            || delivery
                .room
                .root_node_id
                .as_ref()
                .is_some_and(|n| self.redactor.redact_str(&n.0) != n.0)
            || (!delivery.hold_id.is_empty() && Uuid::parse_str(&delivery.hold_id).is_err())
        {
            return Err(invalid());
        }
        if let Some(root) = &delivery.forwarded
            && (msg.sender_kind != GroupSenderKind::Bot
                || root.via.len() > usize::from(msg.chain_depth)
                || Some(&root.root_id) != delivery.room.root_id.as_ref()
                || Some(&root.node) != delivery.room.root_node_id.as_ref()
                || root.hold_for(&msg.group_id) != Some(delivery.hold_id.as_str())
                || self.redactor.redact_json(&json!(root)) != json!(root))
        {
            return Err(invalid());
        }
        if !self.save_delivery(&mut delivery, replay, request)? {
            if let Some(req) = request {
                return self
                    .receipt(req)?
                    .ok_or_else(|| error(409, "Message ID conflict"));
            }
            return self.existing(&group.group_id, &delivery.room.message.message_id);
        }
        if inactive_sender {
            return Ok(delivery.room);
        }
        self.publish_delivery(group, &delivery)?;
        // Legacy multi-hop history is readable but cannot prove a complete chain.
        if !legacy {
            for bot in self.wake_targets(group, &delivery) {
                self.schedule_bot_wake(bot, BotWake::Group(Box::new(delivery.clone())));
            }
        }
        Ok(delivery.room)
    }

    fn publish_delivery(&self, group: &RoomRecord, delivery: &Delivery) -> RpcResult<()> {
        let _ = self
            .group_updates
            .send(RpcEvent::GroupMessageReceived(delivery.room.clone()));
        let local = self.mesh.identity.node_id();
        if &delivery.room.message.origin_node_id == local {
            let peers = self.mesh.peers.list_peers().map_err(internal)?;
            let payload = json!({"group_msg":delivery});
            let destinations: HashSet<_> = group
                .members
                .iter()
                .filter_map(|m| m.member.bot_host_node_id.as_ref())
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
        Ok(())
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
        let delivery: Delivery = serde_json::from_value(value).map_err(|_| invalid())?;
        if delivery.room.message.origin_node_id != route.origin_node_id {
            return Err(error(403, "Group origin mismatch"));
        }
        self.require_group_peer(&route.origin_node_id)?;
        self.commit_group_message(
            &self.group(&delivery.room.message.group_id)?,
            delivery,
            false,
            None,
        )?;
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
        let (root, trigger) = match &wake {
            BotWake::Group(d) => {
                let msg = &d.room.message;
                (
                    Some(d.forwarded.clone().unwrap_or_else(|| {
                        Root {
                            via: vec![],
                            group_id: msg.group_id.clone(),
                            root_id: d
                                .room
                                .root_id
                                .clone()
                                .unwrap_or_else(|| msg.message_id.clone()),
                            node: d
                                .room
                                .root_node_id
                                .clone()
                                .unwrap_or_else(|| msg.origin_node_id.clone()),
                            hold_id: d.hold_id.clone(),
                        }
                    })),
                    msg.message_id.clone(),
                )
            }
            BotWake::Direct(_, _, _, root) => {
                (root.clone(), GroupMessageId(Uuid::now_v7().to_string()))
            }
        };
        let _reservation = if let Some(root) = &root {
            if !root.live(self)? || !self.reserve_wake(root, &trigger, &id).await? {
                return Ok(());
            }
            Some(control::Reservation(
                self.clone(),
                root.clone(),
                trigger,
                id.clone(),
            ))
        } else {
            None
        };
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
                BotWake::Group(d) => !self
                    .wake_targets(&self.group(&d.room.message.group_id)?, d)
                    .contains(&id),
                BotWake::Direct(event, ..) => {
                    event.thread_id != super::events::turn_thread_id(&thread, &event.turn_id)
                }
            }
        {
            return Ok(());
        }
        let session = locked.0.clone();
        let (turn, depth, prompt, mind_access_mode) = match &wake {
            BotWake::Group(d) => {
                let msg = &d.room.message;
                (
                    room_turn(&msg.group_id),
                    msg.chain_depth,
                    Prompt::Text(group_prompt(msg)),
                    if &msg.origin_node_id == local {
                        BotMindAccessMode::ReadWrite
                    } else {
                        BotMindAccessMode::ReadOnly
                    },
                )
            }
            BotWake::Direct(event, depth, ..) => (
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
                    BotWake::Direct(_, _, chain, _) => chain.clone(),
                },
                is_group: matches!(wake, BotWake::Group(_)),
                decision: None,
                root: root.clone(),
                thread: thread_id.clone(),
                stopped: false,
            },
        );
        let guard = TurnGuard(self, turn.clone());
        if let Some(root) = &root
            && !root.live(self)?
        {
            return Ok(());
        }
        if current.sleep_status == BotSleepStatus::Sleeping {
            let awake = self.bots.wake_bot(&id, now_ms()).map_err(internal)?.bot;
            self.record_and_broadcast_op("bot", &id.0, "upsert", json!(awake))?;
            self.bots.publish_update(awake);
        }
        let started = self
            .prompt_with_locked_overrides(thread_id.clone(), prompt, overrides, Some(locked))
            .await;
        if started.is_ok() {
            if self.group_turns.lock().unwrap()[&turn].stopped {
                let _ = self.cancel(ThreadTurnParams {
                    thread_id: thread_id.clone(),
                    turn_id: turn.clone(),
                    target_node_id: None,
                });
            }
            // The runtime releases this guard only after persisting the terminal event.
            drop(session.endpoint.lock().await);
        }
        let result = started.and_then(|_| {
            let BotWake::Group(d) = wake else {
                return Ok(());
            };
            let msg = d.room.message;
            if self.group_turns.lock().unwrap()[&turn].stopped {
                return Ok(());
            }
            let Some(text) = self
                .hub
                .storage
                .group_turn_reply(&super::events::turn_thread_id(&thread, &turn), &turn)
                .map_err(internal)?
            else {
                return Ok(());
            };
            if let Some(body) = group_reply(&text, is_whole_no_output_sentinel) {
                self.post_group_message(
                    GroupPostMessageParams {
                        group_id: msg.group_id,
                        message_id: None,
                        message_kind: None,
                        request_id: None,
                        body_md: body.into(),
                        mentions: None,
                        reply_to_id: Some(msg.message_id),
                    },
                    Some((&id, &turn)),
                )?;
            }
            Ok(())
        });
        drop(guard);
        result
    }

    pub(super) fn sync_groups(self: &Arc<Self>) {
        let Ok(groups) = self.rooms(None) else {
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
                let Ok(lock) = cursor.try_lock_owned() else {
                    continue;
                };
                let state = self.clone();
                let peer = peer.clone();
                let id = group.group_id.clone();
                tokio::spawn(async move {
                    let _lock = lock;
                    if let Err(err) = state.pull_group(&peer, &id).await {
                        eprintln!("Group sync deferred ({})", err.code);
                    }
                });
            }
        }
    }

    async fn pull_group(self: &Arc<Self>, peer: &NodeId, id: &GroupId) -> RpcResult<()> {
        let mut after = self.cursor(peer, id)?;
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
            let page: Page = serde_json::from_value(response).map_err(|_| invalid())?;
            if page.messages.len() > PAGE as usize || (page.has_more && page.messages.is_empty()) {
                return Err(invalid());
            }
            let group = self.group(id)?;
            for delivery in page.messages {
                let msg = &delivery.room.message;
                let position = (msg.created_at_ms, msg.message_id.clone());
                if &msg.origin_node_id != peer
                    || &msg.group_id != id
                    || after.as_ref().is_some_and(|prev| prev >= &position)
                {
                    return Err(invalid());
                }
                // Replays can predate a membership change. Only a new row needs authorization.
                if self
                    .hub
                    .storage
                    .group_message_exists(id, &msg.message_id)
                    .map_err(internal)?
                {
                    self.advance_cursor(peer, id, &position)?;
                } else if let Err(err) = self.commit_group_message(&group, delivery, true, None) {
                    if !matches!(err.code, 403 | -32602) {
                        return Err(err);
                    }
                    eprintln!("Skipping rejected group history entry ({})", err.code);
                    self.advance_cursor(peer, id, &position)?;
                }
                after = Some(position);
            }
            if !page.has_more {
                return Ok(());
            }
        }
    }
}

struct TurnGuard<'a>(&'a GatewayState, TurnId);
impl Drop for TurnGuard<'_> {
    fn drop(&mut self) {
        self.0.group_turns.lock().unwrap().remove(&self.1);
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
        spoof.message.origin_node_id = b.mesh.identity.node_id().clone();
        spoof.message.message_id = GroupMessageId(Uuid::now_v7().to_string());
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
