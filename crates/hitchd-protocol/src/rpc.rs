use crate::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub enum JsonRpcVersion {
    #[serde(rename = "2.0")]
    V2,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
#[serde(expecting = "a string, a JavaScript safe integer, or null")]
pub enum JsonRpcId {
    String(String),
    Integer(
        #[serde(with = "crate::safe_int")]
        #[ts(type = "number")]
        i64,
    ),
    Null,
}

#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct JsonRpcRequest {
    pub jsonrpc: JsonRpcVersion,
    pub id: JsonRpcId,
    #[serde(flatten)]
    pub call: RpcCall,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
#[serde(
    expecting = "a JSON-RPC response with a string, safe integer or null ID and exactly one of result or error"
)]
pub enum JsonRpcResponse {
    #[ts(type = "(import('./JsonRpcSuccess').JsonRpcSuccess & { error?: never })")]
    Success(JsonRpcSuccess),
    #[ts(type = "(import('./JsonRpcFailure').JsonRpcFailure & { result?: never })")]
    Failure(JsonRpcFailure),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct JsonRpcSuccess {
    pub jsonrpc: JsonRpcVersion,
    pub id: JsonRpcId,
    pub result: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct JsonRpcFailure {
    pub jsonrpc: JsonRpcVersion,
    pub id: JsonRpcId,
    pub error: JsonRpcError,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct JsonRpcError {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct JsonRpcNotification {
    pub jsonrpc: JsonRpcVersion,
    #[serde(flatten)]
    pub event: RpcEvent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "method", content = "params")]
pub enum RpcEvent {
    #[serde(rename = "event.capabilities_updated")]
    CapabilitiesUpdated(AgentCapabilitiesRefreshResult),
    #[serde(rename = "event.pty_exited")]
    PtyExited(PtyExitedNotification),
    #[serde(rename = "event.pty_removed")]
    PtyRemoved(PtyRemovedNotification),
    #[serde(rename = "event.thread_deleted")]
    ThreadDeleted(ThreadDeletedNotification),
    #[serde(rename = "event.thread_event")]
    ThreadEvent(ThreadEventNotification),
    #[serde(rename = "event.inbox_updated")]
    InboxUpdated(InboxUpdatedNotification),
    #[serde(rename = "event.inbox_item")]
    InboxItem(InboxItem),
    #[serde(rename = "event.proposal_updated")]
    ProposalUpdated(Box<NeedsYouProposal>),
    #[serde(rename = "event.thread")]
    Thread(ThreadEvent),
    #[serde(rename = "event.ssh_bootstrap_progress")]
    SshBootstrapProgress(SshBootstrapProgressEvent),
    #[serde(rename = "event.permission_requested")]
    PermissionRequested(PermissionRequest),
    #[serde(rename = "event.orchestrator_updated")]
    OrchestratorUpdated(OrchestratorUpdatedNotification),
    #[serde(rename = "event.quota_updated")]
    QuotaUpdated(NodeQuotaSummary),
    #[serde(rename = "event.bot_updated")]
    BotUpdated(BotRecord),
    #[serde(rename = "event.ticket_updated")]
    TicketUpdated(Box<TicketChangedNotification>),
    #[serde(rename = "event.ticket_resync")]
    TicketResync(EmptyParams),
    #[serde(rename = "event.group_updated")]
    GroupUpdated(RoomRecord),
    #[serde(rename = "event.group_goal_updated")]
    GroupGoalUpdated(GroupGetParams),
    #[serde(rename = "event.bot_routine_updated")]
    BotRoutineUpdated(BotRoutineChanged),
    #[serde(rename = "event.group_message_received")]
    GroupMessageReceived(RoomMessage),
    #[serde(rename = "event.group_resync")]
    GroupResync(GroupListParams),
    #[serde(rename = "event.takeover_updated")]
    TakeoverUpdated(ProjectTakeover),
    #[serde(rename = "event.queue_updated")]
    QueueUpdated(QueueUpdatedNotification),
    #[serde(rename = "event.turn_continuation_updated")]
    TurnContinuationUpdated(TurnContinuationUpdatedNotification),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadEventNotification {
    pub event: ThreadEvent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct InboxUpdatedNotification {
    pub pending: Vec<PermissionRequest>,
}

// One table drives wire names, dispatch payloads and the client method map.
macro_rules! methods {
    ($($variant:ident: $name:literal ($params:ty) -> $result:ty),+ $(,)?) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
        pub enum RpcMethod {
            $(#[serde(rename = $name)] $variant,)+
        }

        #[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
        #[serde(tag = "method", content = "params")]
        pub enum RpcCall {
            $(#[serde(rename = $name)] $variant($params),)+
            // Authenticated owner-to-controller protocol only. No RpcMethod on /ws.
            #[serde(rename = "mesh.handoff")]
            #[ts(skip)]
            MeshHandoff(Value),
        }

        #[derive(TS)]
        #[ts(tag = "method")]
        pub enum RpcContract {
            $(#[ts(rename = $name)] $variant { params: $params, result: $result },)+
        }
    };
}

methods! {
    PtySpawn: "pty.spawn" (PtySpawnRequest) -> PtySessionSummary,
    PtyList: "pty.list" (PtyListParams) -> Vec<PtySessionSummary>,
    PtyAttach: "pty.attach" (PtyAttachParams) -> PtyAttachResult,
    PtyDetach: "pty.detach" (PtyDetachParams) -> (),
    PtyWriteInput: "pty.write_input" (PtyWriteInputParams) -> PtyWriteInputResult,
    PtyResize: "pty.resize" (PtyResizeParams) -> PtyResizeResult,
    PtyExportExcerpt: "pty.export_excerpt" (PtyExportExcerptParams) -> PtyExportExcerptResult,
    PtyRemove: "pty.remove" (PtyRemoveParams) -> PtyRemoveResult,
    PtyKill: "pty.kill" (PtyKillParams) -> PtyKillResult,
    PrefsUiSurfaceGet: "prefs.ui_surface_get" (EmptyParams) -> UiSurfacePreferences,
    PrefsUiSurfacePut: "prefs.ui_surface_put" (UiSurfacePrefsPutParams) -> UiSurfacePreferences,
    NodeSkillsStatus: "node.skills_status" (NodeSkillsStatusParams) -> NodeSkillsResult,
    NodeSkillsInstall: "node.skills_install" (NodeSkillsChangeParams) -> NodeSkillsResult,
    NodeSkillsUninstall: "node.skills_uninstall" (NodeSkillsChangeParams) -> NodeSkillsResult,
    NodeSettingsGet: "node.settings_get" (NodeTarget) -> NodeSettingsSnapshot,
    NodeSettingsPatch: "node.settings_patch" (NodeSettingsPatchParams) -> NodeSettingsSnapshot,
    NodeAgentsProbe: "node.agents_probe" (NodeTarget) -> Vec<NodeAgentProbeStatus>,
    NodeBuiltinPiProvidersGet: "node.builtin_pi_providers_get" (NodeTarget) -> BuiltinPiProvidersSnapshot,
    NodeBuiltinPiProvidersPut: "node.builtin_pi_providers_put" (BuiltinPiProvidersPutParams) -> BuiltinPiProvidersSnapshot,
    NodeSelfUpgrade: "node.self_upgrade" (NodeSelfUpgradeParams) -> NodeSelfUpgradeResult,
    HostsList: "hosts.list" (EmptyParams) -> HostsListResult,
    HostsAdvertiseLinkCreate: "hosts.advertise_link_create" (AdvertiseLinkCreateParams) -> AccessLinkResult,
    HostsServerPairAdd: "hosts.server_pair_add" (ServerPairAddParams) -> RemoteDaemonServerEntry,
    HostsSshScanConfig: "hosts.ssh_scan_config" (EmptyParams) -> Vec<SshHostTarget>,
    HostsSshTargetUpsert: "hosts.ssh_target_upsert" (SshTargetUpsertParams) -> SshHostTarget,
    HostsSshTargetDismiss: "hosts.ssh_target_dismiss" (SshAliasParams) -> (),
    HostsSshTargetRestore: "hosts.ssh_target_restore" (SshAliasParams) -> (),
    HostsSshTransportSet: "hosts.ssh_transport_set" (SshTransportSetParams) -> SshHostTarget,
    HostsRelayConfigure: "hosts.relay_configure" (RelayConfigureParams) -> RelayState,
    HostsRelayInvite: "hosts.relay_invite" (EmptyParams) -> RelayInviteResult,
    HostsRelayPair: "hosts.relay_pair" (RelayPairParams) -> RemoteDaemonServerEntry,
    HostsRelayRevoke: "hosts.relay_revoke" (RelayRevokeParams) -> (),
    HostsSshConnectBootstrap: "hosts.ssh_connect_bootstrap" (SshConnectBootstrapParams) -> SshBootstrapCompleted,
    ThreadCreate: "thread.create" (ThreadCreateParams) -> ThreadSummary,
    ThreadList: "thread.list" (ThreadListParams) -> Vec<ThreadSummary>,
    ThreadSubscribe: "thread.subscribe" (ThreadSubscribeParams) -> Vec<ThreadEvent>,
    ThreadPrompt: "thread.prompt" (ThreadPromptParams) -> TurnId,
    ThreadSteer: "thread.steer" (ThreadMessageParams) -> (),
    ThreadSetModel: "thread.set_model" (ThreadSetModelParams) -> ThreadSummary,
    ThreadDelete: "thread.delete" (ThreadDeleteParams) -> ThreadDeleteResult,
    ThreadCancel: "thread.cancel" (ThreadTurnParams) -> (),
    ThreadRollback: "thread.rollback" (ThreadTurnParams) -> TurnCheckpoint,
    InboxList: "inbox.list" (EmptyParams) -> Vec<PermissionRequest>,
    InboxListProposals: "inbox.list_proposals" (EmptyParams) -> Vec<InboxItem>,
    InboxResolveProposal: "inbox.resolve_proposal" (InboxResolveProposalParams) -> InboxResolveProposalResult,
    InboxResolvePermission: "inbox.resolve_permission" (InboxResolvePermissionParams) -> (),
    WorkspaceInspectCandidate: "workspace.inspect_candidate" (WorkspaceInspectCandidateParams) -> WorkspaceInspectionSummary,
    WorkspaceListDir: "workspace.list_dir" (WorkspaceListDirParams) -> WorkspaceListDirResult,
    WorkspaceReadFile: "workspace.read_file" (WorkspaceReadFileParams) -> WorkspaceReadFileResult,
    WorkspaceDiff: "workspace.diff" (ThreadTurnParams) -> Vec<DiffFile>,
    WorkspaceSubmitReviewBatch: "workspace.submit_review_batch" (ReviewBatchSubmission) -> TurnId,
    ProjectList: "project.list" (EmptyParams) -> Vec<ProjectSummary>,
    ProjectGet: "project.get" (ProjectGetParams) -> Project,
    ProjectUpsert: "project.upsert" (ProjectUpsertParams) -> Project,
    ProjectDelete: "project.delete" (ProjectDeleteParams) -> ProjectDeleteResult,
    MountList: "mount.list" (MountListParams) -> Vec<ProjectMount>,
    MountUpsert: "mount.upsert" (MountUpsertParams) -> ProjectMount,
    MountDelete: "mount.delete" (MountDeleteParams) -> MountDeleteResult,
    MountLeaseAcquire: "mount.lease_acquire" (MountLeaseAcquireParams) -> MountLease,
    MountLeaseRenew: "mount.lease_renew" (MountLeaseRenewParams) -> MountLease,
    MountLeaseRelease: "mount.lease_release" (MountLeaseReleaseParams) -> (),
    MountLeaseVerify: "mount.lease_verify" (MountLeaseVerifyParams) -> MountLeaseVerifyResult,
    TicketList: "ticket.list" (TicketListParams) -> Vec<TicketRecord>,
    TicketGet: "ticket.get" (TicketGetParams) -> TicketGetResult,
    TicketEvents: "ticket.events" (TicketEventsParams) -> Vec<TicketEventRecord>,
    TicketSyncSince: "ticket.sync_since" (TicketSyncSinceParams) -> Vec<TicketChangedNotification>,
    TicketCreate: "ticket.create" (TicketCreateParams) -> TicketRecord,
    TicketUpdate: "ticket.update" (TicketUpdateParams) -> TicketRecord,
    TicketAssign: "ticket.assign" (TicketAssignParams) -> TicketRecord,
    TicketClaim: "ticket.claim" (TicketClaimParams) -> TicketRecord,
    TicketStart: "ticket.start" (TicketStartParams) -> TicketRecord,
    TicketComment: "ticket.comment" (TicketCommentParams) -> TicketRecord,
    TicketBlock: "ticket.block" (TicketBlockParams) -> TicketRecord,
    TicketSubmitReview: "ticket.submit_review" (TicketSubmitReviewParams) -> TicketRecord,
    TicketReview: "ticket.review" (TicketReviewParams) -> TicketRecord,
    TicketTransfer: "ticket.transfer" (TicketTransferParams) -> TicketRecord,
    TicketClose: "ticket.close" (TicketCloseParams) -> TicketRecord,
    TicketReopen: "ticket.reopen" (TicketReopenParams) -> TicketRecord,
    TicketCancel: "ticket.cancel" (TicketCancelParams) -> TicketRecord,
    TicketHoldSet: "ticket.hold_set" (TicketHoldSetParams) -> TicketRecord,
    GroupGoalGet: "group.goal_get" (GroupGetParams) -> RoomGoal,
    GroupGoalSet: "group.goal_set" (GroupGoalSetParams) -> RoomGoal,
    GroupGoalClear: "group.goal_clear" (GroupGoalClearParams) -> RoomGoal,
    GroupTaskList: "group.task_list" (GroupGetParams) -> Vec<RoomGoalTask>,
    GroupTaskAdd: "group.task_add" (GroupTaskAddParams) -> RoomGoalTask,
    GroupTaskAssign: "group.task_assign" (GroupTaskAssignParams) -> RoomGoalTask,
    GroupTaskUpdate: "group.task_update" (GroupTaskUpdateParams) -> RoomGoalTask,
    GroupTaskCancel: "group.task_cancel" (GroupTaskCancelParams) -> RoomGoalTask,
    BotRoutineList: "bot.routine_list" (BotRoutineListParams) -> Vec<BotRoutine>,
    BotRoutineGet: "bot.routine_get" (BotRoutineGetParams) -> BotRoutine,
    BotRoutineCreate: "bot.routine_create" (BotRoutineCreateParams) -> BotRoutine,
    BotRoutineUpdate: "bot.routine_update" (BotRoutineUpdateParams) -> BotRoutine,
    BotRoutinePause: "bot.routine_pause" (BotRoutineActionParams) -> BotRoutine,
    BotRoutineResume: "bot.routine_resume" (BotRoutineActionParams) -> BotRoutine,
    BotRoutineRun: "bot.routine_run" (BotRoutineActionParams) -> BotSendResult,
    BotRoutineDelete: "bot.routine_delete" (BotRoutineActionParams) -> BotRoutine,
    GroupGet: "group.get" (GroupGetParams) -> RoomRecord,
    GroupUpdate: "group.update" (GroupUpdateParams) -> RoomRecord,
    GroupDelete: "group.delete" (GroupDeleteParams) -> RoomRecord,
    GroupSetMemberMuted: "group.set_member_muted" (GroupSetMemberMutedParams) -> RoomRecord,
    GroupCreate: "group.create" (GroupCreateParams) -> RoomRecord,
    GroupList: "group.list" (GroupListParams) -> Vec<RoomRecord>,
    GroupAddMember: "group.add_member" (GroupAddMemberParams) -> RoomRecord,
    GroupRemoveMember: "group.remove_member" (GroupRemoveMemberParams) -> RoomRecord,
    GroupPostMessage: "group.post_message" (GroupPostMessageParams) -> RoomMessage,
    GroupListMessages: "group.list_messages" (GroupListMessagesParams) -> Vec<RoomMessage>,
    GroupSyncSince: "group.sync_since" (GroupSyncSinceParams) -> RoomPage,
    BotCreate: "bot.create" (BotCreateParams) -> BotCreateResult,
    BotUpdate: "bot.update" (BotUpdateParams) -> BotDetails,
    BotSend: "bot.send" (BotSendParams) -> BotSendResult,
    BotMemorySearch: "bot.memory_search" (BotMemorySearchParams) -> Vec<BotMemoryHit>,
    BotMemoryForget: "bot.memory_forget" (BotMemoryForgetParams) -> BotMemoryForgetResult,
    BotList: "bot.list" (BotListParams) -> Vec<BotDetails>,
    BotGet: "bot.get" (BotGetParams) -> BotDetails,
    BotUpsert: "bot.upsert" (BotUpsertParams) -> BotRecord,
    BotDelete: "bot.delete" (BotDeleteParams) -> BotDeleteResult,
    BotWorkerRunsList: "bot.worker_runs_list" (BotWorkerRunsListParams) -> BotWorkerRunsListResult,
    BotMindListFiles: "bot.mind_list_files" (BotMindListFilesParams) -> BotMindListFilesResult,
    BotMindTopicGet: "bot.mind_topic_get" (BotMindTopicGetParams) -> BotMindTopicGetResult,
    BotMindGet: "bot.mind_get" (BotGetParams) -> BotMindDocuments,
    BotMindPut: "bot.mind_put" (BotMindUpdateParams) -> BotMindDocuments,
    BotWake: "bot.wake" (BotWakeParams) -> BotRecord,
    BotSleep: "bot.sleep" (BotSleepParams) -> BotRecord,
    BotBindingList: "bot.binding_list" (BotBindingListParams) -> Vec<BotDeviceBinding>,
    BotBindingUpsert: "bot.binding_upsert" (BotBindingUpsertParams) -> BotDeviceBinding,
    BotBindingDelete: "bot.binding_delete" (BotBindingDeleteParams) -> BotBindingDeleteResult,
    BotTakeover: "bot.takeover" (ProjectTakeover) -> ProjectTakeover,
    BotRelease: "bot.release" (BotReleaseParams) -> (),
    BotProfileUpsert: "bot.profile_upsert" (BotProfile) -> BotProfile,
    TakeoverList: "takeover.list" (TakeoverListParams) -> Vec<ProjectTakeover>,
    TakeoverBind: "takeover.bind" (TakeoverBindParams) -> ProjectTakeover,
    TakeoverUnbind: "takeover.unbind" (TakeoverUnbindParams) -> TakeoverUnbindResult,
    ProfileList: "profile.list" (EmptyParams) -> Vec<WorkerProfile>,
    ProfileUpsert: "profile.upsert" (WorkerProfile) -> WorkerProfile,
    ProfileDelete: "profile.delete" (ProfileDeleteParams) -> ProfileDeleteResult,
    QuotaStatusGet: "quota.status_get" (QuotaStatusGetParams) -> NodeQuotaSummary,
    QuotaCooldownClear: "quota.cooldown_clear" (QuotaCooldownClearParams) -> NodeQuotaSummary,
    WorkspaceHandoff: "workspace.handoff" (WorkspaceHandoffParams) -> WorkspaceHandoffResult,
    OrchestratorGateResolve: "orchestrator.gate_resolve" (OrchestratorGateResolveParams) -> OrchestratorGateResolveResult,
    OrchestratorTaskCancel: "orchestrator.task_cancel" (OrchestratorTaskCancelParams) -> OrchestratorTaskCancelResult,
    OrchestratorHoldSet: "orchestrator.hold_set" (OrchestratorHoldSetParams) -> OrchestratorSnapshot,
    OrchestratorTasksList: "orchestrator.tasks_list" (OrchestratorTasksListParams) -> OrchestratorSnapshot,
    ThreadHandoff: "thread.handoff" (ThreadHandoffParams) -> ThreadHandoffResult,
    MeshSyncWorkspace: "mesh.sync_workspace" (SyncWorkspaceParams) -> SyncWorkspaceResult,
    MeshPushArtifact: "mesh.push_artifact" (PushArtifactParams) -> RunArtifact,
    MeshListArtifacts: "mesh.list_artifacts" (ListArtifactsParams) -> Vec<RunArtifact>,
    ObservabilityTraceWaterfall: "observability.trace_waterfall" (TraceWaterfallParams) -> TraceWaterfall,
    ObservabilityMeshDashboard: "observability.mesh_dashboard" (MeshDashboardParams) -> MeshResourceDashboard,
    ThreadQueueList: "thread.queue_list" (ThreadQueueListParams) -> ThreadQueueListResult,
    ThreadQueueEnqueue: "thread.queue_enqueue" (ThreadQueueEnqueueParams) -> ThreadQueueEnqueueResult,
    ThreadQueueEdit: "thread.queue_edit" (ThreadQueueEditParams) -> ThreadQueueEditResult,
    ThreadQueueRemove: "thread.queue_remove" (ThreadQueueRemoveParams) -> ThreadQueueRemoveResult,
    TurnContinuationList: "turn.continuation_list" (TurnContinuationListParams) -> TurnContinuationListResult,
    TurnContinuationCancel: "turn.continuation_cancel" (TurnContinuationCancelParams) -> TurnContinuationCancelResult,
    AgentCapabilitiesRefresh: "agent.capabilities_refresh" (AgentCapabilitiesRefreshParams) -> AgentCapabilitiesRefreshResult,
    BotMindHistory: "bot.mind_history" (BotMindHistoryParams) -> BotMindHistoryResult,
    BotMindRollback: "bot.mind_rollback" (BotMindRollbackParams) -> BotMindRollbackResult,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(type = "Record<string, never>")]
pub struct EmptyParams {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeTarget {
    pub target_node_id: NodeId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeSettingsPatchParams {
    pub target_node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expected_revision: u64,
    pub patch: NodeSettingsPatch,
}

#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BuiltinPiProvidersPutParams {
    pub target_node_id: NodeId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expected_revision: u64,
    pub providers: Vec<BuiltinPiProviderConfig>,
    // Write-only secrets, keyed by provider name. Never copy this field into a snapshot.
    pub api_keys: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct HostsListResult {
    pub local_node_id: NodeId,
    pub local_display_name: String,
    pub servers: Vec<RemoteDaemonServerEntry>,
    pub ssh_targets: Vec<SshHostTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub relay_status: Option<RelayStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AdvertiseLinkCreateParams {
    pub bind_addr: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AccessLinkResult {
    pub access_link: String,
    pub payload: AccessLinkPayload,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ServerPairAddParams {
    pub alias: String,
    pub access_link: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SshTargetUpsertParams {
    pub target: SshHostTarget,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SshAliasParams {
    pub ssh_alias: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SshConnectBootstrapParams {
    pub target_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SshBootstrapCompleted {
    pub node_id: NodeId,
    pub detected_agents: Vec<NodeAgentProbeStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadCreateParams {
    pub target_node_id: NodeId,
    pub adapter: AdapterKind,
    pub thread_kind: ThreadKind,
    pub permission_mode: PermissionMode,
    pub mount_id: Option<MountId>,
    pub project_id: Option<ProjectId>,
    pub issue_id: Option<IssueId>,
    pub bot_id: Option<BotId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ThreadListParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mount_id: Option<MountId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadSubscribeParams {
    pub thread_id: ThreadId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub after_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadPromptParams {
    pub thread_id: ThreadId,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub permission_mode: Option<PermissionMode>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadMessageParams {
    pub thread_id: ThreadId,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadSetModelParams {
    pub thread_id: ThreadId,
    pub adapter: AdapterKind,
    pub model: String,
    pub effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadDeleteParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub force: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadDeleteResult {
    pub thread_id: ThreadId,
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadDeletedNotification {
    pub origin_node_id: NodeId,
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ThreadTurnParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub thread_id: ThreadId,
    pub turn_id: TurnId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct InboxResolvePermissionParams {
    pub target_node_id: NodeId,
    pub request_id: String,
    pub decision: PermissionDecision,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
}

pub type ResolvePermissionParams = InboxResolvePermissionParams;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BotReleaseParams {
    pub takeover_id: TakeoverId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SyncWorkspaceParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub source_mount_id: MountId,
    pub target_mount_id: MountId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub lease_epoch: u64,
    pub hashes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SyncWorkspaceResult {
    pub changed_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PushArtifactParams {
    pub target_node_id: NodeId,
    pub artifact: RunArtifact,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ListArtifactsParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub issue_id: Option<IssueId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub thread_id: Option<ThreadId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct SshTransportSetParams {
    pub target_id: String,
    pub mode: TransportMode,
    pub expected_revision: u32,
}

#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RelayConfigureParams {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub credential: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub routing_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RelayState {
    pub relay_status: RelayStatus,
    pub session_only: bool,
}

#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RelayInvitation {
    pub v: u8,
    pub role: String,
    pub origin: String,
    pub routing_token: String,
    pub kid: String,
    pub psk: String,
    pub node_id: NodeId,
    pub public_key_hex: String,
    pub nonce: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub expires_at_ms: i64,
    pub signature: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RelayInviteResult {
    pub invitation: RelayInvitation,
}

#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RelayPairParams {
    pub invitation: RelayInvitation,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RelayRevokeParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub node_id: Option<NodeId>,
}
