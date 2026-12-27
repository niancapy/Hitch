use hitchd_acp::config::{HitchHomePaths, NodeLocalConfig};
use hitchd_mesh::{
    bot_token::{
        BOT_CAPABILITY_TOKEN_DOMAIN, BotTokenError, MAX_CLOCK_SKEW_MS, MAX_TOKEN_TTL_MS,
        SignedBotCapabilityToken, canonical_signing_bytes, filter_visible_nodes,
        issue_bot_capability_token, issue_bot_capability_token_with_mounts,
        verify_bot_capability_token, verify_bot_capability_token_with_mount,
    },
    identity::NodeIdentity,
    peer_store::{PeerSource, PeerTrustStore, TrustedPeer},
};
use hitchd_protocol::{BotId, MAX_SAFE_INTEGER, MountId, NodeId};
use hitchd_storage::{SecretRedactor, Storage};
use std::sync::Arc;
use tempfile::TempDir;

const BASE_NOW_MS: i64 = 1_735_000_000_000;
const ONE_HOUR_MS: i64 = 60 * 60 * 1000;

struct TestNode {
    identity: NodeIdentity,
    trust: PeerTrustStore,
    _dir: TempDir,
}

impl TestNode {
    fn new(node_id: &str) -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = HitchHomePaths::new(dir.path());
        let storage = Storage::open(dir.path(), SecretRedactor::default()).expect("storage");
        let trust = PeerTrustStore::open(&home, Arc::new(storage)).expect("trust store");
        let mut config = NodeLocalConfig::load_readonly_or_default(&home).expect("config");
        config.node_id = node_id.to_owned();
        config.save_atomic(&home).expect("save config");
        let identity = NodeIdentity::load_or_generate(&home).expect("identity");
        Self {
            identity,
            trust,
            _dir: dir,
        }
    }

    fn id(&self) -> NodeId {
        self.identity.node_id().clone()
    }

    fn trust_peer(&self, peer: &TestNode) {
        self.trust
            .trust_upsert(&TrustedPeer {
                peer_node_id: peer.id(),
                alias: peer.id().0,
                peer_source: PeerSource::AccessLink,
                public_key_hex: peer.identity.public_key_hex(),
                endpoints: vec!["ws://127.0.0.1:9400/mesh".to_owned()],
                last_physical_ms: 0,
                last_logical: 0,
                reconnect_launch: false,
                updated_at_ms: BASE_NOW_MS,
            })
            .expect("trust_upsert");
    }
}

#[test]
fn local_and_trusted_peer_tokens_verify_successfully() {
    let mac = TestNode::new("node-mac");
    let win = TestNode::new("node-win");
    win.trust_peer(&mac);

    let bot_id = BotId("bot-lead".to_owned());
    let token = issue_bot_capability_token(
        &mac.identity,
        bot_id.clone(),
        vec![win.id(), mac.id(), win.id()],
        vec![
            "reviewer".to_owned(),
            "coder".to_owned(),
            "coder".to_owned(),
        ],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue token");

    assert!(token.token_id.starts_with("bcap_"));
    assert_eq!(token.bot_id, bot_id);
    assert_eq!(token.issuer_node_id, mac.id());
    assert_eq!(token.visible_nodes, vec![mac.id(), win.id()]);
    assert_eq!(
        token.allowed_profiles,
        vec!["coder".to_owned(), "reviewer".to_owned()]
    );
    assert_eq!(token.issued_at_ms, BASE_NOW_MS);
    assert_eq!(token.expires_at_ms, BASE_NOW_MS + ONE_HOUR_MS);
    assert_eq!(token.signature_hex.len(), 128);

    // Local verification on issuer node.
    verify_bot_capability_token(
        &token,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        Some("coder"),
        BASE_NOW_MS + 1_000,
    )
    .expect("local verify");

    // Cross-node verification on trusted peer node after JSON round-trip.
    let wire = serde_json::to_string(&token).expect("serialize");
    let decoded: SignedBotCapabilityToken = serde_json::from_str(&wire).expect("deserialize");
    assert_eq!(decoded, token);

    verify_bot_capability_token(
        &decoded,
        &win.trust,
        &win.identity,
        &win.id(),
        Some("reviewer"),
        BASE_NOW_MS + 5_000,
    )
    .expect("remote verify with profile");

    // Non-empty allowed_profiles MUST reject omitted requested_profile (P0-4).
    let omitted_err = verify_bot_capability_token(
        &decoded,
        &win.trust,
        &win.identity,
        &win.id(),
        None,
        BASE_NOW_MS + 5_000,
    )
    .expect_err("non-empty allowed_profiles must reject None requested_profile");
    assert!(matches!(omitted_err, BotTokenError::ProfileNotAllowed { .. }));

    // Empty allowed_profiles allows None requested_profile.
    let unrestricted = issue_bot_capability_token(
        &mac.identity,
        bot_id,
        vec![win.id()],
        vec![],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue unrestricted token");
    verify_bot_capability_token(
        &unrestricted,
        &win.trust,
        &win.identity,
        &win.id(),
        None,
        BASE_NOW_MS + 5_000,
    )
    .expect("unrestricted token allows None requested_profile");
}

#[test]
fn rejects_target_node_not_in_visible_nodes() {
    let mac = TestNode::new("node-mac");
    let win = TestNode::new("node-win");
    let linux = TestNode::new("node-linux");
    win.trust_peer(&mac);

    let bot_id = BotId("bot-scoped".to_owned());
    let token = issue_bot_capability_token(
        &mac.identity,
        bot_id.clone(),
        vec![mac.id(), linux.id()],
        vec![],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue token");

    let err = verify_bot_capability_token(
        &token,
        &win.trust,
        &win.identity,
        &win.id(),
        Some("coder"),
        BASE_NOW_MS + 100,
    )
    .expect_err("node-win must be rejected");
    assert!(matches!(
        err,
        BotTokenError::NodeNotVisible {
            bot_id: ref err_bot,
            target_node_id: ref err_target,
        } if err_bot == &bot_id && err_target == &win.id()
    ));

    // Empty visible_nodes blocks every target, including the issuer itself.
    let blind_token = issue_bot_capability_token(
        &mac.identity,
        bot_id.clone(),
        vec![],
        vec![],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue empty visible_nodes token");
    let err = verify_bot_capability_token(
        &blind_token,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        None,
        BASE_NOW_MS,
    )
    .expect_err("empty visible_nodes must reject all targets");
    assert!(matches!(err, BotTokenError::NodeNotVisible { .. }));
}

#[test]
fn rejects_tampered_fields_with_invalid_signature() {
    let mac = TestNode::new("node-mac");
    let win = TestNode::new("node-win");
    let linux = TestNode::new("node-linux");
    win.trust_peer(&mac);
    win.trust_peer(&linux);

    let base = issue_bot_capability_token(
        &mac.identity,
        BotId("bot-alpha".to_owned()),
        vec![mac.id(), linux.id()],
        vec!["coder".to_owned()],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue token");

    let mut append_node = base.clone();
    append_node.visible_nodes.push(win.id());

    let mut reorder_nodes = base.clone();
    reorder_nodes.visible_nodes.reverse();

    let mut dup_node = base.clone();
    dup_node.visible_nodes.push(mac.id());

    let mut extend_exp = base.clone();
    extend_exp.expires_at_ms += 60_000;

    let mut shift_iat = base.clone();
    shift_iat.issued_at_ms -= 1;

    let mut swap_bot = base.clone();
    swap_bot.bot_id = BotId("bot-admin".to_owned());

    let mut swap_tid = base.clone();
    swap_tid.token_id.push('0');

    let mut clear_profiles = base.clone();
    clear_profiles.allowed_profiles.clear();

    let mut swap_issuer = base.clone();
    swap_issuer.issuer_node_id = linux.id();

    let mut flip_sig = base.clone();
    let replacement = if flip_sig.signature_hex.starts_with('0') {
        "1"
    } else {
        "0"
    };
    flip_sig.signature_hex.replace_range(0..1, replacement);

    let mut short_sig = base;
    short_sig.signature_hex.truncate(64);

    let cases = [
        ("append visible_nodes", append_node, win.id(), Some("coder")),
        (
            "reorder visible_nodes",
            reorder_nodes,
            mac.id(),
            Some("coder"),
        ),
        ("duplicate visible_nodes", dup_node, mac.id(), Some("coder")),
        ("tamper expires_at_ms", extend_exp, mac.id(), Some("coder")),
        ("tamper issued_at_ms", shift_iat, mac.id(), Some("coder")),
        ("tamper bot_id", swap_bot, mac.id(), Some("coder")),
        ("tamper token_id", swap_tid, mac.id(), Some("coder")),
        (
            "clear allowed_profiles",
            clear_profiles,
            mac.id(),
            Some("deployer"),
        ),
        ("swap issuer_node_id", swap_issuer, mac.id(), Some("coder")),
        ("flip signature bit", flip_sig, mac.id(), Some("coder")),
        ("truncate signature", short_sig, mac.id(), Some("coder")),
    ];

    for (label, tampered, target, profile) in cases {
        let result = verify_bot_capability_token(
            &tampered,
            &win.trust,
            &win.identity,
            &target,
            profile,
            BASE_NOW_MS + 100,
        );
        assert!(
            matches!(result, Err(BotTokenError::InvalidSignature)),
            "expected InvalidSignature for {label}, got {result:?}"
        );
    }
}

#[test]
fn rejects_expired_future_skew_and_inverted_time_windows() {
    let mac = TestNode::new("node-mac");
    let token = issue_bot_capability_token(
        &mac.identity,
        BotId("bot-clock".to_owned()),
        vec![mac.id()],
        vec![],
        BASE_NOW_MS,
        60_000,
    )
    .expect("issue token");

    // Exact expiry boundary is still valid.
    verify_bot_capability_token(
        &token,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        None,
        BASE_NOW_MS + 60_000,
    )
    .expect("exact expiry boundary");

    // 1 ms past expiry is rejected.
    let expired = verify_bot_capability_token(
        &token,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        None,
        BASE_NOW_MS + 60_001,
    );
    assert!(matches!(
        expired,
        Err(BotTokenError::Expired {
            expires_at_ms,
            now_ms,
        }) if expires_at_ms == BASE_NOW_MS + 60_000 && now_ms == BASE_NOW_MS + 60_001
    ));

    // Exact future skew boundary is accepted.
    verify_bot_capability_token(
        &token,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        None,
        BASE_NOW_MS - MAX_CLOCK_SKEW_MS,
    )
    .expect("exact clock skew boundary");

    // 1 ms beyond future clock skew is rejected.
    let future = verify_bot_capability_token(
        &token,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        None,
        BASE_NOW_MS - MAX_CLOCK_SKEW_MS - 1,
    );
    assert!(matches!(
        future,
        Err(BotTokenError::IssuedInFuture {
            issued_at_ms,
            now_ms,
            max_skew_ms,
        }) if issued_at_ms == BASE_NOW_MS
            && now_ms == BASE_NOW_MS - MAX_CLOCK_SKEW_MS - 1
            && max_skew_ms == MAX_CLOCK_SKEW_MS
    ));

    // Inverted time window (issued_at_ms > expires_at_ms) is rejected.
    let mut inverted = token;
    inverted.expires_at_ms = inverted.issued_at_ms - 1;
    let err = verify_bot_capability_token(
        &inverted,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        None,
        BASE_NOW_MS,
    );
    assert!(matches!(err, Err(BotTokenError::InvalidTimeWindow { .. })));

    // Issuance validation rejects bad TTL, overflow, and invalid claims.
    assert!(matches!(
        issue_bot_capability_token(
            &mac.identity,
            BotId("bot-1".to_owned()),
            vec![mac.id()],
            vec![],
            BASE_NOW_MS,
            0,
        ),
        Err(BotTokenError::InvalidTtl { ttl_ms: 0, .. })
    ));
    assert!(matches!(
        issue_bot_capability_token(
            &mac.identity,
            BotId("bot-1".to_owned()),
            vec![mac.id()],
            vec![],
            BASE_NOW_MS,
            -10,
        ),
        Err(BotTokenError::InvalidTtl { ttl_ms: -10, .. })
    ));
    assert!(matches!(
        issue_bot_capability_token(
            &mac.identity,
            BotId("bot-1".to_owned()),
            vec![mac.id()],
            vec![],
            BASE_NOW_MS,
            MAX_TOKEN_TTL_MS + 1,
        ),
        Err(BotTokenError::InvalidTtl { .. })
    ));
    assert!(matches!(
        issue_bot_capability_token(
            &mac.identity,
            BotId("bot-1".to_owned()),
            vec![mac.id()],
            vec![],
            MAX_SAFE_INTEGER as i64,
            1,
        ),
        Err(BotTokenError::InvalidTimeWindow { .. })
    ));
    assert!(matches!(
        issue_bot_capability_token(
            &mac.identity,
            BotId("   ".to_owned()),
            vec![mac.id()],
            vec![],
            BASE_NOW_MS,
            1_000,
        ),
        Err(BotTokenError::InvalidClaim(_))
    ));
}

#[test]
fn rejects_untrusted_and_revoked_issuers() {
    let rogue = TestNode::new("node-rogue");
    let win = TestNode::new("node-win");

    let token = issue_bot_capability_token(
        &rogue.identity,
        BotId("bot-remote".to_owned()),
        vec![win.id()],
        vec![],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue token");

    // Untrusted issuer is rejected before signature verification.
    let err = verify_bot_capability_token(
        &token,
        &win.trust,
        &win.identity,
        &win.id(),
        None,
        BASE_NOW_MS + 100,
    );
    assert!(matches!(
        err,
        Err(BotTokenError::UntrustedIssuer { ref issuer_node_id }) if issuer_node_id == &rogue.id()
    ));

    // Once trusted, verification succeeds; once revoked, it fails again.
    win.trust_peer(&rogue);
    verify_bot_capability_token(
        &token,
        &win.trust,
        &win.identity,
        &win.id(),
        None,
        BASE_NOW_MS + 100,
    )
    .expect("trusted peer verifies");

    win.trust.remove_peer(&rogue.id()).expect("remove peer");
    let err = verify_bot_capability_token(
        &token,
        &win.trust,
        &win.identity,
        &win.id(),
        None,
        BASE_NOW_MS + 100,
    );
    assert!(matches!(
        err,
        Err(BotTokenError::UntrustedIssuer { ref issuer_node_id }) if issuer_node_id == &rogue.id()
    ));
}

#[test]
fn enforces_allowed_profiles_allowlist_and_unrestricted_mode() {
    let mac = TestNode::new("node-mac");
    let bot_id = BotId("bot-profiled".to_owned());

    let restricted = issue_bot_capability_token(
        &mac.identity,
        bot_id.clone(),
        vec![mac.id()],
        vec!["coder".to_owned(), "reviewer".to_owned()],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue restricted token");

    verify_bot_capability_token(
        &restricted,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        Some("coder"),
        BASE_NOW_MS + 100,
    )
    .expect("allowed profile succeeds");

    let omitted = verify_bot_capability_token(
        &restricted,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        None,
        BASE_NOW_MS + 100,
    );
    assert!(matches!(
        omitted,
        Err(BotTokenError::ProfileNotAllowed {
            bot_id: ref err_bot,
            ..
        }) if err_bot == &bot_id
    ));

    let denied = verify_bot_capability_token(
        &restricted,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        Some("deployer"),
        BASE_NOW_MS + 100,
    );
    assert!(matches!(
        denied,
        Err(BotTokenError::ProfileNotAllowed {
            bot_id: ref err_bot,
            ref requested_profile,
        }) if err_bot == &bot_id && requested_profile == "deployer"
    ));

    // Empty allowed_profiles explicitly allows any profile.
    let unrestricted = issue_bot_capability_token(
        &mac.identity,
        bot_id,
        vec![mac.id()],
        vec![],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue unrestricted token");

    verify_bot_capability_token(
        &unrestricted,
        &mac.trust,
        &mac.identity,
        &mac.id(),
        Some("deployer"),
        BASE_NOW_MS + 100,
    )
    .expect("unrestricted token allows any profile");
}

#[test]
fn filter_visible_nodes_preserves_order_and_enforces_whitelist() {
    let mac = NodeId("node-mac".to_owned());
    let win = NodeId("node-win".to_owned());
    let linux = NodeId("node-linux".to_owned());
    let arm = NodeId("node-arm".to_owned());

    let all = vec![linux.clone(), win.clone(), mac.clone(), arm.clone()];
    let visible = vec![mac.clone(), linux.clone()];

    assert_eq!(filter_visible_nodes(&all, &visible), vec![&linux, &mac]);
    assert!(filter_visible_nodes(&all, &[]).is_empty());
    assert!(filter_visible_nodes(&[], &visible).is_empty());
}

#[test]
fn canonical_signing_bytes_is_domain_separated_and_injective() {
    let token_a = SignedBotCapabilityToken {
        token_id: "ab".to_owned(),
        bot_id: BotId("c".to_owned()),
        issuer_node_id: NodeId("node-1".to_owned()),
        visible_nodes: vec![NodeId("node-1".to_owned())],
        allowed_profiles: vec!["p1".to_owned()],
        allowed_mount_ids: vec![],
        issued_at_ms: BASE_NOW_MS,
        expires_at_ms: BASE_NOW_MS + 1_000,
        signature_hex: String::new(),
    };
    let mut token_b = token_a.clone();
    token_b.token_id = "a".to_owned();
    token_b.bot_id = BotId("bc".to_owned());

    let bytes_a = canonical_signing_bytes(&token_a);
    let bytes_b = canonical_signing_bytes(&token_b);
    assert!(bytes_a.starts_with(BOT_CAPABILITY_TOKEN_DOMAIN));
    assert_ne!(bytes_a, bytes_b);
}

#[test]
fn enforces_allowed_mount_ids_signature_and_fail_closed_fence() {
    let mac = TestNode::new("node-mac");
    let win = TestNode::new("node-win");
    win.trust_peer(&mac);

    let bot_id = BotId("bot-mounted".to_owned());
    let mnt_a = MountId("mnt-a".to_owned());
    let mnt_b = MountId("mnt-b".to_owned());
    let mnt_forbidden = MountId("mnt-forbidden".to_owned());

    let token = issue_bot_capability_token_with_mounts(
        &mac.identity,
        bot_id.clone(),
        vec![mac.id(), win.id()],
        vec!["coder".to_owned()],
        vec![mnt_b.clone(), mnt_a.clone(), mnt_b.clone()],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue token with mounts");
    assert_eq!(token.allowed_mount_ids, vec![mnt_a.clone(), mnt_b.clone()]);

    // Authorized mount passes.
    verify_bot_capability_token_with_mount(
        &token,
        &win.trust,
        &win.identity,
        &win.id(),
        Some("coder"),
        Some(&mnt_b),
        BASE_NOW_MS + 100,
    )
    .expect("allowed mount verifies");

    // Unauthorized mount is strictly rejected.
    let err = verify_bot_capability_token_with_mount(
        &token,
        &win.trust,
        &win.identity,
        &win.id(),
        Some("coder"),
        Some(&mnt_forbidden),
        BASE_NOW_MS + 100,
    )
    .expect_err("forbidden mount must fail");
    assert!(matches!(
        err,
        BotTokenError::MountNotAllowed {
            bot_id: ref err_bot,
            target_mount_id: ref err_mount,
        } if err_bot == &bot_id && err_mount == &mnt_forbidden
    ));

    // Tampering allowed_mount_ids (append, clear, reorder) breaks Ed25519 signature.
    let mut appended = token.clone();
    appended.allowed_mount_ids.push(mnt_forbidden.clone());
    let mut cleared = token.clone();
    cleared.allowed_mount_ids.clear();
    let mut reordered = token.clone();
    reordered.allowed_mount_ids.reverse();
    for (label, tampered) in [
        ("append mount", appended),
        ("clear mounts", cleared),
        ("reorder mounts", reordered),
    ] {
        let res = verify_bot_capability_token_with_mount(
            &tampered,
            &win.trust,
            &win.identity,
            &win.id(),
            Some("coder"),
            Some(&mnt_a),
            BASE_NOW_MS + 100,
        );
        assert!(
            matches!(res, Err(BotTokenError::InvalidSignature)),
            "expected InvalidSignature for {label}, got {res:?}"
        );
    }

    // Legacy token without allowed_mount_ids verifies when mount is None,
    // and FAILS CLOSED when a specific mount is requested.
    let legacy = issue_bot_capability_token(
        &mac.identity,
        bot_id.clone(),
        vec![win.id()],
        vec![],
        BASE_NOW_MS,
        ONE_HOUR_MS,
    )
    .expect("issue legacy token");
    let mut raw = serde_json::to_value(&legacy).unwrap();
    raw.as_object_mut().unwrap().remove("allowed_mount_ids");
    let decoded_legacy: SignedBotCapabilityToken = serde_json::from_value(raw).unwrap();
    assert!(decoded_legacy.allowed_mount_ids.is_empty());

    verify_bot_capability_token_with_mount(
        &decoded_legacy,
        &win.trust,
        &win.identity,
        &win.id(),
        None,
        None,
        BASE_NOW_MS + 100,
    )
    .expect("legacy token verifies without mount");

    let denied = verify_bot_capability_token_with_mount(
        &decoded_legacy,
        &win.trust,
        &win.identity,
        &win.id(),
        None,
        Some(&mnt_a),
        BASE_NOW_MS + 100,
    )
    .expect_err("empty allowed_mount_ids must fail closed when mount is requested");
    assert!(matches!(denied, BotTokenError::MountNotAllowed { .. }));
}
