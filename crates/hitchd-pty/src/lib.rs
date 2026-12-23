//! Interactive shells and human-operated TUI workers.

pub use hitchd_protocol::{PTY_BINARY_FRAME_TAG, PtySessionId};

#[cfg(test)]
mod tests {
    #[test]
    fn pty_stream_uses_the_reserved_frame_tag() {
        assert_eq!(super::PTY_BINARY_FRAME_TAG, 0x01);
    }
}
