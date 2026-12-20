use super::*;

fn edit(c: &mut Client, body: Value) -> Value {
    let r = patch(c, body);
    assert_eq!(r["status"], "succeeded", "{r}");
    r["result"].clone()
}
fn dump(c: &mut Client) -> Value {
    c.ok(json!({"op":"project_dump"}))["project"].take()
}

#[test]
fn raw_slots_all_nodes_and_legacy_queries() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let a = c.track("audio");
    edit(
        &mut c,
        json!({"groups":[{"bus_id":"g","effects":[]}],"returns":[{"bus_id":"r","effects":[]}]}),
    );
    for id in [&a[..], "master", "group:g", "return:r"] {
        for (slot, fx) in ["eq", "limiter", "eq", "comp", "reverb"]
            .into_iter()
            .enumerate()
        {
            let r = c.ok(json!({"op":"effect_attach","node_id":id,"slot":slot,"effect_id":fx,"bypassed":slot==0}));
            assert_eq!(r["slot"], slot);
            assert_eq!(r["node_id"], id);
        }
        c.ok(json!({"op":"effect_set","node_id":id,"slot":1,"effect_id":"limiter","parameters":{"enable":0}}));
        let second = c.ok(json!({"op":"effect_set","node_id":id,"slot":2,"effect_id":"eq","parameters":{"master_gain":-3}}));
        assert_eq!(second["effect"]["parameters"]["master_gain"], -3.);
        assert_eq!(
            second,
            c.ok(json!({"op":"effect_query","node_id":id,"slot":2}))
        );
        assert_eq!(
            c.ok(json!({"op":"effect_query","node_id":id,"slot":3,"effect_id":"comp"}))["effect"]
                ["effect_id"],
            "compressor"
        );
        assert_eq!(
            c.call(json!({"op":"effect_attach","node_id":id,"slot":5,"effect_id":"reverb"}))
                ["error_code"],
            "effect_exists"
        );
        let r = c.ok(json!({"op":"effect_remove","node_id":id,"slot":2,"effect_id":"eq"}));
        assert_eq!(
            r,
            json!({"node_id":id,"slot":2,"removed":true,"effect_id":"eq"})
        );
        assert_eq!(
            c.ok(json!({"op":"effect_query","node_id":id,"slot":2}))["effect"]["effect_id"],
            "compressor"
        );
    }
    assert_eq!(
        c.ok(json!({"op":"effect_query","track_id":a,"effect_id":"eq"}))["effect"]["bypassed"],
        true
    );
    assert_eq!(
        c.call(json!({"op":"effect_attach","track_id":a,"effect_id":"eq"}))["error_code"],
        "effect_already_attached"
    );
    let before = dump(&mut c);
    for q in [
        json!({"op":"effect_query","node_id":"r","slot":0}),
        json!({"op":"effect_query","node_id":a,"track_id":a,"slot":0}),
        json!({"op":"effect_query","track_id":a,"slot":0}),
        json!({"op":"effect_set","slot":0,"effect_id":"eq"}),
    ] {
        assert_eq!(c.call(q)["error_code"], "invalid_node_id");
    }
    for q in [
        json!({"op":"effect_query","node_id":a}),
        json!({"op":"effect_query","node_id":a,"slot":1.5}),
        json!({"op":"effect_query","node_id":a,"slot":-1}),
        json!({"op":"effect_query","node_id":a,"slot":0,"effect_id":"comp"}),
        json!({"op":"effect_remove","node_id":a,"slot":99,"effect_id":"eq"}),
        json!({"op":"effect_set","node_id":a,"slot":1,"effect_id":"eq"}),
        json!({"op":"effect_attach","node_id":a,"slot":1,"effect_id":"eq"}),
    ] {
        assert_eq!(c.call(q)["error_code"], "invalid_effect_slot");
    }
    assert_eq!(before, dump(&mut c));
    c.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"return:reverb"}]}}));
    assert_eq!(
        c.call(json!({"op":"effect_query","node_id":"return:reverb","slot":0}))["error_code"],
        "invalid_node_id"
    );
    c.ok(json!({"op":"effect_set","node_id":"return:delay","slot":0,"effect_id":"delay","bypassed":true}));
    assert_eq!(
        dump(&mut c)["mix_buses"]["returns"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn spatial_roundtrip_and_effect_feature_downgrade() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let a = c.track("audio");
    assert_eq!(
        c.ok(json!({"op":"discover"}))["desktop_edit"]["mix_v025_bus_auto_v1"],
        true
    );
    let rev = json!({"action":"attach","slot":0,"effect_id":"reverb","spatial_mode":"plate","parameters":{"blend":0.75},"bypassed":true});
    edit(
        &mut c,
        json!({"tracks":[{"track_id":a,"effect":rev}],"master":{"effect":rev}}),
    );
    c.ok(
        json!({"op":"effect_set","node_id":a,"slot":0,"effect_id":"reverb","spatial_mode":"room"}),
    );
    c.ok(json!({"op":"save"}));
    c.ok(json!({"op":"reopen"}));
    let v = dump(&mut c);
    assert_eq!(v["minimum_app_version"], "0.2.5");
    let fx = &v["tracks"][0]["effects"][0];
    assert_eq!(fx["spatial_mode"], "room");
    assert_eq!(fx["bypassed"], true);
    assert_eq!(fx["parameters"]["blend"], 0.75);
    assert_eq!(v["master"]["effects"][0]["spatial_mode"], "plate");
    for fx in [
        json!({"effect_id":"reverb","spatial_mode":"wood"}),
        json!({"effect_id":"reverb","spatial_mode":null}),
        json!({"effect_id":"eq","spatial_mode":"hall"}),
        json!({"effect_id":"reverb","parameters":{"spatial_mode":"plate"}}),
        json!({"effect_id":"reverb","parameters":{"spatial_mode":0}}),
    ] {
        assert_eq!(
            patch(&mut c, json!({"master":{"effects":[fx]}}))["error_code"],
            "effect_parameter_invalid"
        );
    }
    edit(
        &mut c,
        json!({"master":{"effects":[]},"tracks":[{"track_id":a,"effects":[{"effect_id":"reverb"}]}]}),
    );
    let v = dump(&mut c);
    assert!(v.get("minimum_app_version").is_none());
    assert!(v["tracks"][0]["effects"][0].get("spatial_mode").is_none());
    c.ok(json!({"op":"project_apply","project":{"schema_version":"1.0"}}));
    assert_eq!(c.call(json!({"op":"effect_attach","track_id":"master","effect_id":"reverb","spatial_mode":"plate"}))["error_code"],"effect_requires_schema_2");
    assert_eq!(
        patch(&mut c, json!({"master":{"gain_automation":[]}}))["error_code"],
        "unsupported_mix_buses"
    );
}

#[test]
fn independent_detectors_and_structural_sidechain_edits() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let a = track(&mut c, d.path(), |_| [0.02; 2]);
    let loud = track(&mut c, d.path(), |_| [0.9; 2]);
    let quiet = track(&mut c, d.path(), |_| [0.; 2]);
    let comp = json!({"effect_id":"comp","parameters":{"threshold":-20,"attack":0.1,"ratio":10}});
    let fx = json!([{"effect_id":"eq","bypassed":true},comp,{"effect_id":"saturation"},comp]);
    let edge = |id: &str, slot: usize| json!({"source_id":id,"target_id":a,"target_slot":slot});
    let whole = json!({"source_id":loud,"target_id":a});
    edit(
        &mut c,
        json!({"tracks":[{"track_id":a,"effects":fx}],"sidechains":[edge(&quiet,1),edge(&loud,3)]}),
    );
    let meters = |c: &mut Client| {
        c.ok(json!({"op":"export_wav","track_ids":[a],"end_samples":9000,"path":"test.wav","tail_seconds":0}))["gr_stats"].take()
    };
    let rows = meters(&mut c);
    assert_eq!(rows[0]["peak_gr_db"], 0.);
    assert!(rows[1]["peak_gr_db"].as_f64().unwrap() > 8.);
    for list in [
        json!([edge(&loud, 1), edge(&quiet, 1)]),
        json!([whole, edge(&quiet, 1)]),
        json!([whole, whole]),
        json!([edge(&quiet, 0)]),
        json!([edge(&quiet, 9)]),
        json!(vec![whole.clone(); 82]),
        json!([{"target_id":a,"source_id":loud,"target_slot":null}]),
    ] {
        assert_eq!(
            patch(&mut c, json!({"sidechains":list}))["error_code"],
            "invalid_sidechain"
        );
    }
    let replacement = json!({"tracks":[{"track_id":a,"effects":[comp,comp]}]});
    assert_eq!(
        patch(&mut c, replacement.clone())["error_code"],
        "invalid_sidechain"
    );
    assert_eq!(
        c.call(json!({"op":"project_apply","mode":"merge","project":replacement}))["error_code"],
        "invalid_sidechain"
    );
    c.ok(json!({"op":"effect_remove","node_id":a,"slot":1,"effect_id":"compressor"}));
    assert_eq!(
        dump(&mut c)["mix_buses"]["sidechains"],
        json!([edge(&loud, 2)])
    );
    assert_eq!(meters(&mut c)[0]["peak_gr_db"], rows[1]["peak_gr_db"]);
    edit(
        &mut c,
        json!({"tracks":[{"track_id":a,"effect":{"action":"remove","effect_id":"eq","slot":0}}]}),
    );
    assert_eq!(
        dump(&mut c)["mix_buses"]["sidechains"],
        json!([edge(&loud, 1)])
    );
    edit(
        &mut c,
        json!({"tracks":[{"track_id":a,"effects":[comp,comp]}],"sidechains":[whole]}),
    );
    for count in [1, 0] {
        c.ok(json!({"op":"effect_remove","track_id":a,"effect_id":"comp"}));
        assert_eq!(
            dump(&mut c)["mix_buses"]["sidechains"]
                .as_array()
                .unwrap()
                .len(),
            count
        );
    }
    assert_eq!(
        patch(&mut c, json!({"sidechains":[whole]}))["error_code"],
        "sidechain_requires_compressor"
    );
    assert!(dump(&mut c).get("minimum_app_version").is_none());
}

#[test]
fn automated_sends_and_master_are_sample_aligned_with_pdc_and_two_eqs() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let a = track(&mut c, d.path(), |_| [0.05; 2]);
    let eq = json!({"effect_id":"eq","parameters":{"master_gain":-3}});
    let limiter = json!({"effect_id":"limiter"});
    let send = json!({"source_id":a,"bus_id":"r","gain_db":-12});
    let nested = json!({"track_id":"r","bus_id":"b","gain_db":0});
    let points = json!([{"beat":0.05,"value":0},{"beat":0.15,"value":-6,"curve":"step"},{"beat":0.3,"value":-18}]);
    let lanes = json!([{"source_id":a,"bus_id":"r","points":points},{"source_id":"r","bus_id":"b","points":[{"beat":0,"value":-6}]}]);
    edit(
        &mut c,
        json!({
            "tracks":[{"track_id":a,"effects":[eq,limiter,eq],"output_bus":"g"}],
            "groups":[{"bus_id":"g","effects":[]}],
            "returns":[{"bus_id":"r","effects":[limiter]},{"bus_id":"b","effects":[]}],
            "sends":[send,nested],"send_automation":lanes,
            "master":{"gain_db":-9,"effects":[limiter],"gain_automation":[{"beat":0.1,"value":-3,"curve":"step"},{"beat":0.2,"value":0},{"beat":0.35,"value":-12}]}
        }),
    );
    let render = |c: &mut Client, start| {
        c.ok(json!({"op":"export_wav","start_samples":start,"end_samples":9000,"tail_seconds":0,"path":"a.wav"}));
        samples(&d.path().join("a.wav"))
    };
    let full = render(&mut c, 0);
    let gain = |db: f64| 10f64.powf(db / 20.);
    for (i, s) in full.as_chunks::<2>().0.iter().enumerate() {
        let send_db = match i {
            0..1200 => -12.,
            1200..3600 => -6. * (i - 1200) as f64 / 2400.,
            3600..7200 => -6.,
            _ => -18.,
        };
        let master_db = match i {
            0..2400 => -9.,
            2400..4800 => -3.,
            4800..8400 => -12. * (i - 4800) as f64 / 3600.,
            _ => -12.,
        };
        let expected = 0.05 * gain(-6.) * (1. + gain(send_db) * (1. + gain(-6.))) * gain(master_db);
        assert!(
            (s[0] as f64 - expected).abs() < 2e-7,
            "{i} {s:?} {expected}"
        );
    }
    assert_eq!(render(&mut c, 3267), full[6534..]);
    edit(&mut c, json!({"sends":[nested,send]}));
    assert_eq!(render(&mut c, 0), full);
    assert_eq!(dump(&mut c)["mix_buses"]["send_automation"], lanes);
    edit(&mut c, json!({"sends":[send]}));
    assert_eq!(
        dump(&mut c)["mix_buses"]["send_automation"],
        json!([lanes[0]])
    );
    edit(&mut c, json!({"sends":[],"master":{"gain_automation":[]}}));
    let v = dump(&mut c);
    assert!(v["mix_buses"].get("send_automation").is_none());
    assert!(v["mix_buses"]["master"].get("gain_automation").is_none());
}

#[test]
fn master_automation_precedes_limiting_and_follows_insert_latency() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    track(&mut c, d.path(), |_| [0.8; 2]);
    edit(
        &mut c,
        json!({"master":{"effects":[{"effect_id":"limiter","parameters":{"ceiling_db":-6}},{"effect_id":"saturation"}],"gain_db":-24}}),
    );
    let render = |c: &mut Client| {
        c.ok(json!({"op":"export_wav","end_samples":9000,"tail_seconds":0,"path":"a.wav"}));
        samples(&d.path().join("a.wav"))
    };
    let quiet = render(&mut c);
    edit(
        &mut c,
        json!({"master":{"gain_db":6,"gain_automation":[{"beat":0,"value":-24}]}}),
    );
    assert_eq!(render(&mut c), quiet);
    edit(
        &mut c,
        json!({"master":{"gain_automation":[{"beat":0,"value":-24,"curve":"step"},{"beat":0.1,"value":-12},{"beat":0.25,"value":-12,"curve":"step"},{"beat":0.3,"value":6}]}}),
    );
    let out = render(&mut c);
    assert_eq!(&out[..4800], &quiet[..4800]);
    assert!((out[4800] / quiet[4800] - 10f32.powf(12. / 20.)).abs() < 1e-5);
    assert!(out[16000..].iter().all(|s| s.abs() <= 0.51));
    assert!(out[16000] > 0.35);
}

#[test]
fn automatic_tail_tracks_wet_fades_rises_and_pruned_paths() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let a = track(
        &mut c,
        d.path(),
        |i| if i == 8999 { [0.2; 2] } else { [0.; 2] },
    );
    let delay =
        |ms| json!({"effect_id":"delay","parameters":{"time_ms":ms,"feedback":0,"blend":1}});
    let lane = json!({"source_id":a,"bus_id":"r","points":[{"beat":1,"value":-3}]});
    edit(
        &mut c,
        json!({"tracks":[{"track_id":a,"output_bus":"g"}],
        "groups":[{"bus_id":"g","effects":[delay(200)]}],
        "returns":[{"bus_id":"r","effects":[delay(300)]}],
        "sends":[{"track_id":a,"bus_id":"r","gain_db":0}],"send_automation":[lane]}),
    );
    let render =
        |c: &mut Client| c.ok(json!({"op":"export_wav","end_samples":9000,"path":"tail.wav"}));
    assert_eq!(render(&mut c)["tail_samples"], 15000);
    let wet = samples(&d.path().join("tail.wav"));
    for i in [8999 + 9600, 8999 + 14400] {
        assert_eq!(wet[2 * i], 0.2);
    }
    edit(
        &mut c,
        json!({"master":{"gain_automation":[{"beat":0.375,"value":0},{"beat":1,"value":-120},{"beat":2,"value":0}]}}),
    );
    assert_eq!(render(&mut c)["tail_samples"], 39000);
    let fade = samples(&d.path().join("tail.wav"));
    assert!(fade[2 * (8999 + 9600)] < 1e-4 && fade[2 * (8999 + 14400)] < 1e-6);
    edit(
        &mut c,
        json!({"master":{"gain_automation":[]},"send_automation":[]}),
    );
    assert_eq!(render(&mut c)["tail_samples"], 14400);
    edit(
        &mut c,
        json!({"master":{"gain_automation":[{"beat":130,"value":6}]}}),
    );
    let r = render(&mut c);
    assert_eq!(r["tail_samples"], 60 * 48000);
    assert_eq!(r["tail_truncated"], true);
    let r = c.ok(json!({"op":"export_wav","end_samples":9000,"tail_seconds":0,"path":"exact.wav"}));
    assert_eq!(r["tail_samples"], 0);
    assert_eq!(samples(&d.path().join("exact.wav")).len(), 18000);
    edit(
        &mut c,
        json!({"tracks":[{"track_id":a,"mix":{"mute":true}}],"send_automation":[lane]}),
    );
    assert_eq!(render(&mut c)["tail_samples"], 0);
}

#[test]
fn automation_validation_lock_propagation_and_history() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let a = c.track("audio");
    let b = c.track("audio");
    let free = c.track("audio");
    let send = |id: &str| json!({"track_id":id,"bus_id":"r","gain_db":0});
    let lane = |points: Value| json!({"source_id":a,"bus_id":"r","points":points});
    let good = json!([{"beat":0,"value":0}]);
    edit(
        &mut c,
        json!({"returns":[{"bus_id":"r","effects":[]}],"sends":[send(&a),send(&b)]}),
    );
    let before = dump(&mut c);
    for bad in [
        json!(null),
        json!([[0, 0]]),
        json!([{"beat":-1,"value":0}]),
        json!([{"beat":0,"value":7}]),
        json!([{"beat":0,"value":-121}]),
        json!([{"beat":0,"value":1,"curve":null}]),
        json!([{"beat":0,"value":1,"curve":"spline"}]),
        json!([{"beat":0,"value":1,"extra":1}]),
        json!([{"beat":0,"value":1},{"beat":0,"value":2}]),
        json!([{"beat":1,"value":1},{"beat":0,"value":2}]),
        json!((0..8193)
            .map(|i| json!({"beat":i,"value":1}))
            .collect::<Vec<_>>()),
    ] {
        for body in [
            json!({"master":{"gain_automation":bad}}),
            json!({"send_automation":[lane(bad)]}),
        ] {
            assert_eq!(patch(&mut c, body)["error_code"], "invalid_automation");
        }
    }
    for list in [
        Value::Null,
        json!([lane(json!([]))]),
        json!([lane(good.clone()), lane(good.clone())]),
        json!([{"source_id":free,"bus_id":"r","points":good}]),
        json!([{"source_id":a,"bus_id":"r","points":good,"extra":0}]),
        json!(vec![lane(good.clone()); 513]),
    ] {
        assert_eq!(
            patch(&mut c, json!({"send_automation":list}))["error_code"],
            "invalid_automation"
        );
    }
    let locked = |c: &mut Client, body: Value, id: &str| {
        let rev = c.ok(json!({"op":"session_summary"}))["revision"].clone();
        c.call(json!({"op":"desktop_edit","action":"mix_composite","expected_revision":rev,"locked_tracks":[id],"payload":body}))
    };
    let automation = json!({"send_automation":[lane(good.clone())]});
    for id in [&a, &b] {
        assert_eq!(
            locked(&mut c, automation.clone(), id)["error_code"],
            "locked_scope"
        );
    }
    assert_eq!(
        locked(&mut c, json!({"master":{"gain_automation":good}}), &free)["error_code"],
        "locked_scope"
    );
    assert_eq!(c.call(json!({"op":"effect_attach","node_id":"return:r","slot":0,"effect_id":"eq","locked_tracks":[b]}))["error_code"],"locked_scope");
    assert_eq!(before, dump(&mut c));
    let r = locked(&mut c, automation.clone(), &free);
    assert_eq!(r["status"], "succeeded", "{r}");
    assert_eq!(dump(&mut c)["minimum_app_version"], "0.2.5");
    let revision = r["result"]["revision"].as_u64().unwrap();
    let actions = [("undo", Value::Null), ("redo", json!("0.2.5"))];
    for (rev, (action, expected)) in (revision..).zip(actions) {
        c.ok(json!({"op":"desktop_edit","action":action,"track_id":"master","expected_revision":rev}));
        assert_eq!(dump(&mut c)["minimum_app_version"], expected);
    }
    edit(
        &mut c,
        json!({"send_automation":[],"master":{"gain_automation":good}}),
    );
    assert_eq!(dump(&mut c)["minimum_app_version"], "0.2.5");
    edit(&mut c, json!({"master":{"gain_automation":[]}}));
    assert!(dump(&mut c).get("minimum_app_version").is_none());
    edit(
        &mut c,
        json!({"groups":[{"bus_id":"g","effects":[]}],"tracks":[{"track_id":a,"output_bus":"g"}]}),
    );
    assert_eq!(c.call(json!({"op":"effect_attach","node_id":"group:g","slot":0,"effect_id":"eq","locked_tracks":[a]}))["error_code"],"locked_scope");
}

#[test]
fn bound_return_and_master_replacement_is_atomic_at_the_final_slots() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let a = c.track("audio");
    let comp = json!({"effect_id":"compressor"});
    let fx = json!([{"effect_id":"eq"},comp,comp]);
    let edge = |target: &str, slot| json!({"source_id":a,"target_id":target,"target_slot":slot});
    let original = json!([edge("r", 1), edge("master", 1)]);
    edit(
        &mut c,
        json!({"returns":[{"bus_id":"r","effects":fx}],"master":{"effects":fx},"sidechains":original}),
    );
    let prior = dump(&mut c);
    assert_eq!(prior["minimum_app_version"], "0.2.5");
    for body in [
        json!({"returns":[{"bus_id":"r","effects":[comp,comp]}]}),
        json!({"master":{"effects":[comp,comp]}}),
        json!({"master":{"effects":[]},"sidechains":original}),
        json!({"master":{"effects":[comp]},"sidechains":original}),
    ] {
        assert_eq!(patch(&mut c, body)["error_code"], "invalid_sidechain");
        assert_eq!(dump(&mut c), prior);
    }
    edit(
        &mut c,
        json!({"master":{"effects":[comp]},"sidechains":[edge("master",0),edge("r",1)]}),
    );
    c.ok(json!({"op":"effect_remove","node_id":"return:r","slot":0,"effect_id":"eq"}));
    assert_eq!(
        dump(&mut c)["mix_buses"]["sidechains"],
        json!([edge("master", 0), edge("r", 0)])
    );
    edit(
        &mut c,
        json!({"master":{"effect":{"action":"remove","effect_id":"comp","slot":0}}}),
    );
    assert_eq!(
        dump(&mut c)["mix_buses"]["sidechains"],
        json!([edge("r", 0)])
    );
    c.ok(json!({"op":"effect_remove","node_id":"return:r","slot":0,"effect_id":"comp"}));
    assert!(dump(&mut c).get("minimum_app_version").is_none());
    let edges: Vec<_> = (0..82).map(|i| edge("master", i)).collect();
    edit(
        &mut c,
        json!({"master":{"effects":vec![comp;82]},"sidechains":&edges[..81]}),
    );
    assert_eq!(
        patch(&mut c, json!({"sidechains":edges}))["error_code"],
        "invalid_sidechain"
    );
}

#[test]
fn candidate_slot_commit_checkpoint_automation_limits_and_native_rejections() {
    use std::fs;
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let txn = c.ok(json!({"op":"txn_begin","task_id":"song","session_generation":"g","operation_id":"start","project_revision":1,"expected_revision":0}))["txn_id"].take();
    c.ok(json!({"op":"effect_attach","node_id":"master","slot":0,"effect_id":"reverb","spatial_mode":"hall","txn_id":txn,"candidate_revision":0}));
    assert!(dump(&mut c).get("minimum_app_version").is_none());
    c.ok(json!({"op":"txn_commit","task_id":"song","session_generation":"g","operation_id":"finish","project_revision":1,"expected_revision":0,"txn_id":txn,"candidate_revision":1}));
    c.ok(json!({"op":"reopen"}));
    assert_eq!(dump(&mut c)["minimum_app_version"], "0.2.5");
    let snapshot = "0123456789abcdef0123456789abcdef";
    c.ok(json!({"op":"project_checkpoint_save","snapshot_id":snapshot}));
    let points: Vec<_> = (0..8192)
        .map(|i| json!({"beat":i,"value":if i%2==0 {6} else {-120}}))
        .collect();
    edit(
        &mut c,
        json!({"master":{"effects":[],"gain_automation":points}}),
    );
    c.ok(json!({"op":"save"}));
    c.ok(json!({"op":"reopen"}));
    assert_eq!(
        dump(&mut c)["mix_buses"]["master"]["gain_automation"],
        json!(points)
    );
    c.ok(json!({"op":"project_checkpoint_restore","snapshot_id":snapshot}));
    assert_eq!(dump(&mut c)["master"]["effects"][0]["spatial_mode"], "hall");
    c.ok(json!({"op":"close"}));
    let path = d.path().join("project/project.mproj.json");
    let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    for mode in [json!(null), json!("unknown"), json!(3)] {
        let mut doc = raw.clone();
        doc["master"]["effects"][0]["spatial_mode"] = mode;
        let bytes = serde_json::to_vec(&doc).unwrap();
        fs::write(&path, &bytes).unwrap();
        assert_eq!(
            c.call(json!({"op":"open","path":"project"}))["error_code"],
            "effect_parameter_invalid"
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
}
