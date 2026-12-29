use super::*;
use mesh::{bot_node, pair};
use std::{fs, path::Path};

pub(super) fn init_repo_with_remote(root: &Path, remote_url: Option<&str>, extra_files: &[(&str, &str)]) {
    fs::create_dir_all(root).unwrap();
    let repo = git2::Repository::init(root).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    if let Some(url) = remote_url {
        repo.remote("origin", url).unwrap();
    }
    fs::write(
        root.join("README.md"),
        "# Hitch Takeover Test\nMulti-device project overview.\n",
    )
    .unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("README.md")).unwrap();
    for (rel, body) in extra_files {
        let full = root.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&full, body).unwrap();
        index.add_path(Path::new(rel)).unwrap();
    }
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = git2::Signature::now("Hitch Test", "test@hitch.invalid").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "feat: bootstrap repo", &tree, &[])
        .unwrap();
}

pub(super) async fn wait_until<F, Fut>(mut check: F)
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
    .expect("timed out waiting for mesh replication");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dual_node_mesh_inspect_auto_merge_takeover_and_idempotency() {
    let a = bot_node().await;
    let b = bot_node().await;
    let mut ws = a.connect().await;
    pair(&mut ws, &b).await;

    // Create bot hosted on node A initially only able to see node A (NOT node B).
    let bot_id = BotId("bot-takeover-owner".into());
    call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": bot_id,
            "name": "Hitch Owner Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node],
            "default_profile": "codex-default"
        }),
    )
    .await;

    // Create two checkouts on node A and node B with DIFFERENT raw remote URLs that normalize identically.
    let repo_a = a.dir.path().join("work-hitch-a");
    let repo_b = b.dir.path().join("work-hitch-b");
    init_repo_with_remote(
        &repo_a,
        Some("git@github.com:AcmeOrg/HitchRepo.git"),
        &[
            ("AGENTS.md", "# Agent Rules\nAlways run cargo test.\n"),
            ("Cargo.toml", "[workspace]\nmembers = [\"crates/a\"]\n"),
        ],
    );
    init_repo_with_remote(
        &repo_b,
        Some("https://bot:ghp_SecretToken1234567890@github.com/acmeorg/hitchrepo/"),
        &[(
            "package.json",
            r#"{"name":"hitch-ui","packageManager":"pnpm@10.0.0","scripts":{"verify":"echo ok","typecheck":"tsc --noEmit"}}"#,
        )],
    );
    // Drop a .env file on remote node B to prove Mesh inspect never leaks remote secrets.
    fs::write(repo_b.join(".env"), "API_KEY=REMOTE_ENV_SECRET_999\n").unwrap();

    // 1. Inspect local node A and remote node B via Mesh.
    let node_a_id = NodeId(a.node.clone());
    let node_b_id = NodeId(b.node.clone());
    let summary_a = a
        .state
        .inspect_candidate_on_node(None, repo_a.to_str().unwrap())
        .await
        .unwrap();
    let summary_b = a
        .state
        .inspect_candidate_on_node(Some(&node_b_id), repo_b.to_str().unwrap())
        .await
        .unwrap();

    assert_eq!(summary_a.node_id, node_a_id);
    assert_eq!(summary_b.node_id, node_b_id);
    assert_eq!(
        summary_a.git_remote_normalized.as_deref(),
        Some("github.com/acmeorg/hitchrepo")
    );
    assert_eq!(
        summary_b.git_remote_normalized,
        summary_a.git_remote_normalized
    );
    let raw_b = summary_b.to_json_string().unwrap();
    assert!(raw_b.len() <= WORKSPACE_INSPECTION_MAX_JSON_BYTES);
    assert!(!raw_b.contains("REMOTE_ENV_SECRET_999"));
    assert!(!raw_b.contains("ghp_SecretToken1234567890"));

    // 2. Build takeover plan draft -> auto-merges into 1 Project with 2 targets; zero side effects before execution!
    let plan = a
        .state
        .build_takeover_plan_draft(&bot_id, &[summary_a.clone(), summary_b.clone()], None)
        .unwrap();
    assert_eq!(plan.merge_strategy, "same_git_remote");
    assert_eq!(plan.targets.len(), 2);
    assert_eq!(
        plan.git_remote_normalized.as_deref(),
        Some("github.com/acmeorg/hitchrepo")
    );
    assert_eq!(plan.conventions_path.as_deref(), Some("AGENTS.md"));
    assert!(
        plan.verify_commands
            .iter()
            .any(|c| c == "cargo test --workspace")
    );
    assert!(plan.verify_commands.iter().any(|c| c == "pnpm verify"));
    assert!(!plan.memory_facts.is_empty());
    assert!(plan.repo_overview_md.contains("github.com/acmeorg/hitchrepo"));

    // Verify pre-approval boundary: bot.visible_nodes and projects are NOT modified yet!
    let bot_before = a.state.bots().get_bot(&bot_id).unwrap().unwrap();
    assert_eq!(bot_before.visible_nodes, vec![node_a_id.clone()]);
    assert!(a.hub.storage.list_projects().unwrap().is_empty());

    // The owner of B must approve the mount before A can commit either binding.
    let pending = a.state.execute_takeover_plan(&plan).await.unwrap_err();
    assert_eq!(pending.code, 409);
    assert_eq!(pending.message, "pending_remote_approval");
    assert!(a.hub.storage.list_projects().unwrap().is_empty());
    assert!(b.hub.storage.list_mounts(None).unwrap().is_empty());
    let proposals = b.hub.storage.pending_proposals().unwrap();
    assert_eq!(proposals.len(), 1);
    let proposal = json!(proposals[0]);
    assert_eq!(proposal["kind"], "takeover_confirm");
    assert_eq!(
        proposal["proposal_id"],
        pending.data.unwrap()["remote_proposal_id"]
    );
    let mut target = b.connect().await;
    let params = json!({"proposal_id":proposal["proposal_id"],"action":"approve"});
    let approved = call(&mut target, "inbox.resolve_proposal", params.clone()).await;
    assert_eq!(approved["result"]["status"], "approved", "{approved}");
    let replay = call(&mut target, "inbox.resolve_proposal", params).await;
    assert_eq!(replay["result"]["already_resolved"], true);
    let peer_mounts = b.hub.storage.list_mounts(None).unwrap();
    assert_eq!(peer_mounts.len(), 1);
    assert!(peer_mounts[0].setup_commands.is_empty());
    assert_eq!(
        peer_mounts[0].verify_commands,
        summary_b.suggested_verify_commands
    );
    assert!(
        b.hub.storage.list_projects().unwrap()[0]
            .verify_commands
            .is_empty()
    );
    wait_until(|| async { a.hub.storage.list_mounts(None).unwrap() == peer_mounts }).await;

    // 3. Execute takeover plan atomically.
    let receipt1 = a.state.execute_takeover_plan(&plan).await.unwrap();
    assert_eq!(receipt1.mounts.len(), 2);
    assert_eq!(receipt1.bindings.len(), 2);
    assert_eq!(receipt1.takeover.role, "owner");
    assert!(receipt1.takeover.active);
    assert!(receipt1.visible_nodes.contains(&node_a_id));
    assert!(receipt1.visible_nodes.contains(&node_b_id));
    assert!(!receipt1.memory_facts_added.is_empty());
    assert!(receipt1.repo_overview_written);
    assert!(receipt1.mind_updated);

    // Verify DB state: 1 project, 2 mounts, 2 bindings, 1 owner takeover, expanded visible_nodes.
    let projects = a.hub.storage.list_projects().unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].project_id, receipt1.project.project_id);
    let bindings = a.hub.storage.list_bot_device_bindings(&bot_id).unwrap();
    assert_eq!(bindings.len(), 2);
    assert!(bindings.iter().any(|x| x.node_id == node_a_id));
    assert!(bindings.iter().any(|x| x.node_id == node_b_id));
    let bot_after = a.state.bots().get_bot(&bot_id).unwrap().unwrap();
    assert!(bot_after.visible_nodes.contains(&node_b_id));

    // Verify mind written and committed to Git history.
    let mind_docs = a.state.bots().get_mind(&bot_id).unwrap();
    assert!(mind_docs.memory_md.contains("github.com/acmeorg/hitchrepo"));
    let history1 = a.state.bots().mind_history(&bot_id, Some(20)).unwrap();
    assert!(!history1.commits.is_empty());

    // Verify OpLog replicated project, bot, bindings, and takeover to peer node B.
    let project_id = receipt1.project.project_id.clone();
    wait_until(|| async {
        let has_proj = b.hub.storage.get_project(&project_id).unwrap().is_some();
        let b_bindings = b.hub.storage.list_bot_device_bindings(&bot_id).unwrap();
        let b_takeovers = b
            .hub
            .storage
            .list_project_takeovers(Some(&project_id), Some(&bot_id))
            .unwrap();
        let b_bot = b.hub.storage.get_bot(&bot_id).unwrap();
        has_proj
            && b_bindings.len() == 2
            && b_takeovers.iter().any(|t| t.active && t.role == "owner")
            && b_bot.is_some_and(|bot| bot.visible_nodes.contains(&node_b_id))
    })
    .await;

    // 4. Re-executing the exact same TakeoverPlanDraft MUST be strictly idempotent!
    let memory_before_second = a.state.bots().get_mind(&bot_id).unwrap().memory_md;
    let commits_before_second = a
        .state
        .bots()
        .mind_history(&bot_id, Some(50))
        .unwrap()
        .commits
        .len();

    let receipt2 = a.state.execute_takeover_plan(&plan).await.unwrap();
    assert_eq!(receipt2.project.project_id, receipt1.project.project_id);
    assert_eq!(receipt2.mounts.len(), 2);
    assert_eq!(receipt2.bindings.len(), 2);
    assert_eq!(
        receipt2.bindings[0].binding_id,
        receipt1.bindings[0].binding_id
    );
    assert_eq!(
        receipt2.bindings[1].binding_id,
        receipt1.bindings[1].binding_id
    );
    assert_eq!(receipt2.takeover.takeover_id, receipt1.takeover.takeover_id);
    assert!(receipt2.memory_facts_added.is_empty());
    assert!(!receipt2.repo_overview_written);
    assert!(!receipt2.mind_updated);

    assert_eq!(a.hub.storage.list_projects().unwrap().len(), 1);
    assert_eq!(
        a.hub.storage.list_bot_device_bindings(&bot_id).unwrap().len(),
        2
    );
    assert_eq!(
        a.state.bots().get_mind(&bot_id).unwrap().memory_md,
        memory_before_second
    );
    assert_eq!(
        a.state
            .bots()
            .mind_history(&bot_id, Some(50))
            .unwrap()
            .commits
            .len(),
        commits_before_second
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn different_or_missing_remotes_avoid_accidental_merge_and_secrets_block_execution() {
    let a = bot_node().await;
    let mut ws = a.connect().await;

    let bot_id = BotId("bot-guard-test".into());
    call(
        &mut ws,
        "bot.upsert",
        json!({
            "bot_id": bot_id,
            "name": "Guard Bot",
            "host_node_id": a.node,
            "visible_nodes": [a.node],
            "default_profile": "codex-default"
        }),
    )
    .await;

    let repo_alpha = a.dir.path().join("alpha");
    let repo_beta = a.dir.path().join("beta");
    let dir_plain = a.dir.path().join("plain-dir");
    init_repo_with_remote(&repo_alpha, Some("git@github.com:org/alpha.git"), &[]);
    init_repo_with_remote(&repo_beta, Some("git@github.com:org/beta.git"), &[]);
    fs::create_dir_all(&dir_plain).unwrap();
    fs::write(dir_plain.join("README.md"), "# Plain Dir\n").unwrap();

    let s_alpha = a
        .state
        .inspect_candidate_on_node(None, repo_alpha.to_str().unwrap())
        .await
        .unwrap();
    let s_beta = a
        .state
        .inspect_candidate_on_node(None, repo_beta.to_str().unwrap())
        .await
        .unwrap();
    let s_plain = a
        .state
        .inspect_candidate_on_node(None, dir_plain.to_str().unwrap())
        .await
        .unwrap();

    // Direct build_takeover_plan_draft refuses silent cross-repo mis-merge!
    let err = a
        .state
        .build_takeover_plan_draft(&bot_id, &[s_alpha.clone(), s_beta.clone()], None)
        .unwrap_err();
    assert_eq!(err.code, 409);

    // Grouping splits conflicting remotes & remote-less directories into 3 distinct drafts.
    let drafts = a
        .state
        .group_inspections_into_takeover_plans(&bot_id, &[s_alpha.clone(), s_beta, s_plain])
        .unwrap();
    assert_eq!(drafts.len(), 3);
    assert!(drafts.iter().all(|d| d.targets.len() == 1));
    assert!(drafts.iter().any(|d| d.merge_strategy == "no_git_remote" && !d.warnings.is_empty()));

    // Residual secret in a crafted TakeoverPlanDraft must fail cleanly with zero partial DB state!
    let mut poisoned = a
        .state
        .build_takeover_plan_draft(&bot_id, &[s_alpha], None)
        .unwrap();
    poisoned
        .repo_overview_md
        .push_str("\nleaked key: sk-ResidualSecret1234567890\n");

    let secret_err = a.state.execute_takeover_plan(&poisoned).await.unwrap_err();
    assert_eq!(secret_err.code, 400);
    assert!(
        a.hub.storage.list_projects().unwrap().is_empty(),
        "SecretDetected must prevent partial project persistence"
    );
    assert!(
        a.hub
            .storage
            .list_bot_device_bindings(&bot_id)
            .unwrap()
            .is_empty(),
        "SecretDetected must prevent partial binding persistence"
    );
}
