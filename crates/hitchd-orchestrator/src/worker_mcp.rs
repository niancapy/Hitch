use crate::{
    CallerScope, OrchestratorError, Result, WorkerOrchestrator, context_firewall::bounded,
};
use hitchd_protocol::WorkerRunId;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

pub fn tools() -> Value {
    let string = json!({"type":"string","minLength":1});
    let run = json!({"run_id":string});
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({
            "name":name,"description":description,
            "inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false}
        })
    };
    let mut spawn = tool(
        "worker_spawn",
        "Start a child with either a profile or an adapter.",
        json!({
            "prompt":string,"profile_id":string,"node_id":string,"workspace_path":string,"model":string,"effort":string,
            "adapter":{"oneOf":[
                {"type":"object","properties":{"slot":{"enum":["codex","antigravity","claude","builtin_pi","system_pi","omp"]}},"required":["slot"],"additionalProperties":false},
                {"type":"object","properties":{"slot":{"const":"custom_acp"},"slot_id":string},"required":["slot","slot_id"],"additionalProperties":false}
            ]}
        }),
        &["prompt"],
    );
    spawn["inputSchema"]["oneOf"] = json!([{"required":["profile_id"]},{"required":["adapter"]}]);
    json!([
        tool(
            "worker_catalog",
            "List visible enabled engines and quota health.",
            json!({}),
            &[]
        ),
        spawn,
        tool(
            "worker_wait",
            "Return finished or waiting reports. Empty run_ids selects any visible run.",
            json!({
                "run_ids":{"type":"array","items":string,"uniqueItems":true},"timeout_ms":{"type":"integer","minimum":0,"default":30000}
            }),
            &[]
        ),
        tool(
            "worker_reply",
            "Answer a pending worker question.",
            json!({"run_id":string,"question_id":string,"reply":string}),
            &["run_id", "question_id", "reply"]
        ),
        tool(
            "worker_inspect",
            "Read a worker summary.",
            run.clone(),
            &["run_id"]
        ),
        tool(
            "worker_release",
            "Cancel a live worker or release a completed worker.",
            run,
            &["run_id"]
        )
    ])
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Wait {
    #[serde(default)]
    run_ids: Vec<WorkerRunId>,
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    run_id: WorkerRunId,
    question_id: String,
    reply: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Run {
    run_id: WorkerRunId,
}

pub async fn call(
    service: &WorkerOrchestrator,
    scope: &CallerScope,
    name: &str,
    args: Value,
) -> Result<Value> {
    Ok(match name {
        "worker_catalog" if args == json!({}) => {
            json!({"entries":service.worker_catalog(scope).await?})
        }
        "worker_spawn" => serde_json::to_value(
            service
                .worker_spawn(scope, serde_json::from_value(args)?)
                .await?,
        )?,
        "worker_wait" => {
            let wait: Wait = serde_json::from_value(args)?;
            json!({"reports":service.worker_wait(scope,&wait.run_ids,wait.timeout_ms.unwrap_or(30000)).await?})
        }
        "worker_reply" => {
            let reply: Reply = serde_json::from_value(args)?;
            service
                .worker_reply(scope, &reply.run_id, &reply.question_id, &reply.reply)
                .await?;
            json!({"replied":true})
        }
        "worker_inspect" | "worker_release" => {
            let Run { run_id } = serde_json::from_value(args)?;
            if name == "worker_inspect" {
                serde_json::to_value(service.worker_inspect(scope, &run_id).await?)?
            } else {
                service.worker_release(scope, &run_id).await?;
                json!({"released":true})
            }
        }
        _ => {
            return Err(OrchestratorError::Invalid(
                "unknown worker tool or invalid arguments",
            ));
        }
    })
}

fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

/// The caller scope is established by the host, never by JSON-RPC arguments.
pub async fn handle_mcp_request(
    request: Value,
    service: &WorkerOrchestrator,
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
            json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"worker-mcp","version":env!("CARGO_PKG_VERSION")}})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":tools()}),
        "tools/call" => {
            let Some(name) = params["name"].as_str() else {
                return Some(error(id, -32602, "Missing tool name"));
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call(service, scope, name, args).await {
                Ok(value) => {
                    json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value,"isError":false})
                }
                Err(err) => {
                    let message = bounded(&err.to_string(), 4096, &service.redactor, &mut false);
                    json!({"content":[{"type":"text","text":message}],"structuredContent":{"error":message},"isError":true})
                }
            }
        }
        _ => return Some(error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub async fn serve_stdio(
    reader: impl AsyncRead + Unpin,
    mut writer: impl AsyncWrite + Unpin,
    service: impl Into<std::sync::Arc<WorkerOrchestrator>>,
    scope: CallerScope,
) -> Result<()> {
    let service = service.into();
    const LIMIT: u64 = 1024 * 1024;
    let (tx, mut responses) = tokio::sync::mpsc::channel::<Value>(32);
    let dispatch = async move {
        let mut reader = BufReader::new(reader);
        let mut waits = tokio::task::JoinSet::new();
        let mut line = vec![];
        loop {
            while let Some(done) = waits.try_join_next() {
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
            let wait = matches!(&request, Ok(value) if value["params"]["name"] == "worker_wait");
            if wait && waits.len() >= 64 {
                let value = request?;
                if let Some(id) = value.get("id") {
                    tx.send(error(id, -32000, "Too many concurrent waits"))
                        .await
                        .map_err(|_| OrchestratorError::Invalid("MCP writer closed"))?;
                }
                continue;
            }
            let service = service.clone();
            let scope = scope.clone();
            let tx = tx.clone();
            let respond = async move {
                let response = match request {
                    Ok(value) => handle_mcp_request(value, &service, &scope).await,
                    Err(_) => Some(error(&Value::Null, -32700, "Parse error")),
                };
                if let Some(value) = response {
                    tx.send(value)
                        .await
                        .map_err(|_| OrchestratorError::Invalid("MCP writer closed"))?;
                }
                Ok::<_, OrchestratorError>(())
            };
            // Keep control mutations in input order while long waits run independently.
            if wait {
                waits.spawn(respond);
            } else {
                respond.await?;
            }
        }
        while let Some(done) = waits.join_next().await {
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
