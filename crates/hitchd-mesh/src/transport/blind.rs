//! Relay records have no application meaning before the encrypted confirmation.
use super::*;
use futures::channel::mpsc::{Receiver as RecordRx, Sender as RecordTx};
use hitchd_protocol::RelayInvitation;
use sha2::{Digest, Sha256};

pub struct Records {
    pub tx: RecordTx<Bytes>,
    pub rx: RecordRx<Bytes>,
}

pub fn check_origin(raw: &str) -> Result<()> {
    let url = url::Url::parse(raw).map_err(|_| MeshError::Link)?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]"));
    if raw.len() > 2048
        || url.host().is_none()
        || url.origin().ascii_serialization() != raw
        || !(url.scheme() == "wss" || url.scheme() == "ws" && local)
    {
        return Err(MeshError::Link);
    }
    Ok(())
}

#[test]
fn blind_invitation_allows_bounded_clock_skew() {
    let dir = tempfile::tempdir().unwrap();
    let home = hitchd_acp::config::HitchHomePaths::new(dir.path());
    let identity = NodeIdentity::load_or_generate(&home).unwrap();
    let grant = Grant::issue(&identity, "wss://relay.invalid", &"A".repeat(43)).unwrap();
    for (ttl, accepted) in [(330_000, true), (370_000, false), (-1, false)] {
        let mut inv = grant.invitation().clone();
        inv.expires_at_ms = now_ms() + ttl;
        inv.signature = hex::encode(identity.sign(&signed(&inv).unwrap()));
        assert_eq!(Grant::accept(inv).is_ok(), accepted, "ttl {ttl}");
    }
}

fn signed(inv: &RelayInvitation) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(&(
        "hitch/relay/invitation",
        inv.v,
        &inv.role,
        &inv.origin,
        &inv.routing_token,
        &inv.kid,
        &inv.psk,
        &inv.node_id,
        &inv.public_key_hex,
        &inv.nonce,
        inv.expires_at_ms,
    ))?)
}

enum State {
    Pending,
    Bound(NodeId),
    Revoked,
}

pub struct Grant {
    invitation: RelayInvitation,
    client: bool,
    state: Mutex<State>,
}

impl Grant {
    pub fn issue(identity: &NodeIdentity, origin: &str, token: &str) -> Result<Self> {
        check_origin(origin)?;
        let mut invitation = RelayInvitation {
            v: 1,
            role: "mesh".into(),
            origin: origin.into(),
            routing_token: token.into(),
            kid: hex::encode(rand::random::<[u8; 16]>()),
            psk: hex::encode(rand::random::<[u8; 32]>()),
            node_id: identity.node_id().clone(),
            public_key_hex: identity.public_key_hex(),
            nonce: hex::encode(rand::random::<[u8; 32]>()),
            expires_at_ms: now_ms() + 300_000,
            signature: String::new(),
        };
        invitation.signature = hex::encode(identity.sign(&signed(&invitation)?));
        Ok(Self {
            invitation,
            client: false,
            state: Mutex::new(State::Pending),
        })
    }

    pub fn accept(invitation: RelayInvitation) -> Result<Self> {
        let inv = &invitation;
        check_origin(&inv.origin)?;
        if inv.role != "mesh"
            || inv.v != 1
            || inv.kid.len() != 32
            || inv.nonce.len() != 64
            || inv.psk.len() != 64
            || !inv.kid.bytes().all(|b| b.is_ascii_hexdigit())
            || inv.expires_at_ms <= now_ms()
            || inv.expires_at_ms > now_ms() + 300_000 + 60_000
        {
            return Err(MeshError::Auth);
        }
        NodeIdentity::verify(
            &inv.public_key_hex,
            &signed(inv)?,
            &hex::decode(&inv.signature).map_err(|_| MeshError::Auth)?,
        )?;
        Ok(Self {
            invitation,
            client: true,
            state: Mutex::new(State::Pending),
        })
    }

    pub fn invitation(&self) -> &RelayInvitation {
        &self.invitation
    }

    pub fn revoke(&self) {
        *self.state.lock().unwrap() = State::Revoked;
    }

    pub fn peer(&self) -> Option<NodeId> {
        match &*self.state.lock().unwrap() {
            State::Bound(id) => Some(id.clone()),
            _ => None,
        }
    }

    pub fn live(&self) -> bool {
        match *self.state.lock().unwrap() {
            State::Pending => self.invitation.expires_at_ms > now_ms(),
            State::Bound(_) => true,
            State::Revoked => false,
        }
    }

    fn commit(&self, store: &PeerTrustStore, proof: &RelayProof, first: bool) -> Result<()> {
        let inv = &self.invitation;
        let mut state = self.state.lock().unwrap();
        match &*state {
            State::Pending if first && inv.expires_at_ms > now_ms() => {}
            State::Bound(id) if !first && id == &proof.id => {}
            _ => return Err(MeshError::Auth),
        }
        store.bind_blind(
            &proof.id,
            &proof.key,
            &inv.kid,
            &inv.origin,
            self.client,
            first,
        )?;
        *state = State::Bound(proof.id.clone());
        Ok(())
    }

    pub(crate) async fn authenticate(
        &self,
        records: Records,
        identity: &NodeIdentity,
        store: &PeerTrustStore,
        stream_id: &str,
    ) -> Result<(NodeId, Session)> {
        if !self.live() {
            return Err(MeshError::Auth);
        }
        let first = self.peer().is_none();
        let inv = &self.invitation;
        let mut wire = Wire {
            tx: Box::pin(records.tx.sink_map_err(|_| MeshError::Offline)),
            rx: records.rx.map(Ok).boxed(),
        };
        let th = hex::encode(Sha256::digest(inv.routing_token.as_bytes()));
        let prologue = serde_json::to_vec(&("hitch-relay.v1", "mesh", th, &inv.kid, stream_id))?;
        let mut psk = [0; 32];
        hex::decode_to_slice(&inv.psk, &mut psk).map_err(|_| MeshError::Auth)?;
        let builder = snow::Builder::new("Noise_NNpsk0_25519_ChaChaPoly_SHA256".parse()?)
            .prologue(&prologue)?
            .psk(0, &psk)?;
        let mut handshake = if self.client {
            builder.build_initiator()?
        } else {
            builder.build_responder()?
        };
        let mut buf = [0; 64];
        for _ in 0..2 {
            if handshake.is_my_turn() {
                let n = handshake.write_message(&[], &mut buf)?;
                wire.tx.send(Bytes::copy_from_slice(&buf[..n])).await?;
            } else {
                let data = wire.rx.next().await.ok_or(MeshError::Offline)??;
                if data.len() != 48 || handshake.read_message(&data, &mut buf)? != 0 {
                    return Err(MeshError::Auth);
                }
            }
        }
        let hash = handshake.get_handshake_hash().to_vec();
        let cipher = Arc::new(Mutex::new(handshake.into_transport_mode()?));
        let mut proof = RelayProof {
            id: identity.node_id().clone(),
            key: identity.public_key_hex(),
            nonce: (first && self.client).then(|| inv.nonce.clone()),
            signature: vec![],
        };
        proof.signature = identity.sign(&proof.message(self.client, &hash)?).to_vec();
        let sealed = seal(&cipher, &serde_json::to_vec(&proof)?)?;
        if !self.client {
            wire.tx.send(sealed.clone()).await?;
        }
        let remote: RelayProof = serde_json::from_slice(&receive(&mut wire.rx, &cipher).await?)?;
        NodeIdentity::verify(
            &remote.key,
            &remote.message(!self.client, &hash)?,
            &remote.signature,
        )?;
        if remote.id == *identity.node_id()
            || self.client && (remote.id != inv.node_id || remote.key != inv.public_key_hex)
            || remote.nonce.as_ref() != (!self.client && first).then_some(&inv.nonce)
            || store
                .get_peer(&remote.id)?
                .is_some_and(|p| p.public_key_hex != remote.key)
        {
            return Err(MeshError::Auth);
        }
        if self.client {
            wire.tx.send(sealed).await?;
            if receive(&mut wire.rx, &cipher).await? != b"ready" {
                return Err(MeshError::Auth);
            }
        }
        self.commit(store, &remote, first)?;
        if !self.client {
            wire.tx.send(seal(&cipher, b"ready")?).await?;
        }
        Ok((remote.id, Session { wire, cipher }))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RelayProof {
    id: NodeId,
    key: String,
    nonce: Option<String>,
    signature: Vec<u8>,
}

impl RelayProof {
    fn message(&self, client: bool, hash: &[u8]) -> Result<Vec<u8>> {
        let role = if client { "client" } else { "agent" };
        Ok(serde_json::to_vec(&(
            "hitch/relay/mesh/proof/v1",
            role,
            hash,
            &self.id,
            &self.key,
            &self.nonce,
        ))?)
    }
}
