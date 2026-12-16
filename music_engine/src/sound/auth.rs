use crate::{model::*, state};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub(crate) struct FileIdentity {
    pub dev: u64,
    pub ino: u64,
    pub len: u64,
    pub mtime: (i64, i64),
    pub ctime: (i64, i64),
}

impl FileIdentity {
    pub fn read(file: &File, code: &str) -> Res<Self> {
        let m = file.metadata().map_err(|_| code)?;
        if !m.is_file() {
            return err(code);
        }
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        #[cfg(unix)]
        return Ok(Self {
            dev: m.dev(),
            ino: m.ino(),
            len: m.len(),
            mtime: (m.mtime(), m.mtime_nsec()),
            ctime: (m.ctime(), m.ctime_nsec()),
        });
        #[cfg(windows)]
        {
            let (dev, ino, modified, changed) =
                state::windows_file_identity(file).map_err(|_| code)?;
            Ok(Self {
                dev,
                ino,
                len: m.len(),
                mtime: (modified, 0),
                ctime: (changed, 0),
            })
        }
    }
}

pub(crate) struct AuthorizedFile {
    pub file: File,
    pub identity: FileIdentity,
    pub canonical_path: PathBuf,
}

impl AuthorizedFile {
    pub fn verify(&self) -> Res<()> {
        if FileIdentity::read(&self.file, "sound_source_changed")? != self.identity {
            return err("sound_source_changed");
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
pub(super) struct Scope<'a> {
    pub base_root: Option<&'a Path>,
    pub allowed_roots: &'a [PathBuf],
    pub environment_roots: &'a [PathBuf],
    // Older SF2 registrations and imports permit aliases within their authorized roots.
    pub allow_leaf_alias: bool,
    pub managed: bool,
}

impl Scope<'_> {
    pub const EXPLICIT: Self = Self {
        base_root: None,
        allowed_roots: &[],
        environment_roots: &[],
        allow_leaf_alias: false,
        managed: false,
    };
}

pub(super) fn open_authorized_sound_file(
    path: &Path,
    scope: Scope<'_>,
    code: &str,
) -> Res<AuthorizedFile> {
    let canonical_path = path.canonicalize().map_err(|_| code)?;
    if scope
        .base_root
        .is_some_and(|r| !canonical_path.starts_with(r))
        || [scope.allowed_roots, scope.environment_roots]
            .iter()
            .any(|roots| !roots.is_empty() && !roots.iter().any(|r| canonical_path.starts_with(r)))
    {
        return err("invalid_pack_path_escape");
    }
    // In strict mode open the requested leaf, so O_NOFOLLOW also rejects a
    // symlink introduced before open. Ancestor swaps are checked on the FD.
    let file = state::regular_file(if scope.allow_leaf_alias {
        &canonical_path
    } else {
        path
    })
    .map_err(|_| code)?;
    if state::opened_path(&file).map_err(|_| code)? != canonical_path {
        return err(code);
    }
    if scope.managed {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if file.metadata().map_err(|_| code)?.nlink() != 1
                || state::absolute(path)? != canonical_path
            {
                return err("sound_source_unsafe");
            }
        }
        #[cfg(windows)]
        state::require_single_link(&file)?;
        if path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
        {
            return err("invalid_pack_path_escape");
        }
    }
    let identity = FileIdentity::read(&file, code)?;
    Ok(AuthorizedFile {
        file,
        identity,
        canonical_path,
    })
}

pub(super) fn canonical_roots(paths: impl IntoIterator<Item = PathBuf>) -> Res<Vec<PathBuf>> {
    paths
        .into_iter()
        .map(|p| {
            let p = p.canonicalize().map_err(|_| "invalid_allowed_roots")?;
            if !p.is_dir() {
                return err("invalid_allowed_roots");
            }
            Ok(p)
        })
        .collect()
}

pub(super) fn requested_roots(request: &serde_json::Value) -> Res<Vec<PathBuf>> {
    let Some(roots) = request.get("allowed_roots") else {
        return Ok(vec![]);
    };
    let roots = roots
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or("invalid_allowed_roots")?;
    canonical_roots(
        roots
            .iter()
            .map(|root| {
                root.as_str()
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .ok_or("invalid_allowed_roots")
            })
            .collect::<Result<Vec<_>, _>>()?,
    )
}

pub(super) fn intersect_roots(old: Vec<PathBuf>, requested: Vec<PathBuf>) -> Res<Vec<PathBuf>> {
    if old.is_empty() {
        return Ok(requested);
    }
    if requested.is_empty() {
        return Ok(old);
    }
    let mut intersection = Vec::new();
    for a in &old {
        for b in &requested {
            if a.starts_with(b) {
                intersection.push(a.clone());
            } else if b.starts_with(a) {
                intersection.push(b.clone());
            }
        }
    }
    intersection.sort_unstable();
    intersection.dedup();
    if intersection.is_empty() {
        return err("invalid_pack_path_escape");
    }
    Ok(intersection)
}

pub(super) fn environment_roots() -> Res<Vec<PathBuf>> {
    match std::env::var_os("HME_ALLOWED_SOUND_DIRS").filter(|v| !v.is_empty()) {
        Some(value) => canonical_roots(std::env::split_paths(&value)),
        None => Ok(vec![]),
    }
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub(super) struct Dependency {
    path: PathBuf,
    identity: FileIdentity,
}

impl Dependency {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl From<&AuthorizedFile> for Dependency {
    fn from(file: &AuthorizedFile) -> Self {
        Self {
            path: file.canonical_path.clone(),
            identity: file.identity,
        }
    }
}

pub(super) fn recheck(dependencies: &[Dependency], scope: Scope<'_>) -> Res<()> {
    for dependency in dependencies {
        let file = open_authorized_sound_file(&dependency.path, scope, "sound_source_changed")?;
        if file.canonical_path != dependency.path || file.identity != dependency.identity {
            return err("sound_source_changed");
        }
    }
    Ok(())
}
