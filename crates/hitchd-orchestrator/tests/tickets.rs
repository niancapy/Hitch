use hitchd_orchestrator::tickets::{TicketActor, TicketSeat, execute};
use hitchd_protocol::*;
use hitchd_storage::{Result, SecretRedactor, Storage, StorageError};
use serde_json::{Value, json};
use uuid::Uuid;

fn actor(id: &str) -> TicketActor {
    TicketActor {
        host_node_id: NodeId("host".into()),
        origin_node_id: NodeId("host".into()),
        kind: TicketActorKind::Human,
        id: id.into(),
        bots_enabled: true,
    }
}
fn store() -> (tempfile::TempDir, Storage) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    (dir, storage)
}
fn call(db: &Storage, a: &TicketActor, method: &str, mut params: Value) -> Result<TicketRecord> {
    if params.get("request_id").is_none() {
        params["request_id"] = json!(Uuid::new_v4().to_string());
    }
    let rpc = serde_json::from_value(json!({"method":format!("ticket.{method}"),"params":params}))
        .unwrap();
    execute(db, a, &rpc)
}
fn create(db: &Storage, mut params: Value) -> Result<TicketRecord> {
    params["title"] = json!("Build");
    call(db, &actor("owner"), "create", params)
}
fn edit(
    db: &Storage,
    a: &TicketActor,
    t: &TicketRecord,
    method: &str,
    mut p: Value,
) -> Result<TicketRecord> {
    p["ticket_id"] = json!(t.ticket_id);
    p["expected_revision"] = json!(t.revision);
    call(db, a, method, p)
}
fn conflict(r: Result<TicketRecord>) {
    assert!(matches!(r, Err(StorageError::Conflict)), "{r:?}");
}
fn change(db: &Storage, t: &TicketRecord, method: &str, p: Value) -> Result<TicketRecord> {
    edit(db, &actor("owner"), t, method, p)
}

#[test]
fn nesting_and_shared_subticket_budget() {
    let (_dir, db) = store();
    let root = create(&db, json!({})).unwrap();
    assert_eq!(
        Uuid::parse_str(&root.ticket_id.0)
            .unwrap()
            .get_version_num(),
        7
    );
    let child = |t: &TicketRecord| create(&db, json!({"parent_ticket_id":t.ticket_id}));
    let first = child(&root).unwrap();
    let last = child(&first).unwrap();
    assert_eq!(
        (last.ticket_depth, &last.root_ticket_id),
        (2, &root.ticket_id)
    );
    conflict(child(&last));
    for _ in 0..10 {
        child(&root).unwrap();
    }
    conflict(child(&first));
    assert!(change(&db, &root, "update", json!({"max_total_subtickets":65})).is_err());
    change(&db, &root, "update", json!({"max_total_subtickets":64})).unwrap();
    child(&first).unwrap();
}

#[test]
fn dependencies_cycle_fanout_and_manual_block() {
    let (_dir, db) = store();
    let a = create(&db, json!({})).unwrap();
    let b = create(&db, json!({"deps":[a.ticket_id]})).unwrap();
    let c = create(&db, json!({"deps":[b.ticket_id]})).unwrap();
    assert!(matches!(
        change(&db, &a, "update", json!({"deps":[c.ticket_id]})),
        Err(StorageError::InvalidPlan)
    ));
    let d = create(&db, json!({"deps":[a.ticket_id,b.ticket_id]})).unwrap();
    let e = create(&db, json!({"deps":[a.ticket_id]})).unwrap();
    let f = create(&db, json!({"deps":[a.ticket_id]})).unwrap();
    change(&db, &f, "block", json!({"reason":"manual"})).unwrap();
    change(&db, &a, "close", json!({})).unwrap();
    let read = |t: &TicketRecord| db.ticket(&t.ticket_id).unwrap().ticket;
    let b = read(&b);
    assert_eq!(b.status, TicketStatus::Open);
    assert_eq!(read(&e).status, TicketStatus::Open);
    assert_ne!(b.host_seq, read(&e).host_seq);
    assert_eq!(read(&d).block_kind, Some(TicketBlockKind::Deps));
    assert_eq!(read(&f).block_kind, Some(TicketBlockKind::Manual));
    change(&db, &b, "close", json!({})).unwrap();
    assert_eq!(read(&c).status, TicketStatus::Open);
    assert_eq!(read(&d).status, TicketStatus::Open);
}

#[test]
fn reopen_cannot_reset_hops_or_escape_hold() {
    let (_dir, db) = store();
    let mut root = create(&db, json!({})).unwrap();
    let child = create(&db, json!({"parent_ticket_id":root.ticket_id})).unwrap();
    root = change(&db, &root, "hold_set", json!({"paused":true})).unwrap();
    conflict(change(&db, &child, "claim", json!({})));
    conflict(create(&db, json!({"parent_ticket_id":child.ticket_id})));
    change(&db, &child, "cancel", json!({})).unwrap();
    root = change(&db, &root, "hold_set", json!({"paused":false})).unwrap();
    for _ in 0..24 {
        root = change(&db, &root, "close", json!({})).unwrap();
        root = change(&db, &root, "reopen", json!({})).unwrap();
    }
    let done = change(&db, &root, "close", json!({})).unwrap();
    conflict(change(&db, &done, "reopen", json!({})));
    assert_eq!(db.ticket(&root.ticket_id).unwrap().budget.hops_used, 24);
}

#[test]
fn two_claimers_one_revision_and_exact_replay() {
    let (_dir, db) = store();
    let request = Uuid::new_v4().to_string();
    let first = create(&db, json!({"request_id":request})).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let replies = std::thread::scope(|scope| {
        ["one", "two"]
            .map(|id| {
                scope.spawn(|| {
                    let a = actor(id);
                    barrier.wait();
                    edit(&db, &a, &first, "claim", json!({}))
                })
            })
            .map(|h| h.join().unwrap())
    });
    assert_eq!(replies.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        replies
            .iter()
            .filter(|r| matches!(r, Err(StorageError::Conflict)))
            .count(),
        1
    );
    assert_eq!(create(&db, json!({"request_id":request})).unwrap(), first);
    conflict(create(
        &db,
        json!({"request_id":request,"description_md":"different"}),
    ));
    let ticket = db.ticket(&first.ticket_id).unwrap().ticket;
    assert_eq!(ticket.revision, 2);
    assert_eq!(ticket.status, TicketStatus::Claimed);
    assert_eq!(ticket.host_seq, 2);
}

#[test]
fn no_self_review_and_third_rejection_stops_work() {
    let (_dir, db) = store();
    let mut t = create(&db, json!({})).unwrap();
    assert!(t.require_heterogeneous_review);
    conflict(change(&db, &t, "start", json!({})));
    t = change(&db, &t, "claim", json!({})).unwrap();
    t = change(&db, &t, "start", json!({})).unwrap();
    let submit = |t: &TicketRecord, id: &str| {
        change(
            &db,
            t,
            "submit_review",
            json!({"reviewer_id":id,"reviewer_kind":"human","reviewer_node_id":"host"}),
        )
    };
    conflict(submit(&t, "owner"));
    for round in 1..=3 {
        t = submit(&t, "reviewer").unwrap();
        conflict(change(&db, &t, "review", json!({"verdict":"approved"})));
        t = edit(
            &db,
            &actor("reviewer"),
            &t,
            "review",
            json!({"verdict":"rejected","findings_md":"fix"}),
        )
        .unwrap();
        assert_eq!(t.rework_count, round);
        if round < 3 {
            assert_eq!(t.status, TicketStatus::Rework);
        }
    }
    assert_eq!(
        (t.status, t.block_kind),
        (
            TicketStatus::Blocked,
            Some(TicketBlockKind::ReworkExhausted)
        )
    );
    conflict(change(&db, &t, "start", json!({})));
    conflict(change(&db, &t, "claim", json!({})));
    let detail = db.ticket(&t.ticket_id).unwrap();
    assert_eq!(detail.reviews.len(), 3);
    assert_eq!(detail.budget.hops_used, 3);
}

fn bots(db: &Storage) {
    db.transaction(|tx| {
        tx.execute_batch("INSERT INTO bots(bot_id,name,host_node_id,visible_nodes,default_profile,last_hlc_key,default_adapter,default_model)
          VALUES ('a','A','host','[]','p','h','codex','m1'),('b','B','host','[]','p','h','codex','m1'),
                 ('c','C','host','[]','p','h','claude','m2')")?;
        Ok(())
    }).unwrap();
}
fn bot(id: &str) -> TicketActor {
    TicketActor {
        kind: TicketActorKind::Bot,
        ..actor(id)
    }
}
fn assign(id: &str) -> Value {
    json!({"assignee_kind":"bot","assignee_id":id,"assignee_node_id":"host"})
}

#[test]
fn bot_chain_and_heterogeneous_review_use_host_identity() {
    let (_dir, db) = store();
    bots(&db);
    let root = create(&db, json!({"kind":"bug"})).unwrap();
    let a = change(&db, &root, "assign", assign("a")).unwrap();
    let b = change(&db, &a, "transfer", assign("b")).unwrap();
    conflict(change(&db, &b, "transfer", assign("a")));
    let child = create(&db, json!({"parent_ticket_id":b.ticket_id})).unwrap();
    conflict(change(&db, &child, "assign", assign("a")));
    let claim = edit(&db, &bot("b"), &b, "claim", json!({})).unwrap();
    let start = edit(&db, &bot("b"), &claim, "start", json!({})).unwrap();
    assert_eq!(
        TicketSeat::for_executor(&start),
        Some(TicketSeat {
            ticket_id: root.ticket_id.clone(),
            bot_id: BotId("b".into())
        })
    );
    let submit = |id: &str| {
        edit(
            &db,
            &bot("b"),
            &start,
            "submit_review",
            json!({"reviewer_kind":"bot","reviewer_id":id,"reviewer_node_id":"host"}),
        )
    };
    conflict(submit("a"));
    let review = submit("c").unwrap();
    let done = edit(
        &db,
        &bot("c"),
        &review,
        "review",
        json!({"verdict":"approved"}),
    )
    .unwrap();
    assert_eq!(done.status, TicketStatus::Done);
    assert_eq!(db.ticket(&root.ticket_id).unwrap().budget.hops_used, 2);
}

#[test]
fn bots_disabled_keeps_direct_and_redacts_storage_and_replay() {
    let (_dir, db) = store();
    bots(&db);
    let a = TicketActor {
        bots_enabled: false,
        kind: TicketActorKind::Direct,
        ..actor("thread")
    };
    let request = Uuid::new_v4().to_string();
    let p = json!({"request_id":request,"title":"sk-example12345678","kind":"research"});
    let t = call(&db, &a, "create", p.clone()).unwrap();
    assert_eq!(t.title, "[REDACTED]");
    assert!(!t.require_heterogeneous_review);
    assert_eq!(t, call(&db, &a, "create", p).unwrap());
    conflict(edit(&db, &a, &t, "assign", assign("a")));
    let changed = edit(
        &db,
        &a,
        &t,
        "comment",
        json!({"body_md":"Bearer example12345678"}),
    )
    .unwrap();
    assert_eq!(changed.revision, 2);
    db.transaction(|tx| {
        for sql in [
            "SELECT receipt_json FROM ticket_requests",
            "SELECT payload_json FROM ticket_events",
            "SELECT title FROM tickets",
        ] {
            assert!(
                !tx.prepare(sql)?
                    .query_map([], |r| r.get::<_, String>(0))?
                    .any(|s| s.unwrap().contains("example12345678"))
            );
        }
        Ok(())
    })
    .unwrap();
}

#[test]
fn reopened_review_uses_a_new_round_and_owner_can_waive_heterogeneity() {
    let (_dir, db) = store();
    bots(&db);
    let mut t = create(&db, json!({})).unwrap();
    conflict(edit(
        &db,
        &bot("a"),
        &t,
        "update",
        json!({"require_heterogeneous_review":false}),
    ));
    t = change(
        &db,
        &t,
        "update",
        json!({"require_heterogeneous_review":false}),
    )
    .unwrap();
    t = change(&db, &t, "assign", assign("a")).unwrap();
    for round in 1..=2 {
        if round > 1 {
            t = change(&db, &t, "reopen", json!({})).unwrap();
        }
        t = edit(&db, &bot("a"), &t, "claim", json!({})).unwrap();
        t = edit(&db, &bot("a"), &t, "start", json!({})).unwrap();
        t = edit(
            &db,
            &bot("a"),
            &t,
            "submit_review",
            json!({"reviewer_kind":"bot","reviewer_id":"b","reviewer_node_id":"host"}),
        )
        .unwrap();
        t = edit(&db, &bot("b"), &t, "review", json!({"verdict":"approved"})).unwrap();
        assert_eq!(
            db.ticket(&t.ticket_id)
                .unwrap()
                .reviews
                .last()
                .unwrap()
                .round,
            round
        );
    }
}

#[test]
fn room_stop_freezes_children_until_cancel_and_cross_host_edges_fail() {
    let (_dir, db) = store();
    db.transaction(|tx| {
        tx.execute_batch(
            "INSERT INTO bot_groups(group_id,name,created_at_ms) VALUES('g','Room',1);
        INSERT INTO mesh_oplog VALUES('op',1,1,'host','bot_group','g','upsert','{}',1)",
        )?;
        Ok(())
    })
    .unwrap();
    let root = create(&db, json!({"group_id":"g"})).unwrap();
    let child = create(&db, json!({"parent_ticket_id":root.ticket_id})).unwrap();
    let remote = TicketActor {
        host_node_id: NodeId("peer".into()),
        ..actor("owner")
    };
    assert!(matches!(
        call(
            &db,
            &remote,
            "create",
            json!({"title":"Remote","deps":[root.ticket_id]})
        ),
        Err(StorageError::InvalidPlan)
    ));
    conflict(edit(&db, &remote, &root, "claim", json!({})));
    db.transaction(|tx| {
        tx.execute_batch("UPDATE bot_groups SET paused=1,hold_id='stopped'")?;
        Ok(())
    })
    .unwrap();
    conflict(change(&db, &child, "claim", json!({})));
    db.transaction(|tx| {
        tx.execute_batch("UPDATE bot_groups SET paused=0")?;
        Ok(())
    })
    .unwrap();
    conflict(change(&db, &child, "claim", json!({})));
    let stopped = change(&db, &child, "cancel", json!({})).unwrap();
    assert_eq!(stopped.status, TicketStatus::Cancelled);
}

#[test]
fn direct_link_mirrors_the_issue_after_delivery_ack_and_never_cancels_a_live_run() {
    let (_dir, db) = store();
    db.transaction(|tx|{
        tx.execute_batch("INSERT INTO threads(thread_id,origin_node_id,trace_id,thread_kind,adapter_slot,last_seq,status,created_at_ms,updated_at_ms)
          VALUES ('p','host','trace','direct','codex',0,'idle',1,1),('w','host','trace','worker_run','codex',0,'idle',1,1);
          INSERT INTO orchestration_tasks(parent_thread_id,task_id,deps_json,spec,node_id,dispatch_id,run_id,status)
          VALUES('p','task','[]','{}','host','d','r','dispatched');
          INSERT INTO worker_runs(run_id,thread_id,parent_thread_id,node_id,adapter_json,depth,status,created_at_ms,updated_at_ms)
          VALUES ('r','w','p','host','{}',1,'running',1,1);
          INSERT INTO run_artifacts VALUES('patch',NULL,'p','host','r.patch','text/x-diff',1,'hash','patch',1);
          INSERT INTO run_artifacts VALUES('foreign',NULL,'other','peer','report','text/plain',1,'other','note',1);
          INSERT INTO worker_deliveries VALUES('r','p','task',json_object('artifact',json_object('artifact_id','foreign'),'retained',0,'verified',0))")?;
        Ok(())
    }).unwrap();
    let a = TicketActor {
        kind: TicketActorKind::Direct,
        bots_enabled: false,
        ..actor("p")
    };
    let mut t = call(&db, &a, "create", json!({"title":"Direct"})).unwrap();
    t = edit(&db, &a, &t, "claim", json!({})).unwrap();
    t = edit(
        &db,
        &a,
        &t,
        "start",
        json!({"linked_parent_thread_id":"p","linked_run_id":"r"}),
    )
    .unwrap();
    assert_eq!(t.linked_orch_task_id.as_deref(), Some("task"));
    conflict(change(&db, &t, "cancel", json!({})));
    let issue = IssueId::from(&t.ticket_id);
    assert_eq!(
        db.get_thread(&ThreadId("w".into()))
            .unwrap()
            .unwrap()
            .issue_id
            .as_ref(),
        Some(&issue)
    );
    db.transaction(|tx| {
        let untouched = || tx.query_row("SELECT count(*) FROM run_artifacts WHERE issue_id IS NOT NULL", [],|r| r.get::<_,i32>(0));
        assert_eq!(untouched()?,0);
        tx.execute_batch("UPDATE worker_deliveries SET delivery=json_set(delivery,'$.verified',1)")?;
        assert_eq!(untouched()?,0);
        tx.execute_batch("UPDATE worker_deliveries SET delivery=json_set(delivery,'$.artifact.artifact_id','patch','$.verified',0)")?;
        assert_eq!(untouched()?,0);
        tx.execute_batch("UPDATE worker_deliveries SET delivery=json_set(delivery,'$.retained',1,'$.verified',1);
            UPDATE orchestration_tasks SET status='succeeded' WHERE run_id='r'")?;
        assert_eq!(untouched()?,0);
        tx.execute_batch(
            "UPDATE worker_deliveries SET delivery=json_set(delivery,'$.retained',0)",
        )?;
        assert!(
            tx.prepare("SELECT 1 FROM run_artifacts WHERE issue_id=? AND artifact_id='patch'")?
                .exists([&issue.0])?
        );
        Ok(())
    })
    .unwrap();
    assert_eq!(
        db.ticket(&t.ticket_id).unwrap().ticket.status,
        TicketStatus::Done
    );
}

#[test]
fn filtered_pages_and_comment_events_survive_reopen() {
    let (dir, db) = store();
    let t = create(&db, json!({})).unwrap();
    let mut other = create(&db, json!({})).unwrap();
    other = change(&db, &other, "claim", json!({})).unwrap();
    change(&db, &t, "comment", json!({"body_md":"note"})).unwrap();
    drop(db);
    let db = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let page = db
        .list_tickets(&serde_json::from_value(json!({"status":"claimed","limit":1})).unwrap())
        .unwrap();
    assert_eq!(page, [other]);
    let events = db
        .ticket_events(&TicketEventsParams {
            ticket_id: t.ticket_id,
            host_node_id: None,
            after_seq: 1,
            limit: 1,
        })
        .unwrap();
    assert_eq!((events.len(), events[0].seq, events[0].host_seq), (1, 2, 4));
    assert_eq!(events[0].payload, json!({"body_md":"note"}));
}

#[test]
fn manually_blocked_open_ticket_can_be_released_and_claimed() {
    let (_dir, db) = store();
    let t = create(&db, json!({"kind":"ops"})).unwrap();
    assert!(!t.require_heterogeneous_review);
    let t = change(&db, &t, "block", json!({"reason":"awaiting input"})).unwrap();
    conflict(change(&db, &t, "claim", json!({})));
    let t = change(&db, &t, "reopen", json!({})).unwrap();
    let t = change(&db, &t, "claim", json!({})).unwrap();
    assert_eq!(t.status, TicketStatus::Claimed);
}

#[test]
fn retiring_bot_invalidates_assignment_but_owner_can_reassign() {
    let (_dir, db) = store();
    bots(&db);
    let first = change(&db, &create(&db, json!({})).unwrap(), "assign", assign("a")).unwrap();
    let second = change(&db, &create(&db, json!({})).unwrap(), "assign", assign("a")).unwrap();
    let claimed = edit(&db, &bot("a"), &second, "claim", json!({})).unwrap();
    db.transaction(|tx| {
        tx.execute_batch("UPDATE bots SET deleted=1 WHERE bot_id='a'")?;
        Ok(())
    })
    .unwrap();
    assert!(matches!(
        edit(&db, &bot("a"), &first, "claim", json!({})),
        Err(StorageError::InvalidPlan)
    ));
    assert!(matches!(
        edit(&db, &bot("a"), &claimed, "start", json!({})),
        Err(StorageError::InvalidPlan)
    ));
    let new = change(&db, &first, "assign", assign("b")).unwrap();
    assert_eq!(new.assignee_id.as_deref(), Some("b"));
    change(&db, &claimed, "cancel", json!({})).unwrap();
}

#[test]
fn late_secrets_are_masked_in_ticket_pages_and_replays() {
    let dir = tempfile::tempdir().unwrap();
    let redactor = SecretRedactor::default();
    let db = Storage::open(dir.path(), redactor.clone()).unwrap();
    let key = Uuid::new_v4().to_string();
    let p = json!({"description_md":"future-provider-value","request_id":key});
    let t = create(&db, p.clone()).unwrap();
    change(
        &db,
        &t,
        "comment",
        json!({"body_md":"future-provider-value"}),
    )
    .unwrap();
    redactor.register_secret("future-provider-value");
    let item = db.ticket(&t.ticket_id).unwrap().ticket;
    assert_eq!(item.description_md, "[REDACTED]");
    assert_eq!(
        db.list_tickets(&serde_json::from_value(json!({})).unwrap())
            .unwrap(),
        [item]
    );
    let history = db
        .ticket_events(&TicketEventsParams {
            ticket_id: t.ticket_id,
            host_node_id: None,
            after_seq: 1,
            limit: 10,
        })
        .unwrap();
    assert_eq!(history[0].payload["body_md"], "[REDACTED]");
    assert_eq!(create(&db, p).unwrap().description_md, "[REDACTED]");
}

#[test]
fn direct_can_edit_its_own_contract_but_cannot_grant_a_waiver() {
    let (_dir, db) = store();
    let a = TicketActor {
        kind: TicketActorKind::Direct,
        bots_enabled: false,
        ..actor("thread")
    };
    let t = call(&db, &a, "create", json!({"title":"Build"})).unwrap();
    conflict(edit(
        &db,
        &a,
        &t,
        "update",
        json!({"require_heterogeneous_review":false}),
    ));
    let other = TicketActor {
        kind: TicketActorKind::Direct,
        ..actor("other")
    };
    conflict(edit(&db, &other, &t, "update", json!({"title":"Bypass"})));
    let updated = edit(&db, &a, &t, "update", json!({"title":"Checked"})).unwrap();
    assert_eq!(updated.title, "Checked");
    assert!(updated.require_heterogeneous_review);
}

#[test]
fn linked_blocked_task_waits_for_worker_after_upstream_recloses() {
    let (_dir, db) = store();
    db.transaction(|tx| {
        tx.execute_batch("INSERT INTO threads(thread_id,origin_node_id,trace_id,thread_kind,adapter_slot,last_seq,status,created_at_ms,updated_at_ms)
            VALUES ('p','host','trace','direct','codex',0,'idle',1,1);
            INSERT INTO orchestration_tasks(parent_thread_id,task_id,deps_json,spec,node_id,dispatch_id,run_id,status)
            VALUES('p','task','[]','{}','host','d','r','blocked')")?;
        Ok(())
    }).unwrap();
    let upstream = create(&db, json!({})).unwrap();
    let done = change(&db, &upstream, "close", json!({})).unwrap();
    let child = create(&db, json!({"deps":[done.ticket_id]})).unwrap();
    let claimed = change(&db, &child, "claim", json!({})).unwrap();
    let linked = change(
        &db,
        &claimed,
        "start",
        json!({"linked_parent_thread_id":"p","linked_run_id":"r"}),
    )
    .unwrap();
    assert_eq!(linked.block_kind, Some(TicketBlockKind::Deps));
    assert_eq!(linked.status, TicketStatus::Blocked);
    let reopened = change(&db, &done, "reopen", json!({})).unwrap();
    change(&db, &reopened, "close", json!({})).unwrap();
    let current = db.ticket(&linked.ticket_id).unwrap().ticket;
    assert_eq!(current.status, TicketStatus::Blocked);
    assert_eq!(current, linked);
    db.transaction(|tx| {
        tx.execute(
            "UPDATE orchestration_tasks SET status='ready' WHERE run_id='r'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert_eq!(
        db.ticket(&linked.ticket_id).unwrap().ticket.status,
        TicketStatus::Open
    );
}

fn start_ticket(db: &Storage, params: Value) -> TicketRecord {
    let t = create(db, params).unwrap();
    let claimed = change(db, &t, "claim", json!({})).unwrap();
    change(db, &claimed, "start", json!({})).unwrap()
}

fn submit_review(db: &Storage, t: &TicketRecord) -> Result<TicketRecord> {
    change(
        db,
        t,
        "submit_review",
        json!({"reviewer_id":"reviewer","reviewer_kind":"human","reviewer_node_id":"host"}),
    )
}

fn ticket_with_receipt(db: &Storage, patch: Value) -> TicketRecord {
    let t = start_ticket(
        db,
        json!({"mount_id":"m","verify_commands":["check","test"]}),
    );
    let mut receipt = json!({"mount_id":"m","executed_on_node":"host","git_tree_oid":"abc",
        "commands_run":["check","test"],"exit_code":0,"duration_ms":1});
    receipt
        .as_object_mut()
        .unwrap()
        .extend(patch.as_object().unwrap().clone());
    db.transaction(|tx| {
        tx.execute(
            "UPDATE tickets SET latest_verify_receipt_json=? WHERE ticket_id=?",
            [receipt.to_string(), t.ticket_id.0.clone()],
        )?;
        Ok(())
    })
    .unwrap();
    db.ticket(&t.ticket_id).unwrap().ticket
}

#[test]
fn verify_receipt_must_pass_and_match_before_review() {
    let (_dir, db) = store();
    for patch in [
        json!({"exit_code":1}),
        json!({"git_tree_oid":""}),
        json!({"git_tree_oid":"   "}),
        json!({"mount_id":"other"}),
        json!({"commands_run":["test","check"]}),
    ] {
        let t = ticket_with_receipt(&db, patch);
        conflict(submit_review(&db, &t));
        let detail = db.ticket(&t.ticket_id).unwrap();
        assert_eq!(detail.ticket, t);
        assert!(detail.reviews.is_empty());
    }
    let t = ticket_with_receipt(&db, json!({}));
    let unchanged = change(
        &db,
        &t,
        "update",
        json!({"mount_id":"m","verify_commands":["check","test"]}),
    )
    .unwrap();
    assert!(unchanged.latest_verify_receipt.is_some());
    assert_eq!(
        submit_review(&db, &unchanged).unwrap().status,
        TicketStatus::InReview
    );
    assert_eq!(
        db.ticket(&t.ticket_id).unwrap().reviews[0].verify_receipt,
        t.latest_verify_receipt
    );
}

#[test]
fn verify_receipt_expires_on_command_change() {
    let (_dir, db) = store();
    let t = ticket_with_receipt(&db, json!({}));
    let changed = change(&db, &t, "update", json!({"verify_commands":["test"]})).unwrap();
    assert!(changed.latest_verify_receipt.is_none());
    assert_eq!(db.ticket(&t.ticket_id).unwrap().ticket, changed);
    conflict(submit_review(&db, &changed));
}

#[test]
fn verify_receipt_expires_on_mount_change() {
    let (_dir, db) = store();
    let t = ticket_with_receipt(&db, json!({}));
    let changed = change(&db, &t, "update", json!({"mount_id":"other"})).unwrap();
    assert_eq!(changed.mount_id, Some(MountId("other".into())));
    assert!(changed.latest_verify_receipt.is_none());
    assert_eq!(db.ticket(&t.ticket_id).unwrap().ticket, changed);
    conflict(submit_review(&db, &changed));
}

#[test]
fn direct_subtickets_require_parent_executor_or_same_node_creator() {
    let (_dir, db) = store();
    let creator = TicketActor {
        kind: TicketActorKind::Direct,
        ..actor("thread")
    };
    let other = TicketActor {
        kind: TicketActorKind::Direct,
        ..actor("other")
    };
    let remote = TicketActor {
        origin_node_id: NodeId("peer".into()),
        kind: TicketActorKind::Direct,
        ..actor("thread")
    };
    let root = call(&db, &creator, "create", json!({"title":"root"})).unwrap();
    let child = |a: &TicketActor, parent: &TicketRecord| {
        call(
            &db,
            a,
            "create",
            json!({"title":"child","parent_ticket_id":parent.ticket_id}),
        )
    };
    let count = || {
        db.ticket(&root.ticket_id)
            .unwrap()
            .budget
            .created_subtickets
    };
    conflict(child(&other, &root));
    conflict(child(&remote, &root));
    let human = call(&db, &actor("thread"), "create", json!({"title":"human"})).unwrap();
    conflict(child(&creator, &human));
    assert_eq!(count(), 0);
    child(&creator, &root).unwrap();
    edit(&db, &other, &root, "claim", json!({})).unwrap();
    child(&other, &root).unwrap();
    assert_eq!(count(), 2);
}

#[test]
fn cancelling_in_review_only_discards_the_pending_round() {
    let (_dir, db) = store();
    let t = start_ticket(&db, json!({}));
    let first = submit_review(&db, &t).unwrap();
    let rejected = edit(
        &db,
        &actor("reviewer"),
        &first,
        "review",
        json!({"verdict":"rejected","findings_md":"fix"}),
    )
    .unwrap();
    let history = db.ticket(&t.ticket_id).unwrap().reviews;
    assert_eq!(history[0].verdict, TicketVerdict::Rejected);
    let second = submit_review(&db, &rejected).unwrap();
    assert_eq!(db.ticket(&t.ticket_id).unwrap().reviews.len(), 2);
    change(&db, &second, "cancel", json!({})).unwrap();
    let detail = db.ticket(&t.ticket_id).unwrap();
    assert_eq!(detail.ticket.status, TicketStatus::Cancelled);
    assert_eq!(detail.reviews, history);
}

#[test]
fn absent_worktree_ref_is_sql_null_and_present_ref_round_trips() {
    let (_dir, db) = store();
    let t = create(&db, json!({})).unwrap();
    db.transaction(|tx| {
        let absent: bool = tx.query_row(
            "SELECT worktree_ref_json IS NULL FROM tickets WHERE ticket_id=?",
            [&t.ticket_id.0],
            |r| r.get(0),
        )?;
        assert!(absent);
        tx.execute(
            "UPDATE tickets SET worktree_ref_json=json_quote('branch') WHERE ticket_id=?",
            [&t.ticket_id.0],
        )?;
        Ok(())
    })
    .unwrap();
    change(&db, &t, "comment", json!({"body_md":"ok"})).unwrap();
    assert_eq!(
        db.ticket(&t.ticket_id)
            .unwrap()
            .ticket
            .worktree_ref
            .as_deref(),
        Some("branch")
    );
}

#[test]
fn ticket_mirror_never_advances_over_gaps_or_overwrites_another_host() {
    let (_a, host) = store();
    let dest = tempfile::tempdir().unwrap();
    let redactor = SecretRedactor::default();
    redactor.register_secret("confidential-note");
    let db = Storage::open(dest.path(), redactor).unwrap();
    let peer = NodeId("host".into());
    let other = NodeId("other".into());
    let first = create(&host, json!({})).unwrap();
    let second = create(&host, json!({"deps":[first.ticket_id]})).unwrap();
    change(
        &host,
        &first,
        "comment",
        json!({"body_md":"confidential-note"}),
    )
    .unwrap();
    let updated = host.ticket(&first.ticket_id).unwrap().ticket;
    change(&host, &updated, "close", json!({})).unwrap();
    let ready = host.ticket(&second.ticket_id).unwrap().ticket;
    change(&host, &ready, "update", json!({"title":"after deps"})).unwrap();
    let page = host
        .ticket_changes(&TicketSyncSinceParams {
            host_node_id: peer.clone(),
            after_host_seq: 0,
            limit: 32,
        })
        .unwrap();
    assert_eq!(page.len(), 6);
    assert_eq!(page[4].event.event_kind, "deps_ready");
    assert_eq!(page[4].snapshot.title, second.title);
    assert!(db.mirror_ticket(&peer, &page[1]).is_err());
    assert_eq!(db.ticket_cursor(&peer).unwrap(), 0);
    assert!(db.mirror_ticket(&other, &page[0]).is_err());
    assert_eq!(db.ticket_cursor(&other).unwrap(), 0);
    for (i, row) in page.iter().enumerate() {
        assert_eq!(row.host_seq, i as u64 + 1);
        assert!(db.mirror_ticket(&peer, row).unwrap().is_some());
        assert!(db.mirror_ticket(&peer, row).unwrap().is_none());
        assert_eq!(db.ticket_cursor(&peer).unwrap(), row.host_seq);
    }
    assert_eq!(
        db.ticket(&second.ticket_id).unwrap(),
        host.ticket(&second.ticket_id).unwrap()
    );
    let mut spoof = page[0].clone();
    spoof.host_node_id = other.clone();
    spoof.snapshot.host_node_id = other.clone();
    spoof.event.host_node_id = other.clone();
    spoof.event.payload["_budget"]["host_node_id"] = json!(other);
    assert!(db.mirror_ticket(&other, &spoof).is_err());
    assert_eq!(db.ticket_cursor(&other).unwrap(), 0);
    assert_eq!(
        db.ticket(&first.ticket_id).unwrap().ticket.status,
        TicketStatus::Done
    );
    let body = db
        .transaction(|tx| {
            Ok(tx.query_row(
                "SELECT payload_json FROM ticket_events WHERE host_seq=3",
                [],
                |r| r.get::<_, String>(0),
            )?)
        })
        .unwrap();
    assert!(body.contains("[REDACTED]") && !body.contains("confidential-note"));
}

#[test]
fn ticket_oversized_change_rolls_back_before_host_sequence_is_consumed() {
    let (_dir, db) = store();
    let t = create(&db, json!({"allowed_paths":["x".repeat(800_000)]})).unwrap();
    let bad = change(
        &db,
        &t,
        "update",
        json!({"verify_commands":["y".repeat(800_000)]}),
    );
    assert!(matches!(bad, Err(StorageError::InvalidPlan)));
    let next = change(&db, &t, "comment", json!({"body_md":"next"})).unwrap();
    let rows = db
        .ticket_changes(&TicketSyncSinceParams {
            host_node_id: t.host_node_id,
            after_host_seq: 0,
            limit: 32,
        })
        .unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1].snapshot, next);
    assert!(next.verify_commands.is_empty());
    assert_eq!(next.host_seq, 2);
    for _ in 0..2 {
        create(&db, json!({"allowed_paths":["x".repeat(800_000)]})).unwrap();
    }
    let list = |offset| {
        db.list_tickets(&serde_json::from_value(json!({"offset":offset})).unwrap())
            .unwrap()
    };
    assert_eq!(list(0).len(), 2);
    assert_eq!(list(2)[0].ticket_id, t.ticket_id);
}

#[test]
fn ticket_contract_excludes_logs_and_bounds_escaped_utf8() {
    let (_dir, db) = store();
    let mut t = ticket_with_receipt(&db, json!({"stderr_tail":"PRIVATE_EXECUTOR_TRACE"}));
    t.acceptance_md = "Verify restart".into();
    t.description_md = "🤝\n\t".repeat(2500);
    t.latest_artifact_id = Some(ArtifactId("patch".into()));
    let contract = hitchd_orchestrator::ticket_contract(&t, &SecretRedactor::default());
    assert!(contract.to_string().len() <= 8192);
    assert_eq!(contract["truncated"], true);
    assert_eq!(contract["acceptance_md"], "Verify restart");
    assert_eq!(contract["latest_verify_receipt"]["git_tree_oid"], "abc");
    assert_eq!(contract["latest_artifact_id"], "patch");
    assert!(!contract.to_string().contains("PRIVATE_EXECUTOR_TRACE"));
    t.latest_verify_receipt.as_mut().unwrap().commands_run = vec!["x".repeat(10000)];
    t.title = "文".repeat(3100);
    let contract = hitchd_orchestrator::ticket_contract(&t, &SecretRedactor::default());
    assert!(contract.to_string().len() <= 8192);
    assert_eq!(contract["latest_verify_receipt"]["git_tree_oid"], "abc");
}
