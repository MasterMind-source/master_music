use super::*;

pub const MAX_PITCH_BENDS: usize = 1_048_576;
pub const MAX_PITCH_BEND_EDIT: usize = 8192;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PitchBendEvent {
    pub beat: f64,
    pub value: i16,
    pub channel: u8,
}

impl PitchBendEvent {
    pub fn raw(self) -> u16 {
        (self.value as i32 + 8192) as u16
    }
}

pub fn validate_pitch_bends(project: &Project) -> Res<()> {
    let mut budget = MAX_PITCH_BENDS;
    for track in &project.tracks {
        for events in std::iter::once(&track.pitch_bend)
            .chain(track.clips.iter().map(|clip| &clip.pitch_bend))
        {
            budget = budget
                .checked_sub(events.len())
                .ok_or("pitch_bend_budget_exceeded")?;
            if events.iter().any(|event| {
                !event.beat.is_finite()
                    || event.beat < 0.
                    || !(-8192..=8191).contains(&event.value)
                    || event.channel > 15
            }) {
                return err("invalid_pitch_bend");
            }
        }
    }
    Ok(())
}

pub fn parse_pitch_bends(input: &Value, channel: u8, limit: usize) -> Res<Vec<PitchBendEvent>> {
    input
        .as_array()
        .filter(|events| events.len() <= limit)
        .ok_or("invalid_pitch_bend")?
        .iter()
        .map(|input| {
            let value = number(input, "value", "invalid_pitch_bend")?;
            if !(-8192. ..=8191.).contains(&value) || value.fract() != 0. {
                return err("invalid_pitch_bend");
            }
            Ok(PitchBendEvent {
                beat: time(input, "beat", "invalid_pitch_bend")?,
                value: value as i16,
                channel: optional_int(input, "channel", channel.into(), 15, "invalid_pitch_bend")?
                    as u8,
            })
        })
        .collect()
}

pub fn pitch_bend_channel(q: &Value) -> Res<Option<u8>> {
    q.get("pitch_bend_channel")
        .map(|_| {
            integer(q, "pitch_bend_channel", 15, "invalid_pitch_bend_channel")
                .map(|channel| channel as u8)
        })
        .transpose()
}

pub fn replace_pitch_bends(
    events: &mut Vec<PitchBendEvent>,
    incoming: Vec<PitchBendEvent>,
    range: Option<(f64, f64)>,
    channel: Option<u8>,
) -> Res<()> {
    if channel.is_some_and(|channel| incoming.iter().any(|event| event.channel != channel)) {
        return err("invalid_pitch_bend_channel");
    }
    if let Some((start, end)) = range {
        if incoming
            .iter()
            .any(|event| event.beat < start || event.beat >= end)
        {
            return err("pitch_bend_outside_range");
        }
        events.retain(|event| {
            event.beat < start
                || event.beat >= end
                || channel.is_some_and(|channel| channel != event.channel)
        });
    }
    let key = |event: &PitchBendEvent| ((event.beat + 0.).to_bits(), event.channel);
    let mut keys = std::collections::HashSet::new();
    let incoming = incoming
        .into_iter()
        .rev()
        .filter(|event| keys.insert(key(event)))
        .collect::<Vec<_>>();
    events.retain(|event| !keys.contains(&key(event)));
    events.extend(incoming.into_iter().rev());
    events.sort_by(|a, b| a.beat.total_cmp(&b.beat).then(a.channel.cmp(&b.channel)));
    Ok(())
}
fn time(q: &Value, key: &str, code: &str) -> Res<f64> {
    let v = number(q, key, code)?;
    if !(0. ..=1e12).contains(&v) {
        return err(code);
    }
    Ok(quantize(v))
}
pub fn query(t: &Track) -> Value {
    json!({"notes":t.notes,"cc":t.cc,"pitch_bend":t.pitch_bend})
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
    let bends = q
        .get("pitch_bend")
        .map(|input| parse_pitch_bends(input, ch, MAX_PITCH_BEND_EDIT))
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
    if let Some(bends) = bends {
        replace_pitch_bends(
            &mut t.pitch_bend,
            bends,
            range.then_some((start, end)),
            pitch_bend_channel(q)?,
        )?;
    }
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
    let out = json!({"added":added,"removed":removed,"updated":updated,"notes":t.notes,"cc":t.cc,"pitch_bend":t.pitch_bend});
    p.next_note_id = seq;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_bend_bounds_and_project_budget() {
        let mut project = Project {
            commit_identity: None,
            minimum_app_version: None,
            mix_buses: None,
            schema_version: "1.0".into(),
            session_id: "test".into(),
            name: "Test".into(),
            sample_rate: 48000,
            revision: 0,
            dirty: false,
            next_track_seq: 1,
            next_note_id: 0,
            next_region_seq: 0,
            timeline: Timeline::default(),
            master: Master::default(),
            tracks: vec![Track::new("lead".into(), "Lead".into(), "midi".into())],
        };
        let center = PitchBendEvent {
            beat: 0.,
            value: 0,
            channel: 0,
        };
        for event in [
            PitchBendEvent {
                beat: f64::NAN,
                ..center
            },
            PitchBendEvent {
                beat: f64::INFINITY,
                ..center
            },
            PitchBendEvent {
                beat: -1.,
                ..center
            },
            PitchBendEvent {
                value: -8193,
                ..center
            },
            PitchBendEvent {
                value: 8192,
                ..center
            },
            PitchBendEvent {
                channel: 16,
                ..center
            },
        ] {
            project.tracks[0].pitch_bend = vec![event];
            assert_eq!(project.validate(), err("invalid_pitch_bend"));
        }
        project.tracks[0].pitch_bend = vec![center; MAX_PITCH_BENDS + 1];
        assert_eq!(project.validate(), err("pitch_bend_budget_exceeded"));
        let oversized = json!(vec![center; MAX_PITCH_BEND_EDIT + 1]);
        assert!(parse_pitch_bends(&oversized, 0, MAX_PITCH_BEND_EDIT).is_err());
    }
}
