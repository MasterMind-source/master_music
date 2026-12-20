mod support;

use serde_json::{json, Value};
use std::{fs, io::Cursor, path::Path};
use support::Client;

const RATE: u32 = 48_000;

fn tone(path: &Path, frames: usize, hz: f32) {
    let mut writer = hound::WavWriter::create(
        path,
        hound::WavSpec {
            channels: 1,
            sample_rate: RATE,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    for i in 0..frames {
        writer
            .write_sample(0.2 * (std::f32::consts::TAU * hz * i as f32 / RATE as f32).sin())
            .unwrap();
    }
    writer.finalize().unwrap();
}

#[test]
fn legacy_effects_round_trip_and_master_renders() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut client = Client::new(root);
    client.ok(json!({"op":"create","path":"project","schema_version":"1.0"}));
    let track = client.track("audio");
    tone(&root.join("tone.wav"), 12_000, 100.);
    client.ok(json!({"op":"audio_import","track_id":track,"path":"tone.wav"}));
    let apply = |effects: Value| json!({"op":"project_apply","mode":"merge","project":{"master":{"effects":effects}}});
    let legacy_effects = json!([
        {"effect_id":"eq","parameters":{
            "low_gain":0.,"band1_gain":0.,"band2_gain":0.,"band3_gain":0.,
            "band4_gain":0.,"high_gain":0.,"master_gain":0.,"enable":1.
        }},
        {"effect_id":"reverb","parameters":{"blend":0.5,"room_size":0.5,"enable":1.}}
    ]);
    client.ok(apply(legacy_effects.clone()));
    let params = |client: &mut Client, id| {
        client.ok(json!({"op":"effect_query","track_id":"master","effect_id":id}))["effect"]
            ["parameters"]
            .clone()
    };
    assert_eq!(params(&mut client, "eq")["hp_freq"], 0.);
    assert_eq!(params(&mut client, "eq")["lp_freq"], 0.);
    assert_eq!(params(&mut client, "reverb")["damping"], 0.45);
    assert_eq!(params(&mut client, "reverb")["pre_delay_ms"], 0.);
    let render = |client: &mut Client, out_dir| {
        client.ok(
            json!({"op":"render_bundle","out_dir":out_dir,"track_ids":"all",
            "end_samples":24_000}),
        )
    };
    let full_defaults = render(&mut client, "full-defaults");
    client.ok(json!({"op":"save"}));
    client.ok(json!({"op":"close"}));

    // Produce the saved v0.1.2 parameter shape while preserving the rest of the document.
    let project = root.join("project/project.mproj.json");
    let mut legacy: Value = serde_json::from_slice(&fs::read(&project).unwrap()).unwrap();
    for (index, keys) in [
        (0, ["hp_freq", "lp_freq"]),
        (1, ["damping", "pre_delay_ms"]),
    ] {
        let parameters = legacy["master"]["effects"][index]["parameters"]
            .as_object_mut()
            .unwrap();
        for key in keys {
            assert!(parameters.remove(key).is_some());
        }
    }
    let write = |project_value: &Value| fs::write(&project, project_value.to_string()).unwrap();
    let open = json!({"op":"open","path":"project"});
    write(&legacy);
    client.ok(open.clone());
    render(&mut client, "legacy");
    client.ok(json!({"op":"save"}));
    client.ok(json!({"op":"close"}));
    let saved: Value = serde_json::from_slice(&fs::read(&project).unwrap()).unwrap();
    assert_eq!(saved["master"]["effects"], legacy["master"]["effects"]);
    client.ok(open.clone());
    render(&mut client, "reopened");
    for version in ["legacy", "reopened"] {
        assert_eq!(
            fs::read(root.join("full-defaults/master.wav")).unwrap(),
            fs::read(root.join(version).join("master.wav")).unwrap()
        );
    }

    let mut invalid_apply = legacy_effects.clone();
    invalid_apply[0]["parameters"]["unexpected"] = json!(0.);
    assert_eq!(
        client.call(apply(invalid_apply))["error_code"],
        "effect_parameter_invalid"
    );
    client.ok(apply(json!([
        {"effect_id":"eq","parameters":{"hp_freq":1000.,"lp_freq":4000.}},
        {"effect_id":"reverb","parameters":{"blend":1.,"damping":0.8,"pre_delay_ms":50.}}
    ])));
    let active = render(&mut client, "filtered-wet");
    let mut master = hound::WavReader::open(root.join("filtered-wet/master.wav")).unwrap();
    let master: Vec<_> = master.samples::<f32>().map(Result::unwrap).collect();
    assert!(master[..2 * 3500].iter().all(|&sample| sample == 0.));
    assert!(master[2 * 3700..].iter().any(|sample| sample.abs() > 1e-6));
    assert_eq!(
        active["tracks"][0]["metrics"],
        full_defaults["tracks"][0]["metrics"]
    );
    let legacy_master = hound::WavReader::open(root.join("legacy/master.wav")).unwrap();
    let legacy_peak = legacy_master
        .into_samples::<f32>()
        .map(|s| s.unwrap().abs())
        .fold(0., f32::max);
    let active_peak = master.into_iter().map(f32::abs).fold(0., f32::max);
    assert!(active_peak < legacy_peak * 0.1);

    client.ok(json!({"op":"close"}));
    for (key, value, expected) in [
        ("unexpected", Some(0.), "effect_parameter_invalid"),
        ("band2_gain", None, "effect_parameter_invalid"),
        ("hp_freq", Some(2001.), "effect_parameter_range"),
    ] {
        let mut invalid = legacy.clone();
        let parameters = invalid["master"]["effects"][0]["parameters"]
            .as_object_mut()
            .unwrap();
        if let Some(value) = value {
            parameters.insert(key.into(), json!(value));
        } else {
            parameters.remove(key).unwrap();
        }
        write(&invalid);
        assert_eq!(client.call(open.clone())["error_code"], expected);
    }
}

#[test]
fn sampler_mapping_labels_and_audible_silent_probes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("nested")).unwrap();
    let basename = format!("{}..hit.wav", "音".repeat(15));
    tone(&root.join("nested").join(&basename), 24_000, 3000.);
    fs::write(
        root.join("kit.json"),
        json!({"name":"Probe Kit","version":1,"zones":[
            {"key":36,"sample":format!("nested/{basename}")},
            {"key":41,"lokey":40,"hikey":42,"sample":format!("nested/{basename}")}
        ]})
        .to_string(),
    )
    .unwrap();
    let mut client = Client::new(root);
    client.ok(json!({"op":"sound_register","sound_id":"kit","path":".","format":"wavkit"}));
    let mut query = json!({"op":"sound_mapping","sound_id":"kit","preset_id":"wavkit.default",
        "probes":[{"pitch":36,"velocity":127},{"pitch":37,"velocity":127}]});
    let result = client.ok(query.clone());
    assert_eq!(result["probe_schema_version"], 1);
    assert_eq!(result["key_labels"], json!({"36":["音".repeat(13)]}));
    assert_eq!(
        result["ranges"],
        json!([[36, 36, 1, 127], [40, 42, 1, 127]])
    );
    let audible = &result["measurements"][0];
    assert_eq!(audible["status"], "measured_audible");
    assert!(audible["peak"].as_f64().unwrap() > 0.);
    assert!(audible["rms_dbfs"].as_f64().unwrap().is_finite());
    assert!(audible["k_weighted_lufs"].as_f64().unwrap().is_finite());
    assert!((audible["spectral_centroid_hz"].as_f64().unwrap() - 3000.).abs() < 4.);
    assert!(audible["spectrum_bands"]["presence"].as_f64().unwrap() > 0.99);
    assert_eq!(
        result["measurements"][1],
        json!({"pitch":37,"velocity":127,"peak":0.0,
        "status":"measured_silent","channel":null})
    );
    query["known_version"] = result["resource_version"].clone();
    let cached = client.ok(query.clone());
    assert_eq!(cached.get("key_labels"), None);
    assert_eq!(cached.get("ranges"), None);
    assert_eq!(cached["measurements"], result["measurements"]);

    fs::write(
        root.join("probe.sfz"),
        format!(
            "<region> key=36 sample=nested/{basename}\n<region> lokey=40 hikey=42 sample=nested/{basename}"
        ),
    )
    .unwrap();
    client.ok(json!({"op":"sound_register","sound_id":"sfz","path":"probe.sfz","format":"sfz"}));
    let sfz = client.ok(json!({"op":"sound_mapping","sound_id":"sfz","preset_id":"sfz.default"}));
    assert_eq!(sfz["key_labels"], result["key_labels"]);
    assert_eq!(sfz["ranges"], result["ranges"]);

    tone(&root.join("nested").join(&basename), 24_000, 500.);
    client.ok(json!({"op":"sound_register","sound_id":"kit","path":".","format":"wavkit","overwrite":true}));
    let replaced = client.ok(query);
    assert_ne!(replaced["resource_version"], result["resource_version"]);
    assert_eq!(replaced["ranges"], result["ranges"]);
    let centroid = replaced["measurements"][0]["spectral_centroid_hz"]
        .as_f64()
        .unwrap();
    assert!((centroid - 500.).abs() < 4.);
}

fn chunk(id: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = id.to_vec();
    out.extend((data.len() as u32).to_le_bytes());
    out.extend(data);
    if !data.len().is_multiple_of(2) {
        out.push(0);
    }
    out
}

fn name_field(name: &str) -> Vec<u8> {
    let mut field = name.as_bytes().to_vec();
    assert!(field.len() < 20);
    field.resize(20, 0);
    field
}

fn words(out: &mut Vec<u8>, words: &[u16]) {
    out.extend(words.iter().flat_map(|word| word.to_le_bytes()));
}

fn label_font(include_drum_bank: bool, pitched_high_key: u8) -> Vec<u8> {
    const SAMPLE_FRAMES: u32 = 4800;
    let mut info = b"INFO".to_vec();
    info.extend(chunk(b"ifil", &[2, 0, 1, 0]));
    let mut sdta = b"sdta".to_vec();
    let mut pcm: Vec<u8> = (0..SAMPLE_FRAMES)
        .flat_map(|i| {
            let phase = std::f32::consts::TAU * 440. * i as f32 / RATE as f32;
            ((phase.sin() * 12000.) as i16).to_le_bytes()
        })
        .collect();
    pcm.extend([0; 92]);
    sdta.extend(chunk(b"smpl", &pcm));

    // Both banks share one instrument, with separate preset key ranges.
    let mut phdr = Vec::new();
    let preset_count = if include_drum_bank { 2 } else { 1 };
    let headers = [("Pitched", 0, 0), ("Drums", 128, 1)];
    for (name, bank, bag) in
        headers
            .into_iter()
            .take(preset_count)
            .chain([("EOP", 0, preset_count as u16)])
    {
        phdr.extend(name_field(name));
        words(&mut phdr, &[0, bank, bag, 0, 0, 0, 0, 0, 0]);
    }
    let mut pbag = Vec::new();
    words(&mut pbag, &[0, 0, 2, 0, 4, 0][..(preset_count + 1) * 2]);
    let mut pgen = Vec::new();
    for high_key in [pitched_high_key, 71].into_iter().take(preset_count) {
        words(&mut pgen, &[43, u16::from_le_bytes([0, high_key]), 41, 0]);
    }
    words(&mut pgen, &[60, 0]);

    let zones = [
        ("Zulu", 36, 36, 1),
        ("dir/..A\t", 36, 36, 1),
        ("C:\\hidden\\Bravo", 36, 36, 1),
        ("Charlie", 36, 36, 1),
        ("Charlie", 36, 36, 1),
        ("..", 36, 36, 1),
        ("ROM", 35, 35, 0x8001),
        ("Triad", 40, 42, 1),
        ("Wide", 45, 48, 1),
        ("Intersected", 71, 79, 1),
    ];
    let mut inst = name_field("Instrument");
    words(&mut inst, &[0]);
    inst.extend(name_field("EOI"));
    words(&mut inst, &[zones.len() as u16]);
    let mut ibag = Vec::new();
    let mut igen = Vec::new();
    let mut shdr = Vec::new();
    for (i, (name, low, high, kind)) in zones.into_iter().enumerate() {
        words(&mut ibag, &[2 * i as u16, 0]);
        words(
            &mut igen,
            &[43, u16::from_le_bytes([low, high]), 53, i as u16],
        );
        shdr.extend(name_field(name));
        for value in [0, SAMPLE_FRAMES, 8, SAMPLE_FRAMES - 8, RATE] {
            shdr.extend(value.to_le_bytes());
        }
        shdr.extend([60, 0]);
        words(&mut shdr, &[0, kind]);
    }
    words(&mut ibag, &[2 * zones.len() as u16, 0]);
    words(&mut igen, &[60, 0]);
    shdr.extend(name_field("EOS"));
    shdr.extend([0; 26]);
    let mut pdta = b"pdta".to_vec();
    for (id, data) in [
        (b"phdr", phdr.as_slice()),
        (b"pbag", &pbag),
        (b"pmod", &[0; 10]),
        (b"pgen", &pgen),
        (b"inst", &inst),
        (b"ibag", &ibag),
        (b"imod", &[0; 10]),
        (b"igen", &igen),
        (b"shdr", &shdr),
    ] {
        pdta.extend(chunk(id, data));
    }
    let mut body = b"sfbk".to_vec();
    for list in [info, sdta, pdta] {
        body.extend(chunk(b"LIST", &list));
    }
    chunk(b"RIFF", &body)
}

#[test]
fn sf2_labels_use_effective_zones_and_bound_sanitized_names() {
    let font = oxisynth::SoundFont::load(&mut Cursor::new(label_font(true, 71))).unwrap();
    let pitched = font.preset_key_labels(0, 0, 4096).unwrap();
    assert_eq!(pitched.keys().copied().collect::<Vec<_>>(), [36, 71]);
    assert_eq!(pitched[&36], ["A", "Bravo", "Charlie"]);
    assert_eq!(pitched[&71], ["Intersected"]);
    let drums = font.preset_key_labels(128, 0, 4096).unwrap();
    assert_eq!(
        drums.keys().copied().collect::<Vec<_>>(),
        [36, 40, 41, 42, 71]
    );
    for key in 40..=42 {
        assert_eq!(drums[&key], ["Triad"]);
    }
    assert!(font.preset_key_labels(128, 0, 9).is_none());
    assert!(font.preset_sample_ranges(128, 0, 9).is_none());
    assert!(font.preset_key_labels(128, 1, 4096).is_none());
    assert_eq!(
        oxisynth::sample_label(&format!("C:\\host\\..\t{}\n", "音".repeat(15))).unwrap(),
        "音".repeat(13)
    );
}

#[test]
fn sf2_mapping_version_tracks_preset_channel_and_file_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("font.sf2"), label_font(true, 36)).unwrap();
    let mut client = Client::new(root);
    client.ok(json!({"op":"sound_register","sound_id":"sf2.fixture","path":"font.sf2"}));
    let mut query = json!({"op":"sound_mapping","sound_id":"sf2.fixture","preset_id":"sf2.b0.p0"});
    let initial = client.ok(query.clone());
    query["known_version"] = initial["resource_version"].clone();
    assert!(client.ok(query.clone()).get("ranges").is_none());
    client.ok(
        json!({"op":"sound_update","sound_id":"sf2.fixture","presets":[
            {"preset_id":"sf2.b0.p0","name":"Fixture","bank":0,"program":0,"midi_channel":9}
        ]}),
    );
    let channel_changed = client.ok(query.clone());
    assert_ne!(
        channel_changed["resource_version"],
        initial["resource_version"]
    );
    assert_eq!(channel_changed["ranges"], initial["ranges"]);

    fs::write(root.join("replacement.sf2"), label_font(true, 71)).unwrap();
    fs::rename(root.join("replacement.sf2"), root.join("font.sf2")).unwrap();
    query["known_version"] = channel_changed["resource_version"].clone();
    let replaced = client.ok(query);
    assert_ne!(
        replaced["resource_version"],
        channel_changed["resource_version"]
    );
    assert_ne!(replaced["ranges"], channel_changed["ranges"]);
}

#[test]
fn sf2_channel_nine_prefers_drum_bank_and_falls_back_to_bound_bank() {
    // Key 41 is playable only in bank 128. Key 36 is playable in bank 0.
    for (include_drum_bank, pitch) in [(false, 36), (true, 41)] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("kit.sf2"), label_font(include_drum_bank, 36)).unwrap();
        let mut client = Client::new(root);
        client.create();
        let track = client.track("midi");
        client.ok(json!({"op":"sound_register","sound_id":"sf2.kit","path":"kit.sf2"}));
        client.ok(
            json!({"op":"sound_bind","track_id":track,"sound_id":"sf2.kit",
            "preset_id":"sf2.b0.p0","midi_channel":0}),
        );
        client.ok(json!({"op":"midi_edit","track_id":track,"notes":[
            {"pitch":pitch,"start":0,"length":0.5,"velocity":96,"channel":9}
        ]}));
        for (op, path) in [("export_wav", "mix.wav"), ("export_stem", "stem.wav")] {
            let mut request = json!({"op":op,"path":path,"end_samples":12000});
            if op == "export_stem" {
                request["track_id"] = json!(track);
            }
            client.ok(request);
            let mut wav = hound::WavReader::open(root.join(path)).unwrap();
            assert!(wav
                .samples::<f32>()
                .map(Result::unwrap)
                .any(|v| v.abs() > 0.001));
        }
    }
}
