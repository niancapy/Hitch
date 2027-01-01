use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, Storage};
use rusqlite::Connection;
use serde_json::json;

#[path = "../migrations/mod.rs"]
mod migrations;

#[test]
fn groups_migrate_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    for sql in &migrations::MIGRATIONS[..10] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch("PRAGMA user_version = 10; INSERT INTO projects(project_id,name,board_cfg_json,last_hlc_key) VALUES ('existing','existing','{}','v10')").unwrap();
    for _ in 0..2 {
        let _store = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        assert!(
            db.prepare("SELECT 1 FROM projects WHERE project_id='existing'")
                .unwrap()
                .exists([])
                .unwrap()
        );
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            18
        );
        assert_eq!(db.query_row("SELECT count(*) FROM sqlite_master WHERE name IN
            ('bot_groups','bot_group_members','bot_group_messages','idx_group_messages_group_time')", [], |r| r.get::<_, i64>(0)).unwrap(), 4);
    }
}

#[test]
fn group_messages_ignore_retries_and_use_a_scoped_composite_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let redactor = SecretRedactor::default();
    redactor.register_secret("private-sample");
    let store = Storage::open(dir.path(), redactor).unwrap();
    let db = Connection::open(dir.path().join("state.sqlite")).unwrap();
    db.execute_batch(
        "INSERT INTO bot_groups(group_id,name,created_at_ms) VALUES ('a','team',0),('b','other',0)",
    )
    .unwrap();
    let mut messages = vec![];
    for (n, ms) in [(3, 9), (2, 10), (1, 10)] {
        let mut msg: BotGroupMessage = serde_json::from_value(json!({
            "message_id":format!("018f1000-0000-7000-8000-{n:012}"), "group_id":"a",
            "sender_kind":"human","sender_id":"owner","sender_name":"Owner",
            "body_md":"private-sample","mentions":["all"],"chain_depth":0,
            "origin_node_id":"left","created_at_ms":ms
        }))
        .unwrap();
        assert!(store.insert_group_message(&mut msg).unwrap());
        assert_eq!(msg.body_md, "[REDACTED]");
        assert!(!store.insert_group_message(&mut msg).unwrap());
        messages.push(msg);
    }
    let group = GroupId("a".into());
    let first = store.group_messages_since(&group, None, 2, None).unwrap();
    assert_eq!(
        first.messages,
        vec![messages[0].clone(), messages[2].clone()]
    );
    assert!(first.has_more);
    let cursor = Some(&messages[2].message_id);
    let last = store.group_messages_since(&group, cursor, 2, None).unwrap();
    assert_eq!(last.messages, vec![messages[1].clone()]);
    assert!(!last.has_more);
    assert!(
        store
            .group_messages_since(&GroupId("b".into()), cursor, 1, None)
            .is_err()
    );
    assert!(
        store
            .group_messages_since(&group, None, 1, Some(&NodeId("right".into())))
            .unwrap()
            .messages
            .is_empty()
    );
    let count: i64 = db
        .query_row(
            "SELECT count(*) FROM bot_group_messages WHERE body_md='[REDACTED]'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 3);
}

#[test]
fn group_delivery_roundtrips_legacy_and_multihop_targets() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("state.sqlite");
    let group = GroupId("g".into());
    let mut msg:BotGroupMessage=serde_json::from_value(json!({
        "message_id":"second","group_id":"g","sender_kind":"bot","sender_id":"beta","sender_name":"B",
        "body_md":"question","mentions":["gamma"],"chain_depth":2,"origin_node_id":"source","created_at_ms":2
    })).unwrap();
    {
        let store = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        Connection::open(&db)
            .unwrap()
            .execute_batch(
                "INSERT INTO bot_groups(group_id,name,created_at_ms) VALUES ('g','Team',0)",
            )
            .unwrap();
        let mut first = msg.clone();
        first.message_id = GroupMessageId("first".into());
        first.created_at_ms = 1;
        first.chain_depth = 1;
        assert!(store.insert_group_message(&mut first).unwrap());
        assert!(
            store
                .insert_group_delivery(&mut msg, &["alpha".into(), "beta".into()])
                .unwrap()
        );
        assert!(
            !store
                .insert_group_delivery(&mut msg, &["other".into(), "beta".into()])
                .unwrap()
        );
    }
    let store = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let page = store
        .group_deliveries_since(&group, None, 10, Some(&NodeId("source".into())))
        .unwrap();
    assert_eq!(page.messages[0].message.mentions, ["gamma"]);
    assert_eq!(page.messages[1].delegation_chain, ["alpha", "beta"]);
    assert_eq!(
        store
            .group_messages_since(&group, None, 10, None)
            .unwrap()
            .messages[1],
        msg
    );
}
