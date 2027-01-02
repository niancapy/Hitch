use super::*;

pub(super) async fn run(c: &mut Client, a: &Args, home: &HitchHomePaths) -> Result<Option<Value>> {
    let mut p = json!({});
    if let Some(host) = a.get("host") {
        p["host_node_id"] = json!(if host == "local" { &c.node } else { host });
    }
    if let Some(id) = a.words.first() {
        p["ticket_id"] = json!(id)
    }
    if a.path == "ticket watch" || a.has("watch") {
        return watch(c, a, home, p).await;
    }
    a.planning_write(&mut p)?;
    for key in [
        "title",
        "kind",
        "status",
        "delivery-mode",
        "priority",
        "linked-parent-thread-id",
        "linked-orch-task-id",
        "linked-run-id",
        "verdict",
    ] {
        if let Some(v) = a.get(key) {
            p[key.replace('-', "_")] = json!(v)
        }
    }
    for (key, field) in [
        ("description", "description_md"),
        ("acceptance", "acceptance_md"),
        ("project", "project_id"),
        ("group", "group_id"),
        ("parent", "parent_ticket_id"),
        ("mount", "mount_id"),
        ("assignee", "assignee_id"),
    ] {
        if let Some(v) = a.get(key) {
            p[field] = json!(v)
        }
    }
    for key in ["deps", "allowed-paths"] {
        if let Some(v) = a.get(key) {
            p[key.replace('-', "_")] = if v == "-" {
                json!([])
            } else {
                json!(v.split(',').map(str::trim).collect::<Vec<_>>())
            }
        }
    }
    for key in [
        "max-total-subtickets",
        "limit",
        "offset",
        "p0-count",
        "p1-count",
    ] {
        if let Some(v) = a.get(key) {
            p[key.replace('-', "_")] = json!(
                v.parse::<u32>()
                    .map_err(|_| usage(format!("Invalid --{key}")))?
            )
        }
    }
    if let Some(v) = a.get("require-heterogeneous-review") {
        p["require_heterogeneous_review"] = json!(
            v.parse::<bool>()
                .map_err(|_| usage("Expected true or false"))?
        );
    }
    if let Some(v) = a.get("verify-commands") {
        p["verify_commands"] = json!(
            serde_json::from_str::<Vec<String>>(v)
                .map_err(|_| usage("Expected a JSON array of commands"))?
        );
    }
    match a.path {
        "ticket create" | "ticket update" if a.has("file") => {
            p["description_md"] = json!(a.text().await?)
        }
        "ticket assign" | "ticket transfer" | "ticket submit" => {
            let role = if a.path == "ticket submit" {
                "reviewer"
            } else {
                "assignee"
            };
            let id = a.need(role)?;
            let kind = a.get(&format!("{role}-kind")).unwrap_or("human");
            let node = a
                .get(&format!("{role}-node"))
                .unwrap_or(if kind == "human" { id } else { "local" });
            p[format!("{role}_id")] = json!(if id == "local" && kind == "human" {
                &c.node
            } else {
                id
            });
            p[format!("{role}_kind")] = json!(kind);
            p[format!("{role}_node_id")] = json!(if node == "local" { &c.node } else { node });
        }
        "ticket hold" => p["paused"] = json!(a.words[1] == "on"),
        "ticket comment" => p["body_md"] = json!(a.text().await?),
        "ticket block" => {
            let text = a.text().await?;
            p["reason"] = json!(if a.has("decision-gate") {
                format!("decision_gate: {text}")
            } else {
                text
            });
        }
        "ticket review" if a.has("file") || a.words.len() > 1 => {
            p["findings_md"] = json!(a.text().await?)
        }
        _ => {}
    }
    let method = match a.path {
        "ticket show" => "ticket.get".to_owned(),
        "ticket submit" => "ticket.submit_review".to_owned(),
        "ticket hold" => "ticket.hold_set".to_owned(),
        path => path.replace(' ', "."),
    };
    let mut result = c.call(&method, p).await?;
    if a.path == "ticket show" && !a.has("full") {
        result = result["ticket"].take()
    }
    if matches!(a.path, "ticket list" | "ticket show") {
        let rows = match &mut result {
            Value::Array(list) => list.as_mut_slice(),
            detail if a.has("full") => std::slice::from_mut(&mut detail["ticket"]),
            ticket => std::slice::from_mut(ticket),
        };
        let mut hosts = None;
        for row in rows {
            if a.path == "ticket list" && !a.has("full") {
                hosts::compact(
                    row,
                    &[
                        "ticket_id",
                        "host_node_id",
                        "host_seq",
                        "display_seq",
                        "title",
                        "status",
                        "priority",
                        "revision",
                        "assignee_id",
                        "group_id",
                        "project_id",
                    ],
                );
            }
            if row["host_node_id"] != c.node {
                if hosts.is_none() {
                    hosts = Some(c.call("hosts.list", json!({})).await?);
                }
                let online = hosts
                    .as_ref()
                    .and_then(|h| h["servers"].as_array())
                    .is_some_and(|servers| {
                        servers
                            .iter()
                            .any(|s| s["node_id"] == row["host_node_id"] && s["online"] == true)
                    });
                if !online {
                    row["host_status"] = json!("offline_cached");
                    row["read_only"] = json!(true);
                }
            }
        }
    }
    Ok(Some(result))
}

async fn watch(
    c: &mut Client,
    a: &Args,
    home: &HitchHomePaths,
    mut p: Value,
) -> Result<Option<Value>> {
    let mut after = a
        .get("after-host-seq")
        .unwrap_or("0")
        .parse::<u64>()
        .map_err(|_| usage("Invalid --after-host-seq"))?;
    let single = p["ticket_id"].is_string();
    let method = if single {
        p["after_seq"] = json!(0);
        "ticket.events"
    } else {
        if p["host_node_id"].is_null() {
            p["host_node_id"] = json!(c.node)
        }
        "ticket.sync_since"
    };
    p["limit"] = json!(32);
    let node = c.node.clone();
    loop {
        let stream: Result<()> = async {
            loop {
                c.ticket_dirty = false;
                if !single {
                    p["after_host_seq"] = json!(after)
                }
                let page = c.call(method, p.clone()).await?;
                let invalid = || Error::new("RPC_ERROR", "Invalid ticket sequence");
                let rows = page.as_array().ok_or_else(invalid)?;
                for row in rows {
                    let event = if single { row } else { &row["event"] };
                    let seq = event["host_seq"].as_u64().ok_or_else(invalid)?;
                    if single {
                        if event["ticket_id"] != p["ticket_id"]
                            || event["seq"].as_u64()
                                != p["after_seq"].as_u64().and_then(|n| n.checked_add(1))
                        {
                            return Err(invalid());
                        }
                        p["after_seq"] = event["seq"].clone();
                        if seq <= after {
                            continue;
                        }
                    } else if after.checked_add(1) != Some(seq)
                        || event["host_node_id"] != p["host_node_id"]
                    {
                        return Err(invalid());
                    }
                    if a.has("full") {
                        println!("{row}")
                    } else {
                        println!("{event}")
                    }
                    after = seq;
                }
                if !rows.is_empty() || c.ticket_dirty {
                    continue;
                }
                loop {
                    let hint = c.next().await?;
                    if hint["method"] == "event.ticket_resync"
                        || (hint["method"] == "event.ticket_updated"
                            && if single {
                                hint["params"]["ticket_id"] == p["ticket_id"]
                            } else {
                                hint["params"]["host_node_id"] == p["host_node_id"]
                            })
                    {
                        break;
                    }
                }
            }
        }
        .await;
        if let Err(e) = stream
            && !e.retryable
        {
            return Err(e);
        }
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let local = Local::discover(home, a.get("listen"))?;
            if local.config.node_id != node {
                return Err(Error::auth());
            }
            let Ok(health) = local.health().await else {
                continue;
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
}
