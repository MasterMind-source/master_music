use super::*;
fn time(q: &Value, key: &str, code: &str) -> Res<f64> {
    let v = number(q, key, code)?;
    if !(0. ..=1e12).contains(&v) {
        return err(code);
    }
    Ok(quantize(v))
}
pub fn query(t: &Track) -> Value {
    json!({"notes":t.notes,"cc":t.cc})
}
pub fn edit(p: &mut Project, q: &Value, range: bool) -> Res<Value> {
    let id = string(q, "track_id")?;
    let t = p.track(id)?;
    if t.kind != "midi" {
        return err("track_missing");
    }
    if !t.clips.is_empty() {
        return err("clip_target_required");
    }
    let ch = t.sound_binding.as_ref().map_or(0, |b| b.midi_channel);
    let range = range || boolean(q, "range_replace", false)?;
    let (start, end) = if range {
        let a = time(q, "start", "invalid_range")?;
        let b = time(q, "end", "invalid_range")?;
        if b <= a {
            return err("invalid_range");
        }
        (a, b)
    } else {
        (0., 0.)
    };
    let notes = q
        .get("notes")
        .map(|v| v.as_array().ok_or("invalid_notes".to_string()))
        .transpose()?;
    let ccs = q
        .get("cc")
        .or_else(|| q.get("control_changes"))
        .map(|v| v.as_array().ok_or("invalid_cc".to_string()))
        .transpose()?;
    let mut parsed = vec![];
    if let Some(ns) = notes {
        for n in ns {
            if !n.is_object() {
                return err("invalid_notes");
            }
            let action = match n.get("action") {
                None => "add",
                Some(v) => v.as_str().ok_or("invalid_note_action")?,
            };
            if !matches!(action, "add" | "update" | "delete") || (range && action != "add") {
                return err("invalid_note_action");
            }
            let nid = if n.get("note_id").is_some() {
                Some(integer(n, "note_id", u32::MAX as u64, "invalid_note_id")?)
            } else {
                None
            };
            if action != "add" && nid.is_none() {
                return err("note_id_required");
            }
            if action != "add" && !t.notes.iter().any(|v| Some(v.note_id) == nid) {
                return err("note_missing");
            }
            if action == "delete" {
                parsed.push((
                    action,
                    Note {
                        note_id: nid.unwrap(),
                        pitch: 0,
                        start: 0.,
                        length: 1.,
                        velocity: 0,
                        channel: 0,
                    },
                ));
                continue;
            }
            let default_channel = if action == "update" {
                t.notes
                    .iter()
                    .find(|v| Some(v.note_id) == nid)
                    .unwrap()
                    .channel
            } else {
                ch
            };
            let note = Note {
                note_id: nid.unwrap_or(0),
                pitch: integer(n, "pitch", 127, "invalid_pitch")? as u8,
                start: time(n, "start", "invalid_note_time")?,
                length: time(n, "length", "invalid_note_time")?,
                velocity: integer(n, "velocity", 127, "invalid_velocity")? as u8,
                channel: optional_int(n, "channel", default_channel as u64, 15, "invalid_channel")?
                    as u8,
            };
            if note.length <= 0. {
                return err("invalid_note_time");
            }
            if range && (note.start < start || note.start + note.length > end) {
                return err("note_outside_range");
            }
            parsed.push((action, note));
        }
    }
    let mut new_cc = vec![];
    if let Some(cs) = ccs {
        for c in cs {
            if !c.is_object() {
                return err("invalid_cc");
            }
            let beat = time(
                c,
                if c.get("beat").is_some() {
                    "beat"
                } else {
                    "start"
                },
                "invalid_cc",
            )?;
            if range && (beat < start || beat >= end) {
                return err("invalid_cc_outside_range");
            }
            new_cc.push(Cc {
                controller: integer(c, "controller", 127, "invalid_cc")? as u8,
                channel: optional_int(c, "channel", ch as u64, 15, "invalid_cc")? as u8,
                beat,
                value: integer(c, "value", 127, "invalid_cc")? as u8,
            });
        }
    }
    let mut seq = p.next_note_id;
    let t = p.track_mut(id)?;
    let mut removed = 0;
    let mut added = 0;
    let mut updated = 0;
    if range && notes.is_some() {
        let len = t.notes.len();
        t.notes
            .retain(|n| !(n.start >= start && n.start + n.length <= end));
        removed = len - t.notes.len();
    }
    if range && ccs.is_some() {
        t.cc.retain(|c| c.beat < start || c.beat >= end);
    }
    for (action, mut n) in parsed {
        match action {
            "delete" => {
                t.notes.retain(|v| v.note_id != n.note_id);
                removed += 1;
            }
            "update" => {
                let id = n.note_id;
                let target = t
                    .notes
                    .iter_mut()
                    .find(|v| v.note_id == id)
                    .ok_or("note_missing")?;
                *target = n;
                updated += 1;
            }
            _ => {
                if range
                    && t.notes.iter().any(|v| {
                        v.pitch == n.pitch
                            && v.channel == n.channel
                            && v.start < n.start + n.length
                            && v.start + v.length > n.start
                    })
                {
                    continue;
                }
                n.note_id = seq;
                seq += 1;
                t.notes.push(n);
                added += 1;
            }
        }
    }
    for c in new_cc {
        t.cc.retain(|v| {
            !(v.controller == c.controller && v.channel == c.channel && v.beat == c.beat)
        });
        t.cc.push(c);
    }
    t.notes.sort_by(|a, b| {
        a.start
            .total_cmp(&b.start)
            .then(a.pitch.cmp(&b.pitch))
            .then(a.note_id.cmp(&b.note_id))
    });
    t.cc.sort_by(|a, b| {
        (a.controller, a.channel)
            .cmp(&(b.controller, b.channel))
            .then(a.beat.total_cmp(&b.beat))
    });
    let out = json!({"added":added,"removed":removed,"updated":updated,"notes":t.notes,"cc":t.cc});
    p.next_note_id = seq;
    Ok(out)
}
