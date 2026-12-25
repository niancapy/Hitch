//! Deterministic Rust-side `verify_commands` gate executor.
//!
//! Runs mount verification commands strictly outside LLM processes via
//! `ManagedChild`, captures the real Git worktree tree OID using the shadow
//! in-memory index (never mutating `HEAD` or the user index), and redacts +
//! UTF-8-safely truncates `stderr_tail`.

use std::fs;
use std::path::PathBuf;
use std::process::ExitStatus;
use std::time::{Duration, Instant};

use hitchd_acp::process_cage::{
    ManagedCommandSpec, ProcessCageError, StdioMode, spawn_and_capture,
};
use hitchd_protocol::{MAX_SAFE_INTEGER, MountId, NodeId, VerifyGateReceipt};
use hitchd_storage::SecretRedactor;

use crate::checkpoint::snapshot_workdir_tree_oid;
use crate::{Result, WorkspaceError};

/// Default maximum UTF-8 byte length retained in `VerifyRunOutcome::stderr_tail`.
pub const DEFAULT_MAX_STDERR_BYTES: usize = 8_192;

/// Default per-command timeout when constructing a spec with `VerifyCommandSpec::new`.
pub const DEFAULT_VERIFY_TIMEOUT: Duration = Duration::from_secs(300);

/// Deterministic non-zero exit code mapped when a verify command times out.
pub const VERIFY_TIMEOUT_EXIT_CODE: i32 = 124;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyCommandSpec {
    pub mount_id: String,
    pub executed_on_node: NodeId,
    pub workdir: PathBuf,
    pub commands: Vec<String>,
    pub timeout_per_command: Duration,
    /// Maximum UTF-8 byte length retained for `stderr_tail`.
    /// Passing `0` uses `DEFAULT_MAX_STDERR_BYTES` (8192).
    pub max_stderr_bytes: usize,
}

impl VerifyCommandSpec {
    pub fn new(
        mount_id: impl Into<String>,
        executed_on_node: NodeId,
        workdir: impl Into<PathBuf>,
        commands: Vec<String>,
    ) -> Self {
        Self {
            mount_id: mount_id.into(),
            executed_on_node,
            workdir: workdir.into(),
            commands,
            timeout_per_command: DEFAULT_VERIFY_TIMEOUT,
            max_stderr_bytes: DEFAULT_MAX_STDERR_BYTES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyRunOutcome {
    pub mount_id: MountId,
    pub executed_on_node: NodeId,
    pub git_tree_oid: String,
    pub commands_run: Vec<String>,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub stderr_tail: Option<String>,
}

impl VerifyRunOutcome {
    pub fn passed(&self) -> bool {
        self.exit_code == 0
    }

    pub fn to_receipt(&self) -> VerifyGateReceipt {
        VerifyGateReceipt {
            mount_id: self.mount_id.clone(),
            executed_on_node: self.executed_on_node.clone(),
            git_tree_oid: self.git_tree_oid.clone(),
            commands_run: self.commands_run.clone(),
            exit_code: self.exit_code,
            duration_ms: self.duration_ms,
            stderr_tail: self.stderr_tail.clone(),
        }
    }

    pub fn into_receipt(self) -> VerifyGateReceipt {
        VerifyGateReceipt {
            mount_id: self.mount_id,
            executed_on_node: self.executed_on_node,
            git_tree_oid: self.git_tree_oid,
            commands_run: self.commands_run,
            exit_code: self.exit_code,
            duration_ms: self.duration_ms,
            stderr_tail: self.stderr_tail,
        }
    }
}

impl From<VerifyRunOutcome> for VerifyGateReceipt {
    fn from(outcome: VerifyRunOutcome) -> Self {
        outcome.into_receipt()
    }
}

#[derive(Clone, Default)]
pub struct VerifyRunner {
    redactor: SecretRedactor,
}

impl VerifyRunner {
    pub fn new(redactor: SecretRedactor) -> Self {
        Self { redactor }
    }

    pub async fn run(&self, spec: &VerifyCommandSpec) -> Result<VerifyRunOutcome> {
        run_verify_commands(spec, &self.redactor).await
    }
}

/// Execute `spec.commands` sequentially inside `spec.workdir` using `ManagedChild`.
///
/// Short-circuits on the first non-zero exit status or per-command timeout,
/// always redacts `.env*` and registered secrets before UTF-8-safe tail
/// truncation, and snapshots the Git worktree tree OID without touching `HEAD`
/// or the real Git index.
pub async fn run_verify_commands(
    spec: &VerifyCommandSpec,
    redactor: &SecretRedactor,
) -> Result<VerifyRunOutcome> {
    if spec.commands.is_empty() {
        return Err(WorkspaceError::InvalidVerifySpec(
            "verify_commands must not be empty".into(),
        ));
    }
    if spec.commands.iter().any(|cmd| cmd.trim().is_empty()) {
        return Err(WorkspaceError::InvalidVerifySpec(
            "verify_commands must not contain blank commands".into(),
        ));
    }
    if spec.timeout_per_command.is_zero() {
        return Err(WorkspaceError::InvalidVerifySpec(
            "timeout_per_command must be greater than zero".into(),
        ));
    }

    let started_at = Instant::now();
    let workdir = spec.workdir.clone();
    let preload_redactor = redactor.clone();
    let _initial_tree_oid = tokio::task::spawn_blocking(move || -> Result<String> {
        let meta = fs::metadata(&workdir).map_err(|err| {
            WorkspaceError::InvalidVerifySpec(format!(
                "workdir is not accessible ({}): {err}",
                workdir.display()
            ))
        })?;
        if !meta.is_dir() {
            return Err(WorkspaceError::InvalidVerifySpec(format!(
                "workdir is not a directory: {}",
                workdir.display()
            )));
        }
        preload_redactor.load_workspace_env_files(&workdir)?;
        snapshot_workdir_tree_oid(&workdir)
    })
    .await??;

    let mut commands_run = Vec::with_capacity(spec.commands.len());
    let mut stderr_buf = String::new();
    let mut exit_code: i32 = 0;

    for command in &spec.commands {
        commands_run.push(command.clone());
        let cmd_spec = build_shell_command(command, &spec.workdir);
        match spawn_and_capture(cmd_spec, spec.timeout_per_command).await {
            Ok(output) => {
                if !output.stderr.is_empty() {
                    append_stderr(&mut stderr_buf, &String::from_utf8_lossy(&output.stderr));
                }
                if !output.status.success() {
                    exit_code = non_zero_exit_code(output.status);
                    break;
                }
            }
            Err(ProcessCageError::Timeout(limit)) => {
                append_stderr(
                    &mut stderr_buf,
                    &format!(
                        "verify command timed out after {}ms: {command}\n",
                        limit.as_millis()
                    ),
                );
                exit_code = VERIFY_TIMEOUT_EXIT_CODE;
                break;
            }
            Err(other) => return Err(WorkspaceError::Process(other)),
        }
    }

    let workdir = spec.workdir.clone();
    let final_redactor = redactor.clone();
    let git_tree_oid = tokio::task::spawn_blocking(move || -> Result<String> {
        // Reload workspace .env* files in case a verify command created or updated one.
        let _ = final_redactor.load_workspace_env_files(&workdir);
        snapshot_workdir_tree_oid(&workdir)
    })
    .await??;

    // Redact the full stderr buffer BEFORE tail-truncating so a secret
    // spanning the truncation boundary can never leak its trailing bytes.
    let redacted_stderr = redactor.redact_str(&stderr_buf);
    let max_bytes = if spec.max_stderr_bytes == 0 {
        DEFAULT_MAX_STDERR_BYTES
    } else {
        spec.max_stderr_bytes
    };
    let stderr_tail = if redacted_stderr.is_empty() {
        None
    } else {
        let tail = truncate_utf8_tail(&redacted_stderr, max_bytes);
        (!tail.is_empty()).then_some(tail)
    };

    let duration_ms = u64::try_from(started_at.elapsed().as_millis())
        .unwrap_or(u64::MAX)
        .min(MAX_SAFE_INTEGER);

    Ok(VerifyRunOutcome {
        mount_id: MountId(spec.mount_id.clone()),
        executed_on_node: spec.executed_on_node.clone(),
        git_tree_oid,
        commands_run,
        exit_code,
        duration_ms,
        stderr_tail,
    })
}

fn build_shell_command(command: &str, workdir: &std::path::Path) -> ManagedCommandSpec {
    #[cfg(windows)]
    let spec = ManagedCommandSpec::new("cmd.exe").args(["/D", "/S", "/C", command]);
    #[cfg(unix)]
    let spec = ManagedCommandSpec::new("/bin/sh").args(["-lc", command]);
    spec.cwd(workdir)
        .stdin(StdioMode::Null)
        .allow_gui_window(false)
}

fn non_zero_exit_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        if code != 0 {
            return code;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    1
}

fn append_stderr(target: &mut String, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    if !target.is_empty() && !target.ends_with('\n') {
        target.push('\n');
    }
    target.push_str(chunk);
}

fn truncate_utf8_tail(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_owned();
    }
    let mut start = input.len() - max_bytes;
    while start < input.len() && !input.is_char_boundary(start) {
        start += 1;
    }
    input[start..].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_utf8_tail_respects_char_boundaries_and_byte_budget() {
        let text = "abc你好世界🚀end";
        for budget in 0..=text.len() + 2 {
            let tail = truncate_utf8_tail(text, budget);
            assert!(tail.len() <= budget, "budget={budget} tail={tail:?}");
            assert!(text.ends_with(&tail), "budget={budget} tail={tail:?}");
        }
        assert_eq!(truncate_utf8_tail("😀😀", 3), "");
        assert_eq!(truncate_utf8_tail("😀😀", 4), "😀");
        assert_eq!(truncate_utf8_tail("😀😀", 7), "😀");
        assert_eq!(truncate_utf8_tail("😀😀", 8), "😀😀");
    }
}
