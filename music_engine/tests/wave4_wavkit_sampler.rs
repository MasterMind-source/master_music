mod support;

use midly::{MidiMessage, Smf, TrackEventKind};
use serde_json::{json, Value};
use std::{fs, io::Write, path::Path};
use support::{cc, flac, note, sf2_fixture, symlink_file, Client};

fn pcm(path: &Path, rate: u32, frames: u32, sample: impl Fn(u32) -> f32) {
    let mut writer = hound::WavWriter::create(
        path,
        hound::WavSpec {
            channels: 1,
            sample_rate: rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    for frame in 0..frames {
        writer.write_sample(sample(frame)).unwrap();
    }
    writer.finalize().unwrap();
}

fn read(path: &Path) -> Vec<[f32; 2]> {
    let mut reader = hound::WavReader::open(path).unwrap();
    assert_eq!(reader.spec().channels, 2);
    let samples: Vec<_> = reader.samples::<f32>().map(Result::unwrap).collect();
    assert!(samples.iter().all(|s| s.is_finite() && s.abs() < 1.));
    samples.chunks_exact(2).map(|f| [f[0], f[1]]).collect()
}

fn kit(path: &Path, zones: Value) {
    fs::write(
        path,
        json!({"name":"Fixture Kit","version":1,"zones":zones}).to_string(),
    )
    .unwrap();
}

fn register(client: &mut Client, path: &str) -> Value {
    client.ok(json!({"op":"sound_register","sound_id":"kit","path":path,"format":"wavkit"}))
}

fn preview(client: &mut Client, name: &str, notes: Value, controllers: Value) -> Value {
    client.ok(json!({"op":"sound_preview","sound_id":"kit","path":name,
        "duration_seconds":1.5,"notes":notes,"cc":controllers}))
}

#[test]
fn velocity_layers_and_round_robin_are_bit_identical_across_processes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for (file, value) in [
        ("low.wav", 0.05),
        ("high-a.wav", 0.20),
        ("high-b.wav", -0.12),
    ] {
        pcm(&root.join(file), 48000, 500, |_| value);
    }
    kit(
        &root.join("kit.json"),
        json!([
            {"note":36,"sample":"low.wav","hivel":63},
            {"key":36,"sample":"high-a.wav","lovel":64,"seq_length":2,"seq_position":1,"rr_group":2},
            {"note":36,"sample":"high-b.wav","lovel":64,"seq_length":2,"seq_position":2,"rr_group":2}
        ]),
    );
    let mut phrase = json!([
        note(36, 0., 0.1),
        note(36, 0.5, 0.1),
        note(36, 1., 0.1),
        note(36, 1.5, 0.1)
    ]);
    phrase[0]["velocity"] = json!(40);
    for path in ["first.wav", "second.wav"] {
        let mut client = Client::new(root);
        assert_eq!(
            register(&mut client, ".")["resource"]["validation"],
            "headers_only"
        );
        assert_eq!(
            preview(&mut client, path, phrase.clone(), json!([]))["clipped"],
            0
        );
    }
    assert_eq!(
        fs::read(root.join("first.wav")).unwrap(),
        fs::read(root.join("second.wav")).unwrap()
    );
    let f = read(&root.join("first.wav"));
    assert!(f[100][0] > 0. && f[100][0] < 0.04);
    assert!(f[12_100][0] > 0.1 && f[24_100][0] < -0.05);
    assert_eq!(f[12_100], f[36_100]);
}

#[test]
fn choke_and_controllers_apply_to_active_voices_with_smooth_release() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    pcm(&root.join("open.wav"), 48000, 60000, |_| 0.2);
    pcm(&root.join("closed.wav"), 48000, 120, |_| 0.02);
    kit(
        &root.join("kit.json"),
        json!([
            {"note":46,"sample":"open.wav","choke_group":3},
            {"note":42,"sample":"closed.wav","choke_group":3},
            {"note":60,"sample":"open.wav","loop_mode":"no_loop"}
        ]),
    );
    let mut client = Client::new(root);
    register(&mut client, "kit.json");
    preview(
        &mut client,
        "choke.wav",
        json!([note(46, 0., 0.1), note(42, 0.5, 0.1)]),
        json!([]),
    );
    let f = read(&root.join("choke.wav"));
    assert!(f[11999][0] > 0.1);
    assert!((f[12000][0] - f[11999][0]).abs() < 0.02);
    assert!(f[12120][0] > 0.04 && f[12120][0] < f[11999][0]);
    assert_eq!(f[12240], [0.; 2]);

    let result = preview(
        &mut client,
        "cc.wav",
        json!([note(60, 0., 0.2)]),
        json!([
            cc(64, 0.1, 64),
            cc(11, 0.4, 64),
            cc(7, 0.5, 50),
            cc(10, 0.6, 127),
            cc(64, 0.8, 63)
        ]),
    );
    assert_eq!(result["metrics"]["clipped_samples"], 0);
    let f = read(&root.join("cc.wav"));
    let full = f[8000][0];
    assert!(full > 0.1);
    assert!((f[10000][0] / full - 64. / 127.).abs() < 1e-5);
    assert!((f[13000][0] / f[10000][0] - 0.5).abs() < 1e-5);
    assert_eq!(f[15000][0], 0.);
    assert_eq!(f[15000][1], f[13000][0]);
    assert!(f[19280][1] > 0.);
    assert_eq!(f[19440], [0.; 2]);
}

#[test]
fn authorization_checks_all_dependencies_before_registry_or_pack_commit() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for sub in ["kit", "kit/nested", "outside"] {
        fs::create_dir(root.join(sub)).unwrap();
    }
    pcm(&root.join("outside/outside.wav"), 48000, 100, |_| 0.2);
    pcm(&root.join("kit/nested/valid.wav"), 48000, 100, |_| 0.1);
    symlink_file("../outside/outside.wav", root.join("kit/escape.wav")).unwrap();
    #[cfg(unix)]
    {
        let fifo = std::ffi::CString::new(root.join("kit/pipe.wav").as_os_str().as_encoded_bytes())
            .unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    }
    fs::write(root.join("kit/corrupt.wav"), b"RIFF fake WAVE header").unwrap();
    fs::write(
        root.join("pack.json"),
        json!({"pack_id":"mix","sounds":[
        {"format":"wavkit","sound_id":"kit","path":"kit"}
    ],"roles":{"drums":{"sound_id":"kit"}}})
        .to_string(),
    )
    .unwrap();
    let mut client = Client::with_env(
        root,
        &[
            ("HME_SOUND_REGISTRY", "registry.json"),
            ("HME_ALLOWED_SOUND_DIRS", "kit"),
        ],
    );
    for (sample, error) in [
        ("escape.wav", "invalid_pack_path_escape"),
        #[cfg(unix)]
        ("pipe.wav", "wavkit_sample_missing"),
        ("corrupt.wav", "invalid_sample_header"),
        ("../outside/outside.wav", "invalid_pack_path_escape"),
    ] {
        kit(
            &root.join("kit/kit.json"),
            json!([{"sample":sample,"note":36}]),
        );
        assert_eq!(
            client.call(
                json!({"op":"sound_register","sound_id":"kit","format":"wavkit","path":"kit"})
            )["error_code"],
            error
        );
        assert_eq!(
            client.call(json!({"op":"sound_pack_import","path":"pack.json"}))["error_code"],
            error
        );
        assert!(!root.join("registry.json").exists());
        assert!(!root.join("sound_packs.json").exists());
    }
    kit(
        &root.join("kit/kit.json"),
        json!([{"sample":"nested/valid.wav","note":36}]),
    );
    assert_eq!(
        client.call(json!({"op":"sound_register","sound_id":"kit","format":"wavkit","path":"kit","allowed_roots":["outside"]}))["error_code"],
        "invalid_pack_path_escape"
    );
    assert_eq!(client.call(json!({"op":"sound_pack_import","path":"pack.json","allowed_roots":["outside"],"allow_external_paths":true}))["error_code"], "invalid_pack_path_escape");
    client.ok(json!({"op":"sound_pack_import","path":"pack.json","allowed_roots":["kit"]}));
    client.create();
    client.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"drums","sound":{"sound_id":"kit"},"notes":[note(36,0.,1.)]}]}}));
    client.ok(json!({"op":"save"}));
    pcm(&root.join("replacement.wav"), 48000, 100, |_| 0.2);
    fs::rename(
        root.join("replacement.wav"),
        root.join("kit/nested/valid.wav"),
    )
    .unwrap();
    client.ok(json!({"op":"reopen"}));
    assert_eq!(
        client.ok(json!({"op":"session_summary"}))["tracks"][0]["missing_dependency"],
        true
    );
    client.ok(json!({"op":"save"}));
    assert_eq!(
        client.call(json!({"op":"export_wav","path":"unsafe.wav","end_beat":1}))["error_code"],
        "missing_dependency"
    );
    assert!(!root.join("unsafe.wav").exists());
}

#[test]
fn oversized_triggered_sample_reports_budget_and_preserves_output() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // A sparse WAV with 67,108,865 mono frames would occupy >512 MiB as stereo f32.
    let frames = 67_108_865u32;
    let bytes = frames * 2;
    let mut file = fs::File::create(root.join("huge.wav")).unwrap();
    for field in [
        b"RIFF".as_slice(),
        &(bytes + 36).to_le_bytes(),
        b"WAVEfmt ",
        &16u32.to_le_bytes(),
        &1u16.to_le_bytes(),
        &1u16.to_le_bytes(),
        &48000u32.to_le_bytes(),
        &96000u32.to_le_bytes(),
        &2u16.to_le_bytes(),
        &16u16.to_le_bytes(),
        b"data",
        &bytes.to_le_bytes(),
    ] {
        file.write_all(field).unwrap();
    }
    file.set_len(u64::from(bytes) + 44).unwrap();
    pcm(&root.join("small.wav"), 48000, 200, |_| 0.1);
    kit(
        &root.join("kit.json"),
        json!([{"sample":"huge.wav","note":36},{"sample":"small.wav","note":38}]),
    );
    let mut client = Client::new(root);
    register(&mut client, "kit.json");
    assert_eq!(
        preview(
            &mut client,
            "output.wav",
            json!([note(38, 0., 0.25)]),
            json!([])
        )["non_silent"],
        true
    );
    let original = fs::read(root.join("output.wav")).unwrap();
    let failure = client.call(json!({"op":"sound_preview","sound_id":"kit","path":"output.wav","notes":[note(36,0.,0.25)]}));
    assert_eq!(failure["error_code"], "resource_budget_exceeded");
    assert_eq!(failure["scope"], "instrument");
    assert_eq!(failure["limit_bytes"], 512 * 1024 * 1024);
    assert_eq!(failure["requested_bytes"], u64::from(frames) * 8);
    assert_eq!(fs::read(root.join("output.wav")).unwrap(), original);
}

#[test]
fn mixed_pack_preview_render_midi_save_and_open() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::copy(sf2_fixture(), root.join("lead.sf2")).unwrap();
    flac(&root.join("kick.flac"));
    kit(
        &root.join("kit.json"),
        json!([{"note":36,"sample":"kick.flac"}]),
    );
    fs::write(root.join("pack.json"),json!({"pack_id":"mixed","sounds":[
        {"sound_id":"lead","path":"lead.sf2"},
        {"sound_id":"kit","format":"wavkit","path":"kit.json"}
    ],"roles":{"lead":{"sound_id":"lead","default_gain_db":-12},"drums":{"sound_id":"kit","default_gain_db":-9}}}).to_string()).unwrap();
    let env = [("HME_SOUND_REGISTRY", "registry.json")];
    let mut client = Client::with_env(root, &env);
    let caps = client.ok(json!({"op":"discover"}));
    assert_eq!(
        caps["sound_capabilities"]["formats"],
        json!(["sf2", "wavkit", "sfz"])
    );
    let pack = client.ok(json!({"op":"sound_pack_import","path":"pack.json"}));
    assert_eq!(pack["created_sound_ids"], json!(["lead", "kit"]));
    client.create();
    client.ok(json!({"op":"project_apply","project":{"tracks":[
        {"track_id":"lead","role":"lead","sound":{"sound_id":"lead"},"notes":[note(60,0.,1.)]},
        {"track_id":"drums","role":"drums","sound":{"sound_id":"kit"},"notes":[note(36,0.,0.5)],"cc":[cc(11,0.,100)]}
    ]}}));
    client.ok(json!({"op":"sound_pack_apply","pack_id":"mixed"}));
    let dump = client.ok(json!({"op":"project_dump"}));
    client.ok(json!({"op":"close"}));
    assert_eq!(
        client.ok(json!({"op":"sound_preview","sound_id":"kit","path":"preview.wav"}))
            ["non_silent"],
        true
    );
    client.ok(json!({"op":"open","path":"project"}));
    let bundle =
        client.ok(json!({"op":"render_bundle","out_dir":"bundle","track_ids":"all","end_beat":2.}));
    assert_eq!(bundle["master"]["metrics"]["clipped_samples"], 0);
    assert!(read(&root.join("bundle/drums.wav"))
        .iter()
        .any(|s| s[0].abs() > 0.01));
    assert!(read(&root.join("bundle/lead.wav"))
        .iter()
        .any(|s| s[0].abs() > 0.001));
    client.ok(json!({"op":"export_midi","path":"out.mid"}));
    let bytes = fs::read(root.join("out.mid")).unwrap();
    let midi = Smf::parse(&bytes).unwrap();
    let count = |track: usize, predicate: fn(MidiMessage) -> bool| {
        midi.tracks[track]
            .iter()
            .filter(
                |e| matches!(e.kind, TrackEventKind::Midi { message, .. } if predicate(message)),
            )
            .count()
    };
    assert_eq!(
        count(1, |m| matches!(m, MidiMessage::ProgramChange { .. })),
        1
    );
    assert_eq!(
        count(2, |m| matches!(m, MidiMessage::ProgramChange { .. })),
        0
    );
    assert_eq!(
        count(
            2,
            |m| matches!(m, MidiMessage::Controller {controller, ..} if [0,32].contains(&controller.as_int()))
        ),
        0
    );
    assert_eq!(count(2, |m| matches!(m, MidiMessage::NoteOn { .. })), 1);
    assert_eq!(
        count(
            2,
            |m| matches!(m, MidiMessage::Controller {controller, ..} if controller.as_int()==11)
        ),
        1
    );
    client.ok(json!({"op":"save"}));
    client.ok(json!({"op":"reopen"}));
    assert_eq!(client.ok(json!({"op":"project_dump"})), dump);
    drop(client);
    let mut reopened = Client::with_env(root, &env);
    reopened.ok(json!({"op":"open","path":"project"}));
    assert_eq!(reopened.ok(json!({"op":"project_dump"})), dump);
}

#[test]
fn sustain_loop_release_trigger_and_preroll_are_sample_accurate() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // Different values at loop endpoints. At 48 kHz the source-frame points
    // are doubled and each crossfade should be continuous across the wrap.
    pcm(&root.join("loop.wav"), 24000, 30000, |i| {
        if i < 5000 {
            0.06
        } else if i < 10000 {
            0.18
        } else {
            -0.06
        }
    });
    pcm(&root.join("release.wav"), 48000, 500, |_| -0.3);
    kit(
        &root.join("kit.json"),
        json!([
            {"sample":"loop.wav","note":60,"loop_mode":"loop_sustain","loop_start":1000,"loop_end":9900,"ampeg_release":0.1},
            {"sample":"release.wav","note":60,"trigger":"release","rt_decay":10.}
        ]),
    );
    let mut client = Client::new(root);
    register(&mut client, "kit.json");
    client.create();
    client.ok(json!({"op":"project_apply","project":{"tracks":[
        {"track_id":"keys","sound":{"sound_id":"kit","midi_channel":0},
         "notes":[note(60,0.,0.4)], "cc":[cc(64,0.2,127),cc(64,1.,0),cc(64,1.4,0)]}
    ]}}));
    client.ok(json!({"op":"export_stem","track_id":"keys","path":"full.wav","end_beat":3.}));
    client.ok(json!({"op":"export_stem","track_id":"keys","path":"crop.wav","start_beat":0.5,"end_beat":3.}));
    let full = read(&root.join("full.wav"));
    let crop = read(&root.join("crop.wav"));
    assert_eq!(&full[12000..], &crop);
    assert!(full[12000][0] > 0.07);
    assert!(full[19_740..19_860]
        .windows(2)
        .all(|f| (f[1][0] - f[0][0]).abs() < 0.002));
    assert!(full[23999][0] > 0.02);
    // Velocity and CC7 are applied to the release zone; rt_decay uses the
    // logical release at 0.5 s, including the time spent under the pedal.
    let release = -0.3 * 10f32.powf(-5. / 20.) * 96. / 127. * 100. / 127.;
    assert!((full[24000][0] - full[23999][0] - release).abs() < 0.001);
    assert!(full[24400][0] < full[24600][0]);
    assert!(full[28900..].iter().all(|f| *f == [0.; 2]));
}

#[test]
fn upward_pitch_filters_out_of_band_audio_and_bounds_the_ratio() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for (name, hz) in [("low.wav", 900.), ("high.wav", 19000.)] {
        pcm(&root.join(name), 48000, 8000, |i| {
            (i as f32 * std::f32::consts::TAU * hz / 48000.).sin() * 0.2
        });
    }
    kit(
        &root.join("kit.json"),
        json!([
            {"sample":"low.wav","note":60,"hikey":96},
            {"sample":"high.wav","note":30,"hikey":54}
        ]),
    );
    let mut client = Client::new(root);
    register(&mut client, "kit.json");
    let notes = json!([
        note(72, 0., 0.2),
        note(42, 0.4, 0.2),
        note(84, 0.8, 0.2),
        note(54, 1.2, 0.2),
        note(96, 1.6, 0.2)
    ]);
    preview(&mut client, "pitch.wav", notes, json!([]));
    let f = read(&root.join("pitch.wav"));
    let rms = |start: usize| {
        (f[start + 100..start + 1300]
            .iter()
            .map(|s| s[0] * s[0])
            .sum::<f32>()
            / 1200.)
            .sqrt()
    };
    assert!(rms(0) > 0.06);
    assert!(rms(9600) < rms(0) / 100.);
    assert!(rms(19200) > 0.05);
    assert!(rms(28800) < rms(19200) / 100.);
    assert_eq!(f[19200..21200], f[38400..40400]);
}

#[test]
fn explicit_gm_mapping_and_sampler_only_high_project_rate() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    pcm(&root.join("sample.wav"), 48000, 4000, |i| {
        (i as f32 * std::f32::consts::TAU * 900. / 48000.).sin() * 0.1
    });
    kit(
        &root.join("kit.json"),
        json!([{"sample":"sample.wav","note":36}]),
    );
    let mut client = Client::new(root);
    client.ok(
        json!({"op":"sound_register","sound_id":"kit","format":"wavkit","path":"kit.json",
        "presets":[{"preset_id":"wavkit.default","midi_channel":3,"bank":0,"program":5}]}),
    );
    client.ok(json!({"op":"create","path":"project","sample_rate":192000,"sound_id":"kit"}));
    client.ok(json!({"op":"midi_edit","track_id":"trk-1","notes":[note(36,0.,0.5)]}));
    client.ok(json!({"op":"save"}));
    client.ok(json!({"op":"reopen"}));
    client.ok(json!({"op":"export_midi","path":"mapped.mid"}));
    let bytes = fs::read(root.join("mapped.mid")).unwrap();
    let midi = Smf::parse(&bytes).unwrap();
    assert!(midi.tracks[1]
        .iter()
        .any(|e| matches!(e.kind, TrackEventKind::Midi {
        channel, message: MidiMessage::ProgramChange { program }
    } if channel.as_int() == 3 && program.as_int() == 5)));
    client.ok(json!({"op":"export_stem","track_id":"trk-1","path":"out.wav","end_beat":1.}));
    assert_eq!(
        hound::WavReader::open(root.join("out.wav"))
            .unwrap()
            .spec()
            .sample_rate,
        192000
    );
    assert!(read(&root.join("out.wav"))
        .iter()
        .any(|f| f[0].abs() > 0.01));
}

#[test]
fn release_instances_are_fifo_per_channel_and_cc123_drains_once() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    pcm(&root.join("release.wav"), 48000, 120, |_| 0.1);
    kit(
        &root.join("kit.json"),
        json!([
            {"sample":"release.wav","note":60,"trigger":"release","hivel":70,"pan":-1.},
            {"sample":"release.wav","note":60,"trigger":"release","lovel":71,"pan":1.}
        ]),
    );
    let mut client = Client::new(root);
    register(&mut client, "kit.json");
    preview(
        &mut client,
        "instances.wav",
        json!([
            {"pitch":60,"start":0.0,"length":0.6,"channel":0,"velocity":60},
            {"pitch":60,"start":0.1,"length":0.8,"channel":0,"velocity":120},
            {"pitch":60,"start":0.18,"length":1.0,"channel":1,"velocity":120},
            {"pitch":60,"start":0.25,"length":0.05,"channel":0,"velocity":0}
        ]),
        json!([
            {"controller":64,"beat":0.25,"channel":0,"value":127},
            {"controller":64,"beat":0.4,"channel":0,"value":63},
            {"controller":123,"beat":0.8,"channel":1,"value":0},
            {"controller":123,"beat":1.0,"channel":1,"value":0}
        ]),
    );
    let f = read(&root.join("instances.wav"));
    // Same-frame velocity zero precedes pedal down, releasing the first
    // held instance. Its later note-off releases the remaining channel-0 note.
    assert!(f[6001][0] > 0. && f[6001][1] == 0.);
    assert_eq!(f[9601], [0.; 2]);
    assert!(f[14401][1] > 0. && f[14401][0] == 0.);
    assert!(f[19201][1] > 0. && f[19201][0] == 0.);
    assert!(f[19320..].iter().all(|sample| *sample == [0.; 2]));
}
