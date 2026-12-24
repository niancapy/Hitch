//! Transfer requests carry typed metadata only. The recipient pulls content in
//! bounded chunks while the originating RPC is live. No remote path is opened.
use super::*;
use crate::gateway::now_ms;
use hitchd_mesh::{artifacts::ArtifactStore, transport::MeshFrame, workspace_sync::*};
use rusqlite::{Connection, params};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use uuid::Uuid;

const CHUNK: usize = 256 * 1024;

// Route::validate binds a one-hop origin to the authenticated neighbor. Only
// extend this gate to relays once Route::is_origin_verified() is available.
fn authorize_transfer(route: &Route) -> RpcResult<()> {
    let local = route.hop_count == 0 && route.origin_node_id == route.target_node_id;
    if route.via.is_none() && (local || route.hop_count == 1) {
        Ok(())
    } else {
        Err(error(403, "Transfer requires a direct authenticated peer"))
    }
}

struct Transfer<'a> {
    router: &'a MeshRouter,
    peer: &'a NodeId,
    token: &'a str,
    frames: broadcast::Receiver<(Route, MeshFrame)>,
}

impl<'a> Transfer<'a> {
    fn new(router: &'a MeshRouter, peer: &'a NodeId, token: &'a str) -> Self {
        Self {
            router,
            peer,
            token,
            frames: router.subscribe(),
        }
    }
    async fn next(&mut self, field: &str) -> RpcResult<Value> {
        loop {
            let (route, frame) = self
                .frames
                .recv()
                .await
                .map_err(|_| error(502, "Transfer interrupted"))?;
            if route.origin_node_id != *self.peer {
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
    async fn pull(&mut self, request: Value) -> RpcResult<Value> {
        let frame = MeshFrame::Event(json!({"transfer":self.token,"request":request}));
        self.router
            .route_binary_stream(self.peer, frame)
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
    let mut route = state.mesh.router.route_to(&local).unwrap();
    route.origin_node_id = NodeId("lease-holder".into());
    route.via = Some(NodeId("relay".into()));
    route.hop_count = 2;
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
    assert!(err.message.contains("direct authenticated peer"));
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

fn leased_mount(
    db: &Connection,
    p: &SyncWorkspaceParams,
    local: &NodeId,
    origin: &NodeId,
) -> RpcResult<PathBuf> {
    let path: String = db.query_row(
        "SELECT m.local_path FROM project_mounts m JOIN mount_exclusive_leases l USING(mount_id)
         WHERE m.mount_id=?1 AND m.node_id=?2 AND m.deleted=0 AND m.strategy_kind!='read_only'
         AND l.holder_node_id=?3 AND l.lease_epoch=?4 AND l.expires_at_ms>?5",
        params![p.target_mount_id.0, local.0, origin.0, p.lease_epoch, now_ms()],
        |row| row.get(0),
    ).map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => error(409,"Missing or stale mount lease"),
        other => internal(other),
    })?;
    Ok(path.into())
}

impl GatewayState {
    pub(in crate::gateway) fn artifacts(&self) -> RpcResult<ArtifactStore<'_>> {
        ArtifactStore::open(&self.data_dir(), &self.hub.storage).map_err(internal)
    }
    pub(in crate::gateway) async fn transfer(
        &self,
        node: &NodeId,
        call: RpcCall,
    ) -> RpcResult<Value> {
        if self
            .mesh
            .router
            .route_to(node)
            .map_err(mesh_error)?
            .via
            .is_some()
        {
            return Err(error(403, "Transfer requires a direct authenticated peer"));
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
        let serve = async {
            let mut current = String::new();
            loop {
                let mut request = wire.next("request").await?;
                let payload = if let Some(files) = request.get_mut("manifest") {
                    let (_, source) = source.as_ref().ok_or_else(invalid)?;
                    let mut target = WorkspaceManifest::default();
                    target.files = serde_json::from_value(files.take()).map_err(|_| invalid())?;
                    if target.files.keys().any(|k| invalid_path(k)) {
                        return Err(invalid());
                    }
                    encode(compute_sync_diff(source, &target))?
                } else {
                    let name = request["name"].as_str().ok_or_else(invalid)?;
                    if let Some((root, tree)) = &source {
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
                let frame = MeshFrame::Event(json!({"transfer":token,"payload":payload}));
                self.mesh
                    .router
                    .route_binary_stream(node, frame)
                    .map_err(mesh_error)?;
            }
        };
        tokio::select! {
            result = self.mesh.request(node, JsonRpcId::String(token.clone()), call) => result,
            result = serve => result,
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
                    if p.artifact.byte_size > 50 * 1024 * 1024 {
                        return Err(invalid());
                    }
                    let data = wire.bytes("", p.artifact.byte_size).await?;
                    encode(
                        self.artifacts()?
                            .receive_remote_artifact(&p.artifact, &data)
                            .map_err(|_| invalid())?,
                    )
                }
                RpcCall::MeshSyncWorkspace(p) => {
                    let mut db = Connection::open(self.home.state_sqlite()).map_err(internal)?;
                    let local = self.mesh.identity.node_id();
                    let path = leased_mount(&db, &p, local, wire.peer)?;
                    let target = manifest(&path)?;
                    let value = wire.pull(json!({"manifest":target.files})).await?;
                    let mut plan: SyncPlan =
                        serde_json::from_value(value).map_err(|_| invalid())?;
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
                    plan.files_to_write = compute_sync_diff(&source, &target).files_to_write;
                    let mut blobs = BTreeMap::new();
                    for entry in &plan.files_to_write {
                        blobs.insert(
                            entry.rel_path.clone(),
                            wire.bytes(&entry.rel_path, entry.byte_size).await?,
                        );
                    }
                    let tx = db
                        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                        .map_err(internal)?;
                    if leased_mount(&tx, &p, local, wire.peer)? != path {
                        return Err(error(409, "Workspace mount changed"));
                    }
                    if manifest(&path)?.files != target.files {
                        return Err(error(409, "Target workspace changed"));
                    }
                    apply_sync_patch(&path, &plan, &blobs, &SyncOptions::default())
                        .map_err(|_| invalid())?;
                    tx.commit().map_err(internal)?;
                    let mut changed_paths = plan.files_to_delete;
                    changed_paths.extend(plan.files_to_write.into_iter().map(|e| e.rel_path));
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
