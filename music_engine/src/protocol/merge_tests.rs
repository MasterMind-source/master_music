//! Exercise the real commit boundary and both history stacks without a process-wide fault flag.
use super::*;

fn ok(engine: &mut Engine, q: Value) -> Value {
    let mut response = engine.handle(q);
    assert_eq!(response["status"], "succeeded", "{response}");
    response["result"].take()
}

fn merge(rev: u64, id: &str) -> Value {
    json!({"op":"project_apply","mode":"merge","record_undo":true,
        "expected_engine_revision":rev,"project":{"tracks":[{"track_id":id}]}})
}

fn edit(action: &str, id: &str, rev: u64) -> Value {
    json!({"op":"desktop_edit","action":action,"track_id":id,"expected_revision":rev})
}

fn setup() -> (tempfile::TempDir, Engine) {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = Engine::new().unwrap();
    ok(
        &mut engine,
        json!({"op":"create","path":dir.path().join("project")}),
    );
    (dir, engine)
}

fn seed_redo(engine: &mut Engine) {
    let rev = engine.project().unwrap().revision;
    ok(engine, merge(rev, "branch"));
    ok(engine, edit("undo", "branch", rev + 1));
    assert_eq!(engine.history.cursor()["redo"], "branch");
}

fn rejected(engine: &mut Engine, q: Value, code: &str) {
    let path = engine
        .session
        .as_ref()
        .unwrap()
        .dir
        .join("project.mproj.json");
    let disk = fs::read(&path).unwrap();
    let history = engine.history.cursor();
    let response = engine.handle(q);
    assert_eq!(response["error_code"], code, "{response}");
    assert!(!engine.uncertain);
    assert_eq!(engine.history.cursor(), history);
    assert!(fs::read(path).unwrap() == disk);
    assert!(serde_json::to_vec_pretty(engine.project().unwrap()).unwrap() == disk);
}

#[test]
fn snapshot_over_8_mib_preserves_redo() {
    let (_dir, mut engine) = setup();
    seed_redo(&mut engine);
    let mut q = merge(2, "large");
    q["project"]["tracks"][0]["name"] = Value::String("x".repeat(8 << 20));
    rejected(&mut engine, q, "json_budget_exceeded");
    ok(&mut engine, edit("redo", "branch", 2));
}

#[test]
fn history_over_32_mib_evicts_only_the_oldest_complete_entries() {
    let (_dir, mut engine) = setup();
    ok(
        &mut engine,
        json!({"op":"project_apply","project":{"tracks":[
            {"track_id":"existing","role":"x".repeat(5 << 20)}
        ]}}),
    );
    // Each rename records two 5 MiB sides, while the persisted project stays small.
    for rev in 1..=3 {
        let mut q = edit("apply", "existing", rev);
        q["steps"] = json!([{"op":"track_rename","name":format!("edit-{rev}")}]);
        ok(&mut engine, q);
    }
    seed_redo(&mut engine);
    let mut q = merge(6, "large");
    q["project"]["tracks"][0]["name"] = Value::String("x".repeat(2 << 20));
    state::RENAME_FAILURE.set(true);
    rejected(&mut engine, q.clone(), "atomic_rename_failed");
    ok(&mut engine, q);
    assert!(engine.history.cursor()["redo"].is_null());
    let mut group = candidate(&mut engine, 7);
    stage(
        &mut engine,
        &mut group,
        json!({"op":"timeline_set","bpm":135}),
    );
    let id = ok(&mut engine, group)["group_id"].clone();
    ok(
        &mut engine,
        json!({"op":"desktop_edit","action":"undo","expected_revision":8,"group_id":id}),
    );
    ok(&mut engine, edit("undo", "large", 9));
    ok(&mut engine, edit("undo", "existing", 10));
    assert_eq!(engine.project().unwrap().tracks[0].name, "edit-2");
    rejected(&mut engine, edit("undo", "existing", 11), "history_empty");
}

#[test]
fn failed_candidate_write_does_not_evict() {
    let (_dir, mut engine) = setup();
    let mut ids = Vec::new();
    for rev in 0..72 {
        let mut group = candidate(&mut engine, rev);
        stage(
            &mut engine,
            &mut group,
            json!({"op":"project_apply","mode":"merge","project":{"name":format!("song-{rev}")}}),
        );
        if rev == 64 {
            state::RENAME_FAILURE.set(true);
            let failure = engine.handle(group);
            assert_eq!(failure["error_code"], "save_verify_uncertain");
            assert_eq!(engine.history.groups()["undo_group_ids"], json!(ids));
            // The uncertain write freezes this session and is tested separately.
            break;
        }
        ids.push(ok(&mut engine, group)["group_id"].clone());
    }
}

#[test]
fn rolling_history_keeps_64_across_groups_replay_noops_and_reopen() {
    let (dir, mut engine) = setup();
    let mut ids = Vec::new();
    for rev in 0..72 {
        let mut group = candidate(&mut engine, rev);
        stage(
            &mut engine,
            &mut group,
            json!({"op":"project_apply","mode":"merge","project":{"name":format!("song-{rev}")}}),
        );
        ids.push(ok(&mut engine, group)["group_id"].clone());
    }
    assert_eq!(engine.history.groups()["undo_group_ids"], json!(&ids[8..]));
    let mut ordinary = merge(72, "ordinary");
    ordinary["request_id"] = json!("ordinary-replay");
    state::RENAME_FAILURE.set(true);
    rejected(&mut engine, merge(72, "failed"), "atomic_rename_failed");
    let response = engine.handle(ordinary.clone());
    assert_eq!(
        response["history_groups"]["undo_group_ids"],
        json!(&ids[9..])
    );
    ok(&mut engine, edit("undo", "ordinary", 73));
    let step = |action: &str, i: usize, rev: usize| json!({"op":"desktop_edit","action":action,"group_id":ids[i],"expected_revision":rev});
    for i in (9..72).rev() {
        ok(&mut engine, step("undo", i, 145 - i));
    }
    assert_eq!(engine.project().unwrap().name, "song-8");
    rejected(&mut engine, step("undo", 8, 137), "history_empty");
    let before = engine.history.groups();
    assert_eq!(before["redo_group_ids"].as_array().unwrap().len(), 63);
    assert_eq!(engine.handle(ordinary)["history_groups"], before);
    let noop = candidate(&mut engine, 137);
    assert_eq!(ok(&mut engine, noop)["no_op"], true);
    assert_eq!(engine.history.groups(), before);
    for i in 9..72 {
        ok(&mut engine, step("redo", i, 128 + i));
    }
    ok(&mut engine, edit("redo", "ordinary", 200));
    ok(&mut engine, edit("undo", "ordinary", 201));
    ok(&mut engine, step("undo", 71, 202));
    ok(&mut engine, merge(203, "branch"));
    assert_eq!(engine.history.groups()["redo_group_ids"], json!([]));
    ok(&mut engine, json!({"op":"close"}));
    ok(
        &mut engine,
        json!({"op":"open","path":dir.path().join("project")}),
    );
    assert_eq!(engine.project().unwrap().name, "song-70");
    assert_eq!(
        engine.history.groups(),
        json!({"undo_group_ids":[],"redo_group_ids":[]})
    );
}

#[test]
fn pretty_project_one_byte_over_16_mib_rejects_before_first_clip_backup() {
    let (dir, mut engine) = setup();
    seed_redo(&mut engine);
    let mut q = merge(3, "clip");
    q["project"]["tracks"][0]["clips"] = json!([{
        "clip_id":"new","start":0,"length":4,"source_offset":0,"notes":[],"cc":[]
    }]);
    let old = engine.project().unwrap().clone();
    let mut candidate = project::apply(
        &old,
        &q["project"],
        "merge",
        &mut engine.catalog,
        dir.path(),
    )
    .unwrap();
    candidate.name.clear();
    let padding = state::MAX_JSON_BYTES + 1 - serde_json::to_vec_pretty(&candidate).unwrap().len();
    assert!(serde_json::to_vec(&candidate).unwrap().len() + padding < state::MAX_JSON_BYTES);
    ok(
        &mut engine,
        json!({"op":"project_apply","mode":"merge","project":{"name":"x".repeat(padding)}}),
    );
    rejected(&mut engine, q, "json_budget_exceeded");
    assert!(!dir
        .path()
        .join("project/project.before-clips.json")
        .exists());
    ok(&mut engine, edit("redo", "branch", 3));
}

#[test]
fn rename_failure_rolls_back_but_sync_failure_freezes_until_disk_reconciliation() {
    let (dir, mut engine) = setup();
    ok(&mut engine, merge(0, "kept"));
    seed_redo(&mut engine);
    let q = merge(3, "trk-50");
    state::RENAME_FAILURE.set(true);
    rejected(&mut engine, q.clone(), "atomic_rename_failed");
    assert_eq!(fs::read_dir(dir.path().join("project")).unwrap().count(), 1);
    let before = engine.history.cursor();
    state::SYNC_FAILURE.set(1);
    let response = engine.handle(q.clone());
    assert_eq!(response["error_category"], "uncertain");
    assert_eq!(response["error_code"], "save_verify_uncertain");
    assert_eq!(engine.history.cursor(), before);
    assert_eq!(engine.project().unwrap().revision, 3);
    let disk = Session::read(&dir.path().join("project")).unwrap();
    assert_eq!(disk.revision, 4);
    assert_eq!(disk.next_track_seq, 51);
    for write in [
        q,
        edit("redo", "branch", 3),
        json!({"op":"save"}),
        json!({"op":"project_apply","project":{}}),
    ] {
        let response = engine.handle(write);
        assert_eq!(response["error_code"], "state_uncertain");
        assert_eq!(response["error_category"], "uncertain");
    }
    let recovery = ok(&mut engine, json!({"op":"reopen"}));
    assert_eq!(recovery["recovered"], true);
    assert_eq!(recovery["revision"], 4);
    assert_eq!(json!(engine.project().unwrap()), json!(disk));
    let summary = ok(&mut engine, json!({"op":"session_summary"}));
    assert!(summary["edit_history"]["undo"].is_null());
    assert!(summary["edit_history"]["redo"].is_null());
    assert_eq!(
        engine.handle(edit("undo", "trk-50", 4))["error_code"],
        "history_empty"
    );
    ok(&mut engine, merge(4, "next"));
    assert_eq!(engine.project().unwrap().revision, 5);
}

fn control(op: &str, rev: u64) -> Value {
    json!({"op":op,"task_id":"task","session_generation":"g","operation_id":format!("{op}-{rev}"),"expected_revision":rev,"project_revision":rev+3})
}
fn candidate(engine: &mut Engine, rev: u64) -> Value {
    let id = ok(engine, control("txn_begin", rev))["txn_id"].clone();
    let mut commit = control("txn_commit", rev);
    commit["txn_id"] = id;
    commit["candidate_revision"] = json!(0);
    commit
}
fn stage(engine: &mut Engine, commit: &mut Value, mut q: Value) -> Value {
    q["txn_id"] = commit["txn_id"].clone();
    q["candidate_revision"] = commit["candidate_revision"].clone();
    let out = ok(engine, q);
    commit["candidate_revision"] = out["candidate_revision"].clone();
    out
}
#[test]
fn transaction_isolation_trackless_and_interleaved_history() {
    let (_dir, mut e) = setup();
    let mut c = candidate(&mut e, 0);
    let id = c["txn_id"].clone();
    let out = stage(
        &mut e,
        &mut c,
        json!({"op":"batch","steps":[{"op":"timeline_set","bpm":144},{"op":"desktop_edit","expected_revision":0,"action":"mix_composite","payload":{"master":{"gain_db":-3.0},"returns":[{"bus_id":"room","effects":[]}]}}]}),
    );
    assert_eq!(out["candidate_revision"], 2);
    assert_eq!(
        stage(&mut e, &mut c, json!({"op":"inspect"}))["timeline"]["bpm"],
        144.0
    );
    assert_eq!(e.project().unwrap().revision, 0);
    assert_eq!(e.project().unwrap().timeline.bpm, 120.);
    let receipt = ok(&mut e, c.clone());
    assert_eq!(receipt, ok(&mut e, c.clone()));
    assert_eq!(
        ok(&mut e, json!({"op":"txn_abort","txn_id":id}))["state"],
        "COMMITTED"
    );
    assert_eq!(e.history.cursor()["undo_group_id"], id);
    assert!(e.history.cursor()["undo"].is_null());
    ok(&mut e, merge(1, "part"));
    let mut second = candidate(&mut e, 2);
    stage(
        &mut e,
        &mut second,
        json!({"op":"track_delete","track_id":"part"}),
    );
    ok(&mut e, second.clone());
    let step = |a: &str, g: &Value, r: u64| json!({"op":"desktop_edit","action":a,"group_id":g,"expected_revision":r});
    ok(&mut e, step("undo", &second["txn_id"], 3));
    ok(&mut e, edit("undo", "part", 4));
    ok(&mut e, step("undo", &id, 5));
    assert_eq!(e.project().unwrap().timeline.bpm, 120.);
    let before = e.history.cursor();
    let noop = candidate(&mut e, 6);
    assert_eq!(ok(&mut e, noop)["no_op"], true);
    assert_eq!(before, e.history.cursor());
    ok(&mut e, step("redo", &id, 6));
    ok(&mut e, edit("redo", "part", 7));
    ok(&mut e, step("redo", &second["txn_id"], 8));
    assert!(e.project().unwrap().tracks.is_empty());
    assert_eq!(e.project().unwrap().timeline.bpm, 144.);
    assert_eq!(e.project().unwrap().revision, 9);
}

#[test]
fn transaction_rename_disconnect_requires_disk_truth() {
    for published in [false, true] {
        let (_dir, mut e) = setup();
        let mut c = candidate(&mut e, 0);
        stage(
            &mut e,
            &mut c,
            json!({"op":"track_create","name":"lead","kind":"midi"}),
        );
        if published {
            state::SYNC_FAILURE.set(1);
        } else {
            state::RENAME_FAILURE.set(true);
        }
        assert_eq!(e.handle(c.clone())["error_category"], "uncertain");
        for q in [
            json!({"op":"save"}),
            json!({"op":"txn_abort","txn_id":c["txn_id"]}),
            c.clone(),
            json!({"op":"close"}),
        ] {
            assert_eq!(e.handle(q)["error_code"], "state_uncertain");
        }
        ok(&mut e, json!({"op":"reopen"}));
        assert_eq!(e.project().unwrap().revision, u64::from(published));
        assert!(e.history.cursor()["undo_group_id"].is_null());
        if published {
            assert_eq!(ok(&mut e, c)["saved"], true);
        } else {
            assert_eq!(e.handle(c)["error_code"], "invalid_txn_id");
        }
    }
}

#[test]
fn transaction_forbidden_partial_stale_and_budget_abort() {
    let (_dir, mut e) = setup();
    seed_redo(&mut e);
    for op in [
        "save",
        "open",
        "create",
        "close",
        "reopen",
        "save_as",
        "project_checkpoint_save",
        "project_checkpoint_restore",
        "sound_update",
        "sound_register",
        "export_wav",
        "shutdown",
        "desktop_edit",
    ] {
        let c = candidate(&mut e, 2);
        rejected(
            &mut e,
            json!({"op":"batch","txn_id":c["txn_id"],"candidate_revision":0,"steps":[{"op":"track_create","name":"part","kind":"midi"},{"op":"batch","steps":[{"op":op,"action":"undo"}]}]}),
            "candidate_operation_forbidden",
        );
        rejected(&mut e, c, "invalid_txn_id");
    }
    let c = candidate(&mut e, 2);
    rejected(
        &mut e,
        json!({"op":"batch","txn_id":c["txn_id"],"candidate_revision":0,"stop_on_error":false,"steps":[{"op":"track_delete","track_id":"missing"},{"op":"timeline_set","bpm":132}]}),
        "candidate_step_failed",
    );
    rejected(&mut e, c, "invalid_txn_id");
    let c = candidate(&mut e, 2);
    rejected(
        &mut e,
        json!({"op":"project_apply","txn_id":c["txn_id"],"candidate_revision":0,"project":{"name":"x".repeat(8<<20)}}),
        "json_budget_exceeded",
    );
    rejected(&mut e, c, "invalid_txn_id");
    for key in [
        "task_id",
        "session_generation",
        "expected_revision",
        "project_revision",
        "candidate_revision",
    ] {
        let mut c = candidate(&mut e, 2);
        c[key] = if key.ends_with("revision") {
            json!(99)
        } else {
            json!("foreign")
        };
        rejected(
            &mut e,
            c,
            if key == "candidate_revision" {
                "stale_candidate_revision"
            } else {
                "stale_expected_revision"
            },
        );
    }
    let c = candidate(&mut e, 2);
    ok(&mut e, edit("redo", "branch", 2));
    rejected(&mut e, c, "invalid_txn_id");
}

#[test]
fn noop_retains_consumed_ids_and_group_restore_requires_reopen_on_sync_error() {
    let (_dir, mut e) = setup();
    let mut c = candidate(&mut e, 0);
    let track = stage(&mut e, &mut c, json!({"op":"track_create"}));
    stage(
        &mut e,
        &mut c,
        json!({"op":"track_delete","track_id":track["track_id"]}),
    );
    assert_eq!(ok(&mut e, c)["no_op"], true);
    assert_eq!(e.project().unwrap().revision, 0);
    assert!(e.history.cursor()["undo_group_id"].is_null());
    let mut c = candidate(&mut e, 0);
    let next = stage(&mut e, &mut c, json!({"op":"track_create"}));
    assert_ne!(next["track_id"], track["track_id"]);
    let group = ok(&mut e, c);
    state::SYNC_FAILURE.set(1);
    let undo = json!({"op":"desktop_edit","action":"undo","expected_revision":1,"group_id":group["group_id"]});
    assert_eq!(e.handle(undo)["error_category"], "uncertain");
    for op in ["close", "open", "save", "batch"] {
        assert_eq!(e.handle(json!({"op":op}))["error_code"], "state_uncertain");
    }
    ok(&mut e, json!({"op":"reopen"}));
    assert_eq!(e.project().unwrap().revision, 2);
    assert!(e.project().unwrap().tracks.is_empty());
    assert_eq!(
        e.project().unwrap().commit_identity.as_ref().unwrap()["action"],
        "undo"
    );
}

#[test]
fn ordinary_noop_preserves_redo() {
    let (_dir, mut engine) = setup();
    ok(&mut engine, merge(0, "kept"));
    seed_redo(&mut engine);
    let before = engine.history.cursor();
    let mut q = edit("apply", "kept", 3);
    q["steps"] = json!([{"op":"track_rename","name":"kept"}]);
    ok(&mut engine, q);
    assert_eq!(engine.history.cursor(), before);
    ok(&mut engine, edit("redo", "branch", 4));
}

#[test]
fn import_charges_each_full_source_and_resampled_length_before_commit() {
    let (dir, mut engine) = setup();
    let file = dir.path().join("small.wav");
    crate::test_fixtures::wav(&file, 24000, 16, false, 1);
    let q = json!({"op":"audio_import","track_name":"audio","path":file});
    ok(&mut engine, q.clone());
    // Model cropped regions without allocating a second 16M-frame buffer.
    let session = engine.session.as_mut().unwrap();
    let region = &mut session.project.tracks[0].audio_regions[0];
    region.source_frames = (audio_io::MAX_AUDIO_FRAMES as u64 - 12000) / 2;
    session.write(&session.project).unwrap();
    ok(&mut engine, q.clone());
    rejected(&mut engine, q, "audio_budget_exceeded");
}
