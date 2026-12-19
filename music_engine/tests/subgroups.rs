mod support;
use serde_json::{json, Value};
use std::fs;
use support::Client;

fn group(id: &str) -> Value {
    json!({"bus_id":id,"effects":[]})
}

fn edit(c: &mut Client, patch: Value, locks: Value) -> Value {
    let revision = c.ok(json!({"op":"session_summary"}))["revision"].clone();
    c.call(
        json!({"op":"desktop_edit","action":"mix_composite","expected_revision":revision,
        "payload":patch,"locked_tracks":locks}),
    )
}

#[test]
fn group_schema_identity_and_topology_are_strict_and_atomic() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    c.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"a"},{"track_id":"group:g"}]}}));
    let before = c.ok(json!({"op":"inspect"}));
    for id in [
        " ",
        "master",
        "master_bus",
        "a",
        "g",
        "delay",
        "reverb",
        &"音".repeat(43),
    ] {
        assert_eq!(
            edit(&mut c, json!({"groups":[group(id)]}), json!([]))["error_code"],
            "invalid_group"
        );
    }
    for body in [
        json!({"groups":[group("x"),group("x")]}),
        json!({"groups":[group("x")],"returns":[group("x")]}),
        json!({"groups":[{"bus_id":"x","effects":[],"gain_db":6.01}]}),
        json!({"groups":[{"bus_id":"x","effects":[],"gain_db":-121}]}),
        json!({"groups":[{"bus_id":"x","effects":[],"pan":-1.01}]}),
    ] {
        assert_eq!(edit(&mut c, body, json!([]))["error_code"], "invalid_group");
    }
    for groups in [
        json!(null),
        json!([["x", 0, 0, false, []]]),
        json!([{"bus_id":"x"}]),
        json!([{"effects":[]}]),
        json!([{"bus_id":"x","effects":[],"mute":null}]),
        json!(vec![group("x"); 17]),
    ] {
        assert_eq!(
            edit(&mut c, json!({"groups":groups}), json!([]))["error_code"],
            "invalid_mix_buses"
        );
    }
    for field in [
        "output_bus",
        "input_trim_db",
        "solo",
        "automation",
        "unknown",
    ] {
        let mut g = group("x");
        g[field] = json!("x");
        assert_eq!(
            edit(&mut c, json!({"groups":[g]}), json!([]))["error_code"],
            "invalid_mix_buses"
        );
    }
    for (src, dst) in [("x", "delay"), ("a", "x")] {
        for (field, edge, code) in [
            (
                "sends",
                json!({"source_id":src,"bus_id":dst,"gain_db":0}),
                "invalid_send",
            ),
            (
                "sidechains",
                json!({"source_id":src,"target_id":dst}),
                "invalid_sidechain",
            ),
        ] {
            assert_eq!(
                edit(
                    &mut c,
                    json!({"groups":[group("x")],(field):[edge]}),
                    json!([])
                )["error_code"],
                code
            );
        }
    }
    for id in [json!(1), json!("master"), json!("reverb"), json!("group:x")] {
        assert_eq!(
            edit(
                &mut c,
                json!({"groups":[group("x")],"tracks":[{"track_id":"a","output_bus":id}]}),
                json!([])
            )["error_code"],
            "invalid_output_bus"
        );
    }
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
    for project in [
        json!({"schema_version":"1.0","mix_buses":{"groups":[]}}),
        json!({"schema_version":"1.0","tracks":[{"track_id":"a","output_bus":"x"}]}),
    ] {
        assert_eq!(
            c.call(json!({"op":"project_apply","project":project}))["error_code"],
            "unsupported_mix_buses"
        );
    }
    let id = "音".repeat(42) + "ab";
    c.ok(json!({"op":"project_apply","project":{"mix_buses":{"groups":[{"bus_id":id,"pan":1,"gain_db":-120,"effects":[]}]}}}));
}

#[test]
fn group_round_trip_merge_replace_unbind_history_and_checkpoint() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let d = c.ok(json!({"op":"discover"}));
    assert_eq!(d["desktop_edit"]["mix_v025_bus_auto_v1"], true);
    assert!(d["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["capability_id"] == "engine.mix.control" && v["mix_v025_bus_auto_v1"] == true));
    let base = json!({"tracks":[{"track_id":"a","mix":{"input_trim_db":0}},{"track_id":"b"}]});
    c.ok(json!({"op":"project_apply","project":base}));
    let dump = |c: &mut Client| c.ok(json!({"op":"project_dump"}))["project"].take();
    let old = dump(&mut c);
    assert_eq!(old["minimum_app_version"], "0.2.2");
    let bind = json!({"groups":[group("g")],"tracks":[{"track_id":"a","output_bus":"g"}]});
    assert_eq!(edit(&mut c, bind.clone(), json!([]))["status"], "succeeded");
    let bound = dump(&mut c);
    assert_eq!(bound["minimum_app_version"], "0.2.5");
    assert_eq!(bound["tracks"][0]["output_bus"], "g");
    assert_eq!(
        edit(&mut c, json!({"groups":[]}), json!([]))["error_code"],
        "invalid_output_bus"
    );
    c.ok(json!({"op":"desktop_edit","action":"undo","expected_revision":2,"track_id":"a"}));
    assert_eq!(dump(&mut c), old);
    c.ok(json!({"op":"desktop_edit","action":"redo","expected_revision":3,"track_id":"a"}));
    assert_eq!(dump(&mut c), bound);
    let checkpoint = "abcdef0123456789abcdef0123456789";
    c.ok(json!({"op":"project_checkpoint_save","snapshot_id":checkpoint}));
    c.ok(json!({"op":"save"}));
    c.ok(json!({"op":"reopen"}));
    let inspect = c.ok(json!({"op":"inspect"}));
    assert_eq!(
        inspect["routing"]["track_outputs"],
        json!([{"track_id":"a","destination":"group:g"},{"track_id":"b","destination":"Master"}])
    );
    for view in [inspect, c.ok(json!({"op":"session_summary"}))] {
        assert_eq!(view["tracks"][0]["output_bus"], "g");
        assert_eq!(view["mix_buses"]["groups"], bind["groups"]);
        assert_eq!(view["minimum_app_version"], "0.2.5");
    }
    let merge = |v: Value| json!({"op":"project_apply","mode":"merge","project":v});
    c.ok(merge(json!({"tracks":[{"track_id":"a","name":"changed"}]})));
    assert_eq!(dump(&mut c)["tracks"][0]["output_bus"], "g");
    c.ok(merge(
        json!({"tracks":[{"track_id":"a","output_bus":null}]}),
    ));
    let direct = dump(&mut c);
    assert!(direct["tracks"][0].get("output_bus").is_none());
    assert_eq!(direct["minimum_app_version"], "0.2.5");
    assert_eq!(
        c.call(merge(
            json!({"minimum_app_version":"0.2.5","mix_buses":{"groups":[]}})
        ))["error_code"],
        "unsupported_app_version"
    );
    c.ok(merge(json!({"mix_buses":{"groups":[]}})));
    assert_eq!(dump(&mut c)["minimum_app_version"], "0.2.2");
    c.ok(json!({"op":"project_checkpoint_restore","snapshot_id":checkpoint}));
    assert_eq!(dump(&mut c), bound);
    assert_eq!(
        edit(
            &mut c,
            json!({"groups":[],"tracks":[{"track_id":"a","output_bus":null}]}),
            json!([])
        )["status"],
        "succeeded"
    );
    assert_eq!(dump(&mut c), old);
    c.ok(json!({"op":"project_apply","project":bound}));
    c.ok(json!({"op":"project_apply","project":base}));
    assert_eq!(dump(&mut c), old);
}

#[test]
fn moves_protect_old_new_members_and_shared_wet_dependencies() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let mut buses = json!({"groups":[group("old"),group("new")],"returns":[group("wet")],
        "sends":[{"track_id":"a","bus_id":"wet","gain_db":0},{"track_id":"shared","bus_id":"wet","gain_db":0}]});
    c.ok(json!({"op":"project_apply","project":{"tracks":[
        {"track_id":"a","output_bus":"old"},{"track_id":"b","output_bus":"old"},
        {"track_id":"c","output_bus":"new"},{"track_id":"shared"},{"track_id":"free"}],"mix_buses":buses}}));
    let change = json!({"tracks":[{"track_id":"a","output_bus":"new"}]});
    for lock in ["a", "b", "c", "shared"] {
        assert_eq!(
            edit(&mut c, change.clone(), json!([lock]))["error_code"],
            "locked_scope"
        );
    }
    assert_eq!(
        edit(
            &mut c,
            json!({"tracks":[{"track_id":"b","mix":{"pan":1}}]}),
            json!(["a"])
        )["error_code"],
        "locked_scope"
    );
    buses["groups"][0]["pan"] = json!(0.5);
    assert_eq!(
        edit(&mut c, buses.clone(), json!(["b"]))["error_code"],
        "locked_scope"
    );
    buses["groups"][0]["mute"] = json!(true);
    assert_eq!(
        edit(&mut c, buses, json!(["shared"]))["error_code"],
        "locked_scope"
    );
    assert_eq!(edit(&mut c, change, json!(["free"]))["status"], "succeeded");
    for id in ["b", "c"] {
        assert_eq!(c.call(json!({"op":"desktop_edit","action":"undo","track_id":"a","locked_tracks":[id],"expected_revision":2}))["error_code"],"locked_scope");
    }
}

#[test]
fn bundle_rejects_invalid_sources_targets_and_filename_collisions() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    c.ok(
        json!({"op":"project_apply","project":{"tracks":[{"track_id":"a"},{"track_id":"group_x_"}],
        "mix_buses":{"groups":[group("x?"),group("x音")]}}}),
    );
    let mut reject = |mut v: Value, code: &str| {
        v["op"] = json!("render_bundle");
        v["out_dir"] = json!("out");
        v["end_samples"] = json!(1);
        assert_eq!(c.call(v)["error_code"], code);
        assert!(!dir.path().join("out/master.wav").exists());
    };
    for v in [
        json!({"track_ids":[],"source_track_ids":["a"]}),
        json!({"track_ids":"all","output_targets":{}}),
        json!({"source_track_ids":[]}),
        json!({"source_track_ids":null}),
        json!({"source_track_ids":["a","a"]}),
        json!({"source_track_ids":["x?"]}),
    ] {
        reject(v, "invalid_track_ids");
    }
    for targets in [
        json!(null),
        json!({"unknown":[]}),
        json!({"track_ids":"all"}),
        json!({"group_ids":null}),
        json!({"track_ids":["group_x_"]}),
        json!({"track_ids":["a","a"]}),
        json!({"group_ids":["x?","x?"]}),
        json!({"group_ids":["group:x?"]}),
        json!({"group_ids":["reverb"]}),
        json!({"group_ids":["a"]}),
    ] {
        reject(
            json!({"source_track_ids":["a"],"output_targets":targets}),
            "invalid_output_targets",
        );
    }
    for targets in [
        json!({"group_ids":["x?","x音"]}),
        json!({"track_ids":["group_x_"],"group_ids":["x?"]}),
    ] {
        reject(
            json!({"output_targets":targets}),
            "invalid_track_filename_collision",
        );
    }
    let out = dir.path().join("out");
    fs::create_dir_all(out.join("group_x_.wav")).unwrap();
    fs::write(out.join("master.wav"), b"old").unwrap();
    assert_eq!(c.call(json!({"op":"render_bundle","out_dir":"out","end_samples":1,"output_targets":{"track_ids":["a"],"group_ids":["x?"]}}))["error_code"],"export_failed");
    assert_eq!(fs::read(out.join("master.wav")).unwrap(), b"old");
    assert_eq!(fs::read_dir(out).unwrap().count(), 2);
}

#[test]
fn bundle_supports_66_and_81_files_and_counts_detector_dependencies() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let ids: Vec<_> = (0..64).map(|i| format!("t{i}")).collect();
    let buses: Vec<_> = (0..16).rev().map(|i| format!("g{i}")).collect();
    let mut tracks: Vec<_> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| json!({"track_id":id,"output_bus":buses[i%16]}))
        .collect();
    let groups: Vec<_> = buses.iter().map(|id| group(id)).collect();
    c.ok(json!({"op":"project_apply","project":{"tracks":tracks,"mix_buses":{"groups":groups}}}));
    let request = |n: usize, end: usize| json!({"op":"render_bundle","out_dir":format!("out{n}"),"output_targets":{"track_ids":ids,"group_ids":buses[..n]},"end_samples":end,"tail_seconds":0});
    // PCM fits, headers alone put the total over u32::MAX.
    assert_eq!(
        c.call(request(16, u32::MAX as usize / 81 / 8))["error_code"],
        "render_budget_exceeded"
    );
    assert!(!dir.path().join("out16/master.wav").exists());
    for n in [1, 16] {
        let result = c.ok(request(n, 8));
        assert_eq!(result["tracks"].as_array().unwrap().len(), 64);
        assert_eq!(result["groups"].as_array().unwrap().len(), n);
        assert_eq!(result["groups"][0]["node_id"], "group:g15");
        assert_eq!(
            fs::read_dir(dir.path().join(format!("out{n}")))
                .unwrap()
                .count(),
            65 + n
        );
    }
    tracks.push(json!({"track_id":"key"}));
    tracks[0]["effects"] = json!([{"effect_id":"compressor"}]);
    c.ok(json!({"op":"project_apply","project":{"tracks":tracks,"mix_buses":{"groups":groups,"sidechains":[{"source_id":"key","target_id":"t0"}]}}}));
    let mut q = request(1, 1);
    q["source_track_ids"] = json!(ids);
    assert_eq!(c.call(q)["error_code"], "render_budget_exceeded");
}

#[test]
fn muted_groups_still_charge_configured_effect_memory() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let chain =
        json!([{"effect_id":"delay","parameters":{"time_ms":2000}},{"effect_id":"limiter"}]);
    let tracks: Vec<_> = (0..36)
        .map(|i| json!({"track_id":format!("t{i}"),"effects":chain}))
        .collect();
    let groups: Vec<_> = (0..16)
        .map(|i| json!({"bus_id":format!("g{i}"),"mute":true,"effects":chain}))
        .collect();
    let r=c.call(json!({"op":"project_apply","project":{"sample_rate":192000,"tracks":tracks,"mix_buses":{"groups":groups}}}));
    assert_eq!(r["error_code"], "effect_state_memory_budget_exceeded");
    assert_eq!(r["limit_bytes"], 128 * 1024 * 1024);
}

#[test]
fn native_invalid_output_never_overwrites_the_open_project() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    c.track("audio");
    let path = dir.path().join("project/project.mproj.json");
    let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    c.ok(json!({"op":"close"}));
    for (schema, id, code) in [
        ("2.0", json!(false), "invalid_output_bus"),
        ("2.0", json!("dangling"), "invalid_output_bus"),
        ("1.0", json!("dangling"), "unsupported_mix_buses"),
    ] {
        doc["schema_version"] = json!(schema);
        doc["tracks"][0]["output_bus"] = id;
        let bytes = serde_json::to_vec(&doc).unwrap();
        fs::write(&path, &bytes).unwrap();
        assert_eq!(
            c.call(json!({"op":"open","path":"project"}))["error_code"],
            code
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
}
