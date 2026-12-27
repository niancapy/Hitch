use async_trait::async_trait;
use hitchd_orchestrator::channels::{
    ChannelDispatchError, ChannelRegistry, DeliveryContext, DeliveryReceipt,
    MAX_DISPATCH_TARGETS, OutboundChannelAdapter, OutboundChannelKind, OutboundMessage,
    OutboundTarget,
};
use hitchd_storage::SecretRedactor;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, PartialEq, Eq)]
struct RecordedCall {
    channel: OutboundChannelKind,
    target_id: Option<String>,
    text: String,
    mentions: Vec<String>,
    reply_to: Option<String>,
    sender_bot_id: String,
    chain_depth: u32,
}

struct RecordingAdapter {
    kind: OutboundChannelKind,
    calls: Arc<Mutex<Vec<RecordedCall>>>,
    fail_error: Option<String>,
    receipt_error: Option<String>,
}

impl RecordingAdapter {
    fn ok(kind: OutboundChannelKind, calls: Arc<Mutex<Vec<RecordedCall>>>) -> Arc<Self> {
        Arc::new(Self {
            kind,
            calls,
            fail_error: None,
            receipt_error: None,
        })
    }

    fn failing(
        kind: OutboundChannelKind,
        calls: Arc<Mutex<Vec<RecordedCall>>>,
        err: impl Into<String>,
    ) -> Arc<Self> {
        Arc::new(Self {
            kind,
            calls,
            fail_error: Some(err.into()),
            receipt_error: None,
        })
    }

    fn failed_receipt(
        kind: OutboundChannelKind,
        calls: Arc<Mutex<Vec<RecordedCall>>>,
        err: impl Into<String>,
    ) -> Arc<Self> {
        Arc::new(Self {
            kind,
            calls,
            fail_error: None,
            receipt_error: Some(err.into()),
        })
    }
}

#[async_trait]
impl OutboundChannelAdapter for RecordingAdapter {
    fn channel_kind(&self) -> OutboundChannelKind {
        self.kind
    }

    async fn deliver(
        &self,
        ctx: &DeliveryContext,
        target_id: Option<&str>,
        msg: &OutboundMessage,
    ) -> Result<DeliveryReceipt, String> {
        let mut guard = self.calls.lock().unwrap();
        let seq = guard.len() + 1;
        guard.push(RecordedCall {
            channel: self.kind,
            target_id: target_id.map(str::to_owned),
            text: msg.text.clone(),
            mentions: msg.mentions.clone(),
            reply_to: msg.reply_to.clone(),
            sender_bot_id: ctx.sender_bot_id.clone(),
            chain_depth: ctx.chain_depth,
        });
        drop(guard);

        if let Some(err) = &self.fail_error {
            return Err(err.clone());
        }
        if let Some(err) = &self.receipt_error {
            return Ok(DeliveryReceipt::failure(
                self.kind,
                target_id.map(str::to_owned),
                err.clone(),
            ));
        }

        Ok(DeliveryReceipt::success(
            self.kind,
            target_id.map(str::to_owned),
            Some(format!("msg-{}-{seq}", self.kind.as_str())),
        ))
    }
}

fn sample_ctx() -> DeliveryContext {
    DeliveryContext {
        sender_bot_id: "bot_cli".into(),
        sender_bot_name: "CLI-Bot".into(),
        origin_node_id: "node-linux".into(),
        thread_id: Some("thread-1".into()),
        chain_depth: 1,
    }
}

#[tokio::test]
async fn single_and_dual_dispatch_deliver_in_order() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let registry = ChannelRegistry::new(SecretRedactor::default())
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::Group,
            calls.clone(),
        ))
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::UserDm,
            calls.clone(),
        ));

    let single_report = registry
        .dispatch(
            &sample_ctx(),
            &[OutboundTarget::user_dm()],
            &OutboundMessage {
                text: "Private log summary".into(),
                mentions: vec![],
                reply_to: None,
            },
        )
        .await
        .unwrap();

    assert!(single_report.all_ok);
    assert_eq!(single_report.receipts.len(), 1);
    assert_eq!(single_report.receipts[0].channel, OutboundChannelKind::UserDm);
    assert_eq!(single_report.receipts[0].target_id, None);
    assert_eq!(
        single_report.receipts[0].message_id.as_deref(),
        Some("msg-user_dm-1")
    );

    let dual_report = registry
        .dispatch(
            &sample_ctx(),
            &[
                OutboundTarget::group("grp_oss"),
                OutboundTarget::user_dm(),
            ],
            &OutboundMessage {
                text: "Fixed OpenSSL build on Linux".into(),
                mentions: vec!["bot_miya".into()],
                reply_to: Some("msg-parent".into()),
            },
        )
        .await
        .unwrap();

    assert!(dual_report.all_ok);
    assert_eq!(dual_report.receipts.len(), 2);
    assert_eq!(dual_report.receipts[0].channel, OutboundChannelKind::Group);
    assert_eq!(
        dual_report.receipts[0].target_id.as_deref(),
        Some("grp_oss")
    );
    assert_eq!(dual_report.receipts[1].channel, OutboundChannelKind::UserDm);
    assert_eq!(dual_report.receipts[1].target_id, None);

    let recorded = calls.lock().unwrap();
    assert_eq!(recorded.len(), 3);
    assert_eq!(recorded[1].channel, OutboundChannelKind::Group);
    assert_eq!(recorded[1].target_id.as_deref(), Some("grp_oss"));
    assert_eq!(recorded[1].mentions, vec!["bot_miya"]);
    assert_eq!(recorded[1].reply_to.as_deref(), Some("msg-parent"));
    assert_eq!(recorded[1].chain_depth, 1);
    assert_eq!(recorded[2].channel, OutboundChannelKind::UserDm);
}

#[tokio::test]
async fn deduplicates_targets_after_trimming_and_preserves_order() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let registry = ChannelRegistry::new(SecretRedactor::default())
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::Group,
            calls.clone(),
        ))
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::UserDm,
            calls.clone(),
        ));

    let report = registry
        .dispatch(
            &sample_ctx(),
            &[
                OutboundTarget::group(" grp_oss "),
                OutboundTarget::user_dm(),
                OutboundTarget::group("grp_oss"),
                OutboundTarget {
                    channel: OutboundChannelKind::UserDm,
                    id: Some("   ".into()),
                },
                OutboundTarget::group("grp_scaffold"),
            ],
            &OutboundMessage {
                text: "Release v0.4.2".into(),
                mentions: vec!["all".into()],
                reply_to: None,
            },
        )
        .await
        .unwrap();

    assert!(report.all_ok);
    assert_eq!(report.receipts.len(), 3);
    assert_eq!(report.receipts[0].target_id.as_deref(), Some("grp_oss"));
    assert_eq!(report.receipts[1].channel, OutboundChannelKind::UserDm);
    assert_eq!(
        report.receipts[2].target_id.as_deref(),
        Some("grp_scaffold")
    );
    assert_eq!(calls.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn redacts_secrets_before_outbound_delivery_and_in_adapter_errors() {
    let redactor = SecretRedactor::default();
    redactor.register_secret("super-secret-literal-9981");
    let calls = Arc::new(Mutex::new(Vec::new()));
    let registry = ChannelRegistry::new(redactor)
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::Group,
            calls.clone(),
        ))
        .with_adapter(RecordingAdapter::failing(
            OutboundChannelKind::BotDm,
            calls.clone(),
            "upstream rejected Bearer tok_abcdefgh12345678",
        ));

    let report = registry
        .dispatch(
            &sample_ctx(),
            &[
                OutboundTarget::group("grp_oss"),
                OutboundTarget::bot_dm("bot_miya"),
            ],
            &OutboundMessage {
                text: "Leaked key sk-live1234567890 and super-secret-literal-9981 done".into(),
                mentions: vec![],
                reply_to: None,
            },
        )
        .await
        .unwrap();

    assert!(!report.all_ok);
    assert!(report.receipts[0].ok);
    assert!(!report.receipts[1].ok);
    let err = report.receipts[1].error.as_deref().unwrap();
    assert!(!err.contains("tok_abcdefgh12345678"));
    assert!(err.contains("[REDACTED]"));

    let recorded = calls.lock().unwrap();
    assert_eq!(recorded.len(), 2);
    for call in recorded.iter() {
        assert!(!call.text.contains("sk-live1234567890"));
        assert!(!call.text.contains("super-secret-literal-9981"));
        assert!(call.text.contains("[REDACTED]"));
    }
}

#[tokio::test]
async fn unconfigured_external_channel_returns_structured_error_without_blocking_other_targets() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let registry = ChannelRegistry::new(SecretRedactor::default()).with_adapter(
        RecordingAdapter::ok(OutboundChannelKind::UserDm, calls.clone()),
    );

    let report = registry
        .dispatch(
            &sample_ctx(),
            &[
                OutboundTarget::external("feishu:oc_123"),
                OutboundTarget::user_dm(),
            ],
            &OutboundMessage {
                text: "Deployment finished".into(),
                mentions: vec![],
                reply_to: None,
            },
        )
        .await
        .unwrap();

    assert!(!report.all_ok);
    assert_eq!(report.receipts.len(), 2);

    assert_eq!(report.receipts[0].channel, OutboundChannelKind::External);
    assert_eq!(
        report.receipts[0].target_id.as_deref(),
        Some("feishu:oc_123")
    );
    assert!(!report.receipts[0].ok);
    assert_eq!(report.receipts[0].message_id, None);
    assert_eq!(
        report.receipts[0].error.as_deref(),
        Some("channel_not_configured: external")
    );

    assert_eq!(report.receipts[1].channel, OutboundChannelKind::UserDm);
    assert!(report.receipts[1].ok);
    assert_eq!(
        report.receipts[1].message_id.as_deref(),
        Some("msg-user_dm-1")
    );
    assert_eq!(calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn missing_or_blank_target_id_fails_without_calling_adapter() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let registry = ChannelRegistry::new(SecretRedactor::default())
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::Group,
            calls.clone(),
        ))
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::BotDm,
            calls.clone(),
        ))
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::External,
            calls.clone(),
        ))
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::UserDm,
            calls.clone(),
        ));

    let report = registry
        .dispatch(
            &sample_ctx(),
            &[
                OutboundTarget {
                    channel: OutboundChannelKind::Group,
                    id: None,
                },
                OutboundTarget {
                    channel: OutboundChannelKind::BotDm,
                    id: Some("   ".into()),
                },
                OutboundTarget {
                    channel: OutboundChannelKind::External,
                    id: Some("".into()),
                },
                OutboundTarget::user_dm(),
            ],
            &OutboundMessage {
                text: "Ping".into(),
                mentions: vec![],
                reply_to: None,
            },
        )
        .await
        .unwrap();

    assert!(!report.all_ok);
    assert_eq!(report.receipts.len(), 4);
    for idx in 0..3 {
        assert!(!report.receipts[idx].ok);
        assert_eq!(
            report.receipts[idx].error.as_deref(),
            Some("invalid_target_id")
        );
    }
    assert!(report.receipts[3].ok);
    assert_eq!(calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn rejects_empty_targets_blank_message_and_excessive_targets() {
    let registry = ChannelRegistry::default();
    let msg = OutboundMessage {
        text: "Hello".into(),
        mentions: vec![],
        reply_to: None,
    };

    assert_eq!(
        registry.dispatch(&sample_ctx(), &[], &msg).await,
        Err(ChannelDispatchError::EmptyTargets)
    );

    assert_eq!(
        registry
            .dispatch(
                &sample_ctx(),
                &[OutboundTarget::user_dm()],
                &OutboundMessage {
                    text: "   \n\t ".into(),
                    mentions: vec![],
                    reply_to: None,
                },
            )
            .await,
        Err(ChannelDispatchError::EmptyMessage)
    );

    let too_many: Vec<OutboundTarget> = (0..=MAX_DISPATCH_TARGETS)
        .map(|i| OutboundTarget::group(format!("grp_{i}")))
        .collect();
    assert_eq!(
        registry.dispatch(&sample_ctx(), &too_many, &msg).await,
        Err(ChannelDispatchError::TooManyTargets {
            count: MAX_DISPATCH_TARGETS + 1,
            max: MAX_DISPATCH_TARGETS,
        })
    );
}

#[tokio::test]
async fn failed_receipt_from_adapter_is_redacted_and_does_not_abort_remaining_targets() {
    let redactor = SecretRedactor::default();
    redactor.register_secret("webhook-token-4455");
    let calls = Arc::new(Mutex::new(Vec::new()));
    let registry = ChannelRegistry::new(redactor)
        .with_adapter(RecordingAdapter::failed_receipt(
            OutboundChannelKind::External,
            calls.clone(),
            "feishu error for webhook-token-4455",
        ))
        .with_adapter(RecordingAdapter::ok(
            OutboundChannelKind::Group,
            calls.clone(),
        ));

    let report = registry
        .dispatch(
            &sample_ctx(),
            &[
                OutboundTarget::external("feishu:oc_999"),
                OutboundTarget::group("grp_oss"),
            ],
            &OutboundMessage {
                text: "Sync report".into(),
                mentions: vec![],
                reply_to: None,
            },
        )
        .await
        .unwrap();

    assert!(!report.all_ok);
    assert!(!report.receipts[0].ok);
    let err = report.receipts[0].error.as_deref().unwrap();
    assert!(!err.contains("webhook-token-4455"));
    assert!(err.contains("[REDACTED]"));
    assert!(report.receipts[1].ok);
}

#[test]
fn serde_round_trip_uses_snake_case_channel_names() {
    let target: OutboundTarget =
        serde_json::from_str(r#"{"channel":"user_dm"}"#).unwrap();
    assert_eq!(target, OutboundTarget::user_dm());
    assert_eq!(
        serde_json::to_string(&OutboundTarget::external("feishu:oc_1")).unwrap(),
        r#"{"channel":"external","id":"feishu:oc_1"}"#
    );
}
