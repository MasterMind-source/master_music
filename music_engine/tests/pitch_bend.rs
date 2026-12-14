mod support;

use midly::{MidiMessage, Smf, TrackEventKind};
use serde_json::{json, Value};
use std::{fs, path::Path};
use support::{note, Client};

fn bend(beat: f64, value: i16, channel: u8) -> Value {
    json!({"beat":beat,"value":value,"channel":channel})
}

#[test]
fn legacy_projects_without_bends_reopen_and_omit_empty_fields() {
    for clips in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let mut c = Client::new(dir.path());
        c.create();
        let id = c.track("midi");
        c.ok(json!({"op":"midi_edit","track_id":id,"notes":[note(60,0.,1.)]}));
        if clips {
            c.ok(json!({"op":"clip_create","track_id":id,"start":4,"length":1}));
        }
        c.ok(json!({"op":"save"}));
        c.ok(json!({"op":"close"}));
        let path = dir.path().join("project/project.mproj.json");
        let before: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(before["tracks"][0].get("pitch_bend").is_none());
        if clips {
            assert!(before["tracks"][0]["clips"][0].get("pitch_bend").is_none());
        }
        c.ok(json!({"op":"open","path":"project"}));
        let midi = c.ok(json!({"op":"midi_query","track_id":id}));
        assert_eq!(midi["notes"][0]["pitch"], 60);
        assert_eq!(midi["pitch_bend"], json!([]));
        c.ok(json!({"op":"save"}));
        let after: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(before["tracks"], after["tracks"]);
    }
}

#[test]
fn trimmed_clips_inherit_and_release_only_at_the_end_of_channel_ownership() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::new(dir.path());
    c.create();
    let id = c.track("midi");
    c.bind(&id, "gm.flute");
    let rev = c.ok(json!({"op":"session_summary"}))["revision"].clone();
    c.ok(json!({"op":"desktop_edit","action":"apply","track_id":id,"expected_revision":rev,"steps":[
        {"op":"clip_create","start":2,"length":2},
        {"op":"clip_notes","clip_id":"@created","pitch_bend":[bend(0.,8191,1),bend(0.,-8192,2),bend(2.,4096,1)]}
    ]}));
    let clips = c.ok(json!({"op":"clip_query","track_id":id}));
    c.ok(json!({"op":"clip_place","track_id":id,"clip_id":clips["clips"][0]["clip_id"],"source_offset":1}));
    let rev = c.ok(json!({"op":"session_summary"}))["revision"].clone();
    c.ok(json!({"op":"desktop_edit","action":"apply","track_id":id,"expected_revision":rev,"steps":[
        {"op":"clip_create","start":3.5,"length":2.5},
        {"op":"clip_notes","clip_id":"@created","notes":[{"start":0,"length":2.5,"pitch":69,"velocity":96,"channel":1}]},
        {"op":"clip_create","start":6,"length":2},
        {"op":"clip_notes","clip_id":"@created","pitch_bend":[bend(0.,-321,1)]}
    ]}));
    let expected = json!([
        bend(2., 8191, 1),
        bend(2., -8192, 2),
        bend(3., 4096, 1),
        bend(4., 0, 2),
        bend(6., -321, 1),
        bend(8., 0, 1)
    ]);
    assert_eq!(
        c.ok(json!({"op":"midi_query","track_id":id,"event_kind":"pitch_bend"}))["events"],
        expected
    );

    c.ok(json!({"op":"export_midi","path":"out.mid"}));
    let bytes = fs::read(dir.path().join("out.mid")).unwrap();
    let smf = Smf::parse(&bytes).unwrap();
    let mut tick = 0;
    let mut values = vec![];
    for event in &smf.tracks[1] {
        tick += event.delta.as_int();
        if let TrackEventKind::Midi {
            channel,
            message: MidiMessage::PitchBend { bend: value },
        } = event.kind
        {
            values.push(bend(
                f64::from(tick) / 480.,
                value.as_int(),
                channel.as_int(),
            ));
        }
    }
    assert_eq!(json!(values), expected);
    let revision = c.ok(json!({"op":"session_summary"}))["revision"].clone();
    let invalid = c.call(
        json!({"op":"midi_range_replace","track_id":id,"start":2,"end":4,
        "pitch_bend":[bend(2.,8192,1)]}),
    );
    assert_eq!(invalid["error_code"], "invalid_pitch_bend");
    assert_eq!(c.ok(json!({"op":"session_summary"}))["revision"], revision);
}

fn left(path: &Path) -> Vec<f32> {
    let reader = hound::WavReader::open(path).unwrap();
    assert_eq!(reader.spec().sample_rate, 48000);
    reader
        .into_samples::<f32>()
        .step_by(2)
        .map(Result::unwrap)
        .collect()
}

fn frequency(pcm: &[f32], nominal: f64) -> f64 {
    // A SoundFont can add higher harmonics as its envelope develops.
    // Measure the fundamental near the nominal pitch instead of counting zero crossings.
    let score = |hz: f64| {
        let phase = std::f64::consts::TAU * hz / 48000.;
        let (sin, cos) = pcm
            .iter()
            .enumerate()
            .fold((0., 0.), |(sin, cos), (i, &sample)| {
                let (s, c) = (phase * i as f64).sin_cos();
                (sin + s * f64::from(sample), cos + c * f64::from(sample))
            });
        sin * sin + cos * cos
    };
    (0..=100)
        .map(|i| nominal * (0.96 + f64::from(i) * 0.0008))
        .max_by(|a, b| score(*a).total_cmp(&score(*b)))
        .unwrap()
}

fn assert_bends(pcm: &[f32], nominal: f64, tolerance: f64) {
    let factors = [1., 2f64.powf(2. / 12.), 2f64.powf(-2. / 12.), 1.];
    let starts = [4_000, 16_000, 28_000, 40_000];
    let hz = std::array::from_fn::<_, 4, _>(|i| {
        frequency(&pcm[starts[i]..starts[i] + 6000], nominal * factors[i])
    });
    for i in 1..4 {
        assert!((hz[i] / hz[0] - factors[i]).abs() < tolerance, "{hz:?}");
    }
    // Adjacent sample differences at each transition stay in the envelope of
    // normal wave motion, including when the sampler crosses ALIAS_RATIO.
    for frame in [12_000, 24_000, 36_000] {
        let max_step = |start: usize, end: usize| {
            pcm[start..end]
                .windows(2)
                .map(|pair| (pair[1] - pair[0]).abs())
                .fold(0., f32::max)
        };
        let nearby = max_step(frame - 2000, frame - 500).max(max_step(frame + 500, frame + 2000));
        assert!(max_step(frame - 200, frame + 400) <= nearby * 1.4);
    }
}

#[test]
fn rendered_sf2_sfz_and_wavkit_bend_up_down_and_return_to_center() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut writer = hound::WavWriter::create(
        root.join("tone.wav"),
        hound::WavSpec {
            channels: 1,
            sample_rate: 48000,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    for i in 0..70_000 {
        writer
            .write_sample(
                (2.0 * std::f64::consts::PI * 440. * i as f64 / 48000.).sin() as f32 * 0.2,
            )
            .unwrap();
    }
    writer.finalize().unwrap();
    fs::write(
        root.join("test.sfz"),
        "<region> sample=tone.wav lokey=69 hikey=69 pitch_keycenter=66",
    )
    .unwrap();
    fs::write(
        root.join("test.json"),
        json!({"version":1,"name":"Tone","zones":[
            {"key":69,"pitch_keycenter":66,"sample":"tone.wav"}
        ]})
        .to_string(),
    )
    .unwrap();

    for (kind, file, preset, channel) in [
        ("sf2", "", "gm.flute", 0),
        ("sfz", "test.sfz", "sfz.default", 0),
        ("wavkit", "test.json", "wavkit.default", 9),
    ] {
        let mut client = Client::new(root);
        client.ok(json!({"op":"create","path":format!("project-{kind}")}));
        let id = client.track("midi");
        if kind == "sf2" {
            client.bind(&id, preset);
        } else {
            client.ok(json!({"op":"sound_register","sound_id":"tone","format":kind,"path":file}));
            client.ok(json!({"op":"sound_bind","track_id":id,"sound_id":"tone","preset_id":preset,"midi_channel":channel}));
        }
        let mut n = note(69, 0., 2.);
        n["channel"] = json!(channel);
        client.ok(json!({"op":"midi_edit","track_id":id,"notes":[n],
            "pitch_bend":[bend(0.5,8191,channel),bend(1.,-8192,channel),bend(1.5,0,channel)]}));
        let path = format!("{kind}.wav");
        client.ok(json!({"op":"export_wav","path":path,"end_samples":48000}));
        let pcm = left(&root.join(path));
        let nominal = if kind == "sf2" {
            440.
        } else {
            440. * 2f64.powf(3. / 12.)
        };
        assert_bends(&pcm, nominal, if kind == "sf2" { 0.025 } else { 0.003 });
        assert!((frequency(&pcm[4000..10000], nominal) - nominal).abs() < 5.);
    }
}
