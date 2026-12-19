mod support;
use serde_json::{json, Value};
use std::path::Path;
use support::Client;

fn patch(c: &mut Client, body: Value) -> Value {
    let rev = c.ok(json!({"op":"session_summary"}))["revision"].clone();
    c.call(json!({"op":"desktop_edit","action":"mix_composite","payload":body,"expected_revision":rev}))
}
fn track(c: &mut Client, root: &Path, f: impl Fn(usize) -> [f32; 2]) -> String {
    let t = c.track("audio");
    let name = format!("{t}.wav");
    let mut w = hound::WavWriter::create(
        root.join(&name),
        hound::WavSpec {
            channels: 2,
            sample_rate: 48000,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    for i in 0..9000 {
        for s in f(i) {
            w.write_sample(s).unwrap();
        }
    }
    w.finalize().unwrap();
    c.ok(json!({"op":"audio_import","track_id":t,"path":name}));
    t
}
fn samples(path: &Path) -> Vec<f32> {
    hound::WavReader::open(path)
        .unwrap()
        .samples::<f32>()
        .map(Result::unwrap)
        .collect()
}
#[test]
fn atomic_failure_cycle_replay_dual_revisions_and_group_undo() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let a = c.track("audio");
    let before = c.ok(json!({"op":"inspect"}));
    let bad = patch(
        &mut c,
        json!({"tracks":[{"track_id":a,"mix":{"gain_db":-3.}},{"track_id":"missing","mix":{"mute":true}}]}),
    );
    assert_eq!(bad["error_code"], "track_missing");
    let cycle = patch(
        &mut c,
        json!({"tracks":[{"track_id":a,"effects":[{"effect_id":"compressor"}]}],
        "sends":[{"track_id":a,"bus_id":"delay","gain_db":-3.}],"sidechains":[{"source_id":"delay","target_id":a}]}),
    );
    assert_eq!(cycle["error_code"], "mix_cycle");
    assert_eq!(before, c.ok(json!({"op":"inspect"})));
    let q = json!({"op":"desktop_edit","action":"mix_composite","operation_id":"mix-1",
        "expected_revision":1,"engine_revision":1,"project_revision":3,"txn_id":null,"candidate_revision":null,
        "payload":{"tracks":[{"track_id":a,"mix":{"pan":0.5}}],"master":{"gain_db":-4.},"sends":[{"track_id":a,"bus_id":"reverb","gain_db":-9.}]}});
    assert_eq!(c.ok(q.clone())["revision"], 2);
    assert_eq!(c.ok(q.clone())["revision"], 2);
    let replay = c.ok(json!({"op":"batch","steps":[q]}));
    assert_eq!(
        replay["steps"][0]["response"]["result"]["revision"], 2,
        "{replay}"
    );
    for key in [
        "engine_revision",
        "project_revision",
        "candidate_revision",
        "txn_id",
    ] {
        let mut changed = q.clone();
        changed[key] = json!(9);
        assert_eq!(c.call(changed)["error_code"], "request_id_payload_mismatch");
    }
    c.ok(json!({"op":"desktop_edit","action":"undo","track_id":a,"expected_revision":2}));
    let now = c.ok(json!({"op":"inspect"}));
    for k in ["tracks", "master", "mix_buses"] {
        assert_eq!(now[k], before[k]);
    }
    c.ok(json!({"op":"desktop_edit","action":"redo","track_id":a,"expected_revision":3}));
    c.ok(json!({"op":"reopen"}));
    assert_eq!(
        c.ok(json!({"op":"inspect"}))["mix_buses"]["sends"][0]["bus_id"],
        "reverb"
    );
}
#[test]
fn unselected_key_changes_envelope_but_zero_crosstalk_on_dry_sends_and_nested_returns() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut c = Client::new(root);
    c.create();
    let key = track(&mut c, root, |_| [0., 0.9]);
    let target = track(
        &mut c,
        root,
        |i| if i < 6000 { [0.02, 0.] } else { [0.; 2] },
    );
    let body = json!({"tracks":[{"track_id":target,"effects":[{"effect_id":"compressor","parameters":{"threshold":-20.,"attack":0.1,"ratio":10.}}]}],
        "returns":[{"bus_id":"shared","effects":[]},{"bus_id":"echo","effects":[{"effect_id":"delay","parameters":{"time_ms":1.,"feedback":0.,"blend":1.}}]}],
        "sends":[{"track_id":key,"bus_id":"shared","gain_db":0.},{"track_id":target,"bus_id":"shared","gain_db":0.},{"track_id":"shared","bus_id":"echo","gain_db":0.}]});
    assert_eq!(patch(&mut c, body)["status"], "succeeded");
    let render = |c: &mut Client| {
        let r=c.ok(json!({"op":"export_wav","track_ids":[target],"end_samples":9000,"path":"subset.wav","tail_seconds":0}));
        assert_eq!(r["effective_track_count"], 1);
        samples(&root.join("subset.wav"))
    };
    let dry = render(&mut c);
    let stem = |id: &str, ids: Value| json!({"op":"export_stem","track_id":id,"source_track_ids":ids,"end_samples":9000,"path":"return.wav","tail_seconds":0});
    for invalid in [
        stem(&target, json!([target])),
        stem("master", json!([target])),
        stem("shared", json!([])),
        stem("shared", json!([target, target])),
    ] {
        assert_eq!(c.call(invalid)["error_code"], "invalid_track_ids");
    }
    let selected_return = |c: &mut Client| {
        c.ok(stem("echo", json!([target])));
        samples(&root.join("return.wav"))
    };
    let plain_return = selected_return(&mut c);
    assert_eq!(
        patch(
            &mut c,
            json!({"sidechains":[{"source_id":key,"target_id":target}]})
        )["status"],
        "succeeded"
    );
    let ducked = render(&mut c);
    let wet = selected_return(&mut c);
    assert!(wet[8000] > 0. && wet[8000] < plain_return[8000] * 0.3);
    assert!(wet.iter().skip(1).step_by(2).all(|x| *x == 0.));
    for (id, flag) in [(&key, "solo"), (&target, "mute")] {
        c.ok(json!({"op":"mix_set","track_id":id,(flag):true}));
        assert!(selected_return(&mut c).iter().all(|x| *x == 0.));
        c.ok(json!({"op":"mix_set","track_id":id,(flag):false}));
    }
    assert!(dry[8000] > 0.05 && ducked[8000] > 0. && ducked[8000] < dry[8000] * 0.3);
    assert!(ducked.iter().skip(1).step_by(2).all(|x| *x == 0.));
    assert!(ducked[13000..].iter().all(|x| *x == 0.));
    c.ok(json!({"op":"render_bundle","out_dir":"selected","track_ids":[target],"end_samples":9000,"tail_seconds":0}));
    assert_eq!(samples(&root.join("selected/master.wav")), ducked);
    assert!(!root.join(format!("selected/{key}.wav")).exists());
    c.ok(json!({"op":"render_bundle","out_dir":"master-only","track_ids":[],"end_samples":9000,"tail_seconds":0}));
    let full = samples(&root.join("master-only/master.wav"));
    assert!(full[8001] > 0.9 && full[8000] == ducked[8000]);

    // The key reaches the detector through two returns. Their audible
    // branches must still be silent, even with lookahead on the key path.
    assert_eq!(
        patch(
            &mut c,
            json!({
                "returns":[{"bus_id":"shared","effects":[{"effect_id":"limiter","parameters":{"ceiling_db":0.}}]},
                           {"bus_id":"echo","effects":[]}],
                "sends":[{"track_id":key,"bus_id":"shared","gain_db":0.},{"track_id":"shared","bus_id":"echo","gain_db":0.}],
                "sidechains":[{"source_id":"echo","target_id":target}]
            })
        )["status"],
        "succeeded"
    );
    let through_return = render(&mut c);
    assert!(through_return[8000] > 0. && through_return[8000] < 0.006);
    assert!(through_return.iter().skip(1).step_by(2).all(|x| *x == 0.));
    assert!(through_return[12000..].iter().all(|x| *x == 0.));
    assert_eq!(
        patch(
            &mut c,
            json!({"sidechains":[{"source_id":key,"target_id":target}],
            "tracks":[{"track_id":key,"effects":[{"effect_id":"limiter","parameters":{"ceiling_db":0.}}]}]})
        )["status"],
        "succeeded"
    );
    assert_eq!(render(&mut c), through_return);
    assert_eq!(
        patch(
            &mut c,
            json!({"tracks":[{"track_id":key,"mix":{"solo":true}}]})
        )["status"],
        "succeeded"
    );
    assert_eq!(
        c.ok(json!({"op":"session_summary"}))["edit_history"]["undo_track_only"],
        false
    );
}
#[test]
fn pdc_leading_trailing_and_return_order() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut c = Client::new(root);
    c.create();
    let impulse = |i| {
        if i == 0 || i == 8999 {
            [0.02; 2]
        } else {
            [0.; 2]
        }
    };
    let a = track(&mut c, root, impulse);
    let b = track(&mut c, root, impulse);
    let limiter = json!([{"effect_id":"limiter"}]);
    let mut patch_body = json!({"tracks":[{"track_id":a,"effects":limiter}],"master":{"effects":limiter},
        "returns":[{"bus_id":"r","effects":limiter}],"sends":[{"track_id":a,"bus_id":"r","gain_db":0.},{"track_id":b,"bus_id":"r","gain_db":0.}]});
    let mut previous = None;
    for _ in 0..2 {
        assert_eq!(patch(&mut c, patch_body.clone())["status"], "succeeded");
        c.ok(json!({"op":"render_bundle","track_ids":"all","out_dir":"bundle","end_samples":9000,"tail_seconds":0}));
        let out = samples(&root.join("bundle/master.wav"));
        assert_eq!(out.len(), 18000);
        assert_eq!(out[..2], [0.08; 2]);
        assert_eq!(out[17998..], [0.08; 2]);
        assert!(out[2..17998].iter().all(|x| *x == 0.));
        assert_eq!(
            samples(&root.join(format!("bundle/{a}.wav"))),
            samples(&root.join(format!("bundle/{b}.wav")))
        );
        if let Some(last) = previous {
            assert_eq!(out, last);
        }
        previous = Some(out);
        patch_body["sends"].as_array_mut().unwrap().reverse();
    }
}
#[test]
fn modern_plate_and_shared_return_tail_with_cap() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let a = track(
        &mut c,
        d.path(),
        |i| if i == 0 { [0.2; 2] } else { [0.; 2] },
    );
    let render = |c: &mut Client| c.ok(json!({"op":"export_wav","path":"wet.wav","end_samples":1}));
    assert_eq!(
        patch(
            &mut c,
            json!({"tracks":[{"track_id":a,"effects":[{"effect_id":"reverb"}]}]})
        )["status"],
        "succeeded"
    );
    let dry = render(&mut c)["tail_samples"].as_u64().unwrap();
    assert!(dry > 48000);
    assert!(samples(&d.path().join("wet.wav"))[8000..]
        .iter()
        .any(|x| x.abs() > 1e-6));
    assert_eq!(
        patch(
            &mut c,
            json!({"sends":[{"track_id":a,"bus_id":"reverb","gain_db":-6.}]})
        )["status"],
        "succeeded"
    );
    assert_eq!(render(&mut c)["tail_samples"], dry * 2);
    assert_eq!(
        patch(
            &mut c,
            json!({"returns":[{"bus_id":"reverb","effects":[{"effect_id":"delay","parameters":{"time_ms":2000.,"feedback":0.92}}]}]})
        )["status"],
        "succeeded"
    );
    let r = render(&mut c);
    assert_eq!(r["tail_samples"], 60 * 48000);
    assert_eq!(r["tail_truncated"], true);
}

#[test]
fn midi_sampler_and_audio_align_through_different_limiters() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut c = Client::new(root);
    c.create();
    let a = track(&mut c, root, |i| {
        if i == 0 || i == 8999 {
            [0.05; 2]
        } else {
            [0.; 2]
        }
    });
    std::fs::write(
        root.join("kit.json"),
        json!({"name":"Test","version":1,"zones":[{"note":60,"sample":format!("{a}.wav")}]})
            .to_string(),
    )
    .unwrap();
    c.ok(json!({"op":"sound_register","sound_id":"kit","format":"wavkit","path":"kit.json"}));
    c.ok(json!({"op":"project_apply","mode":"merge","project":{"tracks":[{"track_id":"m","sound":{"sound_id":"kit"},"notes":[support::note(60,0.,1.)]}]}}));
    let render = |c: &mut Client| {
        c.ok(json!({"op":"export_wav","end_samples":9000,"path":"out.wav","tail_seconds":0}));
        samples(&root.join("out.wav"))
    };
    let before = render(&mut c);
    assert!(
        before[0] > 0.05 && before[17998] > 0.05,
        "{} {}",
        before[0],
        before[17998]
    );
    let l = json!([{"effect_id":"limiter"}]);
    assert_eq!(
        patch(
            &mut c,
            json!({"tracks":[{"track_id":"m","effects":l}],"master":{"effects":l}})
        )["status"],
        "succeeded"
    );
    assert_eq!(render(&mut c), before);
}

#[test]
fn composite_rejects_invalid_and_over_budget_buses_before_commit() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.ok(json!({"op":"create","path":"project","sample_rate":192000}));
    let delay =
        json!([{"effect_id":"delay","parameters":{"time_ms":2000.}},{"effect_id":"limiter"}]);
    let tracks: Vec<_> = (0..40)
        .map(|i| json!({"track_id":format!("t{i}"),"kind":"audio","effects":delay}))
        .collect();
    c.ok(json!({"op":"project_apply","project":{"tracks":tracks,"sample_rate":192000}}));
    let before = c.ok(json!({"op":"inspect"}));
    let sends: Vec<_> = (0..4)
        .map(|i| json!({"track_id":"t1","bus_id":format!("r{i}"),"gain_db":-12.}))
        .collect();
    let returns: Vec<_> = (0..4)
        .map(|i| json!({"bus_id":format!("r{i}"),"effects":delay}))
        .collect();
    let rejected = patch(
        &mut c,
        json!({"sends":sends,"returns":returns,"master":{"gain_db":-6.}}),
    );
    assert_eq!(
        rejected["error_code"],
        "effect_state_memory_budget_exceeded"
    );
    assert_eq!(rejected["limit_bytes"], 128 * 1024 * 1024);
    let muted = patch(
        &mut c,
        json!({"sends":sends,"returns":returns,"master":{"mute":true}}),
    );
    assert_eq!(muted["error_code"], "effect_state_memory_budget_exceeded");
    // Forty 2s delays fit with one output. Forty-one independent meters do not.
    let bundle = c.call(json!({"op":"render_bundle","out_dir":"bundle","track_ids":"all","end_samples":1,"tail_seconds":0}));
    assert_eq!(bundle["error_code"], "effect_state_memory_budget_exceeded");
    assert!(!d.path().join("bundle/master.wav").exists());
    let rejected = patch(
        &mut c,
        json!({"returns":[{"bus_id":"r","effects":[{"effect_id":"eq","parameters":{"low_q":0.}}]}]}),
    );
    assert_eq!(rejected["error_code"], "effect_parameter_range");
    assert_eq!(before, c.ok(json!({"op":"inspect"})));
}

#[test]
fn saturation_before_compressor_aligns_detector_fader_and_limiter_across_blocks() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let mut c = Client::new(root);
    c.create();
    // 0.34 beats at 120 bpm is frame 8160. The delayed detector crosses
    // the 8192-frame render boundary. A step just after the impulse must
    // leave the peak untouched, then mute the next pulse.
    let key = track(&mut c, root, |i| if i == 8160 { [0.8; 2] } else { [0.; 2] });
    let target = track(&mut c, root, |i| {
        if i == 8160 || i == 8400 {
            [0.02; 2]
        } else {
            [0.; 2]
        }
    });
    let limiter = json!({"effect_id":"limiter"});
    let setup = json!({"tracks":[
        {"track_id":key,"effects":[limiter]},
        {"track_id":target,"effects":[{"effect_id":"saturation"},
        {"effect_id":"compressor","parameters":{"threshold":-24.,"attack":0.1,"ratio":10.}},limiter]}],
        "master":{"effects":[limiter]}});
    let render = |c: &mut Client, body| {
        let r = patch(c, body);
        assert_eq!(r["status"], "succeeded", "{r}");
        c.ok(json!({"op":"export_wav","track_ids":[target],"end_samples":9000,"path":"pdc.wav","tail_seconds":0}));
        samples(&root.join("pdc.wav"))
    };
    let dry = render(&mut c, setup);
    let ducked = render(
        &mut c,
        json!({"sidechains":[{"source_id":key,"target_id":target}]}),
    );
    let at = 8160 * 2;
    assert!(dry[at] > 0.02 && dry[at] == dry[8400 * 2]);
    assert_eq!(&ducked[..at], &dry[..at]);
    assert!(ducked[at] < dry[at] * 0.9);
    let moved = render(
        &mut c,
        json!({"tracks":[{"track_id":target,"automation":[
        {"parameter":"gain_db","points":[{"beat":0.340625,"value":-60.}]}]}]}),
    );
    assert_eq!(moved[at], ducked[at]);
    assert!((moved[8400 * 2] / ducked[8400 * 2] - 0.001).abs() < 1e-6);
}

#[test]
fn saturation_requires_modern_schema_even_when_bypassed() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    let discovery = c.ok(json!({"op":"discover"}));
    assert_eq!(discovery["desktop_edit"]["version"], 1);
    assert_eq!(discovery["desktop_edit"]["saturation_fx_v1"], true);
    c.ok(json!({"op":"create","path":"project","schema_version":"1.0"}));
    let before = c.ok(json!({"op":"project_dump"}));
    for e in [
        json!({"effect_id":"saturation","bypassed":true}),
        json!({"effect_id":"saturation","parameters":{"enable":0.}}),
    ] {
        assert_eq!(
            patch(&mut c, json!({"master":{"effects":[e]}}))["error_code"],
            "effect_requires_schema_2"
        );
    }
    assert_eq!(before, c.ok(json!({"op":"project_dump"})));
}

#[test]
fn v022_parameters_are_optional_bounded_and_schema_scoped() {
    for version in ["1.0", "2.0"] {
        let dir = tempfile::tempdir().unwrap();
        let mut c = Client::new(dir.path());
        let d = c.ok(json!({"op":"discover"}));
        assert_eq!(d["desktop_edit"]["version"], 1);
        assert_eq!(d["desktop_edit"]["mix_v022_fx_v1"], true);
        let caps = d["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["capability_id"] == "engine.mix.control")
            .unwrap();
        assert_eq!(caps["mix_v022_fx_v1"], true);
        assert_eq!(caps["mix_v022"]["minimum_app_version"], "0.2.2");
        assert_eq!(caps["saturation"]["minimum_app_version"], "0.2.1");
        c.ok(json!({"op":"create","path":"project","schema_version":version}));
        let id = c.track("audio");
        let before = c.ok(json!({"op":"project_dump"}));
        assert!(before["project"].get("minimum_app_version").is_none());
        for bad in [json!(-24.01), json!(24.01), json!("0"), Value::Null] {
            assert_ne!(
                c.call(json!({"op":"mix_set","track_id":id,"input_trim_db":bad}))["status"],
                "succeeded"
            );
            assert_ne!(
                patch(
                    &mut c,
                    json!({"tracks":[{"track_id":id,"mix":{"input_trim_db":bad}}]})
                )["status"],
                "succeeded"
            );
        }
        for bad in [json!(-0.01), json!(1.01), json!("NaN"), Value::Null] {
            assert_eq!(c.call(json!({"op":"effect_attach","track_id":id,"effect_id":"compressor","parameters":{"blend":bad}}))["error_code"],"effect_parameter_range");
        }
        assert_ne!(
            c.call(json!({"op":"mix_set","track_id":"master_bus","input_trim_db":0}))["status"],
            "succeeded"
        );
        for body in [
            json!({"master":{"input_trim_db":0}}),
            json!({"master":{"mix":{"input_trim_db":1}}}),
            json!({"returns":[{"bus_id":"aux","effects":[],"input_trim_db":1}]}),
        ] {
            assert_ne!(patch(&mut c, body)["status"], "succeeded");
        }
        if version == "1.0" {
            assert_eq!(
                patch(
                    &mut c,
                    json!({"tracks":[{"track_id":id,"mix":{"input_trim_db":0}}]})
                )["error_code"],
                "input_trim_requires_schema_2"
            );
            assert_eq!(
                patch(
                    &mut c,
                    json!({"master":{"effects":[{"effect_id":"compressor","bypassed":true,"parameters":{"blend":1}}]}})
                )["error_code"],
                "effect_requires_schema_2"
            );
        }
        assert_eq!(c.ok(json!({"op":"project_dump"})), before);
        if version == "2.0" {
            for db in [-24., 24.] {
                c.ok(json!({"op":"mix_set","track_id":id,"input_trim_db":db}));
                c.ok(json!({"op":"reopen"}));
                assert_eq!(
                    c.ok(json!({"op":"mix_get","track_id":id}))["mix"]["input_trim_db"],
                    db
                );
            }
        }
    }
}

fn assert_gr(row: &Value, input: &[f32], output: &[f32]) {
    assert_eq!(input.len(), output.len());
    let mut peak = 0f64;
    let mut sum = 0.;
    for (&x, &y) in input.iter().zip(output) {
        let db = -20. * (f64::from(y) / f64::from(x)).log10();
        peak = peak.max(db);
        sum += db;
    }
    let avg = sum / input.len() as f64;
    assert!(peak > avg && avg > 0.);
    assert!(
        (row["peak_gr_db"].as_f64().unwrap() - peak).abs() < 0.00001,
        "{row} expected {peak}"
    );
    assert!(
        (row["avg_gr_db"].as_f64().unwrap() - avg).abs() < 0.00001,
        "{row} expected {avg}"
    );
}

#[test]
fn v022_trim_before_inserts_parallel_pcm_and_local_gr_windows() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = Client::new(root);
    c.create();
    let id = track(&mut c, root, |i| {
        [if i < 7000 {
            0.95
        } else if i < 8190 {
            0.06
        } else {
            0.31
        }; 2]
    });
    let window = |c: &mut Client, effects: Value| {
        let receipt = patch(
            c,
            json!({"tracks":[{"track_id":id,"mix":{"input_trim_db":6.0},"effects":effects}]}),
        );
        assert_eq!(
            receipt["result"]["tracks"][0]["mix"]["input_trim_db"], 6.0,
            "{receipt}"
        );
        let out=c.ok(json!({"op":"export_wav","path":"out.wav","start_samples":8000,"end_samples":8999,"tail_seconds":0}));
        (samples(&root.join("out.wav")), out["gr_stats"].clone())
    };
    let (dry, none) = window(&mut c, json!([]));
    assert!(none.is_null());
    assert_eq!(dry.len(), 999 * 2);
    assert_eq!(dry[0], 0.06 * 10f32.powf(6. / 20.));
    assert_eq!(dry[380], 0.31 * 10f32.powf(6. / 20.));
    let mut comp =
        json!({"effect_id":"compressor","parameters":{"threshold":-18.,"attack":0.1,"release":5.}});
    let (wet, gr) = window(&mut c, json!([comp]));
    assert_gr(&gr[0], &dry, &wet);
    comp["parameters"]["blend"] = json!(1.);
    assert_eq!(window(&mut c, json!([comp])), (wet.clone(), gr.clone()));
    comp["parameters"]["blend"] = json!(0.5);
    let (half, parallel) = window(&mut c, json!([comp]));
    for ((x, y), z) in dry.iter().zip(&wet).zip(&half) {
        assert_eq!(*z, x * 0.5 + y * 0.5);
    }
    assert_gr(&parallel[0], &dry, &half);
    comp["parameters"]["makeup"] = json!(9.);
    assert_eq!(window(&mut c, json!([comp])).1, parallel);
    comp["parameters"]["blend"] = json!(0.);
    let (zero, stats) = window(
        &mut c,
        json!([comp,{"effect_id":"compressor","bypassed":true},
        {"effect_id":"compressor","parameters":{"enable":0}},{"effect_id":"limiter","bypassed":true},
        {"effect_id":"limiter","parameters":{"enable":0}}]),
    );
    assert_eq!(zero, dry);
    assert_eq!(stats.as_array().unwrap().len(), 5);
    for (i, row) in stats.as_array().unwrap().iter().enumerate() {
        assert_eq!(row["slot"], i);
        assert_eq!(row["node_id"], id);
        assert_eq!(row["peak_gr_db"], 0.);
        assert_eq!(row["avg_gr_db"], 0.);
    }

    // Both the FIR and the lookahead straddle the block boundary and the crop.
    let sat = json!({"effect_id":"saturation","parameters":{"drive_db":2.}});
    let (saturated, _) = window(&mut c, json!([sat]));
    let compressor =
        json!({"effect_id":"compressor","parameters":{"threshold":-14.,"attack":0.1,"release":5.}});
    let (compressed, stats) = window(&mut c, json!([sat, compressor]));
    assert_gr(&stats[0], &saturated, &compressed);
    let limit = json!({"effect_id":"limiter","parameters":{"ceiling_db":-10.,"release_ms":5.}});
    let (limited, stats) = window(&mut c, json!([limit, sat, compressor]));
    assert_eq!(stats[0]["slot"], 0);
    assert_eq!(stats[1]["slot"], 2);
    assert_gr(&stats[1], &saturated, &compressed);
    assert_gr(&stats[0], &compressed, &limited);
    let (once, _) = window(&mut c, json!([limit]));
    let (twice, stats) = window(
        &mut c,
        json!([limit,{"effect_id":"limiter","parameters":{"ceiling_db":-12.,"release_ms":5.}}]),
    );
    assert_gr(&stats[0], &dry, &once);
    assert_gr(&stats[1], &once, &twice);

    // Swap equal pre/post gains. Only the input trim must drive the detector.
    let fader = patch(
        &mut c,
        json!({"tracks":[{"track_id":id,"mix":{"input_trim_db":0.,"gain_db":6.},"effects":[compressor,limit]}]}),
    );
    assert_eq!(fader["status"], "succeeded");
    let stem=c.ok(json!({"op":"export_stem","track_id":id,"path":"stem.wav","start_samples":8000,"end_samples":8999,"tail_seconds":0}));
    assert!(
        stem["gr_stats"][0]["peak_gr_db"].as_f64().unwrap() < gr[0]["peak_gr_db"].as_f64().unwrap()
    );
    assert!(stem["gr_stats"][1]["peak_gr_db"].as_f64().unwrap() > 0.);
}

#[test]
fn v022_gr_omits_detector_only_tracks_and_private_returns() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let key = track(&mut c, dir.path(), |_| [0.95; 2]);
    let program = track(&mut c, dir.path(), |_| [0.1; 2]);
    let send = track(&mut c, dir.path(), |_| [0.001; 2]);
    let comp = json!({"effect_id":"compressor","parameters":{"threshold":-30.,"attack":0.1}});
    for muted in [true, false] {
        let result = patch(
            &mut c,
            json!({"tracks":[
            {"track_id":key,"mix":{"mute":muted},"effects":[{"effect_id":"limiter"}]},
            {"track_id":program,"mix":{"solo":!muted},"effects":[comp,{"effect_id":"saturation"},comp]},
            {"track_id":send,"mix":{"solo":!muted}}
        ],"sends":[{"track_id":key,"bus_id":"aux","gain_db":0},{"track_id":send,"bus_id":"aux","gain_db":0}],
        "returns":[{"bus_id":"aux","effects":[comp]}],
        "sidechains":[{"source_id":"aux","target_id":program}],
        "master":{"effects":[{"effect_id":"limiter"}]}}),
        );
        assert_eq!(result["status"], "succeeded", "{result}");
        let out = c.ok(
            json!({"op":"render_bundle","out_dir":"bundle","end_samples":8700,"tail_seconds":0}),
        );
        let rows = out["gr_stats"].as_array().unwrap();
        assert_eq!(rows.len(), 4, "{rows:?}");
        assert!(out["master"]["metrics"]["active_ratio"].is_number());
        assert_eq!(rows[0]["node_id"], "return:aux");
        assert_eq!(rows[0]["peak_gr_db"], 0.);
        assert_eq!(rows[1]["node_id"], program);
        assert!(rows[1]["avg_gr_db"].as_f64().unwrap() > 0.);
        assert_eq!(rows[2]["slot"], 2);
        assert_eq!(rows[2]["avg_gr_db"], rows[1]["avg_gr_db"]);
        assert_eq!(
            rows[3],
            json!({"node_id":"master","slot":0,"effect_id":"limiter","peak_gr_db":0.,"avg_gr_db":0.})
        );
    }
}

// Set HME_V021_BINARY to an independent v0.2.1-beta build for the cross-version gate.
#[test]
fn v022_version_follows_field_presence_and_old_engine_refuses_without_writes() {
    use sha2::{Digest, Sha256};
    use std::{fs, process::Command};
    let old = std::env::var_os("HME_V021_BINARY");
    let comp = json!({"effect_id":"compressor","parameters":{"blend":1.},"bypassed":true});
    let cases = [
        (
            "trim",
            json!({"tracks":[{"track_id":"a","mix":{"input_trim_db":0.}}]}),
        ),
        (
            "track",
            json!({"tracks":[{"track_id":"a","effects":[comp]}]}),
        ),
        (
            "return",
            json!({"mix_buses":{"returns":[{"bus_id":"aux","effects":[comp]}]}}),
        ),
        (
            "master",
            json!({"master":{"effects":[comp,{"effect_id":"saturation"}]}}),
        ),
    ];
    for (name, project) in cases {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut c = Client::new(root);
        c.create();
        c.ok(json!({"op":"project_apply","project":project}));
        c.ok(json!({"op":"save"}));
        c.ok(json!({"op":"reopen"}));
        let dump = c.ok(json!({"op":"project_dump"}))["project"].take();
        assert_eq!(dump["minimum_app_version"], "0.2.2");
        let file = root.join("one.json");
        fs::write(&file, dump.to_string()).unwrap();
        let cli = |bin: &Path| {
            let out = Command::new(bin)
                .current_dir(root)
                .arg("validate")
                .arg(&file)
                .output()
                .unwrap();
            serde_json::from_slice::<Value>(&out.stdout).unwrap()
        };
        assert_eq!(
            cli(Path::new(env!("CARGO_BIN_EXE_music-engine")))["status"],
            "succeeded"
        );
        drop(c);
        let native = root.join("project/project.mproj.json");
        let on_disk: Value = serde_json::from_slice(&fs::read(&native).unwrap()).unwrap();
        assert_eq!(on_disk["minimum_app_version"], "0.2.2");
        if let Some(binary) = old.as_deref() {
            let mut old = Client::with_binary(root, binary.as_ref(), &[]);
            let d = old.ok(json!({"op":"discover"}));
            assert_eq!(d["desktop_edit"]["saturation_fx_v1"], true);
            assert!(d["desktop_edit"].get("mix_v022_fx_v1").is_none());
            let digest = |p: &Path| format!("{:x}", Sha256::digest(fs::read(p).unwrap()));
            let snapshot = || (digest(&file), digest(&native));
            let before = snapshot();
            for _ in 0..2 {
                let single = cli(binary.as_ref());
                let directory = old.call(json!({"op":"open","path":"project"}));
                assert_eq!(single["error_code"], "invalid_project_fields", "{single}");
                assert_eq!(directory["error_code"], "invalid_project", "{directory}");
                assert_eq!(snapshot(), before);
                assert_eq!(fs::read_dir(root.join("project")).unwrap().count(), 1);
            }
            eprintln!(
                "{name} v0.2.1 refused twice, unchanged SHA-256 (single, directory) {before:?}"
            );
            // Also verify the fields themselves fail closed on a hand-written project.
            fs::write(&file, project.to_string()).unwrap();
            let raw = digest(&file);
            assert_ne!(cli(binary.as_ref())["status"], "succeeded");
            assert_eq!(digest(&file), raw);
        }
        let mut c = Client::new(root);
        c.ok(json!({"op":"open","path":"project"}));
        c.ok(json!({"op":"project_apply","project":{"master":{"effects":[{"effect_id":"saturation","bypassed":true}]}}}));
        assert_eq!(
            c.ok(json!({"op":"session_summary"}))["minimum_app_version"],
            "0.2.1"
        );
        assert!(c.ok(json!({"op":"project_dump"}))["project"]
            .get("minimum_app_version")
            .is_none());
    }
}

#[test]
fn subgroup_replaces_direct_route_and_gates_member_sends_before_shared_returns() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = Client::new(root);
    c.create();
    let a = track(&mut c, root, |_| [0.125, 0.]);
    let b = track(&mut c, root, |_| [0., 0.25]);
    let other = track(&mut c, root, |_| [0., 0.0625]);
    let render = |c: &mut Client, mut q: Value| {
        q["op"] = json!("render_bundle");
        q["out_dir"] = json!("mix");
        q["end_samples"] = json!(100);
        q["tail_seconds"] = json!(0);
        c.ok(q)
    };
    let pcm = |file: &str| samples(&root.join(format!("mix/{file}.wav")));
    let change = |c: &mut Client, body: Value| {
        let r = patch(c, body);
        assert_eq!(r["status"], "succeeded", "{r}");
    };
    let direct = render(&mut c, json!({}));
    assert!(direct.get("groups").is_none());
    let reference = pcm("master");
    assert_eq!(&reference[..2], &[0.125, 0.3125]);
    change(
        &mut c,
        json!({"tracks":[{"track_id":a,"output_bus":"mix/音"},{"track_id":b,"output_bus":"mix/音"}],
        "groups":[{"bus_id":"mix/音","effects":[]}]}),
    );
    let targets = json!({"output_targets":{"track_ids":[b,a],"group_ids":["mix/音"]}});
    let out = render(&mut c, targets.clone());
    assert_eq!(out["tracks"][0]["track_id"], b);
    assert_eq!(out["groups"][0]["artifact"], "group_mix__.wav");
    assert_eq!(out["groups"][0]["node_id"], "group:mix/音");
    assert_eq!(pcm("master"), reference);
    let group = "group_mix__";
    assert_eq!(&pcm(group)[..2], &[0.125, 0.25]);
    change(
        &mut c,
        json!({"groups":[{"bus_id":"mix/音","effects":[],"gain_db":-6,"pan":0.5}],
        "returns":[{"bus_id":"wet","effects":[]}],
        "sends":[{"track_id":a,"bus_id":"wet","gain_db":0},{"track_id":other,"bus_id":"wet","gain_db":0}]}),
    );
    render(&mut c, targets.clone());
    let gain = 10f32.powf(-6. / 20.);
    assert_eq!(&pcm(group)[..2], &[0.0625 * gain, 0.25 * gain]);
    assert_eq!(
        &pcm("master")[..2],
        &[0.0625 * gain + 0.125, 0.25 * gain + 0.125]
    );
    assert_eq!(&pcm(&a)[..2], &[0.125, 0.]);
    let only = render(
        &mut c,
        json!({"source_track_ids":[other],"output_targets":{"group_ids":["mix/音"]}}),
    );
    assert_eq!(only["tracks"], json!([]));
    assert!(pcm(group).iter().all(|s| *s == 0.));
    assert_eq!(&pcm("master")[..2], &[0., 0.125]);
    c.ok(json!({"op":"mix_set","track_id":a,"solo":true}));
    render(&mut c, targets.clone());
    assert_eq!(&pcm("master")[..2], &[0.0625 * gain + 0.125, 0.]);
    assert_eq!(&pcm(&b)[..2], &[0., 0.25]);
    render(
        &mut c,
        json!({"source_track_ids":[b,other],"output_targets":{"group_ids":["mix/音"]}}),
    );
    assert!(pcm("master").iter().chain(&pcm(group)).all(|x| *x == 0.));
    c.ok(json!({"op":"mix_set","track_id":a,"solo":false}));
    change(
        &mut c,
        json!({"groups":[{"bus_id":"mix/音","effects":[],"mute":true}]}),
    );
    render(&mut c, targets);
    assert_eq!(&pcm("master")[..2], &[0., 0.125]);
    assert!(pcm(group).iter().all(|x| *x == 0.));
    assert_eq!(&pcm(&a)[..2], &[0.125, 0.]);
    let legacy = render(&mut c, json!({"track_ids":[a]}));
    assert!(legacy.get("groups").is_none());
    assert!(pcm("master").iter().all(|x| *x == 0.));
}

#[test]
fn subgroup_pdc_aligns_dry_group_master_and_auto_tail_across_chunks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = Client::new(root);
    c.create();
    let impulse = |i| {
        if i == 73 || i == 8999 {
            [0.025; 2]
        } else {
            [0.; 2]
        }
    };
    let a = track(&mut c, root, impulse);
    let b = track(&mut c, root, impulse);
    let lim = json!({"effect_id":"limiter"});
    let r = patch(
        &mut c,
        json!({"tracks":[{"track_id":a,"output_bus":"g","effects":[lim]}],
        "groups":[{"bus_id":"g","effects":[lim]}],"master":{"effects":[lim]}}),
    );
    assert_eq!(r["status"], "succeeded", "{r}");
    let request = json!({"op":"render_bundle","out_dir":"aligned","start_samples":73,"end_samples":9000,
        "output_targets":{"track_ids":[a,b],"group_ids":["g"]}});
    let out = c.ok(request.clone());
    assert_eq!(out["gr_stats"].as_array().unwrap().len(), 3);
    let pcm = |file: &str| samples(&root.join(format!("aligned/{file}.wav")));
    assert_eq!(pcm(&a), pcm(&b));
    assert_eq!(pcm("group_g"), pcm(&a));
    let master = pcm("master");
    assert_eq!(master.len(), 2 * (9000 - 73));
    assert_eq!(master[..2], [0.05; 2]);
    assert_eq!(master[master.len() - 2..], [0.05; 2]);
    assert!(master[2..master.len() - 2].iter().all(|s| *s == 0.));
    let r = patch(
        &mut c,
        json!({"groups":[{"bus_id":"g","effects":[lim,{"effect_id":"delay","parameters":{"time_ms":1,"feedback":0,"blend":1}}]}]}),
    );
    assert_eq!(r["status"], "succeeded", "{r}");
    let out = c.ok(request);
    let tail = out["tail_samples"].as_u64().unwrap() as usize;
    assert!(tail >= 48);
    for id in ["master", "group_g", &a, &b] {
        assert_eq!(pcm(id).len(), 2 * (9000 - 73 + tail));
    }
    assert_eq!(pcm("group_g")[96], 0.025);
    assert_eq!(pcm("master")[2 * (8999 - 73 + 48)], 0.025);
    assert_eq!(pcm(&a)[2 * (8999 - 73 + 48)], 0.);
}

#[test]
fn subgroup_dynamics_meter_excludes_preroll_and_off_source_detector_audio() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = Client::new(root);
    c.create();
    let a = track(
        &mut c,
        root,
        |i| if i < 8100 { [0.02; 2] } else { [0.5; 2] },
    );
    let key = track(&mut c, root, |_| [0., 0.9]);
    let comp =
        json!({"effect_id":"compressor","parameters":{"threshold":-20,"attack":0.1,"ratio":10}});
    let r = patch(
        &mut c,
        json!({"tracks":[{"track_id":a,"output_bus":"v","effects":[{"effect_id":"limiter"},comp]},
        {"track_id":key,"output_bus":"v","effects":[{"effect_id":"limiter"}]}],
        "groups":[{"bus_id":"v","effects":[{"effect_id":"eq","bypassed":true},comp]}],
        "sends":[{"track_id":key,"bus_id":"delay","gain_db":0}],"sidechains":[{"source_id":key,"target_id":a}]}),
    );
    assert_eq!(r["status"], "succeeded", "{r}");
    let out=c.ok(json!({"op":"render_bundle","out_dir":"sub","source_track_ids":[a],
        "output_targets":{"track_ids":[a],"group_ids":["v"]},"start_samples":7900,"end_samples":8900,"tail_seconds":0}));
    let pcm = |file: &str| samples(&root.join(format!("sub/{file}.wav")));
    let dry = pcm(&a);
    assert!(dry[0] > 0. && dry[0] < 0.006);
    let group = pcm("group_v");
    assert_eq!(pcm("master"), group);
    let rows = out["gr_stats"].as_array().unwrap();
    assert!(rows.iter().all(|row| row["node_id"] != key));
    let mut groups = rows.iter().filter(|row| row["node_id"] == "group:v");
    let row = groups.next().unwrap();
    assert!(groups.next().is_none());
    assert_eq!(row["slot"], 1);
    assert_eq!(row["effect_id"], "compressor");
    assert_gr(row, &dry, &group);
}

#[path = "batch4/mix_v025.rs"]
mod mix_v025;
