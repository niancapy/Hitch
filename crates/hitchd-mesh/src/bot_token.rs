//! Ed25519-signed capability tokens enforcing cross-node Bot visibility and profile fences.
use crate::{
    identity::{MeshError, NodeIdentity},
    peer_store::PeerTrustStore,
};
use hitchd_protocol::{BotCapabilityToken, BotId, MAX_SAFE_INTEGER, MountId, NodeId, ProfileId};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use thiserror::Error;
use uuid::Uuid;

/// Domain-separation prefix for canonical Bot capability token signatures.
pub const BOT_CAPABILITY_TOKEN_DOMAIN: &[u8] = b"hitch-bot-cap-v1\0";

/// Maximum permitted lifetime for a newly issued capability token (24 hours).
pub const MAX_TOKEN_TTL_MS: i64 = 24 * 60 * 60 * 1000;

/// Maximum tolerated future clock skew on `issued_at_ms` (30 seconds).
pub const MAX_CLOCK_SKEW_MS: i64 = 30_000;

/// Signed capability token scoping which nodes and profiles a Bot may target.
///
/// An empty `allowed_profiles` vector represents unrestricted profile access;
/// a non-empty vector acts as an explicit profile allowlist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedBotCapabilityToken {
    pub token_id: String,
    pub bot_id: BotId,
    pub issuer_node_id: NodeId,
    pub visible_nodes: Vec<NodeId>,
    pub allowed_profiles: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_mount_ids: Vec<MountId>,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    pub signature_hex: String,
}

#[derive(Debug, Error)]
pub enum BotTokenError {
    #[error("invalid bot capability token ttl: {ttl_ms}ms (expected 1..={max_ttl_ms}ms)")]
    InvalidTtl { ttl_ms: i64, max_ttl_ms: i64 },

    #[error("invalid bot capability token claim: {0}")]
    InvalidClaim(&'static str),

    #[error(
        "invalid bot capability token time window: issued_at_ms={issued_at_ms}, expires_at_ms={expires_at_ms}"
    )]
    InvalidTimeWindow {
        issued_at_ms: i64,
        expires_at_ms: i64,
    },

    #[error(
        "bot capability token issued in the future: issued_at_ms={issued_at_ms}, now_ms={now_ms}, max_skew_ms={max_skew_ms}"
    )]
    IssuedInFuture {
        issued_at_ms: i64,
        now_ms: i64,
        max_skew_ms: i64,
    },

    #[error("bot capability token expired: expires_at_ms={expires_at_ms}, now_ms={now_ms}")]
    Expired { expires_at_ms: i64, now_ms: i64 },

    #[error("untrusted bot capability token issuer: {}", issuer_node_id.0)]
    UntrustedIssuer { issuer_node_id: NodeId },

    #[error("invalid bot capability token signature")]
    InvalidSignature,

    #[error("node {} is not visible to bot {}", target_node_id.0, bot_id.0)]
    NodeNotVisible {
        bot_id: BotId,
        target_node_id: NodeId,
    },

    #[error(
        "profile '{requested_profile}' is not allowed for bot {}",
        bot_id.0
    )]
    ProfileNotAllowed {
        bot_id: BotId,
        requested_profile: String,
    },

    #[error(
        "mount {} is not allowed for bot {}",
        target_mount_id.0,
        bot_id.0
    )]
    MountNotAllowed {
        bot_id: BotId,
        target_mount_id: MountId,
    },

    #[error("peer trust store lookup failed: {0}")]
    TrustStore(#[source] MeshError),
}

fn push_str(buf: &mut Vec<u8>, value: &str) {
    buf.extend_from_slice(&(value.len() as u64).to_be_bytes());
    buf.extend_from_slice(value.as_bytes());
}

fn push_str_list<'a>(buf: &mut Vec<u8>, values: impl ExactSizeIterator<Item = &'a str>) {
    buf.extend_from_slice(&(values.len() as u64).to_be_bytes());
    for value in values {
        push_str(buf, value);
    }
}

fn validate_claim_text(value: &str, err: &'static str) -> Result<(), BotTokenError> {
    if value.trim().is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
        return Err(BotTokenError::InvalidClaim(err));
    }
    Ok(())
}

/// Serializes all signed claims of a [`SignedBotCapabilityToken`] into deterministic,
/// length-prefixed, domain-separated canonical bytes.
///
/// The slice order of `visible_nodes` and `allowed_profiles` is encoded verbatim so that
/// any mutation (including reordering or duplicate injection after issuance) invalidates
/// the Ed25519 signature.
pub fn canonical_signing_bytes(token: &SignedBotCapabilityToken) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(128);
    bytes.extend_from_slice(BOT_CAPABILITY_TOKEN_DOMAIN);
    push_str(&mut bytes, &token.token_id);
    push_str(&mut bytes, &token.bot_id.0);
    push_str(&mut bytes, &token.issuer_node_id.0);
    push_str_list(
        &mut bytes,
        token.visible_nodes.iter().map(|node| node.0.as_str()),
    );
    push_str_list(
        &mut bytes,
        token.allowed_profiles.iter().map(String::as_str),
    );
    bytes.extend_from_slice(&token.issued_at_ms.to_be_bytes());
    bytes.extend_from_slice(&token.expires_at_ms.to_be_bytes());
    if !token.allowed_mount_ids.is_empty() {
        bytes.extend_from_slice(b"\x01mounts\0");
        push_str_list(
            &mut bytes,
            token.allowed_mount_ids.iter().map(|mount| mount.0.as_str()),
        );
    }
    bytes
}

/// Issues a new Ed25519-signed [`SignedBotCapabilityToken`] from the local node identity.
///
/// `visible_nodes` and `allowed_profiles` are sorted and deduplicated before signing.
pub fn issue_bot_capability_token(
    identity: &NodeIdentity,
    bot_id: BotId,
    visible_nodes: Vec<NodeId>,
    allowed_profiles: Vec<String>,
    now_ms: i64,
    ttl_ms: i64,
) -> Result<SignedBotCapabilityToken, BotTokenError> {
    issue_bot_capability_token_with_mounts(
        identity,
        bot_id,
        visible_nodes,
        allowed_profiles,
        Vec::new(),
        now_ms,
        ttl_ms,
    )
}

/// Issues a new Ed25519-signed [`SignedBotCapabilityToken`] with an explicit signed
/// `allowed_mount_ids` allowlist.
///
/// `visible_nodes`, `allowed_profiles`, and `allowed_mount_ids` are sorted and deduplicated
/// before signing.
pub fn issue_bot_capability_token_with_mounts(
    identity: &NodeIdentity,
    bot_id: BotId,
    mut visible_nodes: Vec<NodeId>,
    mut allowed_profiles: Vec<String>,
    mut allowed_mount_ids: Vec<MountId>,
    now_ms: i64,
    ttl_ms: i64,
) -> Result<SignedBotCapabilityToken, BotTokenError> {
    if ttl_ms <= 0 || ttl_ms > MAX_TOKEN_TTL_MS {
        return Err(BotTokenError::InvalidTtl {
            ttl_ms,
            max_ttl_ms: MAX_TOKEN_TTL_MS,
        });
    }
    let expires_at_ms = now_ms
        .checked_add(ttl_ms)
        .ok_or(BotTokenError::InvalidTimeWindow {
            issued_at_ms: now_ms,
            expires_at_ms: i64::MAX,
        })?;
    if now_ms < 0 || expires_at_ms > MAX_SAFE_INTEGER as i64 {
        return Err(BotTokenError::InvalidTimeWindow {
            issued_at_ms: now_ms,
            expires_at_ms,
        });
    }

    validate_claim_text(&bot_id.0, "bot_id must be a non-empty identifier")?;
    for node in &visible_nodes {
        validate_claim_text(&node.0, "visible_nodes must not contain invalid node ids")?;
    }
    for profile in &allowed_profiles {
        validate_claim_text(
            profile,
            "allowed_profiles must not contain invalid profiles",
        )?;
    }
    for mount in &allowed_mount_ids {
        validate_claim_text(
            &mount.0,
            "allowed_mount_ids must not contain invalid mount ids",
        )?;
    }

    visible_nodes.sort();
    visible_nodes.dedup();
    allowed_profiles.sort();
    allowed_profiles.dedup();
    allowed_mount_ids.sort();
    allowed_mount_ids.dedup();

    let mut token = SignedBotCapabilityToken {
        token_id: format!("bcap_{}", Uuid::new_v4().simple()),
        bot_id,
        issuer_node_id: identity.node_id().clone(),
        visible_nodes,
        allowed_profiles,
        allowed_mount_ids,
        issued_at_ms: now_ms,
        expires_at_ms,
        signature_hex: String::new(),
    };
    let signing_bytes = canonical_signing_bytes(&token);
    token.signature_hex = hex::encode(identity.sign(&signing_bytes));
    Ok(token)
}

/// Verifies a [`SignedBotCapabilityToken`]'s time window, issuer trust, Ed25519 signature,
/// target node visibility fence, and optional profile allowlist fence.
pub fn verify_bot_capability_token(
    token: &SignedBotCapabilityToken,
    trust_store: &PeerTrustStore,
    local_identity: &NodeIdentity,
    target_node_id: &NodeId,
    requested_profile: Option<&str>,
    now_ms: i64,
) -> Result<(), BotTokenError> {
    verify_bot_capability_token_with_mount(
        token,
        trust_store,
        local_identity,
        target_node_id,
        requested_profile,
        None,
        now_ms,
    )
}

/// Verifies a [`SignedBotCapabilityToken`]'s time window, issuer trust, Ed25519 signature,
/// target node visibility fence, optional profile allowlist fence, and fail-closed
/// `allowed_mount_ids` fence when `requested_mount_id` is `Some`.
pub fn verify_bot_capability_token_with_mount(
    token: &SignedBotCapabilityToken,
    trust_store: &PeerTrustStore,
    local_identity: &NodeIdentity,
    target_node_id: &NodeId,
    requested_profile: Option<&str>,
    requested_mount_id: Option<&MountId>,
    now_ms: i64,
) -> Result<(), BotTokenError> {
    if token.issued_at_ms > token.expires_at_ms {
        return Err(BotTokenError::InvalidTimeWindow {
            issued_at_ms: token.issued_at_ms,
            expires_at_ms: token.expires_at_ms,
        });
    }
    if token.issued_at_ms > now_ms.saturating_add(MAX_CLOCK_SKEW_MS) {
        return Err(BotTokenError::IssuedInFuture {
            issued_at_ms: token.issued_at_ms,
            now_ms,
            max_skew_ms: MAX_CLOCK_SKEW_MS,
        });
    }
    if now_ms > token.expires_at_ms {
        return Err(BotTokenError::Expired {
            expires_at_ms: token.expires_at_ms,
            now_ms,
        });
    }

    let issuer_pubkey_hex = if token.issuer_node_id == *local_identity.node_id() {
        local_identity.public_key_hex()
    } else {
        trust_store
            .get_peer(&token.issuer_node_id)
            .map_err(BotTokenError::TrustStore)?
            .ok_or_else(|| BotTokenError::UntrustedIssuer {
                issuer_node_id: token.issuer_node_id.clone(),
            })?
            .public_key_hex
    };

    let mut signature = [0u8; 64];
    hex::decode_to_slice(&token.signature_hex, &mut signature)
        .map_err(|_| BotTokenError::InvalidSignature)?;
    let signing_bytes = canonical_signing_bytes(token);
    NodeIdentity::verify(&issuer_pubkey_hex, &signing_bytes, &signature)
        .map_err(|_| BotTokenError::InvalidSignature)?;

    if !token
        .visible_nodes
        .iter()
        .any(|node| node == target_node_id)
    {
        return Err(BotTokenError::NodeNotVisible {
            bot_id: token.bot_id.clone(),
            target_node_id: target_node_id.clone(),
        });
    }

    if !token.allowed_profiles.is_empty() {
        match requested_profile {
            Some(profile)
                if token
                    .allowed_profiles
                    .iter()
                    .any(|allowed| allowed == profile) => {}
            Some(profile) => {
                return Err(BotTokenError::ProfileNotAllowed {
                    bot_id: token.bot_id.clone(),
                    requested_profile: profile.to_owned(),
                });
            }
            None => {
                return Err(BotTokenError::ProfileNotAllowed {
                    bot_id: token.bot_id.clone(),
                    requested_profile: "<unspecified>".to_owned(),
                });
            }
        }
    }

    if let Some(mount_id) = requested_mount_id
        && !token
            .allowed_mount_ids
            .iter()
            .any(|allowed| allowed == mount_id)
    {
        return Err(BotTokenError::MountNotAllowed {
            bot_id: token.bot_id.clone(),
            target_mount_id: mount_id.clone(),
        });
    }

    Ok(())
}

/// Filters `nodes` to those present in `visible_nodes`, preserving input order.
pub fn filter_visible_nodes<'a>(nodes: &'a [NodeId], visible_nodes: &[NodeId]) -> Vec<&'a NodeId> {
    let allowed: HashSet<&NodeId> = visible_nodes.iter().collect();
    nodes.iter().filter(|node| allowed.contains(node)).collect()
}

impl From<SignedBotCapabilityToken> for BotCapabilityToken {
    fn from(token: SignedBotCapabilityToken) -> Self {
        Self {
            token_id: token.token_id,
            bot_id: token.bot_id,
            issuer_node_id: token.issuer_node_id,
            visible_nodes: token.visible_nodes,
            allowed_profiles: token.allowed_profiles.into_iter().map(ProfileId).collect(),
            allowed_mount_ids: token.allowed_mount_ids,
            issued_at_ms: token.issued_at_ms,
            expires_at_ms: token.expires_at_ms,
            signature_hex: token.signature_hex,
        }
    }
}

impl From<BotCapabilityToken> for SignedBotCapabilityToken {
    fn from(token: BotCapabilityToken) -> Self {
        Self {
            token_id: token.token_id,
            bot_id: token.bot_id,
            issuer_node_id: token.issuer_node_id,
            visible_nodes: token.visible_nodes,
            allowed_profiles: token.allowed_profiles.into_iter().map(|p| p.0).collect(),
            allowed_mount_ids: token.allowed_mount_ids,
            issued_at_ms: token.issued_at_ms,
            expires_at_ms: token.expires_at_ms,
            signature_hex: token.signature_hex,
        }
    }
}
