use crate::{
    dsp::{renderer, routing},
    model::*,
    sound::Catalog,
    state,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs, io::Read, path::Path};

#[derive(Default)]
struct Selection<'a> {
    sources: Option<HashSet<&'a str>>,
    tracks: Vec<&'a str>,
    groups: Vec<&'a str>,
}

fn id_array<'a>(value: &'a Value, error: &str) -> Res<Vec<&'a str>> {
    let mut seen = HashSet::new();
    value
        .as_array()
        .ok_or(error)?
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|id| seen.insert(*id))
                .ok_or_else(|| error.to_owned())
        })
        .collect()
}

fn selection<'a>(p: &'a Project, q: &'a Value) -> Res<Selection<'a>> {
    let mut selected = Selection::default();
    if let Some(legacy) = q.get("track_ids") {
        if q.get("source_track_ids").is_some() || q.get("output_targets").is_some() {
            return err("invalid_track_ids");
        }
        // Only a nonempty legacy array narrows the 2.0 master.
        match legacy {
            Value::String(s) if s == "all" => {
                if p.tracks.len() > renderer::MAX_TRACKS {
                    return err("render_budget_exceeded");
                }
                selected
                    .tracks
                    .extend(p.tracks.iter().map(|t| t.track_id.as_str()));
            }
            Value::Array(a) => {
                if a.len() > renderer::MAX_TRACKS {
                    return err("render_budget_exceeded");
                }
                selected.tracks = a
                    .iter()
                    .map(|v| v.as_str().ok_or("invalid_track_ids"))
                    .collect::<Result<_, _>>()?;
                let mut seen = HashSet::from(["master"]);
                for &id in &selected.tracks {
                    if !seen.insert(id) {
                        return err("invalid_track_ids");
                    }
                    p.track(id)?;
                }
                if p.schema_version == "2.0" && !a.is_empty() {
                    selected.sources = Some(selected.tracks.iter().copied().collect());
                }
            }
            _ => return err("invalid_track_ids"),
        }
        return Ok(selected);
    }

    if let Some(value) = q.get("source_track_ids") {
        let ids = id_array(value, "invalid_track_ids")?;
        if ids.is_empty() || ids.iter().any(|id| p.track(id).is_err()) {
            return err("invalid_track_ids");
        }
        selected.sources = Some(ids.into_iter().collect());
    }
    if let Some(targets) = q.get("output_targets") {
        const INVALID: &str = "invalid_output_targets";
        if !targets.as_object().is_some_and(|m| {
            m.keys()
                .all(|k| matches!(k.as_str(), "track_ids" | "group_ids"))
        }) {
            return err(INVALID);
        }
        if let Some(v) = targets.get("track_ids") {
            selected.tracks = id_array(v, INVALID)?;
            if selected.tracks.iter().any(|id| {
                p.track(id).is_err()
                    || selected
                        .sources
                        .as_ref()
                        .is_some_and(|ids| !ids.contains(id))
            }) {
                return err(INVALID);
            }
        }
        if let Some(v) = targets.get("group_ids") {
            selected.groups = id_array(v, INVALID)?;
            let groups = p.mix_buses.as_ref().and_then(|b| b["groups"].as_array());
            if selected
                .groups
                .iter()
                .any(|id| !groups.is_some_and(|list| list.iter().any(|b| b["bus_id"] == *id)))
            {
                return err(INVALID);
            }
        }
        if selected.tracks.len() > renderer::MAX_TRACKS
            || selected.groups.len() > routing::MAX_GROUPS
        {
            return err("render_budget_exceeded");
        }
    }
    Ok(selected)
}

fn filename(id: &str, group: bool) -> String {
    let safe: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if group {
        format!("group_{safe}.wav")
    } else {
        format!("{safe}.wav")
    }
}

fn output_dir(q: &Value) -> Res<&Path> {
    Ok(Path::new(
        q.get("out_dir")
            .or_else(|| q.get("path"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("invalid_output_dir")?,
    ))
}

pub fn render(p: &Project, c: &Catalog, q: &Value) -> Res<Value> {
    let trim = super::master_trim(q)?;
    if q.get("deliverables").is_some() || q.get("vocal_track_ids").is_some() {
        return render_song(p, c, q, trim);
    }
    let (start, end, tail) = renderer::range(p, q)?;
    let selected = selection(p, q)?;
    let ids: Vec<_> = std::iter::once("master")
        .chain(selected.tracks.iter().copied())
        .chain(selected.groups.iter().copied())
        .collect();
    let first_group = 1 + selected.tracks.len();
    let names: Vec<_> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| filename(id, i >= first_group))
        .collect();
    let mut used_names = HashSet::new();
    for name in &names {
        let key = if cfg!(any(windows, target_os = "macos")) {
            name.to_ascii_lowercase()
        } else {
            name.clone()
        };
        if !used_names.insert(key) {
            return err("invalid_track_filename_collision");
        }
    }
    let dir = output_dir(q)?;
    let targets = names
        .iter()
        .map(|name| c.artifact(&dir.join(name), true))
        .collect::<Res<Vec<_>>>()?;
    let outputs = ids.iter().copied().zip(&targets).collect::<Vec<_>>();
    let rendered = renderer::render_selected_wavs(
        p,
        c,
        &outputs,
        (start, end, tail),
        None,
        selected.sources.as_ref(),
        trim,
    )
    .map_err(|e| {
        if e == "wav_capacity_exceeded" {
            "render_budget_exceeded".to_owned()
        } else {
            e
        }
    })?;
    let mut tracks = Vec::new();
    let mut groups = Vec::new();
    for (i, meter) in rendered.metrics.into_iter().enumerate() {
        let id = ids[i];
        if i < first_group {
            tracks.push(json!({"track_id":id,"artifact":names[i],"metrics":meter.acoustic()}));
        } else {
            groups.push(json!({"bus_id":id, "node_id":format!("group:{id}"),"artifact":names[i],"metrics":meter.acoustic()}));
        }
    }
    let deltas:Vec<_>=tracks.iter().map(|r|json!({"track_id":r["track_id"],"gain_db_delta":r["metrics"]["suggested_gain_db"],"reason":"target peak -3 dBFS and RMS -18 dBFS, bounded suggestion only"})).collect();
    let mut result = json!({"master":tracks[0],"tracks":tracks[1..],"content_samples":end-start,"tail_samples":rendered.tail_samples,"start_samples":start,"end_samples":end,"suggested_mix_deltas":deltas});
    if !groups.is_empty() {
        result["groups"] = Value::Array(groups);
    }
    if !rendered.gr_stats.is_empty() {
        result["gr_stats"] = Value::Array(rendered.gr_stats);
    }
    if rendered.tail_truncated {
        result["tail_truncated"] = json!(true);
    }
    super::suggest_master_trim(&mut result);
    Ok(result)
}

const LIMIT_DBTP: f64 = -0.3;

fn rejected(form: &str, reason: &str, peak: Option<f64>) -> String {
    let details = json!({
        "deliverable":form,"reason":reason,"true_peak_dbtp":peak,"limit_dbtp":LIMIT_DBTP,
        "tail_truncated":reason == "tail_truncated","non_finite":reason == "non_finite_audio"
    });
    format!("true_peak_rejected|{details}")
}

fn delivery_error(form: &str, code: String) -> String {
    match code.as_str() {
        "tail_truncated" | "non_finite_audio" | "missing_true_peak" => rejected(form, &code, None),
        "wav_capacity_exceeded" => "render_budget_exceeded".into(),
        _ => code,
    }
}

fn render_song(p: &Project, c: &Catalog, q: &Value, trim: Option<f32>) -> Res<Value> {
    use renderer::SongForm;
    // Final delivery is always the complete song. An explicit tail budget
    // may reject a delivery, but never shorten or extend the common window.
    if [
        "track_ids",
        "source_track_ids",
        "output_targets",
        "start_samples",
        "end_samples",
        "start_beat",
        "end_beat",
    ]
    .iter()
    .any(|k| q.get(k).is_some())
    {
        return err("invalid_delivery_options");
    }
    let names = id_array(&q["deliverables"], "invalid_deliverables")?;
    let first = *names.first().ok_or("invalid_deliverables")?;
    let forms = names
        .iter()
        .map(|&id| match id {
            "master" => Ok(SongForm::Master),
            "instrumental" => Ok(SongForm::Instrumental),
            "vocal_dry" => Ok(SongForm::VocalDry),
            "vocal_wet" => Ok(SongForm::VocalWet),
            _ => err("invalid_deliverables"),
        })
        .collect::<Res<Vec<_>>>()?;
    let vocals = q
        .get("vocal_track_ids")
        .map(|v| id_array(v, "invalid_vocal_track_ids"))
        .transpose()?
        .unwrap_or_default();
    if vocals.is_empty() && forms.iter().any(|&f| f != SongForm::Master) {
        return err("invalid_vocal_track_ids");
    }

    let song = renderer::SongExport::new(p, &vocals, forms.len(), q)
        .map_err(|e| delivery_error(first, e))?;
    let total_frames = song.content_samples + song.natural_tail_samples;
    let dir = state::absolute(output_dir(q)?)?;
    // Validate the final leaf against protected paths without creating it.
    let destination = c.artifact(&dir, true).map_err(|code| {
        if dir.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
            "destination_exists".to_owned()
        } else {
            code
        }
    })?;
    let dir = destination.output_path()?;
    let parent = dir.parent().ok_or("invalid_output_dir")?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".vocal-export-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let staging = builder
        .tempdir_in(parent)
        .map_err(|_| "atomic_open_failed")?;
    let mut files = Vec::new();
    for (&name, form) in names.iter().zip(forms) {
        let filename = format!("{name}.wav");
        let path = staging.path().join(&filename);
        let target = c.artifact(&path, false)?;
        let rendered = song
            .render(c, form, &target, trim)
            .map_err(|e| delivery_error(name, e))?;
        // Wav validates the encoded f32 frames and meters the same samples
        // with the four-phase detector, including its drain at EOF.
        let meter = &rendered.metrics[0];
        let peak = meter.ebu["true_peak_dbtp"]
            .as_f64()
            .ok_or_else(|| rejected(name, "missing_true_peak", None))?;
        if !peak.is_finite() {
            return Err(rejected(name, "non_finite_audio", None));
        }
        if rendered.tail_truncated
            || rendered.tail_samples != song.natural_tail_samples
            || meter.basic()["frames"] != total_frames
        {
            return Err(rejected(name, "tail_truncated", Some(peak)));
        }
        if peak >= LIMIT_DBTP {
            return Err(rejected(name, "true_peak_exceeded", Some(peak)));
        }
        let file = state::regular_file(&path).map_err(|_| "export_failed")?;
        let mut hash = Sha256::new();
        let expected = 44 + total_frames as u64 * 8;
        let bytes =
            std::io::copy(&mut file.take(expected + 1), &mut hash).map_err(|_| "export_failed")?;
        if bytes != expected {
            return Err(rejected(name, "tail_truncated", Some(peak)));
        }
        files.push(json!({
            "deliverable":name,"filename":filename,"sha256":format!("{:x}", hash.finalize()),
            "bytes":bytes,"frames":total_frames,"sample_rate":p.sample_rate,"channels":2,
            "true_peak_dbtp":peak
        }));
    }
    let mut result = json!({
        "deliverables":names,"vocal_track_ids":vocals,"files":files,
        "sample_rate":p.sample_rate,"channels":2,"content_samples":song.content_samples,
        "common_pdc_samples":song.common_pdc_samples,"natural_tail_samples":song.natural_tail_samples,
        "total_frames":total_frames,"limit_dbtp":LIMIT_DBTP,
        "master_trim_db":q["master_trim_db"].as_f64().unwrap_or(0.),
        "routing_policy":{
            "solo":"Ignore track solo flags in all forms.",
            "groups":"Processed forms honor track and group mutes including member sends. Re-render groups from included sources only.",
            "returns":"Re-render post-fader sends and return chains from included sources only. Honor return mutes.",
            "sidechain_detectors":"Keep external keys bound. Excluded sources feed silence. Included detector-only keys retain project routing even when muted from the audio mix.",
            "master":"Master uses all sources, vocal_wet only vocal_track_ids, instrumental their complement. Each runs its own inserts, buses, master chain and final trim.",
            "vocal_dry":"Sum all explicitly selected vocals after clip gain, fades and vocal edits. Bypass mutes, trim, inserts, faders, sends, groups, returns and master processing."
        },
        "nonlinear_sum_caveat":"Nonlinear dynamics and limiters mean vocal_wet + instrumental is not guaranteed to reconstruct master bit-identically."
    });
    c.artifact(&staging.path().join("manifest.json"), false)?
        .write_bytes(&state::bounded_json(&result, true, state::MAX_JSON_BYTES)?)?;
    // A single same-filesystem rename is the only public change. Never
    // merge into a populated directory or remove an old delivery for retry.
    state::publish_directory(staging.path(), &dir)?;
    let _ = staging.keep();
    result["manifest"] = json!("manifest.json");
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{dsp::effects::Effect, protocol::Engine};

    const RATE: u32 = 8000;

    fn ok(engine: &mut Engine, q: Value) -> Value {
        let mut response = engine.handle(q);
        assert_eq!(response["status"], "succeeded", "{response}");
        response["result"].take()
    }

    fn engine(root: &Path) -> Engine {
        let mut engine = Engine::new().unwrap();
        ok(
            &mut engine,
            json!({"op":"create","path":root.join("project"),"sample_rate":RATE}),
        );
        engine
    }

    fn import(engine: &mut Engine, path: &Path, samples: impl IntoIterator<Item = f32>) -> String {
        let mut wav = hound::WavWriter::create(
            path,
            hound::WavSpec {
                channels: 1,
                sample_rate: RATE,
                bits_per_sample: 32,
                sample_format: hound::SampleFormat::Float,
            },
        )
        .unwrap();
        for x in samples {
            wav.write_sample(x).unwrap();
        }
        wav.finalize().unwrap();
        ok(
            engine,
            json!({"op":"audio_import","path":path,"track_name":"Audio"}),
        )["track_id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn bundle_song_tap_isolation_alignment_and_manifest() {
        let root = tempfile::tempdir().unwrap();
        let out = root.path().join("song");
        let mut e = engine(root.path());
        let voice = import(&mut e, &root.path().join("v.wav"), [0.25; 16000]);
        let backing = import(
            &mut e,
            &root.path().join("b.wav"),
            (0..16000).map(|i| if i == 0 || i == 8191 { 0.125 } else { 0. }),
        );
        let p = &mut e.session.as_mut().unwrap().project;
        let v = p.track_mut(&voice).unwrap();
        v.audio_regions[0].gain_db = -6.;
        v.audio_regions[0].fade_in_samples = 4;
        v.audio_regions[0].fade_out_samples = 4;
        v.mix.solo = true;
        v.mix.input_trim_db = Some(-3.);
        v.mix.gain_db = -3.;
        let mut eq = Effect::new("eq").unwrap();
        eq.set("master_gain", -12.).unwrap();
        v.effects = vec![eq, Effect::new("limiter").unwrap()];
        v.output_bus = Some("choir".into());
        let mut comp = Effect::new("compressor").unwrap();
        comp.set("threshold", -60.).unwrap();
        comp.set("attack", 0.1).unwrap();
        p.track_mut(&backing).unwrap().effects = vec![comp];
        p.master.effects = vec![Effect::new("limiter").unwrap()];
        p.mix_buses = Some(json!({
            "groups":[{"bus_id":"choir","gain_db":-6.0,"effects":[]}],
            "returns":[{"bus_id":"room","effects":[{"effect_id":"reverb","parameters":{"blend":1.0,"pre_delay_ms":30.0}}]}],
            "sends":[{"track_id":voice,"bus_id":"room","gain_db":-12.0}],
            "sidechains":[{"source_id":voice,"target_id":backing}]
        }));
        let forms = ["master", "instrumental", "vocal_dry", "vocal_wet"];
        let q = json!({"op":"render_bundle","request_id":"song-1","out_dir":out,
            "deliverables":forms,"vocal_track_ids":[voice]});
        let mut result = ok(&mut e, q.clone());
        assert_eq!(ok(&mut e, q), result);
        assert_eq!(
            result.as_object_mut().unwrap().remove("manifest").unwrap(),
            "manifest.json"
        );
        let manifest: Value =
            serde_json::from_slice(&fs::read(out.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(result, manifest);
        assert_eq!(fs::read_dir(&out).unwrap().count(), 5);
        assert_eq!(manifest["vocal_track_ids"], json!([voice]));
        assert_eq!(manifest["deliverables"], json!(forms));
        assert_eq!(manifest["common_pdc_samples"], 52);
        let tail = manifest["natural_tail_samples"].as_u64().unwrap() as usize;
        assert!(tail > 0);
        assert_eq!(manifest["total_frames"], 16000 + tail);
        assert!(manifest["nonlinear_sum_caveat"]
            .as_str()
            .unwrap()
            .contains("vocal_wet + instrumental is not guaranteed"));
        for key in ["solo", "groups", "returns", "sidechain_detectors"] {
            assert!(manifest["routing_policy"][key].is_string());
        }
        let read = |i: usize| {
            let file = &manifest["files"][i];
            assert_eq!(file["deliverable"], forms[i]);
            let name = format!("{}.wav", forms[i]);
            assert_eq!(file["filename"], name);
            let bytes = fs::read(out.join(name)).unwrap();
            assert_eq!(file["sha256"], state::hash(&bytes));
            assert_eq!(file["bytes"], bytes.len());
            assert_eq!(file["frames"], 16000 + tail);
            assert_eq!(file["sample_rate"], RATE);
            assert!(file["true_peak_dbtp"].as_f64().unwrap() < LIMIT_DBTP);
            let reader = hound::WavReader::new(bytes.as_slice()).unwrap();
            assert_eq!(reader.spec().channels, 2);
            assert_eq!(reader.spec().sample_rate, RATE);
            assert_eq!(reader.duration() as usize, 16000 + tail);
            reader
                .into_samples::<f32>()
                .step_by(2)
                .map(Result::unwrap)
                .collect::<Vec<_>>()
        };
        let [master, inst, dry, wet] = [0, 1, 2, 3].map(read);
        assert_eq!(master[0], 0.125);
        assert_eq!(master[3], wet[3]);
        assert!(master[8191] - wet[8191] < inst[8191]);
        for (i, &x) in inst.iter().enumerate() {
            assert_eq!(x, if i == 0 || i == 8191 { 0.125 } else { 0. });
        }
        assert_eq!(dry[0], 0.);
        assert_eq!(wet[0], 0.);
        assert!(dry[1] > 0. && dry[1] < dry[3]);
        assert!((dry[3] - 0.25 * 10f32.powf(-6. / 20.)).abs() < 1e-6);
        assert!((wet[3] - dry[3] * 10f32.powf(-24. / 20.)).abs() < 1e-6);
        assert_eq!(dry[15996], dry[3]);
        assert!(dry[15999..].iter().all(|&x| x == 0.));
        assert!(wet[16000..].iter().any(|x| x.abs() > 1e-6));
    }

    #[test]
    fn bundle_song_multiple_vocals_and_no_implicit_master() {
        let root = tempfile::tempdir().unwrap();
        let out = root.path().join("song");
        let mut e = engine(root.path());
        let a = import(&mut e, &root.path().join("a.wav"), [0.25, 0.125]);
        let b = import(&mut e, &root.path().join("b.wav"), [0.125, -0.125]);
        import(&mut e, &root.path().join("band.wav"), [0., 0.5]);
        let r = ok(
            &mut e,
            json!({"op":"render_bundle","out_dir":out,
            "deliverables":["vocal_wet","instrumental","vocal_dry"],
            "vocal_track_ids":[b,a],"master_trim_db":-6.0}),
        );
        assert_eq!(r["vocal_track_ids"], json!([b, a]));
        assert!(!out.join("master.wav").exists());
        let read = |name| {
            hound::WavReader::open(out.join(name))
                .unwrap()
                .into_samples::<f32>()
                .step_by(2)
                .take(2)
                .map(Result::unwrap)
                .collect::<Vec<_>>()
        };
        let trim = 10f64.powf(-6. / 20.) as f32;
        assert_eq!(read("vocal_dry.wav"), [0.375, 0.]);
        assert_eq!(read("vocal_wet.wav"), [0.375 * trim, 0.]);
        assert_eq!(read("instrumental.wav"), [0., 0.5 * trim]);
    }

    #[test]
    fn bundle_song_rejects_inter_sample_peak_on_last_file_without_publishing() {
        let root = tempfile::tempdir().unwrap();
        let out = root.path().join("song");
        let mut e = engine(root.path());
        // Sample peak is below the ceiling. The 4x interpolated peak is above.
        let voice = import(
            &mut e,
            &root.path().join("v.wav"),
            (0..128).map(|i| if i % 4 < 2 { 0.8 } else { -0.8 }),
        );
        let p = &mut e.session.as_mut().unwrap().project;
        p.tracks[0].mix.gain_db = -12.;
        let q = json!({"op":"render_bundle","out_dir":out,
            "deliverables":["master","instrumental","vocal_wet","vocal_dry"],"vocal_track_ids":[voice]});
        for existing in [false, true] {
            if existing {
                fs::create_dir(&out).unwrap();
                fs::write(out.join("master.wav"), b"original").unwrap();
            }
            let before = fs::read_dir(root.path()).unwrap().count();
            let r = e.handle(q.clone());
            assert_eq!(r["error_code"], "true_peak_rejected", "{r}");
            assert_eq!(r["deliverable"], "vocal_dry");
            assert_eq!(r["limit_dbtp"], -0.3);
            assert!(r["true_peak_dbtp"].as_f64().unwrap() >= LIMIT_DBTP);
            assert_eq!(r["tail_truncated"], false);
            assert_eq!(r["non_finite"], false);
            assert_eq!(fs::read_dir(root.path()).unwrap().count(), before);
            assert_eq!(out.exists(), existing);
            if existing {
                assert_eq!(fs::read_dir(&out).unwrap().count(), 1);
                assert_eq!(fs::read(out.join("master.wav")).unwrap(), b"original");
            }
        }
        let other = import(&mut e, &root.path().join("other.wav"), [0.]);
        e.session.as_mut().unwrap().project.tracks[0].mix.gain_db = 0.;
        for (form, vocal) in [
            ("master", &voice),
            ("vocal_wet", &voice),
            ("instrumental", &other),
        ] {
            let r = e.handle(json!({"op":"render_bundle","out_dir":out,
                "deliverables":[form],"vocal_track_ids":[vocal]}));
            assert_eq!(r["error_code"], "true_peak_rejected", "{r}");
            assert_eq!(r["deliverable"], form);
            assert_eq!(fs::read(out.join("master.wav")).unwrap(), b"original");
        }
    }

    #[test]
    fn bundle_song_rejects_non_finite_and_incomplete_tail() {
        let root = tempfile::tempdir().unwrap();
        let out = root.path().join("song");
        let mut e = engine(root.path());
        let id = import(&mut e, &root.path().join("v.wav"), [0., f32::NAN, 0.]);
        let q = json!({"op":"render_bundle","out_dir":out,"deliverables":["vocal_wet"],"vocal_track_ids":[id]});
        let r = e.handle(q.clone());
        assert_eq!(r["error_code"], "true_peak_rejected", "{r}");
        assert_eq!(r["deliverable"], "vocal_wet");
        assert_eq!(r["non_finite"], true);
        assert!(r["true_peak_dbtp"].is_null());
        let mut delay = Effect::new("delay").unwrap();
        delay.set("feedback", 0.92).unwrap();
        delay.set("time_ms", 2000.).unwrap();
        e.session
            .as_mut()
            .unwrap()
            .project
            .master
            .effects
            .push(delay);
        let r = e.handle(q);
        assert_eq!(r["error_code"], "true_peak_rejected", "{r}");
        assert_eq!(r["tail_truncated"], true);
        assert!(!out.exists());
    }

    #[test]
    fn bundle_song_never_replaces_an_existing_destination() {
        let root = tempfile::tempdir().unwrap();
        let mut e = engine(root.path());
        import(&mut e, &root.path().join("v.wav"), [0.2, 0.]);
        let empty = root.path().join("empty");
        fs::create_dir(&empty).unwrap();
        let file = root.path().join("existing");
        fs::write(&file, b"keep").unwrap();
        let mut reject = |path: &Path| {
            let before = fs::read_dir(root.path()).unwrap().count();
            let r =
                e.handle(json!({"op":"render_bundle","out_dir":path,"deliverables":["master"]}));
            assert_eq!(r["error_code"], "destination_exists", "{r}");
            assert_eq!(fs::read_dir(root.path()).unwrap().count(), before);
        };
        reject(&empty);
        assert_eq!(fs::read_dir(&empty).unwrap().count(), 0);
        reject(&file);
        assert_eq!(fs::read(&file).unwrap(), b"keep");
        #[cfg(unix)]
        {
            let link = root.path().join("dangling");
            std::os::unix::fs::symlink("missing", &link).unwrap();
            reject(&link);
            assert_eq!(fs::read_link(link).unwrap(), Path::new("missing"));
        }
    }

    #[test]
    fn bundle_song_validates_selection_and_preserves_legacy_request() {
        let root = tempfile::tempdir().unwrap();
        let out = root.path().join("song");
        let mut e = engine(root.path());
        let caps = ok(&mut e, json!({"op":"discover"}));
        assert!(caps["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|cap| cap["capability_id"] == "engine.export.render"
                && cap["vocal_export_v1"] == true));
        let id = import(&mut e, &root.path().join("v.wav"), [0.2, 0.]);
        for (options, code) in [
            (json!({"deliverables":[]}), "invalid_deliverables"),
            (
                json!({"deliverables":["master","master"]}),
                "invalid_deliverables",
            ),
            (json!({"deliverables":["../bad"]}), "invalid_deliverables"),
            (json!({"vocal_track_ids":[id]}), "invalid_deliverables"),
            (
                json!({"deliverables":["instrumental"]}),
                "invalid_vocal_track_ids",
            ),
            (
                json!({"deliverables":["vocal_wet"],"vocal_track_ids":[]}),
                "invalid_vocal_track_ids",
            ),
            (
                json!({"deliverables":["vocal_dry"],"vocal_track_ids":[id,id]}),
                "invalid_vocal_track_ids",
            ),
            (
                json!({"deliverables":["master"],"vocal_track_ids":["missing"]}),
                "invalid_vocal_track_ids",
            ),
            (
                json!({"deliverables":["master"],"track_ids":"all"}),
                "invalid_delivery_options",
            ),
        ] {
            let mut q = options;
            q["op"] = json!("render_bundle");
            q["out_dir"] = json!(out);
            assert_eq!(e.handle(q)["error_code"], code);
            assert!(!out.exists());
        }
        let master = json!({"op":"render_bundle","out_dir":out,"deliverables":["master"]});
        let r = ok(&mut e, master.clone());
        assert_eq!(r["files"].as_array().unwrap().len(), 1);
        assert_eq!(e.handle(master)["error_code"], "destination_exists");
        let legacy = root.path().join("old");
        let r = ok(
            &mut e,
            json!({"op":"render_bundle","out_dir":legacy,"track_ids":"all","end_samples":2}),
        );
        assert_eq!(r["tracks"][0]["track_id"], id);
        assert_eq!(r["master"]["artifact"], "master.wav");
        assert!(!legacy.join("manifest.json").exists());
    }
}
