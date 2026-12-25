//! Agent registry, ACP endpoints and managed process trees.

pub mod capability_cache;
pub mod config;
pub mod endpoint;
pub mod permission_broker;
mod pi_endpoint;
pub mod pi_rpc;
pub mod probe;
pub mod process_cage;
pub mod quirks;
pub mod registry;
pub mod stdio_acp;
mod system_pi;

pub use capability_cache::{
    CapabilityCacheGuard, CapabilityProbeMergeResult, DEFAULT_CAPABILITY_TTL_MS, LaunchProbeInput,
    build_cached_capability, compute_env_fingerprint, degraded_catalog_reason,
};
pub use endpoint::{AcpEndpoint, AcpError, AcpPermissionHandler, AcpSessionConfig};
pub use hitchd_protocol::AdapterKind;
use registry::NodeAgentRegistry;
use std::sync::Arc;

pub async fn spawn_endpoint(
    registry: &NodeAgentRegistry,
    config: AcpSessionConfig,
    permission_handler: Arc<dyn AcpPermissionHandler>,
) -> Result<Box<dyn AcpEndpoint>, AcpError> {
    match config.adapter {
        AdapterKind::BuiltinPi | AdapterKind::SystemPi => Ok(Box::new(
            pi_endpoint::PiAcpEndpoint::spawn(registry, config, permission_handler).await?,
        )),
        AdapterKind::Codex
        | AdapterKind::Antigravity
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
