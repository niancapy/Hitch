use super::*;
use hitchd_acp::{probe::DefaultProbeRunner, registry::NodeAgentRegistry};
use hitchd_protocol::{AdapterKind, HostsListResult};
use std::collections::BTreeMap;

pub fn compact(value: &mut Value, fields: &[&str]) {
    if let Some(obj) = value.as_object_mut() {
        obj.retain(|k, _| fields.contains(&k.as_str()));
    }
}

fn rows(hosts: HostsListResult, local_agents: &[AdapterKind], full: bool) -> Vec<Value> {
    let mut nodes = BTreeMap::new();
    for server in &hosts.servers {
        let mut row = json!(server);
        if !full {
            compact(
                &mut row,
                &["node_id", "alias", "latency_ms", "enabled_agents", "online"],
            );
        }
        row["status"] = json!(if server.online {
            "online"
        } else {
            "offline_cached"
        });
        nodes.insert(server.node_id.0.clone(), row);
    }
    let mut list = vec![
        json!({"node_id":hosts.local_node_id,"alias":hosts.local_display_name,"online":true,"status":"online","latency_ms":0,"enabled_agents":local_agents}),
    ];
    for ssh in &hosts.ssh_targets {
        let row = if let Some(node) = &ssh.bound_node_id {
            if node == &hosts.local_node_id {
                continue;
            }
            nodes.entry(node.0.clone()).or_insert_with(||json!({"node_id":node,"alias":ssh.label,"online":false,"status":"offline_cached","enabled_agents":[]}))
        } else {
            list.push(json!({"alias":ssh.label,"target_id":ssh.target_id,"online":false,"status":"unpaired_ssh","enabled_agents":[]}));
            list.last_mut().unwrap()
        };
        if full {
            row["ssh"] = json!(ssh);
        }
        row["ssh_alias"] = json!(ssh.label);
    }
    list.extend(nodes.into_values());
    list
}

pub async fn agents(client: &mut Client, node: &str) -> Result<Vec<AdapterKind>> {
    let result = client
        .call("node.settings_get", json!({"target_node_id":node}))
        .await?;
    let slots = result["agent_configs"]
        .as_array()
        .ok_or_else(|| Error::new("RPC_ERROR", "Missing agent configurations"))?;
    slots
        .iter()
        .filter(|s| s["enabled"] == true)
        .map(|slot| {
            serde_json::from_value(slot["adapter"].clone())
                .map_err(|_| Error::new("RPC_ERROR", "Unknown engine"))
        })
        .collect()
}

async fn list(client: &mut Client, full: bool) -> Result<Vec<Value>> {
    let hosts = serde_json::from_value(client.call("hosts.list", json!({})).await?)
        .map_err(|_| Error::new("RPC_ERROR", "Invalid hosts response"))?;
    let local = agents(client, &client.node.clone()).await?;
    Ok(rows(hosts, &local, full))
}

fn lookup(rows: &[Value], name: &str) -> Result<Value> {
    if name == "local" {
        return Ok(rows[0].clone());
    }
    if let Some(row) = rows.iter().find(|row| row["node_id"] == name) {
        return Ok(row.clone());
    }
    let mut matching = rows
        .iter()
        .filter(|row| row["alias"] == name || row["ssh_alias"] == name || row["target_id"] == name);
    let row = matching.next().ok_or_else(Error::offline)?;
    if matching.next().is_some() {
        return Err(Error::new(
            "AMBIGUOUS",
            "Multiple nodes match. Use a node ID",
        ));
    }
    Ok(row.clone())
}

pub async fn node(client: &mut Client, name: &str) -> Result<String> {
    if name == "local" || name == client.node {
        return Ok(client.node.clone());
    }
    let row = lookup(&list(client, false).await?, name)?;
    if row["online"] != true {
        return Err(Error::offline());
    }
    row["node_id"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(Error::offline)
}

pub async fn run(client: &mut Client, a: &Args) -> Result<Value> {
    if a.path == "hosts pair" {
        let mut result = client
            .write("hosts.advertise_link_create", json!({"bind_addr":""}))
            .await?;
        if !a.has("full") {
            compact(&mut result, &["access_link"]);
        }
        return Ok(result);
    }
    let mut rows = list(client, a.has("full")).await?;
    if a.path == "hosts list" {
        if a.has("online") {
            rows.retain(|row| row["online"] == true);
        }
        return Ok(json!(rows));
    }
    let mut row = lookup(&rows, &a.words[0])?;
    if a.path == "hosts ping" {
        if row["online"] != true {
            return Err(Error::offline());
        }
        let start = std::time::Instant::now();
        let reply = client
            .call(
                "node.settings_get",
                json!({"target_node_id":row["node_id"]}),
            )
            .await?;
        if reply["node_id"] != row["node_id"] {
            return Err(Error::new("RPC_ERROR", "Unexpected ping responder"));
        }
        row["round_trip_ms"] = json!(start.elapsed().as_millis());
    }
    Ok(row)
}

pub async fn diagnose(home: &HitchHomePaths, local: Local, a: &Args) -> Result<Value> {
    let doctor = a.path == "doctor";
    let (health, nodes, problem) = match local.health().await {
        Ok(health) => {
            let fetch = async {
                let mut client = local.connect(&health, None).await?;
                list(&mut client, a.has("full") && !doctor).await
            }
            .await;
            match fetch {
                Ok(nodes) => (health, nodes, None),
                Err(error) => (health, Vec::new(), Some(error.code)),
            }
        }
        Err(error) => (
            Value::Null,
            Vec::new(),
            Some(if a.has("listen") {
                error.code
            } else {
                local.runtime_problem.unwrap_or(error.code)
            }),
        ),
    };
    let registry = NodeAgentRegistry::new(home.clone(), local.config.clone());
    let probes = registry.probe_all_agents(&DefaultProbeRunner, None).await;
    let mut engines = Vec::new();
    for p in probes.into_iter().filter(|p| p.enabled || doctor) {
        let mut probe = json!(p);
        if doctor {
            compact(
                &mut probe,
                &["adapter", "enabled", "binary_found", "auth_state"],
            );
            if probe["auth_state"].is_object() {
                probe["auth_state"] = json!("missing_credentials");
            }
        }
        engines.push(probe);
    }
    let mut result = json!({"online":!health.is_null(),"listen":local.addr,"display_name":local.config.display_name,
        "engines":engines,"health":health,"bots_enabled":health["bots_enabled"].as_bool().unwrap_or_else(||local.config.bots_enabled()),
        "nodes":nodes,"problem":problem});
    if doctor {
        result["hitch_home"] = json!({"source":if a.has("home") {"--home"} else if env::var_os("HITCH_HOME").is_some() {"HITCH_HOME"}else{"~/.hitch"},"runtime":home.state_sqlite().with_file_name("runtime.json").is_file()});
        result["home"] = json!(if home.node_local_toml().exists() {
            "configured"
        } else {
            "uninitialized"
        });
        result["paired"] = json!(
            nodes
                .iter()
                .skip(1)
                .filter(|n| n["node_id"].is_string())
                .count()
        );
    }
    Ok(result)
}

#[test]
fn ssh_bindings_merge_with_cached_nodes_and_hide_private_paths() {
    let ssh = |name: &str, node: Option<&str>| json!({"target_id":name,"label":name,"source":{"kind":"manual"},"hostname":"private.example","username":"hidden","port":22,"identity_file":"sensitive-path","use_multiplexing":false,"reconnect_on_launch":false,"bound_node_id":node,"connection_state":{"status":"disconnected"}});
    let hosts=serde_json::from_value(json!({"local_node_id":"here","local_display_name":"here",
        "servers":[{"node_id":"peer","alias":"office","endpoint_url":"ws://127.0.0.1:9","online":false,"enabled_agents":[{"slot":"codex"}],"reconnect_on_launch":true}],
        "ssh_targets":[ssh("build",Some("peer")),ssh("new",None)]})).unwrap();
    let rows = rows(hosts, &[], false);
    assert_eq!(rows.len(), 3);
    assert_eq!(lookup(&rows, "build").unwrap()["status"], "offline_cached");
    assert_eq!(
        lookup(&rows, "office").unwrap()["enabled_agents"][0]["slot"],
        "codex"
    );
    assert_eq!(lookup(&rows, "new").unwrap()["status"], "unpaired_ssh");
    assert!(!json!(rows).to_string().contains("sensitive-path"));
}
