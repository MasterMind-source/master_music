mod support;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};
use support::Client;

const JOB: &str = "e3d44135-84d3-4343-902e-07343efbf984";

fn host(root: &Path) -> Client {
    fs::create_dir(root.join("listen")).unwrap();
    fs::create_dir(root.join("jobs")).unwrap();
    let mut c = Client::with_env(
        root,
        &[
            ("MUSIC_TASK_ID", "song"),
            ("MUSIC_SESSION_GENERATION", "g1"),
            ("HME_TXN_PREVIEW_DIR", "listen"),
            ("HME_EXPORT_CANCEL_DIR", "jobs"),
            ("HME_SOUND_REGISTRY", "registry.json"),
            ("HME_FLUIDR3_GM_SF2", "unused.sf2"),
        ],
    );
    c.create();
    c
}

fn begin(c: &mut Client, revision: u64) -> Value {
    let mut q = json!({"op":"txn_begin","task_id":"song","session_generation":"g1",
        "expected_revision":revision,"project_revision":7,"operation_id":"begin"});
    let t = c.ok(q.clone());
    q["op"] = json!("txn_preview_render");
    q["request_id"] = json!("shared");
    q["operation_id"] = json!("listen");
    q["txn_id"] = t["txn_id"].clone();
    q["candidate_revision"] = json!(0);
    q
}

fn listen(c: &mut Client, q: &Value) -> Value {
    let mut r = c.raw(q.clone());
    assert_eq!(r["status"], "succeeded", "{r}");
    let v = r["result"].take();
    assert_eq!(v["state"], "ACTIVE");
    assert_eq!(v["txn_id"], q["txn_id"]);
    assert_eq!(v["candidate_revision"], q["candidate_revision"]);
    assert!(v["ebu_r128"]["true_peak_dbtp"].is_number());
    v
}

fn verify(root: &Path, r: &Value) -> PathBuf {
    let name = Path::new(r["artifact"].as_str().unwrap());
    assert!(name.is_relative() && name.components().count() == 1);
    let file = root.join("listen").join(name);
    let bytes = fs::read(&file).unwrap();
    assert_eq!(r["audio_digest"], format!("{:x}", Sha256::digest(&bytes)));
    assert_eq!(
        bytes.len() as u64,
        44 + 8 * (r["content_samples"].as_u64().unwrap() + r["tail_samples"].as_u64().unwrap())
    );
    file
}

fn empty(root: &Path) {
    assert_eq!(fs::read_dir(root.join("listen")).unwrap().count(), 0);
}

#[test]
fn replay_isolated_verifies_bytes_and_expires_with_candidate() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut c = host(root);
    let id = c.track("audio");
    support::wav(&root.join("source.wav"), 48000, 16, false, 1);
    c.ok(json!({"op":"audio_import","track_id":id,"path":"source.wav"}));
    let export =
        json!({"op":"render_wav","request_id":"shared","path":"main.wav","end_samples":100});
    let main = c.raw(export.clone());
    assert_eq!(main["status"], "succeeded");
    let before = c.ok(json!({"op":"session_summary"}));
    let mut q = begin(&mut c, 2);
    c.ok(json!({"op":"desktop_edit","action":"mix_composite","txn_id":q["txn_id"],"candidate_revision":0,"expected_revision":2,
        "payload":{"master":{"effects":[{"effect_id":"delay"}]}}}));
    q["candidate_revision"] = json!(1);
    let first = listen(&mut c, &q);
    assert_eq!(first["start_samples"], 0);
    assert_eq!(first["end_samples"], 96000);
    assert_eq!(first["content_samples"], 96000);
    assert!(first["tail_samples"].as_u64().unwrap() > 0);
    assert!(first.get("suggested_master_trim_db").is_none());
    let file = verify(root, &first);
    assert_eq!(first, listen(&mut c, &q));
    for (key, value) in [
        ("tail_seconds", json!(0)),
        ("master_trim_db", json!(-3)),
        ("request_id", json!("changed")),
    ] {
        let mut changed = q.clone();
        changed[key] = value;
        assert_eq!(c.raw(changed)["error_code"], "request_id_payload_mismatch");
    }
    fs::write(&file, b"bad").unwrap();
    let repaired = listen(&mut c, &q);
    assert_ne!(first["artifact"], repaired["artifact"]);
    assert_eq!(first["audio_digest"], repaired["audio_digest"]);
    assert!(!file.exists());
    verify(root, &repaired);
    let mut beat = q.clone();
    beat["operation_id"] = json!("beats");
    beat["start_beat"] = json!(0.5);
    beat["end_beat"] = json!(1);
    beat["tail_seconds"] = json!(0);
    beat["engine_revision"] = json!(2);
    let segment = listen(&mut c, &beat);
    verify(root, &segment);
    assert_eq!(segment["start_samples"], 12000);
    assert_eq!(segment["end_samples"], 24000);
    assert_eq!(segment["content_samples"], 12000);
    assert_eq!(segment["tail_samples"], 0);
    assert_eq!(before, c.ok(json!({"op":"session_summary"})));
    c.ok(json!({"op":"timeline_set","bpm":130,"txn_id":q["txn_id"],"candidate_revision":1}));
    empty(root);
    assert_eq!(c.raw(q.clone())["error_code"], "stale_candidate_revision");
    q["candidate_revision"] = json!(2);
    assert_eq!(
        c.raw(q.clone())["error_code"],
        "request_id_payload_mismatch"
    );
    q["operation_id"] = json!("new");
    q["tail_seconds"] = json!(0);
    verify(root, &listen(&mut c, &q));
    let mut commit = q.clone();
    commit["op"] = json!("txn_commit");
    commit["operation_id"] = json!("commit");
    assert_eq!(c.ok(commit)["state"], "COMMITTED");
    empty(root);
    assert_eq!(c.raw(q)["error_code"], "invalid_txn_id");
    fs::remove_file(root.join("main.wav")).unwrap();
    assert_eq!(main, c.raw(export));
    assert!(!root.join("main.wav").exists());
    let another = begin(&mut c, 3);
    verify(root, &listen(&mut c, &another));
    c.ok(json!({"op":"txn_abort","txn_id":another["txn_id"]}));
    empty(root);
}

#[test]
fn only_direct_host_requests_and_valid_envelopes_can_render() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut untrusted = Client::with_env(
        root,
        &[
            ("HME_TXN_PREVIEW_DIR", ""),
            ("MUSIC_TASK_ID", "song"),
            ("MUSIC_SESSION_GENERATION", "g1"),
        ],
    );
    untrusted.ok(json!({"op":"create","path":"untrusted"}));
    let mut spoof = begin(&mut untrusted, 0);
    assert_eq!(
        untrusted.raw(spoof.clone())["error_code"],
        "candidate_operation_forbidden"
    );
    spoof["trusted_host"] = json!(true);
    assert_eq!(
        untrusted.raw(spoof.clone())["error_code"],
        "candidate_operation_forbidden"
    );
    assert_eq!(
        untrusted.ok(json!({"op":"txn_abort","txn_id":spoof["txn_id"]}))["state"],
        "ABORTED"
    );

    let mut c = host(root);
    let q = begin(&mut c, 0);
    for (field, code) in [
        ("task_id", "invalid_transaction_binding"),
        ("operation_id", "invalid_transaction_binding"),
        ("session_generation", "invalid_transaction_binding"),
        ("request_id", "invalid_request_id"),
        ("expected_revision", "invalid_revision"),
        ("project_revision", "invalid_revision"),
        ("txn_id", "invalid_txn_id"),
        ("candidate_revision", "stale_candidate_revision"),
    ] {
        let mut bad = q.clone();
        bad.as_object_mut().unwrap().remove(field);
        assert_eq!(c.raw(bad)["error_code"], code, "{field}");
    }
    for (changes, code) in [
        (
            json!({"path":"intruder.wav"}),
            "candidate_operation_forbidden",
        ),
        (json!({"out_dir":"other"}), "candidate_operation_forbidden"),
        (
            json!({"trusted_host":true}),
            "candidate_operation_forbidden",
        ),
        (json!({"request_id":" "}), "invalid_request_id"),
        (json!({"request_id":"界".repeat(342)}), "invalid_request_id"),
        (
            json!({"operation_id":"界".repeat(342)}),
            "invalid_transaction_binding",
        ),
        (
            json!({"session_generation":" "}),
            "invalid_transaction_binding",
        ),
        (json!({"task_id":"other"}), "session_generation_mismatch"),
        (
            json!({"session_generation":"other"}),
            "session_generation_mismatch",
        ),
        (json!({"expected_revision":-1}), "invalid_revision"),
        (json!({"project_revision":1.2}), "invalid_revision"),
        (json!({"engine_revision":null}), "invalid_revision"),
        (json!({"expected_revision":1u64<<53}), "invalid_revision"),
        (json!({"expected_revision":1}), "stale_expected_revision"),
        (json!({"project_revision":8}), "stale_expected_revision"),
        (json!({"engine_revision":1}), "stale_expected_revision"),
        (json!({"txn_id":"other"}), "invalid_txn_id"),
        (json!({"candidate_revision":1}), "stale_candidate_revision"),
        (json!({"candidate_revision":-1}), "stale_candidate_revision"),
        (json!({"start_beat":0}), "invalid_range"),
        (json!({"start_samples":2,"end_samples":2}), "invalid_range"),
        (
            json!({"start_samples":0,"end_samples":1,"start_beat":0,"end_beat":1}),
            "invalid_range",
        ),
        (json!({"tail_seconds":60.1}), "invalid_duration"),
        (json!({"tail_seconds":null}), "invalid_duration"),
        (
            json!({"export_job_id":"../../cancel"}),
            "invalid_export_job_id",
        ),
        (json!({"master_trim_db":0.1}), "invalid_master_trim_db"),
    ] {
        let mut bad = q.clone();
        bad.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        assert_eq!(c.raw(bad)["error_code"], code, "{changes}");
    }
    let mut batch =
        json!({"op":"batch","steps":[{"op":"timeline_set","bpm":90},{"op":"batch","steps":[q]}]});
    assert_eq!(
        c.call(batch.clone())["error_code"],
        "candidate_operation_forbidden"
    );
    batch["txn_id"] = q["txn_id"].clone();
    batch["candidate_revision"] = json!(0);
    assert_eq!(c.call(batch)["error_code"], "candidate_operation_forbidden");
    assert!(!root.join("intruder.wav").exists());
    empty(root);
    let mut valid = q;
    valid["start_samples"] = json!(7);
    valid["end_samples"] = json!(23);
    valid["master_trim_db"] = json!(-120);
    valid["export_job_id"] = json!(JOB);
    let flag = root.join("jobs").join(JOB);
    fs::write(&flag, []).unwrap();
    assert_eq!(c.raw(valid.clone())["error_code"], "render_cancelled");
    empty(root);
    fs::remove_file(&flag).unwrap();
    let r = listen(&mut c, &valid);
    verify(root, &r);
    assert_eq!(r["content_samples"], 16);
    fs::write(flag, []).unwrap();
    assert_eq!(c.raw(valid.clone())["error_code"], "render_cancelled");
    c.ok(json!({"op":"txn_abort","txn_id":valid["txn_id"]}));
    empty(root);
}

#[test]
fn rejects_resource_and_disk_drift_on_replay_without_aborting() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut c = host(root);
    let id = c.track("audio");
    support::wav(&root.join("sample.wav"), 48000, 16, false, 1);
    c.ok(json!({"op":"audio_import","track_id":id,"path":"sample.wav"}));
    let q = begin(&mut c, 2);
    let good = listen(&mut c, &q);
    let registry = root.join("registry.json");
    fs::write(&registry, br#"{"catalog_revision":77,"sounds":[]}"#).unwrap();
    for op in ["listen", "fresh"] {
        let mut request = q.clone();
        request["operation_id"] = json!(op);
        assert_eq!(c.raw(request)["error_code"], "sound_catalog_drift");
    }
    fs::remove_file(registry).unwrap();
    for (path, code) in [
        ("sample.wav", "sound_catalog_drift"),
        ("project/project.mproj.json", "state_uncertain"),
    ] {
        let path = root.join(path);
        let bytes = fs::read(&path).unwrap();
        fs::write(&path, b"changed").unwrap();
        assert_eq!(c.raw(q.clone())["error_code"], code);
        fs::write(&path, bytes).unwrap();
        assert_eq!(good, listen(&mut c, &q));
    }
    c.ok(json!({"op":"txn_abort","txn_id":q["txn_id"]}));
    empty(root);
}

#[test]
fn scoped_exports_are_still_forbidden() {
    let d = tempfile::tempdir().unwrap();
    let mut c = host(d.path());
    for op in ["export_wav", "render_wav", "render_bundle"] {
        let mut q = begin(&mut c, 0);
        q["op"] = json!(op);
        q["path"] = json!("forwarded.wav");
        assert_eq!(c.raw(q)["error_code"], "candidate_operation_forbidden");
        assert!(!d.path().join("forwarded.wav").exists());
    }
}

fn peak(r: &Value) -> f64 {
    r["ebu_r128"]["true_peak_dbtp"]
        .as_f64()
        .or_else(|| r["master"]["metrics"]["ebu_r128"]["true_peak_dbtp"].as_f64())
        .unwrap()
}

fn loud(c: &mut Client, root: &Path) -> String {
    let id = c.track("audio");
    let mut w = hound::WavWriter::create(
        root.join("hot.wav"),
        hound::WavSpec {
            channels: 2,
            sample_rate: 48000,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    for _ in 0..4800 * 2 {
        w.write_sample(1.0f32).unwrap();
    }
    w.finalize().unwrap();
    c.ok(json!({"op":"audio_import","track_id":id,"path":"hot.wav","position_samples":91200}));
    id
}

fn mix(id: &str) -> Value {
    json!({"op":"desktop_edit","action":"mix_composite","expected_revision":2,
        "payload":{"tracks":[{"track_id":id,"output_bus":"band"}],"groups":[{"bus_id":"band","effects":[]}],
        "master":{"gain_db":-60,"gain_automation":[{"beat":4,"value":-12},{"beat":4.01,"value":6}],
        "effects":[{"effect_id":"delay","parameters":{"time_ms":20,"feedback":0,"blend":1}},
                   {"effect_id":"limiter","parameters":{"ceiling_db":0}}]}}})
}

fn suggestion(r: &Value) -> f64 {
    let p = peak(r);
    assert!(p >= -0.3, "{r}");
    let db = r["suggested_master_trim_db"].as_f64().unwrap();
    assert!((db - (-0.4 - p)).abs() < 1e-12);
    db
}

fn check_scaled(original: &Path, trimmed: &Path, db: f64) {
    let samples = |path: &Path| {
        hound::WavReader::open(path)
            .unwrap()
            .samples::<f32>()
            .map(Result::unwrap)
            .collect::<Vec<_>>()
    };
    let a = samples(original);
    let b = samples(trimmed);
    assert_eq!(a.len(), b.len());
    assert!(a[96000 * 2..].iter().any(|x| x.abs() > 0.95));
    let gain = 10f64.powf(db / 20.) as f32;
    for (&x, &y) in a.iter().zip(&b) {
        assert_eq!(x * gain, y);
    }
}

#[test]
fn trim_is_after_automation_and_limiter_including_tail_and_leaves_stems_unchanged() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut c = host(root);
    let id = loud(&mut c, root);
    c.ok(mix(&id));
    let before = c.ok(json!({"op":"session_summary"}));
    let raw = c.ok(json!({"op":"export_wav","path":"raw.wav"}));
    let db = suggestion(&raw);
    assert!(raw["gr_stats"][0]["peak_gr_db"].as_f64().unwrap() > 1.);
    let zero = c.ok(json!({"op":"render_wav","path":"zero.wav","master_trim_db":0}));
    assert_eq!(db, suggestion(&zero));
    assert_eq!(
        fs::read(root.join("raw.wav")).unwrap(),
        fs::read(root.join("zero.wav")).unwrap()
    );
    let trimmed = c.ok(json!({"op":"render_wav","path":"trim.wav","master_trim_db":db}));
    assert!((peak(&trimmed) + 0.4).abs() < 0.00001);
    assert!(trimmed.get("suggested_master_trim_db").is_none());
    assert_eq!(raw["gr_stats"], trimmed["gr_stats"]);
    check_scaled(&root.join("raw.wav"), &root.join("trim.wav"), db);
    let bundle = |dir: &str| json!({"op":"render_bundle","out_dir":dir,"output_targets":{"track_ids":[id],"group_ids":["band"]}});
    let plain = c.ok(bundle("plain"));
    assert_eq!(suggestion(&plain), db);
    let mut request = bundle("quieter");
    request["master_trim_db"] = json!(-6.);
    let quieter = c.ok(request);
    assert!((peak(&plain) - peak(&quieter) - 6.).abs() < 0.00001);
    assert!(quieter.get("suggested_master_trim_db").is_none());
    check_scaled(
        &root.join("plain/master.wav"),
        &root.join("quieter/master.wav"),
        -6.,
    );
    for key in ["tracks", "groups"] {
        assert_eq!(plain[key], quieter[key]);
        let name = plain[key][0]["artifact"].as_str().unwrap();
        assert_eq!(
            fs::read(root.join("plain").join(name)).unwrap(),
            fs::read(root.join("quieter").join(name)).unwrap()
        );
    }
    let stem =
        c.ok(json!({"op":"export_stem","track_id":id,"path":"stem.wav","master_trim_db":-30}));
    assert!(peak(&stem) >= -0.3);
    assert!(stem.get("suggested_master_trim_db").is_none());
    for op in ["export_wav", "render_wav", "render_bundle"] {
        for invalid in [json!(0.01), json!(-120.01), json!(null), json!("NaN")] {
            assert_eq!(
                c.call(json!({"op":op,"path":"no","master_trim_db":invalid}))["error_code"],
                "invalid_master_trim_db"
            );
        }
    }
    assert!(!root.join("no").exists());
    assert_eq!(before, c.ok(json!({"op":"session_summary"})));
}

#[test]
fn trimmed_preview_cannot_certify_untrimmed_full_tail_at_commit() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut c = host(root);
    let id = loud(&mut c, root);
    let before = c.ok(json!({"op":"session_summary"}));
    let mut q = begin(&mut c, 2);
    let mut change = mix(&id);
    change["txn_id"] = q["txn_id"].clone();
    change["candidate_revision"] = json!(0);
    c.ok(change);
    q["candidate_revision"] = json!(1);
    let view = json!({"op":"project_dump","txn_id":q["txn_id"],"candidate_revision":1});
    let staged = c.ok(view.clone());
    let raw = listen(&mut c, &q);
    let db = suggestion(&raw);
    let mut trim = q.clone();
    trim["operation_id"] = json!("attenuate");
    trim["master_trim_db"] = json!(db);
    let quieter = listen(&mut c, &trim);
    assert!((peak(&quieter) + 0.4).abs() < 0.00001);
    assert!(quieter.get("suggested_master_trim_db").is_none());
    check_scaled(&verify(root, &raw), &verify(root, &quieter), db);
    assert_eq!(staged, c.ok(view));
    q["operation_id"] = json!("dry");
    q["tail_seconds"] = json!(0);
    assert!(peak(&listen(&mut c, &q)) < -0.3);
    q["op"] = json!("txn_commit");
    q["operation_id"] = json!("commit");
    q["verify_true_peak_before_commit"] = json!(true);
    q["master_trim_db"] = json!(-120);
    let reject = c.call(q);
    assert_eq!(reject["error_code"], "true_peak_rejected", "{reject}");
    assert_eq!(reject["true_peak_dbtp"], peak(&raw));
    empty(root);
    assert_eq!(before, c.ok(json!({"op":"session_summary"})));
}
