//! Actor is the final tie breaker in both Rust and SQLite's binary collation.
use hitchd_protocol::NodeId;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
pub struct HlcTimestamp {
    pub physical_ms: u64,
    pub logical: u32,
    pub actor_node_id: NodeId,
}

impl HlcTimestamp {
    pub fn canonical_key(&self) -> String {
        format!(
            "{:016x}:{:08x}:{}",
            self.physical_ms, self.logical, self.actor_node_id.0
        )
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ClockError {
    #[error("remote clock exceeds the drift limit")]
    Drift,
    #[error("HLC counter exhausted")]
    Overflow,
}

#[derive(Clone)]
pub struct HlcClock {
    last: HlcTimestamp,
    max_drift_ms: u64,
}

impl HlcClock {
    pub(crate) fn actor(&self) -> &NodeId {
        &self.last.actor_node_id
    }

    pub fn new(actor_node_id: NodeId, max_drift_ms: u64) -> Self {
        Self {
            last: HlcTimestamp {
                physical_ms: 0,
                logical: 0,
                actor_node_id,
            },
            max_drift_ms,
        }
    }

    pub fn tick(&mut self, now_ms: u64) -> Result<HlcTimestamp, ClockError> {
        self.advance(now_ms, (self.last.physical_ms, self.last.logical))
    }

    pub fn receive(
        &mut self,
        remote: &HlcTimestamp,
        now_ms: u64,
    ) -> Result<HlcTimestamp, ClockError> {
        if remote.physical_ms > now_ms.saturating_add(self.max_drift_ms) {
            return Err(ClockError::Drift);
        }
        let last = (self.last.physical_ms, self.last.logical);
        self.advance(now_ms, last.max((remote.physical_ms, remote.logical)))
    }

    fn advance(
        &mut self,
        now_ms: u64,
        (ms, logical): (u64, u32),
    ) -> Result<HlcTimestamp, ClockError> {
        let next = if now_ms > ms {
            (now_ms, 0)
        } else if let Some(counter) = logical.checked_add(1) {
            (ms, counter)
        } else {
            (ms.checked_add(1).ok_or(ClockError::Overflow)?, 0)
        };
        (self.last.physical_ms, self.last.logical) = next;
        Ok(self.last.clone())
    }

    pub(crate) fn restore(&mut self, physical_ms: u64, logical: u32) {
        if (physical_ms, logical) > (self.last.physical_ms, self.last.logical) {
            self.last.physical_ms = physical_ms;
            self.last.logical = logical;
        }
    }
}
