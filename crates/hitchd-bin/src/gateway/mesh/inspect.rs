//! Authenticated Mesh request/response framing for read-only workspace inspection
//! and target-owned mount approvals during cross-device takeover.
use super::*;
use hitchd_mesh::{relay::Route, transport::MeshFrame};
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
                        if route.origin_node_id == expected_peer
                            && (route.is_direct() || route.is_origin_verified()) =>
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
        if !self.bots_enabled || !(route.is_direct() || route.is_origin_verified()) {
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

    pub(in crate::gateway) async fn remote_ensure_takeover_mount(
        &self,
        target_node_id: &NodeId,
        project_id: &ProjectId,
        path: &str,
    ) -> RpcResult<ProjectMount> {
        let request_id = Uuid::new_v4().to_string();
        let mut frames = self.mesh.router.subscribe();
        let frame = MeshFrame::Event(json!({
            "takeover_mount_req": {
                "request_id": request_id,
                "project": {"project_id": project_id},
                "mount": {"project_id": project_id,"node_id":target_node_id,"local_path":path},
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
                        if route.origin_node_id == expected_peer
                            && (route.is_direct() || route.is_origin_verified()) =>
                    {
                        let Some(reply) = value.get("takeover_mount_resp") else {
                            continue;
                        };
                        if reply["request_id"].as_str() != Some(request_id.as_str()) {
                            continue;
                        }
                        if reply["status"] == "pending_remote_approval" {
                            let mut pending = error(409, "pending_remote_approval");
                            pending.data = Some(json!({
                                "remote_proposal_id": reply["remote_proposal_id"],
                                "node_id": expected_peer,
                            }));
                            return Err(pending);
                        }
                        if reply["status"] == "existing_mount" {
                            let id: MountId = serde_json::from_value(reply["mount_id"].clone())
                                .map_err(|_| error(502, "Invalid peer mount ID"))?;
                            if reply["project_id"] != project_id.0 {
                                return Err(error(
                                    409,
                                    "Peer mount belongs to a different project",
                                ));
                            }
                            // Only the peer's fenced OpLog may supply mount attributes.
                            let saved = self
                                .hub
                                .storage
                                .get_mount(&id)
                                .map_err(internal)?
                                .ok_or_else(|| {
                                    error(409, "Peer mount is awaiting sync. Retry approval.")
                                })?;
                            if saved.node_id != expected_peer || &saved.project_id != project_id {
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

    pub(in crate::gateway) fn receive_takeover_mount(self: &Arc<Self>, route: Route, value: Value) {
        if !self.bots_enabled || !(route.is_direct() || route.is_origin_verified()) {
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
            let outcome: RpcResult<Value> = async {
                let mount = &req["mount"];
                let project: ProjectId =
                    serde_json::from_value(req["project"]["project_id"].clone())
                        .map_err(|_| invalid())?;
                let path = mount["local_path"].as_str().ok_or_else(invalid)?;
                if mount["node_id"] != state.mesh.identity.node_id().0
                    || mount["project_id"] != project.0
                    || project.0.trim().is_empty()
                    || project.0.chars().any(char::is_control)
                    || path.trim().is_empty()
                    || path.chars().any(char::is_control)
                {
                    return Err(invalid());
                }
                state.request_local_mount(&peer, project, path).await
            }
            .await;
            let reply = match outcome {
                Ok(mut response) => {
                    response["request_id"] = json!(request_id);
                    response["ok"] = json!(true);
                    json!({"takeover_mount_resp": response})
                }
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
