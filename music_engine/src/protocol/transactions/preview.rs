//! Only the process owner can opt its private stdio pipe into candidate
//! audition. Ordinary Engine::handle calls and batch steps never get this handle.
use super::*;
use sha2::{Digest, Sha256};
use std::io::Read;

const OP: &str = "txn_preview_render";
const FORBIDDEN: &str = "candidate_operation_forbidden";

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
        match self.preview(engine, &q) {
            Ok(result) => {
                json!({"status":"succeeded","op":OP,"request_id":q["request_id"],"result":result})
            }
            Err(code) => failure(&q, &code),
        }
    }

    fn preview(&self, engine: &mut Engine, q: &Value) -> Res<Value> {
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
                    | "start_samples"
                    | "end_samples"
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
        if t.binding != envelope || session.project.revision != envelope[2] {
            return err("stale_expected_revision");
        }

        // Refresh a local view, keeping the registry guards through replay or
        // rendering. A failed read must not freeze or abort the writer.
        let mut catalog = engine.catalog.clone();
        let _guards = verify_resources(t, &mut catalog).map_err(|_| "sound_catalog_drift")?;
        verify_disk(session)?;
        let key =
            RequestKey::Mix(json!([session.project.session_id, q["operation_id"]]).to_string());
        let signature = state::hash(&state::bounded_json(q, false, state::MAX_JSON_BYTES)?);
        // This ledger is not swapped into Engine::replay during staged writes.
        // Preview reads cannot consume or evict edit receipts.
        if t.replay.responses.contains_key(&key) {
            return err("request_id_payload_mismatch");
        }
        let cached = t.previews.responses.get_mut(&key);
        if cached
            .as_ref()
            .is_some_and(|entry| entry.digest != signature)
        {
            return err("request_id_payload_mismatch");
        }
        for (start, end) in [("start_beat", "end_beat"), ("start_samples", "end_samples")] {
            if q.get(start).is_some() != q.get(end).is_some() {
                return err("invalid_range");
            }
        }
        let range @ (start, end, _) = renderer::range(&t.project, q)?;
        let trim = master_trim(q)?;
        let cancel = export_cancel_file(q)?;
        let check_cancel = || {
            if cancel.as_ref().is_some_and(|p| p.exists()) {
                return err("render_cancelled");
            }
            Ok(())
        };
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
            .prefix("preview-")
            .suffix(".wav")
            .tempfile_in(&self.dir)
            .map_err(|_| "export_failed")?
            .into_temp_path();
        let target = catalog.artifact(&path, false)?;
        let rendered = renderer::render_selected_wavs(
            &t.project,
            &catalog,
            &[("master", &target)],
            range,
            cancel.as_deref(),
            None,
            trim,
        )?;
        let digest = audio_digest(&path)?;
        check_cancel()?;
        let mut result = wav_result(rendered, &state::artifact(&path), end - start, true);
        result["state"] = json!("ACTIVE");
        result["txn_id"] = json!(t.id);
        result["candidate_revision"] = json!(t.revision);
        result["start_samples"] = json!(start);
        result["end_samples"] = json!(end);
        result["audio_digest"] = json!(digest);
        let bytes = state::bounded_json(&result, false, state::MAX_JSON_BYTES)?;
        t.previews.cache_response(key, signature, bytes, Some(path));
        Ok(result)
    }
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

impl ReplayCache {
    pub(super) fn discard_previews(&mut self) {
        // Keep signatures so a later revision cannot rebind an operation ID.
        for entry in self.responses.values_mut() {
            entry.preview = None;
        }
    }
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
