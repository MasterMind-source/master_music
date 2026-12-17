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
fn three_minute_mix_with_eq_reverb_and_master_limiter_fits_work_budget() {
    let dir = tempfile::tempdir().unwrap();
    let mut client = Client::new(dir.path());
    let rate = 48_000;
    let frames = 180 * rate;
    client.ok(json!({"op":"create","path":"project","schema_version":"1.0","sample_rate":rate}));
    let mut track_ids = vec![impulse(&mut client, dir.path(), rate)];
    track_ids.extend((1..16).map(|i| format!("audio-{i}")));
    let tracks: Vec<_> = track_ids
        .iter()
        .map(|id| {
            json!({"track_id":id,"kind":"audio","effects":[
                {"effect_id":"eq","parameters":{
                    "hp_freq":80.,"low_gain":-2.,"band2_gain":2.,"high_gain":1.
                }},
                {"effect_id":"reverb","parameters":{"blend":0.3}}
            ]})
        })
        .collect();
    client.ok(json!({"op":"project_apply","mode":"merge","project":{
        "tracks":tracks,"master":{"effects":[{"effect_id":"limiter"}]}
    }}));
    for id in &track_ids[1..] {
        client.ok(json!({"op":"audio_import","track_id":id,"path":"impulse.wav"}));
    }
    // New projects default to 2.0. Merge and reopen must not upgrade this legacy mix.
    assert_eq!(client.ok(json!({"op":"reopen"}))["schema_version"], "1.0");
    let exported = client.ok(json!({"op":"export_wav","path":"mix.wav","end_samples":frames}));
    assert_eq!(exported["content_samples"], frames);
    assert_eq!(exported["tail_samples"], 0);
    assert!(exported.get("tail_truncated").is_none());
    let wav = hound::WavReader::open(dir.path().join("mix.wav")).unwrap();
    assert_eq!(wav.spec().sample_rate, rate);
    assert_eq!(wav.duration(), frames);
    assert!(exported.get("gr_stats").is_none());
    if let Some(binary) = std::env::var_os("HME_V021_BINARY") {
        drop(client);
        let mut old = Client::with_binary(dir.path(), binary.as_ref(), &[]);
        old.ok(json!({"op":"open","path":"project"}));
        old.ok(json!({"op":"export_wav","path":"old.wav","end_samples":frames}));
        // Compare the float bits, including signed zero, without loading both WAVs.
        let old_wav = hound::WavReader::open(dir.path().join("old.wav")).unwrap();
        let bits = |r: hound::WavReader<std::io::BufReader<fs::File>>| {
            r.into_samples::<f32>().map(|s| s.unwrap().to_bits())
        };
        assert!(bits(wav).eq(bits(old_wav)));
        eprintln!("Schema 1.0 v0.2.1 PCM equal: {} stereo frames", frames);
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
    // 9M preroll + 60s tail at 192 kHz, across 18 chains weighing 3 each.
    // Either part alone fits the ceiling.
    fs::write(dir.path().join("previous.wav"), b"previous").unwrap();
    let failure = client.call(json!({"op":"export_wav","path":"previous.wav",
        "start_samples":9_000_000,"end_samples":9_000_001}));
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
