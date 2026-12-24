use crate::{context_firewall::bounded, *};
use git2::{
    IndexAddOption, Oid, Repository, RepositoryState, ResetType, WorktreeLockStatus,
    build::CheckoutBuilder,
};
use hitchd_protocol::*;
use hitchd_workspace::{WorktreeManager, workspace_diff};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{Mutex, broadcast},
    task::spawn_blocking,
};

#[derive(Clone)]
pub struct ArenaManager {
    service: WorkerOrchestrator,
    root: PathBuf,
    updates: broadcast::Sender<ArenaSession>,
    gate: Arc<Mutex<()>>,
}

impl ArenaManager {
    pub fn new(service: WorkerOrchestrator, worktree_root: PathBuf) -> Self {
        Self {
            service,
            root: worktree_root,
            updates: broadcast::channel(64).0,
            gate: Default::default(),
        }
    }
    pub fn subscribe(&self) -> broadcast::Receiver<ArenaSession> {
        self.updates.subscribe()
    }

    fn manager(&self, source: &str) -> WorktreeManager {
        WorktreeManager {
            source: source.into(),
            worktree_root: self.root.clone(),
            redactor: self.service.redactor.clone(),
            setup_timeout: Duration::ZERO,
        }
    }

    fn get(&self, id: &ArenaId) -> Result<ArenaSession> {
        self.service
            .storage
            .get_arena_session(id)?
            .ok_or(OrchestratorError::Invalid("unknown or discarded arena"))
    }

    fn save(&self, arena: &mut ArenaSession) -> Result<()> {
        arena.updated_at_ms = now_ms();
        self.service.storage.upsert_arena_session(arena)?;
        *arena = self.get(&arena.arena_id)?;
        let _ = self.updates.send(arena.clone());
        Ok(())
    }

    pub async fn create_arena(&self, params: ArenaCreateParams) -> Result<ArenaSession> {
        if params.candidates.len() < 2 || params.prompt.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "arena needs a prompt and at least two candidates",
            ));
        }
        let base = {
            let repo = Repository::open(&params.source_repo_path)?;
            if repo.is_bare() {
                return Err(OrchestratorError::Invalid("bare repository"));
            }
            repo.revparse_single(params.base_ref.as_deref().unwrap_or("HEAD"))?
                .peel_to_commit()?
                .id()
        };
        let mut arena = ArenaSession {
            arena_id: ArenaId(id()),
            title: params.title,
            prompt: params.prompt.clone(),
            source_repo_path: params.source_repo_path,
            base_ref: base.to_string(),
            candidates: vec![],
            adopted_candidate_id: None,
            created_at_ms: now_ms(),
            updated_at_ms: 0,
        };
        let mut plans = vec![];
        for spec in params.candidates {
            let request = WorkerSpawnRequest {
                profile_id: spec.profile_id.clone(),
                node_id: spec.node_id,
                adapter: spec.adapter,
                model: spec.model,
                effort: spec.effort,
                prompt: params.prompt.clone(),
                workspace_path: None,
            };
            let (plan, target, error) = match self
                .service
                .plan(&CallerScope::default(), request.clone())
                .await
            {
                Ok(plan) => {
                    let target = plan.target.clone();
                    (Some(plan), target, None)
                }
                Err(error @ OrchestratorError::Unavailable(_)) => {
                    let profile = match &request.profile_id {
                        Some(id) => self.service.storage.get_worker_profile(id)?,
                        None => None,
                    };
                    let adapter = request
                        .adapter
                        .or_else(|| profile.as_ref().map(|p| p.primary_adapter.clone()));
                    let node = request
                        .node_id
                        .or_else(|| profile.as_ref().and_then(|p| p.default_node_id.clone()));
                    let (Some(adapter), Some(node_id)) = (adapter, node) else {
                        return Err(error);
                    };
                    let target = ResolvedCandidate {
                        node_id,
                        adapter,
                        model: request.model,
                        effort: request.effort,
                        fallback_used: false,
                        skipped: vec![],
                    };
                    (
                        None,
                        target,
                        Some(bounded(
                            &error.to_string(),
                            4096,
                            &self.service.redactor,
                            &mut false,
                        )),
                    )
                }
                Err(error) => return Err(error),
            };
            arena.candidates.push(ArenaCandidate {
                candidate_id: id(),
                profile_id: spec.profile_id,
                label: spec
                    .label
                    .unwrap_or_else(|| format!("{:?}", target.adapter)),
                node_id: target.node_id.clone(),
                adapter: target.adapter.clone(),
                model: target.model.clone(),
                effort: target.effort.clone(),
                thread_id: ThreadId(id()),
                worktree_path: None,
                status: if error.is_some() {
                    ArenaCandidateStatus::Failed
                } else {
                    ArenaCandidateStatus::Preparing
                },
                summary: None,
                error,
            });
            plans.push(plan);
        }
        let _guard = self.gate.lock().await;
        self.save(&mut arena)?;
        let manager = self.manager(&arena.source_repo_path);
        let mut targets = BTreeMap::new();
        for (candidate, plan) in arena.candidates.iter_mut().zip(plans) {
            let Some(mut plan) = plan else { continue };
            let name = &candidate.candidate_id;
            let result: Result<()> = async {
                let path = manager.prepare_worktree(name, &[], &[], |_| {}).await?;
                candidate.worktree_path = Some(
                    path.to_str()
                        .ok_or(OrchestratorError::Invalid("non-UTF8 worktree path"))?
                        .into(),
                );
                spawn_blocking(move || -> Result<()> {
                    let linked = Repository::open(path)?;
                    linked.set_head_detached(base)?;
                    linked.reset(
                        &linked.find_commit(base)?.into_object(),
                        ResetType::Hard,
                        None,
                    )?;
                    Ok(())
                })
                .await??;
                plan.request.workspace_path = candidate.worktree_path.clone();
                let (_, selected) = self
                    .service
                    .start(
                        &CallerScope::default(),
                        plan,
                        WorkerRunId(name.clone()),
                        candidate.thread_id.clone(),
                    )
                    .await?;
                targets.insert(name.clone(), selected);
                Ok(())
            }
            .await;
            match result {
                Ok(()) => candidate.status = ArenaCandidateStatus::Running,
                Err(error) => {
                    candidate.status = ArenaCandidateStatus::Failed;
                    candidate.error = Some(bounded(
                        &error.to_string(),
                        4096,
                        &self.service.redactor,
                        &mut false,
                    ));
                    self.clean_failed(&arena.source_repo_path, candidate)
                        .await?;
                }
            }
        }
        self.save(&mut arena)?;
        let service = self.clone();
        let arena_id = arena.arena_id.clone();
        tokio::spawn(async move {
            if let Err(error) = service.track(&arena_id, targets).await {
                eprintln!(
                    "arena update failed: {}",
                    service.service.redactor.redact_str(&error.to_string())
                );
            }
        });
        Ok(arena)
    }

    async fn clean_failed(&self, source: &str, candidate: &mut ArenaCandidate) -> Result<()> {
        let manager = self.manager(source);
        let failed = candidate.clone();
        match spawn_blocking(move || remove_candidate(&manager, &failed)).await? {
            Ok(_) => candidate.worktree_path = None,
            Err(err) => {
                let message = format!(
                    "{}; cleanup failed: {err}",
                    candidate.error.as_deref().unwrap_or("worker failed")
                );
                candidate.error = Some(bounded(&message, 4096, &self.service.redactor, &mut false));
            }
        }
        Ok(())
    }

    async fn track(
        &self,
        id: &ArenaId,
        targets: BTreeMap<String, tokio::sync::watch::Receiver<ResolvedCandidate>>,
    ) -> Result<()> {
        let mut changes = self.service.changes.subscribe();
        loop {
            {
                let _guard = self.gate.lock().await;
                let Some(mut arena) = self.service.storage.get_arena_session(id)? else {
                    return Ok(());
                };
                let mut changed = false;
                for c in arena
                    .candidates
                    .iter_mut()
                    .filter(|c| c.status == ArenaCandidateStatus::Running)
                {
                    let run = self
                        .service
                        .worker_inspect(
                            &CallerScope::default(),
                            &WorkerRunId(c.candidate_id.clone()),
                        )
                        .await?;
                    let selected = targets[&c.candidate_id].borrow().clone();
                    if c.node_id != selected.node_id
                        || c.adapter != selected.adapter
                        || c.model != selected.model
                        || c.effort != selected.effort
                    {
                        c.node_id = selected.node_id;
                        c.adapter = selected.adapter;
                        c.model = selected.model;
                        c.effort = selected.effort;
                        changed = true;
                    }
                    c.status = match run.status {
                        WorkerRunStatus::Completed => ArenaCandidateStatus::Completed,
                        WorkerRunStatus::Cancelled | WorkerRunStatus::Failed => {
                            ArenaCandidateStatus::Failed
                        }
                        _ => continue,
                    };
                    if let Some(report) = run.report {
                        c.summary = Some(report.summary);
                        c.error = report.error_summary;
                    }
                    if c.status == ArenaCandidateStatus::Failed {
                        self.clean_failed(&arena.source_repo_path, c).await?;
                    }
                    changed = true;
                }
                if changed {
                    self.save(&mut arena)?;
                }
                if !arena
                    .candidates
                    .iter()
                    .any(|c| c.status == ArenaCandidateStatus::Running)
                {
                    return Ok(());
                }
            }
            changes
                .changed()
                .await
                .map_err(|_| OrchestratorError::Invalid("worker channel closed"))?;
        }
    }

    pub async fn candidate_diffs(&self, id: &ArenaId) -> Result<BTreeMap<String, Vec<DiffFile>>> {
        let _guard = self.gate.lock().await;
        let arena = self.get(id)?;
        let manager = self.manager(&arena.source_repo_path);
        spawn_blocking(move || {
            let repo = Repository::open(&manager.source)?;
            let base = repo
                .find_commit(Oid::from_str(&arena.base_ref)?)?
                .tree_id()
                .to_string();
            let mut diffs = BTreeMap::new();
            for c in &arena.candidates {
                if c.worktree_path.is_some() {
                    let linked = owned_worktree(&manager, c)?;
                    let files = workspace_diff(linked.workdir().unwrap(), Some(&base))?;
                    diffs.insert(c.candidate_id.clone(), files);
                }
            }
            Ok(diffs)
        })
        .await?
    }

    async fn cancel(&self, arena: &ArenaSession) -> Result<()> {
        for candidate in &arena.candidates {
            if candidate.status == ArenaCandidateStatus::Running
                || candidate.status == ArenaCandidateStatus::Preparing
            {
                let id = WorkerRunId(candidate.candidate_id.clone());
                if self.service.storage.get_worker_run(&id)?.is_some() {
                    self.service
                        .worker_release(&CallerScope::default(), &id)
                        .await?;
                }
            }
        }
        Ok(())
    }

    pub async fn adopt_candidate(
        &self,
        id: &ArenaId,
        candidate_id: &str,
    ) -> Result<ArenaAdoptResult> {
        let guard = self.gate.clone().lock_owned().await;
        let mut arena = self.get(id)?;
        if arena.adopted_candidate_id.as_deref() == Some(candidate_id)
            && arena.candidates.iter().any(|c| c.worktree_path.is_some())
        {
            let manager = self.manager(&arena.source_repo_path);
            let service = self.clone();
            return spawn_blocking(move || {
                let _guard = guard;
                let cleaned_worktrees = cleanup(&manager, &mut arena);
                service.save(&mut arena)?;
                Ok(ArenaAdoptResult {
                    adopted_candidate_id: arena.adopted_candidate_id.clone().unwrap(),
                    arena,
                    applied_files: vec![],
                    cleaned_worktrees: cleaned_worktrees?,
                })
            })
            .await?;
        }
        if arena.adopted_candidate_id.is_some() {
            return Err(OrchestratorError::Invalid("arena already adopted"));
        }
        let winner = arena
            .candidates
            .iter()
            .find(|c| c.candidate_id == candidate_id && c.status == ArenaCandidateStatus::Completed)
            .ok_or(OrchestratorError::Invalid("winner must be completed"))?
            .clone();
        let service = self.clone();
        let manager = self.manager(&arena.source_repo_path);
        validate_source(&Repository::open(&manager.source)?)?;
        for candidate in &arena.candidates {
            if candidate.worktree_path.is_some() {
                owned_worktree(&manager, candidate)?;
            }
        }
        self.cancel(&arena).await?;
        spawn_blocking(move || {
            let _guard = guard;
            arena.adopted_candidate_id = Some(winner.candidate_id.clone());
            for candidate in &mut arena.candidates {
                candidate.status = if candidate.candidate_id == winner.candidate_id {
                    ArenaCandidateStatus::Adopted
                } else {
                    ArenaCandidateStatus::Discarded
                };
            }
            let applied_files = apply(&manager, &mut arena, &winner, &service)?;
            let cleaned_worktrees = cleanup(&manager, &mut arena);
            service.save(&mut arena)?;
            Ok(ArenaAdoptResult {
                arena,
                adopted_candidate_id: winner.candidate_id,
                applied_files,
                cleaned_worktrees: cleaned_worktrees?,
            })
        })
        .await?
    }

    pub async fn discard_arena(&self, id: &ArenaId) -> Result<ArenaDiscardResult> {
        let guard = self.gate.clone().lock_owned().await;
        let mut arena = self.get(id)?;
        if arena.adopted_candidate_id.is_some() {
            return Err(OrchestratorError::Invalid("arena already adopted"));
        }
        self.cancel(&arena).await?;
        let service = self.clone();
        spawn_blocking(move || {
            let _guard = guard;
            let cleaned_worktrees = cleanup(&service.manager(&arena.source_repo_path), &mut arena)?;
            for candidate in &mut arena.candidates {
                candidate.status = ArenaCandidateStatus::Discarded;
            }
            let discarded = service
                .service
                .storage
                .delete_arena_session(&arena.arena_id)?;
            let _ = service.updates.send(arena);
            Ok(ArenaDiscardResult {
                discarded,
                cleaned_worktrees,
            })
        })
        .await?
    }
}

// Never reset or clean a path merely because it was recorded in SQLite.
fn owned_worktree(manager: &WorktreeManager, c: &ArenaCandidate) -> Result<Repository> {
    let name = &c.candidate_id;
    let invalid = OrchestratorError::Invalid("missing, locked or mismatched arena worktree");
    if uuid::Uuid::parse_str(name).is_err() {
        return Err(invalid);
    }
    let path = manager.worktree_root.join(name);
    let repo = Repository::open(&manager.source)?;
    let branch = format!("hitch-{name}");
    let tree = repo.find_worktree(&branch)?;
    tree.validate()?;
    let linked = Repository::open(&path)?;
    let actual = path.canonicalize()?;
    if !matches!(tree.is_locked()?, WorktreeLockStatus::Unlocked)
        || actual != manager.worktree_root.canonicalize()?.join(name)
        || actual != tree.path().canonicalize()?
        || actual
            != linked
                .workdir()
                .ok_or(OrchestratorError::Invalid("bare worktree"))?
                .canonicalize()?
        || linked.path().canonicalize()?
            != repo
                .commondir()
                .join("worktrees")
                .join(branch)
                .canonicalize()?
        || !linked.path().join("hitch-created").try_exists()?
    {
        return Err(invalid);
    }
    Ok(linked)
}

fn remove_candidate(
    manager: &WorktreeManager,
    candidate: &ArenaCandidate,
) -> Result<Option<String>> {
    if candidate.worktree_path.is_none() {
        return Ok(None);
    }
    let path = manager.worktree_root.join(&candidate.candidate_id);
    if path.try_exists()? {
        let repo = owned_worktree(manager, candidate)?;
        let head = repo.head()?.peel_to_commit()?;
        repo.set_head_detached(head.id())?;
        repo.reset(
            head.as_object(),
            ResetType::Hard,
            Some(CheckoutBuilder::new().force().remove_untracked(true)),
        )?;
        repo.checkout_head(Some(CheckoutBuilder::new().force().remove_untracked(true)))?;
        drop(head);
        drop(repo);
        manager.remove_worktree(&candidate.candidate_id)?;
        return Ok(Some(path.to_string_lossy().into_owned()));
    }
    Ok(None)
}

fn cleanup(manager: &WorktreeManager, arena: &mut ArenaSession) -> Result<Vec<String>> {
    let mut cleaned = vec![];
    for candidate in &mut arena.candidates {
        if let Some(path) = remove_candidate(manager, candidate)? {
            cleaned.push(path);
        }
        candidate.worktree_path = None;
    }
    Ok(cleaned)
}

fn validate_source(repo: &Repository) -> Result<()> {
    if repo.state() != RepositoryState::Clean || !repo.statuses(None)?.is_empty() {
        return Err(OrchestratorError::Invalid(
            "source repository has uncommitted changes",
        ));
    }
    Ok(())
}

fn apply(
    manager: &WorktreeManager,
    arena: &mut ArenaSession,
    winner: &ArenaCandidate,
    service: &ArenaManager,
) -> Result<Vec<String>> {
    let source = Repository::open(&manager.source)?;
    let linked = owned_worktree(manager, winner)?;
    let base = source
        .find_commit(Oid::from_str(&arena.base_ref)?)?
        .tree()?;
    let head = source.head()?.peel_to_tree()?;
    // Build a complete candidate tree without writing either repository's index.
    let mut index = linked.index()?;
    index.update_all(["*"], None)?;
    index.add_all(["*"], IndexAddOption::DEFAULT, None)?;
    let candidate = source.find_tree(index.write_tree()?)?;
    let mut merged = source.merge_trees(&base, &head, &candidate, None)?;
    if merged.has_conflicts() {
        return Err(OrchestratorError::Invalid(
            "candidate conflicts with source HEAD",
        ));
    }
    let result = source.find_tree(merged.write_tree_to(&source)?)?;
    let diff = source.diff_tree_to_tree(Some(&head), Some(&result), None)?;
    let mut files = vec![];
    for delta in diff.deltas() {
        let path = delta
            .new_file()
            .path()
            .and_then(Path::to_str)
            .ok_or(OrchestratorError::Invalid("non-UTF8 change"))?;
        if delta.status() == git2::Delta::Added && manager.source.join(path).try_exists()? {
            return Err(OrchestratorError::Invalid(
                "existing file would be overwritten",
            ));
        }
        files.push(path.to_owned());
    }
    validate_source(&source)?;
    source.checkout_tree(
        result.as_object(),
        Some(
            CheckoutBuilder::new()
                .dry_run()
                .overwrite_ignored(false)
                .update_index(false),
        ),
    )?;
    let mut checkout = CheckoutBuilder::new();
    checkout.safe().overwrite_ignored(false).update_index(false);
    let applied = match source.checkout_tree(result.as_object(), Some(&mut checkout)) {
        Err(error) if error.code() == git2::ErrorCode::Conflict => return Err(error.into()),
        Err(error) => Err(error.into()),
        Ok(()) => service.save(arena),
    };
    if let Err(error) = applied {
        // Restore only the paths touched by this checkout, keeping HEAD and the index intact.
        if !files.is_empty() {
            let mut rollback = CheckoutBuilder::new();
            rollback
                .force()
                .disable_pathspec_match(true)
                .remove_untracked(true)
                .update_index(false);
            for path in &files {
                rollback.path(path);
            }
            source.checkout_tree(head.as_object(), Some(&mut rollback))?;
        }
        return Err(error);
    }
    Ok(files)
}
