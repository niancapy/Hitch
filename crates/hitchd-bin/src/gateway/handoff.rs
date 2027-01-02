//! Manual controller coordinates two authenticated owners. Neither owner forwards the request.
use super::{
    GatewayState, RpcResult,
    mesh::{chat, mesh_error},
    now_ms,
    orchestration::orchestration_error,
    rpc::{encode, error, internal, invalid},
    runtime::{PromptOverrides, disabled},
    workspace::{self, Prompt},
};
use hitchd_orchestrator::{WorkerProfileRegistry, build_handoff_context};
use hitchd_protocol::*;
use hitchd_storage::SecretRedactor;
use hitchd_workspace::inspect::is_sensitive_filename;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
struct Prepared {
    source: HandoffSource,
    node: NodeId,
    project: Option<ProjectId>,
    mount: Option<MountId>,
    summary: WorkspaceHandoffSummary,
    active: Option<TurnId>,
    #[serde(skip)]
    local_root: Option<PathBuf>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Target {
    node: NodeId,
    mount: Option<MountId>,
    adapter: AdapterKind,
    kind: HandoffTargetKind,
    model: Option<String>,
    effort: Option<String>,
    profile_id: Option<ProfileId>,
    budget: Option<f64>,
    fallbacks: Vec<ProfileFallbackStep>,
}

// Unknown RpcCall variants close older transports. An unknown Step returns invalid params.
pub(super) fn mesh_call(call: RpcCall) -> RpcResult<RpcCall> {
    match call {
        RpcCall::OrchestratorTasksList(_) | RpcCall::OrchestratorHoldSet(_) | RpcCall::OrchestratorGateResolve(_) | RpcCall::OrchestratorTaskCancel(_) =>
            Ok(RpcCall::MeshHandoff(encode(Step::ParentV1(encode(call)?))?)),
        _ => Ok(call),
    }
}

pub(super) fn room_step(value: Value) -> RpcResult<RpcCall> {
    Ok(RpcCall::MeshHandoff(encode(Step::RoomV1(value))?))
}

pub(super) fn ticket_verify_step(t: &TicketRecord) -> RpcResult<RpcCall> {
    Ok(RpcCall::MeshHandoff(encode(Step::TicketVerifyV1(
        t.ticket_id.clone(),
        t.revision,
    ))?))
}

pub(super) fn worker_step(value: Value) -> RpcResult<RpcCall> {
    Ok(RpcCall::MeshHandoff(encode(Step::WorkerV1(value))?))
}

#[derive(Serialize, Deserialize)]
enum Step {
    TicketVerifyV1(TicketId, u64),
    TicketWakeV1(super::tickets::agents::Seat, BotId),
    TicketContextV1(super::tickets::agents::Seat, BotId),
    RoomV1(Value),
    WorkerV1(Value),
    GuardedMountWorker(Value),
    ParentV1(Value),
    Prepare(WorkspaceHandoffParams),
    Check {
        source: Prepared,
        target: Box<Target>,
        id: String,
        digest: String,
    },
    Release {
        thread_id: ThreadId,
        active: Option<TurnId>,
    },
    Link {
        id: String,
        receipt: Receipt,
    },
    Start {
        source: Prepared,
        target: Box<Target>,
        id: String,
        digest: String,
    },
}

fn clean(text: &str, root: &Path, secrets: &SecretRedactor, limit: usize) -> String {
    let mut clean = secrets
        .redact_credentials(text)
        .replace(root.to_string_lossy().as_ref(), ".");
    if let Ok(real) = root.canonicalize() {
        clean = clean.replace(real.to_string_lossy().as_ref(), ".");
    }
    clean.retain(|c| !c.is_control() || matches!(c, '\n' | '\t'));
    clean = secrets.redact_handoff(&clean);
    let mut end = clean.len().min(limit);
    while !clean.is_char_boundary(end) {
        end -= 1;
    }
    clean.truncate(end);
    clean
}

fn safe_relative(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.contains(':')
        && !path.chars().any(char::is_control)
        && !path
            .split(['/', '\\'])
            .any(|s| s == ".." || s == ".git" || is_sensitive_filename(s))
}

fn sanitize(brief: &mut WorkspaceHandoffSummary, root: &Path, redactor: &SecretRedactor) {
    let clean = |s: &str, limit| clean(s, root, redactor, limit);
    brief.goal_summary = clean(&brief.goal_summary, 8192);
    brief.source_label = clean(&brief.source_label, 128);
    brief.completed_steps.truncate(32);
    for step in &mut brief.completed_steps {
        *step = clean(step, 512);
    }
    brief
        .touched_files
        .retain(|s| safe_relative(s) && redactor.redact_credentials(s) == *s);
    brief.touched_files.truncate(128);
    brief.git_status_summary = brief.git_status_summary.as_deref().map(|s| clean(s, 4096));
    brief.next_instruction = brief.next_instruction.as_deref().map(|s| clean(s, 4096));
}

impl GatewayState {
    pub(super) fn check_source_mount(
        &self,
        mount: Option<&MountId>,
        project: Option<&ProjectId>,
        root: &Path,
    ) -> RpcResult<()> {
        let Some(id) = mount else { return Ok(()) };
        let denied = || error(403, "Source mount unavailable or changed");
        let m = self
            .hub
            .storage
            .get_mount(id)
            .map_err(internal)?
            .ok_or_else(denied)?;
        if m.node_id != *self.mesh.identity.node_id()
            || project.is_some_and(|p| *p != m.project_id)
            || Path::new(&m.local_path)
                .canonicalize()
                .map_err(|_| denied())?
                != root.canonicalize().map_err(|_| denied())?
        {
            return Err(denied());
        }
        Ok(())
    }

    pub(super) async fn handoff_status(
        &self,
        root: &Path,
    ) -> RpcResult<(Option<String>, Vec<String>)> {
        let root = root.to_owned();
        let redactor = self.redactor.clone();
        tokio::task::spawn_blocking(move || {
            redactor.load_workspace_env_files(&root).map_err(internal)?;
            hitchd_workspace::diff::handoff_status(&root, &redactor).map_err(internal)
        })
        .await
        .map_err(internal)?
    }

    async fn prepare_handoff(
        &self,
        mut p: WorkspaceHandoffParams,
        controller: Option<&NodeId>,
    ) -> RpcResult<Prepared> {
        let node = self.mesh.identity.node_id();
        let mut active = None;
        let mut steps = vec![];
        let mut touched = vec![];
        let mut goal = String::new();
        let (root, project, mount, label) = match &p.source {
            HandoffSource::Chat { thread_id } => {
                if let Some(peer) = controller {
                    self.authorize_chat(thread_id, &chat::prefix(peer, node), true)?;
                }
                let _admission = self.admit_thread(thread_id)?;
                let t = self.thread(thread_id)?;
                if t.thread_kind != ThreadKind::Direct || t.bot_id.is_some() {
                    return Err(error(403, "Only Direct chats may be handed off"));
                }
                let root = workspace::root(&t)?.to_owned();
                self.check_source_mount(t.mount_id.as_ref(), t.project_id.as_ref(), &root)?;
                active = self.active_turn(&t);
                if p.target_kind == HandoffTargetKind::Tui && self.is_session_busy(&t) {
                    return Err(error(409, "Stop the active turn before opening a TUI"));
                }
                let ctx =
                    build_handoff_context(thread_id, None, None, &self.hub.storage, &self.redactor)
                        .map_err(orchestration_error)?;
                goal = ctx.goal_summary;
                steps = ctx.completed_steps;
                touched = ctx.touched_files;
                (
                    root,
                    t.project_id,
                    t.mount_id,
                    format!("Chat · {}", t.adapter),
                )
            }
            HandoffSource::Terminal {
                origin_node_id,
                pty_id,
                label,
            } => {
                self.local(origin_node_id)?;
                if p.confirmed_brief
                    .as_deref()
                    .is_none_or(|s| s.trim().is_empty())
                {
                    return Err(error(-32602, "Confirm a terminal handoff brief first"));
                }
                let record = self.terminal_record(pty_id)?;
                (
                    PathBuf::from(record.cwd),
                    record.project_id,
                    record.mount_id,
                    label.clone().unwrap_or_else(|| "Terminal".into()),
                )
            }
        };
        let (status, mut files) = self.handoff_status(&root).await?;
        for file in touched {
            let relative = Path::new(&file)
                .strip_prefix(&root)
                .ok()
                .and_then(Path::to_str)
                .unwrap_or(&file);
            if safe_relative(relative) && !files.iter().any(|f| f == relative) {
                files.push(relative.into());
            }
        }
        if let Some(confirmed) = p.confirmed_brief.filter(|s| !s.trim().is_empty()) {
            goal = if goal.is_empty() {
                confirmed
            } else {
                format!("{confirmed}\n{goal}")
            };
        }
        let mut summary = WorkspaceHandoffSummary {
            source_label: label,
            goal_summary: goal,
            completed_steps: steps,
            touched_files: files,
            git_status_summary: status,
            next_instruction: p.extra_instruction,
        };
        sanitize(&mut summary, &root, &self.redactor);
        if let HandoffSource::Terminal {
            label: Some(label), ..
        } = &mut p.source
        {
            label.clone_from(&summary.source_label);
        }
        Ok(Prepared {
            source: p.source,
            node: node.clone(),
            project,
            mount,
            summary,
            active,
            local_root: Some(root),
        })
    }

    fn handoff_target(&self, p: &WorkspaceHandoffParams) -> RpcResult<Target> {
        let profile = p
            .target_profile_id
            .as_ref()
            .map(|id| {
                WorkerProfileRegistry::new(self.hub.storage.clone())
                    .get(id)
                    .map_err(orchestration_error)?
                    .ok_or_else(|| error(-32602, "Unknown worker profile"))
            })
            .transpose()?;
        let adapter = match (&p.target_adapter, &profile) {
            (Some(a), None) if p.target_node_id.is_some() => a.clone(),
            (None, Some(profile)) => profile.primary_adapter.clone(),
            _ => {
                return Err(error(
                    -32602,
                    "Choose a profile or a target node and adapter",
                ));
            }
        };
        let node = p
            .target_node_id
            .clone()
            .or_else(|| profile.as_ref()?.default_node_id.clone())
            .unwrap_or_else(|| self.mesh.identity.node_id().clone());
        if node.0.is_empty() {
            return Err(invalid());
        }
        if self.remote(&node) {
            self.mesh.link(&node)?;
        }
        Ok(Target {
            node,
            adapter,
            kind: p.target_kind,
            mount: p.target_mount_id.clone(),
            model: p
                .model
                .clone()
                .or_else(|| profile.as_ref()?.default_model.clone()),
            effort: p
                .effort
                .clone()
                .or_else(|| profile.as_ref()?.default_effort.clone()),
            profile_id: p.target_profile_id.clone(),
            budget: profile.as_ref().and_then(|p| p.max_turn_budget_usd),
            fallbacks: profile.map(|p| p.fallback_chain).unwrap_or_default(),
        })
    }

    fn target_root(
        &self,
        t: &Target,
        source: &Prepared,
        remote: bool,
    ) -> RpcResult<(PathBuf, Option<ProjectMount>)> {
        let same = t.node == source.node;
        let mount = if let Some(id) = t
            .mount
            .as_ref()
            .or_else(|| same.then_some(source.mount.as_ref()).flatten())
        {
            self.hub
                .storage
                .get_mount(id)
                .map_err(internal)?
                .ok_or_else(|| error(404, "Target mount unavailable"))?
        } else if same && !remote {
            return Ok((
                source
                    .local_root
                    .clone()
                    .ok_or_else(invalid)?
                    .canonicalize()
                    .map_err(internal)?,
                None,
            ));
        } else {
            let project = source
                .project
                .as_ref()
                .ok_or_else(|| error(-32602, "Choose a target mount"))?;
            let mut matches = self
                .hub
                .storage
                .list_mounts(Some(project))
                .map_err(internal)?
                .into_iter()
                .filter(|m| m.node_id == t.node);
            let mount = matches
                .next()
                .ok_or_else(|| error(404, "No matching target mount"))?;
            if matches.next().is_some() {
                return Err(error(-32602, "Choose one of the matching target mounts"));
            }
            mount
        };
        self.local(&mount.node_id)?;
        if source
            .project
            .as_ref()
            .is_some_and(|p| *p != mount.project_id)
            || mount.strategy_kind == WorkspaceStrategyKind::ReadOnly
            || mount.role == MountRole::ReadonlySpec
        {
            return Err(error(
                403,
                "Target mount is read-only or belongs to another project",
            ));
        }
        if self
            .hub
            .storage
            .get_mount_lease(&mount.mount_id)
            .map_err(internal)?
            .is_some_and(|l| l.expires_at_ms > now_ms())
        {
            return Err(error(409, "Target mount is leased by another run"));
        }
        let path = Path::new(&mount.local_path);
        if !path.is_absolute() || !path.is_dir() {
            return Err(error(404, "Target mount directory unavailable"));
        }
        Ok((path.canonicalize().map_err(internal)?, Some(mount)))
    }

    fn validate_target(&self, t: &Target) -> RpcResult<hitchd_acp::registry::ResolvedAgentSlot> {
        self.local(&t.node)?;
        for arg in t.model.iter().chain(&t.effort) {
            if arg.len() > 256
                || arg.starts_with('-')
                || arg.chars().any(char::is_control)
                || self.redactor.redact_credentials(arg) != *arg
            {
                return Err(error(-32602, "Invalid handoff model or effort"));
            }
        }
        self.registry.ensure_enabled(&t.adapter).map_err(disabled)
    }

    fn check_chat_target(
        &self,
        t: &Target,
        source: &Prepared,
        id: &str,
        digest: &str,
        peer: Option<&NodeId>,
    ) -> RpcResult<bool> {
        self.validate_target(t)?;
        let (root, _) = self.target_root(t, source, peer.is_some())?;
        let record = self.handoff_record(peer.unwrap_or(self.mesh.identity.node_id()), id)?;
        if record.read(digest)?.is_some() {
            return Ok(false);
        }
        let releasing = match &source.source {
            HandoffSource::Chat { thread_id } if source.node == t.node => Some(thread_id),
            _ => None,
        };
        self.workspaces.check_available(&root, releasing)?;
        self.check_quota(&t.adapter)?;
        Ok(true)
    }

    async fn release_source(
        &self,
        thread_id: &ThreadId,
        active: Option<TurnId>,
        peer: Option<&NodeId>,
    ) -> RpcResult<()> {
        let _admission = self.admit_thread(thread_id)?;
        if let Some(peer) = peer {
            self.authorize_chat(
                thread_id,
                &chat::prefix(peer, self.mesh.identity.node_id()),
                true,
            )?;
        }
        let t = self.thread(thread_id)?;
        if t.thread_kind != ThreadKind::Direct || t.bot_id.is_some() {
            return Err(error(403, "Only Direct chats may be handed off"));
        }
        self.release_for_handoff(&t, active).await?;
        let _ = self.cancel_pending_continuations(thread_id, "user_handoff");
        Ok(())
    }

    async fn start_handoff(
        self: &Arc<Self>,
        mut source: Prepared,
        t: Target,
        id: String,
        digest: String,
        peer: Option<&NodeId>,
    ) -> RpcResult<WorkspaceHandoffResult> {
        let slot = self.validate_target(&t)?;
        if t.kind == HandoffTargetKind::Tui
            && matches!(t.adapter, AdapterKind::CustomAcp { .. })
            && slot
                .config
                .tui_command
                .as_deref()
                .is_none_or(|s| s.trim().is_empty())
        {
            return Err(error(-32602, "Custom ACP has no TUI command"));
        }
        let (root, mount) = self.target_root(&t, &source, peer.is_some())?;
        let (status, files) = self.handoff_status(&root).await?;
        if let Some(controller) = peer
            && self
                .mesh
                .peers
                .get_peer(controller)
                .map_err(mesh_error)?
                .is_none()
        {
            return Err(error(403, "Handoff controller revoked"));
        }
        if self.target_root(&t, &source, peer.is_some())? != (root.clone(), mount.clone()) {
            return Err(error(409, "Target mount changed during handoff"));
        }
        let project_id = mount
            .as_ref()
            .map(|m| m.project_id.clone())
            .or(source.project);
        let mount_id = mount.map(|m| m.mount_id);
        for file in files {
            if !source.summary.touched_files.contains(&file) {
                source.summary.touched_files.push(file);
            }
        }
        if let Some(status) = status
            .filter(|s| !s.is_empty() && Some(s) != source.summary.git_status_summary.as_ref())
        {
            let previous = source.summary.git_status_summary.unwrap_or_default();
            source.summary.git_status_summary = Some(format!("{previous}\nTarget:\n{status}"));
        }
        sanitize(&mut source.summary, &root, &self.redactor);
        if let HandoffSource::Terminal { label, .. } = &mut source.source {
            if source.summary.goal_summary.trim().is_empty() {
                return Err(invalid());
            }
            if label.is_some() {
                *label = Some(source.summary.source_label.clone());
            }
        }
        let mut result = WorkspaceHandoffResult {
            source: source.source,
            from_node_id: source.node,
            to_node_id: t.node.clone(),
            to_adapter: t.adapter.clone(),
            target_kind: t.kind,
            to_thread_id: None,
            to_pty_id: None,
            brief_path: None,
            requires_manual_copy: None,
            handoff_id: Some(id.clone()),
            handoff_context: source.summary,
        };
        let data = serde_json::to_string_pretty(&result.handoff_context)
            .map_err(internal)?
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        let text = format!("<handoff_context>\n{data}\n</handoff_context>");
        let controller = peer.unwrap_or(self.mesh.identity.node_id());
        let record = self.handoff_record(controller, &id)?;
        if let Some(receipt) = record.read(&digest)? {
            receipt.restore(&mut result)?;
            if let Some(ref tid) = result.to_thread_id {
                let thread = self.thread(tid)?;
                if thread.mount_id != mount_id {
                    return Err(error(409, "Handoff mount changed"));
                }
                if let Some(peer) = peer {
                    self.authorize_chat(tid, &chat::prefix(peer, &t.node), true)?;
                }
            }
            if let Some(ref pid) = result.to_pty_id {
                self.terminal_record(pid)?;
            }
            return Ok(result);
        }
        match t.kind {
            HandoffTargetKind::Chat => {
                self.check_quota(&t.adapter)?;
                let thread = self.prepare_thread(
                    ThreadCreateParams {
                        target_node_id: t.node,
                        adapter: t.adapter,
                        thread_kind: ThreadKind::Direct,
                        permission_mode: PermissionMode::Ask,
                        project_id,
                        mount_id,
                        issue_id: None,
                        bot_id: None,
                    },
                    Some(root),
                    peer,
                )?;
                let forget_uncreated = || {
                    self.sessions.lock().unwrap().remove(&thread.thread_id);
                };
                let locked = self
                    .try_lock_session_and_workspace(&thread, false)
                    .inspect_err(|_| forget_uncreated())?;
                let turn = TurnId(Uuid::new_v4().to_string());
                let mut fallbacks = vec![];
                for step in &t.fallbacks {
                    if step
                        .node_id
                        .as_ref()
                        .is_none_or(|n| *n == thread.origin_node_id)
                        && self.registry.ensure_enabled(&step.adapter).is_ok()
                    {
                        fallbacks.push(hitchd_orchestrator::ResolvedCandidate {
                            node_id: thread.origin_node_id.clone(),
                            adapter: step.adapter.clone(),
                            model: step.model.clone(),
                            effort: step.effort.clone(),
                            fallback_used: true,
                            skipped: vec![],
                        });
                    }
                }
                let payload = json!({"text":text,"model":t.model,"effort":t.effort,"handoff_id":id,
                    "profile_id":t.profile_id,"max_turn_budget_usd":t.budget});
                record.reserve().inspect_err(|_| forget_uncreated())?;
                let event = self
                    .hub
                    .storage
                    .create_thread_with_message(&thread, &turn, &payload)
                    .inspect_err(|_| {
                        forget_uncreated();
                        record.unstarted();
                    })
                    .map_err(internal)?;
                let started = self
                    .prompt_with_locked_overrides(
                        thread.thread_id.clone(),
                        Prompt::Handoff(event, fallbacks, None),
                        PromptOverrides::default(),
                        Some(locked),
                    )
                    .await;
                if let Err(e) = started {
                    self.hub
                        .fail(
                            &thread.thread_id,
                            &turn,
                            json!({"message":e.message}),
                            now_ms(),
                        )
                        .map_err(internal)?;
                    return Err(e);
                }
                result.to_thread_id = Some(thread.thread_id);
            }
            HandoffTargetKind::Tui => {
                let service = self
                    .pty
                    .as_ref()
                    .ok_or_else(|| error(-32001, "Terminal service not mounted"))?;
                let _guard = self.claim_root(&root, ThreadId(id.clone()))?;
                let request = PtySpawnRequest {
                    target_node_id: t.node,
                    session_kind: PtySessionKind::AgentTuiWorker {
                        adapter: t.adapter,
                        model: t.model,
                        effort: t.effort,
                        extra_args: vec![],
                    },
                    project_id,
                    mount_id,
                    title: None,
                    issue_id: None,
                    cwd: Some(root.to_str().ok_or_else(invalid)?.to_owned()),
                    create_new_worktree: false,
                    initial_cols: 120,
                    initial_rows: 32,
                };
                record.reserve()?;
                let (session, path) = service
                    .spawn_handoff(request, format!("# Handoff\n\n{text}\n"))
                    .await
                    .inspect_err(|_| record.unstarted())?;
                result.to_pty_id = Some(session.pty_id);
                result.brief_path = Some(path);
                if matches!(result.to_adapter, AdapterKind::CustomAcp { .. }) {
                    result.requires_manual_copy = Some(true);
                }
            }
        }
        record.save(&Receipt::new(&result, digest))?;
        Ok(result)
    }

    pub(super) async fn incoming_handoff(
        self: &Arc<Self>,
        route: hitchd_mesh::relay::Route,
        value: Value,
    ) -> RpcResult<Value> {
        let peer = &route.origin_node_id;
        if !(route.is_direct() || route.is_origin_verified())
            || self
                .mesh
                .peers
                .get_peer(peer)
                .map_err(mesh_error)?
                .is_none()
        {
            return Err(error(403, "Invalid handoff controller"));
        }
        match serde_json::from_value(value).map_err(|_| invalid())? {
            Step::TicketWakeV1(seat, bot) => self.accept_ticket_wake(peer, seat, bot).await,
            Step::TicketContextV1(seat, bot) => self.ticket_wake_context(peer, &seat, &bot).await,
            Step::TicketVerifyV1(id, revision) => self.verify_peer_ticket(peer, id, revision).await,
            Step::RoomV1(command) => self.room_control(peer, command).await,
            Step::ParentV1(command) => {
                let call = serde_json::from_value(command).map_err(|_| invalid())?;
                if !matches!(
                    call,
                    RpcCall::OrchestratorTasksList(_)
                        | RpcCall::OrchestratorHoldSet(_)
                        | RpcCall::OrchestratorGateResolve(_)
                        | RpcCall::OrchestratorTaskCancel(_)
                ) {
                    return Err(invalid());
                }
                self.incoming_chat(route, call).await
            }
            Step::WorkerV1(command) => self.receive_direct_worker(peer, command).await,
            Step::GuardedMountWorker(payload) => {
                if !payload["worker"]["target_mount_id"].is_string()
                    || !(payload["worker"]["workspace_strategy"].is_null() || payload["worker"]["workspace_strategy"]=="git_worktree")
                {
                    return Err(invalid());
                }
                self.receive_worker(route, payload);
                Ok(Value::Null)
            }
            Step::Link { id, receipt } => {
                self.local(&receipt.from)?;
                if matches!(
                    &receipt.source,
                    HandoffSource::Terminal { label: Some(_), .. }
                ) || receipt.thread.is_some() == receipt.pty.is_some()
                    || receipt
                        .path
                        .as_deref()
                        .is_some_and(|s| !valid_brief_path(s))
                    || receipt.path.is_some() != receipt.pty.is_some()
                {
                    return Err(invalid());
                }
                match &receipt.source {
                    HandoffSource::Chat { thread_id } => {
                        self.authorize_chat(thread_id, &chat::prefix(peer, &receipt.from), true)?
                    }
                    HandoffSource::Terminal {
                        origin_node_id,
                        pty_id,
                        ..
                    } => {
                        self.local(origin_node_id)?;
                        self.terminal_record(pty_id)?;
                    }
                }
                self.handoff_record(peer, &id)?.link(&receipt)?;
                Ok(Value::Null)
            }
            Step::Check {
                source,
                target,
                id,
                digest,
            } => encode(self.check_chat_target(&target, &source, &id, &digest, Some(peer))?),
            Step::Release { thread_id, active } => {
                self.release_source(&thread_id, active, Some(peer)).await?;
                Ok(Value::Null)
            }
            Step::Prepare(p) => encode(self.prepare_handoff(p, Some(peer)).await?),
            Step::Start {
                source,
                target,
                id,
                digest,
            } => encode(
                self.start_handoff(source, *target, id, digest, Some(peer))
                    .await?,
            ),
        }
    }

    pub(super) async fn send_default_mount_worker(
        &self,
        node: &NodeId,
        payload: Value,
    ) -> RpcResult<()> {
        self.handoff_step(node, Step::GuardedMountWorker(payload))
            .await
    }

    pub(super) async fn ticket_handoff(
        &self,
        node: &NodeId,
        seat: &super::tickets::agents::Seat,
        bot: &BotId,
        context: bool,
    ) -> RpcResult<Value> {
        let step = if context {
            Step::TicketContextV1(seat.clone(), bot.clone())
        } else {
            Step::TicketWakeV1(seat.clone(), bot.clone())
        };
        self.handoff_step(node, step).await
    }

    async fn handoff_step<T: serde::de::DeserializeOwned>(
        &self,
        node: &NodeId,
        step: Step,
    ) -> RpcResult<T> {
        let reply = self
            .mesh
            .request(
                node,
                JsonRpcId::String(Uuid::new_v4().to_string()),
                RpcCall::MeshHandoff(encode(step)?),
            )
            .await?;
        serde_json::from_value(reply).map_err(internal)
    }

    pub(super) async fn workspace_handoff(
        self: &Arc<Self>,
        mut p: WorkspaceHandoffParams,
    ) -> RpcResult<WorkspaceHandoffResult> {
        let local = self.mesh.identity.node_id();
        let node = match &p.source {
            HandoffSource::Chat { thread_id } => {
                self.chat_owner(thread_id).unwrap_or_else(|| local.clone())
            }
            HandoffSource::Terminal { origin_node_id, .. } => origin_node_id.clone(),
        };
        let id = p
            .handoff_id
            .take()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let digest = hash(&p)?;
        let t = self.handoff_target(&p)?;
        let record = self.handoff_record(local, &id)?;
        if let Some(done) = record.read(&digest)?
            && (done.to != t.node || done.adapter != t.adapter)
        {
            return Err(error(409, "Handoff target changed"));
        }
        let to = t.node.clone();
        let adapter = t.adapter.clone();
        let kind = t.kind;
        let source: Prepared = if self.remote(&node) {
            self.handoff_step(&node, Step::Prepare(p.clone())).await?
        } else {
            self.prepare_handoff(p.clone(), None).await?
        };
        if source.node != node || !same_source(&p.source, &source.source) {
            return Err(invalid());
        }
        if let HandoffSource::Chat { thread_id } = &p.source
            && kind == HandoffTargetKind::Chat
        {
            // Only the originally observed turn may be released after the target accepts the mount.
            let release = if self.remote(&to) {
                self.handoff_step::<bool>(
                    &to,
                    Step::Check {
                        source: source.clone(),
                        target: Box::new(t.clone()),
                        id: id.clone(),
                        digest: digest.clone(),
                    },
                )
                .await?
            } else {
                self.check_chat_target(&t, &source, &id, &digest, None)?
            };
            if release {
                if self.remote(&node) {
                    self.handoff_step::<()>(
                        &node,
                        Step::Release {
                            thread_id: thread_id.clone(),
                            active: source.active.clone(),
                        },
                    )
                    .await?;
                } else {
                    self.release_source(thread_id, source.active.clone(), None)
                        .await?;
                }
            }
        }
        let result: WorkspaceHandoffResult = if self.remote(&to) {
            self.handoff_step(
                &to,
                Step::Start {
                    source,
                    target: Box::new(t),
                    id: id.clone(),
                    digest: digest.clone(),
                },
            )
            .await?
        } else {
            self.start_handoff(source, t, id.clone(), digest.clone(), None)
                .await?
        };
        if result.to_node_id != to
            || result.from_node_id != node
            || result.to_adapter != adapter
            || result.target_kind != kind
            || !same_source(&p.source, &result.source)
            || result.handoff_id.as_ref() != Some(&id)
            || result.to_thread_id.is_some() != (kind == HandoffTargetKind::Chat)
            || result.to_pty_id.is_some() != (kind == HandoffTargetKind::Tui)
            || result.brief_path.is_some() != (kind == HandoffTargetKind::Tui)
            || result
                .to_thread_id
                .as_ref()
                .is_some_and(|tid| self.remote(&to) && self.chat_owner(tid).as_ref() != Some(&to))
            || result
                .brief_path
                .as_ref()
                .is_some_and(|path| !valid_brief_path(path))
        {
            return Err(invalid());
        }
        if node != to || &to != local {
            let receipt = Receipt::new(&result, digest);
            if &to != local {
                record.link(&receipt)?;
            }
            if &node != local && node != to {
                self.handoff_step::<()>(&node, Step::Link { id, receipt })
                    .await?;
            }
        }
        Ok(result)
    }
}

fn valid_brief_path(path: &str) -> bool {
    path.strip_prefix("handoff-briefs/brief-")
        .and_then(|s| s.strip_suffix(".md"))
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric()))
}

fn same_source(a: &HandoffSource, b: &HandoffSource) -> bool {
    match (a, b) {
        (
            HandoffSource::Terminal {
                origin_node_id: a,
                pty_id: x,
                ..
            },
            HandoffSource::Terminal {
                origin_node_id: b,
                pty_id: y,
                ..
            },
        ) => a == b && x == y,
        _ => a == b,
    }
}

fn hash(input: &impl Serialize) -> RpcResult<String> {
    use sha2::{Digest, Sha256};
    Ok(hex::encode(Sha256::digest(
        serde_json::to_vec(input).map_err(internal)?,
    )))
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Receipt {
    digest: String,
    from: NodeId,
    source: HandoffSource,
    to: NodeId,
    adapter: AdapterKind,
    thread: Option<ThreadId>,
    pty: Option<PtySessionId>,
    path: Option<String>,
}

impl Receipt {
    fn new(r: &WorkspaceHandoffResult, digest: String) -> Self {
        let mut source = r.source.clone();
        if let HandoffSource::Terminal { label, .. } = &mut source {
            *label = None;
        }
        Self {
            digest,
            from: r.from_node_id.clone(),
            source,
            to: r.to_node_id.clone(),
            adapter: r.to_adapter.clone(),
            thread: r.to_thread_id.clone(),
            pty: r.to_pty_id.clone(),
            path: r.brief_path.clone(),
        }
    }
    fn restore(self, r: &mut WorkspaceHandoffResult) -> RpcResult<()> {
        if self.from != r.from_node_id
            || self.to != r.to_node_id
            || self.adapter != r.to_adapter
            || !same_source(&self.source, &r.source)
        {
            return Err(invalid());
        }
        r.to_thread_id = self.thread;
        r.to_pty_id = self.pty;
        r.brief_path = self.path;
        if matches!(r.to_adapter, AdapterKind::CustomAcp { .. }) && r.to_pty_id.is_some() {
            r.requires_manual_copy = Some(true);
        }
        Ok(())
    }
}

struct Record(PathBuf);

impl GatewayState {
    fn handoff_record(&self, controller: &NodeId, id: &str) -> RpcResult<Record> {
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            return Err(invalid());
        }
        let dir = self
            .data_dir()
            .canonicalize()
            .map_err(internal)?
            .join("handoff-links");
        std::fs::create_dir_all(&dir).map_err(internal)?;
        if dir.canonicalize().map_err(internal)? != dir {
            return Err(invalid());
        }
        Ok(Record(dir.join(hash(&(controller, id))?)))
    }
}

impl Record {
    fn link(&self, receipt: &Receipt) -> RpcResult<()> {
        if let Some(existing) = self.read(&receipt.digest)? {
            return if existing == *receipt {
                Ok(())
            } else {
                Err(error(409, "Conflicting handoff link"))
            };
        }
        self.reserve()?;
        self.save(receipt)
    }

    fn read(&self, digest: &str) -> RpcResult<Option<Receipt>> {
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        match self.0.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Ok(m) if m.is_file() && m.len() < 8192 => {}
            _ => return Err(invalid()),
        }
        let receipt: Receipt =
            serde_json::from_slice(&std::fs::read(&self.0).map_err(internal)?)
                .map_err(|_| error(409, "Handoff pending verification; do not relaunch"))?;
        if receipt.digest != digest {
            return Err(error(409, "Handoff ID already used with different input"));
        }
        Ok(Some(receipt))
    }
    fn unstarted(&self) {
        let _ = std::fs::remove_file(&self.0);
    }
    fn reserve(&self) -> RpcResult<()> {
        // A crash between launch and the receipt must never start a second process.
        std::fs::File::create_new(&self.0).map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => error(409, "Handoff already pending"),
            _ => internal(e),
        })?;
        Ok(())
    }
    fn save(&self, r: &Receipt) -> RpcResult<()> {
        let mut file =
            tempfile::NamedTempFile::new_in(self.0.parent().unwrap()).map_err(internal)?;
        serde_json::to_writer(&mut file, r).map_err(internal)?;
        file.as_file().sync_all().map_err(internal)?;
        file.persist(&self.0).map_err(internal)?;
        Ok(())
    }
}
