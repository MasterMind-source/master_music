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
    assert_eq!(
        patch(
            &mut c,
            json!({"sidechains":[{"source_id":key,"target_id":target}]})
        )["status"],
        "succeeded"
    );
    let ducked = render(&mut c);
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
