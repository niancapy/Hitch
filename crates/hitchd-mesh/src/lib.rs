//! Peer routing, SSH bootstrap and workspace synchronization.

pub mod access_link;
pub mod artifacts;
pub mod bot_token;
pub mod hlc;
pub mod identity;
pub mod oplog;
pub mod peer_store;
pub mod relay;
pub mod ssh_bootstrap;
pub mod ssh_scanner;
pub mod transport;
pub mod workspace_sync;

pub use hitchd_protocol::{DEFAULT_PORT, PAIR_LINK_PREFIX};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_defaults() {
        assert_eq!(DEFAULT_PORT, 9400);
        assert_eq!(PAIR_LINK_PREFIX, "hitch://pair");
    }
}
