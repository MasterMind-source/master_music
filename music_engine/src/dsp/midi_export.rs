//! Minimal deterministic SMF Format 1 writer. No runtime MIDI dependencies.
use crate::{model::*, sound::Catalog, state};
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::Path};
const PPQ: f64 = 480.;
const MAX_EVENTS: usize = 1024 * 1024;
type Event = (u32, u8, Vec<u8>);
fn tick(beat: f64) -> Res<u32> {
    let n = (beat * PPQ).round();
    if !n.is_finite() || !(0. ..=0x0fff_ffff as f64).contains(&n) {
        return err("invalid_midi_range");
    }
    Ok(n as u32)
}
fn vlq(mut v: u32, out: &mut Vec<u8>) {
    let mut b = [0; 4];
    let mut i = 3;
    b[i] = (v & 127) as u8;
    while {
        v >>= 7;
        v != 0
    } {
        i -= 1;
        b[i] = ((v & 127) | 128) as u8;
    }
    out.extend_from_slice(&b[i..]);
}
fn meta(kind: u8, data: &[u8]) -> Vec<u8> {
    let mut v = vec![0xff, kind];
    vlq(data.len() as u32, &mut v);
    v.extend_from_slice(data);
    v
}
fn track(mut events: Vec<Event>) -> Res<Vec<u8>> {
    events.sort_by_key(|e| (e.0, e.1));
    let mut data = vec![];
    let mut last = 0;
    for (at, _, bytes) in events {
        vlq(at - last, &mut data);
        data.extend(bytes);
        last = at;
    }
    data.extend([0, 0xff, 0x2f, 0]);
    let mut out = b"MTrk".to_vec();
    out.extend(
        u32::try_from(data.len())
            .map_err(|_| "midi_export_failed")?
            .to_be_bytes(),
    );
    out.extend(data);
    Ok(out)
}
pub fn encode(p: &Project, c: &Catalog) -> Res<Vec<u8>> {
    p.validate()?;
    let expanded = crate::model::clips::playback(p);
    let p = &*expanded;
    let midi: Vec<_> = p.tracks.iter().filter(|t| t.kind == "midi").collect();
    let count = u16::try_from(midi.len() + 1).map_err(|_| "midi_export_failed")?;
    let mut event_budget = MAX_EVENTS;
    for t in &midi {
        let mut count = t.notes.len().saturating_mul(2) + t.cc.len() + 49;
        for lane in t.automation.iter().filter(|a| a.parameter == "cc") {
            count = count.saturating_add(lane.cc_event_bound());
        }
        event_budget = event_budget
            .checked_sub(count)
            .ok_or("midi_budget_exceeded")?;
    }
    event_budget = event_budget
        .checked_sub(p.timeline.meter_map.len().max(1) + 2)
        .ok_or("midi_budget_exceeded")?;
    let mut out = b"MThd\0\0\0\x06\0\x01".to_vec();
    out.extend(count.to_be_bytes());
    out.extend(480u16.to_be_bytes());
    let mut conductor = vec![(0, 0, meta(3, b"Conductor"))];
    let mut beats = vec![0.];
    for (i, point) in p.timeline.tempo_map.iter().enumerate() {
        event_budget = event_budget.checked_sub(1).ok_or("midi_budget_exceeded")?;
        beats.push(point.beat);
        if point.curve == "linear" {
            if let Some(next) = p.timeline.tempo_map.get(i + 1) {
                let n = ((next.beat - point.beat) * 8.).ceil() as usize;
                if n > 1_000_000 {
                    return err("invalid_midi_range");
                }
                event_budget = event_budget
                    .checked_sub(n.saturating_sub(1))
                    .ok_or("midi_budget_exceeded")?;
                beats.extend((1..n).map(|j| point.beat + j as f64 / 8.));
            }
        }
    }
    if beats.len().saturating_mul(p.timeline.tempo_map.len()) > 128 * MAX_EVENTS {
        return err("midi_budget_exceeded");
    }
    beats.sort_by(f64::total_cmp);
    beats.dedup();
    for beat in beats {
        let us = (60_000_000. / p.timeline.bpm_at(beat)).round();
        if !(1. ..=0xffffff as f64).contains(&us) {
            return err("invalid_midi_tempo");
        }
        let b = (us as u32).to_be_bytes();
        conductor.push((tick(beat)?, 0, meta(0x51, &b[1..])));
    }
    if p.timeline.meter_map.is_empty() {
        conductor.push((
            0,
            0,
            meta(
                0x58,
                &[
                    p.timeline.numerator as u8,
                    p.timeline.denominator.trailing_zeros() as u8,
                    24,
                    8,
                ],
            ),
        ));
    } else {
        for m in &p.timeline.meter_map {
            conductor.push((
                tick(m.beat)?,
                0,
                meta(
                    0x58,
                    &[
                        m.numerator as u8,
                        m.denominator.trailing_zeros() as u8,
                        24,
                        8,
                    ],
                ),
            ));
        }
    }
    out.extend(track(conductor)?);
    for t in midi {
        let mut events = vec![(0, 0, meta(3, t.name.as_bytes()))];
        if let Some(b) = &t.sound_binding {
            if let Some((bank, program)) =
                c.resolve(&b.sound_id, &b.preset_id, false)?.midi_program()
            {
                let channels: BTreeSet<_> = t
                    .notes
                    .iter()
                    .map(|n| n.channel)
                    .chain(t.cc.iter().map(|n| n.channel))
                    .chain(
                        t.automation
                            .iter()
                            .filter(|a| a.parameter == "cc")
                            .map(|a| a.channel),
                    )
                    .chain(std::iter::once(b.midi_channel))
                    .collect();
                for ch in channels {
                    events.push((0, 1, vec![0xb0 | ch, 0, (bank >> 7) as u8]));
                    events.push((0, 1, vec![0xb0 | ch, 32, (bank & 127) as u8]));
                    events.push((0, 2, vec![0xc0 | ch, program]));
                }
            }
        } else if !t.notes.is_empty() {
            return err("instrument_missing");
        }
        for n in &t.notes {
            let on = tick(n.start)?;
            let off = tick(n.start + n.length)?;
            if off <= on {
                return err("invalid_midi_note_length");
            }
            events.push((on, 5, vec![0x90 | n.channel, n.pitch, n.velocity]));
            events.push((off, 3, vec![0x80 | n.channel, n.pitch, 0]));
        }
        for cc in &t.cc {
            events.push((
                tick(cc.beat)?,
                if matches!(cc.controller, 0 | 32) {
                    1
                } else {
                    4
                },
                vec![0xb0 | cc.channel, cc.controller, cc.value],
            ));
        }
        for a in t.automation.iter().filter(|a| a.parameter == "cc") {
            for (beat, v) in a.cc_events(f64::INFINITY) {
                events.push((
                    tick(beat)?,
                    if matches!(a.controller, Some(0 | 32)) {
                        1
                    } else {
                        4
                    },
                    vec![0xb0 | a.channel, a.controller.unwrap(), v],
                ));
            }
        }
        out.extend(track(events)?);
    }
    Ok(out)
}
pub fn export(p: &Project, c: &Catalog, path: &Path) -> Res<Value> {
    let target = c.artifact(path, false)?;
    let bytes = encode(p, c)?;
    target.write_bytes(&bytes)?;
    Ok(
        json!({"artifact":state::artifact(path),"format":1,"ppq":480,"tracks":p.tracks.iter().filter(|t|t.kind=="midi").count()+1,"bytes":bytes.len()}),
    )
}
