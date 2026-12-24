//! Sidecar metadata mirrors run_artifacts without exposing a local cache path.
//! The RPC RunArtifact lacks a digest and requires a run_id absent from this table.
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

use hitchd_protocol::{ArtifactId, IssueId, NodeId, ThreadId};
use hitchd_storage::Storage;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::workspace_sync::{atomic_write, digest_hex, hash_file, is_link, open_file, safe_name};

const MAX_BYTES: u64 = 50 * 1024 * 1024;
const SELECT: &str = "SELECT artifact_id,issue_id,thread_id,origin_node_id,file_name,mime_type,byte_size,sha256_hex,created_at_ms FROM run_artifacts";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunArtifact {
    pub artifact_id: ArtifactId,
    pub issue_id: Option<IssueId>,
    pub thread_id: Option<ThreadId>,
    pub origin_node_id: NodeId,
    pub file_name: String,
    pub mime_type: String,
    pub byte_size: u64,
    pub sha256_hex: String,
    pub created_at_ms: i64,
}

#[derive(Debug, thiserror::Error)]
pub enum ArtifactError {
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("unsafe artifact metadata or cache path")]
    InvalidMetadata,
    #[error("artifact exceeds 50 MiB")]
    TooLarge,
    #[error("artifact length or digest mismatch")]
    Corrupt,
    #[error("artifact id already refers to different metadata")]
    Conflict,
}
type Result<T> = std::result::Result<T, ArtifactError>;

pub struct ArtifactStore<'a> {
    db: Connection,
    dir: PathBuf,
    _storage: &'a Storage,
}

fn row_meta(r: &Row<'_>) -> rusqlite::Result<RunArtifact> {
    Ok(RunArtifact {
        artifact_id: ArtifactId(r.get(0)?),
        issue_id: r.get::<_, Option<String>>(1)?.map(IssueId),
        thread_id: r.get::<_, Option<String>>(2)?.map(ThreadId),
        origin_node_id: NodeId(r.get(3)?),
        file_name: r.get(4)?,
        mime_type: r.get(5)?,
        byte_size: r.get(6)?,
        sha256_hex: r.get(7)?,
        created_at_ms: r.get(8)?,
    })
}

fn blob_path(dir: &Path, meta: &RunArtifact) -> Result<PathBuf> {
    if meta.byte_size > MAX_BYTES {
        return Err(ArtifactError::TooLarge);
    }
    if !safe_name(&meta.file_name)
        || meta.artifact_id.0.is_empty()
        || meta.origin_node_id.0.is_empty()
        || meta.mime_type.chars().any(char::is_control)
        || meta.sha256_hex.len() != 64
        || !meta.sha256_hex.bytes().all(|b| b.is_ascii_hexdigit())
        || is_link(&dir.symlink_metadata()?)
    {
        return Err(ArtifactError::InvalidMetadata);
    }
    let path = dir.join(format!("{}.blob", meta.sha256_hex));
    match path.symlink_metadata() {
        Ok(m) if !m.is_file() || is_link(&m) => Err(ArtifactError::InvalidMetadata),
        Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err.into()),
        _ => Ok(path),
    }
}

fn validate(meta: &RunArtifact, bytes: &[u8]) -> Result<()> {
    if bytes.len() as u64 != meta.byte_size || digest_hex(Sha256::digest(bytes)) != meta.sha256_hex
    {
        return Err(ArtifactError::Corrupt);
    }
    Ok(())
}

impl<'a> ArtifactStore<'a> {
    pub fn open(data_dir: &Path, storage: &'a Storage) -> Result<Self> {
        let db = Connection::open_with_flags(
            data_dir.join("state.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        let dir = data_dir.canonicalize()?.join("artifacts");
        fs::create_dir_all(&dir)?;
        Ok(Self {
            db,
            dir,
            _storage: storage,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn store_artifact(
        &mut self,
        origin_node_id: NodeId,
        issue_id: Option<IssueId>,
        thread_id: Option<ThreadId>,
        file_name: &str,
        mime_type: &str,
        bytes: &[u8],
        created_at_ms: i64,
    ) -> Result<RunArtifact> {
        if bytes.len() as u64 > MAX_BYTES {
            return Err(ArtifactError::TooLarge);
        }
        let meta = RunArtifact {
            artifact_id: ArtifactId(Uuid::now_v7().to_string()),
            issue_id,
            thread_id,
            origin_node_id,
            file_name: file_name.into(),
            mime_type: mime_type.into(),
            byte_size: bytes.len() as u64,
            sha256_hex: digest_hex(Sha256::digest(bytes)),
            created_at_ms,
        };
        self.persist(&meta, bytes)?;
        Ok(meta)
    }

    pub fn receive_remote_artifact(
        &mut self,
        meta: &RunArtifact,
        bytes: &[u8],
    ) -> Result<RunArtifact> {
        if meta.byte_size > MAX_BYTES {
            return Err(ArtifactError::TooLarge);
        }
        validate(meta, bytes)?;
        self.persist(meta, bytes)?;
        Ok(meta.clone())
    }

    fn persist(&mut self, meta: &RunArtifact, bytes: &[u8]) -> Result<()> {
        let path = blob_path(&self.dir, meta)?;
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = tx
            .query_row(
                &format!("{SELECT} WHERE artifact_id=?1"),
                [&meta.artifact_id.0],
                row_meta,
            )
            .optional()?;
        if let Some(old) = existing {
            if old != *meta {
                return Err(ArtifactError::Conflict);
            }
        } else {
            tx.execute("INSERT INTO run_artifacts(artifact_id,issue_id,thread_id,origin_node_id,file_name,mime_type,byte_size,sha256_hex,local_cache_path,created_at_ms)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                params![meta.artifact_id.0,meta.issue_id.as_ref().map(|id| &id.0),meta.thread_id.as_ref().map(|id| &id.0),
                    meta.origin_node_id.0,meta.file_name,meta.mime_type,meta.byte_size,meta.sha256_hex,
                    path.to_str().ok_or(ArtifactError::InvalidMetadata)?,meta.created_at_ms])?;
        }
        // Publish bytes before the row. A crash can only leave an unreferenced content blob.
        if !path.try_exists()? || hash_file(&path)?.1 != meta.sha256_hex {
            atomic_write(&path, bytes)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn read_artifact_bytes(&self, artifact_id: &ArtifactId) -> Result<(RunArtifact, Vec<u8>)> {
        let meta = self.db.query_row(
            &format!("{SELECT} WHERE artifact_id=?1"),
            [&artifact_id.0],
            row_meta,
        )?;
        let file = open_file(&blob_path(&self.dir, &meta)?)?;
        let mut bytes = Vec::new();
        file.take(meta.byte_size + 1).read_to_end(&mut bytes)?;
        validate(&meta, &bytes)?;
        Ok((meta, bytes))
    }

    pub fn list_artifacts(
        &self,
        issue_id: Option<&IssueId>,
        thread_id: Option<&ThreadId>,
    ) -> Result<Vec<RunArtifact>> {
        let mut stmt = self.db.prepare(&format!(
            "{SELECT}
            WHERE (?1 IS NULL OR issue_id=?1) AND (?2 IS NULL OR thread_id=?2)
            ORDER BY created_at_ms DESC, artifact_id"
        ))?;
        let rows = stmt.query_map(
            params![issue_id.map(|id| &id.0), thread_id.map(|id| &id.0)],
            row_meta,
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}
