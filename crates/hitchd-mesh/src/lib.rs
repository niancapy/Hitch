//! Peer routing, SSH bootstrap and workspace synchronization.

pub mod artifacts;
pub mod hlc;
pub mod oplog;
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
