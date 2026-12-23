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

impl AdapterQuirkHandler {
    pub fn new(config: AcpSessionConfig) -> Self {
        Self { config }
    }

    pub(crate) fn command(
        &self,
        lease: &ActiveSessionLease,
    ) -> Result<ManagedCommandSpec, AcpError> {
        let slot = &lease.slot.config;
        let binary = slot.binary_path.as_deref().filter(|s| !s.trim().is_empty());
        let mut spec = match (&slot.adapter, binary) {
            (AdapterKind::BuiltinPi | AdapterKind::SystemPi, _) => {
                return Err(AcpError::Protocol("Pi requires RPC mode"));
            }
            (AdapterKind::Antigravity, path) => {
                ManagedCommandSpec::new(path.unwrap_or("agy")).arg("acp")
            }
            (_, Some(path)) => ManagedCommandSpec::new(path),
            (AdapterKind::CustomAcp { .. }, None) => {
                return Err(AcpError::Protocol("missing custom ACP binary"));
            }
            (adapter, None) => {
                let package = if *adapter == AdapterKind::Codex {
                    "@agentclientprotocol/codex-acp"
                } else {
                    "@agentclientprotocol/claude-agent-acp"
                };
                // Windows CreateProcess does not search PATHEXT for npm's .cmd shim.
                let npx = if cfg!(windows) { "npx.cmd" } else { "npx" };
                ManagedCommandSpec::new(npx).args(["-y", package])
            }
        };
        for (key, value) in &slot.extra_env {
            spec = spec.env(key, value);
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
            && self.config.permission_mode == PermissionMode::Auto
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
    ) -> Value {
        use AcpPermissionResolution::*;
        let preferred: &[&str] = match decision {
            AllowOnce => &["allow_once", "allow_always", "reject_once", "reject_always"],
            AllowAlways => &["allow_always", "allow_once", "reject_once", "reject_always"],
            RejectOnce { .. } => &["reject_once", "reject_always"],
            CancelTurn => &[],
        };
        match preferred
            .iter()
            .find_map(|kind| options.iter().find(|o| o.kind == *kind))
        {
            Some(option) => json!({"outcome":{"outcome":"selected","optionId":option.option_id}}),
            None => json!({"outcome":{"outcome":"cancelled"}}),
        }
    }

    pub fn stop_reason(&self, reason: &str, tool_call_count: usize, text: &str) -> AcpStopReason {
        match reason {
            "end_turn"
                if self.config.adapter == AdapterKind::Antigravity
                    && tool_call_count == 0
                    && QUOTA.is_match(text) =>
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

fn in_workspace(targets: &[&str], root: &Path) -> bool {
    let Ok(root) = root.canonicalize() else {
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
            let target = root.join(path);
            // A new file may be absent. Never treat a dangling symlink as a new file.
            match target.symlink_metadata() {
                Ok(_) => target.canonicalize().is_ok_and(|p| p.starts_with(&root)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => target
                    .parent()
                    .is_some_and(|dir| dir.canonicalize().is_ok_and(|p| p.starts_with(&root))),
                Err(_) => false,
            }
        })
}

static QUOTA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)quota (?:exceeded|exhausted)|rate[- ]limit|\b429\b|usage limit|",
        r"try again in|exhausted your capacity|限流|配额已用尽"
    ))
    .unwrap()
});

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
    fn permission_fallback_uses_the_advertised_id() {
        use AcpPermissionResolution::*;
        let options: Vec<AcpPermissionOption> = serde_json::from_value(json!([
            {"kind":"reject_always","optionId":"deny"},
            {"kind":"allow_always","optionId":"accept"}
        ]))
        .unwrap();
        let reject = RejectOnce { reason: None };
        let outcome = AdapterQuirkHandler::permission_outcome;
        assert_eq!(
            outcome(&reject, &options),
            json!({"outcome":{"outcome":"selected","optionId":"deny"}})
        );
        assert_eq!(
            outcome(&AllowOnce, &options),
            json!({"outcome":{"outcome":"selected","optionId":"accept"}})
        );
        let cancelled = json!({"outcome":{"outcome":"cancelled"}});
        assert_eq!(outcome(&CancelTurn, &options), cancelled);
        assert_eq!(outcome(&reject, &options[1..]), cancelled);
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
