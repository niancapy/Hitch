//! Agent registry, ACP endpoints and managed process trees.

pub mod capability_cache;
pub mod config;
pub mod endpoint;
pub mod env_path;
pub mod model_catalog;
pub mod permission_broker;
mod pi_endpoint;
pub mod pi_rpc;
pub mod probe;
pub mod process_cage;
pub mod quirks;
pub mod registry;
pub mod scheduling;
pub mod skills;
pub mod stdio_acp;
mod system_pi;
pub mod tool_broker;

pub use capability_cache::{
    CapabilityCacheGuard, CapabilityProbeMergeResult, DEFAULT_CAPABILITY_TTL_MS, LaunchProbeInput,
    build_cached_capability, compute_env_fingerprint, degraded_catalog_reason,
};
pub use endpoint::{AcpEndpoint, AcpError, AcpPermissionHandler, AcpSessionConfig};
pub use hitchd_protocol::AdapterKind;
pub use scheduling::{
    AcpCompactGuard, AcpReplayBudget, AcpTurnGuardState, COMPACT_AT_RATIO, CompactDecision,
    DEFAULT_CANCEL_GRACE_MS, DEFAULT_REPLY_END_GRACE_MS, MAX_COMPACT_WINDOW,
    MAX_SIDE_CHANNEL_RESULTS, MIN_COMPACT_WINDOW, NO_TOOL_RESULT_RECORDED,
    REPLAY_AGY_MIN_HISTORY_BYTES, REPLAY_AGY_PROMPT_BYTES, REPLAY_DEFAULT_WINDOW,
    REPLAY_PART_CHAR_CAP, REPLAY_WINDOW_SHARE, ReplayBudgetConfig, ReplayRole, ReplayTrimResult,
    ReplayTurnMessage, SettledToolCall, ToolResultRecord, ToolResultSideChannel,
    estimate_replay_tokens, evaluate_compact_guard, extract_usage_used_tokens,
    is_acp_progress_tick, is_no_output_sentinel, is_reply_usage_update,
    is_whole_no_output_sentinel, parse_compact_window, replay_budget_bytes_for_command,
    settle_dangling_tool_calls, strip_dup_suffix, trim_replay_history,
};
use registry::NodeAgentRegistry;
use std::sync::Arc;

pub async fn spawn_endpoint(
    registry: &NodeAgentRegistry,
    config: AcpSessionConfig,
    permission_handler: Arc<dyn AcpPermissionHandler>,
) -> Result<Box<dyn AcpEndpoint>, AcpError> {
    spawn_endpoint_with_tools(registry, config, permission_handler, None).await
}

pub async fn spawn_endpoint_with_tools(
    registry: &NodeAgentRegistry,
    config: AcpSessionConfig,
    permission_handler: Arc<dyn AcpPermissionHandler>,
    tools: Option<&tool_broker::BotToolBroker>,
) -> Result<Box<dyn AcpEndpoint>, AcpError> {
    match config.adapter {
        AdapterKind::BuiltinPi | AdapterKind::SystemPi => Ok(Box::new(
            pi_endpoint::PiAcpEndpoint::spawn(registry, config, permission_handler, tools).await?,
        )),
        AdapterKind::Codex
        | AdapterKind::Antigravity
        | AdapterKind::Omp
        | AdapterKind::Claude
        | AdapterKind::CustomAcp { .. } => Ok(Box::new(
            stdio_acp::StdioAcpEndpoint::spawn(registry, config, permission_handler).await?,
        )),
    }
}

#[cfg(windows)]
pub const BACKGROUND_CREATION_FLAGS: u32 = windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

#[cfg(unix)]
pub const TERMINATION_SIGNALS: [nix::sys::signal::Signal; 2] =
    [nix::sys::signal::SIGTERM, nix::sys::signal::SIGKILL];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pi_slots_have_distinct_registry_keys() {
        let slots =
            std::collections::HashSet::from([AdapterKind::BuiltinPi, AdapterKind::SystemPi]);
        assert_eq!(slots.len(), 2);
        #[cfg(windows)]
        assert_eq!(BACKGROUND_CREATION_FLAGS, 0x0800_0000);
    }
}
