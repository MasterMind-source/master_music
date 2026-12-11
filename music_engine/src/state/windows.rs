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
    Foundation::{GENERIC_READ, GENERIC_WRITE},
    Storage::FileSystem::*,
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
        let mut directories = vec![];
        for dir in real.ancestors().collect::<Vec<_>>().into_iter().rev() {
            let f = OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(dir)
                .map_err(|_| "atomic_open_failed")?;
            let m = f.metadata().map_err(|_| "atomic_open_failed")?;
            if !m.is_dir() || m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return err("invalid_output_path");
            }
            directories.push(f);
        }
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
        let (target, full) = Self::open(path, create_parent)?;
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
    pub fn stage(&self) -> Res<(Stage<'_>, File)> {
        let temp = self.path.with_file_name(format!(".hme-{}.tmp", unique()));
        let f = OpenOptions::new()
            .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE)
            .create_new(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_WRITE_THROUGH)
            .open(temp)
            .map_err(|_| "atomic_open_failed")?;
        let writer = f.try_clone().map_err(|_| "atomic_open_failed")?;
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
    target: &'a Target,
    f: File,
    published: bool,
}
impl Stage<'_> {
    pub fn publish(mut self) -> Res<()> {
        let wide: Vec<_> = self.target.path.as_os_str().encode_wide().collect();
        let len = (offset_of!(FILE_RENAME_INFO, FileName) + wide.len() * 2)
            .max(size_of::<FILE_RENAME_INFO>());
        let mut bytes = vec![0usize; len.div_ceil(size_of::<usize>())];
        unsafe {
            let info = bytes.as_mut_ptr().cast::<FILE_RENAME_INFO>();
            (*info).Anonymous.ReplaceIfExists = true;
            (*info).FileNameLength = (wide.len() * 2) as u32;
            std::ptr::copy_nonoverlapping(
                wide.as_ptr(),
                std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(),
                wide.len(),
            );
            if SetFileInformationByHandle(
                self.f.as_raw_handle(),
                FileRenameInfo,
                info.cast(),
                len as u32,
            ) == 0
            {
                return err("atomic_rename_failed");
            }
        }
        self.published = true;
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
