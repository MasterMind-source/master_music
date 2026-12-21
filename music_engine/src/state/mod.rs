#[cfg(unix)]
mod unix_audio;
#[cfg(unix)]
pub(crate) use unix_audio::audio_snapshot;
#[cfg(windows)]
pub(crate) use windows::{require_single_link, windows_file_identity};
#[cfg(windows)]
mod windows;
use crate::model::*;
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::{
    ffi::CString,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{ffi::OsStrExt, fs::OpenOptionsExt},
    },
};
use std::{
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};
#[cfg(windows)]
pub(crate) use windows::audio_snapshot;
#[cfg(windows)]
pub use windows::{lock, opened_path, regular_file, Stage, Target};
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
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    // Persisted IDs can outlive the process and its PID. The counter also
    // distinguishes calls when the clock repeats or predates the epoch.
    format!(
        "{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}
#[cfg(unix)]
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

#[cfg(unix)]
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

#[cfg(all(unix, not(target_os = "macos")))]
pub fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

#[cfg(target_os = "macos")]
pub fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    let mut bytes = [0u8; libc::PATH_MAX as usize];
    // F_GETPATH writes a NUL-terminated path for the open descriptor.
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, bytes.as_mut_ptr()) } == -1 {
        return Err(std::io::Error::last_os_error());
    }
    let path = std::ffi::CStr::from_bytes_until_nul(&bytes)
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidData))?;
    Ok(PathBuf::from(OsStr::from_bytes(path.to_bytes())))
}

fn read_json_bytes(file: &File, error: &str) -> Res<Vec<u8>> {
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
    Ok(bytes)
}

pub fn read_json<T: serde::de::DeserializeOwned>(file: &File, error: &str) -> Res<T> {
    serde_json::from_slice(&read_json_bytes(file, error)?).map_err(|_| error.into())
}

// Read only the raw regions so legacy files retain field presence without
// materializing a second copy of notes, automation and other project data.
fn check_legacy_audio_fields(bytes: &[u8]) -> Res<()> {
    #[derive(serde::Deserialize)]
    struct Tracks {
        tracks: Vec<Regions>,
    }
    #[derive(serde::Deserialize)]
    struct Regions {
        #[serde(default)]
        audio_regions: Vec<serde_json::Value>,
    }
    if let Ok(doc) = serde_json::from_slice::<Tracks>(bytes) {
        doc.tracks
            .iter()
            .flat_map(|track| &track.audio_regions)
            .try_for_each(AudioRegion::check_legacy_fields)?;
    }
    Ok(())
}

fn has_noise_profile_store(bytes: &[u8]) -> bool {
    #[derive(serde::Deserialize)]
    struct Document {
        master: MasterFields,
    }
    #[derive(serde::Deserialize)]
    struct MasterFields {
        noise_profiles: Option<serde::de::IgnoredAny>,
    }
    serde_json::from_slice::<Document>(bytes).is_ok_and(|doc| doc.master.noise_profiles.is_some())
}

pub fn read_project(path: &Path, missing: &str) -> Res<Project> {
    let file = regular_file(path).map_err(|_| missing)?;
    let bytes = read_json_bytes(&file, "invalid_project")?;
    let mut project: Project = serde_json::from_slice(&bytes).map_err(|_| {
        // Future layouts may fail strict deserialization before Project::validate.
        #[derive(serde::Deserialize)]
        struct Header {
            schema_version: serde_json::Value,
        }
        #[derive(serde::Deserialize)]
        struct Routing {
            tracks: Vec<Output>,
        }
        #[derive(serde::Deserialize)]
        struct Output {
            output_bus: Option<serde_json::Value>,
        }
        let header = serde_json::from_slice::<Header>(&bytes);
        if header.as_ref().is_ok_and(|h| h.schema_version == "1.0") {
            if let Err(code) = check_legacy_audio_fields(&bytes) {
                return code;
            }
            if let Ok(raw) = serde_json::from_slice(&bytes) {
                if let Err(code) = check_legacy_vocal_fx(&raw) {
                    return code;
                }
            }
        }
        match header {
            Ok(h) if schema(Some(&h.schema_version), "").is_err() => "unsupported_schema_version",
            Ok(h)
                if serde_json::from_slice::<Routing>(&bytes).is_ok_and(|r| {
                    r.tracks
                        .iter()
                        .any(|t| t.output_bus.as_ref().is_some_and(|id| !id.is_string()))
                }) =>
            {
                if h.schema_version == "1.0" {
                    "unsupported_mix_buses"
                } else {
                    "invalid_output_bus"
                }
            }
            Ok(h)
                if serde_json::from_slice::<serde_json::Value>(&bytes).is_ok_and(|v| {
                    v["tracks"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .chain([&v["master"]])
                        .flat_map(|t| t["effects"].as_array().into_iter().flatten())
                        .any(|fx| {
                            fx.get("spatial_mode").is_some_and(|m| !m.is_string())
                                || fx["parameters"].get("spatial_mode").is_some()
                        })
                }) =>
            {
                if h.schema_version == "1.0" {
                    "effect_requires_schema_2"
                } else {
                    "effect_parameter_invalid"
                }
            }
            _ => "invalid_project",
        }
        .to_owned()
    })?;
    if project.schema_version == "1.0" && has_noise_profile_store(&bytes) {
        return err("noise_profiles_require_schema_2");
    }
    if project.schema_version == "1.0" && project.tracks.iter().any(|t| !t.audio_regions.is_empty())
    {
        check_legacy_audio_fields(&bytes)?;
    }
    project.validate()?;
    crate::protocol::transactions::verify_stamp(&project)?;
    if project.commit_identity.is_none()
        && (project.needs_version_refresh()
            || project.mix_buses.as_ref().is_some_and(|b| {
                b.get("groups").is_some()
                    || b.get("send_automation").is_some()
                    || b["master"].get("gain_automation").is_some()
            }))
    {
        project.omit_empty_extensions();
        project.refresh_version();
    }
    Ok(project)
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

#[cfg(unix)]
fn c_name(name: &OsStr) -> Res<CString> {
    CString::new(name.as_bytes()).map_err(|_| "invalid_output_path".into())
}

// A preview may have no session, and recordings live at workspace level too.
pub fn check_media_output(path: &Path) -> Res<()> {
    if path.iter().any(|part| {
        part.to_string_lossy()
            .trim_end_matches(['.', ' '])
            .eq_ignore_ascii_case("media")
    }) {
        return err("invalid_protected_output");
    }
    Ok(())
}

pub fn publish_vocal_bundle(from: &Path, to: &Path) -> Res<()> {
    let parent = |path: &Path| {
        if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
            return err("invalid_output_dir");
        }
        path.parent()
            .ok_or("invalid_output_dir")?
            .canonicalize()
            .map_err(|_| "invalid_output_dir".into())
    };
    let staging_parent = parent(from)?;
    let destination_parent = parent(to)?;
    if staging_parent != destination_parent {
        return err("invalid_output_dir");
    }
    check_media_output(to)?;
    check_media_output(&staging_parent)?;
    let staging_name = from
        .file_name()
        .filter(|name| name.to_string_lossy().starts_with(".master-vocal-export-"))
        .ok_or("invalid_output_dir")?;
    let staging = staging_parent.join(staging_name);
    if !staging.symlink_metadata().is_ok_and(|m| m.is_dir())
        || !staging.canonicalize().is_ok_and(|path| path == staging)
        || !staging
            .join("manifest.json")
            .symlink_metadata()
            .is_ok_and(|m| m.is_file())
    {
        return err("invalid_output_dir");
    }
    let destination = destination_parent.join(to.file_name().ok_or("invalid_output_dir")?);
    publish_directory(&staging, &destination)
}

// Never fall back to an ordinary rename: even an empty destination is owned
// by someone else. Staging remains with the caller on every failure.
pub fn publish_directory(from: &Path, to: &Path) -> Res<()> {
    check_media_output(to)?;
    #[cfg(unix)]
    let result = {
        let src = c_name(from.as_os_str())?;
        let dst = c_name(to.as_os_str())?;
        #[cfg(target_os = "linux")]
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                src.as_ptr(),
                libc::AT_FDCWD,
                dst.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        #[cfg(target_os = "macos")]
        let rc = unsafe { libc::renamex_np(src.as_ptr(), dst.as_ptr(), libc::RENAME_EXCL) };
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let rc = -1;
        (rc != 0).then(std::io::Error::last_os_error)
    };
    #[cfg(windows)]
    let result = {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
        let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
        let (src, dst) = (wide(from), wide(to));
        (unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } == 0)
            .then(std::io::Error::last_os_error)
    };
    let Some(cause) = result else {
        return Ok(());
    };
    if cause.kind() == std::io::ErrorKind::AlreadyExists || to.symlink_metadata().is_ok() {
        err("destination_exists")
    } else {
        err("atomic_rename_failed")
    }
}

#[cfg(unix)]
pub struct Target {
    parent: File,
    name: CString,
}

#[cfg(unix)]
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
        check_media_output(path)?;
        let reserved = |name: &OsStr| {
            matches!(
                name.to_str(),
                Some(
                    "project.before-clips.json"
                        | "project.mproj.json"
                        | "sound_registry.json"
                        | "sound_packs.json"
                )
            ) || name.as_bytes().ends_with(b".lock")
        };
        if reserved(path_name(path)?) {
            return err("invalid_protected_output");
        }
        let (target, identity) = Self::open(path, create_parent)?;
        check_media_output(&identity)?;
        // Publication uses the opened directory. A final symlink cannot be an output.
        let mut metadata = std::mem::MaybeUninit::<libc::stat>::uninit();
        let result = unsafe {
            libc::fstatat(
                target.parent.as_raw_fd(),
                target.name.as_ptr(),
                metadata.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if result == 0 {
            // fstatat initialized the buffer on success.
            if unsafe { metadata.assume_init() }.st_mode & libc::S_IFMT == libc::S_IFLNK {
                return err("invalid_protected_output");
            }
        } else if std::io::Error::last_os_error().kind() != std::io::ErrorKind::NotFound {
            return err("invalid_output_path");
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

    pub fn output_path(&self) -> Res<PathBuf> {
        Ok(opened_path(&self.parent)
            .map_err(|_| "invalid_output_path")?
            .join(OsStr::from_bytes(self.name.as_bytes())))
    }

    // Keep the old inode reachable until every bundle member is durable.
    // Use the pinned parent for both backup and rollback, just like publish.
    fn backup(&self) -> Res<Option<CString>> {
        let fd = self.parent.as_raw_fd();
        let backup = c_name(OsStr::new(&format!(".hme-{}.bak", unique())))?;
        if unsafe { libc::linkat(fd, self.name.as_ptr(), fd, backup.as_ptr(), 0) } == 0 {
            Ok(Some(backup))
        } else if std::io::Error::last_os_error().kind() == std::io::ErrorKind::NotFound {
            Ok(None)
        } else {
            err("atomic_backup_failed")
        }
    }

    fn finish_backup(&self, backup: Option<CString>, restore: bool) -> std::io::Result<()> {
        let fd = self.parent.as_raw_fd();
        let result = match (restore, backup) {
            (true, Some(name)) => unsafe {
                libc::renameat(fd, name.as_ptr(), fd, self.name.as_ptr())
            },
            (true, None) => unsafe { libc::unlinkat(fd, self.name.as_ptr(), 0) },
            (false, Some(name)) => unsafe { libc::unlinkat(fd, name.as_ptr(), 0) },
            (false, None) => return Ok(()),
        };
        if result != 0 {
            return Err(std::io::Error::last_os_error());
        }
        if restore {
            self.parent.sync_all()?;
        }
        Ok(())
    }

    pub fn stage(&self) -> Res<(Stage<'_>, File)> {
        self.stage_with_open_error(|_| "atomic_open_failed".into())
    }

    pub fn stage_with_open_error(
        &self,
        open_error: impl Fn(std::io::Error) -> String,
    ) -> Res<(Stage<'_>, File)> {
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
            return Err(open_error(std::io::Error::last_os_error()));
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

#[cfg(unix)]
pub struct Stage<'a> {
    target: &'a Target,
    name: CString,
    renamed: bool,
}

#[cfg(unix)]
impl Stage<'_> {
    pub fn publish(mut self) -> Res<()> {
        #[cfg(test)]
        if RENAME_FAILURE.replace(false) {
            return err("atomic_rename_failed");
        }
        let fd = self.target.parent.as_raw_fd();
        if unsafe { libc::renameat(fd, self.name.as_ptr(), fd, self.target.name.as_ptr()) } != 0 {
            return err("atomic_rename_failed");
        }
        self.renamed = true;
        #[cfg(test)]
        check_publish_sync_failure()?;
        self.target
            .parent
            .sync_all()
            .map_err(|_| DIR_SYNC_FAILED.into())
    }
}

#[cfg(unix)]
impl Drop for Stage<'_> {
    fn drop(&mut self) {
        if !self.renamed {
            unsafe { libc::unlinkat(self.target.parent.as_raw_fd(), self.name.as_ptr(), 0) };
        }
    }
}

/// A later rename or sync failure must also roll back earlier WAVs.
/// A sync error occurs *after* the failing member has been renamed.
pub fn publish_bundle(stages: Vec<Stage<'_>>) -> Res<()> {
    let mut backups = Vec::with_capacity(stages.len());
    // Preflight all replacements before publishing the first file.
    let mut published = 0;
    let result = (|| {
        for stage in &stages {
            backups.push((stage.target, stage.target.backup()?));
        }
        for stage in stages {
            let result = stage.publish();
            if result.is_ok() || result.as_ref().is_err_and(|code| code == DIR_SYNC_FAILED) {
                published += 1;
            }
            result?;
        }
        Ok(())
    })();
    finish_bundle(backups, published, result)
}

#[cfg(unix)]
type BackupName = CString;
#[cfg(windows)]
type BackupName = PathBuf;

fn finish_bundle(
    backups: Vec<(&Target, Option<BackupName>)>,
    published: usize,
    result: Res<()>,
) -> Res<()> {
    let mut failures = Vec::new();
    for (i, (target, backup)) in backups.into_iter().enumerate().rev() {
        let restore = result.is_err() && i < published;
        // Cleanup of redundant links is best effort. Never discard a backup
        // after a failed restore, and still attempt every earlier member.
        if let Err(error) = target.finish_backup(backup, restore) {
            if restore {
                failures.push(serde_json::json!({"index":i,"os_error":error.raw_os_error()}));
            }
        }
    }
    if !failures.is_empty() {
        let details = serde_json::json!({
            "cause":"atomic_rollback_failed",
            "publish_error":result.err(),
            "rollback_failures":failures,
            "recovery_hint":"check_bundle_outputs_and_retained_backups_then_reopen_before_retry"
        });
        return Err(format!("state_uncertain|{details}"));
    }
    result
}

#[test]
fn bundle_rollback_preserves_failed_backup_and_continues_after_errors() {
    let dir = tempfile::tempdir().unwrap();
    let paths = ["first.wav", "old.wav", "new.wav", "pending.wav"].map(|n| dir.path().join(n));
    for i in [0, 1, 3] {
        fs::write(&paths[i], [i as u8]).unwrap();
    }
    let targets = paths
        .each_ref()
        .map(|path| Target::artifact(path, &[], false).unwrap());
    let backups = targets.iter().map(|t| (t, t.backup().unwrap())).collect();
    for target in &targets[..3] {
        target.write_bytes(b"published").unwrap();
    }
    // Block both rename and unlink without relying on permissions or races.
    for path in &paths[1..3] {
        fs::remove_file(path).unwrap();
        fs::create_dir(path).unwrap();
    }
    let code = finish_bundle(backups, 3, err("atomic_rename_failed")).unwrap_err();
    assert!(uncertain(&code));
    let response = crate::protocol::failure(&serde_json::json!({"op":"render_bundle"}), &code);
    assert_eq!(response["error_category"], "uncertain");
    assert_eq!(response["cause"], "atomic_rollback_failed");
    assert_eq!(response["publish_error"], "atomic_rename_failed");
    assert_eq!(response["rollback_failures"][0]["index"], 2);
    assert_eq!(response["rollback_failures"][1]["index"], 1);
    assert_eq!(fs::read(&paths[0]).unwrap(), [0]);
    assert_eq!(fs::read(&paths[3]).unwrap(), [3]);
    let retained: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "bak"))
        .collect();
    assert_eq!(retained.len(), 1);
    assert_eq!(fs::read(&retained[0]).unwrap(), [1]);
}

#[test]
fn bundle_sync_failure_restores_previous_files_and_removes_new_members() {
    let dir = tempfile::tempdir().unwrap();
    let master = dir.path().join("master.wav");
    fs::write(&master, b"previous").unwrap();
    let targets = ["master.wav", "member.wav", "group_mix.wav"]
        .map(|name| Target::artifact(&dir.path().join(name), &[], false).unwrap());
    let stages = targets
        .iter()
        .map(|target| target.stage().unwrap().0)
        .collect();
    SYNC_FAILURE.set(3);
    assert_eq!(publish_bundle(stages).unwrap_err(), DIR_SYNC_FAILED);
    assert_eq!(fs::read(master).unwrap(), b"previous");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[cfg(test)]
thread_local! {
    pub static RENAME_FAILURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    pub static SYNC_FAILURE: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn check_publish_sync_failure() -> Res<()> {
    let fail = SYNC_FAILURE.with(|count| {
        let n = count.get();
        count.set(n.saturating_sub(1));
        n == 1
    });
    if fail {
        err(DIR_SYNC_FAILED)
    } else {
        Ok(())
    }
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
        // Budget the exact on-disk representation before even creating a clip backup.
        let bytes = bounded_json(project, true, MAX_JSON_BYTES)?;
        if self.project.tracks.iter().all(|t| t.clips.is_empty())
            && project.tracks.iter().any(|t| !t.clips.is_empty())
        {
            let backup = self.dir.join("project.before-clips.json");
            match fs::hard_link(self.dir.join("project.mproj.json"), &backup) {
                Ok(()) => (),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    regular_file(&backup).map_err(|_| "clip_backup_failed")?;
                }
                Err(_) => return err("clip_backup_failed"),
            }
            #[cfg(unix)]
            File::open(&self.dir)
                .and_then(|f| f.sync_all())
                .map_err(|_| "clip_backup_failed")?;
        }
        atomic_bytes(&self.dir.join("project.mproj.json"), &bytes).map_err(|e| {
            if e == DIR_SYNC_FAILED {
                "save_verify_uncertain".into()
            } else {
                e
            }
        })
    }
    fn checkpoint_path(&self, id: &str) -> Res<PathBuf> {
        if id.len() != 32 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return err("invalid_checkpoint_id");
        }
        Ok(self.dir.join(format!(".checkpoint-{id}.json")))
    }
    pub fn save_checkpoint(&self, id: &str) -> Res<()> {
        atomic_json(&self.checkpoint_path(id)?, &self.project)
    }
    pub fn read_checkpoint(&self, id: &str) -> Res<Project> {
        Self::read_document(&self.checkpoint_path(id)?, "checkpoint_not_found")
    }
    pub fn read(dir: &Path) -> Res<Project> {
        Self::read_document(&dir.join("project.mproj.json"), "session_missing")
    }
    fn read_document(path: &Path, missing: &str) -> Res<Project> {
        let mut p = read_project(path, missing)?;
        for t in &mut p.tracks {
            for a in &mut t.audio_regions {
                if Path::new(&a.source_path).is_relative() {
                    let dir = path.parent().ok_or("invalid_audio_path")?;
                    let media = dir
                        .join(&a.source_path)
                        .canonicalize()
                        .map_err(|_| "audio_source_missing")?;
                    if !media.starts_with(dir) {
                        return err("external_media_authorization_required");
                    }
                    a.source_path = media.to_str().ok_or("invalid_audio_path")?.into();
                }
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
