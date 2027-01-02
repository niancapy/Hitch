use git2::{Repository, Signature};
use hitchd_protocol::{NodeId, WORKSPACE_INSPECTION_MAX_JSON_BYTES, WorkspaceInspectionSummary};
use hitchd_storage::SecretRedactor;
use hitchd_workspace::inspect::{
    current_platform_tag, inspect_candidate, is_sensitive_filename, normalize_git_remote,
};
use std::fs;
use std::path::Path;

fn create_symlink_file(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link).is_ok()
    }
}

fn create_symlink_dir(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        // Exercise NTFS junctions even when Developer Mode allows symlinks.
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        cmd.status().is_ok_and(|s| s.success())
    }
}

fn commit_file(repo: &Repository, rel: &str, content: &str, message: &str) {
    let workdir = repo.workdir().unwrap();
    let full = workdir.join(rel);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&full, content).unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new(rel)).unwrap();
    index.write().unwrap();
    let tree_id = index.write_tree().unwrap();
    let tree = repo.find_tree(tree_id).unwrap();
    let sig = Signature::now("Hitch Tester", "tester@hitch.invalid").unwrap();
    let parent = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    let parents: Vec<&git2::Commit<'_>> = parent.iter().collect();
    repo.commit(Some("HEAD"), &sig, &sig, message, &tree, &parents)
        .unwrap();
}

#[test]
fn normalize_git_remote_handles_ssh_https_credentials_case_and_suffix() {
    let cases = [
        ("git@github.com:Org/Repo.git", Some("github.com/org/repo")),
        (
            "ssh://git@github.com/org/repo.git",
            Some("github.com/org/repo"),
        ),
        (
            "ssh://git@github.com:22/Org/Repo.git",
            Some("github.com/org/repo"),
        ),
        (
            "https://user:pass@github.com/Org/Repo.git",
            Some("github.com/org/repo"),
        ),
        (
            "https://oauth2:ghp_SuperSecretToken999999@github.com/Org/Repo.git",
            Some("github.com/org/repo"),
        ),
        (
            "https://github.com/Org/Repo/",
            Some("github.com/org/repo"),
        ),
        (
            "http://github.com/Org/Repo///?token=secret#frag",
            Some("github.com/org/repo"),
        ),
        (
            "git://GitHub.COM/Org/Repo.git",
            Some("github.com/org/repo"),
        ),
        (
            "ssh://git@gitlab.internal:2222/Team/SubGroup/Service.git",
            Some("gitlab.internal:2222/team/subgroup/service"),
        ),
        ("   ", None),
        ("/local/path/only", None),
        ("C:\\work\\repo", None),
    ];
    for (raw, expected) in cases {
        let actual = normalize_git_remote(raw);
        assert_eq!(actual.as_deref(), expected, "failed for raw={raw:?}");
        if let Some(norm) = actual {
            assert!(!norm.contains("pass"));
            assert!(!norm.contains("ghp_"));
            assert!(!norm.contains("secret"));
            assert!(!norm.contains("oauth2"));
        }
    }
}

#[test]
fn inspect_filters_env_alias() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join(".envrc"), "ENV_ALIAS_MARKER").unwrap();
    assert!(create_symlink_file(
        &root.join(".envrc"),
        &root.join("README.md")
    ));
    let summary =
        inspect_candidate(&NodeId("local".into()), root, &SecretRedactor::default()).unwrap();
    let json = summary.to_json_string().unwrap();
    for leak in [".envrc", "README.md", "ENV_ALIAS_MARKER"] {
        assert!(!json.contains(leak), "{leak}");
    }
}

#[test]
fn inspect_rejects_external_dot_git_directory_link() {
    let dir = tempfile::tempdir().unwrap();
    let repo = Repository::init(dir.path().join("other")).unwrap();
    repo.remote("origin", "https://github.com/other/project")
        .unwrap();
    commit_file(&repo, "file", "external", "external history");
    let root = dir.path().join("checkout");
    fs::create_dir(&root).unwrap();
    assert!(create_symlink_dir(
        &dir.path().join("other").join(".git"),
        &root.join(".git")
    ));
    let summary =
        inspect_candidate(&NodeId("local".into()), &root, &SecretRedactor::default()).unwrap();
    assert!(summary.git_remote_normalized.is_none());
    assert!(summary.git_branch.is_none());
    assert!(
        !summary
            .to_json_string()
            .unwrap()
            .contains("external history")
    );
}

#[test]
fn sensitive_filename_blacklist_is_case_insensitive_and_strict() {
    for blocked in [
        ".env",
        ".ENV",
        ".env.local",
        ".env.production",
        ".envrc",
        ".env-local",
        ".ENV_prod",
        "id_ecdsa",
        "id_dsa",
        "putty.ppk",
        "signing.jks",
        "app.keystore",
        "server.pem",
        "TLS.KEY",
        "cert.p12",
        "bundle.pfx",
        "id_rsa",
        "id_rsa.pub",
        "id_ed25519",
        "ID_ED25519_deploy",
        "credentials.json",
        "Credentials",
        "my_secret_notes.md",
        "api_token.txt",
        "auth.json",
        ".npmrc",
        ".pypirc",
        ".netrc",
        ".git-credentials",
        "kubeconfig",
    ] {
        assert!(is_sensitive_filename(blocked), "must block {blocked}");
    }
    for allowed in [
        "AGENTS.md",
        "CLAUDE.md",
        "README.md",
        "ARCHITECTURE.md",
        "Cargo.toml",
        "package.json",
        "pyproject.toml",
        "go.mod",
        "Makefile",
        "src",
    ] {
        assert!(!is_sensitive_filename(allowed), "must allow {allowed}");
    }
}

#[test]
fn inspect_candidate_enforces_security_redlines_and_16kib_utf8_budget() {
    let outer = tempfile::tempdir().unwrap();
    let outside_secret_dir = outer.path().join("outside-secrets");
    fs::create_dir_all(&outside_secret_dir).unwrap();
    let outside_secret_file = outside_secret_dir.join("escape-secret.txt");
    fs::write(&outside_secret_file, "OUTSIDE_ESCAPE_SECRET_PAYLOAD_999").unwrap();

    let repo_dir = outer.path().join("project-repo");
    fs::create_dir_all(&repo_dir).unwrap();
    let repo = Repository::init(&repo_dir).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    repo.remote(
        "origin",
        "https://ci-user:ghp_RemoteUrlSecretToken123456@github.com/AcmeOrg/HitchDemo.git",
    )
    .unwrap();

    // Sensitive files that must NEVER be read or leaked.
    fs::write(repo_dir.join(".env"), "DB_PASS=ENV_FILE_SECRET_VALUE_AAA\n").unwrap();
    fs::write(
        repo_dir.join(".env.production"),
        "PROD_KEY=ENV_PROD_SECRET_BBB\n",
    )
    .unwrap();
    fs::write(
        repo_dir.join("id_rsa"),
        "-----BEGIN OPENSSH PRIVATE KEY-----\nID_RSA_SECRET_CCC\n-----END OPENSSH PRIVATE KEY-----\n",
    )
    .unwrap();
    fs::write(repo_dir.join("server.pem"), "PEM_SECRET_DDD\n").unwrap();
    fs::write(repo_dir.join("auth.json"), "{\"token\":\"AUTH_SECRET_EEE\"}").unwrap();
    fs::write(repo_dir.join(".npmrc"), "//registry/:_authToken=NPM_SECRET_FFF").unwrap();

    // Attempt symlink escapes out of canonical_root.
    let linked_escape_dir = create_symlink_dir(&outside_secret_dir, &repo_dir.join("escaped_dir"));
    let linked_escape_doc = create_symlink_file(&outside_secret_file, &repo_dir.join("AGENTS.md"));
    let linked_env_alias = create_symlink_file(&repo_dir.join(".env"), &repo_dir.join("CLAUDE.md"));

    // Write valid manifests + huge 100 KiB Chinese README containing an embedded API key.
    let mut huge_readme = String::from("# Hitch 演示项目\n\n配置说明包含 sk-EmbeddedLeakKey1234567890 测试。\n");
    while huge_readme.len() < 105_000 {
        huge_readme.push_str("这是一个超长中文文档段落用于验证十六千字节截断边界不会切坏字符。\n");
    }
    commit_file(&repo, "README.md", &huge_readme, "docs: add huge readme with sk-CommitLeak1234567890");
    commit_file(
        &repo,
        "Cargo.toml",
        "[workspace]\nmembers = [\"crates/app\"]\n",
        "chore: add workspace Cargo.toml",
    );
    commit_file(
        &repo,
        "package.json",
        r#"{"name":"hitch-demo","packageManager":"pnpm@10.0.0","scripts":{"verify":"echo ok","typecheck":"tsc --noEmit","test":"vitest"}}"#,
        "chore: add package.json",
    );
    commit_file(
        &repo,
        "Makefile",
        "verify:\n\techo verify\ntest:\n\techo test\n",
        "chore: add Makefile",
    );
    for idx in 0..18 {
        commit_file(
            &repo,
            "CHANGELOG.md",
            &format!("entry {idx}\n"),
            &format!("chore: commit #{idx}"),
        );
    }

    let redactor = SecretRedactor::default();
    redactor.register_secret("REGISTERED_LITERAL_SECRET_ZZZ");
    let node_id = NodeId("node-win-01".into());
    let summary = inspect_candidate(&node_id, &repo_dir, &redactor).unwrap();

    assert_eq!(summary.node_id, node_id);
    assert_eq!(summary.platform_tag, current_platform_tag());
    assert!(!summary.platform_tag.is_empty());
    assert_eq!(
        summary.git_remote_normalized.as_deref(),
        Some("github.com/acmeorg/hitchdemo")
    );
    assert!(summary.git_branch.is_some());
    assert!(summary.recent_commits.len() <= 15);
    assert!(!summary.recent_commits.is_empty());
    assert!(summary.truncated, "100 KiB README must trigger truncation");

    // Serialize and verify hard 16 KiB UTF-8 cap + round-trip.
    let json = summary.to_json_string().unwrap();
    assert!(
        json.len() <= WORKSPACE_INSPECTION_MAX_JSON_BYTES,
        "serialized JSON length {} exceeded {}",
        json.len(),
        WORKSPACE_INSPECTION_MAX_JSON_BYTES
    );
    assert_eq!(
        WorkspaceInspectionSummary::from_json_str(&json).unwrap(),
        summary
    );

    // Zero secret leakage across the entire JSON payload.
    for forbidden in [
        "ENV_FILE_SECRET_VALUE_AAA",
        "ENV_PROD_SECRET_BBB",
        "ID_RSA_SECRET_CCC",
        "PEM_SECRET_DDD",
        "AUTH_SECRET_EEE",
        "NPM_SECRET_FFF",
        "OUTSIDE_ESCAPE_SECRET_PAYLOAD_999",
        "ghp_RemoteUrlSecretToken123456",
        "sk-EmbeddedLeakKey1234567890",
        "sk-CommitLeak1234567890",
    ] {
        assert!(
            !json.contains(forbidden),
            "forbidden secret {forbidden:?} leaked into inspection JSON"
        );
    }

    if linked_escape_dir {
        assert!(
            !summary
                .top_level_entries
                .iter()
                .any(|e| e.trim_end_matches('/') == "escaped_dir"),
            "escaping symlink dir must be skipped from top_level_entries"
        );
    }
    if linked_escape_doc {
        assert!(
            !summary.doc_excerpts.iter().any(|d| d.path == "AGENTS.md"),
            "escaping AGENTS.md symlink must not be read"
        );
    }
    if linked_env_alias {
        assert!(
            !summary.doc_excerpts.iter().any(|d| d.path == "CLAUDE.md"),
            "symlink aliasing .env must not be read"
        );
    }

    // Heuristic verify commands inferred statically.
    assert!(
        summary
            .suggested_verify_commands
            .iter()
            .any(|c| c == "cargo test --workspace"),
        "expected cargo test --workspace in {:?}",
        summary.suggested_verify_commands
    );
    assert!(
        summary
            .suggested_verify_commands
            .iter()
            .any(|c| c == "pnpm verify"),
        "expected pnpm verify in {:?}",
        summary.suggested_verify_commands
    );
    assert!(
        summary
            .suggested_verify_commands
            .iter()
            .any(|c| c == "make verify"),
        "expected make verify in {:?}",
        summary.suggested_verify_commands
    );
}

#[test]
fn inspect_candidate_rejects_missing_or_non_directory_paths() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("plain.txt");
    fs::write(&file, "hello").unwrap();
    let redactor = SecretRedactor::default();
    let node_id = NodeId("node-local".into());

    assert!(inspect_candidate(&node_id, &dir.path().join("does-not-exist"), &redactor).is_err());
    assert!(inspect_candidate(&node_id, &file, &redactor).is_err());
}

#[test]
fn workspace_preview_bounds_directory_pages_and_file_prefixes() {
    use hitchd_protocol::{MountId, WorkspaceListDirParams, WorkspaceReadFileParams};
    use hitchd_workspace::preview::{list_dir, read_file};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    for i in (0..1001).rev() {
        fs::write(root.join(format!("{i:04}")), []).unwrap();
    }
    let mount = MountId("m".into());
    for (limit, expected) in [(None, 500), (Some(5000), 1000)] {
        let page = list_dir(
            &root,
            WorkspaceListDirParams {
                mount_id: mount.clone(),
                target_node_id: None,
                relative_path: None,
                include_ignored: None,
                limit,
            },
        )
        .unwrap();
        assert_eq!(page.entries.len(), expected);
        assert_eq!(page.entries[0].name, "0000");
        assert_eq!(
            page.entries[expected - 1].name,
            format!("{:04}", expected - 1)
        );
        assert!(page.truncated);
    }
    fs::write(root.join("large"), "界".repeat(100000)).unwrap();
    for (max_bytes, expected) in [(None, 65535), (Some(u32::MAX), 262143)] {
        let result = read_file(
            &root,
            WorkspaceReadFileParams {
                mount_id: mount.clone(),
                target_node_id: None,
                relative_path: "large".into(),
                max_bytes,
            },
            &SecretRedactor::default(),
        )
        .unwrap();
        assert_eq!(result.content.len(), expected);
        assert_eq!(result.size_bytes, 300000);
        assert!(result.truncated && !result.is_binary);
    }
}

#[test]
fn preview_hides_url_userinfo_at_every_byte_boundary() {
    assert_safe_prefixes("https://!!!:!!!@example.org/path");
    assert_safe_prefixes("https://!!'!:!!)!!@example.org/path");
}

#[test]
fn preview_hides_quoted_credentials_at_every_byte_boundary() {
    assert_safe_prefixes("password = \"!!! !!!\"");
    assert_safe_prefixes("'access_token': '!!! 界!!!'");
    assert_safe_prefixes(r#"password = "!!! \"!!!\" !!!""#);
}

#[test]
fn preview_preserves_non_secret_escapes_and_complete_hosts() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let plain = r#"print(\"ok\", \'ok\', \\) https://example.org/path"#;
    fs::write(root.join("test"), format!("{plain} more")).unwrap();
    let (content, _, truncated) = hitchd_workspace::preview::read_text_prefix(
        &root,
        "test",
        plain.len() as u32,
        &SecretRedactor::default(),
    )
    .unwrap();
    assert!(truncated);
    assert_eq!(content.as_deref(), Some(plain));
}

fn assert_safe_prefixes(value: &str) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let input = format!("keep {value} end");
    fs::write(root.join("test"), &input).unwrap();
    let redactor = SecretRedactor::default();
    for limit in 5..input.len() {
        let (content, _, truncated) =
            hitchd_workspace::preview::read_text_prefix(&root, "test", limit as u32, &redactor)
                .unwrap();
        let content = content.unwrap();
        assert!(truncated && content.len() <= limit);
        assert!(content.starts_with("keep "));
        assert!(!content.contains('!'), "credential leaked at byte {limit}");
    }
}
