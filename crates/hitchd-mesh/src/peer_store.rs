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

pub(crate) fn init_transports(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS mesh_transport(
        target_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, mode TEXT NOT NULL, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mesh_blind_bindings(
        peer_node_id TEXT PRIMARY KEY, public_key_hex TEXT NOT NULL, kid TEXT UNIQUE NOT NULL,
        origin TEXT NOT NULL, client INTEGER NOT NULL, owns_pin INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mesh_blind_profile(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),origin TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS mesh_transport_delete AFTER DELETE ON ssh_host_targets BEGIN
        DELETE FROM mesh_transport WHERE target_id=OLD.target_id;
        DELETE FROM mesh_blind_bindings WHERE peer_node_id=OLD.bound_node_id;
    END;
    CREATE TRIGGER IF NOT EXISTS mesh_transport_change AFTER UPDATE ON ssh_host_targets
    WHEN OLD.username!=NEW.username OR lower(OLD.hostname)!=lower(NEW.hostname) OR OLD.port!=NEW.port
      OR OLD.proxy_jump IS NOT NEW.proxy_jump OR OLD.identity_file IS NOT NEW.identity_file
      OR OLD.ssh_config_alias IS NOT NEW.ssh_config_alias
      OR (OLD.bound_node_id IS NOT NULL AND OLD.bound_node_id IS NOT NEW.bound_node_id)
    BEGIN
        DELETE FROM mesh_transport WHERE target_id=OLD.target_id;
        DELETE FROM mesh_blind_bindings WHERE peer_node_id=OLD.bound_node_id;
    END;
    CREATE TRIGGER IF NOT EXISTS mesh_transport_revoke AFTER DELETE ON mesh_peers BEGIN
        DELETE FROM mesh_blind_bindings WHERE peer_node_id=OLD.peer_node_id;
        UPDATE ssh_host_targets SET bound_node_id=NULL,last_bootstrapped_ver=NULL,last_connected_ms=NULL
            WHERE bound_node_id=OLD.peer_node_id;
    END;")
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
        store.update::<MeshError>(|tx| {
            init_transports(tx)?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS mesh_relay_seen (
                origin_node_id TEXT NOT NULL, nonce BLOB NOT NULL, expires_at_ms INTEGER NOT NULL,
                PRIMARY KEY(origin_node_id, nonce)) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS mesh_relay_expiry ON mesh_relay_seen(expires_at_ms);
                CREATE TABLE IF NOT EXISTS mesh_ssh_tickets (
                    peer_node_id TEXT NOT NULL, attempt TEXT NOT NULL,
                    PRIMARY KEY(peer_node_id, attempt)) WITHOUT ROWID;",
            )?;
            let legacy: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='mesh_ssh_attempts')",
                [],
                |row| row.get(0),
            )?;
            if legacy {
                tx.execute_batch(
                    "INSERT INTO mesh_ssh_tickets SELECT peer_node_id, attempt FROM mesh_ssh_attempts;
                     DROP TABLE mesh_ssh_attempts;",
                )?;
            }
            tx.execute(
                "DELETE FROM mesh_relay_seen WHERE expires_at_ms < ?1",
                [now_ms()],
            )?;
            Ok(())
        })?;
        Ok(store)
    }

    pub(crate) fn record_relay(
        &self,
        origin: &NodeId,
        nonce: &[u8; 16],
        now: i64,
        expires: i64,
    ) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM mesh_relay_seen WHERE expires_at_ms < ?1",
            [now],
        )?;
        let inserted = tx.execute(
            "INSERT INTO mesh_relay_seen SELECT ?1, ?2, ?3
             WHERE (SELECT count(*) FROM mesh_relay_seen) < 131072
             ON CONFLICT(origin_node_id, nonce) DO NOTHING",
            params![origin.0, nonce, expires],
        )?;
        tx.commit()?;
        if inserted == 0 {
            return Err(MeshError::Auth);
        }
        Ok(())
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

    pub(crate) fn ssh_trust(&self, pin: &TrustedPeer, attempt: &str, rollback: bool) -> Result<()> {
        let id = &pin.peer_node_id;
        let mut removed = false;
        self.update::<MeshError>(|tx| {
            if rollback {
                let owned = tx.execute(
                    "DELETE FROM mesh_ssh_tickets WHERE peer_node_id=?1 AND attempt=?2
                     AND EXISTS (SELECT 1 FROM mesh_peers WHERE peer_node_id=?1 AND public_key_hex=?3)",
                    params![id.0, attempt, pin.public_key_hex],
                )?;
                if owned == 1 {
                    removed = tx.execute(
                        "DELETE FROM mesh_peers WHERE peer_node_id=?1
                         AND NOT EXISTS (SELECT 1 FROM mesh_ssh_tickets WHERE peer_node_id=?1)",
                        [&id.0],
                    )? == 1;
                }
            } else if let Some(existing) = Self::read(tx, Some(id))?.pop() {
                if existing.public_key_hex != pin.public_key_hex {
                    return Err(MeshError::Auth);
                }
                // No tickets means this pin has already been confirmed.
                tx.execute(
                    "INSERT INTO mesh_ssh_tickets SELECT ?1,?2
                     WHERE EXISTS (SELECT 1 FROM mesh_ssh_tickets WHERE peer_node_id=?1)
                     ON CONFLICT DO NOTHING",
                    params![id.0, attempt],
                )?;
            } else {
                Self::upsert_in(tx, pin)?;
                tx.execute(
                    "INSERT INTO mesh_ssh_tickets VALUES (?1,?2)",
                    params![id.0, attempt],
                )?;
            }
            Ok(())
        })?;
        if removed {
            let _ = self.revoked.send(id.clone());
        }
        Ok(())
    }

    pub(crate) fn confirm_ssh_trust(&self, id: &NodeId, key: &str, ticket: &str) -> Result<()> {
        self.update(|tx| {
            let confirmed: bool = tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM mesh_peers WHERE peer_node_id=?1 AND public_key_hex=?2)
                 AND (NOT EXISTS (SELECT 1 FROM mesh_ssh_tickets WHERE peer_node_id=?1)
                      OR EXISTS (SELECT 1 FROM mesh_ssh_tickets WHERE peer_node_id=?1 AND attempt=?3))",
                params![id.0, key, ticket],
                |row| row.get(0),
            )?;
            if !confirmed {
                return Err(MeshError::Auth);
            }
            tx.execute("DELETE FROM mesh_ssh_tickets WHERE peer_node_id=?1", [&id.0])?;
            Ok(())
        })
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
        tx.execute(
            "DELETE FROM mesh_ssh_tickets WHERE peer_node_id=?1",
            [&peer.peer_node_id.0],
        )?;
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

    pub fn relay_profile(&self) -> Result<Option<String>> {
        use rusqlite::OptionalExtension;
        Ok(self
            .db
            .lock()
            .unwrap()
            .query_row("SELECT origin FROM mesh_blind_profile", [], |r| r.get(0))
            .optional()?)
    }

    pub fn set_relay_profile(&self, origin: Option<&str>) -> Result<()> {
        self.update(|db| {
            db.execute("DELETE FROM mesh_blind_profile", [])?;
            if let Some(origin) = origin {
                db.execute("INSERT INTO mesh_blind_profile VALUES(1,?1)", [origin])?;
            }
            Ok(())
        })
    }

    pub(crate) fn bind_blind(
        &self,
        id: &NodeId,
        key: &str,
        kid: &str,
        origin: &str,
        client: bool,
        first: bool,
    ) -> Result<()> {
        self.update(|db| {
            let pin = Self::read(db, Some(id))?.pop();
            if pin.as_ref().is_some_and(|p| p.public_key_hex != key) {
                return Err(MeshError::Auth);
            }
            if !first {
                let bound: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM mesh_blind_bindings
                     WHERE peer_node_id=?1 AND public_key_hex=?2 AND kid=?3 AND origin=?4 AND client=?5)",
                    params![id.0, key, kid, origin, client],
                    |r| r.get(0),
                )?;
                return if bound && pin.is_some() { Ok(()) } else { Err(MeshError::Auth) };
            }
            if pin.is_none() {
                Self::upsert_in(db, &TrustedPeer {
                    peer_node_id: id.clone(),
                    alias: id.0.clone(),
                    peer_source: PeerSource::AccessLink,
                    public_key_hex: key.into(),
                    endpoints: vec![],
                    reconnect_launch: true,
                    last_physical_ms: 0,
                    last_logical: 0,
                    updated_at_ms: 0,
                })?;
            }
            let changed = db.execute(
                "INSERT INTO mesh_blind_bindings VALUES(?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(peer_node_id) DO UPDATE SET kid=excluded.kid,
                     origin=excluded.origin,client=excluded.client
                 WHERE mesh_blind_bindings.public_key_hex=excluded.public_key_hex
                     AND mesh_blind_bindings.kid!=excluded.kid",
                params![id.0, key, kid, origin, client, pin.is_none()],
            )?;
            if changed != 1 {
                return Err(MeshError::Auth);
            }
            Ok(())
        })
    }

    pub fn revoke_blind(&self, node: Option<&NodeId>) -> Result<Vec<NodeId>> {
        let mut removed = Vec::new();
        self.update::<MeshError>(|db| {
            let mut stmt = db.prepare(
                "DELETE FROM mesh_blind_bindings WHERE peer_node_id=?1 OR (?1 IS NULL AND client=0)
                 RETURNING peer_node_id,owns_pin",
            )?;
            let rows = stmt.query_map([node.map(|v| &v.0)], |r| {
                Ok((NodeId(r.get(0)?), r.get::<_, bool>(1)?))
            })?;
            for row in rows {
                let (id, owns_pin) = row?;
                if owns_pin {
                    db.execute(
                        "DELETE FROM mesh_peers WHERE peer_node_id=?1 AND endpoints_json='[]'
                         AND NOT EXISTS(SELECT 1 FROM ssh_host_targets WHERE bound_node_id=?1)",
                        [&id.0],
                    )?;
                }
                db.execute(
                    "DELETE FROM mesh_transport WHERE mode=json_quote('blind_relay') AND target_id IN
                     (SELECT target_id FROM ssh_host_targets WHERE bound_node_id=?1)",
                    [&id.0],
                )?;
                removed.push(id);
            }
            Ok(())
        })?;
        for id in &removed {
            let _ = self.revoked.send(id.clone());
        }
        Ok(removed)
    }

    pub fn requires_blind(&self, id: &NodeId) -> Result<bool> {
        Ok(self.db.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM mesh_blind_bindings WHERE peer_node_id=?1)
            OR EXISTS(SELECT 1 FROM mesh_transport m JOIN ssh_host_targets t USING(target_id)
                WHERE t.bound_node_id=?1 AND m.mode=json_quote('blind_relay'))",
            [&id.0],
            |r| r.get(0),
        )?)
    }

    pub fn remove_peer(&self, id: &NodeId) -> Result<()> {
        self.update::<MeshError>(|tx| {
            tx.execute(
                "DELETE FROM mesh_ssh_tickets WHERE peer_node_id=?1",
                [&id.0],
            )?;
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
