use super::*;

pub async fn run(c: &mut Client, a: &Args) -> Result<Value> {
    let bot = a.words.first();
    let mut params = json!({});
    if let Some(node) = a.get("node") {
        params["target_node_id"] = json!(hosts::node(c, node).await?);
    }
    let method = match a.path {
        path if path.starts_with("bot routine ") => {
            a.planning_write(&mut params)?;
            params["bot"] = json!(bot);
            if path != "bot routine create" && path != "bot routine list" {
                params["routine_id"] = json!(a.words[1]);
            }
            if path == "bot routine create" || a.words.len() == 3 || a.has("file") {
                params["prompt"] = json!(a.text().await?);
            }
            for (flag, field) in [
                ("name", "name"),
                ("kind", "schedule_kind"),
                ("expr", "schedule_expr"),
                ("timezone", "timezone"),
                ("missed-policy", "missed_policy"),
            ] {
                if let Some(v) = a.get(flag) {
                    params[field] = json!(v);
                }
            }
            if let Some(v) = a.get("enabled") {
                params["enabled"] =
                    json!(v.parse::<bool>().map_err(|_| usage("Invalid --enabled"))?);
            }
            match path {
                "bot routine list" => "bot.routine_list",
                "bot routine show" => "bot.routine_get",
                "bot routine create" => "bot.routine_create",
                "bot routine update" => "bot.routine_update",
                "bot routine pause" => "bot.routine_pause",
                "bot routine resume" => "bot.routine_resume",
                "bot routine run" => "bot.routine_run",
                "bot routine delete" => "bot.routine_delete",
                _ => return Err(usage("Unknown routine command")),
            }
        }
        "bot list" => "bot.list",
        "bot create" | "bot update" => {
            for key in ["name", "slug", "description", "soul", "model", "effort"] {
                if let Some(value) = a.get(key) {
                    params[key] = json!(value);
                }
            }
            if a.has("adapter") {
                params["adapter"] = a.adapter()?;
            }
            if let Some(nodes) = a.get("visible-nodes") {
                let mut ids = Vec::new();
                for name in nodes.split(',') {
                    let id = hosts::node(c, name.trim()).await?;
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
                params["visible_nodes"] = json!(ids);
            }
            if a.path == "bot create" {
                if a.has("soul-file") {
                    params["soul"] = json!(a.text().await?);
                }
                if a.has("offer") {
                    params["offer"] = json!(true);
                }
                "bot.create"
            } else {
                params["bot"] = json!(bot);
                "bot.update"
            }
        }
        "bot send" | "bot ask" | "bot consult" => {
            let mode = a.path.strip_prefix("bot ").unwrap();
            let result = c.call("bot.send",json!({"bot":bot,"mode":mode,"text":a.text().await?,"request_id":a.need("request-id")?})).await?;
            return if mode == "send" && !a.has("wait") {
                Ok(result)
            } else {
                threads::wait_turn(c, a, result, 0).await
            };
        }
        "bot memory search" => {
            return c
                .call("bot.memory_search", json!({"bot":bot,"query":a.words[1]}))
                .await;
        }
        "bot memory forget" => {
            return c
                .call(
                    "bot.memory_forget",
                    json!({"bot":bot,"fact_or_topic":a.words[1]}),
                )
                .await;
        }
        _ => {
            params["bot_id"] = json!(bot);
            match a.path {
                "bot show" => "bot.get",
                "bot delete" => "bot.delete",
                "bot wake" => "bot.wake",
                "bot sleep" => "bot.sleep",
                "bot memory history" => "bot.mind_history",
                "bot memory get" | "bot soul get" => "bot.mind_get",
                "bot memory set" | "bot soul set" => {
                    let field = if a.path == "bot soul set" {
                        "soul_md"
                    } else {
                        "memory_md"
                    };
                    params[field] = json!(a.text().await?);
                    "bot.mind_put"
                }
                _ => return Err(usage("Unknown bot command")),
            }
        }
    };
    c.call(method, params).await
}
