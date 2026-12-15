mod support;
use serde_json::json;
use std::fs;
use support::*;
#[test]
fn wav_all_formats_resampling_flac_and_caller_owned_integrity() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let id = c.track("audio");
    for (rate, bits, float, ch) in [
        (44100, 16, false, 1),
        (96000, 24, false, 2),
        (48000, 32, false, 2),
        (48000, 32, true, 1),
    ] {
        let name = format!("{rate}-{bits}-{float}.wav");
        wav(&d.path().join(&name), rate, bits, float, ch);
        let a = c.ok(json!({"op":"audio_import","track_id":id,"path":name,"position_samples":0}));
        assert_eq!(a["length_samples"], 12000);
        assert!(d.path().join(&name).exists());
    }
    flac(&d.path().join("input.flac"));
    let r = c.ok(json!({"op":"audio_import","track_id":id,"path":"input.flac"}));
    assert_eq!(r["length_samples"], 12000);
    assert!(!d.path().join("project/audiofiles").exists());
    let source = fs::read(d.path().join("44100-16-false.wav")).unwrap();
    c.ok(json!({"op":"save"}));
    c.ok(json!({"op":"close"}));
    c.ok(json!({"op":"open","path":"project"}));
    fs::write(d.path().join("44100-16-false.wav"), b"changed").unwrap();
    let before = c.ok(json!({"op":"inspect"}));
    let r = c.call(
        json!({"op":"export_wav","path":"failure.wav","start_samples":0,"end_samples":24000}),
    );
    assert_eq!(r["error_code"], "audio_source_changed");
    assert!(!d.path().join("failure.wav").exists());
    c.ok(json!({"op":"close"}));
    assert_eq!(
        c.call(json!({"op":"open","path":"project"}))["error_code"],
        "audio_source_changed"
    );
    fs::write(d.path().join("44100-16-false.wav"), source).unwrap();
    c.ok(json!({"op":"open","path":"project"}));
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
    fs::remove_file(d.path().join("44100-16-false.wav")).unwrap();
    assert_eq!(
        c.call(json!({"op":"export_wav","path":"failure.wav"}))["error_code"],
        "audio_source_missing"
    );
}
#[test]
fn audio_crop_move_delete_and_float_nonfinite_protection() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let id = c.track("audio");
    let mut w = hound::WavWriter::create(
        d.path().join("bad.wav"),
        hound::WavSpec {
            channels: 1,
            sample_rate: 48000,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    for x in [f32::NAN, f32::INFINITY, -f32::INFINITY, 0.2] {
        w.write_sample(x).unwrap()
    }
    w.finalize().unwrap();
    let a = c.ok(json!({"op":"audio_import","track_id":id,"path":"bad.wav","position_samples":10}));
    let region = a["region_id"].clone();
    c.ok(json!({"op":"audio_move","track_id":id,"region_id":region,"position_samples":20}));
    let r=c.ok(json!({"op":"audio_crop","track_id":id,"region_id":region,"start_samples":22,"length_samples":2}));
    assert_eq!(r["position_samples"], 22);
    assert_eq!(r["length_samples"], 2);
    c.ok(json!({"op":"export_wav","path":"out.wav","start_samples":0,"end_samples":30}));
    let mut reader = hound::WavReader::open(d.path().join("out.wav")).unwrap();
    let samples: Vec<f32> = reader.samples::<f32>().map(Result::unwrap).collect();
    assert!(samples.iter().all(|x| x.is_finite()));
    assert_eq!(samples[46], 0.2);
    assert_eq!(samples[47], 0.2);
    c.ok(json!({"op":"audio_delete","track_id":id,"region_id":region}));
    assert_eq!(
        c.ok(json!({"op":"audio_query","track_id":id}))["regions"],
        json!([])
    );
    assert!(d.path().join("bad.wav").exists());
}
#[test]
fn dry_exports_exact_frames_tail_master_aliases_stems_and_no_solo_side_effects() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let id = c.track("midi");
    c.bind(&id, "gm.piano");
    c.ok(json!({"op":"midi_edit","track_id":id,"notes":[note(60,0.25,1.)]}));
    let before = c.ok(json!({"op":"inspect"}));
    for (op, target) in [
        ("export_wav", None),
        ("render_wav", None),
        ("export_stem", Some(id.as_str())),
        ("export_stem", Some("master")),
        ("export_stem", Some("master_bus")),
    ] {
        let mut q = json!({"op":op,"path":"out.wav","start_samples":6000,"end_samples":96000});
        if let Some(t) = target {
            q["track_id"] = json!(t);
        }
        let r = c.ok(q);
        assert_eq!(r["content_samples"], 90000);
        assert_eq!(r["tail_samples"], 0);
        let mut w = hound::WavReader::open(d.path().join("out.wav")).unwrap();
        assert_eq!(w.duration(), 90000);
        assert!(w
            .samples::<f32>()
            .map(Result::unwrap)
            .any(|v| v.abs() > 0.001));
    }
    let r=c.ok(json!({"op":"export_wav","path":"tail.wav","start_samples":0,"end_samples":48000,"tail_seconds":0.25}));
    assert_eq!(r["content_samples"], 48000);
    assert_eq!(r["tail_samples"], 12000);
    assert_eq!(
        hound::WavReader::open(d.path().join("tail.wav"))
            .unwrap()
            .duration(),
        60000
    );
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
    assert_eq!(
        c.call(
            json!({"op":"export_stem","track_id":"missing","path":"never.wav","end_samples":48000})
        )["error_code"],
        "track_missing"
    );
    assert!(!d.path().join("never.wav").exists());
}
#[test]
fn preview_is_real_repeatable_and_absolute_paths_are_redacted() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    for preset in ["gm.piano", "gm.flute", "gm.drums_standard"] {
        let path = d.path().join("probe.wav");
        let req = json!({"op":"sound_preview","sound_id":"sf2.fluidr3_gm","preset_id":preset,"path":path,"duration_seconds":0.5});
        let r = c.ok(req.clone());
        assert_eq!(r["frames"], 24000);
        assert_eq!(r["non_silent"], true);
        assert!(r["peak"].as_f64().unwrap() > 0.001);
        assert!(!r.to_string().contains("/tmp/"));
        assert_eq!(r["artifact"], "probe.wav");
        let bytes = fs::read(&path).unwrap();
        c.ok(req);
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
}

#[test]
fn selected_exports_preserve_global_solo_and_ignore_track_mix_for_stems() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::with_env(d.path(), &[("HME_EXPORT_CANCEL_DIR", ".tmp")]);
    c.create();
    let lead = c.track("midi");
    let other = c.track("midi");
    let audio = c.track("audio");
    c.bind(&lead, "gm.piano");
    c.ok(json!({"op":"midi_edit","track_id":lead,"notes":[note(60,0.,1.)]}));
    c.ok(json!({"op":"midi_edit","track_id":other,"notes":[note(64,0.,1.)]}));
    c.ok(json!({"op":"mix_set","track_id":audio,"solo":true}));
    let original = c.ok(json!({"op":"inspect"}));
    let wav = |c: &mut Client, start, end| {
        c.ok(json!({
        "op":"export_wav","path":"out.wav","track_ids":[lead],"start_samples":start,"end_samples":end
    }))
    };
    let silent = || {
        hound::WavReader::open(d.path().join("out.wav"))
            .unwrap()
            .samples::<f32>()
            .all(|v| v.unwrap() == 0.)
    };
    assert_eq!(wav(&mut c, 0, 4800)["effective_track_count"], 0);
    assert!(silent());
    c.ok(json!({"op":"export_stem","path":"out.wav","track_id":lead,"end_samples":4800}));
    assert!(!silent());
    assert_eq!(c.ok(json!({"op":"inspect"})), original);

    c.ok(json!({"op":"mix_set","track_id":audio,"solo":false}));
    c.ok(json!({"op":"mix_set","track_id":lead,"mute":true}));
    c.ok(json!({"op":"mix_set","track_id":other,"mute":true}));
    c.ok(json!({"op":"mix_set","track_id":audio,"mute":true}));
    assert_eq!(wav(&mut c, 0, 4800)["effective_track_count"], 0);
    assert!(silent());
    c.ok(json!({"op":"mix_set","track_id":lead,"mute":false}));
    assert_eq!(wav(&mut c, 240000, 244800)["effective_track_count"], 1);
    assert!(silent());
    c.ok(json!({"op":"mix_set","track_id":"master","mute":true}));
    assert_eq!(wav(&mut c, 0, 4800)["effective_track_count"], 0);
    assert!(silent());
    c.ok(json!({"op":"mix_set","track_id":other,"mute":false}));
    assert_eq!(
        c.ok(json!({"op":"export_wav","path":"out.wav","track_ids":[other],"end_samples":4800}))
            ["effective_track_count"],
        0
    );
    assert!(silent());

    let midi =
        |c: &mut Client, ids| c.call(json!({"op":"export_midi","path":"out.mid","track_ids":ids}));
    assert_eq!(
        midi(&mut c, json!([&audio]))["error_code"],
        "export_no_midi_tracks"
    );
    assert_eq!(
        midi(&mut c, json!([&other]))["error_code"],
        "instrument_missing"
    );
    assert_eq!(midi(&mut c, json!([&lead, &audio]))["result"]["tracks"], 2);
    for ids in [
        json!([]),
        json!([&lead, &lead]),
        json!([""]),
        json!([null]),
        json!(null),
    ] {
        assert_eq!(midi(&mut c, ids)["error_code"], "invalid_track_ids");
    }
    assert_eq!(
        midi(&mut c, json!(["unknown"]))["error_code"],
        "track_missing"
    );

    let job = "0e64242a-7b6e-47cf-8c23-c2712dd2bf42";
    fs::create_dir(d.path().join(".tmp")).unwrap();
    fs::write(d.path().join(".tmp").join(job), "").unwrap();
    assert_eq!(
        c.call(
            json!({"op":"export_wav","path":"official.wav","export_job_id":job,
        "track_ids":[lead],"end_samples":4800})
        )["error_code"],
        "render_cancelled"
    );
    assert!(!d.path().join("official.wav").exists());
}
