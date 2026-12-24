//! A successful SSH probe precedes deployment. Only a checked next slot is
//! promoted under the transfer lock. Check the pin before starting the service,
//! then commit trust and target binding together under one SQLite writer lock.
use crate::{
    identity::{MeshError, NodeIdentity},
    peer_store::{PeerSource, PeerTrustStore, TrustedPeer},
    ssh_scanner::{Result, SshCommandRunner, SshConfigScanner, SshError, ssh, validate},
};
use async_trait::async_trait;
use hitchd_acp::process_cage::ManagedCommandSpec;
use hitchd_protocol::{
    NodeId, SshBootstrapProgressEvent, SshBootstrapStage as Stage, SshHostTarget, SshTargetSource,
};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
};

const PROBE: &str = r#"set -e
os=$(uname -s)
arch=$(uname -m)
version=none
if test -x ~/.hitch/bin/hitchd-stable; then version=$(~/.hitch/bin/hitchd-stable --version); fi
service=nohup
if systemctl --user show-environment >/dev/null 2>&1; then service=systemd
elif command -v launchctl >/dev/null 2>&1; then service=launchctl; fi
printf '%s|%s|%s|%s\n' "$os" "$arch" "$version" "$service""#;

fn triple(os: &str, arch: &str) -> Result<&'static str> {
    match (os.to_ascii_lowercase().as_str(), arch) {
        ("linux", "x86_64" | "amd64") => Ok("x86_64-unknown-linux-musl"),
        ("linux", "aarch64" | "arm64") => Ok("aarch64-unknown-linux-musl"),
        ("darwin", "arm64" | "aarch64") => Ok("aarch64-apple-darwin"),
        ("darwin", "x86_64") => Ok("x86_64-apple-darwin"),
        _ => Err(SshError::UnsupportedPlatform(os.into(), arch.into())),
    }
}

fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn command(target: &SshHostTarget, extra: &[String], remote: &str) -> Result<ManagedCommandSpec> {
    validate(target)?;
    let mut spec = ssh().args([
        "-T",
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=accept-new",
        "-oServerAliveInterval=15",
        "-oConnectTimeout=15",
        "-oClearAllForwardings=yes",
    ]);
    #[cfg(unix)]
    if target.use_multiplexing {
        spec = spec.args([
            "-oControlMaster=auto",
            "-oControlPersist=60",
            "-oControlPath=~/.ssh/hitch-%C",
        ]);
    }
    let dest = match &target.source {
        SshTargetSource::SshConfig { alias } => alias.clone(),
        SshTargetSource::Manual => {
            spec = spec.arg("-p").arg(target.port.to_string());
            if let Some(path) = &target.identity_file {
                spec = spec.arg("-i").arg(path);
            }
            if let Some(jump) = &target.proxy_jump {
                spec = spec.arg("-J").arg(jump);
            }
            format!("{}@{}", target.username, target.hostname)
        }
    };
    Ok(spec.args(extra).arg("--").arg(dest).arg(remote))
}

/// Extra arguments are trusted local SSH options supplied by the transport.
pub fn build_stdio_bridge_spec(
    target: &SshHostTarget,
    ssh_extra_args: &[String],
) -> Result<ManagedCommandSpec> {
    command(
        target,
        ssh_extra_args,
        "~/.hitch/bin/hitchd-stable mesh stdio-bridge",
    )
}

#[derive(Debug)]
pub struct ReleaseBinary {
    pub url: String,
    pub sha256: String,
}

#[async_trait]
pub trait BinarySourceProvider: Sync {
    /// Return a trusted Release digest and HTTPS URL, or None for relay only.
    async fn release(&self, triple: &str, version: &str) -> Result<Option<ReleaseBinary>>;
    /// Open a verified local download when the remote cannot reach the release.
    async fn relay(&self, triple: &str, version: &str) -> Result<File>;
}

#[derive(Debug, PartialEq, Eq)]
pub struct RemotePeer {
    pub node_id: NodeId,
    pub public_key_hex: String,
    pub endpoints: Vec<String>,
}

// Keep the existing null / [ticket, rollback] daemon requests readable.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum SshTrustOperation<'a> {
    Confirm { ticket: &'a str },
    Upsert(#[serde(borrow)] Option<(&'a str, bool)>),
}

impl SshTrustOperation<'_> {
    pub fn apply(self, peer: &RemotePeer, store: &PeerTrustStore, alias: &str) -> Result<()> {
        match self {
            Self::Confirm { ticket } => {
                Ok(store.confirm_ssh_trust(&peer.node_id, &peer.public_key_hex, ticket)?)
            }
            Self::Upsert(attempt) => peer.apply_ssh_trust(store, alias, attempt),
        }
    }
}

impl RemotePeer {
    pub fn trust(&self, store: &PeerTrustStore, alias: &str, reconnect: bool) -> Result<()> {
        Ok(store.trust_upsert(&self.pin(alias, reconnect))?)
    }

    pub fn apply_ssh_trust(
        &self,
        store: &PeerTrustStore,
        alias: &str,
        attempt: Option<(&str, bool)>,
    ) -> Result<()> {
        match attempt {
            Some((ticket, rollback)) => {
                Ok(store.ssh_trust(&self.pin(alias, false), ticket, rollback)?)
            }
            None => self.trust(store, alias, false),
        }
    }

    fn pin(&self, alias: &str, reconnect: bool) -> TrustedPeer {
        TrustedPeer {
            peer_node_id: self.node_id.clone(),
            alias: alias.into(),
            public_key_hex: self.public_key_hex.clone(),
            endpoints: self.endpoints.clone(),
            peer_source: PeerSource::SshBootstrap,
            reconnect_launch: reconnect,
            last_physical_ms: 0,
            last_logical: 0,
            updated_at_ms: 0,
        }
    }
}

impl From<MeshError> for SshError {
    fn from(error: MeshError) -> Self {
        Self::Trust(error.to_string())
    }
}

/// A checked pin stays private to this attempt until the binding commits.
pub struct BootstrapPeer<'a> {
    peer: RemotePeer,
    pending: Option<(&'a PeerTrustStore, TrustedPeer)>,
}

impl std::ops::Deref for BootstrapPeer<'_> {
    type Target = RemotePeer;

    fn deref(&self) -> &RemotePeer {
        &self.peer
    }
}

impl<'a> BootstrapPeer<'a> {
    pub fn trust(&mut self, store: &'a PeerTrustStore, alias: &str, reconnect: bool) -> Result<()> {
        NodeIdentity::public_key(&self.public_key_hex)?;
        if store
            .get_peer(&self.node_id)?
            .is_some_and(|stored| stored.public_key_hex != self.public_key_hex)
        {
            return Err(MeshError::Auth.into());
        }
        self.pending = Some((store, self.peer.pin(alias, reconnect)));
        Ok(())
    }
}

fn hex32(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_peer(response: &str) -> Result<RemotePeer> {
    let mut fields = response.trim().split('|').map(str::trim);
    let id = fields.next().unwrap_or_default();
    let key = fields.next().ok_or(SshError::Invalid("peer response"))?;
    if id.is_empty() || id.contains(char::is_control) || !hex32(key) {
        return Err(SshError::Invalid("peer identity"));
    }
    Ok(RemotePeer {
        node_id: NodeId(id.into()),
        public_key_hex: key.into(),
        endpoints: fields
            .flat_map(|f| f.split(','))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect(),
    })
}

// Compare numeric components and prerelease identifiers, ignoring build metadata.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Identifier<'a> {
    Numeric(u64),
    Text(&'a str),
    Stable,
}

fn version(value: &str) -> Result<([u64; 3], Vec<Identifier<'_>>)> {
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
    {
        return Err(SshError::Invalid("hitchd version"));
    }
    let value = value.split('+').next().unwrap();
    let (core, pre) = value.split_once('-').unwrap_or((value, ""));
    let numbers = core
        .split('.')
        .map(str::parse)
        .collect::<std::result::Result<Vec<u64>, _>>()
        .map_err(|_| SshError::Invalid("hitchd version"))?;
    let parts = numbers
        .try_into()
        .map_err(|_| SshError::Invalid("hitchd version"))?;
    let identifiers = if pre.is_empty() {
        vec![Identifier::Stable]
    } else {
        pre.split('.')
            .map(|part| match part.parse() {
                Ok(n) => Identifier::Numeric(n),
                Err(_) => Identifier::Text(part),
            })
            .collect()
    };
    Ok((parts, identifiers))
}

async fn checksum(file: &mut File) -> Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    file.rewind().await?;
    Ok(hash
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

pub struct SshBootstrapper<'a> {
    pub scanner: &'a SshConfigScanner<'a>,
    pub runner: &'a dyn SshCommandRunner,
    pub hitch_home: &'a Path,
    pub expected_version: &'a str,
    pub local_node_id: &'a NodeId,
    pub local_pubkey_hex: &'a str,
    pub provider: Option<&'a dyn BinarySourceProvider>,
}

impl SshBootstrapper<'_> {
    async fn remote(
        &self,
        target: &SshHostTarget,
        script: &str,
        stdin: Option<File>,
    ) -> Result<String> {
        self.runner.run(command(target, &[], script)?, stdin).await
    }

    async fn install_next(
        &self,
        target: &SshHostTarget,
        digest: &str,
        url: Option<&str>,
        file: Option<File>,
    ) -> Result<()> {
        if !hex32(digest) {
            return Err(SshError::Invalid("Release SHA-256"));
        }
        let transfer = match url {
            Some(url) if url.starts_with("https://") => format!(
                "curl --proto '=https' -fsSL -- {} > \"$tmp\" || exit 69",
                quote(url)
            ),
            Some(_) => return Err(SshError::Invalid("Release URL")),
            None => "cat > \"$tmp\"".to_owned(),
        };
        let script = format!(
            r#"set -eu
umask 077
mkdir -p ~/.hitch/bin
cd ~/.hitch/bin
tmp=hitchd-next.tmp
ticket={ticket}
mkdir .hitchd-deploy-lock
trap 'rm -f "$tmp" ".hitchd-deploy-lock/$ticket"; rmdir .hitchd-deploy-lock' EXIT
trap 'exit 1' HUP INT TERM
rm -f "$tmp"
{transfer}
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$tmp")
else actual=$(shasum -a 256 "$tmp"); fi
test "$(printf '%s' "$actual" | cut -d ' ' -f 1)" = '{}' || exit 65
chmod +x "$tmp"
mv -f "$tmp" hitchd-next
: > ".hitchd-deploy-lock/$ticket"
test "$(./hitchd-next --version)" = "hitchd {expected}" || {{ echo "candidate version mismatch, expected {expected}" >&2; exit 66; }}
HITCH_HOME="$HOME/.hitch" HITCH_DEPLOY_TICKET="$ticket" ./hitchd-next promote --self-test --expected-version {expected}"#,
            digest.to_ascii_lowercase(),
            ticket = uuid::Uuid::new_v4(),
            expected = self.expected_version,
        );
        match self
            .remote(target, &format!("sh -c {}", quote(&script)), file)
            .await
        {
            Err(SshError::Exit(Some(65))) => Err(SshError::ChecksumMismatch),
            result => result.map(|_| ()),
        }
    }

    async fn deploy(&self, target: &SshHostTarget, triple: &str) -> Result<()> {
        let cache = self
            .hitch_home
            .join("cache/bins")
            .join(format!("hitchd-{triple}"));
        let mut release = None;
        let mut file = match File::open(cache).await {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let provider = self
                    .provider
                    .ok_or_else(|| SshError::MissingBinary(triple.into()))?;
                release = provider.release(triple, self.expected_version).await?;
                if let Some(binary) = &release {
                    match self
                        .install_next(target, &binary.sha256, Some(&binary.url), None)
                        .await
                    {
                        Err(SshError::Exit(Some(69))) => {}
                        result => return result,
                    }
                }
                provider.relay(triple, self.expected_version).await?
            }
            Err(e) => return Err(e.into()),
        };
        let digest = checksum(&mut file).await?;
        if release.is_some_and(|r| !r.sha256.eq_ignore_ascii_case(&digest)) {
            return Err(SshError::ChecksumMismatch);
        }
        self.install_next(target, &digest, None, Some(file)).await
    }

    /// Use BootstrapPeer::trust to stage the shared store pin.
    pub async fn bootstrap<'a>(
        &self,
        target_id: &str,
        mut progress: impl FnMut(SshBootstrapProgressEvent),
        trust: impl FnOnce(&mut BootstrapPeer<'a>) -> Result<()>,
    ) -> Result<RemotePeer> {
        let target = self.scanner.target(target_id)?;
        if !hex32(self.local_pubkey_hex)
            || self.local_node_id.0.is_empty()
            || self.local_node_id.0.contains(char::is_control)
        {
            return Err(SshError::Invalid("local identity"));
        }
        let expected = version(self.expected_version)?;
        let mut emit = |stage, detail: &str| {
            progress(SshBootstrapProgressEvent {
                target_id: target_id.into(),
                stage,
                detail: detail.into(),
            })
        };
        emit(Stage::VerifyingSshAndHostKey, "Verifying SSH host key");
        let probe = self
            .remote(&target, &format!("sh -c {}", quote(PROBE)), None)
            .await?;
        emit(
            Stage::ProbingRemotePlatform,
            "Checking platform and installed version",
        );
        let fields: Vec<_> = probe.trim().split('|').collect();
        let [os, arch, installed, service] = fields.as_slice() else {
            return Err(SshError::Invalid("platform probe"));
        };
        let platform = triple(os, arch)?;
        let installed = installed.strip_prefix("hitchd ").unwrap_or(installed);
        let upgrade = installed == "none" || version(installed)? < expected;
        emit(
            Stage::DeployingHitchdBinary,
            if upgrade {
                platform
            } else {
                "Already up to date"
            },
        );
        let effective_version = if upgrade {
            self.deploy(&target, platform).await?;
            self.expected_version
        } else {
            installed
        };
        emit(
            Stage::PromotingWithSelfTest,
            if upgrade {
                "Self-test and promotion complete"
            } else {
                "Keeping stable slot"
            },
        );
        emit(
            Stage::ExchangingMeshTrustKeys,
            "Exchanging node public keys",
        );
        if self.scanner.target(target_id)? != target {
            return Err(SshError::TargetChanged);
        }
        let peer = parse_peer(
            &self
                .remote(&target, "~/.hitch/bin/hitchd-stable peer identity", None)
                .await?,
        )?;
        if self.scanner.target(target_id)? != target
            || target
                .bound_node_id
                .as_ref()
                .is_some_and(|id| id != &peer.node_id)
        {
            return Err(SshError::TargetChanged);
        }
        let mut attempt = BootstrapPeer {
            peer,
            pending: None,
        };
        trust(&mut attempt)?;
        emit(Stage::StartingServiceAndProbingAgents, service);
        if self.scanner.target(target_id)? != target {
            return Err(SshError::TargetChanged);
        }
        let peer = attempt.peer;
        let ticket = uuid::Uuid::new_v4();
        let trust_command = format!(
            "~/.hitch/bin/hitchd-stable peer trust-upsert --node-id {} --pubkey {} --attempt {ticket} --expected-key {}",
            quote(&self.local_node_id.0),
            quote(self.local_pubkey_hex),
            peer.public_key_hex
        );
        let result = async {
            self.remote(&target, &trust_command, None).await?;
            let start = format!(
                "~/.hitch/bin/hitchd-stable service ensure-running --expected-version {effective_version}"
            );
            self.remote(&target, &start, None).await?;
            let connected_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(std::io::Error::other)?
                .as_millis() as i64;
            let bind = |db: &rusqlite::Connection| {
                SshConfigScanner::bind_target(
                    db,
                    &target,
                    &peer.node_id,
                    effective_version,
                    connected_ms,
                )
            };
            if let Some((store, pin)) = attempt.pending {
                store.update::<SshError>(|tx| {
                    bind(tx)?;
                    PeerTrustStore::upsert_in(tx, &pin)?;
                    Ok(())
                })
            } else {
                bind(&*self.scanner.db()?)
            }
        }
        .await;
        if let Err(error) = result {
            self.remote(&target, &format!("{trust_command} --rollback"), None)
                .await
                .map_err(|rollback| {
                    SshError::Trust(format!("{error}; rollback failed: {rollback}"))
                })?;
            return Err(error);
        }
        self.remote(&target, &format!("{trust_command} --confirm"), None)
            .await?;
        Ok(peer)
    }
}
