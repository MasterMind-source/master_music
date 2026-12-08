mod support;
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};
use support::*;
fn doc() -> Value {
    json!({"name":"Portable","timeline":{"bpm":90},"tracks":[{"track_id":"lead","role":"lead","sound":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"},"notes":[note(60,0.,1.)],"mix":{"gain_db":-12.},"effects":[{"effect_id":"reverb","parameters":{"blend":0.1,"room_size":0.6}}]},{"track_id":"bass","sound":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.acoustic_bass"},"notes":[note(48,0.,1.)]}],"master":{"gain_db":-3.,"effects":[{"effect_id":"comp","parameters":{"threshold":-9.}}]}})
}
fn cli(cwd: &Path, args: &[&str]) -> (bool, Value) {
    let out = Command::new(env!("CARGO_BIN_EXE_music-engine"))
        .args(args)
        .current_dir(cwd)
        .env("HME_SOUND_REGISTRY", "")
        .env("HME_AUDIO_BACKEND", "dummy")
        .output()
        .unwrap();
    (
        out.status.success(),
        serde_json::from_slice(&out.stdout)
            .unwrap_or_else(|_| panic!("{}", String::from_utf8_lossy(&out.stderr))),
    )
}
#[test]
fn declarative_replace_merge_dump_redaction_atomic_persistence_and_bundle_metrics() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    c.ok(json!({"op":"project_apply","mode":"replace","project":doc()}));
    let before = c.ok(json!({"op":"inspect"}));
    for bad in [
        json!({"tracks":[{"track_id":"lead","mix":{"gain_db":12.}}]}),
        json!({"tracks":[{"track_id":"lead","sound":{"sound_id":"missing"}}]}),
        json!({"tracks":[{"track_id":"lead","effects":[{"effect_id":"reverb","parameters":{"room_size":0.49}}]}]}),
        json!({"tracks":[{"track_id":"lead","unknown":true}]}),
        json!({"tracks":[{"track_id":"lead"},{"track_id":"lead"}]}),
    ] {
        assert_eq!(
            c.call(json!({"op":"project_apply","mode":"merge","project":bad}))["status"],
            "failed"
        );
        assert_eq!(c.ok(json!({"op":"inspect"})), before);
    }
    c.ok(json!({"op":"project_apply","mode":"merge","project":{"tracks":[{"track_id":"lead","mix":{"pan":0.3}}]}}));
    let dump = c.ok(json!({"op":"project_dump"}))["project"].clone();
    assert_eq!(dump["tracks"].as_array().unwrap().len(), 2);
    assert_eq!(dump["tracks"][0]["mix"]["gain_db"], -12.);
    assert_eq!(dump["tracks"][0]["mix"]["pan"], 0.3);
    assert_eq!(dump["tracks"][0]["notes"].as_array().unwrap().len(), 1);
    assert!(!dump.to_string().contains(d.path().to_str().unwrap()));
    c.ok(json!({"op":"project_apply","project":dump}));
    assert_eq!(c.ok(json!({"op":"project_dump"}))["project"], dump);
    c.ok(json!({"op":"save"}));
    c.ok(json!({"op":"reopen"}));
    assert_eq!(c.ok(json!({"op":"project_dump"}))["project"], dump);
    let r=c.ok(json!({"op":"render_bundle","out_dir":"bundle","track_ids":"all","start_beat":0.,"end_beat":2.,"tail_seconds":0.1}));
    assert_eq!(r["tracks"].as_array().unwrap().len(), 2);
    assert_eq!(r["tail_samples"], 4800);
    assert_eq!(r["master"]["metrics"]["silent"], false);
    assert_eq!(r["suggested_mix_deltas"].as_array().unwrap().len(), 3);
    let before = c.ok(json!({"op":"inspect"}));
    assert_eq!(
        c.call(
            json!({"op":"render_bundle","out_dir":"invalid","track_ids":["missing"],"end_beat":2.})
        )["status"],
        "failed"
    );
    assert!(!d.path().join("invalid").exists());
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
    c.ok(json!({"op":"export_stem","track_id":"lead","path":"stem.wav","end_beat":2.,"tail_seconds":0.1}));
    assert_eq!(
        fs::read(d.path().join("stem.wav")).unwrap(),
        fs::read(d.path().join("bundle/lead.wav")).unwrap()
    );
}
#[test]
fn stateless_validate_render_stems_midi_and_error_exit_status() {
    let d = tempfile::tempdir().unwrap();
    fs::write(d.path().join("input.mproj.json"), doc().to_string()).unwrap();
    let (ok, v) = cli(d.path(), &["validate", "input.mproj.json"]);
    assert!(ok, "{v}");
    assert_eq!(v["result"]["valid"], true);
    let (ok, v) = cli(
        d.path(),
        &[
            "render",
            "input.mproj.json",
            "-o",
            "out",
            "--stems",
            "all",
            "--midi",
            "--json-report",
        ],
    );
    assert!(ok, "{v}");
    assert_eq!(v["result"]["tracks"].as_array().unwrap().len(), 2);
    assert!(d.path().join("out/master.wav").is_file());
    assert!(d.path().join("out/project.mid").is_file());
    let (ok, v) = cli(
        d.path(),
        &[
            "render",
            "input.mproj.json",
            "-o",
            "selected",
            "--stems",
            "bass",
        ],
    );
    assert!(ok, "{v}");
    assert_eq!(v["result"]["tracks"].as_array().unwrap().len(), 1);
    for args in [
        vec!["render", "input.mproj.json"],
        vec![
            "render",
            "input.mproj.json",
            "-o",
            "bad",
            "--stems",
            "missing",
        ],
        vec!["validate", "missing.json"],
        vec!["render", "input.mproj.json", "-o", "out", "--typo"],
        vec!["pack", "list", "--pack-id", "x"],
    ] {
        let (ok, _) = cli(d.path(), &args);
        assert!(!ok);
    }
    assert!(!d.path().join("bad").exists());
    assert!(!d
        .path()
        .join("input.mproj.json.headless_engine.lock")
        .exists());
    fs::write(
        d.path().join("broken.json"),
        json!({"timeline":{"bpm":0}}).to_string(),
    )
    .unwrap();
    assert!(!cli(d.path(), &["validate", "broken.json"]).0);
}
#[test]
fn cli_pack_import_list_with_explicit_registry() {
    let d = tempfile::tempdir().unwrap();
    let font = Path::new(env!("CARGO_MANIFEST_DIR")).join("wave0/0C_sf2_spike/control.sf2");
    fs::create_dir(d.path().join("font")).unwrap();
    fs::copy(font, d.path().join("font/piano.sf2")).unwrap();
    let (ok, v) = cli(
        d.path(),
        &[
            "pack",
            "import",
            "font",
            "--pack-id",
            "cli",
            "--registry",
            "state/sounds.json",
        ],
    );
    assert!(ok, "{v}");
    let (ok, v) = cli(
        d.path(),
        &["pack", "list", "--registry", "state/sounds.json"],
    );
    assert!(ok, "{v}");
    assert_eq!(v["result"]["packs"][0]["pack_id"], "cli");
    assert!(d.path().join("state/sound_packs.json.lock").is_file());
}
#[test]
fn project_dump_redacts_caller_owned_absolute_audio_paths() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let id = c.track("audio");
    let path = d.path().join("input.wav");
    wav(&path, 48000, 32, true, 1);
    c.ok(json!({"op":"audio_import","track_id":id,"path":path}));
    let dump = c.ok(json!({"op":"project_dump"}))["project"].clone();
    assert!(!dump.to_string().contains(d.path().to_str().unwrap()));
    assert!(dump["tracks"][0]["audio_regions"][0]
        .get("source_path")
        .is_none());
    c.ok(json!({"op":"project_apply","project":dump}));
    c.ok(json!({"op":"export_wav","path":"audio.wav","end_samples":12000}));
}
#[test]
fn declarative_dump_preserves_sparse_note_ids_and_rejects_duplicates() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let mut p = doc();
    p["tracks"][0]["notes"][0]["note_id"] = json!(17);
    p["tracks"][1]["notes"][0]["note_id"] = json!(42);
    c.ok(json!({"op":"project_apply","project":p}));
    let dump = c.ok(json!({"op":"project_dump"}))["project"].clone();
    assert_eq!(dump["tracks"][0]["notes"][0]["note_id"], 17);
    assert_eq!(dump["tracks"][1]["notes"][0]["note_id"], 42);
    c.ok(json!({"op":"project_apply","project":dump}));
    assert_eq!(c.ok(json!({"op":"project_dump"}))["project"], dump);
    let before = c.ok(json!({"op":"inspect"}));
    let mut invalid = dump;
    invalid["tracks"][1]["notes"][0]["note_id"] = json!(17);
    assert_eq!(
        c.call(json!({"op":"project_apply","project":invalid}))["status"],
        "failed"
    );
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
}

#[test]
fn invalid_track_content_and_duplicate_mix_lanes_reject_whole_project() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let before = c.ok(json!({"op":"inspect"}));
    for p in [
        json!({"tracks":[{"kind":"audio","notes":[note(60,0.,1.)]}]}),
        json!({"tracks":[{"automation":[{"parameter":"gain_db","channel":0,"points":[{"beat":0.,"value":0.}]},{"parameter":"gain_db","channel":1,"points":[{"beat":0.,"value":-6.}]}]}]}),
    ] {
        assert_eq!(
            c.call(json!({"op":"project_apply","project":p}))["status"],
            "failed"
        );
        assert_eq!(c.ok(json!({"op":"inspect"})), before);
    }
}
#[test]
fn invalid_mode_and_preset_types_never_silently_replace_or_bind() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    c.ok(json!({"op":"project_apply","project":doc()}));
    let before = c.ok(json!({"op":"inspect"}));
    for q in [
        json!({"op":"project_apply","mode":123,"project":{}}),
        json!({"op":"project_apply","mode":"merge","project":{"tracks":[{"track_id":"lead","sound":{"sound_id":"sf2.fluidr3_gm","preset_id":true}}]}}),
    ] {
        assert_eq!(c.call(q)["status"], "failed");
        assert_eq!(c.ok(json!({"op":"inspect"})), before);
    }
}
