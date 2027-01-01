use super::now_ms;
use hitchd_protocol::{ThreadEvent, ThreadEventKind, ThreadId, ThreadStatus, TurnId};
use hitchd_storage::{Result, Storage};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, RwLock, Weak},
};
use tokio::sync::broadcast;

pub struct ThreadEventHub {
    pub storage: Arc<Storage>,
    pub(super) remote_changes: broadcast::Sender<(ThreadId, u64)>,
    publication: RwLock<()>,
    writers: Mutex<HashMap<ThreadId, Weak<Mutex<()>>>>,
    streams: Mutex<HashMap<ThreadId, broadcast::Sender<ThreadEvent>>>,
}

impl ThreadEventHub {
    pub fn new(storage: Storage) -> Self {
        Self {
            storage: Arc::new(storage),
            remote_changes: broadcast::channel(256).0,
            publication: RwLock::default(),
            writers: Mutex::default(),
            streams: Mutex::default(),
        }
    }

    pub fn append(
        &self,
        thread: &ThreadId,
        turn: &TurnId,
        kind: ThreadEventKind,
        payload: &Value,
    ) -> Result<ThreadEvent> {
        self.commit(thread, || {
            self.storage
                .append_thread_event(thread, turn, None, kind, payload, now_ms())
                .map(Some)
        })
        .map(Option::unwrap)
    }

    pub(super) fn finish(
        &self,
        thread: &ThreadId,
        turn: &TurnId,
        (kind, status, payload): (ThreadEventKind, ThreadStatus, Value),
        now: i64,
        release: impl FnOnce(),
    ) -> Result<()> {
        self.commit(thread, || {
            // A failed status write must not leave a replayable terminal event.
            self.storage.update_thread_status(thread, status, now)?;
            let event = self
                .storage
                .append_thread_event(thread, turn, None, kind, &payload, now)?;
            // The next turn can claim the session now, but its writer must wait for our send.
            release();
            Ok(Some(event))
        })?;
        Ok(())
    }

    pub(super) fn fail(
        &self,
        thread: &ThreadId,
        turn: &TurnId,
        payload: Value,
        now: i64,
    ) -> Result<()> {
        self.finish(
            thread,
            turn,
            (ThreadEventKind::TurnFailed, ThreadStatus::Failed, payload),
            now,
            || {},
        )
    }

    fn writer(&self, thread: &ThreadId) -> Arc<Mutex<()>> {
        let mut writers = self.writers.lock().unwrap();
        if let Some(writer) = writers.get(thread).and_then(Weak::upgrade) {
            return writer;
        }
        writers.retain(|_, writer| writer.strong_count() > 0);
        let writer = Arc::new(Mutex::new(()));
        writers.insert(thread.clone(), Arc::downgrade(&writer));
        writer
    }

    pub(super) fn history(
        &self,
        thread: &ThreadId,
        cursor: u64,
        limit: usize,
    ) -> Result<Vec<ThreadEvent>> {
        // Reconnect and lag recovery must not see a persisted terminal event before release.
        let writer = self.writer(thread);
        let _ordered = writer.lock().unwrap();
        self.storage.query_events_after(thread, cursor, Some(limit))
    }

    pub(super) fn commit(
        &self,
        thread: &ThreadId,
        append: impl FnOnce() -> Result<Option<ThreadEvent>>,
    ) -> Result<Option<ThreadEvent>> {
        let writer = self.writer(thread);
        let _ordered = writer.lock().unwrap();
        let _publication = self.publication.read().unwrap();
        let event = append()?;
        if let Some(event) = &event {
            if thread.0.starts_with("chat_") {
                let _ = self.remote_changes.send((thread.clone(), event.seq));
            }
            let tx = self.streams.lock().unwrap().get(thread).cloned();
            if let Some(tx) = tx {
                let _ = tx.send(event.clone());
            }
        }
        Ok(event)
    }

    pub(super) fn pause_appends(&self) -> impl Drop + '_ {
        self.publication.write().unwrap()
    }

    pub(super) fn forget(&self, id: &ThreadId) {
        self.streams.lock().unwrap().remove(id);
        self.writers.lock().unwrap().remove(id);
    }

    pub(super) fn subscribe(&self, id: &ThreadId) -> broadcast::Receiver<ThreadEvent> {
        let mut streams = self.streams.lock().unwrap();
        streams.retain(|_, tx| tx.receiver_count() > 0);
        streams
            .entry(id.clone())
            .or_insert_with(|| broadcast::channel(256).0)
            .subscribe()
    }
}
