mod support;

use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
};
use support::*;

#[test]
fn every_artifact_entry_rejects_authority_and_sidecars() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let registry = dir.join("out/master.wav");
    fs::create_dir(dir.join("out")).unwrap();
    fs::write(&registry, br#"{"sounds":[]}"#).unwrap();
    let mut client = Client::with_env(dir, &[("HME_SOUND_REGISTRY", registry.to_str().unwrap())]);
    client.create();
    let track = client.track("midi");
    client.ok(json!({"op":"sound_pack_create","pack_id":"empty","roles":{}}));
    symlink_dir("project", dir.join("alias")).unwrap();
    let paths = [
        "alias/project.mproj.json",
        "out/master.wav",
        "out/sound_packs.json",
        ".project.headless_engine.lock",
        "out/master.wav.lock",
        "out/sound_packs.json.lock",
    ];
    let before: Vec<_> = paths
        .iter()
        .map(|p| {
            let path = dir.join(p);
            if *p == ".project.headless_engine.lock" {
                // Windows holds a mandatory lock until the project is closed.
                assert_eq!(fs::metadata(path).unwrap().len(), 0);
                Vec::new()
            } else {
                fs::read(path).unwrap()
            }
        })
        .collect();
    for path in paths {
        for request in [
            json!({"op":"export_wav","path":path}),
            json!({"op":"export_stem","track_id":track,"path":path}),
            json!({"op":"export_midi","path":path}),
            json!({"op":"sound_pack_export","path":path,"pack_id":"exported"}),
        ] {
            let error = client.call(request);
            assert_eq!(error["error_code"], "invalid_protected_output", "{error}");
            assert_eq!(error["error_category"], "invalid_input");
        }
    }
    assert_eq!(
        client.call(json!({"op":"render_bundle","out_dir":"out"}))["error_code"],
        "invalid_protected_output"
    );
    let mut second = Client::new(dir);
    assert_eq!(
        second.call(json!({"op":"open","path":"alias"}))["error_code"],
        "ENGINE_BUSY"
    );
    client.ok(json!({"op":"close"}));
    assert_eq!(
        client.call(
            json!({"op":"sound_preview","sound_id":"sf2.fluidr3_gm","path":"out/master.wav"})
        )["error_code"],
        "invalid_protected_output"
    );
    assert_eq!(
        client.call(
            json!({"op":"sound_preview","sound_id":"sf2.fluidr3_gm","path":"sound_registry.json"})
        )["error_code"],
        "invalid_protected_output"
    );
    for (path, expected) in paths.iter().zip(before) {
        assert_eq!(fs::read(dir.join(path)).unwrap(), expected, "{path}");
    }
    assert!(!dir.join("sound_registry.json").exists());
}

#[test]
fn cli_checks_bundle_and_midi_targets_before_publication() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    fs::write(
        dir.join("project.mproj.json"),
        br#"{"name":"CLI","tracks":[]}"#,
    )
    .unwrap();
    fs::write(dir.join("sound_registry.json"), br#"{"sounds":[]}"#).unwrap();
    let authority = fs::read(dir.join("sound_registry.json")).unwrap();
    let render = || {
        let output = Command::new(env!("CARGO_BIN_EXE_music-engine"))
            .current_dir(dir)
            .env("HME_AUDIO_BACKEND", "dummy")
            .env("HME_SOUND_REGISTRY", "")
            .args(["render", "project.mproj.json", "-o", "out", "--midi"])
            .output()
            .unwrap();
        assert!(!output.status.success());
        let response: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            response["error_code"], "invalid_protected_output",
            "{response}"
        );
        assert_eq!(
            fs::read(dir.join("sound_registry.json")).unwrap(),
            authority
        );
    };
    fs::create_dir(dir.join("out")).unwrap();
    symlink_file("../sound_registry.json", dir.join("out/project.mid")).unwrap();
    render();
    assert!(!dir.join("out/master.wav").exists());
    fs::remove_file(dir.join("out/project.mid")).unwrap();
    symlink_file("../sound_registry.json", dir.join("out/master.wav")).unwrap();
    render();
    assert!(!dir.join("out/project.mid").exists());
}

#[test]
fn allowed_pack_roots_intersect_with_environment_and_survive_reopen() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    for name in ["pack", "allowed", "allowed-neighbor", "other"] {
        fs::create_dir(dir.join(name)).unwrap();
    }
    fs::copy(sf2_fixture(), dir.join("allowed/lead.sf2")).unwrap();
    fs::copy(sf2_fixture(), dir.join("allowed-neighbor/escape.sf2")).unwrap();
    symlink_file("../allowed/lead.sf2", dir.join("pack/link.sf2")).unwrap();
    let manifest = |path: &str| {
        fs::write(
            dir.join("pack/sound_pack.json"),
            json!({"pack_id":"test","sounds":[{"sound_id":"local","path":path}],
            "roles":{"authority":{"sound_id":"local","preset_id":"sf2.b0.p0"}}})
            .to_string(),
        )
        .unwrap()
    };
    let call = |roots: Value| {
        json!({"op":"sound_pack_import", "path":"pack",
        "allow_external_paths":true,"allowed_roots":roots})
    };
    let env = [
        ("HME_ALLOWED_SOUND_DIRS", "allowed"),
        ("HME_SOUND_REGISTRY", "registry.json"),
    ];
    let mut client = Client::with_env(dir, &env);
    manifest("../allowed-neighbor/escape.sf2");
    assert_eq!(
        client.call(call(json!(["allowed-neighbor"])))["error_code"],
        "invalid_pack_path_escape"
    );
    manifest("link.sf2");
    assert_eq!(
        client.call(call(json!(["other"])))["error_code"],
        "invalid_pack_path_escape"
    );
    assert_eq!(
        client.call(call(json!([])))["error_code"],
        "invalid_allowed_roots"
    );
    client.ok(call(json!(["allowed"])));
    drop(client);
    fs::remove_file(dir.join("allowed/lead.sf2")).unwrap();
    symlink_file(
        "../allowed-neighbor/escape.sf2",
        dir.join("allowed/lead.sf2"),
    )
    .unwrap();
    let mut client = Client::with_env(dir, &env);
    assert_eq!(
        client.call(json!({"op":"sound_preview","sound_id":"local","path":"forbidden.wav"}))
            ["error_code"],
        "sound_missing"
    );
    assert!(!dir.join("forbidden.wav").exists());
}

#[cfg(unix)]
#[test]
fn pack_fifo_inputs_are_rejected_without_blocking() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    for fifo in ["manifest.json", "font.sf2"] {
        let path = std::ffi::CString::new(dir.join(fifo).as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
    }
    fs::write(
        dir.join("pack.json"),
        br#"{"pack_id":"fifo","roles":{},"sounds":[{"sound_id":"fifo","path":"font.sf2"}]}"#,
    )
    .unwrap();
    let mut client = Client::new(dir);
    assert_eq!(
        client.call(json!({"op":"sound_pack_import","path":"manifest.json"}))["error_code"],
        "invalid_pack_path"
    );
    assert_eq!(
        client.call(json!({"op":"sound_pack_import","path":"pack.json"}))["error_code"],
        "sf2_missing"
    );
}

#[test]
fn oversized_jsonl_line_is_drained_and_next_request_is_processed() {
    let mut engine = Command::new(env!("CARGO_BIN_EXE_music-engine"))
        .env("HME_AUDIO_BACKEND", "dummy")
        .env("HME_SOUND_REGISTRY", "")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = engine.stdin.take().unwrap();
    let mut output = BufReader::new(engine.stdout.take().unwrap());
    let page = [b'x'; 8192];
    for _ in 0..2048 {
        input.write_all(&page).unwrap();
    }
    input.write_all(b"x\n{\"op\":\"ping\"}\n").unwrap();
    let mut response = String::new();
    output.read_line(&mut response).unwrap();
    let error: Value = serde_json::from_str(&response).unwrap();
    assert_eq!(error["error_code"], "request_too_large");
    response.clear();
    output.read_line(&mut response).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&response).unwrap()["status"],
        "succeeded"
    );
    drop(input);
    assert!(engine.wait().unwrap().success());
}

#[test]
fn render_wav_capacity_and_preroll_work_are_checked_before_publication() {
    let temp = tempfile::tempdir().unwrap();
    let mut client = Client::new(temp.path());
    client.ok(json!({"op":"create","path":"project","sample_rate":192000}));
    client.track("audio");
    let output = temp.path().join("out.wav");
    fs::write(&output, b"prior artifact").unwrap();
    let r = client.call(json!({"op":"export_wav","path":"out.wav","end_samples":536_870_912}));
    assert_eq!(r["error_code"], "wav_capacity_exceeded");
    let r = client.call(json!({"op":"export_wav","path":"out.wav","start_samples":199_999_000,"end_samples":200_000_000}));
    assert_eq!(r["error_code"], "render_budget_exceeded");
    assert_eq!(fs::read(output).unwrap(), b"prior artifact");
}

fn float_source(path: &Path, value: f32) {
    let mut wav = hound::WavWriter::create(
        path,
        hound::WavSpec {
            channels: 1,
            sample_rate: 48000,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .unwrap();
    for _ in 0..5001 {
        wav.write_sample(value).unwrap();
    }
    wav.finalize().unwrap();
}

#[test]
fn late_dsp_overflow_preserves_entire_bundle_and_float_clipping_is_measured() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let mut client = Client::new(dir);
    client.create();
    let safe = client.track("audio");
    let overflow = client.track("audio");
    float_source(&dir.join("safe.wav"), 1.5);
    float_source(&dir.join("overflow.wav"), f32::MAX);
    client
        .ok(json!({"op":"audio_import","track_id":safe,"path":"safe.wav","position_samples":8188}));
    client.ok(json!({"op":"audio_import","track_id":overflow,"path":"overflow.wav","position_samples":11000}));
    client.ok(json!({"op":"mix_set","track_id":overflow,"gain_db":6}));
    fs::create_dir(dir.join("out")).unwrap();
    fs::write(dir.join("out/master.wav"), b"old master").unwrap();
    let stem = dir.join(format!("out/{safe}.wav"));
    fs::write(&stem, b"old stem").unwrap();
    let request = json!({"op":"render_bundle","out_dir":"out","track_ids":"all","start_samples":8188,"end_samples":14188});
    let error = client.call(request.clone());
    assert_eq!(error["error_code"], "non_finite_audio");
    assert_eq!(fs::read(dir.join("out/master.wav")).unwrap(), b"old master");
    assert_eq!(fs::read(&stem).unwrap(), b"old stem");
    assert_eq!(fs::read_dir(dir.join("out")).unwrap().count(), 2);

    client.ok(json!({"op":"track_delete","track_id":overflow}));
    let result = client.ok(request);
    let metrics = &result["master"]["metrics"];
    assert_eq!(metrics["clipped_samples"], 10002);
    assert_eq!(metrics["active_ratio"], 1.0);
    assert!(metrics["peak_dbfs"].as_f64().unwrap() > 0.);
    let samples: Vec<_> = hound::WavReader::open(stem)
        .unwrap()
        .samples::<f32>()
        .map(Result::unwrap)
        .collect();
    assert_eq!(samples.len(), 12000);
    assert!(samples[..10002].iter().all(|&s| s == 1.5));
    assert!(samples[10002..].iter().all(|&s| s == 0.));
}

#[test]
fn sf2_sample_rate_role_and_duplicate_attach_match_protocol() {
    let temp = tempfile::tempdir().unwrap();
    let mut client = Client::new(temp.path());
    let r = client
        .call(json!({"op":"create","path":"project","template":"e02_demo","sample_rate":96001}));
    assert_eq!(r["error_code"], "unsupported_sample_rate");
    assert!(!temp.path().join("project").exists());
    client.ok(json!({"op":"create","path":"project","sample_rate":192000}));
    let track = client.track("midi");
    let r = client.call(json!({"op":"sound_bind","track_id":track,"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"}));
    assert_eq!(r["error_code"], "unsupported_sample_rate");
    let empty = client.ok(json!({"op":"inspect"}));
    assert!(empty["tracks"][0].get("role").is_none());

    client.ok(json!({"op":"project_apply","project":{"sample_rate":96000,"tracks":[
        {"name":"Unrelated name","role":"lead","sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"}},
        {"name":"Role omitted"}]}}));
    for op in ["session_summary", "inspect"] {
        let r = client.ok(json!({"op":op}));
        assert_eq!(r["tracks"][0]["role"], "lead");
        assert!(r["tracks"][1].get("role").is_none());
    }
    let attach = json!({"op":"effect_attach","track_id":"master","effect_id":"eq"});
    client.ok(attach.clone());
    let error = client.call(attach);
    assert_eq!(error["error_code"], "effect_already_attached");
    assert_eq!(error["error_category"], "execution_failed");
    assert_eq!(error["retryable"], false);
}

#[test]
fn independent_anonymous_batches_and_explicit_ids_do_not_collide() {
    let temp = tempfile::tempdir().unwrap();
    let mut client = Client::new(temp.path());
    client.create();
    let first = client
        .raw(json!({"op":"batch","steps":[{"op":"track_create","kind":"midi","name":"First"}]}));
    let second = client
        .raw(json!({"op":"batch","steps":[{"op":"track_create","kind":"midi","name":"Second"}]}));
    for batch in [&first, &second] {
        assert_eq!(
            batch["result"]["steps"][0]["response"]["status"], "succeeded",
            "{batch}"
        );
    }
    let first_id = &first["result"]["steps"][0]["request_id"];
    assert_ne!(first_id, &second["result"]["steps"][0]["request_id"]);
    let explicit =
        json!({"op":"track_create","kind":"midi","name":"Explicit","request_id":first_id});
    let result = client.raw(explicit.clone());
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(client.raw(explicit), result);

    let parent = client.raw(json!({"op":"batch","request_id":"parent","steps":[
        {"op":"track_create","kind":"midi","request_id":"parent"}
    ]}));
    assert_eq!(
        parent["result"]["steps"][0]["response"]["error_code"],
        "request_id_payload_mismatch"
    );
    let tracks = client.ok(json!({"op":"session_summary"}));
    assert_eq!(tracks["tracks"].as_array().unwrap().len(), 3);
}
