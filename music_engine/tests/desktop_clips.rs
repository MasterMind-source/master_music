mod support;
use serde_json::json;
use std::fs;
use support::*;

#[test]
fn migrate_move_crop_and_reopen_without_losing_source_identity() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let t = c.track("midi");
    c.bind(&t, "gm.piano");
    c.ok(json!({"op":"midi_edit","track_id":t,"notes":[note(60,0.,4.),note(60,0.,4.)],"cc":[cc(64,0.,127),cc(64,3.,0)]}));
    let file = dir.path().join("project/project.mproj.json");
    let old = fs::read(&file).unwrap();
    let a = c.ok(json!({"op":"clip_create","track_id":t,"start":12,"length":4}));
    assert_eq!(
        old,
        fs::read(dir.path().join("project/project.before-clips.json")).unwrap()
    );
    let initial = c.ok(json!({"op":"clip_query","track_id":t}));
    assert_eq!(initial["clips"].as_array().unwrap().len(), 2);
    let original = &initial["clips"][0];
    let changed=c.ok(json!({"op":"clip_place","track_id":t,"clip_id":original["clip_id"],"start":4,"length":2,"source_offset":1}));
    assert_eq!(changed["clip_id"], original["clip_id"]);
    let query = c.ok(json!({"op":"midi_query","track_id":t}));
    assert_ne!(query["notes"][0]["note_id"], query["notes"][1]["note_id"]);
    assert_eq!(query["notes"][0]["start"], 4.);
    assert_eq!(query["notes"][0]["length"], 2.);
    assert_eq!(query["cc"][0]["beat"], 4.);
    assert_eq!(query["cc"][1]["beat"], 6.);
    c.ok(json!({"op":"save"}));
    c.ok(json!({"op":"reopen"}));
    let after = c.ok(json!({"op":"clip_query","track_id":t}));
    assert_eq!(after["clips"][0]["notes"], original["notes"]);
    assert_eq!(after["clips"][1]["clip_id"], a["clip_id"]);
    c.ok(json!({"op":"export_midi","path":"out.mid"}));
    let bytes = fs::read(dir.path().join("out.mid")).unwrap();
    let smf = midly::Smf::parse(&bytes).unwrap();
    let mut at = 0;
    let mut ons = vec![];
    for e in &smf.tracks[1] {
        at += e.delta.as_int();
        if matches!(
            e.kind,
            midly::TrackEventKind::Midi {
                message: midly::MidiMessage::NoteOn { .. },
                ..
            }
        ) {
            ons.push(at);
        }
    }
    assert_eq!(ons, vec![1920, 1920]);
}

#[test]
fn transactions_are_atomic_versioned_and_do_not_overwrite_other_writers() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let t = c.track("midi");
    let revision = c.ok(json!({"op":"session_summary"}))["revision"]
        .as_u64()
        .unwrap();
    let apply = json!({"request_id":"immutable-op","op":"desktop_edit","action":"apply","track_id":t,"expected_revision":revision,
        "steps":[{"op":"clip_create","start":32,"length":16}]});
    let first = c.raw(apply.clone());
    assert_eq!(first["status"], "succeeded");
    assert_eq!(first, c.raw(apply));
    let id = &first["result"]["steps"][0]["clip_id"];
    let edit = |action: &str, rev: u64, steps: serde_json::Value| json!({"op":"desktop_edit","track_id":t,"action":action,"expected_revision":rev,"steps":steps});
    assert_eq!(
        c.call(edit("undo", revision, json!([])))["error_code"],
        "stale_expected_revision"
    );
    let notes = json!({"op":"clip_notes","clip_id":id,"notes":[{"pitch":62,"start":0,"length":4,"velocity":68},{"pitch":65,"start":0,"length":4,"velocity":76},{"pitch":69,"start":0,"length":4,"velocity":82}]});
    let failed = c.call(edit(
        "apply",
        revision + 1,
        json!([notes,{"op":"clip_split","clip_id":id,"start":12}]),
    ));
    assert_eq!(failed["error_code"], "invalid_split");
    assert_eq!(
        c.ok(json!({"op":"midi_query","track_id":t}))["notes"],
        json!([])
    );
    c.ok(edit("apply", revision + 1, json!([notes])));
    c.ok(edit(
        "apply",
        revision + 2,
        json!([{"op":"clip_split","clip_id":id,"start":34}]),
    ));
    let split = c.ok(json!({"op":"midi_query","track_id":t}));
    assert_eq!(split["notes"].as_array().unwrap().len(), 6);
    c.ok(edit("undo", revision + 3, json!([])));
    assert_eq!(
        c.ok(json!({"op":"midi_query","track_id":t}))["notes"][0]["length"],
        4.
    );
    c.ok(edit("redo", revision + 4, json!([])));
    c.ok(json!({"op":"track_rename","track_id":t,"name":"external"}));
    assert_eq!(
        c.call(edit("undo", revision + 6, json!([])))["error_code"],
        "edit_conflict"
    );
}

#[test]
fn clip_audio_and_midi_follow_the_project_tempo_and_meter() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    c.ok(json!({"op":"timeline_set","tempo_map":[{"beat":0,"bpm":120},{"beat":3,"bpm":60}],"meter_map":[{"beat":0,"numerator":3,"denominator":4},{"beat":3,"numerator":4,"denominator":4}]}));
    let t = c.track("midi");
    c.bind(&t, "gm.piano");
    let clip = c.ok(json!({"op":"clip_create","track_id":t,"start":3,"length":4}));
    let rev = c.ok(json!({"op":"session_summary"}))["revision"].clone();
    c.ok(
        json!({"op":"desktop_edit","action":"apply","track_id":t,"expected_revision":rev,
        "steps":[{"op":"clip_notes","clip_id":clip["clip_id"],"notes":[note(62,0.,2.)]}]}),
    );
    c.ok(json!({"op":"export_wav","path":"song.wav","start_beat":0,"end_beat":7}));
    let wav = hound::WavReader::open(dir.path().join("song.wav")).unwrap();
    assert_eq!(wav.duration(), 264000);
    let samples: Vec<f32> = wav.into_samples().map(Result::unwrap).collect();
    assert!(samples[..72000 * 2].iter().all(|v| v.abs() < 0.0001));
    assert!(samples[72000 * 2..].iter().any(|v| v.abs() > 0.001));
}

#[test]
fn legacy_view_is_read_only_and_converts_on_first_edit() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let t = c.track("midi");
    c.ok(json!({"op":"midi_edit","track_id":t,"notes":[note(62,0.,1.)]}));
    let file = dir.path().join("project/project.mproj.json");
    let before = fs::read(&file).unwrap();
    let view = c.ok(json!({"op":"clip_query","track_id":t}));
    assert_eq!(view["clips"][0]["clip_id"], "@legacy");
    assert_eq!(fs::read(&file).unwrap(), before);
    let revision = c.ok(json!({"op":"session_summary"}))["revision"].clone();
    let moved=c.ok(json!({"op":"desktop_edit","action":"apply","track_id":t,"expected_revision":revision,"steps":[{"op":"clip_place","clip_id":"@legacy","start":32}]}));
    assert_ne!(moved["steps"][0]["clip_id"], "@legacy");
    assert_eq!(
        c.ok(json!({"op":"midi_query","track_id":t}))["notes"][0]["start"],
        32.
    );
    assert_eq!(
        before,
        fs::read(dir.path().join("project/project.before-clips.json")).unwrap()
    );
}

#[test]
fn cancelled_preview_preserves_published_audio_and_other_exports() {
    let dir = tempfile::tempdir().unwrap();
    let flag = dir.path().join("cancel");
    let mut c = Client::with_env(
        dir.path(),
        &[("HME_DESKTOP_PREVIEW_CANCEL", flag.to_str().unwrap())],
    );
    c.create();
    let q = json!({"op":"export_wav","path":"desktop-preview.wav","start_beat":0,"end_beat":4});
    c.ok(q.clone());
    let before = fs::read(dir.path().join("desktop-preview.wav")).unwrap();
    fs::write(flag, b"").unwrap();
    assert_eq!(c.call(q)["error_code"], "render_cancelled");
    assert_eq!(
        before,
        fs::read(dir.path().join("desktop-preview.wav")).unwrap()
    );
    c.ok(json!({"op":"export_wav","path":"other.wav","start_beat":0,"end_beat":8}));
}

#[test]
fn sparse_dry_sf2_mix_matches_continuously_rendered_stem() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let t = c.track("midi");
    c.bind(&t, "gm.piano");
    c.ok(json!({"op":"midi_edit","track_id":t,"notes":[note(60,3.125,0.75),note(65,60.5,1.5)],"cc":[cc(64,3.5,127),cc(64,10.,0)]}));
    for (op, name) in [("export_wav", "mix.wav"), ("export_stem", "stem.wav")] {
        c.ok(json!({"op":op,"path":name,"track_id":t,"end_beat":72,"tail_seconds":1}));
    }
    assert_eq!(
        fs::read(dir.path().join("mix.wav")).unwrap(),
        fs::read(dir.path().join("stem.wav")).unwrap()
    );
}

#[test]
fn import_copy_requires_released_project_and_explicit_external_media_scope() {
    use std::process::Command;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut c = Client::new(root);
    c.create();
    let t = c.track("audio");
    let media = root.join("外部 音频");
    fs::create_dir(&media).unwrap();
    let wav_path = media.join("source.wav");
    wav(&wav_path, 48000, 16, false, 1);
    c.ok(json!({"op":"audio_import","track_id":t,"path":wav_path,"position_samples":120}));
    let source = root.join("project");
    let manifest = source.join("project.mproj.json");
    let before = fs::read(&manifest).unwrap();
    let destination = root.join("副本");
    let copy = |allow: bool| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_music-engine"));
        cmd.arg("copy-project").arg(&source).arg(&destination);
        if allow {
            cmd.arg(&media);
        }
        serde_json::from_slice::<serde_json::Value>(&cmd.output().unwrap().stdout).unwrap()
    };
    assert_eq!(copy(true)["error_code"], "ENGINE_BUSY");
    c.ok(json!({"op":"close"}));
    assert_eq!(
        copy(false)["error_code"],
        "external_media_authorization_required"
    );
    assert!(!destination.exists());
    assert_eq!(copy(true)["status"], "succeeded");
    assert_eq!(before, fs::read(&manifest).unwrap());
    let portable = root.join("portable");
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_music-engine"));
    cmd.arg("copy-project")
        .arg(&source)
        .arg(&portable)
        .arg("--relative-media");
    assert!(!cmd.status().unwrap().success());
    assert!(cmd.arg(&media).status().unwrap().success());
    let moved = root.join("已移动");
    fs::rename(portable, &moved).unwrap();
    let raw = fs::read(moved.join("project.mproj.json")).unwrap();
    let doc: serde_json::Value = serde_json::from_slice(&raw).unwrap();
    let region = &doc["tracks"][0]["audio_regions"][0];
    assert_eq!(region["source_path"], "media-1.wav");
    assert_eq!(region["source"], "media-1.wav");
    assert_eq!(
        fs::read(moved.join("media-1.wav")).unwrap(),
        fs::read(&wav_path).unwrap()
    );
    fs::remove_file(wav_path).unwrap();
    c.ok(json!({"op":"open","path":moved}));
    c.ok(json!({"op":"export_wav","path":"moved.wav","start_beat":0,"end_beat":1}));
    c.ok(json!({"op":"close"}));
    fs::write(moved.join("media-1.wav"), b"changed").unwrap();
    assert_eq!(
        c.call(json!({"op":"open","path":moved}))["error_code"],
        "audio_source_changed"
    );
    c.ok(json!({"op":"open","path":destination}));
    assert_eq!(
        c.ok(json!({"op":"audio_query","track_id":t}))["regions"][0]["position_samples"],
        120
    );
    c.ok(json!({"op":"export_wav","path":"copied.wav","start_beat":0,"end_beat":1}));
    assert_eq!(
        fs::read(root.join("moved.wav")).unwrap(),
        fs::read(root.join("copied.wav")).unwrap()
    );
}

#[test]
fn waveform_buckets_follow_the_crop_across_different_source_rates() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let t = c.track("audio");
    let path = dir.path().join("source.wav");
    let mut wav = hound::WavWriter::create(
        &path,
        hound::WavSpec {
            channels: 1,
            sample_rate: 24000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        },
    )
    .unwrap();
    for i in 0..24000 {
        wav.write_sample(if i < 12000 { 0i16 } else { 16384i16 })
            .unwrap();
    }
    wav.finalize().unwrap();
    let r = c.ok(json!({"op":"audio_import","track_id":t,"path":path}));
    let crop = |offset| json!({"op":"audio_place","region_id":r["region_id"],"position_samples":0,"offset_samples":offset,"length_samples":24000});
    for (offset, level) in [(0, 0.), (24000, 0.5)] {
        let rev = c.ok(json!({"op":"session_summary"}))["revision"].clone();
        c.ok(json!({"op":"desktop_edit","action":"apply","expected_revision":rev,"track_id":t,"steps":[crop(offset)]}));
        let peaks = c.ok(json!({"op":"audio_query","track_id":t,"waveform":true}))["regions"][0]
            ["peaks"]
            .as_array()
            .unwrap()
            .clone();
        assert!(!peaks.is_empty() && peaks.len() <= 256);
        assert!(peaks
            .iter()
            .all(|p| (p.as_f64().unwrap() - level).abs() < 0.0001));
    }
}

#[test]
fn interrupted_desktop_writer_releases_lock_and_recovers_last_acknowledged_edit() {
    let dir = tempfile::tempdir().unwrap();
    let project = "编曲 断点恢复";
    let mut writer = Client::new(dir.path());
    writer.ok(json!({"op":"create","path":project}));
    let track = writer.track("midi");
    let revision = writer.ok(json!({"op":"session_summary"}))["revision"].clone();
    writer.ok(json!({
        "op":"desktop_edit","track_id":track,"action":"apply","expected_revision":revision,
        "steps":[{"op":"clip_create","start":8,"length":4},
                 {"op":"clip_notes","clip_id":"@created","notes":[note(63,0.,1.)]}]
    }));
    let query = json!({"op":"clip_query","track_id":track});
    let before = writer.ok(query.clone())["clips"].clone();
    let manifest = dir.path().join(project).join("project.mproj.json");
    let committed = fs::read(&manifest).unwrap();
    let mut other = Client::new(dir.path());
    let open = json!({"op":"open","path":project});
    assert_eq!(other.call(open.clone())["error_code"], "ENGINE_BUSY");

    // No graceful save/close. A partially written staging file must never replace the manifest.
    let staging = manifest.with_file_name(".hme-interrupted.tmp");
    fs::write(&staging, b"{\"tracks\":[").unwrap();
    writer.child.kill().unwrap();
    assert!(!writer.child.wait().unwrap().success());
    other.ok(open);
    assert_eq!(fs::read(&manifest).unwrap(), committed);
    assert_eq!(other.ok(query.clone())["clips"], before);
    let rev = other.ok(json!({"op":"session_summary"}))["revision"].clone();
    other.ok(json!({
        "op":"desktop_edit","track_id":track,"action":"apply","expected_revision":rev,
        "steps":[{"op":"clip_create","start":16,"length":4}]
    }));
    other.ok(json!({"op":"reopen"}));
    let after = other.ok(query);
    assert_eq!(after["clips"].as_array().unwrap().len(), 2);
    assert_eq!(after["clips"][0], before[0]);
}

#[test]
fn project_apply_validates_drum_channels_inside_clip_sources() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let t = c.track("midi");
    c.bind(&t, "gm.piano");
    c.ok(json!({"op":"midi_edit","track_id":t,"notes":[note(60,0.,1.)],"cc":[cc(11,0.,90)]}));
    c.ok(json!({"op":"clip_create","track_id":t,"start":4,"length":1}));
    let dump = c.ok(json!({"op":"project_dump"}))["project"].clone();
    for field in ["notes", "cc"] {
        let mut invalid = dump.clone();
        invalid["tracks"][0]["clips"][0][field][0]["channel"] = json!(9);
        assert_eq!(
            c.call(json!({"op":"project_apply","project":invalid}))["error_code"],
            "invalid_drum_channel"
        );
        assert_eq!(c.ok(json!({"op":"project_dump"}))["project"], dump);
    }
    c.ok(json!({"op":"project_apply","project":dump}));
}
