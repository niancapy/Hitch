use super::*;
use crate::gateway::{handoff::ticket_verify_step, now_ms};
use hitchd_workspace::{
    checkpoint::WorktreeSnapshot,
    verify::{DEFAULT_VERIFY_TIMEOUT, VerifyCommandSpec, run_verify_commands},
};
use std::path::PathBuf;

// Each command has its own deadline. Reserve time for both Git snapshots.
pub(super) fn verify_window(commands: usize) -> Duration {
    DEFAULT_VERIFY_TIMEOUT * commands as u32 + Duration::from_secs(60)
}

pub(super) fn review_timeout(commands: usize) -> Duration {
    verify_window(commands) + 2 * RPC_TIMEOUT
}

impl GatewayState {
    pub(in crate::gateway) fn ticket_proposals(&self) -> RpcResult<Vec<InboxItem>> {
        let proposals = self.hub.storage.pending_proposals().map_err(internal)?;
        Ok(proposals.into_iter().filter(|item| {
            matches!(item, InboxItem::DecisionGate { proposal_id, .. } if proposal_id.0.starts_with("ticket:"))
        }).collect())
    }

    pub(in crate::gateway) fn resolve_ticket_gate(
        &self,
        p: InboxResolveProposalParams,
        mut proposal: NeedsYouProposal,
    ) -> RpcResult<InboxResolveProposalResult> {
        let InboxItem::DecisionGate { options, .. } = &proposal.item else {
            return Err(invalid());
        };
        let approve = p.action == ProposalResolutionAction::Approve;
        let option = options.get(usize::from(!approve)).ok_or_else(invalid)?;
        if p.overrides.is_some() || p.option.as_ref().is_some_and(|v| v != option) {
            return Err(invalid());
        }
        let actor = self.ticket_actor(self.mesh.identity.node_id());
        let store = &self.hub.storage;
        let reply = store
            .resolve_proposal(&p, now_ms(), |tx, _| {
                let id = tx.query_row(
                    "SELECT ticket_id FROM tickets WHERE active_proposal_id=? AND host_node_id=?",
                    rusqlite::params![p.proposal_id.0, actor.host_node_id.0],
                    |r| r.get(0).map(TicketId),
                )?;
                tickets::decide(&store.tickets(tx), &actor, &id, &p.proposal_id, approve)?;
                Ok(ProposalOutcome {
                    option: Some(option.clone()),
                    ..Default::default()
                })
            })
            .map_err(failure)?;
        if !reply.already_resolved {
            proposal.status = reply.status;
            let _ = self.inbox.proposals.send(proposal);
            self.publish_tickets();
        }
        Ok(reply)
    }

    pub(super) async fn cancel_linked(
        self: &Arc<Self>,
        actor: &TicketActor,
        p: &TicketCancelParams,
    ) -> RpcResult<Option<Evidence>> {
        let t = self
            .hub
            .storage
            .ticket(&p.ticket_id)
            .map_err(failure)?
            .ticket;
        let Some(run) = t.linked_run_id else {
            return Ok(None);
        };
        if t.host_node_id != actor.host_node_id
            || t.revision != p.expected_revision
            || matches!(t.status, TicketStatus::Done | TicketStatus::Cancelled)
        {
            return Err(failure(StorageError::Conflict));
        }
        let parent = t.linked_parent_thread_id.ok_or_else(invalid)?;
        self.ticket_parent(&parent, actor)?;
        let panel = self.orchestration_snapshot(&parent, None)?;
        let task = panel
            .tasks
            .into_iter()
            .find(|task| {
                task.run_id == run && Some(&task.task_id) == t.linked_orch_task_id.as_ref()
            })
            .ok_or_else(|| error(409, "Worker dispatch changed"))?;
        // An already failed dispatch has exited, but cannot transition to cancelled.
        if task.status == OrchestrationTaskStatus::Failed
            && panel.runs.iter().any(|r| {
                r.run_id == run
                    && r.node_id == task.node_id
                    && r.status == WorkerRunStatus::Failed
                    && r.report.as_ref().is_some_and(|report| {
                        report.run_id == run
                            && report.status == WorkerRunStatus::Failed
                            && report.executed_node_id == task.node_id
                            && report.finished_at_ms.is_some()
                    })
            })
        {
            return Ok(Some(Evidence::Exited(run)));
        }
        let reply = self
            .cancel_worker_task(OrchestratorTaskCancelParams {
                parent_thread_id: parent,
                target_node_id: None,
                dispatch_id: task.dispatch_id,
                run_id: run.clone(),
            })
            .await?;
        if reply["cancelled"] != true {
            return Err(error(409, "Worker cancellation not confirmed"));
        }
        Ok(Some(Evidence::Exited(run)))
    }

    fn verify_mount(&self, t: &TicketRecord) -> RpcResult<ProjectMount> {
        let mount = self
            .hub
            .storage
            .get_mount(t.mount_id.as_ref().ok_or_else(invalid)?)
            .map_err(internal)?
            .ok_or_else(|| error(404, "Verification mount not found"))?;
        if t.project_id
            .as_ref()
            .is_some_and(|p| *p != mount.project_id)
            || mount.strategy_kind == WorkspaceStrategyKind::ReadOnly
            || mount.role == MountRole::ReadonlySpec
        {
            return Err(error(403, "Verification requires a writable project mount"));
        }
        Ok(mount)
    }

    pub(super) async fn submit_gate(
        &self,
        actor: &TicketActor,
        p: &TicketSubmitReviewParams,
    ) -> RpcResult<Option<Evidence>> {
        let detail = self.hub.storage.ticket(&p.ticket_id).map_err(failure)?;
        let t = &detail.ticket;
        if t.mount_id.is_none() || t.verify_commands.is_empty() {
            return Ok(None);
        }
        if t.host_node_id != actor.host_node_id
            || t.revision != p.expected_revision
            || detail.budget.paused
            || !(tickets::can_submit_direct(t, actor)
                || (matches!(t.status, TicketStatus::InProgress | TicketStatus::Rework)
                    && tickets::executor(t, actor)))
            || t.linked_run_id.is_some()
            || p.reviewer_id == actor.id
            || p.reviewer_kind == TicketReviewerKind::None
            || p.reviewer_id.trim().is_empty()
        {
            return Err(failure(StorageError::Conflict));
        }
        if let Some(group) = &t.group_id {
            let store = &self.hub.storage;
            let (hold, paused) = store
                .transaction(|tx| store.tickets(tx).room(group, &t.host_node_id))
                .map_err(failure)?;
            if paused || Some(hold) != t.origin_hold_id {
                return Err(failure(StorageError::Conflict));
            }
        }
        let mount = self.verify_mount(t)?;
        let receipt: VerifyGateReceipt = if self.remote(&mount.node_id) {
            self.require_bot_peer(&mount.node_id)?;
            let reply = self
                .mesh
                .request_with_timeout(
                    &mount.node_id,
                    JsonRpcId::Null,
                    ticket_verify_step(t)?,
                    verify_window(t.verify_commands.len()) + RPC_TIMEOUT,
                )
                .await?;
            self.require_bot_peer(&mount.node_id)?;
            serde_json::from_value(self.redactor.redact_json(&reply)).map_err(|_| invalid())?
        } else {
            self.verify_here(t).await?
        };
        if self.verify_mount(t)? != mount
            || receipt.mount_id != mount.mount_id
            || receipt.executed_on_node != mount.node_id
            || receipt.commands_run != t.verify_commands
            || receipt.exit_code != 0
            || receipt.git_tree_oid.is_empty()
        {
            return Err(error(409, "Verification receipt mismatch"));
        }
        Ok(Some(Evidence::Verified(receipt)))
    }

    pub(super) async fn peer_ticket(
        &self,
        peer: &NodeId,
        id: &TicketId,
    ) -> RpcResult<TicketGetResult> {
        let reply = self
            .mesh
            .request(
                peer,
                JsonRpcId::Null,
                RpcCall::TicketGet(TicketGetParams {
                    host_node_id: Some(peer.clone()),
                    ticket_id: id.clone(),
                }),
            )
            .await?;
        let detail: TicketGetResult = serde_json::from_value(reply).map_err(|_| invalid())?;
        self.require_bot_peer(peer)?;
        if detail.ticket.host_node_id != *peer || detail.ticket.ticket_id != *id {
            return Err(failure(StorageError::Conflict));
        }
        Ok(detail)
    }

    pub(in crate::gateway) async fn verify_peer_ticket(
        &self,
        peer: &NodeId,
        id: TicketId,
        revision: u64,
    ) -> RpcResult<Value> {
        // Internal requests identify a host record. Never run commands supplied in a Mesh frame.
        let detail = self.peer_ticket(peer, &id).await?;
        let t = &detail.ticket;
        if t.revision != revision
            || detail.budget.paused
            || !(matches!(t.status, TicketStatus::InProgress | TicketStatus::Rework)
                || (t.status == TicketStatus::Open
                    && t.creator_kind == TicketActorKind::Direct
                    && t.assignee_kind == TicketAssigneeKind::Unassigned))
            || t.linked_run_id.is_some()
        {
            return Err(failure(StorageError::Conflict));
        }
        encode(self.verify_here(t).await?)
    }

    async fn verify_here(&self, t: &TicketRecord) -> RpcResult<VerifyGateReceipt> {
        let mount = self.verify_mount(t)?;
        self.local(&mount.node_id)?;
        let root = PathBuf::from(&mount.local_path);
        if !root.is_absolute() || !root.is_dir() {
            return Err(error(409, "Verification mount unavailable"));
        }
        let root = root.canonicalize().map_err(internal)?;
        let _guard = self.claim_root(&root, ThreadId(format!("ticket:{}", t.ticket_id.0)))?;
        let spec = VerifyCommandSpec::new(
            &mount.mount_id.0,
            mount.node_id.clone(),
            &root,
            t.verify_commands.clone(),
        );
        let lease = self.acquire_mount_guard(
            mount.mount_id.clone(),
            RunId(format!("ticket-{}", Uuid::new_v4())),
            &mount.node_id,
            verify_window(spec.commands.len()).as_millis() as i64,
        )?;
        if self.verify_mount(t)? != mount {
            return Err(error(409, "Verification mount changed"));
        }
        let tree = || {
            let path = root.clone();
            tokio::task::spawn_blocking(move || {
                WorktreeSnapshot::capture(&path).map(|s| s.tree_oid())
            })
        };
        let failed = || error(409, "Cannot verify Git worktree");
        let before = tree().await.map_err(internal)?.map_err(|_| failed())?;
        let receipt = run_verify_commands(&spec, &self.redactor)
            .await
            .map_err(|_| failed())?
            .into_receipt();
        if receipt.exit_code != 0 {
            let summary = self
                .redactor
                .redact_diagnostic(receipt.stderr_tail.as_deref().unwrap_or_default());
            return Err(error(
                409,
                &format!("Verification exited {}: {summary}", receipt.exit_code),
            ));
        }
        if before != receipt.git_tree_oid
            || tree().await.map_err(internal)?.map_err(|_| failed())? != receipt.git_tree_oid
            || self.verify_mount(t)? != mount
        {
            return Err(error(409, "Verification tree or mount changed"));
        }
        lease.verify()?;
        Ok(receipt)
    }
}
