//! Authenticated Mesh request/response framing for read-only workspace inspection
//! and authoritative remote mount registration during human-approved takeover.
use super::*;
use hitchd_mesh::{relay::Route, transport::MeshFrame};
use hitchd_protocol::{
    MountUpsertParams, ProjectMount, ProjectUpsertParams, WORKSPACE_INSPECTION_MAX_JSON_BYTES,
    WorkspaceInspectionSummary,
};
use serde_json::json;
use std::sync::Arc;
use tokio::time::timeout;
use uuid::Uuid;

const REMOTE_INSPECT_TIMEOUT: Duration = Duration::from_secs(15);

impl GatewayState {
    pub(in crate::gateway) async fn remote_inspect_candidate(
        &self,
        target_node_id: &NodeId,
        path: &str,
    ) -> RpcResult<WorkspaceInspectionSummary> {
        let request_id = Uuid::new_v4().to_string();
        let mut frames = self.mesh.router.subscribe();
        let frame = MeshFrame::Event(json!({
            "inspect_req": {
                "request_id": request_id,
                "path": path,
            }
        }));
        self.mesh
            .router
            .route_binary_stream(target_node_id, frame)
            .map_err(mesh_error)?;
        let expected_peer = target_node_id.clone();
        timeout(REMOTE_INSPECT_TIMEOUT, async move {
            loop {
                match frames.recv().await {
                    Ok((route, MeshFrame::Event(value)))
                        if route.origin_node_id == expected_peer =>
                    {
                        let Some(reply) = value.get("inspect_resp") else {
                            continue;
                        };
                        if reply["request_id"].as_str() != Some(request_id.as_str()) {
                            continue;
                        }
                        if reply["ok"] == true {
                            let mut summary: WorkspaceInspectionSummary =
                                serde_json::from_value(reply["summary"].clone())
                                    .map_err(internal)?;
                            if summary.node_id != expected_peer {
                                return Err(error(502, "Mismatched remote inspection node_id"));
                            }
                            summary.enforce_json_budget(WORKSPACE_INSPECTION_MAX_JSON_BYTES);
                            return Ok(summary);
                        }
                        let err: JsonRpcError = serde_json::from_value(reply["error"].clone())
                            .unwrap_or_else(|_| error(502, "Remote workspace inspection failed"));
                        return Err(err);
                    }
                    Ok(_) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        return Err(error(502, "Mesh router closed"));
                    }
                }
            }
        })
        .await
        .map_err(|_| error(408, "Remote workspace inspection timed out"))?
    }

    pub(in crate::gateway) fn receive_workspace_inspect(
        self: &Arc<Self>,
        route: Route,
        value: Value,
    ) {
        if !(route.is_direct() || route.is_origin_verified()) {
            return;
        }
        let Some(req) = value.get("inspect_req") else {
            return;
        };
        let Some(request_id) = req["request_id"].as_str().map(str::to_owned) else {
            return;
        };
        let path = req["path"].as_str().map(str::to_owned);
        let peer = route.origin_node_id;
        let state = self.clone();
        tokio::spawn(async move {
            let outcome = match path {
                Some(path) => state.inspect_candidate_local(&path).await,
                None => Err(invalid()),
            };
            let reply = match outcome {
                Ok(summary) => json!({
                    "inspect_resp": {
                        "request_id": request_id,
                        "ok": true,
                        "summary": summary,
                    }
                }),
                Err(err) => json!({
                    "inspect_resp": {
                        "request_id": request_id,
                        "ok": false,
                        "error": err,
                    }
                }),
            };
            let _ = state
                .mesh
                .router
                .route_binary_stream(&peer, MeshFrame::Event(reply));
        });
    }

    /// Requests the owning peer node to authoritatively register a local directory mount for a
    /// human-approved cross-device takeover (preserving per-node mount ownership fencing).
    pub(in crate::gateway) async fn remote_ensure_takeover_mount(
        &self,
        target_node_id: &NodeId,
        project: &ProjectUpsertParams,
        mount: &MountUpsertParams,
    ) -> RpcResult<ProjectMount> {
        let request_id = Uuid::new_v4().to_string();
        let mut frames = self.mesh.router.subscribe();
        let frame = MeshFrame::Event(json!({
            "takeover_mount_req": {
                "request_id": request_id,
                "project": project,
                "mount": mount,
            }
        }));
        self.mesh
            .router
            .route_binary_stream(target_node_id, frame)
            .map_err(mesh_error)?;
        let expected_peer = target_node_id.clone();
        let expected_mount_id = mount.mount_id.clone();
        timeout(REMOTE_INSPECT_TIMEOUT, async move {
            loop {
                match frames.recv().await {
                    Ok((route, MeshFrame::Event(value)))
                        if route.origin_node_id == expected_peer =>
                    {
                        let Some(reply) = value.get("takeover_mount_resp") else {
                            continue;
                        };
                        if reply["request_id"].as_str() != Some(request_id.as_str()) {
                            continue;
                        }
                        if reply["ok"] == true {
                            let saved: ProjectMount =
                                serde_json::from_value(reply["mount"].clone())
                                    .map_err(internal)?;
                            if saved.node_id != expected_peer
                                || saved.mount_id != expected_mount_id
                            {
                                return Err(error(502, "Mismatched remote takeover mount"));
                            }
                            return Ok(saved);
                        }
                        let err: JsonRpcError = serde_json::from_value(reply["error"].clone())
                            .unwrap_or_else(|_| {
                                error(502, "Remote takeover mount registration failed")
                            });
                        return Err(err);
                    }
                    Ok(_) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        return Err(error(502, "Mesh router closed"));
                    }
                }
            }
        })
        .await
        .map_err(|_| error(408, "Remote takeover mount registration timed out"))?
    }

    pub(in crate::gateway) fn receive_takeover_mount(
        self: &Arc<Self>,
        route: Route,
        value: Value,
    ) {
        if !(route.is_direct() || route.is_origin_verified()) {
            return;
        }
        let Some(req) = value.get("takeover_mount_req") else {
            return;
        };
        let Some(request_id) = req["request_id"].as_str().map(str::to_owned) else {
            return;
        };
        let peer = route.origin_node_id;
        let state = self.clone();
        let req = req.clone();
        tokio::spawn(async move {
            let outcome: RpcResult<ProjectMount> = async {
                let project: ProjectUpsertParams =
                    serde_json::from_value(req["project"].clone()).map_err(|_| invalid())?;
                let mount: MountUpsertParams =
                    serde_json::from_value(req["mount"].clone()).map_err(|_| invalid())?;
                if mount.node_id != *state.mesh.identity.node_id()
                    || mount.project_id != project.project_id
                    || mount.mount_id.0.trim().is_empty()
                    || project.project_id.0.trim().is_empty()
                    || project.name.trim().is_empty()
                    || mount.local_path.trim().is_empty()
                    || mount.local_path.contains('\0')
                {
                    return Err(invalid());
                }
                // Verify target directory exists on this node before accepting the mount.
                let path_check = mount.local_path.clone();
                let is_valid_dir = tokio::task::spawn_blocking(move || {
                    std::fs::canonicalize(&path_check)
                        .and_then(std::fs::metadata)
                        .is_ok_and(|m| m.is_dir())
                })
                .await
                .map_err(internal)?;
                if !is_valid_dir {
                    return Err(error(404, "Target mount directory does not exist on peer"));
                }

                if state
                    .hub
                    .storage
                    .get_project(&project.project_id)
                    .map_err(internal)?
                    .is_none()
                {
                    let max_auto_cycles = if project.max_auto_cycles == 0 {
                        3
                    } else {
                        project.max_auto_cycles
                    };
                    state.record_and_broadcast_op(
                        "project",
                        &project.project_id.0,
                        "upsert",
                        json!({
                            "name": project.name,
                            "conventions_path": project.conventions_path,
                            "max_auto_cycles": max_auto_cycles,
                            "verify_commands": project.verify_commands,
                        }),
                    )?;
                }
                state.record_and_broadcast_op(
                    "mount",
                    &mount.mount_id.0,
                    "upsert",
                    json!({
                        "project_id": mount.project_id,
                        "node_id": mount.node_id,
                        "role": mount.role,
                        "local_path": mount.local_path,
                        "strategy_kind": mount.strategy_kind,
                        "worktree_include": mount.worktree_include,
                        "setup_commands": mount.setup_commands,
                        "verify_commands": mount.verify_commands,
                    }),
                )?;
                state
                    .hub
                    .storage
                    .get_mount(&mount.mount_id)
                    .map_err(internal)?
                    .ok_or_else(|| error(500, "Failed to load persisted peer mount"))
            }
            .await;
            let reply = match outcome {
                Ok(saved) => json!({
                    "takeover_mount_resp": {
                        "request_id": request_id,
                        "ok": true,
                        "mount": saved,
                    }
                }),
                Err(err) => json!({
                    "takeover_mount_resp": {
                        "request_id": request_id,
                        "ok": false,
                        "error": err,
                    }
                }),
            };
            let _ = state
                .mesh
                .router
                .route_binary_stream(&peer, MeshFrame::Event(reply));
        });
    }
}
