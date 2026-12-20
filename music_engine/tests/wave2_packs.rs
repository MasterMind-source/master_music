mod support;
use serde_json::{json, Value};
use std::{fs, thread};
use support::*;
fn role() -> Value {
    json!({"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","default_gain_db":-9.,"default_pan":0.2})
}
#[test]
fn pack_preserves_mix_and_distinct_cc_lanes_by_default() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    c.ok(json!({"op":"sound_pack_create","pack_id":"folk","roles":{"lead":role(),"kit":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.drums_standard","midi_channel":9}}}));
    c.ok(json!({"op":"project_apply","project":{"tracks":[{"track_id":"t","role":"lead","mix":{"gain_db":-3.,"pan":-0.1},
        "cc":[{"channel":2,"controller":64,"beat":0.,"value":127}],
        "automation":[{"parameter":"cc","controller":64,"channel":1,"points":[{"beat":0.,"value":60.}]},
        {"parameter":"cc","controller":64,"channel":2,"points":[{"beat":0.,"value":80.}]}]}]}}));
    let before = c.ok(json!({"op":"project_dump"}));
    c.ok(json!({"op":"sound_pack_apply","pack_id":"folk"}));
    let after = c.ok(json!({"op":"project_dump"}));
    for key in ["mix", "cc", "automation"] {
        assert_eq!(
            before["project"]["tracks"][0][key],
            after["project"]["tracks"][0][key]
        );
    }
    assert_eq!(
        c.call(json!({"op":"sound_pack_apply","pack_id":"folk","allow_automation":true}))
            ["error_code"],
        "automation_channel_collision"
    );
    assert_eq!(c.call(json!({"op":"sound_pack_apply","pack_id":"folk","track_role_map":{"t":"kit"},"apply_default_mix":true}))["error_code"],"incompatible_automation_channel");
    assert_eq!(after, c.ok(json!({"op":"project_dump"})));
}
#[test]
fn pack_memory_crud_apply_export_and_atomic_validation() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.ok(json!({"op":"sound_pack_create","pack_id":"folk","roles":{"lead":role()}}));
    assert!(!d.path().join("sound_packs.json").exists());
    c.ok(json!({"op":"sound_pack_update","pack_id":"folk","name":"Folk"}));
    assert_eq!(
        c.ok(json!({"op":"sound_pack_get","pack_id":"folk"}))["pack"]["name"],
        "Folk"
    );
    c.create();
    let id = c.track("midi");
    let before = c.ok(json!({"op":"inspect"}));
    assert_eq!(c.call(json!({"op":"sound_pack_apply","pack_id":"folk","track_role_map":{id.clone():"lead","missing":"lead"}}))["error_code"],"track_missing");
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
    c.ok(json!({"op":"sound_pack_apply","pack_id":"folk","apply_default_mix":true}));
    let after = c.ok(json!({"op":"inspect"}));
    assert_eq!(after["tracks"][0]["mix"]["gain_db"], -9.);
    assert_eq!(after["tracks"][0]["sound_binding"]["preset_id"], "gm.piano");
    let export =
        c.ok(json!({"op":"sound_pack_export","pack_id":"reusable","path":"sound_pack.json"}));
    assert_eq!(export["pack"]["roles"]["lead"]["default_pan"], 0.2);
    c.ok(json!({"op":"sound_pack_import","path":"sound_pack.json"}));
    assert_eq!(
        c.ok(json!({"op":"sound_pack_list"}))["packs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    c.ok(json!({"op":"sound_pack_delete","pack_id":"reusable"}));
    assert_eq!(
        c.call(json!({"op":"sound_pack_get","pack_id":"reusable"}))["error_code"],
        "pack_missing"
    );
    for r in [
        json!({"sound_id":"sf2.fluidr3_gm","preset_id":"gm.drums_standard","midi_channel":0}),
        json!({"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","midi_channel":9}),
        json!({"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","default_pan":2.}),
        json!({"sound_id":"sf2.fluidr3_gm","preset_id":"no"}),
    ] {
        assert_eq!(
            c.call(json!({"op":"sound_pack_update","pack_id":"folk","roles":{"lead":r}}))["status"],
            "failed"
        );
    }
    assert_eq!(
        c.ok(json!({"op":"sound_pack_get","pack_id":"folk"}))["pack"]["roles"]["lead"]
            ["default_pan"],
        0.2
    );
    c.ok(json!({"op":"close"}));
    c.ok(json!({"op":"open","path":"project"}));
    assert_eq!(c.ok(json!({"op":"inspect"})), after);
}
#[test]
fn manifest_canonical_paths_block_traversal_symlink_and_allow_explicit_external() {
    let d = tempfile::tempdir().unwrap();
    fs::create_dir(d.path().join("pack")).unwrap();
    fs::copy(sf2_fixture(), d.path().join("outside.sf2")).unwrap();
    symlink_file("../outside.sf2", d.path().join("pack/escape.sf2")).unwrap();
    let mut c = Client::new(d.path());
    for path in ["../outside.sf2", "escape.sf2"] {
        let manifest = json!({"pack_id":"secure","sounds":[{"sound_id":"sf2.secure","path":path}],"roles":{"lead":{"sound_id":"sf2.secure","preset_id":"sf2.b0.p0"}}});
        fs::write(d.path().join("pack/sound_pack.json"), manifest.to_string()).unwrap();
        assert_eq!(
            c.call(json!({"op":"sound_pack_import","path":"pack/sound_pack.json"}))["error_code"],
            "invalid_pack_path_escape"
        );
        assert_eq!(
            c.call(json!({"op":"sound_validate","sound_id":"sf2.secure"}))["error_code"],
            "sound_id_missing"
        );
    }
    let r = c.ok(
        json!({"op":"sound_pack_import","path":"pack/sound_pack.json","allow_external_paths":true}),
    );
    assert_eq!(r["created_sound_ids"], json!(["sf2.secure"]));
    fs::copy(sf2_fixture(), d.path().join("pack/local.sf2")).unwrap();
    let manifest = json!({"pack_id":"local","sounds":[{"sound_id":"sf2.local","path":"local.sf2"}],"roles":{"lead":{"sound_id":"sf2.local","preset_id":"sf2.b0.p0"}}});
    fs::write(d.path().join("pack/sound_pack.json"), manifest.to_string()).unwrap();
    c.ok(json!({"op":"sound_pack_import","path":"pack"}));
}
#[test]
fn directory_build_requires_id_skips_links_hidden_and_does_not_bind_candidates() {
    let d = tempfile::tempdir().unwrap();
    let scan = d.path().join("scan");
    fs::create_dir(&scan).unwrap();
    fs::copy(sf2_fixture(), scan.join("a.sf2")).unwrap();
    fs::copy(sf2_fixture(), scan.join(".hidden.sf2")).unwrap();
    symlink_file(sf2_fixture(), scan.join("link.sf2")).unwrap();
    let mut deep = scan.clone();
    for _ in 0..7 {
        deep = deep.join("deep");
        fs::create_dir(&deep).unwrap();
    }
    fs::copy(sf2_fixture(), deep.join("deep.sf2")).unwrap();
    let mut c = Client::new(d.path());
    assert_eq!(
        c.call(json!({"op":"sound_pack_import","path":"scan"}))["status"],
        "failed"
    );
    let r = c.ok(json!({"op":"sound_pack_import","path":"scan","pack_id":"scan"}));
    assert_eq!(r["created_sound_ids"].as_array().unwrap().len(), 1);
    assert_eq!(r["pack"]["roles"], json!({}));
    assert_eq!(r["requires_role_confirmation"], true);
    assert!(!r["candidates"].as_array().unwrap().is_empty());
    for r in r["candidates"].as_array().unwrap() {
        assert!(r["confidence"].as_f64().unwrap() < 1.);
    }
}
#[test]
fn double_lock_concurrent_imports_alias_paths_and_resource_reference_protection() {
    let d = tempfile::tempdir().unwrap();
    let real = d.path().join("real");
    fs::create_dir(&real).unwrap();
    symlink_dir(&real, d.path().join("alias")).unwrap();
    let mut jobs = vec![];
    for i in 0..8 {
        let cwd = d.path().to_owned();
        let sf = sf2_fixture();
        jobs.push(thread::spawn(move||{
        let registry=cwd.join(if i%2==0 {"real/sounds.json"}else{"alias/sounds.json"});
        let mut c=Client::with_env(&cwd,&[("HME_SOUND_REGISTRY",registry.to_str().unwrap())]);
        let manifest=json!({"pack_id":format!("pack-{i}"),"sounds":[{"sound_id":format!("sf2.test{i}"),"path":sf}],"roles":{"lead":{"sound_id":format!("sf2.test{i}"),"preset_id":"sf2.b0.p0"}}});
        let path=cwd.join(format!("manifest-{i}.json"));fs::write(&path,manifest.to_string()).unwrap();c.ok(json!({"op":"sound_pack_import","path":path,"allow_external_paths":true}));
    }));
    }
    for j in jobs {
        j.join().unwrap();
    }
    let registry = real.join("sounds.json");
    let mut c = Client::with_env(
        d.path(),
        &[("HME_SOUND_REGISTRY", registry.to_str().unwrap())],
    );
    assert_eq!(
        c.ok(json!({"op":"sound_pack_list"}))["packs"]
            .as_array()
            .unwrap()
            .len(),
        8
    );
    let sounds: Value = serde_json::from_slice(&fs::read(&registry).unwrap()).unwrap();
    assert_eq!(sounds["sounds"].as_array().unwrap().len(), 8);
    assert!(real.join("sounds.json.lock").is_file());
    assert!(real.join("sound_packs.json.lock").is_file());
    assert_eq!(
        c.call(json!({"op":"sound_remove","sound_id":"sf2.test0"}))["error_code"],
        "sound_in_use"
    );
    c.ok(json!({"op":"sound_pack_delete","pack_id":"pack-0"}));
    c.ok(json!({"op":"sound_remove","sound_id":"sf2.test0"}));
}
#[test]
fn aliases_cannot_collapse_the_two_locks_into_a_self_deadlock() {
    let d = tempfile::tempdir().unwrap();
    let registry = d.path().join("sounds.json");
    fs::write(&registry, json!({"sounds":[]}).to_string()).unwrap();
    symlink_file(&registry, d.path().join("sound_packs.json")).unwrap();
    let mut c = Client::with_env(
        d.path(),
        &[("HME_SOUND_REGISTRY", registry.to_str().unwrap())],
    );
    assert_eq!(
        c.call(json!({"op":"sound_pack_list"}))["error_code"],
        "invalid_registry_path"
    );
    fs::remove_file(d.path().join("sound_packs.json")).unwrap();
    fs::write(
        d.path().join("sound_packs.json"),
        json!({"packs":[]}).to_string(),
    )
    .unwrap();
    fs::hard_link(
        d.path().join("sounds.json.lock"),
        d.path().join("sound_packs.json.lock"),
    )
    .unwrap();
    assert_eq!(
        c.call(json!({"op":"sound_pack_list"}))["error_code"],
        "invalid_registry_lock_alias"
    );
}
#[test]
fn changed_sf2_preset_is_revalidated_and_unrelated_missing_pack_does_not_block_register() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("local.sf2");
    fs::copy(sf2_fixture(), &path).unwrap();
    let mut c = Client::new(d.path());
    c.ok(json!({"op":"sound_register","sound_id":"sf2.changed","path":path}));
    c.ok(json!({"op":"sound_pack_create","pack_id":"changed","roles":{"lead":{"sound_id":"sf2.changed","preset_id":"sf2.b0.p0"}}}));
    let mut bytes = fs::read(&path).unwrap();
    let pdta = riff_chunk(&bytes, 12..bytes.len(), b"pdta");
    let phdr = riff_chunk(&bytes, pdta, b"phdr");
    let bank = &mut bytes[phdr];
    let piano = bank
        .as_chunks_mut::<38>()
        .0
        .iter_mut()
        .find(|header| header[20..24] == [0; 4])
        .unwrap();
    piano[22..24].copy_from_slice(&16383u16.to_le_bytes());
    fs::write(&path, bytes).unwrap();
    c.create();
    let id = c.track("midi");
    let before = c.ok(json!({"op":"inspect"}));
    assert_eq!(c.call(json!({"op":"sound_pack_apply","pack_id":"changed","track_role_map":{id.clone():"lead"}}))["error_code"],"preset_id_invalid");
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
    fs::remove_file(&path).unwrap();
    c.ok(json!({"op":"sound_register","sound_id":"sf2.unrelated","path":sf2_fixture()}));
}
#[test]
fn directory_scan_caps_all_entries_at_2000() {
    let d = tempfile::tempdir().unwrap();
    let scan = d.path().join("large");
    fs::create_dir(&scan).unwrap();
    for i in 0..2003 {
        fs::write(scan.join(format!("item-{i:04}.txt")), []).unwrap();
    }
    let mut c = Client::new(d.path());
    let r = c.ok(json!({"op":"sound_pack_import","path":"large","pack_id":"bounded"}));
    assert_eq!(r["scanned"], 2000);
    assert_eq!(r["truncated"], true);
    assert_eq!(r["created_sound_ids"], json!([]));
}
