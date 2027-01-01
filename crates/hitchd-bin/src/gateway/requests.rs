//! Bounded, process-local replay for explicit owner request IDs. Each step of
//! send uses the same UUID but a distinct RPC method.
use super::rpc::{self, RpcResult};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, OnceLock},
};
use uuid::Uuid;

pub(super) type Receipt = Arc<OnceLock<RpcResult<Value>>>;

struct Entry {
    id: Uuid,
    method: String,
    digest: [u8; 32],
    receipt: Receipt,
}

#[derive(Default)]
pub(super) struct Requests(Mutex<VecDeque<Entry>>);

impl Requests {
    pub(super) fn begin(&self, request: &Value) -> Result<Receipt, RpcResult<Value>> {
        let Some(key) = request["request_id"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
        else {
            return Err(Err(rpc::invalid()));
        };
        let method = request["method"].as_str().unwrap_or("");
        if !matches!(
            method,
            "thread.create"
                | "thread.prompt"
                | "thread.set_model"
                | "thread.steer"
                | "thread.cancel"
                | "thread.delete"
                | "pty.spawn"
                | "pty.kill"
                | "pty.remove"
                | "orchestrator.hold_set"
                | "orchestrator.gate_resolve"
                | "orchestrator.task_cancel"
                | "hosts.advertise_link_create"
                | "workspace.handoff"
                | "project.upsert"
                | "project.delete"
                | "mount.upsert"
                | "mount.delete"
                | "mount.lease_acquire"
                | "mount.lease_renew"
                | "mount.lease_release"
                | "mesh.sync_workspace"
        ) {
            return Err(Err(rpc::invalid()));
        }
        let digest: [u8; 32] = Sha256::digest(request["params"].to_string()).into();
        let mut entries = self.0.lock().unwrap();
        if let Some(e) = entries.iter().find(|e| e.id == key && e.method == method) {
            if e.digest != digest {
                return Err(Err(rpc::error(
                    409,
                    "Request ID reused with different parameters",
                )));
            }
            return Err(e.receipt.get().cloned().unwrap_or_else(|| {
                Err(rpc::error(409, "Request in progress or outcome unknown"))
            }));
        }
        if entries.len() == 256 {
            let Some(index) = entries
                .iter()
                .position(|e| Arc::strong_count(&e.receipt) == 1)
            else {
                return Err(Err(rpc::error(429, "Too many concurrent requests")));
            };
            entries.remove(index);
        }
        let receipt = Receipt::default();
        entries.push_back(Entry {
            id: key,
            method: method.into(),
            digest,
            receipt: receipt.clone(),
        });
        Ok(receipt)
    }
}

pub(super) fn finish(receipt: Option<Receipt>, result: &RpcResult<Value>) {
    if let Some(receipt) = receipt {
        let replay = match result {
            Ok(value) if value.to_string().len() > 128 * 1024 => {
                Err(rpc::error(409, "Result too large for replay"))
            }
            _ => result.clone(),
        };
        let _ = receipt.set(replay);
    }
}

#[test]
fn concurrent_or_conflicting_write_never_reexecutes() {
    let requests = Requests::default();
    let mut req = serde_json::json!({"request_id":Uuid::new_v4().to_string(),"method":"pty.spawn","params":{"cwd":"first"}});
    let receipt = requests.begin(&req).unwrap();
    assert_eq!(requests.begin(&req).unwrap_err().unwrap_err().code, 409);
    finish(Some(receipt), &Ok(serde_json::json!({"pty_id":"one"})));
    assert_eq!(requests.begin(&req).unwrap_err().unwrap()["pty_id"], "one");
    req["params"]["cwd"] = Value::from("different");
    assert_eq!(requests.begin(&req).unwrap_err().unwrap_err().code, 409);
}
