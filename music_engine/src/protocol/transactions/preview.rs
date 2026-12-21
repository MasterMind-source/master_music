//! Only the process owner can opt its private stdio pipe into candidate
//! audition. Ordinary Engine::handle calls and batch steps never get this handle.
use super::*;
use sha2::{Digest, Sha256};
use std::io::Read;

const OP: &str = "txn_preview_render";
const FORBIDDEN: &str = "candidate_operation_forbidden";
static PREVIEW_GENERATION: AtomicU64 = AtomicU64::new(1);

pub(super) struct PreviewState {
    generation: u64,
    active_cancel_file: Option<PathBuf>,
}

impl PreviewState {
    pub(super) fn new() -> Self {
        Self {
            generation: PREVIEW_GENERATION.fetch_add(1, Ordering::Relaxed),
            active_cancel_file: None,
        }
    }

    fn invalidate(&mut self) {
        self.generation = PREVIEW_GENERATION.fetch_add(1, Ordering::Relaxed);
        if let Some(path) = self.active_cancel_file.take() {
            // The renderer's CancelToken observes the same marker inside WORLD cache builds.
            let _ = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path);
        }
    }
}

impl Transaction {
    pub(super) fn invalidate_previews(&mut self) {
        self.preview_state.invalidate();
        // Preserve operation signatures while removing the published WAVs.
        for entry in self.previews.responses.values_mut() {
            entry.preview = None;
        }
    }
}

pub struct PreviewHost {
    dir: PathBuf,
}

impl PreviewHost {
    pub fn from_env() -> Option<Self> {
        for key in ["MUSIC_TASK_ID", "MUSIC_SESSION_GENERATION"] {
            if !valid_id(&Value::String(std::env::var(key).ok()?)) {
                return None;
            }
        }
        let dir = PathBuf::from(std::env::var_os("HME_TXN_PREVIEW_DIR")?);
        if dir.as_os_str().is_empty() || !dir.is_dir() {
            return None;
        }
        Some(Self {
            dir: dir.canonicalize().ok()?,
        })
    }

    pub fn handle(&self, engine: &mut Engine, q: Value) -> Value {
        if q["op"] != OP {
            return engine.handle(q);
        }
        match export_cancel_file(&q).and_then(|cancel| self.preview(engine, &q, cancel)) {
            Ok(result) => {
                json!({"status":"succeeded","op":OP,"request_id":q["request_id"],"result":result})
            }
            Err(code) => failure(&q, &code),
        }
    }

    fn preview(&self, engine: &mut Engine, q: &Value, cancel: Option<PathBuf>) -> Res<Value> {
        if q.as_object().unwrap().keys().any(|k| {
            !matches!(
                k.as_str(),
                "op" | "request_id"
                    | "task_id"
                    | "session_generation"
                    | "operation_id"
                    | "expected_revision"
                    | "engine_revision"
                    | "project_revision"
                    | "txn_id"
                    | "candidate_revision"
                    | "start_beat"
                    | "end_beat"
                    | "start_bar"
                    | "end_bar"
                    | "start_sample"
                    | "end_sample"
                    | "start_samples"
                    | "end_samples"
                    | "preview_kind"
                    | "track_ids"
                    | "bypass_vocal_edit"
                    | "tail_seconds"
                    | "export_job_id"
                    | "master_trim_db"
            )
        }) {
            return err(FORBIDDEN);
        }
        if engine.uncertain {
            return err("state_uncertain");
        }
        if !valid_id(&q["request_id"]) {
            return err("invalid_request_id");
        }
        for key in ["expected_revision", "project_revision", "engine_revision"] {
            if key == "engine_revision" && q.get(key).is_none() {
                continue;
            }
            if !q[key].as_u64().is_some_and(|n| n < 1 << 53) {
                return err("invalid_revision");
            }
        }
        let envelope = binding(q)?;
        let t = engine
            .transaction
            .as_mut()
            .filter(|t| t.phase == Phase::Active && valid_id(&q["txn_id"]) && q["txn_id"] == t.id)
            .ok_or("invalid_txn_id")?;
        if q["candidate_revision"].as_u64().filter(|n| *n < 1 << 53) != Some(t.revision) {
            return err("stale_candidate_revision");
        }
        if t.binding[0] != envelope[0] || t.binding[1] != envelope[1] {
            return err("session_generation_mismatch");
        }
        let session = engine.session.as_ref().ok_or("state_uncertain")?;
        if session.project.revision != t.binding[2] {
            t.invalidate_previews();
            return err("stale_expected_revision");
        }
        if t.binding != envelope || session.project.revision != envelope[2] {
            return err("stale_expected_revision");
        }
        let kind = match q.get("preview_kind").and_then(Value::as_str) {
            // Legacy private JSONL callers omitted the kind for a master audition.
            None if q.get("preview_kind").is_none() => "mix",
            Some("mix") if t.mix_only => "mix",
            Some("vocal") if !t.mix_only => "vocal",
            Some("mix" | "vocal") => return err(FORBIDDEN),
            _ => return err("invalid_preview_kind"),
        };
        let vocal = kind == "vocal";
        if !vocal && q.get("bypass_vocal_edit").is_some() {
            return err(FORBIDDEN);
        }
        let check_cancel = || {
            if cancel.as_ref().is_some_and(|p| p.exists()) {
                return err("render_cancelled");
            }
            Ok(())
        };
        check_cancel()?;

        // Refresh a local view, keeping the registry guards through replay or
        // rendering. A failed read must not freeze or abort the writer.
        let mut catalog = engine.catalog.clone();
        let _guards = verify_resources(t, &mut catalog).map_err(|_| "sound_catalog_drift")?;
        if let Err(code) = verify_disk(session) {
            if vocal {
                t.invalidate_previews();
            }
            return Err(code);
        }
        let key =
            RequestKey::Mix(json!([session.project.session_id, q["operation_id"]]).to_string());
        // This ledger is not swapped into Engine::replay during staged writes.
        // Preview reads cannot consume or evict edit receipts.
        if !vocal && t.replay.responses.contains_key(&key) {
            return err("request_id_payload_mismatch");
        }
        let key = if vocal {
            RequestKey::Mix(
                json!([session.project.session_id, kind, q["operation_id"]]).to_string(),
            )
        } else {
            key
        };
        let mut window = q.clone();
        let fields = window.as_object_mut().unwrap();
        for (alias, native) in [
            ("start_sample", "start_samples"),
            ("end_sample", "end_samples"),
        ] {
            if let Some(value) = fields.remove(alias) {
                if fields.insert(native.into(), value).is_some() {
                    return err("invalid_range");
                }
            }
        }
        for (start, end) in [("start_beat", "end_beat"), ("start_samples", "end_samples")] {
            if window.get(start).is_some() != window.get(end).is_some() {
                return err("invalid_range");
            }
        }
        if q.get("start_bar").is_some() || q.get("end_bar").is_some() {
            if window.get("start_beat").is_some() || window.get("start_samples").is_some() {
                return err("invalid_range");
            }
            for (bar, beat) in [("start_bar", "start_beat"), ("end_bar", "end_beat")] {
                let bar = number(q, bar, "invalid_range")?;
                if !(0. ..=1e9).contains(&bar) {
                    return err("invalid_range");
                }
                window[beat] = json!(bar_beat(&t.project.timeline, bar));
            }
        }
        if vocal {
            if window.get("start_beat").is_none() && window.get("start_samples").is_none() {
                return err("invalid_range");
            }
            if optional_num(&window, "tail_seconds", 0., "invalid_duration")? != 0. {
                return err("invalid_duration");
            }
            window["tail_seconds"] = json!(0);
        }
        let range @ (start, end, _) = renderer::range(&t.project, &window)?;
        let tracks = export_track_ids(&t.project, q)?;
        let bypass = boolean(q, "bypass_vocal_edit", false)?;
        let trim = master_trim(q)?;
        let generation = t.preview_state.generation;
        let base_revision = envelope[3].clone();
        let engine_revision = envelope[2].clone();
        let mut request = q.clone();
        if vocal {
            let fields = request.as_object_mut().unwrap();
            fields.remove("request_id");
            fields.remove("export_job_id");
        }
        let signature = state::hash(&state::bounded_json(
            &json!([
                kind,
                generation,
                base_revision,
                engine_revision,
                t.id,
                t.revision,
                start,
                end,
                bypass,
                request
            ]),
            false,
            state::MAX_JSON_BYTES,
        )?);
        let cached = t.previews.responses.get_mut(&key);
        if cached
            .as_ref()
            .is_some_and(|entry| entry.digest != signature)
        {
            return err("request_id_payload_mismatch");
        }
        check_cancel()?;
        if let Some(entry) = cached {
            let result: Value =
                serde_json::from_slice(&entry.response).map_err(|_| "export_failed")?;
            if let Some(path) = &entry.preview {
                let digest = audio_digest(path);
                check_cancel()?;
                if digest.is_ok_and(|hash| result["audio_digest"] == hash) {
                    return Ok(result);
                }
            }
            // Missing or tampered files are never served. Re-render to a new name.
            entry.preview = None;
        }

        // The guard also owns the final name if publication succeeds but hashing
        // or cancellation fails. The renderer owns its unpublished stage.
        let path = tempfile::Builder::new()
            .prefix(&format!("preview-{kind}-{generation}-"))
            .suffix(".wav")
            .tempfile_in(&self.dir)
            .map_err(|_| "export_failed")?
            .into_temp_path();
        let target = catalog.artifact(&path, false)?;
        let dry = bypass.then(|| {
            let mut project = t.project.clone();
            for region in project.tracks.iter_mut().flat_map(|t| &mut t.audio_regions) {
                region.vocal_edit = None;
                region.vocal_split_context = None;
            }
            project
        });
        t.preview_state.active_cancel_file.clone_from(&cancel);
        let rendered = renderer::render_selected_wavs(
            dry.as_ref().unwrap_or(&t.project),
            &catalog,
            &[("master", &target)],
            range,
            cancel.as_deref(),
            tracks.as_ref(),
            trim,
        );
        t.preview_state.active_cancel_file = None;
        let rendered = rendered?;
        let digest = audio_digest(&path)?;
        check_cancel()?;
        if t.preview_state.generation != generation {
            return err("render_cancelled");
        }
        let mut result = wav_result(rendered, &state::artifact(&path), end - start, true);
        result["state"] = json!("ACTIVE");
        result["txn_id"] = json!(t.id);
        result["candidate_revision"] = json!(t.revision);
        result["start_samples"] = json!(start);
        result["end_samples"] = json!(end);
        result["sample_rate"] = json!(t.project.sample_rate);
        result["preview_kind"] = json!(kind);
        result["preview_generation"] = json!(generation);
        result["base_revision"] = base_revision.clone();
        result["project_revision"] = base_revision;
        result["engine_revision"] = engine_revision;
        result["bypass_vocal_edit"] = json!(bypass);
        if let Some(ids) = q.get("track_ids") {
            result["track_ids"] = ids.clone();
        }
        result["preview_digest"] = json!(state::hash(format!("{signature}:{digest}").as_bytes()));
        result["audio_digest"] = json!(digest);
        let bytes = state::bounded_json(&result, false, state::MAX_JSON_BYTES)?;
        t.previews.cache_response(key, signature, bytes, Some(path));
        Ok(result)
    }
}

// A meter change starts a new bar even when it truncates the previous one.
// Match the transport's fractional bar conversion against the candidate map.
fn bar_beat(timeline: &Timeline, mut bar: f64) -> f64 {
    for (i, meter) in timeline.meter_map.iter().enumerate() {
        let size = 4. * f64::from(meter.numerator) / f64::from(meter.denominator);
        let Some(next) = timeline.meter_map.get(i + 1) else {
            return meter.beat + bar * size;
        };
        let count = ((next.beat - meter.beat) / size).ceil();
        if bar < count {
            let start = meter.beat + bar.floor() * size;
            return start + bar.fract() * size.min(next.beat - start);
        }
        bar -= count;
    }
    bar * 4. * f64::from(timeline.numerator) / f64::from(timeline.denominator)
}

fn audio_digest(path: &Path) -> Res<String> {
    let file = state::regular_file(path).map_err(|_| "export_failed")?;
    let mut hash = Sha256::new();
    let len = std::io::copy(&mut file.take(1 << 32), &mut hash).map_err(|_| "export_failed")?;
    if len > u32::MAX as u64 {
        return err("export_failed");
    }
    Ok(format!("{:x}", hash.finalize()))
}

pub(in crate::protocol) fn contains_preview(q: &Value) -> bool {
    q["op"] == OP
        || (q["op"] == "batch"
            && q["steps"]
                .as_array()
                .is_some_and(|steps| steps.iter().any(contains_preview)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(response: Value) -> Value {
        assert_eq!(response["status"], "succeeded", "{response}");
        response["result"].clone()
    }

    fn start(engine: &mut Engine, mix_only: bool) -> Value {
        let revision = engine.project().unwrap().revision;
        ok(engine.handle(json!({"op":"txn_begin","task_id":"t","session_generation":"g",
            "operation_id":"begin","expected_revision":revision,"project_revision":7,"mix_only":mix_only})))
    }

    fn request(engine: &Engine, txn: &Value) -> Value {
        json!({"op":OP,"request_id":"listen","task_id":"t","session_generation":"g",
            "operation_id":"listen","expected_revision":engine.project().unwrap().revision,
            "project_revision":7,"txn_id":txn["txn_id"],"candidate_revision":0,
            "start_sample":24,"end_sample":4096,"tail_seconds":0,"preview_kind":"vocal"})
    }

    #[test]
    fn vocal_preview_partitions_artifacts_and_bypasses_only_the_staged_copy() {
        let project = tempfile::tempdir().unwrap();
        let previews = tempfile::tempdir().unwrap();
        let host = PreviewHost {
            dir: previews.path().to_owned(),
        };
        let source = project.path().join("voice.wav");
        let mut wave = hound::WavWriter::create(
            &source,
            hound::WavSpec {
                channels: 1,
                sample_rate: 24000,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for i in 0..6000 {
            let phase = std::f64::consts::TAU * 220. * f64::from(i) / 24000.;
            wave.write_sample((phase.sin() * 12000.) as i16).unwrap();
        }
        wave.finalize().unwrap();
        let mut engine = Engine::new().unwrap();
        ok(engine.handle(json!({"op":"create","path":project.path().join("project")})));
        let imported =
            ok(engine.handle(json!({"op":"audio_import","track_name":"Voice","path":source})));
        let txn = start(&mut engine, false);
        let mut q = request(&engine, &txn);
        q["track_ids"] = json!([imported["track_id"]]);
        let before = ok(host.handle(&mut engine, q.clone()));
        let staged = engine.handle(
            json!({"op":"desktop_edit","action":"apply","expected_revision":1,
            "txn_id":txn["txn_id"],"candidate_revision":0,"track_id":imported["track_id"],"steps":[
                {"op":"vocal_patch","region_id":imported["region_id"],"patch":{"op":"set",
                    "note_overrides":[{"start_frame":0,"end_frame":6000,"pitch_shift_cents":300}]}}
            ]}),
        );
        assert_eq!(staged["candidate_revision"], 1, "{staged}");
        assert!(!host.dir.join(before["artifact"].as_str().unwrap()).exists());
        q["candidate_revision"] = json!(1);
        assert_eq!(
            host.handle(&mut engine, q.clone())["error_code"],
            "request_id_payload_mismatch"
        );
        q["operation_id"] = json!("after");
        let wet = ok(host.handle(&mut engine, q.clone()));
        assert_eq!(wet["engine_revision"], 1);
        assert_eq!(wet["base_revision"], 7);
        assert!(wet["preview_generation"].as_u64() > before["preview_generation"].as_u64());
        // A retry's transport ID does not rebind the audio identity.
        q["request_id"] = json!("retry");
        assert_eq!(ok(host.handle(&mut engine, q.clone())), wet);
        let mut mix = q.clone();
        mix.as_object_mut().unwrap().remove("preview_kind");
        let mix = ok(host.handle(&mut engine, mix));
        assert_eq!(mix["preview_kind"], "mix");
        assert_eq!(mix["audio_digest"], wet["audio_digest"]);
        assert_ne!(mix["artifact"], wet["artifact"]);
        assert_ne!(mix["preview_digest"], wet["preview_digest"]);
        q["operation_id"] = json!("dry");
        q["bypass_vocal_edit"] = json!(true);
        let fields = q.as_object_mut().unwrap();
        // The default four-beat bar at 120 BPM is two seconds at the project rate.
        let frames_per_bar = f64::from(engine.project().unwrap().sample_rate) * 2.;
        for (sample, bar) in [("start_sample", "start_bar"), ("end_sample", "end_bar")] {
            let fraction = fields.remove(sample).unwrap().as_f64().unwrap() / frames_per_bar;
            fields.insert(bar.into(), json!(fraction));
        }
        let dry = ok(host.handle(&mut engine, q));
        assert_eq!(dry["start_samples"], wet["start_samples"]);
        assert_eq!(dry["end_samples"], wet["end_samples"]);
        assert_eq!(dry["tail_samples"], 0);
        assert_eq!(dry["audio_digest"], before["audio_digest"]);
        assert_ne!(dry["audio_digest"], wet["audio_digest"]);
        assert_eq!(engine.transaction.as_ref().unwrap().revision, 1);
        assert!(engine.project().unwrap().tracks[0].audio_regions[0]
            .vocal_edit
            .is_none());
    }

    #[test]
    fn vocal_preview_failures_preserve_active_and_mutations_cancel_the_generation() {
        let dir = tempfile::tempdir().unwrap();
        let host = PreviewHost {
            dir: dir.path().join("listen"),
        };
        fs::create_dir(&host.dir).unwrap();
        let mut engine = Engine::new().unwrap();
        ok(engine.handle(json!({"op":"create","path":dir.path().join("project")})));
        let txn = start(&mut engine, false);
        let mut q = request(&engine, &txn);
        for (key, value, code) in [
            ("end_sample", json!(1), "invalid_range"),
            ("candidate_revision", json!(1), "stale_candidate_revision"),
            ("expected_revision", json!(1), "stale_expected_revision"),
            ("track_ids", json!([]), "invalid_track_ids"),
            ("preview_kind", json!("mix"), FORBIDDEN),
        ] {
            let mut bad = q.clone();
            bad[key] = value;
            assert_eq!(host.handle(&mut engine, bad)["error_code"], code);
        }
        let marker = dir.path().join("cancelled");
        fs::write(&marker, "").unwrap();
        assert_eq!(
            host.preview(&mut engine, &q, Some(marker.clone()))
                .unwrap_err(),
            "render_cancelled"
        );
        fs::remove_file(&marker).unwrap();
        state::RENAME_FAILURE.set(true);
        assert_eq!(
            host.handle(&mut engine, q.clone())["error_code"],
            "export_failed"
        );
        let current = engine.transaction.as_ref().unwrap();
        assert!(current.phase == Phase::Active);
        assert_eq!(current.revision, 0);
        assert_eq!(fs::read_dir(&host.dir).unwrap().count(), 0);
        let old = ok(host.handle(&mut engine, q.clone()));
        engine
            .transaction
            .as_mut()
            .unwrap()
            .preview_state
            .active_cancel_file = Some(marker.clone());
        ok(engine.handle(
            json!({"op":"timeline_set","bpm":130,"txn_id":txn["txn_id"],"candidate_revision":0}),
        ));
        assert!(marker.exists());
        assert_eq!(fs::read_dir(&host.dir).unwrap().count(), 0);
        assert_eq!(
            host.handle(&mut engine, q.clone())["error_code"],
            "stale_candidate_revision"
        );
        q["operation_id"] = json!("after-stage");
        q["candidate_revision"] = json!(1);
        ok(host.handle(&mut engine, q));
        ok(engine.handle(json!({"op":"txn_abort","txn_id":txn["txn_id"]})));
        assert_eq!(fs::read_dir(&host.dir).unwrap().count(), 0);
        let mix = start(&mut engine, true);
        let mut q = request(&engine, &mix);
        assert_eq!(host.handle(&mut engine, q.clone())["error_code"], FORBIDDEN);
        q["preview_kind"] = json!("mix");
        let fresh = ok(host.handle(&mut engine, q));
        assert!(fresh["preview_generation"].as_u64() > old["preview_generation"].as_u64());
        let revision = engine.project().unwrap().revision;
        ok(engine.handle(
            json!({"op":"txn_commit","task_id":"t","session_generation":"g",
            "operation_id":"accept","expected_revision":revision,"project_revision":7,
            "txn_id":mix["txn_id"],"candidate_revision":0}),
        ));
        assert_eq!(fs::read_dir(&host.dir).unwrap().count(), 0);
        let txn = start(&mut engine, false);
        let q = request(&engine, &txn);
        ok(host.handle(&mut engine, q.clone()));
        ok(engine.handle(json!({"op":"timeline_set","bpm":140})));
        assert_eq!(fs::read_dir(&host.dir).unwrap().count(), 0);
        assert_eq!(host.handle(&mut engine, q)["error_code"], "invalid_txn_id");
    }

    #[test]
    fn publication_failures_and_replay_leave_main_receipts_and_state_intact() {
        let project = tempfile::tempdir().unwrap();
        let previews = tempfile::tempdir().unwrap();
        let host = PreviewHost {
            dir: previews.path().to_owned(),
        };
        let mut engine = Engine::new().unwrap();
        let create =
            json!({"op":"create","request_id":"same","path":project.path().join("project")});
        assert_eq!(engine.handle(create)["status"], "succeeded");
        let mut q = json!({"op":"txn_begin","request_id":"same","task_id":"t","session_generation":"g",
            "operation_id":"begin","expected_revision":0,"project_revision":2});
        let id = engine.handle(q.clone())["result"]["txn_id"].clone();
        q["op"] = json!(OP);
        q["operation_id"] = json!("listen");
        q["txn_id"] = id;
        q["candidate_revision"] = json!(0);
        q["start_samples"] = json!(0);
        q["end_samples"] = json!(64);
        let snapshot = |e: &Engine| {
            let t = e.transaction.as_ref().unwrap();
            assert!(t.phase == Phase::Active);
            assert_eq!(t.revision, 0);
            assert!(t.replay.responses.is_empty());
            let cache = &e.replay;
            let entry = &cache.responses[&RequestKey::Explicit("same".into())];
            (
                cache.bytes,
                cache.order.clone(),
                entry.digest.clone(),
                entry.response.clone(),
                json!([
                    e.project().unwrap(),
                    t.project,
                    e.history.cursor(),
                    e.history.groups()
                ]),
            )
        };
        let before = snapshot(&engine);
        assert_eq!(engine.handle(q.clone())["error_code"], FORBIDDEN);
        for after_rename in [false, true] {
            if after_rename {
                state::SYNC_FAILURE.set(1)
            } else {
                state::RENAME_FAILURE.set(true)
            }
            assert_eq!(
                host.handle(&mut engine, q.clone())["error_code"],
                "export_failed"
            );
            assert_eq!(fs::read_dir(&host.dir).unwrap().count(), 0);
            assert_eq!(snapshot(&engine), before);
        }
        let result = host.handle(&mut engine, q.clone());
        assert_eq!(result["status"], "succeeded");
        engine.uncertain = true;
        assert_eq!(
            host.handle(&mut engine, q.clone())["error_code"],
            "state_uncertain"
        );
        engine.uncertain = false;
        assert_eq!(host.handle(&mut engine, q), result);
        assert_eq!(snapshot(&engine), before);
        drop(engine);
        assert_eq!(fs::read_dir(&host.dir).unwrap().count(), 0);
    }

    #[test]
    fn only_finite_master_peaks_at_or_above_the_limit_get_a_suggestion() {
        for peak in [-0.3, 0., 3.65] {
            let mut out = json!({"ebu_r128":{"true_peak_dbtp":peak}});
            suggest_master_trim(&mut out);
            assert_eq!(out["suggested_master_trim_db"], -0.4 - peak);
        }
        for peak in [json!(-0.30001), Value::Null, json!("NaN")] {
            let mut out = json!({"ebu_r128":{"true_peak_dbtp":peak}});
            suggest_master_trim(&mut out);
            assert!(out.get("suggested_master_trim_db").is_none());
        }
        assert_eq!(master_trim(&json!({})).unwrap(), None);
        assert_eq!(master_trim(&json!({"master_trim_db":0.})).unwrap(), None);
    }
}
