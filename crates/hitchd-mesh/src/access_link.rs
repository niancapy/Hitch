//! The signed URL carries the display alias alongside the protocol payload.
//! Only the selected endpoint is advertised. The nonce is a bearer credential.
use crate::identity::{MeshError, NodeIdentity, Result, now_ms};
use hitchd_protocol::{AccessLinkPayload, NodeId, PAIR_LINK_PREFIX};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use url::{Url, form_urlencoded};

const LINK_LIFETIME_MS: i64 = 5 * 60 * 1000;

fn ranked_endpoints(ips: impl Iterator<Item = Ipv4Addr>, port: u16) -> Vec<String> {
    let mut hosts = Vec::new();
    for ip in ips {
        let [a, b, ..] = ip.octets();
        let priority = if a == 100 && (64..=127).contains(&b) {
            0
        } else if ip.is_private() {
            1
        } else {
            continue;
        };
        hosts.push((priority, ip));
    }
    hosts.push((2, Ipv4Addr::LOCALHOST));
    hosts.sort_unstable();
    hosts.dedup();
    hosts
        .into_iter()
        .map(|(_, host)| format!("ws://{host}:{port}/mesh"))
        .collect()
}

pub fn detect_advertisable_endpoints(port: u16) -> Result<Vec<String>> {
    let interfaces = if_addrs::get_if_addrs()?;
    Ok(ranked_endpoints(
        interfaces
            .into_iter()
            .filter_map(|interface| match interface.ip() {
                IpAddr::V4(ip) => Some(ip),
                IpAddr::V6(_) => None,
            }),
        port,
    ))
}

pub(crate) fn validate_endpoint(raw: &str) -> Result<()> {
    let url = Url::parse(raw).map_err(|_| MeshError::Link)?;
    if !raw.starts_with("ws://")
        || raw.starts_with("ws:///")
        || raw.contains(['\\', '@'])
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
        || !url.has_host()
        || url.port() == Some(0)
        || url.fragment().is_some()
        || url.query().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || matches!(url.host(), Some(url::Host::Ipv4(ip)) if ip.is_unspecified() || ip.is_multicast() || ip.is_broadcast())
        || matches!(url.host(), Some(url::Host::Ipv6(ip)) if ip.is_unspecified() || ip.is_multicast())
    {
        return Err(MeshError::Link);
    }
    Ok(())
}

fn unsigned(payload: &AccessLinkPayload, alias: &str) -> Result<String> {
    validate_endpoint(&payload.endpoint_url)?;
    for value in [&payload.node_id.0[..], alias] {
        if value.trim().is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
            return Err(MeshError::Link);
        }
    }
    let query = form_urlencoded::Serializer::new(String::new())
        .append_pair("node_id", &payload.node_id.0)
        .append_pair("pubkey", &payload.public_key_hex)
        .append_pair("endpoint", &payload.endpoint_url)
        .append_pair("alias", alias)
        .append_pair("nonce", &payload.nonce)
        .append_pair("expires_at_ms", &payload.expires_at_ms.to_string())
        .finish();
    if query.len() > 8000 {
        return Err(MeshError::Link);
    }
    Ok(format!("{PAIR_LINK_PREFIX}?{query}"))
}

pub fn create_access_link(
    identity: &NodeIdentity,
    display_name: &str,
    listen_addr: &str,
    advertised_endpoints: &[String],
) -> Result<(String, AccessLinkPayload)> {
    let listen: SocketAddr = listen_addr.parse().map_err(|_| MeshError::Link)?;
    let endpoint_url = match advertised_endpoints.first() {
        Some(endpoint) => endpoint.clone(),
        None if listen.ip().is_unspecified() => {
            detect_advertisable_endpoints(listen.port())?.remove(0)
        }
        None => format!("ws://{listen}/mesh"),
    };
    let now = now_ms();
    let payload = AccessLinkPayload {
        node_id: identity.node_id().clone(),
        endpoint_url,
        public_key_hex: identity.public_key_hex(),
        nonce: hex::encode(rand::random::<[u8; 32]>()),
        expires_at_ms: now + LINK_LIFETIME_MS,
    };
    let message = unsigned(&payload, display_name)?;
    let signature = hex::encode(identity.sign(message.as_bytes()));
    let mut tickets = identity.tickets.lock().unwrap();
    tickets.retain(|_, expiry| *expiry > now);
    tickets.insert(payload.nonce.clone(), payload.expires_at_ms);
    Ok((format!("{message}&sig={signature}"), payload))
}

pub fn parse_access_link(raw_url: &str) -> Result<AccessLinkPayload> {
    Ok(parse_pair(raw_url)?.0)
}

pub(crate) fn parse_pair(raw: &str) -> Result<(AccessLinkPayload, String)> {
    if raw.len() > 8192 {
        return Err(MeshError::Link);
    }
    let (message, signature) = raw.rsplit_once("&sig=").ok_or(MeshError::Link)?;
    let url = Url::parse(message).map_err(|_| MeshError::Link)?;
    let mut pairs = url.query_pairs();
    let mut field = |key: &str| {
        pairs
            .next()
            .filter(|(name, _)| name == key)
            .map(|(_, value)| value.into_owned())
            .ok_or(MeshError::Link)
    };
    let node_id = NodeId(field("node_id")?);
    let public_key_hex = field("pubkey")?;
    let endpoint_url = field("endpoint")?;
    let alias = field("alias")?;
    let nonce = field("nonce")?;
    let expires_at_ms = field("expires_at_ms")?
        .parse()
        .map_err(|_| MeshError::Link)?;
    let now = now_ms();
    if !(now + 1..=now + LINK_LIFETIME_MS).contains(&expires_at_ms)
        || nonce.len() != 64
        || hex::decode(&nonce).is_err()
    {
        return Err(MeshError::Link);
    }
    let payload = AccessLinkPayload {
        node_id,
        public_key_hex,
        endpoint_url,
        nonce,
        expires_at_ms,
    };
    // Reconstructing the exact signed bytes also rejects extra fields and ambiguous encodings.
    if unsigned(&payload, &alias)? != message {
        return Err(MeshError::Link);
    }
    let signature = hex::decode(signature).map_err(|_| MeshError::Link)?;
    NodeIdentity::verify(&payload.public_key_hex, message.as_bytes(), &signature)?;
    Ok((payload, alias))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_ambiguous_or_unusable_endpoints() {
        for endpoint in [
            "ws:///host",
            "ws://user@host",
            "ws://host:0",
            "ws://0.0.0.0",
            "ws://[::]",
            "ws://host/?token=x",
            "http://host",
        ] {
            assert!(validate_endpoint(endpoint).is_err());
        }
    }

    #[test]
    fn tailscale_range_precedes_private_addresses() {
        let hosts = [
            [10, 1, 2, 3],
            [100, 63, 0, 1],
            [100, 64, 0, 1],
            [100, 127, 255, 254],
            [100, 128, 0, 1],
            [10, 1, 2, 3],
        ];
        assert_eq!(
            ranked_endpoints(hosts.into_iter().map(Ipv4Addr::from), 9400),
            [
                "ws://100.64.0.1:9400/mesh",
                "ws://100.127.255.254:9400/mesh",
                "ws://10.1.2.3:9400/mesh",
                "ws://127.0.0.1:9400/mesh"
            ]
        );
    }
}
