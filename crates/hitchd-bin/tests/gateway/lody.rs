use super::{Client, Server, call, next};
#[path = "model_catalog.rs"]
mod model_catalog;
use async_trait::async_trait;
use hitchd_acp::{
    AcpEndpoint, AcpError, AcpPermissionHandler, AcpSessionConfig,
    endpoint::{AcpStopReason, AcpTurnEvent, AcpTurnResult},
    probe::{ProbeCommandOutput, ProbeCommandRunner, ProbeProgram},
    registry::NodeAgentRegistry,
};
use hitchd_bin::gateway::{
    CONTINUATION_RECOVERY_WINDOW_MS, CapabilityProbeProvider, DefaultCapabilityProbeProvider,
    EndpointSpawner, GatewayState,
};
use hitchd_protocol::*;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tempfile::TempDir;
use tokio::{
    sync::{Notify, mpsc},
    time::timeout,
};

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

async fn next_notification(ws: &mut Client, method: &str) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            let msg = next(ws).await;
            if msg["method"] == method {
                return msg;
            }
        }
    })
    .await
    .expect("timed out waiting for expected notification")
}

async fn enable_slots(server: &Server, ws: &mut Client, slots: &[AdapterKind]) {
    let settings = call(ws, "node.settings_get", json!({"target_node_id": null})).await;
    let rev = settings["result"]["config_revision"].as_u64().unwrap();
    let mut configs: Vec<Value> = settings["result"]["agent_configs"]
        .as_array()
        .unwrap()
        .clone();
    let mut patches = Vec::new();
    for cfg in &mut configs {
        let adapter: AdapterKind = serde_json::from_value(cfg["adapter"].clone()).unwrap();
        if slots.contains(&adapter) {
            cfg["enabled"] = json!(true);
            patches.push(json!({
                "adapter": adapter,
                "enabled": true,
            }));
        }
    }
    let resp = call(
        ws,
        "node.settings_patch",
        json!({
            "target_node_id": server.node,
            "expected_revision": rev,
            "patch": { "agent_configs": patches },
        }),
    )
    .await;
    assert!(resp.get("result").is_some(), "settings_patch failed: {resp}");
}

#[derive(Clone, Debug)]
struct SpawnRecord {
    adapter: AdapterKind,
    permission_mode: PermissionMode,
    trusted: bool,
    sandbox_disabled: bool,
    model: Option<String>,
    effort: Option<String>,
}

enum PromptAction {
    ImmediateOk(String),
    WaitThenOk(Arc<Notify>, String),
    HangUntilCancel,
    SimulateCrash,
}

type ModelSelection = (String, Option<String>);

#[derive(Default)]
struct ScriptedSpawner {
    spawns: Arc<Mutex<Vec<SpawnRecord>>>,
    prompts: Arc<Mutex<Vec<String>>>,
    set_models: Arc<Mutex<Vec<ModelSelection>>>,
    actions: Arc<Mutex<VecDeque<PromptAction>>>,
    prompt_entered: Arc<Notify>,
    spawn_entered: Arc<Notify>,
    spawn_gate: Arc<Mutex<Option<Arc<Notify>>>>,
    steer_entered: Arc<Notify>,
    steer_gate: Arc<Mutex<Option<Arc<Notify>>>>,
    cancel_hangs: Arc<AtomicBool>,
}

impl ScriptedSpawner {
    fn push_action(&self, action: PromptAction) {
        self.actions.lock().unwrap().push_back(action);
    }

    fn set_spawn_gate(&self, gate: Option<Arc<Notify>>) {
        *self.spawn_gate.lock().unwrap() = gate;
    }

    fn set_steer_gate(&self, gate: Option<Arc<Notify>>) {
        *self.steer_gate.lock().unwrap() = gate;
    }

    fn set_cancel_hangs(&self, hangs: bool) {
        self.cancel_hangs.store(hangs, Ordering::SeqCst);
    }
}

struct ScriptedEndpoint {
    adapter: AdapterKind,
    prompts: Arc<Mutex<Vec<String>>>,
    set_models: Arc<Mutex<Vec<ModelSelection>>>,
    actions: Arc<Mutex<VecDeque<PromptAction>>>,
    prompt_entered: Arc<Notify>,
    steer_entered: Arc<Notify>,
    steer_gate: Arc<Mutex<Option<Arc<Notify>>>>,
    cancel_hangs: Arc<AtomicBool>,
}

#[async_trait]
impl EndpointSpawner for ScriptedSpawner {
    async fn spawn(
        &self,
        _registry: &NodeAgentRegistry,
        config: AcpSessionConfig,
        _handler: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        let gate = self.spawn_gate.lock().unwrap().clone();
        if let Some(gate) = gate {
            self.spawn_entered.notify_waiters();
            gate.notified().await;
        }
        self.spawns.lock().unwrap().push(SpawnRecord {
            adapter: config.adapter.clone(),
            permission_mode: config.permission_mode,
            trusted: config.is_trusted_worktree,
            sandbox_disabled: matches!(
                config.os_sandbox,
                hitchd_acp::process_cage::OsSandboxPolicy::Disabled
            ),
            model: config.model.clone(),
            effort: config.effort.clone(),
        });
        Ok(Box::new(ScriptedEndpoint {
            adapter: config.adapter,
            prompts: self.prompts.clone(),
            set_models: self.set_models.clone(),
            actions: self.actions.clone(),
            prompt_entered: self.prompt_entered.clone(),
            steer_entered: self.steer_entered.clone(),
            steer_gate: self.steer_gate.clone(),
            cancel_hangs: self.cancel_hangs.clone(),
        }))
    }
}

#[async_trait]
impl AcpEndpoint for ScriptedEndpoint {
    fn adapter(&self) -> &AdapterKind {
        &self.adapter
    }

    fn session_id(&self) -> &str {
        "scripted"
    }

    async fn prompt(
        &mut self,
        text: &str,
        tx: Option<mpsc::UnboundedSender<AcpTurnEvent>>,
    ) -> Result<AcpTurnResult, AcpError> {
        let text = super::business_input(text);
        self.prompts.lock().unwrap().push(text.to_owned());
        self.prompt_entered.notify_waiters();
        let action = self
            .actions
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| PromptAction::ImmediateOk(format!("ack:{text}")));
        match action {
            PromptAction::ImmediateOk(reply) => {
                if let Some(tx) = tx {
                    let _ = tx.send(AcpTurnEvent::AssistantDelta {
                        text: reply.clone(),
                    });
                }
                Ok(AcpTurnResult {
                    stop_reason: AcpStopReason::EndTurn,
                    final_text: reply,
                })
            }
            PromptAction::WaitThenOk(gate, reply) => {
                gate.notified().await;
                if let Some(tx) = tx {
                    let _ = tx.send(AcpTurnEvent::AssistantDelta {
                        text: reply.clone(),
                    });
                }
                Ok(AcpTurnResult {
                    stop_reason: AcpStopReason::EndTurn,
                    final_text: reply,
                })
            }
            PromptAction::HangUntilCancel => std::future::pending().await,
            PromptAction::SimulateCrash => {
                // Unwinds the spawned turn task without writing a terminal event,
                // leaving SQLite in the exact interrupted Running state while releasing Arc<GatewayState>.
                panic!("simulated daemon crash during continuation turn");
            }
        }
    }

    async fn steer(&mut self, _text: &str) -> Result<(), AcpError> {
        let gate = self.steer_gate.lock().unwrap().clone();
        if let Some(gate) = gate {
            self.steer_entered.notify_waiters();
            gate.notified().await;
        }
        Ok(())
    }

    async fn set_model(&mut self, model: &str, effort: Option<&str>) -> Result<(), AcpError> {
        self.set_models
            .lock()
            .unwrap()
            .push((model.to_owned(), effort.map(str::to_owned)));
        Ok(())
    }

    async fn cancel(&mut self) -> Result<(), AcpError> {
        if self.cancel_hangs.load(Ordering::SeqCst) {
            std::future::pending::<()>().await;
        }
        Ok(())
    }

    async fn shutdown(self: Box<Self>) -> Result<(), AcpError> {
        Ok(())
    }
}

async fn start_scripted(dir: Arc<TempDir>, spawner: Arc<ScriptedSpawner>) -> Server {
    start_scripted_with_delay(dir, spawner, Duration::from_millis(250)).await
}

async fn start_scripted_with_delay(
    dir: Arc<TempDir>,
    spawner: Arc<ScriptedSpawner>,
    continuation_delay: Duration,
) -> Server {
    let home = hitchd_acp::config::HitchHomePaths::new(dir.path());
    let mut state = GatewayState::open(home)
        .unwrap()
        .with_bots_enabled_for_test();
    state.spawner = spawner;
    state.set_continuation_dispatch_delay(continuation_delay);
    Server::bind(dir, state).await
}

fn enable_codex_on_disk(dir: &Path) -> NodeId {
    let home = hitchd_acp::config::HitchHomePaths::new(dir);
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.save_atomic(&home).unwrap();
    NodeId(config.node_id)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bot_update_clears_model_and_effort_for_dm_and_consult() {
    use super::{cli_workspace::cli, group_chat::rpc};

    let dir = Arc::new(tempfile::tempdir().unwrap());
    enable_codex_on_disk(dir.path());
    let spawner = Arc::new(ScriptedSpawner::default());
    let server = start_scripted(dir, spawner.clone()).await;
    let mut ws = server.connect().await;
    let create = |name: &str, model: &str, effort: &str| {
        json!({
            "name":name, "adapter":{"slot":"codex"}, "model":model, "effort":effort
        })
    };
    let bot = rpc(&mut ws, "bot.create", create("Scout", "model-x", "high")).await;
    let id = bot["bot_id"].as_str().unwrap();
    let db = rusqlite::Connection::open(server.dir.path().join("state.sqlite")).unwrap();
    let defaults = |id: &str| {
        db.query_row(
            "SELECT default_model,default_effort FROM bots WHERE bot_id=?",
            [id],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                ))
            },
        )
        .unwrap()
    };
    assert_eq!(defaults(id), (Some("model-x".into()), Some("high".into())));
    spawner.push_action(PromptAction::ImmediateOk("before".into()));
    assert_eq!(
        cli(&server, &["bot", "ask", id, "first"]).await["final_text"],
        "before"
    );
    rpc(
        &mut ws,
        "bot.update",
        json!({"bot":id,"model":"","effort":""}),
    )
    .await;
    assert_eq!(defaults(id), (None, None));

    let legacy = rpc(&mut ws, "bot.create", create("Legacy", "  ", " ")).await;
    let legacy_id = legacy["bot_id"].as_str().unwrap();
    assert_eq!(defaults(legacy_id), (None, None));
    db.execute(
        "UPDATE bots SET default_model='',default_effort='  ' WHERE bot_id=?",
        [legacy_id],
    )
    .unwrap();
    rpc(
        &mut ws,
        "bot.update",
        json!({"bot":legacy_id,"model":null,"description":"legacy"}),
    )
    .await;
    assert_eq!(defaults(legacy_id), (Some(String::new()), Some("  ".into())));
    for recipient in [id, legacy_id] {
        for mode in ["ask", "consult"] {
            spawner.push_action(PromptAction::ImmediateOk(mode.into()));
            let answer = cli(&server, &["bot", mode, recipient, "check defaults"]).await;
            assert_eq!(answer["final_text"], mode);
        }
    }
    let selections: Vec<_> = spawner
        .spawns
        .lock()
        .unwrap()
        .iter()
        .map(|s| (s.model.clone(), s.effort.clone()))
        .collect();
    assert_eq!(
        selections,
        [
            (Some("model-x".into()), Some("high".into())),
            (None, None),
            (None, None),
            (None, None),
            (None, None),
        ]
    );

    rpc(
        &mut ws,
        "bot.update",
        json!({"bot":id,"model":" model-y ","effort":" low "}),
    )
    .await;
    rpc(
        &mut ws,
        "bot.update",
        json!({"bot":id,"description":"updated"}),
    )
    .await;
    assert_eq!(defaults(id), (Some("model-y".into()), Some("low".into())));
    rpc(&mut ws, "bot.update", json!({"bot":id,"effort":"  "})).await;
    assert_eq!(defaults(id), (Some("model-y".into()), None));
}

fn seed_interrupted_thread(
    dir: &Path,
    node_id: &NodeId,
    thread_id: &str,
    turn_id: &str,
    text: &str,
    ts_ms: i64,
) {
    let home = hitchd_acp::config::HitchHomePaths::new(dir);
    let storage = hitchd_storage::Storage::open(
        home.state_sqlite().parent().unwrap(),
        hitchd_storage::SecretRedactor::default(),
    )
    .unwrap();
    let workspace = dir.join("workspaces").join(thread_id);
    std::fs::create_dir_all(&workspace).unwrap();
    let tid = ThreadId(thread_id.to_owned());
    let thread = ThreadSummary {
        mount_id: None,
        permission_mode: Default::default(),
        thread_id: tid.clone(),
        origin_node_id: node_id.clone(),
        trace_id: TraceId(format!("trace-{thread_id}")),
        thread_kind: ThreadKind::Direct,
        project_id: Some(ProjectId("proj-lody".to_owned())),
        issue_id: None,
        bot_id: None,
        adapter: AdapterKind::Codex,
        workspace_path: Some(workspace.to_string_lossy().into_owned()),
        last_seq: 0,
        status: ThreadStatus::Idle,
        created_at_ms: ts_ms,
        updated_at_ms: ts_ms,
    };
    storage.create_thread(&thread).unwrap();
    let turn = TurnId(turn_id.to_owned());
    storage
        .append_thread_event(&tid, &turn, None, ThreadEventKind::TurnStarted, &json!({}), ts_ms)
        .unwrap();
    storage
        .append_thread_event(
            &tid,
            &turn,
            None,
            ThreadEventKind::UserMessage,
            &json!({"text": text}),
            ts_ms,
        )
        .unwrap();
    storage
        .update_thread_status(&tid, ThreadStatus::Running, ts_ms)
        .unwrap();
}

// ============================================================================
// 1. Thread Queue CRUD + In-Place Edit + No-Op Save + Unambiguous Broadcasts
// ============================================================================

#[tokio::test]
async fn lody_queue_crud_in_place_edit_noop_and_events() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let spawner = Arc::new(ScriptedSpawner::default());
    let server = start_scripted(dir, spawner.clone()).await;
    let mut ws = server.connect().await;
    let mut observer = server.connect().await;
    enable_slots(&server, &mut ws, &[AdapterKind::Codex]).await;

    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let thread_id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();

    // Validation: blank text rejected; unknown thread returns 404.
    let blank = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({ "thread_id": thread_id, "text": "   " }),
    )
    .await;
    assert_eq!(blank["error"]["code"], -32602);

    let missing = call(
        &mut ws,
        "thread.queue_list",
        json!({ "thread_id": "nonexistent-thread" }),
    )
    .await;
    assert_eq!(missing["error"]["code"], 404);

    // Enqueue q1 and q2.
    let q1_resp = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({
            "thread_id": thread_id,
            "text": "first queued prompt",
            "frozen_config": {
                "model": "o3-mini",
                "effort": "medium",
                "permission_mode": "ask"
            },
            "attachments": ["a.txt"]
        }),
    )
    .await;
    let q1: QueuedMessage = serde_json::from_value(q1_resp["result"]["item"].clone()).unwrap();
    assert_eq!(q1.position, 0);
    assert_eq!(q1.status, QueuedMessageStatus::Queued);
    assert_eq!(q1.frozen_config.model.as_deref(), Some("o3-mini"));

    let ev1 = next_notification(&mut observer, "event.queue_updated").await;
    assert_eq!(ev1["params"]["reason"], "enqueued");
    assert_eq!(ev1["params"]["items"].as_array().unwrap().len(), 1);

    let q2_resp = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({
            "thread_id": thread_id,
            "text": "second queued prompt"
        }),
    )
    .await;
    let q2: QueuedMessage = serde_json::from_value(q2_resp["result"]["item"].clone()).unwrap();
    assert_eq!(q2.position, 1);

    let ev2 = next_notification(&mut observer, "event.queue_updated").await;
    assert_eq!(ev2["params"]["reason"], "enqueued");
    assert_eq!(ev2["params"]["items"].as_array().unwrap().len(), 2);

    // List preserves position order.
    let listed = call(&mut ws, "thread.queue_list", json!({ "thread_id": thread_id })).await;
    let items: Vec<QueuedMessage> =
        serde_json::from_value(listed["result"]["items"].clone()).unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].queue_id, q1.queue_id);
    assert_eq!(items[1].queue_id, q2.queue_id);

    // In-place edit keeps queue_id and position=0 without sending/interrupting.
    tokio::time::sleep(Duration::from_millis(5)).await;
    let edited_resp = call(
        &mut ws,
        "thread.queue_edit",
        json!({
            "thread_id": thread_id,
            "queue_id": q1.queue_id,
            "text": "first queued prompt (edited)",
            "frozen_config": {
                "model": "o3-pro",
                "effort": "high",
                "permission_mode": "auto"
            },
            "attachments": ["a.txt", "b.txt"]
        }),
    )
    .await;
    let edited: ThreadQueueEditResult =
        serde_json::from_value(edited_resp["result"].clone()).unwrap();
    assert!(edited.changed);
    assert_eq!(edited.item.queue_id, q1.queue_id);
    assert_eq!(edited.item.position, 0);
    assert_eq!(edited.item.text, "first queued prompt (edited)");
    assert_eq!(edited.item.frozen_config.model.as_deref(), Some("o3-pro"));
    assert!(edited.item.updated_at_ms >= q1.updated_at_ms);

    let ev_edit = next_notification(&mut observer, "event.queue_updated").await;
    assert_eq!(ev_edit["params"]["reason"], "edited");
    assert_eq!(ev_edit["params"]["items"][0]["queue_id"], q1.queue_id.0);
    assert_eq!(ev_edit["params"]["items"][0]["position"], 0);
    assert_eq!(ev_edit["params"]["items"][1]["queue_id"], q2.queue_id.0);

    // No-op edit returns changed=false, preserves updated_at_ms, and emits no broadcast.
    tokio::time::sleep(Duration::from_millis(10)).await;
    let noop_resp = call(
        &mut ws,
        "thread.queue_edit",
        json!({
            "thread_id": thread_id,
            "queue_id": q1.queue_id,
            "text": "first queued prompt (edited)",
            "frozen_config": {
                "model": "o3-pro",
                "effort": "high",
                "permission_mode": "auto"
            },
            "attachments": ["a.txt", "b.txt"]
        }),
    )
    .await;
    let noop: ThreadQueueEditResult = serde_json::from_value(noop_resp["result"].clone()).unwrap();
    assert!(!noop.changed);
    assert_eq!(noop.item.updated_at_ms, edited.item.updated_at_ms);

    // Ensure no prompt was triggered by enqueue or in-place edit.
    assert!(spawner.prompts.lock().unwrap().is_empty());
    assert!(
        server
            .hub
            .storage
            .query_events_after(&thread_id, 0, None)
            .unwrap()
            .is_empty()
    );

    // Remove q1: the very next event on observer must be "removed" (proving no-op sent nothing).
    let rem_resp = call(
        &mut ws,
        "thread.queue_remove",
        json!({
            "thread_id": thread_id,
            "queue_id": q1.queue_id
        }),
    )
    .await;
    assert_eq!(rem_resp["result"]["removed"], true);
    let ev_rem = next_notification(&mut observer, "event.queue_updated").await;
    assert_eq!(ev_rem["params"]["reason"], "removed");
    assert_eq!(ev_rem["params"]["items"].as_array().unwrap().len(), 1);
    assert_eq!(ev_rem["params"]["items"][0]["queue_id"], q2.queue_id.0);

    // Removing again returns removed=false.
    let rem_again = call(
        &mut ws,
        "thread.queue_remove",
        json!({
            "thread_id": thread_id,
            "queue_id": q1.queue_id
        }),
    )
    .await;
    assert_eq!(rem_again["result"]["removed"], false);
}

// ============================================================================
// 2. Auto-Dispatch With Frozen Config on Turn Completion & Preserve on Cancel
// ============================================================================

#[tokio::test]
async fn lody_auto_dispatch_uses_frozen_config_and_cancel_preserves_queue() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let spawner = Arc::new(ScriptedSpawner::default());
    let gate_turn1 = Arc::new(Notify::new());
    spawner.push_action(PromptAction::WaitThenOk(
        gate_turn1.clone(),
        "turn 1 finished".into(),
    ));
    spawner.push_action(PromptAction::HangUntilCancel);

    let server = start_scripted(dir, spawner.clone()).await;
    let mut ws = server.connect().await;
    let mut observer = server.connect().await;
    enable_slots(&server, &mut ws, &[AdapterKind::Codex, AdapterKind::Claude]).await;

    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let thread_id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();

    // Start active turn 1 (blocked on gate_turn1).
    let entered = spawner.prompt_entered.notified();
    let t1_resp = call(
        &mut ws,
        "thread.prompt",
        json!({ "thread_id": thread_id, "text": "active turn 1" }),
    )
    .await;
    assert!(t1_resp.get("result").is_some(), "{t1_resp}");
    timeout(Duration::from_secs(3), entered).await.unwrap();

    // Queue q1 with frozen overrides (adapter=claude, model, effort, permission_mode=auto) and q2.
    let q1_resp = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({
            "thread_id": thread_id,
            "text": "queued with frozen config",
            "frozen_config": {
                "agent_slot": "claude",
                "model": "claude-sonnet-4",
                "effort": "high",
                "permission_mode": "auto"
            },
            "attachments": ["design.md"]
        }),
    )
    .await;
    let q1: QueuedMessage = serde_json::from_value(q1_resp["result"]["item"].clone()).unwrap();
    let _ = next_notification(&mut observer, "event.queue_updated").await;

    let q2_resp = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({
            "thread_id": thread_id,
            "text": "queued second stays on cancel"
        }),
    )
    .await;
    let q2: QueuedMessage = serde_json::from_value(q2_resp["result"]["item"].clone()).unwrap();
    let _ = next_notification(&mut observer, "event.queue_updated").await;

    // Release turn 1 -> q1 must auto-dispatch with its frozen config.
    let q1_entered = spawner.prompt_entered.notified();
    gate_turn1.notify_waiters();

    let dispatched_ev = next_notification(&mut observer, "event.queue_updated").await;
    assert_eq!(dispatched_ev["params"]["reason"], "dispatched");
    assert_eq!(
        dispatched_ev["params"]["items"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        dispatched_ev["params"]["items"][0]["queue_id"],
        q2.queue_id.0
    );

    timeout(Duration::from_secs(3), q1_entered).await.unwrap();

    // Verify the second spawn applied the frozen config overrides.
    let spawns = spawner.spawns.lock().unwrap().clone();
    assert_eq!(spawns.len(), 2, "expected respawn for claude + auto override");
    assert_eq!(spawns[0].adapter, AdapterKind::Codex);
    assert_eq!(spawns[0].permission_mode, PermissionMode::Ask);
    assert_eq!(spawns[1].adapter, AdapterKind::Claude);
    assert_eq!(spawns[1].permission_mode, PermissionMode::Auto);
    assert_eq!(spawns[1].model.as_deref(), Some("claude-sonnet-4"));
    assert_eq!(spawns[1].effort.as_deref(), Some("high"));

    let prompts = spawner.prompts.lock().unwrap().clone();
    assert_eq!(
        prompts,
        [
            "active turn 1",
            concat!(
                "<history>\n",
                r#"[{"role":"user","text":"active turn 1"},{"role":"assistant","text":"turn 1 finished"}]"#,
                "\n</history>\nqueued with frozen config"
            )
        ]
    );

    // Find the dispatched turn_id from stored events and verify frozen metadata persisted.
    let events = server
        .hub
        .storage
        .query_events_after(&thread_id, 0, None)
        .unwrap();
    let q1_started = events
        .iter()
        .find(|ev| {
            ev.event_kind == ThreadEventKind::TurnStarted
                && ev.payload["queue_id"] == q1.queue_id.0
        })
        .expect("TurnStarted should record queue_id");
    assert_eq!(
        q1_started.payload["frozen_config"]["model"],
        "claude-sonnet-4"
    );
    let dispatched_turn_id = q1_started.turn_id.clone();

    // User cancels the dispatched turn -> q2 MUST remain queued and NOT auto-dispatch.
    let cancel_resp = call(
        &mut ws,
        "thread.cancel",
        json!({
            "thread_id": thread_id,
            "turn_id": dispatched_turn_id
        }),
    )
    .await;
    assert_eq!(cancel_resp.get("result"), Some(&Value::Null));

    // Wait for cancelled status to settle, then confirm q2 is still queued.
    timeout(Duration::from_secs(3), async {
        loop {
            let thread = server.hub.storage.get_thread(&thread_id).unwrap().unwrap();
            if thread.status == ThreadStatus::Cancelled {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;

    let remaining = call(&mut ws, "thread.queue_list", json!({ "thread_id": thread_id })).await;
    let remaining_items: Vec<QueuedMessage> =
        serde_json::from_value(remaining["result"]["items"].clone()).unwrap();
    assert_eq!(remaining_items.len(), 1);
    assert_eq!(remaining_items[0].queue_id, q2.queue_id);
    assert_eq!(
        spawner.prompts.lock().unwrap().len(),
        2,
        "cancelled turn must not consume q2"
    );
}

// ============================================================================
// 3. Interrupted Turn Recovery: Never Replay, Once-Only, Exhausted, Human Wins
// ============================================================================

#[tokio::test]
async fn lody_interrupted_turn_recovery_once_exhausted_and_window() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let node_id = enable_codex_on_disk(dir.path());
    let now = now_ms();

    // Seed one recent interrupted turn and one stale (>30min) interrupted turn.
    seed_interrupted_thread(
        dir.path(),
        &node_id,
        "thread-recent",
        "turn-old-1",
        "do not replay me",
        now - 60_000,
    );
    seed_interrupted_thread(
        dir.path(),
        &node_id,
        "thread-stale",
        "turn-stale-1",
        "stale historical turn",
        now - CONTINUATION_RECOVERY_WINDOW_MS - 60_000,
    );

    // First restart: continuation runs and simulates a second crash mid-turn.
    let spawner1 = Arc::new(ScriptedSpawner::default());
    spawner1.push_action(PromptAction::SimulateCrash);
    let entered = spawner1.prompt_entered.notified();
    let server1 =
        start_scripted_with_delay(dir.clone(), spawner1.clone(), Duration::from_millis(120)).await;
    let mut ws1 = server1.connect().await;

    // Wait for the visible "continue" turn to dispatch and observe notification.
    let ev = next_notification(&mut ws1, "event.turn_continuation_updated").await;
    assert_eq!(ev["params"]["reason"], "dispatched");
    assert_eq!(ev["params"]["record"]["thread_id"], "thread-recent");
    assert_eq!(ev["params"]["record"]["interrupted_turn_id"], "turn-old-1");
    assert_eq!(ev["params"]["record"]["status"], "dispatched");
    assert_eq!(ev["params"]["record"]["attempt_count"], 1);
    let cont_turn_id = ev["params"]["record"]["continuation_turn_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(cont_turn_id, "turn-old-1");

    timeout(Duration::from_secs(3), entered).await.unwrap();
    // Wait briefly so the simulated crash finishes unwinding the spawned turn task.
    tokio::time::sleep(Duration::from_millis(40)).await;

    // Old turn was retired as interrupted and NEVER replayed; only "continue" was sent.
    assert_eq!(spawner1.prompts.lock().unwrap().as_slice(), &["continue"]);
    let events = server1
        .hub
        .storage
        .query_events_after(&ThreadId("thread-recent".into()), 0, None)
        .unwrap();
    assert!(events.iter().any(|ev| {
        ev.turn_id.0 == "turn-old-1"
            && ev.event_kind == ThreadEventKind::TurnFailed
            && ev.payload["interrupted"] == true
    }));

    // Stale thread outside 30-minute window was NOT scheduled.
    let stale_list = call(
        &mut ws1,
        "turn.continuation_list",
        json!({ "thread_id": "thread-stale" }),
    )
    .await;
    assert!(stale_list["result"]["continuations"].as_array().unwrap().is_empty());

    drop(ws1);
    server1.shutdown().await;

    // Second restart: interrupted continuation turn MUST be marked Exhausted and never loop.
    let spawner2 = Arc::new(ScriptedSpawner::default());
    let server2 =
        start_scripted_with_delay(dir.clone(), spawner2.clone(), Duration::from_millis(50)).await;
    let mut ws2 = server2.connect().await;

    let listed = call(
        &mut ws2,
        "turn.continuation_list",
        json!({ "thread_id": "thread-recent" }),
    )
    .await;
    let records: Vec<TurnContinuationRecord> =
        serde_json::from_value(listed["result"]["continuations"].clone()).unwrap();
    let exhausted = records
        .iter()
        .find(|r| r.interrupted_turn_id.0 == cont_turn_id)
        .expect("interrupted continuation turn must have an exhausted record");
    assert_eq!(exhausted.status, TurnContinuationStatus::Exhausted);
    assert_eq!(exhausted.attempt_count, 1);

    // Wait well past continuation_delay and assert zero crash-loop dispatches.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        spawner2.prompts.lock().unwrap().is_empty(),
        "exhausted continuation must never auto-dispatch again"
    );
}

#[tokio::test]
async fn lody_human_wins_cancels_pending_continuation_on_prompt_and_cancel_rpc() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let node_id = enable_codex_on_disk(dir.path());
    let now = now_ms();

    seed_interrupted_thread(
        dir.path(),
        &node_id,
        "thread-human-msg",
        "turn-int-a",
        "old a",
        now - 30_000,
    );
    seed_interrupted_thread(
        dir.path(),
        &node_id,
        "thread-human-cancel",
        "turn-int-b",
        "old b",
        now - 30_000,
    );

    let spawner = Arc::new(ScriptedSpawner::default());
    let server =
        start_scripted_with_delay(dir, spawner.clone(), Duration::from_millis(450)).await;
    let mut ws = server.connect().await;
    let mut observer = server.connect().await;

    // Both threads should currently have Pending continuations.
    let pending = call(&mut ws, "turn.continuation_list", json!({})).await;
    let records: Vec<TurnContinuationRecord> =
        serde_json::from_value(pending["result"]["continuations"].clone()).unwrap();
    assert_eq!(records.len(), 2);
    assert!(
        records
            .iter()
            .all(|r| r.status == TurnContinuationStatus::Pending)
    );

    // 1) Human sends a new prompt on thread-human-msg -> cancels pending continuation immediately.
    let entered = spawner.prompt_entered.notified();
    let prompt_resp = call(
        &mut ws,
        "thread.prompt",
        json!({ "thread_id": "thread-human-msg", "text": "human takes over" }),
    )
    .await;
    assert!(prompt_resp.get("result").is_some(), "{prompt_resp}");
    let ev_a = next_notification(&mut observer, "event.turn_continuation_updated").await;
    assert_eq!(ev_a["params"]["reason"], "cancelled");
    assert_eq!(ev_a["params"]["record"]["thread_id"], "thread-human-msg");
    assert_eq!(ev_a["params"]["record"]["status"], "cancelled");
    assert_eq!(ev_a["params"]["record"]["cancel_reason"], "user_message");
    timeout(Duration::from_secs(3), entered).await.unwrap();

    // 2) Human explicitly cancels pending continuation on thread-human-cancel via RPC.
    let cancel_resp = call(
        &mut ws,
        "turn.continuation_cancel",
        json!({ "thread_id": "thread-human-cancel", "reason": "manual_stop" }),
    )
    .await;
    assert_eq!(cancel_resp["result"]["cancelled"], true);
    let ev_b = next_notification(&mut observer, "event.turn_continuation_updated").await;
    assert_eq!(ev_b["params"]["reason"], "cancelled");
    assert_eq!(
        ev_b["params"]["record"]["thread_id"],
        "thread-human-cancel"
    );
    assert_eq!(ev_b["params"]["record"]["cancel_reason"], "manual_stop");

    // Second cancel is idempotent and returns cancelled=false.
    let cancel_again = call(
        &mut ws,
        "turn.continuation_cancel",
        json!({ "thread_id": "thread-human-cancel" }),
    )
    .await;
    assert_eq!(cancel_again["result"]["cancelled"], false);

    // Wait beyond the continuation dispatch delay: NO "continue" turn may ever fire.
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        spawner.prompts.lock().unwrap().as_slice(),
        &["human takes over"]
    );
}

// ============================================================================
// 4. Capabilities Refresh: Anti-Degradation & Forced First-Probe After Restart
// ============================================================================

struct MockCapabilityProbe {
    calls: AtomicUsize,
    next: Mutex<CachedAgentCapability>,
}

impl MockCapabilityProbe {
    fn new(initial: CachedAgentCapability) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            next: Mutex::new(initial),
        }
    }

    fn set_next(&self, next: CachedAgentCapability) {
        *self.next.lock().unwrap() = next;
    }

    fn call_count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl CapabilityProbeProvider for MockCapabilityProbe {
    async fn probe_slot(
        &self,
        _registry: &NodeAgentRegistry,
        slot: &NodeAgentSlotConfig,
        _existing_cache: Option<&CachedAgentCapability>,
    ) -> CachedAgentCapability {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let mut entry = self.next.lock().unwrap().clone();
        entry.probed_at_ms = now_ms();
        if entry.adapter_slot.is_empty() {
            entry.adapter_slot = format!("{:?}", slot.adapter).to_ascii_lowercase();
        }
        entry
    }
}

#[tokio::test]
async fn lody_capabilities_refresh_anti_degradation_and_restart_first_probe() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let probe1 = Arc::new(MockCapabilityProbe::new(CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "1.0.0".into(),
        models: vec!["gpt-5.2".into(), "o3".into()],
        modes: vec!["ask".into(), "auto".into(), "full_access".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Authoritative,
        stale_reason: None,
        probed_at_ms: now_ms(),
    }));

    let home1 = hitchd_acp::config::HitchHomePaths::new(dir.path());
    let state1 = GatewayState::open(home1).unwrap();
    state1.set_capability_probe_provider(probe1.clone());
    let server1 = Server::bind(dir.clone(), state1).await;
    let mut ws1 = server1.connect().await;

    // First refresh in process forces initial probe even with force=false.
    let r1 = call(
        &mut ws1,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "codex", "force": false }),
    )
    .await;
    let res1: AgentCapabilitiesRefreshResult = serde_json::from_value(r1["result"].clone()).unwrap();
    assert_eq!(probe1.call_count(), 1);
    assert!(res1.degraded_slots.is_empty());
    assert_eq!(res1.entries.len(), 1);
    assert_eq!(res1.entries[0].authority, CapabilityAuthority::Authoritative);
    assert_eq!(res1.entries[0].models, vec!["gpt-5.2", "o3"]);

    // Second refresh with force=false & unchanged env_fingerprint serves authoritative cache.
    let r2 = call(
        &mut ws1,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "codex", "force": false }),
    )
    .await;
    let res2: AgentCapabilitiesRefreshResult = serde_json::from_value(r2["result"].clone()).unwrap();
    assert_eq!(probe1.call_count(), 1, "unchanged env should hit cache");
    assert_eq!(res2.entries[0].models, vec!["gpt-5.2", "o3"]);

    // Degraded probe for the SAME capability_source_version must NOT overwrite authoritative cache.
    probe1.set_next(CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "1.0.0".into(),
        models: vec![],
        modes: vec![],
        has_model_select: false,
        authority: CapabilityAuthority::Degraded,
        stale_reason: Some("cli_timeout".into()),
        probed_at_ms: now_ms(),
    });
    let r3 = call(
        &mut ws1,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "codex", "force": true }),
    )
    .await;
    let res3: AgentCapabilitiesRefreshResult = serde_json::from_value(r3["result"].clone()).unwrap();
    assert_eq!(probe1.call_count(), 2);
    assert_eq!(res3.degraded_slots, vec!["codex"]);
    assert_eq!(res3.entries[0].authority, CapabilityAuthority::Authoritative);
    assert_eq!(res3.entries[0].models, vec!["gpt-5.2", "o3"]);

    // Unknown adapter_slot returns 404.
    let bad = call(
        &mut ws1,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "nonexistent_slot" }),
    )
    .await;
    assert_eq!(bad["error"]["code"], 404);

    // Simulate daemon restart: pure in-memory env_fingerprint map resets -> forces first probe!
    drop(ws1);
    server1.shutdown().await;

    let probe2 = Arc::new(MockCapabilityProbe::new(CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "1.1.0".into(),
        models: vec!["gpt-5.3".into()],
        modes: vec!["ask".into(), "auto".into(), "full_access".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Authoritative,
        stale_reason: None,
        probed_at_ms: now_ms(),
    }));
    let home2 = hitchd_acp::config::HitchHomePaths::new(dir.path());
    let state2 = GatewayState::open(home2).unwrap();
    state2.set_capability_probe_provider(probe2.clone());
    let server2 = Server::bind(dir, state2).await;
    let mut ws2 = server2.connect().await;

    let r4 = call(
        &mut ws2,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "codex", "force": false }),
    )
    .await;
    let res4: AgentCapabilitiesRefreshResult = serde_json::from_value(r4["result"].clone()).unwrap();
    assert_eq!(
        probe2.call_count(),
        1,
        "restart must force first probe even when force=false"
    );
    assert!(res4.degraded_slots.is_empty());
    assert_eq!(res4.entries[0].capability_source_version, "1.1.0");
    assert_eq!(res4.entries[0].models, vec!["gpt-5.3"]);
}

// ============================================================================
// 5. Bot Mind History & Rollback RPC Auth & Contract
// ============================================================================

fn git_commit_file(repo: &git2::Repository, rel_path: &str, content: &str, message: &str) -> String {
    let full = repo.workdir().unwrap().join(rel_path);
    if let Some(parent) = full.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(&full, content).unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new(rel_path)).unwrap();
    index.write().unwrap();
    let tree_id = index.write_tree().unwrap();
    let tree = repo.find_tree(tree_id).unwrap();
    let sig = git2::Signature::now("Test", "test@example.invalid").unwrap();
    let parents: Vec<git2::Commit<'_>> = repo
        .head()
        .ok()
        .and_then(|h| h.peel_to_commit().ok())
        .into_iter()
        .collect();
    let parent_refs: Vec<&git2::Commit<'_>> = parents.iter().collect();
    repo.commit(Some("HEAD"), &sig, &sig, message, &tree, &parent_refs)
        .unwrap()
        .to_string()
}

#[tokio::test]
async fn lody_bot_mind_history_and_rollback_auth_and_contract() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let spawner = Arc::new(ScriptedSpawner::default());
    spawner.push_action(PromptAction::HangUntilCancel);
    let server = start_scripted(dir.clone(), spawner.clone()).await;
    let mut ws = server.connect().await;
    enable_slots(&server, &mut ws, &[AdapterKind::Codex]).await;

    // 1) Auth / validation errors: unknown bot -> 404; traversal bot_id / bad commit_oid -> -32602.
    let unknown_hist = call(
        &mut ws,
        "bot.mind_history",
        json!({ "bot_id": "missing-bot" }),
    )
    .await;
    assert_eq!(unknown_hist["error"]["code"], 404);

    let traversal = call(
        &mut ws,
        "bot.mind_history",
        json!({ "bot_id": "../escape" }),
    )
    .await;
    assert_eq!(traversal["error"]["code"], -32602);

    let bad_oid = call(
        &mut ws,
        "bot.mind_rollback",
        json!({ "bot_id": "bot-alpha", "commit_oid": "--exec=bad" }),
    )
    .await;
    assert_eq!(bad_oid["error"]["code"], -32602);

    // 2) Register a real bot and its home thread.
    let thread_resp = call(
        &mut ws,
        "thread.create",
        json!({
            "target_node_id": server.node,
            "adapter": {"slot": "codex"},
            "thread_kind": "bot_home",
            "permission_mode": "ask",
            "bot_id": "bot-alpha"
        }),
    )
    .await;
    let home_thread_id: ThreadId =
        serde_json::from_value(thread_resp["result"]["thread_id"].clone()).unwrap();

    let bot_resp = call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": "bot-alpha",
            "name": "Alpha",
            "host_node_id": server.node,
            "visible_nodes": [server.node],
            "default_profile": "default",
            "home_thread_id": home_thread_id
        }),
    )
    .await;
    assert!(bot_resp.get("result").is_some(), "{bot_resp}");

    // Before mind git repo exists, history returns empty list cleanly.
    let empty_hist = call(
        &mut ws,
        "bot.mind_history",
        json!({ "bot_id": "bot-alpha", "limit": 10 }),
    )
    .await;
    let empty_res: BotMindHistoryResult =
        serde_json::from_value(empty_hist["result"].clone()).unwrap();
    assert_eq!(empty_res.bot_id.0, "bot-alpha");
    assert!(!empty_res.session_frozen);
    assert!(empty_res.commits.is_empty());

    // 3) Create Git history under <HITCH_HOME>/mind/bots/bot-alpha/.
    let bot_dir = dir.path().join("mind").join("bots").join("bot-alpha");
    std::fs::create_dir_all(&bot_dir).unwrap();
    let repo = git2::Repository::init(&bot_dir).unwrap();
    let c1 = git_commit_file(&repo, "SOUL.md", "# Soul v1\n", "mind: soul v1");
    let c2 = git_commit_file(&repo, "SOUL.md", "# Soul v2\n", "mind: soul v2");

    let hist_resp = call(
        &mut ws,
        "bot.mind_history",
        json!({ "bot_id": "bot-alpha", "limit": 10 }),
    )
    .await;
    let hist: BotMindHistoryResult = serde_json::from_value(hist_resp["result"].clone()).unwrap();
    assert_eq!(hist.commits.len(), 2);
    assert_eq!(hist.commits[0].commit_oid, c2);
    assert_eq!(hist.commits[0].message, "mind: soul v2");
    assert_eq!(hist.commits[0].changed_paths, vec!["SOUL.md"]);
    assert_eq!(hist.commits[1].commit_oid, c1);
    assert!(!hist.session_frozen);

    // 4) Rollback to c1 creates a new non-destructive commit restoring SOUL.md to v1.
    let rb_resp = call(
        &mut ws,
        "bot.mind_rollback",
        json!({ "bot_id": "bot-alpha", "commit_oid": c1 }),
    )
    .await;
    let rb: BotMindRollbackResult = serde_json::from_value(rb_resp["result"].clone()).unwrap();
    assert_eq!(rb.bot_id.0, "bot-alpha");
    assert_eq!(rb.rolled_back_to, c1);
    assert_ne!(rb.new_commit_oid, c1);
    assert_ne!(rb.new_commit_oid, c2);
    assert!(!rb.session_frozen);
    assert_eq!(
        std::fs::read_to_string(bot_dir.join("SOUL.md")).unwrap(),
        "# Soul v1\n"
    );

    let after_hist_resp = call(
        &mut ws,
        "bot.mind_history",
        json!({ "bot_id": "bot-alpha", "limit": 10 }),
    )
    .await;
    let after_hist: BotMindHistoryResult =
        serde_json::from_value(after_hist_resp["result"].clone()).unwrap();
    assert_eq!(after_hist.commits.len(), 3);
    assert_eq!(after_hist.commits[0].commit_oid, rb.new_commit_oid);

    // 5) Active turn on bot's home thread reports session_frozen=true.
    let entered = spawner.prompt_entered.notified();
    let prompt_resp = call(
        &mut ws,
        "thread.prompt",
        json!({ "thread_id": home_thread_id, "text": "hold session" }),
    )
    .await;
    let turn_id: TurnId = serde_json::from_value(prompt_resp["result"].clone()).unwrap();
    timeout(Duration::from_secs(3), entered).await.unwrap();

    let frozen_hist_resp = call(
        &mut ws,
        "bot.mind_history",
        json!({ "bot_id": "bot-alpha", "limit": 5 }),
    )
    .await;
    let frozen_hist: BotMindHistoryResult =
        serde_json::from_value(frozen_hist_resp["result"].clone()).unwrap();
    assert!(frozen_hist.session_frozen);

    let _ = call(
        &mut ws,
        "thread.cancel",
        json!({ "thread_id": home_thread_id, "turn_id": turn_id }),
    )
    .await;
}

// ============================================================================
// 6. Wave 3 Real Wiring: CapabilityCacheGuard & BotMindStore/BotHostManager
// ============================================================================

#[tokio::test]
async fn lody_capability_cache_guard_real_wiring_env_change_and_zero_leak() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let probe = Arc::new(MockCapabilityProbe::new(CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "2.1.0".into(),
        models: vec!["gpt-5.4".into(), "o4-mini".into()],
        modes: vec!["ask".into(), "auto".into(), "full_access".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Authoritative,
        stale_reason: None,
        probed_at_ms: now_ms(),
    }));

    let home = hitchd_acp::config::HitchHomePaths::new(dir.path());
    let state = GatewayState::open(home).unwrap();
    state.set_capability_probe_provider(probe.clone());
    let server = Server::bind(dir.clone(), state).await;
    let mut ws = server.connect().await;

    // Before first probe, process-local CapabilityCacheGuard has no attribution.
    assert!(
        !server
            .state
            .capability_cache_guard()
            .has_in_memory_attribution("codex")
    );

    // First refresh populates authoritative cache & in-memory attribution.
    let r1 = call(
        &mut ws,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "codex", "force": false }),
    )
    .await;
    let res1: AgentCapabilitiesRefreshResult = serde_json::from_value(r1["result"].clone()).unwrap();
    assert_eq!(probe.call_count(), 1);
    assert!(res1.degraded_slots.is_empty());
    assert_eq!(res1.entries[0].authority, CapabilityAuthority::Authoritative);
    assert!(
        server
            .state
            .capability_cache_guard()
            .has_in_memory_attribution("codex")
    );

    // A deceptive probe claiming Authoritative with has_model_select=true + empty models
    // must be downgraded by real `degraded_catalog_reason` and MUST NOT overwrite the
    // authoritative row for the same capability_source_version.
    probe.set_next(CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "2.1.0".into(),
        models: vec![],
        modes: vec!["ask".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Authoritative,
        stale_reason: None,
        probed_at_ms: now_ms(),
    });
    let r2 = call(
        &mut ws,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "codex", "force": true }),
    )
    .await;
    let res2: AgentCapabilitiesRefreshResult = serde_json::from_value(r2["result"].clone()).unwrap();
    assert_eq!(probe.call_count(), 2);
    assert_eq!(res2.degraded_slots, vec!["codex"]);
    assert_eq!(res2.entries[0].authority, CapabilityAuthority::Authoritative);
    assert_eq!(res2.entries[0].models, vec!["gpt-5.4", "o4-mini"]);

    // Subsequent force=false refresh still reuses the preserved authoritative cache.
    let r3 = call(
        &mut ws,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "codex", "force": false }),
    )
    .await;
    let res3: AgentCapabilitiesRefreshResult = serde_json::from_value(r3["result"].clone()).unwrap();
    assert_eq!(probe.call_count(), 2, "preserved authoritative cache must be reused");
    assert!(res3.degraded_slots.is_empty());
    assert_eq!(res3.entries[0].models, vec!["gpt-5.4", "o4-mini"]);

    // Patching slot extra_env changes the process-local env_fingerprint -> force=false must re-probe!
    let secret_env_val = "sk-live-secret-env-never-persist-999999";
    let settings = call(&mut ws, "node.settings_get", json!({"target_node_id": null})).await;
    let rev = settings["result"]["config_revision"].as_u64().unwrap();
    let patch_resp = call(
        &mut ws,
        "node.settings_patch",
        json!({
            "target_node_id": server.node,
            "expected_revision": rev,
            "patch": {
                "agent_configs": [{
                    "adapter": { "slot": "codex" },
                    "extra_env": { "CODEX_SECRET_TOKEN": secret_env_val }
                }]
            }
        }),
    )
    .await;
    assert!(patch_resp.get("result").is_some(), "{patch_resp}");

    probe.set_next(CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "2.2.0".into(),
        models: vec!["gpt-5.5".into()],
        modes: vec!["ask".into(), "auto".into(), "full_access".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Authoritative,
        stale_reason: None,
        probed_at_ms: now_ms(),
    });
    let r4 = call(
        &mut ws,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "codex", "force": false }),
    )
    .await;
    let res4: AgentCapabilitiesRefreshResult = serde_json::from_value(r4["result"].clone()).unwrap();
    assert_eq!(
        probe.call_count(),
        3,
        "launch env change must invalidate in-memory CapabilityCacheGuard even when force=false"
    );
    assert_eq!(res4.entries[0].capability_source_version, "2.2.0");
    assert_eq!(res4.entries[0].models, vec!["gpt-5.5"]);

    // Verify neither RPC response nor SQLite persisted row ever leaks env_fingerprint or secret values.
    let rpc_json = serde_json::to_string(&r4).unwrap();
    assert!(!rpc_json.contains("env_fingerprint"));
    assert!(!rpc_json.contains(secret_env_val));

    let stored_rows = server.hub.storage.list_acp_capability_cache().unwrap();
    let stored_json = serde_json::to_string(&stored_rows).unwrap();
    assert!(!stored_json.contains("env_fingerprint"));
    assert!(!stored_json.contains(secret_env_val));
}

#[tokio::test]
async fn lody_bot_mind_store_auto_git_freeze_rollback_and_readonly_isolation() {
    let dir_a = Arc::new(tempfile::tempdir().unwrap());
    let spawner_a = Arc::new(ScriptedSpawner::default());
    spawner_a.push_action(PromptAction::ImmediateOk("turn1 ok".into()));
    spawner_a.push_action(PromptAction::ImmediateOk("turn2 ok".into()));
    let server_a = start_scripted(dir_a.clone(), spawner_a.clone()).await;
    let mut ws_a = server_a.connect().await;
    enable_slots(&server_a, &mut ws_a, &[AdapterKind::Codex]).await;

    // 1) Create bot home thread & bot record on host A.
    let thread_resp = call(
        &mut ws_a,
        "thread.create",
        json!({
            "target_node_id": server_a.node,
            "adapter": { "slot": "codex" },
            "thread_kind": "bot_home",
            "permission_mode": "ask",
            "bot_id": "bot-real-mind"
        }),
    )
    .await;
    let home_thread_id: ThreadId =
        serde_json::from_value(thread_resp["result"]["thread_id"].clone()).unwrap();

    let bot_resp = call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-real-mind",
            "name": "Real Mind Bot",
            "host_node_id": server_a.node,
            "visible_nodes": [server_a.node],
            "default_profile": "prof-v1",
            "home_thread_id": home_thread_id
        }),
    )
    .await;
    assert!(bot_resp.get("result").is_some(), "{bot_resp}");

    // 2) Write mind v1 and v2 purely via `bot.mind_put` -> BotMindStore auto-inits Git & commits.
    let put1 = call(
        &mut ws_a,
        "bot.mind_put",
        json!({
            "bot_id": "bot-real-mind",
            "soul_md": "# Soul v1\nSteady.",
            "memory_md": "# Memory v1\nInitial."
        }),
    )
    .await;
    assert!(put1.get("result").is_some(), "{put1}");

    let put2 = call(
        &mut ws_a,
        "bot.mind_put",
        json!({
            "bot_id": "bot-real-mind",
            "soul_md": "# Soul v2\nEvolved."
        }),
    )
    .await;
    assert!(put2.get("result").is_some(), "{put2}");

    let hist_before: BotMindHistoryResult = serde_json::from_value(
        call(
            &mut ws_a,
            "bot.mind_history",
            json!({ "bot_id": "bot-real-mind", "limit": 10 }),
        )
        .await["result"]
            .clone(),
    )
    .unwrap();
    assert!(!hist_before.session_frozen);
    assert_eq!(hist_before.commits.len(), 2);
    let c2_oid = hist_before.commits[0].commit_oid.clone();
    let c1_oid = hist_before.commits[1].commit_oid.clone();
    assert_ne!(c1_oid, c2_oid);

    // 3) Start resident Bot session via thread.prompt -> freezes mind snapshot at v2.
    let entered1 = spawner_a.prompt_entered.notified();
    let p1 = call(
        &mut ws_a,
        "thread.prompt",
        json!({ "thread_id": home_thread_id, "text": "hello bot" }),
    )
    .await;
    assert!(p1.get("result").is_some(), "{p1}");
    timeout(Duration::from_secs(3), entered1).await.unwrap();
    timeout(Duration::from_secs(3), async {
        loop {
            let t = server_a
                .hub
                .storage
                .get_thread(&home_thread_id)
                .unwrap()
                .unwrap();
            if t.status == ThreadStatus::Completed {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();

    let bot_id = BotId("bot-real-mind".into());
    let expected_binding_key = format!(
        "profile=prof-v1|host={}|adapter=codex|mode=ask|model=|effort=",
        server_a.node
    );
    assert!(server_a.state.bots().has_frozen_session(&bot_id));
    let frozen_before_rb = server_a
        .state
        .bots()
        .get_or_freeze_mind_session(&bot_id, &home_thread_id.0, &expected_binding_key)
        .unwrap();
    assert_eq!(frozen_before_rb.soul_md, "# Soul v2\nEvolved.");
    let first = spawner_a.prompts.lock().unwrap()[0].clone();
    assert!(first.starts_with("<bot_mind>\n## L0 SOUL.md\n# Soul v2"));
    assert!(first.contains("bot_factory") && !first.contains("soul_sha256"));
    assert!(
        first.contains("</bot_mind>\n<hitch_skills>BotHome:")
            && first.ends_with("</hitch_skills>\nhello bot")
    );

    // 4) Roll back to v1 while the resident session is frozen -> new forward commit,
    //    session_frozen=true, disk restored to v1, frozen session snapshot STILL v2!
    let rb_resp = call(
        &mut ws_a,
        "bot.mind_rollback",
        json!({ "bot_id": "bot-real-mind", "commit_oid": c1_oid }),
    )
    .await;
    let rb: BotMindRollbackResult = serde_json::from_value(rb_resp["result"].clone()).unwrap();
    assert_eq!(rb.rolled_back_to, c1_oid);
    assert_ne!(rb.new_commit_oid, c1_oid);
    assert_ne!(rb.new_commit_oid, c2_oid);
    assert!(rb.session_frozen);

    let disk_after_rb: BotMindDocuments = serde_json::from_value(
        call(&mut ws_a, "bot.mind_get", json!({ "bot_id": "bot-real-mind" })).await["result"]
            .clone(),
    )
    .unwrap();
    assert_eq!(disk_after_rb.soul_md, "# Soul v1\nSteady.");

    // Active frozen session snapshot must NOT be invalidated by mid-session rollback.
    let frozen_during_rb = server_a
        .state
        .bots()
        .get_or_freeze_mind_session(&bot_id, &home_thread_id.0, &expected_binding_key)
        .unwrap();
    assert_eq!(frozen_during_rb.soul_md, "# Soul v2\nEvolved.");
    let entered = spawner_a.prompt_entered.notified();
    let next = call(
        &mut ws_a,
        "thread.prompt",
        json!({ "thread_id": home_thread_id, "text": "still here" }),
    )
    .await;
    assert!(next.get("result").is_some(), "{next}");
    timeout(Duration::from_secs(3), entered).await.unwrap();
    assert_eq!(spawner_a.prompts.lock().unwrap()[1], "still here");

    // 5) Pair a second node B and verify external/cross-subject mesh requests are physically
    //    restricted to BotMindAccessMode::ReadOnly (403 on put/rollback, OK on history/get).
    let dir_b = Arc::new(tempfile::tempdir().unwrap());
    let server_b = start_scripted(dir_b, Arc::new(ScriptedSpawner::default())).await;
    let mut ws_b = server_b.connect().await;

    let link = call(
        &mut ws_a,
        "hosts.advertise_link_create",
        json!({ "bind_addr": server_a.addr.to_string() }),
    )
    .await;
    let access_link = link["result"]["access_link"].as_str().unwrap().to_owned();
    let paired = call(
        &mut ws_b,
        "hosts.server_pair_add",
        json!({ "alias": "host-a", "access_link": access_link }),
    )
    .await;
    assert_eq!(paired["result"]["online"], true, "{paired}");

    // Register a bot on B that has visibility to A so B can issue a valid signed BotCapabilityToken.
    let bot_b_resp = call(
        &mut ws_b,
        "bot.upsert",
        json!({
            "bot_id": "bot-external-caller",
            "name": "External Caller",
            "host_node_id": server_b.node,
            "visible_nodes": [server_b.node, server_a.node],
            "default_profile": "prof-v1"
        }),
    )
    .await;
    assert!(bot_b_resp.get("result").is_some(), "{bot_b_resp}");

    let node_a_id = NodeId(server_a.node.clone());
    let caller_bot_id = BotId("bot-external-caller".into());

    let history = RpcCall::BotMindHistory(BotMindHistoryParams {
        bot_id: bot_id.clone(),
        limit: Some(10),
    });
    let denied = server_b.state
        .dispatch_bot_remote_request(&node_a_id, &caller_bot_id, None, None, history.clone())
        .await;
    assert_eq!(denied.err().map(|err| err.code), Some(403));

    // Cross-subject write (`bot.mind_put`) is physically rejected with 403 ReadOnlyAccessDenied.
    let remote_put_err = server_b
        .state
        .dispatch_bot_remote_request(
            &node_a_id,
            &caller_bot_id,
            None,
            None,
            RpcCall::BotMindPut(BotMindUpdateParams {
                bot_id: bot_id.clone(),
                soul_md: Some("# Tampered by external caller".into()),
                memory_md: None,
            }),
        )
        .await
        .expect_err("cross-subject bot.mind_put must be physically rejected");
    assert_eq!(remote_put_err.code, 403, "{remote_put_err:?}");

    // Cross-subject rollback (`bot.mind_rollback`) is physically rejected with 403 ReadOnlyAccessDenied.
    let remote_rb_err = server_b
        .state
        .dispatch_bot_remote_request(
            &node_a_id,
            &caller_bot_id,
            None,
            None,
            RpcCall::BotMindRollback(BotMindRollbackParams {
                bot_id: bot_id.clone(),
                commit_oid: c2_oid.clone(),
            }),
        )
        .await
        .expect_err("cross-subject bot.mind_rollback must be physically rejected");
    assert_eq!(remote_rb_err.code, 403, "{remote_rb_err:?}");

    // The paired owner's ordinary Mesh channel retains cross-subject read access.
    let owner = super::mesh::node().await;
    let router = super::m5::paired_router(&owner, &server_a).await;
    let response = router.route_rpc(&node_a_id, JsonRpcRequest {
        jsonrpc: JsonRpcVersion::V2,
        id: JsonRpcId::String("owner-history".into()),
        call: history,
    }).await.unwrap();
    let JsonRpcResponse::Success(reply) = response else {
        panic!("owner history lookup failed");
    };
    let remote_hist: BotMindHistoryResult = serde_json::from_value(reply.result).unwrap();
    assert_eq!(remote_hist.commits.len(), 3);
    assert!(remote_hist.session_frozen);

    // Non-owner local control plane attempting to mutate a remote-hosted bot also gets 403.
    let replicated_bot_on_b = call(
        &mut ws_b,
        "bot.upsert",
        json!({
            "bot_id": "bot-hosted-on-a",
            "name": "Hosted on A",
            "host_node_id": server_a.node,
            "visible_nodes": [server_a.node],
            "default_profile": "prof-v1"
        }),
    )
    .await;
    assert!(replicated_bot_on_b.get("result").is_some());
    let non_owner_put = call(
        &mut ws_b,
        "bot.mind_put",
        json!({ "bot_id": "bot-hosted-on-a", "soul_md": "# illegal" }),
    )
    .await;
    assert_eq!(non_owner_put["error"]["code"], 403, "{non_owner_put}");
    let non_owner_rb = call(
        &mut ws_b,
        "bot.mind_rollback",
        json!({ "bot_id": "bot-hosted-on-a", "commit_oid": c1_oid }),
    )
    .await;
    assert_eq!(non_owner_rb["error"]["code"], 403, "{non_owner_rb}");

    // Confirm host A disk & history were untouched by rejected cross-subject attempts.
    let hist_untouched: BotMindHistoryResult = serde_json::from_value(
        call(
            &mut ws_a,
            "bot.mind_history",
            json!({ "bot_id": "bot-real-mind", "limit": 10 }),
        )
        .await["result"]
            .clone(),
    )
    .unwrap();
    assert_eq!(hist_untouched.commits.len(), 3);
    assert_eq!(
        call(&mut ws_a, "bot.mind_get", json!({ "bot_id": "bot-real-mind" })).await["result"]
            ["soul_md"],
        "# Soul v1\nSteady."
    );

    // 6) Session close via `bot.sleep` releases frozen snapshot -> session_frozen becomes false.
    let slept = call(&mut ws_a, "bot.sleep", json!({ "bot_id": "bot-real-mind" })).await;
    assert_eq!(slept["result"]["sleep_status"], "sleeping");
    let hist_after_sleep: BotMindHistoryResult = serde_json::from_value(
        call(
            &mut ws_a,
            "bot.mind_history",
            json!({ "bot_id": "bot-real-mind", "limit": 10 }),
        )
        .await["result"]
            .clone(),
    )
    .unwrap();
    assert!(!hist_after_sleep.session_frozen);

    // New session after sleep loads the rolled-back v1 snapshot and freezes it.
    let entered2 = spawner_a.prompt_entered.notified();
    let p2 = call(
        &mut ws_a,
        "thread.prompt",
        json!({ "thread_id": home_thread_id, "text": "hello again" }),
    )
    .await;
    assert!(p2.get("result").is_some(), "{p2}");
    timeout(Duration::from_secs(3), entered2).await.unwrap();
    let frozen_after_reopen = server_a
        .state
        .bots()
        .get_or_freeze_mind_session(&bot_id, &home_thread_id.0, &expected_binding_key)
        .unwrap();
    assert_eq!(frozen_after_reopen.soul_md, "# Soul v1\nSteady.");
    assert!(
        spawner_a.prompts.lock().unwrap()[2].starts_with("<bot_mind>\n## L0 SOUL.md\n# Soul v1")
    );
    assert!(server_a.state.bots().has_frozen_session(&bot_id));

    // 7) Rebinding bot profile via `bot.upsert` invalidates frozen mind sessions.
    let rebound = call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-real-mind",
            "name": "Real Mind Bot",
            "host_node_id": server_a.node,
            "visible_nodes": [server_a.node],
            "default_profile": "prof-v2",
            "home_thread_id": home_thread_id
        }),
    )
    .await;
    assert!(rebound.get("result").is_some(), "{rebound}");
    assert!(
        !server_a.state.bots().has_frozen_session(&bot_id),
        "rebinding bot profile must invalidate frozen mind sessions"
    );
}

// ============================================================================
// 7. P1 Kernel Blind-Review Regressions (P1-1, P1-3, P1-4)
// ============================================================================

#[tokio::test]
async fn wave1_lody_busy_workspace_release_wakes_queue_once() {
    let spawner = Arc::new(ScriptedSpawner::default());
    let gate = Arc::new(Notify::new());
    spawner.push_action(PromptAction::WaitThenOk(gate.clone(), "done".into()));
    let server = start_scripted(Arc::new(tempfile::tempdir().unwrap()), spawner.clone()).await;
    let mut ws = server.connect().await;
    enable_slots(&server, &mut ws, &[AdapterKind::Codex]).await;
    let a = call(&mut ws, "thread.create", server.create_params()).await;
    let mut params = server.create_params();
    params["workspace_path"] = a["result"]["workspace_path"].clone();
    git2::Repository::init(params["workspace_path"].as_str().unwrap()).unwrap();
    let b = call(&mut ws, "thread.create", params).await;
    let id: ThreadId = serde_json::from_value(b["result"]["thread_id"].clone()).unwrap();
    let response = call(
        &mut ws,
        "thread.prompt",
        json!({
            "thread_id":a["result"]["thread_id"], "text":"owner"
        }),
    )
    .await;
    assert!(response.get("result").is_some(), "{response}");
    let enq = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({"thread_id":id,"text":"waiting"}),
    )
    .await;
    assert!(enq.get("result").is_some(), "{enq}");
    for _ in 0..2 {
        assert_eq!(
            server
                .state
                .dispatch_next_queued_message(&id)
                .await
                .unwrap(),
            None
        );
    }
    assert_eq!(server.hub.storage.list_thread_queue(&id).unwrap().len(), 1);
    gate.notify_one();
    timeout(Duration::from_secs(3), async {
        while server.hub.storage.get_thread(&id).unwrap().unwrap().status != ThreadStatus::Completed
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("queued thread was never woken");
    assert_eq!(*spawner.prompts.lock().unwrap(), ["owner", "waiting"]);
    assert!(
        server
            .hub
            .storage
            .list_thread_queue(&id)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn lody_p1_1_concurrent_prompt_preserves_queue_and_running_status() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let spawner = Arc::new(ScriptedSpawner::default());
    let spawn_gate = Arc::new(Notify::new());
    let turn1_gate = Arc::new(Notify::new());
    let steer_gate = Arc::new(Notify::new());

    spawner.set_spawn_gate(Some(spawn_gate.clone()));
    spawner.push_action(PromptAction::WaitThenOk(
        turn1_gate.clone(),
        "human turn finished".into(),
    ));
    spawner.push_action(PromptAction::ImmediateOk("queued turn finished".into()));

    let server = start_scripted_with_delay(dir, spawner.clone(), Duration::from_millis(20)).await;
    let mut ws = server.connect().await;
    enable_slots(&server, &mut ws, &[AdapterKind::Codex]).await;

    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let thread_id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();

    // Enqueue a message before human prompt takes the session endpoint lock.
    let q1_resp = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({
            "thread_id": thread_id,
            "text": "queued-must-survive-concurrent-human-prompt"
        }),
    )
    .await;
    let q1: QueuedMessage = serde_json::from_value(q1_resp["result"]["item"].clone()).unwrap();

    // Window A: Human starts thread.prompt -> holds session.endpoint lock while spawning,
    // before session.active is populated.
    let spawn_entered = spawner.spawn_entered.notified();
    let mut ws_human = server.connect().await;
    let tid_clone = thread_id.clone();
    let human_prompt_task = tokio::spawn(async move {
        call(
            &mut ws_human,
            "thread.prompt",
            json!({ "thread_id": tid_clone, "text": "human takes session" }),
        )
        .await
    });
    timeout(Duration::from_secs(3), spawn_entered)
        .await
        .expect("human prompt should enter spawner while holding session.endpoint");

    // Trigger queue auto-dispatch while session.endpoint is locked and session.active is None.
    let dispatch_while_spawning = server
        .state
        .dispatch_next_queued_message(&thread_id)
        .await
        .expect("busy thread must quietly skip queue dispatch instead of erroring");
    assert_eq!(dispatch_while_spawning, None);

    // Queue head MUST remain Queued and NO TurnFailed event may be written.
    let queued_after_a = server.hub.storage.list_thread_queue(&thread_id).unwrap();
    assert_eq!(queued_after_a.len(), 1, "queued head must not be lost");
    assert_eq!(queued_after_a[0].queue_id, q1.queue_id);
    assert_eq!(queued_after_a[0].status, QueuedMessageStatus::Queued);
    let events_after_a = server
        .hub
        .storage
        .query_events_after(&thread_id, 0, None)
        .unwrap();
    assert!(
        !events_after_a
            .iter()
            .any(|ev| ev.event_kind == ThreadEventKind::TurnFailed),
        "busy queue dispatch must never emit TurnFailed"
    );
    assert_ne!(
        server
            .hub
            .storage
            .get_thread(&thread_id)
            .unwrap()
            .unwrap()
            .status,
        ThreadStatus::Failed,
        "busy queue dispatch must never stomp thread status to Failed"
    );

    // Release spawn_gate -> human prompt enters prompt() and sets threads.status = Running.
    spawner.set_spawn_gate(None);
    let prompt_entered = spawner.prompt_entered.notified();
    spawn_gate.notify_waiters();
    let human_resp = timeout(Duration::from_secs(3), human_prompt_task)
        .await
        .unwrap()
        .unwrap();
    assert!(human_resp.get("result").is_some(), "{human_resp}");
    timeout(Duration::from_secs(3), prompt_entered)
        .await
        .unwrap();

    // Window B: Queue a steer on the active turn and pause inside steer(), where
    // session.active has been taken (None), session.endpoint is STILL locked,
    // and threads.status is STILL Running!
    spawner.set_steer_gate(Some(steer_gate.clone()));
    let steer_resp = call(
        &mut ws,
        "thread.steer",
        json!({ "thread_id": thread_id, "text": "hold endpoint during teardown" }),
    )
    .await;
    assert_eq!(steer_resp.get("result"), Some(&Value::Null));

    let steer_entered = spawner.steer_entered.notified();
    turn1_gate.notify_waiters();
    timeout(Duration::from_secs(3), steer_entered)
        .await
        .expect("turn teardown should enter steer() with endpoint locked and active=None");
    assert_eq!(
        server
            .hub
            .storage
            .get_thread(&thread_id)
            .unwrap()
            .unwrap()
            .status,
        ThreadStatus::Running
    );

    // 1) dispatch_next_queued_message while Running + endpoint locked + active=None
    let dispatch_while_running = server
        .state
        .dispatch_next_queued_message(&thread_id)
        .await
        .expect("busy running thread must quietly skip queue dispatch");
    assert_eq!(dispatch_while_running, None);
    let queued_after_b = server.hub.storage.list_thread_queue(&thread_id).unwrap();
    assert_eq!(queued_after_b.len(), 1);
    assert_eq!(queued_after_b[0].queue_id, q1.queue_id);
    assert_eq!(queued_after_b[0].status, QueuedMessageStatus::Queued);
    assert_eq!(
        server
            .hub
            .storage
            .get_thread(&thread_id)
            .unwrap()
            .unwrap()
            .status,
        ThreadStatus::Running,
        "running human thread status must stay Running after busy queue dispatch"
    );

    // 2) execute_pending_continuation while Running + endpoint locked + active=None
    let interrupted_turn = TurnId("turn-prior-race".into());
    server
        .hub
        .storage
        .schedule_turn_continuation(&thread_id, &interrupted_turn, now_ms())
        .unwrap();
    let cont_res = server
        .state
        .execute_pending_continuation(&thread_id, &interrupted_turn)
        .await
        .expect("busy continuation must skip/cancel quietly instead of erroring");
    assert_eq!(cont_res, None);

    let cont_records = server
        .hub
        .storage
        .list_turn_continuations(Some(&thread_id))
        .unwrap();
    let cont_rec = cont_records
        .iter()
        .find(|r| r.interrupted_turn_id == interrupted_turn)
        .expect("continuation record must exist");
    assert_eq!(
        cont_rec.status,
        TurnContinuationStatus::Cancelled,
        "busy continuation must cancel cleanly (human wins)"
    );
    assert_eq!(cont_rec.cancel_reason.as_deref(), Some("thread_busy"));

    let events_after_cont = server
        .hub
        .storage
        .query_events_after(&thread_id, 0, None)
        .unwrap();
    assert!(
        !events_after_cont
            .iter()
            .any(|ev| ev.event_kind == ThreadEventKind::TurnFailed),
        "busy continuation must never write TurnFailed"
    );
    assert_eq!(
        server
            .hub
            .storage
            .get_thread(&thread_id)
            .unwrap()
            .unwrap()
            .status,
        ThreadStatus::Running,
        "busy continuation must never stomp Running thread to Failed"
    );

    // Release steer_gate -> human turn completes cleanly and auto-dispatches preserved q1!
    spawner.set_steer_gate(None);
    let q1_entered = spawner.prompt_entered.notified();
    steer_gate.notify_waiters();
    timeout(Duration::from_secs(3), q1_entered)
        .await
        .expect("preserved q1 should auto-dispatch after human turn completes");
    timeout(Duration::from_secs(3), async {
        loop {
            let t = server.hub.storage.get_thread(&thread_id).unwrap().unwrap();
            let q = server.hub.storage.list_thread_queue(&thread_id).unwrap();
            if t.status == ThreadStatus::Completed && q.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        spawner.prompts.lock().unwrap().as_slice(),
        &[
            "human takes session",
            "queued-must-survive-concurrent-human-prompt"
        ]
    );
}

struct BuiltinPiSnapshotProbe {
    calls: AtomicUsize,
}

impl BuiltinPiSnapshotProbe {
    fn new() -> Self {
        Self {
            calls: AtomicUsize::new(0),
        }
    }

    fn call_count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl CapabilityProbeProvider for BuiltinPiSnapshotProbe {
    async fn probe_slot(
        &self,
        registry: &NodeAgentRegistry,
        slot: &NodeAgentSlotConfig,
        _existing_cache: Option<&CachedAgentCapability>,
    ) -> CachedAgentCapability {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let mut models = Vec::new();
        if slot.adapter == AdapterKind::BuiltinPi {
            let snapshot = registry.build_settings_snapshot("local", "0.0.0", 0.0, Vec::new());
            for provider in snapshot.builtin_pi_providers {
                for model_id in provider.models {
                    models.push(format!("{}/{model_id}", provider.name));
                }
            }
        }
        CachedAgentCapability {
            adapter_slot: "builtin_pi".into(),
            capability_source_version: "1.0.0".into(),
            models,
            modes: vec!["ask".into(), "auto".into(), "full_access".into()],
            has_model_select: true,
            authority: CapabilityAuthority::Authoritative,
            stale_reason: None,
            probed_at_ms: now_ms(),
        }
    }
}

#[tokio::test]
async fn lody_p1_3_builtin_pi_providers_put_invalidates_capability_cache() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let probe = Arc::new(BuiltinPiSnapshotProbe::new());
    let home = hitchd_acp::config::HitchHomePaths::new(dir.path());
    let state = GatewayState::open(home).unwrap();
    state.set_capability_probe_provider(probe.clone());
    let server = Server::bind(dir, state).await;
    let mut ws = server.connect().await;

    // 1) Put initial BuiltinPi provider with model-v1.
    let get0 = call(
        &mut ws,
        "node.builtin_pi_providers_get",
        json!({ "target_node_id": server.node }),
    )
    .await;
    let rev0 = get0["result"]["config_revision"].as_u64().unwrap();
    let put1 = call(
        &mut ws,
        "node.builtin_pi_providers_put",
        json!({
            "target_node_id": server.node,
            "expected_revision": rev0,
            "providers": [{
                "name": "acme",
                "base_url": "https://api.acme.invalid/v1",
                "api": "openai-completions",
                "has_api_key": false,
                "models": ["model-v1"]
            }],
            "api_keys": { "acme": "sk-test-key-123456" }
        }),
    )
    .await;
    assert!(put1.get("result").is_some(), "{put1}");
    let rev1 = put1["result"]["config_revision"].as_u64().unwrap();

    // 2) First refresh caches ["acme/model-v1"].
    let r1 = call(
        &mut ws,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "builtin_pi", "force": false }),
    )
    .await;
    let res1: AgentCapabilitiesRefreshResult = serde_json::from_value(r1["result"].clone()).unwrap();
    assert_eq!(probe.call_count(), 1);
    assert_eq!(res1.entries[0].models, vec!["acme/model-v1"]);

    // 3) Update BuiltinPi provider models via node.builtin_pi_providers_put -> must immediately
    //    invalidate CapabilityCacheGuard for builtin_pi.
    let put2 = call(
        &mut ws,
        "node.builtin_pi_providers_put",
        json!({
            "target_node_id": server.node,
            "expected_revision": rev1,
            "providers": [{
                "name": "acme",
                "base_url": "https://api.acme.invalid/v1",
                "api": "openai-completions",
                "has_api_key": true,
                "models": ["model-v1", "model-v2"]
            }],
            "api_keys": {}
        }),
    )
    .await;
    assert!(put2.get("result").is_some(), "{put2}");

    // 4) Next refresh with force=false MUST re-probe immediately and return model-v2!
    let r2 = call(
        &mut ws,
        "agent.capabilities_refresh",
        json!({ "adapter_slot": "builtin_pi", "force": false }),
    )
    .await;
    let res2: AgentCapabilitiesRefreshResult = serde_json::from_value(r2["result"].clone()).unwrap();
    assert_eq!(
        probe.call_count(),
        2,
        "builtin_pi_providers_put must invalidate CapabilityCacheGuard immediately"
    );
    assert_eq!(
        res2.entries[0].models,
        vec!["acme/model-v1", "acme/model-v2"]
    );
}

struct FakeProbeRunner {
    runs: AtomicUsize,
}

impl FakeProbeRunner {
    fn new() -> Self {
        Self {
            runs: AtomicUsize::new(0),
        }
    }

    fn run_count(&self) -> usize {
        self.runs.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl ProbeCommandRunner for FakeProbeRunner {
    async fn run(
        &self,
        _program: ProbeProgram<'_>,
        args: &[&str],
        _timeout: Duration,
    ) -> std::io::Result<ProbeCommandOutput> {
        self.runs.fetch_add(1, Ordering::SeqCst);
        let stdout = if args == ["--version"] {
            "tool 1.2.3\n".to_owned()
        } else {
            "logged in\n".to_owned()
        };
        Ok(ProbeCommandOutput {
            exit_code: 0,
            stdout,
            stderr: String::new(),
        })
    }
}

#[tokio::test]
async fn lody_p1_3_full_refresh_executes_single_batch_probe() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let runner = Arc::new(FakeProbeRunner::new());
    let provider = Arc::new(DefaultCapabilityProbeProvider::with_runner(runner.clone()));
    let home = hitchd_acp::config::HitchHomePaths::new(dir.path());
    let state = GatewayState::open(home).unwrap();
    state.set_capability_probe_provider(provider.clone());
    let server = Server::bind(dir, state).await;
    let mut ws = server.connect().await;

    // Point BuiltinPi and Codex at an existing executable (current test binary) and enable them
    // so real probe_all_agents invokes FakeProbeRunner for enabled slots.
    let exe = std::env::current_exe()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let settings = call(&mut ws, "node.settings_get", json!({"target_node_id": null})).await;
    let rev = settings["result"]["config_revision"].as_u64().unwrap();
    let patch = call(
        &mut ws,
        "node.settings_patch",
        json!({
            "target_node_id": server.node,
            "expected_revision": rev,
            "patch": {
                "agent_configs": [
                    { "adapter": { "slot": "builtin_pi" }, "enabled": true, "binary_path": exe },
                    { "adapter": { "slot": "codex" }, "enabled": true, "binary_path": exe }
                ]
            }
        }),
    )
    .await;
    assert!(patch.get("result").is_some(), "{patch}");

    // Configure a BuiltinPi provider so BuiltinPi resolves to Authoritative with models.
    let prov_get = call(
        &mut ws,
        "node.builtin_pi_providers_get",
        json!({ "target_node_id": server.node }),
    )
    .await;
    let prov_rev = prov_get["result"]["config_revision"].as_u64().unwrap();
    let prov_put = call(
        &mut ws,
        "node.builtin_pi_providers_put",
        json!({
            "target_node_id": server.node,
            "expected_revision": prov_rev,
            "providers": [{
                "name": "acme",
                "base_url": "https://api.acme.invalid/v1",
                "api": "openai-completions",
                "has_api_key": false,
                "models": ["pi-alpha"]
            }],
            "api_keys": { "acme": "sk-test-key-654321" }
        }),
    )
    .await;
    assert!(prov_put.get("result").is_some(), "{prov_put}");

    // Full-slot refresh (adapter_slot: None) across all 5 default slots MUST execute
    // probe_all_agents exactly ONCE (O(N)), never O(N^2).
    let resp = call(
        &mut ws,
        "agent.capabilities_refresh",
        json!({ "force": false }),
    )
    .await;
    let res: AgentCapabilitiesRefreshResult = serde_json::from_value(resp["result"].clone()).unwrap();
    assert!(
        res.entries.len() >= 5,
        "expected all default slots in full refresh"
    );
    assert_eq!(
        provider.probe_all_call_count(),
        1,
        "full refresh (adapter_slot=None) must execute exactly 1 batch probe_all_agents call"
    );
    // BuiltinPi ran --version (1) + Codex ran --version & login status (2) = 3 total runner calls.
    // Under O(N^2), 5 slots * 3 = 15 runner calls would have happened.
    assert_eq!(
        runner.run_count(),
        3,
        "expected O(N) CLI probe calls across enabled slots"
    );
    let builtin_pi = res
        .entries
        .iter()
        .find(|e| e.adapter_slot == "builtin_pi")
        .expect("builtin_pi entry missing");
    assert_eq!(builtin_pi.authority, CapabilityAuthority::Authoritative);
    assert_eq!(builtin_pi.models, vec!["acme/pi-alpha"]);
}

#[tokio::test]
async fn lody_p1_4_cancel_timeout_and_permission_mode_respawn_release_frozen_bot_mind() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let spawner = Arc::new(ScriptedSpawner::default());
    spawner.set_cancel_hangs(true);
    spawner.push_action(PromptAction::HangUntilCancel);
    spawner.push_action(PromptAction::ImmediateOk("ask turn ok".into()));
    spawner.push_action(PromptAction::ImmediateOk("auto turn ok".into()));

    let server = start_scripted(dir, spawner.clone()).await;
    let mut ws = server.connect().await;
    enable_slots(&server, &mut ws, &[AdapterKind::Codex]).await;

    // Create bot home thread (default permission_mode = ask) and bot record.
    let thread_resp = call(
        &mut ws,
        "thread.create",
        json!({
            "target_node_id": server.node,
            "adapter": { "slot": "codex" },
            "thread_kind": "bot_home",
            "permission_mode": "ask",
            "bot_id": "bot-p1-4"
        }),
    )
    .await;
    let home_thread_id: ThreadId =
        serde_json::from_value(thread_resp["result"]["thread_id"].clone()).unwrap();

    let bot_resp = call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": "bot-p1-4",
            "name": "P1-4 Bot",
            "host_node_id": server.node,
            "visible_nodes": [server.node],
            "default_profile": "prof-v1",
            "home_thread_id": home_thread_id
        }),
    )
    .await;
    assert!(bot_resp.get("result").is_some(), "{bot_resp}");

    let put1 = call(
        &mut ws,
        "bot.mind_put",
        json!({ "bot_id": "bot-p1-4", "soul_md": "# Soul v1\n" }),
    )
    .await;
    assert!(put1.get("result").is_some(), "{put1}");

    // Part 1: Cancel timeout (3s) destroys unresponsive ACP engine -> MUST release FrozenMindSessionCache!
    let entered1 = spawner.prompt_entered.notified();
    let p1 = call(
        &mut ws,
        "thread.prompt",
        json!({ "thread_id": home_thread_id, "text": "hang forever" }),
    )
    .await;
    let turn1: TurnId = serde_json::from_value(p1["result"].clone()).unwrap();
    timeout(Duration::from_secs(3), entered1).await.unwrap();

    let bot_id = BotId("bot-p1-4".into());
    assert!(server.state.bots().has_frozen_session(&bot_id));

    let cancel_resp = call(
        &mut ws,
        "thread.cancel",
        json!({ "thread_id": home_thread_id, "turn_id": turn1 }),
    )
    .await;
    assert_eq!(cancel_resp.get("result"), Some(&Value::Null));

    // Wait for 3s cancel timeout to destroy endpoint and settle thread status to Cancelled.
    timeout(Duration::from_secs(6), async {
        loop {
            let t = server
                .hub
                .storage
                .get_thread(&home_thread_id)
                .unwrap()
                .unwrap();
            if t.status == ThreadStatus::Cancelled {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("cancel timeout should settle thread to Cancelled");

    let hist_after_cancel_timeout: BotMindHistoryResult = serde_json::from_value(
        call(
            &mut ws,
            "bot.mind_history",
            json!({ "bot_id": "bot-p1-4", "limit": 5 }),
        )
        .await["result"]
            .clone(),
    )
    .unwrap();
    assert!(
        !hist_after_cancel_timeout.session_frozen,
        "cancel timeout destroying ACP endpoint must reset session_frozen to false"
    );
    assert!(!server.state.bots().has_frozen_session(&bot_id));

    // Part 2: permission_mode change triggers respawn -> releases old frozen snapshot and loads latest mind!
    spawner.set_cancel_hangs(false);
    let put2 = call(
        &mut ws,
        "bot.mind_put",
        json!({ "bot_id": "bot-p1-4", "soul_md": "# Soul v2\n" }),
    )
    .await;
    assert!(put2.get("result").is_some(), "{put2}");

    // Start a fresh session with permission_mode=ask -> freezes v2.
    let entered2 = spawner.prompt_entered.notified();
    let p2 = call(
        &mut ws,
        "thread.prompt",
        json!({ "thread_id": home_thread_id, "text": "ask turn" }),
    )
    .await;
    assert!(p2.get("result").is_some(), "{p2}");
    timeout(Duration::from_secs(3), entered2).await.unwrap();
    timeout(Duration::from_secs(3), async {
        loop {
            let t = server
                .hub
                .storage
                .get_thread(&home_thread_id)
                .unwrap()
                .unwrap();
            if t.status == ThreadStatus::Completed {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    assert!(server.state.bots().has_frozen_session(&bot_id));

    // Edit SOUL.md to v3 while session is frozen at v2.
    let put3 = call(
        &mut ws,
        "bot.mind_put",
        json!({ "bot_id": "bot-p1-4", "soul_md": "# Soul v3\n" }),
    )
    .await;
    assert!(put3.get("result").is_some(), "{put3}");

    // Enqueue and dispatch a message with permission_mode=auto -> triggers respawn!
    let enq = call(
        &mut ws,
        "thread.queue_enqueue",
        json!({
            "thread_id": home_thread_id,
            "text": "auto respawn turn",
            "frozen_config": { "permission_mode": "auto" }
        }),
    )
    .await;
    assert!(enq.get("result").is_some(), "{enq}");

    let entered3 = spawner.prompt_entered.notified();
    let dispatched_turn = server
        .state
        .dispatch_next_queued_message(&home_thread_id)
        .await
        .unwrap();
    assert!(dispatched_turn.is_some());
    timeout(Duration::from_secs(3), entered3).await.unwrap();
    timeout(Duration::from_secs(3), async {
        loop {
            let t = server
                .hub
                .storage
                .get_thread(&home_thread_id)
                .unwrap()
                .unwrap();
            let q = server
                .hub
                .storage
                .list_thread_queue(&home_thread_id)
                .unwrap();
            if t.status == ThreadStatus::Completed && q.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();

    // Update SOUL.md on disk to v4 so only the frozen snapshot from the auto respawn contains v3.
    let put4 = call(
        &mut ws,
        "bot.mind_put",
        json!({ "bot_id": "bot-p1-4", "soul_md": "# Soul v4\n" }),
    )
    .await;
    assert!(put4.get("result").is_some(), "{put4}");

    // Verify the auto respawn actually spawned a new ACP endpoint with Auto mode,
    // and froze v3 under a binding_key that includes permission_mode=auto.
    let spawns = spawner.spawns.lock().unwrap().clone();
    assert_eq!(spawns.len(), 3);
    assert_eq!(spawns[1].permission_mode, PermissionMode::Ask);
    assert_eq!(spawns[2].permission_mode, PermissionMode::Auto);

    let auto_binding_key = format!(
        "profile=prof-v1|host={}|adapter=codex|mode=auto|model=|effort=",
        server.node
    );
    let frozen_auto = server
        .state
        .bots()
        .session_cache()
        .get_or_freeze_session(&bot_id, &home_thread_id.0, &auto_binding_key, || {
            Err(hitchd_orchestrator::bot_mind::BotMindError::Invalid(
                "permission_mode respawn did not freeze under mode=auto binding key",
            ))
        })
        .expect("frozen session should exist under mode=auto binding key");
    assert_eq!(
        frozen_auto.soul_md, "# Soul v3\n",
        "permission_mode respawn must release old v2 frozen mind and load latest v3"
    );
}

async fn dogfood_server(missing_cli: bool) -> Server {
    let dir = tempfile::tempdir().unwrap();
    let home = hitchd_acp::config::HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    let script = dir.path().join("agent.cjs");
    std::fs::write(&script, r#"
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
let turn;
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const {method, id, params, result} = JSON.parse(line);
    if (method === "initialize") return send({id, result:{protocolVersion:1}});
    if (method === "session/new") return send({id, result:{sessionId:"session"}});
    if (method === "session/set_model" || params?.prompt?.[0].text.replace(/^<hitch_skills>.*<\/hitch_skills>\n/, "") === "fail") {
        const rotated = "rotated-fixture".repeat(40);
        if (method === "session/prompt") require("node:fs").writeFileSync(".env", "API_KEY=" + rotated);
        const detail = method === "session/prompt" ? "rotated " + rotated + " end" : "";
        return send({id, error:{code:-32001, message:"invalid model env-fixture-key sk-test123456789 Bearer sample-token route_key=route-secret " + detail + "\u754c".repeat(600)}});
    }
    if (method === "session/prompt") {
        turn = id;
        return send({id:17, method:"session/request_permission", params:{
            sessionId:"session", toolCall:{toolCallId:"edit", name:"write", kind:"edit"},
            options:[{optionId:"yes",name:"Allow",kind:"allow_once"},{optionId:"no",name:"Reject",kind:"reject_once"}]
        }});
    }
    if (result?.outcome) {
        send({method:"session/update",params:{sessionId:"session",update:{
            sessionUpdate:"agent_message_chunk", content:{text:result.outcome.optionId}
        }}});
        send({id:turn, result:{stopReason:"end_turn"}});
    }
});
"#).unwrap();
    let slot = &mut config.agents.codex;
    slot.enabled = true;
    slot.binary_path = Some(
        if missing_cli {
            "missing-dogfood-cli"
        } else {
            "node"
        }
        .into(),
    );
    slot.args = vec![script.to_str().unwrap().into()];
    slot.default_model = None;
    slot.default_effort = None;
    config.save_atomic(&home).unwrap();
    Server::bind(dir, GatewayState::open(home).unwrap()).await
}

async fn restart_dogfood_server(first: Server) -> Server {
    let dir = first.shutdown().await;
    let home = hitchd_acp::config::HitchHomePaths::new(dir.path());
    Server::bind(dir, GatewayState::open(home).unwrap()).await
}

#[tokio::test]
async fn queued_full_access_is_isolated_from_the_persisted_thread_mode() {
    let dir = tempfile::tempdir().unwrap();
    let home = hitchd_acp::config::HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.budget_and_safety.enable_os_sandbox = true;
    config.save_atomic(&home).unwrap();
    let mut state = GatewayState::open(home).unwrap();
    let spawner = Arc::new(ScriptedSpawner::default());
    state.spawner = spawner.clone();
    let server = Server::bind(dir, state).await;
    let mut ws = server.connect().await;
    let mut params = server.create_params();
    params.as_object_mut().unwrap().remove("permission_mode");
    let created = call(&mut ws, "thread.create", params).await;
    assert_eq!(created["result"]["permission_mode"], "ask");
    let id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();
    let mut live = server.connect().await;
    super::subscribe(&mut live, &id, 0).await;
    for (mode, expected) in [
        ("auto", "auto"),
        ("full_access", "full_access"),
        ("read_only", "ask"),
    ] {
        let queued = call(
            &mut ws,
            "thread.queue_enqueue",
            json!({
                "thread_id":id, "text":"run", "frozen_config":{"permission_mode":mode}
            }),
        )
        .await;
        assert_eq!(
            queued["result"]["item"]["frozen_config"]["permission_mode"], expected,
            "{queued}"
        );
        server
            .state
            .dispatch_next_queued_message(&id)
            .await
            .unwrap();
        let started = next_notification(&mut live, "event.thread_event").await;
        let started = &started["params"]["event"];
        assert_eq!(started["event_kind"], "turn_started");
        assert_eq!(
            started["payload"]["frozen_config"]["permission_mode"],
            expected
        );
        loop {
            let msg = next_notification(&mut live, "event.thread_event").await;
            let event = &msg["params"]["event"];
            assert_ne!(event["event_kind"], "turn_failed", "{event}");
            if event["event_kind"] == "turn_completed" {
                break;
            }
        }
        assert_eq!(
            server
                .hub
                .storage
                .get_thread(&id)
                .unwrap()
                .unwrap()
                .permission_mode,
            PermissionMode::Ask
        );
    }
    let spawns = spawner.spawns.lock().unwrap();
    assert_eq!(
        spawns
            .iter()
            .map(|s| (s.permission_mode, s.trusted, s.sandbox_disabled))
            .collect::<Vec<_>>(),
        [
            (PermissionMode::Auto, true, false),
            (PermissionMode::FullAccess, true, true),
            (PermissionMode::Ask, false, false),
        ]
    );
}

#[tokio::test]
async fn dogfood_ask_survives_restart_and_prompt_replaces_live_policy() {
    let first = dogfood_server(false).await;
    let mut ws = first.connect().await;
    let created = call(&mut ws, "thread.create", first.create_params()).await;
    let id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();
    drop(ws);
    let server = restart_dogfood_server(first).await;
    let mut ws = server.connect().await;
    let mut observer = server.connect().await;
    let mut live = server.connect().await;
    super::subscribe(&mut live, &id, 0).await;
    for (mode, expected) in [
        (None, "ask"),
        (Some("full_access"), "full_access"),
        (None, "full_access"),
        (Some("read_only"), "ask"),
        (Some("auto"), "auto"),
        (Some("ask"), "ask"),
    ] {
        let mut params = json!({"thread_id":id,"text":"edit"});
        if let Some(mode) = mode {
            params["permission_mode"] = json!(mode);
        }
        let response = call(&mut ws, "thread.prompt", params).await;
        assert!(response["result"].is_string(), "{response}");
        if expected != "full_access" {
            let pending = super::pending(&mut observer).await;
            let resolved = call(&mut ws, "inbox.resolve_permission", json!({
                "request_id":pending[0]["request_id"],"target_node_id":server.node,"decision":"allow_once"
            })).await;
            assert!(resolved.get("result").is_some(), "{resolved}");
            super::pending(&mut observer).await;
        }
        loop {
            let msg = super::next(&mut live).await;
            if msg["method"] != "event.thread_event" {
                continue;
            }
            let event = &msg["params"]["event"];
            assert_ne!(event["event_kind"], "turn_failed", "{event}");
            if event["event_kind"] == "turn_started" {
                assert_eq!(
                    event["payload"]["frozen_config"]["permission_mode"],
                    expected
                );
            }
            if event["event_kind"] == "turn_completed" {
                assert_eq!(event["payload"]["final_text"], "yes");
                break;
            }
        }
        let persisted = server.hub.storage.get_thread(&id).unwrap().unwrap();
        assert_eq!(json!(persisted)["permission_mode"], expected);
    }
    assert_eq!(created["result"]["permission_mode"], "ask");
}

#[tokio::test]
async fn dogfood_missing_cli_reports_startup_failure() {
    let server = dogfood_server(true).await;
    let mut ws = server.connect().await;
    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let reply = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":created["result"]["thread_id"],"text":"test"}),
    )
    .await;
    let message = reply["error"]["message"].as_str().unwrap();
    assert!(
        message.contains("ACP") && message.contains("CLI"),
        "{message}"
    );
}

#[tokio::test]
async fn dogfood_model_and_turn_errors_are_bounded_and_redacted() {
    let server = dogfood_server(false).await;
    let mut ws = server.connect().await;
    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();
    let root = Path::new(created["result"]["workspace_path"].as_str().unwrap());
    std::fs::create_dir_all(root).unwrap();
    std::fs::write(root.join(".env"), "API_KEY=env-fixture-key").unwrap();
    let reply = call(
        &mut ws,
        "thread.set_model",
        json!({"thread_id":id,"adapter":{"slot":"codex"},"model":"bad"}),
    )
    .await;
    let mut live = server.connect().await;
    super::subscribe(&mut live, &id, 0).await;
    let turn = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"fail"}),
    )
    .await;
    assert!(turn["result"].is_string(), "{turn}");
    let failure = loop {
        let event = super::event(&mut live).await;
        if event.event_kind == ThreadEventKind::TurnFailed {
            break event.payload;
        }
    };
    // A literal cut by the diagnostic length limit cannot be masked later by storage.
    let message = failure["message"].as_str().unwrap();
    assert!(!message.contains("rotated-fixture"));
    assert!(message.contains("rotated [REDACTED] end"));
    for message in [&reply["error"]["message"], &failure["message"]] {
        let message = message.as_str().unwrap();
        assert!(message.contains("invalid model"), "{message}");
        assert!(message.chars().count() <= 512);
        assert!(message.matches("[REDACTED]").count() >= 4);
        for secret in ["env-fixture-key", "sk-test", "sample-token", "route-secret"] {
            assert!(!message.contains(secret));
        }
    }
}

#[tokio::test]
async fn dogfood_turn_started_reports_actual_checkpoint() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    enable_codex_on_disk(dir.path());
    let server = start_scripted(dir, Arc::default()).await;
    let mut ws = server.connect().await;
    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let id: ThreadId = serde_json::from_value(created["result"]["thread_id"].clone()).unwrap();
    let root = Path::new(created["result"]["workspace_path"].as_str().unwrap());
    let mut live = server.connect().await;
    super::subscribe(&mut live, &id, 0).await;
    for git in [false, true] {
        if git {
            git2::Repository::init(root.parent().unwrap()).unwrap();
            std::fs::write(root.join("before"), "initial").unwrap();
        }
        let reply = call(
            &mut ws,
            "thread.prompt",
            json!({"thread_id":id,"text":"test"}),
        )
        .await;
        assert!(reply["result"].is_string(), "{reply}");
        let started = super::event(&mut live).await;
        assert_eq!(started.event_kind, ThreadEventKind::TurnStarted);
        assert_eq!(started.payload["has_checkpoint"], git);
        while super::event(&mut live).await.event_kind != ThreadEventKind::TurnCompleted {}
        if git {
            std::fs::write(root.join("before"), "changed").unwrap();
            let rollback = call(
                &mut ws,
                "thread.rollback",
                json!({"thread_id":id,"turn_id":started.turn_id}),
            )
            .await;
            assert!(rollback.get("result").is_some(), "{rollback}");
            assert_eq!(std::fs::read(root.join("before")).unwrap(), b"initial");

            drop(ws);
            drop(live);
            let restarted = restart_dogfood_server(server).await;
            let mut ws = restarted.connect().await;
            // Git echoes the missing ref, including the turn ID used as a fresh secret.
            let repo = git2::Repository::discover(root).unwrap();
            let name = format!("refs/hitch/checkpoints/{}/{}", id.0, started.turn_id.0);
            repo.find_reference(&name).unwrap().delete().unwrap();
            std::fs::write(root.join(".env"), format!("TOKEN={}", started.turn_id.0)).unwrap();
            let failure = call(
                &mut ws,
                "thread.rollback",
                json!({"thread_id":id,"turn_id":started.turn_id}),
            )
            .await;
            let message = failure["error"]["message"].as_str().unwrap();
            assert!(message.contains("Restore Git checkpoint"));
            assert!(!message.contains(&started.turn_id.0));
            assert!(message.contains("[REDACTED]"));
            break;
        }
    }
}

#[tokio::test]
async fn thread_delete_requires_force_for_stale_running_and_waiting_after_restart() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let node = enable_codex_on_disk(dir.path());
    let stale = now_ms() - CONTINUATION_RECOVERY_WINDOW_MS - 60_000;
    for name in ["running", "waiting"] {
        seed_interrupted_thread(dir.path(), &node, name, "old", "interrupted", stale);
    }
    let waiting = ThreadId("waiting".into());
    let db = hitchd_storage::Storage::open(dir.path(), hitchd_storage::SecretRedactor::default())
        .unwrap();
    db.update_thread_status(&waiting, ThreadStatus::AwaitingPermission, stale)
        .unwrap();
    drop(db);
    let spawner = Arc::new(ScriptedSpawner::default());
    let server = start_scripted(dir, spawner.clone()).await;
    let mut ws = server.connect().await;
    let db = &server.hub.storage;
    for (id, status) in [
        (ThreadId("running".into()), ThreadStatus::Running),
        (waiting, ThreadStatus::AwaitingPermission),
    ] {
        let busy = call(
            &mut ws,
            "thread.delete",
            json!({"thread_id":id,"force":false}),
        )
        .await;
        assert_eq!(busy["error"]["code"], 409, "{busy}");
        assert_eq!(db.get_thread(&id).unwrap().unwrap().status, status);
        assert_eq!(db.query_events_after(&id, 0, None).unwrap().len(), 2);
        let forced = call(
            &mut ws,
            "thread.delete",
            json!({"thread_id":id,"force":true}),
        )
        .await;
        assert_eq!(
            forced["result"],
            json!({"thread_id":id,"deleted":true}),
            "{forced}"
        );
        assert!(db.get_thread(&id).unwrap().is_none());
        assert!(db.query_events_after(&id, 0, None).unwrap().is_empty());
    }
    assert!(spawner.prompts.lock().unwrap().is_empty());
}
