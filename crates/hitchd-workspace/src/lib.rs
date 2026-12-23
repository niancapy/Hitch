//! Worktree preparation, fenced leases, checkpoints and diffs.

pub use hitchd_protocol::WorkspaceStrategyKind;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusive_and_read_only_mounts_are_distinct() {
        assert_ne!(
            WorkspaceStrategyKind::InPlaceExclusive,
            WorkspaceStrategyKind::ReadOnly
        );
    }
}
