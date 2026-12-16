mod support;

use midly::{MidiMessage, Smf, TrackEventKind};
use serde_json::{json, Value};
use std::{f32::consts::TAU, fs, path::Path};
use support::{cc, flac, note, sf2_fixture, symlink_dir, symlink_file, Client};

fn pcm(path: &Path, frames: usize, sample: impl Fn(usize) -> f32) {
    let mut writer = hound::WavWriter::create(
        path,
        hound::WavSpec {
            channels: 1,
            sample_rate: 48000,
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

fn left(path: &Path) -> Vec<f32> {
    let mut reader = hound::WavReader::open(path).unwrap();
    assert_eq!(reader.spec().channels, 2);
    assert_eq!(reader.spec().sample_rate, 48000);
    reader
        .samples::<f32>()
        .enumerate()
        .filter_map(|(i, sample)| {
            let sample = sample.unwrap();
            assert!(sample.is_finite() && sample.abs() < 1.);
            (i % 2 == 0).then_some(sample)
        })
        .collect()
}

fn registration(path: &str) -> Value {
    json!({"op":"sound_register","sound_id":"sfz","format":"sfz","path":path})
}

fn preview(client: &mut Client, id: &str, path: &str, notes: Value, controllers: Value) -> Value {
    client.ok(json!({"op":"sound_preview","sound_id":id,"path":path,
        "duration_seconds":1.5,"notes":notes,"cc":controllers}))
}

fn close(actual: f32, expected: f32, tolerance: f32) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "expected {expected} ± {tolerance}, got {actual}"
    );
}

fn rms(samples: &[f32]) -> f32 {
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

#[test]
fn nested_includes_inherit_all_headers_and_relative_sample_paths() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("audio/pack")).unwrap();
    fs::create_dir_all(root.join("defs/sub")).unwrap();
    pcm(&root.join("audio/pack/first sound.wav"), 400, |_| 0.20);
    pcm(&root.join("audio/pack/second.wav"), 400, |_| -0.20);
    pcm(&root.join("defs/sub/local.wav"), 400, |_| -0.30);
    fs::write(
        root.join("instrument.sfz"),
        "\u{feff}<control> default_path=audio\\pack\\\r\n\
         <global> volume=-6 amp_veltrack=0 pan=-100 // a comment <region>\r\n\
         <master> volume=-3\n\
         #include \"defs/mapping.sfz\"\n\
         <master> <region> key=bb2 sample=second.wav\n\
         <global> <region> key=c-1 sample=second.wav\n\
         <control> default_path=\"\"\n\
         #include \"defs/sub/local.sfz\"\n",
    )
    .unwrap();
    fs::write(
        root.join("defs/mapping.sfz"),
        "<group> key=f#3 lovel=64 sample=first sound.wav /* <region>\n\
         #include \"missing.sfz\" */\n\
         #include \"sub/regions.sfz\" // inline comment\n",
    )
    .unwrap();
    fs::write(
        root.join("defs/sub/regions.sfz"),
        "<region> cutoff_oncc1=100\n\
         #include \"../extra.sfz\"\n",
    )
    .unwrap();
    fs::write(
        root.join("defs/extra.sfz"),
        "<region> key=C4 hikey=c#4 hivel=110 sample=\"second.wav\" CUTOFF_ONCC1=99",
    )
    .unwrap();
    fs::write(
        root.join("defs/sub/local.sfz"),
        "<region> lokey=g9 hikey=127 pitch_keycenter=g9 sample=local.wav",
    )
    .unwrap();

    let mut client = Client::new(root);
    let resource = client.ok(registration("instrument.sfz"))["resource"].clone();
    assert_eq!(resource["ignored_opcodes"], json!({"cutoff_oncc1":2}));
    assert_eq!(resource["validation"], "headers_only");
    assert_eq!(
        resource["presets"][0],
        json!({"preset_id":"sfz.default","label":"Instrument","category":"instrument","midi_channel":0})
    );
    let mut quiet_note = note(54, 0.4, 0.1);
    quiet_note["velocity"] = json!(63);
    preview(
        &mut client,
        "sfz",
        "mapping.wav",
        json!([
            note(54, 0., 0.1),
            note(61, 0.2, 0.1),
            quiet_note,
            note(46, 0.6, 0.1),
            note(0, 0.8, 0.1),
            note(127, 1., 0.1)
        ]),
        json!([]),
    );
    let audio = left(&root.join("mapping.wav"));
    let gain = 100. / 127.;
    close(audio[100], 0.20 * gain * 10f32.powf(-3. / 20.), 1e-6);
    close(audio[4900], -audio[100], 1e-6);
    assert_eq!(audio[9700], 0.);
    close(audio[14500], -0.20 * gain * 10f32.powf(-6. / 20.), 1e-6);
    let centered = gain * 96. / 127.;
    close(audio[19300], -0.2 * centered, 1e-6);
    close(audio[24100], -0.3 * centered, 1e-6);
}

#[test]
fn includes_reject_active_identity_cycles_and_enforce_expansion_budgets() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut client = Client::new(root);
    pcm(&root.join("tone.wav"), 64, |_| 0.1);
    let manifest = root.join("instrument.sfz");
    let region = "<region> key=60 sample=tone.wav\n";

    fs::write(&manifest, "#include \"alias.sfz\"\n").unwrap();
    fs::hard_link(&manifest, root.join("alias.sfz")).unwrap();
    assert_eq!(
        client.call(registration("instrument.sfz"))["error_code"],
        "invalid_sfz_include_cycle"
    );
    fs::remove_file(root.join("alias.sfz")).unwrap();

    fs::write(&manifest, "#include \"depth1.sfz\"\n").unwrap();
    for depth in 1..8 {
        fs::write(
            root.join(format!("depth{depth}.sfz")),
            format!("#include \"depth{}.sfz\"\n", depth + 1),
        )
        .unwrap();
    }
    fs::write(root.join("depth8.sfz"), region).unwrap();
    client.ok(registration("instrument.sfz"));
    fs::write(root.join("depth8.sfz"), "#include \"depth9.sfz\"\n").unwrap();
    fs::write(root.join("depth9.sfz"), region).unwrap();
    let mut update = registration("instrument.sfz");
    update["op"] = json!("sound_update");
    assert_eq!(
        client.call(update.clone())["error_code"],
        "invalid_sfz_include_depth"
    );

    fs::write(root.join("empty.sfz"), "// shared include\n").unwrap();
    let repeated = "#include \"empty.sfz\"\n";
    fs::write(&manifest, format!("{}{region}", repeated.repeat(255))).unwrap();
    client.ok(update.clone());
    fs::write(&manifest, format!("{}{region}", repeated.repeat(256))).unwrap();
    assert_eq!(
        client.call(update.clone())["error_code"],
        "invalid_sfz_include_count"
    );

    let line = format!("//{}\n", " ".repeat(32765));
    fs::write(root.join("large.sfz"), line.repeat(64)).unwrap();
    fs::write(
        &manifest,
        format!("#include \"large.sfz\"\n#include \"large.sfz\"\n{region}"),
    )
    .unwrap();
    assert_eq!(
        client.call(update.clone())["error_code"],
        "invalid_sfz_text_bytes"
    );

    fs::write(&manifest, format!("//{}\n{region}", " ".repeat(65536))).unwrap();
    assert_eq!(
        client.call(update.clone())["error_code"],
        "invalid_sfz_line_bytes"
    );
    fs::write(&manifest, region.repeat(4096)).unwrap();
    client.ok(update.clone());
    fs::write(&manifest, region.repeat(4097)).unwrap();
    assert_eq!(client.call(update)["error_code"], "invalid_sfz_zone_count");
}

#[test]
fn sound_roots_header_checks_and_loop_validation_precede_publication() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("kit")).unwrap();
    fs::create_dir(root.join("outside")).unwrap();
    pcm(&root.join("kit/tone.wav"), 64, |_| 0.1);
    pcm(&root.join("outside/tone.wav"), 64, |_| 0.1);
    fs::write(root.join("outside/escape.sfz"), "<region> sample=tone.wav").unwrap();
    fs::write(root.join("kit/bad.wav"), b"RIFF fake WAVE header").unwrap();
    symlink_dir("../outside", root.join("kit/link")).unwrap();
    symlink_file("tone.wav", root.join("kit/alias.wav")).unwrap();
    let manifest = root.join("kit/instrument.sfz");
    fs::write(
        root.join("pack.json"),
        json!({"pack_id":"pack","sounds":[
            {"format":"sfz","sound_id":"sfz","path":"kit/instrument.sfz"}
        ],"roles":{"keys":{"sound_id":"sfz"}}})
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
    for (body, error) in [
        (
            "#include \"../outside/escape.sfz\"",
            "invalid_pack_path_escape",
        ),
        ("#include \"link/escape.sfz\"", "invalid_pack_path_escape"),
        ("<region> sample=link/tone.wav", "invalid_pack_path_escape"),
        ("<region> sample=alias.wav", "sfz_sample_missing"),
        (
            "<region> sample=../outside/tone.wav",
            "invalid_pack_path_escape",
        ),
        (
            "<region> sample=C:\\kits\\sample.wav",
            "invalid_pack_path_escape",
        ),
        ("<region> sample=/tmp/tone.wav", "invalid_pack_path_escape"),
        (
            "<control> default_path=../outside\n<region> sample=tone.wav",
            "invalid_pack_path_escape",
        ),
        ("<region> sample=bad.wav", "invalid_sample_header"),
        (
            "<region> sample=tone.wav loop_start=32 loop_end=65",
            "invalid_sample_loop",
        ),
        (
            "<region> sample=tone.wav loop_start=32 loop_end=32",
            "invalid_sample_loop",
        ),
        ("<region> sample=tone.wav key=g#9", "invalid_sfz_zone"),
    ] {
        fs::write(&manifest, body).unwrap();
        for request in [
            registration("kit/instrument.sfz"),
            json!({"op":"sound_pack_import","path":"pack.json","allow_external_paths":true}),
        ] {
            assert_eq!(client.call(request)["error_code"], error, "{body}");
        }
        assert!(!root.join("registry.json").exists());
        assert!(!root.join("sound_packs.json").exists());
    }

    fs::write(&manifest, "#include \"valid.sfz\"\n").unwrap();
    fs::write(
        root.join("kit/valid.sfz"),
        "<region> sample=tone.wav loop_mode=loop_continuous loop_start=1 loop_end=64",
    )
    .unwrap();
    let mut request = registration("kit/instrument.sfz");
    request["allowed_roots"] = json!(["outside"]);
    assert_eq!(
        client.call(request)["error_code"],
        "invalid_pack_path_escape"
    );
    client.ok(json!({"op":"sound_pack_import","path":"pack.json","allowed_roots":["kit"]}));
    client.create();
    client.ok(json!({"op":"project_apply","project":{"tracks":[
        {"track_id":"keys","sound":{"sound_id":"sfz"},"notes":[note(60,0.,1.)]}
    ]}}));
    client.ok(json!({"op":"save"}));
    fs::write(root.join("kit/new.sfz"), "<region> sample=tone.wav").unwrap();
    fs::rename(root.join("kit/new.sfz"), root.join("kit/valid.sfz")).unwrap();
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
    assert_eq!(
        client.call(json!({"op":"render_bundle","out_dir":"out","end_beat":2.}))["status"],
        "failed"
    );
    assert!(!root.join("out/master.wav").exists());
}

#[test]
fn round_robin_is_deterministic_and_matches_a_wavkit() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    pcm(&root.join("a.wav"), 500, |_| 0.25);
    pcm(&root.join("b.wav"), 500, |_| -0.2);
    fs::write(
        root.join("instrument.sfz"),
        "<group> key=c4 seq_length=2 loop_mode=one_shot\n\
         <region> sample=a.wav seq_position=1\n\
         <region> sample=b.wav seq_position=2\n",
    )
    .unwrap();
    fs::write(
        root.join("kit.json"),
        json!({"zones":[
            {"key":60,"sample":"a.wav","seq_length":2,"seq_position":1},
            {"key":60,"sample":"b.wav","seq_length":2,"seq_position":2}
        ]})
        .to_string(),
    )
    .unwrap();
    let notes = json!([
        note(60, 0., 0.1),
        note(60, 0.5, 0.1),
        note(60, 1., 0.1),
        note(60, 1.5, 0.1)
    ]);
    for output in ["first.wav", "second.wav"] {
        let mut client = Client::new(root);
        client.ok(registration("instrument.sfz"));
        preview(&mut client, "sfz", output, notes.clone(), json!([]));
    }
    let mut client = Client::new(root);
    client.ok(
        json!({"op":"sound_register","sound_id":"kit","format":"wavkit","path":"kit.json",
        "presets":[{"preset_id":"wavkit.default","midi_channel":0}]}),
    );
    preview(&mut client, "kit", "kit.wav", notes, json!([]));
    let rendered = fs::read(root.join("first.wav")).unwrap();
    for path in ["second.wav", "kit.wav"] {
        assert_eq!(rendered, fs::read(root.join(path)).unwrap());
    }
    let audio = left(&root.join("first.wav"));
    assert!(audio[100] > 0.1);
    assert!(audio[12100] < -0.07);
    assert_eq!(audio[100], audio[24100]);
    assert_eq!(audio[12100], audio[36100]);
}

#[test]
fn pedal_releases_each_note_once_and_rt_decay_includes_the_pedal_hold() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    pcm(&root.join("release.wav"), 600, |_| 0.3);
    fs::write(
        root.join("instrument.sfz"),
        "<region> key=60 trigger=release rt_decay=20 sample=release.wav",
    )
    .unwrap();
    let mut client = Client::new(root);
    client.ok(registration("instrument.sfz"));
    preview(
        &mut client,
        "sfz",
        "immediate.wav",
        json!([note(60, 0., 0.2)]),
        json!([]),
    );
    preview(
        &mut client,
        "sfz",
        "pedal.wav",
        json!([note(60, 0., 0.2), note(60, 0.4, 0.2)]),
        json!([
            cc(64, 0.1, 64),
            cc(64, 1., 63),
            cc(64, 1.1, 127),
            cc(64, 1.2, 0),
            cc(123, 1.3, 0)
        ]),
    );
    let immediate = left(&root.join("immediate.wav"));
    let pedal = left(&root.join("pedal.wav"));
    let gain = 0.3 * 96. / 127. * 100. / 127.;
    let release = |elapsed: f32| gain * 10f32.powf(-elapsed);
    close(immediate[4800], release(0.1), 1e-6);
    assert!(pedal[..24000].iter().all(|s| *s == 0.));
    close(pedal[24000], release(0.5) + release(0.3), 1e-6);
    assert!(pedal[24600..].iter().all(|s| *s == 0.));
}

#[test]
fn continuous_and_sustain_loops_crossfade_and_sustain_exits_on_release() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    pcm(&root.join("loop.wav"), 24_000, |i| match i {
        0..12000 => 0.05 + 0.2 * i as f32 / 12000.,
        12000..13000 => 0.25 - 0.45 * (i - 12000) as f32 / 1000.,
        _ => -0.2,
    });
    fs::write(
        root.join("instrument.sfz"),
        "<group> sample=loop.wav loop_start=1000 loop_end=12000 ampeg_release=0.15\n\
         <region> key=60 loop_mode=loop_continuous\n\
         <region> key=62 loop_mode=loop_sustain\n",
    )
    .unwrap();
    let mut client = Client::new(root);
    client.ok(registration("instrument.sfz"));
    for (key, path) in [(60, "continuous.wav"), (62, "sustain.wav")] {
        preview(
            &mut client,
            "sfz",
            path,
            json!([note(key, 0., 0.8)]),
            json!([]),
        );
    }
    let continuous = left(&root.join("continuous.wav"));
    let sustain = left(&root.join("sustain.wav"));
    assert_eq!(continuous[..19200], sustain[..19200]);
    for audio in [&continuous, &sustain] {
        let max_delta = audio[11500..26400]
            .windows(2)
            .map(|adjacent| (adjacent[1] - adjacent[0]).abs())
            .fold(0., f32::max);
        assert!(max_delta < 0.002, "loop discontinuity {max_delta}");
        assert!(audio[26400..].iter().all(|s| *s == 0.));
    }
    assert!(continuous[25000] > 0.008);
    assert!(sustain[25000] < -0.015);
}

#[test]
fn transpose_is_band_limited_and_cutoff_and_resonance_change_waveforms() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for (file, hz) in [("low.wav", 800.), ("high.wav", 19000.)] {
        pcm(&root.join(file), 8000, |i| {
            (i as f32 * TAU * hz / 48000.).sin() * 0.12
        });
    }
    fs::write(
        root.join("instrument.sfz"),
        "<group> transpose=12 tune=0\n\
         <region> key=60 sample=low.wav\n\
         <region> key=61 sample=high.wav\n\
         <group> sample=low.wav\n\
         <region> key=62\n\
         <region> key=63 cutoff=800 resonance=0\n\
         <region> key=64 cutoff=800 resonance=6\n\
         <region> key=65 cutoff=100 resonance=0\n",
    )
    .unwrap();
    let mut client = Client::new(root);
    client.ok(registration("instrument.sfz"));
    let notes: Vec<_> = (60..=65)
        .enumerate()
        .map(|(i, key)| note(key, i as f64 * 0.4, 0.28))
        .collect();
    preview(&mut client, "sfz", "pitch.wav", json!(notes), json!([]));
    let audio = left(&root.join("pitch.wav"));
    let section = |i: usize| &audio[9600 * i + 200..9600 * i + 1400];
    let crossings = |samples: &[f32]| {
        samples
            .windows(2)
            .filter(|s| s[0] <= 0. && s[1] > 0.)
            .count()
    };
    close(crossings(section(0)) as f32, 40., 1.);
    close(crossings(section(2)) as f32, 20., 1.);
    assert!(rms(section(0)) > 0.03);
    assert!(rms(section(1)) < rms(section(0)) / 100.);
    close(
        rms(section(3)) / rms(section(2)),
        std::f32::consts::FRAC_1_SQRT_2,
        0.02,
    );
    close(
        rms(section(4)) / rms(section(3)),
        10f32.powf(6. / 20.),
        0.02,
    );
    assert!(rms(section(5)) < rms(section(2)) / 50.);
}

#[test]
fn envelope_percentages_and_directional_choke_use_the_shared_voice() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    pcm(&root.join("tone.wav"), 24000, |_| 0.2);
    pcm(&root.join("silent.wav"), 400, |_| 0.);
    fs::write(
        root.join("instrument.sfz"),
        "<region> key=60 sample=tone.wav off_by=7 off_mode=normal \
         ampeg_attack=0.01 ampeg_hold=0.01 ampeg_decay=0.02 \
         ampeg_sustain=50 ampeg_release=0.02\n\
         <region> key=61 sample=silent.wav group=7\n\
         <region> key=62 sample=silent.wav off_by=7\n",
    )
    .unwrap();
    let mut client = Client::new(root);
    client.ok(registration("instrument.sfz"));
    preview(
        &mut client,
        "sfz",
        "choke.wav",
        json!([note(60, 0., 0.5), note(62, 0.1, 0.05), note(61, 0.2, 0.05)]),
        json!([]),
    );
    let audio = left(&root.join("choke.wav"));
    let peak = 0.2 * 96. / 127. * 100. / 127.;
    for (frame, level) in [
        (0, 0.),
        (240, 0.5),
        (720, 1.),
        (1440, 0.75),
        (1920, 0.5),
        (2500, 0.5),
        (4800, 0.5),
        (5280, 0.25),
        (5760, 0.),
    ] {
        close(audio[frame], peak * level, 1e-6);
    }
}

#[test]
fn mixed_pack_renders_and_round_trips_with_optional_sfz_midi_mapping() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::copy(sf2_fixture(), root.join("lead.sf2")).unwrap();
    flac(&root.join("keys.flac"));
    pcm(&root.join("hit.wav"), 600, |_| 0.2);
    fs::write(
        root.join("kit.json"),
        json!({"zones":[{"note":36,"sample":"hit.wav"}]}).to_string(),
    )
    .unwrap();
    fs::write(
        root.join("keys.sfz"),
        "<global> fil_type=lpf_2p\n\
         <region> key=c4 sample=keys.flac offset=10\n\
         <region> key=d4 sample=keys.flac offset=20",
    )
    .unwrap();
    fs::write(
        root.join("pack.json"),
        json!({"pack_id":"mixed","sounds":[
            {"sound_id":"lead","path":"lead.sf2"},
            {"sound_id":"kit","format":"wavkit","path":"kit.json"},
            {"sound_id":"keys","format":"sfz","path":"keys.sfz"}
        ],"roles":{
            "lead":{"sound_id":"lead","default_gain_db":-12},
            "drums":{"sound_id":"kit","default_gain_db":-12},
            "keys":{"sound_id":"keys","default_gain_db":-12}
        }})
        .to_string(),
    )
    .unwrap();

    let env = [("HME_SOUND_REGISTRY", "registry.json")];
    let mut client = Client::with_env(root, &env);
    let pack = client.ok(json!({"op":"sound_pack_import","path":"pack.json"}));
    assert_eq!(pack["created_sound_ids"], json!(["lead", "kit", "keys"]));
    let diagnostics = json!({"fil_type":1,"offset":2});
    let catalog = client.ok(json!({"op":"sound_catalog"}));
    assert_eq!(
        catalog["resources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["sound_id"] == "keys")
            .unwrap()["ignored_opcodes"],
        diagnostics
    );

    client.create();
    client.ok(json!({"op":"project_apply","project":{"tracks":[
        {"track_id":"lead","role":"lead","sound":{"sound_id":"lead"},"notes":[note(60,0.,1.)]},
        {"track_id":"drums","role":"drums","sound":{"sound_id":"kit"},"notes":[note(36,0.,0.5)]},
        {"track_id":"keys","role":"keys","sound":{"sound_id":"keys"},"notes":[note(60,0.,0.5)],"cc":[cc(11,0.,100)]}
    ]}}));
    let applied = client.ok(json!({"op":"sound_pack_apply","pack_id":"mixed"}));
    assert_eq!(applied["track_ids"], json!(["lead", "drums", "keys"]));
    let preview = Client::with_env(root, &env)
        .ok(json!({"op":"sound_preview","sound_id":"keys","path":"preview.wav"}));
    assert_eq!(preview["non_silent"], true);
    assert_eq!(preview["binding"]["preset_id"], "sfz.default");
    assert_eq!(preview["binding"]["midi_channel"], 0);
    assert_eq!(
        client.ok(json!({"op":"render_bundle","out_dir":"bundle","track_ids":"all","end_beat":2.}))
            ["master"]["metrics"]["clipped_samples"],
        0
    );
    for track in ["lead", "drums", "keys"] {
        assert!(
            left(&root.join("bundle").join(format!("{track}.wav")))
                .iter()
                .any(|s| s.abs() > 0.001),
            "{track}"
        );
    }

    client.ok(json!({"op":"export_midi","path":"out.mid"}));
    let bytes = fs::read(root.join("out.mid")).unwrap();
    let midi = Smf::parse(&bytes).unwrap();
    let events = |i: usize| {
        midi.tracks[i]
            .iter()
            .filter_map(|e| match e.kind {
                TrackEventKind::Midi { channel, message } => Some((channel.as_int(), message)),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    assert!(events(1)
        .iter()
        .any(|(_, m)| matches!(m, MidiMessage::ProgramChange { .. })));
    // The keys and lead share a source channel but need independent MIDI state.
    let keys_channel = events(3)[0].0;
    assert_ne!(keys_channel, events(1)[0].0);
    assert_ne!(keys_channel, 9);
    for (track, expected_channel) in [(2, 9), (3, keys_channel)] {
        let events = events(track);
        assert!(events.iter().all(|(channel, m)| *channel == expected_channel
            && !matches!(m, MidiMessage::ProgramChange { .. })
            && !matches!(m, MidiMessage::Controller { controller, .. } if [0,32].contains(&controller.as_int()))));
        assert!(events
            .iter()
            .any(|(_, m)| matches!(m, MidiMessage::NoteOn { .. })));
        if track == 3 {
            assert!(events.iter().any(|(_, m)| matches!(m, MidiMessage::Controller { controller, .. } if controller.as_int() == 11)));
        }
    }

    client.ok(json!({"op":"save"}));
    let saved = client.ok(json!({"op":"project_dump"}));
    client.ok(json!({"op":"reopen"}));
    assert_eq!(client.ok(json!({"op":"project_dump"})), saved);
    drop(client);
    let mut client = Client::with_env(root, &env);
    client.ok(json!({"op":"open","path":"project"}));
    assert_eq!(client.ok(json!({"op":"project_dump"})), saved);

    fs::write(root.join("keys.sfz"), "<region> key=60 sample=keys.flac").unwrap();
    let updated = client.ok(json!({"op":"sound_update","sound_id":"keys",
        "presets":[{"preset_id":"sfz.default","bank":130,"program":5}]}));
    assert!(updated["resource"].get("ignored_opcodes").is_none());
    assert_eq!(updated["resource"]["presets"][0]["midi_channel"], 0);
    // Changed SFZ content requires an explicit replacement before the new mapping is used.
    assert_eq!(
        client.call(json!({"op":"export_midi","path":"mapped.mid"}))["error_code"],
        "missing_dependency"
    );
    client.ok(
        json!({"op":"sound_bind","track_id":"keys","sound_id":"keys","preset_id":"sfz.default"}),
    );
    client.ok(json!({"op":"export_midi","path":"mapped.mid"}));
    let bytes = fs::read(root.join("mapped.mid")).unwrap();
    let midi = Smf::parse(&bytes).unwrap();
    assert!(midi.tracks[3]
        .iter()
        .any(|e| matches!(e.kind, TrackEventKind::Midi {
        channel, message: MidiMessage::ProgramChange { program }
    } if channel.as_int() == keys_channel && program.as_int() == 5)));
    for (controller, value) in [(0, 1), (32, 2)] {
        assert!(midi.tracks[3]
            .iter()
            .any(|e| matches!(e.kind, TrackEventKind::Midi {
            message: MidiMessage::Controller { controller: c, value: v }, ..
        } if c.as_int() == controller && v.as_int() == value)));
    }
}
