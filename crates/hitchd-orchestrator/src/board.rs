use crate::{OrchestratorError, Result, id, now_ms};
use async_trait::async_trait;
use hitchd_protocol::{
    BoardColumnState, BoardComment, BoardCommentAddParams, BoardCommentAuthorKind, BoardIssue,
    BoardIssueCreateParams, BoardIssueDeleteResult, BoardIssueListParams, BoardIssueMoveParams,
    BoardIssueMoveResult, BoardIssueUpdateParams, BoardUpdateEvent, BoardVerifyRunParams,
    CommentId, InboxItem, IssueId, MountRole, Project, ProjectId, ProjectMount, ProjectSummary,
    VerifyGateReceipt,
};
use hitchd_storage::{SecretRedactor, Storage};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::{Mutex, broadcast};

const DEFAULT_MAX_AUTO_CYCLES: u32 = 3;
const CHANNEL_CAPACITY: usize = 256;
const MAX_STDERR_BYTES: usize = 8_192;

#[async_trait]
pub trait BoardVerifyExecutor: Send + Sync {
    async fn run_verify(
        &self,
        project: &Project,
        mount: &ProjectMount,
        issue: &BoardIssue,
        commands: &[String],
    ) -> Result<VerifyGateReceipt>;
}

#[async_trait]
pub trait BoardSteerSink: Send + Sync {
    async fn inject_steer(&self, issue: &BoardIssue, comment: &BoardComment) -> Result<()>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct NoopSteerSink;

#[async_trait]
impl BoardSteerSink for NoopSteerSink {
    async fn inject_steer(&self, _issue: &BoardIssue, _comment: &BoardComment) -> Result<()> {
        Ok(())
    }
}

#[derive(Clone)]
pub struct BoardEngine {
    storage: Arc<Storage>,
    verify_executor: Arc<dyn BoardVerifyExecutor>,
    steer_sink: Arc<dyn BoardSteerSink>,
    redactor: SecretRedactor,
    board_tx: broadcast::Sender<BoardUpdateEvent>,
    inbox_tx: broadcast::Sender<InboxItem>,
    op_lock: Arc<Mutex<()>>,
}

impl BoardEngine {
    pub fn new(
        storage: Arc<Storage>,
        verify_executor: Arc<dyn BoardVerifyExecutor>,
        steer_sink: Arc<dyn BoardSteerSink>,
        redactor: SecretRedactor,
    ) -> Self {
        let (board_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        let (inbox_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        Self {
            storage,
            verify_executor,
            steer_sink,
            redactor,
            board_tx,
            inbox_tx,
            op_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn subscribe_board(&self) -> broadcast::Receiver<BoardUpdateEvent> {
        self.board_tx.subscribe()
    }

    pub fn subscribe_inbox(&self) -> broadcast::Receiver<InboxItem> {
        self.inbox_tx.subscribe()
    }

    pub fn storage(&self) -> &Arc<Storage> {
        &self.storage
    }

    pub fn redactor(&self) -> &SecretRedactor {
        &self.redactor
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectSummary>> {
        Ok(self.storage.list_project_summaries()?)
    }

    pub fn get_project(&self, project_id: &ProjectId) -> Result<Project> {
        self.storage
            .get_project(project_id)?
            .ok_or(OrchestratorError::Invalid("project not found"))
    }

    pub fn list_issues(&self, params: BoardIssueListParams) -> Result<Vec<BoardIssue>> {
        Ok(self
            .storage
            .list_board_issues(params.project_id.as_ref(), params.column_state)?)
    }

    pub fn get_issue(&self, issue_id: &IssueId) -> Result<BoardIssue> {
        self.storage
            .get_board_issue(issue_id)?
            .ok_or(OrchestratorError::Invalid("issue not found"))
    }

    pub fn list_comments(&self, issue_id: &IssueId) -> Result<Vec<BoardComment>> {
        let _ = self.get_issue(issue_id)?;
        Ok(self.storage.list_board_comments(issue_id)?)
    }

    pub async fn create_issue(&self, params: BoardIssueCreateParams) -> Result<BoardIssue> {
        if params.title.trim().is_empty() {
            return Err(OrchestratorError::Invalid("issue title must not be empty"));
        }

        let _guard = self.op_lock.lock().await;
        let project = self.get_project(&params.project_id)?;

        let issue_id = match params.issue_id {
            Some(id) => {
                if id.0.trim().is_empty() {
                    return Err(OrchestratorError::Invalid("issue_id must not be empty"));
                }
                if self.redactor.redact_str(&id.0) != id.0 {
                    return Err(OrchestratorError::Invalid("issue_id contains a secret"));
                }
                if self.storage.get_board_issue(&id)?.is_some() {
                    return Err(OrchestratorError::Invalid("issue_id already exists"));
                }
                id
            }
            None => IssueId(format!("issue-{}", id())),
        };

        let target_mount = match &params.target_mount_id {
            Some(mount_id) => Some(self.require_project_mount(&params.project_id, mount_id)?),
            None => None,
        };

        let project_issues = self.load_project_issue_map(&params.project_id)?;

        if let Some(ref parent_id) = params.parent_issue_id {
            validate_parent_link(&issue_id, parent_id, &project_issues)?;
        }

        let blocked_by = dedup_issue_ids(params.blocked_by);
        validate_blocked_by(&issue_id, &blocked_by, &project_issues)?;

        let has_open_blockers = blocked_by
            .iter()
            .any(|dep| project_issues[dep].column_state != BoardColumnState::Done);

        let column_state = match params.column_state {
            Some(BoardColumnState::InProgress) if has_open_blockers => {
                return Err(OrchestratorError::Invalid(
                    "cannot create issue in in_progress while blocked_by dependencies are incomplete",
                ));
            }
            Some(state @ (BoardColumnState::InReview | BoardColumnState::Done)) => {
                let effective_cmds = effective_verify_commands(&project, target_mount.as_ref());
                if !effective_cmds.is_empty() {
                    return Err(OrchestratorError::Invalid(
                        "cannot create issue directly in in_review or done when verify_commands are configured",
                    ));
                }
                state
            }
            Some(state) => state,
            None => {
                if has_open_blockers {
                    BoardColumnState::Blocked
                } else {
                    BoardColumnState::Todo
                }
            }
        };

        let issue = BoardIssue {
            issue_id,
            project_id: params.project_id,
            parent_issue_id: params.parent_issue_id,
            title: self.redactor.redact_str(&params.title),
            description_md: self.redactor.redact_str(&params.description_md),
            column_state,
            target_mount_id: params.target_mount_id,
            blocked_by,
            assigned_profile: params.assigned_profile,
            auto_retry_count: 0,
            verify_receipt: None,
            last_hlc_key: String::new(),
            deleted: false,
        };

        self.storage.upsert_board_issue(&issue)?;
        self.emit_board_update(&issue, None);
        Ok(issue)
    }

    pub async fn update_issue(&self, params: BoardIssueUpdateParams) -> Result<BoardIssue> {
        let _guard = self.op_lock.lock().await;
        let mut issue = self.get_issue(&params.issue_id)?;
        let project_issues = self.load_project_issue_map(&issue.project_id)?;

        if let Some(title) = params.title {
            if title.trim().is_empty() {
                return Err(OrchestratorError::Invalid("issue title must not be empty"));
            }
            issue.title = self.redactor.redact_str(&title);
        }

        if let Some(description_md) = params.description_md {
            issue.description_md = self.redactor.redact_str(&description_md);
        }

        if let Some(opt_mount) = params.target_mount_id {
            if let Some(ref mount_id) = opt_mount {
                let _ = self.require_project_mount(&issue.project_id, mount_id)?;
            }
            if issue.target_mount_id != opt_mount {
                issue.verify_receipt = None;
            }
            issue.target_mount_id = opt_mount;
        }

        if let Some(opt_profile) = params.assigned_profile {
            issue.assigned_profile = opt_profile;
        }

        if let Some(opt_parent) = params.parent_issue_id {
            if let Some(ref parent_id) = opt_parent {
                validate_parent_link(&issue.issue_id, parent_id, &project_issues)?;
            }
            issue.parent_issue_id = opt_parent;
        }

        if let Some(blocked_by) = params.blocked_by {
            let deduped = dedup_issue_ids(blocked_by);
            validate_blocked_by(&issue.issue_id, &deduped, &project_issues)?;
            issue.blocked_by = deduped;
        }

        self.storage.upsert_board_issue(&issue)?;
        self.emit_board_update(&issue, None);
        Ok(issue)
    }

    pub async fn delete_issue(&self, issue_id: &IssueId) -> Result<BoardIssueDeleteResult> {
        let _guard = self.op_lock.lock().await;
        let existing = self.storage.get_board_issue(issue_id)?;
        let deleted = self.storage.delete_board_issue(issue_id)?;
        if deleted
            && let Some(mut issue) = existing
        {
            issue.deleted = true;
            self.emit_board_update(&issue, None);
        }
        Ok(BoardIssueDeleteResult { deleted })
    }

    pub async fn move_issue(&self, params: BoardIssueMoveParams) -> Result<BoardIssueMoveResult> {
        Ok(self.move_issue_with_unlocks(params).await?.0)
    }

    pub async fn move_issue_with_unlocks(
        &self,
        params: BoardIssueMoveParams,
    ) -> Result<(BoardIssueMoveResult, Vec<BoardIssue>)> {
        let bypass_human = params.bypass_gate_by_human == Some(true);

        // Phase 1: Validate preconditions under lock and determine whether an external
        // deterministic verify gate must run before entering InReview.
        let verify_plan = {
            let _guard = self.op_lock.lock().await;
            let mut issue = self.get_issue(&params.issue_id)?;
            let project = self.get_project(&issue.project_id)?;
            let max_cycles = effective_max_auto_cycles(&project);
            let is_loop_halted = issue.column_state == BoardColumnState::Blocked
                && issue.auto_retry_count >= max_cycles;

            if is_loop_halted && !bypass_human {
                return Err(OrchestratorError::Invalid(
                    "issue is loop-halted and requires human override to resume",
                ));
            }

            if params.target_column == BoardColumnState::InProgress {
                if issue.auto_retry_count >= max_cycles && !bypass_human {
                    return Err(OrchestratorError::Invalid(
                        "issue reached max_auto_cycles and requires human override",
                    ));
                }
                let project_issues = self.load_project_issue_map(&issue.project_id)?;
                if has_incomplete_blockers(&issue, &project_issues) {
                    return Err(OrchestratorError::Invalid(
                        "cannot move issue to in_progress while blocked_by dependencies are not done",
                    ));
                }
            }

            if params.target_column == BoardColumnState::Done
                && !bypass_human
                && let Some((mount, commands)) = self.resolve_verify_target(&project, &issue)?
                && !self.has_valid_verify_receipt(&issue, &mount, &commands)
            {
                return Err(OrchestratorError::Invalid(
                    "cannot move issue to done without a passing verify_receipt for the current mount",
                ));
            }

            if params.target_column == BoardColumnState::InReview && !bypass_human {
                let resolved = self.resolve_verify_target(&project, &issue)?;
                if let Some((mount, commands)) = resolved {
                    Some((project, mount, issue, commands))
                } else {
                    issue.column_state = BoardColumnState::InReview;
                    self.storage.upsert_board_issue(&issue)?;
                    self.emit_board_update(&issue, None);
                    self.emit_review_ready(&issue);
                    return Ok((
                        BoardIssueMoveResult {
                            issue,
                            gate_passed: None,
                            receipt: None,
                            loop_halted: false,
                            unlocked_issue_ids: Vec::new(),
                        },
                        Vec::new(),
                    ));
                }
            } else {
                if bypass_human
                    && matches!(
                        params.target_column,
                        BoardColumnState::Todo | BoardColumnState::InProgress
                    )
                {
                    issue.auto_retry_count = 0;
                }

                issue.column_state = params.target_column;
                self.storage.upsert_board_issue(&issue)?;
                self.emit_board_update(&issue, None);

                if params.target_column == BoardColumnState::InReview {
                    self.emit_review_ready(&issue);
                }

                let unlocked = if params.target_column == BoardColumnState::Done {
                    self.unlock_downstream_issues(&project, &issue.issue_id)?
                } else {
                    Vec::new()
                };

                return Ok((
                    BoardIssueMoveResult {
                        issue,
                        gate_passed: None,
                        receipt: None,
                        loop_halted: false,
                        unlocked_issue_ids: unlocked
                            .iter()
                            .map(|item| item.issue_id.clone())
                            .collect(),
                    },
                    unlocked,
                ));
            }
        };

        // Phase 2: Execute verify_commands outside the lock so concurrent reads/comments/other
        // issues are not head-of-line blocked.
        let (project_snapshot, mount, issue_snapshot, commands) =
            verify_plan.expect("verify_plan is always Some here");
        let raw_receipt = self
            .verify_executor
            .run_verify(&project_snapshot, &mount, &issue_snapshot, &commands)
            .await?;
        let receipt = self.sanitize_receipt(raw_receipt);

        // Phase 3: Re-acquire lock, re-read latest state, commit receipt and column transition.
        let _guard = self.op_lock.lock().await;
        let mut issue = self.get_issue(&params.issue_id)?;
        let project = self.get_project(&issue.project_id)?;
        let max_cycles = effective_max_auto_cycles(&project);
        if issue.column_state == BoardColumnState::Blocked && issue.auto_retry_count >= max_cycles {
            return Err(OrchestratorError::Invalid(
                "issue is loop-halted and requires human override to resume",
            ));
        }

        issue.verify_receipt = Some(receipt.clone());

        if receipt.exit_code == 0 {
            issue.column_state = BoardColumnState::InReview;
            self.storage.upsert_board_issue(&issue)?;
            self.emit_board_update(&issue, None);
            self.emit_review_ready(&issue);
            Ok((
                BoardIssueMoveResult {
                    issue,
                    gate_passed: Some(true),
                    receipt: Some(receipt),
                    loop_halted: false,
                    unlocked_issue_ids: Vec::new(),
                },
                Vec::new(),
            ))
        } else {
            issue.auto_retry_count = issue.auto_retry_count.saturating_add(1);
            let loop_halted = issue.auto_retry_count >= max_cycles;
            issue.column_state = if loop_halted {
                BoardColumnState::Blocked
            } else {
                BoardColumnState::InProgress
            };
            self.storage.upsert_board_issue(&issue)?;

            let detail = receipt
                .stderr_tail
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("verify_commands exited with non-zero status");
            let reason = self.redactor.redact_str(&format!(
                "Verify gate failed (exit_code={}, attempt {}/{}): {}",
                receipt.exit_code, issue.auto_retry_count, max_cycles, detail
            ));

            let comment = BoardComment {
                comment_id: CommentId(format!("comment-{}", id())),
                issue_id: issue.issue_id.clone(),
                author_kind: BoardCommentAuthorKind::System,
                author_id: "hitchd-verify-gate".to_owned(),
                is_steer: false,
                body_md: reason.clone(),
                artifact_ids: Vec::new(),
                created_at_ms: now_ms(),
            };
            let stored_comment = self.storage.insert_board_comment(&comment)?;

            self.emit_board_update(&issue, Some(stored_comment));
            if loop_halted {
                let _ = self.inbox_tx.send(InboxItem::LoopHalted {
                    issue_id: issue.issue_id.clone(),
                    project_id: issue.project_id.clone(),
                    title: issue.title.clone(),
                    auto_retry_count: issue.auto_retry_count,
                    reason,
                    created_at_ms: now_ms(),
                });
            }

            Ok((
                BoardIssueMoveResult {
                    issue,
                    gate_passed: Some(false),
                    receipt: Some(receipt),
                    loop_halted,
                    unlocked_issue_ids: Vec::new(),
                },
                Vec::new(),
            ))
        }
    }

    pub async fn add_comment(&self, params: BoardCommentAddParams) -> Result<BoardComment> {
        if params.body_md.trim().is_empty() {
            return Err(OrchestratorError::Invalid("comment body must not be empty"));
        }

        let (issue, stored) = {
            let _guard = self.op_lock.lock().await;
            let issue = self.get_issue(&params.issue_id)?;
            let comment = BoardComment {
                comment_id: CommentId(format!("comment-{}", id())),
                issue_id: issue.issue_id.clone(),
                author_kind: params.author_kind,
                author_id: self.redactor.redact_str(&params.author_id),
                is_steer: params.is_steer,
                body_md: params.body_md,
                artifact_ids: params.artifact_ids,
                created_at_ms: now_ms(),
            };
            let stored = self.storage.insert_board_comment(&comment)?;
            (issue, stored)
        };

        if stored.is_steer {
            self.steer_sink.inject_steer(&issue, &stored).await?;
        }
        self.emit_board_update(&issue, Some(stored.clone()));
        Ok(stored)
    }

    pub async fn run_verify(&self, params: BoardVerifyRunParams) -> Result<VerifyGateReceipt> {
        let (project, mount, issue, commands) = {
            let _guard = self.op_lock.lock().await;
            let issue = self.get_issue(&params.issue_id)?;
            let project = self.get_project(&issue.project_id)?;
            let Some((mount, commands)) = self.resolve_verify_target(&project, &issue)? else {
                return Err(OrchestratorError::Invalid(
                    "no verify_commands configured for issue or project",
                ));
            };
            (project, mount, issue, commands)
        };

        let raw_receipt = self
            .verify_executor
            .run_verify(&project, &mount, &issue, &commands)
            .await?;
        let receipt = self.sanitize_receipt(raw_receipt);

        let _guard = self.op_lock.lock().await;
        let mut latest = self.get_issue(&params.issue_id)?;
        latest.verify_receipt = Some(receipt.clone());
        self.storage.upsert_board_issue(&latest)?;
        self.emit_board_update(&latest, None);
        Ok(receipt)
    }

    fn require_project_mount(
        &self,
        project_id: &ProjectId,
        mount_id: &hitchd_protocol::MountId,
    ) -> Result<ProjectMount> {
        let mount = self
            .storage
            .get_mount(mount_id)?
            .ok_or(OrchestratorError::Invalid("target mount not found"))?;
        if &mount.project_id != project_id {
            return Err(OrchestratorError::Invalid(
                "target mount belongs to another project",
            ));
        }
        Ok(mount)
    }

    fn resolve_verify_target(
        &self,
        project: &Project,
        issue: &BoardIssue,
    ) -> Result<Option<(ProjectMount, Vec<String>)>> {
        if let Some(ref mount_id) = issue.target_mount_id {
            let mount = self.require_project_mount(&project.project_id, mount_id)?;
            let cmds = effective_verify_commands(project, Some(&mount));
            if cmds.is_empty() {
                return Ok(None);
            }
            return Ok(Some((mount, cmds)));
        }

        let project_cmds = non_empty_commands(&project.verify_commands);
        if project_cmds.is_empty() {
            return Ok(None);
        }

        let mounts = self.storage.list_mounts(Some(&project.project_id))?;
        let fallback_mount = mounts
            .iter()
            .find(|m| m.role == MountRole::PrimaryDev)
            .cloned()
            .or_else(|| {
                if mounts.len() == 1 {
                    mounts.into_iter().next()
                } else {
                    None
                }
            })
            .ok_or(OrchestratorError::Invalid(
                "target_mount_id is required to execute verify_commands",
            ))?;
        Ok(Some((fallback_mount, project_cmds)))
    }

    fn load_project_issue_map(
        &self,
        project_id: &ProjectId,
    ) -> Result<HashMap<IssueId, BoardIssue>> {
        let issues = self.storage.list_board_issues(Some(project_id), None)?;
        Ok(issues
            .into_iter()
            .map(|issue| (issue.issue_id.clone(), issue))
            .collect())
    }

    fn unlock_downstream_issues(
        &self,
        project: &Project,
        completed_issue_id: &IssueId,
    ) -> Result<Vec<BoardIssue>> {
        let max_cycles = effective_max_auto_cycles(project);
        let project_issues = self
            .storage
            .list_board_issues(Some(&project.project_id), None)?;
        let states: HashMap<IssueId, BoardColumnState> = project_issues
            .iter()
            .map(|issue| (issue.issue_id.clone(), issue.column_state))
            .collect();

        let mut unlocked = Vec::new();
        for mut candidate in project_issues {
            if &candidate.issue_id == completed_issue_id {
                continue;
            }
            if candidate.column_state != BoardColumnState::Blocked {
                continue;
            }
            if candidate.auto_retry_count >= max_cycles {
                continue;
            }
            if !candidate.blocked_by.contains(completed_issue_id) {
                continue;
            }
            let all_blockers_done = candidate.blocked_by.iter().all(|dep| {
                states
                    .get(dep)
                    .is_none_or(|state| *state == BoardColumnState::Done)
            });
            if all_blockers_done {
                candidate.column_state = BoardColumnState::Todo;
                self.storage.upsert_board_issue(&candidate)?;
                self.emit_board_update(&candidate, None);
                unlocked.push(candidate);
            }
        }
        Ok(unlocked)
    }

    fn has_valid_verify_receipt(
        &self,
        issue: &BoardIssue,
        mount: &ProjectMount,
        commands: &[String],
    ) -> bool {
        let Some(receipt) = &issue.verify_receipt else {
            return false;
        };
        if receipt.exit_code != 0 || receipt.mount_id != mount.mount_id {
            return false;
        }
        let expected_cmds: Vec<String> = commands
            .iter()
            .map(|cmd| self.redactor.redact_str(cmd))
            .collect();
        receipt.commands_run == expected_cmds
    }

    fn sanitize_receipt(&self, mut receipt: VerifyGateReceipt) -> VerifyGateReceipt {
        receipt.commands_run = receipt
            .commands_run
            .into_iter()
            .map(|cmd| self.redactor.redact_str(&cmd))
            .collect();
        receipt.stderr_tail = receipt
            .stderr_tail
            .map(|tail| bounded_tail(&tail, MAX_STDERR_BYTES, &self.redactor));
        receipt
    }

    fn emit_board_update(&self, issue: &BoardIssue, latest_comment: Option<BoardComment>) {
        let _ = self.board_tx.send(BoardUpdateEvent {
            project_id: issue.project_id.clone(),
            issue: issue.clone(),
            latest_comment,
        });
    }

    fn emit_review_ready(&self, issue: &BoardIssue) {
        let _ = self.inbox_tx.send(InboxItem::ReviewReady {
            issue_id: issue.issue_id.clone(),
            project_id: issue.project_id.clone(),
            title: issue.title.clone(),
            verify_receipt: issue.verify_receipt.clone(),
            created_at_ms: now_ms(),
        });
    }
}

fn effective_max_auto_cycles(project: &Project) -> u32 {
    if project.max_auto_cycles == 0 {
        DEFAULT_MAX_AUTO_CYCLES
    } else {
        project.max_auto_cycles
    }
}

fn bounded_tail(value: &str, limit: usize, redactor: &SecretRedactor) -> String {
    let clean = redactor.redact_str(value);
    if clean.len() <= limit {
        return clean;
    }
    let mut start = clean.len() - limit;
    while start < clean.len() && !clean.is_char_boundary(start) {
        start += 1;
    }
    clean[start..].to_owned()
}

pub(crate) fn non_empty_commands(commands: &[String]) -> Vec<String> {
    commands
        .iter()
        .filter(|cmd| !cmd.trim().is_empty())
        .cloned()
        .collect()
}

pub(crate) fn effective_verify_commands(
    project: &Project,
    mount: Option<&ProjectMount>,
) -> Vec<String> {
    if let Some(mount) = mount {
        let mount_cmds = non_empty_commands(&mount.verify_commands);
        if !mount_cmds.is_empty() {
            return mount_cmds;
        }
    }
    non_empty_commands(&project.verify_commands)
}

fn dedup_issue_ids(ids: Vec<IssueId>) -> Vec<IssueId> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if seen.insert(id.clone()) {
            out.push(id);
        }
    }
    out
}

fn has_incomplete_blockers(
    issue: &BoardIssue,
    project_issues: &HashMap<IssueId, BoardIssue>,
) -> bool {
    issue.blocked_by.iter().any(|dep| {
        project_issues
            .get(dep)
            .is_some_and(|blocker| blocker.column_state != BoardColumnState::Done)
    })
}

fn validate_parent_link(
    issue_id: &IssueId,
    parent_id: &IssueId,
    project_issues: &HashMap<IssueId, BoardIssue>,
) -> Result<()> {
    if parent_id == issue_id {
        return Err(OrchestratorError::Invalid(
            "parent_issue_id cycle detected",
        ));
    }
    if !project_issues.contains_key(parent_id) {
        return Err(OrchestratorError::Invalid(
            "parent_issue_id not found in project",
        ));
    }
    let mut visited = HashSet::new();
    visited.insert(issue_id.clone());
    let mut cursor = Some(parent_id.clone());
    while let Some(curr) = cursor {
        if !visited.insert(curr.clone()) {
            return Err(OrchestratorError::Invalid(
                "parent_issue_id cycle detected",
            ));
        }
        cursor = project_issues
            .get(&curr)
            .and_then(|node| node.parent_issue_id.clone());
    }
    Ok(())
}

fn validate_blocked_by(
    issue_id: &IssueId,
    blocked_by: &[IssueId],
    project_issues: &HashMap<IssueId, BoardIssue>,
) -> Result<()> {
    for dep in blocked_by {
        if dep == issue_id {
            return Err(OrchestratorError::Invalid("blocked_by cycle detected"));
        }
        if !project_issues.contains_key(dep) {
            return Err(OrchestratorError::Invalid(
                "blocked_by issue not found in project",
            ));
        }
    }

    let mut graph: HashMap<&IssueId, Vec<&IssueId>> =
        HashMap::with_capacity(project_issues.len() + 1);
    for (id, node) in project_issues {
        if id != issue_id {
            graph.insert(id, node.blocked_by.iter().collect());
        }
    }
    graph.insert(issue_id, blocked_by.iter().collect());

    if has_directed_cycle(&graph) {
        return Err(OrchestratorError::Invalid("blocked_by cycle detected"));
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VisitState {
    Visiting,
    Visited,
}

fn has_directed_cycle(graph: &HashMap<&IssueId, Vec<&IssueId>>) -> bool {
    let mut state: HashMap<&IssueId, VisitState> = HashMap::with_capacity(graph.len());
    for &node in graph.keys() {
        if !state.contains_key(node) && dfs_cycle(node, graph, &mut state) {
            return true;
        }
    }
    false
}

fn dfs_cycle<'a>(
    node: &'a IssueId,
    graph: &HashMap<&'a IssueId, Vec<&'a IssueId>>,
    state: &mut HashMap<&'a IssueId, VisitState>,
) -> bool {
    state.insert(node, VisitState::Visiting);
    if let Some(neighbors) = graph.get(node) {
        for &next in neighbors {
            match state.get(next) {
                Some(VisitState::Visiting) => return true,
                Some(VisitState::Visited) => continue,
                None => {
                    if dfs_cycle(next, graph, state) {
                        return true;
                    }
                }
            }
        }
    }
    state.insert(node, VisitState::Visited);
    false
}
