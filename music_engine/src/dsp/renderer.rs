pub(super) mod graph;
mod probe;
use super::routing::Graph;
use crate::{
    dsp::{audio_io, effects},
    model::*,
    sound::{
        pool::Resident,
        sampler::{Event, SamplerSynth},
        sf2, Asset, Catalog, RenderBudget, ResolvedSound,
    },
    state,
};
use oxisynth::MidiEvent;
pub use probe::isolated_note_probe;
use rayon::prelude::*;
use std::{
    path::Path,
    sync::{Arc, OnceLock},
};

pub(super) const CHUNK_FRAMES: usize = 8192;
pub const MAX_TRACKS: usize = 64;
pub const MAX_OUTPUTS: usize = MAX_TRACKS + super::routing::MAX_GROUPS + 1;
const MAX_TAIL_SECONDS: usize = 60;
const MAX_RENDER_WORK: usize = 1024 * 1024 * 1024;
const SF2_FRAME_WORK: usize = 4;
const MAX_RENDER_EVENTS: usize = 1024 * 1024;
const MAX_OUTPUT_BYTES: u64 = u32::MAX as u64;
pub(super) const PARALLEL_TRACKS: usize = 8;
static POOL: OnceLock<Option<rayon::ThreadPool>> = OnceLock::new();

fn pool() -> Option<&'static rayon::ThreadPool> {
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(
                std::thread::available_parallelism()
                    .map_or(1, |n| n.get())
                    .min(PARALLEL_TRACKS)
                    .min(
                        std::env::var("RAYON_NUM_THREADS")
                            .ok()
                            .and_then(|s| s.parse().ok())
                            .filter(|&n| n > 0)
                            .unwrap_or(PARALLEL_TRACKS),
                    ),
            )
            .build()
            .ok()
    })
    .as_ref()
}

pub fn apply_mix(samples: &mut [[f32; 2]], mix: &Mix) {
    let g = 10f32.powf(mix.gain_db as f32 / 20.);
    let left = (1. - mix.pan.max(0.)) as f32 * g;
    let right = (1. + mix.pan.min(0.)) as f32 * g;
    for s in samples {
        s[0] *= left;
        s[1] *= right;
    }
}
enum TrackSynth {
    Sf2(Box<oxisynth::Synth>),
    Sampler(Box<SamplerSynth>),
}

impl TrackSynth {
    fn send_event(&mut self, event: MidiEvent) -> Res<()> {
        match self {
            Self::Sf2(synth) => synth.send_event(event).map_err(|_| "export_failed".into()),
            Self::Sampler(synth) => synth.send_event(event),
        }
    }

    fn write(&mut self, out: &mut [[f32; 2]]) {
        match self {
            Self::Sf2(synth) => write_synth(synth, out),
            Self::Sampler(synth) => synth.write(out),
        }
    }
}

struct Midi {
    synth: TrackSynth,
    events: std::iter::Peekable<std::vec::IntoIter<Event>>,
}
impl Midi {
    fn render(&mut self, start: usize, out: &mut [[f32; 2]]) -> Res<()> {
        let end = start + out.len();
        let mut pos = 0;
        while self.events.peek().is_some_and(|event| event.0 < end) {
            let (at, _, event) = self.events.next().ok_or("export_failed")?;
            let at = at - start;
            self.synth.write(&mut out[pos..at]);
            self.synth.send_event(event)?;
            pos = at;
        }
        self.synth.write(&mut out[pos..]);
        Ok(())
    }
}
fn write_synth(synth: &mut oxisynth::Synth, out: &mut [[f32; 2]]) {
    let mut left = [0.; 64];
    let mut right = [0.; 64];
    for block in out.chunks_mut(64) {
        let n = block.len();
        synth.write((&mut left[..n], &mut right[..n]));
        for (i, sample) in block.iter_mut().enumerate() {
            *sample = [left[i], right[i]];
        }
    }
}

fn note_frames(p: &Project, note: &Note) -> (usize, usize) {
    let at = |beat| p.timeline.beat_to_sample(beat, p.sample_rate);
    let onset = at(note.start);
    let mut offset = at(note.start + note.length);
    // NoteOff sorts first at equal frames so adjacent notes can retrigger.
    if note.velocity > 0 {
        offset = offset.max(onset.saturating_add(1));
    }
    (onset, offset)
}

fn midi_events(
    p: &Project,
    t: &Track,
    content_end: usize,
    frames: usize,
    sampler: bool,
) -> Vec<Event> {
    let at = |beat: f64| p.timeline.beat_to_sample(beat, p.sample_rate);
    let mut events = vec![];
    let cc_end = p.timeline.sample_to_beat(content_end, p.sample_rate);
    for n in &t.notes {
        let (onset, offset) = note_frames(p, n);
        if onset >= content_end {
            continue;
        }
        events.push((
            onset,
            if sampler && n.velocity == 0 { 0 } else { 2 },
            MidiEvent::NoteOn {
                channel: n.channel,
                key: n.pitch,
                vel: n.velocity,
            },
        ));
        if sampler && n.velocity == 0 {
            continue;
        }
        events.push((
            offset.min(content_end),
            0,
            MidiEvent::NoteOff {
                channel: n.channel,
                key: n.pitch,
            },
        ));
    }
    let mut bends = t.pitch_bend.iter().collect::<Vec<_>>();
    bends.sort_by(|a, b| a.beat.total_cmp(&b.beat));
    for v in bends {
        if at(v.beat) < frames && at(v.beat) <= content_end {
            events.push((at(v.beat), 1, sf2::pitch_bend(*v)));
        }
    }
    for v in &t.cc {
        if at(v.beat) >= content_end {
            continue;
        }
        events.push((
            at(v.beat),
            1,
            MidiEvent::ControlChange {
                channel: v.channel,
                ctrl: v.controller,
                value: v.value,
            },
        ));
    }
    for a in t.automation.iter().filter(|a| a.parameter == "cc") {
        for (beat, value) in a.cc_events(cc_end) {
            events.push((
                at(beat),
                1,
                MidiEvent::ControlChange {
                    channel: a.channel,
                    ctrl: a.controller.unwrap(),
                    value,
                },
            ));
        }
    }
    if frames > content_end {
        for channel in 0..16 {
            events.push((
                content_end,
                1,
                MidiEvent::ControlChange {
                    channel,
                    ctrl: 64,
                    value: 0,
                },
            ));
            events.push((content_end, 1, MidiEvent::AllNotesOff { channel }));
        }
    }
    events.sort_by_key(|e| (e.0, e.1));

    events
}

struct Audio {
    position: usize,
    samples: Arc<Vec<[f32; 2]>>,
    offset: usize,
    end: usize,
}
impl Audio {
    fn mix(&self, start: usize, out: &mut [[f32; 2]]) {
        let first = start.max(self.position);
        let end = (start + out.len()).min(self.end);
        if first >= end {
            return;
        }
        let offset = self.offset + first - self.position;
        for (sample, src) in out[first - start..end - start]
            .iter_mut()
            .zip(&self.samples[offset..offset + end - first])
        {
            sample[0] += src[0];
            sample[1] += src[1];
        }
    }
}

struct TrackRender<'a> {
    meter_active_blocks: bool,
    silent_block: bool,
    track: &'a Track,
    midi: Option<Midi>,
    audio: Vec<Audio>,
    mix_automation: Vec<&'a crate::model::automation::Automation>,
    effects: Option<effects::Chain>,
    node: Option<usize>,
    stem: Option<usize>,
    audible: bool,
}
impl TrackRender<'_> {
    fn render(&mut self, p: &Project, start: usize, out: &mut [[f32; 2]]) -> Res<()> {
        out.fill([0.; 2]);
        for region in &self.audio {
            region.mix(start, out);
        }
        if let Some(midi) = &mut self.midi {
            midi.render(start, out)?;
        }
        audio_io::validate_samples(out)?;
        if let Some(chain) = &mut self.effects {
            chain.process(out)?;
            self.fader(p, start, 0, out);
            self.effects.as_mut().unwrap().limit_output(out)?;
        }
        audio_io::validate_samples(out)
    }
    fn fader(&self, p: &Project, start: usize, delay: usize, out: &mut [[f32; 2]]) {
        let t = self.track;
        if !self.mix_automation.is_empty() {
            for (i, s) in out.iter_mut().enumerate() {
                let beat = p
                    .timeline
                    .sample_to_beat((start + i).saturating_sub(delay), p.sample_rate);
                let mut gain = t.mix.gain_db;
                let mut pan = t.mix.pan;
                for a in &self.mix_automation {
                    if let Some(v) = a.value(beat) {
                        match a.parameter.as_str() {
                            "gain_db" => gain = v,
                            "pan" => pan = v,
                            _ => {}
                        }
                    }
                }
                let g = 10f64.powf(gain / 20.) as f32;
                s[0] *= (1. - pan.max(0.)) as f32 * g;
                s[1] *= (1. + pan.min(0.)) as f32 * g;
            }
        } else {
            apply_mix(out, &t.mix);
        }
    }
}
pub fn range(p: &Project, q: &serde_json::Value) -> Res<(usize, usize, Option<usize>)> {
    let has_beats = q.get("start_beat").is_some() || q.get("end_beat").is_some();
    if has_beats && (q.get("start_samples").is_some() || q.get("end_samples").is_some()) {
        return err("invalid_range");
    }
    let (start, end) = if has_beats {
        let start = optional_num(q, "start_beat", 0., "invalid_range")?;
        let end = number(q, "end_beat", "invalid_range")?;
        if start < 0. || end <= start {
            return err("invalid_range");
        }
        (
            p.timeline.beat_to_sample(start, p.sample_rate),
            p.timeline.beat_to_sample(end, p.sample_rate),
        )
    } else {
        let default_end =
            if q.get("end_samples").is_none() {
                p.tracks
                    .iter()
                    .flat_map(|t| {
                        t.notes
                            .iter()
                            .map(|n| note_frames(p, n).1)
                            .chain(t.pitch_bend.iter().map(|b| {
                                p.timeline
                                    .beat_to_sample(b.beat, p.sample_rate)
                                    .saturating_add(1)
                            }))
                            .chain(t.clips.iter().map(|c| {
                                p.timeline.beat_to_sample(c.start + c.length, p.sample_rate)
                            }))
                            .chain(t.audio_regions.iter().map(|a| {
                                a.position_samples.saturating_add(a.length_samples) as usize
                            }))
                    })
                    .max()
                    .unwrap_or(0)
                    .max(p.sample_rate as usize * 2)
            } else {
                0
            };
        (
            optional_int(q, "start_samples", 0, 1u64 << 53, "invalid_range")? as usize,
            optional_int(
                q,
                "end_samples",
                default_end as u64,
                1u64 << 53,
                "invalid_range",
            )? as usize,
        )
    };
    let seconds = optional_num(q, "tail_seconds", 0., "invalid_duration")?;
    if !(0. ..=MAX_TAIL_SECONDS as f64).contains(&seconds) {
        return err("invalid_duration");
    }
    let tail = (seconds * p.sample_rate as f64).round() as usize;
    if end <= start
        || end
            .checked_add(tail)
            .is_none_or(|n| n > p.sample_rate as usize * 3600)
    {
        return err("invalid_range");
    }
    Ok((start, end, q.get("tail_seconds").map(|_| tail)))
}
pub struct RenderResult {
    pub gr_stats: Vec<serde_json::Value>,
    pub metrics: Vec<audio_io::Metrics>,
    pub tail_samples: usize,
    pub tail_truncated: bool,
    pub effective_track_count: usize,
}

/// Keep each track and master DSP state live across blocks, including the preroll.
/// WAVs stay staged until all tracks and metrics finish validation.
pub fn render_wavs(
    p: &Project,
    c: &Catalog,
    outputs: &[(&str, &state::Target)],
    (start, end, requested_tail): (usize, usize, Option<usize>),
) -> Res<RenderResult> {
    render_wavs_interruptible(p, c, outputs, (start, end, requested_tail), None)
}
pub fn render_wavs_interruptible(
    p: &Project,
    c: &Catalog,
    outputs: &[(&str, &state::Target)],
    (start, end, requested_tail): (usize, usize, Option<usize>),
    cancel_file: Option<&Path>,
) -> Res<RenderResult> {
    render_selected_wavs(
        p,
        c,
        outputs,
        (start, end, requested_tail),
        cancel_file,
        None,
        None,
    )
}

pub fn render_selected_wavs(
    p: &Project,
    c: &Catalog,
    outputs: &[(&str, &state::Target)],
    (start, end, requested_tail): (usize, usize, Option<usize>),
    cancel_file: Option<&Path>,
    track_ids: Option<&std::collections::HashSet<&str>>,
    master_trim: Option<f32>,
) -> Res<RenderResult> {
    let targets: Vec<_> = outputs.iter().map(|&(id, t)| (id, Some(t))).collect();
    render(
        p,
        c,
        &targets,
        (start, end, requested_tail),
        cancel_file,
        track_ids,
        master_trim,
    )
}

/// Meter the unattenuated master using exactly the export signal path, without
/// staging a file. Never certify a render whose natural tail exceeded the cap.
pub fn master_true_peak(p: &Project, c: &Catalog) -> Res<f64> {
    let result = render(
        p,
        c,
        &[("master", None)],
        range(p, &serde_json::Value::Null)?,
        None,
        None,
        None,
    )?;
    if result.tail_truncated {
        return err("tail_truncated");
    }
    result
        .metrics
        .first()
        .and_then(|m| m.ebu["true_peak_dbtp"].as_f64())
        .filter(|v| v.is_finite())
        .ok_or_else(|| "missing_true_peak".into())
}

fn render(
    p: &Project,
    c: &Catalog,
    outputs: &[(&str, Option<&state::Target>)],
    (start, end, requested_tail): (usize, usize, Option<usize>),
    cancel_file: Option<&Path>,
    track_ids: Option<&std::collections::HashSet<&str>>,
    master_trim: Option<f32>,
) -> Res<RenderResult> {
    let check_cancel = || -> Res<()> {
        if cancel_file.is_some_and(Path::exists) {
            return err("render_cancelled");
        }
        Ok(())
    };
    check_cancel()?;
    crate::model::midi::validate_pitch_bends(p)?;
    let expanded = crate::model::clips::playback(p);
    let p = &*expanded;
    let master = outputs
        .iter()
        .position(|(id, _)| matches!(*id, "master" | "master_bus"));
    let modern = p.schema_version == "2.0";
    let mut graph = modern.then(|| Graph::build(p)).transpose()?;
    for &(id, _) in outputs {
        if !matches!(id, "master" | "master_bus")
            && !graph
                .as_ref()
                .is_some_and(|g| g.nodes.iter().any(|n| n.id == id))
        {
            p.track(id)?;
        }
    }
    let solo = p.tracks.iter().any(|t| t.mix.solo);
    // Solo is evaluated on the whole project before applying the export selection.
    let audible = |t: &Track| {
        !t.mix.mute
            && (!solo || t.mix.solo)
            && track_ids.is_none_or(|ids| ids.contains(t.track_id.as_str()))
    };
    let feeds_master =
        |t: &Track| master.is_some() && (track_ids.is_none() || !p.master.mute) && audible(t);
    let mut needed = std::collections::HashSet::new();
    let live_tracks = if let Some(g) = &mut graph {
        let count = g.select(
            p.sample_rate,
            |i| audible(&p.tracks[i]),
            &outputs.iter().map(|o| o.0).collect::<Vec<_>>(),
        );
        needed.extend(
            g.nodes
                .iter()
                .filter(|n| n.needed)
                .filter_map(|n| n.track.map(|i| p.tracks[i].track_id.as_str())),
        );
        count
    } else {
        p.tracks.iter().filter(|t| audible(t)).count()
    };
    let effective_track_count = if master.is_some() && !p.master.mute {
        live_tracks
    } else {
        0
    };
    let selected = |t: &Track| {
        if modern {
            needed.contains(t.track_id.as_str())
        } else {
            feeds_master(t) || outputs.iter().any(|(id, _)| *id == t.track_id)
        }
    };
    // Allow track insert tails to feed the master before its own inserts decay.
    let track_tail = |t: &Track| effects::tail_frames(&t.effects, p.sample_rate);
    let stem_tail = p
        .tracks
        .iter()
        .filter(|t| outputs.iter().any(|(id, _)| *id == t.track_id))
        .map(track_tail)
        .max()
        .unwrap_or(0);
    let master_tail = if master.is_some() && !p.master.mute {
        p.tracks
            .iter()
            .filter(|t| feeds_master(t))
            .map(track_tail)
            .max()
            .unwrap_or(0)
            + effects::tail_frames(&p.master.effects, p.sample_rate)
    } else {
        0
    };
    let output_nodes = graph
        .iter()
        .flat_map(|g| &g.nodes)
        .filter(|n| n.output.is_some());
    let pdc = output_nodes.clone().map(|n| n.latency).max().unwrap_or(0);
    // Selection has already pruned muted and detector-only routes. Automation
    // endpoints are absolute project times, independent of the render start.
    let automation_tail = graph
        .iter()
        .flat_map(|g| &g.nodes)
        .filter(|n| n.on_audio_path && !n.inputs.is_empty())
        .flat_map(|n| n.inputs.iter().map(|(_, g)| g).chain([&n.fader]))
        .filter_map(|g| g.automation.as_ref()?.points.last())
        .map(|point| {
            p.timeline
                .beat_to_sample(point.beat, p.sample_rate)
                .saturating_sub(end)
        })
        .max()
        .unwrap_or(0);
    let natural_tail = output_nodes
        .map(|n| n.tail)
        .max()
        .unwrap_or(stem_tail.max(master_tail))
        .max(automation_tail);
    let tail = requested_tail
        .unwrap_or(natural_tail)
        .min(p.sample_rate as usize * MAX_TAIL_SECONDS);
    let frames = end
        .checked_add(tail)
        .filter(|_| start < end)
        .ok_or("invalid_range")?;
    let output_frames = frames - start;
    let bytes = audio_io::wav_bytes(output_frames)?;
    if frames > p.sample_rate as usize * 3600 {
        return err("invalid_range");
    }
    if outputs.len() > MAX_OUTPUTS
        || (u64::from(bytes) + 44) * outputs.len() as u64 > MAX_OUTPUT_BYTES
    {
        return err("render_budget_exceeded");
    }
    let output_end = frames;
    let frames = frames + pdc;
    let unbound_track_ids: Vec<_> = p
        .tracks
        .iter()
        .filter(|t| selected(t) && t.sound_binding.is_none() && !t.notes.is_empty())
        .map(|t| &t.track_id)
        .collect();
    if !unbound_track_ids.is_empty() {
        return Err(format!(
            "instrument_missing|{}",
            serde_json::json!({ "unbound_track_ids": unbound_track_ids })
        ));
    }
    let mut tracks = vec![];
    let mut work = master.map_or(0, |_| {
        frames.saturating_mul(1 + effects::work_weight(&p.master.effects, p.sample_rate))
    });
    if let Some(g) = &graph {
        for n in g.nodes.iter().filter(|n| n.needed) {
            let bus = if n.track.is_none() && n.id != "master" {
                1 + effects::work_weight(&n.effects, p.sample_rate)
            } else {
                0
            };
            let cost = bus
                + n.keys.len()
                + (n.inputs
                    .iter()
                    .filter(|(_, g)| g.automation.is_some())
                    .count()
                    + usize::from(n.fader.automation.is_some()))
                    * (1 + p.timeline.tempo_map.len())
                + usize::from(n.output.is_some())
                + 2 * usize::from(n.latency > n.arrival)
                + if n.id == "master" { 0 } else { n.inputs.len() }
                + n.inputs
                    .iter()
                    .filter(|(src, _)| g.nodes[*src].latency < n.arrival)
                    .count()
                + usize::from(n.track.is_some() && n.arrival > 0);
            work = work.saturating_add(frames.saturating_mul(cost));
        }
    }
    let mut event_count = 0usize;
    let mut decode_frames = 0usize;
    for t in &p.tracks {
        let audible = feeds_master(t);
        let stem = outputs.iter().position(|(id, _)| *id == t.track_id);
        if !selected(t) {
            continue;
        }
        let automated = t.automation.iter().filter(|a| a.parameter != "cc").count();
        let per_frame = 1
            + effects::work_weight(&t.effects, p.sample_rate)
            + automated
            + if automated == 0 {
                0
            } else {
                p.timeline.tempo_map.len()
            };
        // For a dry GM track in the master mix, idle chunks can be proven silent.
        // Charge the voice scan up front and charge every actually rendered frame below.
        let meter_active_blocks = stem.is_none()
            && t.effects.is_empty()
            && t.automation.is_empty()
            && t.audio_regions.is_empty()
            && t.sound_binding
                .as_ref()
                .is_some_and(|b| b.sound_id == "sf2.fluidr3_gm");
        work = work.saturating_add(if meter_active_blocks {
            frames.div_ceil(CHUNK_FRAMES).saturating_mul(257)
        } else {
            frames.saturating_mul(per_frame)
        });
        if t.sound_binding.is_some() {
            event_count = event_count.saturating_add(
                t.notes.len().saturating_mul(2) + t.cc.len() + t.pitch_bend.len() + 32,
            );
            for lane in t.automation.iter().filter(|a| a.parameter == "cc") {
                event_count = event_count.saturating_add(lane.cc_event_bound());
            }
        }
        for a in t
            .audio_regions
            .iter()
            .filter(|a| a.position_samples < end as u64)
        {
            decode_frames =
                decode_frames.saturating_add(audio_io::decode_frames(a, p.sample_rate)?);
            work = work
                .saturating_add(frames.div_ceil(CHUNK_FRAMES))
                .saturating_add(a.length_samples.min(end as u64 - a.position_samples) as usize);
        }
        tracks.push((t, audible, stem, meter_active_blocks));
        let event_work = event_count.saturating_mul(1 + p.timeline.tempo_map.len());
        if tracks.len() > MAX_TRACKS
            || work.saturating_add(event_work) > MAX_RENDER_WORK
            || event_count > MAX_RENDER_EVENTS
        {
            return err("render_budget_exceeded");
        }
        if decode_frames > audio_io::MAX_AUDIO_FRAMES {
            return err("audio_budget_exceeded");
        }
    }
    if work > MAX_RENDER_WORK {
        return err("render_budget_exceeded");
    }

    if let Some(g) = &graph {
        g.budget(p.sample_rate)?;
    } else {
        let state_bytes = tracks.iter().fold(
            master.map_or(0, |_| {
                effects::state_bytes(&p.master.effects, p.sample_rate)
            }),
            |bytes, (track, ..)| {
                bytes.saturating_add(effects::state_bytes(&track.effects, p.sample_rate))
            },
        );
        super::routing::check_budget(
            state_bytes
                + outputs.len() * audio_io::WRITER_BYTES
                + usize::from(master.is_some()) * super::meter::HEAP_BYTES
                + (1 + tracks.len().min(PARALLEL_TRACKS)) * CHUNK_FRAMES * 8,
        )?;
    }
    let mut budget = RenderBudget::default();
    let mut fonts: Vec<Arc<Resident>> = Vec::new();
    let event_work = event_count.saturating_mul(1 + p.timeline.tempo_map.len());
    let work_limit = MAX_RENDER_WORK - event_work;
    let mut states = Vec::with_capacity(tracks.len());
    let mut audio_cache = audio_io::RenderAudioCache::default();
    for (t, audible, stem, meter_active_blocks) in tracks {
        check_cancel()?;
        let midi = if let Some(b) = &t.sound_binding {
            let resolved = c.resolve_bound(b)?;
            let events = midi_events(
                p,
                t,
                end,
                frames,
                matches!(resolved, ResolvedSound::Sampler { .. }),
            );
            let synth = match resolved {
                ResolvedSound::Sf2 {
                    file,
                    bank,
                    program,
                    ..
                } => {
                    if !meter_active_blocks {
                        work = work.saturating_add(frames.saturating_mul(SF2_FRAME_WORK));
                    }
                    if work > work_limit {
                        return err("render_budget_exceeded");
                    }
                    let font = sf2::load(file, &mut budget)?;
                    let Asset::Sf2(data) = &font.asset else {
                        unreachable!()
                    };
                    let synth = sf2::synth(data, p.sample_rate, bank, program, b.midi_channel)?;
                    // The vendored synth shares preset/sample storage. Pin its residency for the render.
                    fonts.push(font);
                    TrackSynth::Sf2(Box::new(synth))
                }
                ResolvedSound::Sampler { instrument, .. } => {
                    // Samplers only mix active voices. Preparation accounts for
                    // their lifetimes, zone matching, and sample decoding.
                    TrackSynth::Sampler(Box::new(SamplerSynth::prepare(
                        instrument,
                        p.sample_rate,
                        &events,
                        frames,
                        &mut work,
                        work_limit,
                        &mut budget,
                    )?))
                }
            };
            Some(Midi {
                synth,
                events: events.into_iter().peekable(),
            })
        } else {
            None
        };

        let mut audio = vec![];
        for a in t
            .audio_regions
            .iter()
            .filter(|a| a.position_samples < end as u64)
        {
            let samples = audio_cache.load(a, p.sample_rate)?;
            let position = a.position_samples as usize;
            let stop = (position as u64 + a.length_samples).min(end as u64) as usize;
            let offset = a.offset_samples as usize;
            if offset
                .checked_add(stop - position)
                .is_none_or(|last| last > samples.len())
            {
                return err("audio_source_changed");
            }
            audio.push(Audio {
                position,
                end: stop,
                offset,
                samples,
            });
        }
        states.push(TrackRender {
            track: t,
            meter_active_blocks,
            silent_block: false,
            midi,
            audio,
            mix_automation: t
                .automation
                .iter()
                .filter(|a| a.parameter != "cc")
                .collect(),
            effects: (!modern).then(|| effects::Chain::new(&t.effects, p.sample_rate)),
            node: None,
            stem,
            audible,
        });
    }
    drop(audio_cache);

    let mut writers: Vec<_> = outputs
        .iter()
        // Legacy sessions keep their original mixer but need the same master
        // measurements for stem_audit. Metering does not alter rendered samples.
        .enumerate()
        .map(|(i, (_, target))| {
            audio_io::Wav::new(
                *target,
                p.sample_rate,
                output_frames,
                modern || master == Some(i),
                if master == Some(i) { master_trim } else { None },
            )
        })
        .collect::<Res<_>>()?;
    let mut mix = vec![[0.; 2]; CHUNK_FRAMES];
    let mut scratch = vec![vec![[0.; 2]; CHUNK_FRAMES]; states.len().min(PARALLEL_TRACKS)];
    let pool = if states.len() > 1 { pool() } else { None };
    let export = outputs
        .iter()
        .any(|(_, target)| target.is_some())
        .then_some(start..output_end);
    let mut mixer = graph.map(|g| graph::Mixer::new(g, p, &mut states, export.clone()));
    let mut master_effects = master
        .filter(|_| !modern)
        .map(|_| effects::Chain::new(&p.master.effects, p.sample_rate));
    for pos in (0..frames).step_by(CHUNK_FRAMES) {
        check_cancel()?;
        let len = (frames - pos).min(CHUNK_FRAMES);
        let crop = start.saturating_sub(pos).min(len);
        let mix = &mut mix[..len];
        mix.fill([0.; 2]);
        if let Some(mixer) = &mut mixer {
            mixer.begin(len);
        }
        for group in states.chunks_mut(PARALLEL_TRACKS) {
            for track in group.iter_mut().filter(|t| t.meter_active_blocks) {
                let midi = track.midi.as_mut().ok_or("instrument_missing")?;
                track.silent_block = midi.events.peek().is_none_or(|event| event.0 >= pos + len)
                    && match &mut midi.synth {
                        TrackSynth::Sf2(s) => s.advance_silence(len),
                        _ => false,
                    };
                if !track.silent_block {
                    work = work.saturating_add(len.saturating_mul(1 + SF2_FRAME_WORK));
                    if work > work_limit {
                        return err("render_budget_exceeded");
                    }
                }
            }
            if group.iter().all(|t| t.silent_block) {
                continue;
            }
            let render = |(track, scratch): (&mut TrackRender<'_>, &mut Vec<[f32; 2]>)| {
                if track.silent_block {
                    Ok(())
                } else {
                    track.render(p, pos, &mut scratch[..len])
                }
            };
            if let Some(pool) = pool.filter(|_| group.len() > 1) {
                pool.install(|| {
                    group
                        .par_iter_mut()
                        .zip(scratch.par_iter_mut())
                        .try_for_each(render)
                })?;
            } else {
                group.iter_mut().zip(&mut scratch).try_for_each(render)?;
            }
            for (track, scratch) in group.iter().zip(&mut scratch) {
                if track.silent_block {
                    continue;
                }
                let block = &mut scratch[..len];
                if let Some(mixer) = &mut mixer {
                    mixer.source(track.node.unwrap(), block);
                    continue;
                }
                if track.audible {
                    for (m, s) in mix.iter_mut().zip(block.iter()) {
                        m[0] += s[0];
                        m[1] += s[1];
                    }
                }
                if let Some(stem) = track.stem {
                    writers[stem].write(&mut block[crop..])?;
                }
            }
        }
        if let Some(mixer) = &mut mixer {
            mixer.process(p, &states, &mut writers, pos, len, start..output_end)?;
        }
        if let (Some(master), Some(master_effects)) = (master, &mut master_effects) {
            audio_io::validate_samples(mix)?;
            master_effects.process(mix)?;
            if p.master.mute {
                mix.fill([0.; 2]);
            } else {
                apply_mix(mix, &p.master);
                master_effects.limit_output(mix)?;
            }
            audio_io::validate_samples(mix)?;
            writers[master].write(&mut mix[crop..])?;
        }
    }

    check_cancel()?;
    let staged = writers
        .into_iter()
        .map(audio_io::Wav::finish)
        .collect::<Res<Vec<_>>>()?;
    check_cancel()?;
    let (stages, metrics): (Vec<_>, Vec<_>) = staged.into_iter().unzip();
    // Single-file exports keep their existing atomic replacement semantics.
    if stages.len() > 1 {
        state::publish_bundle(stages.into_iter().flatten().collect()).map_err(|code| {
            if state::uncertain(&code) {
                code
            } else {
                "export_failed".into()
            }
        })?;
    } else if let Some(stage) = stages.into_iter().flatten().next() {
        stage.publish().map_err(|_| "export_failed")?;
    }
    Ok(RenderResult {
        gr_stats: mixer
            .filter(|_| export.is_some())
            .map_or_else(Vec::new, |m| m.gr_stats()),
        metrics,
        tail_samples: tail,
        tail_truncated: natural_tail > tail || requested_tail.is_some_and(|n| n > tail),
        effective_track_count,
    })
}
pub fn preview(c: &Catalog, q: &serde_json::Value) -> Res<serde_json::Value> {
    use serde_json::json;
    let sid = string(q, "sound_id")?;
    let preset = q["preset_id"].as_str().unwrap_or("");
    let sid = c.select_id(sid, false)?;
    let resolved = c.resolve(&sid, preset, boolean(q, "allow_fallback", false)?)?;
    let sampler_notes = match &resolved {
        ResolvedSound::Sampler { instrument, .. } => {
            let mut zones: Vec<_> = instrument
                .zones
                .iter()
                .filter(|z| z.trigger == crate::sound::sampler::TriggerMode::Attack)
                .collect();
            if zones.is_empty() {
                zones.extend(instrument.zones.iter());
            }
            let mut seen = std::collections::HashSet::new();
            Some(
                zones
                    .into_iter()
                    .filter_map(|z| {
                        let key = z.pitch_keycenter.clamp(z.lokey, z.hikey);
                        let velocity = 100u8.clamp(z.lovel, z.hivel);
                        seen.insert((key, velocity)).then_some((key, velocity))
                    })
                    .take(8)
                    .collect::<Vec<_>>(),
            )
        }
        _ => None,
    };
    let (binding, fb) = resolved.into_binding();
    binding.check_digest(q)?;
    let duration = optional_num(q, "duration_seconds", 2., "invalid_duration")?;
    if !(0.25..=10.).contains(&duration) {
        return err("invalid_duration");
    }
    let mut t = Track::new("preview".into(), "Preview".into(), "midi".into());
    t.sound_binding = Some(binding.clone());
    let notes: Vec<(u8, f64, f64, u8)> = if let Some(notes) = sampler_notes {
        notes
            .into_iter()
            .enumerate()
            .map(|(i, (key, velocity))| (key, i as f64 * 0.5, 0.4, velocity))
            .collect()
    } else if binding.midi_channel == 9 {
        vec![
            (36, 0., 0.4, 108),
            (42, 0.5, 0.25, 80),
            (38, 1., 0.4, 100),
            (42, 1.5, 0.25, 78),
            (36, 2., 0.4, 106),
            (42, 2.5, 0.25, 80),
            (38, 3., 0.4, 102),
            (42, 3.5, 0.25, 82),
        ]
    } else {
        vec![
            (60, 0., 0.75, 98),
            (64, 0.75, 0.75, 96),
            (67, 1.5, 0.75, 98),
            (72, 2.25, 1.25, 102),
        ]
    };
    t.notes = notes
        .into_iter()
        .enumerate()
        .map(|(i, (pitch, start, length, velocity))| Note {
            note_id: i as u64,
            pitch,
            start,
            length,
            velocity,
            channel: binding.midi_channel,
        })
        .collect();
    let mut p = Project {
        commit_identity: None,
        minimum_app_version: None,
        mix_buses: None,
        schema_version: "2.0".into(),
        session_id: "preview".into(),
        name: "Preview".into(),
        sample_rate: 48000,
        revision: 0,
        dirty: false,
        next_track_seq: 1,
        next_note_id: t.notes.len() as u64,
        next_region_seq: 1,
        timeline: Timeline::default(),
        master: Master::default(),
        tracks: vec![t],
    };
    p.timeline.bpm = optional_num(q, "bpm", 120., "invalid_bpm")?;
    if let Some(notes) = q.get("notes") {
        let mut notes = notes.as_array().ok_or("invalid_notes")?.clone();
        for n in &mut notes {
            if n.get("channel").is_none() {
                n["channel"] = json!(binding.midi_channel);
            }
        }
        p.tracks[0].notes.clear();
        p.next_note_id = 0;
        crate::model::midi::edit(&mut p, &json!({"track_id":"preview","notes":notes}), false)?;
    }
    if let Some(cc) = q.get("cc") {
        let mut cc = cc.as_array().ok_or("invalid_cc")?.clone();
        for event in &mut cc {
            if event.is_object() && event.get("channel").is_none() {
                event["channel"] = json!(binding.midi_channel);
            }
        }
        crate::model::midi::edit(&mut p, &json!({"track_id":"preview","cc":cc}), false)?;
    }
    p.validate()?;
    let tail = optional_num(q, "tail_seconds", 0., "invalid_duration")?;
    if !(0. ..=60.).contains(&tail) {
        return err("invalid_duration");
    }
    let end = if q.get("notes").is_some() && q.get("duration_seconds").is_none() {
        p.tracks[0]
            .notes
            .iter()
            .map(|n| note_frames(&p, n).1)
            .max()
            .unwrap_or(24000)
    } else {
        (duration * 48000.).round() as usize
    };
    let path = Path::new(string(q, "path")?);
    let target = c.artifact(path, true)?;
    if path.extension().is_none_or(|e| e != "wav") {
        return err("invalid_input");
    }
    let metrics = render_wavs(
        &p,
        c,
        &[("master", &target)],
        (0, end, Some((tail * 48000.).round() as usize)),
    )?;
    let metrics = &metrics.metrics[0];
    let mut out = metrics.basic();
    out["metrics"] = metrics.acoustic();
    out["artifact"] = json!(crate::state::artifact(path));
    out["sound_id"] = json!(binding.sound_id);
    out["binding"] = json!(binding);
    out["fallback_used"] = json!(fb);
    out["fallback"] = json!(fb || preset.is_empty());
    if fb {
        out["requested_sound_id"] = json!(sid);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Engine;
    use serde_json::{json, Value};

    #[test]
    fn audio_region_pcm_split_and_overlapping_copies_match_sample_bits() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.wav");
        crate::test_fixtures::wav(&source, 24000, 16, false, 1);
        let mut engine = Engine::new().unwrap();
        let mut ok = |q| -> Value {
            let mut response = engine.handle(q);
            assert_eq!(response["status"], "succeeded", "{response}");
            response["result"].take()
        };
        ok(json!({"op":"create","path":dir.path().join("project"),"sample_rate":48000}));
        let region = ok(json!({"op":"audio_import","track_name":"Audio","path":source}));
        let track = &region["track_id"];
        let id = &region["region_id"];
        let export = |name, start, end| {
            json!({"op":"export_stem","track_id":track,"path":dir.path().join(name),
                "start_samples":start,"end_samples":end,"tail_seconds":0})
        };
        let pcm = |name| {
            hound::WavReader::open(dir.path().join(name))
                .unwrap()
                .samples::<f32>()
                .map(Result::unwrap)
                .collect::<Vec<_>>()
        };
        ok(export("original.wav", 0, 12000));
        let original = pcm("original.wav");

        let revision = ok(json!({"op":"session_summary"}))["revision"].clone();
        let copy_positions = [6996, 6998];
        ok(
            json!({"op":"desktop_edit","action":"apply","track_id":track,
            "expected_revision":revision,"steps":[
                {"op":"audio_split","region_id":id,"position_samples":7000},
                {"op":"audio_copy","region_id":id,"position_samples":copy_positions[0]},
                {"op":"audio_copy","region_id":id,"position_samples":copy_positions[1]}
            ]}),
        );
        let (start, end) = (6903, 9001);
        ok(export("cropped.wav", start, end));
        let expected: Vec<_> = (2 * start..2 * end)
            .map(|i| {
                let mut sample = original[i];
                for position in copy_positions {
                    if i >= 2 * position {
                        sample += original[i - 2 * position];
                    }
                }
                sample.to_bits()
            })
            .collect();
        let rendered: Vec<_> = pcm("cropped.wav").into_iter().map(f32::to_bits).collect();
        assert_eq!(rendered, expected);
    }

    #[test]
    fn audio_region_pcm_preflight_charges_each_full_resampled_source() {
        let region = AudioRegion {
            region_id: "region-1".into(),
            position_samples: 0,
            length_samples: 1,
            source: "missing.wav".into(),
            source_path: String::new(),
            source_sample_rate: 24000,
            source_frames: (audio_io::MAX_AUDIO_FRAMES / 4 + 1) as u64,
            sha256: String::new(),
            offset_samples: 0,
        };
        let mut copy = region.clone();
        copy.region_id = "region-2".into();
        copy.offset_samples = 1;
        let mut track = Track::new("audio".into(), "Audio".into(), "audio".into());
        track.audio_regions = vec![region, copy];
        let project = Project {
            commit_identity: None,
            minimum_app_version: None,
            mix_buses: None,
            schema_version: "2.0".into(),
            session_id: "test".into(),
            name: "Test".into(),
            sample_rate: 48000,
            revision: 0,
            dirty: false,
            next_track_seq: 2,
            next_note_id: 0,
            next_region_seq: 3,
            timeline: Timeline::default(),
            master: Master::default(),
            tracks: vec![track],
        };
        let result = render(
            &project,
            &Catalog::new().unwrap(),
            &[("master", None)],
            (0, 1, Some(0)),
            None,
            None,
            None,
        );
        assert_eq!(result.err().as_deref(), Some("audio_budget_exceeded"));
    }
}
