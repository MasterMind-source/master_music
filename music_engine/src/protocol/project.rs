//! Declarative project normalization is shared by JSONL and the stateless CLI.
use super::effect;
use crate::{
    dsp::{
        audio_io,
        effects::{is_vocal_effect, Effect},
    },
    model::*,
    sound::{self, Catalog},
};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};

fn allowed(v: &Value, keys: &[&str]) -> Res<()> {
    if !v
        .as_object()
        .is_some_and(|m| m.keys().all(|k| keys.contains(&k.as_str())))
    {
        return err("invalid_project_fields");
    }
    Ok(())
}
fn merge_object(dst: &mut Value, src: &Value) -> Res<()> {
    for (k, v) in src.as_object().ok_or("invalid_project")? {
        dst[k] = v.clone();
    }
    Ok(())
}
fn mix(value: &Value, old: &Mix) -> Res<Mix> {
    let mut v = serde_json::to_value(old).unwrap();
    merge_object(&mut v, value)?;
    serde_json::from_value(v).map_err(|_| "invalid_mix".into())
}
fn output_bus(value: &Value, modern: bool) -> Res<Option<String>> {
    if !modern {
        return err("unsupported_mix_buses");
    }
    match value {
        Value::Null => Ok(None),
        Value::String(id) => Ok(Some(id.clone())),
        _ => err("invalid_output_bus"),
    }
}

// Declarative inserts accept partial overrides and expand them to full defaults.
fn chain(v: &Value, modern: bool, strict: bool) -> Res<Vec<Effect>> {
    let entries = v.as_array().ok_or("invalid_effects")?;
    if !modern
        && entries.iter().any(|e| {
            e.get("spatial_mode").is_some()
                || e.get("profile_id").is_some()
                || e["effect_id"].as_str().is_some_and(is_vocal_effect)
        })
    {
        return err("effect_requires_schema_2");
    }
    entries
        .iter()
        .map(|e| {
            if strict
                || e.get("spatial_mode").is_some()
                || e.get("profile_id").is_some()
                || e["effect_id"].as_str().is_some_and(is_vocal_effect)
            {
                Effect::insert_value(e)
            } else {
                Effect::from_value(e)
            }
        })
        .collect()
}
pub fn dump(p: &Project) -> Value {
    let tracks: Vec<_> = p
        .tracks
        .iter()
        .map(|t| {
            let mut v = serde_json::to_value(t).unwrap();
            for a in v["audio_regions"].as_array_mut().unwrap() {
                a.as_object_mut().unwrap().remove("source_path");
                a["source"] = json!(Path::new(a["source"].as_str().unwrap_or(""))
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy());
            }
            v
        })
        .collect();
    let mut out = json!({"schema_version":p.schema_version,"name":p.name,"sample_rate":p.sample_rate,"timeline":p.timeline,"master":p.master,"tracks":tracks});
    if let Some(profiles) = out["master"]
        .as_object_mut()
        .unwrap()
        .remove("noise_profiles")
    {
        out["noise_profiles"] = profiles;
    }
    if let Some(version) = &p.minimum_app_version {
        out["minimum_app_version"] = json!(version);
    }
    if let Some(slots) = &p.mix_buses {
        out["mix_buses"] = slots.clone();
    }
    out
}
pub fn empty() -> Project {
    Project {
        commit_identity: None,
        minimum_app_version: None,
        mix_buses: None,
        schema_version: "2.0".into(),
        session_id: "declarative".into(),
        name: "Untitled".into(),
        sample_rate: 48000,
        revision: 0,
        dirty: false,
        next_track_seq: 1,
        next_note_id: 0,
        next_region_seq: 1,
        timeline: Timeline::default(),
        master: Master::default(),
        tracks: vec![],
    }
}
// Only fields represented by the history snapshots may change in this mode.
pub(super) fn undoable_merge_ids(old: &Project, input: &Value) -> Res<Vec<String>> {
    allowed(input, &["schema_version", "tracks", "timeline"])?;
    if !old.tracks.is_empty() && input.get("timeline").is_some() {
        return err("timeline_requires_empty_lite_project");
    }
    let tracks = input["tracks"]
        .as_array()
        .filter(|tracks| !tracks.is_empty())
        .ok_or("invalid_tracks")?;
    let existing: HashSet<_> = old.tracks.iter().map(|t| t.track_id.as_str()).collect();
    tracks
        .iter()
        .map(|track| {
            let id = string(track, "track_id")?;
            if existing.contains(id) {
                return err("track_id_conflict");
            }
            // apply() checks duplicates within the request before any commit.
            Ok(id.to_owned())
        })
        .collect()
}

pub fn apply(
    old: &Project,
    input: &Value,
    mode: &str,
    catalog: &mut Catalog,
    base: &Path,
) -> Res<Project> {
    if !matches!(mode, "replace" | "merge") {
        return err("invalid_project_mode");
    }
    let version = schema(input.get("schema_version"), &old.schema_version)?;
    // A merge keeps the destination schema. Neither side can opt a 1.0
    // document into Schema 2 audio support by supplying a different version.
    let allow_envelopes = version == "2.0" && (mode == "replace" || old.schema_version == "2.0");
    if !allow_envelopes {
        check_legacy_vocal_fx(input)?;
    }
    allowed(
        input,
        &[
            "schema_version",
            "mix_buses",
            "noise_profiles",
            "name",
            "sample_rate",
            "timeline",
            "master",
            "tracks",
            "sounds",
            "sound_pack",
            "sound_pack_id",
            "session_id",
            "commit_identity",
            "minimum_app_version",
            "revision",
            "dirty",
            "next_track_seq",
            "next_note_id",
            "next_region_seq",
        ],
    )?;
    let mut p = if mode == "merge" {
        old.clone()
    } else {
        let mut p = empty();
        p.session_id = old.session_id.clone();
        p.revision = old.revision;
        p
    };
    let mut sources = audio_io::stream::StreamCache::default();
    if mode == "replace" {
        p.schema_version = version;
    }
    if mode == "merge" {
        effect::check_replacements(old, input, &input["mix_buses"])?;
    }
    let root_profiles = input.get("noise_profiles");
    let native_profiles = input["master"].get("noise_profiles");
    if root_profiles.is_some() && native_profiles.is_some() {
        return err("invalid_noise_profiles");
    }
    if let Some(profiles) = root_profiles.or(native_profiles) {
        p.master.noise_profiles =
            read_noise_profiles(profiles).map_err(|_| "invalid_noise_profiles")?;
    }
    if let Some(slots) = input.get("mix_buses") {
        if p.schema_version != "2.0" {
            return err("unsupported_mix_buses");
        }
        p.mix_buses = Some(slots.clone());
        if mode == "merge" {
            if let Some(previous) = old.mix_buses.as_ref() {
                for key in ["sidechains", "send_automation"] {
                    if slots.is_object()
                        && slots.get(key).is_none()
                        && previous.get(key).is_some()
                        && (key == "send_automation"
                            || previous[key].as_array().is_some_and(|edges| {
                                edges.iter().any(|e| e.get("target_slot").is_some())
                            }))
                    {
                        p.mix_buses.as_mut().unwrap()[key] = previous[key].clone();
                    }
                }
                prune_send_curves(&mut p, slots);
            }
        }
        p.omit_empty_extensions();
    }
    if input.get("name").is_some() {
        p.name = string(input, "name")?.into();
    }
    if input.get("sample_rate").is_some() {
        let rate = request_sample_rate(input)?;
        if mode == "merge" && p.sample_rate != rate {
            let old_rate = p.sample_rate;
            let replaced_tracks: HashSet<_> = input["tracks"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|t| t.get("audio_regions").is_some())
                .filter_map(|t| t["track_id"].as_str())
                .collect();
            for track in p
                .tracks
                .iter_mut()
                .filter(|t| !replaced_tracks.contains(t.track_id.as_str()))
            {
                retime_audio_regions(&mut track.audio_regions, old_rate, rate, &mut sources)?;
            }
        }
        p.sample_rate = rate;
    }
    if let Some(v) = input.get("timeline") {
        let mut timeline = serde_json::to_value(&p.timeline).unwrap();
        merge_object(&mut timeline, v)?;
        p.timeline = serde_json::from_value(timeline).map_err(|_| "invalid_timeline")?;
        if let Some(first) = p.timeline.tempo_map.first() {
            p.timeline.bpm = first.bpm;
        }
        if let Some(first) = p.timeline.meter_map.first() {
            p.timeline.numerator = first.numerator;
            p.timeline.denominator = first.denominator;
        }
    }
    if let Some(v) = input.get("master") {
        let mut v = v.clone();
        let fields = v.as_object_mut().ok_or("invalid_mix")?;
        let fx = fields.remove("effects");
        fields.remove("noise_profiles");
        p.master.mix = mix(&v, &p.master.mix)?;
        if let Some(fx) = fx {
            p.master.effects = chain(&fx, p.schema_version == "2.0", false)?;
        }
    }
    catalog.refresh()?;
    if let Some(sounds) = input.get("sounds") {
        for binding in sounds.as_object().ok_or("invalid_sounds")?.values() {
            sound::binding(catalog, binding)?;
        }
    }
    let mut reserved: HashSet<u64> = p
        .tracks
        .iter()
        .flat_map(|t| {
            t.notes
                .iter()
                .chain(t.clips.iter().flat_map(|c| c.notes.iter()))
                .map(|n| n.note_id)
        })
        .collect();
    if let Some(tracks) = input["tracks"].as_array() {
        for t in tracks {
            for notes in t["notes"].as_array().into_iter().chain(
                t["clips"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|c| c["notes"].as_array()),
            ) {
                for n in notes {
                    if n.get("note_id").is_some() {
                        reserved.insert(integer(n, "note_id", (1u64 << 53) - 1, "invalid_notes")?);
                    }
                }
            }
        }
    }
    if let Some(tracks) = input.get("tracks") {
        let mut seen = HashSet::new();
        for (i, v) in tracks
            .as_array()
            .ok_or("invalid_tracks")?
            .iter()
            .enumerate()
        {
            allowed(
                v,
                &[
                    "track_id",
                    "name",
                    "kind",
                    "role",
                    "output_bus",
                    "mix",
                    "sound_binding",
                    "sound",
                    "sound_ref",
                    "notes",
                    "cc",
                    "pitch_bend",
                    "automation",
                    "effects",
                    "clips",
                    "audio_regions",
                ],
            )?;
            let id = v
                .get("track_id")
                .map(|_| string(v, "track_id"))
                .transpose()?
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    format!(
                        "trk-{}",
                        if mode == "merge" {
                            p.next_track_seq + i as u64
                        } else {
                            i as u64 + 1
                        }
                    )
                });
            if !seen.insert(id.clone()) {
                return err("invalid_duplicate_track_id");
            }
            let existing = p.tracks.iter().position(|t| t.track_id == id);
            let mut t = existing
                .map(|j| p.tracks[j].clone())
                .unwrap_or_else(|| Track::new(id.clone(), id.clone(), "midi".into()));
            if v.get("name").is_some() {
                t.name = string(v, "name")?.into();
            }
            if v.get("kind").is_some() {
                t.kind = string(v, "kind")?.into();
            }
            if let Some(role) = v.get("role") {
                t.role = role.as_str().ok_or("invalid_role")?.into();
            }
            if let Some(bus) = v.get("output_bus") {
                t.output_bus = output_bus(bus, p.schema_version == "2.0")?;
            }
            if let Some(m) = v.get("mix") {
                t.mix = mix(m, &t.mix)?;
            }
            if let Some(e) = v.get("effects") {
                t.effects = chain(e, p.schema_version == "2.0", false)?;
            }
            if let Some(a) = v.get("automation") {
                t.automation =
                    serde_json::from_value(a.clone()).map_err(|_| "invalid_automation")?;
            }
            let binding = v
                .get("sound_binding")
                .or_else(|| v.get("sound"))
                .or_else(|| {
                    v["sound_ref"]
                        .as_str()
                        .and_then(|id| input["sounds"].get(id))
                });
            if v.get("sound_ref").is_some() && binding.is_none() {
                return err("invalid_sound_ref");
            }
            if let Some(b) = binding {
                t.sound_binding = if b.is_null() {
                    None
                } else {
                    Some(sound::binding(catalog, b)?.for_schema(&p.schema_version))
                };
            }
            if let Some(notes) = v.get("notes") {
                t.notes.clear();
                for n in notes.as_array().ok_or("invalid_notes")? {
                    allowed(
                        n,
                        &["note_id", "pitch", "start", "length", "velocity", "channel"],
                    )?;
                    let note_id = if n.get("note_id").is_some() {
                        integer(n, "note_id", (1u64 << 53) - 1, "invalid_notes")?
                    } else {
                        while reserved.contains(&p.next_note_id) {
                            p.next_note_id =
                                p.next_note_id.checked_add(1).ok_or("invalid_notes")?;
                        }
                        p.next_note_id
                    };
                    reserved.insert(note_id);
                    p.next_note_id = p
                        .next_note_id
                        .max(note_id.checked_add(1).ok_or("invalid_notes")?);
                    t.notes.push(Note {
                        note_id,
                        pitch: integer(n, "pitch", 127, "invalid_notes")? as u8,
                        start: number(n, "start", "invalid_notes")?,
                        length: number(n, "length", "invalid_notes")?,
                        velocity: optional_int(n, "velocity", 96, 127, "invalid_notes")? as u8,
                        channel: optional_int(
                            n,
                            "channel",
                            t.sound_binding.as_ref().map_or(0, |b| b.midi_channel) as u64,
                            15,
                            "invalid_notes",
                        )? as u8,
                    });
                }
            }
            if let Some(cc) = v.get("cc") {
                t.cc.clear();
                for v in cc.as_array().ok_or("invalid_cc")? {
                    allowed(v, &["controller", "channel", "beat", "value"])?;
                    t.cc.push(Cc {
                        controller: integer(v, "controller", 127, "invalid_cc")? as u8,
                        channel: optional_int(
                            v,
                            "channel",
                            t.sound_binding.as_ref().map_or(0, |b| b.midi_channel) as u64,
                            15,
                            "invalid_cc",
                        )? as u8,
                        beat: number(v, "beat", "invalid_cc")?,
                        value: integer(v, "value", 127, "invalid_cc")? as u8,
                    });
                }
            }
            if let Some(bends) = v.get("pitch_bend") {
                t.pitch_bend = midi::parse_pitch_bends(
                    bends,
                    t.sound_binding.as_ref().map_or(0, |b| b.midi_channel),
                    midi::MAX_PITCH_BENDS,
                )?;
            }
            if let Some(clips) = v.get("clips") {
                t.clips = serde_json::from_value(clips.clone()).map_err(|_| "invalid_clip")?;
                for note in t.clips.iter().flat_map(|c| &c.notes) {
                    p.next_note_id = p
                        .next_note_id
                        .max(note.note_id.checked_add(1).ok_or("invalid_notes")?);
                }
            }
            if let Some(regions) = v.get("audio_regions") {
                let mut parsed = vec![];
                for r in regions.as_array().ok_or("invalid_audio_regions")? {
                    if !allow_envelopes {
                        AudioRegion::check_legacy_fields(r)?;
                    }
                    let mut r = r.clone();
                    if r.get("source_path").is_none() {
                        let previous = old
                            .tracks
                            .iter()
                            .flat_map(|t| &t.audio_regions)
                            .find(|a| r["region_id"] == a.region_id && r["sha256"] == a.sha256);
                        r["source_path"] = json!(previous
                            .map(|a| a.source_path.clone())
                            .unwrap_or_else(|| base
                                .join(r["source"].as_str().unwrap_or(""))
                                .to_string_lossy()
                                .into_owned()));
                    } else {
                        r["source_path"] =
                            json!(base
                                .join(r["source_path"].as_str().ok_or("invalid_audio_regions")?));
                    }
                    let a: AudioRegion =
                        serde_json::from_value(r).map_err(|_| "invalid_audio_regions")?;
                    a.validate_envelope(allow_envelopes)?;
                    if a.vocal_edit.is_some() {
                        verify_vocal_source(&a, &mut sources)?;
                    } else {
                        audio_io::verify(&a)?;
                    }
                    parsed.push(a);
                }
                t.audio_regions = parsed;
            }
            if let Some(j) = existing {
                p.tracks[j] = t;
            } else {
                p.tracks.push(t);
            }
        }
    }
    p.next_track_seq = p
        .tracks
        .iter()
        .filter_map(|t| {
            t.track_id
                .strip_prefix("trk-")
                .and_then(|s| s.parse::<u64>().ok())
        })
        .max()
        .unwrap_or(0)
        .saturating_add(1)
        .max(old.next_track_seq);
    p.next_region_seq = p
        .tracks
        .iter()
        .flat_map(|t| &t.audio_regions)
        .filter_map(|a| {
            a.region_id
                .strip_prefix("region-")
                .and_then(|s| s.parse::<u64>().ok())
        })
        .max()
        .unwrap_or(0)
        .saturating_add(1)
        .max(old.next_region_seq);
    if let Some(pack) = input.get("sound_pack") {
        catalog.apply_pack(&mut p, pack)?;
    }
    if let Some(id) = input.get("sound_pack_id") {
        catalog.apply_pack(&mut p, &json!({"pack_id":id}))?;
    }
    for t in &p.tracks {
        if let Some(b) = &t.sound_binding {
            if !catalog.available(b)
                && old.tracks.iter().any(|o| {
                    o.track_id == t.track_id
                        && o.sound_binding.as_ref().is_some_and(|prev| {
                            prev.sound_id == b.sound_id
                                && prev.preset_id == b.preset_id
                                && prev.resource_digest == b.resource_digest
                        })
                })
            {
                continue;
            }
            let b = sound::binding(catalog, &serde_json::to_value(b).unwrap())?;
            catalog.validate_binding_rate(&b, p.sample_rate)?;
            if catalog.find(&b.sound_id)?["format"] == "sf2"
                && (t
                    .notes
                    .iter()
                    .chain(t.clips.iter().flat_map(|c| &c.notes))
                    .any(|n| (n.channel == 9) != (b.midi_channel == 9))
                    || t.cc
                        .iter()
                        .chain(t.clips.iter().flat_map(|c| &c.cc))
                        .any(|n| (n.channel == 9) != (b.midi_channel == 9))
                    || t.automation
                        .iter()
                        .any(|a| a.parameter == "cc" && (a.channel == 9) != (b.midi_channel == 9)))
            {
                return err("invalid_drum_channel");
            }
        }
    }
    p.refresh_version();
    if let Some(declared) = input.get("minimum_app_version") {
        if p.minimum_app_version
            .as_deref()
            .is_none_or(|expected| declared != expected)
        {
            return err("unsupported_app_version");
        }
    }
    p.validate()?;
    Ok(p)
}

pub(super) fn request_sample_rate(q: &Value) -> Res<u32> {
    let rate = integer(q, "sample_rate", 192000, "invalid_sample_rate")? as u32;
    if rate < 8000 {
        return err("invalid_sample_rate");
    }
    Ok(rate)
}

pub(super) fn retime_audio_regions(
    regions: &mut [AudioRegion],
    from: u32,
    to: u32,
    sources: &mut audio_io::stream::StreamCache,
) -> Res<()> {
    for region in regions {
        if region.vocal_edit.is_some() {
            verify_vocal_source(region, sources)?;
        }
        clips::retime_audio_region(region, from, to)?;
    }
    Ok(())
}

fn verify_vocal_source(
    region: &AudioRegion,
    sources: &mut audio_io::stream::StreamCache,
) -> Res<()> {
    let edit = region.vocal_edit.as_ref().unwrap();
    if edit.base_sample_rate != region.source_sample_rate {
        return err("invalid_vocal_sample_rate");
    }
    sources.open(Path::new(&region.source_path), Some(region))?;
    edit.validate(Some(region.source_frames))
}
pub fn load(path: &Path, c: &mut Catalog) -> Res<Project> {
    let canonical = path.canonicalize().map_err(|_| "project_read_failed")?;
    let file = crate::state::regular_file(&canonical).map_err(|_| "project_read_failed")?;
    let v: Value = crate::state::read_json(&file, "invalid_project")?;
    c.set_project(canonical.parent())?;
    apply(
        &empty(),
        &v,
        "replace",
        c,
        path.parent().unwrap_or(Path::new(".")),
    )
}

// A supplied automation list must validate in its entirety. Only inherited
// curves are pruned when their send disappears, regardless of send order.
fn prune_send_curves(p: &mut Project, patch: &Value) {
    if patch.get("send_automation").is_some() {
        return;
    }
    let Some(buses) = p.mix_buses.as_mut() else {
        return;
    };
    let sends: HashSet<_> = patch["sends"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| {
            (
                s.get("track_id").unwrap_or(&s["source_id"]).as_str(),
                s["bus_id"].as_str(),
            )
        })
        .collect();
    if let Some(lanes) = buses
        .get_mut("send_automation")
        .and_then(Value::as_array_mut)
    {
        lanes.retain(|lane| sends.contains(&(lane["source_id"].as_str(), lane["bus_id"].as_str())));
    }
}

fn patch_bus(
    v: &Value,
    m: &mut Mix,
    fx: &mut Vec<Effect>,
    id: &str,
    modern: bool,
) -> Res<(Value, Option<usize>)> {
    let mut fields = v.clone();
    let obj = fields.as_object_mut().ok_or("invalid_mix")?;
    let chain_value = obj.remove("effects");
    let effect = obj.remove("effect");
    if let Some(inner) = obj.remove("mix") {
        if !obj.is_empty() {
            return err("invalid_mix");
        }
        fields = inner;
    }
    *m = mix(&fields, m)?;
    if let Some(chain_value) = chain_value {
        if effect.is_some() {
            return err("invalid_effects");
        }
        *fx = chain(&chain_value, modern, true)?;
    }
    let mut removed = None;
    let mut receipt = if let Some(e) = effect {
        allowed(
            &e,
            &[
                "action",
                "effect_id",
                "parameters",
                "bypassed",
                "spatial_mode",
                "profile_id",
                "slot",
            ],
        )?;
        let op = match string(&e, "action")? {
            "attach" => "effect_attach",
            "set" => "effect_set",
            "remove" => "effect_remove",
            _ => return err("invalid_effect_action"),
        };
        let (receipt, slot) = effect::change(fx, op, &e, id, modern)?;
        removed = (op == "effect_remove").then_some(slot);
        receipt
    } else {
        json!({})
    };
    receipt["mix"] = m.public();
    Ok((receipt, removed))
}

pub(super) fn composite(p: &mut Project, patch: &Value) -> Res<Value> {
    allowed(
        patch,
        &[
            "tracks",
            "master",
            "groups",
            "sends",
            "send_automation",
            "returns",
            "sidechains",
            "dsp",
        ],
    )?;
    let mut seen = HashSet::new();
    let mut results = vec![];
    effect::check_replacements(p, patch, patch)?;
    let modern = p.schema_version == "2.0";
    if let Some(tracks) = patch.get("tracks") {
        for v in tracks
            .as_array()
            .filter(|tracks| tracks.len() <= 64)
            .ok_or("invalid_tracks")?
        {
            allowed(
                v,
                &[
                    "track_id",
                    "output_bus",
                    "mix",
                    "effects",
                    "effect",
                    "automation",
                ],
            )?;
            let id = string(v, "track_id")?;
            if !seen.insert(id) {
                return err("track_id_conflict");
            }
            let t = p.track_mut(id)?;
            let mut fields = v.clone();
            let obj = fields.as_object_mut().unwrap();
            obj.remove("track_id");
            if let Some(bus) = obj.remove("output_bus") {
                t.output_bus = output_bus(&bus, modern)?;
            }
            if let Some(a) = obj.remove("automation") {
                automation::merge(t, &a)?;
            }
            let (mut result, removed) = patch_bus(&fields, &mut t.mix, &mut t.effects, id, modern)?;
            result["track_id"] = json!(id);
            result["automation_summary"] = automation::summary(&t.automation);
            if let Some(slot) = removed {
                let has_compressor = t.effects.iter().any(|e| e.effect_id == "compressor");
                effect::removed(p, id, slot, has_compressor);
            }
            results.push(result);
        }
    }
    let mut out = json!({"tracks":results});
    if let Some(master) = patch.get("master") {
        let mut fields = master.clone();
        if let Some(lane) = fields
            .as_object_mut()
            .and_then(|m| m.remove("gain_automation"))
        {
            if !modern {
                return err("unsupported_mix_buses");
            }
            p.mix_buses.get_or_insert_with(|| json!({}))["master"]["gain_automation"] = lane;
        }
        let (result, removed) = patch_bus(
            &fields,
            &mut p.master.mix,
            &mut p.master.effects,
            "master",
            modern,
        )?;
        if let Some(slot) = removed {
            let has_compressor = p.master.effects.iter().any(|e| e.effect_id == "compressor");
            effect::removed(p, "master", slot, has_compressor);
        }
        out["master"] = result;
    }
    for k in [
        "groups",
        "sends",
        "send_automation",
        "returns",
        "sidechains",
        "dsp",
    ] {
        if let Some(value) = patch.get(k) {
            if p.schema_version != "2.0" {
                return err("unsupported_mix_buses");
            }
            p.mix_buses.get_or_insert_with(|| json!({}))[k] = value.clone();
        }
    }
    if p.schema_version == "2.0" {
        if patch.get("sends").is_some() {
            prune_send_curves(p, patch);
        }
        p.omit_empty_extensions();
        crate::dsp::routing::Graph::validate_edit(p)?;
    } else {
        let bytes = p
            .tracks
            .iter()
            .map(|t| &t.effects)
            .chain([&p.master.effects])
            .map(|chain| crate::dsp::effects::state_bytes(chain, p.sample_rate))
            .sum();
        crate::dsp::routing::check_budget(bytes)?;
    }
    Ok(out)
}
