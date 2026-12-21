//! Windows file identity, writer leases and same-directory atomic publication.
use super::*;
use std::{
    ffi::OsString,
    io,
    mem::{offset_of, size_of},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
};
use windows_sys::Win32::{
    Foundation::{ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED, GENERIC_READ, GENERIC_WRITE},
    Storage::FileSystem::*,
    System::WindowsProgramming::{
        FILE_RENAME_FLAG_POSIX_SEMANTICS, FILE_RENAME_FLAG_REPLACE_IF_EXISTS,
    },
};

pub(crate) fn windows_file_identity(f: &File) -> io::Result<(u64, u64, i64, i64)> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    unsafe {
        if GetFileInformationByHandle(f.as_raw_handle(), &mut info) == 0
            || GetFileInformationByHandleEx(
                f.as_raw_handle(),
                FileBasicInfo,
                (&mut basic as *mut FILE_BASIC_INFO).cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            ) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok((
        info.dwVolumeSerialNumber as u64,
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        basic.LastWriteTime,
        basic.ChangeTime,
    ))
}
pub fn opened_path(f: &File) -> io::Result<PathBuf> {
    let mut buf = vec![0u16; 512];
    loop {
        let n = unsafe {
            GetFinalPathNameByHandleW(f.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0)
        } as usize;
        if n == 0 {
            return Err(io::Error::last_os_error());
        }
        if n < buf.len() {
            return Ok(PathBuf::from(OsString::from_wide(&buf[..n])));
        }
        buf.resize(n + 1, 0);
    }
}
fn check(f: File) -> io::Result<File> {
    let m = f.metadata()?;
    if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 || !m.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(f)
}
pub fn regular_file(path: &Path) -> io::Result<File> {
    check(
        OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?,
    )
}
pub fn lock(path: &Path, blocking: bool) -> Res<File> {
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .and_then(check)
        .map_err(|_| "project_lock_failed")?;
    if blocking {
        f.lock().map_err(|_| "project_lock_failed")?;
    } else {
        f.try_lock().map_err(|e| match e {
            std::fs::TryLockError::WouldBlock => "ENGINE_BUSY",
            _ => "project_lock_failed",
        })?;
    }
    Ok(f)
}
fn pin_directories(path: &Path, access_mode: u32, share_mode: u32) -> Res<Vec<File>> {
    let mut directories = Vec::new();
    for dir in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let f = OpenOptions::new()
            .access_mode(access_mode)
            .share_mode(share_mode)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(dir)
            .map_err(|_| "atomic_open_failed")?;
        let m = f.metadata().map_err(|_| "atomic_open_failed")?;
        if !m.is_dir() || m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return err("invalid_output_path");
        }
        directories.push(f);
    }
    Ok(directories)
}

pub(crate) fn require_single_link(file: &File) -> Res<BY_HANDLE_FILE_INFORMATION> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
        || info.nNumberOfLinks != 1
    {
        return err("sound_source_unsafe");
    }
    Ok(info)
}

pub(crate) fn audio_snapshot(path: &Path, limit: u64, output: &mut impl Write) -> Res<()> {
    const UNSAFE: &str = "audio_read_source_unsafe";
    const SIZE: &str = "audio_read_size_limit_exceeded";
    let leaf = path_name(path).map_err(|_| UNSAFE)?;
    let leaf = leaf.to_str().ok_or(UNSAFE)?;
    if !path.is_absolute()
        || path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
        || leaf.contains(':')
        || leaf.ends_with(['.', ' '])
    {
        return err(UNSAFE);
    }
    let parent = path.parent().ok_or(UNSAFE)?;
    // Hold each requested ancestor open without following reparse points or
    // sharing write/delete access, then read the bounded snapshot from one handle.
    let _dirs = pin_directories(
        parent,
        FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ,
    )
    .map_err(|_| UNSAFE)?;
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                "audio_read_source_not_found"
            } else {
                UNSAFE
            }
        })
        .and_then(|f| check(f).map_err(|_| UNSAFE))?;
    let info = require_single_link(&file).map_err(|_| UNSAFE)?;
    let size = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
    if size == 0 || size > limit {
        return err(SIZE);
    }
    if io::copy(&mut file.take(size), output).map_err(|_| UNSAFE)? != size {
        return err("audio_read_source_changed");
    }
    Ok(())
}

pub struct Target {
    path: PathBuf,
    _directories: Vec<File>,
}
impl Target {
    pub(super) fn open(path: &Path, create_parent: bool) -> Res<(Self, PathBuf)> {
        let path = absolute(path)?;
        let name = path_name(&path)?;
        let text = name.to_str().ok_or("invalid_output_path")?;
        if text.contains(':') || text.ends_with(['.', ' ']) {
            return err("invalid_output_path");
        }
        let parent = path.parent().ok_or("invalid_output_path")?;
        if create_parent {
            fs::create_dir_all(parent).map_err(|_| "atomic_open_failed")?;
        }
        let real = parent.canonicalize().map_err(|_| "atomic_open_failed")?;
        let directories = pin_directories(
            &real,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
        )?;
        let path = real.join(name);
        Ok((
            Self {
                path: path.clone(),
                _directories: directories,
            },
            path,
        ))
    }
    pub fn artifact(path: &Path, protected: &[&Path], create_parent: bool) -> Res<Self> {
        check_media_output(path)?;
        let (target, full) = Self::open(path, create_parent)?;
        check_media_output(&full)?;
        let leaf = path_name(path)?.to_string_lossy().to_ascii_lowercase();
        if leaf.ends_with(".lock")
            || [
                "project.before-clips.json",
                "project.mproj.json",
                "sound_registry.json",
                "sound_packs.json",
            ]
            .contains(&leaf.as_str())
        {
            return err("invalid_protected_output");
        }
        if fs::symlink_metadata(&full)
            .is_ok_and(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
        {
            return err("invalid_protected_output");
        }
        let dest = regular_file(&full)
            .ok()
            .and_then(|f| windows_file_identity(&f).ok());
        for p in protected {
            if let Ok(protected) = p.canonicalize() {
                if full.to_string_lossy().to_lowercase()
                    == protected.to_string_lossy().to_lowercase()
                {
                    return err("invalid_protected_output");
                }
                if let (Some(a), Some(b)) = (
                    dest,
                    regular_file(&protected)
                        .ok()
                        .and_then(|f| windows_file_identity(&f).ok()),
                ) {
                    if (a.0, a.1) == (b.0, b.1) {
                        return err("invalid_protected_output");
                    }
                }
            }
        }
        Ok(target)
    }
    pub fn output_path(&self) -> Res<PathBuf> {
        Ok(self.path.clone())
    }
    pub(super) fn backup(&self) -> Res<Option<PathBuf>> {
        let backup = self.path.with_file_name(format!(".hme-{}.bak", unique()));
        match fs::hard_link(&self.path, &backup) {
            Ok(()) => Ok(Some(backup)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(_) => err("atomic_backup_failed"),
        }
    }

    pub(super) fn finish_backup(&self, backup: Option<PathBuf>, restore: bool) -> io::Result<()> {
        match (restore, backup) {
            (true, Some(path)) => fs::rename(path, &self.path),
            (true, None) => fs::remove_file(&self.path),
            (false, Some(path)) => fs::remove_file(path),
            (false, None) => Ok(()),
        }
    }

    pub fn stage(&self) -> Res<(Stage<'_>, File)> {
        self.stage_with_open_error(|_| "atomic_open_failed".into())
    }

    pub fn stage_with_open_error(
        &self,
        open_error: impl Fn(io::Error) -> String,
    ) -> Res<(Stage<'_>, File)> {
        let temp = self.path.with_file_name(format!(".hme-{}.tmp", unique()));
        let f = OpenOptions::new()
            .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE)
            .create_new(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_WRITE_THROUGH)
            .open(temp)
            .map_err(&open_error)?;
        let writer = f.try_clone().map_err(open_error)?;
        Ok((
            Stage {
                target: self,
                f,
                published: false,
            },
            writer,
        ))
    }
    pub fn write_bytes(&self, bytes: &[u8]) -> Res<()> {
        let (stage, mut f) = self.stage()?;
        f.write_all(bytes).map_err(|_| "atomic_write_failed")?;
        f.sync_all().map_err(|_| "atomic_sync_failed")?;
        stage.publish()
    }
}
pub struct Stage<'a> {
    pub(super) target: &'a Target,
    f: File,
    published: bool,
}
impl Stage<'_> {
    pub fn publish(mut self) -> Res<()> {
        #[cfg(test)]
        if RENAME_FAILURE.replace(false) {
            return err("atomic_rename_failed");
        }
        let wide: Vec<_> = self.target.path.as_os_str().encode_wide().collect();
        // FileName is NUL-terminated; FileNameLength counts only the path bytes.
        let path_bytes = wide.len() * size_of::<u16>();
        let len = (offset_of!(FILE_RENAME_INFO, FileName) + path_bytes + size_of::<u16>())
            .max(size_of::<FILE_RENAME_INFO>());
        let mut bytes = vec![0usize; len.div_ceil(size_of::<usize>())];
        unsafe {
            let info = bytes.as_mut_ptr().cast::<FILE_RENAME_INFO>();
            (*info).Anonymous.Flags =
                FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS;
            (*info).FileNameLength = path_bytes as u32;
            std::ptr::copy_nonoverlapping(
                wide.as_ptr(),
                std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(),
                wide.len(),
            );
            // Replace the directory entry while existing readers retain the old file.
            let buffer = info.cast();
            let rename = |kind| {
                SetFileInformationByHandle(self.f.as_raw_handle(), kind, buffer, len as u32) != 0
            };
            if !rename(FileRenameInfoEx) {
                let error = io::Error::last_os_error()
                    .raw_os_error()
                    .map(|code| code as u32);
                if !matches!(error, Some(ERROR_INVALID_PARAMETER | ERROR_NOT_SUPPORTED)) {
                    return err("atomic_rename_failed");
                }
                (*info).Anonymous.Flags = FILE_RENAME_FLAG_REPLACE_IF_EXISTS;
                if !rename(FileRenameInfo) {
                    return err("atomic_rename_failed");
                }
            }
        }
        self.published = true;
        #[cfg(test)]
        check_publish_sync_failure()?;
        self.f.sync_all().map_err(|_| DIR_SYNC_FAILED.into())
    }
}
impl Drop for Stage<'_> {
    fn drop(&mut self) {
        if !self.published {
            let info = FILE_DISPOSITION_INFO { DeleteFile: true };
            unsafe {
                SetFileInformationByHandle(
                    self.f.as_raw_handle(),
                    FileDispositionInfo,
                    (&info as *const FILE_DISPOSITION_INFO).cast(),
                    size_of::<FILE_DISPOSITION_INFO>() as u32,
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chinese_path_writer_lock_excludes_and_releases() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("中文 工程");
        fs::create_dir(&dir).unwrap();
        let path = dir.join("音轨.lock");
        let writer = lock(&path, true).unwrap();
        assert_eq!(lock(&path, false).unwrap_err(), "ENGINE_BUSY");
        drop(writer);
        drop(lock(&path, false).unwrap());
    }

    #[test]
    fn atomic_publish_preserves_open_readers() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("音色 库.json");
        fs::write(&path, b"old").unwrap();
        let mut reader = regular_file(&path).unwrap();

        crate::state::atomic_bytes(&path, b"new").unwrap();

        assert_eq!(fs::read(path).unwrap(), b"new");
        let mut retained = String::new();
        reader.read_to_string(&mut retained).unwrap();
        assert_eq!(retained, "old");
    }

    #[test]
    fn audio_snapshot_rejects_reparse_points_and_hard_links() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let audio = root.join("参考.wav");
        fs::write(&audio, b"snapshot").unwrap();
        let mut bytes = Vec::new();
        audio_snapshot(&audio, 8, &mut bytes).unwrap();
        assert_eq!(bytes, b"snapshot");
        assert_eq!(
            audio_snapshot(&audio, 7, &mut bytes).unwrap_err(),
            "audio_read_size_limit_exceeded"
        );

        let alias = root.join("alias.wav");
        std::os::windows::fs::symlink_file(&audio, &alias).unwrap();
        assert_eq!(
            audio_snapshot(&alias, 8, &mut bytes).unwrap_err(),
            "audio_read_source_unsafe"
        );

        let link = root.join("hard-linked.wav");
        fs::hard_link(&audio, link).unwrap();
        assert_eq!(
            audio_snapshot(&audio, 8, &mut bytes).unwrap_err(),
            "audio_read_source_unsafe"
        );
    }
}
