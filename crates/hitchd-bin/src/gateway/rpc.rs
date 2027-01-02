use super::orchestration::orchestration_error;
use super::{GatewayState, WorkspaceService, now_ms, workspace::Prompt};
use hitchd_orchestrator::WorkerProfileRegistry;
use hitchd_protocol::*;
use serde::Serialize;
use serde_json::{Value, json};
use std::path::PathBuf;

pub type RpcResult<T> = Result<T, JsonRpcError>;

pub(super) fn response(id: JsonRpcId, result: RpcResult<Value>) -> JsonRpcResponse {
    let jsonrpc = JsonRpcVersion::V2;
    match result {
        Ok(result) => JsonRpcResponse::Success(JsonRpcSuccess {
            jsonrpc,
            id,
            result,
        }),
        Err(error) => JsonRpcResponse::Failure(JsonRpcFailure { jsonrpc, id, error }),
    }
}

// This is also the inbound mesh allowlist. Host administration stays on /ws.
pub(super) fn target(call: &RpcCall) -> RpcResult<Option<&NodeId>> {
    Ok(match call {
        RpcCall::NodeSettingsGet(p) | RpcCall::NodeAgentsProbe(p) => Some(&p.target_node_id),
        RpcCall::NodeSkillsStatus(p) => p.target_node_id.as_ref(),
        RpcCall::NodeSkillsInstall(p) | RpcCall::NodeSkillsUninstall(p) => {
            p.target_node_id.as_ref()
        }
        RpcCall::NodeSettingsPatch(p) => Some(&p.target_node_id),
        RpcCall::NodeBuiltinPiProvidersGet(p) => Some(&p.target_node_id),
        RpcCall::NodeBuiltinPiProvidersPut(p) => Some(&p.target_node_id),
        RpcCall::NodeSelfUpgrade(p) => p.target_node_id.as_ref(),
        RpcCall::ObservabilityTraceWaterfall(_) => None,
        RpcCall::ObservabilityMeshDashboard(_) => None,
        RpcCall::WorkspaceListDir(p) => p.target_node_id.as_ref(),
        RpcCall::WorkspaceReadFile(p) => p.target_node_id.as_ref(),
        RpcCall::WorkspaceDiff(p) => p.target_node_id.as_ref(),
        RpcCall::QuotaStatusGet(p) => p.target_node_id.as_ref(),
        RpcCall::QuotaCooldownClear(p) => p.target_node_id.as_ref(),
        RpcCall::MeshSyncWorkspace(p) => p.target_node_id.as_ref(),
        RpcCall::MeshPushArtifact(p) => Some(&p.target_node_id),
        RpcCall::MeshListArtifacts(p) => p.target_node_id.as_ref(),
        RpcCall::MountLeaseAcquire(p) => p.target_node_id.as_ref(),
        RpcCall::MountLeaseRenew(p) => p.target_node_id.as_ref(),
        RpcCall::MountLeaseRelease(p) => p.target_node_id.as_ref(),
        RpcCall::MountLeaseVerify(p) => p.target_node_id.as_ref(),
        RpcCall::PtySpawn(p) => Some(&p.target_node_id),
        RpcCall::PtyList(p) => Some(&p.target_node_id),
        RpcCall::PtyAttach(p) => Some(&p.target_node_id),
        RpcCall::PtyDetach(p) => Some(&p.target_node_id),
        RpcCall::PtyResize(p) => Some(&p.target_node_id),
        RpcCall::PtyExportExcerpt(p) => p.target_node_id.as_ref(),
        RpcCall::PtyRemove(p) => p.target_node_id.as_ref(),
        RpcCall::PtyKill(p) => Some(&p.target_node_id),
        RpcCall::PtyWriteInput(p) => p.target_node_id.as_ref(),
        RpcCall::AgentCapabilitiesRefresh(p) => p.node_id.as_ref(),
        _ => return Err(unknown()),
    })
}

pub(super) fn error(code: i32, message: &str) -> JsonRpcError {
    JsonRpcError {
        code,
        message: message.into(),
        data: None,
    }
}

pub(super) fn internal<T>(_: T) -> JsonRpcError {
    error(-32603, "Internal error")
}

impl GatewayState {
    pub(super) fn diagnostic(&self, context: &str, cause: impl std::fmt::Display) -> JsonRpcError {
        let message = self
            .redactor
            .redact_diagnostic(&format!("{context}: {cause}"));
        eprintln!("{}", json!({"component":"gateway","message":message}));
        error(-32603, &message)
    }
}

pub(super) fn invalid() -> JsonRpcError {
    error(-32602, "Invalid params")
}

pub(super) fn conflict(actual: u64) -> JsonRpcError {
    JsonRpcError {
        data: Some(json!({"actual_revision":actual})),
        ..error(409, "Revision conflict")
    }
}

fn unknown() -> JsonRpcError {
    error(-32601, "Method not found")
}

pub(super) fn encode(value: impl Serialize) -> RpcResult<Value> {
    serde_json::to_value(value).map_err(internal)
}

// M2 socket extensions are local to the gateway until the shared method table includes them.
pub(super) enum Call {
    Standard(RpcCall),
    Remote(NodeId, RpcCall),
    Create(ThreadCreateParams, Option<PathBuf>),
    Unsubscribe(ThreadId),
}

pub(super) fn parse(mut value: Value, state: &GatewayState) -> RpcResult<Call> {
    if value["jsonrpc"] != "2.0" || !value["method"].is_string() {
        return Err(error(-32600, "Invalid Request"));
    }
    if value["method"] == "thread.unsubscribe" {
        return serde_json::from_value(value["params"]["thread_id"].clone())
            .map(Call::Unsubscribe)
            .map_err(|_| invalid());
    }
    let method =
        serde_json::from_value::<RpcMethod>(value["method"].clone()).map_err(|_| unknown())?;
    if value["method"]
        .as_str()
        .is_some_and(|m| m.starts_with("group.") || m.starts_with("bot.routine_"))
    {
        state.require_bots()?;
    }
    if method == RpcMethod::ThreadCreate {
        let path = serde_json::from_value(value["params"]["workspace_path"].clone())
            .map_err(|_| invalid())?;
        if let Some(params) = value["params"].as_object_mut() {
            params
                .entry("permission_mode")
                .or_insert(json!(PermissionMode::Ask));
        }
        let params: ThreadCreateParams =
            serde_json::from_value(value["params"].take()).map_err(|_| invalid())?;
        if state.remote(&params.target_node_id) && params.mount_id.is_some() {
            // workspace_path is a local socket extension. Only the owner resolves a remote mount.
            return Ok(Call::Remote(
                params.target_node_id.clone(),
                RpcCall::ThreadCreate(params),
            ));
        }
        state.local(&params.target_node_id)?;
        return Ok(Call::Create(params, path));
    }
    if method == RpcMethod::NodeSettingsGet
        && value["params"].is_object()
        && (value["params"]["target_node_id"].is_null() || value["params"]["target_node_id"] == "")
    {
        value["params"]["target_node_id"] = json!(state.registry.config().node_id);
    }
    if method == RpcMethod::WorkspaceDiff
        && value["params"].is_object()
        && value["params"]["turn_id"].is_null()
    {
        value["params"]["turn_id"] = json!("latest");
    }
    let call: RpcCall = serde_json::from_value(value).map_err(|_| invalid())?;
    if let Some(target) = state.chat_target(&call)? {
        return Ok(Call::Remote(target, call));
    }
    match &call {
        RpcCall::WorkspaceListDir(WorkspaceListDirParams {
            mount_id,
            target_node_id,
            ..
        })
        | RpcCall::WorkspaceReadFile(WorkspaceReadFileParams {
            mount_id,
            target_node_id,
            ..
        }) => {
            if let Some(owner) =
                state.resolve_remote_mount_owner(mount_id, target_node_id.as_ref())?
            {
                state.require_bot_peer(&owner)?;
                return Ok(Call::Remote(owner, call));
            }
            if let Some(target) = target_node_id {
                state.local(target)?;
            }
        }
        RpcCall::ThreadCancel(p) | RpcCall::ThreadRollback(p) => {
            if let Some(id) = &p.target_node_id {
                state.local(id)?;
            }
        }
        // Terminal commands must stay in wire order with binary input.
        RpcCall::PtySpawn(_)
        | RpcCall::PtyList(_)
        | RpcCall::PtyAttach(_)
        | RpcCall::PtyDetach(_)
        | RpcCall::PtyResize(_)
        | RpcCall::PtyExportExcerpt(_)
        | RpcCall::PtyRemove(_)
        | RpcCall::PtyKill(_)
        | RpcCall::PtyWriteInput(_) => {}
        _ => {
            if let Ok(dest) = target(&call) {
                if let Some(id) = dest.filter(|id| state.remote(id)) {
                    return Ok(Call::Remote(id.clone(), call));
                }
            }
        }
    }
    // A confirmed paste must fit in one bounded input frame.
    if matches!(&call, RpcCall::PtyWriteInput(p) if p.data.len() > super::pty::MAX_PAYLOAD) {
        return Err(error(429, "PTY input exceeds 256 KiB"));
    }
    Ok(Call::Standard(call))
}

impl GatewayState {
    pub(super) fn require_bots(&self) -> RpcResult<()> {
        if self.bots_enabled {
            Ok(())
        } else {
            Err(error(-32004, "Bot subsystem is disabled"))
        }
    }

    pub(super) fn check_bot_call(&self, call: &RpcCall) -> RpcResult<()> {
        match call {
            RpcCall::InboxListProposals(_)
                if !self.bots_enabled && !self.ticket_proposals()?.is_empty() =>
            {
                Ok(())
            }
            RpcCall::InboxResolveProposal(p) if p.proposal_id.0.starts_with("ticket:") => Ok(()),
            RpcCall::InboxListProposals(_)
            | RpcCall::InboxResolveProposal(_)
            | RpcCall::GroupCreate(_)
            | RpcCall::GroupGet(_)
            | RpcCall::GroupUpdate(_)
            | RpcCall::GroupDelete(_)
            | RpcCall::GroupSetMemberMuted(_)
            | RpcCall::GroupList(_)
            | RpcCall::GroupAddMember(_)
            | RpcCall::GroupRemoveMember(_)
            | RpcCall::GroupPostMessage(_)
            | RpcCall::GroupListMessages(_)
            | RpcCall::GroupSyncSince(_)
            | RpcCall::BotBindingList(_)
            | RpcCall::BotBindingUpsert(_)
            | RpcCall::BotBindingDelete(_)
            | RpcCall::BotTakeover(_)
            | RpcCall::BotRelease(_)
            | RpcCall::BotProfileUpsert(_)
            | RpcCall::TakeoverList(_)
            | RpcCall::TakeoverBind(_)
            | RpcCall::TakeoverUnbind(_) => self.require_bots(),
            call if super::bot_owner::handles(call) || super::planning::room_id(call).is_some() => {
                self.require_bots()
            }
            _ => Ok(()),
        }
    }

    pub(super) fn remote(&self, target: &NodeId) -> bool {
        !target.0.is_empty() && target != self.mesh.identity.node_id()
    }

    pub(super) fn local(&self, target: &NodeId) -> RpcResult<()> {
        if target.0 != self.registry.config().node_id {
            return Err(error(404, "Unknown target node"));
        }
        Ok(())
    }

    fn workspace(&self) -> RpcResult<&dyn WorkspaceService> {
        self.workspace
            .as_deref()
            .ok_or_else(|| error(-32001, "Workspace service not mounted"))
    }

    pub(super) async fn dispatch_prompt(
        self: &std::sync::Arc<Self>,
        p: ThreadPromptParams,
        mind_access_mode: BotMindAccessMode,
        turn_id: Option<TurnId>,
    ) -> RpcResult<Value> {
        let _admission = self.admit_thread(&p.thread_id)?;
        let _ = self.cancel_pending_continuations(&p.thread_id, "user_message");
        let overrides = super::runtime::PromptOverrides {
            permission_mode: p.permission_mode,
            mind_access_mode,
            turn_id,
            ..Default::default()
        };
        encode(
            self.prompt_with_overrides(p.thread_id, Prompt::Text(p.text), overrides)
                .await?,
        )
    }

    pub(super) async fn dispatch(self: &std::sync::Arc<Self>, call: RpcCall) -> RpcResult<Value> {
        self.check_bot_call(&call)?;
        if let Some(id) = super::planning::room_id(&call) {
            return self.dispatch_goal(id.clone(), call, None).await;
        }
        if super::bot_owner::handles(&call) {
            return self.dispatch_owner_bot(call, None).await;
        }
        let profiles = WorkerProfileRegistry::new(self.hub.storage.clone());
        match call {
            RpcCall::TicketList(_)
            | RpcCall::TicketGet(_)
            | RpcCall::TicketEvents(_)
            | RpcCall::TicketSyncSince(_)
            | RpcCall::TicketCreate(_)
            | RpcCall::TicketUpdate(_)
            | RpcCall::TicketAssign(_)
            | RpcCall::TicketClaim(_)
            | RpcCall::TicketStart(_)
            | RpcCall::TicketComment(_)
            | RpcCall::TicketBlock(_)
            | RpcCall::TicketSubmitReview(_)
            | RpcCall::TicketReview(_)
            | RpcCall::TicketTransfer(_)
            | RpcCall::TicketClose(_)
            | RpcCall::TicketReopen(_)
            | RpcCall::TicketCancel(_)
            | RpcCall::TicketHoldSet(_) => self.dispatch_ticket(call, None).await,
            RpcCall::GroupCreate(_)
            | RpcCall::GroupGet(_)
            | RpcCall::GroupUpdate(_)
            | RpcCall::GroupDelete(_)
            | RpcCall::GroupSetMemberMuted(_)
            | RpcCall::GroupList(_)
            | RpcCall::GroupAddMember(_)
            | RpcCall::GroupRemoveMember(_)
            | RpcCall::GroupPostMessage(_)
            | RpcCall::GroupListMessages(_)
            | RpcCall::GroupSyncSince(_) => self.dispatch_group(call).await,
            RpcCall::ProfileList(_) => encode(profiles.list().map_err(orchestration_error)?),
            RpcCall::ProfileUpsert(p) => {
                let id = p.profile_id.clone();
                profiles.upsert(p).map_err(orchestration_error)?;
                let saved = profiles
                    .get(&id)
                    .map_err(orchestration_error)?
                    .ok_or_else(invalid)?;
                self.record_and_broadcast_op("profile", &saved.profile_id.0, "upsert", json!(saved))?;
                encode(saved)
            }
            RpcCall::ProfileDelete(p) => {
                let deleted = profiles
                    .delete(&p.profile_id)
                    .map_err(orchestration_error)?;
                if deleted {
                    self.record_and_broadcast_op("profile", &p.profile_id.0, "delete", json!({}))?;
                }
                encode(ProfileDeleteResult { deleted })
            }
            RpcCall::QuotaStatusGet(_) => encode(self.quota_summary()?),
            RpcCall::QuotaCooldownClear(p) => {
                self.breaker()
                    .clear_cooldown(self.mesh.identity.node_id(), &p.adapter)
                    .map_err(internal)?;
                encode(self.publish_quota()?)
            }
            RpcCall::WorkspaceHandoff(p) => encode(self.workspace_handoff(p).await?),
            RpcCall::OrchestratorTasksList(p) => {
                self.check_parent_target(p.target_node_id.as_ref())?;
                encode(self.orchestration_snapshot(&p.parent_thread_id, None)?)
            }
            RpcCall::OrchestratorGateResolve(p) => {
                self.check_parent_target(p.target_node_id.as_ref())?;
                self.resolve_worker_gate(p,true).await?;
                encode(OrchestratorGateResolveResult { resolved:true })
            }
            RpcCall::OrchestratorTaskCancel(p) => {
                self.check_parent_target(p.target_node_id.as_ref())?;
                self.cancel_worker_task(p).await
            }
            RpcCall::OrchestratorHoldSet(p) => {
                self.check_parent_target(p.target_node_id.as_ref())?;
                encode(self.orchestration_snapshot(&p.parent_thread_id, Some(p.hold))?)
            }
            RpcCall::ThreadHandoff(p) => encode(self.handoff(p).await?),
            RpcCall::MeshListArtifacts(p) => encode(
                self.artifacts()?
                    .list_artifacts(p.issue_id.as_ref(), p.thread_id.as_ref())
                    .map_err(internal)?,
            ),
            RpcCall::MeshPushArtifact(_) | RpcCall::MeshSyncWorkspace(_) => {
                self.transfer(self.mesh.identity.node_id(), call).await
            }
            RpcCall::HostsList(_)
            | RpcCall::HostsAdvertiseLinkCreate(_)
            | RpcCall::HostsServerPairAdd(_)
            | RpcCall::HostsSshScanConfig(_)
            | RpcCall::HostsSshTargetUpsert(_)
            | RpcCall::HostsSshTargetDismiss(_)
            | RpcCall::HostsSshTargetRestore(_)
            | RpcCall::HostsSshTransportSet(_)
            | RpcCall::HostsRelayConfigure(_)
            | RpcCall::HostsRelayInvite(_)
            | RpcCall::HostsRelayPair(_)
            | RpcCall::HostsRelayRevoke(_)
            | RpcCall::HostsSshConnectBootstrap(_) => self.hosts(call).await,
            RpcCall::PrefsUiSurfaceGet(_) => encode(
                self.hub
                    .storage
                    .get_workbench_preferences()
                    .map_err(internal)?,
            ),
            RpcCall::PrefsUiSurfacePut(p) => {
                let prefs = p.prefs;
                let family = &prefs.terminal_font_family;
                if family.trim().is_empty()
                    || family.len() > 256
                    || family.contains(char::is_control)
                    || !(6..=72).contains(&prefs.terminal_font_size)
                    || !(1.0..=3.0).contains(&prefs.terminal_line_height)
                {
                    return Err(invalid());
                }
                let now = now_ms();
                self.hub
                    .storage
                    .put_workbench_preferences(&prefs, &now.to_string(), now)
                    .map_err(internal)?;
                encode(prefs)
            }
            RpcCall::ThreadList(params) => encode(self.list_chats(params).await?),
            RpcCall::InboxResolvePermission(params) => self.resolve_permission(params, None),
            RpcCall::NodeSkillsStatus(_)
            | RpcCall::NodeSkillsInstall(_)
            | RpcCall::NodeSkillsUninstall(_) => {
                let state = self.clone();
                tokio::task::spawn_blocking(move || state.skills(call))
                    .await
                    .map_err(internal)?
            }
            RpcCall::NodeSettingsGet(p) => {
                self.local(&p.target_node_id)?;
                encode(self.settings(None)?)
            }
            RpcCall::NodeSettingsPatch(p) => {
                self.local(&p.target_node_id)?;
                let changed = p.patch.daily_api_cap_usd.is_some();
                let snapshot = self.settings(Some(p))?;
                if changed {
                    self.publish_quota()?;
                }
                encode(snapshot)
            }
            RpcCall::NodeAgentsProbe(p) => {
                self.local(&p.target_node_id)?;
                encode(self.probe_agents().await?)
            }
            RpcCall::NodeBuiltinPiProvidersGet(p) => {
                self.local(&p.target_node_id)?;
                encode(self.providers(None)?)
            }
            RpcCall::NodeBuiltinPiProvidersPut(p) => {
                self.local(&p.target_node_id)?;
                encode(self.providers(Some(p))?)
            }
            RpcCall::NodeSelfUpgrade(p) => encode(self.self_upgrade(p).await?),
            RpcCall::ObservabilityTraceWaterfall(p) => encode(self.trace_waterfall(p).await?),
            RpcCall::ObservabilityMeshDashboard(p) => encode(self.mesh_dashboard(p, true).await?),
            RpcCall::ThreadPrompt(p) => self.dispatch_prompt(p, BotMindAccessMode::ReadWrite, None).await,
            RpcCall::ThreadSteer(p) => {
                self.steer(p).await?;
                Ok(Value::Null)
            }
            RpcCall::ThreadSetModel(p) => encode(self.set_model(p).await?),
            RpcCall::ThreadDelete(p) => encode(self.delete_thread(p, None).await?),
            RpcCall::ThreadCancel(p) => {
                let _admission = self.admit_thread(&p.thread_id)?;
                let cancelled_cont =
                    self.cancel_pending_continuations(&p.thread_id, "user_cancelled")?;
                match self.cancel(p) {
                    Ok(()) => Ok(Value::Null),
                    Err(_) if !cancelled_cont.is_empty() => Ok(Value::Null),
                    Err(err) => Err(err),
                }
            }
            RpcCall::InboxList(_) => encode(self.chat_inbox()),
            RpcCall::InboxListProposals(_) => {
                if !self.bots_enabled {
                    return encode(self.ticket_proposals()?);
                }
                encode(self.hub.storage.pending_proposals().map_err(internal)?)
            }
            RpcCall::InboxResolveProposal(params) => encode(self.resolve_proposal(params).await?),
            RpcCall::ThreadRollback(p) => {
                let _admission = self.admit_thread(&p.thread_id)?;
                let _ = self.cancel_pending_continuations(&p.thread_id, "user_rollback");
                encode(self.workspace()?.rollback(p).await?)
            }
            RpcCall::WorkspaceInspectCandidate(p) => encode(
                self.inspect_candidate_on_node(p.target_node_id.as_ref(), &p.path).await?,
            ),
            RpcCall::WorkspaceListDir(_) | RpcCall::WorkspaceReadFile(_) => {
                self.preview_workspace(call).await
            }
            RpcCall::WorkspaceDiff(p) => encode(self.workspace()?.diff(p).await?),
            RpcCall::WorkspaceSubmitReviewBatch(p) => {
                let _admission = self.admit_thread(&p.thread_id)?;
                let _ = self.cancel_pending_continuations(&p.thread_id, "user_review");
                encode(self.workspace()?.submit_review_batch(p).await?)
            }
            RpcCall::ThreadQueueList(_)
            | RpcCall::ThreadQueueEnqueue(_)
            | RpcCall::ThreadQueueEdit(_)
            | RpcCall::ThreadQueueRemove(_)
            | RpcCall::TurnContinuationList(_)
            | RpcCall::TurnContinuationCancel(_)
            | RpcCall::AgentCapabilitiesRefresh(_) => self.dispatch_lody(call).await,
            RpcCall::ProjectList(_)
            | RpcCall::ProjectGet(_)
            | RpcCall::ProjectUpsert(_)
            | RpcCall::ProjectDelete(_)
            | RpcCall::MountList(_)
            | RpcCall::MountUpsert(_)
            | RpcCall::MountDelete(_)
            | RpcCall::MountLeaseAcquire(_)
            | RpcCall::MountLeaseRenew(_)
            | RpcCall::MountLeaseRelease(_)
            | RpcCall::MountLeaseVerify(_)
            | RpcCall::BotBindingList(_)
            | RpcCall::BotBindingUpsert(_)
            | RpcCall::BotBindingDelete(_)
            | RpcCall::BotTakeover(_)
            | RpcCall::BotRelease(_)
            | RpcCall::TakeoverList(_)
            | RpcCall::TakeoverBind(_)
            | RpcCall::TakeoverUnbind(_) => self.dispatch_m5(call).await,
            _ => Err(unknown()),
        }
    }
}
