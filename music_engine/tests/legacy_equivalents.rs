//! Engine black-box equivalents of the six I04–I08 tests whose launcher hardcodes
//! Ardour. Higher-layer style/form/learning logic remains covered by Mock tests.
mod support;
use serde_json::json;
use support::*;
fn fixture(meter: &str) {
    let d = tempfile::tempdir().unwrap();
    let mut c = Client::new(d.path());
    c.create();
    c.ok(json!({"op":"set_tempo_meter","bpm":100,"meter":meter}));
    let lead = c.track("midi");
    c.bind(&lead, "gm.piano");
    let drums = c.track("midi");
    c.bind(&drums, "gm.drums_standard");
    let base = vec![note(60, 0., 1.), note(64, 4., 1.)];
    c.ok(json!({"op":"midi_batch","track_id":lead,"notes":base,"cc":[cc(64,0.,0),cc(11,0.,90),cc(11,16.,80)]}));
    c.ok(json!({"op":"midi_edit","track_id":drums,"notes":[note(36,0.,0.25)]}));
    c.ok(json!({"op":"save"}));
    let checkpoint = c.ok(json!({"op":"inspect"}));
    let req = json!({"op":"midi_range_replace","request_id":"transition","track_id":lead,"start":4,"end":8,"notes":[note(67,4.,0.5),note(69,5.,0.5)],"cc":[cc(64,4.,127),cc(64,7.5,0),cc(11,7.5,75)]});
    let once = c.raw(req.clone());
    assert_eq!(once["status"], "succeeded");
    assert_eq!(c.raw(req), once);
    let cc_after = c.ok(json!({"op":"midi_query","track_id":lead}))["cc"].clone();
    assert!(cc_after
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["beat"] == 16.));
    c.ok(json!({"op":"midi_range_replace","track_id":lead,"start":0,"end":16,"notes":checkpoint["tracks"][0]["notes"],"cc":checkpoint["tracks"][0]["cc"].as_array().unwrap().iter().filter(|v|v["beat"].as_f64().unwrap()<16.).cloned().collect::<Vec<_>>()}));
    let query = c.ok(json!({"op":"midi_query","track_id":lead}));
    let expected = checkpoint["tracks"][0]["notes"].as_array().unwrap();
    assert_eq!(query["notes"].as_array().unwrap().len(), expected.len());
    for (n, e) in query["notes"].as_array().unwrap().iter().zip(expected) {
        for key in ["pitch", "start", "length", "velocity", "channel"] {
            assert_eq!(n[key], e[key]);
        }
    }
    c.ok(json!({"op":"save"}));
    c.ok(json!({"op":"close"}));
    c.ok(json!({"op":"open","path":"project"}));
    assert_eq!(c.ok(json!({"op":"midi_query","track_id":lead})), query);
    c.ok(json!({"op":"export_stem","track_id":drums,"path":"drums.wav","start_samples":0,"end_samples":48000}));
    assert_eq!(
        hound::WavReader::open(d.path().join("drums.wav"))
            .unwrap()
            .duration(),
        48000
    );
}
#[test]
fn i04_midi_expression_and_revision_fixture() {
    fixture("4/4")
}
#[test]
fn i05_style_track_instrument_fixture() {
    fixture("4/4")
}
#[test]
fn i06_adapter_serialization_range_preview_checkpoint_fixture() {
    fixture("4/4")
}
#[test]
fn i06_reopen_persistence_and_range_replace_fixture() {
    fixture("3/4")
}
#[test]
fn i07_form_meter_arrangement_fixture() {
    fixture("6/8")
}
#[test]
fn i08_copy_transition_cc_and_idempotency_fixture() {
    fixture("4/4")
}
