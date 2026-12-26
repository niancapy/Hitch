use crate::threads::label;
use crate::{Result, Storage, StorageError};
use hitchd_protocol::{
    CachedAgentCapability, CapabilityAuthority, QueuedMessage, QueuedMessageConfig,
    QueuedMessageId, QueuedMessageStatus, ThreadId, ThreadQueueEditResult, TurnContinuationRecord,
    TurnContinuationStatus, TurnId,
};
use rusqlite::{OptionalExtension, Row, TransactionBehavior, params};
use serde_json::Value;

const QUEUE_SELECT: &str = "SELECT queue_id, thread_id, position, text, frozen_config_json,
    attachments_json, status, created_at_ms, updated_at_ms
    FROM thread_message_queue";

const CONTINUATION_SELECT: &str = "SELECT thread_id, interrupted_turn_id, continuation_turn_id,
    attempt_count, status, cancel_reason, created_at_ms, updated_at_ms
    FROM interrupted_turn_continuations";

const CAPABILITY_SELECT: &str = "SELECT adapter_slot, capability_source_version, models_json,
    modes_json, has_model_select, authority, stale_reason, probed_at_ms
    FROM acp_capability_cache";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityCacheUpsertOutcome {
    pub entry: CachedAgentCapability,
    pub kept_authoritative: bool,
}

fn queue_row(row: &Row<'_>) -> Result<QueuedMessage> {
    let queue_id = QueuedMessageId::new(row.get::<_, String>(0)?)
        .map_err(|_| StorageError::InvalidQueuedMessageId)?;
    let position: i64 = row.get(2)?;
    let position = u32::try_from(position).map_err(|_| StorageError::QueuePositionOverflow)?;
    Ok(QueuedMessage {
        queue_id,
        thread_id: ThreadId(row.get(1)?),
        position,
        text: row.get(3)?,
        frozen_config: serde_json::from_str(&row.get::<_, String>(4)?)?,
        attachments: serde_json::from_str(&row.get::<_, String>(5)?)?,
        status: serde_json::from_value(Value::String(row.get(6)?))?,
        created_at_ms: row.get(7)?,
        updated_at_ms: row.get(8)?,
    })
}

fn continuation_row(row: &Row<'_>) -> Result<TurnContinuationRecord> {
    let attempt_count: i64 = row.get(3)?;
    let attempt_count = u32::try_from(attempt_count).unwrap_or(u32::MAX);
    Ok(TurnContinuationRecord {
        thread_id: ThreadId(row.get(0)?),
        interrupted_turn_id: TurnId(row.get(1)?),
        continuation_turn_id: row.get::<_, Option<String>>(2)?.map(TurnId),
        attempt_count,
        status: serde_json::from_value(Value::String(row.get(4)?))?,
        cancel_reason: row.get(5)?,
        created_at_ms: row.get(6)?,
        updated_at_ms: row.get(7)?,
    })
}

fn capability_row(row: &Row<'_>) -> Result<CachedAgentCapability> {
    Ok(CachedAgentCapability {
        adapter_slot: row.get(0)?,
        capability_source_version: row.get(1)?,
        models: serde_json::from_str(&row.get::<_, String>(2)?)?,
        modes: serde_json::from_str(&row.get::<_, String>(3)?)?,
        has_model_select: row.get::<_, i64>(4)? != 0,
        authority: serde_json::from_value(Value::String(row.get(5)?))?,
        stale_reason: row.get(6)?,
        probed_at_ms: row.get(7)?,
    })
}

impl Storage {
    // ========================================================================
    // Thread Message Queue
    // ========================================================================

    /// Atomically allocate a monotonic queue position and persist a queued message.
    pub fn enqueue_thread_message(
        &self,
        queue_id: &QueuedMessageId,
        thread_id: &ThreadId,
        text: &str,
        frozen_config: &QueuedMessageConfig,
        attachments: &[String],
        now_ms: i64,
    ) -> Result<QueuedMessage> {
        queue_id
            .validate()
            .map_err(|_| StorageError::InvalidQueuedMessageId)?;
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let workspace: Option<String> = tx
            .query_row(
                "SELECT workspace_path FROM threads WHERE thread_id = ?1",
                [&thread_id.0],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(StorageError::ThreadNotFound)?;
        self.load_workspace_secrets(workspace.as_deref())?;
        if self.redactor.sensitive_identifier(&queue_id.0)
            || self.redactor.sensitive_identifier(&thread_id.0)
        {
            return Err(StorageError::SensitiveIdentifier);
        }

        let sanitized_text = self.redactor.redact_str(text);
        let config_json = self.redacted_json(frozen_config)?;
        let sanitized_config: QueuedMessageConfig = serde_json::from_str(&config_json)?;
        let attachments_vec = attachments.to_vec();
        let attachments_json = self.redacted_json(&attachments_vec)?;
        let sanitized_attachments: Vec<String> = serde_json::from_str(&attachments_json)?;

        let next_pos: i64 = tx.query_row(
            "SELECT COALESCE(MAX(position) + 1, 0) FROM thread_message_queue WHERE thread_id = ?1",
            [&thread_id.0],
            |row| row.get(0),
        )?;
        let position = u32::try_from(next_pos).map_err(|_| StorageError::QueuePositionOverflow)?;

        tx.execute(
            "INSERT INTO thread_message_queue
             (queue_id, thread_id, position, text, frozen_config_json, attachments_json,
              status, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                queue_id.0,
                thread_id.0,
                i64::from(position),
                sanitized_text,
                config_json,
                attachments_json,
                label(QueuedMessageStatus::Queued)?,
                now_ms,
                now_ms,
            ],
        )?;
        tx.commit()?;
        Ok(QueuedMessage {
            queue_id: queue_id.clone(),
            thread_id: thread_id.clone(),
            position,
            text: sanitized_text,
            frozen_config: sanitized_config,
            attachments: sanitized_attachments,
            status: QueuedMessageStatus::Queued,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        })
    }

    /// Return only currently queued items for a thread ordered by `position ASC`.
    pub fn list_thread_queue(&self, thread_id: &ThreadId) -> Result<Vec<QueuedMessage>> {
        Self::queued_items(&*self.db()?, thread_id)
    }

    fn queued_items(db: &rusqlite::Connection, thread_id: &ThreadId) -> Result<Vec<QueuedMessage>> {
        db.prepare(&format!(
            "{QUEUE_SELECT} WHERE thread_id = ?1 AND status = ?2
                 ORDER BY position ASC, queue_id ASC"
            ))?
            .query_and_then(
                params![thread_id.0, label(QueuedMessageStatus::Queued)?],
                queue_row,
            )?
            .collect()
    }

    /// Edit a queued message in place while keeping `queue_id` and `position` unchanged.
    /// Returns `changed = false` and leaves `updated_at_ms` untouched when content is identical.
    pub fn edit_thread_queue_message(
        &self,
        thread_id: &ThreadId,
        queue_id: &QueuedMessageId,
        text: &str,
        frozen_config: &QueuedMessageConfig,
        attachments: &[String],
        now_ms: i64,
    ) -> Result<ThreadQueueEditResult> {
        queue_id
            .validate()
            .map_err(|_| StorageError::InvalidQueuedMessageId)?;
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = tx
            .query_row(
                &format!(
                    "{QUEUE_SELECT} WHERE thread_id = ?1 AND queue_id = ?2 AND status = ?3"
                ),
                params![thread_id.0, queue_id.0, label(QueuedMessageStatus::Queued)?],
                |row| Ok(queue_row(row)),
            )
            .optional()?
            .transpose()?
            .ok_or(StorageError::QueuedMessageNotFound)?;

        let workspace: Option<String> = tx
            .query_row(
                "SELECT workspace_path FROM threads WHERE thread_id = ?1",
                [&thread_id.0],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        self.load_workspace_secrets(workspace.as_deref())?;

        let sanitized_text = self.redactor.redact_str(text);
        let config_json = self.redacted_json(frozen_config)?;
        let sanitized_config: QueuedMessageConfig = serde_json::from_str(&config_json)?;
        let attachments_vec = attachments.to_vec();
        let attachments_json = self.redacted_json(&attachments_vec)?;
        let sanitized_attachments: Vec<String> = serde_json::from_str(&attachments_json)?;

        if sanitized_text == existing.text
            && sanitized_config == existing.frozen_config
            && sanitized_attachments == existing.attachments
        {
            tx.commit()?;
            return Ok(ThreadQueueEditResult {
                item: existing,
                changed: false,
            });
        }

        tx.execute(
            "UPDATE thread_message_queue
             SET text = ?3, frozen_config_json = ?4, attachments_json = ?5, updated_at_ms = ?6
             WHERE thread_id = ?1 AND queue_id = ?2 AND status = ?7",
            params![
                thread_id.0,
                queue_id.0,
                sanitized_text,
                config_json,
                attachments_json,
                now_ms,
                label(QueuedMessageStatus::Queued)?,
            ],
        )?;
        tx.commit()?;
        Ok(ThreadQueueEditResult {
            item: QueuedMessage {
                text: sanitized_text,
                frozen_config: sanitized_config,
                attachments: sanitized_attachments,
                updated_at_ms: now_ms,
                ..existing
            },
            changed: true,
        })
    }

    /// Cancel a queued message in place; returns false if missing or already dispatched/cancelled.
    pub fn remove_thread_queue_message(
        &self,
        thread_id: &ThreadId,
        queue_id: &QueuedMessageId,
        now_ms: i64,
    ) -> Result<bool> {
        queue_id
            .validate()
            .map_err(|_| StorageError::InvalidQueuedMessageId)?;
        let count = self.db()?.execute(
            "UPDATE thread_message_queue
             SET status = ?3, updated_at_ms = ?4
             WHERE thread_id = ?1 AND queue_id = ?2 AND status = ?5",
            params![
                thread_id.0,
                queue_id.0,
                label(QueuedMessageStatus::Cancelled)?,
                now_ms,
                label(QueuedMessageStatus::Queued)?,
            ],
        )?;
        Ok(count > 0)
    }

    /// Return the head queued message without modifying its status.
    pub fn peek_next_queued_message(
        &self,
        thread_id: &ThreadId,
    ) -> Result<Option<QueuedMessage>> {
        self.db()?
            .query_row(
                &format!(
                    "{QUEUE_SELECT} WHERE thread_id = ?1 AND status = ?2
                     ORDER BY position ASC, queue_id ASC LIMIT 1"
                ),
                params![thread_id.0, label(QueuedMessageStatus::Queued)?],
                |row| Ok(queue_row(row)),
            )
            .optional()?
            .transpose()
    }

    /// Atomically pop the head queued message and mark it `Dispatched`.
    pub fn pop_next_queued_message(
        &self,
        thread_id: &ThreadId,
        now_ms: i64,
    ) -> Result<Option<QueuedMessage>> {
        Ok(self
            .claim_queued_message(thread_id, now_ms)?
            .map(|(item, _)| item))
    }

    /// The dispatched head and ordered remainder share one IMMEDIATE snapshot.
    pub fn claim_queued_message(
        &self,
        thread_id: &ThreadId,
        now_ms: i64,
    ) -> Result<Option<(QueuedMessage, Vec<QueuedMessage>)>> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut items = Self::queued_items(&tx, thread_id)?.into_iter();
        let Some(mut item) = items.next() else {
            tx.commit()?;
            return Ok(None);
        };
        tx.execute(
            "UPDATE thread_message_queue
             SET status = ?3, updated_at_ms = ?4
             WHERE thread_id = ?1 AND queue_id = ?2 AND status = ?5",
            params![
                thread_id.0,
                item.queue_id.0,
                label(QueuedMessageStatus::Dispatched)?,
                now_ms,
                label(QueuedMessageStatus::Queued)?,
            ],
        )?;
        tx.commit()?;
        item.status = QueuedMessageStatus::Dispatched;
        item.updated_at_ms = now_ms;
        Ok(Some((item, items.collect())))
    }

    // ========================================================================
    // Interrupted Turn Continuation (At-Most-Once)
    // ========================================================================

    /// Schedule at most one continuation for an interrupted turn.
    /// Rejects rescheduling and marks `Exhausted` if `attempt_count >= 1` or if
    /// `interrupted_turn_id` was itself a prior `continuation_turn_id`.
    pub fn schedule_turn_continuation(
        &self,
        thread_id: &ThreadId,
        interrupted_turn_id: &TurnId,
        now_ms: i64,
    ) -> Result<TurnContinuationRecord> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM threads WHERE thread_id = ?1",
                [&thread_id.0],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(StorageError::ThreadNotFound);
        }
        if self.redactor.sensitive_identifier(&thread_id.0)
            || self.redactor.sensitive_identifier(&interrupted_turn_id.0)
        {
            return Err(StorageError::SensitiveIdentifier);
        }

        let existing = tx
            .query_row(
                &format!(
                    "{CONTINUATION_SELECT} WHERE thread_id = ?1 AND interrupted_turn_id = ?2"
                ),
                params![thread_id.0, interrupted_turn_id.0],
                |row| Ok(continuation_row(row)),
            )
            .optional()?
            .transpose()?;

        if let Some(mut record) = existing {
            if record.attempt_count >= 1 {
                if record.status != TurnContinuationStatus::Exhausted {
                    tx.execute(
                        "UPDATE interrupted_turn_continuations
                         SET status = ?3, updated_at_ms = ?4
                         WHERE thread_id = ?1 AND interrupted_turn_id = ?2",
                        params![
                            thread_id.0,
                            interrupted_turn_id.0,
                            label(TurnContinuationStatus::Exhausted)?,
                            now_ms,
                        ],
                    )?;
                    record.status = TurnContinuationStatus::Exhausted;
                    record.updated_at_ms = now_ms;
                }
                tx.commit()?;
                return Ok(record);
            }
            // Existing pending/cancelled/exhausted record with attempt_count == 0: never duplicate.
            tx.commit()?;
            return Ok(record);
        }

        // Prevent continuation chaining: if this turn was already a continuation turn, mark Exhausted.
        let was_continuation: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM interrupted_turn_continuations
                 WHERE thread_id = ?1 AND continuation_turn_id = ?2 LIMIT 1",
                params![thread_id.0, interrupted_turn_id.0],
                |row| row.get(0),
            )
            .optional()?;

        let (attempt_count, status) = if was_continuation.is_some() {
            (1u32, TurnContinuationStatus::Exhausted)
        } else {
            (0u32, TurnContinuationStatus::Pending)
        };

        tx.execute(
            "INSERT INTO interrupted_turn_continuations
             (thread_id, interrupted_turn_id, continuation_turn_id, attempt_count,
              status, cancel_reason, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, NULL, ?3, ?4, NULL, ?5, ?6)",
            params![
                thread_id.0,
                interrupted_turn_id.0,
                i64::from(attempt_count),
                label(status)?,
                now_ms,
                now_ms,
            ],
        )?;
        tx.commit()?;
        Ok(TurnContinuationRecord {
            thread_id: thread_id.clone(),
            interrupted_turn_id: interrupted_turn_id.clone(),
            continuation_turn_id: None,
            attempt_count,
            status,
            cancel_reason: None,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        })
    }

    pub fn list_pending_continuations(&self) -> Result<Vec<TurnContinuationRecord>> {
        self.db()?
            .prepare(&format!(
                "{CONTINUATION_SELECT} WHERE status = ?1
                 ORDER BY created_at_ms ASC, thread_id ASC, interrupted_turn_id ASC"
            ))?
            .query_and_then([label(TurnContinuationStatus::Pending)?], continuation_row)?
            .collect()
    }

    /// Mark a pending continuation as `Dispatched` and record its `continuation_turn_id`.
    /// Returns `Ok(None)` if not pending or already attempted.
    pub fn mark_continuation_dispatched(
        &self,
        thread_id: &ThreadId,
        interrupted_turn_id: &TurnId,
        continuation_turn_id: &TurnId,
        now_ms: i64,
    ) -> Result<Option<TurnContinuationRecord>> {
        if self.redactor.sensitive_identifier(&continuation_turn_id.0) {
            return Err(StorageError::SensitiveIdentifier);
        }
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let count = tx.execute(
            "UPDATE interrupted_turn_continuations
             SET continuation_turn_id = ?3,
                 attempt_count = attempt_count + 1,
                 status = ?4,
                 updated_at_ms = ?5
             WHERE thread_id = ?1
               AND interrupted_turn_id = ?2
               AND status = ?6
               AND attempt_count = 0",
            params![
                thread_id.0,
                interrupted_turn_id.0,
                continuation_turn_id.0,
                label(TurnContinuationStatus::Dispatched)?,
                now_ms,
                label(TurnContinuationStatus::Pending)?,
            ],
        )?;
        if count == 0 {
            tx.commit()?;
            return Ok(None);
        }
        let record = tx
            .query_row(
                &format!(
                    "{CONTINUATION_SELECT} WHERE thread_id = ?1 AND interrupted_turn_id = ?2"
                ),
                params![thread_id.0, interrupted_turn_id.0],
                |row| Ok(continuation_row(row)),
            )
            .optional()?
            .transpose()?;
        tx.commit()?;
        Ok(record)
    }

    /// Cancel all pending continuations for a thread (human priority).
    /// Returns the cancelled records for event broadcasting.
    pub fn cancel_pending_continuation_for_thread(
        &self,
        thread_id: &ThreadId,
        reason: Option<&str>,
        now_ms: i64,
    ) -> Result<Vec<TurnContinuationRecord>> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let sanitized_reason = reason.map(|r| self.redactor.redact_str(r));
        let mut pending: Vec<TurnContinuationRecord> = tx
            .prepare(&format!(
                "{CONTINUATION_SELECT} WHERE thread_id = ?1 AND status = ?2
                 ORDER BY created_at_ms ASC, interrupted_turn_id ASC"
            ))?
            .query_and_then(
                params![thread_id.0, label(TurnContinuationStatus::Pending)?],
                continuation_row,
            )?
            .collect::<Result<Vec<_>>>()?;

        if pending.is_empty() {
            tx.commit()?;
            return Ok(Vec::new());
        }

        tx.execute(
            "UPDATE interrupted_turn_continuations
             SET status = ?2, cancel_reason = ?3, updated_at_ms = ?4
             WHERE thread_id = ?1 AND status = ?5",
            params![
                thread_id.0,
                label(TurnContinuationStatus::Cancelled)?,
                sanitized_reason,
                now_ms,
                label(TurnContinuationStatus::Pending)?,
            ],
        )?;
        tx.commit()?;

        for record in &mut pending {
            record.status = TurnContinuationStatus::Cancelled;
            record.cancel_reason = sanitized_reason.clone();
            record.updated_at_ms = now_ms;
        }
        Ok(pending)
    }

    pub fn list_turn_continuations(
        &self,
        thread_id: Option<&ThreadId>,
    ) -> Result<Vec<TurnContinuationRecord>> {
        let db = self.db()?;
        match thread_id {
            Some(tid) => db
                .prepare(&format!(
                    "{CONTINUATION_SELECT} WHERE thread_id = ?1
                     ORDER BY updated_at_ms DESC, created_at_ms DESC, interrupted_turn_id ASC"
                ))?
                .query_and_then([&tid.0], continuation_row)?
                .collect(),
            None => db
                .prepare(&format!(
                    "{CONTINUATION_SELECT}
                     ORDER BY updated_at_ms DESC, created_at_ms DESC, thread_id ASC, interrupted_turn_id ASC"
                ))?
                .query_and_then([], continuation_row)?
                .collect(),
        }
    }

    // ========================================================================
    // ACP Capability Cache (Anti-Degradation)
    // ========================================================================

    /// Upsert an ACP capability cache entry.
    /// Invariant: a `Degraded` entry never overwrites an existing `Authoritative` entry
    /// with the same `adapter_slot` and `capability_source_version` (returns `kept_authoritative = true`).
    pub fn upsert_acp_capability_cache(
        &self,
        entry: &CachedAgentCapability,
    ) -> Result<CapabilityCacheUpsertOutcome> {
        if self.redactor.sensitive_identifier(&entry.adapter_slot) {
            return Err(StorageError::SensitiveIdentifier);
        }
        let sanitized_version = self.redactor.redact_str(&entry.capability_source_version);
        let models_json = self.redacted_json(&entry.models)?;
        let sanitized_models: Vec<String> = serde_json::from_str(&models_json)?;
        let modes_json = self.redacted_json(&entry.modes)?;
        let sanitized_modes: Vec<String> = serde_json::from_str(&modes_json)?;
        let sanitized_stale_reason = entry
            .stale_reason
            .as_deref()
            .map(|r| self.redactor.redact_str(r));

        let sanitized = CachedAgentCapability {
            adapter_slot: entry.adapter_slot.clone(),
            capability_source_version: sanitized_version,
            models: sanitized_models,
            modes: sanitized_modes,
            has_model_select: entry.has_model_select,
            authority: entry.authority,
            stale_reason: sanitized_stale_reason,
            probed_at_ms: entry.probed_at_ms,
        };

        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = tx
            .query_row(
                &format!("{CAPABILITY_SELECT} WHERE adapter_slot = ?1"),
                [&sanitized.adapter_slot],
                |row| Ok(capability_row(row)),
            )
            .optional()?
            .transpose()?;

        if let Some(existing) = existing {
            if existing.authority == CapabilityAuthority::Authoritative
                && sanitized.authority == CapabilityAuthority::Degraded
                && existing.capability_source_version == sanitized.capability_source_version
            {
                tx.commit()?;
                return Ok(CapabilityCacheUpsertOutcome {
                    entry: existing,
                    kept_authoritative: true,
                });
            }
        }

        tx.execute(
            "INSERT INTO acp_capability_cache
             (adapter_slot, capability_source_version, models_json, modes_json,
              has_model_select, authority, stale_reason, probed_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(adapter_slot) DO UPDATE SET
               capability_source_version = excluded.capability_source_version,
               models_json = excluded.models_json,
               modes_json = excluded.modes_json,
               has_model_select = excluded.has_model_select,
               authority = excluded.authority,
               stale_reason = excluded.stale_reason,
               probed_at_ms = excluded.probed_at_ms",
            params![
                sanitized.adapter_slot,
                sanitized.capability_source_version,
                models_json,
                modes_json,
                i64::from(sanitized.has_model_select),
                label(sanitized.authority)?,
                sanitized.stale_reason,
                sanitized.probed_at_ms,
            ],
        )?;
        tx.commit()?;
        Ok(CapabilityCacheUpsertOutcome {
            entry: sanitized,
            kept_authoritative: false,
        })
    }

    pub fn get_acp_capability_cache(
        &self,
        adapter_slot: &str,
    ) -> Result<Option<CachedAgentCapability>> {
        self.db()?
            .query_row(
                &format!("{CAPABILITY_SELECT} WHERE adapter_slot = ?1"),
                [adapter_slot],
                |row| Ok(capability_row(row)),
            )
            .optional()?
            .transpose()
    }

    pub fn list_acp_capability_cache(&self) -> Result<Vec<CachedAgentCapability>> {
        self.db()?
            .prepare(&format!("{CAPABILITY_SELECT} ORDER BY adapter_slot ASC"))?
            .query_and_then([], capability_row)?
            .collect()
    }
}
