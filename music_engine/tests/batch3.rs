mod support;
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};
use support::{flac, note, symlink_file, wav, Client};

fn import(root: &Path, file: &str, id: &str, relink: bool) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_music-engine"))
        .current_dir(root)
        .env("HME_SOUND_REGISTRY", root.join("library.json"))
        .args([
            "library-import",
            id,
            file,
            &json!({"relink":relink}).to_string(),
        ])
        .output()
        .unwrap();
    serde_json::from_slice(&output.stdout).unwrap()
}
fn copy(root: &Path, name: &str) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_music-engine"))
        .current_dir(root)
        .env("HME_USER_SOUND_REGISTRY", root.join("library.json"))
        .args(["copy-project", "project", name])
        .output()
        .unwrap();
    serde_json::from_slice(&output.stdout).unwrap()
}
fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn explicit_migration_roundtrip_and_unknown_versions() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let mut c = Client::new(root);
    let edit = c.ok(json!({"op":"discover"}))["desktop_edit"].clone();
    assert_eq!(edit["version"], 1);
    assert_eq!(edit["sound_catalog_v2"], true);
    assert!(edit.get("mix_buses_v1").is_none() && edit.get("undoable_transaction_group").is_none());
    assert_eq!(
        c.call(json!({"op":"create","path":"project","schema_version":"3.0"}))["error_code"],
        "unsupported_schema_version"
    );
    c.ok(json!({"op":"create","path":"project","schema_version":"1.0"}));
    wav(&root.join("tone.wav"), 48000, 16, false, 1);
    fs::write(root.join("tone.sfz"), "<region> sample=tone.wav").unwrap();
    c.ok(json!({"op":"sound_register","sound_id":"keys","format":"sfz","path":"tone.sfz"}));
    c.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"keys","sound":{"sound_id":"keys"}}]}}));
    c.ok(json!({"op":"reopen"}));
    let dump = |c: &mut Client| c.ok(json!({"op":"project_dump"}))["project"].clone();
    let mut old = dump(&mut c);
    assert_eq!(old["schema_version"], "1.0");
    assert!(old["tracks"][0]["sound_binding"]
        .get("resource_digest")
        .is_none());
    c.ok(json!({"op":"project_checkpoint_save","snapshot_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}));
    old["schema_version"] = json!("2.0");
    old["mix_buses"] = json!({"sends":[],"returns":[],"sidechains":[],"master":{},"dsp":{}});
    c.ok(json!({"op":"project_apply","project":old}));
    let new = dump(&mut c);
    assert_eq!(new["schema_version"], "2.0");
    assert_eq!(
        new["tracks"][0]["sound_binding"]["resource_digest"]
            .as_str()
            .unwrap()
            .len(),
        64
    );
    c.ok(json!({"op":"project_checkpoint_save","snapshot_id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}));
    c.ok(
        json!({"op":"project_checkpoint_restore","snapshot_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}),
    );
    assert_eq!(dump(&mut c)["schema_version"], "1.0");
    c.ok(
        json!({"op":"project_checkpoint_restore","snapshot_id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}),
    );
    assert_eq!(new, dump(&mut c));
    for version in [json!("2.1"), json!(2), json!(null)] {
        assert_eq!(
            c.call(json!({"op":"project_apply","project":{"schema_version":version}}))
                ["error_code"],
            "unsupported_schema_version"
        );
    }
    let corrupt = |name: &str| {
        let path = root.join("project").join(name);
        let mut data = read(&path);
        data["schema_version"] = json!("9.0");
        data["future_routing"] = json!({});
        fs::write(path, data.to_string()).unwrap();
    };
    corrupt(".checkpoint-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json");
    assert_eq!(
        c.call(json!({"op":"project_checkpoint_restore","snapshot_id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}))["error_code"],
        "unsupported_schema_version"
    );
    assert_eq!(new, dump(&mut c));
    c.ok(json!({"op":"close"}));
    corrupt("project.mproj.json");
    assert_eq!(
        c.call(json!({"op":"open","path":"project"}))["error_code"],
        "unsupported_schema_version"
    );
    assert_eq!(
        copy(root, "fork")["error_code"],
        "unsupported_schema_version"
    );
    assert!(!root.join("fork").exists());
}

#[test]
fn shared_catalog_alias_relink_and_atomic_fork() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    wav(&root.join("tone.wav"), 48000, 16, false, 1);
    fs::write(
        root.join("tone.sfz"),
        "<region> sample=tone.wav key=60 unsupported_fx=1",
    )
    .unwrap();
    let first = import(root, "tone.sfz", "a", false);
    assert_eq!(
        first["result"]["resource"]["opcode_report"]["ignored"]["unsupported_fx"], 1,
        "{first}"
    );
    let hash = &first["result"]["resource"]["resource_digest"];
    let second = import(root, "tone.wav", "b", false);
    assert_eq!(second["result"]["resource"]["format"], "wavkit", "{second}");
    flac(&root.join("drum.flac"));
    assert_eq!(
        import(root, "drum.flac", "c", false)["result"]["resource"]["format"],
        "wavkit"
    );
    let registry = root.join("library.json");
    let env = [("HME_USER_SOUND_REGISTRY", registry.to_str().unwrap())];
    let mut c = Client::with_env(root, &env);
    c.create();
    let query = |q: &str| json!({"op":"sound_search","query":q,"limit":1});
    let results = c.ok(query("tone"));
    assert_eq!(results["ambiguous"], true);
    assert_eq!(results["next_offset"], 1);
    let id = c.track("midi");
    let bind = |name: &str| json!({"op":"sound_bind","track_id":id,"sound_id":name});
    assert_eq!(c.call(bind("tone"))["error_code"], "ambiguous_sound");
    let binding = c.ok(bind("a"))["binding"].clone();
    assert_eq!(&binding["resource_digest"], hash);
    assert_eq!(c.call(json!({"op":"sound_preview","sound_id":"a","resource_digest":"f".repeat(64),"path":"bad.wav"}))["error_code"], "missing_dependency");
    assert!(!root.join("bad.wav").exists());
    assert_eq!(binding["display_name"], "tone");
    c.ok(json!({"op":"midi_edit","track_id":id,"notes":[note(60,0.,0.5)]}));
    let other = c.track("midi");
    c.ok(json!({"op":"sound_bind","track_id":other,"sound_id":"b"}));
    c.ok(json!({"op":"midi_edit","track_id":other,"notes":[{"pitch":36,"start":0,"length":0.5,"velocity":100,"channel":9}]}));
    let rename = c.ok(json!({"op":"sound_update","sound_id":"a","display_name":"Bell"}));
    assert!(rename["catalog_revision"].as_u64() > binding["catalog_revision"].as_u64());
    assert_eq!(rename["resource"]["aliases"], json!(["tone"]));
    assert_eq!(c.ok(query("tone"))["resources"][0]["sound_id"], "b");
    assert_eq!(
        c.call(bind("Bell"))["error_code"],
        "explicit_sound_id_required"
    );
    assert_eq!(
        c.ok(query(
            first["result"]["resource"]["content_sha256"]
                .as_str()
                .unwrap()
        ))["resolution"],
        "relink"
    );
    let export = |name: &str| json!({"op":"export_wav","path":name,"end_beat":1});
    c.ok(export("before.wav"));
    c.ok(json!({"op":"save"}));
    c.ok(json!({"op":"close"}));
    let main = read(&registry)["sounds"][0]["internal_path"]
        .as_str()
        .unwrap()
        .to_owned();
    fs::remove_file(Path::new(&main).with_file_name("tone.wav")).unwrap();
    assert_eq!(copy(root, "bad")["error_code"], "missing_dependency");
    assert!(!root.join("bad").exists());
    c.ok(json!({"op":"open","path":"project"}));
    let summary = c.ok(json!({"op":"session_summary"}));
    assert_eq!(summary["schema_version"], "2.0");
    assert_eq!(summary["tracks"][0]["missing_dependency"], true);
    assert_eq!(
        c.call(json!({"op":"preset_set","track_id":id,"preset_id":"sfz.default"}))["error_code"],
        "missing_dependency"
    );
    assert_eq!(
        summary["tracks"][0]["sound_binding"]["display_name"],
        "tone"
    );
    assert_eq!(
        c.call(export("blocked.wav"))["error_code"],
        "missing_dependency"
    );
    assert_eq!(
        c.call(json!({"op":"export_midi","path":"blocked.mid"}))["error_code"],
        "missing_dependency"
    );
    let mut subset = export("subset.wav");
    subset["track_ids"] = json!([other]);
    c.ok(subset);
    c.ok(json!({"op":"mix_set","track_id":id,"mute":true}));
    c.ok(export("muted.wav"));
    c.ok(json!({"op":"mix_set","track_id":id,"mute":false}));
    fs::write(
        root.join("different.sfz"),
        "<region> sample=tone.wav key=61",
    )
    .unwrap();
    assert_eq!(
        import(root, "different.sfz", "a", true)["error_code"],
        "sound_identity_mismatch"
    );
    assert_eq!(import(root, "tone.sfz", "a", true)["status"], "succeeded");
    c.ok(export("after.wav"));
    assert_eq!(
        fs::read(root.join("before.wav")).unwrap(),
        fs::read(root.join("after.wav")).unwrap()
    );
    c.ok(json!({"op":"close"}));
    drop(c);
    let result = copy(root, "fork");
    assert_eq!(result["status"], "succeeded", "{result}");
    for entry in fs::read_dir(root).unwrap().flatten() {
        let p = entry.path();
        if p.is_dir() && p != root.join("fork") {
            fs::remove_dir_all(p).unwrap();
        }
    }
    fs::remove_file(registry).unwrap();
    let mut fork = Client::new(root);
    fork.ok(json!({"op":"open","path":"fork"}));
    fork.ok(export("fork.wav"));
    assert_eq!(
        fs::read(root.join("before.wav")).unwrap(),
        fs::read(root.join("fork.wav")).unwrap()
    );
}

#[test]
fn safe_import_rejects_escape_links_and_limits() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    wav(&root.join("safe.wav"), 48000, 16, false, 1);
    fs::create_dir(root.join("pkg")).unwrap();
    fs::write(root.join("pkg/font.sfz"), "<region> sample=../safe.wav").unwrap();
    assert_eq!(
        import(root, "pkg/font.sfz", "x", false)["error_code"],
        "invalid_pack_path_escape"
    );
    symlink_file(root.join("safe.wav"), root.join("link.wav")).unwrap();
    assert_eq!(import(root, "link.wav", "x", false)["status"], "failed");
    fs::hard_link(root.join("safe.wav"), root.join("pkg/hard.wav")).unwrap();
    fs::write(root.join("pkg/font.sfz"), "<region> sample=hard.wav").unwrap();
    assert_eq!(import(root, "pkg/font.sfz", "x", false)["status"], "failed");
    fs::remove_file(root.join("pkg/hard.wav")).unwrap();
    wav(&root.join("pkg/hard.wav"), 48000, 16, false, 1);
    // Sparse low-rate PCM exceeds the stereo resampling budget before any decode.
    let mut header = fs::read(root.join("safe.wav")).unwrap()[..44].to_vec();
    let size = 24_000_000u32;
    header[4..8].copy_from_slice(&(size + 36).to_le_bytes());
    header[24..28].copy_from_slice(&8000u32.to_le_bytes());
    header[28..32].copy_from_slice(&16000u32.to_le_bytes());
    header[40..44].copy_from_slice(&size.to_le_bytes());
    fs::write(root.join("pkg/big.wav"), header).unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(root.join("pkg/big.wav"))
        .unwrap()
        .set_len(size as u64 + 44)
        .unwrap();
    fs::write(root.join("pkg/font.sfz"), "<region> sample=big.wav").unwrap();
    assert_eq!(
        import(root, "pkg/font.sfz", "x", false)["error_code"],
        "sound_decode_budget_exceeded"
    );
    let large = fs::File::create(root.join("huge.wav")).unwrap();
    large.set_len(512 * 1024 * 1024 + 1).unwrap();
    assert_eq!(
        import(root, "huge.wav", "x", false)["error_code"],
        "sound_package_budget_exceeded"
    );
    fs::write(
        root.join("pkg/font.sfz"),
        "<region> sample=hard.wav\n".repeat(4097),
    )
    .unwrap();
    assert_eq!(
        import(root, "pkg/font.sfz", "x", false)["error_code"],
        "invalid_sfz_zone_count"
    );
    let mut zones = String::new();
    for i in 0..257 {
        fs::copy(root.join("safe.wav"), root.join(format!("pkg/{i}.wav"))).unwrap();
        zones.push_str(&format!("<region> sample={i}.wav\n"));
    }
    fs::write(root.join("pkg/font.sfz"), zones).unwrap();
    assert_eq!(
        import(root, "pkg/font.sfz", "x", false)["error_code"],
        "invalid_sfz_sample_count"
    );
    assert!(!root.join("library.json").exists());
}
