mod support;

use serde_json::{json, Value};
use std::{f32::consts::TAU, fs, path::Path};
use support::{cc, note, Client};

const RATE: u32 = 48_000;

fn pcm(path: &Path, channels: u16, frames: usize, sample: impl Fn(usize) -> f32) {
    let mut writer = hound::WavWriter::create(
        path,
        hound::WavSpec {
            channels,
            sample_rate: RATE,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    for frame in 0..frames {
        let value = sample(frame);
        for _ in 0..channels {
            writer.write_sample(value).unwrap();
        }
    }
    writer.finalize().unwrap();
}

#[test]
fn limiter_lifecycle_and_driven_transients() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut client = Client::new(root);
    client.create();
    let track = client.track("audio");
    pcm(&root.join("transients.wav"), 2, RATE as usize, |i| {
        if i % 8_192 == 8_191 {
            10f32.powf(-3. / 20.)
        } else {
            0.05 * (TAU * 220. * i as f32 / RATE as f32).sin()
        }
    });
    client.ok(json!({"op":"audio_import","track_id":track,"path":"transients.wav"}));
    let render = |client: &mut Client, out_dir: &str| {
        client.ok(
            json!({"op":"render_bundle","out_dir":out_dir,"track_ids":"all","end_samples":RATE}),
        )
    };
    let dry = render(&mut client, "dry");
    let attached =
        client.ok(json!({"op":"effect_attach","track_id":"master_bus","effect_id":"limiter"}));
    assert_eq!(
        attached["effect"]["parameters"],
        json!({"enable":1.,"drive_db":0.,"ceiling_db":-1.,"release_ms":60.})
    );
    client.ok(
        json!({"op":"effect_set","track_id":"master","effect_id":"limiter",
        "parameters":{"enable":2.,"drive_db":20.,"ceiling_db":-20.,"release_ms":1.}}),
    );
    let query = client.ok(json!({"op":"effect_query","track_id":"master","effect_id":"limiter"}));
    assert_eq!(
        query["effect"]["parameters"],
        json!({"enable":1.,"drive_db":18.,"ceiling_db":-12.,"release_ms":5.})
    );
    client.ok(
        json!({"op":"effect_set","track_id":"master","effect_id":"limiter",
        "parameters":{"drive_db":12.,"ceiling_db":-1.,"release_ms":60.}}),
    );
    client.ok(json!({"op":"mix_set","track_id":"master","gain_db":3.}));
    let limited = render(&mut client, "limited");
    let dry = &dry["master"]["metrics"];
    let measured = &limited["master"]["metrics"];
    assert!((dry["peak_dbfs"].as_f64().unwrap() + 3.).abs() < 0.05);
    assert!((-1.05..=-0.95).contains(&measured["peak_dbfs"].as_f64().unwrap()));
    assert_eq!(measured["clipped_samples"], 0);
    assert!(
        measured["rms_dbfs"].as_f64().unwrap() > dry["rms_dbfs"].as_f64().unwrap() + 4.,
        "{measured}"
    );
    assert_eq!(limited["tracks"][0]["metrics"], *dry);

    client.ok(
        json!({"op":"effect_attach","track_id":"master","effect_id":"eq",
        "parameters":{"master_gain":3.}}),
    );
    let with_eq = render(&mut client, "with-eq");
    assert_eq!(with_eq["master"]["metrics"]["clipped_samples"], 0);
    assert!(with_eq["master"]["metrics"]["peak_dbfs"].as_f64().unwrap() <= -0.95);
    render(&mut client, "repeated");
    assert_eq!(
        fs::read(root.join("with-eq/master.wav")).unwrap(),
        fs::read(root.join("repeated/master.wav")).unwrap()
    );
    client.ok(json!({"op":"effect_remove","track_id":"master_bus","effect_id":"limiter"}));
    assert_eq!(
        client.call(json!({"op":"effect_query","track_id":"master","effect_id":"limiter"}))
            ["error_code"],
        "effect_missing"
    );

    client.ok(
        json!({"op":"project_apply","mode":"merge","project":{"tracks":[{
            "track_id":track,"mix":{"gain_db":6.},"effects":[
                {"effect_id":"limiter","parameters":{"drive_db":12.,"ceiling_db":0.}}
            ]
        }]}}),
    );
    let stem = &render(&mut client, "track")["tracks"][0]["metrics"];
    assert_eq!(stem["clipped_samples"], 0);
    assert!((-0.05..=0.).contains(&stem["peak_dbfs"].as_f64().unwrap()));
}

#[test]
fn five_track_32_bar_sampler_arrangement_fits_render_budget() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    pcm(&root.join("ride.wav"), 1, RATE as usize, |i| {
        let t = i as f32 / RATE as f32;
        0.32 * (TAU * 3179. * t).sin() * (-6. * t).exp()
    });
    pcm(&root.join("strings.wav"), 1, 12_000, |i| {
        let t = i as f32 / RATE as f32;
        0.3 * ((TAU * 220. * t).sin() + 0.2 * (TAU * 440. * t).sin())
    });
    fs::write(
        root.join("kit.json"),
        json!({"name":"Jazz kit","version":1,"zones":[
            {"note":51,"sample":"ride.wav"},
            {"note":36,"sample":"ride.wav","gain_db":-3},
            {"note":38,"sample":"ride.wav","gain_db":-5}
        ]})
        .to_string(),
    )
    .unwrap();
    fs::write(
        root.join("guitar.sfz"),
        "<group> sample=strings.wav loop_mode=loop_sustain loop_start=2000 loop_end=10000 ampeg_release=0.08\n\
         <region> lokey=45 hikey=51 pitch_keycenter=48\n\
         <region> lokey=52 hikey=58 pitch_keycenter=55\n\
         <region> lokey=59 hikey=65 pitch_keycenter=62\n\
         <region> lokey=66 hikey=72 pitch_keycenter=69\n",
    )
    .unwrap();
    fs::write(
        root.join("bass.sfz"),
        "<region> sample=strings.wav lokey=36 hikey=47 pitch_keycenter=43 \
         loop_mode=loop_continuous loop_start=2000 loop_end=10000 ampeg_release=0.12",
    )
    .unwrap();
    fs::copy(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("wave0/0C_sf2_spike/control.sf2"),
        root.join("lead.sf2"),
    )
    .unwrap();
    let mut client = Client::new(root);
    for (id, format, path) in [
        ("kit", "wavkit", "kit.json"),
        ("guitar", "sfz", "guitar.sfz"),
        ("bass", "sfz", "bass.sfz"),
        ("lead", "sf2", "lead.sf2"),
    ] {
        client.ok(json!({"op":"sound_register","sound_id":id,"format":format,"path":path}));
    }
    let drums: Vec<_> = (0..32)
        .flat_map(|bar| {
            let start = (bar * 4) as f64;
            (0..11).map(move |hit| {
                let key = [51, 36, 51, 38, 51, 51, 36, 51, 38, 51, 51][hit];
                note(key, start + hit as f64 / 3., 0.25)
            })
        })
        .collect();
    let guitar: Vec<_> = (0..250)
        .map(|i| note([48, 55, 59, 64, 67, 64, 59, 55][i % 8], i as f64 / 2., 0.9))
        .collect();
    let bass: Vec<_> = (0..128)
        .map(|i| note([43, 40, 41, 45][i % 4], i as f64, 0.8))
        .collect();
    let lead: Vec<_> = (0..64)
        .map(|i| note([60, 62, 64, 67][i % 4], i as f64 * 2., 1.5))
        .collect();
    let strings: Vec<_> = (0..32)
        .flat_map(|i| [55, 60, 64].map(|key| note(key, i as f64 * 4., 3.8)))
        .collect();
    client.create();
    let tracks: Vec<Value> = [
        ("drums", "kit", drums),
        ("guitar", "guitar", guitar),
        ("bass", "bass", bass),
        ("lead", "lead", lead),
        ("strings", "lead", strings),
    ]
    .into_iter()
    .map(|(track, sound, notes)| {
        json!({"track_id":track,"sound":{"sound_id":sound},"notes":notes,"mix":{"gain_db":-12.}})
    })
    .collect();
    client.ok(
        json!({"op":"project_apply","project":{"sample_rate":RATE,"timeline":{"bpm":76.8},
        "master":{"effects":[{"effect_id":"limiter","parameters":{"drive_db":12.}}]},
        "tracks":tracks}}),
    );
    let bundle = client.ok(
        json!({"op":"render_bundle","out_dir":"out","track_ids":"all",
        "end_beat":128.,"tail_seconds":0.1}),
    );
    assert_eq!(bundle["content_samples"], 4_800_000);
    assert_eq!(bundle["tail_samples"], 4_800);
    let metrics = &bundle["master"]["metrics"];
    assert_eq!(metrics["clipped_samples"], 0);
    assert!(metrics["peak_dbfs"].as_f64().unwrap() <= -0.95);
    assert!(metrics["rms_dbfs"].as_f64().unwrap() > -24., "{metrics}");
    let stems = bundle["tracks"].as_array().unwrap();
    assert_eq!(stems.len(), 5);
    for stem in stems {
        assert_eq!(stem["metrics"]["silent"], false, "{stem}");
        assert_eq!(stem["metrics"]["clipped_samples"], 0, "{stem}");
    }

    // The same sampler stays over budget if sustain holds the voices until
    // the end. Preserve an existing artifact when preflight rejects it.
    let notes: Vec<_> = (0..100).map(|i| note(55, i as f64 / 8., 0.5)).collect();
    client.ok(json!({"op":"project_apply","project":{"tracks":[{
        "track_id":"held","sound":{"sound_id":"guitar"},"notes":notes,"cc":[cc(64,0.,127)]
    }]}}));
    fs::write(root.join("out/master.wav"), b"previous master").unwrap();
    let rejected = client.call(json!({"op":"render_bundle","out_dir":"out","end_beat":128.}));
    assert_eq!(rejected["error_code"], "render_budget_exceeded");
    assert_eq!(
        fs::read(root.join("out/master.wav")).unwrap(),
        b"previous master"
    );
}
