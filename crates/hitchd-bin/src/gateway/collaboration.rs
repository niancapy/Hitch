use super::{
    GatewayState, RpcResult,
    rpc::{encode, error, internal, invalid},
};
use hitchd_acp::{skills, tool_broker::MAX_TOOL_BYTES};
use hitchd_protocol::*;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub(super) fn clip(text: &str, limit: usize) -> &str {
    let mut end = text.len().min(limit);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

pub(super) fn bounded(mut result: Value) -> Value {
    if serde_json::to_vec(&result).unwrap().len() <= MAX_TOOL_BYTES {
        return result;
    }
    if let Some(items) = result
        .as_object_mut()
        .and_then(|o| o.values_mut().find_map(Value::as_array_mut))
    {
        while items.len() > 1 {
            items.truncate(items.len() / 2);
            if serde_json::to_vec(items).unwrap().len() < MAX_TOOL_BYTES / 2 {
                break;
            }
        }
        result["truncated"] = json!(true);
        if serde_json::to_vec(&result).unwrap().len() <= MAX_TOOL_BYTES {
            return result;
        }
    }
    let text = result["final_text"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| result.to_string());
    json!({"truncated":true,"final_text":clip(&text,(MAX_TOOL_BYTES-128)/6)})
}

pub(super) fn skill_schema() -> Value {
    json!({"type":"object","properties":{"name":{"type":"string","enum":skills::SKILLS.each_ref().map(|s|s.name)}},"required":["name"],"additionalProperties":false})
}

pub(super) fn read(args: &Value) -> RpcResult<Value> {
    if args.as_object().is_none_or(|p| p.len() != 1) {
        return Err(invalid());
    }
    encode(
        args["name"]
            .as_str()
            .and_then(skills::get)
            .ok_or_else(invalid)?,
    )
}

pub(super) fn goal_schema(action: &str) -> Value {
    let mut fields = json!({"group_id":{"type":"string"}});
    if action != "goal_get" {
        fields["request_id"] = json!({"type":"string","format":"uuid"});
        fields["expected_revision"] = json!({"type":"integer","minimum":0});
    }
    if action == "goal_set" {
        fields["goal_md"] = json!({"type":"string"});
    }
    json!({"type":"object","properties":fields,"required":fields.as_object().unwrap().keys().collect::<Vec<_>>(),"additionalProperties":false})
}

fn parse<T: serde::de::DeserializeOwned>(args: Value) -> RpcResult<T> {
    serde_json::from_value(args).map_err(|_| invalid())
}

pub(super) fn goal_call(action: &str, args: Value) -> RpcResult<RpcCall> {
    match action {
        "goal_get" if args.as_object().is_some_and(|p| p.len() == 1) => {
            Ok(RpcCall::GroupGoalGet(parse(args)?))
        }
        "goal_set" => Ok(RpcCall::GroupGoalSet(parse(args)?)),
        "goal_clear" => Ok(RpcCall::GroupGoalClear(parse(args)?)),
        _ => Err(invalid()),
    }
}

pub(super) fn tools(bots: bool) -> Vec<Value> {
    let string = json!({"type":"string","minLength":1});
    let schema = |fields: Value, required: &[&str]| json!({"type":"object","properties":fields,"required":required,"additionalProperties":false});
    let tool = |name: &str, desc: &str, input: Value| json!({"name":name,"description":desc,"inputSchema":input});
    let empty = schema(json!({}), &[]);
    let mut list = vec![
        tool(
            "hosts_list",
            "Paired hosts, enabled engines and project mount summaries.",
            empty.clone(),
        ),
        tool(
            "skill_read",
            "Read one embedded Hitch guide.",
            skill_schema(),
        ),
    ];
    list.extend(super::tickets::agents::DIRECT.iter().map(|name| {
        let description = match *name {
            "ticket_link_run" => "Link a task or run dispatched by this Direct thread. Supply linked_orch_task_id or linked_run_id.",
            "ticket_submit_review" => "Submit own work to a different reviewer.",
            "ticket_review" => "Resolve an independent review addressed to this Direct thread.",
            _ => "Use the authoritative ticket host. Reuse the request UUID only on identical retries.",
        };
        tool(name, description, super::tickets::agents::schema(name))
    }));
    if bots {
        let send = schema(
            json!({"bot":string,"text":string,"request_id":{"type":"string","format":"uuid"}}),
            &["bot", "text"],
        );
        list.extend([
            tool("bot_list","List reachable Bots and their hosts.",empty.clone()),
            tool("bot_consult","Wait for an isolated read-only answer.",send.clone()),
            tool("bot_ask","Send work to a writable BotHome and return an asynchronous receipt.",send),
            tool("bot_offer","Propose a new Bot to the owner's Inbox for approval.",schema(json!({"name":string,"description":string,"slug":string,"adapter":{"type":"object"},"soul":string,"target_node_id":string,"model":string,"effort":string,"visible_nodes":{"type":"array","items":string},"project_id":string,"mount_id":string}),&["name"])),
            tool("room_list","List rooms and members.",empty),
            tool("room_messages","Page messages after since (sequence) or after_message_id.",schema(json!({"group_id":string,"since":{"type":"integer","minimum":0},"after_message_id":string,"limit":{"type":"integer","minimum":1,"maximum":50}}),&["group_id"])),
            tool("room_post","Post as the owner with Direct thread attribution. Reuse request UUID only for identical retries.",schema(json!({"group_id":string,"body_md":string,"request_id":{"type":"string","format":"uuid"},"mentions":{"type":"array","items":string},"message_kind":{"enum":["message","question","handoff","status"]},"reply_to_id":string}),&["group_id","body_md","request_id"])),
            tool("room_goal_get","Read shared goal and revision.",goal_schema("goal_get")),
            tool("room_goal_set","Update shared goal at the observed revision.",goal_schema("goal_set")),
            tool("room_goal_clear","Clear shared goal at the observed revision.",goal_schema("goal_clear")),
        ]);
    }
    list
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Send {
    bot: String,
    text: String,
    request_id: Option<String>,
}

impl GatewayState {
    async fn collaboration_hosts(&self, t: &ThreadSummary) -> RpcResult<Value> {
        let cfg = self.registry.config();
        let mounts = self
            .hub
            .storage
            .list_mounts(t.project_id.as_ref())
            .map_err(internal)?;
        let summary = |node: &NodeId| {
            mounts
                .iter()
                .filter(|m| &m.node_id == node)
                .map(|m| {
                    json!({
                        "mount_id":m.mount_id, "project_id":m.project_id,
                        "label":m.label, "strategy":m.strategy_kind
                    })
                })
                .collect::<Vec<_>>()
        };
        let engines = self
            .registry
            .enabled_adapters()
            .into_iter()
            .map(|s| s.adapter)
            .collect::<Vec<_>>();
        let local = self.mesh.identity.node_id();
        let mut hosts = vec![
            json!({"node_id":local,"alias":cfg.display_name,"online":true,"enabled_agents":engines,"mounts":summary(local)}),
        ];
        let peers = self.mesh.peers.list_peers().map_err(internal)?;
        for p in futures::future::join_all(peers.into_iter().map(|p| self.server_entry(p))).await {
            hosts.push(json!({"node_id":p.node_id,"alias":p.alias,"online":p.online,"enabled_agents":p.enabled_agents,"mounts":summary(&p.node_id)}));
        }
        Ok(json!({"hosts":hosts}))
    }

    pub(super) async fn collaboration_call(
        self: &Arc<Self>,
        t: &ThreadSummary,
        name: &str,
        args: Value,
    ) -> RpcResult<Value> {
        match name {
            name if name.starts_with("ticket_") => return self.direct_ticket(t, name, args).await,
            "skill_read" => return read(&args),
            "hosts_list" if args == json!({}) => return self.collaboration_hosts(t).await,
            "bot_list" | "bot_consult" | "bot_ask" | "bot_offer" | "room_list"
            | "room_messages" | "room_post" | "room_goal_get" | "room_goal_set"
            | "room_goal_clear" => self.require_bots()?,
            _ => return Err(error(403, "forbidden")),
        }
        match name {
            "bot_list" if args == json!({}) => {
                let bots = self.bot_catalog(false, false).await?.into_iter().map(|b| json!({
                    "bot_id":b.record.bot_id, "name":b.record.name, "slug":b.slug,
                    "host_node_id":b.record.host_node_id, "sleep_status":b.record.sleep_status
                })).collect::<Vec<_>>();
                Ok(json!({"bots":bots}))
            }
            "bot_offer" => {
                let mut p: BotCreateParams = parse(self.redactor.redact_json(&args))?;
                p.offer = Some(true);
                self.dispatch_owner_bot(RpcCall::BotCreate(p), None).await
            }
            "bot_consult" | "bot_ask" => {
                let p: Send = parse(args)?;
                let mode = if name == "bot_ask" {
                    BotSendMode::Ask
                } else {
                    BotSendMode::Consult
                };
                let receipt = self
                    .dispatch_owner_bot(
                        RpcCall::BotSend(BotSendParams {
                            bot: p.bot,
                            text: self.redactor.redact_str(&p.text),
                            mode,
                            request_id: p.request_id,
                        }),
                        None,
                    )
                    .await?;
                if name == "bot_ask" {
                    return Ok(receipt);
                }
                let r: BotSendResult = parse(receipt)?;
                let peer = self.remote(&r.host_node_id).then_some(&r.host_node_id);
                self.consultation_result(&r.thread_id, &r.turn_id, peer)
                    .await
            }
            "room_list" if args == json!({}) => Ok(json!({"rooms":self.rooms(None)?})),
            "room_messages" => {
                let mut p: GroupListMessagesParams = parse(args)?;
                p.limit = Some(p.limit.unwrap_or(20).clamp(1, 50));
                Ok(json!({"messages":self.room_messages(p,None)?}))
            }
            "room_post" => {
                let mut p: GroupPostMessageParams = parse(args)?;
                if p.request_id.is_none() || p.message_id.is_some() || p.body_md.trim().is_empty() {
                    return Err(invalid());
                }
                p.body_md = format!("[Hitch Direct {}] {}", t.thread_id.0, p.body_md);
                encode(self.post_group_message(p, None)?)
            }
            _ => {
                let call = goal_call(name.strip_prefix("room_").ok_or_else(invalid)?, args)?;
                let id = super::planning::room_id(&call).ok_or_else(invalid)?.clone();
                self.dispatch_goal(id, call, None).await
            }
        }
    }
}

#[derive(serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BotAction {
    pub action: String,
    pub payload: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Question {
    bot: BotId,
    text: String,
}

impl GatewayState {
    pub(super) async fn bot_action(
        self: &Arc<Self>,
        sender: &BotRecord,
        mut request: BotAction,
    ) -> RpcResult<Value> {
        self.require_bots()?;
        let dest = if request.action == "bot_consult" {
            let q: Question = parse(request.payload.clone())?;
            let home = sender.home_thread_id.as_ref().ok_or_else(invalid)?;
            if q.bot == sender.bot_id
                || self.active_turn(&self.thread(home)?).is_some_and(|turn| {
                    !self
                        .next_bot_hop(&sender.bot_id, &turn)
                        .is_ok_and(|(_, chain)| !chain.contains(&q.bot.0))
                })
            {
                return Err(error(403, "Recursive consultation"));
            }
            self.bots
                .get_bot(&q.bot)
                .map_err(internal)?
                .filter(|b| !b.deleted && b.visible_nodes.contains(&sender.host_node_id))
                .ok_or_else(|| error(403, "Bot not visible"))?
                .host_node_id
        } else {
            let call = goal_call(&request.action, request.payload.clone())?;
            let id = super::planning::room_id(&call).ok_or_else(invalid)?;
            self.check_goal_member(sender, id)?;
            self.goal_host(id)?
        };
        request.payload = self.redactor.redact_json(&request.payload);
        if !self.remote(&dest) {
            return self
                .receive_bot_action(&sender.host_node_id, &sender.bot_id, request)
                .await;
        }
        self.require_bot_peer(&dest)?;
        let token =
            self.issue_bot_token(&sender.bot_id, None, super::m5::DEFAULT_BOT_TOKEN_TTL_MS)?;
        if !token.visible_nodes.contains(&dest) {
            return Err(error(403, "Destination not visible"));
        }
        self.dispatch_bot_frame(
            &dest,
            json!({"bot_id":sender.bot_id,"token":token,"collaboration":request}),
        )
        .await
    }

    pub(super) fn check_goal_member(&self, sender: &BotRecord, id: &GroupId) -> RpcResult<()> {
        if !super::groups::member_host(&self.group(id)?, &sender.bot_id.0, &sender.host_node_id) {
            return Err(error(403, "not_room_member"));
        }
        Ok(())
    }

    pub(super) async fn receive_bot_action(
        self: &Arc<Self>,
        origin: &NodeId,
        id: &BotId,
        request: BotAction,
    ) -> RpcResult<Value> {
        let denied = || error(403, "Bot collaboration forbidden");
        let local = self.mesh.identity.node_id();
        let sender = self
            .bots
            .get_bot(id)
            .map_err(internal)?
            .filter(|b| !b.deleted && &b.host_node_id == origin && b.visible_nodes.contains(local))
            .ok_or_else(denied)?;
        if request.action == "bot_consult" {
            let q: Question = parse(request.payload)?;
            if &q.bot == id || q.text.trim().is_empty() || q.text.len() > 32768 {
                return Err(denied());
            }
            let target = self.local_bot(&q.bot)?;
            if target.record.deleted
                || target.record.sleep_status == BotSleepStatus::Sleeping
                || !target.record.visible_nodes.contains(origin)
            {
                return Err(denied());
            }
            let home = self.thread(target.record.home_thread_id.as_ref().ok_or_else(denied)?)?;
            if home.bot_id.as_ref() != Some(&q.bot)
                || home.thread_kind != ThreadKind::BotHome
                || &home.origin_node_id != local
            {
                return Err(denied());
            }
            let (thread, turn) = self.start_consult(&target, &home, local, q.text).await?;
            return self.consultation_result(&thread, &turn, None).await;
        }
        let call = goal_call(&request.action, request.payload)?;
        let group = super::planning::room_id(&call).ok_or_else(invalid)?.clone();
        self.check_goal_member(&sender, &group)?;
        // Supplying the issuer also disables forwarding when the room belongs elsewhere.
        self.dispatch_goal(group, call, Some(origin)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn broker_limits_apply_after_json_escaping() {
        let body = "🤝\n\u{0000}".repeat(40000);
        for value in [
            json!({"final_text":body}),
            json!({"messages":["first",body]}),
        ] {
            let result = bounded(value);
            assert_eq!(result["truncated"], true);
            assert!(serde_json::to_vec(&result).unwrap().len() <= MAX_TOOL_BYTES);
            if let Some(text) = result["final_text"].as_str() {
                assert!(body.starts_with(text) && !text.is_empty())
            } else {
                assert_eq!(result["messages"], json!(["first"]))
            }
        }
    }
}
