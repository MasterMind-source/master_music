use crate::model::*;
use sha2::{Digest, Sha256};
use std::{
    ffi::{CString, OsStr},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{ffi::OsStrExt, fs::OpenOptionsExt},
    },
    path::{Path, PathBuf},
};
pub struct Session {
    pub project: Project,
    pub dir: PathBuf,
    pub _lock: File,
}
pub fn absolute(path: &Path) -> Res<PathBuf> {
    if path.is_absolute() {
        Ok(path.to_owned())
    } else {
        Ok(std::env::current_dir()
            .map_err(|_| "invalid_input")?
            .join(path))
    }
}
pub fn artifact(path: &Path) -> String {
    if path.is_absolute() {
        path.file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into()
    } else {
        path.to_string_lossy().into()
    }
}
pub fn hash(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
pub fn unique() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    )
}
pub fn lock(path: &Path, blocking: bool) -> Res<File> {
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| "project_lock_failed")?;
    let op = libc::LOCK_EX | if blocking { 0 } else { libc::LOCK_NB };
    if unsafe { libc::flock(f.as_raw_fd(), op) } != 0 {
        return err(
            if std::io::Error::last_os_error().kind() == std::io::ErrorKind::WouldBlock {
                "ENGINE_BUSY"
            } else {
                "project_lock_failed"
            },
        );
    }
    Ok(f)
}
pub const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;
pub const DIR_SYNC_FAILED: &str = "atomic_dir_sync_failed";

pub fn regular_file(path: &Path) -> std::io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    }
    Ok(file)
}

pub fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

pub fn read_json<T: serde::de::DeserializeOwned>(file: &File, error: &str) -> Res<T> {
    if file.metadata().map_err(|_| error)?.len() > MAX_JSON_BYTES as u64 {
        return err("json_budget_exceeded");
    }
    let mut bytes = Vec::new();
    file.take(MAX_JSON_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| error)?;
    if bytes.len() > MAX_JSON_BYTES {
        return err("json_budget_exceeded");
    }
    serde_json::from_slice(&bytes).map_err(|_| error.into())
}

pub fn read_json_path<T: serde::de::DeserializeOwned>(path: &Path, error: &str) -> Res<T> {
    let path = fs::canonicalize(path).map_err(|_| error)?;
    read_json(&regular_file(&path).map_err(|_| error)?, error)
}

pub fn bounded_json(value: &impl serde::Serialize, pretty: bool, limit: usize) -> Res<Vec<u8>> {
    struct Bounded(Vec<u8>, usize);
    impl Write for Bounded {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            if self.0.len().saturating_add(data.len()) > self.1 {
                return Err(std::io::ErrorKind::FileTooLarge.into());
            }
            self.0
                .try_reserve(data.len())
                .map_err(|_| std::io::ErrorKind::OutOfMemory)?;
            self.0.extend_from_slice(data);
            Ok(data.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut out = Bounded(Vec::new(), limit);
    if pretty {
        serde_json::to_writer_pretty(&mut out, value)
    } else {
        serde_json::to_writer(&mut out, value)
    }
    .map_err(|_| "json_budget_exceeded")?;
    Ok(out.0)
}

pub fn atomic_json(path: &Path, value: &impl serde::Serialize) -> Res<()> {
    atomic_bytes(path, &bounded_json(value, true, MAX_JSON_BYTES)?)
}
pub fn atomic_bytes(path: &Path, bytes: &[u8]) -> Res<()> {
    let (target, _) = Target::open(path, false)?;
    target.write_bytes(bytes)
}

pub fn commit_error(cause: String, failed: &str, uncertain: &str) -> String {
    match cause.as_str() {
        DIR_SYNC_FAILED => uncertain.into(),
        "json_budget_exceeded" => cause,
        _ => failed.into(),
    }
}

pub fn uncertain(code: &str) -> bool {
    matches!(
        code.split('|').next().unwrap_or_default(),
        "save_verify_uncertain"
            | "manifest_commit_uncertain"
            | "partial_import_commit_uncertain"
            | "state_uncertain"
    )
}

fn path_name(path: &Path) -> Res<&OsStr> {
    path.file_name().ok_or("invalid_output_path".into())
}

fn c_name(name: &OsStr) -> Res<CString> {
    CString::new(name.as_bytes()).map_err(|_| "invalid_output_path".into())
}

pub struct Target {
    parent: File,
    name: CString,
}

impl Target {
    fn open(path: &Path, create_parent: bool) -> Res<(Self, PathBuf)> {
        let path = absolute(path)?;
        let name = path_name(&path)?;
        let parent = path.parent().ok_or("invalid_output_path")?;
        if create_parent {
            fs::create_dir_all(parent).map_err(|_| "atomic_open_failed")?;
        }
        let parent = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY)
            .open(parent)
            .map_err(|_| "atomic_open_failed")?;
        let identity = opened_path(&parent)
            .map_err(|_| "invalid_output_path")?
            .join(name);
        Ok((
            Self {
                parent,
                name: c_name(name)?,
            },
            identity,
        ))
    }

    pub fn artifact(path: &Path, protected: &[&Path], create_parent: bool) -> Res<Self> {
        let reserved = |name: &OsStr| {
            matches!(
                name.to_str(),
                Some("project.mproj.json" | "sound_registry.json" | "sound_packs.json")
            ) || name.as_bytes().ends_with(b".lock")
        };
        if reserved(path_name(path)?) {
            return err("invalid_protected_output");
        }
        let (target, identity) = Self::open(path, create_parent)?;
        // Publication uses the opened directory. A final symlink cannot be an output.
        let fd_path = PathBuf::from(format!("/proc/self/fd/{}", target.parent.as_raw_fd()))
            .join(path_name(path)?);
        if fs::symlink_metadata(fd_path).is_ok_and(|meta| meta.is_symlink()) {
            return err("invalid_protected_output");
        }
        for protected in protected {
            let absolute = absolute(protected)?;
            let named = absolute
                .parent()
                .and_then(|p| p.canonicalize().ok())
                .zip(absolute.file_name())
                .map(|(p, name)| p.join(name));
            if named.as_ref() == Some(&identity)
                || absolute.canonicalize().ok().as_ref() == Some(&identity)
            {
                return err("invalid_protected_output");
            }
        }
        Ok(target)
    }

    pub fn stage(&self) -> Res<(Stage<'_>, File)> {
        let name = c_name(OsStr::new(&format!(".hme-{}.tmp", unique())))?;
        let fd = unsafe {
            libc::openat(
                self.parent.as_raw_fd(),
                name.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC,
                0o666,
            )
        };
        if fd < 0 {
            return err("atomic_open_failed");
        }
        Ok((
            Stage {
                target: self,
                name,
                renamed: false,
            },
            unsafe { File::from_raw_fd(fd) },
        ))
    }

    pub fn write_bytes(&self, bytes: &[u8]) -> Res<()> {
        let (stage, mut file) = self.stage()?;
        file.write_all(bytes).map_err(|_| "atomic_write_failed")?;
        file.sync_all().map_err(|_| "atomic_sync_failed")?;
        stage.publish()
    }
}

pub struct Stage<'a> {
    target: &'a Target,
    name: CString,
    renamed: bool,
}

impl Stage<'_> {
    pub fn publish(mut self) -> Res<()> {
        let fd = self.target.parent.as_raw_fd();
        if unsafe { libc::renameat(fd, self.name.as_ptr(), fd, self.target.name.as_ptr()) } != 0 {
            return err("atomic_rename_failed");
        }
        self.renamed = true;
        #[cfg(test)]
        if SYNC_FAILURE.with(|count| {
            let n = count.get();
            count.set(n.saturating_sub(1));
            n == 1
        }) {
            return err(DIR_SYNC_FAILED);
        }
        self.target
            .parent
            .sync_all()
            .map_err(|_| DIR_SYNC_FAILED.into())
    }
}

impl Drop for Stage<'_> {
    fn drop(&mut self) {
        if !self.renamed {
            unsafe { libc::unlinkat(self.target.parent.as_raw_fd(), self.name.as_ptr(), 0) };
        }
    }
}

#[cfg(test)]
thread_local! {
    pub static SYNC_FAILURE: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

impl Session {
    pub fn acquire(path: &Path, create: bool) -> Res<(PathBuf, File)> {
        let raw = absolute(path)?;
        let parent = raw.parent().ok_or("invalid_input")?;
        if !parent.is_dir() {
            return err("parent_missing");
        }
        let name = raw.file_name().ok_or("invalid_input")?;
        let parent = fs::canonicalize(parent).map_err(|_| "parent_missing")?;
        let dir = parent.join(name);
        let dir = if !create && dir.exists() {
            fs::canonicalize(&dir).map_err(|_| "session_missing")?
        } else {
            dir
        };
        // Check legacy before acquiring a sidecar: rejected legacy opens write nothing.
        if !create && !dir.join("project.mproj.json").is_file() {
            if dir.is_dir()
                && fs::read_dir(&dir)
                    .map_err(|_| "session_missing")?
                    .flatten()
                    .any(|e| e.path().extension().is_some_and(|s| s == "ardour"))
            {
                return err("unsupported_legacy_session");
            }
            return err("session_missing");
        }
        if create && dir.exists() {
            return err("destination_exists");
        }
        let parent = dir.parent().ok_or("invalid_input")?;
        let name = dir.file_name().ok_or("invalid_input")?;
        let sidecar = parent.join(format!(".{}.headless_engine.lock", name.to_string_lossy()));
        let file = lock(&sidecar, false)?;
        Ok((dir, file))
    }
    pub fn write(&self, project: &Project) -> Res<()> {
        project.validate()?;
        atomic_json(&self.dir.join("project.mproj.json"), project).map_err(|e| {
            if e == DIR_SYNC_FAILED {
                "save_verify_uncertain".into()
            } else {
                e
            }
        })
    }
    pub fn read(dir: &Path) -> Res<Project> {
        let file = regular_file(&dir.join("project.mproj.json")).map_err(|_| "session_missing")?;
        let p: Project = read_json(&file, "invalid_project")?;
        p.validate()?;
        for t in &p.tracks {
            for a in &t.audio_regions {
                crate::dsp::audio_io::verify(a)?;
            }
        }
        Ok(p)
    }
    pub fn open(path: &Path) -> Res<Self> {
        let (dir, file) = Self::acquire(path, false)?;
        let project = Self::read(&dir)?;
        Ok(Self {
            project,
            dir,
            _lock: file,
        })
    }
}

/// Canonical target identity survives atomic replacement and directory symlink aliases.
pub fn canonical_file(path: &Path) -> Res<PathBuf> {
    let absolute = absolute(path)?;
    if absolute.exists() {
        return fs::canonicalize(absolute).map_err(|_| "invalid_path".into());
    }
    let parent = absolute.parent().ok_or("invalid_path")?;
    fs::create_dir_all(parent).map_err(|_| "invalid_path")?;
    Ok(fs::canonicalize(parent)
        .map_err(|_| "invalid_path")?
        .join(absolute.file_name().ok_or("invalid_path")?))
}
