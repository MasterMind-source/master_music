mod support;
use serde_json::json;
use support::*;
#[test]
fn double_boundary_cc_omitted_empty_nonempty_precedence_and_outside_rejection() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let id = c.track("midi");
    let initial=c.ok(json!({"op":"midi_edit","track_id":id,"notes":[note(60,0.,2.),note(61,3.,1.),note(60,7.,2.),note(67,10.1234,1.)],"cc":[cc(11,0.,90),cc(1,3.,50),cc(64,6.,127),cc(11,8.,80)]}));
    assert_eq!(initial["added"], 4);
    assert_eq!(initial["removed"], 0);
    assert_eq!(initial["updated"], 0);
    assert_eq!(initial["notes"].as_array().unwrap().len(), 4);
    assert_eq!(initial["cc"].as_array().unwrap().len(), 4);
    let before = c.ok(json!({"op":"inspect"}));
    for (q, code) in [
        (json!({"notes":[note(70,0.,2.)]}), "note_outside_range"),
        (
            json!({"cc":[cc(11,8.,70)],"notes":[]}),
            "invalid_cc_outside_range",
        ),
        (json!({"notes":[note(70,7.,2.)]}), "note_outside_range"),
    ] {
        let mut q = q;
        q["op"] = json!("midi_range_replace");
        q["track_id"] = json!(id);
        q["start"] = json!(1);
        q["end"] = json!(8);
        assert_eq!(c.call(q)["error_code"], code);
        assert_eq!(c.ok(json!({"op":"inspect"})), before);
    }
    let r=c.ok(json!({"op":"midi_range_replace","track_id":id,"start":1,"end":8,"notes":[note(60,1.25,0.5),note(72,4.,1.)]}));
    assert_eq!(r["added"], 1);
    assert_eq!(r["removed"], 1);
    assert_eq!(r["notes"].as_array().unwrap().len(), 4);
    assert_eq!(r["notes"][0]["length"], 2.);
    assert!(r["notes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["start"] == 7. && n["length"] == 2.));
    assert_eq!(r["cc"], initial["cc"]);
    let r = c.ok(json!({"op":"midi_range_replace","track_id":id,"start":1,"end":8,"cc":[]}));
    assert_eq!(r["cc"].as_array().unwrap().len(), 2);
    assert_eq!(r["notes"].as_array().unwrap().len(), 4);
    c.ok(json!({"op":"midi_edit","track_id":id,"cc":[cc(64,3.,90),cc(1,5.,10)]}));
    let r=c.ok(json!({"op":"midi_range_replace","track_id":id,"start":1,"end":8,"cc":[{"controller":11,"beat":4,"start":32,"value":64}],"control_changes":[cc(5,6.,90)]}));
    assert_eq!(
        r["cc"],
        json!([{"controller":11,"channel":0,"beat":0.,"value":90},{"controller":11,"channel":0,"beat":4.,"value":64},{"controller":11,"channel":0,"beat":8.,"value":80}])
    );
}
#[test]
fn update_delete_stable_ids_channels_and_invalid_whole_request() {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    let id = c.track("midi");
    c.bind(&id, "gm.drums_standard");
    let r =
        c.ok(json!({"op":"midi_edit","track_id":id,"notes":[note(36,0.,1.)],"cc":[cc(64,0.,127)]}));
    assert_eq!(r["notes"][0]["channel"], 9);
    assert_eq!(r["cc"][0]["channel"], 9);
    let nid = r["notes"][0]["note_id"].clone();
    let mut n = note(38, 1., 2.);
    n["action"] = json!("update");
    n["note_id"] = nid.clone();
    let r = c.ok(json!({"op":"midi_edit","track_id":id,"notes":[n]}));
    assert_eq!(r["updated"], 1);
    assert_eq!(r["notes"][0]["note_id"], nid);
    let before = c.ok(json!({"op":"inspect"}));
    assert_eq!(c.call(json!({"op":"midi_edit","track_id":id,"notes":[note(50,2.,1.),{"pitch":128,"start":0,"length":1,"velocity":96}]}))["error_code"],"invalid_pitch");
    assert_eq!(c.ok(json!({"op":"inspect"})), before);
    let r =
        c.ok(json!({"op":"midi_edit","track_id":id,"notes":[{"action":"delete","note_id":nid}]}));
    assert_eq!(r["removed"], 1);
    assert_eq!(r["notes"], json!([]));
}
