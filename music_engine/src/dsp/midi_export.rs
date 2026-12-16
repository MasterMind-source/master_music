//! Minimal deterministic SMF Format 1 writer. No runtime MIDI dependencies.
use crate::{model::*, sound::Catalog, state};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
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
fn track(mut events: Vec<Event>, end: Option<u32>) -> Res<Vec<u8>> {
    events.sort_by_key(|e| (e.0, e.1));
    let mut data = vec![];
    let mut last = 0;
    for (at, _, bytes) in events {
        vlq(at - last, &mut data);
        data.extend(bytes);
        last = at;
    }
    vlq(end.unwrap_or(last).saturating_sub(last), &mut data);
    data.extend([0xff, 0x2f, 0]);
    let mut out = b"MTrk".to_vec();
    out.extend(
        u32::try_from(data.len())
            .map_err(|_| "midi_export_failed")?
            .to_be_bytes(),
    );
    out.extend(data);
    Ok(out)
}
// Format 1 tracks share channel state on a MIDI port. Keep each source
// channel independent, retaining its number where possible and 9 for drums.
fn route_channels(ports: &mut Vec<u16>, channels: &BTreeSet<u8>) -> Res<(u8, [u8; 16])> {
    let mask = channels.iter().fold(0u16, |bits, &ch| bits | (1 << ch));
    let drums = 1u16 << 9;
    let port = ports
        .iter()
        .position(|used| {
            used & mask & drums == 0
                && (!used & !drums).count_ones() >= (mask & !drums).count_ones()
        })
        .unwrap_or(ports.len());
    if port > 127 {
        return err("midi_port_limit_exceeded");
    }
    if port == ports.len() {
        ports.push(0);
    }
    let used = &mut ports[port];
    let conflicts = *used & mask;
    *used |= mask;
    let mut mapping = std::array::from_fn(|i| i as u8);
    for &ch in channels {
        if conflicts & (1 << ch) != 0 {
            let dst = (!*used & !drums).trailing_zeros() as u8;
            mapping[ch as usize] = dst;
            *used |= 1 << dst;
        }
    }
    Ok((port as u8, mapping))
}
pub fn encode(p: &Project, c: &Catalog) -> Res<Vec<u8>> {
    p.validate()?;
    encode_project(&crate::model::clips::playback(p), c, None)
}

fn included(t: &Track, c: &Catalog) -> bool {
    t.kind == "midi" && !(t.mix.mute && t.sound_binding.as_ref().is_some_and(|b| !c.available(b)))
}
fn encode_project(p: &Project, c: &Catalog, end: Option<u32>) -> Res<Vec<u8>> {
    let midi: Vec<_> = p.tracks.iter().filter(|t| included(t, c)).collect();
    let count = u16::try_from(midi.len() + 1).map_err(|_| "midi_export_failed")?;
    let mut event_budget = MAX_EVENTS;
    for t in &midi {
        let mut count = t.notes.len().saturating_mul(2) + t.cc.len() + t.pitch_bend.len() + 50;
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
    out.extend(track(conductor, end)?);
    let mut ports = vec![];
    for t in midi {
        let mut events = vec![(0, 0, meta(3, t.name.as_bytes()))];
        let mut channels: BTreeSet<_> = t
            .notes
            .iter()
            .map(|n| n.channel)
            .chain(t.cc.iter().map(|c| c.channel))
            .chain(t.pitch_bend.iter().map(|bend| bend.channel))
            .chain(
                t.automation
                    .iter()
                    .filter(|a| a.parameter == "cc")
                    .map(|a| a.channel),
            )
            .collect();
        if channels.is_empty() {
            if let Some(b) = &t.sound_binding {
                channels.insert(b.midi_channel);
            }
        }
        let (port, mapping) = route_channels(&mut ports, &channels)?;
        if port != 0 {
            events.push((0, 0, meta(0x21, &[port])));
        }
        if let Some(b) = &t.sound_binding {
            if let Some((bank, program)) = c.resolve_bound(b)?.midi_program() {
                for ch in channels.iter().map(|ch| mapping[*ch as usize]) {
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
            events.push((
                on,
                5,
                vec![0x90 | mapping[n.channel as usize], n.pitch, n.velocity],
            ));
            events.push((off, 3, vec![0x80 | mapping[n.channel as usize], n.pitch, 0]));
        }
        let mut bends = t.pitch_bend.iter().collect::<Vec<_>>();
        bends.sort_by(|a, b| a.beat.total_cmp(&b.beat));
        for bend in bends {
            let raw = bend.raw();
            events.push((
                tick(bend.beat)?,
                4,
                vec![
                    0xe0 | mapping[bend.channel as usize],
                    (raw & 0x7f) as u8,
                    (raw >> 7) as u8,
                ],
            ));
        }
        for cc in &t.cc {
            events.push((
                tick(cc.beat)?,
                if matches!(cc.controller, 0 | 32) {
                    1
                } else {
                    4
                },
                vec![0xb0 | mapping[cc.channel as usize], cc.controller, cc.value],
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
                    vec![0xb0 | mapping[a.channel as usize], a.controller.unwrap(), v],
                ));
            }
        }
        out.extend(track(events, end)?);
    }
    Ok(out)
}
fn crop_timeline(timeline: &mut Timeline, start: f64, end: f64) {
    let bpm_start = timeline.bpm_at(start);
    let bpm_end = timeline.bpm_at(end);
    let active_tempo = timeline
        .tempo_map
        .iter()
        .rfind(|p| p.beat <= start)
        .cloned();
    timeline.bpm = bpm_start;
    timeline.tempo_map.retain_mut(|point| {
        let include = point.beat > start && point.beat < end;
        point.beat -= start;
        include
    });
    if let Some(mut active) = active_tempo {
        active.beat = 0.;
        active.bpm = bpm_start;
        timeline.tempo_map.insert(0, active);
        if let Some(last) = timeline
            .tempo_map
            .last()
            .filter(|p| p.curve == "linear" && p.bpm != bpm_end)
        {
            let mut boundary = last.clone();
            boundary.beat = end - start;
            boundary.bpm = bpm_end;
            boundary.curve = "step".into();
            timeline.tempo_map.push(boundary);
        }
    }
    let active_meter = timeline
        .meter_map
        .iter()
        .rfind(|p| p.beat <= start)
        .cloned();
    timeline.meter_map.retain_mut(|point| {
        let include = point.beat > start && point.beat < end;
        point.beat -= start;
        include
    });
    if let Some(mut active) = active_meter {
        timeline.numerator = active.numerator;
        timeline.denominator = active.denominator;
        active.beat = 0.;
        timeline.meter_map.insert(0, active);
    }
}

fn crop_cc(track: &mut Track, start: f64, end: f64) {
    for lane in track
        .automation
        .drain(..)
        .filter(|lane| lane.parameter == "cc")
    {
        track
            .cc
            .extend(lane.cc_events(end).into_iter().map(|(beat, value)| Cc {
                beat,
                value,
                channel: lane.channel,
                controller: lane.controller.unwrap(),
            }));
    }
    track.cc.sort_by(|a, b| a.beat.total_cmp(&b.beat));
    let mut initial = BTreeMap::new();
    let mut held_pedals = BTreeSet::new();
    for cc in track.cc.iter().take_while(|cc| cc.beat < end) {
        let key = (cc.channel, cc.controller);
        if cc.beat < start && cc.controller < 120 {
            initial.insert(
                key,
                Cc {
                    beat: 0.,
                    ..cc.clone()
                },
            );
        } else if cc.beat == start {
            initial.remove(&key);
        }
        if matches!(cc.controller, 64 | 66 | 69) {
            if cc.value >= 64 {
                held_pedals.insert(key);
            } else {
                held_pedals.remove(&key);
            }
        }
    }
    let range = start..end;
    track.cc.retain_mut(|cc| {
        let include = range.contains(&cc.beat);
        cc.beat -= start;
        include
    });
    track.cc.splice(..0, initial.into_values());
    track
        .cc
        .extend(held_pedals.into_iter().map(|(channel, controller)| Cc {
            beat: end - start,
            channel,
            controller,
            value: 0,
        }));
}

fn encode_range(p: &Project, c: &Catalog, start: f64, end: f64) -> Res<Vec<u8>> {
    if !start.is_finite() || start < 0. || !end.is_finite() || end <= start {
        return err("invalid_midi_range");
    }
    let end_tick = tick(end - start)?;
    if end_tick == 0 {
        return err("invalid_midi_range");
    }
    p.validate()?;
    let mut selection = crate::model::clips::playback(p).into_owned();
    let budget = selection
        .tracks
        .iter()
        .filter(|t| t.kind == "midi")
        .fold(0usize, |count, t| {
            t.automation
                .iter()
                .filter(|lane| lane.parameter == "cc")
                .fold(
                    count.saturating_add(t.cc.len() + t.pitch_bend.len()),
                    |n, lane| n.saturating_add(lane.cc_event_bound()),
                )
        });
    if budget > MAX_EVENTS {
        return err("midi_budget_exceeded");
    }
    crop_timeline(&mut selection.timeline, start, end);
    for t in selection.tracks.iter_mut().filter(|t| t.kind == "midi") {
        t.notes.retain_mut(|note| {
            let on = note.start.max(start) - start;
            let off = (note.start + note.length).min(end) - start;
            note.start = on;
            note.length = off - on;
            off > on && (off * PPQ).round() > (on * PPQ).round()
        });
        crop_cc(t, start, end);
        t.pitch_bend.sort_by(|a, b| a.beat.total_cmp(&b.beat));
        let mut initial = [None; 16];
        let mut final_values = [0; 16];
        t.pitch_bend.retain_mut(|bend| {
            let channel = bend.channel as usize;
            if bend.beat >= end {
                return false;
            }
            final_values[channel] = bend.value;
            if bend.beat < start {
                initial[channel] = Some(PitchBendEvent { beat: 0., ..*bend });
                return false;
            }
            if bend.beat == start {
                initial[channel] = None;
            }
            bend.beat -= start;
            true
        });
        t.pitch_bend.splice(..0, initial.into_iter().flatten());
        t.pitch_bend.extend(
            final_values
                .into_iter()
                .enumerate()
                .filter_map(|(channel, value)| {
                    (value != 0).then_some(PitchBendEvent {
                        beat: end - start,
                        value: 0,
                        channel: channel as u8,
                    })
                }),
        );
    }
    encode_project(&selection, c, Some(end_tick))
}

pub fn export(
    p: &Project,
    c: &Catalog,
    path: &Path,
    range: Option<(f64, f64)>,
    cancel: Option<&Path>,
) -> Res<Value> {
    if cancel.is_some_and(Path::exists) {
        return err("render_cancelled");
    }
    let target = c.artifact(path, false)?;
    let bytes = match range {
        Some((start, end)) => encode_range(p, c, start, end)?,
        None => encode(p, c)?,
    };
    if cancel.is_some_and(Path::exists) {
        return err("render_cancelled");
    }
    target.write_bytes(&bytes)?;
    Ok(
        json!({"artifact":state::artifact(path),"format":1,"ppq":480,"tracks":p.tracks.iter().filter(|t|included(t,c)).count()+1,"bytes":bytes.len()}),
    )
}
