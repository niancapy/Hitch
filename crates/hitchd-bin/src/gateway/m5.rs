//! Projects, mounts, fencing leases and opt-in Bot operations.

use super::{
    GatewayState, RpcResult,
    mesh::mesh_error,
    now_ms,
    orchestration::orchestration_error,
    rpc::{encode, error, internal, invalid},
};
use hitchd_mesh::{
    bot_token::{
        SignedBotCapabilityToken, issue_bot_capability_token_with_mounts,
        verify_bot_capability_token_with_mount,
    },
    hlc::HlcClock,
    oplog::MeshOplogStore,
    relay::Route,
    transport::MeshFrame,
};
use hitchd_orchestrator::{
    OrchestratorError,
    bot_host::{BotHostManager, NoopBotRuntimeLifecycle, assert_node_visible},
    bot_mind::{BotMindError, BotMindStore},
    takeover::ProjectTakeoverManager,
};
use hitchd_protocol::*;
use hitchd_workspace::{LeaseStore, WorkspaceError};
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;
use uuid::Uuid;

pub const DEFAULT_BOT_TOKEN_TTL_MS: i64 = 5 * 60 * 1000;
const REMOTE_BOT_DISPATCH_TIMEOUT: Duration = Duration::from_secs(60);

fn proto_lease(lease: hitchd_workspace::MountLease) -> MountLease {
    MountLease {
        mount_id: lease.mount_id,
        holder_run_id: lease.holder_run_id,
        holder_node_id: lease.holder_node_id,
        lease_epoch: lease.lease_epoch,
        expires_at_ms: lease.expires_at_ms,
    }
}

pub(super) fn workspace_lease_error(err: WorkspaceError) -> JsonRpcError {
    match err {
        WorkspaceError::MountLocked {
            holder_run_id,
            holder_node_id,
            lease_epoch,
            expires_at_ms,
        } => JsonRpcError {
            code: 409,
            message: "Mount is currently locked by another run".into(),
            data: Some(json!({
                "holder_run_id": holder_run_id,
                "holder_node_id": holder_node_id,
                "lease_epoch": lease_epoch,
                "expires_at_ms": expires_at_ms,
            })),
        },
        WorkspaceError::StaleLease => error(409, "Stale or inactive mount lease"),
        WorkspaceError::InvalidExpiry => invalid(),
        other => internal(other),
    }
}

fn bot_error(err: OrchestratorError) -> JsonRpcError {
    match err {
        OrchestratorError::BotMind(BotMindError::ReadOnlyAccessDenied) => {
            error(403, "Read-only access denied for bot mind mutation")
        }
        OrchestratorError::BotMind(BotMindError::CommitNotFound(oid)) => {
            error(404, &format!("Unknown bot mind commit: {oid}"))
        }
        OrchestratorError::BotMind(BotMindError::Invalid(msg)) => error(-32602, msg),
        OrchestratorError::Invalid(msg) if msg.contains("not found") || msg.contains("unknown") => {
            error(404, msg)
        }
        other => orchestration_error(other),
    }
}

impl GatewayState {
    pub(super) fn build_bots_and_takeovers(
        storage: Arc<hitchd_storage::Storage>,
        mind_store: Arc<BotMindStore>,
    ) -> (BotHostManager, ProjectTakeoverManager) {
        let takeovers = ProjectTakeoverManager::new(storage.clone()).with_deferred_broadcast();
        let bots = BotHostManager::new(storage, mind_store, Arc::new(NoopBotRuntimeLifecycle))
            .with_takeover_updates(takeovers.update_sender())
            .with_deferred_broadcast();
        (bots, takeovers)
    }

    pub fn bots(&self) -> &BotHostManager {
        &self.bots
    }

    pub fn takeovers(&self) -> &ProjectTakeoverManager {
        &self.takeovers
    }

    pub(super) fn record_and_broadcast_op(
        &self,
        entity_kind: &str,
        entity_id: &str,
        op_action: &str,
        payload: Value,
    ) -> RpcResult<()> {
        self.record_with_store(
            &mut self.oplog_store()?,
            entity_kind,
            entity_id,
            op_action,
            payload,
        )
    }

    fn oplog_store(&self) -> RpcResult<MeshOplogStore<'_>> {
        MeshOplogStore::open(
            &self.data_dir(),
            &self.hub.storage,
            self.mesh.identity.node_id().clone(),
            self.redactor.clone(),
        )
        .map_err(internal)
    }

    fn record_with_store(
        &self,
        store: &mut MeshOplogStore<'_>,
        entity_kind: &str,
        entity_id: &str,
        op_action: &str,
        payload: Value,
    ) -> RpcResult<()> {
        let op = store
            .record_local_op(entity_kind, entity_id, op_action, payload)
            .map_err(internal)?;
        self.mesh.broadcast_oplog_ops(vec![op]);
        Ok(())
    }

    pub fn issue_bot_token(
        &self,
        bot_id: &BotId,
        project_id: Option<&ProjectId>,
        ttl_ms: i64,
    ) -> RpcResult<BotCapabilityToken> {
        let bot = self
            .bots
            .get_bot(bot_id)
            .map_err(bot_error)?
            .ok_or_else(|| error(404, "Unknown bot"))?;
        let allowed_profiles = if let Some(project_id) = project_id {
            let active: Vec<ProjectTakeover> = self
                .takeovers
                .list(TakeoverListParams {
                    project_id: Some(project_id.clone()),
                    bot_id: Some(bot_id.clone()),
                })
                .map_err(bot_error)?
                .into_iter()
                .filter(|t| t.active)
                .collect();
            if active.is_empty() {
                return Err(error(403, "Bot has no active takeover for project"));
            }
            if active.iter().any(|t| t.allowed_profiles.is_empty()) {
                Vec::new()
            } else {
                active
                    .into_iter()
                    .flat_map(|t| t.allowed_profiles.into_iter().map(|p| p.0))
                    .collect()
            }
        } else {
            Vec::new()
        };
        let allowed_mount_ids: Vec<MountId> = self
            .hub
            .storage
            .list_bot_device_bindings(bot_id)
            .map_err(internal)?
            .into_iter()
            .filter(|binding| {
                bot.visible_nodes.contains(&binding.node_id)
                    && project_id.is_none_or(|pid| binding.project_id.as_ref() == Some(pid))
            })
            .map(|binding| binding.mount_id)
            .collect();
        let signed = issue_bot_capability_token_with_mounts(
            &self.mesh.identity,
            bot.bot_id,
            bot.visible_nodes,
            allowed_profiles,
            allowed_mount_ids,
            now_ms(),
            ttl_ms,
        )
        .map_err(|err| error(403, &err.to_string()))?;
        Ok(signed.into())
    }

    pub fn verify_incoming_bot_token(
        &self,
        token: &BotCapabilityToken,
        requested_profile: Option<&str>,
    ) -> RpcResult<()> {
        self.verify_incoming_bot_token_with_mount(token, requested_profile, None)
    }

    pub fn verify_incoming_bot_token_with_mount(
        &self,
        token: &BotCapabilityToken,
        requested_profile: Option<&str>,
        requested_mount_id: Option<&MountId>,
    ) -> RpcResult<()> {
        let signed: SignedBotCapabilityToken = token.clone().into();
        verify_bot_capability_token_with_mount(
            &signed,
            &self.mesh.peers,
            &self.mesh.identity,
            self.mesh.identity.node_id(),
            requested_profile,
            requested_mount_id,
            now_ms(),
        )
        .map_err(|err| error(403, &err.to_string()))
    }

    pub fn verify_incoming_bot_token_from(
        &self,
        expected_issuer: &NodeId,
        expected_bot_id: Option<&BotId>,
        token: &BotCapabilityToken,
        requested_profile: Option<&str>,
    ) -> RpcResult<()> {
        self.verify_incoming_bot_token_for_mount(
            expected_issuer,
            expected_bot_id,
            token,
            requested_profile,
            None,
        )
    }

    pub fn verify_incoming_bot_token_for_mount(
        &self,
        expected_issuer: &NodeId,
        expected_bot_id: Option<&BotId>,
        token: &BotCapabilityToken,
        requested_profile: Option<&str>,
        requested_mount_id: Option<&MountId>,
    ) -> RpcResult<()> {
        if token.issuer_node_id != *expected_issuer {
            return Err(error(
                403,
                "Bot capability token issuer does not match route origin",
            ));
        }
        if let Some(expected_bot) = expected_bot_id
            && token.bot_id != *expected_bot
        {
            return Err(error(403, "Bot capability token bot_id mismatch"));
        }
        self.verify_incoming_bot_token_with_mount(token, requested_profile, requested_mount_id)
    }

    /// Host-side first fence + signed token issuance + target-side second fence dispatch.
    pub async fn dispatch_bot_remote_request(
        &self,
        target_node_id: &NodeId,
        bot_id: &BotId,
        project_id: Option<&ProjectId>,
        requested_profile: Option<&str>,
        call: RpcCall,
    ) -> RpcResult<Value> {
        let bot = self
            .bots
            .get_bot(bot_id)
            .map_err(bot_error)?
            .ok_or_else(|| error(404, "Unknown bot"))?;
        assert_node_visible(&bot, target_node_id)
            .map_err(|err| error(403, &err.to_string()))?;
        if let (Some(project_id), Some(profile)) = (project_id, requested_profile) {
            self.takeovers
                .assert_bot_can_dispatch(
                    project_id,
                    bot_id,
                    &ProfileId(profile.to_owned()),
                    target_node_id,
                )
                .map_err(|err| error(403, &err.to_string()))?;
        }
        let token = self.issue_bot_token(bot_id, project_id, DEFAULT_BOT_TOKEN_TTL_MS)?;
        self.dispatch_bot_remote_with_token(target_node_id, token, requested_profile, call)
            .await
    }

    /// Dispatches a cross-node RPC carrying an explicit `BotCapabilityToken` for target-node
    /// cryptographic and visibility verification.
    pub async fn dispatch_bot_remote_with_token(
        &self,
        target_node_id: &NodeId,
        token: BotCapabilityToken,
        requested_profile: Option<&str>,
        call: RpcCall,
    ) -> RpcResult<Value> {
        let bot_id = token.bot_id.clone();
        self.dispatch_bot_remote_with_token_as(
            target_node_id,
            Some(&bot_id),
            token,
            requested_profile,
            call,
        )
        .await
    }

    pub async fn dispatch_bot_remote_with_token_as(
        &self,
        target_node_id: &NodeId,
        claimed_bot_id: Option<&BotId>,
        token: BotCapabilityToken,
        requested_profile: Option<&str>,
        call: RpcCall,
    ) -> RpcResult<Value> {
        self.dispatch_bot_frame(target_node_id, json!({
            "bot_id": claimed_bot_id,
            "token": token,
            "requested_profile": requested_profile,
            "call": call,
        })).await
    }

    pub(super) async fn dispatch_bot_frame(
        &self, target_node_id: &NodeId, request: Value,
    ) -> RpcResult<Value> {
        self.dispatch_bot_frame_with_timeout(target_node_id, request, REMOTE_BOT_DISPATCH_TIMEOUT).await
    }

    pub(super) async fn dispatch_bot_frame_with_timeout(
        &self, target_node_id: &NodeId, mut request: Value, window: Duration,
    ) -> RpcResult<Value> {
        let request_id = Uuid::new_v4().to_string();
        request["request_id"] = json!(request_id);
        let mut frames = self.mesh.router.subscribe();
        let frame = MeshFrame::Event(json!({"bot_dispatch": request}));
        self.mesh
            .router
            .route_binary_stream(target_node_id, frame)
            .map_err(mesh_error)?;
        let expected_peer = target_node_id.clone();
        timeout(window, async move {
            loop {
                match frames.recv().await {
                    Ok((route, MeshFrame::Event(value)))
                        if route.origin_node_id == expected_peer && (route.is_direct() || route.is_origin_verified()) =>
                    {
                        let Some(reply) = value.get("bot_dispatch_reply") else {
                            continue;
                        };
                        if reply["request_id"].as_str() != Some(request_id.as_str()) {
                            continue;
                        }
                        if reply["ok"] == true {
                            return Ok(reply["result"].clone());
                        }
                        let err: JsonRpcError = serde_json::from_value(reply["error"].clone())
                            .unwrap_or_else(|_| error(403, "Remote bot dispatch rejected"));
                        return Err(err);
                    }
                    Ok(_) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        return Err(error(502, "Mesh router closed"));
                    }
                }
            }
        })
        .await
        .map_err(|_| error(408, "Remote bot dispatch timed out"))?
    }

    pub(super) fn receive_bot_dispatch(self: &Arc<Self>, route: Route, value: Value) {
        if !(route.is_direct() || route.is_origin_verified()) {
            return;
        }
        let Some(req) = value.get("bot_dispatch") else {
            return;
        };
        let Some(request_id) = req["request_id"].as_str().map(str::to_owned) else {
            return;
        };
        let peer = route.origin_node_id.clone();
        let state = self.clone();
        let req = req.clone();
        tokio::spawn(async move {
            let outcome: RpcResult<Value> = async {
                state.require_bots()?;
                let token: BotCapabilityToken = serde_json::from_value(req["token"].clone())
                    .map_err(|_| error(403, "Invalid bot capability token"))?;
                let expected_bot_id = match req.get("bot_id") {
                    None | Some(Value::Null) => None,
                    Some(raw) => Some(
                        serde_json::from_value::<BotId>(raw.clone())
                            .map_err(|_| error(403, "Invalid bot_id in bot dispatch"))?,
                    ),
                };
                let requested_profile = req["requested_profile"].as_str().map(str::to_owned);
                state.verify_incoming_bot_token_from(
                    &route.origin_node_id,
                    expected_bot_id.as_ref(),
                    &token,
                    requested_profile.as_deref(),
                )?;
                if let Some(action) = req.get("collaboration") {
                    if req.get("call").is_some()
                        || req.get("bot_dm").is_some()
                        || expected_bot_id.is_none()
                    {
                        return Err(error(403, "Ambiguous bot dispatch"));
                    }
                    state.local(&route.target_node_id)?;
                    state.require_bot_peer(&route.origin_node_id)?;
                    let action: super::collaboration::BotAction =
                        serde_json::from_value(action.clone()).map_err(|_| invalid())?;
                    if action.action.starts_with("ticket_") {
                        let seat: Option<super::tickets::agents::Seat> =
                            serde_json::from_value(req["ticket_seat"].clone())
                                .map_err(|_| error(403, "Invalid ticket seat"))?;
                        return state
                            .receive_ticket_action(
                                &route.origin_node_id,
                                &token,
                                seat.as_ref(),
                                action,
                            )
                            .await;
                    }
                    return state
                        .receive_bot_action(&route.origin_node_id, &token.bot_id, action)
                        .await;
                }
                if let Some(dm) = req.get("bot_dm") {
                    if req.get("call").is_some() {
                        return Err(error(403, "Ambiguous bot dispatch"));
                    }
                    return state.receive_bot_dm(&route.origin_node_id, &token.bot_id,
                        serde_json::from_value(dm.clone()).map_err(|_| invalid())?);
                }
                let forbidden = || error(403, "Method not allowed for bot_dispatch");
                let call: RpcCall =
                    serde_json::from_value(req["call"].clone()).map_err(|_| forbidden())?;
                state.local(&route.target_node_id)?;
                match call {
                    RpcCall::ThreadPrompt(p) => state.incoming_bot_prompt(&route, p).await,
                    RpcCall::NodeAgentsProbe(_) => state.dispatch(call).await,
                    _ => Err(forbidden()),
                }
            }
            .await;
            let reply = match outcome {
                Ok(result) => json!({
                    "bot_dispatch_reply": {
                        "request_id": request_id,
                        "ok": true,
                        "result": result,
                    }
                }),
                Err(err) => json!({
                    "bot_dispatch_reply": {
                        "request_id": request_id,
                        "ok": false,
                        "error": err,
                    }
                }),
            };
            let _ = state
                .mesh
                .router
                .route_binary_stream(&peer, MeshFrame::Event(reply));
        });
    }

    pub(super) async fn dispatch_m5(self: &Arc<Self>, call: RpcCall) -> RpcResult<Value> {
        match call {
            // === Projects ===
            RpcCall::ProjectList(_) => encode(
                self.hub
                    .storage
                    .list_project_summaries()
                    .map_err(internal)?,
            ),
            RpcCall::ProjectGet(p) => encode(
                self.hub
                    .storage
                    .get_project(&p.project_id)
                    .map_err(internal)?
                    .ok_or_else(|| error(404, "Unknown project"))?,
            ),
            RpcCall::ProjectUpsert(p) => {
                if p.project_id.0.trim().is_empty() || p.name.trim().is_empty() {
                    return Err(invalid());
                }
                let max_auto_cycles = if p.max_auto_cycles == 0 {
                    3
                } else {
                    p.max_auto_cycles
                };
                self.record_and_broadcast_op(
                    "project",
                    &p.project_id.0,
                    "upsert",
                    json!({
                        "name": p.name,
                        "conventions_path": p.conventions_path,
                        "max_auto_cycles": max_auto_cycles,
                        "verify_commands": p.verify_commands,
                    }),
                )?;
                encode(
                    self.hub
                        .storage
                        .get_project(&p.project_id)
                        .map_err(internal)?
                        .ok_or_else(invalid)?,
                )
            }
            RpcCall::ProjectDelete(p) => {
                let existed = self
                    .hub
                    .storage
                    .get_project(&p.project_id)
                    .map_err(internal)?
                    .is_some();
                if existed {
                    self.record_and_broadcast_op("project", &p.project_id.0, "delete", json!({}))?;
                }
                encode(ProjectDeleteResult { deleted: existed })
            }

            // === Mounts ===
            RpcCall::MountList(p) => encode(
                self.hub
                    .storage
                    .list_mounts(p.project_id.as_ref())
                    .map_err(internal)?,
            ),
            RpcCall::MountUpsert(p) => {
                if p.mount_id.0.trim().is_empty()
                    || p.project_id.0.trim().is_empty()
                    || p.node_id.0.trim().is_empty()
                    || p.local_path.trim().is_empty()
                {
                    return Err(invalid());
                }
                if self
                    .hub
                    .storage
                    .get_project(&p.project_id)
                    .map_err(internal)?
                    .is_none()
                {
                    return Err(error(404, "Unknown project"));
                }
                // Resolve omissions under the writer lock so a delete cannot race inheritance.
                let op = self.hub.storage.transaction(|tx| {
                    let resolved_label: Option<String> = match p.label.as_deref().map(str::trim) {
                        Some("") => None,
                        Some(label) => Some(label.to_owned()),
                        None => tx.query_row(
                            "SELECT label FROM project_mounts WHERE mount_id = ?1 AND deleted = 0",
                            [&p.mount_id.0],
                            |row| row.get(0),
                        ).optional()?.flatten(),
                    };
                    let mut clock = HlcClock::new(self.mesh.identity.node_id().clone(), 300_000);
                    let op = MeshOplogStore::record_local_op_in(
                        tx, &mut clock, &self.redactor, "mount", &p.mount_id.0, "upsert",
                        json!({
                            "project_id": p.project_id,
                            "label": resolved_label,
                            "node_id": p.node_id,
                            "role": p.role,
                            "local_path": p.local_path,
                            "strategy_kind": p.strategy_kind,
                            "worktree_include": p.worktree_include,
                            "setup_commands": p.setup_commands,
                            "verify_commands": p.verify_commands,
                        }),
                    ).map_err(std::io::Error::other)?;
                    Ok(op)
                }).map_err(internal)?;
                self.mesh.broadcast_oplog_ops(vec![op]);
                encode(
                    self.hub
                        .storage
                        .get_mount(&p.mount_id)
                        .map_err(internal)?
                        .ok_or_else(invalid)?,
                )
            }
            RpcCall::MountDelete(p) => {
                let existed = self
                    .hub
                    .storage
                    .get_mount(&p.mount_id)
                    .map_err(internal)?
                    .is_some();
                if existed {
                    self.record_and_broadcast_op("mount", &p.mount_id.0, "delete", json!({}))?;
                }
                encode(MountDeleteResult { deleted: existed })
            }

            // === Fencing Leases (transparent cross-node routing) ===
            RpcCall::MountLeaseAcquire(_)
            | RpcCall::MountLeaseRenew(_)
            | RpcCall::MountLeaseRelease(_) => self.dispatch_mount_lease(call, None).await,
            RpcCall::MountLeaseVerify(mut p) => {
                if let Some(target) = self.resolve_remote_mount_owner(&p.mount_id, p.target_node_id.as_ref())? {
                    p.target_node_id = Some(target.clone());
                    return self
                        .mesh
                        .request(&target, JsonRpcId::Null, RpcCall::MountLeaseVerify(p))
                        .await;
                }
                let now = now_ms();
                let store = LeaseStore::open(&self.data_dir(), &self.hub.storage)
                    .map_err(workspace_lease_error)?;
                let valid = store
                    .verify_fencing_epoch(&p.mount_id, &p.run_id, p.lease_epoch, now)
                    .is_ok();
                let current = store.get_lease(&p.mount_id).map_err(workspace_lease_error)?;
                let (current_epoch, holder_run_id) = match current {
                    Some(lease) => (
                        Some(lease.lease_epoch),
                        lease.is_active(now).then_some(lease.holder_run_id),
                    ),
                    None => (None, None),
                };
                encode(MountLeaseVerifyResult {
                    valid,
                    current_epoch,
                    holder_run_id,
                })
            }

            RpcCall::BotUpsert(p) => {
                let prev = self.hub.storage.get_bot(&p.bot_id).map_err(internal)?;
                let bot = self.bots.upsert_bot(p, now_ms()).map_err(bot_error)?;
                if let Some(prev) = prev
                    && (prev.default_profile != bot.default_profile
                        || prev.host_node_id != bot.host_node_id
                        || prev.home_thread_id != bot.home_thread_id)
                {
                    if let Some(thread) = &prev.home_thread_id {
                        self.release_idle_endpoint(thread);
                    }
                    if prev.home_thread_id != bot.home_thread_id
                        && let Some(thread) = &bot.home_thread_id
                    {
                        self.release_idle_endpoint(thread);
                    }
                    self.bots.invalidate_mind_sessions(&bot.bot_id);
                }
                self.record_and_broadcast_op("bot", &bot.bot_id.0, "upsert", json!(bot))?;
                let saved = self
                    .hub
                    .storage
                    .get_bot(&bot.bot_id)
                    .map_err(internal)?
                    .unwrap_or(bot);
                self.bots.publish_update(saved.clone());
                encode(saved)
            }
            RpcCall::BotDelete(p) => {
                let active_bindings = self
                    .hub
                    .storage
                    .list_bot_device_bindings(&p.bot_id)
                    .map_err(internal)?;
                let (deleted, deactivated) = self
                    .bots
                    .delete_bot_with_deactivated(&p.bot_id)
                    .map_err(bot_error)?;
                if deleted {
                    for binding in active_bindings {
                        self.record_and_broadcast_op(
                            "bot_binding",
                            &binding.binding_id.0,
                            "delete",
                            json!({}),
                        )?;
                    }
                    for takeover in deactivated {
                        self.record_and_broadcast_op(
                            "takeover",
                            &takeover.takeover_id.0,
                            "delete",
                            json!({}),
                        )?;
                        if let Some(updated) = self
                            .hub
                            .storage
                            .get_project_takeover(&takeover.takeover_id)
                            .map_err(internal)?
                        {
                            self.takeovers.publish_update(updated);
                        }
                    }
                    self.record_and_broadcast_op("bot", &p.bot_id.0, "delete", json!({}))?;
                    if let Some(deleted_bot) = self
                        .hub
                        .storage
                        .get_bot_including_deleted(&p.bot_id)
                        .map_err(internal)?
                    {
                        if let Some(ref home_thread_id) = deleted_bot.home_thread_id {
                            self.release_idle_endpoint(home_thread_id);
                            let _ =
                                self.cancel_pending_continuations(home_thread_id, "thread_deleted");
                        }
                        self.bots.publish_update(deleted_bot);
                    }
                }
                encode(BotDeleteResult { deleted })
            }
            RpcCall::BotMindGet(p) => encode(self.bots.get_mind(&p.bot_id).map_err(bot_error)?),
            RpcCall::BotMindPut(p) => {
                let access_mode = self.bot_mind_access_mode_for_local(&p.bot_id)?;
                encode(self.lody_bot_mind_put_with_access(p, access_mode).await?)
            }
            RpcCall::BotWake(p) => {
                let outcome = self.bots.wake_bot(&p.bot_id, now_ms()).map_err(bot_error)?;
                self.record_and_broadcast_op(
                    "bot",
                    &outcome.bot.bot_id.0,
                    "upsert",
                    json!(outcome.bot),
                )?;
                let saved = self
                    .hub
                    .storage
                    .get_bot(&outcome.bot.bot_id)
                    .map_err(internal)?
                    .unwrap_or(outcome.bot);
                self.bots.publish_update(saved.clone());
                encode(saved)
            }
            RpcCall::BotSleep(p) => {
                let bot = self
                    .bots
                    .sleep_bot(&p.bot_id, now_ms())
                    .map_err(bot_error)?;
                if let Some(id) = &bot.home_thread_id {
                    self.release_idle_endpoint(id);
                }
                self.record_and_broadcast_op("bot", &bot.bot_id.0, "upsert", json!(bot))?;
                let saved = self
                    .hub
                    .storage
                    .get_bot(&bot.bot_id)
                    .map_err(internal)?
                    .unwrap_or(bot);
                self.bots.publish_update(saved.clone());
                encode(saved)
            }
            RpcCall::BotBindingList(p) => {
                if p.bot_id.0.trim().is_empty() {
                    return Err(invalid());
                }
                encode(
                    self.hub
                        .storage
                        .list_bot_device_bindings(&p.bot_id)
                        .map_err(internal)?,
                )
            }
            RpcCall::BotBindingUpsert(p) => {
                if p.bot_id.0.trim().is_empty() || p.mount_id.0.trim().is_empty() {
                    return Err(invalid());
                }
                let _bot = self
                    .hub
                    .storage
                    .get_bot(&p.bot_id)
                    .map_err(internal)?
                    .ok_or_else(|| error(404, "Unknown bot"))?;
                let mount = self
                    .hub
                    .storage
                    .get_mount(&p.mount_id)
                    .map_err(internal)?
                    .ok_or_else(|| error(404, "Unknown mount"))?;
                if let Some(ref node_id) = p.node_id
                    && *node_id != mount.node_id
                {
                    return Err(invalid());
                }
                if let Some(ref project_id) = p.project_id
                    && *project_id != mount.project_id
                {
                    return Err(invalid());
                }
                if let Some(ref local_path) = p.local_path
                    && !local_path.trim().is_empty()
                    && *local_path != mount.local_path
                {
                    return Err(invalid());
                }
                let existing_for_mount = self
                    .hub
                    .storage
                    .list_bot_device_bindings(&p.bot_id)
                    .map_err(internal)?
                    .into_iter()
                    .find(|b| b.mount_id == p.mount_id);
                let binding_id = match p.binding_id {
                    Some(id) => {
                        if id.0.trim().is_empty() {
                            return Err(invalid());
                        }
                        if let Some(existing) = existing_for_mount
                            && existing.binding_id != id
                        {
                            return Err(error(
                                409,
                                "Bot already has an active binding for this mount",
                            ));
                        }
                        id
                    }
                    None => existing_for_mount
                        .map(|b| b.binding_id)
                        .unwrap_or_else(|| BindingId(format!("bind_{}", Uuid::now_v7()))),
                };
                let platform_tag = p.platform_tag.unwrap_or_default();
                let role_label = p
                    .role_label
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "dev".to_owned());
                let workspace_strategy = p.workspace_strategy.unwrap_or(mount.strategy_kind);
                let is_primary = p.is_primary.unwrap_or(false);
                self.record_and_broadcast_op(
                    "bot_binding",
                    &binding_id.0,
                    "upsert",
                    json!({
                        "bot_id": p.bot_id,
                        "project_id": mount.project_id,
                        "mount_id": mount.mount_id,
                        "node_id": mount.node_id,
                        "local_path": mount.local_path,
                        "platform_tag": platform_tag,
                        "role_label": role_label,
                        "preferred_adapter": p.preferred_adapter,
                        "workspace_strategy": workspace_strategy,
                        "is_primary": is_primary,
                    }),
                )?;
                let saved = self
                    .hub
                    .storage
                    .get_bot_device_binding(&binding_id)
                    .map_err(internal)?
                    .ok_or_else(invalid)?;
                encode(saved)
            }
            RpcCall::BotBindingDelete(p) => {
                if p.binding_id.0.trim().is_empty() {
                    return Err(invalid());
                }
                let deleted = self
                    .hub
                    .storage
                    .get_bot_device_binding(&p.binding_id)
                    .map_err(internal)?
                    .is_some();
                if deleted {
                    self.record_and_broadcast_op(
                        "bot_binding",
                        &p.binding_id.0,
                        "delete",
                        json!({}),
                    )?;
                }
                encode(BotBindingDeleteResult { deleted })
            }
            RpcCall::TakeoverList(p) => encode(self.takeovers.list(p).map_err(bot_error)?),
            RpcCall::TakeoverBind(p) => encode(self.bind_takeover_and_replicate(p)?),
            RpcCall::TakeoverUnbind(p) => {
                let tid = p.takeover_id.clone();
                let unbound = self.takeovers.unbind(p, now_ms()).map_err(bot_error)?;
                if unbound {
                    self.record_and_broadcast_op("takeover", &tid.0, "delete", json!({}))?;
                    if let Some(updated) = self
                        .hub
                        .storage
                        .get_project_takeover(&tid)
                        .map_err(internal)?
                    {
                        self.bots.invalidate_mind_sessions(&updated.bot_id);
                        self.takeovers.publish_update(updated);
                    }
                }
                encode(TakeoverUnbindResult { unbound })
            }
            RpcCall::BotTakeover(p) => {
                let bind = TakeoverBindParams {
                    takeover_id: Some(p.takeover_id),
                    project_id: p.project_id,
                    bot_id: p.bot_id,
                    role: p.role,
                    autonomy_mode: p.autonomy_mode,
                    allowed_profiles: p.allowed_profiles,
                };
                encode(self.bind_takeover_and_replicate(bind)?)
            }
            RpcCall::BotRelease(p) => {
                let tid = p.takeover_id.clone();
                let unbound = self
                    .takeovers
                    .unbind(TakeoverUnbindParams { takeover_id: p.takeover_id }, now_ms())
                    .map_err(bot_error)?;
                if unbound {
                    self.record_and_broadcast_op("takeover", &tid.0, "delete", json!({}))?;
                    if let Some(updated) = self
                        .hub
                        .storage
                        .get_project_takeover(&tid)
                        .map_err(internal)?
                    {
                        self.bots.invalidate_mind_sessions(&updated.bot_id);
                        self.takeovers.publish_update(updated);
                    }
                }
                Ok(Value::Null)
            }
            _ => Err(error(-32601, "Method not found")),
        }
    }

    fn bind_takeover_and_replicate(&self, p: TakeoverBindParams) -> RpcResult<ProjectTakeover> {
        let (takeover, deactivated) = self
            .takeovers
            .bind_with_deactivated(p, now_ms())
            .map_err(bot_error)?;
        for old in deactivated {
            self.bots.invalidate_mind_sessions(&old.bot_id);
            self.record_and_broadcast_op("takeover", &old.takeover_id.0, "delete", json!({}))?;
            if let Some(updated) = self
                .hub
                .storage
                .get_project_takeover(&old.takeover_id)
                .map_err(internal)?
            {
                self.takeovers.publish_update(updated);
            }
        }
        self.bots.invalidate_mind_sessions(&takeover.bot_id);
        self.record_and_broadcast_op(
            "takeover",
            &takeover.takeover_id.0,
            "upsert",
            json!(takeover),
        )?;
        let saved = self
            .hub
            .storage
            .get_project_takeover(&takeover.takeover_id)
            .map_err(internal)?
            .unwrap_or(takeover);
        self.takeovers.publish_update(saved.clone());
        Ok(saved)
    }

    pub(super) async fn dispatch_mount_lease(
        &self,
        call: RpcCall,
        remote_route: Option<&Route>,
    ) -> RpcResult<Value> {
        let remote_origin = if let Some(route) = remote_route {
            if !(route.is_direct() || route.is_origin_verified()) {
                return Err(error(
                    403,
                    "Mount lease mutation requires an authenticated origin",
                ));
            }
            Some(&route.origin_node_id)
        } else {
            None
        };
        match call {
            RpcCall::MountLeaseAcquire(mut p) => {
                if remote_origin.is_none()
                    && let Some(target) =
                        self.resolve_remote_mount_owner(&p.mount_id, p.target_node_id.as_ref())?
                {
                    p.target_node_id = Some(target.clone());
                    return self
                        .mesh
                        .request(&target, JsonRpcId::Null, RpcCall::MountLeaseAcquire(p))
                        .await;
                }
                if p.run_id.0.trim().is_empty() || p.holder_node_id.0.trim().is_empty() {
                    return Err(invalid());
                }
                if let Some(origin) = remote_origin
                    && p.holder_node_id != *origin
                {
                    return Err(error(
                        403,
                        "holder_node_id must match authenticated origin node",
                    ));
                }
                let mount = self
                    .hub
                    .storage
                    .get_mount(&p.mount_id)
                    .map_err(internal)?
                    .ok_or_else(|| error(404, "Unknown mount"))?;
                if mount.node_id != *self.mesh.identity.node_id() {
                    return Err(error(404, "Mount does not belong to this node"));
                }
                if mount.strategy_kind == WorkspaceStrategyKind::ReadOnly {
                    return Err(error(
                        403,
                        "Read-only mount cannot acquire an exclusive lease",
                    ));
                }
                let mut store = LeaseStore::open(&self.data_dir(), &self.hub.storage)
                    .map_err(workspace_lease_error)?;
                let lease = store
                    .acquire_exclusive_lease(
                        &p.mount_id,
                        &p.run_id,
                        &p.holder_node_id,
                        p.ttl_ms,
                        now_ms(),
                    )
                    .map_err(workspace_lease_error)?;
                encode(proto_lease(lease))
            }
            RpcCall::MountLeaseRenew(mut p) => {
                if remote_origin.is_none()
                    && let Some(target) =
                        self.resolve_remote_mount_owner(&p.mount_id, p.target_node_id.as_ref())?
                {
                    p.target_node_id = Some(target.clone());
                    return self
                        .mesh
                        .request(&target, JsonRpcId::Null, RpcCall::MountLeaseRenew(p))
                        .await;
                }
                let store = LeaseStore::open(&self.data_dir(), &self.hub.storage)
                    .map_err(workspace_lease_error)?;
                if let Some(origin) = remote_origin
                    && let Some(existing) = store.get_lease(&p.mount_id).map_err(workspace_lease_error)?
                    && existing.holder_node_id != *origin
                {
                    return Err(error(403, "Mount lease holder does not match origin node"));
                }
                let lease = store
                    .renew_lease_checked(
                        &p.mount_id,
                        &p.run_id,
                        remote_origin,
                        p.lease_epoch,
                        p.ttl_ms,
                        now_ms(),
                    )
                    .map_err(workspace_lease_error)?;
                encode(proto_lease(lease))
            }
            RpcCall::MountLeaseRelease(mut p) => {
                if remote_origin.is_none()
                    && let Some(target) =
                        self.resolve_remote_mount_owner(&p.mount_id, p.target_node_id.as_ref())?
                {
                    p.target_node_id = Some(target.clone());
                    return self
                        .mesh
                        .request(&target, JsonRpcId::Null, RpcCall::MountLeaseRelease(p))
                        .await;
                }
                let store = LeaseStore::open(&self.data_dir(), &self.hub.storage)
                    .map_err(workspace_lease_error)?;
                if let Some(origin) = remote_origin
                    && let Some(existing) = store.get_lease(&p.mount_id).map_err(workspace_lease_error)?
                    && existing.holder_node_id != *origin
                {
                    return Err(error(403, "Mount lease holder does not match origin node"));
                }
                store
                    .release_lease_checked(&p.mount_id, &p.run_id, remote_origin, p.lease_epoch)
                    .map_err(workspace_lease_error)?;
                Ok(Value::Null)
            }
            _ => unreachable!(),
        }
    }

    pub(super) fn resolve_remote_mount_owner(
        &self,
        mount_id: &MountId,
        explicit_target: Option<&NodeId>,
    ) -> RpcResult<Option<NodeId>> {
        if let Some(node) = explicit_target {
            if self.remote(node) {
                return Ok(Some(node.clone()));
            }
            return Ok(None);
        }
        if let Some(mount) = self.hub.storage.get_mount(mount_id).map_err(internal)?
            && self.remote(&mount.node_id)
        {
            return Ok(Some(mount.node_id));
        }
        Ok(None)
    }
}
