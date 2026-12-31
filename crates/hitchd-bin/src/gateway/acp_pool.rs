use super::{
    GatewayState,
    rpc::{RpcResult, internal},
    runtime::disabled,
};
use hitchd_acp::{AcpSessionConfig, process_cage::OsSandboxPolicy, stdio_acp::StdioAcpEndpoint};
use hitchd_protocol::{AdapterKind, PermissionMode};
use std::time::{Duration, Instant};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::task::AbortHandle;

pub const ACP_IDLE_TTL: Duration = Duration::from_secs(10 * 60);
pub const ACP_MAX_IDLE_SESSIONS: usize = 4;
pub const ACP_MIN_IDLE_FOR_CAP: Duration = Duration::from_secs(2 * 60);
pub const ACP_REAP_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug)]
pub struct AcpIdlePoolPolicy {
    pub ttl: Duration,
    pub max_idle_sessions: usize,
    pub min_idle_for_cap: Duration,
}

impl Default for AcpIdlePoolPolicy {
    fn default() -> Self {
        Self {
            ttl: ACP_IDLE_TTL,
            max_idle_sessions: ACP_MAX_IDLE_SESSIONS,
            min_idle_for_cap: ACP_MIN_IDLE_FOR_CAP,
        }
    }
}

const STANDBY_TTL: Duration = Duration::from_secs(120);
const MAX_STANDBY: usize = 2;

#[derive(PartialEq, Eq)]
struct StandbyKey {
    adapter: AdapterKind,
    cwd: PathBuf,
    mode: PermissionMode,
    is_trusted_worktree: bool,
    sandbox: OsSandboxPolicy,
    revision: u64,
}

impl StandbyKey {
    fn new(config: &AcpSessionConfig, revision: u64) -> Self {
        Self {
            adapter: config.adapter.clone(),
            cwd: config.workspace_root.clone(),
            mode: config.permission_mode,
            is_trusted_worktree: config.is_trusted_worktree,
            sandbox: config.os_sandbox.clone(),
            revision,
        }
    }
}

struct Standby {
    key: StandbyKey,
    since: Instant,
    ready: Option<StdioAcpEndpoint>,
    worker: AbortHandle,
}

impl Drop for Standby {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

#[derive(Default)]
pub(super) struct StandbyPool(Mutex<Vec<Standby>>);

impl StandbyPool {
    pub(super) fn discard(&self, adapter: &AdapterKind, cwd: &Path) {
        self.0
            .lock()
            .unwrap()
            .retain(|s| &s.key.adapter != adapter || s.key.cwd != cwd);
    }

    fn live(&self, now: Instant, revision: u64) -> std::sync::MutexGuard<'_, Vec<Standby>> {
        let mut pool = self.0.lock().unwrap();
        pool.retain(|entry| {
            entry.key.revision == revision
                && now.saturating_duration_since(entry.since) < STANDBY_TTL
        });
        pool
    }
}

impl GatewayState {
    pub(super) fn prewarm_stdio(
        self: &Arc<Self>,
        adapter: &AdapterKind,
        cwd: &Path,
        mode: PermissionMode,
    ) {
        if !self.spawner.native_acp()
            || matches!(adapter, AdapterKind::BuiltinPi | AdapterKind::SystemPi)
        {
            return;
        }
        let revision = self.registry.config().config_revision;
        let Ok(slot) = self.registry.ensure_enabled(adapter) else {
            return;
        };
        let config = self.session_config(slot.config, cwd.to_owned(), mode, None, None);
        let key = StandbyKey::new(&config, revision);
        let since = Instant::now();
        let mut pool = self.workspaces.standby.live(since, revision);
        if pool.len() >= MAX_STANDBY || pool.iter().any(|entry| entry.key == key) {
            return;
        }
        let registry = self.registry.clone();
        let state = Arc::downgrade(self);
        let worker = tokio::spawn(async move {
            let deadline = tokio::time::Instant::from_std(since + STANDBY_TTL);
            let result = tokio::time::timeout_at(
                deadline,
                StdioAcpEndpoint::spawn_and_initialize(&registry, config),
            )
            .await;
            {
                let Some(state) = state.upgrade() else { return };
                let mut pool = state
                    .workspaces
                    .standby
                    .live(Instant::now(), registry.config().config_revision);
                let Some(index) = pool
                    .iter()
                    .position(|entry| entry.worker.id() == tokio::task::id())
                else {
                    return;
                };
                let Ok(Ok(endpoint)) = result else {
                    pool.swap_remove(index);
                    eprintln!("hitchd: standby ACP initialization failed");
                    return;
                };
                pool[index].ready = Some(endpoint);
            }
            tokio::time::sleep_until(deadline).await;
            if let Some(state) = state.upgrade() {
                drop(
                    state
                        .workspaces
                        .standby
                        .live(Instant::now(), registry.config().config_revision),
                );
            }
        });
        pool.push(Standby {
            key,
            since,
            ready: None,
            worker: worker.abort_handle(),
        });
    }

    pub(super) fn take_standby(
        &self,
        config: &AcpSessionConfig,
    ) -> RpcResult<Option<StdioAcpEndpoint>> {
        let revision = self.registry.config().config_revision;
        let mut pool = self.workspaces.standby.live(Instant::now(), revision);
        let key = StandbyKey::new(config, revision);
        let Some(index) = pool.iter().position(|entry| entry.key == key) else {
            return Ok(None);
        };
        let Some(mut endpoint) = pool[index].ready.take() else {
            return Ok(None);
        };
        pool.swap_remove(index);
        drop(pool);
        self.registry
            .ensure_enabled(&config.adapter)
            .map_err(disabled)?;
        if self.registry.config().config_revision != revision
            || !endpoint.is_running().map_err(internal)?
        {
            return Ok(None);
        }
        Ok(Some(endpoint))
    }

    pub(super) async fn reap_idle_sessions(&self) {
        loop {
            tokio::time::sleep(ACP_REAP_INTERVAL).await;
            self.reap_idle_sessions_at(Instant::now(), AcpIdlePoolPolicy::default());
        }
    }

    pub fn reap_idle_sessions_at(&self, now: Instant, policy: AcpIdlePoolPolicy) -> usize {
        drop(
            self.workspaces
                .standby
                .live(now, self.registry.config().config_revision),
        );
        let mut idle = Vec::new();
        for (id, session) in self.sessions.lock().unwrap().iter() {
            if !session.turn_guard.is_in_flight()
                && let Some(since) = *session.last_idle_since.lock().unwrap()
                && session
                    .endpoint
                    .try_lock()
                    .is_ok_and(|endpoint| endpoint.is_some())
            {
                idle.push((since, id.clone(), session.clone()));
            }
        }
        idle.sort_unstable_by(|a, b| (a.0, &a.1.0).cmp(&(b.0, &b.1.0)));
        let excess = idle.len().saturating_sub(policy.max_idle_sessions);
        let mut reaped = 0;
        for (since, id, session) in idle {
            let age = now.saturating_duration_since(since);
            if age < policy.ttl && (reaped >= excess || age < policy.min_idle_for_cap) {
                break;
            }
            // A prompt may have started or even settled since the snapshot.
            if let Ok(mut endpoint) = session.endpoint.try_lock()
                && endpoint.is_some()
                && !session.turn_guard.is_in_flight()
                && *session.last_idle_since.lock().unwrap() == Some(since)
            {
                self.retire_endpoint(&id, &session, &mut endpoint);
                reaped += 1;
            }
        }
        reaped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn omp_standby_is_scoped_to_permission_mode_and_revision() {
        let mut config = AcpSessionConfig {
            adapter: AdapterKind::Omp,
            workspace_root: "work".into(),
            permission_mode: PermissionMode::Ask,
            is_trusted_worktree: true,
            os_sandbox: OsSandboxPolicy::Disabled,
            model: None,
            effort: None,
            extra_args: vec![],
            mcp_servers: vec![],
        };
        let ask = StandbyKey::new(&config, 1);
        config.permission_mode = PermissionMode::Auto;
        let auto = StandbyKey::new(&config, 1);
        config.permission_mode = PermissionMode::FullAccess;
        let full = StandbyKey::new(&config, 1);
        assert!(ask != auto && ask != full && auto != full);
        assert!(full != StandbyKey::new(&config, 2));
    }
}
