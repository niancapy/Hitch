//! Agent registry, ACP endpoints and managed process trees.

pub mod config;
pub mod endpoint;
pub mod permission_broker;
pub mod pi_rpc;
pub mod probe;
pub mod process_cage;
pub mod quirks;
pub mod registry;
pub mod stdio_acp;

pub use hitchd_protocol::AdapterKind;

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
