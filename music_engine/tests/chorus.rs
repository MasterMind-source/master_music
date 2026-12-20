mod support;

use serde_json::{json, Value};
use std::fs;
use support::Client;

#[test]
fn chorus_validates_edits_and_saved_projects_and_renders_a_stereo_tail() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut client = Client::new(root);
    client.create();
    let bad = json!({"rate_hz": 20., "depth_ms": 10.});
    let edit = |op, parameters| json!({"op":op,"track_id":"master","effect_id":"chorus","parameters":parameters});
    assert_eq!(
        client.call(edit("effect_attach", &bad))["error_code"],
        "effect_parameter_range"
    );
    let params = json!({"rate_hz":5.,"depth_ms":10.,"feedback":0.6,"width":1.,"blend":1.});
    client.ok(edit("effect_attach", &params));
    assert_eq!(
        client.call(edit("effect_set", &bad))["error_code"],
        "effect_parameter_range"
    );
    client.ok(json!({"op":"save"}));
    client.ok(json!({"op":"close"}));

    let file = root.join("project/project.mproj.json");
    let saved = fs::read(&file).unwrap();
    let mut corrupted: Value = serde_json::from_slice(&saved).unwrap();
    corrupted["master"]["effects"][0]["parameters"]["rate_hz"] = bad["rate_hz"].clone();
    fs::write(&file, corrupted.to_string()).unwrap();
    let open = json!({"op":"open","path":"project"});
    assert_eq!(
        client.call(open.clone())["error_code"],
        "effect_parameter_range"
    );
    fs::write(&file, saved).unwrap();
    client.ok(open);
    let track = client.track("audio");
    let mut wav = hound::WavWriter::create(
        root.join("impulse.wav"),
        hound::WavSpec {
            channels: 1,
            sample_rate: 48_000,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    wav.write_sample(0.5f32).unwrap();
    wav.finalize().unwrap();
    client.ok(json!({"op":"audio_import","track_id":track,"path":"impulse.wav"}));
    let result = client.ok(json!({"op":"render_bundle","out_dir":"chorus","end_samples":1}));
    let tail = result["tail_samples"].as_u64().unwrap();
    assert!(tail > 1200);
    let pcm: Vec<_> = hound::WavReader::open(root.join("chorus/master.wav"))
        .unwrap()
        .samples::<f32>()
        .map(Result::unwrap)
        .collect();
    assert_eq!(pcm.len(), (1 + tail as usize) * 2);
    assert!(pcm
        .as_chunks::<2>()
        .0
        .iter()
        .any(|s| (s[0] - s[1]).abs() > 0.05));
}
