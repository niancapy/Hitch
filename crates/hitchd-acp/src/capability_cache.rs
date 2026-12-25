//! Anti-degradation ACP capability cache coordinator.
//!
//! Launch environment attribution is kept strictly in process memory (`RwLock`)
//! and is never serialized to SQLite or synced across the mesh.

use hitchd_protocol::{CachedAgentCapability, CapabilityAuthority};
use std::collections::HashMap;
use std::sync::RwLock;

pub const DEFAULT_CAPABILITY_TTL_MS: i64 = 30 * 60 * 1000;

/// Returns a stable degradation reason when the probed catalog cannot be treated
/// as authoritative, regardless of any persisted `authority` flag.
pub fn degraded_catalog_reason(
    models: &[String],
    modes: &[String],
    has_model_select: bool,
) -> Option<&'static str> {
    if has_model_select && models.is_empty() {
        Some("empty-model-catalog")
    } else if models.is_empty() && modes.is_empty() {
        Some("empty-capability-catalog")
    } else {
        None
    }
}

/// Builds a [`CachedAgentCapability`] whose `authority` and `stale_reason` are
/// derived automatically from [`degraded_catalog_reason`].
pub fn build_cached_capability(
    adapter_slot: impl Into<String>,
    capability_source_version: impl Into<String>,
    models: Vec<String>,
    modes: Vec<String>,
    has_model_select: bool,
    probed_at_ms: i64,
) -> CachedAgentCapability {
    let reason = degraded_catalog_reason(&models, &modes, has_model_select);
    let authority = if reason.is_some() {
        CapabilityAuthority::Degraded
    } else {
        CapabilityAuthority::Authoritative
    };
    CachedAgentCapability {
        adapter_slot: adapter_slot.into(),
        capability_source_version: capability_source_version.into(),
        models,
        modes,
        has_model_select,
        authority,
        stale_reason: reason.map(str::to_owned),
        probed_at_ms,
    }
}

/// Process-local launch fingerprint input for capability cache attribution.
///
/// Intentionally does not implement `serde::Serialize` or `serde::Deserialize`
/// so launch environment fingerprints cannot leak into SQLite or mesh payloads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchProbeInput {
    pub adapter_slot: String,
    pub capability_source_version: String,
    pub env_fingerprint: [u8; 32],
}

/// Computes a deterministic SHA-256 fingerprint over launch environment pairs.
///
/// Pairs are sorted and encoded with explicit length prefixes to prevent
/// concatenation collisions. The digest is for in-memory comparison only.
pub fn compute_env_fingerprint(env_pairs: &[(String, String)]) -> [u8; 32] {
    let mut sorted: Vec<(&str, &str)> = env_pairs
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    sorted.sort_unstable();

    let mut hasher = Sha256::new();
    hasher.update(b"hitchd-acp:launch-env-v1\0");
    hasher.update(&(sorted.len() as u64).to_be_bytes());
    for (key, value) in sorted {
        hasher.update(&(key.len() as u64).to_be_bytes());
        hasher.update(key.as_bytes());
        hasher.update(&(value.len() as u64).to_be_bytes());
        hasher.update(value.as_bytes());
    }
    hasher.finalize()
}

/// Outcome of merging a freshly probed capability snapshot against any existing
/// cached row under anti-degradation rules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityProbeMergeResult {
    pub entry: CachedAgentCapability,
    pub should_persist: bool,
    pub kept_authoritative: bool,
    pub probe_failed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct InMemoryAttribution {
    capability_source_version: String,
    env_fingerprint: [u8; 32],
}

/// Thread-safe, memory-only guard tracking which adapter slots have verified
/// launch environment attribution in the current daemon process.
#[derive(Debug, Default)]
pub struct CapabilityCacheGuard {
    attributions: RwLock<HashMap<String, InMemoryAttribution>>,
}

impl CapabilityCacheGuard {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns `None` when `cached` can be reused directly without running an
    /// expensive `session/new` probe, or `Some(reason)` explaining why a fresh
    /// probe is required.
    pub fn cache_stale_reason(
        &self,
        cached: Option<&CachedAgentCapability>,
        input: &LaunchProbeInput,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Option<&'static str> {
        let Some(cached) = cached else {
            return Some("cache-missing");
        };
        if cached.adapter_slot != input.adapter_slot {
            return Some("cache-missing");
        }
        if let Some(reason) =
            degraded_catalog_reason(&cached.models, &cached.modes, cached.has_model_select)
        {
            return Some(reason);
        }
        if cached.authority == CapabilityAuthority::Degraded {
            return Some("degraded-cache");
        }
        if cached.capability_source_version != input.capability_source_version {
            return Some("source-version-mismatch");
        }
        {
            let attributions = self
                .attributions
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(attribution) = attributions.get(&input.adapter_slot) else {
                return Some("process-restarted");
            };
            if attribution.capability_source_version != input.capability_source_version
                || attribution.env_fingerprint != input.env_fingerprint
            {
                return Some("launch-env-changed");
            }
        }
        if now_ms.saturating_sub(cached.probed_at_ms) > ttl_ms {
            return Some("ttl-expired");
        }
        None
    }

    /// Reconciles a freshly probed capability record with `existing`, enforcing
    /// anti-degradation and in-memory launch attribution invariants.
    pub fn record_probe_result(
        &self,
        input: &LaunchProbeInput,
        mut probed: CachedAgentCapability,
        existing: Option<&CachedAgentCapability>,
    ) -> CapabilityProbeMergeResult {
        if let Some(reason) =
            degraded_catalog_reason(&probed.models, &probed.modes, probed.has_model_select)
        {
            probed.authority = CapabilityAuthority::Degraded;
            if probed.stale_reason.is_none() {
                probed.stale_reason = Some(reason.to_owned());
            }
        }

        if probed.authority == CapabilityAuthority::Degraded {
            if let Some(existing) = existing {
                let existing_is_authoritative = existing.authority
                    == CapabilityAuthority::Authoritative
                    && degraded_catalog_reason(
                        &existing.models,
                        &existing.modes,
                        existing.has_model_select,
                    )
                    .is_none();
                if existing_is_authoritative
                    && existing.adapter_slot == probed.adapter_slot
                    && existing.capability_source_version == probed.capability_source_version
                {
                    return CapabilityProbeMergeResult {
                        entry: existing.clone(),
                        should_persist: false,
                        kept_authoritative: true,
                        probe_failed: true,
                    };
                }
            }

            let mut attributions = self
                .attributions
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            attributions.remove(&input.adapter_slot);

            return CapabilityProbeMergeResult {
                entry: probed,
                should_persist: true,
                kept_authoritative: false,
                probe_failed: true,
            };
        }

        let mut attributions = self
            .attributions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        attributions.insert(
            input.adapter_slot.clone(),
            InMemoryAttribution {
                capability_source_version: probed.capability_source_version.clone(),
                env_fingerprint: input.env_fingerprint,
            },
        );
        CapabilityProbeMergeResult {
            entry: probed,
            should_persist: true,
            kept_authoritative: false,
            probe_failed: false,
        }
    }

    pub fn clear_slot(&self, adapter_slot: &str) {
        let mut attributions = self
            .attributions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        attributions.remove(adapter_slot);
    }

    pub fn clear_all(&self) {
        let mut attributions = self
            .attributions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        attributions.clear();
    }

    pub fn has_in_memory_attribution(&self, adapter_slot: &str) -> bool {
        let attributions = self
            .attributions
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        attributions.contains_key(adapter_slot)
    }
}

/// Self-contained FIPS 180-4 SHA-256 implementation to avoid adding crate
/// dependencies to `hitchd-acp`.
struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buffer_len: usize,
    total_len: u64,
}

impl Sha256 {
    const INITIAL_STATE: [u32; 8] = [
        0x6a09_e667,
        0xbb67_ae85,
        0x3c6e_f372,
        0xa54f_f53a,
        0x510e_527f,
        0x9b05_688c,
        0x1f83_d9ab,
        0x5be0_cd19,
    ];

    const K: [u32; 64] = [
        0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4,
        0xab1c_5ed5, 0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe,
        0x9bdc_06a7, 0xc19b_f174, 0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f,
        0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da, 0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7,
        0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967, 0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc,
        0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85, 0xa2bf_e8a1, 0xa81a_664b,
        0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070, 0x19a4_c116,
        0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
        0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7,
        0xc671_78f2,
    ];

    fn new() -> Self {
        Self {
            state: Self::INITIAL_STATE,
            buffer: [0u8; 64],
            buffer_len: 0,
            total_len: 0,
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);

        if self.buffer_len > 0 {
            let take = (64 - self.buffer_len).min(data.len());
            self.buffer[self.buffer_len..self.buffer_len + take].copy_from_slice(&data[..take]);
            self.buffer_len += take;
            data = &data[take..];
            if self.buffer_len == 64 {
                let block = self.buffer;
                self.compress(&block);
                self.buffer_len = 0;
            }
        }

        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress(&block);
            data = &data[64..];
        }

        if !data.is_empty() {
            self.buffer[..data.len()].copy_from_slice(data);
            self.buffer_len = data.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let total_bits = self.total_len.wrapping_mul(8);

        self.buffer[self.buffer_len] = 0x80;
        self.buffer_len += 1;

        if self.buffer_len > 56 {
            self.buffer[self.buffer_len..64].fill(0);
            let block = self.buffer;
            self.compress(&block);
            self.buffer_len = 0;
        }

        self.buffer[self.buffer_len..56].fill(0);
        self.buffer[56..64].copy_from_slice(&total_bits.to_be_bytes());
        let block = self.buffer;
        self.compress(&block);

        let mut digest = [0u8; 32];
        for (idx, word) in self.state.iter().enumerate() {
            digest[idx * 4..idx * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        digest
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (i, chunk) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for (&k, &word) in Self::K.iter().zip(w.iter()) {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(k)
                .wrapping_add(word);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sha256_hex(input: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(input);
        let digest = h.finalize();
        let mut out = String::with_capacity(64);
        for byte in digest {
            use std::fmt::Write;
            let _ = write!(&mut out, "{byte:02x}");
        }
        out
    }

    #[test]
    fn sha256_matches_nist_fips_180_4_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // Exercise the >56-byte final block padding branch (60 bytes) and exact 64-byte block.
        assert_eq!(
            sha256_hex(&[b'a'; 60]),
            "11ee391211c6256460b6ed375957fadd8061cafbb31daf967db875aebd5aaad4"
        );
        assert_eq!(
            sha256_hex(&[b'a'; 64]),
            "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb"
        );
    }
}
