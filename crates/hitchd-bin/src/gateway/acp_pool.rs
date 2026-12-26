use super::GatewayState;
use std::time::{Duration, Instant};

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

impl GatewayState {
    pub(super) async fn reap_idle_sessions(&self) {
        loop {
            tokio::time::sleep(ACP_REAP_INTERVAL).await;
            self.reap_idle_sessions_at(Instant::now(), AcpIdlePoolPolicy::default());
        }
    }

    pub fn reap_idle_sessions_at(&self, now: Instant, policy: AcpIdlePoolPolicy) -> usize {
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
