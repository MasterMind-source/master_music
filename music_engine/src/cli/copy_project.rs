// Copy a single released Lite project into a private, newly-created desktop task.
use crate::{dsp::audio_io, model::*, state};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub(super) fn copy(
    source: &Path,
    destination: &Path,
    media_root: Option<&Path>,
    relative_media: bool,
) -> Res<Value> {
    let (source, _lease) = state::Session::acquire(source, false)?;
    let mut p = state::read_project(&source.join("project.mproj.json"), "invalid_project")?;
    let authorized = media_root
        .map(Path::canonicalize)
        .transpose()
        .map_err(|_| "invalid_media_directory")?;
    let (published, _dest_lease) = state::Session::acquire(destination, true)?;
    let dest = published.with_file_name(format!(".copy-{}", state::unique()));
    fs::create_dir(&dest).map_err(|_| "project_copy_failed")?;
    let result = (|| {
        let mut copied = HashMap::<PathBuf, (PathBuf, String)>::new();
        let mut remaining = 512u64 * 1024 * 1024;
        for r in p.tracks.iter_mut().flat_map(|t| &mut t.audio_regions) {
            let path = source
                .join(&r.source_path)
                .canonicalize()
                .map_err(|_| "audio_source_missing")?;
            if !path.starts_with(&source)
                && !authorized
                    .as_ref()
                    .is_some_and(|root| path.starts_with(root))
            {
                return err("external_media_authorization_required");
            }
            if let Some((dest, hash)) = copied.get(&path) {
                if &r.sha256 != hash {
                    return err("audio_source_changed");
                }
                r.source_path = dest.to_str().ok_or("invalid_audio_path")?.into();
                continue;
            }
            let file = state::regular_file(&path).map_err(|_| "audio_source_missing")?;
            if state::opened_path(&file).map_err(|_| "audio_source_changed")? != path {
                return err("audio_source_changed");
            }
            let size = file.metadata().map_err(|_| "audio_source_missing")?.len();
            remaining = remaining.checked_sub(size).ok_or("audio_budget_exceeded")?;
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(ext.as_str(), "wav" | "flac") {
                return err("unsupported_audio_format");
            }
            let target = dest.join(format!("media-{}.{}", copied.len() + 1, ext));
            let mut out = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&target)
                .map_err(|_| "project_copy_failed")?;
            if std::io::copy(&mut file.take(size + 1), &mut out)
                .map_err(|_| "project_copy_failed")?
                != size
            {
                return err("audio_source_changed");
            }
            out.sync_all().map_err(|_| "project_copy_failed")?;
            drop(out);
            r.source_path = target.to_str().ok_or("invalid_audio_path")?.into();
            audio_io::verify(r)?;
            copied.insert(path, (target, r.sha256.clone()));
        }
        // Portable exports retain sound bindings, but never redistribute custom sound packages.
        if !relative_media {
            crate::sound::Catalog::new()?.copy_sounds(&p, &source, &dest)?;
        }
        for r in p.tracks.iter_mut().flat_map(|t| &mut t.audio_regions) {
            let name = Path::new(&r.source_path)
                .file_name()
                .ok_or("invalid_audio_path")?;
            let path = if relative_media {
                r.source = name.to_str().ok_or("invalid_audio_path")?.into();
                PathBuf::from(name)
            } else {
                published.join(name)
            };
            r.source_path = path.to_str().ok_or("invalid_audio_path")?.into();
        }
        p.commit_identity = None;
        p.session_id = format!("desktop-{}", state::unique());
        p.dirty = false;
        state::atomic_json(&dest.join("project.mproj.json"), &p)?;
        fs::rename(&dest, &published).map_err(|_| "project_copy_failed")?;
        Ok(json!({"tracks":p.tracks.len(),"media_files":copied.len()}))
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(dest);
    }
    result
}
