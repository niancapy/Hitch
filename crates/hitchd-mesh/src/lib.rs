//! Peer routing, SSH bootstrap and workspace synchronization.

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
