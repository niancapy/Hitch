use hitchd_protocol::WorkerTaskReport;
use hitchd_storage::SecretRedactor;
use std::collections::{BTreeMap, HashSet};

pub fn strip_orchestration_env(env: &mut BTreeMap<String, String>) {
    env.retain(|key, _| {
        let key = key.to_ascii_uppercase();
        ![
            "HITCH_WORKER_MCP",
            "HITCH_BOARD_MCP",
            "HITCH_ORCHESTRATOR",
            "HITCH_BOT_TOKEN",
            "HITCH_BOT_CAPABILITY",
            "HITCH_WORKER_TOKEN",
            "HITCH_BOARD_TOKEN",
            "HITCH_TOOL_BROKER_",
        ]
        .iter()
        .any(|name| key.starts_with(name))
    });
}

pub fn strip_orchestration_args(args: &mut Vec<String>) {
    let mut kept: Vec<String> = Vec::new();
    let mut iter = std::mem::take(args).into_iter().peekable();
    while let Some(arg) = iter.next() {
        let lower = arg.to_ascii_lowercase().replace('_', "-");
        if matches!(lower.as_str(), "tool-proxy" | "worker-mcp" | "board-mcp") {
            if kept.last().is_some_and(|s| {
                let binary = s.rsplit(['/', '\\']).next().unwrap();
                binary.eq_ignore_ascii_case("hitchd") || binary.eq_ignore_ascii_case("hitchd.exe")
            }) {
                kept.pop();
            }
            while iter.peek().is_some_and(|s| {
                matches!(
                    s.split('=').next(),
                    Some(
                        "--url"
                            | "--token-env"
                            | "--parent-thread"
                            | "--visible-nodes"
                            | "--bot-id"
                            | "--project-id"
                            | "--depth"
                            | "--home"
                            | "--token"
                    )
                )
            }) {
                if !iter.next().unwrap().contains('=') {
                    iter.next_if(|s| !s.starts_with('-'));
                }
            }
        }
        if [
            "coordinator-bridge.ts",
            "hitchd-agent-tools.ts",
            "tool-proxy",
            "hitch-tool-broker-",
            "worker-mcp",
            "board-mcp",
            "hitch-orchestrator",
        ]
        .iter()
        .any(|marker| lower.contains(marker))
        {
            if kept.last().is_some_and(|s: &String| {
                matches!(
                    s.as_str(),
                    "--extension"
                        | "-e"
                        | "--mcp"
                        | "--mcp-config"
                        | "--mcp-server"
                        | "-c"
                        | "--config"
                        | "--mcp-servers"
                        | "--token-env"
                )
            }) {
                kept.pop();
            }
            if lower.starts_with("--")
                && !lower.contains('=')
                && iter.peek().is_some_and(|s| !s.starts_with('-'))
            {
                iter.next();
            }
        } else {
            kept.push(arg)
        }
    }
    *args = kept;
}

pub(crate) fn bounded(
    value: &str,
    limit: usize,
    redactor: &SecretRedactor,
    truncated: &mut bool,
) -> String {
    let mut clean = redactor.redact_str(value);
    if clean.len() > limit {
        let mut end = limit;
        while !clean.is_char_boundary(end) {
            end -= 1;
        }
        clean.truncate(end);
        *truncated = true;
    }
    clean
}

pub fn sanitize_task_report(
    mut report: WorkerTaskReport,
    redactor: &SecretRedactor,
) -> WorkerTaskReport {
    let truncated = &mut report.truncated;
    report.summary = bounded(&report.summary, 8192, redactor, truncated);
    for value in [
        report.diff_stats.as_mut(),
        report.error_summary.as_mut(),
        report.pending_question.as_mut().map(|q| &mut q.prompt),
    ]
    .into_iter()
    .flatten()
    {
        *value = bounded(value, 4096, redactor, truncated);
    }
    let mut seen = HashSet::new();
    report.changed_files = report
        .changed_files
        .into_iter()
        .map(|p| bounded(&p, 4096, redactor, truncated))
        .filter(|p| seen.insert(p.clone()))
        .take(129)
        .collect();
    if report.changed_files.len() > 128 {
        report.changed_files.truncate(128);
        report.truncated = true;
    }
    report
}

#[test]
fn tool_broker_child_has_no_credentials_or_launch_arguments() {
    let mut env = BTreeMap::from([
        ("hitch_TOOL_BROKER_TOKEN".into(), "secret".into()),
        ("HITCH_TOOL_BROKER_URL".into(), "url".into()),
        ("PATH".into(), "keep".into()),
    ]);
    strip_orchestration_env(&mut env);
    assert_eq!(env, BTreeMap::from([("PATH".into(), "keep".into())]));
    let mut args = [
        "--extension",
        "hitchd-guard.ts",
        "-e",
        "/ext/Hitchd-Agent-Tools.ts",
        "--mcp-config",
        r#"{"args":["tool-proxy"]}"#,
        "--mcp-server",
        "hitchd",
        "tool-proxy",
        "--url",
        "http://127.0.0.1:1234",
        "--token-env",
        "HITCH_TOOL_BROKER_TOKEN",
        "--keep",
    ]
    .map(String::from)
    .to_vec();
    strip_orchestration_args(&mut args);
    assert_eq!(args, ["--extension", "hitchd-guard.ts", "--keep"]);
}

#[test]
fn child_drops_both_bridges_and_scoped_arguments() {
    let mut args = [
        "--mcp-server",
        "hitchd",
        "worker-mcp",
        "--parent-thread",
        "parent",
        "--depth=0",
        "--visible-nodes",
        "private",
        "--mcp",
        "board-mcp",
        "--bot-id",
        "owner",
        "--home",
        "private",
        "--keep",
    ]
    .map(String::from)
    .to_vec();
    strip_orchestration_args(&mut args);
    assert_eq!(args, ["--keep"]);
}

/// A review seat never gets event payloads, previous findings or command output.
pub fn ticket_contract(
    t: &hitchd_protocol::TicketRecord,
    redactor: &SecretRedactor,
) -> serde_json::Value {
    let mut receipt = t.latest_verify_receipt.clone();
    if let Some(r) = &mut receipt {
        r.stderr_tail = None;
    }
    let mut contract = redactor.redact_json(&serde_json::json!({
        "ticket_id":t.ticket_id,"host_node_id":t.host_node_id,"revision":t.revision,"status":t.status,
        "title":t.title,"acceptance_md":t.acceptance_md,"description_md":t.description_md,
        "latest_artifact_id":t.latest_artifact_id,"worktree_ref":t.worktree_ref,
        "latest_verify_receipt":receipt,"rework_count":t.rework_count,"block_kind":t.block_kind
    }));
    // Reserve space for role and tool instructions. Keep the tree and verdict ahead of commands.
    const LIMIT: usize = 7800;
    if contract.to_string().len() > LIMIT {
        contract["truncated"] = true.into();
        if let Some(commands) = contract.pointer_mut("/latest_verify_receipt/commands_run") {
            *commands = serde_json::json!([]);
        }
    }
    for key in [
        "description_md",
        "worktree_ref",
        "latest_artifact_id",
        "title",
        "acceptance_md",
        "latest_verify_receipt",
    ] {
        let size = contract.to_string().len();
        if size <= LIMIT {
            break;
        }
        contract[key] = if let Some(text) = contract[key].as_str() {
            let limit = text.len().saturating_sub(size - LIMIT);
            bounded(text, limit, redactor, &mut false).into()
        } else {
            serde_json::Value::Null
        };
    }
    contract
}
