mod support;
use serde_json::{json, Value};
use std::fs;
use support::{wav, Client};

fn begin(c: &mut Client, revision: u64) -> Value {
    let mut q = json!({"op":"txn_begin","task_id":"t","session_generation":"g","operation_id":"start","project_revision":9,"expected_revision":revision});
    let id = c.ok(q.clone())["txn_id"].clone();
    q["op"] = json!("txn_commit");
    q["operation_id"] = json!("finish");
    q["txn_id"] = id;
    q["candidate_revision"] = json!(1);
    q
}

#[test]
fn frozen_catalog_and_dependency_digest() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    wav(&root.join("sample.wav"), 48000, 16, false, 1);
    fs::write(root.join("tone.sfz"), "<region> sample=sample.wav").unwrap();
    let mut c = Client::with_env(root, &[("HME_SOUND_REGISTRY", "registry.json")]);
    c.create();
    c.ok(json!({"op":"sound_register","format":"sfz","sound_id":"tone","path":"tone.sfz"}));
    c.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"lead","sound":{"sound_id":"tone"}}]}}));
    let registry = root.join("registry.json");
    for drift in ["revision", "preset", "dependency"] {
        let q = begin(&mut c, 1);
        c.ok(json!({"op":"timeline_set","bpm":130,"txn_id":q["txn_id"],"candidate_revision":0}));
        if drift != "dependency" {
            let mut v: Value = serde_json::from_slice(&fs::read(&registry).unwrap()).unwrap();
            if drift == "revision" {
                v["catalog_revision"] = json!(77);
            } else {
                v["sounds"][0]["presets"][0]["name"] = json!("renamed");
            }
            fs::write(&registry, v.to_string()).unwrap();
        } else {
            wav(&root.join("sample.wav"), 48000, 32, false, 1);
        }
        assert_eq!(c.call(q)["error_code"], "sound_catalog_drift");
        assert_eq!(c.ok(json!({"op":"session_summary"}))["revision"], 1);
    }
}

#[test]
fn lost_reply_reconnect_replays_only_matching_identity() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = Client::new(root);
    c.create();
    let q = begin(&mut c, 0);
    c.ok(json!({"op":"timeline_set","bpm":130,"txn_id":q["txn_id"],"candidate_revision":0}));
    drop(c);
    let mut c = Client::new(root);
    c.ok(json!({"op":"open","path":"project"}));
    assert_eq!(c.call(q)["error_code"], "invalid_txn_id");
    let q = begin(&mut c, 0);
    c.ok(json!({"op":"timeline_set","bpm":132,"txn_id":q["txn_id"],"candidate_revision":0}));
    let receipt = c.ok(q.clone());
    drop(c);
    let mut c = Client::new(root);
    c.ok(json!({"op":"open","path":"project"}));
    assert_eq!(c.ok(q.clone()), receipt);
    let mut changed = q.clone();
    changed["project_revision"] = json!(10);
    assert_eq!(c.call(changed)["error_code"], "request_id_payload_mismatch");
    let file = root.join("project/project.mproj.json");
    let mut v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    v["name"] = json!("tampered");
    fs::write(&file, v.to_string()).unwrap();
    assert_eq!(
        c.call(json!({"op":"reopen"}))["error_code"],
        "invalid_commit_identity"
    );
}

#[test]
fn entire_schema_roundtrip_monotone_ids_and_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = Client::new(root);
    c.create();
    let before = c.ok(json!({"op":"project_dump"}));
    let mut q = begin(&mut c, 0);
    let id = q["txn_id"].clone();
    let mut project = json!({"name":"session","timeline":{"bpm":92},"tracks":[
 {"track_id":"trk-42","mix":{"pan":0.5},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","midi_channel":2},
 "notes":[{"start":0.25,"length":2,"velocity":77,"pitch":61}],
 "cc":[{"beat":0,"controller":64,"value":0}],"pitch_bend":[{"beat":1,"value":42}],
 "automation":[{"parameter":"pan","points":[{"beat":0,"value":0.4}]}]},
 {"track_id":"pad","clips":[{"clip_id":"part","start":0,"length":4,"source_offset":0,
 "notes":[{"note_id":9,"pitch":67,"start":1,"length":2,"channel":3,"velocity":98}],"cc":[]}]}]});
    c.ok(json!({"op":"project_apply","txn_id":id,"candidate_revision":0,"project":project.take()}));
    c.ok(json!({"op":"desktop_edit","action":"mix_composite","txn_id":id,"candidate_revision":1,
 "expected_revision":0,"payload":{"master":{"gain_db":-2.0,"effects":[{"effect_id":"limiter"}]},
 "tracks":[{"track_id":"pad","effects":[{"effect_id":"saturation","parameters":{"drive_db":9.}},{"effect_id":"compressor"}]}],
 "sends":[{"track_id":"trk-42","bus_id":"room","gain_db":-9}],
 "returns":[{"bus_id":"room","effects":[]}],"sidechains":[{"source_id":"trk-42","target_id":"pad"}]}}));
    q["candidate_revision"] = json!(2);
    c.ok(q);
    let after = c.ok(json!({"op":"project_dump"}));
    let step = |action: &str, rev: u64| json!({"op":"desktop_edit","action":action,"expected_revision":rev,"group_id":id});
    c.ok(step("undo", 1));
    assert_eq!(before, c.ok(json!({"op":"project_dump"})));
    let disk: Value =
        serde_json::from_slice(&fs::read(root.join("project/project.mproj.json")).unwrap())
            .unwrap();
    assert_eq!(disk["next_track_seq"], 43);
    assert!(disk["next_note_id"].as_u64().unwrap() >= 10);
    assert!(disk.get("edit_history").is_none());
    c.ok(step("redo", 2));
    assert_eq!(after, c.ok(json!({"op":"project_dump"})));
    c.ok(json!({"op":"timeline_set","bpm":111}));
    assert_eq!(c.call(step("undo", 4))["error_code"], "edit_conflict");
}

#[test]
fn isolated_request_cache_and_batch_replay() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let main = json!({"request_id":"same","op":"session_summary"});
    let before = c.raw(main.clone());
    let q = begin(&mut c, 0);
    let batch = json!({"op":"batch","operation_id":"edit","txn_id":q["txn_id"],"candidate_revision":0,
        "steps":[{"op":"timeline_set","bpm":132}]});
    let staged = c.ok(batch.clone());
    assert_eq!(staged["candidate_revision"], 1);
    assert_eq!(staged, c.ok(batch));
    let candidate = c.raw(json!({"request_id":"same","op":"session_summary","txn_id":q["txn_id"],"candidate_revision":1}));
    assert_eq!(candidate["candidate_revision"], 1);
    c.ok(json!({"op":"txn_abort","txn_id":q["txn_id"]}));
    assert_eq!(c.raw(main), before);
}

#[test]
fn rechecks_indirect_sidechain_locks_without_blocking_unrelated_tracks() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    c.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"source"},{"track_id":"target"},{"track_id":"third"}]}}));
    c.ok(
        json!({"op":"desktop_edit","action":"mix_composite","expected_revision":1,"payload":{
        "tracks":[{"track_id":"target","effects":[{"effect_id":"compressor"}]}],
        "sidechains":[{"source_id":"source","target_id":"target"}]}}),
    );
    for lock in ["target", "third"] {
        let mut q = begin(&mut c, 2);
        c.ok(json!({"op":"mix_set","track_id":"source","pan":0.5,"txn_id":q["txn_id"],"candidate_revision":0}));
        q["locked_tracks"] = json!([lock]);
        if lock == "target" {
            let denied = c.call(q);
            assert_eq!(denied["error_code"], "locked_scope");
            assert_eq!(
                denied["details"],
                json!({"conflict_kind":"sidechain","locked_track_ids":["target"]})
            );
        } else {
            let group = c.ok(q);
            assert_eq!(
                c.call(
                    json!({"op":"desktop_edit","action":"undo","group_id":group["group_id"],
                "expected_revision":3,"locked_tracks":["target"]})
                )["error_code"],
                "locked_scope"
            );
        }
    }
}

#[test]
fn reordering_and_renaming_together_rechecks_locks_on_moved_tracks() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    c.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"a"},{"track_id":"b"}]}}));
    let mut q = begin(&mut c, 1);
    c.ok(
        json!({"op":"project_apply","txn_id":q["txn_id"],"candidate_revision":0,
        "project":{"tracks":[{"track_id":"b"},{"track_id":"a","name":"new"}]}}),
    );
    q["locked_tracks"] = json!(["b"]);
    assert_eq!(c.call(q)["error_code"], "locked_scope");
    assert_eq!(
        c.ok(json!({"op":"session_summary"}))["tracks"][0]["track_id"],
        "a"
    );
}

#[test]
fn true_peak_commit_rejects_intersample_and_delayed_tail_preserving_both_stacks() {
    for rate in [48000, 96000] {
        let d = tempfile::tempdir().unwrap();
        let root = d.path();
        let mut c = Client::new(root);
        c.ok(json!({"op":"create","path":"project","sample_rate":rate}));
        let id = c.track("audio");
        let mut writer = hound::WavWriter::create(
            root.join("end.wav"),
            hound::WavSpec {
                channels: 2,
                sample_rate: rate,
                bits_per_sample: 32,
                sample_format: hound::SampleFormat::Float,
            },
        )
        .unwrap();
        for x in [0.9f32, 0.9, 0., 0., 0., 0.] {
            for _ in 0..2 {
                writer.write_sample(x).unwrap();
            }
        }
        writer.finalize().unwrap();
        c.ok(
            json!({"op":"audio_import","track_id":id,"path":"end.wav","position_samples":rate*2-6}),
        );
        for rev in [2, 3] {
            c.ok(
                json!({"op":"desktop_edit","action":"mix_composite","expected_revision":rev,
            "payload":{"master":{"gain_db":-4*rev}}}),
            );
        }
        c.ok(
            json!({"op":"desktop_edit","action":"undo","track_id":"master","expected_revision":4}),
        );
        let before = c.ok(json!({"op":"session_summary"}));
        assert_eq!(before["edit_history"]["undo"], "master");
        assert_eq!(before["edit_history"]["redo"], "master");
        let path = root.join("project/project.mproj.json");
        let disk = fs::read(&path).unwrap();
        for effects in [
            json!([]),
            json!([{"effect_id":"delay","parameters":{"time_ms":20.,"feedback":0.,"blend":1.}}]),
        ] {
            let mut q = begin(&mut c, 5);
            q["verify_true_peak_before_commit"] = json!(true);
            c.ok(json!({"op":"desktop_edit","action":"mix_composite","txn_id":q["txn_id"],"candidate_revision":0,
            "expected_revision":5,"payload":{"master":{"gain_db":0,"effects":effects}}}));
            let reject = c.call(q);
            assert_eq!(reject["error_code"], "true_peak_rejected", "{reject}");
            assert!(
                reject["true_peak_dbtp"].as_f64().unwrap() >= if rate == 48000 { 1. } else { -0.3 }
            );
            assert_eq!(before, c.ok(json!({"op":"session_summary"})));
            assert_eq!(disk, fs::read(&path).unwrap());
        }
        let mut q = begin(&mut c, 5);
        q["verify_true_peak_before_commit"] = json!(true);
        c.ok(
            json!({"op":"project_apply","txn_id":q["txn_id"],"candidate_revision":0,
            "project":{"tracks":[{"track_id":"unbound","notes":[support::note(60,0.,1.)]}]}}),
        );
        assert_eq!(c.call(q)["error_code"], "true_peak_rejected");
        assert_eq!(before, c.ok(json!({"op":"session_summary"})));
        assert_eq!(disk, fs::read(&path).unwrap());
        let mut q = begin(&mut c, 5);
        q["verify_true_peak_before_commit"] = json!(true);
        c.ok(json!({"op":"mix_set","track_id":"master","gain_db":-10,"txn_id":q["txn_id"],"candidate_revision":0}));
        assert_eq!(c.ok(q)["state"], "COMMITTED");
    }
}

#[test]
fn live_locks_guard_midi_fx_solo_and_both_sides_of_routing_without_master_fanout() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    c.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"kick"},{"track_id":"bass","effects":[{"effect_id":"compressor"}]},{"track_id":"free"}]}}));
    let routes = json!({"returns":[{"bus_id":"room","effects":[]},{"bus_id":"unused","effects":[]}],
        "sends":[{"track_id":"bass","bus_id":"room","gain_db":-3}],
        "sidechains":[{"source_id":"kick","target_id":"bass"}]});
    let edit = |rev, body| json!({"op":"desktop_edit","action":"mix_composite","expected_revision":rev,"payload":body,"locked_tracks":["bass"]});
    let mut setup = edit(1, routes);
    let denied = c.call(setup.clone());
    assert_eq!(denied["error_code"], "locked_scope");
    let evidence =
        json!({"conflict_kind":"shared_return","bus_id":"room","locked_track_ids":["bass"]});
    assert_eq!(denied["details"], evidence);
    setup["locked_tracks"] = json!([]);
    c.ok(setup);
    assert_eq!(c.call(edit(2, json!({"sends":[]})))["details"], evidence);
    assert_eq!(
        c.call(edit(2, json!({"master":{"gain_db":-3}})))["details"],
        json!({"conflict_kind":"master","bus_id":"master","locked_track_ids":["bass"]})
    );
    let before = c.ok(json!({"op":"session_summary"}));
    let note = json!({"op":"midi_edit","track_id":"kick","notes":[support::note(36,0.,1.)],"locked_tracks":["bass"]});
    for rejected in [
        note.clone(),
        json!({"op":"effect_attach","track_id":"kick","effect_id":"saturation","locked_tracks":["bass"]}),
        json!({"op":"mix_set","track_id":"free","solo":true,"locked_tracks":["bass"]}),
        edit(2, json!({"master":{"gain_db":-2}})),
        edit(2, json!({"sidechains":[]})),
        edit(2, json!({"sends":[]})),
        edit(
            2,
            json!({"returns":[{"bus_id":"room","effects":[{"effect_id":"saturation"}]}]}),
        ),
        json!({"op":"desktop_edit","action":"undo","track_id":"master","expected_revision":2,"locked_tracks":["bass"]}),
    ] {
        assert_eq!(
            c.call(rejected.clone())["error_code"],
            "locked_scope",
            "{rejected}"
        );
        assert_eq!(before, c.ok(json!({"op":"session_summary"})));
    }
    let mut child = note.clone();
    child["locked_tracks"] = json!([]);
    let batch = c.ok(json!({"op":"batch","steps":[child],"locked_tracks":["bass"]}));
    assert_eq!(batch["steps"][0]["response"]["error_code"], "locked_scope");
    c.ok(edit(2,json!({"returns":[{"bus_id":"room","effects":[]},{"bus_id":"unused","gain_db":-2,"effects":[]}]})));
    c.ok(edit(
        3,
        json!({"tracks":[{"track_id":"free","mix":{"pan":0.2}}]}),
    ));
    let undo = json!({"op":"desktop_edit","action":"undo","track_id":"free","expected_revision":4,"locked_tracks":["bass"]});
    assert_eq!(
        c.ok(json!({"op":"session_summary"}))["edit_history"]["undo_track_only"],
        true
    );
    c.ok(undo);
    let cursor = c.ok(json!({"op":"session_summary"}));
    let mut redo = json!({"op":"desktop_edit","action":"redo","track_id":"free","expected_revision":5,"locked_tracks":["free"]});
    assert_eq!(c.call(redo.clone())["error_code"], "locked_scope");
    assert_eq!(cursor, c.ok(json!({"op":"session_summary"})));
    redo["locked_tracks"] = json!(["bass"]);
    c.ok(redo);
    let mut q = begin(&mut c, 6);
    let mut staged = note;
    staged["locked_tracks"] = json!([]);
    staged["txn_id"] = q["txn_id"].clone();
    staged["candidate_revision"] = json!(0);
    c.ok(staged);
    q["locked_tracks"] = json!(["bass"]);
    let before = c.ok(json!({"op":"session_summary"}));
    assert_eq!(c.call(q)["error_code"], "locked_scope");
    assert_eq!(before, c.ok(json!({"op":"session_summary"})));
}

#[test]
fn signed_pre_v022_mix_survives_open_save_and_render() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let binary = std::env::var_os("HME_V021_BINARY")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_music-engine").into());
    let mut old = Client::with_binary(root, binary.as_ref(), &[]);
    old.create();
    wav(&root.join("source.wav"), 48000, 16, false, 2);
    let track = old.ok(json!({"op":"audio_import","path":"source.wav","track_name":"Source"}))
        ["track_id"]
        .clone();
    old.ok(json!({"op":"project_apply","mode":"merge","project":{"tracks":[{"track_id":track,"effects":[
        {"effect_id":"saturation"},{"effect_id":"compressor","parameters":{"threshold":-24,"detector_hpf_hz":90}}
    ]}],"master":{"effects":[{"effect_id":"limiter","parameters":{"drive_db":12}}]}}}));
    let q = begin(&mut old, 2);
    old.ok(json!({"op":"timeline_set","bpm":132,"txn_id":q["txn_id"],"candidate_revision":0}));
    let receipt = old.ok(q.clone());
    let file = root.join("project/project.mproj.json");
    let signed = fs::read(&file).unwrap();
    let dump = old.ok(json!({"op":"project_dump"}));
    assert!(dump["project"]["tracks"][0]["mix"]
        .get("input_trim_db")
        .is_none());
    assert!(dump["project"]["tracks"][0]["effects"][1]["parameters"]
        .get("blend")
        .is_none());
    let render = json!({"op":"export_wav","path":"out.wav","end_samples":10000,"tail_seconds":0});
    old.ok(render.clone());
    let pcm = fs::read(root.join("out.wav")).unwrap();
    assert!(pcm[44..].iter().any(|&x| x != 0));
    old.ok(json!({"op":"save"}));
    let saved = fs::read(&file).unwrap();
    drop(old);
    fs::write(&file, &signed).unwrap();

    let mut c = Client::new(root);
    c.ok(json!({"op":"open","path":"project"}));
    assert_eq!(c.ok(q), receipt);
    assert_eq!(fs::read(&file).unwrap(), signed);
    assert_eq!(c.ok(json!({"op":"project_dump"})), dump);
    assert_eq!(
        c.ok(json!({"op":"session_summary"}))["minimum_app_version"],
        "0.2.1"
    );
    c.ok(json!({"op":"save"}));
    assert_eq!(fs::read(&file).unwrap(), saved);
    c.ok(json!({"op":"reopen"}));
    c.ok(render);
    assert_eq!(fs::read(root.join("out.wav")).unwrap(), pcm);
}

#[test]
fn candidate_title_respects_global_freeze_roundtrips_and_opens_in_v022() {
    let binary = std::env::var_os("HME_V022_BINARY")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_music-engine").into());
    for (schema, track, required) in [
        ("1.0", json!({"track_id":"lead"}), Value::Null),
        ("2.0", json!({"track_id":"lead"}), Value::Null),
        (
            "2.0",
            json!({"track_id":"lead","effects":[{"effect_id":"saturation"}]}),
            json!("0.2.1"),
        ),
        (
            "2.0",
            json!({"track_id":"lead","mix":{"input_trim_db":0.}}),
            json!("0.2.2"),
        ),
        (
            "2.0",
            json!({"track_id":"lead","effects":[{"effect_id":"compressor","parameters":{"blend":1.}}]}),
            json!("0.2.2"),
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut c = Client::new(root);
        c.ok(json!({"op":"create","path":"project","name":"原名","schema_version":schema}));
        c.ok(json!({"op":"project_apply","mode":"merge","project":{"tracks":[track]}}));
        let initial = c.ok(json!({"op":"project_dump"}));
        let rename = |c: &mut Client| {
            let q = begin(c, 1);
            c.ok(
                json!({"op":"project_apply","mode":"merge","project":{"name":"月光 · 新曲"},
                "txn_id":q["txn_id"],"candidate_revision":0,"locked_tracks":["lead"]}),
            );
            q
        };
        let mut forbidden = rename(&mut c);
        forbidden["locked_tracks"] = json!(["all"]);
        assert_eq!(
            c.call(forbidden)["details"]["conflict_kind"],
            "global_freeze"
        );
        assert_eq!(c.ok(json!({"op":"project_dump"})), initial);
        let mut q = rename(&mut c);
        q["locked_tracks"] = json!(["lead"]);
        let receipt = c.ok(q);
        let step = |a: &str, rev: u64| {
            json!({"op":"desktop_edit","action":a,"expected_revision":rev,
            "group_id":receipt["group_id"],"locked_tracks":["lead"]})
        };
        let mut expected = initial.clone();
        expected["project"]["name"] = json!("月光 · 新曲");
        assert_eq!(c.ok(json!({"op":"project_dump"})), expected);
        c.ok(step("undo", 2));
        assert_eq!(c.ok(json!({"op":"project_dump"})), initial);
        c.ok(step("redo", 3));
        let state = c.ok(json!({"op":"session_summary"}));
        assert_eq!(state["name"], "月光 · 新曲");
        assert_eq!(state["schema_version"], schema);
        assert_eq!(state["minimum_app_version"], required);
        drop(c);
        let file = root.join("project/project.mproj.json");
        let before = fs::read(&file).unwrap();
        let mut old = Client::with_binary(root, binary.as_ref(), &[]);
        old.ok(json!({"op":"open","path":"project"}));
        assert_eq!(old.ok(json!({"op":"project_dump"})), expected);
        assert_eq!(
            old.ok(json!({"op":"session_summary"}))["commit_identity"],
            state["commit_identity"]
        );
        old.ok(json!({"op":"close"}));
        assert_eq!(fs::read(file).unwrap(), before);
    }
}

#[test]
fn subgroup_candidate_commit_rechecks_members_and_roundtrips_group_history() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    c.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"a"},{"track_id":"b"}]}}));
    let before = c.ok(json!({"op":"project_dump"}));
    let mut commit = begin(&mut c, 1);
    let id = commit["txn_id"].clone();
    c.ok(
        json!({"op":"desktop_edit","action":"mix_composite","txn_id":id,"candidate_revision":0,
        "expected_revision":1,"payload":{"groups":[{"bus_id":"bus","effects":[]}],
        "tracks":[{"track_id":"a","output_bus":"bus"},{"track_id":"b","output_bus":"bus"}]}}),
    );
    assert_eq!(before, c.ok(json!({"op":"project_dump"})));
    c.ok(commit.clone());
    let bound = c.ok(json!({"op":"project_dump"}));
    assert_eq!(bound["project"]["minimum_app_version"], "0.2.5");
    let history = |action: &str, rev: u64| json!({"op":"desktop_edit","action":action,"group_id":id,"expected_revision":rev});
    c.ok(history("undo", 2));
    assert_eq!(before, c.ok(json!({"op":"project_dump"})));
    c.ok(history("redo", 3));
    assert_eq!(bound, c.ok(json!({"op":"project_dump"})));
    c.ok(json!({"op":"reopen"}));
    assert_eq!(bound, c.ok(json!({"op":"project_dump"})));
    commit = begin(&mut c, 4);
    c.ok(json!({"op":"desktop_edit","action":"mix_composite","txn_id":commit["txn_id"],
        "candidate_revision":0,"expected_revision":4,"payload":{"tracks":[{"track_id":"a","output_bus":null}]}}));
    commit["locked_tracks"] = json!(["b"]);
    assert_eq!(c.call(commit)["error_code"], "locked_scope");
    assert_eq!(bound, c.ok(json!({"op":"project_dump"})));
}
