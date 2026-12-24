//! The gateway's configured node ID remains stable across key loads. Pairing
//! tickets live only in the issuing daemon and expire on restart.
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hitchd_acp::config::{ConfigError, HitchHomePaths, NodeLocalConfig};
use hitchd_protocol::NodeId;
use std::{
    collections::HashMap,
    fs,
    io::{self, Write},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum MeshError {
    #[error("invalid mesh identity")]
    Identity,
    #[error("invalid or expired pairing link")]
    Link,
    #[error("mesh authentication failed")]
    Auth,
    #[error("invalid mesh frame or route")]
    Frame,
    #[error("mesh peer unavailable")]
    Offline,
    #[error("mesh queue full")]
    Busy,
    #[error("mesh operation timed out")]
    Timeout(#[from] tokio::time::error::Elapsed),
    #[error("mesh task failed")]
    Task(#[from] tokio::task::JoinError),
    #[error("mesh I/O failed: {0}")]
    Io(#[from] io::Error),
    #[error("mesh WebSocket failed")]
    WebSocket(#[source] Box<tokio_tungstenite::tungstenite::Error>),
    #[error("mesh secure channel failed")]
    Noise(#[from] snow::Error),
    #[error("mesh JSON failed")]
    Json(#[from] serde_json::Error),
    #[error("mesh trust database failed")]
    Database(#[from] rusqlite::Error),
    #[error("mesh mirror failed")]
    Mirror(#[from] toml::ser::Error),
    #[error("mesh configuration failed")]
    Config(#[from] ConfigError),
}

impl From<tokio_tungstenite::tungstenite::Error> for MeshError {
    fn from(error: tokio_tungstenite::tungstenite::Error) -> Self {
        Self::WebSocket(Box::new(error))
    }
}

pub(crate) type Result<T> = std::result::Result<T, MeshError>;

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_millis() as i64
}

pub struct NodeIdentity {
    id: NodeId,
    key: SigningKey,
    pub(crate) tickets: Mutex<HashMap<String, i64>>,
}

impl NodeIdentity {
    pub fn load_or_generate(home: &HitchHomePaths) -> Result<Self> {
        // Serialize initialization of both node.local.toml and identity.key.
        static INIT: Mutex<()> = Mutex::new(());
        let _guard = INIT.lock().unwrap();
        let config = NodeLocalConfig::load_or_default(home)?;
        let path = home.state_sqlite().with_file_name("identity.key");
        if !path.try_exists()? {
            let mut file = NamedTempFile::new_in(path.parent().unwrap())?;
            file.write_all(&rand::random::<[u8; 32]>())?;
            file.as_file().sync_all()?;
            if let Err(err) = file.persist_noclobber(&path) {
                if err.error.kind() != io::ErrorKind::AlreadyExists {
                    return Err(err.error.into());
                }
            }
        }
        if !path.symlink_metadata()?.is_file() {
            return Err(MeshError::Identity);
        }
        let mut file = fs::File::open(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if file.metadata()?.permissions().mode() & 0o777 != 0o600 {
                file.set_permissions(fs::Permissions::from_mode(0o600))?;
            }
        }
        let mut seed = [0; 32];
        if file.metadata()?.len() != seed.len() as u64 {
            return Err(MeshError::Identity);
        }
        io::Read::read_exact(&mut file, &mut seed)?;
        Ok(Self {
            id: NodeId(config.node_id),
            key: SigningKey::from_bytes(&seed),
            tickets: Mutex::default(),
        })
    }

    pub fn node_id(&self) -> &NodeId {
        &self.id
    }

    pub fn public_key_hex(&self) -> String {
        hex::encode(self.key.verifying_key().as_bytes())
    }

    pub fn sign(&self, message: &[u8]) -> [u8; 64] {
        self.key.sign(message).to_bytes()
    }

    pub(crate) fn public_key(encoded: &str) -> Result<VerifyingKey> {
        let mut bytes = [0; 32];
        hex::decode_to_slice(encoded, &mut bytes).map_err(|_| MeshError::Auth)?;
        let key = VerifyingKey::from_bytes(&bytes).map_err(|_| MeshError::Auth)?;
        if key.is_weak() {
            return Err(MeshError::Auth);
        }
        Ok(key)
    }

    pub fn verify(pubkey_hex: &str, message: &[u8], signature: &[u8]) -> Result<()> {
        let signature = Signature::from_slice(signature).map_err(|_| MeshError::Auth)?;
        Self::public_key(pubkey_hex)?
            .verify_strict(message, &signature)
            .map_err(|_| MeshError::Auth)
    }
}
