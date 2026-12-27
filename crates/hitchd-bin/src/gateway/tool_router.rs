//! A session capability holds a weak gateway reference, never a second storage handle.
//! Packs disclose contracts only. They grant no authority beyond the bound CallerScope.
use super::{GatewayState, RpcResult, rpc::internal};
use async_trait::async_trait;
use hitchd_acp::tool_broker::{BotToolBroker, BotToolHandler};
use hitchd_orchestrator::{
    CallerScope, board_mcp::handle_board_mcp_request, bot_host::build_caller_scope,
};
use hitchd_protocol::*;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex, Weak},
    time::SystemTime,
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
        targets: Vec<Target>,
        text: String,
    },
    WorkerDispatch {
        op: String,
        run_id: Option<WorkerRunId>,
    },
    NeedsYou {
        kind: String,
        title: String,
    },
    CapabilityLoad {
        pack: String,
    },
    HitchAction {
        pack: String,
        action: String,
        payload: Value,
    },
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum MindOperation {
    Remember { fact: String },
    UpdateSoul { content: String },
    WriteTopic { topic: String, content: String },
    Forget {},
    RecordMistake {},
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    channel: String,
    id: Option<String>,
}

pub(super) struct BotToolRouter {
    gateway: Weak<GatewayState>,
    scope: CallerScope,
    loaded: Mutex<HashSet<String>>,
}

impl BotToolRouter {
    pub(super) async fn start(
        state: &Arc<GatewayState>,
        thread: &ThreadSummary,
    ) -> RpcResult<Option<BotToolBroker>> {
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
        let depth = scope.depth;
        let router = Self {
            gateway: Arc::downgrade(state),
            scope,
            loaded: Mutex::default(),
        };
        BotToolBroker::start(depth, Arc::new(router))
            .await
            .map(Some)
            .map_err(internal)
    }

    async fn route(&self, state: &Arc<GatewayState>, tool: Tool) -> ToolResult {
        let scope = &self.scope;
        let id = scope.bot_id.as_ref().unwrap();
        let thread_id = scope.parent_thread_id.as_ref().unwrap();
        let bot = state
            .bots
            .get_bot(id)
            .map_err(|_| "bot_lookup_failed")?
            .ok_or(DENIED)?;
        // Rebinding and visibility revocation invalidate even an already running proxy.
        if bot.deleted
            || state.remote(&bot.host_node_id)
            || bot.home_thread_id.as_ref() != Some(thread_id)
            || scope.visible_nodes.as_ref() != Some(&bot.visible_nodes)
        {
            return Err(DENIED);
        }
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
                let store = state.tool_mind.lock().await.clone();
                let id = id.clone();
                let mut text = tokio::task::spawn_blocking(move || match target.as_str() {
                    "topic" => store
                        .read_topic(&id, &topic.ok_or(INVALID)?)
                        .map_err(|_| "topic_read_failed")?
                        .ok_or("topic_not_found"),
                    "mistakes" => Err(DISABLED),
                    "soul" | "memory" | "memory_search" => {
                        let docs = store.read_mind(&id).map_err(|_| "mind_read_failed")?;
                        if target == "soul" {
                            return Ok(docs.soul_md);
                        }
                        if target == "memory" {
                            return Ok(docs.memory_md);
                        }
                        let query = query.filter(|s| !s.trim().is_empty()).ok_or(INVALID)?;
                        Ok(docs
                            .memory_md
                            .lines()
                            .filter(|line| line.contains(&query))
                            .collect::<Vec<_>>()
                            .join("\n"))
                    }
                    _ => Err(INVALID),
                })
                .await
                .map_err(|_| "mind_read_failed")??;
                text = state.redactor.redact_str(&text);
                let truncated = text.len() > limit;
                if truncated {
                    let mut end = limit;
                    while !text.is_char_boundary(end) {
                        end -= 1;
                    }
                    text.truncate(end);
                }
                Ok(json!({"content":text,"truncated":truncated}))
            }
            Tool::MindWrite(write) => write_mind(state, id, write).await,
            Tool::CapabilityLoad { pack } => {
                let guide = self.guide(state, &pack).await?;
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
                    ("board", _) => self.board_action(state, &action, payload).await,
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
                        Ok(json!({"hosts":hosts}))
                    }
                    ("bot_factory", "bots_summary") if payload == json!({}) => {
                        let bots = state.bots.list_bots().map_err(|_| "bot_lookup_failed")?.into_iter()
                            .filter(|b| !b.deleted && bot.visible_nodes.contains(&b.host_node_id))
                            .map(|b| {
                                json!({"bot_id": b.bot_id, "name": b.name, "host_node_id": b.host_node_id})
                            }).collect::<Vec<_>>();
                        Ok(json!({"bots":bots}))
                    }
                    ("bot_factory", "propose_bot_draft")
                    | ("takeover", "inspect_candidate" | "propose_takeover")
                    | ("group_admin", "group_list" | "group_members" | "group_history") => {
                        Err(DISABLED)
                    }
                    _ => Err(INVALID),
                }
            }
            Tool::WorkerDispatch { op, run_id } => {
                let workers = state.orchestrator();
                match (op.as_str(), run_id) {
                    ("catalog", None) => Ok(
                        json!({"entries":workers.worker_catalog(scope).await.map_err(|_|"catalog_failed")?}),
                    ),
                    ("inspect", Some(run)) if !run.0.trim().is_empty() => Ok(json!(
                        workers
                            .worker_inspect(scope, &run)
                            .await
                            .map_err(|_| "worker_unavailable")?
                    )),
                    ("spawn" | "wait" | "reply" | "release", _) => Err(DISABLED),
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
                Err(DISABLED)
            }
            Tool::MsgSend { targets, text } => {
                if text.trim().is_empty() || text.len() > 16384 || targets.is_empty() {
                    return Err(INVALID);
                }
                for t in &targets {
                    match t.channel.as_str() {
                        "user_dm" if t.id.is_none() => {}
                        "group" | "bot_dm" | "external"
                            if t.id.as_ref().is_some_and(|s| !s.trim().is_empty()) =>
                        {
                            return Err(DISABLED);
                        }
                        _ => return Err(INVALID),
                    }
                }
                if targets.len() != 1 {
                    return Err(INVALID);
                }
                let thread = state.thread(thread_id).map_err(|_| DENIED)?;
                let turn = state.active_turn(&thread).ok_or("no_active_turn")?;
                let event = state
                    .hub
                    .append(
                        thread_id,
                        &turn,
                        ThreadEventKind::AssistantDelta,
                        &json!({"text":state.redactor.redact_str(&text)}),
                    )
                    .map_err(|_| "delivery_failed")?;
                Ok(json!({"delivered":"user_dm","seq":event.seq}))
            }
        }
    }

    async fn guide(&self, state: &Arc<GatewayState>, pack: &str) -> ToolResult {
        let empty = json!({"type":"object","properties":{},"additionalProperties":false});
        let mut actions = json!({});
        let mut pending = json!({});
        let string = json!({"type":"string","minLength":1});
        let object = |properties: Value, required: &[&str]| {
            json!({
                "type":"object", "properties":properties,
                "required":required, "additionalProperties":false
            })
        };
        let guide = match pack {
            "board" => {
                let board = state.board();
                let reply = handle_board_mcp_request(
                    json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}),
                    &board,
                    &self.scope,
                )
                .await
                .unwrap();
                for tool in reply["result"]["tools"].as_array().unwrap() {
                    let name = tool["name"]
                        .as_str()
                        .unwrap()
                        .strip_prefix("board_")
                        .unwrap();
                    if BOARD_ACTIONS.contains(&name) {
                        let mut schema = tool["inputSchema"].clone();
                        if name == "comment_add" {
                            let props = schema["properties"].as_object_mut().unwrap();
                            props.remove("author_kind");
                            props.remove("author_id");
                        }
                        actions[name] = schema;
                    }
                }
                "List issues first. Use verify_run before review. The host supplies the comment author."
            }
            "bot_factory" => {
                actions = json!({"hosts_summary":empty,"bots_summary":empty});
                pending["propose_bot_draft"] = object(
                    json!({
                        "name": string, "host_node_id": string, "default_profile": string,
                        "soul_md": string, "memory_seed": {"type":"array","items":string}
                    }),
                    &["name", "host_node_id", "default_profile"],
                );
                "Use {} to query visible hosts or bots. Creating a bot requires human confirmation."
            }
            "takeover" => {
                pending["inspect_candidate"] = object(
                    json!({
                        "target_node_id": string, "path": string
                    }),
                    &["target_node_id", "path"],
                );
                pending["propose_takeover"] = object(
                    json!({
                        "project_id": string, "mount_ids": {"type":"array","items":string}
                    }),
                    &["project_id", "mount_ids"],
                );
                "Workspace inspection and takeover proposals are reserved for Wave 2."
            }
            "group_admin" => {
                pending["group_list"] = empty;
                pending["group_members"] = object(json!({"group_id":string}), &["group_id"]);
                pending["group_history"] = object(
                    json!({
                        "group_id":string, "after_message_id":string
                    }),
                    &["group_id"],
                );
                "Group listing, membership and history are reserved for Wave 3."
            }
            _ => return Err(INVALID),
        };
        Ok(json!({
            "pack": pack, "guide": guide,
            "usage": "hitch_action(pack, action, payload) accepts only enabled actions.",
            "actions": actions, "not_enabled_yet": pending
        }))
    }

    async fn board_action(
        &self,
        state: &Arc<GatewayState>,
        action: &str,
        mut payload: Value,
    ) -> ToolResult {
        if !BOARD_ACTIONS.contains(&action) {
            return Err(INVALID);
        }
        if payload.get("bypass_gate_by_human").is_some() {
            return Err("bypass_gate_by_human_forbidden");
        }
        let board = state.board();
        if let Some(project) = &self.scope.project_id {
            if action == "issue_list" || action == "issue_create" {
                if payload.get("project_id").is_some_and(|p| p != &project.0) {
                    return Err(DENIED);
                }
                payload["project_id"] = json!(project);
            } else {
                let issue = IssueId(payload["issue_id"].as_str().ok_or(INVALID)?.into());
                if board.get_issue(&issue).map_err(|_| DENIED)?.project_id != *project {
                    return Err(DENIED);
                }
            }
        }
        if action == "comment_add" {
            if payload.get("author_kind").is_some() || payload.get("author_id").is_some() {
                return Err(DENIED);
            }
            payload["author_kind"] = json!("bot");
            payload["author_id"] = json!(self.scope.bot_id);
        }
        let reply = handle_board_mcp_request(
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":format!("board_{action}"),"arguments":payload}}),
            &board,
            &self.scope,
        )
        .await
        .unwrap();
        Ok(reply["result"]["structuredContent"].clone())
    }
}

const BOARD_ACTIONS: &[&str] = &[
    "issue_list",
    "issue_create",
    "issue_update",
    "issue_move",
    "comment_add",
    "verify_run",
];

async fn write_mind(state: &Arc<GatewayState>, id: &BotId, write: MindOperation) -> ToolResult {
    // Serialize concurrent read/prepend pairs, including requests on different connections.
    let store = state.tool_mind.lock().await;
    let access = state
        .bot_mind_access_mode_for_local(id)
        .map_err(|_| DENIED)?;
    if access != BotMindAccessMode::ReadWrite {
        return Err(DENIED);
    }
    let content = match &write {
        MindOperation::Remember { fact } => fact,
        MindOperation::UpdateSoul { content } | MindOperation::WriteTopic { content, .. } => {
            content
        }
        MindOperation::Forget {} | MindOperation::RecordMistake {} => return Err(DISABLED),
    };
    if content.trim().is_empty() {
        return Err(INVALID);
    }
    if state.redactor.redact_str(content) != *content {
        return Err("secret_detected");
    }
    let mut params = BotMindUpdateParams {
        bot_id: id.clone(),
        soul_md: None,
        memory_md: None,
    };
    match write {
        MindOperation::Remember { fact } => {
            if fact.contains(['\n', '\r']) {
                return Err(INVALID);
            }
            let bots = state.bots.clone();
            let id = id.clone();
            let docs = tokio::task::spawn_blocking(move || bots.get_mind(&id))
                .await
                .map_err(|_| "mind_read_failed")?
                .map_err(|_| "mind_read_failed")?;
            let date = humantime::format_rfc3339_seconds(SystemTime::now()).to_string();
            params.memory_md = Some(format!(
                "- [{}] {}\n{}",
                &date[..10],
                fact.trim(),
                docs.memory_md
            ));
        }
        MindOperation::UpdateSoul { content } => params.soul_md = Some(content),
        MindOperation::WriteTopic { topic, content } => {
            if state.redactor.redact_str(&topic) != topic {
                return Err("secret_detected");
            }
            let store = store.clone();
            let id = id.clone();
            tokio::task::spawn_blocking(move || {
                store.write_topic_with_access(&id, &topic, &content, access)
            })
            .await
            .map_err(|_| "topic_write_failed")?
            .map_err(|_| "topic_write_failed")?;
            return Ok(json!({"written":true}));
        }
        MindOperation::Forget {} | MindOperation::RecordMistake {} => unreachable!(),
    }
    state
        .lody_bot_mind_put_with_access(params, access)
        .await
        .map_err(|_| "mind_write_failed")?;
    Ok(json!({"written":true}))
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
            Err(DISABLED) => {
                json!({"error":DISABLED,"message":"Reserved for a later wave. No action was taken."})
            }
            Err(code) => json!({"error":code}),
        };
        state.redactor.redact_json(&result)
    }
}
