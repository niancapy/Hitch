use super::*;
use crate::gateway::handoff::room_step;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use tokio::time::{Duration, timeout};

#[derive(Clone, Serialize, Deserialize)]
pub(in crate::gateway) struct Root {
    pub group_id: GroupId,
    pub root_id: GroupMessageId,
    pub node: NodeId,
    pub hold_id: String,
    #[serde(default)]
    pub via: Vec<(GroupId, String)>,
}

impl Root {
    pub(super) fn hold_for(&self, id: &GroupId) -> Option<&str> {
        if id == &self.group_id {
            return Some(&self.hold_id);
        }
        self.via
            .iter()
            .find(|(room, _)| room == id)
            .map(|(_, hold)| hold.as_str())
    }

    pub(super) fn live(&self, state: &GatewayState) -> RpcResult<bool> {
        if self.via.len() > usize::from(MAX_GROUP_BOT_CHAIN) {
            return Err(invalid());
        }
        for (id, hold) in std::iter::once((&self.group_id, &self.hold_id))
            .chain(self.via.iter().map(|(id, hold)| (id, hold)))
        {
            let g = state.group(id)?;
            if g.paused || &g.hold_id != hold {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

#[derive(Serialize, Deserialize)]
enum Control {
    Reserve {
        root: Root,
        trigger: GroupMessageId,
        bot: BotId,
    },
    Release {
        group_id: GroupId,
        root_id: GroupMessageId,
        trigger: GroupMessageId,
        bot: BotId,
    },
    Confirm {
        group_id: GroupId,
        hold_id: String,
        deleted: bool,
    },
}

pub(super) struct Reservation(
    pub Arc<GatewayState>,
    pub Root,
    pub GroupMessageId,
    pub BotId,
);

impl Drop for Reservation {
    fn drop(&mut self) {
        let Self(state, root, trigger, bot) = self;
        let request = Control::Release {
            group_id: root.group_id.clone(),
            root_id: root.root_id.clone(),
            trigger: trigger.clone(),
            bot: bot.clone(),
        };
        let state = state.clone();
        let node = root.node.clone();
        tokio::spawn(async move {
            let release = async {
                let value = encode(request)?;
                if state.remote(&node) {
                    state
                        .mesh
                        .request(&node, JsonRpcId::Null, room_step(value)?)
                        .await
                } else {
                    state.room_control(&node, value).await
                }
            };
            if release.await.is_err() {
                eprintln!("Room release deferred until stop confirmation");
            }
        });
    }
}

impl GatewayState {
    pub(in crate::gateway) async fn room_control(
        self: &Arc<Self>,
        peer: &NodeId,
        value: Value,
    ) -> RpcResult<Value> {
        self.require_bots()?;
        match serde_json::from_value(value).map_err(|_| invalid())? {
            Control::Reserve { root, trigger, bot } => {
                encode(self.reserve(&root, &trigger, &bot, peer)?)
            }
            Control::Release {
                group_id,
                root_id,
                trigger,
                bot,
            } => {
                self.hub.storage.transaction(|tx| {
                    tx.execute("UPDATE bot_group_reservations SET active=0 WHERE group_id=? AND root_id=? AND trigger_id=? AND bot_id=? AND host_node_id=?",
                        params![group_id.0, root_id.0, trigger.0, bot.0, peer.0])?;
                    Ok(())
                }).map_err(internal)?;
                Ok(json!(true))
            }
            Control::Confirm {
                group_id,
                hold_id,
                deleted,
            } => {
                // The RPC can overtake the oplog frame on a multiplexed connection.
                timeout(Duration::from_secs(6), async {
                    loop {
                        if let Some(g) = self.rooms(Some(&group_id))?.pop()
                            && (g.deleted || (!deleted && g.paused && g.hold_id == hold_id))
                        {
                            self.stop_obsolete_turns(&g);
                            self.await_stop(&group_id).await?;
                            return encode(self.stop_hosts(&group_id)?);
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                })
                .await
                .map_err(|_| error(408, "Room stop not confirmed"))?
            }
        }
    }

    pub(super) fn stop_obsolete_turns(&self, g: &RoomRecord) {
        let mut turns = self.group_turns.lock().unwrap();
        for (id, t) in turns.iter_mut() {
            if let Some(root) = &t.root
                && let Some(hold) = root.hold_for(&g.group_id)
                && (g.deleted || g.paused || hold != g.hold_id)
            {
                t.stopped = true;
                let _ = self.cancel(ThreadTurnParams {
                    thread_id: t.thread.clone(),
                    turn_id: id.clone(),
                    target_node_id: None,
                });
            }
        }
    }

    async fn await_stop(&self, id: &GroupId) -> RpcResult<()> {
        timeout(Duration::from_secs(5), async {
            while self
                .group_turns
                .lock()
                .unwrap()
                .values()
                .any(|t| t.stopped && t.root.as_ref().is_some_and(|r| r.hold_for(id).is_some()))
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .map_err(|_| error(408, "Room stop not confirmed"))
    }

    // A reservation can outlive membership or delegate to a private recipient.
    fn stop_hosts(&self, id: &GroupId) -> RpcResult<HashSet<NodeId>> {
        self.hub.storage.transaction(|tx| {
            let mut q = tx.prepare("SELECT host_node_id FROM bot_group_reservations
                WHERE active=1 AND (group_id=?1 OR EXISTS (SELECT 1 FROM json_each(via) WHERE value->>0=?1))")?;
            Ok(q.query_map([&id.0], |r| Ok(NodeId(r.get(0)?)))?.collect::<rusqlite::Result<_>>()?)
        }).map_err(internal)
    }

    pub(super) async fn confirm_stopped(&self, g: &RoomRecord) -> RpcResult<()> {
        self.await_stop(&g.group_id).await?;
        let confirmed = self.hub.storage.transaction(|tx| {
            Ok(tx.prepare("SELECT 1 FROM bot_groups
                WHERE group_id=? AND hold_id=? AND confirmed_hold_id=hold_id AND (paused=1 OR deleted=1)")?
                .exists(params![g.group_id.0, g.hold_id])?)
        }).map_err(internal)?;
        if confirmed {
            return Ok(());
        }
        let mut hosts = self.stop_hosts(&g.group_id)?;
        hosts.extend(
            g.members
                .iter()
                .filter_map(|m| m.member.bot_host_node_id.clone()),
        );
        let origins: Vec<_> = self
            .hub
            .storage
            .transaction(|tx| {
                let mut q = tx.prepare(
                    "SELECT DISTINCT coalesce(root_node_id,origin_node_id) FROM bot_group_messages
                WHERE group_id=? AND hold_id=? AND held=0 AND message_kind<>'status'",
                )?;
                Ok(
                    q.query_map([&g.group_id.0, &g.hold_id], |r| Ok(NodeId(r.get(0)?)))?
                        .collect::<rusqlite::Result<_>>()?,
                )
            })
            .map_err(internal)?;
        hosts.extend(origins);
        let control = encode(Control::Confirm {
            group_id: g.group_id.clone(),
            hold_id: g.hold_id.clone(),
            deleted: g.deleted,
        })?;
        let mut confirmed = HashSet::from([self.mesh.identity.node_id().clone()]);
        while !hosts.is_empty() {
            let pending: Vec<_> = hosts
                .drain()
                .filter(|id| confirmed.insert(id.clone()))
                .collect();
            let responses = futures::future::try_join_all(pending.iter().map(|host| async {
                self.require_group_peer(host)?;
                let response = self
                    .mesh
                    .request_with_timeout(
                        host,
                        JsonRpcId::Null,
                        room_step(control.clone())?,
                        Duration::from_secs(7),
                    )
                    .await?;
                serde_json::from_value::<HashSet<NodeId>>(response)
                    .map_err(|_| error(408, "Room stop not confirmed"))
            }))
            .await?;
            hosts.extend(responses.into_iter().flatten());
        }
        let saved = self
            .hub
            .storage
            .transaction(|tx| {
                Ok(tx.execute(
                    "UPDATE bot_groups SET confirmed_hold_id=hold_id
                WHERE group_id=? AND hold_id=? AND (paused=1 OR deleted=1)",
                    params![g.group_id.0, g.hold_id],
                )?)
            })
            .map_err(internal)?;
        if saved == 0 {
            return Err(error(409, "Room changed during stop"));
        }
        Ok(())
    }

    pub(super) async fn reserve_wake(
        self: &Arc<Self>,
        root: &Root,
        trigger: &GroupMessageId,
        bot: &BotId,
    ) -> RpcResult<bool> {
        if self.remote(&root.node) {
            self.require_group_peer(&root.node)?;
            let request = Control::Reserve {
                root: root.clone(),
                trigger: trigger.clone(),
                bot: bot.clone(),
            };
            return Ok(self
                .mesh
                .request(&root.node, JsonRpcId::Null, room_step(encode(request)?)?)
                .await?
                == true);
        }
        self.reserve(root, trigger, bot, self.mesh.identity.node_id())
    }

    fn reserve(
        self: &Arc<Self>,
        root: &Root,
        trigger: &GroupMessageId,
        bot: &BotId,
        host: &NodeId,
    ) -> RpcResult<bool> {
        let g = self.group(&root.group_id)?;
        if !root.live(self)?
            || root.node != *self.mesh.identity.node_id()
            || !valid_id(trigger)
            || !self
                .hub
                .storage
                .get_bot(bot)
                .map_err(internal)?
                .is_some_and(|b| b.host_node_id == *host)
        {
            return Err(error(403, "Invalid room reservation"));
        }
        let key = &root.root_id.0;
        let (allowed, notify) = self
            .hub
            .storage
            .transaction(|tx| {
                if !tx.prepare("SELECT 1 FROM bot_group_messages m JOIN bot_groups g USING(group_id)
                    WHERE m.group_id=? AND message_id=? AND origin_node_id=? AND m.hold_id=? AND
                    (m.root_id IS NULL OR m.root_id=m.message_id) AND g.hold_id=m.hold_id
                    AND g.paused=0 AND g.deleted=0 AND held=0 AND message_kind<>'status' AND
                    sender_kind<>'system'")?.exists(params![
                    g.group_id.0,
                    key,
                    root.node.0,
                    root.hold_id
                ])? {
                    return Ok((false, None));
                }
                let args = params![g.group_id.0, key, trigger.0, bot.0, host.0];
                tx.execute("INSERT OR IGNORE INTO bot_group_root_turns(group_id, root_id) VALUES(?,?)", params![g.group_id.0, key])?;
                if tx.prepare("SELECT 1 FROM bot_group_reservations WHERE group_id=? AND root_id=? AND trigger_id=? AND
                    bot_id=? AND host_node_id=?")?.exists(args)? {
                    return Ok((true, None));
                }
                if tx.execute("UPDATE bot_group_root_turns SET turns=turns+1 WHERE group_id=? AND root_id=? AND exhausted=0
                    AND turns<?", params![g.group_id.0, key, g.max_root_turns])? == 1 {
                    tx.execute("INSERT INTO bot_group_reservations(group_id,root_id,trigger_id,bot_id,host_node_id,via)
                        VALUES(?,?,?,?,?,?)", params![g.group_id.0, key, trigger.0, bot.0, host.0, serde_json::to_string(&root.via)?])?;
                    Ok((true, None))
                } else {
                    let claimed = tx.execute("UPDATE bot_group_root_turns SET exhausted=1 WHERE group_id=? AND root_id=? AND exhausted=0",
                        params![g.group_id.0, key])?;
                    if claimed == 0 {
                        return Ok((false, None));
                    }
                    let body = format!(
                        "Room turn limit reached ({}). Start a new message to continue.",
                        g.max_root_turns
                    );
                    let mut hint = status_notice(&g, &root.node, Some(root.root_id.clone()), body);
                    if !self.insert_delivery(tx, &mut hint, false, None)? {
                        return Err(StorageError::InvalidGroupMessageId);
                    }
                    Ok((false, Some(hint)))
                }
            }).map_err(internal)?;
        if let Some(hint) = notify {
            self.publish_delivery(&g, &hint)?;
        }
        Ok(allowed)
    }

    pub(in crate::gateway) fn ticket_status(&self, id: &GroupId, body: String) -> RpcResult<()> {
        if !self.bots_enabled {
            return Ok(());
        }
        let g = self.group(id)?;
        let mut d = status_notice(&g, self.mesh.identity.node_id(), None, body);
        if self.save_delivery(&mut d, false, None)? {
            self.publish_delivery(&g, &d)?;
        }
        Ok(())
    }
}

fn status_notice(
    g: &RoomRecord,
    node: &NodeId,
    reply_to_id: Option<GroupMessageId>,
    body_md: String,
) -> Delivery {
    let message_id = GroupMessageId(Uuid::now_v7().to_string());
    let root_id = reply_to_id.clone().unwrap_or_else(|| message_id.clone());
    let message = BotGroupMessage {
        group_id: g.group_id.clone(),
        message_id,
        sender_kind: GroupSenderKind::System,
        sender_id: "system".into(),
        sender_name: "Hitch".into(),
        body_md,
        mentions: vec![],
        reply_to_id,
        chain_depth: 0,
        origin_node_id: node.clone(),
        created_at_ms: now_ms(),
    };
    Delivery {
        forwarded: None,
        room: RoomMessage {
            message,
            message_kind: GroupMessageKind::Status,
            root_id: Some(root_id),
            root_node_id: Some(node.clone()),
            seq: 0,
        },
        delegation_chain: vec![],
        hold_id: g.hold_id.clone(),
        held: false,
    }
}
