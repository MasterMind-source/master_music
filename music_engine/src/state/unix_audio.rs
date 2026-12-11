//! Read a bounded snapshot while resolving each component relative to its open parent.
use crate::model::{err, Res};
use std::{
    ffi::CString,
    fs::File,
    io::{ErrorKind, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{ffi::OsStrExt, fs::MetadataExt},
    },
    path::{Component, Path},
};

pub(crate) fn audio_snapshot(path: &Path, limit: u64, output: &mut impl Write) -> Res<()> {
    const UNSAFE: &str = "audio_read_source_unsafe";
    let mut components = path.components().peekable();
    if components.next() != Some(Component::RootDir) || components.peek().is_none() {
        return err(UNSAFE);
    }
    let mut file = File::open("/").map_err(|_| UNSAFE)?;
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return err(UNSAFE);
        };
        let name = CString::new(name.as_bytes()).map_err(|_| UNSAFE)?;
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | if components.peek().is_some() {
                libc::O_DIRECTORY
            } else {
                0
            };
        let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd == -1 {
            return err(
                if std::io::Error::last_os_error().kind() == ErrorKind::NotFound {
                    "audio_read_source_not_found"
                } else {
                    UNSAFE
                },
            );
        }
        file = unsafe { File::from_raw_fd(fd) };
    }
    let before = file.metadata().map_err(|_| UNSAFE)?;
    if !before.is_file() || before.nlink() != 1 {
        return err(UNSAFE);
    }
    if before.len() == 0 || before.len() > limit {
        return err("audio_read_size_limit_exceeded");
    }
    let mut bytes = Vec::with_capacity(before.len() as usize);
    (&mut file)
        .take(before.len() + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| UNSAFE)?;
    let after = file.metadata().map_err(|_| UNSAFE)?;
    if bytes.len() as u64 != before.len()
        || after.len() != before.len()
        || after.nlink() != 1
        || (
            before.ctime(),
            before.ctime_nsec(),
            before.mtime(),
            before.mtime_nsec(),
        ) != (
            after.ctime(),
            after.ctime_nsec(),
            after.mtime(),
            after.mtime_nsec(),
        )
    {
        return err("audio_read_source_changed");
    }
    output
        .write_all(&bytes)
        .map_err(|_| "audio_snapshot_write_failed".into())
}
