use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, Storage};
use rusqlite::Connection;

#[path = "../migrations/mod.rs"]
mod migrations;

#[test]
fn v10_reopen_and_compare_and_set() {
    let dir = tempfile::tempdir().unwrap();
    let open = || Storage::open(dir.path(), SecretRedactor::default()).unwrap();
    let sql = Connection::open(dir.path().join("state.sqlite")).unwrap();
    for migration in &migrations::MIGRATIONS[..9] {
        sql.execute_batch(migration).unwrap();
    }
    sql.execute_batch("PRAGMA user_version = 9").unwrap();
    let db = open();
    assert_eq!(
        sql.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        15
    );
    assert_eq!(
        sql.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='index' AND name IN
        ('idx_needs_you_proposals_status_time','idx_needs_you_proposals_thread')",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        2
    );
    let proposal = InboxItem::DecisionGate {
        proposal_id: ProposalId("p".into()),
        bot_id: BotId("b".into()),
        thread_id: ThreadId("t".into()),
        project_id: None,
        title: "publish?".into(),
        summary_md: String::new(),
        options: vec!["approve".into(), "reject".into()],
        created_at_ms: 1,
    };
    db.insert_proposal(&proposal).unwrap();
    drop(db);
    let db = open();
    assert_eq!(db.pending_proposals().unwrap(), vec![proposal]);
    let params = InboxResolveProposalParams {
        proposal_id: ProposalId("p".into()),
        action: ProposalResolutionAction::Reject,
        overrides: None,
        option: None,
    };
    let first = db
        .resolve_proposal(&params, 2, |_, _| Ok(ProposalOutcome::default()))
        .unwrap();
    assert!(!first.already_resolved);
    drop(db);
    let db = open();
    let retry = db
        .resolve_proposal(&params, 3, |_, _| panic!("duplicate side effect"))
        .unwrap();
    assert!(retry.already_resolved);
    assert_eq!(retry.status, ProposalStatus::Rejected);
    assert_eq!(retry.result, first.result);
    sql.execute(
        "UPDATE needs_you_proposals SET status='expired', result_json=NULL WHERE proposal_id='p'",
        [],
    )
    .unwrap();
    let err = db
        .resolve_proposal(&params, 4, |_, _| panic!("expired side effect"))
        .unwrap_err();
    assert_eq!(err.to_string(), "proposal_expired");
    assert!(db.pending_proposals().unwrap().is_empty());
}
