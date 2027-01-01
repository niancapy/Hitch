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
fn worker_restart_freezes_unverified_dispatch_and_lease() {
    let (tmp, s, o) = fixture();
    s.submit(o.clone(), vec![]).unwrap();
    s.claim_orders(0).unwrap();
    s.admit_order(&o).unwrap();
    s.db(|tx| {
        tx.execute(
            "UPDATE worker_dispatches SET state='running',mount_id='m',lease_epoch=2",
            [],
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
    let transfer = state.hub.storage.transaction(|tx| {
        Ok(tx.execute(
            "UPDATE mount_exclusive_leases SET lease_epoch=3,holder_run_id='other'",
            [],
        )?)
    });
    assert!(transfer.is_err());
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

#[tokio::test]
async fn worker_hold_window_queue_and_utf8_boundaries() {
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
    s.wake_parents(arrived + 4999, 5000).await.unwrap();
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
