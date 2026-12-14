mod support;

use serde_json::{json, Value};
use std::fs;
use support::Client;

fn delay(time_ms: f64, feedback: f64) -> Value {
    json!({"effect_id":"delay","parameters":{"time_ms":time_ms,"feedback":feedback,"blend":1.}})
}

fn impulse(client: &mut Client, root: &std::path::Path, rate: u32) -> String {
    let track = client.track("audio");
    let mut wav = hound::WavWriter::create(
        root.join("impulse.wav"),
        hound::WavSpec {
            channels: 2,
            sample_rate: rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    wav.write_sample(0.5f32).unwrap();
    wav.write_sample(0f32).unwrap();
    wav.finalize().unwrap();
    client.ok(json!({"op":"audio_import","track_id":track,"path":"impulse.wav"}));
    track
}

#[test]
fn delay_renders_audio_at_both_rate_limits_and_reports_tail_truncation() {
    for rate in [8_000, 192_000] {
        let dir = tempfile::tempdir().unwrap();
        let mut client = Client::new(dir.path());
        client.ok(json!({"op":"create","path":"project","sample_rate":rate}));
        let track = impulse(&mut client, dir.path(), rate);
        client.ok(
            json!({"op":"project_apply","mode":"merge","project":{"tracks":[{
                "track_id":track,"effects":[delay(10.,0.)]
            }]}}),
        );
        let frames = rate / 100;
        let rendered = client.ok(json!({"op":"export_stem","track_id":track,
            "path":"echo.wav","start_samples":1,"end_samples":2}));
        assert_eq!(rendered["tail_samples"], frames);
        assert!(rendered.get("tail_truncated").is_none());
        let pcm: Vec<_> = hound::WavReader::open(dir.path().join("echo.wav"))
            .unwrap()
            .samples::<f32>()
            .map(Result::unwrap)
            .collect();
        assert_eq!(pcm.len(), (frames as usize + 1) * 2);
        assert!(pcm[(frames as usize - 1) * 2] > 0.3);
        assert!(pcm
            .iter()
            .enumerate()
            .all(|(i, &v)| i == (frames as usize - 1) * 2 || v == 0.));

        if rate == 8_000 {
            client.ok(
                json!({"op":"effect_set","track_id":track,"effect_id":"delay",
                "parameters":{"time_ms":2000.,"feedback":0.92}}),
            );
            let capped = client.ok(json!({"op":"render_bundle","out_dir":"tail","end_samples":1}));
            assert_eq!(capped["tail_samples"], 60 * rate);
            assert_eq!(capped["tail_truncated"], true);
            let cropped = client.ok(json!({"op":"export_stem","track_id":track,
                "path":"no-tail.wav","end_samples":1,"tail_seconds":0}));
            assert_eq!(cropped["tail_samples"], 0);
            assert_eq!(cropped["tail_truncated"], true);
        }
    }
}

#[test]
fn weighted_work_counts_both_preroll_and_effect_tail() {
    let dir = tempfile::tempdir().unwrap();
    let mut client = Client::new(dir.path());
    client.ok(json!({"op":"create","path":"project","sample_rate":192000}));
    let tracks: Vec<_> = (0..17)
        .map(|i| {
            json!({"track_id":format!("audio-{i}"),
        "kind":"audio","effects":[delay(2000.,0.92)]})
        })
        .collect();
    client.ok(json!({"op":"project_apply","mode":"merge","project":{
        "tracks":tracks,"master":{"effects":[delay(2000.,0.92)]}
    }}));
    // 4M preroll + 60s tail at 192 kHz, across 18 chains weighing 4 each.
    // Either part alone, or both parts at the old flat cost, fits the ceiling.
    fs::write(dir.path().join("previous.wav"), b"previous").unwrap();
    let failure = client.call(json!({"op":"export_wav","path":"previous.wav",
        "start_samples":4_000_000,"end_samples":4_000_001}));
    assert_eq!(failure["error_code"], "render_budget_exceeded", "{failure}");
    assert_eq!(
        fs::read(dir.path().join("previous.wav")).unwrap(),
        b"previous"
    );
}

#[test]
fn stereo_state_preflight_totals_tracks_and_master_before_rendering() {
    let dir = tempfile::tempdir().unwrap();
    let mut client = Client::new(dir.path());
    client.ok(json!({"op":"create","path":"project","sample_rate":192000}));
    let tracks: Vec<_> = (0..43)
        .map(|i| {
            json!({"track_id":format!("audio-{i}"),
        "kind":"audio","effects":[delay(2000.,0.)]})
        })
        .collect();
    client.ok(json!({"op":"project_apply","mode":"merge","project":{
        "tracks":tracks,"master":{"effects":[delay(2000.,0.)]}
    }}));
    // The track buffers alone fit in 128 MiB. The master line exceeds the cap.
    let failure = client.call(json!({"op":"export_wav","path":"oom.wav",
        "end_samples":1,"tail_seconds":0}));
    assert_eq!(
        failure["error_code"], "effect_state_memory_budget_exceeded",
        "{failure}"
    );
    assert_eq!(failure["limit_bytes"], 128 * 1024 * 1024);
    assert!(failure["requested_bytes"].as_u64().unwrap() >= 44 * 8 * 384_000);
    assert!(!dir.path().join("oom.wav").exists());
    client.ok(
        json!({"op":"export_stem","path":"stem.wav","track_id":"audio-0",
        "end_samples":1,"tail_seconds":0}),
    );
}
