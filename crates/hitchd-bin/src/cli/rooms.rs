use super::*;

async fn room_id(c: &mut Client, key: &str) -> Result<Value> {
    if uuid::Uuid::parse_str(key).is_ok_and(|id| id.to_string() == key) {
        return Ok(json!(key));
    }
    let rooms = c.call("group.list", json!({})).await?;
    let rows = rooms
        .as_array()
        .ok_or_else(|| Error::new("RPC_ERROR", "Invalid room list"))?;
    if let Some(row) = rows.iter().find(|r| r["group_id"] == key) {
        return Ok(row["group_id"].clone());
    }
    let mut matching = rows.iter().filter(|r| r["name"] == key);
    let row = matching.next().ok_or_else(|| usage("Unknown room"))?;
    if matching.next().is_some() {
        return Err(usage("Ambiguous room name. Use a group ID"));
    }
    Ok(row["group_id"].clone())
}

pub async fn run(c: &mut Client, a: &Args, home: &HitchHomePaths) -> Result<Option<Value>> {
    let mut p = json!({});
    if let Some(key) = a.words.first() {
        p["group_id"] = room_id(c, key).await?
    }
    let method = match a.path {
        path if path.starts_with("room goal ") || path.starts_with("room task ") => {
            a.planning_write(&mut p)?;
            if path == "room goal set" {
                p["goal_md"] = json!(a.text().await?);
            }
            if path.starts_with("room task ") {
                if let Some(id) = a.words.get(1) {
                    p["task_id"] = json!(id);
                }
                if path == "room task add" && !a.has("expected-revision") {
                    p["expected_revision"] = json!(0);
                }
                if path == "room task assign" {
                    p["assignee_bot_id"] = json!(a.words[2]);
                }
                for option in ["title", "description", "linked-task-id", "linked-run-id"] {
                    if let Some(v) = a.get(option) {
                        p[option.replace('-', "_")] = json!(v);
                    }
                }
                if a.has("file") {
                    if a.has("description") {
                        return Err(usage("Choose --description or --file"));
                    }
                    p["description"] = json!(a.text().await?);
                }
                if let Some(v) = a.get("deps") {
                    p["deps"] = if v == "-" {
                        json!([])
                    } else {
                        json!(v.split(',').map(str::trim).collect::<Vec<_>>())
                    };
                }
            }
            match path {
                "room goal show" => "group.goal_get",
                "room goal set" => "group.goal_set",
                "room goal clear" => "group.goal_clear",
                "room task list" => "group.task_list",
                "room task add" => "group.task_add",
                "room task assign" => "group.task_assign",
                "room task update" => "group.task_update",
                "room task cancel" => "group.task_cancel",
                _ => return Err(usage("Unknown room command")),
            }
        }
        "room list" => "group.list",
        "room show" => "group.get",
        "room delete" => "group.delete",
        "room pause" | "room resume" => {
            p["paused"] = json!(a.path == "room pause");
            "group.update"
        }
        "room create" | "room update" => {
            for (key, field) in [
                ("name", "name"),
                ("description", "description"),
                ("default-bot", "default_bot_id"),
            ] {
                if let Some(v) = a.get(key) {
                    p[field] = json!(v)
                }
            }
            if let Some(mode) = a.get("reply-mode") {
                p["reply_mode"] = json!(match mode {
                    "mentions" | "all" => mode,
                    "bot" => "default_bot",
                    _ => return Err(usage("Invalid reply mode")),
                });
            }
            if a.has("max-turns") {
                p["max_root_turns"] = json!(a.number("max-turns", 12u32)?)
            }
            if let Some(members) = a.get("members") {
                p["members"] = json!(members.split(',').map(str::trim).collect::<Vec<_>>())
            }
            if a.path == "room create" {
                "group.create"
            } else {
                "group.update"
            }
        }
        "room post" => {
            p["body_md"] = json!(a.text().await?);
            p["request_id"] = json!(a.need("request-id")?);
            if let Some(v) = a.get("mention") {
                p["mentions"] = json!(v.split(',').map(str::trim).collect::<Vec<_>>())
            }
            if let Some(v) = a.get("reply-to") {
                p["reply_to_id"] = json!(v)
            }
            if let Some(v) = a.get("kind") {
                p["message_kind"] = json!(v)
            }
            "group.post_message"
        }
        "room messages" => {
            let limit = a.number("limit", 64u32)?.min(100);
            p["limit"] = json!(limit);
            let since = a
                .get("since")
                .unwrap_or("0")
                .parse::<u64>()
                .map_err(|_| usage("Invalid --since"))?;
            p["since"] = json!(since);
            if a.has("watch") {
                loop {
                    match watch(c, &mut p, limit).await {
                        Err(e) if e.code == "CONNECTION_CLOSED" => {
                            let listen = a.get("listen");
                            let discovered = listen.is_none() && c.runtime_identity.is_some();
                            let mut delay = Duration::from_millis(250);
                            loop {
                                tokio::time::sleep(delay).await;
                                delay = (delay * 2).min(Duration::from_secs(3));
                                let local = Local::discover(home, listen)?;
                                if local.config.node_id != c.node {
                                    return Err(Error::auth());
                                }
                                let identity = local.runtime_identity();
                                // During restart neither the fallback nor a recycled port identifies our daemon.
                                if discovered
                                    && identity.is_none()
                                    && local.runtime_problem.is_none()
                                {
                                    continue;
                                }
                                let health = match local.health().await {
                                    Err(e)
                                        if discovered
                                            && identity == c.runtime_identity
                                            && e.code == "WRONG_SERVICE" =>
                                    {
                                        continue;
                                    }
                                    Err(e) if e.retryable => continue,
                                    result => result?,
                                };
                                match local.connect(&health, None).await {
                                    Ok(next) => {
                                        *c = next;
                                        break;
                                    }
                                    Err(e) if e.retryable => continue,
                                    Err(e) => return Err(e),
                                }
                            }
                        }
                        result => return result,
                    }
                }
            }
            "group.list_messages"
        }
        _ => {
            p["bot_id"] = json!(a.words[1]);
            match a.path {
                "room member add" => "group.add_member",
                "room member remove" => "group.remove_member",
                "room member mute" | "room member unmute" => {
                    p["muted"] = json!(a.path == "room member mute");
                    "group.set_member_muted"
                }
                _ => return Err(usage("Unknown room command")),
            }
        }
    };
    c.call(method, p).await.map(Some)
}

// WS notifications can race a snapshot. Only the committed local sequence advances stdout.
async fn watch(c: &mut Client, p: &mut Value, limit: u32) -> Result<Option<Value>> {
    loop {
        c.room_dirty = false;
        let page = c.call("group.list_messages", p.clone()).await?;
        let rows = page
            .as_array()
            .ok_or_else(|| Error::new("RPC_ERROR", "Invalid room history"))?;
        for row in rows {
            let seq = row["seq"]
                .as_u64()
                .filter(|seq| Some(*seq) > p["since"].as_u64())
                .ok_or_else(|| Error::new("RPC_ERROR", "Invalid room sequence"))?;
            println!("{row}");
            p["since"] = json!(seq);
        }
        if c.room_dirty || rows.len() == limit as usize {
            continue;
        }
        loop {
            let event = c.next().await?;
            if event["method"] == "event.group_resync"
                || event["params"]["group_id"] == p["group_id"]
            {
                break;
            }
        }
    }
}
