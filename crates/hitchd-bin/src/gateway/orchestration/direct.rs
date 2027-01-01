//! Direct parents own task graphs. The execution node owns the dispatch and the process.
mod delivery;
mod execution;
mod feedback;
mod gates;
mod scheduler;
mod tools;

use super::*;
use crate::gateway::{
    mesh::{chat, mesh_error},
    rpc::encode,
};
use hitchd_acp::tool_broker::{BotToolBroker, BotToolHandler};
use hitchd_orchestrator::{CallerScope, sanitize_task_report, worker_mcp};
use hitchd_storage::Result as DbResult;
use rusqlite::{OptionalExtension, Transaction, params};
pub(in crate::gateway) use scheduler::Scheduler;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::Duration;
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Spec {
    parent_host: NodeId,
    parent: ThreadId,
    project: Option<ProjectId>,
    task_id: String,
    node: NodeId,
    mount: Option<MountId>,
    strategy: Option<WorkspaceStrategyKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivery_mode: Option<WorkerDeliveryMode>,
    profile: Option<ProfileId>,
    adapter: AdapterKind,
    model: Option<String>,
    effort: Option<String>,
    budget: Option<f64>,
    prompt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Order {
    spec: Spec,
    attempt: u32,
}

pub(in crate::gateway) fn digest(value: impl Serialize) -> String {
    hex::encode(Sha256::digest(
        serde_json::to_vec(&value).expect("serializable dispatch"),
    ))
}

impl Order {
    fn id(&self) -> String {
        let s = &self.spec;
        digest((&s.parent_host, &s.parent, &s.task_id, self.attempt))
    }

    fn run(&self) -> WorkerRunId {
        WorkerRunId(format!("run-{}", self.id()))
    }

    fn queued(&self, tx: &Transaction, remote_execution: bool) -> DbResult<()> {
        let s = &self.spec;
        tx.execute(
            "INSERT INTO worker_runs(run_id,parent_thread_id,thread_id,profile_id,node_id,adapter_json,depth,status,created_at_ms,updated_at_ms)
            VALUES(?1,?2,?3,?4,?5,?6,1,'queued',?7,?7)",
            params![
                self.run().0,
                (!remote_execution).then_some(&s.parent.0),
                self.id(),
                s.profile.as_ref().map(|v| &v.0),
                s.node.0,
                serde_json::to_string(&s.adapter)?,
                now_ms()
            ],
        )?;
        let peer = if remote_execution {
            &s.parent_host
        } else {
            &s.node
        };
        let controller = chat::controller(&s.parent);
        tx.execute(
            "INSERT INTO worker_scopes(run_id,mount_id,peer,controller) VALUES(?1,?2,?3,?4)",
            params![
                self.run().0,
                s.mount.as_ref().map(|m| &m.0),
                peer.0,
                controller.map(|n| n.0)
            ],
        )?;
        Ok(())
    }
}

fn validate(ok: bool) -> DbResult<()> {
    if !ok {
        return Err(rusqlite::Error::InvalidQuery.into());
    }
    Ok(())
}

fn task(row: &rusqlite::Row<'_>) -> DbResult<OrchestrationTask> {
    let spec: Spec = serde_json::from_str(&row.get::<_, String>(0)?)?;
    Ok(OrchestrationTask {
        parent_thread_id: spec.parent,
        adapter: spec.adapter,
        pending_gate: row
            .get::<_, Option<String>>(10)?
            .map(|s| serde_json::from_str(&s))
            .transpose()?,
        last_answer: row.get(11)?,
        summary: row.get(12)?,
        delivery_mode: spec.delivery_mode.unwrap_or_default(),
        delivery: row
            .get::<_, Option<String>>(13)?
            .map(|s| serde_json::from_str(&s))
            .transpose()?,
        previous_deliveries: serde_json::from_str(&row.get::<_, String>(14)?)?,
        task_id: spec.task_id,
        node_id: spec.node,
        target_mount_id: spec.mount,
        deps: serde_json::from_str(&row.get::<_, String>(1)?)?,
        dispatch_id: row.get(2)?,
        run_id: WorkerRunId(row.get(3)?),
        status: serde_json::from_value(Value::String(row.get(4)?))?,
        reason: row.get(5)?,
        attempt: row.get(6)?,
        failure_streak: row.get(7)?,
        circuit_broken: row.get(8)?,
        reachability: serde_json::from_value(Value::String(row.get(9)?))?,
    })
}

const TASKS: &str = "SELECT spec,deps_json,dispatch_id,run_id,status,reason,attempt,failure_streak,circuit_broken,reachability,
    (SELECT card FROM worker_gates g WHERE g.run_id=t.run_id AND answer IS NULL AND t.status='dispatched' AND t.reachability<>'unverifiable'),
    (SELECT answer FROM worker_gates g WHERE g.run_id=t.run_id AND answer IS NOT NULL ORDER BY rowid DESC LIMIT 1),
    coalesce((SELECT json_extract(report_json,'$.summary') FROM worker_runs r WHERE r.run_id=t.run_id),''),
    (SELECT delivery FROM worker_deliveries d WHERE d.run_id=t.run_id),
    (SELECT json_group_array(json(delivery)) FROM worker_deliveries d WHERE d.parent_thread_id=t.parent_thread_id AND d.task_id=t.task_id AND d.run_id<>t.run_id)
    FROM orchestration_tasks t WHERE parent_thread_id=?1";

fn refresh_dependencies(tx: &Transaction, parent: &ThreadId) -> DbResult<()> {
    tx.execute("UPDATE orchestration_tasks AS t SET status='ready',reason=NULL
        WHERE t.parent_thread_id=?1 AND t.status='blocked'
        AND NOT EXISTS(SELECT 1 FROM json_each(t.deps_json) d LEFT JOIN orchestration_tasks p
        ON p.task_id=d.value AND p.parent_thread_id=t.parent_thread_id WHERE p.status IS NOT 'succeeded')", [&parent.0])?;
    tx.execute("UPDATE orchestration_tasks AS t SET reason=coalesce(
        (SELECT 'dependency '||p.task_id||' '||CASE WHEN p.circuit_broken THEN 'circuit_broken' ELSE p.status END
        FROM json_each(t.deps_json) d JOIN orchestration_tasks p ON p.task_id=d.value AND p.parent_thread_id=t.parent_thread_id
        WHERE p.status IN ('failed','cancelled') OR p.circuit_broken LIMIT 1),'waiting for dependencies')
        WHERE t.parent_thread_id=?1 AND t.status='blocked'", [&parent.0])?;
    Ok(())
}

#[derive(Clone, Debug)]
pub(in crate::gateway) enum PanelChange {
    Updated(OrchestratorUpdatedNotification),
    Resync(NodeId),
}

impl GatewayState {
    pub(in crate::gateway) fn resync_worker_panels(&self, peer: &NodeId) -> RpcResult<()> {
        let prefix = chat::prefix(peer, self.mesh.identity.node_id());
        let parents = self.db(|tx| {
            let mut stmt = tx.prepare(
                "SELECT parent_thread_id FROM orchestration_tasks
                 WHERE substr(parent_thread_id,1,length(?1))=?1
                 UNION SELECT parent_thread_id FROM parent_wakeup_batches
                 WHERE batch_id='' AND substr(parent_thread_id,1,length(?1))=?1",
            )?;
            Ok(stmt
                .query_map([prefix], |r| Ok(ThreadId(r.get(0)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        })?;
        for parent in parents {
            if self.authorize_parent(&parent).is_ok() {
                self.send_panel_hint(peer, &parent);
            }
        }
        Ok(())
    }

    fn send_panel_hint(&self, peer: &NodeId, parent: &ThreadId) {
        let _ = self.mesh.router.route_binary_stream(
            peer,
            hitchd_mesh::transport::MeshFrame::Event(json!({"orchestrator_updated":parent})),
        );
    }

    fn panel_changed(&self, parent: &ThreadId) {
        if self.authorize_parent(parent).is_err() {
            return;
        }
        self.linked_goals_changed(parent);
        let event = OrchestratorUpdatedNotification {
            parent_thread_id: parent.clone(),
            origin_node_id: self.mesh.identity.node_id().clone(),
        };
        if let Some(peer) = chat::controller(parent) {
            self.send_panel_hint(&peer, parent);
        }
        let _ = self.dispatch.updates.send(PanelChange::Updated(event));
    }

    fn db<T>(&self, apply: impl FnOnce(&Transaction) -> DbResult<T>) -> RpcResult<T> {
        self.hub.storage.transaction(apply).map_err(|e| match e {
            hitchd_storage::StorageError::Sql(rusqlite::Error::InvalidQuery) => invalid(),
            _ => self.diagnostic("Worker transaction", e),
        })
    }

    pub(in crate::gateway) fn check_parent_target(&self, target: Option<&NodeId>) -> RpcResult<()> {
        if let Some(target) = target {
            self.local(target)?;
        }
        Ok(())
    }

    fn trusted(&self, node: &NodeId) -> RpcResult<()> {
        if self.remote(node)
            && self
                .mesh
                .peers
                .get_peer(node)
                .map_err(mesh_error)?
                .is_some()
        {
            Ok(())
        } else {
            Err(error(403, "Untrusted worker peer"))
        }
    }

    pub(in crate::gateway) fn authorize_parent(&self, id: &ThreadId) -> RpcResult<ThreadSummary> {
        let t = self.thread(id)?;
        if t.thread_kind != ThreadKind::Direct
            || t.bot_id.is_some()
            || t.origin_node_id != *self.mesh.identity.node_id()
        {
            return Err(error(403, "Direct parent required"));
        }
        if let Some(peer) = chat::controller(id) {
            self.trusted(&peer)?;
            self.authorize_chat(id, &chat::prefix(&peer, &t.origin_node_id), true)?;
        }
        if let Some(m) = &t.mount_id {
            let mount = self
                .hub
                .storage
                .get_mount(m)
                .map_err(internal)?
                .ok_or_else(invalid)?;
            if mount.node_id != t.origin_node_id
                || Some(mount.project_id) != t.project_id
                || mount.strategy_kind == WorkspaceStrategyKind::ReadOnly
                || Path::new(&mount.local_path)
                    .canonicalize()
                    .map_err(internal)?
                    != workspace::root(&t)?.canonicalize().map_err(internal)?
            {
                return Err(error(403, "Parent mount revoked"));
            }
        }
        Ok(t)
    }

    fn validate_worker_target(&self, s: &Spec) -> RpcResult<()> {
        let remote = s.parent_host != s.node;
        let Some(m) = &s.mount else {
            return if remote || s.strategy.is_some() || s.delivery_mode.is_some() {
                Err(invalid())
            } else {
                Ok(())
            };
        };
        let mount = self
            .hub
            .storage
            .get_mount(m)
            .map_err(internal)?
            .ok_or_else(invalid)?;
        let strategy = s.strategy.ok_or_else(invalid)?;
        if mount.node_id != s.node
            || Some(&mount.project_id) != s.project.as_ref()
            || (strategy != WorkspaceStrategyKind::ReadOnly && strategy != mount.strategy_kind)
        {
            return Err(error(403, "Mount outside parent scope"));
        }
        if s.delivery_mode.is_some() && strategy != WorkspaceStrategyKind::GitWorktree {
            return Err(invalid());
        }
        if !self.remote(&s.node) && !Path::new(&mount.local_path).is_dir() {
            return Err(invalid());
        }
        Ok(())
    }

    fn submit(&self, order: Order, deps: Vec<String>) -> RpcResult<OrchestrationTask> {
        let s = &order.spec;
        let parent = &s.parent;
        self.validate_worker_target(s)?;
        let result = self.db(|tx| {
            let deps = serde_json::to_string(&deps)?;
            let spec = serde_json::to_string(s)?;
            // Traverse only this parent's graph, including the proposed edge set.
            validate(
                !tx.query_row("WITH RECURSIVE upstream(id) AS (
                SELECT value FROM json_each(?3) UNION
                SELECT d.value FROM upstream u JOIN orchestration_tasks t ON t.parent_thread_id=?1 AND t.task_id=u.id
                JOIN json_each(t.deps_json) d)
                SELECT EXISTS(SELECT 1 FROM upstream u LEFT JOIN orchestration_tasks t
                    ON t.parent_thread_id=?1 AND t.task_id=u.id WHERE u.id=?2 OR t.task_id IS NULL)", params![parent.0, s.task_id, deps], |r| {
                    r.get::<_, bool>(0)
                })?,
            )?;
            tx.execute("INSERT OR IGNORE INTO parent_wakeup_batches(parent_thread_id,batch_id) VALUES(?1,'')", [&parent.0])?;
            if tx.execute(
                "INSERT INTO orchestration_tasks(parent_thread_id,task_id,deps_json,spec,node_id,dispatch_id,run_id,status,hold)
                SELECT ?1,?2,?3,?4,?5,?6,?7,'blocked',hold FROM parent_wakeup_batches WHERE parent_thread_id=?1 AND batch_id=''
                ON CONFLICT(parent_thread_id,task_id) DO NOTHING",
                params![
                    parent.0,
                    s.task_id,
                    deps,
                    spec,
                    s.node.0,
                    order.id(),
                    order.run().0
                ],
            )? == 1
            {
                order.queued(tx, false)?;
                refresh_dependencies(tx, parent)?;
            } else {
                validate(
                    tx.query_row("SELECT spec=?3 AND deps_json=?4 FROM orchestration_tasks WHERE parent_thread_id=?1 AND task_id=?2", params![parent.0, s.task_id, spec, deps], |r| {
                        r.get(0)
                    })?,
                )?;
            }
            tx.prepare(&format!("{TASKS} AND task_id=?2"))?
                .query_and_then(params![parent.0, s.task_id], task)?
                .next()
                .unwrap()
        })?;
        self.panel_changed(parent);
        self.dispatch.notify.notify_one();
        Ok(result)
    }

    pub(in crate::gateway) fn orchestration_snapshot(
        &self,
        parent: &ThreadId,
        set: Option<bool>,
    ) -> RpcResult<OrchestratorSnapshot> {
        self.authorize_parent(parent)?;
        let (hold, tasks) = self.db(|tx| {
            if let Some(hold) = set {
                tx.execute("INSERT INTO parent_wakeup_batches(parent_thread_id,batch_id,hold) VALUES(?1,'',?2)
                    ON CONFLICT(parent_thread_id,batch_id) DO UPDATE SET hold=excluded.hold", params![parent.0, hold])?;
                tx.execute("UPDATE orchestration_tasks SET hold=?2 WHERE parent_thread_id=?1", params![parent.0, hold])?;
            }
            let hold = tx
                .query_row("SELECT hold FROM parent_wakeup_batches WHERE parent_thread_id=?1 AND batch_id=''", [&parent.0], |r| r.get(0))
                .optional()?
                .unwrap_or(false);
            let tasks = tx
                .prepare(TASKS)?
                .query_and_then([&parent.0], task)?
                .collect::<DbResult<Vec<_>>>()?;
            Ok((hold, tasks))
        })?;
        if set.is_some() {
            self.panel_changed(parent);
            self.dispatch.notify.notify_one();
        }
        let runs = self
            .hub
            .storage
            .list_worker_runs()
            .map_err(internal)?
            .into_iter()
            .filter(|r| r.parent_thread_id.as_ref() == Some(parent))
            .collect();
        Ok(OrchestratorSnapshot {
            parent_thread_id: parent.clone(),
            hold,
            tasks,
            runs,
        })
    }
}

#[cfg(test)]
mod tests;
