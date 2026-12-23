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

    pub fn slice_since(&self, last_offset: u64) -> (Vec<u8>, u64) {
        let end = self.total_written_offset;
        let first = end - self.bytes.len() as u64;
        let skip = last_offset.clamp(first, end) - first;
        (self.bytes.range(skip as usize..).copied().collect(), end)
    }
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
