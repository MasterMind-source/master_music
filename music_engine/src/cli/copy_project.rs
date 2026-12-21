// Copy a single released Lite project into a private, newly-created desktop task.
use crate::{
    dsp::audio_io, model::*, sound::auth::FileIdentity, state, validate_wav, MAX_AUDIO_SOURCE_BYTES,
};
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
        let mut remaining = MAX_AUDIO_SOURCE_BYTES;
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
            let mut file = state::regular_file(&path).map_err(|_| "audio_source_missing")?;
            if state::opened_path(&file).map_err(|_| "audio_source_changed")? != path {
                return err("audio_source_changed");
            }
            let identity = FileIdentity::read(&file, "audio_source_missing")?;
            let size = identity.len;
            remaining = remaining.checked_sub(size).ok_or("audio_budget_exceeded")?;
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(ext.as_str(), "wav" | "flac") {
                return err("unsupported_audio_format");
            }
            if ext == "wav" {
                validate_wav(&mut file, size)?;
            }
            let target = dest.join(format!("media-{}.{}", copied.len() + 1, ext));
            let mut out = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&target)
                .map_err(|_| "project_copy_failed")?;
            if std::io::copy(&mut (&file).take(size + 1), &mut out)
                .map_err(|_| "project_copy_failed")?
                != size
                || FileIdentity::read(&file, "audio_source_changed")? != identity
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

#[cfg(test)]
mod tests {
    use super::*;

    fn project_with_wav(source: &Path) -> PathBuf {
        fs::create_dir(source).unwrap();
        let wav = source.join("source.wav");
        crate::test_fixtures::wav(&wav, 48_000, 16, false, 1);
        let mut project = crate::protocol::project::empty();
        let mut track = Track::new("t1".into(), "Sample".into(), "audio".into());
        track.audio_regions.push(AudioRegion {
            region_id: "a1".into(),
            position_samples: 0,
            length_samples: 12_000,
            source: "source.wav".into(),
            source_path: "source.wav".into(),
            source_sample_rate: 48_000,
            source_frames: 12_000,
            sha256: state::hash(&fs::read(&wav).unwrap()),
            offset_samples: 0,
            gain_db: 0.0,
            fade_in_samples: 0,
            fade_out_samples: 0,
            vocal_edit: None,
            vocal_split_context: None,
        });
        project.tracks.push(track);
        state::atomic_json(&source.join("project.mproj.json"), &project).unwrap();
        wav
    }

    #[test]
    fn copy_project_checks_media_ceiling_and_cleans_up() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let dest = dir.path().join("destination");
        let wav = project_with_wav(&source);
        fs::OpenOptions::new()
            .write(true)
            .open(wav)
            .unwrap()
            .set_len(MAX_AUDIO_SOURCE_BYTES + 1)
            .unwrap();
        assert_eq!(
            copy(&source, &dest, None, true).unwrap_err(),
            "audio_budget_exceeded"
        );
        assert!(!dest.exists());
        assert!(!fs::read_dir(dir.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".copy-")));
    }

    #[test]
    fn copy_project_streams_valid_wav_and_rejects_oversized_header() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let wav = project_with_wav(&source);
        let dest = dir.path().join("destination");
        let mut bytes = fs::read(&wav).unwrap();
        assert_eq!(copy(&source, &dest, None, true).unwrap()["media_files"], 1);
        assert_eq!(fs::read(dest.join("media-1.wav")).unwrap(), bytes);

        bytes[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
        fs::write(wav, bytes).unwrap();
        let invalid = dir.path().join("invalid");
        assert_eq!(
            copy(&source, &invalid, None, true).unwrap_err(),
            "wav_capacity_exceeded"
        );
        assert!(!invalid.exists());
    }
}
