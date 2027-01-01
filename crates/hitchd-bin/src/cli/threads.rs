use super::*;
use std::collections::VecDeque;

pub async fn summary(c: &mut Client, id: &str) -> Result<Value> {
    let list = c.call("thread.list", json!({})).await?;
    list.as_array()
        .and_then(|rows| rows.iter().find(|r| r["thread_id"] == id))
        .cloned()
        .ok_or_else(|| Error::new("RPC_ERROR", "Thread missing or owner offline"))
}

fn workspace_path(path: &std::path::Path) -> Result<Value> {
    Ok(json!(
        path.to_str()
            .ok_or_else(|| usage("Working directory must be UTF-8"))?
    ))
}

#[cfg(unix)]
#[test]
fn cli_non_unicode_working_directory_is_usage_error() {
    use std::os::unix::ffi::OsStrExt;
    let path = std::path::Path::new(std::ffi::OsStr::from_bytes(b"bad-\xff"));
    assert_eq!(workspace_path(path).unwrap_err().code, "USAGE");
}

async fn create(c: &mut Client, a: &Args) -> Result<Value> {
    let node = hosts::node(c, a.get("node").unwrap_or("local")).await?;
    let adapter = if a.has("adapter") {
        a.adapter()?
    } else {
        let agents = hosts::agents(c, &node).await?;
        json!(
            agents
                .first()
                .ok_or_else(|| usage("No enabled adapter on target"))?
        )
    };
    let mut p = json!({"target_node_id":node,"adapter":adapter,"thread_kind":"direct","permission_mode":"ask"});
    if node != c.node || a.has("mount") {
        let mount = workspace::mount(c, &node, a.get("mount")).await?;
        p["mount_id"] = mount["mount_id"].clone();
        p["project_id"] = mount["project_id"].clone();
    } else {
        p["workspace_path"] = workspace_path(
            &env::current_dir().map_err(|_| usage("Cannot read working directory"))?,
        )?;
    }
    let mut thread = c.write("thread.create", p).await?;
    if a.has("model") || a.has("effort") {
        thread = c
            .write(
                "thread.set_model",
                json!({"thread_id":thread["thread_id"],"adapter":adapter,
            "model":a.get("model").unwrap_or(""),"effort":a.get("effort")}),
            )
            .await?;
    }
    Ok(thread)
}

async fn subscribe(c: &mut Client, id: &str, after: u64) -> Result<VecDeque<Value>> {
    let rows = c
        .call(
            "thread.subscribe",
            json!({"thread_id":id,"after_seq":after}),
        )
        .await?;
    serde_json::from_value(rows).map_err(|_| Error::new("RPC_ERROR", "Invalid subscription"))
}

async fn event(c: &mut Client, id: &str, rows: &mut VecDeque<Value>) -> Result<Value> {
    if let Some(row) = rows.pop_front() {
        return Ok(row);
    }
    loop {
        let mut msg = c.next().await?;
        if msg["method"] == "event.thread_deleted" && msg["params"]["thread_id"] == id {
            return Err(Error::new("RPC_ERROR", "Thread deleted"));
        }
        if msg["method"] == "event.thread_event" && msg["params"]["event"]["thread_id"] == id {
            return Ok(msg["params"]["event"].take());
        }
    }
}

async fn prompt(c: &mut Client, a: &Args, thread: Value, text: String) -> Result<Value> {
    let id = thread["thread_id"]
        .as_str()
        .ok_or_else(|| Error::new("RPC_ERROR", "Missing thread id"))?;
    let turn = c
        .write("thread.prompt", json!({"thread_id":id,"text":text}))
        .await?;
    let mut result =
        json!({"thread_id":id,"turn_id":turn,"target_node_id":thread["origin_node_id"]});
    if a.has("full") {
        result["thread"] = thread.clone();
    }
    if !a.has("wait") {
        return Ok(result);
    }
    // Retries can refer to a turn older than the snapshot.
    let after = if a.explicit_request_id {
        0
    } else {
        thread["last_seq"].as_u64().unwrap_or(0)
    };
    wait_turn(c, a, result, after).await
}

pub(super) async fn wait_turn(
    c: &mut Client,
    a: &Args,
    mut result: Value,
    after: u64,
) -> Result<Value> {
    let id = result["thread_id"]
        .as_str()
        .ok_or_else(|| Error::new("RPC_ERROR", "Missing thread id"))?
        .to_owned();
    let turn = result["turn_id"].clone();
    let mut rows = subscribe(c, &id, after).await?;
    let mut text = String::new();
    loop {
        let row = event(c, &id, &mut rows).await?;
        if row["turn_id"] != turn {
            continue;
        }
        match row["event_kind"].as_str() {
            Some("assistant_delta") => text.push_str(row["payload"]["text"].as_str().unwrap_or("")),
            Some("turn_completed") => {
                result["final_text"] = json!(
                    row["payload"]["final_text"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&text)
                );
                if a.has("full") {
                    result["event"] = row;
                }
                return Ok(result);
            }
            Some("turn_failed" | "turn_cancelled") => {
                return Err(Error::new(
                    "TURN_FAILED",
                    row["payload"]["message"]
                        .as_str()
                        .unwrap_or_else(|| row["event_kind"].as_str().unwrap()),
                ));
            }
            _ => {}
        }
    }
}

async fn history(c: &mut Client, a: &Args, id: &str, limit: usize) -> Result<Vec<Value>> {
    let last = summary(c, id).await?["last_seq"].as_u64().unwrap_or(0);
    let after = last.saturating_sub(limit as u64);
    if after == last {
        return Ok(vec![]);
    }
    let mut rows = subscribe(c, id, after).await?;
    let mut events = vec![];
    loop {
        let mut row = event(c, id, &mut rows).await?;
        if !a.has("full") {
            hosts::compact(&mut row, &["seq", "turn_id", "event_kind", "payload"]);
        }
        let seq = row["seq"]
            .as_u64()
            .ok_or_else(|| Error::new("RPC_ERROR", "Missing event sequence"))?;
        events.push(row);
        if seq >= last {
            return Ok(events);
        }
    }
}

pub async fn run(c: &mut Client, a: &Args) -> Result<Option<Value>> {
    let id = a.words.first().map(String::as_str).unwrap_or("");
    let result = match a.path {
        "send" | "thread send" => {
            let text = a.text().await?;
            let thread = if a.path == "send" {
                create(c, a).await?
            } else {
                summary(c, id).await?
            };
            prompt(c, a, thread, text).await?
        }
        "thread list" => {
            let mut rows = c.call("thread.list", json!({})).await?;
            if let Some(list) = rows.as_array_mut() {
                if let Some(name) = a.get("node") {
                    let node = hosts::node(c, name).await?;
                    list.retain(|t| t["origin_node_id"] == node);
                }
                if !a.has("full") {
                    for t in list {
                        hosts::compact(
                            t,
                            &[
                                "thread_id",
                                "origin_node_id",
                                "thread_kind",
                                "adapter",
                                "mount_id",
                                "status",
                                "last_seq",
                            ],
                        );
                    }
                }
            }
            rows
        }
        "thread create" => create(c, a).await?,
        "thread show" => json!(
            history(
                c,
                a,
                id,
                a.number("limit", if a.has("full") { usize::MAX } else { 20 })?
            )
            .await?
        ),
        "thread watch" => {
            let mut rows = subscribe(c, id, 0).await?;
            loop {
                let row = event(c, id, &mut rows).await?;
                println!("{row}");
            }
        }
        "thread steer" => {
            c.write(
                "thread.steer",
                json!({"thread_id":id,"text":a.text().await?}),
            )
            .await?
        }
        "thread cancel" => {
            let turn = if let Some(turn) = a.get("turn") {
                json!(turn)
            } else {
                history(c, a, id, 1)
                    .await?
                    .pop()
                    .ok_or_else(|| usage("No turn to cancel"))?["turn_id"]
                    .clone()
            };
            c.write("thread.cancel", json!({"thread_id":id,"turn_id":turn}))
                .await?
        }
        "thread delete" => {
            c.write(
                "thread.delete",
                json!({"thread_id":id,"force":a.has("force")}),
            )
            .await?
        }
        _ => return Err(usage("Unknown thread operation")),
    };
    Ok(Some(result))
}
