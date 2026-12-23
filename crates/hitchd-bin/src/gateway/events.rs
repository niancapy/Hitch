use super::now_ms;
use hitchd_protocol::{ThreadEvent, ThreadEventKind, ThreadId, TurnId};
use hitchd_storage::{Result, Storage};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::broadcast;

pub struct ThreadEventHub {
    pub storage: Arc<Storage>,
    streams: Mutex<HashMap<ThreadId, broadcast::Sender<ThreadEvent>>>,
}

impl ThreadEventHub {
    pub fn new(storage: Storage) -> Self {
        Self {
            storage: Arc::new(storage),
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
        // Serialize commit and publish together, including concurrent writers on one thread.
        let mut streams = self.streams.lock().unwrap();
        let event =
            self.storage
                .append_thread_event(thread, turn, None, kind, payload, now_ms())?;
        if let Some(tx) = streams.get(thread) {
            if tx.send(event.clone()).is_err() {
                streams.remove(thread);
            }
        }
        Ok(event)
    }

    pub(super) fn pause_appends(&self) -> impl Drop + '_ {
        self.streams.lock().unwrap()
    }

    pub(super) fn subscribe(&self, id: &ThreadId) -> broadcast::Receiver<ThreadEvent> {
        let mut streams = self.streams.lock().unwrap();
        streams.retain(|_, tx| tx.receiver_count() > 0);
        streams
            .entry(id.clone())
            .or_insert_with(|| broadcast::channel(32).0)
            .subscribe()
    }
}
