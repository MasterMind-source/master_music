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
 "tracks":[{"track_id":"pad","effects":[{"effect_id":"compressor"}]}],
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
            assert_eq!(c.call(q)["error_code"], "locked_scope");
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
