use hitchd_acp::capability_cache::{
    CapabilityCacheGuard, DEFAULT_CAPABILITY_TTL_MS, LaunchProbeInput, build_cached_capability,
    compute_env_fingerprint, degraded_catalog_reason,
};
use hitchd_protocol::{CachedAgentCapability, CapabilityAuthority};
use std::sync::Arc;
use std::thread;

fn probe_input(slot: &str, version: &str, env_pairs: &[(&str, &str)]) -> LaunchProbeInput {
    let owned: Vec<(String, String)> = env_pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    LaunchProbeInput {
        adapter_slot: slot.to_owned(),
        capability_source_version: version.to_owned(),
        env_fingerprint: compute_env_fingerprint(&owned),
    }
}

#[test]
fn degraded_catalog_detection_and_builder() {
    assert_eq!(DEFAULT_CAPABILITY_TTL_MS, 30 * 60 * 1000);

    // has_model_select with empty models is degraded even when modes exist.
    assert_eq!(
        degraded_catalog_reason(&[], &["code".into()], true),
        Some("empty-model-catalog")
    );
    // Both models and modes empty is degraded even without model select.
    assert_eq!(
        degraded_catalog_reason(&[], &[], false),
        Some("empty-capability-catalog")
    );
    // Modes-only catalog without model select is authoritative.
    assert_eq!(degraded_catalog_reason(&[], &["plan".into()], false), None);
    // Non-empty models with model select is authoritative.
    assert_eq!(
        degraded_catalog_reason(&["gpt-5".into()], &[], true),
        None
    );

    let degraded = build_cached_capability("codex", "1.0.0", vec![], vec!["code".into()], true, 100);
    assert_eq!(degraded.authority, CapabilityAuthority::Degraded);
    assert_eq!(
        degraded.stale_reason.as_deref(),
        Some("empty-model-catalog")
    );

    let empty = build_cached_capability("claude", "2.0.0", vec![], vec![], false, 200);
    assert_eq!(empty.authority, CapabilityAuthority::Degraded);
    assert_eq!(
        empty.stale_reason.as_deref(),
        Some("empty-capability-catalog")
    );

    let auth = build_cached_capability(
        "codex",
        "1.0.0",
        vec!["gpt-5".into()],
        vec!["code".into()],
        true,
        300,
    );
    assert_eq!(auth.authority, CapabilityAuthority::Authoritative);
    assert_eq!(auth.stale_reason, None);
}

#[test]
fn env_fingerprint_is_order_independent_and_collision_resistant() {
    let a = compute_env_fingerprint(&[
        ("Z_VAR".into(), "2".into()),
        ("A_VAR".into(), "1".into()),
    ]);
    let b = compute_env_fingerprint(&[
        ("A_VAR".into(), "1".into()),
        ("Z_VAR".into(), "2".into()),
    ]);
    assert_eq!(a, b);

    // Length-prefix encoding prevents concatenation collisions.
    let split_1 = compute_env_fingerprint(&[("a".into(), "bc".into())]);
    let split_2 = compute_env_fingerprint(&[("ab".into(), "c".into())]);
    let split_3 = compute_env_fingerprint(&[("ab".into(), String::new())]);
    let split_4 = compute_env_fingerprint(&[("a".into(), "b".into())]);
    let pair_split = compute_env_fingerprint(&[
        ("a".into(), "b".into()),
        ("c".into(), "d".into()),
    ]);
    let single_merged = compute_env_fingerprint(&[("a".into(), "bcd".into())]);

    assert_ne!(split_1, split_2);
    assert_ne!(split_3, split_4);
    assert_ne!(pair_split, single_merged);
}

#[test]
fn stale_reason_covers_missing_legacy_degraded_restart_env_version_and_ttl() {
    let guard = CapabilityCacheGuard::new();
    let env1 = [("OPENAI_API_KEY", "sk-live-secret-1")];
    let env2 = [("OPENAI_API_KEY", "sk-live-secret-2")];
    let input_v1 = probe_input("codex", "codex-1.2.0", &env1);

    // 1. Missing cache.
    assert_eq!(
        guard.cache_stale_reason(None, &input_v1, 1_000, DEFAULT_CAPABILITY_TTL_MS),
        Some("cache-missing")
    );

    // 2. Legacy row marked Authoritative in SQLite but missing models with has_model_select.
    let legacy_empty_models = CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "codex-1.2.0".into(),
        models: vec![],
        modes: vec!["code".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Authoritative,
        stale_reason: None,
        probed_at_ms: 1_000,
    };
    assert_eq!(
        guard.cache_stale_reason(
            Some(&legacy_empty_models),
            &input_v1,
            1_000,
            DEFAULT_CAPABILITY_TTL_MS,
        ),
        Some("empty-model-catalog")
    );

    // Explicitly Degraded row with non-empty models still triggers degraded-cache.
    let explicitly_degraded = CachedAgentCapability {
        adapter_slot: "codex".into(),
        capability_source_version: "codex-1.2.0".into(),
        models: vec!["gpt-5".into()],
        modes: vec!["code".into()],
        has_model_select: true,
        authority: CapabilityAuthority::Degraded,
        stale_reason: Some("probe-timeout".into()),
        probed_at_ms: 1_000,
    };
    assert_eq!(
        guard.cache_stale_reason(
            Some(&explicitly_degraded),
            &input_v1,
            1_000,
            DEFAULT_CAPABILITY_TTL_MS,
        ),
        Some("degraded-cache")
    );

    // 3. Authoritative cached row on a freshly started daemon (no in-memory attribution yet).
    let auth_v1 = build_cached_capability(
        "codex",
        "codex-1.2.0",
        vec!["gpt-5".into()],
        vec!["code".into()],
        true,
        1_000,
    );
    assert_eq!(
        guard.cache_stale_reason(Some(&auth_v1), &input_v1, 1_500, DEFAULT_CAPABILITY_TTL_MS),
        Some("process-restarted")
    );

    // 4. Version mismatch detected even before checking in-memory attribution.
    let input_v2 = probe_input("codex", "codex-1.3.0", &env1);
    assert_eq!(
        guard.cache_stale_reason(Some(&auth_v1), &input_v2, 1_500, DEFAULT_CAPABILITY_TTL_MS),
        Some("source-version-mismatch")
    );

    // 5. Record authoritative probe -> cache is fresh within TTL (including exact boundary).
    let merge = guard.record_probe_result(&input_v1, auth_v1.clone(), None);
    assert!(merge.should_persist);
    assert!(!merge.kept_authoritative);
    assert!(!merge.probe_failed);
    assert_eq!(merge.entry, auth_v1);
    assert!(guard.has_in_memory_attribution("codex"));

    assert_eq!(
        guard.cache_stale_reason(
            Some(&auth_v1),
            &input_v1,
            1_000 + DEFAULT_CAPABILITY_TTL_MS,
            DEFAULT_CAPABILITY_TTL_MS,
        ),
        None
    );

    // 6. Launch environment change invalidates reuse immediately.
    let input_env2 = probe_input("codex", "codex-1.2.0", &env2);
    assert_eq!(
        guard.cache_stale_reason(
            Some(&auth_v1),
            &input_env2,
            1_500,
            DEFAULT_CAPABILITY_TTL_MS,
        ),
        Some("launch-env-changed")
    );

    // 7. TTL expiration invalidates reuse once elapsed > ttl_ms.
    assert_eq!(
        guard.cache_stale_reason(
            Some(&auth_v1),
            &input_v1,
            1_000 + DEFAULT_CAPABILITY_TTL_MS + 1,
            DEFAULT_CAPABILITY_TTL_MS,
        ),
        Some("ttl-expired")
    );

    // 8. Simulated daemon restart (new guard instance) forces re-probe even inside TTL.
    let restarted_guard = CapabilityCacheGuard::new();
    assert!(!restarted_guard.has_in_memory_attribution("codex"));
    assert_eq!(
        restarted_guard.cache_stale_reason(
            Some(&auth_v1),
            &input_v1,
            1_500,
            DEFAULT_CAPABILITY_TTL_MS,
        ),
        Some("process-restarted")
    );
}

#[test]
fn degraded_probe_preserves_same_version_authoritative_and_allows_cross_version_write() {
    let guard = CapabilityCacheGuard::new();
    let env_orig = [("ANTHROPIC_API_KEY", "sk-ant-orig")];
    let env_new = [("ANTHROPIC_API_KEY", "sk-ant-broken")];
    let input_v1 = probe_input("claude", "claude-2.0.0", &env_orig);

    let auth_v1 = build_cached_capability(
        "claude",
        "claude-2.0.0",
        vec!["claude-sonnet-4".into()],
        vec!["default".into()],
        true,
        10_000,
    );
    let initial = guard.record_probe_result(&input_v1, auth_v1.clone(), None);
    assert!(initial.should_persist);
    assert!(!initial.probe_failed);

    // Same version, degraded probe under changed env: keep existing authoritative row
    // AND do not overwrite the existing in-memory attribution!
    let input_v1_changed_env = probe_input("claude", "claude-2.0.0", &env_new);
    let degraded_v1 = build_cached_capability("claude", "claude-2.0.0", vec![], vec![], true, 20_000);
    let kept = guard.record_probe_result(
        &input_v1_changed_env,
        degraded_v1,
        Some(&auth_v1),
    );
    assert_eq!(kept.entry, auth_v1);
    assert!(kept.kept_authoritative);
    assert!(!kept.should_persist);
    assert!(kept.probe_failed);

    // Original env attribution remained intact; broken env is NOT trusted.
    assert_eq!(
        guard.cache_stale_reason(Some(&auth_v1), &input_v1, 20_000, DEFAULT_CAPABILITY_TTL_MS),
        None
    );
    assert_eq!(
        guard.cache_stale_reason(
            Some(&auth_v1),
            &input_v1_changed_env,
            20_000,
            DEFAULT_CAPABILITY_TTL_MS,
        ),
        Some("launch-env-changed")
    );

    // Cross-version degraded probe: allow persisting degraded record,
    // and clear/avoid trusted in-memory attribution for the slot.
    let input_v2 = probe_input("claude", "claude-2.1.0", &env_orig);
    let degraded_v2 = build_cached_capability("claude", "claude-2.1.0", vec![], vec![], true, 30_000);
    let cross_version = guard.record_probe_result(
        &input_v2,
        degraded_v2.clone(),
        Some(&auth_v1),
    );
    assert_eq!(cross_version.entry, degraded_v2);
    assert!(cross_version.should_persist);
    assert!(!cross_version.kept_authoritative);
    assert!(cross_version.probe_failed);
    assert!(!guard.has_in_memory_attribution("claude"));
    assert_eq!(
        guard.cache_stale_reason(
            Some(&cross_version.entry),
            &input_v2,
            30_000,
            DEFAULT_CAPABILITY_TTL_MS,
        ),
        Some("empty-model-catalog")
    );
}

#[test]
fn persisted_capability_never_contains_env_secrets_or_fingerprint() {
    let guard = CapabilityCacheGuard::new();
    let secret = "sk-super-secret-do-not-persist-987654321";
    let input = probe_input("codex", "codex-1.0.0", &[("OPENAI_API_KEY", secret)]);
    let probed = build_cached_capability(
        "codex",
        "codex-1.0.0",
        vec!["gpt-5".into()],
        vec!["code".into()],
        true,
        5_000,
    );
    let merged = guard.record_probe_result(&input, probed, None);
    let json = serde_json::to_string(&merged.entry).unwrap();

    assert!(!json.contains(secret));
    assert!(!json.contains("OPENAI_API_KEY"));
    assert!(!json.contains("env_fingerprint"));
    let fingerprint_hex: String = input
        .env_fingerprint
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert!(!json.contains(&fingerprint_hex));
}

#[test]
fn guard_is_thread_safe_under_concurrent_reads_and_writes() {
    let guard = Arc::new(CapabilityCacheGuard::new());
    let mut handles = Vec::new();
    for idx in 0..4 {
        let guard = Arc::clone(&guard);
        handles.push(thread::spawn(move || {
            let slot = format!("slot-{idx}");
            let input = probe_input(&slot, "1.0.0", &[("TOKEN", "abc")]);
            let entry = build_cached_capability(
                &slot,
                "1.0.0",
                vec!["model-a".into()],
                vec!["code".into()],
                true,
                1_000,
            );
            let res = guard.record_probe_result(&input, entry.clone(), None);
            assert!(res.should_persist);
            assert_eq!(
                guard.cache_stale_reason(Some(&entry), &input, 2_000, DEFAULT_CAPABILITY_TTL_MS),
                None
            );
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }
    for idx in 0..4 {
        assert!(guard.has_in_memory_attribution(&format!("slot-{idx}")));
    }
}
