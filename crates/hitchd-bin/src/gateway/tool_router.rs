//! A session capability holds a weak gateway reference, never a second storage handle.
//! Packs disclose contracts only. They grant no authority beyond the bound CallerScope.
use super::{GatewayState, RpcResult, rpc::internal};
use async_trait::async_trait;
use hitchd_acp::tool_broker::{BotToolBroker, BotToolHandler};
use hitchd_orchestrator::{
    CallerScope, OrchestratorError, WorkerSpawnRequest,
    bot_host::{BotMindProvider, build_caller_scope},
    bot_mind::{BotMindError, MindReadTarget, Mistake},
    channels::OutboundChannelKind,
};
use hitchd_protocol::*;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex, Weak},
};

type ToolResult = Result<Value, &'static str>;
const INVALID: &str = "invalid_arguments";
const DENIED: &str = "scope_denied";
const DISABLED: &str = "not_enabled_yet";

#[derive(Deserialize)]
#[serde(
    rename_all = "snake_case",
    tag = "name",
    content = "arguments",
    deny_unknown_fields
)]
enum Tool {
    MindRead {
        target: String,
        topic: Option<String>,
        query: Option<String>,
        max_bytes: Option<usize>,
    },
    MindWrite(MindOperation),
    MsgSend {
        #[serde(default)]
        message_kind: GroupMessageKind,
        targets: Vec<Target>,
        text: String,
        #[serde(default)]
        mentions: Vec<String>,
    },
    WorkerDispatch {
        op: String,
        run_id: Option<WorkerRunId>,
        binding_id: Option<BindingId>,
        prompt: Option<String>,
    },
    NeedsYou {
        kind: String,
        title: String,
    },
    CapabilityLoad {
        pack: String,
    },
    HitchAction {
        #[serde(alias = "capability")]
        pack: String,
        action: String,
        #[serde(alias = "args")]
        payload: Value,
    },
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum MindOperation {
    Remember {
        fact: String,
    },
    UpdateSoul {
        content: String,
    },
    WriteTopic {
        topic: String,
        content: String,
    },
    Forget {
        pattern_or_id: String,
        reason: String,
    },
    RecordMistake {
        mistake_id: String,
        symptom: String,
        root_cause: String,
        rule: String,
        detail: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Target {
    pub channel: OutboundChannelKind,
    pub id: Option<String>,
    pub text: Option<String>,
    pub mentions: Option<Vec<String>>,
    pub reply_to: Option<GroupMessageId>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TakeoverRequest {
    bot_id: Option<BotId>,
    project_id: Option<ProjectId>,
    mounts: Vec<CandidateMount>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CandidateMount {
    node_id: NodeId,
    local_path: String,
}

pub(super) struct BotToolRouter {
    gateway: Weak<GatewayState>,
    scope: Mutex<CallerScope>,
    loaded: Mutex<HashSet<String>>,
    seat: Option<super::tickets::agents::Seat>,
}

impl BotToolRouter {
    pub(super) async fn start(
        state: &Arc<GatewayState>,
        thread: &ThreadSummary,
        mind_access_mode: BotMindAccessMode,
    ) -> RpcResult<Option<(BotToolBroker, Arc<Self>)>> {
        Self::bind(state, thread, mind_access_mode, None).await
    }

    pub(super) async fn bind(
        state: &Arc<GatewayState>,
        thread: &ThreadSummary,
        mind_access_mode: BotMindAccessMode,
        seat: Option<super::tickets::agents::Seat>,
    ) -> RpcResult<Option<(BotToolBroker, Arc<Self>)>> {
        let (ThreadKind::BotHome, Some(id)) = (&thread.thread_kind, &thread.bot_id) else {
            return Ok(None);
        };
        let Some(bot) = state.bots.get_bot(id).map_err(internal)? else {
            return Ok(None);
        };
        if bot.deleted
            || state.remote(&bot.host_node_id)
            || bot.home_thread_id.as_ref() != Some(&thread.thread_id)
        {
            return Ok(None);
        }
        let mut scope = build_caller_scope(&bot, Some(thread.thread_id.clone()));
        scope.project_id = thread.project_id.clone();
        scope.mind_access_mode = mind_access_mode;
        let depth = scope.depth;
        let router = Arc::new(Self {
            gateway: Arc::downgrade(state),
            scope: Mutex::new(scope),
            loaded: Mutex::default(),
            seat,
        });
        let broker = BotToolBroker::start(depth, Arc::new(RoomTools(router.clone())))
            .await
            .map_err(internal)?;
        Ok(Some((broker, router)))
    }

    pub(super) fn refresh_visibility(&self, bot: &BotRecord) {
        let mut scope = self.scope.lock().unwrap();
        if scope.bot_id.as_ref() == Some(&bot.bot_id) {
            scope.visible_nodes = Some(bot.visible_nodes.clone());
        }
    }

    async fn route(&self, state: &Arc<GatewayState>, tool: Tool) -> ToolResult {
        let scope = &mut self.scope.lock().unwrap().clone();
        let id = scope.bot_id.as_ref().unwrap();
        let thread_id = scope.parent_thread_id.as_ref().unwrap();
        let bot = state
            .bots
            .get_bot(id)
            .map_err(|_| "bot_lookup_failed")?
            .ok_or(DENIED)?;
        if self.seat.is_some() {
            match &tool {
                Tool::MindWrite(_) => return Err("ReadOnly"),
                Tool::CapabilityLoad { pack } | Tool::HitchAction { pack, .. }
                    if pack == "ticket" => {}
                _ => return Err(DENIED),
            }
        }
        // Only the host owner's decision for this exact group turn can authorize a mistake.
        if matches!(tool, Tool::MindWrite(MindOperation::RecordMistake { .. }))
            && scope.mind_access_mode == BotMindAccessMode::ReadOnly
            && let Some(turn) = state.active_turn(&state.thread(thread_id).map_err(|_| DENIED)?)
            && let Some(proposal) = state
                .group_turns
                .lock()
                .unwrap()
                .get(&turn)
                .and_then(|t| t.decision.clone())
            && state
                .hub
                .storage
                .proposal(&proposal)
                .map_err(|_| "proposal_lookup_failed")?
                .is_some_and(|p| p.status == ProposalStatus::Approved)
        {
            scope.mind_access_mode = BotMindAccessMode::ReadWrite;
        }
        if matches!(tool, Tool::MindWrite(_))
            && (scope.mind_access_mode == BotMindAccessMode::ReadOnly
                || state.remote(&bot.host_node_id))
        {
            return Err("ReadOnly");
        }
        // Rebinding and visibility revocation invalidate even an already running proxy.
        if bot.deleted
            || state.remote(&bot.host_node_id)
            || bot.home_thread_id.as_ref() != Some(thread_id)
            || scope.visible_nodes.as_ref() != Some(&bot.visible_nodes)
        {
            return Err(DENIED);
        }
        let proposal_origin = || state.tool_proposal_origin(thread_id).map_err(|_| DENIED);
        match tool {
            Tool::MindRead {
                target,
                topic,
                query,
                max_bytes,
            } => {
                let limit = max_bytes.unwrap_or(8192);
                if !(1..=32768).contains(&limit) {
                    return Err(INVALID);
                }
                let store = state.tool_mind.clone();
                let id = id.clone();
                let (text, truncated) = tokio::task::spawn_blocking(move || {
                    let target = match target.as_str() {
                        "soul" => MindReadTarget::Soul,
                        "memory" => MindReadTarget::Memory,
                        "mistakes" => MindReadTarget::Mistakes,
                        "topic" => MindReadTarget::Topic(topic.as_deref().ok_or(INVALID)?),
                        "memory_search" => MindReadTarget::MemorySearch(
                            query
                                .as_deref()
                                .filter(|q| !q.trim().is_empty())
                                .ok_or(INVALID)?,
                        ),
                        _ => return Err(INVALID),
                    };
                    let failure = if matches!(target, MindReadTarget::Topic(_)) {
                        "topic_read_failed"
                    } else {
                        "mind_read_failed"
                    };
                    store
                        .read_mind_target_with_status(&id, target, limit)
                        .map_err(|_| failure)?
                        .ok_or("topic_not_found")
                })
                .await
                .map_err(|_| "mind_read_failed")??;
                Ok(json!({"content":text,"truncated":truncated}))
            }
            Tool::MindWrite(write) => write_mind(state, scope, id, write).await,
            Tool::CapabilityLoad { pack } => {
                let guide = Self::guide(&pack)?;
                self.loaded.lock().unwrap().insert(pack);
                Ok(guide)
            }
            Tool::HitchAction {
                pack,
                action,
                payload,
            } => {
                if !self.loaded.lock().unwrap().contains(&pack) {
                    return Err("capability_load_required");
                }
                if !payload.is_object() || action.trim().is_empty() {
                    return Err(INVALID);
                }
                match (pack.as_str(), action.as_str()) {
                    ("ticket", _) => {
                        if self.seat.is_none()
                            && scope.mind_access_mode == BotMindAccessMode::ReadOnly
                            && !matches!(action.as_str(), "ticket_get" | "ticket_list")
                        {
                            return Err(DENIED);
                        }
                        let request = super::collaboration::BotAction { action, payload };
                        Ok(state
                            .bot_ticket(&bot, self.seat.as_ref(), request)
                            .await
                            .unwrap_or_else(
                                |e| json!({"error":e.message,"code":e.code,"data":e.data}),
                            ))
                    }
                    ("skills", "skill_read") => {
                        super::collaboration::read(&payload).map_err(|_| INVALID)
                    }
                    ("room_goal", "goal_get" | "goal_set" | "goal_clear")
                    | ("bot_consult", "bot_consult") => {
                        if matches!(action.as_str(), "goal_set" | "goal_clear")
                            && scope.mind_access_mode == BotMindAccessMode::ReadOnly
                        {
                            return Err("ReadOnly");
                        }
                        let consult = pack == "bot_consult";
                        state
                            .bot_action(&bot, super::collaboration::BotAction { action, payload })
                            .await
                            .map_err(|e| match e.code {
                                409 => "revision_conflict",
                                -32602 => INVALID,
                                403 if consult => "consult_forbidden",
                                403 if e.message == "not_room_member" => "not_room_member",
                                403 => DENIED,
                                _ => "collaboration_failed",
                            })
                    }
                    ("bot_factory", "hosts_summary") if payload == json!({}) => {
                        let entries = state
                            .orchestrator()
                            .worker_catalog(scope)
                            .await
                            .map_err(|_| "catalog_failed")?;
                        let hosts = entries
                            .into_iter()
                            .map(|entry| {
                                json!({
                                    "node_id": entry.node_id, "name": entry.node_name,
                                    "adapter": entry.adapter, "available": entry.available
                                })
                            })
                            .collect::<Vec<_>>();
                        Ok(json!({"local_node_id": state.mesh.identity.node_id(), "hosts":hosts}))
                    }
                    ("bot_factory", "bots_summary") if payload == json!({}) => {
                        let bots = state.bots.list_bots().map_err(|_| "bot_lookup_failed")?.into_iter()
                            .filter(|b| !b.deleted && bot.visible_nodes.contains(&b.host_node_id))
                            .map(|b| {
                                json!({"bot_id": b.bot_id, "name": b.name, "host_node_id": b.host_node_id})
                            }).collect::<Vec<_>>();
                        Ok(json!({"bots":bots}))
                    }
                    ("bot_factory", "propose_bot_draft") => {
                        let mut draft: BotProposeDraftParams =
                            if payload.get("host_node_id").is_some() {
                                serde_json::from_value(payload).map_err(|_| INVALID)?
                            } else {
                                state
                                    .prepare_bot_draft(
                                        serde_json::from_value(payload).map_err(|_| INVALID)?,
                                    )
                                    .map_err(|_| INVALID)?
                            };
                        state.validate_draft(&mut draft)?;
                        state.propose(InboxItem::BotDraftConfirm {
                            proposal_id: proposal_origin()?.0,
                            proposer_bot_id: Some(id.clone()),
                            thread_id: thread_id.clone(),
                            draft: Box::new(draft),
                            created_at_ms: super::now_ms(),
                        })
                    }
                    ("takeover", "inspect_candidate") => {
                        let p: WorkspaceInspectCandidateParams =
                            serde_json::from_value(payload).map_err(|_| INVALID)?;
                        let node = p
                            .target_node_id
                            .as_ref()
                            .unwrap_or(state.mesh.identity.node_id());
                        hitchd_orchestrator::bot_host::assert_node_visible(&bot, node)
                            .map_err(|_| DENIED)?;
                        let summary = state
                            .inspect_candidate_on_node(Some(node), &p.path)
                            .await
                            .map_err(|_| "inspection_failed")?;
                        Ok(json!(summary))
                    }
                    ("takeover", "propose_takeover") => {
                        if state.redactor.redact_json(&payload) != payload {
                            return Err("SecretDetected");
                        }
                        let request: TakeoverRequest =
                            serde_json::from_value(payload).map_err(|_| INVALID)?;
                        if request.bot_id.as_ref().is_some_and(|target| target != id) {
                            return Err(DENIED);
                        }
                        for mount in &request.mounts {
                            hitchd_orchestrator::bot_host::assert_node_visible(
                                &bot,
                                &mount.node_id,
                            )
                            .map_err(|_| DENIED)?;
                        }
                        let (proposal_id, _) = proposal_origin()?;
                        let (draft, plan) = state
                            .scan_takeover(
                                id,
                                request
                                    .mounts
                                    .iter()
                                    .map(|m| (&m.node_id, m.local_path.as_str())),
                            )
                            .await
                            .map_err(|err| match err.code {
                                400 => "SecretDetected",
                                409 => "git_remote_mismatch",
                                -32602 => INVALID,
                                _ => "inspection_failed",
                            })?;
                        if request
                            .project_id
                            .as_ref()
                            .is_some_and(|pid| pid != &plan.project_id)
                        {
                            return Err("project_mismatch");
                        }
                        state.propose_with_draft(
                            InboxItem::TakeoverConfirm {
                                proposal_id,
                                bot_id: id.clone(),
                                thread_id: thread_id.clone(),
                                plan,
                                created_at_ms: super::now_ms(),
                            },
                            Some(&draft),
                        )
                    }
                    ("group_admin", "group_list") if payload == json!({}) => {
                        state.require_bots().map_err(|_| DENIED)?;
                        let mut groups = state.rooms(None).map_err(|_| "group_lookup_failed")?;
                        groups.retain(|g| super::groups::member_host(g, &id.0, &bot.host_node_id));
                        Ok(json!({"groups":groups}))
                    }
                    ("group_admin", "group_members" | "group_history") => {
                        state.require_bots().map_err(|_| DENIED)?;
                        let mut p: GroupListMessagesParams =
                            serde_json::from_value(payload).map_err(|_| INVALID)?;
                        if action == "group_members" {
                            let g = state.group(&p.group_id).map_err(|_| DENIED)?;
                            if !super::groups::member_host(&g, &id.0, &bot.host_node_id) {
                                return Err(DENIED);
                            }
                            return Ok(json!({"members":g.members}));
                        }
                        p.limit = Some(p.limit.unwrap_or(20).clamp(1, 50));
                        let messages = state
                            .room_messages(p, Some(id))
                            .map_err(|e| if e.code == 403 { DENIED } else { INVALID })?;
                        Ok(json!({"messages":messages}))
                    }
                    _ => Err(INVALID),
                }
            }
            Tool::WorkerDispatch {
                op,
                run_id,
                binding_id,
                prompt,
            } => {
                let workers = state.orchestrator();
                match (op.as_str(), run_id, binding_id, prompt) {
                    ("spawn", None, Some(binding_id), Some(prompt))
                        if !binding_id.0.trim().is_empty() && !prompt.trim().is_empty() =>
                    {
                        let binding = state
                            .hub
                            .storage
                            .get_bot_device_binding(&binding_id)
                            .map_err(|_| "binding_lookup_failed")?
                            .ok_or(DENIED)?;
                        if binding.bot_id != *id
                            || !bot.visible_nodes.contains(&binding.node_id)
                            || (scope.project_id.is_some()
                                && scope.project_id != binding.project_id)
                        {
                            return Err(DENIED);
                        }
                        let request = WorkerSpawnRequest {
                            prompt,
                            binding_id: Some(binding_id),
                            profile_id: binding
                                .preferred_adapter
                                .is_none()
                                .then_some(bot.default_profile),
                            ..Default::default()
                        };
                        // A profile fallback may change adapters, but not the binding's node.
                        let mut bound_scope = scope.clone();
                        bound_scope.visible_nodes = Some(vec![binding.node_id]);
                        let run = workers
                            .worker_spawn(&bound_scope, request)
                            .await
                            .map_err(|_| "worker_unavailable")?;
                        Ok(json!(run))
                    }
                    ("catalog", None, None, None) => Ok(
                        json!({"entries":workers.worker_catalog(scope).await.map_err(|_|"catalog_failed")?}),
                    ),
                    ("inspect", Some(run), None, None) if !run.0.trim().is_empty() => Ok(json!(
                        workers
                            .worker_inspect(scope, &run)
                            .await
                            .map_err(|_| "worker_unavailable")?
                    )),
                    ("wait" | "reply" | "release", _, None, None) => Err(DISABLED),
                    _ => Err(INVALID),
                }
            }
            Tool::NeedsYou { kind, title } => {
                if title.trim().is_empty()
                    || !matches!(
                        kind.as_str(),
                        "decision" | "bot_draft" | "takeover" | "release_gate"
                    )
                {
                    return Err(INVALID);
                }
                let (proposal_id, active) = proposal_origin()?;
                let group_turn = active.filter(|turn| {
                    scope.mind_access_mode == BotMindAccessMode::ReadOnly
                        && state
                            .group_turns
                            .lock()
                            .unwrap()
                            .get(turn)
                            .is_some_and(|chain| chain.is_group)
                });
                let result = state.propose(InboxItem::DecisionGate {
                    proposal_id: proposal_id.clone(),
                    bot_id: id.clone(),
                    project_id: scope.project_id.clone(),
                    thread_id: thread_id.clone(),
                    title: state.redactor.redact_str(&title),
                    summary_md: if group_turn.is_some() {
                        "批准后，允许此 Bot 在当前群聊轮次中记录错题。".into()
                    } else {
                        String::new()
                    },
                    options: vec!["批准".into(), "拒绝".into()],
                    created_at_ms: super::now_ms(),
                })?;
                if let Some(turn) = group_turn
                    && let Some(chain) = state.group_turns.lock().unwrap().get_mut(&turn)
                {
                    chain.decision = Some(proposal_id);
                }
                Ok(result)
            }
            Tool::MsgSend {
                targets,
                text,
                mentions,
                message_kind,
            } => {
                let thread = state.thread(thread_id).map_err(|_| DENIED)?;
                let turn = state.active_turn(&thread).ok_or("no_active_turn")?;
                state
                    .send_messages(
                        &bot,
                        thread_id,
                        turn,
                        targets,
                        text,
                        (mentions, message_kind),
                    )
                    .await
            }
        }
    }

    fn guide(pack: &str) -> ToolResult {
        let empty = json!({"type":"object","properties":{},"additionalProperties":false});
        let mut actions = json!({});
        let pending = json!({});
        let string = json!({"type":"string","minLength":1});
        let object = |properties: Value, required: &[&str]| {
            json!({
                "type":"object", "properties":properties,
                "required":required, "additionalProperties":false
            })
        };
        let guide = match pack {
            "skills" => {
                actions["skill_read"] = super::collaboration::skill_schema();
                "Read a built-in guide by name."
            }
            "ticket" => {
                for name in super::tickets::agents::BOT {
                    actions[*name] = super::tickets::agents::schema(name);
                }
                "Read the current revision. Writes need a request UUID. In execution seats create only children. Blind reviewers may comment or review."
            }
            "room_goal" => {
                for action in ["goal_get", "goal_set", "goal_clear"] {
                    actions[action] = super::collaboration::goal_schema(action);
                }
                "Members only. Read the current revision and use a request UUID for each write."
            }
            "bot_consult" => {
                actions["bot_consult"] =
                    object(json!({"bot":string,"text":string}), &["bot", "text"]);
                "Ask a mutually visible Bot by ID for an isolated read-only answer. No self or recursive requests."
            }
            "bot_factory" => {
                actions = json!({"hosts_summary":empty,"bots_summary":empty});
                let binding = object(
                    json!({
                        "node_id":string, "local_path":string,
                        "workspace_strategy":{"enum":["git_worktree","read_only","in_place_exclusive"]}
                    }),
                    &["node_id", "local_path"],
                );
                let full = object(
                    json!({
                        "name": string, "host_node_id": string, "default_profile": string,
                        "suggested_bot_id":string, "project_id":string, "project_name":string,
                        "default_adapter":{"type":"object","properties":{"slot":string,"slot_id":string},"required":["slot"]},
                        "bindings":{"type":"array","items":binding,"minItems":1},
                        "soul_md": string, "memory_seed": {"type":"array","items":string}
                    }),
                    &["name", "host_node_id", "default_profile", "bindings", "soul_md"],
                );
                let compact = object(
                    json!({
                        "name":string,"description":string,"slug":string,"soul":string,
                        "adapter":full["properties"]["default_adapter"], "model":string,"effort":string,
                        "project_id":string, "mount_id":string, "visible_nodes":{"type":"array","items":string}
                    }),
                    &["name"],
                );
                actions["propose_bot_draft"] = json!({"oneOf":[full,compact]});
                "Propose a bot on this host with a name or a full draft. Creation always requires owner confirmation."
            }
            "takeover" => {
                actions["inspect_candidate"] =
                    object(json!({"target_node_id":string,"path":string}), &["path"]);
                let mount = object(
                    json!({"node_id":string,"local_path":string}),
                    &["node_id", "local_path"],
                );
                actions["propose_takeover"] = object(
                    json!({
                        "bot_id":string, "project_id":string,
                        "mounts":{"type":"array","items":mount,"minItems":1}
                    }),
                    &["mounts"],
                );
                "Inspect visible nodes first. Propose paths for this bot only, grouped by Git origin. Optional project_id must match the scan. Wait for owner approval."
            }
            "group_admin" => {
                actions["group_list"] = empty;
                actions["group_members"] = object(json!({"group_id":string}), &["group_id"]);
                actions["group_history"] = object(
                    json!({
                        "group_id":string, "after_message_id":string,"limit":{"type":"integer","minimum":1,"maximum":50}
                    }),
                    &["group_id"],
                );
                "Read your own groups, current members and redacted message history."
            }
            _ => return Err(INVALID),
        };
        Ok(json!({
            "pack": pack, "guide": guide,
            "usage": "hitch_action(pack, action, payload) accepts only enabled actions.",
            "actions": actions, "not_enabled_yet": pending
        }))
    }
}

async fn write_mind(
    state: &Arc<GatewayState>,
    scope: &CallerScope,
    id: &BotId,
    write: MindOperation,
) -> ToolResult {
    let state = state.clone();
    let scope = scope.clone();
    let id = id.clone();
    tokio::task::spawn_blocking(move || {
        let store = state.tool_mind.as_ref();
        let access = scope.mind_access_mode;
        state
            .bots
            .edit_mind_checked(&id, access, super::now_ms(), |bot| {
                if bot.deleted
                    || state.remote(&bot.host_node_id)
                    || bot.home_thread_id != scope.parent_thread_id
                    || scope.visible_nodes.as_ref() != Some(&bot.visible_nodes)
                {
                    return Err(BotMindError::ReadOnlyAccessDenied.into());
                }
                match write {
                    MindOperation::Remember { fact } if !fact.contains(['\n', '\r']) => {
                        store.remember(&id, &fact, false)?
                    }
                    MindOperation::Forget {
                        pattern_or_id,
                        reason,
                    } => store.forget(&id, &pattern_or_id, &reason)?,
                    MindOperation::RecordMistake {
                        mistake_id,
                        symptom,
                        root_cause,
                        rule,
                        detail,
                    } => {
                        store.record_mistake(
                            &id,
                            Mistake {
                                mistake_id: &mistake_id,
                                symptom: &symptom,
                                root_cause: &root_cause,
                                rule: &rule,
                                detail: detail.as_deref(),
                            },
                        )?;
                    }
                    MindOperation::UpdateSoul { content } if !content.trim().is_empty() => {
                        store.update_soul(&id, &content)?;
                    }
                    MindOperation::WriteTopic { topic, content } if !content.trim().is_empty() => {
                        store.write_topic_with_access(&id, &topic, &content, access)?;
                    }
                    _ => return Err(BotMindError::Invalid("invalid mind content").into()),
                }
                BotMindProvider::read_mind(store, &id)
            })
            .map_err(|err| match err {
                OrchestratorError::BotMind(BotMindError::SecretDetected) => "secret_detected",
                OrchestratorError::BotMind(BotMindError::ForgottenFactBlocked { .. }) => {
                    "forgotten_fact_blocked"
                }
                OrchestratorError::BotMind(BotMindError::ReadOnlyAccessDenied) => "ReadOnly",
                OrchestratorError::BotMind(BotMindError::Invalid(_)) => INVALID,
                _ => "mind_write_failed",
            })?;
        state
            .publish_mind_update(&id)
            .map_err(|_| "mind_write_failed")?;
        Ok(json!({"written":true}))
    })
    .await
    .map_err(|_| "mind_write_failed")?
}

#[async_trait]
impl BotToolHandler for BotToolRouter {
    async fn call(&self, name: &str, arguments: Value) -> Value {
        let Some(state) = self.gateway.upgrade() else {
            return json!({"error":"session_closed"});
        };
        let Ok(tool) = serde_json::from_value::<Tool>(json!({"name":name,"arguments":arguments}))
        else {
            return json!({"error":INVALID});
        };
        let result = match self.route(&state, tool).await {
            Ok(value) => value,
            Err(DENIED) => json!({"error":DENIED,"code":403}),
            Err(DISABLED) => {
                json!({"error":DISABLED,"message":"Reserved for a later wave. No action was taken."})
            }
            Err(code) => json!({"error":code}),
        };
        super::collaboration::bounded(state.redactor.redact_json(&result))
    }
}

// Extend the shared seven-tool catalog only for resident Bot sessions.
struct RoomTools(Arc<BotToolRouter>);
#[async_trait]
impl BotToolHandler for RoomTools {
    fn tools(&self) -> Value {
        let mut catalog = self.0.tools();
        for tool in catalog["tools"].as_array_mut().unwrap() {
            if tool["name"] == "msg_send" {
                tool["description"] =
                    json!("Send text to user_dm, bot_dm or group. Group status never wakes a bot.");
                let fields = &mut tool["inputSchema"]["properties"];
                fields["message_kind"] = json!({"enum":["message","question","handoff","status"]});
                fields["mentions"] = json!({"type":"array","items":{"type":"string"}});
            }
        }
        catalog
    }
    async fn call(&self, name: &str, arguments: Value) -> Value {
        self.0.call(name, arguments).await
    }
}
