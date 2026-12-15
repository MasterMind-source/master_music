//! MIDI sources are stored in clip-local beats. Rendering and MIDI export use the same projection.
use super::*;
use std::borrow::Cow;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Clip {
    pub clip_id: String,
    pub start: f64,
    pub length: f64,
    pub source_offset: f64,
    pub notes: Vec<Note>,
    pub cc: Vec<Cc>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pitch_bend: Vec<PitchBendEvent>,
}
impl Clip {
    fn empty(start: f64, length: f64) -> Self {
        Self {
            clip_id: format!("clip-{}", crate::state::unique()),
            start,
            length,
            source_offset: 0.,
            notes: vec![],
            cc: vec![],
            pitch_bend: vec![],
        }
    }
    pub fn valid(&self) -> bool {
        !self.clip_id.is_empty()
            && self.clip_id != "@legacy"
            && self.clip_id.len() <= 128
            && self.start >= 0.
            && self.source_offset >= 0.
            && self.length > 0.
            && self.start + self.length <= 1e12
            && self.source_offset + self.length <= 1e12
    }
    fn project(&self, notes: &mut Vec<Note>, cc: &mut Vec<Cc>) {
        self.project_notes(notes, (0., f64::INFINITY));
        self.project_cc(cc, (0., f64::INFINITY), false);
    }
    fn project_notes(&self, notes: &mut Vec<Note>, (from, to): (f64, f64)) {
        let lo = self.source_offset;
        let hi = lo + self.length;
        for n in &self.notes {
            let a = n.start.max(lo);
            let b = (n.start + n.length).min(hi);
            let start = self.start + (a - lo);
            let length = b - a;
            if a < b && start < to && start + length > from {
                notes.push(Note {
                    start,
                    length,
                    ..n.clone()
                });
            }
        }
    }
    fn project_cc(&self, cc: &mut Vec<Cc>, (from, to): (f64, f64), include_release: bool) {
        let lo = self.source_offset;
        let hi = lo + self.length;
        let mut prior = BTreeMap::<(u8, u8), &Cc>::new();
        let mut pedal = BTreeMap::new();
        let mut explicit_release = [false; 16];
        for c in &self.cc {
            let key = (c.channel, c.controller);
            if c.beat <= lo && prior.get(&key).is_none_or(|old| old.beat <= c.beat) {
                prior.insert(key, c);
            }
            if c.controller == 64
                && c.beat < hi
                && pedal
                    .get(&c.channel)
                    .is_none_or(|old: &&Cc| old.beat <= c.beat)
            {
                pedal.insert(c.channel, c);
            }
            let at_terminal = include_release && c.beat == hi && is_pedal_release(c);
            let beat = if at_terminal {
                self.start + self.length
            } else {
                self.start + (c.beat - lo)
            };
            if c.beat > lo
                && (c.beat < hi || at_terminal)
                && beat >= from
                && (beat < to || (include_release && beat == to && is_pedal_release(c)))
            {
                cc.push(Cc { beat, ..c.clone() });
                if at_terminal {
                    explicit_release[c.channel as usize] = true;
                }
            }
        }
        if self.start >= from && self.start < to {
            cc.extend(prior.values().map(|c| Cc {
                beat: self.start,
                ..(*c).clone()
            }));
        }
        let beat = self.start + self.length;
        if beat >= from && (beat < to || (include_release && beat == to)) {
            for c in pedal
                .values()
                .filter(|c| c.value >= 64 && !explicit_release[c.channel as usize])
            {
                cc.push(Cc {
                    beat,
                    value: 0,
                    ..(*c).clone()
                });
            }
        }
    }
}
// Each channel owns the union of its visible clip intervals. Adjacent clips
// share the boundary, so only the end of the union can release the bend.
fn project_pitch_bends(clips: &[Clip]) -> Vec<PitchBendEvent> {
    if !clips.iter().any(|clip| !clip.pitch_bend.is_empty()) {
        return vec![];
    }
    let mut intervals: [Vec<(f64, f64)>; 16] = Default::default();
    let mut bends: [Vec<PitchBendEvent>; 16] = Default::default();
    for clip in clips {
        let lo = clip.source_offset;
        let hi = lo + clip.length;
        let mut owned = [false; 16];
        let mut prior: [Option<PitchBendEvent>; 16] = [None; 16];
        for bend in clip.pitch_bend.iter().filter(|bend| bend.beat < hi) {
            let channel = bend.channel as usize;
            owned[channel] = true;
            if bend.beat <= lo {
                if prior[channel].is_none_or(|old| old.beat <= bend.beat) {
                    prior[channel] = Some(*bend);
                }
            } else {
                bends[channel].push(PitchBendEvent {
                    beat: clip.start + (bend.beat - lo),
                    ..*bend
                });
            }
        }
        for note in clip
            .notes
            .iter()
            .filter(|n| n.start < hi && n.start + n.length > lo)
        {
            owned[note.channel as usize] = true;
        }
        for cc in clip.cc.iter().filter(|cc| cc.beat < hi) {
            owned[cc.channel as usize] = true;
        }
        for (channel, owns) in owned.into_iter().enumerate() {
            if owns {
                intervals[channel].push((clip.start, clip.start + clip.length));
            }
            if let Some(bend) = prior[channel] {
                bends[channel].push(PitchBendEvent {
                    beat: clip.start,
                    ..bend
                });
            }
        }
    }
    let mut result = vec![];
    for (channel, (intervals, bends)) in intervals.iter_mut().zip(&mut bends).enumerate() {
        intervals.sort_by(|a, b| a.0.total_cmp(&b.0));
        bends.sort_by(|a, b| a.beat.total_cmp(&b.beat));
        let mut events = bends.iter().peekable();
        let mut intervals = intervals.iter().peekable();
        while let Some(&(_, mut end)) = intervals.next() {
            while intervals.peek().is_some_and(|(next, _)| {
                // A placed clip end is calculated as start + length.
                // Treat a one-ULP difference as the same boundary.
                *next <= end.next_up()
            }) {
                end = end.max(intervals.next().unwrap().1);
            }
            let mut value = 0;
            while events.peek().is_some_and(|bend| bend.beat <= end) {
                let event = *events.next().unwrap();
                value = event.value;
                result.push(event);
            }
            if value != 0 {
                result.push(PitchBendEvent {
                    beat: end,
                    value: 0,
                    channel: channel as u8,
                });
            }
        }
    }
    result.sort_by(|a, b| a.beat.total_cmp(&b.beat));
    result
}

pub fn playback(p: &Project) -> Cow<'_, Project> {
    if !p.tracks.iter().any(|t| !t.clips.is_empty()) {
        return Cow::Borrowed(p);
    }
    let mut copy = p.clone();
    for t in &mut copy.tracks {
        if t.clips.is_empty() {
            continue;
        }
        t.pitch_bend = project_pitch_bends(&t.clips);
        for clip in t.clips.drain(..) {
            clip.project(&mut t.notes, &mut t.cc);
        }
        t.notes
            .sort_by(|a, b| a.start.total_cmp(&b.start).then(a.note_id.cmp(&b.note_id)));
        t.cc.sort_by(|a, b| a.beat.total_cmp(&b.beat));
    }
    Cow::Owned(copy)
}
pub(crate) fn legacy_length(t: &Track) -> Option<f64> {
    if !t.clips.is_empty() || t.notes.is_empty() && t.cc.is_empty() && t.pitch_bend.is_empty() {
        return None;
    }
    Some(
        t.notes
            .iter()
            .map(|n| n.start + n.length)
            .chain(t.cc.iter().map(|c| c.beat + 1. / 1920.))
            .chain(t.pitch_bend.iter().map(|bend| bend.beat + 1. / 1920.))
            .fold(0., f64::max),
    )
}
fn legacy(t: &Track) -> Option<Clip> {
    Some(Clip {
        clip_id: "@legacy".into(),
        start: 0.,
        length: legacy_length(t)?,
        source_offset: 0.,
        notes: t.notes.clone(),
        cc: t.cc.clone(),
        pitch_bend: t.pitch_bend.clone(),
    })
}
pub fn query(t: &Track) -> Value {
    if let Some(view) = legacy(t) {
        json!({"clips":[view]})
    } else {
        json!({"clips":t.clips})
    }
}
pub fn metadata(t: &Track, clip_id: Option<&str>) -> Value {
    let includes = |id: &str| clip_id.is_none_or(|value| value == id);
    let mut clips = t.clips.iter().filter(|c| includes(&c.clip_id)).map(|c|
        json!({"clip_id":c.clip_id,"start":c.start,"length":c.length,"source_offset":c.source_offset})
    ).collect::<Vec<_>>();
    if let Some(length) = legacy_length(t).filter(|_| includes("@legacy")) {
        clips.push(json!({"clip_id":"@legacy","start":0.,"length":length,"source_offset":0.}));
    }
    json!({"clips":clips})
}
fn is_pedal_release(cc: &Cc) -> bool {
    cc.controller == 64 && cc.value < 64
}

pub fn midi_page(t: &Track, q: &Value) -> Res<Value> {
    if t.kind != "midi" {
        return err("track_missing");
    }
    let kind = string(q, "event_kind")?;
    let offset = optional_int(q, "offset", 0, u32::MAX as u64, "invalid_midi_page")? as usize;
    let limit = optional_int(q, "limit", 16, 128, "invalid_midi_page")? as usize;
    if limit == 0 || !matches!(kind, "notes" | "cc" | "pitch_bend") {
        return err("invalid_midi_page");
    }
    let window = if q.get("start_beat").is_some() || q.get("end_beat").is_some() {
        let start = number(q, "start_beat", "invalid_range")?;
        let end = number(q, "end_beat", "invalid_range")?;
        if start < 0. || end <= start {
            return err("invalid_range");
        }
        Some((start, end))
    } else {
        None
    };
    let clip_id = q["clip_id"].as_str();
    let clip_range = match clip_id {
        None => None,
        Some("@legacy") => Some((0., legacy_length(t).ok_or("clip_missing")?)),
        Some(id) => {
            let clip = t
                .clips
                .iter()
                .find(|c| c.clip_id == id)
                .ok_or("clip_missing")?;
            Some((clip.start, clip.start + clip.length))
        }
    };
    let range = match (window, clip_range) {
        (Some((start, end)), Some((a, b))) => Some((start.max(a), end.min(b))),
        _ => window.or(clip_range),
    };
    let (start, end) = range.unwrap_or((0., f64::INFINITY));
    let page = |total: usize, events: Value| {
        json!({
            "events":events, "event_kind":kind, "clip_id":clip_id,
            "beat_range":range.filter(|(a,b)|a<b).map(|(a,b)|json!({"start":a,"end":b})),
            "range_disjoint":start>=end,
            "page":{"offset":offset,"limit":limit,"total":total,"next_offset":(offset+limit<total).then_some(offset+limit)}
        })
    };
    if start >= end {
        return Ok(page(0, json!([])));
    }
    let clips = t.clips.iter().filter(|c| {
        clip_id.is_none_or(|id| c.clip_id == id) && c.start < end && c.start + c.length >= start
    });
    if kind == "pitch_bend" {
        let projected = match clip_id {
            None => project_pitch_bends(&t.clips),
            Some("@legacy") => vec![],
            Some(id) => project_pitch_bends(std::slice::from_ref(
                t.clips
                    .iter()
                    .find(|clip| clip.clip_id == id)
                    .ok_or("clip_missing")?,
            )),
        };
        let mut events = t
            .pitch_bend
            .iter()
            .chain(&projected)
            .filter(|event| event.beat >= start && event.beat < end)
            .collect::<Vec<_>>();
        events.sort_by(|a, b| a.beat.total_cmp(&b.beat));
        Ok(page(
            events.len(),
            json!(events.iter().skip(offset).take(limit).collect::<Vec<_>>()),
        ))
    } else if kind == "notes" {
        let mut projected = vec![];
        for clip in clips {
            clip.project_notes(&mut projected, (start, end));
        }
        let mut notes = t
            .notes
            .iter()
            .filter(|_| clip_id.is_none() || clip_id == Some("@legacy"))
            .chain(&projected)
            .filter(|n| n.start < end && n.start + n.length > start)
            .collect::<Vec<_>>();
        notes.sort_by(|a, b| a.start.total_cmp(&b.start).then(a.note_id.cmp(&b.note_id)));
        Ok(page(
            notes.len(),
            json!(notes.iter().skip(offset).take(limit).collect::<Vec<_>>()),
        ))
    } else {
        let mut projected = vec![];
        for clip in clips {
            clip.project_cc(&mut projected, (start, end), true);
        }
        let mut cc = t
            .cc
            .iter()
            .filter(|_| clip_id.is_none() || clip_id == Some("@legacy"))
            .chain(&projected)
            .filter(|c| c.beat >= start && (c.beat < end || (c.beat == end && is_pedal_release(c))))
            .collect::<Vec<_>>();
        cc.sort_by(|a, b| a.beat.total_cmp(&b.beat));
        Ok(page(
            cc.len(),
            json!(cc.iter().skip(offset).take(limit).collect::<Vec<_>>()),
        ))
    }
}
fn materialize_legacy(t: &mut Track) -> Option<String> {
    let mut original = legacy(t)?;
    let id = format!("clip-{}", crate::state::unique());
    original.clip_id = id.clone();
    t.notes.clear();
    t.cc.clear();
    t.pitch_bend.clear();
    t.clips.push(original);
    Some(id)
}
pub fn edit(p: &mut Project, q: &Value) -> Res<Value> {
    let t = p.track_mut(string(q, "track_id")?)?;
    if t.kind != "midi" {
        return err("invalid_clip_track");
    }
    let op = string(q, "op")?;
    if op == "clip_create" {
        let clip = Clip::empty(
            number(q, "start", "invalid_clip")?,
            number(q, "length", "invalid_clip")?,
        );
        if !clip.valid() {
            return err("invalid_clip");
        }
        materialize_legacy(t);
        let id = clip.clip_id.clone();
        t.clips.push(clip);
        return Ok(json!({"clip_id":id}));
    }
    let clip = t
        .clips
        .iter_mut()
        .find(|c| Some(&*c.clip_id) == q["clip_id"].as_str())
        .ok_or("clip_missing")?;
    clip.start = optional_num(q, "start", clip.start, "invalid_clip")?;
    clip.length = optional_num(q, "length", clip.length, "invalid_clip")?;
    clip.source_offset = optional_num(q, "source_offset", clip.source_offset, "invalid_clip")?;
    if !clip.valid() {
        return err("invalid_clip");
    }
    Ok(json!({"clip_id":clip.clip_id}))
}

fn patch_notes(track: &mut Track, step: &Value, timing: bool) -> Res<Value> {
    if track.kind != "midi" {
        return err("invalid_clip_track");
    }
    let mut updates = BTreeMap::new();
    let values = step["notes"]
        .as_array()
        .filter(|notes| !notes.is_empty() && notes.len() <= 8192)
        .ok_or("invalid_notes")?;
    for item in values {
        let id = integer(item, "note_id", u32::MAX as u64, "invalid_note_id")?;
        let velocity = integer(item, "velocity", 127, "invalid_velocity")?;
        let start = if timing && item.get("start").is_some() {
            Some(number(item, "start", "invalid_note_time")?)
        } else {
            None
        };
        if velocity == 0 || updates.insert(id, (velocity as u8, start)).is_some() {
            return err("invalid_velocity_patch");
        }
    }
    let id = string(step, "clip_id")?;
    let (notes, lo, hi) = if id == "@legacy" && track.clips.is_empty() {
        (&mut track.notes, 0., 1e12)
    } else {
        let clip = track
            .clips
            .iter_mut()
            .find(|clip| clip.clip_id == id)
            .ok_or("clip_missing")?;
        (
            &mut clip.notes,
            clip.source_offset,
            clip.source_offset + clip.length,
        )
    };
    for note in notes.iter_mut() {
        if let Some((velocity, start)) = updates.remove(&note.note_id) {
            if let Some(start) = start {
                if start < lo || start + note.length > hi + 1e-9 {
                    return err("note_outside_range");
                }
                note.start = start;
            }
            note.velocity = velocity;
        }
    }
    if !updates.is_empty() {
        return err("note_missing");
    }
    if timing {
        notes.sort_by(|a, b| a.start.total_cmp(&b.start).then(a.note_id.cmp(&b.note_id)));
    }
    Ok(json!({"updated":values.len()}))
}

fn replace_range_notes(p: &mut Project, track_id: &str, step: &Value) -> Res<Value> {
    let start = number(step, "start", "invalid_note_range")?;
    let end = number(step, "end", "invalid_note_range")?;
    if start < 0. || end <= start || end > 1e12 {
        return err("invalid_note_range");
    }
    let incoming = step["notes"]
        .as_array()
        .filter(|notes| !notes.is_empty() && notes.len() <= 4096)
        .ok_or("invalid_notes")?;
    let mut next = p.next_note_id;
    let track = p.track_mut(track_id)?;
    if track.kind != "midi" {
        return err("invalid_clip_track");
    }
    let mut kept = Vec::new();
    let mut removed = 0;
    let mut retain_notes = |notes: &mut Vec<Note>, clip_start: f64, offset: f64, clip_end: f64| {
        notes.retain(|note| {
            let from = clip_start + (note.start - offset);
            let to = clip_start + (note.start + note.length - offset);
            if from >= start.max(clip_start) && to <= end.min(clip_end) {
                removed += 1;
                false
            } else {
                let visible_start = from.max(clip_start);
                let visible_end = to.min(clip_end);
                if visible_start < visible_end && visible_start < end && visible_end > start {
                    kept.push((note.pitch, note.channel, visible_start, visible_end));
                }
                true
            }
        });
    };
    if track.clips.is_empty() {
        retain_notes(&mut track.notes, 0., 0., f64::INFINITY);
    } else {
        for clip in &mut track.clips {
            retain_notes(
                &mut clip.notes,
                clip.start,
                clip.source_offset,
                clip.start + clip.length,
            );
        }
    }
    let mut proposed = Vec::with_capacity(incoming.len());
    for input in incoming {
        let mut value = input.clone();
        value
            .as_object_mut()
            .ok_or("invalid_notes")?
            .insert("note_id".into(), json!(next));
        let candidate: Note = serde_json::from_value(value).map_err(|_| "invalid_notes")?;
        let stop = candidate.start + candidate.length;
        if candidate.start < start || candidate.length <= 0. || stop > end {
            return err("note_outside_range");
        }
        if kept.iter().any(|&(pitch, channel, from, to)| {
            pitch == candidate.pitch
                && channel == candidate.channel
                && from < stop
                && to > candidate.start
        }) {
            continue;
        }
        next = next.checked_add(1).ok_or("invalid_note_id")?;
        proposed.push(candidate);
    }
    if proposed.is_empty() {
        return err("empty_range_candidate");
    }
    let added = proposed.len();
    let notes = if track.clips.is_empty() {
        &mut track.notes
    } else {
        let covering = track
            .clips
            .iter()
            .rposition(|clip| clip.start <= start && clip.start + clip.length >= end);
        let clip = if let Some(index) = covering {
            &mut track.clips[index]
        } else {
            track.clips.push(Clip::empty(start, end - start));
            track.clips.last_mut().unwrap()
        };
        for note in &mut proposed {
            note.start = note.start - clip.start + clip.source_offset;
        }
        &mut clip.notes
    };
    notes.extend(proposed);
    // Match the native note ordering without rewriting timing or existing CC.
    notes.sort_by(|a, b| {
        a.start
            .total_cmp(&b.start)
            .then(a.pitch.cmp(&b.pitch))
            .then(a.note_id.cmp(&b.note_id))
    });
    p.next_note_id = next;
    Ok(json!({"added":added,"removed":removed}))
}

// MCP uses project beats, while clip sources use local beats (including trim offset).
fn clip_midi_edit(p: &mut Project, track_id: &str, q: &Value, range: bool) -> Res<Value> {
    let t = p.track_mut(track_id)?;
    let bounds = if range {
        let start = quantize(number(q, "start", "invalid_range")?);
        let end = quantize(number(q, "end", "invalid_range")?);
        if !(0. <= start && start < end && end <= 1e12) {
            return err("invalid_range");
        }
        Some((start, end))
    } else {
        None
    };
    let channel = t
        .sound_binding
        .as_ref()
        .map_or(0, |binding| binding.midi_channel);
    let incoming = midi::parse_pitch_bends(&q["pitch_bend"], channel, midi::MAX_PITCH_BEND_EDIT)?;
    let clip_id = q["clip_id"].as_str();
    let covers = |clip: &Clip| {
        let end = clip.start + clip.length;
        bounds.is_none_or(|(lo, hi)| lo >= clip.start && hi <= end)
            && incoming
                .iter()
                .all(|bend| bend.beat >= clip.start && bend.beat < end)
    };
    let index = if let Some(id) = clip_id {
        let index = t
            .clips
            .iter()
            .position(|clip| clip.clip_id == id)
            .ok_or("clip_missing")?;
        if !covers(&t.clips[index]) {
            return err("pitch_bend_outside_clip");
        }
        index
    } else {
        t.clips
            .iter()
            .rposition(covers)
            .ok_or("clip_target_required")?
    };
    let clip = &mut t.clips[index];
    let local = |beat| beat - clip.start + clip.source_offset;
    let mut request = q.clone();
    let range_bounds = bounds.map(|(lo, hi)| (local(lo), local(hi)));
    if let Some((lo, hi)) = range_bounds {
        request["start"] = json!(lo);
        request["end"] = json!(hi);
    }
    for (key, time_field) in [
        ("notes", "start"),
        ("cc", "beat"),
        ("control_changes", "beat"),
    ] {
        if let Some(events) = request.get_mut(key).and_then(Value::as_array_mut) {
            for event in events {
                if let Some(beat) = event[time_field].as_f64() {
                    if beat < clip.start || beat >= clip.start + clip.length {
                        return err("midi_event_outside_clip");
                    }
                    event[time_field] = json!(local(beat));
                }
            }
        }
    }
    let incoming = incoming
        .into_iter()
        .map(|bend| PitchBendEvent {
            beat: local(bend.beat),
            ..bend
        })
        .collect();
    midi::replace_pitch_bends(
        &mut clip.pitch_bend,
        incoming,
        range_bounds,
        midi::pitch_bend_channel(q)?,
    )?;
    request.as_object_mut().unwrap().remove("pitch_bend");
    if ["notes", "cc", "control_changes"]
        .iter()
        .any(|key| request.get(key).is_some())
    {
        edit_clip_source(p, track_id, index, &request, range)
    } else {
        Ok(json!({"clip_id":clip.clip_id}))
    }
}

fn edit_clip_source(
    p: &mut Project,
    track_id: &str,
    index: usize,
    q: &Value,
    range: bool,
) -> Res<Value> {
    let t = p.track_mut(track_id)?;
    let mut clips = std::mem::take(&mut t.clips);
    let clip = &mut clips[index];
    t.notes = std::mem::take(&mut clip.notes);
    t.cc = std::mem::take(&mut clip.cc);
    t.pitch_bend = std::mem::take(&mut clip.pitch_bend);
    let result = midi::edit(p, q, range);
    let t = p.track_mut(track_id)?;
    clip.notes = std::mem::take(&mut t.notes);
    clip.cc = std::mem::take(&mut t.cc);
    clip.pitch_bend = std::mem::take(&mut t.pitch_bend);
    let id = clip.clip_id.clone();
    t.clips = clips;
    let result = result?;
    Ok(
        json!({"clip_id":id,"added":result["added"],"updated":result["updated"],"removed":result["removed"]}),
    )
}

pub fn edit_midi(p: &mut Project, q: &Value, range: bool) -> Res<Value> {
    let track_id = string(q, "track_id")?;
    if q.get("pitch_bend").is_some() {
        if !p.track(track_id)?.clips.is_empty() {
            return clip_midi_edit(p, track_id, q, range || boolean(q, "range_replace", false)?);
        }
        if q["clip_id"].as_str().is_some_and(|id| id != "@legacy") {
            return err("clip_missing");
        }
    }
    midi::edit(p, q, range)
}

/// Run inside a cloned project; failures discard the entire user gesture.
pub fn gesture(p: &mut Project, track_id: &str, step: &Value) -> Res<Value> {
    let mut q = step.clone();
    if !q.is_object() {
        return err("invalid_edit_step");
    }
    if q["op"] == "replace_range_notes" {
        return replace_range_notes(p, track_id, &q);
    }
    if matches!(q["op"].as_str(), Some("clip_velocity" | "clip_note_patch")) {
        return patch_notes(p.track_mut(track_id)?, &q, q["op"] == "clip_note_patch");
    }
    q["track_id"] = json!(track_id);
    if q["op"] == "midi_range_edit" {
        return edit_midi(p, &q, true);
    }
    let migrated = if q["clip_id"] == "@legacy" {
        materialize_legacy(p.track_mut(track_id)?)
    } else {
        None
    };
    if let Some(id) = &migrated {
        q["clip_id"] = json!(id);
    }
    let mut result = match string(&q, "op")? {
        "clip_create" | "clip_place" => edit(p, &q),
        "track_copy" => {
            let mut t = p.track(track_id)?.clone();
            t.track_id = format!("trk-{}", p.next_track_seq);
            p.next_track_seq = p.next_track_seq.checked_add(1).ok_or("invalid_track_id")?;
            t.name = format!("{} 副本", t.name);
            for c in &mut t.clips {
                c.clip_id = format!("clip-{}", crate::state::unique());
            }
            for n in t
                .notes
                .iter_mut()
                .chain(t.clips.iter_mut().flat_map(|c| &mut c.notes))
            {
                n.note_id = p.next_note_id;
                p.next_note_id = p.next_note_id.checked_add(1).ok_or("invalid_notes")?;
            }
            for r in &mut t.audio_regions {
                r.region_id = format!("region-{}", p.next_region_seq);
                p.next_region_seq += 1;
            }
            let id = t.track_id.clone();
            p.tracks.push(t);
            Ok(json!({"new_track_id":id}))
        }
        "track_delete" | "track_reorder" => {
            let index = p
                .tracks
                .iter()
                .position(|t| t.track_id == track_id)
                .ok_or("track_missing")?;
            let target = if q["op"] == "track_reorder" {
                Some(integer(
                    &q,
                    "index",
                    (p.tracks.len() - 1) as u64,
                    "invalid_track_index",
                )? as usize)
            } else {
                None
            };
            let t = p.tracks.remove(index);
            if let Some(i) = target {
                p.tracks.insert(i, t);
            }
            Ok(json!({}))
        }
        "clip_transfer" => {
            let destination = string(&q, "destination_track_id")?;
            let dst = p.track(destination)?;
            if dst.kind != "midi" || dst.track_id == track_id {
                return err("invalid_clip_destination");
            }
            // Convert existing loose events before adding a second source.
            if !dst.notes.is_empty() || !dst.cc.is_empty() || !dst.pitch_bend.is_empty() {
                edit(
                    p,
                    &json!({"op":"clip_create","track_id":destination,"start":0,"length":1}),
                )?;
                p.track_mut(destination)?.clips.pop();
            }
            let t = p.track_mut(track_id)?;
            let i = t
                .clips
                .iter()
                .position(|c| Some(c.clip_id.as_str()) == q["clip_id"].as_str())
                .ok_or("clip_missing")?;
            let mut c = t.clips.remove(i);
            c.start = optional_num(&q, "start", c.start, "invalid_clip")?;
            let id = c.clip_id.clone();
            p.track_mut(destination)?.clips.push(c);
            Ok(json!({"clip_id":id}))
        }
        "track_rename" => {
            let name = string(&q, "name")?.trim();
            if name.is_empty() || name.len() > 512 {
                return err("invalid_track_name");
            }
            p.track_mut(track_id)?.name = name.into();
            Ok(json!({}))
        }
        "audio_delete" => {
            let id = string(&q, "region_id")?;
            let regions = &mut p.track_mut(track_id)?.audio_regions;
            let index = regions
                .iter()
                .position(|r| r.region_id == id)
                .ok_or("region_missing")?;
            regions.remove(index);
            Ok(json!({}))
        }
        "audio_copy" | "audio_split" => {
            let id = string(&q, "region_id")?;
            let position = integer(&q, "position_samples", 1 << 53, "invalid_audio_position")?;
            let new_id = format!("region-{}", p.next_region_seq);
            let regions = &mut p.track_mut(track_id)?.audio_regions;
            let original = regions
                .iter_mut()
                .find(|r| r.region_id == id)
                .ok_or("region_missing")?;
            let mut other = original.clone();
            other.region_id = new_id;
            other.position_samples = position;
            if q["op"] == "audio_split" {
                let offset = position
                    .checked_sub(original.position_samples)
                    .filter(|&n| n > 0 && n < original.length_samples)
                    .ok_or("invalid_audio_position")?;
                original.length_samples = offset;
                other.offset_samples += offset;
                other.length_samples -= offset;
            }
            let result = other.public();
            regions.push(other);
            p.next_region_seq += 1;
            Ok(result)
        }
        "audio_place" => {
            let destination = q["destination_track_id"].as_str().unwrap_or(track_id);
            if p.track(destination)?.kind != "audio" {
                return err("track_missing");
            }
            let regions = &mut p.track_mut(track_id)?.audio_regions;
            let index = regions
                .iter()
                .position(|r| Some(r.region_id.as_str()) == q["region_id"].as_str())
                .ok_or("region_missing")?;
            let mut region = regions.remove(index);
            region.position_samples = optional_int(
                &q,
                "position_samples",
                region.position_samples,
                1 << 53,
                "invalid_audio_position",
            )?;
            region.offset_samples = optional_int(
                &q,
                "offset_samples",
                region.offset_samples,
                1 << 53,
                "invalid_audio_offset",
            )?;
            region.length_samples = optional_int(
                &q,
                "length_samples",
                region.length_samples,
                1 << 53,
                "invalid_audio_length",
            )?;
            let result = region.public();
            let regions = &mut p.track_mut(destination)?.audio_regions;
            if destination == track_id {
                regions.insert(index, region);
            } else {
                regions.push(region);
            }
            Ok(result)
        }
        "clip_notes" => {
            let t = p.track_mut(track_id)?;
            let index = t
                .clips
                .iter()
                .position(|c| Some(c.clip_id.as_str()) == q["clip_id"].as_str())
                .ok_or("clip_missing")?;
            let mut result = edit_clip_source(p, track_id, index, &q, false)?;
            result.as_object_mut().unwrap().remove("clip_id");
            Ok(result)
        }
        "clip_copy" | "clip_split" | "clip_delete" => {
            let split = q["op"] == "clip_split";
            let mut next = p.next_note_id;
            let t = p.track_mut(track_id)?;
            let index = t
                .clips
                .iter()
                .position(|c| Some(c.clip_id.as_str()) == q["clip_id"].as_str())
                .ok_or("clip_missing")?;
            if q["op"] == "clip_delete" {
                t.clips.remove(index);
                return Ok(json!({}));
            }
            let mut other = t.clips[index].clone();
            let at = number(&q, "start", "invalid_clip")?;
            if split {
                let left = at - other.start;
                if !(0. < left && left < other.length) {
                    return err("invalid_split");
                }
                other.source_offset += left;
                other.length -= left;
                t.clips[index].length = left;
            }
            other.start = at;
            other.clip_id = format!("clip-{}", crate::state::unique());
            for n in &mut other.notes {
                n.note_id = next;
                next = next.checked_add(1).ok_or("invalid_notes")?;
            }
            let id = other.clip_id.clone();
            t.clips.insert(index + 1, other);
            p.next_note_id = next;
            Ok(json!({"clip_id":id}))
        }
        _ => err("invalid_edit_step"),
    }?;
    if let Some(id) = migrated {
        if result.get("clip_id").is_none() {
            result["clip_id"] = json!(id);
        }
    }
    Ok(result)
}
