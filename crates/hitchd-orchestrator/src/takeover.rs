//! Project takeover contract management, role handoff, and dispatch authorization.

use crate::{
    OrchestratorError, Result,
    bot_host::{assert_node_visible, validate_bot_id, validate_timestamp},
};
use hitchd_protocol::{
    BotId, NodeId, ProfileId, ProjectId, ProjectTakeover, TakeoverBindParams, TakeoverId,
    TakeoverListParams, TakeoverUnbindParams,
};
use hitchd_storage::{Storage, StorageError};
use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex},
};
use tokio::sync::broadcast;

/// Manages project-to-bot takeover bindings, atomic role handoff, and dispatch checks.
#[derive(Clone)]
pub struct ProjectTakeoverManager {
    storage: Arc<Storage>,
    updates: broadcast::Sender<ProjectTakeover>,
    auto_broadcast: bool,
    write_lock: Arc<Mutex<()>>,
}

impl ProjectTakeoverManager {
    pub fn new(storage: Arc<Storage>) -> Self {
        Self {
            storage,
            updates: broadcast::channel(64).0,
            auto_broadcast: true,
            write_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ProjectTakeover> {
        self.updates.subscribe()
    }

    /// Exposes the broadcast sender so `BotHostManager` can publish takeover deactivations.
    pub fn update_sender(&self) -> broadcast::Sender<ProjectTakeover> {
        self.updates.clone()
    }

    /// Defers WebSocket update broadcasts to the gateway after canonical HLC replication commits.
    pub fn with_deferred_broadcast(mut self) -> Self {
        self.auto_broadcast = false;
        self
    }

    /// Publishes an authoritative takeover record (with canonical `last_hlc_key`) to subscribers.
    pub fn publish_update(&self, takeover: ProjectTakeover) {
        let _ = self.updates.send(takeover);
    }

    pub fn bind(&self, params: TakeoverBindParams, now_ms: i64) -> Result<ProjectTakeover> {
        let (saved, _) = self.bind_with_deactivated(params, now_ms)?;
        Ok(saved)
    }

    pub fn bind_with_deactivated(
        &self,
        params: TakeoverBindParams,
        now_ms: i64,
    ) -> Result<(ProjectTakeover, Vec<ProjectTakeover>)> {
        validate_timestamp(now_ms)?;
        validate_bot_id(&params.bot_id)?;
        if params.project_id.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "project_id must not be empty",
            ));
        }
        let role = params.role.trim();
        if role.is_empty() {
            return Err(OrchestratorError::Invalid(
                "takeover role must not be empty",
            ));
        }
        let takeover_id = match params.takeover_id {
            Some(id) => {
                if id.0.trim().is_empty() {
                    return Err(OrchestratorError::Invalid(
                        "takeover_id must not be empty",
                    ));
                }
                id
            }
            None => TakeoverId(crate::id()),
        };
        let allowed_profiles = normalize_profiles(params.allowed_profiles)?;

        let _guard = self.lock_writes()?;
        let existing_hlc = self
            .storage
            .get_project_takeover(&takeover_id)?
            .map(|t| t.last_hlc_key)
            .unwrap_or_default();
        let record = ProjectTakeover {
            takeover_id: takeover_id.clone(),
            project_id: params.project_id,
            bot_id: params.bot_id,
            role: role.to_owned(),
            autonomy_mode: params.autonomy_mode,
            allowed_profiles,
            active: true,
            last_hlc_key: existing_hlc,
        };
        let deactivated = match self.storage.bind_takeover_atomic(&record) {
            Ok(deactivated) => deactivated,
            Err(StorageError::ProjectNotFound) => {
                return Err(OrchestratorError::Invalid("unknown or deleted project"));
            }
            Err(StorageError::BotNotFound) => {
                return Err(OrchestratorError::Invalid("unknown or deleted bot"));
            }
            Err(err) => return Err(err.into()),
        };
        if self.auto_broadcast {
            for prev in &deactivated {
                let _ = self.updates.send(prev.clone());
            }
        }
        let saved = self
            .storage
            .get_project_takeover(&takeover_id)?
            .ok_or(OrchestratorError::Invalid(
                "failed to load saved project takeover",
            ))?;
        if self.auto_broadcast {
            let _ = self.updates.send(saved.clone());
        }
        Ok((saved, deactivated))
    }

    pub fn unbind(&self, params: TakeoverUnbindParams, now_ms: i64) -> Result<bool> {
        validate_timestamp(now_ms)?;
        if params.takeover_id.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "takeover_id must not be empty",
            ));
        }
        let _guard = self.lock_writes()?;
        let changed = self
            .storage
            .deactivate_project_takeover(&params.takeover_id.0, "")?;
        if changed
            && self.auto_broadcast
            && let Some(updated) = self.storage.get_project_takeover(&params.takeover_id)?
        {
            let _ = self.updates.send(updated);
        }
        Ok(changed)
    }

    pub fn get(&self, takeover_id: &TakeoverId) -> Result<Option<ProjectTakeover>> {
        if takeover_id.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "takeover_id must not be empty",
            ));
        }
        Ok(self.storage.get_project_takeover(takeover_id)?)
    }

    pub fn list(&self, params: TakeoverListParams) -> Result<Vec<ProjectTakeover>> {
        Ok(self
            .storage
            .list_project_takeovers(params.project_id.as_ref(), params.bot_id.as_ref())?)
    }

    /// Jointly verifies:
    /// 1. The bot holds an active takeover on the project;
    /// 2. `target_node_id` is inside the bot's `visible_nodes` fence;
    /// 3. If `allowed_profiles` is non-empty, `profile_id` is whitelisted.
    pub fn assert_bot_can_dispatch(
        &self,
        project_id: &ProjectId,
        bot_id: &BotId,
        profile_id: &ProfileId,
        target_node_id: &NodeId,
    ) -> Result<ProjectTakeover> {
        validate_bot_id(bot_id)?;
        if project_id.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "project_id must not be empty",
            ));
        }
        if profile_id.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "profile_id must not be empty",
            ));
        }
        if target_node_id.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "target_node_id must not be empty",
            ));
        }

        self.storage
            .get_project(project_id)?
            .ok_or(OrchestratorError::Invalid("unknown or deleted project"))?;
        let bot = self
            .storage
            .get_bot(bot_id)?
            .ok_or(OrchestratorError::Invalid("unknown or deleted bot"))?;
        assert_node_visible(&bot, target_node_id)?;

        let active_takeovers: Vec<ProjectTakeover> = self
            .storage
            .list_project_takeovers(Some(project_id), Some(bot_id))?
            .into_iter()
            .filter(|t| t.active)
            .collect();
        if active_takeovers.is_empty() {
            return Err(OrchestratorError::Invalid(
                "bot has no active takeover for project",
            ));
        }

        active_takeovers
            .into_iter()
            .find(|t| t.allowed_profiles.is_empty() || t.allowed_profiles.contains(profile_id))
            .ok_or(OrchestratorError::Invalid(
                "profile_id is not allowed by active project takeover",
            ))
    }

    fn lock_writes(&self) -> Result<std::sync::MutexGuard<'_, ()>> {
        self.write_lock
            .lock()
            .map_err(|_| OrchestratorError::Backend("takeover write lock poisoned".into()))
    }
}

fn normalize_profiles(profiles: Vec<ProfileId>) -> Result<Vec<ProfileId>> {
    let mut set = BTreeSet::new();
    for profile in profiles {
        if profile.0.trim().is_empty() {
            return Err(OrchestratorError::Invalid(
                "allowed_profiles contains empty profile_id",
            ));
        }
        set.insert(profile.0);
    }
    Ok(set.into_iter().map(ProfileId).collect())
}
