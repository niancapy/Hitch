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
}

impl Root {
    pub(super) fn current(&self, g: &RoomRecord) -> bool {
        !g.deleted && !g.paused && g.hold_id == self.hold_id
    }
}

#[derive(Serialize, Deserialize)]
enum Control {
    Reserve {
        root: Root,
        trigger: GroupMessageId,
        bot: BotId,
    },
    Confirm {
        group_id: GroupId,
        hold_id: String,
        deleted: bool,
    },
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
                            return Ok(json!(true));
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
                && root.group_id == g.group_id
                && !root.current(g)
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
                .any(|t| t.stopped && t.root.as_ref().is_some_and(|r| r.group_id == *id))
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .map_err(|_| error(408, "Room stop not confirmed"))
    }

    pub(super) async fn confirm_stopped(&self, g: &RoomRecord) -> RpcResult<()> {
        self.await_stop(&g.group_id).await?;
        let hosts: HashSet<_> = g
            .members
            .iter()
            .filter_map(|m| m.member.bot_host_node_id.as_ref())
            .filter(|id| self.remote(id))
            .collect();
        let control = encode(Control::Confirm {
            group_id: g.group_id.clone(),
            hold_id: g.hold_id.clone(),
            deleted: g.deleted,
        })?;
        futures::future::try_join_all(hosts.into_iter().map(|host| async {
            if self
                .mesh
                .request_with_timeout(
                    host,
                    JsonRpcId::Null,
                    room_step(control.clone())?,
                    Duration::from_secs(7),
                )
                .await?
                != true
            {
                return Err(error(408, "Room stop not confirmed"));
            }
            Ok(())
        }))
        .await?;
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
        if !root.current(&g)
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
                    g.hold_id=m.hold_id
                    AND g.paused=0 AND g.deleted=0 AND held=0 AND message_kind<>'status' AND
                    sender_kind<>'system'")?.exists(params![
                    g.group_id.0,
                    key,
                    root.node.0,
                    root.hold_id
                ])? {
                    return Ok((false, false));
                }
                let args = params![g.group_id.0, key, trigger.0, bot.0, host.0];
                tx.execute("INSERT OR IGNORE INTO bot_group_root_turns(group_id, root_id) VALUES(?,?)", params![g.group_id.0, key])?;
                if tx.prepare("SELECT 1 FROM bot_group_reservations WHERE group_id=? AND root_id=? AND trigger_id=? AND
                    bot_id=? AND host_node_id=?")?.exists(args)? {
                    return Ok((true, false));
                }
                if tx.execute("UPDATE bot_group_root_turns SET turns=turns+1 WHERE group_id=? AND root_id=? AND exhausted=0
                    AND turns<?", params![g.group_id.0, key, g.max_root_turns])? == 1 {
                    tx.execute("INSERT INTO bot_group_reservations VALUES(?,?,?,?,?)", args)?;
                    Ok((true, false))
                } else {
                    Ok((
                        false,
                        tx.execute("UPDATE bot_group_root_turns SET exhausted=1 WHERE group_id=? AND root_id=? AND exhausted=0", params![g.group_id.0, key])? == 1,
                    ))
                }
            })
            .map_err(internal)?;
        if notify {
            let message = BotGroupMessage {
                group_id: g.group_id.clone(),
                message_id: GroupMessageId(Uuid::now_v7().to_string()),
                sender_kind: GroupSenderKind::System,
                sender_id: "system".into(),
                sender_name: "Hitch".into(),
                body_md: format!(
                    "Room turn limit reached ({}). Start a new message to continue.",
                    g.max_root_turns
                ),
                mentions: vec![],
                reply_to_id: Some(root.root_id.clone()),
                chain_depth: 0,
                origin_node_id: root.node.clone(),
                created_at_ms: now_ms(),
            };
            self.commit_group_message(
                &g,
                Delivery {
                    room: RoomMessage {
                        message,
                        message_kind: GroupMessageKind::Status,
                        root_id: Some(root.root_id.clone()),
                        root_node_id: Some(root.node.clone()),
                        seq: 0,
                    },
                    delegation_chain: vec![],
                    hold_id: g.hold_id.clone(),
                    held: false,
                },
                false,
                None,
            )?;
        }
        Ok(allowed)
    }
}
