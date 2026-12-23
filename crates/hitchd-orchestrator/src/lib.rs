//! Bot and worker orchestration, permissions and board gates.

pub use hitchd_protocol::BoardColumnState;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_issues_are_distinct_from_review() {
        assert_ne!(BoardColumnState::Blocked, BoardColumnState::InReview);
    }
}
