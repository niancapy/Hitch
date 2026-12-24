use super::{GatewayState, WorkspaceService, now_ms, workspace::Prompt};
use hitchd_acp::{endpoint::AcpPermissionResolution, probe::DefaultProbeRunner};
use hitchd_protocol::*;
use serde::Serialize;
use serde_json::{Value, json};
use std::path::PathBuf;

pub type RpcResult<T> = Result<T, JsonRpcError>;

pub(super) fn error(code: i32, message: &str) -> JsonRpcError {
    JsonRpcError {
        code,
        message: message.into(),
        data: None,
    }
}

pub(super) fn internal<T>(_: T) -> JsonRpcError {
    error(-32603, "Internal error")
}

pub(super) fn invalid() -> JsonRpcError {
    error(-32602, "Invalid params")
}

pub(super) fn conflict(actual: u64) -> JsonRpcError {
    JsonRpcError {
        data: Some(json!({"actual_revision":actual})),
        ..error(409, "Revision conflict")
    }
}

fn unknown() -> JsonRpcError {
    error(-32601, "Method not found")
}

pub(super) fn encode(value: impl Serialize) -> RpcResult<Value> {
    serde_json::to_value(value).map_err(internal)
}

// M2 socket extensions are local to the gateway until the shared method table includes them.
pub(super) enum Call {
    Standard(RpcCall),
    Create(ThreadCreateParams, Option<PathBuf>),
    Unsubscribe(ThreadId),
}

pub(super) fn parse(mut value: Value, state: &GatewayState) -> RpcResult<Call> {
    if value["jsonrpc"] != "2.0" || !value["method"].is_string() {
        return Err(error(-32600, "Invalid Request"));
    }
    if value["method"] == "thread.unsubscribe" {
        return serde_json::from_value(value["params"]["thread_id"].clone())
            .map(Call::Unsubscribe)
            .map_err(|_| invalid());
    }
    let method =
        serde_json::from_value::<RpcMethod>(value["method"].clone()).map_err(|_| unknown())?;
    if method == RpcMethod::ThreadCreate {
        let path = serde_json::from_value(value["params"]["workspace_path"].clone())
            .map_err(|_| invalid())?;
        let params: ThreadCreateParams =
            serde_json::from_value(value["params"].take()).map_err(|_| invalid())?;
        state.local(&params.target_node_id)?;
        return Ok(Call::Create(params, path));
    }
    if method == RpcMethod::NodeSettingsGet
        && value["params"].is_object()
        && (value["params"]["target_node_id"].is_null() || value["params"]["target_node_id"] == "")
    {
        value["params"]["target_node_id"] = json!(state.registry.config().node_id);
    }
    let call = serde_json::from_value(value).map_err(|_| invalid())?;
    let target = match &call {
        RpcCall::PtyWriteInput(p) => p.target_node_id.as_ref(),
        RpcCall::WorkspaceDiff(p) | RpcCall::ThreadCancel(p) | RpcCall::ThreadRollback(p) => {
            p.target_node_id.as_ref()
        }
        _ => None,
    };
    if let Some(target) = target {
        state.local(target)?;
    }
    // A confirmed paste must fit in one bounded input frame.
    if matches!(&call, RpcCall::PtyWriteInput(p) if p.data.len() > super::pty::MAX_PAYLOAD) {
        return Err(error(429, "PTY input exceeds 256 KiB"));
    }
    Ok(Call::Standard(call))
}

impl GatewayState {
    pub(super) fn local(&self, target: &NodeId) -> RpcResult<()> {
        if target.0 != self.registry.config().node_id {
            return Err(error(404, "Unknown target node"));
        }
        Ok(())
    }

    fn workspace(&self) -> RpcResult<&dyn WorkspaceService> {
        self.workspace
            .as_deref()
            .ok_or_else(|| error(-32001, "Workspace service not mounted"))
    }

    pub(super) async fn dispatch(&self, call: RpcCall) -> RpcResult<Value> {
        match call {
            RpcCall::PrefsUiSurfaceGet(_) => encode(
                self.hub
                    .storage
                    .get_workbench_preferences()
                    .map_err(internal)?,
            ),
            RpcCall::PrefsUiSurfacePut(p) => {
                let prefs = p.prefs;
                let family = &prefs.terminal_font_family;
                if family.trim().is_empty()
                    || family.len() > 256
                    || family.contains(char::is_control)
                    || !(6..=72).contains(&prefs.terminal_font_size)
                    || !(1.0..=3.0).contains(&prefs.terminal_line_height)
                {
                    return Err(invalid());
                }
                let now = now_ms();
                self.hub
                    .storage
                    .put_workbench_preferences(&prefs, &now.to_string(), now)
                    .map_err(internal)?;
                encode(prefs)
            }
            RpcCall::ThreadList(params) => {
                let mut threads = self.hub.storage.list_threads().map_err(internal)?;
                if let Some(project) = params.project_id {
                    threads.retain(|thread| thread.project_id.as_ref() == Some(&project));
                }
                encode(threads)
            }
            RpcCall::InboxResolvePermission(params) => {
                self.local(&params.target_node_id)?;
                let decision = match params.decision {
                    PermissionDecision::AllowOnce => AcpPermissionResolution::AllowOnce,
                    PermissionDecision::AllowAlways => AcpPermissionResolution::AllowAlways,
                    PermissionDecision::RejectOnce => AcpPermissionResolution::RejectOnce {
                        reason: params.reason,
                    },
                    PermissionDecision::CancelTurn => AcpPermissionResolution::CancelTurn,
                    PermissionDecision::RejectAlways => return Err(invalid()),
                };
                self.inbox.resolve(&params.request_id, decision)?;
                Ok(Value::Null)
            }
            RpcCall::NodeSettingsGet(p) => {
                self.local(&p.target_node_id)?;
                encode(self.settings(None)?)
            }
            RpcCall::NodeSettingsPatch(p) => {
                self.local(&p.target_node_id)?;
                encode(self.settings(Some(p))?)
            }
            RpcCall::NodeAgentsProbe(p) => {
                self.local(&p.target_node_id)?;
                let revision = self.registry.config().config_revision;
                let probes = self
                    .registry
                    .probe_all_agents(&DefaultProbeRunner, None)
                    .await;
                let mut cache = self.probes.lock().unwrap();
                if revision == self.registry.config().config_revision {
                    *cache = probes.clone();
                }
                encode(probes)
            }
            RpcCall::NodeBuiltinPiProvidersGet(p) => {
                self.local(&p.target_node_id)?;
                encode(self.providers(None)?)
            }
            RpcCall::NodeBuiltinPiProvidersPut(p) => {
                self.local(&p.target_node_id)?;
                encode(self.providers(Some(p))?)
            }
            RpcCall::ThreadPrompt(p) => {
                encode(self.prompt(p.thread_id, Prompt::Text(p.text)).await?)
            }
            RpcCall::ThreadSteer(p) => {
                self.steer(p).await?;
                Ok(Value::Null)
            }
            RpcCall::ThreadSetModel(p) => encode(self.set_model(p).await?),
            RpcCall::ThreadCancel(p) => {
                self.cancel(p)?;
                Ok(Value::Null)
            }
            RpcCall::InboxList(_) => encode(&*self.inbox.updates.borrow()),
            RpcCall::ThreadRollback(p) => encode(self.workspace()?.rollback(p).await?),
            RpcCall::WorkspaceDiff(p) => encode(self.workspace()?.diff(p).await?),
            RpcCall::WorkspaceSubmitReviewBatch(p) => {
                encode(self.workspace()?.submit_review_batch(p).await?)
            }
            _ => Err(unknown()),
        }
    }
}
