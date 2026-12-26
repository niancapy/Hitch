//! Host discovery is local. OpenSSH owns effective settings (including ProxyCommand),
//! so connections use the original alias and never replay a parsed shell command.
//! The SQLite endpoint index owns registration: matches keep their ID and binding.
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::Duration,
};

use async_trait::async_trait;
use globset::Glob;
use hitchd_acp::process_cage::{
    ManagedChild, ManagedCommandSpec, ProcessCageError, StdioMode, spawn_and_capture,
};
use hitchd_protocol::{NodeId, SshConnectionState, SshHostTarget, SshTargetSource, TransportMode};
use hitchd_storage::Storage;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params};
use tokio::fs::File;
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum SshError {
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Process(#[from] ProcessCageError),
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    #[error(transparent)]
    Glob(#[from] globset::Error),
    #[error("invalid SSH {0}")]
    Invalid(&'static str),
    #[error("SSH command failed (exit {0:?})")]
    Exit(Option<i32>),
    #[error("SSH target missing, modified or bound to another node")]
    TargetChanged,
    #[error("unsupported remote platform: {0}/{1}")]
    UnsupportedPlatform(String, String),
    #[error("missing ~/.hitch/cache/bins/hitchd-{0}; configure a Release binary source")]
    MissingBinary(String),
    #[error("hitchd SHA-256 mismatch")]
    ChecksumMismatch,
    #[error("binary source failed: {0}")]
    Source(String),
    #[error("peer trust failed: {0}")]
    Trust(String),
}
pub type Result<T> = std::result::Result<T, SshError>;

#[async_trait]
pub trait SshCommandRunner: Sync {
    async fn run(&self, spec: ManagedCommandSpec, stdin: Option<File>) -> Result<String>;
}

pub struct SystemSshRunner;

#[async_trait]
impl SshCommandRunner for SystemSshRunner {
    async fn run(&self, spec: ManagedCommandSpec, stdin: Option<File>) -> Result<String> {
        let limit = Duration::from_secs(300);
        let output = if let Some(mut file) = stdin {
            let mut child = ManagedChild::spawn(spec)?;
            let mut pipe = child.take_stdin().expect("piped SSH stdin");
            let send = async move { tokio::io::copy(&mut file, &mut pipe).await };
            let (sent, output) = tokio::join!(send, child.wait_with_output_timeout(limit));
            let output = output?;
            if output.status.success() {
                sent?;
            }
            output
        } else {
            let timeout = if spec.args.first().is_some_and(|arg| arg == "-G") {
                Duration::from_secs(15)
            } else {
                limit
            };
            spawn_and_capture(spec.stdin(StdioMode::Null), timeout).await?
        };
        if !output.status.success() {
            return Err(SshError::Exit(output.status.code()));
        }
        String::from_utf8(output.stdout).map_err(|_| SshError::Invalid("response encoding"))
    }
}

pub(crate) fn ssh() -> ManagedCommandSpec {
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SystemRoot") {
        return ManagedCommandSpec::new(PathBuf::from(root).join("System32/OpenSSH/ssh.exe"));
    }
    ManagedCommandSpec::new("ssh")
}

fn valid_name(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

fn valid_alias(alias: &str) -> bool {
    !alias.is_empty()
        && !alias.starts_with('-')
        && alias
            .chars()
            .all(|c| c.is_alphanumeric() || "._-+:".contains(c))
}

fn valid_host(host: &str) -> bool {
    host.parse::<std::net::IpAddr>().is_ok()
        || (host.len() <= 254
            && host
                .trim_end_matches('.')
                .split('.')
                .all(|part| valid_name(part) && part.len() <= 63 && !part.ends_with('-'))
            && !host.ends_with(".."))
}

fn valid_jump(jump: &str) -> bool {
    let jump = jump.strip_prefix("ssh://").unwrap_or(jump);
    let host = match jump.split_once('@') {
        Some((user, host)) if valid_name(user) => host,
        Some(_) => return false,
        None => jump,
    };
    let (host, port) = if let Some(host) = host.strip_prefix('[') {
        let Some((ip, port)) = host.split_once(']') else {
            return false;
        };
        (ip, port)
    } else {
        host.split_at(host.find(':').unwrap_or(host.len()))
    };
    valid_host(host)
        && (port.is_empty()
            || port
                .strip_prefix(':')
                .is_some_and(|p| p.parse::<u16>().is_ok_and(|p| p != 0)))
}

pub(crate) fn validate(target: &SshHostTarget) -> Result<()> {
    if !valid_host(&target.hostname) || !valid_name(&target.username) || target.port == 0 {
        return Err(SshError::Invalid("host, username or port"));
    }
    match &target.source {
        SshTargetSource::SshConfig { alias } if !valid_alias(alias) => {
            Err(SshError::Invalid("alias"))
        }
        SshTargetSource::Manual
            if target
                .proxy_jump
                .as_ref()
                .is_some_and(|jumps| !jumps.split(',').all(valid_jump)) =>
        {
            Err(SshError::Invalid("jump host"))
        }
        _ => Ok(()),
    }
}

// Expand one component at a time so a wildcard never consumes a path separator.
fn expand(pattern: &Path) -> Result<Vec<PathBuf>> {
    let mut paths = vec![PathBuf::new()];
    for part in pattern.components() {
        let name = part.as_os_str().to_string_lossy();
        if !name.contains(['*', '?', '[']) {
            for path in &mut paths {
                path.push(part);
            }
            continue;
        }
        let glob = Glob::new(&name)?.compile_matcher();
        let mut matches = Vec::new();
        for path in paths {
            if path.try_exists()? && path.metadata()?.is_dir() {
                for entry in fs::read_dir(path)? {
                    let entry = entry?;
                    if glob.is_match(entry.file_name()) {
                        matches.push(entry.path());
                    }
                }
            }
        }
        matches.sort();
        paths = matches;
    }
    Ok(paths)
}

fn collect(
    path: &Path,
    ssh_dir: &Path,
    visited: &mut HashSet<PathBuf>,
    aliases: &mut Vec<String>,
) -> Result<()> {
    if !path.try_exists()? || !visited.insert(path.canonicalize()?) || !path.metadata()?.is_file() {
        return Ok(());
    }
    for line in fs::read_to_string(path)?.lines() {
        let line = line.trim_start();
        let Some((key, values)) = line.split_once(|c: char| c.is_whitespace() || c == '=') else {
            continue;
        };
        let include = key.eq_ignore_ascii_case("include");
        if !include && !key.eq_ignore_ascii_case("host") {
            continue;
        }
        let mut values = values.trim_start().trim_start_matches('=').trim_start();
        while !values.is_empty() && !values.starts_with('#') {
            let (word, rest) = if let Some(quoted) = values.strip_prefix('"') {
                quoted
                    .split_once('"')
                    .ok_or(SshError::Invalid("config quote"))?
            } else {
                values.split_at(
                    values
                        .find(|c: char| c.is_whitespace() || c == '#')
                        .unwrap_or(values.len()),
                )
            };
            values = rest.trim_start();
            if include {
                let pattern = match word.strip_prefix("~/") {
                    Some(home) => ssh_dir
                        .parent()
                        .ok_or(SshError::Invalid("home"))?
                        .join(home),
                    None => ssh_dir.join(word),
                };
                for file in expand(&pattern)? {
                    collect(&file, ssh_dir, visited, aliases)?;
                }
            } else if valid_alias(word) {
                aliases.push(word.to_owned());
            }
        }
    }
    Ok(())
}

async fn resolve(alias: &str, runner: &dyn SshCommandRunner) -> Result<SshHostTarget> {
    let output = runner.run(ssh().args(["-G", "--", alias]), None).await?;
    parse_target(alias, &output)
}

fn parse_target(alias: &str, output: &str) -> Result<SshHostTarget> {
    let mut fields = HashMap::new();
    for line in output.lines() {
        if let Some((key, value)) = line.split_once(char::is_whitespace) {
            fields
                .entry(key.to_ascii_lowercase())
                .or_insert(value.trim());
        }
    }
    let required = |key| {
        fields
            .get(key)
            .copied()
            .ok_or(SshError::Invalid("ssh -G output"))
    };
    let optional = |key| {
        fields
            .get(key)
            .filter(|v| !v.eq_ignore_ascii_case("none"))
            .map(|v| v.to_string())
    };
    // ProxyCommand is shell text. Its only representation on the wire is the
    // config alias, so OpenSSH re-applies it on connect without persisting it.
    if fields.get("proxycommand").is_some_and(|cmd| cmd.is_empty()) {
        return Err(SshError::Invalid("empty ProxyCommand"));
    }
    let target = SshHostTarget {
        target_id: Uuid::new_v4().to_string(),
        source: SshTargetSource::SshConfig {
            alias: alias.into(),
        },
        label: alias.into(),
        hostname: required("hostname")?.to_ascii_lowercase(),
        username: required("user")?.into(),
        port: required("port")?
            .parse()
            .map_err(|_| SshError::Invalid("port"))?,
        identity_file: optional("identityfile"),
        proxy_jump: optional("proxyjump"),
        use_multiplexing: cfg!(unix),
        reconnect_on_launch: true,
        bound_node_id: None,
        transport_mode: None,
        transport_revision: None,
        connection_state: SshConnectionState::Disconnected,
    };
    validate(&target)?;
    Ok(target)
}

pub struct ForwardTarget {
    destination: String,
    args: Vec<String>,
}

impl ForwardTarget {
    pub async fn resolve(target: &SshHostTarget, runner: &dyn SshCommandRunner) -> Result<Self> {
        validate(target)?;
        let unsupported = SshError::Invalid("forwarding configuration; select ssh_stdio");
        let mut args = vec!["-p".into(), target.port.to_string()];
        match &target.source {
            SshTargetSource::Manual => {
                if let Some(path) = &target.identity_file {
                    args.extend(["-i".into(), path.clone()]);
                }
            }
            SshTargetSource::SshConfig { alias } => {
                let output = runner.run(ssh().args(["-G", "--", alias]), None).await?;
                let current = parse_target(alias, &output)?;
                if endpoint(&current) != endpoint(target)
                    || current.identity_file != target.identity_file
                {
                    return Err(SshError::TargetChanged);
                }
                for line in output.lines() {
                    let Some((key, value)) = line.split_once(char::is_whitespace) else {
                        continue;
                    };
                    let value = value.trim();
                    match key.to_ascii_lowercase().as_str() {
                        "proxycommand" | "knownhostscommand" | "localcommand"
                            if value != "none" =>
                        {
                            return Err(unsupported);
                        }
                        "identityfile" if !value.contains("%n") => {
                            args.extend(["-i".into(), value.to_owned()])
                        }
                        "identityfile" => return Err(unsupported),
                        "certificatefile"
                        | "identitiesonly"
                        | "identityagent"
                        | "userknownhostsfile"
                        | "globalknownhostsfile"
                        | "hostkeyalias"
                        | "hostkeyalgorithms"
                        | "pubkeyacceptedalgorithms"
                        | "pubkeyauthentication"
                        | "casignaturealgorithms"
                        | "checkhostip"
                        | "verifyhostkeydns"
                        | "revokedhostkeys" => {
                            if value.contains("%n") || value.contains(['\r', '\n']) {
                                return Err(unsupported);
                            }
                            args.push(format!("-o{key}={value}"));
                        }
                        _ => {}
                    }
                }
            }
        }
        if let Some(jump) = &target.proxy_jump {
            if !jump.split(',').all(valid_jump) {
                return Err(unsupported);
            }
            args.extend(["-J".into(), jump.clone()]);
        }
        Ok(Self {
            destination: format!("{}@{}", target.username, target.hostname),
            args,
        })
    }

    pub fn discovery(&self) -> ManagedCommandSpec {
        ssh()
            .args([
                "-F",
                "none",
                "-T",
                "-oBatchMode=yes",
                "-oStrictHostKeyChecking=yes",
                "-oConnectTimeout=15",
                "-oControlPath=none",
                "-oForwardAgent=no",
            ])
            .args(&self.args)
            .arg("--")
            .arg(&self.destination)
            .arg("~/.hitch/bin/hitchd-stable service ensure-running --print-mesh-port")
            .stdin(StdioMode::Null)
    }

    pub fn tunnel(&self, local: u16, mesh: u16) -> ManagedCommandSpec {
        ssh()
            .args([
                "-F",
                "none",
                "-N",
                "-T",
                "-oBatchMode=yes",
                "-oStrictHostKeyChecking=yes",
                "-oExitOnForwardFailure=yes",
                "-oConnectTimeout=15",
                "-oServerAliveInterval=15",
                "-oServerAliveCountMax=3",
                "-oControlPath=none",
                "-oForwardAgent=no",
                "-L",
            ])
            .arg(format!("127.0.0.1:{local}:127.0.0.1:{mesh}"))
            .args(&self.args)
            .arg("--")
            .arg(&self.destination)
            .stdin(StdioMode::Null)
            .stdout(StdioMode::Null)
    }
}

fn target_row(row: &Row<'_>) -> rusqlite::Result<SshHostTarget> {
    let source = match row.get::<_, Option<String>>("ssh_config_alias")? {
        Some(alias) => SshTargetSource::SshConfig { alias },
        None => SshTargetSource::Manual,
    };
    Ok(SshHostTarget {
        target_id: row.get("target_id")?,
        source,
        label: row.get("label")?,
        hostname: row.get("hostname")?,
        username: row.get("username")?,
        port: row.get("port")?,
        identity_file: row.get("identity_file")?,
        proxy_jump: row.get("proxy_jump")?,
        use_multiplexing: row.get("use_multiplexing")?,
        reconnect_on_launch: row.get("reconnect_on_launch")?,
        bound_node_id: row.get::<_, Option<String>>("bound_node_id")?.map(NodeId),
        // A previous successful bootstrap is not a live transport.
        transport_mode: None,
        transport_revision: None,
        connection_state: SshConnectionState::Disconnected,
    })
}

fn dismissed(db: &Connection) -> Result<HashSet<String>> {
    Ok(db
        .prepare("SELECT ssh_alias FROM dismissed_ssh_aliases")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

fn targets(db: &Connection) -> Result<Vec<SshHostTarget>> {
    Ok(db
        .prepare("SELECT * FROM ssh_host_targets ORDER BY label, target_id")?
        .query_map([], target_row)?
        .collect::<rusqlite::Result<_>>()?)
}

fn endpoint(target: &SshHostTarget) -> (String, String, u16, String) {
    (
        target.username.clone(),
        target.hostname.to_ascii_lowercase(),
        target.port,
        target.proxy_jump.clone().unwrap_or_default(),
    )
}

fn fingerprint(target: &SshHostTarget) -> String {
    use sha2::{Digest, Sha256};
    let bytes =
        serde_json::to_vec(&(endpoint(target), &target.identity_file, &target.source)).unwrap();
    hex::encode(Sha256::digest(bytes))
}

fn with_policy(db: &Connection, mut target: SshHostTarget) -> Result<SshHostTarget> {
    let policy: Option<(String, u32)> = db
        .query_row(
            "SELECT mode,revision FROM mesh_transport WHERE target_id=?1 AND fingerprint=?2",
            params![target.target_id, fingerprint(&target)],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (mode, revision) = match policy {
        Some((mode, revision)) => (
            serde_json::from_str(&mode).map_err(|_| SshError::Invalid("transport mode"))?,
            revision,
        ),
        None => (TransportMode::Auto, 0),
    };
    target.transport_mode = Some(mode);
    target.transport_revision = Some(revision);
    Ok(target)
}

fn save(db: &Connection, target: &SshHostTarget) -> Result<SshHostTarget> {
    let (kind, alias) = match &target.source {
        SshTargetSource::SshConfig { alias } => ("ssh_config", Some(alias)),
        SshTargetSource::Manual => ("manual", None),
    };
    with_policy(
        db,
        db.query_row(
            "INSERT INTO ssh_host_targets
         (target_id,label,source_kind,ssh_config_alias,hostname,port,username,identity_file,
          proxy_jump,use_multiplexing,reconnect_on_launch)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
         ON CONFLICT(target_id) DO UPDATE SET
         label=?2, source_kind=?3, ssh_config_alias=?4, hostname=?5, port=?6, username=?7,
         identity_file=?8, proxy_jump=?9, use_multiplexing=?10, reconnect_on_launch=?11
         RETURNING *",
            params![
                target.target_id,
                target.label,
                kind,
                alias,
                target.hostname,
                target.port,
                target.username,
                target.identity_file,
                target.proxy_jump,
                target.use_multiplexing,
                target.reconnect_on_launch
            ],
            target_row,
        )?,
    )
}

/// Open alongside Storage using the same data directory and single-instance lock.
pub struct SshConfigScanner<'a> {
    db: Mutex<Connection>,
    _storage: &'a Storage,
}

impl<'a> SshConfigScanner<'a> {
    pub fn open(data_dir: &Path, storage: &'a Storage) -> Result<Self> {
        let db = Connection::open_with_flags(
            data_dir.join("state.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        crate::peer_store::init_transports(&db)?;
        Ok(Self {
            db: Mutex::new(db),
            _storage: storage,
        })
    }

    pub(crate) fn db(&self) -> Result<MutexGuard<'_, Connection>> {
        self.db
            .lock()
            .map_err(|_| io::Error::other("SSH database mutex poisoned").into())
    }

    pub async fn scan_and_merge_ssh_config(
        &self,
        ssh_dir: &Path,
        runner: &dyn SshCommandRunner,
    ) -> Result<Vec<SshHostTarget>> {
        let mut aliases = Vec::new();
        collect(
            &ssh_dir.join("config"),
            ssh_dir,
            &mut HashSet::new(),
            &mut aliases,
        )?;
        let mut seen = dismissed(&*self.db()?)?;
        aliases.retain(|alias| seen.insert(alias.clone()));

        // Bound process count and keep config order independent of completion order.
        let mut found = Vec::new();
        let evaluate = async |alias: Option<&String>| -> Result<Option<SshHostTarget>> {
            match alias {
                Some(alias) => resolve(alias, runner).await.map(Some),
                None => Ok(None),
            }
        };
        for chunk in aliases.chunks(4) {
            let (a, b, c, d) = tokio::try_join!(
                evaluate(chunk.first()),
                evaluate(chunk.get(1)),
                evaluate(chunk.get(2)),
                evaluate(chunk.get(3))
            )?;
            found.extend([a, b, c, d].into_iter().flatten());
        }

        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let hidden = dismissed(&tx)?;
        let mut existing = HashMap::new();
        let resolved: HashSet<_> = found.iter().map(endpoint).collect();
        let refreshed: HashSet<_> = found.iter().map(|t| &t.label).collect();
        for target in targets(&tx)? {
            let key = endpoint(&target);
            if let SshTargetSource::SshConfig { alias } = &target.source {
                if refreshed.contains(alias) && !hidden.contains(alias) && !resolved.contains(&key)
                {
                    // A retargeted alias must never inherit the old host's trust.
                    tx.execute(
                        "DELETE FROM ssh_host_targets WHERE target_id=?1",
                        [&target.target_id],
                    )?;
                    continue;
                }
            }
            existing.insert(key, target);
        }

        let mut merged = Vec::new();
        let mut unique = HashSet::new();
        for mut target in found {
            let key = endpoint(&target);
            if hidden.contains(&target.label) || !unique.insert(key.clone()) {
                continue;
            }
            if let Some(mut current) = existing.remove(&key) {
                match &current.source {
                    SshTargetSource::Manual => {
                        merged.push(current);
                        continue;
                    }
                    SshTargetSource::SshConfig { alias } if hidden.contains(alias) => continue,
                    _ => {}
                }
                current.label = target.label;
                current.source = target.source;
                current.identity_file = target.identity_file;
                target = current;
            }
            merged.push(save(&tx, &target)?);
        }
        tx.commit()?;
        Ok(merged)
    }

    pub fn list_ssh_targets(&self) -> Result<Vec<SshHostTarget>> {
        let db = self.db()?;
        db.prepare(
            "SELECT * FROM ssh_host_targets t WHERE NOT EXISTS (
            SELECT 1 FROM dismissed_ssh_aliases d WHERE d.ssh_alias=t.ssh_config_alias)
            ORDER BY label, target_id",
        )?
        .query_map([], target_row)?
        .map(|row| with_policy(&db, row?))
        .collect()
    }

    pub(crate) fn target(&self, id: &str) -> Result<SshHostTarget> {
        let db = self.db()?;
        Self::read_target(&db, id)
    }

    fn read_target(db: &Connection, id: &str) -> Result<SshHostTarget> {
        let target = db
            .query_row(
                "SELECT * FROM ssh_host_targets t WHERE target_id=?1 AND NOT EXISTS (
             SELECT 1 FROM dismissed_ssh_aliases d WHERE d.ssh_alias=t.ssh_config_alias)",
                [id],
                target_row,
            )
            .optional()?
            .ok_or(SshError::TargetChanged)?;
        with_policy(db, target)
    }

    pub fn set_transport(
        &self,
        id: &str,
        mode: TransportMode,
        expected: u32,
    ) -> Result<SshHostTarget> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let target = Self::read_target(&tx, id)?;
        if target.transport_revision != Some(expected) {
            return Err(SshError::TargetChanged);
        }
        let revision = expected.checked_add(1).ok_or(SshError::TargetChanged)?;
        tx.execute("INSERT OR REPLACE INTO mesh_transport(target_id,fingerprint,mode,revision) VALUES(?1,?2,?3,?4)",
            params![id,fingerprint(&target),serde_json::to_string(&mode).unwrap(),revision])?;
        let target = Self::read_target(&tx, id)?;
        tx.commit()?;
        Ok(target)
    }

    pub fn upsert_manual_target(&self, mut target: SshHostTarget) -> Result<SshHostTarget> {
        target.source = SshTargetSource::Manual;
        validate(&target)?;
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if target.target_id.is_empty() {
            target.target_id = tx.query_row(
                "SELECT target_id FROM ssh_host_targets WHERE username=?1 AND lower(hostname)=lower(?2)
                 AND port=?3 AND COALESCE(proxy_jump,'')=COALESCE(?4,'')",
                params![target.username, target.hostname, target.port, target.proxy_jump], |row| row.get(0),
            ).optional()?.unwrap_or_else(|| Uuid::new_v4().to_string());
        }
        tx.execute("UPDATE ssh_host_targets SET bound_node_id=NULL, last_bootstrapped_ver=NULL,
            last_connected_ms=NULL WHERE target_id=?1 AND (username!=?2 OR lower(hostname)!=lower(?3)
            OR port!=?4 OR COALESCE(proxy_jump,'')!=COALESCE(?5,''))",
            params![target.target_id,target.username,target.hostname,target.port,target.proxy_jump])?;
        let result = save(&tx, &target)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn dismiss_ssh_alias(&self, alias: &str) -> Result<()> {
        self.db()?.execute(
            "INSERT INTO dismissed_ssh_aliases (ssh_alias,dismissed_at_ms)
             VALUES (?1, CAST(unixepoch('subsec')*1000 AS INTEGER)) ON CONFLICT(ssh_alias) DO NOTHING",
            [alias],
        )?;
        Ok(())
    }

    pub fn restore_ssh_alias(&self, alias: &str) -> Result<()> {
        self.db()?.execute(
            "DELETE FROM dismissed_ssh_aliases WHERE ssh_alias=?1",
            [alias],
        )?;
        Ok(())
    }

    pub fn bind_remote_node(
        &self,
        target_id: &str,
        remote_node_id: &NodeId,
        version: &str,
        connected_ms: i64,
    ) -> Result<()> {
        let target = self.target(target_id)?;
        Self::bind_target(&*self.db()?, &target, remote_node_id, version, connected_ms)
    }

    // The user can edit or dismiss a target during the network round trips.
    pub(crate) fn bind_target(
        db: &Connection,
        target: &SshHostTarget,
        remote_node_id: &NodeId,
        version: &str,
        connected_ms: i64,
    ) -> Result<()> {
        let alias = match &target.source {
            SshTargetSource::Manual => None,
            SshTargetSource::SshConfig { alias } => Some(alias),
        };
        if Self::read_target(db, &target.target_id)?.transport_revision != target.transport_revision
        {
            return Err(SshError::TargetChanged);
        }
        if db.execute(
            "UPDATE ssh_host_targets SET bound_node_id=?2,
            last_bootstrapped_ver=?3, last_connected_ms=?4
            WHERE target_id=?1 AND (bound_node_id IS NULL OR bound_node_id=?2)
            AND username=?5 AND hostname=?6 AND port=?7 AND proxy_jump IS ?8
            AND ssh_config_alias IS ?9 AND identity_file IS ?10
            AND label=?11 AND reconnect_on_launch=?12 AND use_multiplexing=?13
            AND NOT EXISTS (SELECT 1 FROM dismissed_ssh_aliases WHERE ssh_alias=?9)",
            params![
                target.target_id,
                remote_node_id.0,
                version,
                connected_ms,
                target.username,
                target.hostname,
                target.port,
                target.proxy_jump,
                alias,
                target.identity_file,
                target.label,
                target.reconnect_on_launch,
                target.use_multiplexing
            ],
        )? == 0
        {
            return Err(SshError::TargetChanged);
        }
        Ok(())
    }
}
