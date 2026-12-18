mod support;
use serde_json::json;
use std::{fs, process::Command, time::Instant};
use support::*;
#[test]
fn public_protocol_catalog_timeline_summary_inspect() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    let ping = c.ok(json!({"op":"ping"}));
    assert_eq!(ping["healthy"], true);
    let discover = c.ok(json!({"op":"discover"}));
    assert_eq!(discover["protocol"]["name"], "stdio-jsonl");
    assert_eq!(discover["protocol"]["draft_version"], "0.1");
    assert!(!discover["capabilities"].as_array().unwrap().is_empty());
    let catalog = c.ok(json!({"op":"sound_catalog"}));
    assert_eq!(catalog["resources"].as_array().unwrap().len(), 5);
    assert_eq!(discover["sound_catalog"], catalog["resources"]);
    assert!(catalog["resources"][0]["presets"].as_array().unwrap().len() >= 28);
    assert_eq!(
        catalog["resources"][0]["presets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["preset_id"] == "gm.drums_standard")
            .unwrap()["midi_channel"],
        9
    );
    c.create();
    let id = c.track("midi");
    c.ok(json!({"op":"timeline_set","bpm":96,"meter":"6/8"}));
    let summary = c.ok(json!({"op":"session_summary"}));
    assert_eq!(summary["revision"], 2);
    assert_eq!(summary["timeline"]["bpm"], 96.);
    assert_eq!(summary["timeline"]["numerator"], 6);
    assert_eq!(summary["timeline"]["denominator"], 8);
    assert_eq!(summary["tracks"].as_array().unwrap().len(), 1);
    assert_eq!(summary["tracks"][0]["track_id"], id);
    assert_eq!(summary["tracks"][0]["kind"], "midi");
    assert_eq!(summary["tracks"][0]["note_count"], 0);
    let inspect = c.ok(json!({"op":"inspect"}));
    assert_eq!(inspect["timeline"], summary["timeline"]);
    assert_eq!(inspect["transport"]["state"], "stopped");
    assert_eq!(inspect["tracks"][0]["effects"], json!([]));
    assert_eq!(inspect["routing"]["master_bus"], "Master");
}
#[test]
fn public_error_classes_batch_and_idempotency() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    let got = c.call(json!({"op":"session_summary"}));
    assert_eq!(got["status"], "rejected");
    assert_eq!(got["op"], "session_summary");
    assert_eq!(got["error_code"], "NO_SESSION");
    assert_eq!(got["error_category"], "precondition");
    assert_eq!(got["retryable"], false);
    assert_eq!(got["recovery_hint"], "create_or_open_session_then_retry");
    c.create();
    let first =
        c.raw(json!({"op":"track_create","kind":"midi","name":"cached","request_id":"same"}));
    assert_eq!(
        c.raw(json!({"request_id":"same","name":"cached","op":"track_create","kind":"midi"})),
        first
    );
    let r = c.raw(json!({"op":"track_create","kind":"midi","name":"changed","request_id":"same"}));
    assert_eq!(r["error_code"], "request_id_payload_mismatch");
    assert_eq!(r["error_category"], "conflict");
    assert_eq!(r["retryable"], false);
    for stop in [true, false] {
        let r=c.ok(json!({"op":"batch","stop_on_error":stop,"steps":[{"op":"track_create","kind":"audio","step_id":format!("explicit-{stop}")},{"op":"track_rename","track_id":"missing","name":"X"},{"op":"track_create","kind":"midi"}]}));
        assert_eq!(
            r["steps"].as_array().unwrap().len(),
            if stop { 2 } else { 3 }
        );
        assert_eq!(r["steps"][0]["request_id"], format!("explicit-{stop}"));
        assert_eq!(r["partial_failure"], true);
        assert_eq!(r["failed_step_index"], 1);
        assert!(r.get("recovery_hint").is_some());
        assert!(r.get("atomic").is_none());
    }
    assert_eq!(
        c.call(json!({"op":"batch","steps":[]}))["error_code"],
        "invalid_steps"
    );
}
#[test]
fn persistence_stable_ids_save_as_snapshot_flock_and_legacy_zero_write() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let id = c.track("midi");
    c.bind(&id, "gm.piano");
    c.ok(json!({"op":"midi_edit","track_id":id,"notes":[note(60,0.,1.)]}));
    c.ok(json!({"op":"save"}));
    let before = c.ok(json!({"op":"inspect"}));
    let mut other = Client::new(d.path());
    let busy = other.call(json!({"op":"open","path":"project"}));
    assert_eq!(busy["status"], "rejected");
    assert_eq!(busy["error_code"], "ENGINE_BUSY");
    c.ok(json!({"op":"reopen"}));
    let after = c.ok(json!({"op":"inspect"}));
    assert_eq!(before, after);
    c.ok(json!({"op":"close"}));
    other.ok(json!({"op":"open","path":"project"}));
    assert_eq!(other.ok(json!({"op":"inspect"})), before);
    let next = other.track("midi");
    assert_ne!(id, next);
    other.ok(json!({"op":"snapshot"}));
    other.ok(json!({"op":"save_as","path":"copy"}));
    assert!(d.path().join("copy/project.mproj.json").is_file());
    assert_eq!(
        other.ok(json!({"op":"inspect"}))["session_id"],
        before["session_id"]
    );
    other.ok(json!({"op":"close"}));
    fs::create_dir(d.path().join("legacy")).unwrap();
    fs::write(d.path().join("legacy/old.ardour"), b"immutable").unwrap();
    let r = other.call(json!({"op":"open","path":"legacy"}));
    assert_eq!(r["error_code"], "unsupported_legacy_session");
    assert_eq!(r["error_category"], "unavailable");
    assert_eq!(fs::read_dir(d.path().join("legacy")).unwrap().count(), 1);
    assert!(!d.path().join(".legacy.headless_engine.lock").exists());
    assert_eq!(
        fs::read(d.path().join("legacy/old.ardour")).unwrap(),
        b"immutable"
    );
}
#[test]
fn effect_midi_ops_available_and_jack_exits_fast() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    for target in ["master", "master_bus"] {
        c.ok(json!({"op":"effect_attach","track_id":target,"effect_id":"reverb"}));
        c.ok(json!({"op":"effect_set","track_id":target,"effect_id":"reverb","parameter":"blend","value":0.15}));
        assert_eq!(
            c.ok(json!({"op":"effect_query","track_id":target,"effect_id":"reverb"}))["effect"]
                ["parameters"]["blend"],
            0.15
        );
        c.ok(json!({"op":"effect_remove","track_id":target,"effect_id":"reverb"}));
    }
    c.ok(json!({"op":"export_midi","path":"available.mid"}));
    assert!(d.path().join("available.mid").is_file());
    for op in ["play", "pause", "stop", "seek", "loop"] {
        assert_eq!(
            c.call(json!({"op":op}))["error_code"],
            "realtime_backend_unavailable"
        );
    }
    let start = Instant::now();
    let r = Command::new(env!("CARGO_BIN_EXE_music-engine"))
        .env("HME_AUDIO_BACKEND", "jack")
        .output()
        .unwrap();
    assert!(!r.status.success());
    assert!(start.elapsed().as_secs_f64() < 8.);
    assert!(String::from_utf8_lossy(&r.stderr).contains("realtime_backend_unavailable"));
}
#[test]
fn registry_memory_atomic_lock_crud_and_scan() {
    let d = tempfile::tempdir().unwrap();
    let font = sf2_fixture();
    let req = json!({"op":"sound_register","sound_id":"sf2.test","path":font,"name":"Test"});
    let mut c = Client::new(d.path());
    c.ok(req.clone());
    assert!(!d.path().join("sounds.json").exists());
    assert_eq!(
        c.ok(json!({"op":"sound_validate","sound_id":"sf2.test"}))["valid"],
        true
    );
    let registry = d.path().join("sounds.json");
    let mut a = Client::with_env(
        d.path(),
        &[("HME_SOUND_REGISTRY", registry.to_str().unwrap())],
    );
    let mut b = Client::with_env(
        d.path(),
        &[("HME_SOUND_REGISTRY", registry.to_str().unwrap())],
    );
    a.ok(req.clone());
    let mut q = req.clone();
    q["sound_id"] = json!("sf2.other");
    b.ok(q);
    a.ok(json!({"op":"sound_update","sound_id":"sf2.test","name":"Changed"}));
    assert_eq!(
        a.ok(json!({"op":"sound_search","query":"Changed"}))["resources"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(d.path().join("sounds.json.lock").is_file());
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&fs::read(&registry).unwrap()).unwrap()
            ["sounds"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    a.ok(json!({"op":"sound_remove","sound_id":"sf2.test"}));
    assert_eq!(
        a.call(json!({"op":"sound_register","sound_id":"lv2.no","format":"lv2"}))["error_code"],
        "sound_unsupported"
    );
    fs::create_dir(d.path().join("scan")).unwrap();
    fs::copy(&font, d.path().join("scan/ok.sf2")).unwrap();
    symlink_file(&font, d.path().join("scan/link.sf2")).unwrap();
    fs::copy(&font, d.path().join("scan/.hidden.sf2")).unwrap();
    let r = a.ok(json!({"op":"sound_scan","path":"scan"}));
    assert_eq!(r["registered"], 0);
    assert_eq!(r["discovered_count"], 1);
    let r = a.ok(json!({"op":"sound_scan","path":"scan","auto_register":true}));
    assert_eq!(r["registered"], 1);
}

#[test]
fn idempotency_cache_is_bounded_and_replays_failure() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    let first = json!({"op":"session_summary","request_id":"oldest"});
    let failure = c.raw(first.clone());
    assert_eq!(failure["status"], "rejected");
    assert_eq!(c.raw(first), failure);
    for i in 0..4096 {
        assert_eq!(
            c.raw(json!({"op":"ping","request_id":format!("cache-{i}")}))["status"],
            "succeeded"
        );
    }
    assert_eq!(
        c.raw(json!({"op":"ping","request_id":"oldest"}))["status"],
        "succeeded"
    );
}

#[test]
fn corrupt_and_nonfinite_project_rejected_without_overwrite() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    c.ok(json!({"op":"close"}));
    let path = d.path().join("project/project.mproj.json");
    let original = fs::read_to_string(&path).unwrap();
    for text in [
        original.replace("120.0", "NaN"),
        original.replace("120.0", "Infinity"),
        original.replace("120.0", "1e400"),
    ] {
        fs::write(&path, &text).unwrap();
        assert_eq!(
            c.call(json!({"op":"open","path":"project"}))["error_code"],
            "invalid_project"
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
    }
    fs::write(&path, &original).unwrap();
    c.ok(json!({"op":"open","path":"project"}));
}

#[test]
fn snapshot_cli_reads_the_selected_file_and_checks_size() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().canonicalize().unwrap().join("参考.wav");
    fs::write(&path, b"RIFFtest").unwrap();
    let read = |limit: &str| {
        Command::new(env!("CARGO_BIN_EXE_music-engine"))
            .arg("audio-snapshot")
            .arg(&path)
            .arg(limit)
            .output()
            .unwrap()
    };
    assert_eq!(read("8").stdout, b"RIFFtest");
    let rejected = read("7");
    assert!(!rejected.status.success());
    assert_eq!(
        String::from_utf8(rejected.stderr).unwrap().trim(),
        "audio_read_size_limit_exceeded"
    );
}

#[test]
fn sample_snapshot_uses_separate_cap_and_same_link_checks() {
    let d = tempfile::tempdir().unwrap();
    let dir = d.path().canonicalize().unwrap();
    let path = dir.join("sample.wav");
    fs::write(&path, b"RIFFtest").unwrap();
    let read = |path: &std::path::Path, mib: u64, sample: bool| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_music-engine"));
        cmd.arg("audio-snapshot")
            .arg(path)
            .arg((mib << 20).to_string());
        if sample {
            cmd.arg("--sample");
        }
        cmd.output().unwrap()
    };
    assert!(read(&path, 100, false).status.success());
    assert!(!read(&path, 101, false).status.success());
    assert_eq!(read(&path, 256, true).stdout, b"RIFFtest");
    assert!(!read(&path, 257, true).status.success());
    #[cfg(unix)]
    {
        let link = dir.join("link");
        support::symlink_dir(&dir, &link).unwrap();
        assert!(!read(&link.join("sample.wav"), 256, true).status.success());
    }
    fs::hard_link(&path, dir.join("alias")).unwrap();
    assert!(!read(&path, 256, true).status.success());
}
