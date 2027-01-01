use super::*;

async fn mounts(c: &mut Client, node: Option<&str>) -> Result<Vec<Value>> {
    let result = c.call("mount.list", json!({})).await?;
    Ok(result
        .as_array()
        .ok_or_else(|| Error::new("RPC_ERROR", "Invalid mounts"))?
        .iter()
        .filter(|m| m["deleted"] != true && node.is_none_or(|n| m["node_id"] == n))
        .cloned()
        .collect())
}

pub async fn mount(c: &mut Client, node: &str, name: Option<&str>) -> Result<Value> {
    let all = mounts(c, Some(node)).await?;
    let mut candidates = all
        .iter()
        .filter(|m| m["role"] != "readonly-spec" && m["strategy_kind"] != "read_only");
    if let Some(id) = name
        && let Some(exact) = candidates.clone().find(|m| m["mount_id"] == id)
    {
        return Ok(exact.clone());
    }
    let mut matching = candidates
        .clone()
        .filter(|m| name.is_none_or(|n| m["label"] == n || m["local_path"] == n));
    if let Some(m) = matching.next()
        && matching.next().is_none()
    {
        return Ok(m.clone());
    }
    let ids = candidates
        .by_ref()
        .filter_map(|m| m["mount_id"].as_str())
        .collect::<Vec<_>>()
        .join(", ");
    Err(Error::new(
        "AMBIGUOUS",
        format!("Select one writable --mount on {node}. Candidates: [{ids}]"),
    ))
}

async fn terminal(c: &mut Client, a: &Args) -> Result<Value> {
    let node = hosts::node(c, a.get("node").unwrap_or("local")).await?;
    let mut p = json!({"target_node_id":node});
    if a.path == "pty list" {
        let mut result = c.call("pty.list", p).await?;
        if !a.has("full")
            && let Some(list) = result.as_array_mut()
        {
            for row in list {
                hosts::compact(
                    row,
                    &[
                        "pty_id",
                        "origin_node_id",
                        "title",
                        "running",
                        "exit_code",
                        "mount_id",
                    ],
                );
            }
        }
        return Ok(result);
    }
    if a.path == "pty spawn" {
        let kind = if a.has("adapter") {
            json!({"kind":"agent_tui_worker","adapter":a.adapter()?,"model":a.get("model"),"effort":a.get("effort"),"extra_args":[]})
        } else {
            json!({"kind":"plain_shell","shell_override":a.get("shell")})
        };
        p["session_kind"] = kind;
        p["initial_cols"] = json!(a.number("cols", 100u16)?);
        p["initial_rows"] = json!(a.number("rows", 30u16)?);
        p["create_new_worktree"] = json!(false);
        p["cwd"] = json!(a.get("cwd"));
        if let Some(id) = a.get("mount") {
            let m = mount(c, &node, Some(id)).await?;
            p["mount_id"] = m["mount_id"].clone();
            p["project_id"] = m["project_id"].clone();
        }
        return c.write("pty.spawn", p).await;
    }
    p["pty_id"] = json!(a.words[0]);
    if a.path == "pty export-excerpt" {
        // Preview grants are single-use and scoped to the attaching socket.
        let mut attach = p.clone();
        attach["last_byte_offset"] = json!(0);
        c.call("pty.attach", attach).await?;
        let detach = p.clone();
        if a.has("max-chars") {
            p["max_chars"] = json!(a.number("max-chars", 1u32)?);
        }
        let preview = c.call("pty.export_excerpt", p).await;
        let detached = c.call("pty.detach", detach).await;
        let preview = preview?;
        detached?;
        return Ok(preview);
    }
    if a.path == "pty kill" {
        return c.write("pty.kill", p).await;
    }
    p["force"] = json!(a.has("force"));
    c.write("pty.remove", p).await
}

async fn handoff(c: &mut Client, a: &Args) -> Result<Value> {
    let target = hosts::node(c, a.need("node")?).await?;
    let source = if let Some(id) = a.get("from-thread") {
        json!({"kind":"chat","thread_id":id})
    } else {
        json!({"kind":"terminal","origin_node_id":hosts::node(c,a.get("from-node").unwrap_or("local")).await?,"pty_id":a.need("from-pty")?})
    };
    let mut params = json!({"source":source,"target_kind":if a.has("to-chat"){"chat"}else{"tui"},
        "target_node_id":target,"target_adapter":a.adapter()?,"model":a.get("model"),"effort":a.get("effort"),"handoff_id":a.get("request-id")});
    if let Some(name) = a.get("mount") {
        params["target_mount_id"] = mount(c, &target, Some(name)).await?["mount_id"].clone();
    }
    if a.has("file") || a.has("brief-file") || !a.words.is_empty() {
        params["confirmed_brief"] = json!(a.text().await?);
    }
    let mut result = c.write("workspace.handoff", params).await?;
    if !a.has("full") {
        hosts::compact(
            &mut result,
            &[
                "handoff_id",
                "from_node_id",
                "to_node_id",
                "to_thread_id",
                "to_pty_id",
                "target_kind",
                "requires_manual_copy",
                "brief_path",
            ],
        );
    }
    Ok(result)
}

fn task<'a>(snapshot: &'a Value, a: &Args) -> Result<&'a Value> {
    let dispatch = a.get("dispatch");
    let matching = snapshot["tasks"]
        .as_array()
        .ok_or_else(|| Error::new("RPC_ERROR", "Invalid tasks"))?
        .iter()
        .filter(|t| t["task_id"] == a.words[0] && dispatch.is_none_or(|id| t["dispatch_id"] == id));
    let active = |t: &Value| {
        matches!(
            t["status"].as_str(),
            Some("ready" | "dispatched" | "blocked")
        )
    };
    let live = dispatch.is_none() && matching.clone().any(active);
    let mut tasks = matching.filter(|t| !live || active(t));
    let task = tasks.next().ok_or_else(|| usage("Unknown task ID"))?;
    if tasks.next().is_some() {
        return Err(Error::new(
            "AMBIGUOUS",
            "Multiple dispatches for task. Specify --dispatch",
        ));
    }
    Ok(task)
}

#[test]
fn cli_worker_prefers_live_dispatch() {
    let snapshot = json!({"tasks":[
        {"task_id":"x","dispatch_id":"old","status":"failed"},
        {"task_id":"x","dispatch_id":"live","status":"dispatched"}
    ]});
    let args = Args::parse(
        "worker cancel x --thread parent"
            .split_whitespace()
            .map(String::from)
            .collect(),
    )
    .unwrap();
    assert_eq!(task(&snapshot, &args).unwrap()["dispatch_id"], "live");
}

async fn worker(c: &mut Client, a: &Args) -> Result<Value> {
    let mut p = json!({"parent_thread_id":a.need("thread")?});
    let mut result = match a.path {
        "worker hold" => {
            p["hold"] = json!(a.words[0] == "on");
            c.write("orchestrator.hold_set", p.clone()).await?
        }
        "worker gate-resolve" => {
            p["dispatch_id"] = json!(a.need("dispatch")?);
            p["run_id"] = json!(a.need("run")?);
            p["request_id"] = json!(a.need("gate")?);
            p["content_id"] = json!(a.need("content")?);
            p["decision"] = json!(a.need("decision")?);
            if p["decision"] == "reply" {
                p["reply"] = json!(a.text().await?);
            }
            return c.write("orchestrator.gate_resolve", p).await;
        }
        _ => c.call("orchestrator.tasks_list", p.clone()).await?,
    };
    if a.path == "worker show" {
        return task(&result, a).cloned();
    }
    if a.path == "worker cancel" {
        let task = task(&result, a)?;
        p["dispatch_id"] = task["dispatch_id"].clone();
        p["run_id"] = task["run_id"].clone();
        return c.write("orchestrator.task_cancel", p).await;
    }
    if !a.has("full") {
        hosts::compact(&mut result, &["tasks", "parent_thread_id", "hold"]);
        if let Some(tasks) = result["tasks"].as_array_mut() {
            for row in tasks {
                hosts::compact(
                    row,
                    &[
                        "task_id",
                        "run_id",
                        "dispatch_id",
                        "status",
                        "node_id",
                        "summary",
                        "pending_gate",
                    ],
                );
            }
        }
    }
    Ok(result)
}

pub async fn run(c: &mut Client, a: &Args) -> Result<Value> {
    match a.path {
        "project list" | "project upsert" | "project show" | "project delete" | "mount upsert"
        | "mount delete" | "mount lease" | "workspace sync" | "workspace inspect" => {
            projects::run(c, a).await
        }
        "mount list" => {
            let node = match a.get("node") {
                Some(name) => Some(hosts::node(c, name).await?),
                None => None,
            };
            let mut list = mounts(c, node.as_deref()).await?;
            if !a.has("full") {
                for row in &mut list {
                    hosts::compact(
                        row,
                        &[
                            "node_id",
                            "mount_id",
                            "label",
                            "local_path",
                            "project_id",
                            "role",
                            "strategy_kind",
                        ],
                    );
                }
            }
            Ok(json!(list))
        }
        "workspace diff" => {
            let id = a.need("thread")?;
            let owner = threads::summary(c, id).await?;
            c.call("workspace.diff",json!({"thread_id":id,"turn_id":a.get("turn").unwrap_or("latest"),"target_node_id":owner["origin_node_id"]})).await
        }
        "handoff" => handoff(c, a).await,
        path if path.starts_with("pty ") => terminal(c, a).await,
        _ => worker(c, a).await,
    }
}
