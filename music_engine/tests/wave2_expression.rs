mod support;
use midly::{Format, MetaMessage, MidiMessage, Smf, Timing, TrackEventKind};
use serde_json::json;
use std::{fs, path::Path};
use support::*;
fn samples(p: &Path) -> Vec<f32> {
    hound::WavReader::open(p)
        .unwrap()
        .samples::<f32>()
        .map(Result::unwrap)
        .collect()
}
#[test]
fn effect_order_bypass_and_master_stem_ownership() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let id = c.track("audio");
    wav(&d.path().join("tone.wav"), 48000, 32, true, 2);
    c.ok(json!({"op":"audio_import","track_id":id,"path":"tone.wav"}));
    for effect in ["reverb", "compressor", "eq"] {
        let r = c.ok(json!({"op":"effect_attach","track_id":id,"effect_id":effect}));
        assert_eq!(r["effect"]["effect_id"], effect);
        assert!(r["effect"]["parameters"].is_object());
    }
    let before = c.ok(json!({"op":"inspect"}));
    assert_eq!(c.call(json!({"op":"effect_set","track_id":id,"effect_id":"reverb","parameter":"room_size","value":0.49}))["error_code"],"effect_parameter_range");
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
    for (effect, key, min, max) in [
        ("eq", "low_gain", -20., 20.),
        ("eq", "master_gain", -20., 20.),
        ("reverb", "room_size", 0.5, 1.),
        ("reverb", "blend", 0., 1.),
        ("comp", "attack", 0.1, 100.),
        ("comp", "release", 1., 2000.),
        ("comp", "threshold", -60., 0.),
        ("comp", "ratio", 1., 20.),
        ("comp", "makeup", 0., 30.),
        ("eq", "enable", 0., 1.),
    ] {
        for value in [min, max] {
            c.ok(json!({"op":"effect_set","track_id":id,"effect_id":effect,"parameter":key,"value":value}));
        }
        for value in [min - 0.001, max + 0.001] {
            assert_eq!(c.call(json!({"op":"effect_set","track_id":id,"effect_id":effect,"parameter":key,"value":value}))["error_code"],"effect_parameter_range");
        }
    }
    for effect in ["reverb", "comp", "eq"] {
        c.ok(json!({"op":"effect_set","track_id":id,"effect_id":effect,"bypassed":true}));
    }
    c.ok(json!({"op":"effect_attach","track_id":"master_bus","effect_id":"eq","parameters":{"master_gain":-6.}}));
    c.ok(json!({"op":"render_bundle","out_dir":"out","track_ids":"all","end_samples":24000}));
    let dry = samples(&d.path().join("tone.wav"));
    let stem = samples(&d.path().join(format!("out/{id}.wav")));
    let master = samples(&d.path().join("out/master.wav"));
    for (a, b) in dry.iter().zip(&stem) {
        assert!((a - b).abs() < 1e-7);
    }
    for (a, b) in stem.iter().zip(&master) {
        assert!((a * 10f32.powf(-6. / 20.) - b).abs() < 1e-6);
    }
    let effects = c.ok(json!({"op":"effect_query","track_id":id}));
    assert_eq!(effects["effects"][0]["effect_id"], "reverb");
    assert_eq!(effects["effects"][1]["effect_id"], "compressor");
    assert_eq!(effects["effects"][2]["effect_id"], "eq");
    c.ok(json!({"op":"save"}));
    c.ok(json!({"op":"reopen"}));
    assert_eq!(c.ok(json!({"op":"effect_query","track_id":id})), effects);
    c.ok(json!({"op":"effect_remove","track_id":id,"effect_id":"comp"}));
    assert_eq!(
        c.ok(json!({"op":"effect_query","track_id":id}))["effects"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}
#[test]
fn timeline_maps_validate_integrate_and_render_exact_lengths() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    c.ok(json!({"op":"timeline_set","tempo_map":[{"beat":0.,"bpm":120.,"curve":"linear"},{"beat":8.,"bpm":60.}],"meter_map":[{"beat":0.,"numerator":3,"denominator":4},{"beat":6.,"numerator":4,"denominator":4}]}));
    let r = c.ok(json!({"op":"render_bundle","out_dir":"out","start_beat":0.,"end_beat":8.}));
    assert_eq!(
        r["content_samples"],
        (8. * 2f64.ln() * 48000.).round() as u64
    );
    assert_eq!(r["master"]["metrics"]["silent"], true);
    let before = c.ok(json!({"op":"timeline_get"}));
    for points in [
        json!([{"beat":1.,"bpm":120.}]),
        json!([{"beat":0.,"bpm":120.},{"beat":0.,"bpm":80.}]),
        json!([{"beat":0.,"bpm":0.}]),
        json!([{"beat":0.,"bpm":120.,"curve":"cubic"}]),
    ] {
        assert_eq!(
            c.call(json!({"op":"timeline_set","tempo_map":points}))["status"],
            "failed"
        );
        assert_eq!(c.ok(json!({"op":"timeline_get"})), before);
    }
    c.ok(json!({"op":"timeline_set","bpm":96,"meter":"6/8","tempo_map":[],"meter_map":[]}));
    assert!(c
        .ok(json!({"op":"timeline_get"}))
        .get("tempo_map")
        .is_none());
}
#[test]
fn gain_pan_automation_is_sample_precise_and_invalid_apply_is_atomic() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let mut w = hound::WavWriter::create(
        d.path().join("constant.wav"),
        hound::WavSpec {
            channels: 2,
            sample_rate: 48000,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    for _ in 0..12000 {
        w.write_sample(0.1f32).unwrap();
        w.write_sample(0.1f32).unwrap();
    }
    w.finalize().unwrap();
    let id = c.track("audio");
    c.ok(json!({"op":"audio_import","track_id":id,"path":"constant.wav"}));
    c.ok(json!({"op":"project_apply","mode":"merge","project":{"tracks":[{"track_id":id,"automation":[{"parameter":"gain_db","points":[{"beat":0.,"value":-20.},{"beat":0.5,"value":0.}]},{"parameter":"pan","points":[{"beat":0.,"value":-1.},{"beat":0.5,"value":1.}]}]}]}}));
    c.ok(json!({"op":"export_stem","track_id":id,"path":"out.wav","end_samples":12000}));
    let s = samples(&d.path().join("out.wav"));
    for i in [0, 1, 31, 32, 63, 64, 6013, 11999] {
        let beat = i as f64 / 24000.;
        let gain = 10f64.powf((-20. + beat * 40.) / 20.);
        let pan = -1. + beat * 4.;
        assert!((s[i * 2] as f64 - 0.1 * gain * (1. - pan.max(0.))).abs() < 1e-7);
        assert!((s[i * 2 + 1] as f64 - 0.1 * gain * (1. + pan.min(0.))).abs() < 1e-7);
    }
    let before = c.ok(json!({"op":"inspect"}));
    assert_eq!(c.call(json!({"op":"project_apply","mode":"merge","project":{"tracks":[{"track_id":id,"automation":[{"parameter":"pan","points":[{"beat":1.,"value":0.},{"beat":0.,"value":0.}]}]}]}}))["status"],"failed");
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
}
#[test]
fn smf1_roundtrip_tempo_meter_tracks_banks_notes_cc_and_deterministic_order() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let doc = json!({"timeline":{"tempo_map":[{"beat":0.,"bpm":120.,"curve":"linear"},{"beat":2.,"bpm":60.}],"meter_map":[{"beat":0.,"numerator":3,"denominator":4},{"beat":2.,"numerator":6,"denominator":8}]},"tracks":[{"track_id":"piano","name":"Piano","sound":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"},"notes":[note(60,0.,1.),note(60,1.,1.)],"cc":[cc(64,1.,127)],"automation":[{"parameter":"cc","controller":11,"points":[{"beat":0.,"value":40.},{"beat":2.,"value":100.}]}]},{"track_id":"drums","sound":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.drums_standard"},"notes":[note(36,0.,0.25)]}]});
    c.ok(json!({"op":"project_apply","project":doc}));
    c.ok(json!({"op":"export_midi","path":"a.mid"}));
    c.ok(json!({"op":"export_midi","path":"b.mid"}));
    let bytes = fs::read(d.path().join("a.mid")).unwrap();
    assert_eq!(bytes, fs::read(d.path().join("b.mid")).unwrap());
    let smf = Smf::parse(&bytes).unwrap();
    assert_eq!(smf.header.format, Format::Parallel);
    assert_eq!(smf.header.timing, Timing::Metrical(480.into()));
    assert_eq!(smf.tracks.len(), 3);
    let conductor = &smf.tracks[0];
    assert_eq!(
        conductor
            .iter()
            .filter(|e| matches!(e.kind, TrackEventKind::Meta(MetaMessage::Tempo(_))))
            .count(),
        17
    );
    assert_eq!(
        conductor
            .iter()
            .filter(|e| matches!(e.kind, TrackEventKind::Meta(MetaMessage::TimeSignature(..))))
            .count(),
        2
    );
    let tempos: Vec<_> = conductor
        .iter()
        .filter_map(|e| {
            if let TrackEventKind::Meta(MetaMessage::Tempo(v)) = e.kind {
                Some(v.as_int())
            } else {
                None
            }
        })
        .collect();
    assert_eq!(tempos[0], 500000);
    assert_eq!(*tempos.last().unwrap(), 1000000);
    let mut tick = 0;
    let mut at480 = vec![];
    for e in &smf.tracks[1] {
        tick += e.delta.as_int();
        if tick == 480 {
            at480.push(e.kind);
        }
    }
    assert!(matches!(
        at480[0],
        TrackEventKind::Midi {
            message: MidiMessage::NoteOff { .. },
            ..
        }
    ));
    assert!(matches!(
        at480.last().unwrap(),
        TrackEventKind::Midi {
            message: MidiMessage::NoteOn { .. },
            ..
        }
    ));
    assert!(
        smf.tracks[1]
            .iter()
            .filter(|e| matches!(
                e.kind,
                TrackEventKind::Midi {
                    message: MidiMessage::Controller { .. },
                    ..
                }
            ))
            .count()
            > 50
    );
    assert!(smf.tracks[2].iter().any(|e|matches!(e.kind,TrackEventKind::Midi{channel,message:MidiMessage::NoteOn{..}} if channel.as_int()==9)));
    let before = bytes;
    c.ok(json!({"op":"project_apply","mode":"merge","project":{"tracks":[{"track_id":"piano","notes":[note(60,0.,0.00001)]}]}}));
    assert_eq!(
        c.call(json!({"op":"export_midi","path":"a.mid"}))["status"],
        "failed"
    );
    assert_eq!(fs::read(d.path().join("a.mid")).unwrap(), before);
    assert!(!fs::read_dir(d.path()).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .ends_with(".tmp")));
}
#[test]
fn subframe_sf2_notes_release_like_one_frame_notes() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let flute = |id: &str, length| {
        json!({"track_id":id,"sound":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.flute"},
               "notes":[note(69,0.,length)]})
    };
    for schema in ["1.0", "2.0"] {
        // At 120 BPM and 48 kHz the first length rounds to zero frames.
        c.ok(json!({"op":"project_apply","project":{
            "schema_version":schema,"sample_rate":48000,"timeline":{"bpm":120},
            "tracks":[flute("short",0.00001),flute("single",1. / 24000.),flute("held",2.)]
        }}));
        c.ok(json!({"op":"render_bundle","out_dir":"out","track_ids":"all","end_samples":48000}));
        let short = samples(&d.path().join("out/short.wav"));
        let single = samples(&d.path().join("out/single.wav"));
        let held = samples(&d.path().join("out/held.wav"));
        assert!(short.iter().any(|v| *v != 0.));
        assert!(short == single, "subframe note differs in schema {schema}");
        let tail = 36_000 * 2;
        assert!(held[tail..].iter().any(|v| v.abs() > 1e-4));
        assert!(short[tail..].iter().all(|v| v.abs() < 1e-6));
    }
}

#[test]
fn preview_custom_phrase_metrics_and_legacy_probe() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    let r=c.ok(json!({"op":"sound_preview","sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","path":"custom.wav","bpm":60,"tail_seconds":0.25,"notes":[note(69,0.,0.5)]}));
    assert_eq!(r["frames"], 36000);
    let m = &r["metrics"];
    for k in [
        "peak_dbfs",
        "rms_dbfs",
        "active_ratio",
        "clipping",
        "suggested_gain_db",
    ] {
        assert!(!m[k].is_null());
    }
    assert_eq!(m["silent"], false);
    assert!(m["peak_dbfs"].as_f64().unwrap() > -60.);
    assert_eq!(c.call(json!({"op":"sound_preview","sound_id":"sf2.fluidr3_gm","path":"bad.wav","bpm":0,"notes":[]}))["status"],"failed");
    assert!(!d.path().join("bad.wav").exists());
    c.ok(json!({"op":"sound_preview","sound_id":"sf2.fluidr3_gm","path":"legacy.wav","duration_seconds":0.5}));
    assert_eq!(
        hound::WavReader::open(d.path().join("legacy.wav"))
            .unwrap()
            .duration(),
        24000
    );
}

#[test]
fn same_tick_tempo_last_value_and_bank_cc_precede_program() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    c.ok(json!({"op":"project_apply","project":{"timeline":{"tempo_map":[{"beat":0.,"bpm":60.},{"beat":0.0001,"bpm":120.}]},"tracks":[{"track_id":"t","sound":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"},"cc":[cc(0,0.,1)],"automation":[{"parameter":"cc","controller":32,"points":[{"beat":0.,"value":8.}]}]}]}}));
    c.ok(json!({"op":"export_midi","path":"tick.mid"}));
    let bytes = fs::read(d.path().join("tick.mid")).unwrap();
    let smf = Smf::parse(&bytes).unwrap();
    let tempos: Vec<_> = smf.tracks[0]
        .iter()
        .filter_map(|e| {
            if let TrackEventKind::Meta(MetaMessage::Tempo(v)) = e.kind {
                Some(v.as_int())
            } else {
                None
            }
        })
        .collect();
    assert_eq!(tempos, vec![1000000, 500000]);
    let mut program = false;
    let mut banks = 0;
    for e in &smf.tracks[1] {
        if let TrackEventKind::Midi { message, .. } = e.kind {
            match message {
                MidiMessage::ProgramChange { .. } => program = true,
                MidiMessage::Controller { controller, .. }
                    if matches!(controller.as_int(), 0 | 32) =>
                {
                    assert!(!program);
                    banks += 1;
                }
                _ => {}
            }
        }
    }
    assert_eq!(banks, 4);
}

#[test]
fn master_reverb_keeps_preroll_in_cropped_exports() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let id = c.track("audio");
    wav(&d.path().join("tone.wav"), 48000, 32, true, 2);
    c.ok(json!({"op":"audio_import","track_id":id,"path":"tone.wav"}));
    c.ok(json!({"op":"effect_attach","track_id":"master","effect_id":"reverb","parameters":{"blend":0.5,"room_size":0.8}}));
    c.ok(json!({"op":"export_wav","path":"full.wav","end_samples":48000}));
    c.ok(json!({"op":"export_wav","path":"crop.wav","start_samples":12000,"end_samples":48000}));
    let full = samples(&d.path().join("full.wav"));
    let crop = samples(&d.path().join("crop.wav"));
    assert_eq!(full[24000..], crop);
    assert!(crop[24000..].iter().any(|v| v.abs() > 1e-5));
}
#[test]
fn all_public_effect_boundaries_match_the_protocol() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let effects: [(_, &[_]); 3] = [
        (
            "eq",
            &[
                ("hp_freq", 0., 2000., 0.),
                ("lp_freq", 0., 20000., 0.),
                ("low_gain", -20., 20., 0.),
                ("band1_gain", -20., 20., 0.),
                ("band2_gain", -20., 20., 0.),
                ("band3_gain", -20., 20., 0.),
                ("band4_gain", -20., 20., 0.),
                ("high_gain", -20., 20., 0.),
                ("master_gain", -20., 20., 0.),
                ("enable", 0., 1., 1.),
            ],
        ),
        (
            "reverb",
            &[
                ("damping", 0., 1., 0.45),
                ("pre_delay_ms", 0., 100., 0.),
                ("blend", 0., 1., 0.3),
                ("room_size", 0.5, 1., 0.5),
                ("enable", 0., 1., 1.),
            ],
        ),
        (
            "compressor",
            &[
                ("attack", 0.1, 100., 10.),
                ("release", 1., 2000., 80.),
                ("ratio", 1., 20., 4.),
                ("threshold", -60., 0., 0.),
                ("makeup", 0., 30., 0.),
                ("enable", 0., 1., 1.),
            ],
        ),
    ];
    for (effect, parameters) in effects {
        let r = c.ok(json!({"op":"effect_attach","track_id":"master","effect_id":effect}));
        assert_eq!(
            r["effect"]["parameters"].as_object().unwrap().len(),
            parameters.len()
        );
        for &(public, lo, hi, default) in parameters {
            assert_eq!(r["effect"]["parameters"][public].as_f64(), Some(default));
            for value in [lo, hi] {
                c.ok(json!({"op":"effect_set","track_id":"master","effect_id":effect,"parameter":public,"value":value}));
            }
            for value in [lo - 1e-5, hi + 1e-5] {
                assert_eq!(c.call(json!({"op":"effect_set","track_id":"master","effect_id":effect,"parameter":public,"value":value}))["error_code"],"effect_parameter_range");
            }
        }
    }
}

#[test]
fn exported_tracks_have_independent_channels_for_notes_controllers_and_programs() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let mut tracks = vec![];
    for i in 0..17 {
        let kit = i == 16;
        let preset = if kit {
            "gm.drums_standard"
        } else if i == 1 {
            "gm.flute"
        } else {
            "gm.piano"
        };
        tracks.push(json!({"track_id":format!("t{i}"), "sound":{"sound_id":"sf2.fluidr3_gm","preset_id":preset},
            "notes":[note(60,0.,1.)],"cc":[cc(11,0.,90)],
            "automation":[{"parameter":"cc","channel":if kit {9} else {0},"controller":1,"points":[{"beat":0.,"value":8.}]}]}));
    }
    c.ok(json!({"op":"project_apply","project":{"tracks":tracks}}));
    c.ok(json!({"op":"export_midi","path":"tracks.mid"}));
    let bytes = fs::read(d.path().join("tracks.mid")).unwrap();
    let smf = Smf::parse(&bytes).unwrap();
    let mut assigned = std::collections::HashSet::new();
    for (i, track) in smf.tracks.iter().skip(1).enumerate() {
        let mut port = 0;
        let mut channels = std::collections::BTreeSet::new();
        for e in track {
            match e.kind {
                TrackEventKind::Meta(MetaMessage::MidiPort(p)) => port = p.as_int(),
                TrackEventKind::Midi { channel, .. } => {
                    channels.insert(channel.as_int());
                }
                _ => {}
            }
        }
        assert_eq!(channels.len(), 1);
        let channel = *channels.first().unwrap();
        assert_eq!(channel == 9, i == 16);
        assert!(assigned.insert((port, channel)));
    }
}

#[test]
fn timeline_maps_preserve_and_validate_explicit_updates() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let tempo = json!([{"beat":0,"bpm":120,"curve":"linear"},{"beat":4,"bpm":90}]);
    let meter =
        json!([{"beat":0,"numerator":4,"denominator":4},{"beat":8,"numerator":3,"denominator":4}]);
    let before = c.ok(json!({"op":"timeline_set","bpm":120,"tempo_map":tempo,"meter_map":meter}));
    let preserved = c.ok(json!({"op":"timeline_set","bpm":120,"numerator":4,"denominator":4}));
    assert_eq!(preserved, before);
    let invalid = c.call(json!({"op":"timeline_set","bpm":90,"tempo_map":tempo}));
    assert_eq!(invalid["status"], "failed");
    assert_eq!(c.ok(json!({"op":"timeline_get"})), before);
    let clear = c.ok(json!({"op":"timeline_set","tempo_map":[],"meter_map":[]}));
    assert!(clear.get("tempo_map").is_none());
    assert!(clear.get("meter_map").is_none());
    c.ok(json!({"op":"track_create"}));
    for patch in [
        json!({"op":"timeline_set","tempo_map":[]}),
        json!({"op":"timeline_set","meter_map":meter}),
    ] {
        assert_eq!(c.call(patch)["status"], "failed");
    }
}

#[test]
fn mix_automation_lane_patches_are_revision_bound_and_atomic() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let track = c.ok(json!({"op":"track_create"}))["track_id"].clone();
    let revision = c.ok(json!({"op":"session_summary"}))["revision"]
        .as_u64()
        .unwrap();
    let gain = json!({"parameter":"gain_db","points":[{"beat":2,"value":-12}]});
    let pan = json!({"parameter":"pan","points":[{"beat":0,"value":0.5}]});
    let cc = |channel| json!({"parameter":"cc","controller":11,"channel":channel,"points":[{"beat":0,"value":90}]});
    c.ok(json!({"op":"mix_set","track_id":track,"expected_revision":revision,"automation":[gain,pan,cc(0),cc(1)]}));
    let clear_gain = json!({"parameter":"gain_db","points":[]});
    let clear_cc = json!({"parameter":"cc","controller":11,"channel":1,"points":[]});
    assert_eq!(c.call(json!({"op":"mix_set","track_id":track,"expected_revision":revision,"automation":[clear_gain]}))["status"], "failed");
    let invalid_pan = json!({"parameter":"pan","points":[{"beat":0,"value":2}]});
    assert_eq!(c.call(json!({"op":"mix_set","track_id":track,"expected_revision":revision+1,"automation":[clear_gain,invalid_pan]}))["status"], "failed");
    let before = c.ok(json!({"op":"inspect"}));
    assert_eq!(
        before["tracks"][0]["automation"].as_array().unwrap().len(),
        4
    );
    c.ok(json!({"op":"mix_set","track_id":track,"expected_revision":revision+1,"automation":[clear_gain,clear_cc]}));
    let after = c.ok(json!({"op":"inspect"}));
    assert_eq!(
        after["tracks"][0]["automation_summary"]["active_parameters"],
        json!(["pan", "cc"])
    );
    assert_eq!(after["tracks"][0]["automation"][1]["channel"], 0);
}
