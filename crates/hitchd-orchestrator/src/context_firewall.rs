use hitchd_protocol::WorkerTaskReport;
use hitchd_storage::SecretRedactor;
use std::collections::{BTreeMap, HashSet};

pub fn strip_orchestration_env(env: &mut BTreeMap<String, String>) {
    env.retain(|key, _| {
        let key = key.to_ascii_uppercase();
        !["HITCH_WORKER_MCP", "HITCH_BOARD_MCP", "HITCH_ORCHESTRATOR"]
            .iter()
            .any(|name| key.starts_with(name))
    });
}

pub fn strip_orchestration_args(args: &mut Vec<String>) {
    let mut kept = Vec::new();
    let mut iter = std::mem::take(args).into_iter().peekable();
    while let Some(arg) = iter.next() {
        let lower = arg.to_ascii_lowercase().replace('_', "-");
        if [
            "coordinator-bridge.ts",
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
