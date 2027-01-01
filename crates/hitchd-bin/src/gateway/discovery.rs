use super::{GatewayState, now_ms};
use hitchd_acp::config::HitchHomePaths;
use serde::{Deserialize, Serialize};
use std::{fs, io, net::SocketAddr, path::PathBuf};
use uuid::Uuid;

#[derive(Deserialize, Serialize)]
pub struct Runtime {
    pub pid: u32,
    pub listen_addr: SocketAddr,
    pub node_id: String,
    pub daemon_version: String,
    pub started_at_ms: i64,
    pub cli_token: String,
}

fn path(home: &HitchHomePaths) -> PathBuf {
    home.node_local_toml().with_file_name("runtime.json")
}

impl Runtime {
    pub fn read(home: &HitchHomePaths) -> io::Result<Self> {
        let file = path(home);
        let meta = file.symlink_metadata()?;
        if !meta.is_file() || meta.len() > 8192 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o077 != 0 {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        let runtime: Self = serde_json::from_reader(fs::File::open(file)?)?;
        if runtime.cli_token.len() != 64
            || !runtime.cli_token.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(runtime)
    }

    pub(super) fn publish(state: &GatewayState, listen_addr: SocketAddr) -> io::Result<Self> {
        let info = Self {
            pid: std::process::id(),
            listen_addr,
            node_id: state.registry.config().node_id.clone(),
            daemon_version: state.daemon_version(),
            started_at_ms: now_ms(),
            cli_token: format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()),
        };
        let mut file = tempfile::NamedTempFile::new_in(state.data_dir())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.as_file()
                .set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        serde_json::to_writer(&mut file, &info)?;
        file.as_file().sync_all()?;
        file.persist(path(&state.home))?;
        state.redactor.register_secret(&info.cli_token);
        Ok(info)
    }

    pub(super) fn accepts(&self, header: &[u8]) -> bool {
        let Some(token) = header.strip_prefix(b"Bearer ") else {
            return false;
        };
        if token.len() != self.cli_token.len() {
            return false;
        }
        let mut diff = 0u8;
        for (a, b) in token.iter().zip(self.cli_token.bytes()) {
            diff |= std::hint::black_box(a ^ b);
        }
        diff == 0
    }
}

pub(super) struct Published(pub HitchHomePaths, pub std::sync::Arc<Runtime>);

impl Drop for Published {
    fn drop(&mut self) {
        if Runtime::read(&self.0).is_ok_and(|r| r.cli_token == self.1.cli_token) {
            let _ = fs::remove_file(path(&self.0));
        }
    }
}
