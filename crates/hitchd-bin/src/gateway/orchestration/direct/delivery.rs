use super::{
    feedback::{Change, change},
    *,
};
use hitchd_workspace::WorktreeManager;

impl GatewayState {
    pub(in crate::gateway) fn authorize_worker_artifact(
        &self,
        peer: &NodeId,
        parent: &ThreadId,
        meta: &RunArtifact,
    ) -> RpcResult<()> {
        let denied = || error(403, "Artifact outside worker dispatch");
        if meta.mime_type != "text/x-diff" || meta.issue_id.is_some() {
            return Err(denied());
        }
        let row = self
            .db(|tx| {
                Ok(tx
                    .query_row(
                        "SELECT run_id,spec FROM orchestration_tasks
             WHERE parent_thread_id=?1 AND node_id=?2 AND status='dispatched'
             AND run_id||'.patch'=?3",
                        params![parent.0, peer.0, meta.file_name],
                        |r| Ok((WorkerRunId(r.get(0)?), r.get::<_, String>(1)?)),
                    )
                    .optional()?)
            })?
            .ok_or_else(denied)?;
        let spec: Spec = serde_json::from_str(&row.1).map_err(internal)?;
        if spec.delivery_mode != Some(WorkerDeliveryMode::Patch)
            || self
                .authorize_parent(parent)
                .map_err(|_| denied())?
                .project_id
                != spec.project
        {
            return Err(denied());
        }
        self.validate_worker_target(&spec).map_err(|_| denied())?;
        self.require_worker_scope(&row.0)
    }

    fn tree_manager(&self, o: &Order) -> RpcResult<WorktreeManager> {
        self.require_worker_scope(&o.run())?;
        self.validate_worker_target(&o.spec)?;
        let mount = self
            .hub
            .storage
            .get_mount(o.spec.mount.as_ref().ok_or_else(invalid)?)
            .map_err(internal)?
            .ok_or_else(invalid)?;
        Ok(WorktreeManager {
            source: mount.local_path.into(),
            worktree_root: PathBuf::from(&self.registry.config().worktree_root),
            redactor: self.redactor.clone(),
            setup_timeout: Duration::from_secs(120),
        })
    }

    pub(super) fn reserve_tree(&self, o: &Order, turn: u32) -> RpcResult<()> {
        let name = format!("worker-{}", o.run().0);
        let tree = WorkerDelivery {
            run_id: o.run(),
            exec_node_id: o.spec.node.clone(),
            mount_id: o.spec.mount.clone().ok_or_else(invalid)?,
            branch: format!("hitch-{name}"),
            worktree_path_ref: name,
            retained: true,
            baseline_sha: None,
            commit_sha: None,
            artifact: None,
            verified: false,
            omitted: vec![],
        };
        self.db(|tx| change(tx, o, turn, Change::Tree(tree)))
    }

    fn tree_record(&self, o: &Order) -> RpcResult<WorkerDelivery> {
        self.db(|tx| {
            Ok(serde_json::from_str(&tx.query_row(
                "SELECT delivery FROM worker_deliveries WHERE run_id=?1",
                [o.run().0],
                |r| r.get::<_, String>(0),
            )?)?)
        })
    }

    pub(super) async fn pin_tree(&self, o: &Order, turn: u32) -> RpcResult<()> {
        let manager = self.tree_manager(o)?;
        if turn > 1
            && !self.db(|tx| {
                Ok(tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM worker_deliveries WHERE run_id=?1)",
                    [o.run().0],
                    |r| r.get::<_, bool>(0),
                )?)
            })?
        {
            self.reserve_tree(o, turn)?;
        }
        let mut tree = self.tree_record(o)?;
        let name = tree.worktree_path_ref.clone();
        let baseline = tokio::task::spawn_blocking(move || manager.worker_baseline(&name))
            .await
            .map_err(internal)?
            .map_err(internal)?;
        if let Some(old) = tree.baseline_sha {
            if old != baseline {
                return Err(error(409, "Worker baseline changed"));
            }
            return Ok(());
        }
        tree.baseline_sha = Some(baseline);
        self.db(|tx| change(tx, o, turn, Change::Tree(tree)))
    }

    pub(super) async fn finish_tree(self: &Arc<Self>, o: &Order, turn: u32) -> RpcResult<()> {
        let mode = o.spec.delivery_mode.unwrap_or_default();
        if mode == WorkerDeliveryMode::KeepWorktree {
            return Ok(());
        }
        let eligible=self.db(|tx|Ok(tx.query_row("SELECT state='running' AND (explicit_report IS NULL OR json_extract(explicit_report,'$.status')='completed')
            FROM worker_dispatches WHERE dispatch_id=?1 AND turn=?2",params![o.id(),turn],|r|r.get::<_,bool>(0))?))?;
        if !eligible {
            return Ok(());
        }
        self.verify_order(o, true).await?;
        let manager = self.tree_manager(o)?;
        let mut tree = self.tree_record(o)?;
        let name = tree.worktree_path_ref.clone();
        let baseline = tree.baseline_sha.clone().ok_or_else(invalid)?;
        if mode == WorkerDeliveryMode::Commit {
            let commit =
                tokio::task::spawn_blocking(move || manager.commit_worker(&name, &baseline))
                    .await
                    .map_err(internal)?
                    .map_err(internal)?;
            tree.commit_sha = Some(commit);
        } else {
            let (bytes, omitted) =
                tokio::task::spawn_blocking(move || manager.worker_patch(&name, &baseline))
                    .await
                    .map_err(internal)?
                    .map_err(internal)?;
            let artifact = self
                .artifacts()?
                .store_artifact(
                    o.spec.node.clone(),
                    None,
                    Some(o.spec.parent.clone()),
                    &format!("{}.patch", o.run().0),
                    "text/x-diff",
                    &bytes,
                    now_ms(),
                )
                .map_err(internal)?;
            tree.omitted = omitted;
            tree.artifact = Some(artifact.clone());
            self.db(|tx| change(tx, o, turn, Change::Tree(tree.clone())))?;
            let (meta, _) = self
                .artifacts()?
                .read_artifact_bytes(&artifact.artifact_id)
                .map_err(internal)?;
            if meta != artifact {
                return Err(invalid());
            }
            let host = &o.spec.parent_host;
            if self.remote(host) {
                self.trusted(host)?;
                let call = RpcCall::MeshPushArtifact(PushArtifactParams {
                    target_node_id: host.clone(),
                    artifact: artifact.clone(),
                });
                if self.transfer(host, call).await? != encode(&artifact)? {
                    return Err(error(409, "Artifact acknowledgement mismatch"));
                }
            }
            tree.verified = true;
        }
        self.db(|tx| change(tx, o, turn, Change::Tree(tree)))
    }

    pub(super) fn verify_received_tree(
        &self,
        peer: &NodeId,
        id: &str,
        tree: &WorkerDelivery,
    ) -> RpcResult<bool> {
        if tree.omitted.len() > 128
            || tree.omitted.iter().any(|item| {
                item.path.len() > 4096
                    || item.path.contains(['\\', ':'])
                    || item.path.split('/').any(|p| p == ".." || p.is_empty())
                    || !matches!(
                        item.reason.as_str(),
                        "sensitive" | "untracked" | "binary" | "too_large"
                    )
            })
            || [&tree.baseline_sha, &tree.commit_sha]
                .into_iter()
                .flatten()
                .any(|s| s.len() != 40 || !s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(invalid());
        }
        let Some(meta) = &tree.artifact else {
            return if tree.verified {
                Err(invalid())
            } else {
                Ok(false)
            };
        };
        if &meta.origin_node_id != peer
            || meta.file_name != format!("{}.patch", tree.run_id.0)
            || meta.mime_type != "text/x-diff"
            || meta.issue_id.is_some()
            || meta.byte_size > 8 * 1024 * 1024
            || meta.sha256_hex.len() != 64
            || !meta.sha256_hex.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(invalid());
        }
        let thread = meta.thread_id.as_ref().ok_or_else(invalid)?;
        self.db(|tx|validate(tx.query_row("SELECT EXISTS(SELECT 1 FROM worker_runs WHERE run_id=?1 AND thread_id=?2 AND parent_thread_id=?3 AND node_id=?4)",
            params![tree.run_id.0,id,thread.0,peer.0],|r|r.get(0))?))?;
        Ok(tree.verified && self.artifact_matches(meta))
    }

    fn artifact_matches(&self, meta: &RunArtifact) -> bool {
        self.artifacts()
            .and_then(|store| {
                store
                    .read_artifact_bytes(&meta.artifact_id)
                    .map_err(internal)
            })
            .is_ok_and(|(stored, _)| stored == *meta)
    }

    pub(super) fn confirm_patch(&self, tx: &Transaction, run: &WorkerRunId) -> DbResult<bool> {
        let raw = tx
            .query_row(
                "SELECT delivery FROM worker_deliveries WHERE run_id=?1",
                [&run.0],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        let Some(raw) = raw else { return Ok(false) };
        let tree: WorkerDelivery = serde_json::from_str(&raw)?;
        if tree.verified
            && tree
                .artifact
                .as_ref()
                .is_some_and(|meta| self.artifact_matches(meta))
        {
            return Ok(true);
        }
        tx.execute(
            "UPDATE worker_deliveries SET delivery=json_set(delivery,'$.verified',json('false'),
                    '$.retained',json('true')) WHERE run_id=?1",
            [&run.0],
        )?;
        Ok(false)
    }

    pub(super) fn delivery_ack(&self, peer: &NodeId, id: &str, ack: u32) -> RpcResult<Value> {
        let raw=self.db(|tx|Ok(tx.query_row("SELECT delivery FROM worker_deliveries d JOIN orchestration_tasks t USING(run_id)
            WHERE dispatch_id=?1 AND t.node_id=?2 AND status='succeeded' AND json_extract(delivery,'$.verified')=1
            AND json_extract(delivery,'$.retained')=1",params![id,peer.0],|r|r.get::<_,String>(0)).optional()?))?;
        let mut result = json!({"dispatch_id":id,"ack":ack});
        if let Some(raw) = raw {
            let tree: WorkerDelivery = serde_json::from_str(&raw).map_err(internal)?;
            if matches!(self.verify_received_tree(peer, id, &tree), Ok(true)) {
                result["verified_artifact"] = json!(tree.artifact);
            } else {
                self.db(|tx|Ok(tx.execute("UPDATE worker_deliveries SET delivery=json_set(delivery,'$.verified',json('false')) WHERE run_id=?1",[tree.run_id.0])?))?;
            }
        }
        Ok(result)
    }

    pub(super) async fn prune_after_ack(&self, id: &str, confirmed: &Value) -> RpcResult<()> {
        let row=self.db(|tx|Ok(tx.query_row("SELECT order_json,turn,delivery FROM worker_dispatches JOIN worker_deliveries USING(run_id)
            WHERE dispatch_id=?1 AND state='completed' AND json_extract(delivery,'$.verified')=1 AND json_extract(delivery,'$.retained')=1",
            [id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,u32>(1)?,r.get::<_,String>(2)?))).optional()?))?;
        let Some((order, turn, raw)) = row else {
            return Ok(());
        };
        let o: Order = serde_json::from_str(&order).map_err(internal)?;
        let mut tree: WorkerDelivery = serde_json::from_str(&raw).map_err(internal)?;
        if o.spec.delivery_mode != Some(WorkerDeliveryMode::Patch) || !tree.omitted.is_empty() {
            return Ok(());
        }
        let meta = tree.artifact.as_ref().ok_or_else(invalid)?;
        if encode(meta)? != *confirmed
            || self
                .artifacts()?
                .read_artifact_bytes(&meta.artifact_id)
                .map_err(internal)?
                .0
                != *meta
        {
            return Err(invalid());
        }
        let manager = self.tree_manager(&o)?;
        let name = tree.worktree_path_ref.clone();
        let base = tree.baseline_sha.clone().ok_or_else(invalid)?;
        let guard = self.claim_root(&manager.worktree_root.join(&name), ThreadId(id.to_owned()))?;
        if tokio::task::spawn_blocking(move || {
            let _guard = guard;
            manager.remove_delivered_patch(&name, &base)
        })
        .await
        .map_err(internal)?
        .is_ok()
        {
            tree.retained = false;
            self.db(|tx| change(tx, &o, turn, Change::Tree(tree)))?;
            self.dispatch.notify.notify_one();
        }
        Ok(())
    }
}
