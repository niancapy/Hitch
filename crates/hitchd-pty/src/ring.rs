use hitchd_acp::config::{
    MAX_SCROLLBACK_RING_BYTES, MIN_SCROLLBACK_RING_BYTES, TerminalAndSurfaceConfig,
};
use std::{collections::VecDeque, io};

const MAX_OFFSET: u64 = (1 << 53) - 1;

pub struct PtyRingBuffer {
    bytes: VecDeque<u8>,
    capacity: usize,
    total_written_offset: u64,
}

impl Default for PtyRingBuffer {
    fn default() -> Self {
        Self::new(TerminalAndSurfaceConfig::default().scrollback_ring_bytes)
    }
}

impl PtyRingBuffer {
    pub fn new(capacity: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            capacity: capacity.min(MAX_SCROLLBACK_RING_BYTES),
            total_written_offset: 0,
        }
    }

    /// Reserve the full configured scrollback before starting a process.
    pub fn try_new(capacity: usize) -> io::Result<Self> {
        if !(MIN_SCROLLBACK_RING_BYTES..=MAX_SCROLLBACK_RING_BYTES).contains(&capacity) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid scrollback size",
            ));
        }
        let mut ring = Self::new(capacity);
        ring.bytes
            .try_reserve_exact(capacity)
            .map_err(io::Error::other)?;
        Ok(ring)
    }

    pub fn push_chunk(&mut self, data: &[u8]) -> u64 {
        self.total_written_offset = self
            .total_written_offset
            .saturating_add(data.len() as u64)
            .min(MAX_OFFSET);
        let capacity = self.capacity;
        let tail = &data[data.len().saturating_sub(capacity)..];
        self.bytes
            .drain(..self.bytes.len().saturating_sub(capacity - tail.len()));
        self.bytes.extend(tail);
        self.total_written_offset
    }

    pub(super) fn preview_tail(&self) -> (Vec<u8>, u64) {
        self.slice_since(self.total_written_offset.saturating_sub(128 * 1024))
    }

    pub fn slice_since(&self, last_offset: u64) -> (Vec<u8>, u64) {
        let end = self.total_written_offset;
        let first = end - self.bytes.len() as u64;
        let skip = last_offset.clamp(first, end) - first;
        (self.bytes.range(skip as usize..).copied().collect(), end)
    }
}

pub(super) fn excerpt(
    bytes: &[u8],
    end: u64,
    max_chars: Option<u32>,
    redactor: &hitchd_storage::SecretRedactor,
) -> (String, bool) {
    let mut truncated = end > bytes.len() as u64;
    // A partial leading line may have lost a credential prefix at ring wrap.
    let bytes = if truncated {
        let Some(start) = bytes.iter().position(|&b| b == b'\n') else {
            return (String::new(), true);
        };
        &bytes[start + 1..]
    } else {
        bytes
    };
    let Ok(text) = std::str::from_utf8(bytes) else {
        return (String::new(), true);
    };
    let mut plain = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let control = match c {
            '\x1b' => match chars.next() {
                Some('[') => '\u{9b}',
                Some(']' | 'P' | 'X' | '^' | '_') => '\u{9d}',
                Some(' '..='/') => {
                    chars.by_ref().find(|c| ('0'..='~').contains(c));
                    continue;
                }
                _ => continue,
            },
            other => other,
        };
        match control {
            '\u{9b}' => {
                chars.by_ref().find(|c| ('@'..='~').contains(c));
            }
            '\u{90}' | '\u{98}' | '\u{9d}'..='\u{9f}' => {
                while let Some(c) = chars.next() {
                    if matches!(c, '\x07' | '\u{9c}')
                        || c == '\x1b' && chars.next_if_eq(&'\\').is_some()
                    {
                        break;
                    }
                }
            }
            '\r' => {
                chars.next_if_eq(&'\n');
                plain.push('\n');
            }
            '\n' | '\t' => plain.push(c),
            c if !c.is_control() => plain.push(c),
            _ => {}
        }
    }
    let clean = redactor.redact_credentials(&plain);
    // A partial multiline key cannot be safely reconstructed from this window.
    if clean.contains("PRIVATE KEY-----") {
        return (String::new(), true);
    }
    let limit = max_chars.unwrap_or(4000).min(8000) as usize;
    let mut start = clean.len();
    for (offset, _) in clean.char_indices().rev().take(limit) {
        if clean.len() - offset > 8192 {
            break;
        }
        start = offset;
    }
    truncated |= start != 0;
    (clean[start..].to_owned(), truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configured_capacity_is_fallible_and_bounded() {
        for size in [0, 4095, 67_108_865, usize::MAX] {
            assert!(PtyRingBuffer::try_new(size).is_err());
        }
        for size in [4096, 67_108_864] {
            assert!(PtyRingBuffer::try_new(size).unwrap().bytes.capacity() >= size);
        }
        assert_eq!(PtyRingBuffer::new(usize::MAX).capacity, 67_108_864);
    }

    #[test]
    fn bounded_even_on_large_chunks_and_wraparound() {
        let mut ring = PtyRingBuffer::default();
        ring.push_chunk(&vec![1; 10 * 1024 * 1024]);
        assert_eq!(ring.bytes.capacity(), 2 * 1024 * 1024);
        assert_eq!(ring.bytes.len(), ring.bytes.capacity());

        let mut ring = PtyRingBuffer::new(5);
        assert_eq!(ring.push_chunk(b"abcdef"), 6);
        assert_eq!(ring.push_chunk(b"gh"), 8);
        for offset in [0, 1, 3] {
            assert_eq!(ring.slice_since(offset), (b"defgh".to_vec(), 8));
        }
        assert_eq!(ring.slice_since(5), (b"fgh".to_vec(), 8));
        assert_eq!(ring.slice_since(8), (vec![], 8));
        assert_eq!(ring.slice_since(9), (vec![], 8));
        let mut empty = PtyRingBuffer::new(0);
        empty.total_written_offset = MAX_OFFSET - 1;
        assert_eq!(empty.push_chunk(b"abc"), MAX_OFFSET);
        assert_eq!(empty.slice_since(0), (vec![], MAX_OFFSET));
    }
}

#[cfg(test)]
#[test]
fn manual_excerpt_redacts_before_taking_unicode_tail() {
    use hitchd_storage::SecretRedactor;
    let secrets = SecretRedactor::default();
    secrets.register_secret("private-value");
    let mut ring = PtyRingBuffer::new(4096);
    ring.push_chunk(b"\x1b]0;hidden\x07\x1b[31mpri");
    ring.push_chunk(
        "vate-\x1b[0mvalue\r\nBearer abcdefghij\r\x1b]52;hidden\x1b\\完成🦀".as_bytes(),
    );
    let (snapshot, end) = ring.slice_since(0);
    assert_eq!(
        excerpt(&snapshot, end, None, &secrets),
        ("[REDACTED]\n[REDACTED]\n完成🦀".into(), false)
    );
    assert_eq!(
        excerpt(&snapshot, end, Some(2), &secrets),
        ("成🦀".into(), true)
    );
    assert_eq!(
        excerpt(&snapshot, end, Some(0), &secrets),
        (String::new(), true)
    );
    let partial = b"-----BEGIN PRIVATE KEY-----\nunsafe";
    assert_eq!(
        excerpt(partial, partial.len() as u64, None, &secrets),
        (String::new(), true)
    );
    let long = "世".repeat(4000);
    assert_eq!(
        excerpt(long.as_bytes(), 12000, Some(u32::MAX), &secrets),
        ("世".repeat(2730), true)
    );
    assert_eq!(
        excerpt(b"partial\nlast", 55, None, &secrets),
        ("last".into(), true)
    );
    assert_eq!(ring.slice_since(0), (snapshot, end));
}
