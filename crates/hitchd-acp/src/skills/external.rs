mod dir;
use super::*;
use crate::{config::ConfigError, registry::NodeAgentRegistry};
use dir::Dir;
use hitchd_protocol::{
    ExternalSkillState as State, ExternalSkillStatus, ExternalSkillTarget as Target,
    ExternalSkillTargetStatus, NodeId, NodeSkillsResult,
};
use serde::Deserialize;
use std::{env, io::Read, path::Component};

#[derive(Clone, Copy, PartialEq)]
pub enum SkillOperation {
    Status,
    Install,
    Uninstall,
    Refresh,
}

const ALL: [Target; 5] = [
    Target::Shared,
    Target::Codex,
    Target::Claude,
    Target::Omp,
    Target::Antigravity,
];
const MANIFEST: &str = ".hitch-skill.json";
const BODY: &str = "SKILL.md";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    name: String,
    version: String,
    sha256: String,
}

impl NodeAgentRegistry {
    pub fn external_skills(
        &self,
        op: SkillOperation,
        expected: Option<u64>,
        targets: Option<Vec<Target>>,
    ) -> Result<NodeSkillsResult, ConfigError> {
        let _writer = self.writer.lock().expect("settings writer poisoned");
        let cfg = self.config();
        if let Some(expected) = expected
            && expected != cfg.config_revision
        {
            return Err(ConfigError::RevisionConflict {
                expected,
                actual: cfg.config_revision,
            });
        }
        let selected = targets
            .as_deref()
            .unwrap_or(&cfg.external_skill_sync.targets);
        let targets = ALL
            .into_iter()
            .filter(|_| op != SkillOperation::Refresh || cfg.external_skill_sync.enabled)
            .filter(|t| op == SkillOperation::Status || selected.contains(t))
            .map(|t| sync_target(t, op))
            .collect();
        Ok(NodeSkillsResult {
            node_id: NodeId(cfg.node_id.clone()),
            config_revision: cfg.config_revision,
            targets,
        })
    }
}

fn sync_target(target: Target, op: SkillOperation) -> ExternalSkillTargetStatus {
    let codex = env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let path = match target {
        Target::Shared => "~/.agents/skills",
        Target::Codex if codex.is_some() => "$CODEX_HOME/skills",
        Target::Codex => "~/.codex/skills",
        Target::Claude => "~/.claude/skills",
        Target::Omp => "~/.omp/agent/skills",
        Target::Antigravity => "~/.gemini/config/skills",
    };
    let root = resolve(path, codex, op == SkillOperation::Install);
    let skills: Vec<_> = SKILLS
        .iter()
        .map(|s| {
            let (status, managed_version) = match &root {
                Ok(root) => sync_skill(root, s, op).unwrap_or_else(|e| (failure(e), None)),
                Err(status) => (*status, None),
            };
            ExternalSkillStatus {
                name: s.name.into(),
                status,
                managed_version,
            }
        })
        .collect();
    let status = [
        State::Error,
        State::Unsupported,
        State::Conflict,
        State::Modified,
        State::Outdated,
        State::Absent,
        State::Installed,
    ]
    .into_iter()
    .find(|v| skills.iter().any(|s| s.status == *v))
    .unwrap();
    ExternalSkillTargetStatus {
        target,
        path: path.into(),
        status,
        skills,
    }
}

fn failure(e: io::Error) -> State {
    match e.kind() {
        io::ErrorKind::NotFound => State::Absent,
        io::ErrorKind::AlreadyExists
        | io::ErrorKind::PermissionDenied
        | io::ErrorKind::NotADirectory => State::Conflict,
        _ => State::Error,
    }
}

fn resolve(label: &str, codex: Option<PathBuf>, create: bool) -> Result<Dir, State> {
    let home = env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or(State::Unsupported)?;
    let path = if let Some(name) = label.strip_prefix("~/") {
        home.join(name)
    } else {
        codex
            .filter(|p| p.is_absolute())
            .ok_or(State::Conflict)?
            .join("skills")
    };
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir) || c.as_os_str().eq_ignore_ascii_case(".pi"))
    {
        return Err(State::Conflict);
    }
    let base = if path.starts_with(&home) {
        home.as_path()
    } else {
        path.ancestors().last().ok_or(State::Conflict)?
    };
    let mut dir = Dir::root(base.canonicalize().map_err(failure)?).map_err(failure)?;
    for part in path
        .strip_prefix(base)
        .map_err(|_| State::Conflict)?
        .components()
    {
        let Component::Normal(name) = part else {
            return Err(State::Conflict);
        };
        let name = Path::new(name);
        // Read-only volumes may reject mkdirat even for an existing ancestor.
        dir = match dir.child(name, false) {
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => dir.child(name, true),
            result => result,
        }
        .map_err(failure)?
        .0;
    }
    Ok(dir)
}

fn sync_skill(root: &Dir, s: &Skill, op: SkillOperation) -> io::Result<(State, Option<String>)> {
    let (dir, fresh) = root.child(Path::new(s.name), op == SkillOperation::Install)?;
    if !fresh {
        let Some(old) = dir
            .read(MANIFEST)
            .ok()
            .and_then(|v| serde_json::from_slice::<Manifest>(&v).ok())
            .filter(|m| m.name == s.name && !m.version.is_empty() && m.sha256.len() == 64)
        else {
            return Ok((State::Conflict, None));
        };
        let content = match dir.read(BODY) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Ok((State::Modified, Some(old.version)));
            }
            result => result?,
        };
        if sha256_hex(&content) != old.sha256 {
            return Ok((State::Modified, Some(old.version)));
        }
        if op == SkillOperation::Uninstall {
            dir.remove(BODY, false)?;
            dir.remove(MANIFEST, false)?;
            if let Err(e) = root.remove(s.name, true)
                && e.kind() != io::ErrorKind::DirectoryNotEmpty
            {
                return Err(e);
            }
            return Ok((State::Absent, None));
        }
        if s.sha256 == old.sha256 && old.version == env!("CARGO_PKG_VERSION") {
            return Ok((State::Installed, Some(old.version)));
        }
        if op == SkillOperation::Status {
            return Ok((State::Outdated, Some(old.version)));
        }
    }
    let managed = Manifest {
        name: s.name.into(),
        version: env!("CARGO_PKG_VERSION").into(),
        sha256: s.sha256.clone(),
    };
    dir.publish(BODY, s.content.as_bytes(), fresh)?;
    dir.publish(MANIFEST, &serde_json::to_vec(&managed)?, fresh)?;
    Ok((State::Installed, Some(managed.version)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use SkillOperation::*;

    #[cfg(unix)]
    #[test]
    fn codex_home_outside_home_traverses_read_only_ancestors() {
        use std::os::unix::fs::PermissionsExt;
        let base = tempfile::tempdir().unwrap();
        let parent = base.path().canonicalize().unwrap().join("read-only");
        let codex = parent.join("codex");
        fs::create_dir_all(&codex).unwrap();
        let skill = get("hitch-cli").unwrap();
        let file = codex.join("skills/hitch-cli/SKILL.md");
        let sync = |op| {
            resolve("$CODEX_HOME/skills", Some(codex.clone()), op == Install)
                .and_then(|root| sync_skill(&root, skill, op).map_err(failure))
                .map(|(state, _)| state)
        };
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o555)).unwrap();
        dir::MKDIR_PATHS.take();
        let installed = sync(Install);
        let content = fs::read_to_string(&file);
        let removed = sync(Uninstall);
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(installed, Ok(State::Installed));
        assert_eq!(content.unwrap(), skill.content);
        assert_eq!(removed, Ok(State::Absent));
        // Some filesystems return EEXIST even for mkdirat on a read-only volume.
        assert!(dir::MKDIR_PATHS.take() == [codex.join("skills"), codex.join("skills/hitch-cli")]);
        assert!(!file.exists());
    }

    #[test]
    fn rejects_codex_redirects_before_creating_directories() {
        let base = tempfile::tempdir().unwrap();
        for path in [
            base.path().join("../escape"),
            base.path().join(".pi/agent"),
            PathBuf::from("relative"),
        ] {
            assert!(matches!(
                resolve("$CODEX_HOME/skills", Some(path), true),
                Err(State::Conflict)
            ));
        }
        assert_eq!(fs::read_dir(base.path()).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn replacing_the_parent_cannot_redirect_a_publication() {
        let base = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let path = base.path().canonicalize().unwrap();
        let root = Dir::root(path.clone()).unwrap();
        let (dir, _) = root.child(Path::new("managed"), true).unwrap();
        fs::rename(path.join("managed"), path.join("original")).unwrap();
        std::os::unix::fs::symlink(outside.path(), path.join("managed")).unwrap();
        dir.publish(BODY, b"safe", true).unwrap();
        assert_eq!(fs::read(path.join("original").join(BODY)).unwrap(), b"safe");
        assert!(!outside.path().join(BODY).exists());
    }

    #[test]
    fn verifies_both_files_before_replacing_or_removing() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        let folder = Dir::root(root.clone()).unwrap();
        let skill = get("hitch-cli").unwrap();
        let dir = root.join(skill.name);
        let sync = |op| sync_skill(&folder, skill, op).unwrap().0;
        assert_eq!(
            sync_skill(&folder, skill, Refresh).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        assert!(!dir.exists());
        assert_eq!(sync(Install), State::Installed);
        let (opened, _) = folder.child(Path::new(skill.name), false).unwrap();
        assert!(opened.publish(BODY, b"unexpected", true).is_err());
        assert_eq!(opened.read(BODY).unwrap(), skill.content.as_bytes());
        let marker = dir.join(MANIFEST);
        let file = dir.join(BODY);
        let old = Manifest {
            name: skill.name.into(),
            sha256: sha256_hex(b"previous"),
            version: "old".into(),
        };
        fs::write(&marker, serde_json::to_vec(&old).unwrap()).unwrap();
        fs::write(&file, "previous").unwrap();
        assert_eq!(sync(Status), State::Outdated);
        assert_eq!(sync(Refresh), State::Installed);
        assert_eq!(sync(Install), State::Installed);
        assert_eq!(fs::read_to_string(&file).unwrap(), skill.content);
        let valid = fs::read(&marker).unwrap();
        fs::write(&marker, "{}").unwrap();
        assert_eq!(sync(Uninstall), State::Conflict);
        assert!(file.exists());
        fs::write(&marker, valid).unwrap();
        fs::write(&file, "edited").unwrap();
        assert_eq!(sync(Install), State::Modified);
        assert_eq!(sync(Uninstall), State::Modified);
        assert_eq!(fs::read_to_string(&file).unwrap(), "edited");
        fs::write(&file, skill.content).unwrap();
        fs::write(dir.join("notes"), "local").unwrap();
        assert_eq!(sync(Uninstall), State::Absent);
        assert_eq!(fs::read_to_string(dir.join("notes")).unwrap(), "local");
        assert_eq!(sync(Install), State::Conflict);
    }

    #[cfg(unix)]
    #[test]
    fn redirected_body_and_manifest_are_never_followed() {
        use std::os::unix::fs::symlink;
        for filename in [BODY, MANIFEST] {
            let base = tempfile::tempdir().unwrap();
            let root = base.path().canonicalize().unwrap();
            let folder = Dir::root(root.clone()).unwrap();
            let skill = get("hitch-cli").unwrap();
            sync_skill(&folder, skill, Install).unwrap();
            let target = root.join("outside");
            let link = root.join(skill.name).join(filename);
            fs::rename(&link, &target).unwrap();
            symlink(&target, &link).unwrap();
            let before = fs::read(&target).unwrap();
            for op in [Status, Install, Uninstall] {
                let status = sync_skill(&folder, skill, op)
                    .map(|v| v.0)
                    .unwrap_or_else(failure);
                assert_eq!(status, State::Conflict);
                assert!(link.is_symlink());
                assert_eq!(fs::read(&target).unwrap(), before);
            }
        }
    }
}
