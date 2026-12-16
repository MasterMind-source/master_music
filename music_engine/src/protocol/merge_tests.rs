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
fn history_over_32_mib_rejects_without_eviction_or_losing_redo() {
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
    rejected(&mut engine, q, "history_budget_exceeded");
    ok(&mut engine, edit("redo", "branch", 6));
    ok(&mut engine, edit("undo", "branch", 7));
    for rev in 8..=10 {
        ok(&mut engine, edit("undo", "existing", rev));
    }
    assert_eq!(engine.project().unwrap().tracks[0].name, "existing");
}

#[test]
fn entry_65_is_rejected_but_a_new_branch_at_64_can_commit() {
    let (_dir, mut engine) = setup();
    for rev in 0..64 {
        ok(&mut engine, merge(rev, &format!("id-{rev}")));
    }
    rejected(
        &mut engine,
        merge(64, "overflow"),
        "history_budget_exceeded",
    );
    ok(&mut engine, edit("undo", "id-63", 64));
    ok(&mut engine, merge(65, "new-branch"));
    assert!(engine.history.cursor()["redo"].is_null());
    ok(&mut engine, edit("undo", "new-branch", 66));
    for i in (0..63).rev() {
        ok(&mut engine, edit("undo", &format!("id-{i}"), 129 - i));
    }
    assert!(engine.project().unwrap().tracks.is_empty());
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
