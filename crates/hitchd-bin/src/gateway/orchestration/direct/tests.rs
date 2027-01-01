use super::*;
use hitchd_acp::config::HitchHomePaths;

fn fixture() -> (tempfile::TempDir, Arc<GatewayState>, Order) {
    let tmp = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(tmp.path());
    let mut config = hitchd_acp::config::NodeLocalConfig::load_or_default(&home).unwrap();
    config.agents.codex.enabled = true;
    config.save_atomic(&home).unwrap();
    let state = Arc::new(GatewayState::open(home).unwrap());
    let node = state.mesh.identity.node_id().clone();
    let parent = ThreadId("parent".into());
    state
        .hub
        .storage
        .create_thread(&ThreadSummary {
            thread_id: parent.clone(),
            origin_node_id: node.clone(),
            trace_id: TraceId("trace".into()),
            thread_kind: ThreadKind::Direct,
            project_id: None,
            mount_id: None,
            issue_id: None,
            bot_id: None,
            adapter: AdapterKind::Codex,
            permission_mode: PermissionMode::Ask,
            workspace_path: Some(tmp.path().display().to_string()),
            last_seq: 0,
            status: ThreadStatus::Idle,
            created_at_ms: 1,
            updated_at_ms: 1,
        })
        .unwrap();
    let spec = Spec {
        parent_host: node.clone(),
        parent,
        project: None,
        task_id: "test".into(),
        node,
        mount: None,
        strategy: None,
        delivery_mode: None,
        profile: None,
        adapter: AdapterKind::Codex,
        model: None,
        effort: None,
        budget: None,
        prompt: "task".into(),
    };
    (tmp, state, Order { spec, attempt: 1 })
}

#[test]
fn worker_queue_replay_payload_and_capacity() {
    let (_tmp, s, mut order) = fixture();
    for i in 0..scheduler::QUEUE_LIMIT {
        order.spec.task_id = i.to_string();
        s.submit(order.clone(), vec![]).unwrap();
        let first = s.admit_order(&order).unwrap();
        let duplicate = s.admit_order(&order).unwrap();
        assert_eq!(first["run_id"], order.run().0);
        assert_eq!(first, duplicate);
    }
    order.spec.prompt = "different".into();
    assert_eq!(s.admit_order(&order).unwrap_err().code, 409);
    order.spec.task_id = "overflow".into();
    s.submit(order.clone(), vec![]).unwrap();
    let full = s.admit_order(&order).unwrap_err();
    assert_eq!(full.code, 429);
    assert_eq!(full.data.unwrap()["accepted"], false);
}

#[test]
fn worker_gap_duplicate_ack_and_concurrent_unlock() {
    let (_tmp, s, order) = fixture();
    let parent = &order.spec.parent;
    s.submit(order.clone(), vec![]).unwrap();
    let mut next = order.clone();
    next.spec.task_id = "next".into();
    s.submit(next, vec![order.spec.task_id.clone()]).unwrap();
    assert_eq!(s.claim_orders(0).unwrap().len(), 1);
    let mut ask = order.report(WorkerRunStatus::WaitingReply);
    ask.pending_question = Some(WorkerQuestion {
        question_id: "q".into(),
        prompt: "why?".into(),
        created_at_ms: 1,
    });
    let done = order.report(WorkerRunStatus::Completed);
    let deliver = |seq, report| {
        s.receive_feedback(&order.spec.node, &order.id(), seq, report, false)
            .unwrap()
    };
    assert_eq!(deliver(2, done.clone()), 0);
    let snapshot = s.orchestration_snapshot(parent, None).unwrap();
    assert_eq!(
        snapshot
            .tasks
            .iter()
            .find(|t| t.task_id == "next")
            .unwrap()
            .status,
        OrchestrationTaskStatus::Blocked
    );
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| assert_eq!(deliver(1, ask.clone()), 2));
        }
    });
    assert_eq!(deliver(2, done), 2);
    let snapshot = s.orchestration_snapshot(parent, None).unwrap();
    let downstream = snapshot.tasks.iter().find(|t| t.task_id == "next").unwrap();
    assert_eq!(downstream.status, OrchestrationTaskStatus::Ready);
    assert_eq!(snapshot.runs.len(), 2);
    assert_eq!(s.claim_orders(10).unwrap().len(), 1);
    assert!(s.claim_orders(10).unwrap().is_empty());
}

#[test]
fn worker_unverified_exit_respects_peer_run_and_receipt_order() {
    let (tmp, s, order) = fixture();
    let peer = &order.spec.node;
    let id = order.id();
    s.submit(order.clone(), vec![]).unwrap();
    s.claim_orders(0).unwrap();
    assert!(
        s.receive_unverified(&NodeId("other".into()), &id, 1, order.run())
            .is_err()
    );
    assert!(
        s.receive_unverified(peer, &id, 1, WorkerRunId("foreign".into()))
            .is_err()
    );
    assert!(
        s.receive_unverified(peer, "foreign", 1, order.run())
            .is_err()
    );
    assert_eq!(s.receive_unverified(peer, &id, 2, order.run()).unwrap(), 0);
    let snapshot = || s.orchestration_snapshot(&order.spec.parent, None).unwrap();
    assert_eq!(
        snapshot().tasks[0].reachability,
        WorkerReachability::Reachable
    );
    assert_eq!(
        s.receive_feedback(peer, &id, 1, order.report(WorkerRunStatus::Running), false)
            .unwrap(),
        2
    );
    assert_eq!(s.receive_unverified(peer, &id, 2, order.run()).unwrap(), 2);
    assert!(
        s.receive_feedback(peer, &id, 3, order.report(WorkerRunStatus::Failed), true)
            .is_err()
    );
    let page = snapshot();
    assert_eq!(page.runs[0].status, WorkerRunStatus::Running);
    assert_eq!(page.tasks[0].reachability, WorkerReachability::Unverifiable);
    assert_eq!(page.tasks[0].status, OrchestrationTaskStatus::Dispatched);
    assert_eq!(page.tasks[0].failure_streak, 0);
    assert_eq!(page.tasks[0].attempt, 1);
    assert!(s.due_parents(now_ms() + 8000, 5000).unwrap().is_empty());
    assert!(s.claim_orders(now_ms()).unwrap().is_empty());
    drop(s);
    let reopened = GatewayState::open(HitchHomePaths::new(tmp.path())).unwrap();
    let task = reopened
        .orchestration_snapshot(&order.spec.parent, None)
        .unwrap()
        .tasks
        .remove(0);
    assert_eq!(task.reachability, WorkerReachability::Unverifiable);
    assert_eq!(reopened.worker_deadline().unwrap(), None);
}

#[tokio::test]
async fn worker_restart_freezes_unverified_dispatch_and_lease() {
    for prior in ["running", "suspending", "stopping"] {
        let (tmp, s, o) = fixture();
        s.submit(o.clone(), vec![]).unwrap();
        s.claim_orders(0).unwrap();
        s.admit_order(&o).unwrap();
        s.db(|tx| {
            tx.execute(
                "UPDATE worker_dispatches SET state=?1,mount_id='m',lease_epoch=2",
                [prior],
            )?;
            tx.execute(
                "INSERT INTO mount_exclusive_leases VALUES('m',?1,'local',2,1)",
                [format!("worker-{}", o.run().0)],
            )?;
            Ok(())
        })
        .unwrap();
        drop(s);
        let state = Arc::new(GatewayState::open(HitchHomePaths::new(tmp.path())).unwrap());
        assert!(state.claim_orders(now_ms()).unwrap().is_empty());
        let again = state.admit_order(&o).unwrap();
        assert_eq!(again["state"], "unverifiable");
        assert_eq!(again["run_id"], o.run().0);
        let batch = state.unsent(now_ms()).unwrap();
        assert_eq!(batch.len(), 1);
        state.push_feedback(batch).await;
        assert!(state.unsent(now_ms() + 6000).unwrap().is_empty());
        assert_eq!(
            state
                .orchestration_snapshot(&o.spec.parent, None)
                .unwrap()
                .tasks[0]
                .reachability,
            WorkerReachability::Unverifiable
        );
        let transfer = state.hub.storage.transaction(|tx| {
            Ok(tx.execute(
                "UPDATE mount_exclusive_leases SET lease_epoch=3,holder_run_id='other'",
                [],
            )?)
        });
        assert!(transfer.is_err());
    }
}

#[test]
fn worker_batch_accepts_only_included_watermarks() {
    let (_tmp, s, o) = fixture();
    let p = &o.spec.parent;
    s.submit(o.clone(), vec![]).unwrap();
    assert_eq!(s.claim_orders(0).unwrap().len(), 1);
    let mut ask = o.report(WorkerRunStatus::WaitingReply);
    ask.pending_question = Some(WorkerQuestion {
        question_id: "q".into(),
        prompt: "which?".into(),
        created_at_ms: 1,
    });
    s.receive_feedback(&o.spec.node, &o.id(), 1, ask, false)
        .unwrap();
    let payload =
        json!({"source":"worker_feedback","watermarks":{(o.id()):1},"batch_id":"batch-1"});
    s.receive_feedback(
        &o.spec.node,
        &o.id(),
        2,
        o.report(WorkerRunStatus::Completed),
        false,
    )
    .unwrap();
    let owed = || {
        s.db(|tx| {
            Ok(
                tx.query_row("SELECT sum(owed) FROM worker_feedback_inbox", [], |r| {
                    r.get::<_, i64>(0)
                })?,
            )
        })
        .unwrap()
    };
    let append = || {
        s.hub.append(
            p,
            &TurnId("turn".into()),
            ThreadEventKind::TurnStarted,
            &payload,
        )
    };
    s.orchestration_snapshot(p, Some(true)).unwrap();
    assert!(append().is_err());
    assert_eq!(owed(), 2);
    s.orchestration_snapshot(p, Some(false)).unwrap();
    append().unwrap();
    assert_eq!(owed(), 1);
    s.hub
        .storage
        .update_thread_status(p, ThreadStatus::Completed, now_ms())
        .unwrap();
    assert!(append().is_err());
    assert_eq!(s.thread(p).unwrap().last_seq, 1);
    assert_eq!(owed(), 1);
}

#[test]
fn worker_hold_window_queue_and_utf8_boundaries() {
    let (_tmp, s, o) = fixture();
    let p = &o.spec.parent;
    s.submit(o.clone(), vec![]).unwrap();
    s.claim_orders(0).unwrap();
    let mut report = o.report(WorkerRunStatus::Completed);
    report.summary = "密".repeat(4096);
    s.receive_feedback(&o.spec.node, &o.id(), 1, report, false)
        .unwrap();
    let arrived = s
        .db(|tx| {
            Ok(
                tx.query_row("SELECT received_at FROM worker_feedback_inbox", [], |r| {
                    r.get::<_, i64>(0)
                })?,
            )
        })
        .unwrap();
    for status in [ThreadStatus::Running, ThreadStatus::AwaitingPermission] {
        s.hub
            .storage
            .update_thread_status(p, status, arrived)
            .unwrap();
        assert!(s.due_parents(arrived + 8000, 5000).unwrap().is_empty());
        assert_eq!(s.worker_deadline().unwrap(), None);
    }
    s.hub
        .storage
        .update_thread_status(p, ThreadStatus::Completed, arrived)
        .unwrap();
    assert_eq!(s.worker_deadline().unwrap(), Some(arrived + 5000));
    assert!(s.due_parents(arrived + 4999, 5000).unwrap().is_empty());
    assert_eq!(
        s.due_parents(arrived + 5000, 5000).unwrap(),
        vec![p.clone()]
    );
    assert_eq!(s.thread(p).unwrap().last_seq, 0);
    s.db(|tx| {
        tx.execute(
            "INSERT INTO thread_message_queue VALUES('human',?1,0,'hello','{}','[]','queued',1,1)",
            [&p.0],
        )?;
        Ok(())
    })
    .unwrap();
    let payload = json!({"source":"worker_feedback","watermarks":{(o.id()):1},"batch_id":"queued"});
    assert!(
        s.hub
            .append(
                p,
                &TurnId("early".into()),
                ThreadEventKind::TurnStarted,
                &payload
            )
            .is_err()
    );
    assert_eq!(s.thread(p).unwrap().last_seq, 0);
    assert_eq!(
        s.hub
            .storage
            .peek_next_queued_message(p)
            .unwrap()
            .unwrap()
            .text,
        "hello"
    );
    let stored = s
        .db(|tx| {
            Ok(tx.query_row(
                "SELECT json_extract(payload,'$.report.summary') FROM worker_feedback_inbox",
                [],
                |r| r.get::<_, String>(0),
            )?)
        })
        .unwrap();
    assert_eq!(stored.len(), 8190);
}

#[test]
fn worker_finished_cannot_be_reopened_by_late_packet() {
    let (_tmp, s, o) = fixture();
    s.submit(o.clone(), vec![]).unwrap();
    s.claim_orders(0).unwrap();
    s.receive_feedback(
        &o.spec.node,
        &o.id(),
        1,
        o.report(WorkerRunStatus::Failed),
        false,
    )
    .unwrap();
    assert!(
        s.receive_feedback(
            &o.spec.node,
            &o.id(),
            2,
            o.report(WorkerRunStatus::Completed),
            false
        )
        .is_err()
    );
    assert_eq!(
        s.orchestration_snapshot(&o.spec.parent, None)
            .unwrap()
            .tasks[0]
            .status,
        OrchestrationTaskStatus::Failed
    );
}

#[tokio::test]
async fn worker_queue_backpressure_preserves_unanswered_question_and_restart_replays() {
    let (tmp, s, o) = fixture();
    s.submit(o.clone(), vec![]).unwrap();
    s.claim_orders(0).unwrap();
    s.admit_order(&o).unwrap();
    let mut ask = o.report(WorkerRunStatus::WaitingReply);
    ask.pending_question = Some(WorkerQuestion {
        question_id: "pending".into(),
        prompt: "keep?".into(),
        created_at_ms: 1,
    });
    let card = o.question_card(ask.pending_question.as_ref().unwrap(), Default::default());
    s.db(|tx| {
        feedback::change(tx, &o, 1, feedback::Change::Gate(card.clone()))?;
        tx.execute("UPDATE worker_dispatches SET state='waiting_reply'", [])?;
        feedback::record(tx, &o, 1, ask, false)
    })
    .unwrap();
    s.orchestration_snapshot(&o.spec.parent, Some(true))
        .unwrap();
    for i in 0..scheduler::QUEUE_LIMIT {
        let mut next = o.clone();
        next.spec.task_id = i.to_string();
        s.submit(next.clone(), vec![]).unwrap();
        s.admit_order(&next).unwrap();
    }
    let err = s.resume_dispatch(&o, 1, &card, "yes").unwrap_err();
    assert_eq!(err.code, 429);
    assert_eq!(err.data.unwrap()["accepted"], false);
    drop(s);
    let s = Arc::new(GatewayState::open(HitchHomePaths::new(tmp.path())).unwrap());
    assert!(s.orchestration_snapshot(&o.spec.parent, None).unwrap().hold);
    assert!(s.db(scheduler::queue_full).unwrap());
    let pending = s.unsent(now_ms()).unwrap();
    assert_eq!(pending.len(), 2);
    s.push_feedback(pending).await;
    assert!(s.unsent(i64::MAX - 5000).unwrap().is_empty());
    assert!(s.due_parents(now_ms() + 5000, 5000).unwrap().is_empty());
    s.orchestration_snapshot(&o.spec.parent, Some(false))
        .unwrap();
    assert_eq!(
        s.due_parents(now_ms() + 5000, 5000).unwrap(),
        vec![o.spec.parent.clone()]
    );
    s.db(|tx| Ok(tx.execute("UPDATE worker_dispatches SET state='cancelled' WHERE rowid=(SELECT min(rowid) FROM worker_dispatches WHERE state='queued')",[])?)).unwrap();
    assert_eq!(
        s.resume_dispatch(&o, 1, &card, "yes").unwrap()["replied"],
        true
    );
    assert!(s.db(scheduler::queue_full).unwrap());
}

#[test]
fn worker_wire_uses_phase_two_method_and_forbids_unknown_controls() {
    use crate::gateway::handoff::{mesh_call, worker_step};
    let commands = [
        mesh_call(RpcCall::OrchestratorTasksList(
            OrchestratorTasksListParams {
                parent_thread_id: ThreadId("p".into()),
                target_node_id: None,
            },
        ))
        .unwrap(),
        mesh_call(RpcCall::OrchestratorHoldSet(OrchestratorHoldSetParams {
            parent_thread_id: ThreadId("p".into()),
            target_node_id: None,
            hold: true,
        }))
        .unwrap(),
        worker_step(json!({"op":"status","dispatch_id":"x"})).unwrap(),
    ];
    for command in commands {
        assert_eq!(json!(command)["method"], "mesh.handoff");
    }
    assert!(
        serde_json::from_value::<scheduler::Command>(
            json!({"op":"status","dispatch_id":"x","bot_id":"forged"})
        )
        .is_err()
    );
}

#[tokio::test]
async fn worker_slow_handshake_does_not_block_other_parent() {
    use hitchd_acp::{AcpError, AcpSessionConfig, endpoint::AcpEndpoint};
    use tokio::sync::mpsc;

    struct Slow(mpsc::UnboundedSender<PathBuf>);
    #[async_trait]
    impl runtime::EndpointSpawner for Slow {
        async fn spawn(
            &self,
            _: &NodeAgentRegistry,
            config: AcpSessionConfig,
            _: Arc<dyn AcpPermissionHandler>,
        ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
            self.0.send(config.workspace_root).unwrap();
            std::future::pending().await
        }
    }

    let (_tmp, mut state, mut order) = fixture();
    let other = tempfile::tempdir().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    Arc::get_mut(&mut state).unwrap().spawner = Arc::new(Slow(tx));
    let mut thread = state.thread(&order.spec.parent).unwrap();
    let runner = state.clone();
    let job = tokio::spawn(async move { runner.schedule_workers().await });
    for idx in 0..2 {
        if idx == 1 {
            thread.thread_id = ThreadId("other".into());
            let root = other.path().join("other");
            std::fs::create_dir(&root).unwrap();
            thread.workspace_path = Some(root.display().to_string());
            state.hub.storage.create_thread(&thread).unwrap();
            order.spec.parent = thread.thread_id.clone();
        }
        state
            .orchestration_snapshot(&thread.thread_id, Some(true))
            .unwrap();
        state.submit(order.clone(), vec![]).unwrap();
        state.db(|tx| Ok(tx.execute("UPDATE orchestration_tasks SET status='dispatched',retry_at=?1 WHERE parent_thread_id=?2",params![i64::MAX,thread.thread_id.0])?)).unwrap();
        state
            .receive_feedback(
                &order.spec.node,
                &order.id(),
                1,
                order.report(WorkerRunStatus::Completed),
                false,
            )
            .unwrap();
        state
            .db(|tx| Ok(tx.execute("UPDATE worker_feedback_inbox SET received_at=0", [])?))
            .unwrap();
        state
            .orchestration_snapshot(&thread.thread_id, Some(false))
            .unwrap();
        let started = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(started, Path::new(thread.workspace_path.as_ref().unwrap()));
    }
    assert!(rx.try_recv().is_err());
    job.abort();
    assert!(job.await.unwrap_err().is_cancelled());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worker_concurrent_replays_cross_the_spawn_boundary_once() {
    use hitchd_acp::{AcpEndpoint, AcpError, AcpSessionConfig};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct SpawnCount(AtomicUsize);
    #[async_trait]
    impl runtime::EndpointSpawner for SpawnCount {
        async fn spawn(
            &self,
            _: &NodeAgentRegistry,
            _: AcpSessionConfig,
            _: Arc<dyn AcpPermissionHandler>,
        ) -> Result<Box<dyn AcpEndpoint>, AcpError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(AcpError::Startup("fixture handshake".into()))
        }
    }

    let (tmp, mut state, order) = fixture();
    let count = Arc::new(SpawnCount::default());
    Arc::get_mut(&mut state).unwrap().spawner = count.clone();
    state.submit(order.clone(), vec![]).unwrap();
    state.claim_orders(0).unwrap();
    let submit = |expires_ms| scheduler::Command::Submit {
        dispatch_id: order.id(),
        order: Box::new(order.clone()),
        expires_ms,
    };
    let peer = &order.spec.node;
    assert_eq!(
        state
            .worker_request(peer, submit(now_ms() - 1))
            .await
            .unwrap_err()
            .code,
        403
    );
    assert_eq!(
        state
            .worker_request(&NodeId("unknown".into()), submit(now_ms() + 10000))
            .await
            .unwrap_err()
            .code,
        403
    );
    assert!(state.unsent(now_ms()).unwrap().is_empty());
    let mut requests = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let state = state.clone();
        let cmd = submit(now_ms() + 10000);
        let peer = peer.clone();
        requests.spawn(async move {
            let response = state.worker_request(&peer, cmd).await.unwrap();
            state.start_queued(now_ms()).await.unwrap();
            response
        });
    }
    while let Some(response) = requests.join_next().await {
        assert_eq!(response.unwrap()["run_id"], order.run().0);
    }
    state
        .orchestrator()
        .wait_for_dispatch_exit(&order.run())
        .await
        .unwrap();
    assert_eq!(count.0.load(Ordering::SeqCst), 1);
    assert_eq!(state.unsent(now_ms()).unwrap().len(), 2);
    drop(state);
    let state = Arc::new(GatewayState::open(HitchHomePaths::new(tmp.path())).unwrap());
    let replay = state
        .worker_request(peer, submit(now_ms() + 10000))
        .await
        .unwrap();
    assert_eq!(replay["state"], "failed");
    assert_eq!(replay["run_id"], order.run().0);
    assert_eq!(replay["run"]["report"]["status"], "failed");
}

#[test]
fn worker_link_change_preserves_confirmed_remote_fence() {
    let (_tmp, s, mut o) = fixture();
    let node = NodeId("remote".into());
    s.hub
        .storage
        .upsert_project(&serde_json::from_value(json!({"project_id":"p","name":"App"})).unwrap())
        .unwrap();
    s.hub.storage.upsert_mount(&serde_json::from_value(json!({"mount_id":"m","project_id":"p","node_id":node,"role":"primary-dev","local_path":"remote","strategy_kind":"read_only"})).unwrap()).unwrap();
    o.spec.node = node.clone();
    o.spec.project = Some(ProjectId("p".into()));
    o.spec.mount = Some(MountId("m".into()));
    o.spec.strategy = Some(WorkspaceStrategyKind::ReadOnly);
    s.submit(o.clone(), vec![]).unwrap();
    s.claim_orders(0).unwrap();
    assert_eq!(s.receive_unverified(&node, &o.id(), 1, o.run()).unwrap(), 1);
    assert!(s.reconcile_orders(now_ms(), true).unwrap().is_empty());
    let task = s
        .orchestration_snapshot(&o.spec.parent, None)
        .unwrap()
        .tasks
        .remove(0);
    assert_eq!(task.reachability, WorkerReachability::Unverifiable);
    assert_eq!(task.status, OrchestrationTaskStatus::Dispatched);
    assert_eq!(s.worker_deadline().unwrap(), None);
}

#[tokio::test]
async fn worker_expired_question_rotates_content_and_cannot_resume_twice() {
    let (_tmp, s, o) = fixture();
    s.submit(o.clone(), vec![]).unwrap();
    s.claim_orders(0).unwrap();
    s.admit_order(&o).unwrap();
    let mut report = o.report(WorkerRunStatus::WaitingReply);
    let q = WorkerQuestion {
        question_id: "question".into(),
        prompt: "which?".into(),
        created_at_ms: 1,
    };
    let mut card = o.question_card(&q, Default::default());
    card.expires_at_ms = 10;
    report.pending_question = Some(q);
    s.db(|tx| {
        tx.execute("UPDATE worker_dispatches SET state='waiting_reply'", [])?;
        feedback::change(tx, &o, 1, feedback::Change::Gate(card.clone()))?;
        feedback::record(tx, &o, 1, report, false)
    })
    .unwrap();
    let mut p = OrchestratorGateResolveParams {
        parent_thread_id: o.spec.parent.clone(),
        target_node_id: None,
        run_id: o.run(),
        dispatch_id: o.id(),
        request_id: card.request_id.clone(),
        content_id: card.content_id.clone(),
        decision: WorkerGateDecision::Reply,
        reply: Some("left".into()),
    };
    assert_eq!(
        s.resolve_worker_gate(p.clone(), true)
            .await
            .unwrap_err()
            .code,
        409
    );
    s.refresh_questions(now_ms()).unwrap();
    let fresh = s
        .orchestration_snapshot(&o.spec.parent, None)
        .unwrap()
        .tasks
        .remove(0)
        .pending_gate
        .unwrap();
    assert_eq!(fresh.request_version, 2);
    assert_ne!(fresh.content_id, card.content_id);
    assert_eq!(
        s.resolve_worker_gate(p.clone(), true)
            .await
            .unwrap_err()
            .code,
        409
    );
    p.content_id = fresh.content_id;
    let (a, b) = tokio::join!(
        s.resolve_worker_gate(p.clone(), true),
        s.resolve_worker_gate(p, true)
    );
    assert_eq!(a.unwrap()["replied"], true);
    assert_eq!(b.unwrap_err().code, 409);
    assert_eq!(
        s.orchestration_snapshot(&o.spec.parent, None)
            .unwrap()
            .tasks[0]
            .last_answer
            .as_deref(),
        Some("left")
    );
}

#[tokio::test]
async fn worker_drop_reopen_and_corrupt_artifact_never_prune() {
    let (tmp, s, mut o) = fixture();
    let source = tmp.path().join("source");
    let repo = git2::Repository::init(&source).unwrap();
    let sig = git2::Signature::now("Fixture", "fixture@hitch.invalid").unwrap();
    let tree = repo
        .find_tree(repo.index().unwrap().write_tree().unwrap())
        .unwrap();
    let baseline = repo
        .commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
        .unwrap();
    let project = ProjectId("p".into());
    let mount = MountId("m".into());
    s.hub
        .storage
        .upsert_project(
            &serde_json::from_value(json!({"project_id":project,"name":"Test"})).unwrap(),
        )
        .unwrap();
    s.hub
        .storage
        .upsert_mount(
            &serde_json::from_value(
                json!({"mount_id":mount,"project_id":project,"node_id":o.spec.node,
        "role":"primary-dev","strategy_kind":"git_worktree","local_path":source}),
            )
            .unwrap(),
        )
        .unwrap();
    s.db(|tx| {
        Ok(tx.execute(
            "UPDATE threads SET project_id=?1 WHERE thread_id=?2",
            params![project.0, o.spec.parent.0],
        )?)
    })
    .unwrap();
    o.spec.project = Some(project);
    o.spec.mount = Some(mount.clone());
    o.spec.strategy = Some(WorkspaceStrategyKind::GitWorktree);
    o.spec.delivery_mode = Some(WorkerDeliveryMode::Patch);
    s.submit(o.clone(), vec![]).unwrap();
    s.claim_orders(0).unwrap();
    s.admit_order(&o).unwrap();
    s.db(|tx| Ok(tx.execute("UPDATE worker_dispatches SET state='running'", [])?))
        .unwrap();
    s.reserve_tree(&o, 1).unwrap();
    let prepared = remote::PreparedMountWorkspace::prepare(
        &s,
        &mount,
        o.spec.strategy,
        &o.run().0,
        &o.spec.node,
    )
    .await
    .unwrap();
    let root = prepared.path().to_owned();
    s.pin_tree(&o, 1).await.unwrap();
    drop(prepared);
    s.finish_tree(&o, 1).await.unwrap();
    let record = s
        .orchestration_snapshot(&o.spec.parent, None)
        .unwrap()
        .tasks
        .remove(0)
        .delivery
        .unwrap();
    let artifact = record.artifact.as_ref().unwrap();
    assert_eq!(artifact.byte_size, 0);
    assert!(root.exists());
    s.db(|tx| Ok(tx.execute("UPDATE worker_dispatches SET state='completed'", [])?))
        .unwrap();
    let busy = s
        .claim_root(&root, ThreadId("another-session".into()))
        .unwrap();
    assert!(s.prune_after_ack(&o.id(), &json!(artifact)).await.is_err());
    drop(busy);
    assert!(s.prune_after_ack(&o.id(), &Value::Null).await.is_err());
    assert!(root.exists());
    for (len, hash) in [(1, artifact.sha256_hex.clone()), (0, "0".repeat(64))] {
        let mut bad = artifact.clone();
        bad.byte_size = len;
        bad.sha256_hex = hash;
        assert!(
            s.artifacts()
                .unwrap()
                .receive_remote_artifact(&bad, b"")
                .is_err()
        );
        s.db(|tx| {
            Ok(tx.execute(
                "UPDATE run_artifacts SET byte_size=?1,sha256_hex=?2",
                params![bad.byte_size, bad.sha256_hex],
            )?)
        })
        .unwrap();
        assert!(s.prune_after_ack(&o.id(), &json!(artifact)).await.is_err());
        assert!(root.exists());
    }
    s.db(|tx| Ok(tx.execute("UPDATE worker_dispatches SET state='running'", [])?))
        .unwrap();
    std::fs::write(root.join("note"), "recovery").unwrap();
    drop(s);
    let reopened = GatewayState::open(HitchHomePaths::new(tmp.path())).unwrap();
    let retained = reopened
        .orchestration_snapshot(&o.spec.parent, None)
        .unwrap()
        .tasks
        .remove(0)
        .delivery
        .unwrap();
    assert_eq!(retained, record);
    assert_eq!(
        repo.find_branch(&retained.branch, git2::BranchType::Local)
            .unwrap()
            .get()
            .target(),
        Some(baseline)
    );
    assert_eq!(
        std::fs::read_to_string(root.join("note")).unwrap(),
        "recovery"
    );
}

#[test]
fn worker_missing_push_cannot_block_terminal_receipt_or_unlock_dependents() {
    check_patch_failure(false, true);
}

#[test]
fn worker_corruption_after_tree_before_terminal_fails_local_and_remote() {
    check_patch_failure(true, false);
    check_patch_failure(false, false);
}

fn check_patch_failure(local: bool, late_tree: bool) {
    let (tmp, s, mut o) = fixture();
    let peer = if local {
        o.spec.node.clone()
    } else {
        NodeId("remote".into())
    };
    let mount = MountId("remote-tree".into());
    s.hub
        .storage
        .upsert_project(&serde_json::from_value(json!({"project_id":"p","name":"Test"})).unwrap())
        .unwrap();
    s.hub.storage.upsert_mount(&serde_json::from_value(json!({"mount_id":mount,"project_id":"p","node_id":peer,"role":"primary-dev","local_path":tmp.path(),"strategy_kind":"git_worktree"})).unwrap()).unwrap();
    o.spec.node = peer.clone();
    o.spec.mount = Some(mount.clone());
    o.spec.project = Some(ProjectId("p".into()));
    o.spec.strategy = Some(WorkspaceStrategyKind::GitWorktree);
    o.spec.delivery_mode = Some(WorkerDeliveryMode::Patch);
    s.submit(o.clone(), vec![]).unwrap();
    let mut dep = o.clone();
    dep.spec.task_id = "dep".into();
    s.submit(dep, vec![o.spec.task_id.clone()]).unwrap();
    s.claim_orders(0).unwrap();
    let mut meta = s
        .artifacts()
        .unwrap()
        .store_artifact(
            peer.clone(),
            None,
            Some(o.spec.parent.clone()),
            &format!("{}.patch", o.run().0),
            "text/x-diff",
            b"hello",
            now_ms(),
        )
        .unwrap();
    if late_tree {
        meta.sha256_hex = "0".repeat(64);
    }
    let tree = WorkerDelivery {
        run_id: o.run(),
        exec_node_id: peer.clone(),
        mount_id: mount,
        branch: format!("hitch-worker-{}", o.run().0),
        worktree_path_ref: format!("worker-{}", o.run().0),
        retained: true,
        baseline_sha: Some("a".repeat(40)),
        commit_sha: None,
        artifact: Some(meta),
        verified: true,
        omitted: vec![],
    };
    let done = || {
        s.receive_feedback(
            &peer,
            &o.id(),
            2,
            o.report(WorkerRunStatus::Completed),
            false,
        )
        .unwrap()
    };
    if late_tree {
        assert_eq!(done(), 0);
    }
    if local {
        s.admit_order(&o).unwrap();
        s.db(|tx| {
            tx.execute(
                "UPDATE worker_dispatches SET state='completed' WHERE dispatch_id=?1",
                [o.id()],
            )?;
            feedback::change(tx, &o, 1, feedback::Change::Tree(tree.clone()))?;
            feedback::record(tx, &o, 1, o.report(WorkerRunStatus::Completed), false)
        })
        .unwrap();
    }
    let high = s
        .receive_change(
            &peer,
            &o.id(),
            1,
            o.run(),
            Box::new(feedback::Change::Tree(tree)),
        )
        .unwrap();
    if late_tree {
        assert_eq!(high, 2);
    } else {
        assert_eq!(high, 1);
        let cache = s
            .db(|tx| {
                Ok(
                    tx.query_row("SELECT local_cache_path FROM run_artifacts", [], |r| {
                        r.get::<_, String>(0)
                    })?,
                )
            })
            .unwrap();
        std::fs::write(cache, "other").unwrap();
        assert_eq!(done(), 2);
    }
    assert!(s.delivery_ack(&peer, &o.id(), 2).unwrap()["verified_artifact"].is_null());
    let snap = s.orchestration_snapshot(&o.spec.parent, None).unwrap();
    let task = snap.tasks.iter().find(|t| t.run_id == o.run()).unwrap();
    assert_eq!(task.status, OrchestrationTaskStatus::Failed);
    assert_eq!(
        s.hub
            .storage
            .get_worker_run(&o.run())
            .unwrap()
            .unwrap()
            .status,
        WorkerRunStatus::Failed
    );
    if local {
        assert_eq!(s.bound_dispatch(&peer, &o.id()).unwrap().2, "failed");
    }
    assert!(!task.delivery.as_ref().unwrap().verified);
    assert!(task.delivery.as_ref().unwrap().retained);
    assert!(s.claim_orders(0).unwrap().is_empty());
}

#[test]
fn worker_dispatch_and_verification_reject_legacy_gate_protocol() {
    let (_tmp, _s, o) = fixture();
    for command in [
        scheduler::Command::Submit {
            dispatch_id: o.id(),
            order: Box::new(o.clone()),
            expires_ms: now_ms() + 1000,
        },
        scheduler::Command::Verify {
            dispatch_id: o.id(),
            payload_digest: digest(&o),
            delivery: false,
        },
    ] {
        let mut wire = json!(command);
        let legacy = wire["op"]
            .as_str()
            .unwrap()
            .strip_suffix("_v2")
            .unwrap()
            .to_owned();
        wire["op"] = json!(legacy);
        assert!(serde_json::from_value::<scheduler::Command>(wire).is_err());
    }
}

#[tokio::test]
async fn worker_mesh_panel_recovers_permission_on_reconnect_and_frame_lag() {
    use crate::gateway::GatewayServer;
    use futures::{SinkExt, StreamExt};
    use hitchd_acp::endpoint::AcpPermissionOption;
    use hitchd_mesh::{
        access_link::create_access_link,
        transport::{MeshFrame, StreamDir},
    };
    use tokio::time::timeout;
    use tokio_tungstenite::{connect_async, tungstenite::Message};

    let (home, host, mut order) = fixture();
    let (exec_home, executor, _) = fixture();
    let c = tempfile::tempdir().unwrap();
    let server = GatewayServer::bind(
        "127.0.0.1:0".parse().unwrap(),
        GatewayState::open(HitchHomePaths::new(c.path())).unwrap(),
    )
    .await
    .unwrap();
    let controller = server.state();
    let addr = server.local_addr().unwrap();
    let serving = tokio::spawn(server.serve());
    // Keep the host's scheduler stopped so a status probe cannot supply the missing hint.
    host.mesh.bind(&host).unwrap();
    executor.mesh.bind(&executor).unwrap();
    let (link, _) = create_access_link(
        &controller.mesh.identity,
        "controller",
        &addr.to_string(),
        &[],
    )
    .unwrap();
    let cid = host.mesh.router.pair(&link).await.unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (link, _) = create_access_link(
        &executor.mesh.identity,
        "exec",
        &listener.local_addr().unwrap().to_string(),
        &[],
    )
    .unwrap();
    let (exec, accepted) = tokio::join!(host.mesh.router.pair(&link), async {
        executor
            .mesh
            .router
            .accept_ws(listener.accept().await.unwrap().0)
            .await
    });
    let hid = accepted.unwrap();
    let eid = exec.unwrap();
    let mut parent = host.thread(&order.spec.parent).unwrap();
    parent.thread_id = ThreadId(format!("{}panel", chat::prefix(&cid, &hid)));
    parent.mount_id = Some(MountId("parent".into()));
    parent.project_id = Some(ProjectId("p".into()));
    parent.workspace_path = Some(home.path().canonicalize().unwrap().display().to_string());
    for state in [&host, &executor] {
        let db = &state.hub.storage;
        db.upsert_project(
            &serde_json::from_value(json!({"project_id":"p","name":"Test"})).unwrap(),
        )
        .unwrap();
        for (id, node, path) in [
            ("parent", &hid, home.path()),
            ("exec", &eid, exec_home.path()),
        ] {
            db.upsert_mount(&serde_json::from_value(json!({"mount_id":id,"project_id":"p","node_id":node,"role":"primary-dev","local_path":path,"strategy_kind":"git_worktree"})).unwrap()).unwrap();
        }
    }
    host.hub.storage.create_thread(&parent).unwrap();
    order.spec.parent = parent.thread_id.clone();
    order.spec.project = parent.project_id;
    order.spec.node = eid;
    order.spec.mount = Some(MountId("exec".into()));
    order.spec.strategy = Some(WorkspaceStrategyKind::GitWorktree);
    host.submit(order.clone(), vec![]).unwrap();
    host.claim_orders(0).unwrap();
    executor.admit_order(&order).unwrap();
    executor
        .db(|tx| Ok(tx.execute("UPDATE worker_dispatches SET state='running'", [])?))
        .unwrap();
    let (ws, _) = connect_async({
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut request = format!("ws://{addr}/ws").into_client_request().unwrap();
        request.headers_mut().insert("Origin",format!("http://{addr}").parse().unwrap());
        request
    }).await.unwrap();
    let (mut send, mut ws) = ws.split();
    let list=Message::text(json!({"jsonrpc":"2.0","id":"list","method":"orchestrator.tasks_list","params":{"parent_thread_id":parent.thread_id}}).to_string());
    let mut read = async |key: &str, expected: &str| {
        timeout(Duration::from_secs(3), async {
            loop {
                let frame = ws.next().await.unwrap().unwrap();
                if !frame.is_text() {
                    continue;
                }
                let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if value[key] == expected {
                    break value;
                }
            }
        })
        .await
        .expect("missing panel update on original controller socket")
    };
    send.send(list.clone()).await.unwrap();
    let before = read("id", "list").await;
    assert_eq!(before["result"]["tasks"][0]["run_id"], order.run().0);
    assert!(before["result"]["tasks"][0]["pending_gate"].is_null());
    host.mesh.router.disconnect(&cid).await;
    assert!(host.mesh.router.link_epoch(&cid).is_err());
    let handler = gates::Permission {
        state: Arc::downgrade(&executor),
        order: order.clone(),
        turn: 1,
        root: exec_home.path().into(),
    };
    let pending = tokio::spawn(async move {
        handler
            .resolve(AcpPermissionRequest {
                request_id: "action".into(),
                tool_name: "edit".into(),
                input: json!({"path":"file"}),
                options: ["allow_once", "reject_once"]
                    .into_iter()
                    .map(|k| AcpPermissionOption {
                        kind: k.into(),
                        name: k.into(),
                        option_id: k.into(),
                    })
                    .collect(),
            })
            .await
    });
    let batch = timeout(Duration::from_secs(2), async {
        loop {
            let batch = executor.unsent(now_ms()).unwrap();
            if !batch.is_empty() {
                break batch;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    executor.push_feedback(batch).await;
    let card = host
        .orchestration_snapshot(&parent.thread_id, None)
        .unwrap()
        .tasks
        .remove(0)
        .pending_gate
        .unwrap();
    assert_eq!(card.kind, WorkerGateKind::Permission);
    assert!(!pending.is_finished());
    host.mesh
        .router
        .connect_ws(&format!("ws://{addr}/mesh"), &cid)
        .await
        .unwrap();
    let event = read("method", "event.orchestrator_updated").await;
    assert_eq!(
        event["params"],
        json!({"parent_thread_id":parent.thread_id,"origin_node_id":hid})
    );
    send.send(list).await.unwrap();
    let snapshot = read("id", "list").await;
    assert_eq!(snapshot["result"]["tasks"][0]["pending_gate"], json!(card));
    for _ in 0..65 {
        controller
            .mesh
            .router
            .route_binary_stream(
                &cid,
                MeshFrame::PtyBinary {
                    pty_id: PtySessionId("busy".into()),
                    stream_dir: StreamDir::Output,
                    payload: vec![0; 16],
                },
            )
            .unwrap();
    }
    assert_eq!(
        read("method", "event.orchestrator_updated").await["params"],
        event["params"]
    );
    controller
        .mesh
        .router
        .route_binary_stream(&hid, MeshFrame::Event(json!({"chat_resync":true})))
        .unwrap();
    assert_eq!(
        read("method", "event.orchestrator_updated").await["params"],
        event["params"]
    );
    // Replaying many parents can also overflow the gateway's local update queue.
    for i in 0..257 {
        controller
            .dispatch
            .updates
            .send(PanelChange::Updated(OrchestratorUpdatedNotification {
                parent_thread_id: ThreadId(format!("{}other-{i}", chat::prefix(&cid, &hid))),
                origin_node_id: hid.clone(),
            }))
            .unwrap();
    }
    assert_eq!(
        read("method", "event.orchestrator_updated").await["params"],
        event["params"]
    );
    let mut held = host.thread(&parent.thread_id).unwrap();
    held.thread_id = ThreadId(format!("{}held", chat::prefix(&cid, &hid)));
    host.hub.storage.create_thread(&held).unwrap();
    let empty = host
        .orchestration_snapshot(&held.thread_id, Some(true))
        .unwrap();
    assert!(empty.hold && empty.tasks.is_empty());
    assert_eq!(
        read("method", "event.orchestrator_updated").await["params"]["parent_thread_id"],
        held.thread_id.0
    );
    controller
        .mesh
        .router
        .route_binary_stream(&hid, MeshFrame::Event(json!({"chat_resync":true})))
        .unwrap();
    let mut parents = Vec::new();
    for _ in 0..2 {
        let notification = read("method", "event.orchestrator_updated").await;
        parents.push(notification["params"]["parent_thread_id"].clone());
    }
    assert!(parents.contains(&json!(held.thread_id)));
    assert!(parents.contains(&json!(parent.thread_id)));
    assert!(!pending.is_finished());
    pending.abort();
    serving.abort();
}
