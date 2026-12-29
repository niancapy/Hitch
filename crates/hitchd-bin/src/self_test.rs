use hitchd_acp::{
    config::{ConfigError, HitchHomePaths, NodeLocalConfig},
    registry::NodeAgentRegistry,
};
use hitchd_protocol::{
    AdapterKind, NodeId, NodeSettingsPatch, NodeSettingsPatchParams, ThreadEventKind, ThreadId,
    ThreadKind, ThreadStatus, ThreadSummary, TraceId, TurnId,
};
use hitchd_storage::{SecretRedactor, Storage, StorageError};
use serde_json::json;
use std::error::Error;

pub fn run() -> Result<(), Box<dyn Error>> {
    const SAMPLE: &str = "self-test-secret-value";
    let dir = tempfile::tempdir()?;
    let home = HitchHomePaths::new(dir.path());
    let registry = NodeAgentRegistry::load(home.clone())?;
    let initial = registry.config();
    let redactor = SecretRedactor::default();
    redactor.register_secret(SAMPLE);
    // Storage::open verifies SQLite actually accepted WAL before returning.
    let storage = Storage::open(dir.path(), redactor)?;
    match Storage::open(dir.path(), SecretRedactor::default()) {
        Err(StorageError::InstanceAlreadyLocked { .. }) => {}
        Err(error) => return Err(error.into()),
        Ok(_) => return Err("second instance acquired the SQLite lock".into()),
    }
    let thread = ThreadSummary {
        mount_id: None,
        permission_mode: Default::default(),
        thread_id: ThreadId("self-test".into()),
        origin_node_id: NodeId(initial.node_id.clone()),
        trace_id: TraceId("trace".into()),
        thread_kind: ThreadKind::Direct,
        project_id: None,
        issue_id: None,
        bot_id: None,
        adapter: AdapterKind::BuiltinPi,
        workspace_path: None,
        last_seq: 0,
        status: ThreadStatus::Idle,
        created_at_ms: 0,
        updated_at_ms: 0,
    };
    storage.create_thread(&thread)?;
    storage.append_thread_event(
        &thread.thread_id,
        &TurnId("turn".into()),
        None,
        ThreadEventKind::ToolResult,
        &json!({"text": SAMPLE}),
        1,
    )?;
    drop(storage);
    let reopened = Storage::open(dir.path(), SecretRedactor::default())?;
    let events = reopened.query_events_after(&thread.thread_id, 0, None)?;
    if events.len() != 1 || events[0].payload != json!({"text":"[REDACTED]"}) {
        return Err("persisted event failed redaction check".into());
    }
    drop(reopened);

    let patch = NodeSettingsPatchParams {
        target_node_id: thread.origin_node_id,
        expected_revision: initial.config_revision,
        patch: NodeSettingsPatch {
            display_name: Some("self-test".into()),
            ..Default::default()
        },
    };
    registry.patch_settings(patch.clone())?;
    match registry.patch_settings(patch) {
        Err(ConfigError::RevisionConflict { .. }) => {}
        Err(error) => return Err(error.into()),
        Ok(_) => return Err("stale settings revision accepted".into()),
    }
    let live = registry.config();
    if live.config_revision != initial.config_revision + 1
        || live.display_name != "self-test"
        || *live != NodeLocalConfig::load_or_default(&home)?
    {
        return Err("persisted and live node settings differ".into());
    }
    dir.close()?;
    println!(
        "{}",
        json!({
            "sqlite_wal": true,
            "instance_lock": true,
            "persisted_redaction": true,
            "revision_conflict": true,
            "hot_reload": true,
            "config_revision": live.config_revision,
        })
    );
    Ok(())
}
