//! Worker turns outlive the mesh RPC deadline. Scope each exchange to a verified
//! peer, connection epoch and fresh token. Only Arena round-trips an isolated tree.
use super::*;
use crate::gateway::mesh::{mesh_error, transfer::Transfer};
use hitchd_mesh::{relay::Route, transport::MeshFrame, workspace_sync::*};
use serde_json::Value;
use std::time::Duration;
use tokio::time::timeout;
use uuid::Uuid;

#[cfg(test)]
mod tests;

struct RemoteRun<'a> {
    state: &'a GatewayState,
    peer: &'a NodeId,
    token: String,
}

impl Drop for RemoteRun<'_> {
    fn drop(&mut self) {
        let frame = MeshFrame::Event(json!({"transfer":self.token,"finish":true}));
        if self
            .state
            .mesh
            .router
            .route_binary_stream(self.peer, frame)
            .is_err()
        {
            eprintln!("hitchd: worker link closed during cleanup");
        }
    }
}

fn allowed(path: &str) -> bool {
    !path
        .split('/')
        .any(|s| s.to_ascii_lowercase().starts_with(".env"))
}

pub(super) fn snapshot(root: &Path) -> RpcResult<WorkspaceManifest> {
    let mut tree = build_workspace_manifest(root, &SyncOptions::default()).map_err(internal)?;
    tree.files.retain(|name, _| allowed(name));
    Ok(tree)
}

async fn receive_tree(wire: &mut Transfer, root: &Path, base: &WorkspaceManifest) -> RpcResult<()> {
    let (plan, blobs) = timeout(Duration::from_secs(30), wire.patch(base))
        .await
        .map_err(|_| error(408, "Worker sync timeout"))??;
    if plan.files_to_write.iter().any(|f| !allowed(&f.rel_path))
        || snapshot(root)?.files != base.files
    {
        return Err(error(409, "Candidate tree changed"));
    }
    apply_sync_patch(root, &plan, &blobs, &SyncOptions::default()).map_err(internal)?;
    Ok(())
}

pub(in crate::gateway) struct RemoteBotAuth {
    pub bot_id: BotId,
    pub bot_token: BotCapabilityToken,
    pub requested_profile: Option<String>,
}

impl GatewayState {
    pub(in crate::gateway) async fn remote_turn(
        &self,
        peer: &NodeId,
        launch: Launch,
        arena: Option<&Path>,
        bot_auth: Option<RemoteBotAuth>,
    ) -> RpcResult<(AcpTurnResult, AttemptReport)> {
        let router = &self.mesh.router;
        let (_, mut link) = self.mesh.link(peer)?;
        let run = RemoteRun {
            state: self,
            peer,
            token: Uuid::new_v4().to_string(),
        };
        let source = arena
            .map(|p| snapshot(p).map(|tree| (p.to_owned(), tree)))
            .transpose()?;
        let mut outgoing = Transfer::new(router, peer, &run.token);
        let mut incoming = Transfer::new(router, peer, &run.token);
        let mut payload = json!({
            "transfer": run.token,
            "worker": launch,
            "arena": arena.is_some(),
        });
        if let Some(auth) = bot_auth {
            payload["bot_id"] = json!(auth.bot_id);
            payload["bot_token"] = json!(auth.bot_token);
            if let Some(profile) = auth.requested_profile {
                payload["requested_profile"] = json!(profile);
            }
        }
        router
            .route_binary_stream(peer, MeshFrame::Event(payload))
            .map_err(mesh_error)?;
        let early_outcome = tokio::select! {
            _ = link.changed() => return Err(error(502,"Worker disconnected")),
            msg = timeout(Duration::from_secs(30), incoming.next_any(&["ready", "outcome"])) => {
                let (field, val) = msg.map_err(|_|error(408,"Peer did not accept worker"))??;
                if field == "outcome" {
                    Some(val)
                } else {
                    None
                }
            }
        };
        let response = if let Some(val) = early_outcome {
            val
        } else {
            tokio::select! {
                _ = link.changed() => return Err(error(502,"Worker disconnected")),
                Err(err) = outgoing.serve(source.as_ref(),Vec::new()), if source.is_some() => return Err(err),
                response = timeout(Duration::from_secs(3600),incoming.next("outcome")) => response.map_err(|_|error(408,"Remote worker timeout"))??,
            }
        };
        if response["failed"] == true {
            let code = response["error_code"].as_i64().unwrap_or(502) as i32;
            let msg = response["error"]
                .as_str()
                .unwrap_or("Remote worker exchange failed");
            return Err(error(code, msg));
        }
        let quota: NodeQuotaSummary =
            serde_json::from_value(response["quota"].clone()).map_err(|_| invalid())?;
        if quota.node_id != *peer
            || quota.budget.node_id != *peer
            || quota.cooldowns.iter().any(|c| c.node_id != *peer)
        {
            return Err(invalid());
        }
        if response["quota_changed"] == true {
            let _ = self.quota_updates.send(quota);
        }
        let result = &response["result"];
        let stop_reason = match result["stop_reason"].as_str() {
            Some("end_turn" | "max_tokens") => {
                if let Some((root, base)) = source {
                    receive_tree(&mut incoming, &root, &base).await?;
                }
                if result["stop_reason"] == "end_turn" {
                    AcpStopReason::EndTurn
                } else {
                    AcpStopReason::MaxTokens
                }
            }
            Some("quota_exhausted") => AcpStopReason::QuotaExhausted {
                reset_at_ms: result["reset_at_ms"].as_i64(),
                reason: result["reason"].as_str().ok_or_else(invalid)?.into(),
            },
            Some("cancelled") => AcpStopReason::Cancelled,
            Some("error") => AcpStopReason::Error {
                message: result["message"].as_str().ok_or_else(invalid)?.into(),
            },
            _ => AcpStopReason::Error {
                message: "Remote worker failed".into(),
            },
        };
        let changes = match response.get("changes") {
            Some(value) => serde_json::from_value(value.clone()).map_err(|_| invalid())?,
            None => AttemptReport::default(),
        };
        Ok((
            AcpTurnResult {
                stop_reason,
                final_text: result["final_text"].as_str().unwrap_or_default().to_owned(),
            },
            changes,
        ))
    }

    pub(in crate::gateway) fn receive_worker(self: &Arc<Self>, route: Route, mut value: Value) {
        if !(route.is_direct() || route.is_origin_verified()) {
            return;
        }
        let peer = route.origin_node_id;
        let Some(token) = value["transfer"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .map(|u| u.to_string())
        else {
            return;
        };
        let Ok(launch) = serde_json::from_value::<Launch>(value["worker"].take()) else {
            return;
        };
        let arena = value["arena"] == true;
        let bot_token = value.get("bot_token").filter(|v| !v.is_null()).cloned();
        let raw_bot_id = value.get("bot_id").filter(|v| !v.is_null()).cloned();
        let requested_profile = value["requested_profile"].as_str().map(str::to_owned);
        if raw_bot_id.is_some() || bot_token.is_some() {
            let expected_bot_id = match raw_bot_id {
                Some(raw) => serde_json::from_value::<BotId>(raw).ok().map(Some),
                None => Some(None),
            };
            let valid = match (expected_bot_id, bot_token) {
                (Some(expected_bot), Some(raw_tok)) => {
                    serde_json::from_value::<BotCapabilityToken>(raw_tok)
                        .ok()
                        .is_some_and(|tok| {
                            self.verify_incoming_bot_token_from(
                                &peer,
                                expected_bot.as_ref(),
                                &tok,
                                requested_profile.as_deref(),
                            )
                            .is_ok()
                        })
                }
                _ => false,
            };
            if !valid {
                let failure = MeshFrame::Event(json!({
                    "transfer": token,
                    "outcome": {"failed": true, "error_code": 403, "error": "Invalid or unauthorized bot capability token"}
                }));
                let _ = self.mesh.router.route_binary_stream(&peer, failure);
                return;
            }
        }
        let Ok((_, mut link)) = self.mesh.link(&peer) else {
            return;
        };
        let state = self.clone();
        let router = self.mesh.router.clone();
        let mut cancel = Transfer::new(&router, &peer, &token);
        tokio::spawn(async move {
            let mut wire = Transfer::new(&router, &peer, &token);
            let execute = async {
                router
                    .route_binary_stream(
                        &peer,
                        MeshFrame::Event(json!({"transfer":token,"ready":true})),
                    )
                    .map_err(mesh_error)?;
                let initial = state.quota_summary()?;
                let dir = tempfile::tempdir();
                let result = async {
                    let root = dir.as_ref().map_err(internal)?.path();
                    state
                        .registry
                        .ensure_enabled(&launch.adapter)
                        .map_err(disabled)?;
                    state.check_quota(&launch.adapter)?;
                    if arena {
                        receive_tree(&mut wire, root, &WorkspaceManifest::default()).await?;
                    }
                    state
                        .local_turn(
                            launch,
                            root,
                            true,
                            Arc::new(WorkerPermission(None)),
                            &mut None,
                        )
                        .await
                }
                .await;
                let mut changes = AttemptReport::default();
                let (kind, _, payload) = runtime::terminal(result.map(|(turn, report)| {
                    changes = report;
                    turn
                }));
                let quota = state.quota_summary()?;
                let outcome = json!({"quota_changed":quota!=initial,"quota":quota,
                    "changes":state.redactor.redact_json(&json!(changes)),
                    "result":state.redactor.redact_json(&payload)});
                router
                    .route_binary_stream(
                        &peer,
                        MeshFrame::Event(json!({"transfer":token,"outcome":outcome})),
                    )
                    .map_err(mesh_error)?;
                if arena && kind == ThreadEventKind::TurnCompleted {
                    let root = dir.as_ref().map_err(internal)?.path();
                    let source = (root.to_owned(), snapshot(root)?);
                    wire.serve(Some(&source), Vec::new()).await?;
                }
                Ok::<_, JsonRpcError>(())
            };
            tokio::select! {
                _ = link.changed() => {},
                _ = cancel.next("finish") => {},
                result = timeout(Duration::from_secs(3600), execute) => {
                    if !matches!(result, Ok(Ok(()))) {
                        eprintln!("hitchd: remote worker exchange interrupted");
                        let failure = MeshFrame::Event(json!({"transfer":token,"outcome":{"failed":true}}));
                        if router.route_binary_stream(&peer, failure).is_err() {
                            eprintln!("hitchd: unable to deliver worker failure");
                        }
                    }
                }
            }
        });
    }
}
