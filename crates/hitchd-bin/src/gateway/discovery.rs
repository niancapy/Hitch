use super::{GatewayState, now_ms};
use hitchd_acp::config::HitchHomePaths;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Read},
    net::SocketAddr,
    path::PathBuf,
};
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

#[cfg(unix)]
fn open_credential(file: &std::path::Path) -> io::Result<fs::File> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    // System libc ABI. O_NOFOLLOW differs even between Linux x86_64 and arm64.
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    const O_NOFOLLOW: i32 = if cfg!(any(
        target_arch = "aarch64",
        target_arch = "arm",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    )) {
        0x8000
    } else {
        0x20000
    };
    #[cfg(any(target_os = "linux", target_os = "android"))]
    const O_NONBLOCK: i32 = 0x800;
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    const O_NOFOLLOW: i32 = 0x100;
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    const O_NONBLOCK: i32 = 4;

    if file.parent().unwrap().metadata()?.mode() & 0o022 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let fd = fs::OpenOptions::new()
        .read(true)
        .custom_flags(O_NOFOLLOW | O_NONBLOCK)
        .open(file)?;
    let meta = fd.metadata()?;
    // SAFETY: geteuid takes no arguments and cannot fail.
    if meta.mode() & 0o077 != 0 || meta.uid() != unsafe { geteuid() } {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(fd)
}

impl Runtime {
    pub fn read(home: &HitchHomePaths) -> io::Result<Self> {
        let file = path(home);
        #[cfg(unix)]
        let fd = open_credential(&file)?;
        #[cfg(not(unix))]
        let fd = {
            if !file.symlink_metadata()?.is_file() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            fs::File::open(file)?
        };
        let meta = fd.metadata()?;
        if !meta.is_file() || meta.len() > 8192 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut reader = fd.take(8193);
        let runtime: Self = serde_json::from_reader(&mut reader)?;
        if reader.limit() == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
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

    pub(super) fn accepts(&self, token: &[u8]) -> bool {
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
