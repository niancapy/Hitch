use super::*;
use std::fs;

pub(super) async fn node_with_tui() -> Server {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.agents.codex.tui_command = Some("node".into());
    config.agents.codex.tui_extra_args = vec!["-e".into(), "setInterval(()=>{},1000)".into()];
    config.terminal_and_surface.default_shell_args = vec!["-e".into(),
        r#"console.log('\x1b[32mPREVIEW_ONLY\x1b[0m demo-private-value'); setInterval(()=>{},1000)"#.into()];
    config.save_atomic(&home).unwrap();
    let mut state = GatewayState::open(home).unwrap();
    state.spawner = Arc::new(Mock {
        edit_workspace: true,
        ..Default::default()
    });
    Server::bind(dir, state).await
}

pub(super) async fn mount(node: &Server, id: &str) {
    let root = node.dir.path().join(id);
    m5::init_git_repo(&root);
    register_mount(node, id, &root).await;
}

async fn register_mount(node: &Server, id: &str, root: &std::path::Path) {
    let mut ws = node.connect().await;
    let project = call(
        &mut ws,
        "project.upsert",
        json!({"project_id":"project","name":"App","max_auto_cycles":3,"verify_commands":[]}),
    )
    .await;
    assert_eq!(project["result"]["project_id"], "project", "{project}");
    let mounted = call(&mut ws,"mount.upsert",json!({"mount_id":id,"project_id":"project","node_id":node.node,"role":"primary-dev","local_path":root,"strategy_kind":"git_worktree"})).await;
    assert_eq!(mounted["result"]["mount_id"], id, "{mounted}");
}

async fn terminal(ws: &mut Client, node: &Server) -> Value {
    let root = node.dir.path().join("source");
    fs::write(root.join(".env"), "API_TOKEN=demo-private-value\n").unwrap();
    fs::write(root.join("edit.txt"), "changed").unwrap();
    let spawned = call(
        ws,
        "pty.spawn",
        json!({"target_node_id":node.node,"cwd":root,"mount_id":"source","project_id":"project",
        "session_kind":{"kind":"plain_shell","shell_override":"node"},"create_new_worktree":false,
        "initial_cols":80,"initial_rows":24}),
    )
    .await;
    let id = &spawned["result"]["pty_id"];
    assert!(id.is_string(), "{spawned}");
    timeout(Duration::from_secs(5), async {
        loop {
            let list = call(ws, "pty.list", json!({"target_node_id":node.node})).await;
            if list["result"][0]["current_byte_offset"].as_u64().unwrap() > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let outsider = call(
        &mut node.connect().await,
        "pty.export_excerpt",
        json!({"pty_id":id}),
    )
    .await;
    assert_eq!(outsider["error"]["code"], 403, "{outsider}");
    let preview = call(
        ws,
        "pty.export_excerpt",
        json!({"target_node_id":node.node,"pty_id":id}),
    )
    .await;
    let result = &preview["result"];
    assert_eq!(result["origin_node_id"], node.node, "{preview}");
    assert_eq!(result["excerpt"], "PREVIEW_ONLY [REDACTED]\n", "{preview}");
    assert_eq!(result["touched_files"], json!(["edit.txt"]));
    assert!(
        !result["git_status_summary"]
            .as_str()
            .unwrap()
            .contains(".env")
    );
    let replay = call(
        ws,
        "pty.export_excerpt",
        json!({"target_node_id":node.node,"pty_id":id}),
    )
    .await;
    assert_eq!(replay["error"]["code"], 403, "{replay}");
    assert!(node.hub.storage.list_threads().unwrap().is_empty());
    json!({"kind":"terminal","origin_node_id":node.node,"pty_id":id})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handoff_local_matrix() {
    matrix(false, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handoff_between_two_paired_owners() {
    matrix(true, true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handoff_from_controller_to_peer() {
    matrix(false, true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handoff_from_peer_to_controller() {
    matrix(true, false).await;
}

async fn matrix(remote_source: bool, remote_target: bool) {
    let caller = node_with_tui().await;
    let a;
    let b;
    let source = if remote_source {
        a = node_with_tui().await;
        &a
    } else {
        &caller
    };
    let target = if remote_target {
        b = node_with_tui().await;
        &b
    } else {
        &caller
    };
    mount(source, "source").await;
    mount(target, "target").await;
    let mut ws = caller.connect().await;
    if remote_source {
        mesh::pair(&mut ws, source).await;
    }
    if remote_target {
        mesh::pair(&mut ws, target).await;
    }
    let shell = terminal(&mut ws, source).await;
    let mut create = source.create_params();
    create["mount_id"] = json!("source");
    let thread = call(&mut ws, "thread.create", create).await;
    let thread_id = &thread["result"]["thread_id"];
    assert!(thread_id.is_string(), "{thread}");
    if remote_source {
        let hold=call(&mut ws,"orchestrator.hold_set",json!({"parent_thread_id":thread_id,"hold":true})).await;
        assert_eq!(hold["result"]["hold"],true,"{hold}");
        let list=call(&mut ws,"orchestrator.tasks_list",json!({"parent_thread_id":thread_id})).await;
        assert_eq!(list["result"]["hold"],true,"{list}");
        let clear=call(&mut ws,"orchestrator.hold_set",json!({"parent_thread_id":thread_id,"hold":false})).await;
        assert_eq!(clear["result"]["hold"],false,"{clear}");
    }
    let chat = json!({"kind":"chat","thread_id":thread_id});
    let start = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":thread_id,"text":"prior goal"}),
    )
    .await;
    assert!(start.get("error").is_none(), "{start}");
    let profile=call(&mut ws,"profile.upsert",json!({"profile_id":"move","name":"Move","description":"","primary_adapter":{"slot":"codex"},"default_node_id":target.node,"fallback_chain":[],"updated_at_ms":42})).await;
    assert_eq!(profile["result"]["profile_id"], "move", "{profile}");
    for input in [&chat, &shell] {
        for kind in ["chat", "tui"] {
            let mut request = json!({"source":input,"target_kind":kind,"target_node_id":target.node,"target_mount_id":"target",
                "target_adapter":{"slot":"codex"},"confirmed_brief":format!("edited demo-private-value {}",source.dir.path().join("source").display()),"extra_instruction":"continue"});
            if input == &chat {
                request.as_object_mut().unwrap().remove("target_adapter");
                request.as_object_mut().unwrap().remove("target_node_id");
                request["target_profile_id"] = json!("move");
            }
            let reply = call(&mut ws, "workspace.handoff", request.clone()).await;
            let result = &reply["result"];
            assert_eq!(result["to_node_id"], target.node, "{reply}");
            assert_eq!(result["from_node_id"], source.node);
            assert_eq!(result["source"], *input);
            assert_eq!(result["target_kind"], kind);
            assert_eq!(result["handoff_context"]["next_instruction"], "continue");
            assert!(!result.to_string().contains("demo-private-value"));
            request["handoff_id"] = result["handoff_id"].clone();
            let repeated = call(&mut ws, "workspace.handoff", request).await;
            let key = if kind == "chat" {
                "to_thread_id"
            } else {
                "to_pty_id"
            };
            assert_eq!(repeated["result"][key], result[key], "{repeated}");
            let content = if kind == "chat" {
                assert!(result.get("to_pty_id").is_none());
                let id: ThreadId = serde_json::from_value(result["to_thread_id"].clone()).unwrap();
                let created = target.hub.storage.get_thread(&id).unwrap().unwrap();
                assert_eq!(created.thread_kind, ThreadKind::Direct);
                assert_eq!(created.mount_id, Some(MountId("target".into())));
                assert_eq!(
                    std::path::Path::new(created.workspace_path.as_ref().unwrap()),
                    target.dir.path().join("target").canonicalize().unwrap()
                );
                let events = timeout(Duration::from_secs(5), async {
                    loop {
                        let events = target.hub.storage.query_events_after(&id, 0, None).unwrap();
                        if events
                            .iter()
                            .any(|e| e.event_kind == ThreadEventKind::TurnCompleted)
                        {
                            break events;
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                })
                .await
                .unwrap();
                assert_eq!(
                    events
                        .iter()
                        .filter(|e| e.event_kind == ThreadEventKind::UserMessage)
                        .count(),
                    1
                );
                let history = subscribe(&mut ws, &id, 0).await;
                assert_eq!(history[0].event_kind, ThreadEventKind::UserMessage);
                assert_eq!(history[0].thread_id, id);
                serde_json::to_string(&events).unwrap()
            } else {
                assert!(result.get("to_thread_id").is_none());
                let relative = result["brief_path"].as_str().unwrap();
                assert!(relative.starts_with("handoff-briefs/"));
                if remote_target {
                    assert!(!caller.dir.path().join(relative).exists());
                }
                let brief = fs::read_to_string(target.dir.path().join(relative)).unwrap();
                let id = &result["to_pty_id"];
                let list = call(&mut ws, "pty.list", json!({"target_node_id":target.node})).await;
                let tui = list["result"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|row| row["pty_id"] == *id)
                    .unwrap();
                assert_eq!(tui["session_kind"]["extra_args"], json!([]));
                assert_eq!(tui["mount_id"], "target");
                let stop = call(
                    &mut ws,
                    "pty.kill",
                    json!({"target_node_id":target.node,"pty_id":id}),
                )
                .await;
                assert!(stop.get("error").is_none(), "{stop}");
                brief
            };
            assert!(
                content.contains("edited") && content.contains("continue"),
                "{content}"
            );
            assert!(!content.contains("demo-private-value") && !content.contains("PREVIEW_ONLY"));
            assert!(!content.contains(source.dir.path().join("source").to_str().unwrap()));
            if input == &chat {
                assert!(content.contains("prior goal"));
            }
        }
    }
    let list = call(
        &mut ws,
        "pty.list",
        json!({"target_node_id":source.node,"running_only":true}),
    )
    .await;
    assert_eq!(list["result"][0]["pty_id"], shell["pty_id"]);
    let stopped = call(
        &mut ws,
        "pty.kill",
        json!({"target_node_id":source.node,"pty_id":shell["pty_id"]}),
    )
    .await;
    assert!(stopped.get("error").is_none(), "{stopped}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handoff_remote_retry_authority_and_offline_never_redirect() {
    let local = node_with_tui().await;
    let remote = node_with_tui().await;
    mount(&local, "source").await;
    mount(&remote, "target").await;
    let mut ws = local.connect().await;
    mesh::pair(&mut ws, &remote).await;
    let shell = terminal(&mut ws, &local).await;
    let mut p = json!({"source":shell,"target_kind":"tui","target_node_id":remote.node,"target_adapter":{"slot":"codex"},"target_mount_id":"target","handoff_id":"retry"});
    let missing = call(&mut ws, "workspace.handoff", p.clone()).await;
    assert_eq!(missing["error"]["code"], -32602, "{missing}");
    p["confirmed_brief"] = json!("review work");
    let mut wrong = p.clone();
    wrong["target_mount_id"] = json!("source");
    assert_eq!(
        call(&mut ws, "workspace.handoff", wrong).await["error"]["code"],
        404
    );
    let mut disabled = p.clone();
    disabled["target_adapter"] = json!({"slot":"custom_acp","slot_id":"disabled"});
    assert_eq!(
        call(&mut ws, "workspace.handoff", disabled).await["error"]["code"],
        403
    );
    let first = call(&mut ws, "workspace.handoff", p.clone()).await;
    assert!(first["result"]["to_pty_id"].is_string(), "{first}");
    let replay = call(&mut local.connect().await, "workspace.handoff", p.clone()).await;
    assert_eq!(replay["result"]["to_pty_id"], first["result"]["to_pty_id"]);
    assert_eq!(
        remote
            .hub
            .storage
            .list_pty_sessions(None, true)
            .unwrap()
            .len(),
        1
    );
    for server in [&local, &remote] {
        let link = fs::read_dir(server.dir.path().join("handoff-links"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap();
        let receipt = fs::read_to_string(link.path()).unwrap();
        assert!(receipt.contains(shell["pty_id"].as_str().unwrap()));
        assert!(receipt.contains(first["result"]["to_pty_id"].as_str().unwrap()));
        assert!(!receipt.contains("review work"));
    }
    let mut changed = p.clone();
    changed["confirmed_brief"] = json!("different");
    assert_eq!(
        call(&mut ws, "workspace.handoff", changed).await["error"]["code"],
        409
    );
    let killed = call(
        &mut ws,
        "pty.kill",
        json!({"target_node_id":remote.node,"pty_id":first["result"]["to_pty_id"]}),
    )
    .await;
    assert!(killed.get("error").is_none(), "{killed}");
    let _saved = remote.shutdown().await;
    timeout(Duration::from_secs(5), async {
        while call(&mut ws, "hosts.list", json!({})).await["result"]["servers"][0]["online"]
            != false
        {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    p["handoff_id"] = json!("offline");
    let offline = call(&mut ws, "workspace.handoff", p.clone()).await;
    assert_eq!(offline["error"]["code"], 404, "{offline}");
    let offline = call(
        &mut ws,
        "pty.export_excerpt",
        json!({"target_node_id":p["target_node_id"],"pty_id":shell["pty_id"]}),
    )
    .await;
    assert!(offline.get("error").is_some(), "{offline}");
    assert_eq!(
        local
            .hub
            .storage
            .list_pty_sessions(None, false)
            .unwrap()
            .len(),
        1
    );
    let killed = call(
        &mut ws,
        "pty.kill",
        json!({"target_node_id":local.node,"pty_id":shell["pty_id"]}),
    )
    .await;
    assert!(killed.get("error").is_none(), "{killed}");
}

#[test]
fn handoff_orchestrator_has_no_terminal_dependency() {
    let manifest = include_str!("../../../hitchd-orchestrator/Cargo.toml");
    assert!(!manifest.contains("hitchd-pty"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handoff_refused_target_keeps_active_source_and_workspace_lock() {
    let host = node_with_tui().await;
    mount(&host, "source").await;
    let mut ws = host.connect().await;
    let shell = terminal(&mut ws, &host).await;
    let mut create = host.create_params();
    create["mount_id"] = json!("source");
    let chat = call(&mut ws, "thread.create", create).await;
    let id = &chat["result"]["thread_id"];
    let busy = call(
        &mut ws,
        "thread.prompt",
        json!({"thread_id":id,"text":"stream then cancel"}),
    )
    .await;
    assert!(busy.get("error").is_none(), "{busy}");
    let refused=call(&mut ws,"workspace.handoff",json!({"source":{"kind":"chat","thread_id":id},
        "target_kind":"chat","target_node_id":host.node,"target_adapter":{"slot":"custom_acp","slot_id":"disabled"}})).await;
    assert_eq!(refused["error"]["code"], 403, "{refused}");
    let start = call(
        &mut ws,
        "workspace.handoff",
        json!({"source":shell,"confirmed_brief":"go",
        "target_kind":"chat","target_node_id":host.node,"target_adapter":{"slot":"codex"}}),
    )
    .await;
    assert_eq!(start["error"]["code"], 409, "{start}");
    assert_eq!(host.hub.storage.list_threads().unwrap().len(), 1);
    let moved = call(
        &mut ws,
        "workspace.handoff",
        json!({"source":{"kind":"chat","thread_id":id},
        "target_kind":"chat","target_node_id":host.node,"target_adapter":{"slot":"codex"}}),
    )
    .await;
    assert!(moved["result"]["to_thread_id"].is_string(), "{moved}");
    let events = host
        .hub
        .storage
        .query_events_after(&ThreadId(id.as_str().unwrap().into()), 0, None)
        .unwrap();
    assert!(
        events
            .iter()
            .any(|e| e.event_kind == ThreadEventKind::TurnCancelled)
    );
    let stopped = call(
        &mut ws,
        "pty.kill",
        json!({"target_node_id":host.node,"pty_id":shell["pty_id"]}),
    )
    .await;
    assert!(stopped.get("error").is_none(), "{stopped}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handoff_busy_chat_target_preserves_active_source() {
    let host = node_with_tui().await;
    let mut ws = host.connect().await;
    let mut turns = Vec::new();
    mount(&host, "source").await;
    mount(&host, "target").await;
    let held = host.dir.path().join("target/held");
    let child = held.join("child");
    fs::create_dir_all(&child).unwrap();
    register_mount(&host, "held", &held).await;
    register_mount(&host, "child", &child).await;
    for name in ["source", "held"] {
        let mut create = host.create_params();
        create["mount_id"] = json!(name);
        let chat = call(&mut ws, "thread.create", create).await;
        let id = &chat["result"]["thread_id"];
        let turn = call(
            &mut ws,
            "thread.prompt",
            json!({"thread_id":id,"text":"stream then cancel"}),
        )
        .await;
        assert!(turn["result"].is_string(), "{turn}");
        turns.push(json!({"thread_id":id, "turn_id":turn["result"]}));
    }
    let source = &turns[0]["thread_id"];
    for target in ["held", "target", "child"] {
        let refused = call(
            &mut ws,
            "workspace.handoff",
            json!({"source":{"kind":"chat","thread_id":source},"target_kind":"chat",
                "target_node_id":host.node,"target_adapter":{"slot":"codex"},"target_mount_id":target}),
        )
        .await;
        assert_eq!(refused["error"]["code"], 409, "{refused}");
        assert_eq!(
            refused["error"]["message"],
            format!(
                "Workspace busy by thread {}",
                turns[1]["thread_id"].as_str().unwrap()
            )
        );
    }
    let events = host
        .hub
        .storage
        .query_events_after(&ThreadId(source.as_str().unwrap().into()), 0, None)
        .unwrap();
    assert!(
        !events
            .iter()
            .any(|e| e.event_kind == ThreadEventKind::TurnCancelled)
    );
    for turn in turns {
        let cancel = call(&mut ws, "thread.cancel", turn).await;
        assert_eq!(cancel.get("result"), Some(&Value::Null), "{cancel}");
    }
}

#[tokio::test]
async fn handoff_exited_remote_terminal_allows_one_preview_after_replay() {
    let owner = node_with_tui().await;
    mount(&owner, "source").await;
    let mut local = owner.connect().await;
    let shell = terminal(&mut local, &owner).await;
    let target = json!({"target_node_id":owner.node, "pty_id":shell["pty_id"]});
    let killed = call(&mut local, "pty.kill", target.clone()).await;
    assert_eq!(killed["result"]["pty_id"], shell["pty_id"], "{killed}");

    let controller = node_with_tui().await;
    let mut ws = controller.connect().await;
    mesh::pair(&mut ws, &owner).await;
    let mut attach = target.clone();
    attach["last_byte_offset"] = json!(0);
    let replay = call(&mut local, "pty.attach", attach.clone()).await;
    assert_eq!(replay["result"]["running"], false, "{replay}");
    let expected_snapshot = receive(&mut local).await;
    assert!(expected_snapshot.is_binary());
    let invalid = call(
        &mut local,
        "pty.export_excerpt",
        json!({"target_node_id":"", "pty_id":shell["pty_id"]}),
    )
    .await;
    assert_eq!(invalid["error"]["code"], 404, "{invalid}");
    let expected = call(&mut local, "pty.export_excerpt", target.clone()).await;
    let excerpt = expected["result"]["excerpt"].as_str().unwrap();
    // macOS may echo the EOF sent during PTY teardown.
    assert_eq!(
        excerpt.strip_suffix("\n^D").unwrap_or(excerpt),
        "PREVIEW_ONLY [REDACTED]\n"
    );
    let reply = call(&mut ws, "pty.attach", attach.clone()).await;
    assert_eq!(reply["result"]["running"], false, "{reply}");
    let snapshot = receive(&mut ws).await;
    assert_eq!(snapshot, expected_snapshot);
    let preview = call(&mut ws, "pty.export_excerpt", target.clone()).await;
    assert_eq!(preview["result"], expected["result"], "{preview}");
    let second = call(&mut ws, "pty.export_excerpt", target.clone()).await;
    assert_eq!(second["error"]["code"], 403, "{second}");

    attach["last_byte_offset"] = reply["result"]["current_byte_offset"].clone();
    let renewed = call(&mut ws, "pty.attach", attach.clone()).await;
    assert_eq!(renewed["result"]["running"], false, "{renewed}");
    // Keep the Mesh link alive across the 45-second receive timeout.
    for _ in 0..4 {
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(30)).await;
        tokio::time::resume();
        let list = call(&mut ws, "pty.list", json!({"target_node_id":owner.node})).await;
        assert_eq!(list["result"][0]["pty_id"], shell["pty_id"], "{list}");
    }
    let expired = call(&mut ws, "pty.export_excerpt", target.clone()).await;
    assert_eq!(expired["error"]["code"], 403, "{expired}");
    let renewed = call(&mut ws, "pty.attach", attach).await;
    assert_eq!(renewed["result"]["running"], false, "{renewed}");
    let fresh = call(&mut ws, "pty.export_excerpt", target).await;
    assert_eq!(fresh["result"], expected["result"], "{fresh}");
}
