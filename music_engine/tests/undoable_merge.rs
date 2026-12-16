mod support;

use serde_json::{json, Value};
use std::fs;
use support::Client;

fn merge(revision: u64, project: Value) -> Value {
    json!({"op":"project_apply","mode":"merge","record_undo":true,
           "expected_engine_revision":revision,"project":project})
}

fn edit(action: &str, id: &str, revision: u64) -> Value {
    json!({"op":"desktop_edit","action":action,"track_id":id,"expected_revision":revision})
}

fn summary(c: &mut Client) -> Value {
    c.ok(json!({"op":"session_summary"}))
}

fn dump(c: &mut Client) -> Value {
    c.ok(json!({"op":"project_dump"}))["project"].take()
}

#[test]
fn discovery_and_legacy_apply_keep_v1_and_existing_merge_semantics() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    let caps = c.ok(json!({"op":"discover"}));
    assert_eq!(caps["desktop_edit"]["version"], 1);
    assert_eq!(caps["desktop_edit"]["undoable_project_merge"], true);
    c.create();
    let id = c.track("midi");
    let result = c.ok(json!({"op":"project_apply","mode":"merge","project":{
        "timeline":{"bpm":97},"tracks":[{"track_id":id,"name":"Updated"},{"name":"Auto"}]
    }}));
    assert_eq!(result, json!({"applied":true,"track_count":2}));
    let project = dump(&mut c);
    assert_eq!(project["tracks"][0]["name"], "Updated");
    assert_eq!(project["timeline"]["bpm"], 97.);
    assert!(summary(&mut c)["edit_history"]["undo"].is_null());
    c.ok(
        json!({"op":"project_apply","record_undo":false,"expected_engine_revision":0,
        "project":{"name":"Legacy replace"}}),
    );
    assert_eq!(dump(&mut c)["tracks"], json!([]));
}

#[test]
fn undo_to_zero_and_redo_restore_normalized_sources_and_both_maps() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    c.ok(json!({"op":"timeline_set","bpm":81,"meter":"3/4"}));
    let original = dump(&mut c);
    let request = merge(
        1,
        json!({
            "timeline":{
                "tempo_map":[{"beat":0,"bpm":99,"curve":"linear"},{"beat":7,"bpm":120}],
                "meter_map":[{"beat":0,"numerator":7,"denominator":8},{"beat":7,"numerator":5,"denominator":4}]
            },
            "tracks":[
                {"track_id":"trk-42","name":"Piano","mix":{"gain_db":-7.5,"pan":0.25},
                 "sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","midi_channel":2},
                 "notes":[{"start":0.25,"length":2,"velocity":77,"pitch":61}],
                 "cc":[{"beat":0,"controller":64,"value":127},{"beat":0,"controller":64,"value":0}],
                 "pitch_bend":[{"beat":0.50001,"value":-123}]},
                {"track_id":"strings","clips":[{"clip_id":"phrase","start":3.5,"length":4,"source_offset":0.5,
                 "notes":[{"note_id":9,"pitch":67,"start":1,"length":2,"channel":3,"velocity":98}],
                 "cc":[{"beat":1,"controller":11,"channel":3,"value":80}],
                 "pitch_bend":[{"beat":0.5,"value":500,"channel":3}]}]}
            ]
        }),
    );
    c.ok(request);
    let merged = dump(&mut c);
    assert_eq!(
        merged["tracks"][0]["sound_binding"]["preset_id"],
        "gm.piano"
    );
    assert_eq!(merged["tracks"][0]["notes"][0]["channel"], 2);
    assert_eq!(merged["tracks"][0]["cc"][1]["value"], 0);
    assert_eq!(merged["tracks"][0]["pitch_bend"][0]["beat"], 0.5);
    assert_eq!(merged["tracks"][0]["mix"]["gain_db"], -7.5);
    assert_eq!(merged["tracks"][1]["clips"][0]["notes"][0]["note_id"], 9);
    assert_eq!(merged["timeline"]["meter_map"][1]["numerator"], 5);
    assert_eq!(merged["timeline"]["tempo_map"][0]["curve"], "linear");
    let history = &summary(&mut c)["edit_history"];
    assert_eq!(history["undo"], "trk-42");
    assert_eq!(history["undo_track_only"], false);
    c.ok(edit("undo", "trk-42", 2));
    assert_eq!(dump(&mut c), original);
    let history = &summary(&mut c)["edit_history"];
    assert_eq!(history["redo"], "trk-42");
    assert_eq!(history["redo_track_only"], false);
    let path = dir.path().join("project/project.mproj.json");
    let disk: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(disk["tracks"], json!([]));
    assert_eq!(disk["next_track_seq"], 43);
    assert_eq!(disk["next_note_id"], 10);
    assert!(disk.get("edit_history").is_none());
    assert!(!disk.to_string().contains("phrase"));
    c.ok(edit("redo", "trk-42", 3));
    assert_eq!(dump(&mut c), merged);
    c.ok(json!({"op":"reopen"}));
    assert_eq!(dump(&mut c), merged);
    assert_eq!(
        c.call(edit("undo", "trk-42", 4))["error_code"],
        "history_empty"
    );
}

#[test]
fn invalid_requests_preserve_project_revision_and_the_single_track_redo_branch() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let id = c.track("midi");
    c.ok(
        json!({"op":"desktop_edit","action":"apply","track_id":id,"expected_revision":1,
        "steps":[{"op":"track_rename","name":"Solo"}]}),
    );
    c.ok(edit("undo", &id, 2));
    let before = summary(&mut c);
    assert_eq!(before["edit_history"]["redo"], id);
    assert_eq!(before["edit_history"]["redo_track_only"], true);
    let path = dir.path().join("project/project.mproj.json");
    let disk = fs::read(&path).unwrap();
    let tracks = json!([{"track_id":"new"}]);
    let mut invalid = vec![
        (
            merge(2, json!({"tracks":tracks})),
            "stale_expected_revision",
        ),
        (merge(3, json!({"tracks":[]})), "invalid_tracks"),
        (merge(3, json!({})), "invalid_tracks"),
        (
            merge(3, json!({"tracks":[{"track_id":"x"},{"track_id":"x"}]})),
            "invalid_duplicate_track_id",
        ),
        (
            merge(3, json!({"tracks":[{"track_id":id,"name":"overwrite"}]})),
            "track_id_conflict",
        ),
        (
            merge(3, json!({"tracks":tracks,"timeline":{"bpm":80}})),
            "timeline_requires_empty_lite_project",
        ),
        (
            merge(3, json!({"tracks":tracks,"master":{"mute":true}})),
            "invalid_project_fields",
        ),
        (
            json!({"op":"project_apply","record_undo":true,"mode":"merge","project":{"tracks":tracks}}),
            "invalid_revision",
        ),
    ];
    for (key, value, code) in [
        ("expected_engine_revision", json!(3.5), "invalid_revision"),
        ("record_undo", json!("true"), "invalid_input"),
        ("mode", json!("replace"), "invalid_project_mode"),
    ] {
        let mut q = merge(3, json!({"tracks":tracks}));
        q[key] = value;
        invalid.push((q, code));
    }
    for (q, code) in invalid {
        assert_eq!(c.call(q)["error_code"], code);
        assert_eq!(summary(&mut c), before);
        assert_eq!(fs::read(&path).unwrap(), disk);
    }
    c.ok(edit("redo", &id, 3));
    assert_eq!(dump(&mut c)["tracks"][0]["name"], "Solo");
}

#[test]
fn append_preserves_order_unrelated_edits_and_id_high_water() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let first = c.track("midi");
    c.track("audio");
    let original = dump(&mut c);
    c.ok(merge(
        2,
        json!({"tracks":[{"track_id":"z"},{"track_id":"trk-90"}]}),
    ));
    let merged = dump(&mut c);
    assert_eq!(
        &merged["tracks"].as_array().unwrap()[..2],
        original["tracks"].as_array().unwrap()
    );
    assert_eq!(merged["tracks"][2]["track_id"], "z");
    assert_eq!(merged["tracks"][3]["track_id"], "trk-90");
    c.ok(edit("undo", "z", 3));
    assert_eq!(dump(&mut c), original);
    c.ok(edit("redo", "z", 4));
    assert_eq!(dump(&mut c), merged);
    c.ok(json!({"op":"track_rename","track_id":first,"name":"Existing"}));
    c.ok(json!({"op":"timeline_set","bpm":93}));
    c.ok(edit("undo", "z", 7));
    assert_eq!(dump(&mut c)["tracks"][0]["name"], "Existing");
    assert_eq!(dump(&mut c)["timeline"]["bpm"], 93.);
    assert_eq!(c.track("midi"), "trk-91");
    assert_eq!(c.call(edit("redo", "z", 9))["error_code"], "edit_conflict");
}

#[test]
fn timeline_and_track_conflicts_never_overwrite_external_edits() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    c.ok(merge(
        0,
        json!({"timeline":{"bpm":101},"tracks":[{"track_id":"solo"}]}),
    ));
    assert_eq!(summary(&mut c)["edit_history"]["undo_track_only"], false);
    c.ok(json!({"op":"timeline_set","bpm":102}));
    assert_eq!(
        c.call(edit("undo", "solo", 2))["error_code"],
        "edit_conflict"
    );
    c.ok(json!({"op":"timeline_set","bpm":101}));
    c.ok(edit("undo", "solo", 3));
    c.ok(json!({"op":"timeline_set","meter_map":[{"beat":0,"numerator":4,"denominator":4}]}));
    assert_eq!(
        c.call(edit("redo", "solo", 5))["error_code"],
        "edit_conflict"
    );
    c.ok(json!({"op":"timeline_set","meter_map":[]}));
    c.ok(edit("redo", "solo", 6));
    c.ok(json!({"op":"track_rename","track_id":"solo","name":"Edited"}));
    assert_eq!(
        c.call(edit("undo", "solo", 8))["error_code"],
        "edit_conflict"
    );
    assert_eq!(dump(&mut c)["tracks"][0]["name"], "Edited");
}
