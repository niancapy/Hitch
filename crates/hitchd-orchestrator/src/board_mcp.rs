use crate::{
    CallerScope, OrchestratorError, Result,
    board::{BoardEngine, effective_verify_commands, non_empty_commands},
    context_firewall::bounded,
};
use hitchd_protocol::{
    BoardColumnState, BoardCommentAddParams, BoardIssue, BoardIssueCreateParams,
    BoardIssueGetParams, BoardIssueListParams, BoardIssueMoveParams, BoardIssueUpdateParams,
    BoardVerifyRunParams, MountId, NodeId, ProjectId,
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

fn tools() -> Value {
    let string = json!({"type":"string","minLength":1});
    let nullable_string = json!({"oneOf":[{"type":"string","minLength":1},{"type":"null"}]});
    let column = json!({
        "type":"string",
        "enum":["backlog","todo","in_progress","blocked","in_review","done"]
    });
    let author_kind = json!({
        "type":"string",
        "enum":["human","bot","worker","system"]
    });
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({
            "name": name,
            "description": description,
            "inputSchema": {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": false
            }
        })
    };

    json!([
        tool(
            "board_project_list",
            "List visible projects and active board summaries.",
            json!({}),
            &[]
        ),
        tool(
            "board_issue_list",
            "List board issues filtered optionally by project_id and column_state.",
            json!({
                "project_id": string,
                "column_state": column
            }),
            &[]
        ),
        tool(
            "board_issue_get",
            "Fetch a single board issue by issue_id.",
            json!({
                "issue_id": string
            }),
            &["issue_id"]
        ),
        tool(
            "board_issue_create",
            "Create a new board issue with DAG dependency validation.",
            json!({
                "project_id": string,
                "issue_id": string,
                "parent_issue_id": string,
                "title": string,
                "description_md": {"type": "string"},
                "column_state": column,
                "target_mount_id": string,
                "blocked_by": {"type": "array", "items": string, "uniqueItems": true},
                "assigned_profile": string
            }),
            &["project_id", "title"]
        ),
        tool(
            "board_issue_update",
            "Patch metadata, mount assignment, or dependencies of an existing board issue.",
            json!({
                "issue_id": string,
                "parent_issue_id": nullable_string,
                "title": string,
                "description_md": {"type": "string"},
                "target_mount_id": nullable_string,
                "blocked_by": {"type": "array", "items": string, "uniqueItems": true},
                "assigned_profile": nullable_string
            }),
            &["issue_id"]
        ),
        tool(
            "board_issue_move",
            "Move a board issue across columns; entering in_review enforces deterministic verify gates.",
            json!({
                "issue_id": string,
                "target_column": column,
                "reason": {"type": "string"}
            }),
            &["issue_id", "target_column"]
        ),
        tool(
            "board_comment_add",
            "Append a comment or steer instruction to a board issue.",
            json!({
                "issue_id": string,
                "author_kind": author_kind,
                "author_id": {"type": "string"},
                "is_steer": {"type": "boolean"},
                "body_md": string,
                "artifact_ids": {"type": "array", "items": string}
            }),
            &["issue_id", "body_md"]
        ),
        tool(
            "board_verify_run",
            "Run deterministic verify_commands for a board issue and record the receipt.",
            json!({
                "issue_id": string
            }),
            &["issue_id"]
        )
    ])
}

fn is_node_visible(scope: &CallerScope, node_id: &NodeId) -> bool {
    scope
        .visible_nodes
        .as_ref()
        .is_none_or(|nodes| nodes.contains(node_id))
}

fn is_project_visible(
    engine: &BoardEngine,
    scope: &CallerScope,
    project_id: &ProjectId,
) -> Result<bool> {
    if scope.visible_nodes.is_none() {
        return Ok(true);
    }
    let mounts = engine.storage().list_mounts(Some(project_id))?;
    if mounts.is_empty() {
        return Ok(true);
    }
    Ok(mounts.iter().any(|m| is_node_visible(scope, &m.node_id)))
}

fn ensure_mount_visible(
    engine: &BoardEngine,
    scope: &CallerScope,
    mount_id: &MountId,
) -> Result<()> {
    if scope.visible_nodes.is_none() {
        return Ok(());
    }
    if let Some(mount) = engine.storage().get_mount(mount_id)?
        && !is_node_visible(scope, &mount.node_id)
    {
        return Err(OrchestratorError::Invalid(
            "target mount is outside caller visible_nodes",
        ));
    }
    Ok(())
}

fn is_issue_visible(engine: &BoardEngine, scope: &CallerScope, issue: &BoardIssue) -> Result<bool> {
    if scope.visible_nodes.is_none() {
        return Ok(true);
    }
    if let Some(ref mount_id) = issue.target_mount_id {
        if let Some(mount) = engine.storage().get_mount(mount_id)? {
            return Ok(is_node_visible(scope, &mount.node_id));
        }
    }
    is_project_visible(engine, scope, &issue.project_id)
}

fn ensure_issue_visible(
    engine: &BoardEngine,
    scope: &CallerScope,
    issue: &BoardIssue,
) -> Result<()> {
    if !is_issue_visible(engine, scope, issue)? {
        return Err(OrchestratorError::Invalid(
            "issue is outside caller visible_nodes",
        ));
    }
    Ok(())
}

async fn call(
    engine: &BoardEngine,
    scope: &CallerScope,
    name: &str,
    args: Value,
) -> Result<Value> {
    if scope.depth != 0 {
        return Err(OrchestratorError::MaxDepthExceeded);
    }

    Ok(match name {
        "board_project_list" if args == json!({}) => {
            let mut projects = Vec::new();
            for summary in engine.list_projects()? {
                if is_project_visible(engine, scope, &summary.project_id)? {
                    projects.push(summary);
                }
            }
            json!({ "projects": projects })
        }
        "board_issue_list" => {
            let params: BoardIssueListParams = serde_json::from_value(args)?;
            let mut issues = Vec::new();
            for issue in engine.list_issues(params)? {
                if is_issue_visible(engine, scope, &issue)? {
                    issues.push(issue);
                }
            }
            json!({ "issues": issues })
        }
        "board_issue_get" => {
            let params: BoardIssueGetParams = serde_json::from_value(args)?;
            let issue = engine.get_issue(&params.issue_id)?;
            ensure_issue_visible(engine, scope, &issue)?;
            serde_json::to_value(issue)?
        }
        "board_issue_create" => {
            let params: BoardIssueCreateParams = serde_json::from_value(args)?;
            if matches!(
                params.column_state,
                Some(BoardColumnState::InReview | BoardColumnState::Done)
            ) {
                return Err(OrchestratorError::Invalid(
                    "board-mcp cannot create issue directly in in_review or done",
                ));
            }
            if !is_project_visible(engine, scope, &params.project_id)? {
                return Err(OrchestratorError::Invalid(
                    "project is outside caller visible_nodes",
                ));
            }
            if let Some(ref mount_id) = params.target_mount_id {
                ensure_mount_visible(engine, scope, mount_id)?;
            }
            serde_json::to_value(engine.create_issue(params).await?)?
        }
        "board_issue_update" => {
            let params: BoardIssueUpdateParams = serde_json::from_value(args)?;
            let existing = engine.get_issue(&params.issue_id)?;
            ensure_issue_visible(engine, scope, &existing)?;
            if let Some(ref next_mount_opt) = params.target_mount_id {
                if let Some(new_mount_id) = next_mount_opt {
                    ensure_mount_visible(engine, scope, new_mount_id)?;
                }
                if let Some(ref old_mount_id) = existing.target_mount_id {
                    let project = engine.get_project(&existing.project_id)?;
                    if let Some(old_mount) = engine.storage().get_mount(old_mount_id)? {
                        let old_mount_cmds = non_empty_commands(&old_mount.verify_commands);
                        let old_effective = effective_verify_commands(&project, Some(&old_mount));
                        if !old_effective.is_empty() {
                            match next_mount_opt {
                                None => {
                                    return Err(OrchestratorError::Invalid(
                                        "board-mcp cannot clear target_mount_id on an issue with verify_commands",
                                    ));
                                }
                                Some(new_mount_id) if new_mount_id != old_mount_id => {
                                    let new_mount = engine
                                        .storage()
                                        .get_mount(new_mount_id)?
                                        .ok_or(OrchestratorError::Invalid(
                                            "target mount not found",
                                        ))?;
                                    if new_mount.project_id != existing.project_id {
                                        return Err(OrchestratorError::Invalid(
                                            "target mount belongs to another project",
                                        ));
                                    }
                                    let new_mount_cmds =
                                        non_empty_commands(&new_mount.verify_commands);
                                    let new_effective =
                                        effective_verify_commands(&project, Some(&new_mount));
                                    if new_effective.is_empty()
                                        || (!old_mount_cmds.is_empty()
                                            && new_mount_cmds.is_empty())
                                    {
                                        return Err(OrchestratorError::Invalid(
                                            "board-mcp cannot switch target_mount_id to a mount without verify_commands",
                                        ));
                                    }
                                }
                                Some(_) => {}
                            }
                        }
                    }
                }
            }
            serde_json::to_value(engine.update_issue(params).await?)?
        }
        "board_issue_move" => {
            let mut params: BoardIssueMoveParams = serde_json::from_value(args)?;
            let existing = engine.get_issue(&params.issue_id)?;
            ensure_issue_visible(engine, scope, &existing)?;
            // Security invariant: MCP callers (LLMs/Bots) may NEVER bypass the Rust verify gate
            // or unhalt a loop-halted card, even if they supply bypass_gate_by_human: true.
            params.bypass_gate_by_human = None;
            if params.target_column == BoardColumnState::Done {
                let has_passed_receipt = existing
                    .verify_receipt
                    .as_ref()
                    .is_some_and(|receipt| receipt.exit_code == 0);
                if existing.column_state != BoardColumnState::InReview || !has_passed_receipt {
                    return Err(OrchestratorError::Invalid(
                        "board-mcp cannot move issue directly to done without passing verify gate in in_review",
                    ));
                }
            }
            serde_json::to_value(engine.move_issue(params).await?)?
        }
        "board_comment_add" => {
            let params: BoardCommentAddParams = serde_json::from_value(args)?;
            let existing = engine.get_issue(&params.issue_id)?;
            ensure_issue_visible(engine, scope, &existing)?;
            serde_json::to_value(engine.add_comment(params).await?)?
        }
        "board_verify_run" => {
            let params: BoardVerifyRunParams = serde_json::from_value(args)?;
            let existing = engine.get_issue(&params.issue_id)?;
            ensure_issue_visible(engine, scope, &existing)?;
            serde_json::to_value(engine.run_verify(params).await?)?
        }
        _ => {
            return Err(OrchestratorError::Invalid(
                "unknown board tool or invalid arguments",
            ));
        }
    })
}

fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

/// The caller scope is established by the host, never by JSON-RPC arguments.
pub async fn handle_board_mcp_request(
    request: Value,
    engine: &BoardEngine,
    scope: &CallerScope,
) -> Option<Value> {
    let id = &request["id"];
    if request["jsonrpc"] != "2.0"
        || !request["method"].is_string()
        || !(id.is_null() || id.is_string() || id.is_number())
    {
        return Some(error(&Value::Null, -32600, "Invalid Request"));
    }
    request.get("id")?;
    let params = &request["params"];
    let result = match request["method"].as_str()? {
        "initialize" => {
            let version = params["protocolVersion"]
                .as_str()
                .filter(|v| matches!(*v, "2025-06-18" | "2025-03-26" | "2024-11-05"))
                .unwrap_or("2025-11-25");
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {}},
                "serverInfo": {
                    "name": "board-mcp",
                    "version": env!("CARGO_PKG_VERSION")
                }
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools": tools()}),
        "tools/call" => {
            let Some(name) = params["name"].as_str() else {
                return Some(error(id, -32602, "Missing tool name"));
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call(engine, scope, name, args).await {
                Ok(value) => json!({
                    "content": [{"type": "text", "text": value.to_string()}],
                    "structuredContent": value,
                    "isError": false
                }),
                Err(err) => {
                    let message = bounded(&err.to_string(), 4096, engine.redactor(), &mut false);
                    json!({
                        "content": [{"type": "text", "text": message}],
                        "structuredContent": {"error": message},
                        "isError": true
                    })
                }
            }
        }
        _ => return Some(error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

fn is_concurrent_verify_call(request: &std::result::Result<Value, serde_json::Error>) -> bool {
    let Ok(value) = request else {
        return false;
    };
    if value["method"] != "tools/call" {
        return false;
    }
    match value["params"]["name"].as_str() {
        Some("board_verify_run") => true,
        Some("board_issue_move") => value["params"]["arguments"]["target_column"] == "in_review",
        _ => false,
    }
}

pub async fn serve_board_mcp_stdio(
    reader: impl AsyncRead + Unpin,
    mut writer: impl AsyncWrite + Unpin,
    engine: Arc<BoardEngine>,
    scope: CallerScope,
) -> Result<()> {
    const LIMIT: u64 = 1024 * 1024;
    const MAX_CONCURRENT_VERIFIES: usize = 64;
    let (tx, mut responses) = tokio::sync::mpsc::channel::<Value>(32);

    let dispatch = async move {
        let mut reader = BufReader::new(reader);
        let mut in_flight = tokio::task::JoinSet::new();
        let mut line = Vec::new();
        loop {
            while let Some(done) = in_flight.try_join_next() {
                done??;
            }
            line.clear();
            let n = (&mut reader)
                .take(LIMIT + 1)
                .read_until(b'\n', &mut line)
                .await?;
            if n == 0 {
                break;
            }
            if n as u64 > LIMIT {
                return Err(OrchestratorError::Invalid("MCP message too large"));
            }
            let request = serde_json::from_slice::<Value>(&line);
            let concurrent = is_concurrent_verify_call(&request);
            if concurrent && in_flight.len() >= MAX_CONCURRENT_VERIFIES {
                let value = request?;
                if let Some(id) = value.get("id") {
                    tx.send(error(id, -32000, "Too many concurrent verify operations"))
                        .await
                        .map_err(|_| OrchestratorError::Invalid("MCP writer closed"))?;
                }
                continue;
            }
            let engine = engine.clone();
            let scope = scope.clone();
            let tx = tx.clone();
            let respond = async move {
                let response = match request {
                    Ok(value) => handle_board_mcp_request(value, &engine, &scope).await,
                    Err(_) => Some(error(&Value::Null, -32700, "Parse error")),
                };
                if let Some(value) = response {
                    tx.send(value)
                        .await
                        .map_err(|_| OrchestratorError::Invalid("MCP writer closed"))?;
                }
                Ok::<_, OrchestratorError>(())
            };
            // Keep fast board mutations ordered while long-running verify gates execute concurrently.
            if concurrent {
                in_flight.spawn(respond);
            } else {
                respond.await?;
            }
        }
        while let Some(done) = in_flight.join_next().await {
            done??;
        }
        Ok(())
    };

    let write = async {
        while let Some(value) = responses.recv().await {
            let mut bytes = serde_json::to_vec(&value)?;
            bytes.push(b'\n');
            writer.write_all(&bytes).await?;
            writer.flush().await?;
        }
        Ok(())
    };

    tokio::try_join!(dispatch, write)?;
    Ok(())
}
