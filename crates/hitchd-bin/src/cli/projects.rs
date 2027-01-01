use super::*;

async fn lease(c: &mut Client, a: &Args) -> Result<Value> {
    let action = a.words[0].as_str();
    let mut params = json!({"mount_id":a.need("mount")?,"run_id":a.need("run")?});
    if let Some(node) = a.get("node") {
        params["target_node_id"] = json!(hosts::node(c, node).await?);
    }
    if action == "acquire" {
        params["holder_node_id"] = json!(c.node);
    } else {
        params["lease_epoch"] = json!(a.number("epoch", 1u64)?);
    }
    if matches!(action, "acquire" | "renew") {
        params["ttl_ms"] = json!(a.number("ttl-ms", 60_000u64)?);
    }
    let method = match action {
        "acquire" => "mount.lease_acquire",
        "renew" => "mount.lease_renew",
        "verify" => return c.call("mount.lease_verify", params).await,
        "release" => "mount.lease_release",
        _ => return Err(usage("Unknown lease action")),
    };
    c.write(method, params).await
}

pub async fn run(c: &mut Client, a: &Args) -> Result<Value> {
    match a.path {
        "project list" => c.call("project.list", json!({})).await,
        "project show" => {
            c.call("project.get", json!({"project_id":a.words[0]}))
                .await
        }
        "project delete" => {
            c.write("project.delete", json!({"project_id":a.words[0]}))
                .await
        }
        "mount delete" => {
            c.write("mount.delete", json!({"mount_id":a.words[0]}))
                .await
        }
        "project upsert" | "mount upsert" => {
            let mut params: Value = serde_json::from_str(&a.text().await?)
                .map_err(|_| usage("Expected a JSON object"))?;
            if !params.is_object() {
                return Err(usage("Expected a JSON object"));
            }
            if a.path == "project upsert" {
                return c.write("project.upsert", params).await;
            }
            if params["node_id"] == "local" {
                params["node_id"] = json!(c.node);
            }
            c.write("mount.upsert", params).await
        }
        "mount lease" => lease(c, a).await,
        "workspace inspect" => {
            let target = hosts::node(c, a.get("node").unwrap_or("local")).await?;
            c.call(
                "workspace.inspect_candidate",
                json!({"target_node_id":target,"path":a.words[0]}),
            )
            .await
        }
        "workspace sync" => {
            let target = hosts::node(c, a.need("node")?).await?;
            let hashes = if a.has("file") || !a.words.is_empty() {
                serde_json::from_str::<std::collections::BTreeMap<String, String>>(&a.text().await?)
                    .map_err(|_| usage("Expected a JSON object mapping paths to hashes"))?
            } else {
                Default::default()
            };
            c.write(
                "mesh.sync_workspace",
                json!({
                    "target_node_id":target,
                    "source_mount_id":a.need("source-mount")?,
                    "target_mount_id":a.need("target-mount")?,
                    "lease_epoch":a.number("epoch",1u64)?,
                    "hashes":hashes
                }),
            )
            .await
        }
        _ => Err(usage("Unknown project or workspace operation")),
    }
}
