//! Transfer requests carry typed metadata only. The recipient pulls content in
//! bounded chunks while the originating RPC is live. No remote path is opened.
use super::*;
use hitchd_mesh::{artifacts::ArtifactStore, transport::MeshFrame, workspace_sync::*};
use rusqlite::{Connection, OpenFlags, TransactionBehavior, params};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use uuid::Uuid;

const CHUNK: usize = 256 * 1024;

fn authorize_transfer(route: &Route) -> RpcResult<()> {
    if route.is_direct() || route.is_origin_verified() {
        Ok(())
    } else {
        Err(error(403, "Transfer requires an authenticated origin"))
    }
}

pub(in crate::gateway) struct Transfer {
    router: Arc<MeshRouter>,
    peer: NodeId,
    token: String,
    frames: broadcast::Receiver<(Route, MeshFrame)>,
}

impl Transfer {
    pub(in crate::gateway) fn new(router: &Arc<MeshRouter>, peer: &NodeId, token: &str) -> Self {
        Self {
            router: router.clone(),
            peer: peer.clone(),
            token: token.into(),
            frames: router.subscribe(),
        }
    }
    pub(in crate::gateway) async fn next(&mut self, field: &str) -> RpcResult<Value> {
        loop {
            let (route, frame) = self
                .frames
                .recv()
                .await
                .map_err(|_| error(502, "Transfer interrupted"))?;
            if route.origin_node_id != self.peer {
                continue;
            }
            if let MeshFrame::Event(mut event) = frame {
                if event["transfer"] == self.token && event.get(field).is_some() {
                    authorize_transfer(&route)?;
                    return Ok(event[field].take());
                }
            }
        }
    }
    pub(in crate::gateway) async fn next_any(
        &mut self,
        fields: &[&'static str],
    ) -> RpcResult<(&'static str, Value)> {
        loop {
            let (route, frame) = match self.frames.recv().await {
                Ok(frame) => frame,
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    return Err(error(502, "Transfer frames lost"));
                }
                Err(broadcast::error::RecvError::Closed) => {
                    return Err(error(502, "Transfer interrupted"));
                }
            };
            if route.origin_node_id != self.peer {
                continue;
            }
            if let MeshFrame::Event(mut event) = frame {
                if event["transfer"] == self.token {
                    for &field in fields {
                        if event.get(field).is_some() {
                            authorize_transfer(&route)?;
                            return Ok((field, event[field].take()));
                        }
                    }
                }
            }
        }
    }
    pub(in crate::gateway) async fn serve(
        &mut self,
        source: Option<&(PathBuf, WorkspaceManifest)>,
        mut data: Vec<u8>,
    ) -> RpcResult<Value> {
        let mut current = String::new();
        loop {
            let mut request = self.next("request").await?;
            let payload = if let Some(files) = request.get_mut("manifest") {
                let (_, source) = source.ok_or_else(invalid)?;
                let mut target = WorkspaceManifest::default();
                target.files = serde_json::from_value(files.take()).map_err(|_| invalid())?;
                if target.files.keys().any(|k| invalid_path(k)) {
                    return Err(invalid());
                }
                encode(compute_sync_diff(source, &target))?
            } else {
                let name = request["name"].as_str().ok_or_else(invalid)?;
                if let Some((root, tree)) = source {
                    let entry = tree.files.get(name).ok_or_else(invalid)?;
                    if name != current {
                        data = tokio::fs::read(root.join(name)).await.map_err(internal)?;
                        if hex::encode(Sha256::digest(&data)) != entry.sha256_hex {
                            return Err(error(409, "Workspace file changed"));
                        }
                        current = name.to_owned();
                    }
                }
                let offset = request["offset"].as_u64().ok_or_else(invalid)? as usize;
                let bytes = data.get(offset..).ok_or_else(invalid)?;
                Value::String(hex::encode(&bytes[..bytes.len().min(CHUNK)]))
            };
            let frame = MeshFrame::Event(json!({"transfer":self.token,"payload":payload}));
            self.router
                .route_binary_stream(&self.peer, frame)
                .map_err(mesh_error)?;
        }
    }
    pub(in crate::gateway) async fn patch(
        &mut self,
        target: &WorkspaceManifest,
    ) -> RpcResult<(SyncPlan, BTreeMap<String, Vec<u8>>)> {
        let value = self.pull(json!({"manifest":target.files})).await?;
        let mut plan: SyncPlan = serde_json::from_value(value).map_err(|_| invalid())?;
        // Respect ignores on both ends. Only the source knows its deletion exclusions.
        let mut source = WorkspaceManifest::default();
        for entry in &plan.files_to_write {
            if invalid_path(&entry.rel_path) {
                return Err(invalid());
            }
            source.files.insert(entry.rel_path.clone(), entry.clone());
        }
        if plan
            .files_to_delete
            .iter()
            .any(|name| !target.files.contains_key(name))
        {
            return Err(invalid());
        }
        plan.files_to_write = compute_sync_diff(&source, target).files_to_write;
        let mut blobs = BTreeMap::new();
        for entry in &plan.files_to_write {
            blobs.insert(
                entry.rel_path.clone(),
                self.bytes(&entry.rel_path, entry.byte_size).await?,
            );
        }
        Ok((plan, blobs))
    }
    async fn pull(&mut self, request: Value) -> RpcResult<Value> {
        let frame = MeshFrame::Event(json!({"transfer":self.token,"request":request}));
        self.router
            .route_binary_stream(&self.peer, frame)
            .map_err(mesh_error)?;
        self.next("payload").await
    }
    async fn bytes(&mut self, name: &str, len: u64) -> RpcResult<Vec<u8>> {
        let mut data = vec![];
        while (data.len() as u64) < len {
            let value = self.pull(json!({"name":name,"offset":data.len()})).await?;
            let chunk = hex::decode(value.as_str().ok_or_else(invalid)?).map_err(|_| invalid())?;
            if chunk.is_empty() || chunk.len() > CHUNK || (data.len() + chunk.len()) as u64 > len {
                return Err(invalid());
            }
            data.extend(chunk);
        }
        Ok(data)
    }
}

fn manifest(path: &std::path::Path) -> RpcResult<WorkspaceManifest> {
    build_workspace_manifest(path, &SyncOptions::default()).map_err(internal)
}

#[tokio::test]
async fn relayed_origin_cannot_claim_workspace_lease() {
    let dir = tempfile::tempdir().unwrap();
    let state = GatewayState::open(HitchHomePaths::new(dir.path())).unwrap();
    let local = state.mesh.identity.node_id().clone();
    let route: Route = serde_json::from_value(json!({
        "origin_node_id":"lease-holder", "target_node_id":local,
        "trace_id":"0".repeat(32), "via":"relay", "hop_count":2, "max_hops":2,
        "verified":true
    }))
    .unwrap();
    assert!(!route.is_origin_verified());
    let call = RpcCall::MeshSyncWorkspace(SyncWorkspaceParams {
        source_mount_id: MountId("src".into()),
        target_mount_id: MountId("dst".into()),
        target_node_id: Some(local),
        lease_epoch: 1,
        hashes: Default::default(),
    });
    let id = JsonRpcId::String(Uuid::new_v4().to_string());
    let err = state.receive_transfer(route, &id, call).await.unwrap_err();
    assert_eq!(err.code, 403);
    assert!(err.message.contains("authenticated origin"));
}

// compute_sync_diff expects relative paths from a locally built manifest.
fn invalid_path(name: &str) -> bool {
    name.split('/')
        .any(|part| matches!(part, "" | "." | "..") || part.contains(['\\', ':', '\0']))
}

fn mount(db: &Connection, id: &MountId, node: &NodeId) -> RpcResult<PathBuf> {
    let path: String = db
        .query_row(
            "SELECT local_path FROM project_mounts WHERE mount_id=?1 AND node_id=?2 AND deleted=0",
            params![id.0, node.0],
            |row| row.get(0),
        )
        .map_err(|_| error(404, "Unknown workspace mount"))?;
    Ok(path.into())
}

fn sync_fencing_error(err: SyncError) -> JsonRpcError {
    match err {
        SyncError::ReadOnlyMount { .. } => error(403, "Read-only mount rejects remote sync writes"),
        SyncError::FencingRejected { .. } => error(409, "Missing or stale mount lease"),
        SyncError::Storage(e) => internal(e),
        _ => invalid(),
    }
}

fn local_target_mount(
    storage: &hitchd_storage::Storage,
    mount_id: &MountId,
    local: &NodeId,
) -> RpcResult<PathBuf> {
    let mount = storage
        .get_mount(mount_id)
        .map_err(internal)?
        .ok_or_else(|| error(404, "Unknown workspace mount"))?;
    if mount.node_id != *local {
        return Err(error(404, "Unknown workspace mount"));
    }
    Ok(PathBuf::from(mount.local_path))
}

impl GatewayState {
    pub(super) fn authorize_artifact_peer(&self, route: &Route) -> RpcResult<()> {
        authorize_transfer(route)?;
        self.mesh
            .peers
            .get_peer(&route.origin_node_id)
            .map_err(mesh_error)?
            .ok_or_else(|| error(403, "Unpaired artifact peer"))?;
        Ok(())
    }

    pub(super) fn authorize_artifact_chat(
        &self,
        route: &Route,
        thread: &ThreadId,
        write: bool,
    ) -> RpcResult<()> {
        let scope = chat::prefix(&route.origin_node_id, &route.target_node_id);
        self.authorize_chat(thread, &scope, write).map_err(|err| {
            if err.code == 404 {
                error(403, "Artifact outside caller scope")
            } else {
                err
            }
        })
    }

    fn authorize_artifact_push(&self, route: &Route, meta: &RunArtifact) -> RpcResult<()> {
        self.authorize_artifact_peer(route)?;
        let peer = &route.origin_node_id;
        if &meta.origin_node_id != peer {
            return Err(error(403, "Artifact origin mismatch"));
        }
        let Some(thread) = &meta.thread_id else {
            return Ok(());
        };
        if chat::controller(thread).as_ref() == Some(peer) {
            return self.authorize_artifact_chat(route, thread, true);
        }
        self.authorize_worker_artifact(peer, thread, meta)
    }

    pub(in crate::gateway) fn artifacts(&self) -> RpcResult<ArtifactStore<'_>> {
        ArtifactStore::open(&self.data_dir(), &self.hub.storage).map_err(internal)
    }
    pub(in crate::gateway) async fn transfer(
        &self,
        node: &NodeId,
        call: RpcCall,
    ) -> RpcResult<Value> {
        let route = self.mesh.router.route_to(node).map_err(mesh_error)?;
        if !route.is_direct()
            && self
                .mesh
                .peers
                .get_peer(node)
                .map_err(mesh_error)?
                .is_none()
        {
            return Err(error(403, "Transfer requires a trusted destination"));
        }
        let mut source = None;
        let mut data = vec![];
        match &call {
            RpcCall::MeshPushArtifact(p) => {
                let (meta, bytes) = self
                    .artifacts()?
                    .read_artifact_bytes(&p.artifact.artifact_id)
                    .map_err(|_| error(404, "Missing or corrupt artifact"))?;
                if meta != p.artifact {
                    return Err(invalid());
                }
                data = bytes;
            }
            RpcCall::MeshSyncWorkspace(p) => {
                let db = Connection::open(self.home.state_sqlite()).map_err(internal)?;
                let path = mount(&db, &p.source_mount_id, self.mesh.identity.node_id())?;
                let tree = manifest(&path)?;
                if p.hashes
                    .iter()
                    .any(|(name, hash)| tree.files.get(name).is_none_or(|e| &e.sha256_hex != hash))
                {
                    return Err(error(409, "Source hashes changed"));
                }
                source = Some((path, tree));
            }
            _ => unreachable!(),
        }
        let token = Uuid::new_v4().to_string();
        let mut wire = Transfer::new(&self.mesh.router, node, &token);
        tokio::select! {
            result = self.mesh.request(node, JsonRpcId::String(token.clone()), call) => result,
            result = wire.serve(source.as_ref(),data) => result,
        }
    }

    pub(super) async fn receive_transfer(
        &self,
        route: Route,
        id: &JsonRpcId,
        call: RpcCall,
    ) -> RpcResult<Value> {
        authorize_transfer(&route)?;
        let JsonRpcId::String(token) = id else {
            return Err(invalid());
        };
        Uuid::parse_str(token).map_err(|_| invalid())?;
        let mut wire = Transfer::new(&self.mesh.router, &route.origin_node_id, token);
        let receive = async {
            match call {
                RpcCall::MeshPushArtifact(p) => {
                    self.authorize_artifact_push(&route, &p.artifact)?;
                    if p.artifact.byte_size > 50 * 1024 * 1024 {
                        return Err(invalid());
                    }
                    let data = wire.bytes("", p.artifact.byte_size).await?;
                    // Pairing or the dispatch grant can be revoked during chunked transfer.
                    self.authorize_artifact_push(&route, &p.artifact)?;
                    let mut store=self.artifacts()?;
                    let meta=store.receive_remote_artifact(&p.artifact,&data).map_err(|_|invalid())?;
                    if store.read_artifact_bytes(&meta.artifact_id).map_err(|_|invalid())?.0!=meta {
                        return Err(error(409,"Artifact verification failed"));
                    }
                    encode(meta)
                }
                RpcCall::MeshSyncWorkspace(p) => {
                    let local = self.mesh.identity.node_id().clone();
                    let peer = wire.peer.clone();
                    let validator = StorageFencingValidator::new(&self.hub.storage);
                    let initial_check = FencingCheck::new(p.target_mount_id.clone(), p.lease_epoch)
                        .with_holder_node(peer.clone())
                        .require_lease(true);
                    let path = local_target_mount(&self.hub.storage, &p.target_mount_id, &local)?;
                    validator
                        .validate_fencing(&initial_check)
                        .map_err(sync_fencing_error)?;
                    let target = manifest(&path)?;
                    let (plan, blobs) = wire.patch(&target).await?;
                    let target_files = target.files;
                    let sqlite_path = self.home.state_sqlite();
                    let target_mount_id = p.target_mount_id.clone();
                    let lease_epoch = p.lease_epoch;
                    let changed_paths = tokio::task::spawn_blocking(move || -> RpcResult<Vec<String>> {
                        let mut db = Connection::open_with_flags(
                            &sqlite_path,
                            OpenFlags::SQLITE_OPEN_READ_WRITE,
                        )
                        .map_err(internal)?;
                        db.busy_timeout(Duration::from_secs(5)).map_err(internal)?;
                        let tx = db
                            .transaction_with_behavior(TransactionBehavior::Immediate)
                            .map_err(internal)?;
                        if mount(&tx, &target_mount_id, &local)? != path {
                            return Err(error(409, "Workspace mount changed"));
                        }
                        if manifest(&path)?.files != target_files {
                            return Err(error(409, "Target workspace changed"));
                        }
                        // Live wall-clock check (no frozen with_now_ms) inside Immediate tx
                        // serializes against lease release/switch and prevents TOCTOU write-through.
                        let final_check = FencingCheck::new(target_mount_id, lease_epoch)
                            .with_holder_node(peer)
                            .require_lease(true);
                        let tx_validator = SqliteFencingValidator::new(&tx);
                        apply_workspace_sync(
                            &path,
                            &plan,
                            &blobs,
                            &SyncOptions::default(),
                            Some((&tx_validator, &final_check)),
                        )
                        .map_err(sync_fencing_error)?;
                        tx.commit().map_err(internal)?;
                        let mut changed_paths = plan.files_to_delete;
                        changed_paths.extend(plan.files_to_write.into_iter().map(|e| e.rel_path));
                        Ok(changed_paths)
                    })
                    .await
                    .map_err(internal)??;
                    encode(SyncWorkspaceResult { changed_paths })
                }
                _ => unreachable!(),
            }
        };
        tokio::time::timeout(Duration::from_secs(30), receive)
            .await
            .map_err(|_| error(408, "Transfer timed out"))?
    }
}
