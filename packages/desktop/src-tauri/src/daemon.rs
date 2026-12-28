use std::env;
use std::ffi::OsString;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use reqwest::{Client, StatusCode, redirect};
use tokio::time::{Instant, sleep};

use crate::Result;
use crate::process_cage::{ManagedChild, ManagedCommandSpec, StdioMode};

pub struct Daemon {
    pub address: SocketAddr,
    client: Client,
}

#[derive(serde::Serialize)]
pub struct DaemonStatusSnapshot {
    address: SocketAddr,
    pub healthy: bool,
}

fn listen_address(value: Option<OsString>) -> Result<SocketAddr> {
    let Some(value) = value else {
        return Ok("127.0.0.1:9400".parse()?);
    };
    let addr: SocketAddr = value.to_str().ok_or("invalid HITCH_LISTEN_ADDR")?.parse()?;
    if !addr.ip().is_loopback() || addr.port() == 0 {
        return Err("HITCH_LISTEN_ADDR requires a loopback IP and a nonzero port".into());
    }
    Ok(addr)
}

fn executable(override_bin: Option<OsString>, host: &Path, debug: Option<&Path>) -> PathBuf {
    if let Some(bin) = override_bin {
        return bin.into();
    }
    let name = format!("hitchd{}", env::consts::EXE_SUFFIX);
    std::iter::once(host.with_file_name(&name))
        .chain(debug.map(|dir| dir.join(&name)))
        .find(|path| path.is_file())
        .unwrap_or_else(|| name.into())
}

impl Daemon {
    pub fn configured() -> Result<Self> {
        Self::new(listen_address(env::var_os("HITCH_LISTEN_ADDR"))?)
    }

    fn new(address: SocketAddr) -> Result<Self> {
        // tauri-plugin-updater enables reqwest's rustls-no-provider feature with ring, so
        // ensure the process-wide CryptoProvider is installed before building any Client.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            // Windows can retry a refused loopback connection for about two seconds.
            .timeout(Duration::from_secs(4))
            .build()?;
        Ok(Self { address, client })
    }

    // An HTTP error or timeout on an occupied port must not trigger a second daemon.
    async fn probe(&self) -> Result<bool> {
        let request = self.client.get(format!("http://{}/health", self.address));
        let mut response = match request.send().await {
            Err(error) if error.is_connect() && !error.is_timeout() => return Ok(false),
            result => result?,
        };
        if response.status() != StatusCode::OK {
            return Err(format!("hitchd /health returned {}", response.status()).into());
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if body.len() + chunk.len() > 65536 {
                return Err("oversized hitchd health response".into());
            }
            body.extend_from_slice(&chunk);
        }
        let health: serde_json::Value = serde_json::from_slice(&body)?;
        if health["status"] != "ok"
            || health["service"] != "hitchd"
            || health["protocol"] != "hitch-rpc-v2"
            || ["node_id", "daemon_version"]
                .iter()
                .any(|field| health[*field].as_str().is_none_or(|s| s.trim().is_empty()))
        {
            return Err(format!(
                "port {} occupied: expected a healthy hitchd with hitch-rpc-v2",
                self.address
            )
            .into());
        }
        Ok(true)
    }

    pub async fn status(&self) -> DaemonStatusSnapshot {
        let healthy = self.probe().await.unwrap_or_else(|error| {
            eprintln!("hitchd health check failed: {error}");
            false
        });
        DaemonStatusSnapshot {
            address: self.address,
            healthy,
        }
    }

    pub async fn ensure(&self) -> Result<Option<ManagedChild>> {
        if self.probe().await? {
            return Ok(None);
        }
        let debug = cfg!(debug_assertions).then_some(Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../target/debug"
        )));
        let bin = executable(env::var_os("HITCHD_BIN"), &env::current_exe()?, debug);
        self.start(ManagedCommandSpec::new(bin)).await.map(Some)
    }

    async fn start(&self, command: ManagedCommandSpec) -> Result<ManagedChild> {
        let spec = command
            .args(["daemon", "--listen", &self.address.to_string()])
            .stdin(StdioMode::Null)
            .stdout(StdioMode::Null)
            .stderr(StdioMode::Inherit);
        let mut child = ManagedChild::spawn(spec)?;
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            sleep(Duration::from_millis(100)).await;
            if self.probe().await? {
                return Ok(child);
            }
            if let Some(status) = child.try_wait()? {
                return Err(format!("hitchd exited during startup: {status}").into());
            }
        }
        Err("timed out waiting for hitchd /health".into())
    }
}

#[cfg(test)]
mod tests;
