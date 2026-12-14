mod voice;

use super::{
    pool::{self, Asset, Key, RenderBudget, Resident},
    sample::{scale_frames, SampleSource},
};
use crate::model::*;
use oxisynth::MidiEvent;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Arc,
};
pub(crate) use voice::Envelope;
use voice::{Voice, MAX_VOICES};

#[derive(Clone, Copy, Debug, Default, serde::Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TriggerMode {
    #[default]
    Attack,
    Release,
}

#[derive(Clone, Copy, Debug, Default, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LoopMode {
    #[default]
    NoLoop,
    OneShot,
    LoopContinuous,
    LoopSustain,
}

#[derive(Clone, Copy, Debug, Default, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OffMode {
    #[default]
    Fast,
    Normal,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct SampleZone {
    pub sample: usize,
    pub lokey: u8,
    pub hikey: u8,
    pub lovel: u8,
    pub hivel: u8,
    pub pitch_keycenter: u8,
    pub tune_cents: f32,
    pub volume_db: f32,
    pub pan: f32,
    pub amp_veltrack: f32,
    pub rr_group: u32,
    pub seq_length: u16,
    pub seq_position: u16,
    pub trigger: TriggerMode,
    pub rt_decay: f32,
    pub loop_mode: LoopMode,
    // Half-open source frame interval. WavKit and SFZ loaders normalize here.
    pub loop_points: Option<(usize, usize)>,
    pub group: u32,
    pub off_by: u32,
    pub off_mode: OffMode,
    pub ampeg: Envelope,
    pub cutoff: Option<f32>,
    pub resonance: f32,
}

pub(crate) struct SamplerInstrument {
    pub zones: Vec<SampleZone>,
    pub(super) sources: Vec<SampleSource>,
}

pub(crate) type Event = (usize, u8, MidiEvent);

#[derive(Clone, Copy)]
struct Instance {
    id: u64,
    key: u8,
    velocity: u8,
    start: usize,
    physical_off: Option<usize>,
}

#[derive(Clone, Copy)]
struct Controls {
    sustain: bool,
    volume: u8,
    pan: u8,
    expression: u8,
}

impl Default for Controls {
    fn default() -> Self {
        Self {
            sustain: false,
            volume: 100,
            pan: 64,
            expression: 127,
        }
    }
}

fn bend_multiplier(bend: i16) -> f64 {
    2.0_f64.powf((f64::from(bend) / 8192.) * 2. / 12.)
}

#[derive(Clone, Copy)]
struct BendRamp {
    current: f64,
    target: f64,
    remaining: usize,
    step: f64,
}

impl Default for BendRamp {
    fn default() -> Self {
        Self {
            current: 1.,
            target: 1.,
            remaining: 0,
            step: 0.,
        }
    }
}

impl BendRamp {
    fn advance(&mut self, frames: usize) {
        if frames >= self.remaining {
            self.current = self.target;
            self.remaining = 0;
        } else {
            let next = self.current + self.step * frames as f64;
            self.current = next.clamp(self.current.min(self.target), self.current.max(self.target));
            self.remaining -= frames;
        }
    }
}

#[derive(Default)]
struct Channel {
    bend: BendRamp,
    controls: Controls,
    held: HashMap<u8, VecDeque<Instance>>,
    sustained: Vec<Instance>,
}

enum Action {
    Match(usize),
    Start(usize, u8, Instance, usize),
    Release(u64),
}

struct Triggers {
    channels: [Channel; 16],
    next_id: u64,
    // Implicit sequences are independent by key/velocity layer. Explicit
    // groups share a counter across their zones and are local to a channel.
    rr: HashMap<(u8, TriggerMode, Sequence), u16>,
    positions: HashMap<Sequence, u16>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Sequence {
    Explicit(u32),
    Layer(u8, u8, u8, u16),
}

impl Default for Triggers {
    fn default() -> Self {
        Self {
            channels: std::array::from_fn(|_| Channel::default()),
            next_id: 0,
            rr: HashMap::new(),
            positions: HashMap::new(),
        }
    }
}

struct Mapping {
    zones: Vec<SampleZone>,
    by_key: [Vec<usize>; 128],
}

impl Mapping {
    fn new(zones: Vec<SampleZone>) -> Self {
        let mut by_key: [Vec<usize>; 128] = std::array::from_fn(|_| vec![]);
        for (i, zone) in zones.iter().enumerate() {
            for key in zone.lokey..=zone.hikey {
                by_key[key as usize].push(i);
            }
        }
        Self { zones, by_key }
    }
}

impl Triggers {
    fn select(
        &mut self,
        mapping: &Mapping,
        channel: u8,
        note: Instance,
        trigger: TriggerMode,
        at: usize,
        act: &mut impl FnMut(Action) -> Res<()>,
    ) -> Res<()> {
        let candidates = &mapping.by_key[note.key as usize];
        act(Action::Match(candidates.len()))?;
        self.positions.clear();
        for &i in candidates {
            let zone = &mapping.zones[i];
            if zone.trigger != trigger || !(zone.lovel..=zone.hivel).contains(&note.velocity) {
                continue;
            }
            if zone.seq_length > 1 {
                let sequence = if zone.rr_group == 0 {
                    Sequence::Layer(note.key, zone.lovel, zone.hivel, zone.seq_length)
                } else {
                    Sequence::Explicit(zone.rr_group)
                };
                let position = self.positions.entry(sequence).or_insert_with(|| {
                    let next = self.rr.entry((channel, trigger, sequence)).or_default();
                    let pos = *next + 1;
                    *next = pos % zone.seq_length;
                    pos
                });
                if *position != zone.seq_position {
                    continue;
                }
            }
            act(Action::Start(i, channel, note, at - note.start))?;
        }
        Ok(())
    }

    fn release(
        &mut self,
        mapping: &Mapping,
        channel: u8,
        note: Instance,
        at: usize,
        act: &mut impl FnMut(Action) -> Res<()>,
    ) -> Res<()> {
        // rt_decay uses the logical release frame, including pedal hold.
        debug_assert!(note.physical_off.is_none_or(|off| off <= at));
        act(Action::Release(note.id))?;
        self.select(mapping, channel, note, TriggerMode::Release, at, act)
    }

    fn event(
        &mut self,
        mapping: &Mapping,
        event: MidiEvent,
        at: usize,
        mut act: impl FnMut(Action) -> Res<()>,
    ) -> Res<()> {
        match event {
            MidiEvent::NoteOn { channel, key, vel } if vel > 0 => {
                let note = Instance {
                    id: self.next_id,
                    key,
                    velocity: vel,
                    start: at,
                    physical_off: None,
                };
                self.next_id += 1;
                self.channels[channel as usize]
                    .held
                    .entry(key)
                    .or_default()
                    .push_back(note);
                self.select(mapping, channel, note, TriggerMode::Attack, at, &mut act)?;
            }
            MidiEvent::NoteOff { channel, key } | MidiEvent::NoteOn { channel, key, .. } => {
                let state = &mut self.channels[channel as usize];
                let Some(mut note) = state.held.get_mut(&key).and_then(VecDeque::pop_front) else {
                    return Ok(());
                };
                note.physical_off = Some(at);
                if state.controls.sustain {
                    state.sustained.push(note);
                } else {
                    self.release(mapping, channel, note, at, &mut act)?;
                }
            }
            MidiEvent::ControlChange {
                channel,
                ctrl,
                value,
            } => {
                let state = &mut self.channels[channel as usize];
                match ctrl {
                    7 => state.controls.volume = value,
                    10 => state.controls.pan = value,
                    11 => state.controls.expression = value,
                    64 => {
                        state.controls.sustain = value >= 64;
                        if value < 64 && !state.sustained.is_empty() {
                            for note in std::mem::take(&mut state.sustained) {
                                self.release(mapping, channel, note, at, &mut act)?;
                            }
                        }
                    }
                    123 => self.all_notes_off(mapping, channel, at, &mut act)?,
                    _ => {}
                }
            }
            MidiEvent::AllNotesOff { channel } => {
                self.all_notes_off(mapping, channel, at, &mut act)?;
            }
            _ => {}
        }
        Ok(())
    }
    fn all_notes_off(
        &mut self,
        mapping: &Mapping,
        channel: u8,
        at: usize,
        act: &mut impl FnMut(Action) -> Res<()>,
    ) -> Res<()> {
        let state = &mut self.channels[channel as usize];
        state.controls.sustain = false;
        let mut notes = std::mem::take(&mut state.sustained);
        notes.extend(state.held.drain().flat_map(|(_, queue)| queue));
        notes.sort_unstable_by_key(|note| note.id);
        for note in notes {
            self.release(mapping, channel, note, at, act)?;
        }

        Ok(())
    }
}

pub(crate) struct SamplerSynth {
    rate: u32,
    mapping: Mapping,
    samples: Vec<Option<Arc<Resident>>>,
    loop_points: Vec<Option<(usize, usize)>>,
    triggers: Triggers,
    voices: Vec<Voice>,
    tails: Vec<Voice>,
    frame: usize,
    max_bends: [f64; 16],
}

impl SamplerSynth {
    pub fn prepare(
        instrument: SamplerInstrument,
        rate: u32,
        events: &[Event],
        frames: usize,
        work: &mut usize,
        work_limit: usize,
        budget: &mut RenderBudget,
    ) -> Res<Self> {
        // Mirror playback's note pairing, sustain pedal, and all-notes-off
        // handling without scanning zones. Held notes default to the render end.
        let mut releases = vec![frames; events.len()];
        let mut notes = Triggers::default();
        let empty = Mapping::new(Vec::new());
        let events = events.iter().take_while(|e| e.0 < frames);
        let mut bent = [false; 16];
        for &(_, _, event) in events.clone() {
            if let MidiEvent::PitchBend { channel, value } = event {
                bent[channel as usize] |= value != 8192;
            }
        }
        let min_bend = bend_multiplier(-8192);
        let max_bend = bend_multiplier(8191);
        for &(at, _, event) in events.clone() {
            notes.event(&empty, event, at, |action| {
                if let Action::Release(id) = action {
                    releases[id as usize] = at;
                }
                Ok(())
            })?;
        }

        let mapping = Mapping::new(instrument.zones);
        let mut loop_points = Vec::with_capacity(mapping.zones.len());
        for zone in &mapping.zones {
            let source = &instrument.sources[zone.sample];
            let points = zone.loop_points.map(|(a, b)| {
                (
                    scale_frames(a, source.rate, rate),
                    scale_frames(b, source.rate, rate),
                )
            });
            loop_points.push(points);
        }

        let mut triggers = Triggers::default();
        let mut needed = vec![false; instrument.sources.len()];
        let mut identities = HashSet::new();
        let mut instrument_bytes = 0usize;
        for &(at, _, event) in events {
            triggers.event(&mapping, event, at, |action| {
                let units = match action {
                    Action::Match(count) => count,
                    Action::Release(_) => MAX_VOICES,
                    Action::Start(i, channel, note, _) => {
                        let zone = &mapping.zones[i];
                        let source = &instrument.sources[zone.sample];
                        if loop_points[i].is_some_and(|(a, b)| b.saturating_sub(a) < 2) {
                            return err("invalid_sample_loop");
                        }
                        let end = if zone.trigger == TriggerMode::Attack
                            && zone.loop_mode != LoopMode::OneShot
                        {
                            // A stolen voice can keep fading after note-off.
                            let release = ((zone.ampeg.release * rate as f32).round() as usize)
                                .max(rate as usize / 200);
                            releases[note.id as usize]
                                .saturating_add(release)
                                .min(frames)
                        } else {
                            frames
                        };
                        let remaining = end - at;
                        let ratio = voice::ratio(zone, note.key);
                        let (lo, hi) = if bent[channel as usize] {
                            (ratio * min_bend, ratio * max_bend)
                        } else {
                            (ratio, ratio)
                        };
                        let duration = if loop_points[i].is_some() {
                            remaining
                        } else {
                            remaining.min((source.target_frames(rate) as f64 / lo).ceil() as usize)
                        };
                        let decode = if needed[zone.sample] {
                            0
                        } else {
                            needed[zone.sample] = true;
                            let bytes = source.bytes(rate);
                            if identities.insert(source.file.identity) {
                                instrument_bytes = instrument_bytes.saturating_add(bytes);
                                if instrument_bytes > pool::INSTRUMENT_BYTES {
                                    return Err(pool::exceeded(
                                        "instrument",
                                        pool::INSTRUMENT_BYTES,
                                        instrument_bytes,
                                    ));
                                }
                            }
                            budget.pin(Key::Sample(source.file.identity, rate), bytes)?;
                            let units: usize = if rate == source.rate { 1 } else { 4 };
                            units.saturating_mul(source.frames.max(source.target_frames(rate)))
                        };
                        decode.saturating_add(MAX_VOICES).saturating_add(
                            duration
                                .saturating_mul(voice::work_weight(hi, loop_points[i].is_some())),
                        )
                    }
                };
                *work = work.saturating_add(units);
                if *work > work_limit {
                    return err("render_budget_exceeded");
                }
                Ok(())
            })?;
        }
        let samples = instrument
            .sources
            .iter()
            .zip(needed)
            .map(|(source, used)| {
                if !used {
                    return Ok(None);
                }
                let sample = source.load(rate)?;
                Ok(Some(sample))
            })
            .collect::<Res<Vec<_>>>()?;

        Ok(Self {
            rate,
            mapping,
            samples,
            loop_points,
            triggers: Triggers::default(),
            voices: Vec::with_capacity(MAX_VOICES),
            tails: Vec::with_capacity(MAX_VOICES),
            frame: 0,
            max_bends: bent.map(|bent| if bent { max_bend } else { 1. }),
        })
    }

    pub fn send_event(&mut self, event: MidiEvent) -> Res<()> {
        if let MidiEvent::PitchBend { channel, value } = event {
            let bend = &mut self.triggers.channels[channel as usize].bend;
            let target = bend_multiplier((i32::from(value) - 8192) as i16);
            if target != bend.target {
                bend.target = target;
                bend.remaining = (self.rate as usize / 200).max(1);
                bend.step = (target - bend.current) / bend.remaining as f64;
            }
            return Ok(());
        }
        let Self {
            rate,
            mapping,
            loop_points,
            triggers,
            voices,
            tails,
            frame,
            max_bends,
            ..
        } = self;
        triggers.event(mapping, event, *frame, |action| {
            match action {
                Action::Match(_) => {}
                Action::Release(instance) => {
                    for voice in voices.iter_mut().filter(|v| v.instance == instance) {
                        voice.release(&mapping.zones[voice.zone]);
                    }
                }
                Action::Start(i, channel, note, elapsed) => {
                    let zone = &mapping.zones[i];
                    // Apply a new trigger's group only to voices already sounding.
                    if zone.group != 0 {
                        for voice in voices.iter_mut() {
                            let previous = &mapping.zones[voice.zone];
                            if previous.off_by == zone.group && voice.instance != note.id {
                                voice.choke(previous, *rate);
                            }
                        }
                    }
                    if voices.len() == MAX_VOICES {
                        if tails.len() == MAX_VOICES {
                            return Ok(());
                        }
                        let mut old = voices.remove(0);
                        old.fade(*rate as usize / 200);
                        tails.push(old);
                    }
                    voices.push(Voice::new(
                        i,
                        zone,
                        note,
                        channel,
                        elapsed,
                        *rate,
                        loop_points[i],
                        max_bends[channel as usize],
                    ));
                }
            }
            Ok(())
        })
    }

    pub fn write(&mut self, out: &mut [[f32; 2]]) {
        if out.is_empty() {
            return;
        }
        self.frame += out.len();
        let samples = &self.samples;
        let mapping = &self.mapping;
        let channels = &self.triggers.channels;
        for voices in [&mut self.voices, &mut self.tails] {
            for voice in voices.iter_mut() {
                let zone = &mapping.zones[voice.zone];
                let Some(resident) = &samples[zone.sample] else {
                    unreachable!("voice must be prepared before playback");
                };
                let Asset::Sample(sample) = &resident.asset else {
                    unreachable!()
                };
                debug_assert_eq!(sample.sample_rate, self.rate);
                voice.write(
                    zone,
                    &sample.samples,
                    channels[voice.channel as usize].controls,
                    channels[voice.channel as usize].bend,
                    out,
                );
            }
            voices.retain(|voice| !voice.finished());
        }
        for channel in &mut self.triggers.channels {
            channel.bend.advance(out.len());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budgets_longest_voice_and_highest_resampling_work() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut wave = hound::WavWriter::create(
            root.join("tone.wav"),
            hound::WavSpec {
                channels: 1,
                sample_rate: 48000,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for _ in 0..480 {
            wave.write_sample(0i16).unwrap();
        }
        wave.finalize().unwrap();
        let path = root.join("kit.json");
        std::fs::write(
            &path,
            r#"{"version":1,"zones":[{"key":69,"pitch_keycenter":66,"sample":"tone.wav"}]}"#,
        )
        .unwrap();
        let note = (
            0,
            2,
            MidiEvent::NoteOn {
                channel: 2,
                key: 69,
                vel: 80,
            },
        );
        let bends = [
            note,
            (
                32,
                1,
                MidiEvent::PitchBend {
                    channel: 2,
                    value: 16383,
                },
            ),
            (
                64,
                1,
                MidiEvent::PitchBend {
                    channel: 2,
                    value: 0,
                },
            ),
        ];
        let prepare = |events: &[Event], limit, work: &mut usize| {
            let kit =
                super::super::wavkit::load(&path, super::super::auth::Scope::EXPLICIT).unwrap();
            SamplerSynth::prepare(
                kit.instrument,
                48000,
                events,
                1024,
                work,
                limit,
                &mut RenderBudget::default(),
            )
        };
        let mut work = 0;
        prepare(&[note], 2000, &mut work).unwrap();
        let base = 2f64.powf(3. / 12.);
        assert_eq!(work, 480 + 1 + MAX_VOICES + (480. / base).ceil() as usize);
        let max_duration = (480. / (base * bend_multiplier(-8192))).ceil() as usize;
        let expected = 480 + 1 + MAX_VOICES + max_duration * 4 * 33;
        work = 0;
        assert_eq!(
            prepare(&bends, expected - 1, &mut work).err().as_deref(),
            Some("render_budget_exceeded")
        );
        work = 0;
        prepare(&bends, expected, &mut work).unwrap();
        assert_eq!(work, expected);
    }
}
