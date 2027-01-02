//! Pin the verified directory across digest checks, publication and removal.
use super::*;
#[cfg(unix)]
use nix::{
    fcntl::{self, OFlag},
    sys::stat::{Mode, mkdirat},
    unistd::{self, UnlinkatFlags},
};
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd};

#[cfg(all(test, unix))]
thread_local! {
    pub(super) static MKDIR_PATHS: std::cell::RefCell<Vec<PathBuf>> = const { std::cell::RefCell::new(Vec::new()) };
}

pub(super) struct Dir {
    path: PathBuf,
    #[cfg(unix)]
    file: fs::File,
}

impl Dir {
    pub fn root(path: PathBuf) -> io::Result<Self> {
        checked_dir(&path, false)?;
        Ok(Self {
            #[cfg(unix)]
            file: fs::File::open(&path)?,
            path,
        })
    }

    #[cfg(unix)]
    fn open(&self, name: &Path, flags: OFlag) -> io::Result<fs::File> {
        let fd = fcntl::openat(
            Some(self.file.as_raw_fd()),
            name,
            flags | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
            Mode::from_bits_truncate(0o600),
        )
        .map_err(|e| {
            if e == nix::errno::Errno::ELOOP {
                io::Error::from(io::ErrorKind::PermissionDenied)
            } else {
                io::Error::from(e)
            }
        })?;
        // SAFETY: openat returned a new descriptor owned exclusively by this File.
        Ok(unsafe { fs::File::from_raw_fd(fd) })
    }

    pub fn child(&self, name: &Path, create: bool) -> io::Result<(Self, bool)> {
        let path = self.path.join(name);
        let mut fresh = false;
        if create {
            #[cfg(all(test, unix))]
            MKDIR_PATHS.with_borrow_mut(|paths| paths.push(path.clone()));
            #[cfg(unix)]
            let created = mkdirat(
                Some(self.file.as_raw_fd()),
                name,
                Mode::from_bits_truncate(0o700),
            )
            .map_err(io::Error::from);
            #[cfg(not(unix))]
            let created = private_dir(&path);
            match created {
                Ok(()) => fresh = true,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
        }
        checked_dir(&path, false)?;
        let dir = Self {
            #[cfg(unix)]
            file: self.open(name, OFlag::O_DIRECTORY | OFlag::O_RDONLY)?,
            path,
        };
        Ok((dir, fresh))
    }

    pub fn read(&self, name: &str) -> io::Result<Vec<u8>> {
        let path = self.path.join(name);
        let meta = path.symlink_metadata()?;
        if !meta.is_file() || meta.len() > 1024 * 1024 || path.canonicalize()? != path {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        #[cfg(unix)]
        let file = {
            use std::os::unix::fs::MetadataExt;
            let file = self.open(Path::new(name), OFlag::O_RDONLY | OFlag::O_NONBLOCK)?;
            let actual = file.metadata()?;
            if actual.nlink() != 1 || (actual.dev(), actual.ino()) != (meta.dev(), meta.ino()) {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            file
        };
        #[cfg(not(unix))]
        let file = fs::File::open(&path)?;
        let mut data = Vec::new();
        file.take(1024 * 1024 + 1).read_to_end(&mut data)?;
        Ok(data)
    }

    #[cfg(unix)]
    pub fn publish(&self, name: &str, data: &[u8], fresh: bool) -> io::Result<()> {
        let key = format!(".hitch-{}.tmp", Uuid::new_v4());
        let mut file = self.open(
            Path::new(&key),
            OFlag::O_CREAT | OFlag::O_EXCL | OFlag::O_WRONLY,
        )?;
        let fd = Some(self.file.as_raw_fd());
        let result = (|| -> io::Result<()> {
            file.write_all(data)?;
            file.sync_all()?;
            if !fresh {
                return fcntl::renameat(fd, key.as_str(), fd, name).map_err(Into::into);
            }
            #[cfg(target_vendor = "apple")]
            {
                use nix::libc::{RENAME_EXCL, renameatx_np};
                use std::ffi::CString;
                let from = CString::new(key.as_str())?;
                let to = CString::new(name)?;
                let fd = self.file.as_raw_fd();
                // SAFETY: both C strings and the pinned directory remain live for the call.
                if unsafe { renameatx_np(fd, from.as_ptr(), fd, to.as_ptr(), RENAME_EXCL) } != 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            #[cfg(all(target_os = "linux", target_env = "gnu"))]
            fcntl::renameat2(
                fd,
                key.as_str(),
                fd,
                name,
                fcntl::RenameFlags::RENAME_NOREPLACE,
            )?;
            #[cfg(not(any(
                target_vendor = "apple",
                all(target_os = "linux", target_env = "gnu")
            )))]
            {
                // Portable no-clobber publication where renameat has no exclusive flag.
                unistd::linkat(fd, key.as_str(), fd, name, fcntl::AtFlags::empty())?;
                unistd::unlinkat(fd, key.as_str(), UnlinkatFlags::NoRemoveDir)?;
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = unistd::unlinkat(fd, key.as_str(), UnlinkatFlags::NoRemoveDir);
        }
        result?;
        self.file.sync_all()
    }

    #[cfg(not(unix))]
    pub fn publish(&self, name: &str, data: &[u8], fresh: bool) -> io::Result<()> {
        checked_dir(&self.path, false)?;
        let mut tmp = tempfile::NamedTempFile::new_in(&self.path)?;
        tmp.write_all(data)?;
        tmp.as_file().sync_all()?;
        checked_dir(&self.path, false)?;
        if fresh {
            tmp.persist_noclobber(self.path.join(name))?;
        } else {
            tmp.persist(self.path.join(name))?;
        }
        Ok(())
    }

    pub fn remove(&self, name: &str, directory: bool) -> io::Result<()> {
        #[cfg(unix)]
        {
            let flag = if directory {
                UnlinkatFlags::RemoveDir
            } else {
                UnlinkatFlags::NoRemoveDir
            };
            unistd::unlinkat(Some(self.file.as_raw_fd()), name, flag)?;
            self.file.sync_all()
        }
        #[cfg(not(unix))]
        {
            checked_dir(&self.path, false)?;
            if directory {
                fs::remove_dir(self.path.join(name))
            } else {
                fs::remove_file(self.path.join(name))
            }
        }
    }
}
