//! SQLite owns trust. Publish its human-readable mirror while holding the
//! writer transaction, and rebuild it on open after a possible interrupted commit.
use crate::{
    access_link::validate_endpoint,
    identity::{MeshError, NodeIdentity, Result, now_ms},
};
use hitchd_acp::config::HitchHomePaths;
use hitchd_protocol::NodeId;
use hitchd_storage::Storage;
use rusqlite::{Connection, OpenFlags, TransactionBehavior, params};
use serde::Serialize;
use std::{
    io::Write,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tempfile::NamedTempFile;
use tokio::sync::broadcast;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerSource {
    AccessLink,
    SshBootstrap,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TrustedPeer {
    pub peer_node_id: NodeId,
    pub alias: String,
    pub peer_source: PeerSource,
    pub public_key_hex: String,
    pub endpoints: Vec<String>,
    pub last_physical_ms: i64,
    pub last_logical: i64,
    pub reconnect_launch: bool,
    pub updated_at_ms: i64,
}

pub struct PeerTrustStore {
    db: Mutex<Connection>,
    mirror: PathBuf,
    revoked: broadcast::Sender<NodeId>,
    // Storage owns migrations and the daemon's exclusive state.sqlite.lock.
    _storage: Arc<Storage>,
}

impl PeerTrustStore {
    pub fn open(home: &HitchHomePaths, storage: Arc<Storage>) -> Result<Self> {
        let store = Self {
            db: Mutex::new(Connection::open_with_flags(
                home.state_sqlite(),
                OpenFlags::SQLITE_OPEN_READ_WRITE,
            )?),
            mirror: home.state_sqlite().with_file_name("peers.toml"),
            revoked: broadcast::channel(64).0,
            _storage: storage,
        };
        store.update::<MeshError>(|_| Ok(()))?;
        Ok(store)
    }

    fn write_mirror(&self, db: &Connection) -> Result<()> {
        #[derive(Serialize)]
        struct Mirror {
            peers: Vec<TrustedPeer>,
        }
        let mirror = Mirror {
            peers: Self::read(db, None)?,
        };
        let mut file = NamedTempFile::new_in(self.mirror.parent().unwrap())?;
        file.write_all(toml::to_string_pretty(&mirror)?.as_bytes())?;
        file.as_file().sync_all()?;
        file.persist(&self.mirror).map_err(|err| err.error)?;
        Ok(())
    }

    pub(crate) fn update<E>(
        &self,
        change: impl FnOnce(&Connection) -> std::result::Result<(), E>,
    ) -> std::result::Result<(), E>
    where
        E: From<MeshError> + From<rusqlite::Error>,
    {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        change(&tx)?;
        self.write_mirror(&tx)?;
        if let Err(err) = tx.commit() {
            self.write_mirror(&db)?;
            return Err(err.into());
        }
        Ok(())
    }

    /// Key rotation requires explicit removal. A re-pair never resets the sync cursor.
    pub fn trust_upsert(&self, peer: &TrustedPeer) -> Result<()> {
        self.update(|tx| Self::upsert_in(tx, peer))
    }

    pub(crate) fn upsert_in(tx: &Connection, peer: &TrustedPeer) -> Result<()> {
        NodeIdentity::public_key(&peer.public_key_hex)?;
        if peer.peer_node_id.0.trim().is_empty()
            || peer.peer_node_id.0.len() > 256
            || peer.peer_node_id.0.chars().any(char::is_control)
            || peer.alias.trim().is_empty()
            || peer.alias.len() > 256
            || peer.alias.chars().any(char::is_control)
        {
            return Err(MeshError::Identity);
        }
        let source = match peer.peer_source {
            PeerSource::AccessLink => {
                for endpoint in &peer.endpoints {
                    validate_endpoint(endpoint)?;
                }
                "access_link"
            }
            PeerSource::SshBootstrap => "ssh_bootstrap",
        };
        let count = tx.execute(
                "INSERT INTO mesh_peers (peer_node_id,alias,peer_source,public_key_hex,endpoints_json,reconnect_launch,updated_at_ms)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(peer_node_id) DO UPDATE SET alias=excluded.alias,peer_source=excluded.peer_source,
                 endpoints_json=excluded.endpoints_json,reconnect_launch=excluded.reconnect_launch,
                 updated_at_ms=excluded.updated_at_ms
                 WHERE mesh_peers.public_key_hex=excluded.public_key_hex",
                params![peer.peer_node_id.0,peer.alias,source,peer.public_key_hex,serde_json::to_string(&peer.endpoints)?,peer.reconnect_launch,now_ms()],
            )?;
        if count != 1 {
            return Err(MeshError::Auth);
        }
        Ok(())
    }

    fn read(db: &Connection, id: Option<&NodeId>) -> Result<Vec<TrustedPeer>> {
        let mut statement = db.prepare(
            "SELECT peer_node_id,alias,peer_source,public_key_hex,endpoints_json,last_physical_ms,
             last_logical,reconnect_launch,updated_at_ms FROM mesh_peers
             WHERE ?1 IS NULL OR peer_node_id=?1 ORDER BY peer_node_id",
        )?;
        let mut rows = statement.query([id.map(|id| &id.0)])?;
        let mut peers = Vec::new();
        while let Some(row) = rows.next()? {
            peers.push(TrustedPeer {
                peer_node_id: NodeId(row.get(0)?),
                alias: row.get(1)?,
                peer_source: match row.get::<_, String>(2)?.as_str() {
                    "access_link" => PeerSource::AccessLink,
                    "ssh_bootstrap" => PeerSource::SshBootstrap,
                    _ => return Err(MeshError::Identity),
                },
                public_key_hex: row.get(3)?,
                endpoints: serde_json::from_str(&row.get::<_, String>(4)?)?,
                last_physical_ms: row.get(5)?,
                last_logical: row.get(6)?,
                reconnect_launch: row.get(7)?,
                updated_at_ms: row.get(8)?,
            });
        }
        Ok(peers)
    }

    pub fn list_peers(&self) -> Result<Vec<TrustedPeer>> {
        Self::read(&self.db.lock().unwrap(), None)
    }

    pub fn get_peer(&self, id: &NodeId) -> Result<Option<TrustedPeer>> {
        Ok(Self::read(&self.db.lock().unwrap(), Some(id))?.pop())
    }

    pub fn remove_peer(&self, id: &NodeId) -> Result<()> {
        self.update::<MeshError>(|tx| {
            tx.execute("DELETE FROM mesh_peers WHERE peer_node_id=?1", [&id.0])?;
            Ok(())
        })?;
        // A store can also be used without a live router during SSH bootstrap.
        let _ = self.revoked.send(id.clone());
        Ok(())
    }

    pub(crate) fn revocations(&self) -> broadcast::Receiver<NodeId> {
        self.revoked.subscribe()
    }

    pub fn verify_peer_signature(
        &self,
        id: &NodeId,
        payload: &[u8],
        signature: &[u8],
    ) -> Result<()> {
        let peer = self.get_peer(id)?.ok_or(MeshError::Auth)?;
        NodeIdentity::verify(&peer.public_key_hex, payload, signature)
    }
}
