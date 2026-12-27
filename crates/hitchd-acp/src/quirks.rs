//! Adapter-specific launch, permission and stop-reason rules for stdio ACP.
use crate::endpoint::{
    AcpError, AcpPermissionOption, AcpPermissionResolution, AcpSessionConfig, AcpStopReason,
};
use crate::process_cage::ManagedCommandSpec;
use crate::registry::ActiveSessionLease;
use hitchd_protocol::{AdapterKind, PermissionMode};
use regex::Regex;
use serde_json::{Value, json};
use std::path::{Component, Path};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct AdapterQuirkHandler {
    pub(crate) config: AcpSessionConfig,
}

pub(crate) fn npx_in(hydrated_path: &str) -> which::Result<std::path::PathBuf> {
    // CreateProcess does not search PATHEXT for npm's .cmd shim.
    #[cfg(windows)]
    let candidates = ["npx.cmd", "npx"];
    #[cfg(not(windows))]
    let candidates = ["npx"];
    crate::env_path::resolve_executable(&candidates, hydrated_path)
        .ok_or(which::Error::CannotFindBinaryPath)
}

impl AdapterQuirkHandler {
    pub fn new(config: AcpSessionConfig) -> Self {
        Self { config }
    }

    pub fn build_command_for_test(
        &self,
        lease: &ActiveSessionLease,
    ) -> Result<ManagedCommandSpec, AcpError> {
        self.command(lease)
    }

    pub(crate) fn command(
        &self,
        lease: &ActiveSessionLease,
    ) -> Result<ManagedCommandSpec, AcpError> {
        let slot = &lease.slot.config;
        let hydrated = crate::env_path::hydrated_path();
        let path_env = crate::env_path::effective_path(&hydrated, &slot.extra_env);
        let binary = slot.binary_path.as_deref().filter(|s| !s.trim().is_empty());
        let mut spec = match (&slot.adapter, binary) {
            (AdapterKind::BuiltinPi | AdapterKind::SystemPi, _) => {
                return Err(AcpError::Protocol("Pi requires RPC mode"));
            }
            (AdapterKind::Antigravity, Some(path)) => {
                let resolved = crate::env_path::resolve_executable(&[path], path_env)
                    .unwrap_or_else(|| std::path::PathBuf::from(path));
                ManagedCommandSpec::new(resolved).arg("acp")
            }
            (AdapterKind::Antigravity, None) => {
                let resolved =
                    crate::env_path::resolve_executable(&["agy", "antigravity"], path_env)
                        .unwrap_or_else(|| std::path::PathBuf::from("agy"));
                ManagedCommandSpec::new(resolved).arg("acp")
            }
            (_, Some(path)) => {
                let resolved = crate::env_path::resolve_executable(&[path], path_env)
                    .unwrap_or_else(|| std::path::PathBuf::from(path));
                ManagedCommandSpec::new(resolved)
            }
            (AdapterKind::CustomAcp { .. }, None) => {
                return Err(AcpError::Protocol("missing custom ACP binary"));
            }
            (adapter, None) => {
                let (bridge_bin, package) = if *adapter == AdapterKind::Codex {
                    ("codex-acp", "@agentclientprotocol/codex-acp")
                } else {
                    ("claude-agent-acp", "@agentclientprotocol/claude-agent-acp")
                };
                if let Some(resolved_bridge) =
                    crate::env_path::resolve_executable(&[bridge_bin], path_env)
                {
                    ManagedCommandSpec::new(resolved_bridge)
                } else {
                    let launcher = npx_in(path_env).map_err(|_| {
                        AcpError::Protocol("install Node.js with npx for the ACP bridge")
                    })?;
                    ManagedCommandSpec::new(launcher).args(["-y", package])
                }
            }
        };
        spec = spec.env("PATH", path_env);
        for (key, value) in &slot.extra_env {
            if !crate::env_path::is_path_env_key(key) {
                spec = spec.env(key, value);
            }
        }
        Ok(spec
            .args(&slot.args)
            .args(&self.config.extra_args)
            .cwd(&self.config.workspace_root)
            .os_sandbox(self.config.os_sandbox.clone()))
    }

    pub fn client_capabilities(&self) -> Value {
        if self.config.permission_mode == PermissionMode::ReadOnly {
            // The agent reads through its own tools. This host exposes no filesystem RPCs.
            json!({"fs":{"writeTextFile": false}, "terminal": false})
        } else {
            json!({})
        }
    }

    /// Trusted Antigravity Ask and Auto share only the in-tree, one-shot file grant.
    pub(crate) fn automatic_decision(
        &self,
        tool: &Value,
        options: &[AcpPermissionOption],
    ) -> Option<AcpPermissionResolution> {
        let kind = tool["kind"].as_str().unwrap_or_default();
        if self.config.permission_mode == PermissionMode::ReadOnly {
            return (!matches!(kind, "read" | "search") || file_targets(tool).is_none()).then_some(
                AcpPermissionResolution::RejectOnce {
                    reason: Some("read-only session".into()),
                },
            );
        }
        if self.config.adapter == AdapterKind::Antigravity
            && matches!(
                self.config.permission_mode,
                PermissionMode::Auto | PermissionMode::Ask
            )
            && self.config.is_trusted_worktree
            && matches!(kind, "read" | "edit")
            && options.iter().any(|o| o.kind == "allow_once")
            && file_targets(tool)
                .is_some_and(|targets| in_workspace(&targets, &self.config.workspace_root))
        {
            return Some(AcpPermissionResolution::AllowOnce);
        }
        None
    }

    pub fn permission_outcome(
        decision: &AcpPermissionResolution,
        options: &[AcpPermissionOption],
    ) -> Result<Value, AcpError> {
        use AcpPermissionResolution::*;
        let expected_kind = match decision {
            AllowOnce => "allow_once",
            AllowAlways => "allow_always",
            // ACP v1 returns the offered optionId only. A reason is local to the client.
            RejectOnce { .. } => "reject_once",
            CancelTurn => return Ok(json!({"outcome":{"outcome":"cancelled"}})),
        };
        let option = options
            .iter()
            .find(|o| o.kind == expected_kind)
            .ok_or_else(|| AcpError::MissingPermissionOption {
                expected_kind,
                available_kinds: options.iter().map(|o| o.kind.clone()).collect(),
            })?;
        Ok(json!({"outcome":{"outcome":"selected","optionId":option.option_id}}))
    }

    pub fn stop_reason(&self, reason: &str, tool_call_count: usize, text: &str) -> AcpStopReason {
        match reason {
            "end_turn"
                if self.config.adapter == AdapterKind::Antigravity
                    && tool_call_count == 0
                    && is_quota_error(text) =>
            {
                AcpStopReason::QuotaExhausted {
                    reset_at_ms: reset_at(text, SystemTime::now()),
                    reason: text.to_owned(),
                }
            }
            "end_turn" => AcpStopReason::EndTurn,
            "cancelled" => AcpStopReason::Cancelled,
            "max_tokens" => AcpStopReason::MaxTokens,
            _ => AcpStopReason::Error {
                message: reason.to_owned(),
            },
        }
    }
}

// Only recognize file tool schemas. A command with an in-tree cwd still needs approval.
fn file_targets(tool: &Value) -> Option<Vec<&str>> {
    let mut targets = Vec::new();
    if !tool["rawInput"].is_null() {
        for (key, value) in tool["rawInput"].as_object()? {
            match key.as_str() {
                "path" | "file_path" | "filePath" | "TargetFile" | "AbsolutePath" => {
                    targets.push(value.as_str()?);
                }
                "offset" | "limit" if value.is_u64() => {}
                "query" | "pattern" if tool["kind"] == "search" && value.is_string() => {}
                "content" | "old_string" | "new_string" | "oldText" | "newText" | "CodeContent"
                    if tool["kind"] == "edit" && value.is_string() => {}
                "replace_all" if tool["kind"] == "edit" && value.is_boolean() => {}
                _ => return None,
            }
        }
    }
    if let Some(locations) = tool.get("locations") {
        for location in locations.as_array()? {
            targets.push(location["path"].as_str()?);
        }
    }
    if let Some(content) = tool.get("content") {
        for item in content.as_array()? {
            if item["type"] == "diff" {
                targets.push(item["path"].as_str()?);
            }
        }
    }
    Some(targets)
}

fn in_workspace(targets: &[&str], workspace: &Path) -> bool {
    let Ok(root) = workspace.canonicalize() else {
        return false;
    };
    !targets.is_empty()
        && targets.iter().all(|path| {
            if path.is_empty()
                || Path::new(path)
                    .components()
                    .any(|c| c == Component::ParentDir)
            {
                return false;
            }
            let target = workspace.join(path);
            if !target.starts_with(workspace) && !target.starts_with(&root) {
                return false;
            }
            // A new file may be absent. Never treat a dangling symlink as a new file.
            match target.symlink_metadata() {
                Ok(_) => target
                    .canonicalize()
                    .is_ok_and(|p| p != root && p.starts_with(&root)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => target
                    .parent()
                    .is_some_and(|dir| dir.canonicalize().is_ok_and(|p| p.starts_with(&root))),
                Err(_) => false,
            }
        })
}

static QUOTA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^\s*(?:(?:api )?error[: ]+)?(?:",
        r"quota (?:exceeded|exhausted)|(?:rate[- ]|usage )limit (?:exceeded|reached)|",
        r"(?:you(?:'ve| have) )?exhausted your capacity|",
        r"(?:please )?try again in \d+\s*(?:hours?|minutes?|seconds?|[hms])\b|",
        r"配额已用尽|请求过于频繁|已触发限流)(?:$|[.,:!。！：，\n]| for | on | in )|",
        r"^\s*(?:(?:(?:api )?error[: ]+)?(?:http )?429[: ]+too many requests|",
        r"(?:api )?error[: ]+(?:http )?429)",
        r"(?:[.!,:\s]+(?:please )?(?:(?:retry|try again)(?: (?:later|now)\b| (?:after|in) \d|[.!]?\s*$)|",
        r"retry-after:\s*\d|(?:rate limit|quota) (?:exceeded|exhausted|reached)\b|",
        r"resets? (?:in|at) \d)[^\n]*)?[.!]?\s*$"
    ))
    .unwrap()
});

static EXPLANATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)\b(?:how\s+to|implement\w*|examples?|means?|guides?|documentation|tutorials?|",
        r"explained|explanation|sample code|what is|why|Q&A)\b|[?？]|~~~|\x60{3}|",
        r"如何|教程|示例|解释|文档|表示|意味着"
    ))
    .unwrap()
});

pub(crate) fn quota_stop(
    message: &str,
    reset: Option<i64>,
    explicit: bool,
) -> Option<AcpStopReason> {
    (explicit || reset.is_some() || is_quota_error(message)).then(|| {
        AcpStopReason::QuotaExhausted {
            reset_at_ms: reset.or_else(|| reset_at(message, SystemTime::now())),
            reason: message.to_owned(),
        }
    })
}

fn is_quota_error(text: &str) -> bool {
    static DOC_FOOTER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\s+see (?:the )?documentation(?: for (?:more )?details)?",
            r"[.:]?(?:\s+https?://\S+)?\s*$"
        ))
        .unwrap()
    });
    let message = DOC_FOOTER.replace(text, "");
    QUOTA.is_match(&message) && !EXPLANATION.is_match(&message)
}

fn reset_at(text: &str, now: SystemTime) -> Option<i64> {
    static ABSOLUTE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\b(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z)\b|",
            r"resets?(?:[ _]at)?(?:_ms)?[ :=]+(\d{10}|\d{13})\b"
        ))
        .unwrap()
    });
    static RELATIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:try again in|retry (?:in|after)|resets? in)\s+",
            r"((?:\d+\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)\b"
        ))
        .unwrap()
    });
    let reset = if let Some(captures) = ABSOLUTE.captures(text) {
        if let Some(epoch) = captures.get(2) {
            let value: i64 = epoch.as_str().parse().ok()?;
            return Some(if epoch.len() == 10 {
                value * 1000
            } else {
                value
            });
        }
        humantime::parse_rfc3339_weak(&captures[1]).ok()?
    } else {
        let duration = RELATIVE.captures(text)?[1].to_ascii_lowercase();
        now.checked_add(humantime::parse_duration(&duration).ok()?)?
    };
    reset
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_requires_exact_kind_except_explicit_cancel() {
        use AcpPermissionResolution::*;
        let options: Vec<AcpPermissionOption> = serde_json::from_value(json!([
            {"kind":"reject_always","optionId":"deny"},
            {"kind":"allow_always","optionId":"accept"}
        ]))
        .unwrap();
        let reject = RejectOnce { reason: None };
        let outcome = AdapterQuirkHandler::permission_outcome;
        for (decision, expected) in [(&reject, "reject_once"), (&AllowOnce, "allow_once")] {
            assert!(matches!(outcome(decision, &options),
                Err(AcpError::MissingPermissionOption { expected_kind, available_kinds })
                if expected_kind == expected && available_kinds == ["reject_always", "allow_always"]));
        }
        assert_eq!(
            outcome(&AllowAlways, &options).unwrap(),
            json!({"outcome":{"outcome":"selected","optionId":"accept"}})
        );
        let once = [AcpPermissionOption {
            kind: "allow_once".into(),
            option_id: "once".into(),
            name: String::new(),
        }];
        assert!(matches!(
            outcome(&AllowAlways, &once),
            Err(AcpError::MissingPermissionOption {
                expected_kind: "allow_always",
                ..
            })
        ));
        assert!(matches!(
            outcome(&reject, &once),
            Err(AcpError::MissingPermissionOption {
                expected_kind: "reject_once",
                ..
            })
        ));
        let cancelled = json!({"outcome":{"outcome":"cancelled"}});
        assert_eq!(outcome(&CancelTurn, &options).unwrap(), cancelled);
    }

    fn antigravity() -> AdapterQuirkHandler {
        AdapterQuirkHandler::new(AcpSessionConfig {
            adapter: AdapterKind::Antigravity,
            workspace_root: ".".into(),
            permission_mode: PermissionMode::Ask,
            is_trusted_worktree: true,
            model: None,
            effort: None,
            extra_args: vec![],
            os_sandbox: crate::process_cage::OsSandboxPolicy::Disabled,
            mcp_servers: vec![],
        })
    }

    #[test]
    fn retry_instructions_retain_reset_time_with_documentation_footer() {
        let quirks = antigravity();
        for text in [
            "HTTP 429 Too Many Requests. Please retry after 30 seconds.",
            "HTTP 429 Too Many Requests. Please retry after 30 seconds. See documentation for details.",
            "HTTP 429 Too Many Requests. Try again in 30s.\nSee documentation: https://example.org/limits",
        ] {
            assert!(
                matches!(
                    quirks.stop_reason("end_turn", 0, text),
                    AcpStopReason::QuotaExhausted {
                        reset_at_ms: Some(_),
                        ..
                    }
                ),
                "{text}"
            );
            assert_eq!(reset_at(text, UNIX_EPOCH), Some(30_000));
        }
    }

    #[test]
    fn quota_requires_a_service_error_not_an_explanation() {
        let quirks = antigravity();
        for text in [
            "HTTP 429",
            "HTTP 429 Too Many Requests: how to implement backoff",
            "HTTP 429 Too Many Requests: Retry-After header syntax",
            "HTTP 429 Too Many Requests: a history of this status code",
            "Error 429 means the server is busy.",
            "Error 429: example response",
            "Quota exceeded. See this guide to handling errors.",
            "Rate limit exceeded: documentation and code examples",
            "HTTP 429 Too Many Requests\n```js\nretry()\n```",
            "请求过于频繁。如何实现重试？",
            "HTTP 429 Too Many Requests means a client sent too many requests.",
            "HTTP 429 表示请求过多。下面介绍如何处理限流。",
            "Rate limit tutorial: handle error 429 and quota exceeded responses.",
        ] {
            assert_eq!(
                quirks.stop_reason("end_turn", 0, text),
                AcpStopReason::EndTurn,
                "{text}"
            );
        }
        for text in [
            "Quota exceeded. Try again in 2 minutes.",
            "Rate limit exceeded",
            "HTTP 429 Too Many Requests: quota exceeded. See documentation for details.",
            "HTTP 429 Too Many Requests: rate limit exceeded.",
            "Error 429: retry later",
            "HTTP 429 Too Many Requests",
            "HTTP 429 Too Many Requests. Please retry after 30 seconds.",
            "API error: HTTP 429: retry later",
            "You have exhausted your capacity for this model.",
            "Please try again in 30 seconds.",
            "配额已用尽。",
        ] {
            assert!(
                matches!(
                    quirks.stop_reason("end_turn", 0, text),
                    AcpStopReason::QuotaExhausted { .. }
                ),
                "{text}"
            );
        }
    }

    #[test]
    fn reset_hints_are_in_milliseconds() {
        assert_eq!(reset_at("try again in 1h 5m", UNIX_EPOCH), Some(3_900_000));
        assert_eq!(
            reset_at("resets at 2030-01-01T00:00:00Z", UNIX_EPOCH),
            Some(1_893_456_000_000)
        );
        assert_eq!(
            reset_at("reset_at_ms: 1893456000123", UNIX_EPOCH),
            Some(1_893_456_000_123)
        );
        assert_eq!(reset_at("429", UNIX_EPOCH), None);
    }
}
