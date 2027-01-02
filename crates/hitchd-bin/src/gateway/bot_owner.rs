//! Owner requests enter from the local socket or one verified Mesh hop.
//! A receiving host resolves only its own records and never forwards a call.
use super::{
    GatewayState, RpcResult,
    lody::lody_bot_error,
    now_ms,
    rpc::{encode, error, internal, invalid},
};
use hitchd_orchestrator::bot_host::BotMindProvider;
use hitchd_protocol::*;
use rusqlite::params;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use uuid::Uuid;

fn valid_worker_id(id: &ThreadId) -> bool {
    !id.0.trim().is_empty()
        && !super::events::is_room_seat(id)
        && !["chat_", "home_", "consult_"]
            .iter()
            .any(|prefix| id.0.starts_with(prefix))
}

pub(super) fn handles(call: &RpcCall) -> bool {
    matches!(
        call,
        RpcCall::BotCreate(_)
            | RpcCall::BotList(_)
            | RpcCall::BotUpsert(_)
            | RpcCall::BotUpdate(_)
            | RpcCall::BotGet(_)
            | RpcCall::BotDelete(_)
            | RpcCall::BotSleep(_)
            | RpcCall::BotWake(_)
            | RpcCall::BotSend(_)
            | RpcCall::BotWorkerRunsList(_)
            | RpcCall::BotMindListFiles(_)
            | RpcCall::BotMindTopicGet(_)
            | RpcCall::BotMindGet(_)
            | RpcCall::BotMindPut(_)
            | RpcCall::BotMindHistory(_)
            | RpcCall::BotMindRollback(_)
            | RpcCall::BotMemorySearch(_)
            | RpcCall::BotMemoryForget(_)
            | RpcCall::BotRoutineList(_)
            | RpcCall::BotRoutineGet(_)
            | RpcCall::BotRoutineCreate(_)
            | RpcCall::BotRoutineUpdate(_)
            | RpcCall::BotRoutinePause(_)
            | RpcCall::BotRoutineResume(_)
            | RpcCall::BotRoutineRun(_)
            | RpcCall::BotRoutineDelete(_)
    )
}

impl GatewayState {
    pub(super) fn require_bot_peer(&self, node: &NodeId) -> RpcResult<()> {
        if self.mesh.peers.get_peer(node).map_err(internal)?.is_none() {
            return Err(error(403, "Bot host or controller is no longer paired"));
        }
        Ok(())
    }

    pub(super) fn local_bot(&self, id: &BotId) -> RpcResult<BotDetails> {
        let bot = self
            .hub
            .storage
            .bot_details(Some(id))
            .map_err(internal)?
            .pop()
            .ok_or_else(|| error(404, "Unknown bot on host"))?;
        if bot.record.host_node_id != *self.mesh.identity.node_id() {
            return Err(error(403, "Wrong bot host"));
        }
        Ok(bot)
    }

    pub(super) async fn bot_catalog(
        &self,
        local_only: bool,
        resolve: bool,
    ) -> RpcResult<Vec<BotDetails>> {
        let mut rows = self.hub.storage.bot_details(None).map_err(internal)?;
        let mut projected: std::collections::HashSet<_> = rows
            .iter()
            .filter(|b| self.remote(&b.record.host_node_id))
            .map(|b| b.record.host_node_id.clone())
            .collect();
        rows.retain(|b| b.record.host_node_id == *self.mesh.identity.node_id());
        if !local_only {
            let peers = self.mesh.peers.list_peers().map_err(internal)?;
            let pages = futures::future::join_all(peers.into_iter().map(|p| async move {
                let host = p.peer_node_id;
                let list = RpcCall::BotList(BotListParams {
                    target_node_id: Some(host.clone()),
                });
                let reply = self
                    .mesh
                    .request_with_timeout(&host, JsonRpcId::Null, list, Duration::from_secs(3))
                    .await;
                (host, reply)
            }))
            .await;
            for (host, reply) in pages {
                let page: Vec<BotDetails> = match reply {
                    Ok(page) => serde_json::from_value(page).map_err(internal)?,
                    Err(e) if matches!(e.code, 403 | 404 | 408 | -32004) => continue,
                    Err(e) => return Err(e),
                };
                if page
                    .iter()
                    .any(|b| b.record.host_node_id != host || b.record.deleted)
                {
                    return Err(error(403, "Invalid host in bot list"));
                }
                projected.remove(&host);
                rows.extend(page);
            }
            if resolve && !projected.is_empty() {
                return Err(error(
                    404,
                    "A bot host is offline, disabled or unpaired. Use a bot ID",
                ));
            }
        }
        Ok(rows)
    }

    async fn resolve_bot(&self, selector: &str, inbound: bool) -> RpcResult<(BotId, NodeId)> {
        hitchd_orchestrator::bot_host::validate_bot_id(&BotId(
            selector.strip_prefix('@').unwrap_or(selector).into(),
        ))
        .map_err(lody_bot_error)?;
        if !selector.starts_with('@')
            && let Some(row) = self
                .hub
                .storage
                .get_bot_including_deleted(&BotId(selector.into()))
                .map_err(internal)?
        {
            if row.deleted {
                return Err(error(404, "Deleted bot ID. Use @slug for a handle"));
            }
            return Ok((row.bot_id, row.host_node_id));
        }
        // A controller sends canonical IDs. Never reinterpret a stale route as a handle.
        if inbound && !selector.starts_with('@') {
            return Err(error(404, "Unknown bot ID on host"));
        }
        let rows = self.bot_catalog(inbound, true).await?;
        let slug = selector.strip_prefix('@').unwrap_or(selector);
        let matches: Vec<_> = rows
            .iter()
            .filter(|b| b.record.bot_id.0 == selector || b.slug.as_deref() == Some(slug))
            .collect();
        if let [b] = matches.as_slice() {
            return Ok((b.record.bot_id.clone(), b.record.host_node_id.clone()));
        }
        let missing = matches.is_empty();
        let candidates = if missing {
            rows.iter().take(10).collect()
        } else {
            matches
        };
        let ids = candidates
            .iter()
            .map(|b| format!("{} ({})", b.record.bot_id.0, b.record.host_node_id.0))
            .collect::<Vec<_>>()
            .join(", ");
        Err(error(
            if missing { 404 } else { 409 },
            &format!(
                "{} bot. Candidates: {ids}",
                if missing {
                    "Unknown or offline"
                } else {
                    "Ambiguous"
                }
            ),
        ))
    }

    pub(super) async fn dispatch_owner_bot(
        self: &Arc<Self>,
        mut call: RpcCall,
        origin: Option<&NodeId>,
    ) -> RpcResult<Value> {
        let host = self.mesh.identity.node_id();
        if let RpcCall::BotMindRollback(p) = &call {
            hitchd_orchestrator::bot_mind::validate_commit_oid(&p.commit_oid)
                .map_err(|e| lody_bot_error(e.into()))?;
        }
        let mut resolved = None;
        let target = match &mut call {
            RpcCall::BotCreate(p) => p.target_node_id.clone().unwrap_or_else(|| host.clone()),
            RpcCall::BotList(p) => p.target_node_id.clone().unwrap_or_else(|| host.clone()),
            RpcCall::BotUpsert(p) => {
                if let Some(home) = &p.home_thread_id {
                    super::events::require_public_thread(home)?;
                }
                if let Some(old) = self
                    .hub
                    .storage
                    .get_bot_including_deleted(&p.bot_id)
                    .map_err(internal)?
                    && (old.host_node_id != p.host_node_id || old.deleted)
                {
                    return Err(error(409, "Cannot transfer or revive a bot via upsert"));
                }
                p.host_node_id.clone()
            }
            other => {
                let key = match other {
                    RpcCall::BotRoutineList(p) => &mut p.bot,
                    RpcCall::BotRoutineGet(p) => &mut p.bot,
                    RpcCall::BotRoutineCreate(p) => &mut p.bot,
                    RpcCall::BotRoutineUpdate(p) => &mut p.bot,
                    RpcCall::BotRoutinePause(p) => &mut p.bot,
                    RpcCall::BotRoutineResume(p) => &mut p.bot,
                    RpcCall::BotRoutineRun(p) => &mut p.bot,
                    RpcCall::BotRoutineDelete(p) => &mut p.bot,
                    RpcCall::BotUpdate(p) => &mut p.bot,
                    RpcCall::BotSend(p) => &mut p.bot,
                    RpcCall::BotMemorySearch(p) => &mut p.bot,
                    RpcCall::BotMemoryForget(p) => &mut p.bot,
                    RpcCall::BotGet(p) | RpcCall::BotMindGet(p) => &mut p.bot_id.0,
                    RpcCall::BotWorkerRunsList(p) => &mut p.bot_id.0,
                    RpcCall::BotMindListFiles(p) => &mut p.bot_id.0,
                    RpcCall::BotMindTopicGet(p) => &mut p.bot_id.0,
                    RpcCall::BotWake(p) => &mut p.bot_id.0,
                    RpcCall::BotSleep(p) => &mut p.bot_id.0,
                    RpcCall::BotDelete(p) => &mut p.bot_id.0,
                    RpcCall::BotMindPut(p) => &mut p.bot_id.0,
                    RpcCall::BotMindHistory(p) => &mut p.bot_id.0,
                    RpcCall::BotMindRollback(p) => &mut p.bot_id.0,
                    _ => return Err(invalid()),
                };
                let (id, target) = self.resolve_bot(key, origin.is_some()).await?;
                key.clone_from(&id.0);
                resolved = Some(id);
                target
            }
        };
        if &target != host {
            if origin.is_some() || target.0.is_empty() {
                return Err(error(403, "Wrong bot host"));
            }
            self.require_bot_peer(&target)?;
            let workers = matches!(call, RpcCall::BotWorkerRunsList(_));
            let reply = self.mesh.request(&target, JsonRpcId::Null, call).await?;
            if workers {
                let page: BotWorkerRunsListResult =
                    serde_json::from_value(reply).map_err(internal)?;
                if page.host_node_id != target
                    || Some(&page.bot_id) != resolved.as_ref()
                    || page.runs.len() > 200
                    || page.runs.iter().any(|run| !valid_worker_id(&run.thread_id))
                {
                    return Err(error(403, "Invalid worker list origin"));
                }
                // Opaque worker IDs carry no host. Hints only route reads, never authorize them.
                self.require_bot_peer(&target)?;
                let mut ids: std::collections::HashSet<_> =
                    page.runs.iter().map(|r| &r.thread_id).collect();
                let mut hosts = self.worker_hosts.lock().unwrap();
                for (id, node) in hosts.iter() {
                    if node != &target
                        && ids.contains(id)
                        && self.mesh.peers.get_peer(node).map_err(internal)?.is_some()
                    {
                        return Err(error(403, "Worker thread belongs to another paired host"));
                    }
                }
                hosts.retain(|(id, _)| !ids.contains(id));
                for run in page.runs.iter().rev() {
                    if ids.remove(&run.thread_id) {
                        hosts.push_front((run.thread_id.clone(), target.clone()));
                    }
                }
                hosts.truncate(4096);
                drop(hosts);
                return encode(page);
            }
            return Ok(reply);
        }
        let bot = resolved.as_ref().map(|id| self.local_bot(id)).transpose()?;
        if origin.is_some()
            && bot
                .as_ref()
                .is_some_and(|b| b.record.home_thread_id.is_none())
            && matches!(
                call,
                RpcCall::BotMindPut(_) | RpcCall::BotMindRollback(_) | RpcCall::BotMemoryForget(_)
            )
        {
            return Err(error(403, "Remote mind mutation requires a bound BotHome"));
        }
        match call {
            RpcCall::BotList(p) => encode(
                self.bot_catalog(origin.is_some() || p.target_node_id.is_some(), false)
                    .await?,
            ),
            RpcCall::BotGet(_) => encode(bot.unwrap()),
            RpcCall::BotRoutineList(_)
            | RpcCall::BotRoutineGet(_)
            | RpcCall::BotRoutineCreate(_)
            | RpcCall::BotRoutineUpdate(_)
            | RpcCall::BotRoutineRun(_)
            | RpcCall::BotRoutinePause(_)
            | RpcCall::BotRoutineResume(_)
            | RpcCall::BotRoutineDelete(_) => {
                self.dispatch_routine(bot.unwrap(), call, origin.unwrap_or(host))
                    .await
            }
            RpcCall::BotCreate(p) => {
                let state = self.clone();
                tokio::task::spawn_blocking(move || state.owner_create(p))
                    .await
                    .map_err(internal)?
            }
            RpcCall::BotUpdate(p) => self.owner_update(p),
            RpcCall::BotSend(p) => {
                self.owner_send(bot.unwrap(), p, origin.unwrap_or(host), None)
                    .await
            }
            RpcCall::BotMemorySearch(p) => {
                let store = self.tool_mind.clone();
                encode(
                    tokio::task::spawn_blocking(move || store.search(&BotId(p.bot), &p.query))
                        .await
                        .map_err(internal)?
                        .map_err(|e| lody_bot_error(e.into()))?,
                )
            }
            RpcCall::BotMemoryForget(p) => {
                let state = self.clone();
                let id = BotId(p.bot);
                let bot_id = id.clone();
                tokio::task::spawn_blocking(move || {
                    state.bots.edit_mind_checked(
                        &id,
                        BotMindAccessMode::ReadWrite,
                        now_ms(),
                        |_| {
                            state
                                .tool_mind
                                .forget(&id, &p.fact_or_topic, "Owner request")?;
                            BotMindProvider::read_mind(state.tool_mind.as_ref(), &id)
                        },
                    )
                })
                .await
                .map_err(internal)?
                .map_err(lody_bot_error)?;
                if let Some(home) = &bot.unwrap().record.home_thread_id {
                    self.release_idle_endpoint(home);
                }
                self.publish_mind_update(&bot_id)?;
                encode(BotMemoryForgetResult { forgotten: true })
            }
            RpcCall::BotWorkerRunsList(p) => {
                let record = bot.unwrap().record;
                let runs = if let Some(home) = record.home_thread_id.clone() {
                    self.check_bot_home(&self.thread(&home)?, &record)?;
                    let storage = self.hub.storage.clone();
                    let limit = p.limit.unwrap_or(50).min(200);
                    tokio::task::spawn_blocking(move || storage.bot_worker_runs(&home, limit))
                        .await
                        .map_err(internal)?
                        .map_err(internal)?
                } else {
                    Vec::new()
                };
                encode(BotWorkerRunsListResult {
                    bot_id: p.bot_id,
                    host_node_id: host.clone(),
                    runs,
                })
            }
            RpcCall::BotMindListFiles(p) => {
                let store = self.tool_mind.clone();
                let id = p.bot_id.clone();
                let files = tokio::task::spawn_blocking(move || store.list_mind_files(&id))
                    .await
                    .map_err(internal)?
                    .map_err(lody_bot_error)?;
                encode(BotMindListFilesResult {
                    bot_id: p.bot_id,
                    host_node_id: host.clone(),
                    files,
                })
            }
            RpcCall::BotMindTopicGet(p) => {
                let store = self.tool_mind.clone();
                let node = host.clone();
                encode(
                    tokio::task::spawn_blocking(move || store.get_mind_file(p, node))
                        .await
                        .map_err(internal)?
                        .map_err(lody_bot_error)?,
                )
            }
            RpcCall::BotMindGet(_) => {
                let docs = self.dispatch_m5(call).await?;
                Ok(self.redactor.redact_json(&docs))
            }
            RpcCall::BotMindPut(ref p) => {
                for text in [p.soul_md.as_ref(), p.memory_md.as_ref()]
                    .into_iter()
                    .flatten()
                {
                    self.tool_mind
                        .reject_secrets(text)
                        .map_err(|_| error(-32602, "SecretDetected"))?;
                }
                self.dispatch_m5(call).await
            }
            RpcCall::BotMindHistory(_) | RpcCall::BotMindRollback(_) => {
                self.dispatch_lody(call).await
            }
            RpcCall::BotDelete(_) => {
                let row = bot.unwrap().record;
                let _guard = if let Some(id) = &row.home_thread_id {
                    let thread = self.thread(id)?;
                    self.check_bot_home(&thread, &row)?;
                    Some(self.stop_bot_home(&thread).await?)
                } else {
                    None
                };
                self.dispatch_m5(call).await
            }
            _ => self.dispatch_m5(call).await,
        }
    }

    pub(super) async fn owner_send(
        self: &Arc<Self>,
        bot: BotDetails,
        mut p: BotSendParams,
        origin: &NodeId,
        turn_id: Option<TurnId>,
    ) -> RpcResult<Value> {
        if p.text.trim().is_empty() {
            return Err(invalid());
        }
        let id = bot
            .record
            .home_thread_id
            .clone()
            .ok_or_else(|| error(409, "Missing BotHome"))?;
        let thread = self.thread(&id)?;
        self.check_bot_home(&thread, &bot.record)?;
        let _admission = self.admit_thread(&id)?;
        p.request_id = p
            .request_id
            .as_deref()
            .map(Uuid::parse_str)
            .transpose()
            .map_err(|_| invalid())?
            .map(|id| id.to_string());
        if let Some(key) = &p.request_id {
            let digest = Sha256::digest(serde_json::to_vec(&p).map_err(internal)?);
            let existing=self.hub.storage.transaction(|tx|{
                if tx.execute("INSERT OR IGNORE INTO bot_send_requests(origin_node_id,request_id,digest) VALUES(?,?,?)",params![origin.0,key,&digest[..]])?==1 {
                    return Ok(None);
                }
                Ok(Some(tx.query_row("SELECT digest,receipt FROM bot_send_requests WHERE origin_node_id=? AND request_id=?",params![origin.0,key],
                    |r|Ok((r.get::<_,Vec<u8>>(0)?,r.get::<_,Option<String>>(1)?)))?))
            }).map_err(internal)?;
            if let Some((previous, receipt)) = existing {
                if previous != digest[..] {
                    return Err(error(409, "Request ID reused with different parameters"));
                }
                return serde_json::from_str(
                    &receipt.ok_or_else(|| error(409, "Request in progress or outcome unknown"))?,
                )
                .map_err(internal);
            }
        }
        let dispatch = async {
            if bot.record.sleep_status == BotSleepStatus::Sleeping {
                return Err(error(409, "Bot is sleeping. Wake it before sending"));
            }
            let (thread_id, turn_id) = if p.mode == BotSendMode::Consult {
                self.start_consult(&bot, &thread, origin, p.text).await?
            } else {
                let prompt = ThreadPromptParams {
                    thread_id: id.clone(),
                    text: p.text,
                    permission_mode: None,
                };
                let turn = self
                    .dispatch_prompt(prompt, BotMindAccessMode::ReadWrite, turn_id)
                    .await?;
                (id.clone(), serde_json::from_value(turn).map_err(internal)?)
            };
            encode(BotSendResult {
                bot_id: bot.record.bot_id,
                slug: bot.slug,
                host_node_id: bot.record.host_node_id,
                thread_id,
                turn_id,
                accepted: true,
            })
        }
        .await;
        if let Some(key) = p.request_id {
            self.hub.storage.transaction(|tx|{
                match &dispatch {
                    Ok(reply)=>tx.execute("UPDATE bot_send_requests SET receipt=? WHERE origin_node_id=? AND request_id=?",params![reply.to_string(),origin.0,key])?,
                    Err(_)=>tx.execute("DELETE FROM bot_send_requests WHERE origin_node_id=? AND request_id=?",params![origin.0,key])?,
                };
                Ok(())
            }).map_err(internal)?;
        }
        dispatch
    }
}

impl GatewayState {
    pub(super) fn remote_bot_thread(&self, id: &ThreadId) -> RpcResult<Option<NodeId>> {
        let encoded =
            id.0.strip_prefix("home_")
                .or_else(|| id.0.strip_prefix("consult_"))
                .and_then(|s| s.split_once('_'))
                .and_then(|(node, _)| hex::decode(node).ok())
                .and_then(|bytes| String::from_utf8(bytes).ok());
        let host = match encoded {
            Some(node) => Some(NodeId(node)),
            None => self.hub.storage.bot_thread_host(id).map_err(internal)?,
        };
        if let Some(host) = host {
            return Ok(self.remote(&host).then_some(host));
        }
        if !valid_worker_id(id) {
            return Ok(None);
        }
        let hint = self
            .worker_hosts
            .lock()
            .unwrap()
            .iter()
            .find(|(thread, _)| thread == id)
            .map(|(_, node)| node.clone());
        if hint.is_some() && self.hub.storage.get_thread(id).map_err(internal)?.is_none() {
            self.require_bots()?;
            return Ok(hint);
        }
        Ok(None)
    }

    pub(super) fn authorize_bot_subscription(&self, id: &ThreadId, peer: &NodeId) -> RpcResult<()> {
        self.require_bots()?;
        let denied = || error(403, "Outside BotHome scope");
        if id.0.starts_with("consult_") {
            return match self.consultations.lock().unwrap().get(id) {
                Some(session) if &session.controller == peer => Ok(()),
                Some(_) => Err(denied()),
                None => Err(error(404, "Expired consultation")),
            };
        }
        let thread = self.thread(id).map_err(|_| denied())?;
        let home = if thread.thread_kind == ThreadKind::WorkerRun {
            let parent = self
                .hub
                .storage
                .worker_parent(id)
                .map_err(internal)?
                .ok_or_else(denied)?;
            let home = self.thread(&parent).map_err(|_| denied())?;
            if !valid_worker_id(id)
                || thread.origin_node_id != home.origin_node_id
                || (thread.bot_id.is_some() && thread.bot_id != home.bot_id)
            {
                return Err(denied());
            }
            home
        } else {
            thread
        };
        let bot = self.local_bot(home.bot_id.as_ref().ok_or_else(denied)?)?;
        self.check_bot_home(&home, &bot.record)
    }

    fn check_bot_home(&self, home: &ThreadSummary, bot: &BotRecord) -> RpcResult<()> {
        if home.thread_kind != ThreadKind::BotHome
            || home.bot_id.as_ref() != Some(&bot.bot_id)
            || bot.home_thread_id.as_ref() != Some(&home.thread_id)
            || home.origin_node_id != bot.host_node_id
            || home.origin_node_id != *self.mesh.identity.node_id()
        {
            return Err(error(403, "Invalid BotHome"));
        }
        Ok(())
    }
}
