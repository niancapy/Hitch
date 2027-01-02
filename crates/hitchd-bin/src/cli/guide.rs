use super::*;

pub const GLOBALS: &str = "--home <dir> --listen <addr> --json --full --timeout <duration|ms>";

// The parser and the two discovery commands share this list.
pub const COMMANDS: &[(&str, &str, &str)] = &[
    (
        "ticket list",
        "[--group <id>] [--project <id>] [--status <status>] [--assignee <id>] [--limit <n>] [--offset <n>] [--host <node-id>]",
        "--status open",
    ),
    (
        "ticket show",
        "<id> [--watch] [--after-host-seq <n>] [--host <node-id>]",
        "T --full",
    ),
    (
        "ticket create",
        "--title <text> [--kind <kind>] [--project <id>] [--group <id>] [--parent <ticket>] [--delivery-mode <mode>] [--description <text>|--file <path|->] [--acceptance <text>] [--mount <id>] [--priority <p0|p1|p2|p3>] [--deps <csv|->] [--allowed-paths <csv|->] [--verify-commands <json-array>] [--require-heterogeneous-review <bool>] [--max-total-subtickets <n>] [--host <node-id>] [--request-id <uuid>]",
        "--title Test --file -",
    ),
    (
        "ticket update",
        "<id> [--title <text>] [--description <text>|--file <path|->] [--acceptance <text>] [--mount <id>] [--priority <p0|p1|p2|p3>] [--deps <csv|->] [--allowed-paths <csv|->] [--verify-commands <json-array>] [--require-heterogeneous-review <bool>] [--max-total-subtickets <n>] [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --title Fix --expected-revision 1",
    ),
    (
        "ticket assign",
        "<id> --assignee <id> [--assignee-kind <human|bot>] [--assignee-node <node>] [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --assignee local --expected-revision 1",
    ),
    (
        "ticket claim",
        "<id> [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --expected-revision 1",
    ),
    (
        "ticket start",
        "<id> [--linked-parent-thread-id <id>] [--linked-orch-task-id <id>] [--linked-run-id <id>] [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --expected-revision 1",
    ),
    (
        "ticket comment",
        "<id> (<body>|--file <path|->) [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --file - --expected-revision 1",
    ),
    (
        "ticket block",
        "<id> (<reason>|--file <path|->) [--decision-gate] [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --decision-gate \"Approve release?\" --expected-revision 1",
    ),
    (
        "ticket submit",
        "<id> --reviewer <id> [--reviewer-kind <human|bot>] [--reviewer-node <node>] [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --reviewer NODE --expected-revision 1",
    ),
    (
        "ticket review",
        "<id> --verdict <approved|rejected> [<findings>|--file <path|->] [--p0-count <n>] [--p1-count <n>] [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --verdict rejected --file - --expected-revision 1",
    ),
    (
        "ticket transfer",
        "<id> --assignee <id> [--assignee-kind <human|bot>] [--assignee-node <node>] [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --assignee NODE --expected-revision 1",
    ),
    (
        "ticket close",
        "<id> [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --expected-revision 1",
    ),
    (
        "ticket reopen",
        "<id> [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --expected-revision 1",
    ),
    (
        "ticket cancel",
        "<id> [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T --expected-revision 1",
    ),
    (
        "ticket hold",
        "<id> <on|off> [--host <node-id>] --expected-revision <n> [--request-id <uuid>]",
        "T on --expected-revision 1",
    ),
    (
        "ticket watch",
        "[<id>] [--after-host-seq <n>] [--watch] [--host <node-id>]",
        "T --after-host-seq 0",
    ),
    ("room goal show", "<room>", "Team"),
    (
        "room goal set",
        "<room> --expected-revision <n> [--request-id <uuid>] (<text>|--file <path|->)",
        "Team --expected-revision 0 --file -",
    ),
    (
        "room goal clear",
        "<room> --expected-revision <n> [--request-id <uuid>]",
        "Team --expected-revision 1",
    ),
    ("room task list", "<room>", "Team"),
    (
        "room task add",
        "<room> --title <text> [--description <text>|--file <path|->] [--deps <csv>] [--linked-task-id <id>] [--linked-run-id <id>] [--expected-revision <n>] [--request-id <uuid>]",
        "Team --title Test",
    ),
    (
        "room task assign",
        "<room> <task> <bot-id> --expected-revision <n> [--request-id <uuid>]",
        "Team T B --expected-revision 1",
    ),
    (
        "room task update",
        "<room> <task> --expected-revision <n> [--title <text>] [--description <text>|--file <path|->] [--deps <csv|->] [--linked-task-id <id>] [--linked-run-id <id>] [--request-id <uuid>]",
        "Team T --title Test --expected-revision 1",
    ),
    (
        "room task cancel",
        "<room> <task> --expected-revision <n> [--request-id <uuid>]",
        "Team T --expected-revision 1",
    ),
    ("bot routine list", "<bot>", "@scout"),
    ("bot routine show", "<bot> <routine>", "@scout R"),
    (
        "bot routine create",
        "<bot> --name <name> --kind at|every|cron --expr <value> [--timezone <UTC|±HH:MM>] [--missed-policy skip|coalesce_latest] [--enabled true|false] [--request-id <uuid>] (<prompt>|--file <path|->)",
        "@scout --name Check --kind every --expr 3600 --file -",
    ),
    (
        "bot routine update",
        "<bot> <routine> [--name <name>] [--kind at|every|cron] [--expr <value>] [--timezone <UTC|±HH:MM>] [--missed-policy skip|coalesce_latest] [--enabled true|false] [--expected-revision <n>] [--request-id <uuid>] [<prompt>|--file <path|->]",
        "@scout R --expr 1800",
    ),
    (
        "bot routine pause",
        "<bot> <routine> [--expected-revision <n>] [--request-id <uuid>]",
        "@scout R",
    ),
    (
        "bot routine resume",
        "<bot> <routine> [--expected-revision <n>] [--request-id <uuid>]",
        "@scout R",
    ),
    (
        "bot routine run",
        "<bot> <routine> [--expected-revision <n>] [--request-id <uuid>]",
        "@scout R",
    ),
    (
        "bot routine delete",
        "<bot> <routine> [--expected-revision <n>] [--request-id <uuid>]",
        "@scout R",
    ),
    ("room list", "", ""),
    ("room show", "<room>", "Team"),
    (
        "room create",
        "--name <name> [--description <desc>] [--members <csv>] [--reply-mode mentions|all|bot] [--default-bot <bot>] [--max-turns <n>]",
        "--name Team --members scout",
    ),
    (
        "room update",
        "<room> [--name <name>] [--description <desc>] [--reply-mode mentions|all|bot] [--default-bot <bot>] [--max-turns <n>]",
        "Team --max-turns 6",
    ),
    ("room pause", "<room>", "Team"),
    ("room resume", "<room>", "Team"),
    ("room delete", "<room>", "Team"),
    ("room member add", "<room> <bot>", "Team scout"),
    ("room member remove", "<room> <bot>", "Team scout"),
    ("room member mute", "<room> <bot>", "Team scout"),
    ("room member unmute", "<room> <bot>", "Team scout"),
    (
        "room post",
        "<room> [--mention <bot|all>...] [--reply-to <msg_id>] [--kind message|question|handoff|status] [--request-id <uuid>] (<text>|--file <path|->)",
        "Team --mention scout --file -",
    ),
    (
        "room messages",
        "<room> [--limit <n>] [--since <seq>] [--watch] [--timeout <dur>]",
        "Team --watch --timeout 30s",
    ),
    ("bot list", "[--node <node>]", "--node local"),
    ("bot show", "<bot>", "@scout"),
    (
        "bot create",
        "--name <name> [--slug <slug>] [--node <node>] [--description <desc>] [--adapter <slot>] [--model <m>] [--effort <e>] [--visible-nodes <csv>] [--soul <text>|--soul-file <path|->] [--offer]",
        "--name Scout --slug scout",
    ),
    (
        "bot update",
        "<bot> [--name <name>] [--description <desc>] [--adapter <slot>] [--model <m>] [--effort <e>] [--visible-nodes <csv>]",
        "@scout --description Reviewer",
    ),
    ("bot delete", "<bot>", "@scout"),
    ("bot wake", "<bot>", "@scout"),
    ("bot sleep", "<bot>", "@scout"),
    ("bot soul get", "<bot>", "@scout"),
    ("bot memory get", "<bot>", "@scout"),
    ("bot memory history", "<bot>", "@scout"),
    (
        "bot soul set",
        "<bot> (<text>|--file <path|->)",
        "@scout --file -",
    ),
    (
        "bot memory set",
        "<bot> (<text>|--file <path|->)",
        "@scout --file -",
    ),
    (
        "bot send",
        "<bot> [--wait] [--timeout <dur>] (<text>|--file <path|->) [--request-id <uuid>]",
        "@scout --file -",
    ),
    (
        "bot ask",
        "<bot> [--timeout <dur>] (<text>|--file <path|->) [--request-id <uuid>]",
        "@scout --file -",
    ),
    (
        "bot consult",
        "<bot> [--timeout <dur>] (<text>|--file <path|->) [--request-id <uuid>]",
        "@scout --file -",
    ),
    ("bot memory search", "<bot> <query>", "@scout Rust"),
    (
        "bot memory forget",
        "<bot> <fact_or_topic>",
        "@scout obsolete",
    ),
    ("status", "", ""),
    ("doctor", "", ""),
    ("hosts list", "[--online]", "--online"),
    ("hosts show", "<node>", "local"),
    ("hosts ping", "<node>", "local"),
    ("hosts pair", "[--request-id <uuid>]", ""),
    (
        "send",
        "--node <node> [--mount <id|label|path>] [--adapter <slot>] [--model <m>] [--effort <e>] [--wait] (<text>|--file <path|->) [--request-id <uuid>]",
        "--node local --wait 'Review changes'",
    ),
    ("thread list", "[--node <node>]", "--node local"),
    (
        "thread show",
        "<thread_id> [--limit <n>]",
        "THREAD --limit 10",
    ),
    (
        "thread create",
        "[--node <node>] [--mount <id|label|path>] [--adapter <slot>] [--model <m>] [--effort <e>] [--request-id <uuid>]",
        "--node local",
    ),
    (
        "thread send",
        "<thread_id> [--wait] (<text>|--file <path|->) [--request-id <uuid>]",
        "THREAD --wait --file -",
    ),
    ("thread watch", "<thread_id>", "THREAD"),
    (
        "thread steer",
        "<thread_id> (<text>|--file <path|->) [--request-id <uuid>]",
        "THREAD 'Focus on tests'",
    ),
    (
        "thread cancel",
        "<thread_id> [--turn <turn_id>] [--request-id <uuid>]",
        "THREAD",
    ),
    (
        "thread delete",
        "<thread_id> [--force] [--request-id <uuid>]",
        "THREAD",
    ),
    (
        "pty export-excerpt",
        "<pty_id> --node <node> [--max-chars <n>]",
        "PTY --node local",
    ),
    ("pty list", "[--node <node>]", "--node local"),
    (
        "pty spawn",
        "--node <node> [--mount <mount>] [--cwd <dir>] [--shell <program>|--adapter <slot>] [--model <m>] [--effort <e>] [--cols <n>] [--rows <n>] [--request-id <uuid>]",
        "--node local",
    ),
    (
        "pty kill",
        "<pty_id> --node <node> [--request-id <uuid>]",
        "PTY --node local",
    ),
    (
        "pty remove",
        "<pty_id> --node <node> [--force] [--request-id <uuid>]",
        "PTY --node local",
    ),
    (
        "handoff",
        "(--from-thread <id>|--from-pty <id> [--from-node <node>]) (--to-chat|--to-tui) --node <node> --adapter <slot> [--mount <mount>] [--model <m>] [--effort <e>] [<text>|--brief-file <path|->|--file <path|->] [--request-id <uuid>]",
        "--from-thread THREAD --to-chat --node local --adapter codex",
    ),
    (
        "worker show",
        "<task_id> --thread <id> [--dispatch <id>]",
        "TASK --thread THREAD",
    ),
    ("worker list", "--thread <id>", "--thread THREAD"),
    (
        "worker cancel",
        "<task_id> --thread <id> [--dispatch <id>] [--request-id <uuid>]",
        "TASK --thread THREAD",
    ),
    (
        "worker hold",
        "--thread <id> on|off [--request-id <uuid>]",
        "--thread THREAD on",
    ),
    (
        "worker gate-resolve",
        "--thread <id> --dispatch <id> --run <id> --gate <id> --content <id> --decision <allow_once|reject_once|reply> [<text>|--file <path|->] [--request-id <uuid>]",
        "--thread THREAD --dispatch DISPATCH --run RUN --gate GATE --content CONTENT --decision reject_once",
    ),
    ("project list", "", ""),
    ("project show", "<project_id>", "PROJECT"),
    (
        "project upsert",
        "(<json>|--file <path|->) [--request-id <uuid>]",
        r#"'{"project_id":"demo","name":"Demo"}'"#,
    ),
    (
        "project delete",
        "<project_id> [--request-id <uuid>]",
        "PROJECT",
    ),
    (
        "mount upsert",
        "(<json>|--file <path|->) [--request-id <uuid>]",
        r#"'{"mount_id":"src","project_id":"demo","node_id":"local","role":"primary-dev","local_path":"/repo","strategy_kind":"git_worktree"}'"#,
    ),
    ("mount delete", "<mount_id> [--request-id <uuid>]", "MOUNT"),
    (
        "mount lease",
        "<acquire|renew|verify|release> --mount <id> --run <id> [--node <node>] [--epoch <n>] [--ttl-ms <n>] [--request-id <uuid>]",
        "acquire --mount MOUNT --run RUN --ttl-ms 60000",
    ),
    (
        "workspace inspect",
        "<path> [--node <node>]",
        "/repo --node local",
    ),
    (
        "workspace sync",
        "--node <node> --source-mount <id> --target-mount <id> --epoch <n> [<hashes-json>|--file <path|->] [--request-id <uuid>]",
        "--node NODE --source-mount SRC --target-mount DST --epoch 1",
    ),
    ("mount list", "[--node <node>]", "--node local"),
    (
        "workspace diff",
        "--thread <id> [--turn <id>]",
        "--thread THREAD",
    ),
    ("skills get", "[topic]", "hitch-cli"),
    ("skills status", "[--node <node>]", "--node local"),
    (
        "skills install",
        "[--node <node>] [--target <csv>]",
        "--target shared",
    ),
    (
        "skills uninstall",
        "[--node <node>] [--target <csv>]",
        "--target shared",
    ),
    ("agent-context", "", "--json"),
];

pub fn options(spec: &str) -> impl Iterator<Item = &str> {
    spec.split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
        .filter_map(|s| s.strip_prefix("--"))
}

fn entry(bin: &str, path: &str, params: &str, example: &str) -> Value {
    json!({"path":path,"parameters":params,"options":options(params).collect::<Vec<_>>(),
      "example":format!("{bin} {path} {example}").trim_end()})
}

pub fn topic_help(bin: &str, topic: &str, json: bool) {
    let commands = COMMANDS.iter().filter(|(name, _, _)| {
        topic.is_empty()
            || *name == topic
            || name
                .split_once(' ')
                .is_some_and(|(prefix, _)| prefix == topic)
    });
    if json {
        let rows = commands
            .map(|(path, params, example)| entry(bin, path, params, example))
            .collect::<Vec<_>>();
        println!("{}", json!({"global_options":GLOBALS,"commands":rows}));
    } else {
        for (path, parameters, example) in commands {
            println!("Usage: {bin} {path} {parameters}\n    {bin} {path} {example}");
        }
        println!("Global options: {GLOBALS}");
    }
}

pub fn help(bin: &str) {
    println!("Usage: {bin} <command> [options]\nGlobal options: {GLOBALS}");
    for (path, params, _) in COMMANDS {
        println!("  {bin} {path} {params}");
    }
}

pub fn guide(bin: &str, topic: Option<&str>, bots: bool) -> Result<Value> {
    let topic = topic.map(|t| match t {
        "tickets" => "ticket",
        "bots" => "bot",
        "rooms" | "groups" | "group" => "room",
        _ => t,
    });
    let mut commands = Vec::new();
    for &(path, params, example) in COMMANDS {
        if (path.starts_with("bot ") || path.starts_with("room "))
            && (!bots || crate::restricted())
            && topic.is_none()
        {
            continue;
        }
        if topic.is_none_or(|t| t == path || path.starts_with(&format!("{t} "))) {
            commands.push(entry(bin, path, params, example));
        }
    }
    if bin == "hitchd" {
        for line in crate::USAGE
            .lines()
            .take_while(|l| !l.starts_with("Internal"))
        {
            let Some(line) = line.trim().strip_prefix("hitchd ") else {
                continue;
            };
            let (path, params) = line
                .split_once(" [")
                .map_or((line, ""), |(path, _)| (path, &line[path.len() + 1..]));
            if path != "status"
                && topic.is_none_or(|t| path == t || path.starts_with(&format!("{t} ")))
            {
                commands.push(entry(bin, path, params, ""));
            }
        }
    }
    if commands.is_empty() {
        return Err(usage("Unknown skills topic"));
    }
    Ok(
        json!({"schema_version":1,"timeout_units":"Bare numbers are seconds for send and thread send, milliseconds elsewhere. Explicit units such as 30s work everywhere.","executable":bin,"bots_enabled":bots,"global_options":GLOBALS,"global_flags":options(GLOBALS).collect::<Vec<_>>(),
        "skills":hitchd_acp::skills::SKILLS.iter().map(|s|s.name).collect::<Vec<_>>(),
        "agent_restricted":crate::restricted(),
        "commands":commands,"aliases":{"group":"room","bot routines":"bot routine"},"exit_codes":{"0":"success","1":"error","2":"usage","124":"timeout"},
        "error_codes":["USAGE","FORBIDDEN","UNAVAILABLE","CONFIG","DAEMON_OFFLINE","WRONG_SERVICE","AUTH_FAILED","NODE_OFFLINE","AMBIGUOUS","RPC_ERROR","CONNECTION_CLOSED","TURN_FAILED","TIMEOUT","INPUT"],
        "guide":format!("Use {bin} skills get hitch-cli offline. Restricted Agents can read guides only. Owners can manage external skills. Use {bin} skills get tickets for owner tickets. Human IDs are node IDs. Use ticket watch with a ticket ID or --host and resume with --after-host-seq. Use {bin} room or its alias {bin} group for rooms. Read the goal or task revision before editing. Use bot routine or bot routines with UTC milliseconds for at, seconds for every, or five cron fields. Use {bin} hosts list --online, then {bin} mount list --node NODE. Use send --wait for the final reply. Use --file - for stdin. Writes return request_id. Only retry when error.retryable is true, with the same ID and parameters. Lease renew, verify and release require --epoch. Interactive PTY attach/resize/detach are deferred. Bot subsystem {}.", if bots {"enabled"} else {"disabled"})}),
    )
}
