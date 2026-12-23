//! SQLite event stream, instance lock and redaction.

pub use hitchd_protocol::ThreadId;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_ids_partition_sequence_keys() {
        let first = (ThreadId("a".into()), 1_u64);
        let other = (ThreadId("b".into()), 1_u64);
        assert_ne!(first, other);
    }
}
