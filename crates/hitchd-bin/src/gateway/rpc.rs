use super::GatewayState;
use async_trait::async_trait;
use hitchd_acp::{endpoint::AcpPermissionResolution, probe::DefaultProbeRunner};
use hitchd_protocol::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub type RpcResult<T> = Result<T, JsonRpcError>;

#[async_trait]
pub trait WorkspaceService: Send + Sync {
    async fn rollback(&self, params: ThreadTurnParams) -> RpcResult<TurnCheckpoint>;
    async fn diff(&self, params: ThreadTurnParams) -> RpcResult<Vec<DiffFile>>;
    async fn submit_review_batch(&self, params: ReviewBatchSubmission) -> RpcResult<TurnId>;
}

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

fn encode(value: impl Serialize) -> RpcResult<Value> {
    serde_json::to_value(value).map_err(internal)
}

// Wave 1 extensions stay local until the shared method table includes them.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct List {
    project_id: Option<ProjectId>,
}

#[derive(Deserialize)]
pub(super) struct Resolve {
    target_node_id: NodeId,
    request_id: String,
    decision: String,
    reason: Option<String>,
}

pub(super) enum Call {
    List(List),
    Resolve(Resolve),
    Protocol(RpcCall),
}

pub(super) fn parse(mut value: Value, state: &GatewayState) -> RpcResult<Call> {
    if value["jsonrpc"] != "2.0" || !value["method"].is_string() {
        return Err(error(-32600, "Invalid Request"));
    }
    let method = value["method"].as_str().unwrap();
    match method {
        "thread.list" => {
            return serde_json::from_value(value["params"].take())
                .map(Call::List)
                .map_err(|_| invalid());
        }
        "inbox.resolve_permission" => {
            return serde_json::from_value(value["params"].take())
                .map(Call::Resolve)
                .map_err(|_| invalid());
        }
        "node.settings_get"
            if value["params"].is_object()
                && (value["params"]["target_node_id"].is_null()
                    || value["params"]["target_node_id"] == "") =>
        {
            value["params"]["target_node_id"] = json!(state.registry.config().node_id);
        }
        _ => {
            serde_json::from_value::<RpcMethod>(value["method"].clone()).map_err(|_| unknown())?;
        }
    }
    serde_json::from_value(value)
        .map(Call::Protocol)
        .map_err(|_| invalid())
}

impl GatewayState {
    fn local(&self, target: &NodeId) -> RpcResult<()> {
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

    pub(super) async fn dispatch(&self, request: Call) -> RpcResult<Value> {
        let call = match request {
            Call::List(params) => {
                let mut threads = self.hub.storage.list_threads().map_err(internal)?;
                if let Some(project) = params.project_id {
                    threads.retain(|thread| thread.project_id.as_ref() == Some(&project));
                }
                return encode(threads);
            }
            Call::Resolve(params) => {
                self.local(&params.target_node_id)?;
                let decision = match params.decision.as_str() {
                    "allow_once" => AcpPermissionResolution::AllowOnce,
                    "allow_always" => AcpPermissionResolution::AllowAlways,
                    "reject_once" => AcpPermissionResolution::RejectOnce {
                        reason: params.reason,
                    },
                    "cancel_turn" => AcpPermissionResolution::CancelTurn,
                    _ => return Err(invalid()),
                };
                self.inbox.resolve(&params.request_id, decision)?;
                return Ok(Value::Null);
            }
            Call::Protocol(call) => call,
        };
        match call {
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
            RpcCall::ThreadCreate(p) => {
                self.local(&p.target_node_id)?;
                encode(self.create(p)?)
            }
            RpcCall::ThreadPrompt(p) => encode(self.prompt(p).await?),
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
