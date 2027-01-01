mod goals;
mod routines;
mod schedule;

use super::{
    GatewayState, RpcResult, now_ms,
    rpc::{error, internal, invalid},
};
use hitchd_protocol::*;
use hitchd_storage::{Result as DbResult, StorageError as DbError};
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

pub(super) use goals::room_id;

fn failure(e: DbError) -> JsonRpcError {
    match e {
        DbError::InvalidPlan => invalid(),
        DbError::Conflict => error(409, "Revision, request or task conflict"),
        DbError::PlanNotFound => error(404, "Planning record not found"),
        _ => internal(e),
    }
}

fn revision(actual: u64, expected: u64) -> DbResult<()> {
    if actual != expected {
        return Err(DbError::Conflict);
    }
    Ok(())
}

fn text(s: &str, max: usize) -> DbResult<()> {
    if s.trim().is_empty() || s.len() > max {
        return Err(DbError::InvalidPlan);
    }
    Ok(())
}

// Manual execution commits the intent first. A crash with no receipt must never re-dispatch.
enum Outcome {
    Reply(Value),
    Run(Box<BotRoutine>, String),
}

impl GatewayState {
    fn planning_view(&self, mut value: Value) -> Value {
        // A new provider key can also occur in older snapshots and cached replies.
        let items = match &mut value {
            Value::Array(rows) => rows.as_mut_slice(),
            item => std::slice::from_mut(item),
        };
        for item in items {
            for field in [
                "goal_md",
                "title",
                "description",
                "linked_task_id",
                "artifact_id",
                "name",
                "prompt",
                "last_error",
            ] {
                if let Some(Value::String(s)) = item.get_mut(field) {
                    *s = self.redactor.redact_str(s);
                }
            }
        }
        value
    }

    fn owner_change(
        &self,
        call: &RpcCall,
        origin: &NodeId,
        apply: impl FnOnce(&Transaction, &str) -> DbResult<Outcome>,
    ) -> RpcResult<(Outcome, bool)> {
        let mut wire = serde_json::to_value(call).map_err(internal)?;
        let key = Uuid::parse_str(wire["params"]["request_id"].as_str().ok_or_else(invalid)?)
            .map_err(|_| invalid())?
            .to_string();
        wire["params"]["request_id"] = json!(key);
        let digest = Sha256::digest(serde_json::to_vec(&wire).map_err(internal)?);
        self.hub
            .storage
            .transaction(|tx| {
                if tx.execute("INSERT OR IGNORE INTO bot_send_requests(origin_node_id,request_id,digest) VALUES(?,?,?)", params![origin.0, key, &digest[..]])? == 0 {
                    let (old, reply) = tx.query_row("SELECT digest,receipt FROM bot_send_requests WHERE origin_node_id=? AND request_id=?", params![origin.0, key], |r| {
                        Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Option<String>>(1)?))
                    })?;
                    if old != digest[..] {
                        return Err(DbError::Conflict);
                    }
                    let reply: RpcResult<Value> =
                        serde_json::from_str(&reply.ok_or(DbError::Conflict)?)?;
                    return Ok(reply.map(|v| (Outcome::Reply(self.planning_view(v)), false)).map_err(|mut e| {
                        e.message = self.redactor.redact_diagnostic(&e.message);
                        e
                    }));
                }
                let mut outcome = apply(tx, &key)?;
                if let Outcome::Reply(v) = &mut outcome {
                    *v = self.planning_view(v.take());
                    store_reply(tx, origin, &key, &Ok(v.clone()))?;
                }
                Ok(Ok((outcome, true)))
            })
            .map_err(failure)?
    }

    fn planning_changed(&self, event: RpcEvent) {
        let frame = hitchd_mesh::transport::MeshFrame::Event(json!({"planning_changed":event}));
        let _ = self.group_updates.send(event);
        if let Ok(peers) = self.mesh.peers.list_peers() {
            for peer in peers {
                let _ = self
                    .mesh
                    .router
                    .route_binary_stream(&peer.peer_node_id, frame.clone());
            }
        }
    }

    pub(super) fn receive_planning_change(&self, source: &NodeId, event: RpcEvent) {
        if !self.bots_enabled || self.require_bot_peer(source).is_err() {
            return;
        }
        let trusted = match &event {
            RpcEvent::GroupGoalUpdated(p) => self.goal_host(&p.group_id).as_ref() == Ok(source),
            RpcEvent::BotRoutineUpdated(p) => self
                .hub
                .storage
                .get_bot(&p.bot_id)
                .ok()
                .flatten()
                .is_some_and(|b| !b.deleted && b.host_node_id == *source),
            _ => false,
        };
        if trusted {
            let _ = self.group_updates.send(event);
        }
    }
}

fn store_reply(
    tx: &Transaction,
    origin: &NodeId,
    key: &str,
    reply: &RpcResult<Value>,
) -> DbResult<()> {
    tx.execute(
        "UPDATE bot_send_requests SET receipt=? WHERE origin_node_id=? AND request_id=?",
        params![serde_json::to_string(reply)?, origin.0, key],
    )?;
    Ok(())
}
