use super::*;
use hitchd_orchestrator::{CallerScope, WorkerSpawnRequest, bot_host::build_caller_scope};
use hitchd_workspace::LeaseStore;
use mesh::{bot_node, pair};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
};

pub(super) fn init_git_repo(root: &Path) {
    fs::create_dir_all(root).unwrap();
    let repo = git2::Repository::init(root).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    fs::write(root.join("README.md"), "initial\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("README.md")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = git2::Signature::now("Hitch Test", "test@hitch.invalid").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
        .unwrap();
}

async fn wait_until<F, Fut>(mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    timeout(Duration::from_secs(6), async move {
        loop {
            if check().await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("timed out waiting for async replication");
}

fn write_codex_probe_stub(dir: &Path) -> String {
    #[cfg(windows)]
    {
        let program = dir.join("fake-codex.cmd");
        fs::write(&program, "@echo off\r\necho logged in 1.0.0\r\n").unwrap();
        program.display().to_string()
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let program = dir.join("fake-codex");
        fs::write(&program, "#!/bin/sh\necho 'logged in 1.0.0'\n").unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        program.display().to_string()
    }
}

async fn node_with_spawner(spawner: Arc<dyn EndpointSpawner>) -> Server {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.codex.binary_path = Some(write_codex_probe_stub(dir.path()));
    config.save_atomic(&home).unwrap();
    let mut state = GatewayState::open(home)
        .unwrap()
        .with_bots_enabled_for_test();
    state.spawner = spawner;
    Server::bind(dir, state).await
}

#[derive(Clone)]
struct RecordedSpawn {
    servers: Vec<Value>,
    workspace_root: PathBuf,
    permission_mode: PermissionMode,
    is_linked_worktree: bool,
    lease_held_during_turn: bool,
}

struct RecordingSpawner {
    prompts: Arc<Mutex<Vec<String>>>,
    expected_repo_git_dir: Option<PathBuf>,
    lease_check_dir: Option<(PathBuf, Arc<hitchd_storage::Storage>, MountId)>,
    spawns: Arc<Mutex<Vec<RecordedSpawn>>>,
    count: Arc<AtomicUsize>,
}

impl RecordingSpawner {
    fn new(expected_repo: Option<&Path>) -> Self {
        let expected_repo_git_dir = expected_repo.map(|p| p.join(".git").canonicalize().unwrap());
        Self {
            expected_repo_git_dir,
            lease_check_dir: None,
            prompts: Arc::default(),
            spawns: Arc::new(Mutex::new(Vec::new())),
            count: Arc::new(AtomicUsize::new(0)),
        }
    }

    fn with_lease_check(
        mut self,
        data_dir: PathBuf,
        storage: Arc<hitchd_storage::Storage>,
        mount_id: MountId,
    ) -> Self {
        self.lease_check_dir = Some((data_dir, storage, mount_id));
        self
    }
}

struct RecordingEndpoint {
    prompts: Arc<Mutex<Vec<String>>>,
    home: bool,
    adapter: AdapterKind,
    workspace_root: PathBuf,
    permission_mode: PermissionMode,
}

#[async_trait]
impl EndpointSpawner for RecordingSpawner {
    async fn spawn(
        &self,
        _: &NodeAgentRegistry,
        config: AcpSessionConfig,
        _: Arc<dyn AcpPermissionHandler>,
    ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
        self.count.fetch_add(1, Ordering::SeqCst);
        let is_linked_worktree = self.expected_repo_git_dir.as_ref().is_some_and(|git_dir| {
            git2::Repository::open(&config.workspace_root)
                .ok()
                .and_then(|repo| {
                    let common = repo.commondir().canonicalize().ok()?;
                    let workdir = repo.workdir()?.canonicalize().ok()?;
                    let main_workdir = git_dir.parent()?.canonicalize().ok()?;
                    Some(common == *git_dir && workdir != main_workdir)
                })
                .unwrap_or(false)
        });
        let lease_held_during_turn = self
            .lease_check_dir
            .as_ref()
            .and_then(|(data_dir, storage, mount_id)| {
                let store = LeaseStore::open(data_dir, storage).ok()?;
                let lease = store.get_lease(mount_id).ok()??;
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .ok()?
                    .as_millis() as i64;
                Some(lease.is_active(now))
            })
            .unwrap_or(false);
        let home = !config.mcp_servers.is_empty();
        self.spawns.lock().unwrap().push(RecordedSpawn {
            servers: config.mcp_servers,
            workspace_root: config.workspace_root.clone(),
            permission_mode: config.permission_mode,
            is_linked_worktree,
            lease_held_during_turn,
        });
        Ok(Box::new(RecordingEndpoint {
            home,
            prompts: self.prompts.clone(),
            adapter: config.adapter,
            workspace_root: config.workspace_root,
            permission_mode: config.permission_mode,
        }))
    }
}

#[async_trait]
impl AcpEndpoint for RecordingEndpoint {
    fn adapter(&self) -> &AdapterKind {
        &self.adapter
    }
    fn session_id(&self) -> &str {
        "recording-worker"
    }
    async fn prompt(
        &mut self,
        text: &str,
        _: Option<mpsc::UnboundedSender<AcpTurnEvent>>,
    ) -> Result<AcpTurnResult, AcpError> {
        self.prompts.lock().unwrap().push(text.to_owned());
        if self.home {
            return Ok(AcpTurnResult {
                stop_reason: AcpStopReason::EndTurn,
                final_text: "ok".into(),
            });
        }
        let readme =
            fs::read_to_string(self.workspace_root.join("README.md")).map_err(AcpError::Io)?;
        assert_eq!(readme, "initial\n");
        if text.contains("edit worktree") {
            fs::write(
                self.workspace_root.join("wt_change.txt"),
                "from-worktree sk-leak12345678\n",
            )?;
            return Ok(AcpTurnResult {
                stop_reason: AcpStopReason::EndTurn,
                final_text: "edited worktree sk-leak12345678".into(),
            });
        }
        if text.contains("edit in place") {
            fs::write(
                self.workspace_root.join("inplace_change.txt"),
                "from-inplace\n",
            )?;
            return Ok(AcpTurnResult {
                stop_reason: AcpStopReason::EndTurn,
                final_text: "edited in place".into(),
            });
        }
        if text.contains("read only audit") {
            assert_eq!(self.permission_mode, PermissionMode::Ask);
            return Ok(AcpTurnResult {
                stop_reason: AcpStopReason::EndTurn,
                final_text: format!("audited {}", readme.trim()),
            });
        }
        Ok(AcpTurnResult {
            stop_reason: AcpStopReason::EndTurn,
            final_text: "ok".into(),
        })
    }
    async fn steer(&mut self, _: &str) -> Result<(), AcpError> {
        Ok(())
    }
    async fn set_model(&mut self, _: &str, _: Option<&str>) -> Result<(), AcpError> {
        Ok(())
    }
    async fn cancel(&mut self) -> Result<(), AcpError> {
        Ok(())
    }
    async fn shutdown(self: Box<Self>) -> Result<(), AcpError> {
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tool_broker_refreshes_visible_nodes_without_reinjecting_warm_mind() {
    let home = Arc::new(RecordingSpawner::new(None));
    let a = node_with_spawner(home.clone()).await;
    let b = node_with_spawner(Arc::new(RecordingSpawner::new(None))).await;
    let mut ws = a.connect().await;
    pair(&mut ws, &b).await;
    let thread = call(
        &mut ws,
        "thread.create",
        json!({
            "target_node_id":a.node,"adapter":{"slot":"codex"},"thread_kind":"bot_home",
            "permission_mode":"ask","bot_id":"lead"
        }),
    )
    .await;
    let id: ThreadId = serde_json::from_value(thread["result"]["thread_id"].clone()).unwrap();
    let upsert = |nodes: Value| {
        json!({
            "bot_id":"lead","name":"lead","host_node_id":a.node,"visible_nodes":nodes,
            "default_profile":"default","home_thread_id":id
        })
    };
    let bot = call(&mut ws, "bot.upsert", upsert(json!([a.node]))).await;
    assert_eq!(bot["result"]["bot_id"], "lead", "{bot}");
    let put = call(
        &mut ws,
        "bot.mind_put",
        json!({"bot_id":"lead","soul_md":"steady","memory_md":"initial"}),
    )
    .await;
    assert!(put.get("result").is_some(), "{put}");
    let start = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"start"}),
    )
    .await;
    assert!(start.get("result").is_some(), "{start}");
    wait_for_turns(&mut ws, &id, 1).await;
    assert!(home.prompts.lock().unwrap()[0].starts_with("<bot_mind>"));
    let (_proxy, mut tools) = tool_broker::Mcp::connect(&home.spawns.lock().unwrap()[0].servers[0]);

    for (turn, nodes, text) in [
        (2, json!([a.node, b.node]), "expand"),
        (3, json!([a.node]), "shrink"),
    ] {
        let changed = call(&mut ws, "bot.upsert", upsert(nodes)).await;
        assert_eq!(changed["result"]["bot_id"], "lead", "{changed}");
        assert!(a.state.bots().has_frozen_session(&BotId("lead".into())));
        let reply = call(
            &mut ws,
            "thread.prompt",
            json!({"thread_id":id,"text":text}),
        )
        .await;
        assert!(reply.get("result").is_some(), "{reply}");
        wait_for_turns(&mut ws, &id, turn).await;
        assert_eq!(home.spawns.lock().unwrap().len(), 1);
        let memory = tools.tool("mind_read", json!({"target":"memory"})).await;
        assert_eq!(memory["content"].as_str().unwrap().trim(), "initial");
        let catalog = tools.tool("worker_dispatch", json!({"op":"catalog"})).await;
        let entries = catalog["entries"].as_array().unwrap();
        assert!(entries.iter().any(|entry| entry["node_id"] == a.node));
        assert_eq!(
            entries.iter().any(|entry| entry["node_id"] == b.node),
            turn == 2
        );
        assert_eq!(home.prompts.lock().unwrap()[turn - 1], text);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ticket_bot_tools_bind_cold_start_mind_and_signed_worker_to_home_scope() {
    let home = Arc::new(RecordingSpawner::new(None));
    let worker = Arc::new(RecordingSpawner::new(None));
    let a = node_with_spawner(home.clone()).await;
    let b = node_with_spawner(worker.clone()).await;
    let mut ws = a.connect().await;
    let mut peer = b.connect().await;
    pair(&mut ws, &b).await;
    let repo = b.dir.path().join("ro");
    init_git_repo(&repo);
    let project = call(
        &mut peer,
        "project.upsert",
        json!({"project_id":"p","name":"Project"}),
    )
    .await;
    assert_eq!(project["result"]["project_id"], "p", "{project}");
    let mount = call(
        &mut peer,
        "mount.upsert",
        json!({
            "mount_id":"m","project_id":"p","node_id":b.node,"role":"windows-debug",
            "local_path":repo,"strategy_kind":"read_only"
        }),
    )
    .await;
    assert_eq!(mount["result"]["mount_id"], "m", "{mount}");
    wait_until(|| async {
        a.hub
            .storage
            .get_mount(&MountId("m".into()))
            .unwrap()
            .is_some()
    })
    .await;
    let thread = call(
        &mut ws,
        "thread.create",
        json!({
            "target_node_id":a.node,"adapter":{"slot":"codex"},"thread_kind":"bot_home",
            "permission_mode":"ask","bot_id":"lead"
        }),
    )
    .await;
    let id: ThreadId = serde_json::from_value(thread["result"]["thread_id"].clone()).unwrap();
    for (client, bot, host) in [(&mut ws, "lead", &a.node), (&mut peer, "guest", &b.node)] {
        let result = call(
            client,
            "bot.upsert",
            json!({
                "bot_id":bot,"name":bot,"host_node_id":host,"visible_nodes":[a.node,b.node],
                "default_profile":"default","home_thread_id":(bot=="lead").then_some(&id)
            }),
        )
        .await;
        assert_eq!(result["result"]["bot_id"], bot, "{result}");
    }
    let binding = call(&mut ws,"bot.binding_upsert", json!({
        "binding_id":"ro","bot_id":"lead","mount_id":"m","platform_tag":"linux",
        "role_label":"audit","preferred_adapter":{"slot":"codex"},"workspace_strategy":"read_only"
    })).await;
    assert_eq!(binding["result"]["binding_id"], "ro", "{binding}");
    let guest_binding = call(
        &mut peer,
        "bot.binding_upsert",
        json!({
            "binding_id":"guest-ro","bot_id":"guest","mount_id":"m","workspace_strategy":"read_only"
        }),
    )
    .await;
    assert_eq!(
        guest_binding["result"]["binding_id"], "guest-ro",
        "{guest_binding}"
    );
    wait_until(|| async {
        a.hub
            .storage
            .get_bot_device_binding(&BindingId("guest-ro".into()))
            .unwrap()
            .is_some()
    })
    .await;
    let turn = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"start"}),
    )
    .await;
    assert!(turn.get("result").is_some(), "{turn}");
    wait_for_turns(&mut ws, &id, 1).await;
    let first = home.prompts.lock().unwrap()[0].clone();
    let (_proxy, mut tools) = tool_broker::Mcp::connect(&home.spawns.lock().unwrap()[0].servers[0]);
    assert!(
        first.contains(&format!("ro | {} | linux | audit | read_only | ", b.node)),
        "{first}"
    );
    let matrix = first
        .split_once("## L1 Active Mount Matrix\n")
        .unwrap()
        .1
        .split_once("</bot_mind>")
        .unwrap()
        .0;
    assert_eq!(matrix.lines().count(), 1);
    assert!(matrix.trim_end().len() <= 120);
    assert!(first.strip_suffix("start").unwrap().len() <= 10_200);
    eprintln!(
        "BotHome cold bytes = {}",
        first.strip_suffix("start").unwrap().len()
    );
    assert!(first.contains("hitch-tickets"));
    assert_eq!(
        tools.request("tools/list", json!({})).await["tools"]
            .as_array()
            .unwrap()
            .len(),
        7
    );
    assert!(!first.contains("guest-ro"));
    tools
        .reject(
            "worker_dispatch",
            json!({"op":"spawn","binding_id":"guest-ro","prompt":"wrong bot"}),
            "scope_denied",
        )
        .await;
    tools
        .reject(
            "worker_dispatch",
            json!({"op":"spawn","binding_id":"ro","prompt":"path","workspace_path":"."}),
            "invalid_arguments",
        )
        .await;
    tools
        .tool(
            "mind_write",
            json!({"op":"record_mistake","mistake_id":"m1","symptom":"failure",
        "root_cause":"ordering","rule":"lock first","detail":"replay"}),
        )
        .await;
    let mistakes = tools.tool("mind_read", json!({"target":"mistakes"})).await;
    assert!(
        mistakes["content"]
            .as_str()
            .unwrap()
            .contains("[m1] [seen:1]")
    );
    assert_eq!(
        tools
            .tool("mind_read", json!({"target":"topic","topic":"mistakes/m1"}))
            .await["content"],
        "replay"
    );
    tools
        .tool("mind_write", json!({"op":"remember","fact":"old setting"}))
        .await;
    tools
        .tool(
            "mind_write",
            json!({"op":"forget","pattern_or_id":"old setting","reason":"obsolete"}),
        )
        .await;
    tools
        .reject(
            "mind_write",
            json!({"op":"remember","fact":"old setting"}),
            "forgotten_fact_blocked",
        )
        .await;
    tools
        .reject(
            "mind_write",
            json!({"op":"record_mistake","mistake_id":"m2","symptom":"bad",
        "root_cause":"bad","rule":"bad","detail":"sk-fixture123456"}),
            "secret_detected",
        )
        .await;
    let run = tools
        .tool(
            "worker_dispatch",
            json!({"op":"spawn","binding_id":"ro","prompt":"read only audit"}),
        )
        .await;
    assert_eq!(run["node_id"], b.node);
    let finished = timeout(Duration::from_secs(10), async {
        loop {
            let current = tools
                .tool(
                    "worker_dispatch",
                    json!({"op":"inspect","run_id":run["run_id"]}),
                )
                .await;
            if !matches!(current["status"].as_str(), Some("queued" | "running")) {
                break current;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(finished["status"], "completed", "{finished}");
    let page = call(&mut peer, "bot.worker_runs_list", json!({"bot_id":"lead"})).await;
    let item = &page["result"]["runs"][0];
    assert_eq!(item["run_id"], run["run_id"], "{page}");
    assert_eq!(item["title"], "read only audit");
    assert_eq!(item["finished_at_ms"], finished["report"]["finished_at_ms"]);
    let replay = subscribe(
        &mut peer,
        &serde_json::from_value(item["thread_id"].clone()).unwrap(),
        0,
    )
    .await;
    assert_eq!(replay[0].event_kind, ThreadEventKind::UserMessage);
    assert_eq!(
        replay.last().unwrap().event_kind,
        ThreadEventKind::TurnCompleted
    );
    assert_eq!(finished["report"]["executed_node_id"], b.node);
    assert_eq!(
        worker.spawns.lock().unwrap()[0]
            .workspace_root
            .canonicalize()
            .unwrap(),
        repo.canonicalize().unwrap()
    );
    b.state
        .dispatch_bot_remote_request(
            &NodeId(a.node.clone()),
            &BotId("guest".into()),
            None,
            None,
            RpcCall::ThreadPrompt(ThreadPromptParams {
                thread_id: id.clone(),
                text: "guest".into(),
                permission_mode: None,
            }),
        )
        .await
        .unwrap();
    wait_for_turns(&mut ws, &id, 2).await;
    let (_guest_proxy, mut guest) =
        tool_broker::Mcp::connect(&home.spawns.lock().unwrap().last().unwrap().servers[0]);
    guest
        .reject(
            "mind_write",
            json!({"op":"remember","fact":"intrusion"}),
            "ReadOnly",
        )
        .await;
    assert_eq!(
        guest.tool("mind_read", json!({"target":"memory"})).await["content"],
        ""
    );
    let local = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"local"}),
    )
    .await;
    assert!(local.get("result").is_some(), "{local}");
    wait_for_turns(&mut ws, &id, 3).await;
    let (_local_proxy, mut local) =
        tool_broker::Mcp::connect(&home.spawns.lock().unwrap().last().unwrap().servers[0]);
    local
        .tool("mind_write", json!({"op":"remember","fact":"restored"}))
        .await;
    let docs = call(&mut ws, "bot.mind_get", json!({"bot_id":"lead"})).await;
    assert!(
        docs["result"]["memory_md"]
            .as_str()
            .unwrap()
            .contains("restored"),
        "{docs}"
    );
    let lead = BotId("lead".into());
    let removed = call(&mut ws, "bot.binding_delete", json!({"binding_id":"ro"})).await;
    assert_eq!(removed["result"]["deleted"], true, "{removed}");
    assert!(a.state.bots().has_frozen_session(&lead));
    let added = call(
        &mut ws,
        "bot.binding_upsert",
        json!({"binding_id":"new","bot_id":"lead","mount_id":"m","workspace_strategy":"read_only"}),
    )
    .await;
    assert_eq!(added["result"]["binding_id"], "new", "{added}");
    assert!(a.state.bots().has_frozen_session(&lead));
}

pub(super) async fn wait_for_turns(ws: &mut Client, id: &ThreadId, count: usize) {
    timeout(Duration::from_secs(6), async {
        while subscribe(ws, id, 0)
            .await
            .iter()
            .filter(|e| e.event_kind == ThreadEventKind::TurnCompleted)
            .count()
            < count
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bot_binding_rpc_crud_oplog_replication_and_remote_admin_guard() {
    let (a, b) = (bot_node().await, bot_node().await);
    let mut ws_a = a.connect().await;
    let mut ws_b = b.connect().await;
    pair(&mut ws_a, &b).await;

    let repo_b = b.dir.path().join("repo_b");
    init_git_repo(&repo_b);

    let proj = call(
        &mut ws_a,
        "project.upsert",
        json!({"project_id": "proj-eco", "name": "Ecosystem Project"}),
    )
    .await;
    assert_eq!(proj["result"]["project_id"], "proj-eco", "{proj}");

    wait_until(|| async {
        b.hub
            .storage
            .get_project(&ProjectId("proj-eco".into()))
            .unwrap()
            .is_some()
    })
    .await;

    let mnt = call(
        &mut ws_b,
        "mount.upsert",
        json!({
            "mount_id": "mnt-b-git",
            "project_id": "proj-eco",
            "node_id": b.node,
            "role": "windows-debug",
            "local_path": repo_b.to_str().unwrap(),
            "strategy_kind": "git_worktree"
        }),
    )
    .await;
    assert_eq!(mnt["result"]["mount_id"], "mnt-b-git", "{mnt}");

    let bot = call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-owner",
            "name": "Hitch Owner",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;
    assert_eq!(bot["result"]["bot_id"], "bot-owner", "{bot}");

    wait_until(|| async {
        a.hub
            .storage
            .get_mount(&MountId("mnt-b-git".into()))
            .unwrap()
            .is_some()
            && b.hub
                .storage
                .get_bot(&BotId("bot-owner".into()))
                .unwrap()
                .is_some()
    })
    .await;

    // 1. Upsert binding via RPC on node A; verifies authoritative mount node_id/local_path & oplog replication to B.
    let created = call(
        &mut ws_a,
        "bot.binding_upsert",
        json!({
            "binding_id": "bind-b-1",
            "bot_id": "bot-owner",
            "mount_id": "mnt-b-git",
            "platform_tag": "windows-x64",
            "role_label": "win-dev",
            "preferred_adapter": {"slot": "codex"},
            "workspace_strategy": "git_worktree",
            "is_primary": true
        }),
    )
    .await;
    assert_eq!(created["result"]["binding_id"], "bind-b-1", "{created}");
    assert_eq!(created["result"]["node_id"], b.node);
    assert_eq!(created["result"]["local_path"], repo_b.to_str().unwrap());
    assert_eq!(created["result"]["project_id"], "proj-eco");

    wait_until(|| async {
        b.hub
            .storage
            .get_bot_device_binding(&BindingId("bind-b-1".into()))
            .unwrap()
            .is_some()
    })
    .await;

    let listed = call(
        &mut ws_a,
        "bot.binding_list",
        json!({"bot_id": "bot-owner"}),
    )
    .await;
    assert_eq!(listed["result"].as_array().unwrap().len(), 1);

    // Duplicate active binding for same (bot_id, mount_id) with a new binding_id returns 409.
    let dup = call(
        &mut ws_a,
        "bot.binding_upsert",
        json!({
            "binding_id": "bind-b-dup",
            "bot_id": "bot-owner",
            "mount_id": "mnt-b-git"
        }),
    )
    .await;
    assert_eq!(dup["error"]["code"], 409, "{dup}");

    // Inbound remote management call for bot.binding_upsert must be rejected.
    let remote_admin_err = a
        .state
        .dispatch_bot_remote_request(
            &NodeId(b.node.clone()),
            &BotId("bot-owner".into()),
            None,
            None,
            RpcCall::BotBindingUpsert(BotBindingUpsertParams {
                binding_id: Some(BindingId("bind-remote-hijack".into())),
                bot_id: BotId("bot-owner".into()),
                project_id: None,
                mount_id: MountId("mnt-b-git".into()),
                node_id: None,
                local_path: None,
                platform_tag: None,
                role_label: None,
                preferred_adapter: None,
                workspace_strategy: None,
                is_primary: None,
            }),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(remote_admin_err.code, 403 | -32601),
        "unexpected remote admin error: {remote_admin_err:?}"
    );

    // Delete binding and verify HLC OpLog replication removes it on both nodes.
    let deleted = call(
        &mut ws_a,
        "bot.binding_delete",
        json!({"binding_id": "bind-b-1"}),
    )
    .await;
    assert_eq!(deleted["result"]["deleted"], true, "{deleted}");

    wait_until(|| async {
        b.hub
            .storage
            .list_bot_device_bindings(&BotId("bot-owner".into()))
            .unwrap()
            .is_empty()
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cross_node_worker_dispatch_git_worktree_in_place_exclusive_and_read_only() {
    let a = bot_node().await;
    let b_dir = tempfile::tempdir().unwrap();
    let repo_b = b_dir.path().join("real_git_repo");
    let nongit_b = b_dir.path().join("plain_dir");
    let ro_repo_b = b_dir.path().join("readonly_repo");
    init_git_repo(&repo_b);
    fs::create_dir_all(&nongit_b).unwrap();
    fs::write(nongit_b.join("README.md"), "initial\n").unwrap();
    init_git_repo(&ro_repo_b);

    let b_home_dir = b_dir.path().join("hitch_home");
    let b_home = HitchHomePaths::new(&b_home_dir);
    let mut b_cfg = hitchd_acp::config::NodeLocalConfig::load_or_default(&b_home).unwrap();
    b_cfg.agents.codex.enabled = true;
    b_cfg.agents.codex.binary_path = Some(write_codex_probe_stub(b_dir.path()));
    b_cfg.save_atomic(&b_home).unwrap();
    let mut b_state = GatewayState::open(b_home)
        .unwrap()
        .with_bots_enabled_for_test();
    let spawner = Arc::new(RecordingSpawner::new(Some(&repo_b)).with_lease_check(
        b_home_dir.clone(),
        b_state.hub.storage.clone(),
        MountId("mnt-b-git".into()),
    ));
    b_state.spawner = spawner.clone();
    let b = Server::bind(b_dir, b_state).await;

    let mut ws_a = a.connect().await;
    let mut ws_b = b.connect().await;
    pair(&mut ws_a, &b).await;

    call(
        &mut ws_a,
        "project.upsert",
        json!({"project_id": "proj-real", "name": "Real Workspace Project"}),
    )
    .await;
    wait_until(|| async {
        b.hub
            .storage
            .get_project(&ProjectId("proj-real".into()))
            .unwrap()
            .is_some()
    })
    .await;

    for (mount_id, path, strategy) in [
        ("mnt-b-git", &repo_b, "git_worktree"),
        ("mnt-b-nongit", &nongit_b, "git_worktree"),
        ("mnt-b-ro", &ro_repo_b, "read_only"),
    ] {
        let res = call(
            &mut ws_b,
            "mount.upsert",
            json!({
                "mount_id": mount_id,
                "project_id": "proj-real",
                "node_id": b.node,
                "role": "windows-debug",
                "local_path": path.to_str().unwrap(),
                "strategy_kind": strategy
            }),
        )
        .await;
        assert_eq!(res["result"]["mount_id"], mount_id, "{res}");
    }

    call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-lead",
            "name": "Lead Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;

    wait_until(|| async {
        ["mnt-b-git", "mnt-b-nongit", "mnt-b-ro"].iter().all(|id| {
            a.hub
                .storage
                .get_mount(&MountId((*id).into()))
                .unwrap()
                .is_some()
        })
    })
    .await;

    for (binding_id, mount_id, strategy) in [
        ("bind-git", "mnt-b-git", "git_worktree"),
        ("bind-nongit", "mnt-b-nongit", "git_worktree"),
        ("bind-ro", "mnt-b-ro", "read_only"),
    ] {
        let res = call(
            &mut ws_a,
            "bot.binding_upsert",
            json!({
                "binding_id": binding_id,
                "bot_id": "bot-lead",
                "mount_id": mount_id,
                "preferred_adapter": {"slot": "codex"},
                "workspace_strategy": strategy
            }),
        )
        .await;
        assert_eq!(res["result"]["binding_id"], binding_id, "{res}");
    }

    let bot = a
        .state
        .bots()
        .get_bot(&BotId("bot-lead".into()))
        .unwrap()
        .unwrap();
    let scope = build_caller_scope(&bot, None);
    let orchestrator = a.state.orchestrator();

    // Explicit and mount-default Git strategies retain their isolated checkout.
    let wt_run = orchestrator
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                prompt: "edit worktree".into(),
                binding_id: Some(BindingId("bind-git".into())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let delivered = orchestrator.worker_wait(&scope, &[wt_run.run_id], 10_000)
        .await.unwrap().remove(0);
    assert_eq!(delivered.status, WorkerRunStatus::Completed, "{delivered:?}");
    assert!(delivered.diff_stats.unwrap().contains("branch=hitch-worker-"));
    assert_eq!(spawner.count.load(Ordering::SeqCst),1);
    let checkout=spawner.spawns.lock().unwrap().remove(0);
    assert!(checkout.is_linked_worktree && checkout.workspace_root.join("wt_change.txt").exists());
    assert!(!repo_b.join("wt_change.txt").exists());

    let implicit = orchestrator.worker_spawn(&scope, WorkerSpawnRequest {
        prompt: "implicit worktree".into(),
        node_id: Some(NodeId(b.node.clone())),
        target_mount_id: Some(MountId("mnt-b-git".into())),
        adapter: Some(AdapterKind::Codex),
        ..Default::default()
    }).await.unwrap();
    let delivered = orchestrator.worker_wait(&scope, &[implicit.run_id], 10_000).await.unwrap().remove(0);
    assert_eq!(delivered.status, WorkerRunStatus::Completed,"{delivered:?}");
    assert_eq!(spawner.count.load(Ordering::SeqCst),2);
    let other=spawner.spawns.lock().unwrap().remove(0);
    assert!(other.is_linked_worktree && other.workspace_root.exists());
    assert_ne!(checkout.workspace_root,other.workspace_root);

    let local = b.state.orchestrator();
    let wt_run = local.worker_spawn(&scope, WorkerSpawnRequest {
        prompt: "edit worktree".into(),
        target_mount_id: Some(MountId("mnt-b-git".into())),
        adapter: Some(AdapterKind::Codex),
        ..Default::default()
    }).await.unwrap();
    let wt_report = local
        .worker_wait(&scope, &[wt_run.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("git worktree report");
    assert_eq!(wt_report.status, WorkerRunStatus::Completed, "{wt_report:?}");
    assert_eq!(wt_report.executed_node_id, NodeId(b.node.clone()));
    assert!(
        wt_report.changed_files.iter().any(|f| f == "wt_change.txt"),
        "expected wt_change.txt in {:?}",
        wt_report.changed_files
    );
    assert!(
        !wt_report.summary.contains("sk-leak12345678"),
        "secret leaked: {}",
        wt_report.summary
    );
    assert!(wt_report.summary.contains("[REDACTED]"));

    let wt_spawn = spawner.spawns.lock().unwrap().remove(0);
    assert!(
        wt_spawn.is_linked_worktree,
        "expected real linked git worktree, got {:?}",
        wt_spawn.workspace_root
    );
    assert!(!repo_b.join("wt_change.txt").exists());
    assert_eq!(fs::read_to_string(wt_spawn.workspace_root.join("wt_change.txt")).unwrap(),"from-worktree sk-leak12345678\n");

    // === 2. GitWorktree on non-Git directory fails cleanly without spawning ===
    let before_count = spawner.count.load(Ordering::SeqCst);
    let nongit_run = local
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                prompt: "edit worktree".into(),
                target_mount_id: Some(MountId("mnt-b-nongit".into())),
                adapter: Some(AdapterKind::Codex),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let nongit_report = local
        .worker_wait(&scope, &[nongit_run.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("nongit report");
    assert_eq!(
        nongit_report.status,
        WorkerRunStatus::Failed,
        "{nongit_report:?}"
    );
    assert_eq!(spawner.count.load(Ordering::SeqCst), before_count);

    // === 3. InPlaceExclusive: respects MountLease contention (409), edits real repo_b, releases lease ===
    let blocker = call(
        &mut ws_b,
        "mount.lease_acquire",
        json!({
            "mount_id": "mnt-b-git",
            "run_id": "run-blocker",
            "holder_node_id": b.node,
            "ttl_ms": 60_000
        }),
    )
    .await;
    let blocker_epoch = blocker["result"]["lease_epoch"].as_u64().unwrap();

    let blocked_run = orchestrator
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                prompt: "edit in place".into(),
                binding_id: Some(BindingId("bind-git".into())),
                workspace_strategy: Some(WorkspaceStrategyKind::InPlaceExclusive),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let blocked_report = orchestrator
        .worker_wait(&scope, &[blocked_run.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("blocked report");
    assert_eq!(
        blocked_report.status,
        WorkerRunStatus::Failed,
        "{blocked_report:?}"
    );
    assert_eq!(spawner.count.load(Ordering::SeqCst), before_count);

    call(
        &mut ws_b,
        "mount.lease_release",
        json!({
            "mount_id": "mnt-b-git",
            "run_id": "run-blocker",
            "lease_epoch": blocker_epoch
        }),
    )
    .await;

    let inplace_run = orchestrator
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                prompt: "edit in place".into(),
                binding_id: Some(BindingId("bind-git".into())),
                workspace_strategy: Some(WorkspaceStrategyKind::InPlaceExclusive),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let inplace_report = orchestrator
        .worker_wait(&scope, &[inplace_run.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("inplace report");
    assert_eq!(
        inplace_report.status,
        WorkerRunStatus::Completed,
        "{inplace_report:?}"
    );
    assert!(
        inplace_report
            .changed_files
            .iter()
            .any(|f| f == "inplace_change.txt"),
        "{:?}",
        inplace_report.changed_files
    );
    assert_eq!(
        fs::read_to_string(repo_b.join("inplace_change.txt")).unwrap(),
        "from-inplace\n"
    );
    let inplace_spawn = spawner.spawns.lock().unwrap().remove(0);
    assert_eq!(
        inplace_spawn.workspace_root.canonicalize().unwrap(),
        repo_b.canonicalize().unwrap()
    );
    assert!(
        inplace_spawn.lease_held_during_turn,
        "InPlaceExclusive must hold an active MountLease on node B during execution"
    );
    let lease_store = LeaseStore::open(&b_home_dir, &b.hub.storage).unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    assert!(
        lease_store.list_active_leases(now).unwrap().is_empty(),
        "MountLease must be released after worker turn finishes"
    );

    // === 4. ReadOnly: forces PermissionMode::Ask, and read-only mount rejects writable override ===
    let ro_run = orchestrator
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                prompt: "read only audit".into(),
                binding_id: Some(BindingId("bind-git".into())),
                workspace_strategy: Some(WorkspaceStrategyKind::ReadOnly),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let ro_report = orchestrator
        .worker_wait(&scope, &[ro_run.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("readonly report");
    assert_eq!(ro_report.status, WorkerRunStatus::Completed, "{ro_report:?}");
    assert_eq!(ro_report.summary, "audited initial");
    let ro_spawn = spawner.spawns.lock().unwrap().remove(0);
    assert_eq!(ro_spawn.permission_mode, PermissionMode::Ask);

    let count_before_elevate = spawner.count.load(Ordering::SeqCst);
    let elevate_run = orchestrator
        .worker_spawn(
            &scope,
            WorkerSpawnRequest {
                prompt: "edit in place".into(),
                binding_id: Some(BindingId("bind-ro".into())),
                workspace_strategy: Some(WorkspaceStrategyKind::InPlaceExclusive),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let elevate_report = orchestrator
        .worker_wait(&scope, &[elevate_run.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("elevate report");
    assert_eq!(
        elevate_report.status,
        WorkerRunStatus::Failed,
        "{elevate_report:?}"
    );
    assert_eq!(spawner.count.load(Ordering::SeqCst), count_before_elevate);

    for mount in ["mnt-b-nongit", "mnt-b-ro"] {
        let id = MountId(mount.into());
        assert!(a.hub.storage.delete_mount(&id).unwrap());
        assert!(a.hub.storage.get_mount(&id).unwrap().is_none());
        let uncached = orchestrator
            .worker_spawn(
                &scope,
                WorkerSpawnRequest {
                    prompt: "read only audit".into(),
                    adapter: Some(AdapterKind::Codex),
                    node_id: Some(NodeId(b.node.clone())),
                    target_mount_id: Some(id),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let result = orchestrator
            .worker_wait(&scope, &[uncached.run_id], 10_000)
            .await
            .unwrap()
            .remove(0);
        if mount == "mnt-b-nongit" {
            assert_eq!(result.status, WorkerRunStatus::Failed);
            assert!(
                result
                    .error_summary
                    .unwrap()
                    .contains("GitWorktree strategy requires a valid Git repository")
            );
            assert_eq!(spawner.count.load(Ordering::SeqCst), count_before_elevate);
        } else {
            assert_eq!(result.status, WorkerRunStatus::Completed, "{result:?}");
            assert_eq!(result.summary, "audited initial");
            let spawn = spawner.spawns.lock().unwrap().remove(0);
            assert_eq!(spawn.permission_mode, PermissionMode::Ask);
            assert_eq!(
                spawn.workspace_root.canonicalize().unwrap(),
                ro_repo_b.canonicalize().unwrap()
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn security_redline_rejects_unauthorized_or_forged_mount_id_with_403_and_zero_io() {
    let spawner = Arc::new(RecordingSpawner::new(None));
    let a = bot_node().await;
    let b = node_with_spawner(spawner.clone()).await;
    let mut ws_a = a.connect().await;
    let mut ws_b = b.connect().await;
    pair(&mut ws_a, &b).await;

    let repo_allowed = b.dir.path().join("repo_allowed");
    let repo_secret = b.dir.path().join("repo_secret");
    init_git_repo(&repo_allowed);
    init_git_repo(&repo_secret);
    fs::write(repo_secret.join("TOP_SECRET.txt"), "do-not-touch\n").unwrap();

    call(
        &mut ws_a,
        "project.upsert",
        json!({"project_id": "proj-sec", "name": "Security Project"}),
    )
    .await;
    wait_until(|| async {
        b.hub
            .storage
            .get_project(&ProjectId("proj-sec".into()))
            .unwrap()
            .is_some()
    })
    .await;

    for (mount_id, path) in [
        ("mnt-allowed", &repo_allowed),
        ("mnt-secret", &repo_secret),
    ] {
        call(
            &mut ws_b,
            "mount.upsert",
            json!({
                "mount_id": mount_id,
                "project_id": "proj-sec",
                "node_id": b.node,
                "role": "windows-debug",
                "local_path": path.to_str().unwrap(),
                "strategy_kind": "in_place_exclusive"
            }),
        )
        .await;
    }

    call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-scoped",
            "name": "Scoped Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;
    call(
        &mut ws_a,
        "bot.upsert",
        json!({
            "bot_id": "bot-unbound",
            "name": "Unbound Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node, b.node],
            "default_profile": "prof-rust"
        }),
    )
    .await;

    wait_until(|| async {
        a.hub
            .storage
            .get_mount(&MountId("mnt-allowed".into()))
            .unwrap()
            .is_some()
            && a.hub
                .storage
                .get_mount(&MountId("mnt-secret".into()))
                .unwrap()
                .is_some()
    })
    .await;

    // Bind bot-scoped ONLY to mnt-allowed (never mnt-secret).
    call(
        &mut ws_a,
        "bot.binding_upsert",
        json!({
            "binding_id": "bind-allowed",
            "bot_id": "bot-scoped",
            "mount_id": "mnt-allowed",
            "preferred_adapter": {"slot": "codex"},
            "workspace_strategy": "in_place_exclusive"
        }),
    )
    .await;

    let b_node = NodeId(b.node.clone());
    let orchestrator = a.state.orchestrator();

    // Attack 1: Valid signed token for bot-scoped (allowed_mount_ids = ["mnt-allowed"]) targeting mnt-secret -> 403.
    let valid_scoped_token = a
        .state
        .issue_bot_token(&BotId("bot-scoped".into()), None, 60_000)
        .unwrap();
    assert_eq!(
        valid_scoped_token.allowed_mount_ids,
        vec![MountId("mnt-allowed".into())]
    );
    let attack1_scope = CallerScope {
        mind_access_mode: BotMindAccessMode::ReadOnly,
        depth: 0,
        parent_thread_id: None,
        visible_nodes: Some(vec![b_node.clone()]),
        bot_id: Some(BotId("bot-scoped".into())),
        project_id: None,
        bot_capability_token: Some(valid_scoped_token.clone()),
    };
    let run1 = orchestrator
        .worker_spawn(
            &attack1_scope,
            WorkerSpawnRequest {
                prompt: "edit in place".into(),
                adapter: Some(AdapterKind::Codex),
                node_id: Some(b_node.clone()),
                target_mount_id: Some(MountId("mnt-secret".into())),
                workspace_strategy: Some(WorkspaceStrategyKind::InPlaceExclusive),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let rep1 = orchestrator
        .worker_wait(&attack1_scope, &[run1.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("attack1 report");
    assert_eq!(rep1.status, WorkerRunStatus::Failed, "{rep1:?}");
    assert!(
        rep1.error_summary
            .as_deref()
            .unwrap_or("")
            .contains("bot capability token"),
        "{rep1:?}"
    );

    // Attack 2: Forged token tampering allowed_mount_ids to include mnt-secret -> Ed25519 signature rejected (403).
    let mut forged_token = valid_scoped_token;
    forged_token
        .allowed_mount_ids
        .push(MountId("mnt-secret".into()));
    let attack2_scope = CallerScope {
        mind_access_mode: BotMindAccessMode::ReadOnly,
        depth: 0,
        parent_thread_id: None,
        visible_nodes: Some(vec![b_node.clone()]),
        bot_id: Some(BotId("bot-scoped".into())),
        project_id: None,
        bot_capability_token: Some(forged_token),
    };
    let run2 = orchestrator
        .worker_spawn(
            &attack2_scope,
            WorkerSpawnRequest {
                prompt: "edit in place".into(),
                adapter: Some(AdapterKind::Codex),
                node_id: Some(b_node.clone()),
                target_mount_id: Some(MountId("mnt-secret".into())),
                workspace_strategy: Some(WorkspaceStrategyKind::InPlaceExclusive),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let rep2 = orchestrator
        .worker_wait(&attack2_scope, &[run2.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("attack2 report");
    assert_eq!(rep2.status, WorkerRunStatus::Failed, "{rep2:?}");
    assert!(
        rep2.error_summary
            .as_deref()
            .unwrap_or("")
            .contains("bot capability token"),
        "{rep2:?}"
    );

    // Attack 3: Bot with zero bindings (allowed_mount_ids = []) attempting to target mnt-secret -> 403 fail-closed.
    let unbound_bot = a
        .state
        .bots()
        .get_bot(&BotId("bot-unbound".into()))
        .unwrap()
        .unwrap();
    let attack3_scope = build_caller_scope(&unbound_bot, None);
    let run3 = orchestrator
        .worker_spawn(
            &attack3_scope,
            WorkerSpawnRequest {
                prompt: "edit in place".into(),
                adapter: Some(AdapterKind::Codex),
                node_id: Some(b_node.clone()),
                target_mount_id: Some(MountId("mnt-secret".into())),
                workspace_strategy: Some(WorkspaceStrategyKind::InPlaceExclusive),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let rep3 = orchestrator
        .worker_wait(&attack3_scope, &[run3.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("attack3 report");
    assert_eq!(rep3.status, WorkerRunStatus::Failed, "{rep3:?}");

    // Attack 4: Unauthenticated / tokenless worker launch carrying target_mount_id -> 403 fail-closed.
    let tokenless_scope = CallerScope {
        mind_access_mode: BotMindAccessMode::ReadOnly,
        depth: 0,
        parent_thread_id: None,
        visible_nodes: Some(vec![b_node.clone()]),
        bot_id: None,
        project_id: None,
        bot_capability_token: None,
    };
    let run4 = orchestrator
        .worker_spawn(
            &tokenless_scope,
            WorkerSpawnRequest {
                prompt: "edit in place".into(),
                adapter: Some(AdapterKind::Codex),
                node_id: Some(b_node.clone()),
                target_mount_id: Some(MountId("mnt-secret".into())),
                workspace_strategy: Some(WorkspaceStrategyKind::InPlaceExclusive),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let rep4 = orchestrator
        .worker_wait(&tokenless_scope, &[run4.run_id], 10_000)
        .await
        .unwrap()
        .pop()
        .expect("attack4 report");
    assert_eq!(rep4.status, WorkerRunStatus::Failed, "{rep4:?}");

    // Zero spawns happened on node B and repo_secret was never touched!
    assert_eq!(spawner.count.load(Ordering::SeqCst), 0);
    assert_eq!(
        fs::read_to_string(repo_secret.join("TOP_SECRET.txt")).unwrap(),
        "do-not-touch\n"
    );
    assert!(!repo_secret.join("inplace_change.txt").exists());
}
