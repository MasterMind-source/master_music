pub(super) mod graph;
mod probe;
use super::{
    routing::Graph,
    vocal::cache::{CancelToken, VocalGrid},
};
use crate::{
    dsp::{audio_io, effects},
    model::*,
    sound::{
        auth::FileIdentity,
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
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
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

enum AudioSource<'a> {
    Pcm(Arc<Vec<[f32; 2]>>),
    Stream(FileIdentity, Option<Box<VocalGrid<'a>>>),
}

fn has_source_digest(a: &AudioRegion) -> bool {
    a.sha256.len() == 64 && a.sha256.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn active_vocal_edit(a: &AudioRegion) -> Option<&VocalEditSpec> {
    a.vocal_synthesis_edit().filter(|spec| !spec.is_identity())
}

// The playback decoder replaces NaN/Inf with silence. A final render must
// catch them before that conversion. Inspect only floating-point WAV packets,
// once per contributing source, without allocating a second PCM buffer.
fn check_float_source(region: &AudioRegion, cancel: &impl Fn() -> Res<()>) -> Res<()> {
    use symphonia::core::{
        codecs::{CODEC_TYPE_PCM_F32LE, CODEC_TYPE_PCM_F64LE},
        io::MediaSourceStream,
        probe::Hint,
    };
    let path = Path::new(&region.source_path);
    let file = state::regular_file(path).map_err(|_| "audio_source_missing")?;
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
        hint.with_extension(ext);
    }
    let mut reader = symphonia::default::get_probe()
        .format(
            &hint,
            MediaSourceStream::new(Box::new(file), Default::default()),
            &Default::default(),
            &Default::default(),
        )
        .map_err(|_| "audio_import_failed")?
        .format;
    let track = reader.default_track().ok_or("audio_import_failed")?;
    let width = match track.codec_params.codec {
        CODEC_TYPE_PCM_F32LE => 4,
        CODEC_TYPE_PCM_F64LE => 8,
        _ => return Ok(()),
    };
    let mut remaining = region.source_frames;
    while remaining > 0 {
        cancel()?;
        let packet = reader.next_packet().map_err(|_| "audio_source_changed")?;
        if packet.dur == 0 || !packet.data.len().is_multiple_of(width) {
            return err("audio_import_failed");
        }
        for sample in packet.data.chunks_exact(width) {
            let value = if width == 4 {
                f32::from_le_bytes(sample.try_into().unwrap())
            } else {
                f64::from_le_bytes(sample.try_into().unwrap()) as f32
            };
            if !value.is_finite() {
                return err("non_finite_audio");
            }
        }
        remaining = remaining.saturating_sub(packet.dur);
    }
    Ok(())
}

struct Audio<'a> {
    region: &'a AudioRegion,
    position: usize,
    source: AudioSource<'a>,
    end: usize,
    linear_in: bool,
    linear_out: bool,
}

fn fade_weight(frame: u64, length: u64, incoming: bool, linear: bool) -> f32 {
    if length == 1 {
        // A standalone one-frame fade silences its boundary sample. A
        // one-frame crossfade shares the sample equally between both clips.
        return if linear { 0.5 } else { 0.0 };
    }
    let t = frame as f32 / (length - 1) as f32;
    let weight = if incoming { t } else { 1.0 - t };
    if linear {
        weight
    } else {
        (weight * std::f32::consts::FRAC_PI_2).sin()
    }
}

impl Audio<'_> {
    fn mix(
        &self,
        streams: &Mutex<audio_io::stream::StreamCache>,
        rate: u32,
        start: usize,
        out: &mut [[f32; 2]],
        scratch: &mut [[f32; 2]],
    ) -> Res<()> {
        let first = start.max(self.position);
        let end = (start + out.len()).min(self.end);
        if first >= end {
            return Ok(());
        }
        // Source offsets stay in project frames across splits and render blocks.
        let first_frame = (first - self.position) as u64;
        let offset = self.region.offset_samples + first_frame;
        let dest = &mut out[first - start..end - start];
        let samples = match &self.source {
            AudioSource::Pcm(pcm) => &pcm[offset as usize..offset as usize + dest.len()],
            AudioSource::Stream(identity, vocal) => {
                // Release the cache lock before decoding. Only this block pins the reader.
                let stream = {
                    let mut cache = streams.lock().map_err(|_| "audio_import_failed")?;
                    match cache.get(*identity) {
                        Some(hit) => hit,
                        None => {
                            cache.open(Path::new(&self.region.source_path), Some(self.region))?
                        }
                    }
                };
                // read overwrites its buffer. Accumulate overlapping regions in track order.
                let samples = &mut scratch[..dest.len()];
                if let Some(grid) = vocal {
                    audio_io::read_vocal_project(&stream, grid, rate, offset as usize, samples)?;
                } else {
                    stream.read(rate, offset, samples)?;
                }
                samples
            }
        };
        if !self.region.has_envelope() {
            for (sample, src) in dest.iter_mut().zip(samples) {
                sample[0] += src[0];
                sample[1] += src[1];
            }
            return Ok(());
        }
        let fade_in = self.region.fade_in_samples;
        let fade_out = self.region.fade_out_samples;
        let fade_out_start = self.region.length_samples - fade_out;
        let region_gain = 10f64.powf(self.region.gain_db / 20.0) as f32;
        for (i, (sample, src)) in dest.iter_mut().zip(samples).enumerate() {
            let frame = first_frame + i as u64;
            let weight = if frame < fade_in {
                fade_weight(frame, fade_in, true, self.linear_in)
            } else if frame >= fade_out_start {
                fade_weight(frame - fade_out_start, fade_out, false, self.linear_out)
            } else {
                1.0
            };
            let gain = region_gain * weight;
            sample[0] += src[0] * gain;
            sample[1] += src[1] * gain;
        }
        Ok(())
    }
}

fn fade_window(region: &AudioRegion, incoming: bool) -> Option<(&str, u64, u64)> {
    // Both decoders verify the persisted content digest, so aliases of the
    // same canonical source also match. Use full boundaries for range renders.
    let start = region.position_samples;
    let end = start + region.length_samples;
    if incoming && region.fade_in_samples != 0 {
        Some((&region.sha256, start, start + region.fade_in_samples))
    } else if !incoming && region.fade_out_samples != 0 {
        Some((&region.sha256, end - region.fade_out_samples, end))
    } else {
        None
    }
}

struct TrackRender<'a> {
    meter_active_blocks: bool,
    silent_block: bool,
    track: &'a Track,
    midi: Option<Midi>,
    audio: Vec<Audio<'a>>,
    mix_automation: Vec<&'a crate::model::automation::Automation>,
    effects: Option<effects::Chain>,
    node: Option<usize>,
    stem: Option<usize>,
    audible: bool,
}
impl TrackRender<'_> {
    fn render(
        &mut self,
        p: &Project,
        streams: &Mutex<audio_io::stream::StreamCache>,
        start: usize,
        out: &mut [[f32; 2]],
    ) -> Res<()> {
        out.fill([0.; 2]);
        if !self.audio.is_empty() {
            let mut scratch = [[0.; 2]; CHUNK_FRAMES];
            for region in &self.audio {
                region.mix(streams, p.sample_rate, start, out, &mut scratch)?;
            }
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

fn graph_timing(graph: &Graph, p: &Project, end: usize) -> (usize, usize) {
    let output_nodes = graph.nodes.iter().filter(|n| n.output.is_some());
    let pdc = output_nodes.clone().map(|n| n.latency).max().unwrap_or(0);
    // Selection has already pruned muted and detector-only routes. Automation
    // endpoints are absolute project times, independent of the render start.
    let automation_tail = graph
        .nodes
        .iter()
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
        .unwrap_or(0)
        .max(automation_tail);
    (pdc, natural_tail)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SongForm {
    Master,
    Instrumental,
    VocalDry,
    VocalWet,
}

pub struct SongExport<'a> {
    project: &'a Project,
    graph: Graph,
    vocals: HashSet<usize>,
    pub content_samples: usize,
    pub common_pdc_samples: usize,
    pub natural_tail_samples: usize,
}

impl<'a> SongExport<'a> {
    pub fn new(
        p: &'a Project,
        vocal_ids: &[&str],
        outputs: usize,
        q: &serde_json::Value,
    ) -> Res<Self> {
        if p.schema_version != "2.0" {
            return err("unsupported_legacy_session");
        }
        let vocals: HashSet<_> = p
            .tracks
            .iter()
            .enumerate()
            .filter_map(|(i, t)| vocal_ids.contains(&t.track_id.as_str()).then_some(i))
            .collect();
        if vocals.len() != vocal_ids.len() {
            return err("invalid_vocal_track_ids");
        }
        let (_, end, cap) = range(p, q)?;
        let mut graph = Graph::build(p)?;
        // Ignore monitoring solos. Track/group mutes and detector-only
        // branches keep their normal master semantics.
        graph.select(p.sample_rate, |i| !p.tracks[i].mix.mute, &["master"]);
        let (pdc, tail) = graph_timing(&graph, p, end);
        if cap.is_some_and(|n| n < tail)
            || tail > p.sample_rate as usize * MAX_TAIL_SECONDS
            || end + tail > p.sample_rate as usize * 3600
        {
            return err("tail_truncated");
        }
        if (u64::from(audio_io::wav_bytes(end + tail)?) + 44) * outputs as u64 > MAX_OUTPUT_BYTES {
            return err("render_budget_exceeded");
        }
        Ok(Self {
            project: p,
            graph,
            vocals,
            content_samples: end,
            common_pdc_samples: pdc,
            natural_tail_samples: tail,
        })
    }

    fn graph_for(&self, form: SongForm) -> Graph {
        let mut graph = self.graph.clone();
        match form {
            SongForm::Master => {}
            SongForm::Instrumental => graph.isolate(|i| !self.vocals.contains(&i)),
            SongForm::VocalWet => graph.isolate(|i| self.vocals.contains(&i)),
            SongForm::VocalDry => graph.tap_pre_insert(&self.vocals, self.common_pdc_samples),
        }
        graph
    }

    pub fn render(
        &self,
        c: &Catalog,
        form: SongForm,
        target: &state::Target,
        trim: Option<f32>,
    ) -> Res<RenderResult> {
        render(
            self.project,
            c,
            &[("master", Some(target))],
            (0, self.content_samples, None),
            None,
            Some(Sources::Song(self, form)),
            if form == SongForm::VocalDry {
                None
            } else {
                trim
            },
        )
    }
}

enum Sources<'a> {
    Tracks(&'a HashSet<&'a str>),
    Song(&'a SongExport<'a>, SongForm),
    Preview(&'a ProtectedAudioSources),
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
        track_ids.map(Sources::Tracks),
        master_trim,
    )
}

/// Meter the unattenuated master using exactly the export signal path, without
/// staging a file. Wav::write validates every frame before the four-phase EBU
/// meter, and Wav::finish requires the entire latency-compensated window.
pub fn master_true_peak(p: &Project, c: &Catalog) -> Res<f64> {
    let window = range(p, &serde_json::Value::Null)?;
    let result = render(p, c, &[("master", None)], window, None, None, None)?;
    if result.tail_truncated {
        return err("tail_truncated");
    }
    let metrics = result.metrics.first().ok_or("missing_true_peak")?;
    if metrics.basic()["frames"] != window.1 + result.tail_samples {
        return err("tail_truncated");
    }
    let peak = metrics.ebu["true_peak_dbtp"]
        .as_f64()
        .ok_or("missing_true_peak")?;
    if !peak.is_finite() {
        return err("non_finite_audio");
    }
    Ok(peak)
}

fn audio_source_paths(project: &Project) -> impl Iterator<Item = &Path> {
    project
        .tracks
        .iter()
        .flat_map(|t| &t.audio_regions)
        .map(|region| Path::new(&region.source_path))
}

fn audio_file_id(path: &Path) -> Option<(u64, u64)> {
    let handle = state::regular_file(path).ok()?;
    let id = FileIdentity::read(&handle, "invalid_output_path").ok()?;
    Some((id.dev, id.ino))
}

struct ProtectedAudioSources {
    paths: HashSet<PathBuf>,
    files: HashSet<(u64, u64)>,
}

impl ProtectedAudioSources {
    fn capture(project: &Project) -> Self {
        let mut paths = HashSet::new();
        let mut files = HashSet::new();
        for source in audio_source_paths(project).collect::<HashSet<_>>() {
            paths.insert(source.to_owned());
            let canonical = source.canonicalize().ok();
            files.extend(audio_file_id(canonical.as_deref().unwrap_or(source)));
            paths.extend(canonical);
        }
        Self { paths, files }
    }

    fn check(&self, path: &Path) -> Res<()> {
        if self.paths.contains(path)
            || audio_file_id(path).is_some_and(|id| self.files.contains(&id))
        {
            return err("invalid_protected_output");
        }
        Ok(())
    }
}

fn check_audio_output(path: &Path, project: &Project) -> Res<()> {
    state::check_media_output(path)?;
    let dest = audio_file_id(path);
    let mut checked = HashSet::new();
    for source in audio_source_paths(project) {
        if checked.insert(source)
            && (source == path
                || dest.is_some() && audio_file_id(source) == dest
                || source.canonicalize().is_ok_and(|p| p == path))
        {
            return err("invalid_protected_output");
        }
    }
    Ok(())
}

/// Keep each track and master DSP state live across blocks, including the preroll.
/// WAVs stay staged until all tracks and metrics finish validation.
fn render(
    p: &Project,
    c: &Catalog,
    outputs: &[(&str, Option<&state::Target>)],
    (start, end, requested_tail): (usize, usize, Option<usize>),
    cancel_file: Option<&Path>,
    sources: Option<Sources<'_>>,
    master_trim: Option<f32>,
) -> Res<RenderResult> {
    let check_cancel = || -> Res<()> {
        if cancel_file.is_some_and(Path::exists) {
            return err("render_cancelled");
        }
        Ok(())
    };
    check_cancel()?;
    for target in outputs.iter().filter_map(|(_, target)| *target) {
        check_audio_output(&target.output_path()?, p)?;
    }
    crate::model::midi::validate_pitch_bends(p)?;
    let expanded = crate::model::clips::playback(p);
    let p = &*expanded;
    let master = outputs
        .iter()
        .position(|(id, _)| matches!(*id, "master" | "master_bus"));
    let modern = p.schema_version == "2.0";
    let (track_ids, delivery) = match sources {
        Some(Sources::Song(song, form)) => (None, Some((song, form))),
        Some(Sources::Tracks(ids)) => (Some(ids), None),
        Some(Sources::Preview(_)) | None => (None, None),
    };
    let mut graph = if let Some((song, form)) = delivery {
        Some(song.graph_for(form))
    } else {
        modern.then(|| Graph::build(p)).transpose()?
    };
    for &(id, _) in outputs {
        if !matches!(id, "master" | "master_bus")
            && !graph
                .as_ref()
                .is_some_and(|g| g.nodes.iter().any(|n| n.id == id))
        {
            p.track(id)?;
        }
    }
    let solo = delivery.is_none() && p.tracks.iter().any(|t| t.mix.solo);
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
        let count = if delivery.is_some() {
            g.nodes
                .iter()
                .filter(|n| n.on_audio_path && n.track.is_some())
                .count()
        } else {
            g.select(
                p.sample_rate,
                |i| audible(&p.tracks[i]),
                &outputs.iter().map(|o| o.0).collect::<Vec<_>>(),
            )
        };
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
    let (pdc, natural_tail) = if let Some((song, _)) = delivery {
        (song.common_pdc_samples, song.natural_tail_samples)
    } else if let Some(g) = &graph {
        graph_timing(g, p, end)
    } else {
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
        (0, stem_tail.max(master_tail))
    };
    let tail = requested_tail
        .unwrap_or(natural_tail)
        .min(p.sample_rate as usize * MAX_TAIL_SECONDS);
    let tail_truncated = natural_tail > tail || requested_tail.is_some_and(|n| n > tail);
    // A meter-only certification can never use a partial tail. Keep the
    // existing truncation report for file renders (including short previews).
    let meter_only = outputs.iter().all(|(_, target)| target.is_none());
    if requested_tail.is_none() && meter_only && tail_truncated {
        return err("tail_truncated");
    }
    let frames = end
        .checked_add(tail)
        .filter(|_| start < end)
        .ok_or("invalid_range")?;
    let output_frames = frames - start;
    let bytes = audio_io::wav_bytes(output_frames)?;
    if frames > p.sample_rate as usize * 3600 {
        if requested_tail.is_none() && end <= p.sample_rate as usize * 3600 {
            return err("tail_truncated");
        }
        return err("invalid_range");
    }
    if outputs.len() > MAX_OUTPUTS
        || (u64::from(bytes) + 44) * outputs.len() as u64 > MAX_OUTPUT_BYTES
    {
        return err("render_budget_exceeded");
    }
    let output_end = frames;
    // Drain latency after the last natural-tail sample. Each graph writer
    // crops its own initial delay, so PDC never consumes the tail budget.
    let frames = frames.checked_add(pdc).ok_or("invalid_range")?;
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
    // A pre-insert tap only pays for source rendering, summation, alignment
    // and the writer. In particular it doesn't run spectral inserts.
    let pre_insert = graph.as_ref().is_some_and(|g| g.pre_insert);
    let mut work = master.map_or(0, |_| {
        if pre_insert {
            frames
        } else {
            frames.saturating_mul(1 + effects::work_weight(&p.master.effects, p.sample_rate))
        }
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
    // Only digest-bound 2.0 media use the stream budget. Legacy PCM still
    // charges each full source before opening any files, even for tiny crops.
    let streamed = |a: &AudioRegion| modern && has_source_digest(a);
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
        } else if pre_insert {
            frames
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
            if active_vocal_edit(a).is_some() {
                // Keep charging source work across edits even when a chunk hits.
                // The shared WORLD cache bounds PCM and analysis independently.
                work = work.saturating_add(audio_io::decode_frames(a, p.sample_rate)?);
            } else if !streamed(a) {
                decode_frames =
                    decode_frames.saturating_add(audio_io::decode_frames(a, p.sample_rate)?);
            }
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
    let vocal_token = CancelToken::for_render(cancel_file);
    // One cache and work budget across all tracks, including meter-only renders.
    let mut streams = audio_io::stream::StreamCache::default();
    let mut checked_sources = HashSet::new();
    let check_sources = requested_tail.is_none()
        && (delivery.is_some()
            || meter_only
            || master.is_none()
            || start == 0 && range(p, &serde_json::Value::Null).is_ok_and(|(_, n, _)| end >= n));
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
        let regions = t
            .audio_regions
            .iter()
            .filter(|a| a.position_samples < end as u64);
        let fade_ins: HashSet<_> = regions
            .clone()
            .filter_map(|a| fade_window(a, true))
            .collect();
        let fade_outs: HashSet<_> = regions
            .clone()
            .filter_map(|a| fade_window(a, false))
            .collect();
        for a in regions {
            let position = a.position_samples as usize;
            let stop = (position as u64 + a.length_samples).min(end as u64) as usize;
            let last = a
                .offset_samples
                .checked_add((stop - position) as u64)
                .ok_or("audio_source_changed")?;
            let edit = active_vocal_edit(a);
            let (source, available) = if edit.is_some() || streamed(a) {
                let stream = streams.open(Path::new(&a.source_path), Some(a))?;
                let available = stream.info().frames_at(p.sample_rate)?;
                let vocal = edit
                    .map(|spec| {
                        check_cancel()?;
                        VocalGrid::new(&stream, spec, vocal_token.clone()).map(Box::new)
                    })
                    .transpose()?;
                (AudioSource::Stream(stream.identity, vocal), available)
            } else {
                let samples = audio_cache.load(a, p.sample_rate)?;
                let available = samples.len() as u64;
                (AudioSource::Pcm(samples), available)
            };
            if check_sources && checked_sources.insert(&a.source_path) {
                check_float_source(a, &check_cancel)?;
            }
            if last > available {
                return err("audio_source_changed");
            }
            audio.push(Audio {
                region: a,
                position,
                end: stop,
                source,
                linear_in: fade_window(a, true).is_some_and(|key| fade_outs.contains(&key)),
                linear_out: fade_window(a, false).is_some_and(|key| fade_ins.contains(&key)),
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
    let streams = Mutex::new(streams);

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
    let export = (!meter_only).then_some(start..output_end);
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
                    track.render(p, &streams, pos, &mut scratch[..len])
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
    // Recheck the pinned parent immediately before committing any output.
    for target in outputs.iter().filter_map(|(_, target)| *target) {
        let path = target.output_path()?;
        check_audio_output(&path, p)?;
        if let Some(Sources::Preview(protected)) = sources {
            protected.check(&path)?;
        }
    }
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
        tail_truncated,
        effective_track_count,
    })
}
pub fn preview(
    c: &Catalog,
    q: &serde_json::Value,
    active: Option<&Project>,
) -> Res<serde_json::Value> {
    use serde_json::json;
    let path = Path::new(string(q, "path")?);
    state::check_media_output(path)?;
    // Keep the active project's source protection while rendering the synthetic project.
    let protected = active.map(ProtectedAudioSources::capture);
    if let Some(protected) = &protected {
        protected.check(&state::absolute(path)?)?;
    }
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
    let target = c.artifact(path, true)?;
    if path.extension().is_none_or(|e| e != "wav") {
        return err("invalid_input");
    }
    let metrics = render(
        &p,
        c,
        &[("master", Some(&target))],
        (0, end, Some((tail * 48000.).round() as usize)),
        None,
        protected.as_ref().map(Sources::Preview),
        None,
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
    fn preview_and_render_preserve_media_and_registered_sources() {
        use std::fs;
        let root = tempfile::tempdir().unwrap();
        let media = root.path().join("media");
        fs::create_dir(&media).unwrap();
        let take = media.join("00000000-0000-4000-8000-000000000001.wav");
        crate::test_fixtures::wav(&take, 48000, 16, false, 1);
        let original = fs::read(&take).unwrap();
        let mut engine = Engine::new().unwrap();
        let preview = |path: &Path| json!({"op":"sound_preview","path":path,"sound_id":"piano"});
        assert_eq!(
            engine.handle(preview(&take))["error_code"],
            "invalid_protected_output"
        );
        assert_eq!(fs::read(&take).unwrap(), original);

        let source = root.path().join("import.wav");
        fs::copy(&take, &source).unwrap();
        for request in [
            json!({"op":"create","path":root.path().join("project"),"sample_rate":48000}),
            json!({"op":"audio_import","track_name":"Audio","path":source}),
        ] {
            assert_eq!(engine.handle(request)["status"], "succeeded");
        }
        assert_eq!(
            engine.handle(preview(&source))["error_code"],
            "invalid_protected_output"
        );
        let alias = root.path().join("alias.wav");
        fs::hard_link(&source, &alias).unwrap();
        let paths = [take, source, alias];
        #[cfg(unix)]
        let paths = {
            let link = root.path().join("linked");
            std::os::unix::fs::symlink(&media, &link).unwrap();
            let linked = link.join(paths[0].file_name().unwrap());
            paths.into_iter().chain([linked])
        };
        for path in paths {
            let r = engine.handle(json!({"op":"render_wav","path":path,"tail_seconds":0}));
            assert_eq!(r["error_code"], "invalid_protected_output", "{r}");
            assert_eq!(fs::read(path).unwrap(), original);
        }
    }

    #[test]
    fn preview_commit_preserves_captured_active_source_identity() {
        use std::fs;

        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source.wav");
        crate::test_fixtures::wav(&source, 48000, 16, false, 1);
        let mut engine = Engine::new().unwrap();
        for request in [
            json!({"op":"create","path":root.path().join("project"),"sample_rate":48000}),
            json!({"op":"audio_import","track_name":"Audio","path":source}),
        ] {
            assert_eq!(engine.handle(request)["status"], "succeeded");
        }
        let protected = ProtectedAudioSources::capture(&engine.session.as_ref().unwrap().project);
        let output = root.path().join("preview.wav");
        protected.check(&output).unwrap();

        let catalog = Catalog::new().unwrap();
        let target = catalog.artifact(&output, false).unwrap();
        let original = fs::read(&source).unwrap();
        fs::rename(&source, &output).unwrap();
        let preview = crate::protocol::project::empty();
        let result = render(
            &preview,
            &catalog,
            &[("master", Some(&target))],
            (0, 16, Some(0)),
            None,
            Some(Sources::Preview(&protected)),
            None,
        );
        assert_eq!(result.err().as_deref(), Some("invalid_protected_output"));
        assert_eq!(fs::read(&output).unwrap(), original);
    }

    fn edited_vocal(dir: &Path, frames: u32) -> (impl FnMut(Value) -> Value, Value) {
        let source = dir.join("voice.wav");
        let mut wav = hound::WavWriter::create(
            &source,
            hound::WavSpec {
                channels: 1,
                sample_rate: 48000,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for i in 0..frames {
            let phase = std::f64::consts::TAU * 220.0 * f64::from(i) / 48000.0;
            wav.write_sample((12000.0 * phase.sin() + 3000.0 * (2.0 * phase).sin()) as i16)
                .unwrap();
        }
        wav.finalize().unwrap();

        let mut engine = Engine::new().unwrap();
        let mut ok = move |q| {
            let mut response = engine.handle(q);
            assert_eq!(response["status"], "succeeded", "{response}");
            response["result"].take()
        };
        ok(json!({"op":"create","path":dir.join("project"),"sample_rate":48000}));
        let region = ok(json!({"op":"audio_import","path":source,"track_name":"Voice"}));
        ok(
            json!({"op":"desktop_edit","action":"vocal_patch","track_id":region["track_id"],
            "region_id":region["region_id"],"expected_revision":region["revision"],
            "patch":{"op":"set","strength":0,"note_overrides":[
                {"start_frame":0,"end_frame":frames,"pitch_shift_cents":200}]}}),
        );
        (ok, region)
    }

    #[test]
    fn bundle_dry_preserves_world_pitch_edit() {
        use crate::dsp::vocal::{estimate_pitch, PitchConfig};

        let dir = tempfile::tempdir().unwrap();
        let (mut ok, region) = edited_vocal(dir.path(), 24000);
        let out = dir.path().join("song");
        ok(json!({"op":"render_bundle","out_dir":out,
            "deliverables":["vocal_dry"],"vocal_track_ids":[region["track_id"]]}));
        let left = hound::WavReader::open(out.join("vocal_dry.wav"))
            .unwrap()
            .into_samples::<f32>()
            .step_by(2)
            .take(24000)
            .map(Result::unwrap)
            .collect::<Vec<_>>();
        let pitch = estimate_pitch(&left, 48000, PitchConfig::default()).unwrap();
        for frame in &pitch.frames[5..pitch.frames.len() - 5] {
            let cents = 1200.0 * (frame.f0_hz / 220.0).log2();
            assert!((cents - 200.0).abs() < 25.0, "{frame:?}, {cents} cents");
        }
    }

    #[test]
    fn vocal_split_preserves_pitch_and_waveform_at_the_cut() {
        use crate::dsp::vocal::{estimate_pitch, PitchConfig};

        let dir = tempfile::tempdir().unwrap();
        let (mut ok, region) = edited_vocal(dir.path(), 48000);
        let render = |name: &str| {
            let path = dir.path().join(name);
            json!({"op":"export_wav","path":path,"end_samples":48000,"tail_seconds":0})
        };
        let read = |name: &str| {
            hound::WavReader::open(dir.path().join(name))
                .unwrap()
                .into_samples::<f32>()
                .step_by(2)
                .map(Result::unwrap)
                .collect::<Vec<_>>()
        };
        // Three 240-sample analysis hops per side include samples 11997..=12002.
        let query = |part: &Value, start, end| {
            json!({"op":"vocal_query","track_id":region["track_id"],"region_id":part["region_id"],
                "start_frame":start,"end_frame":end})
        };
        ok(render("before.wav"));
        let before = read("before.wav");
        let targets = ok(query(&region, 11280, 12720));
        let right = ok(json!({"op":"audio_split","track_id":region["track_id"],
            "region_id":region["region_id"],"position_samples":12000}));
        ok(json!({"op":"close"}));
        ok(json!({"op":"open","path":dir.path().join("project")}));
        let left_pitch = ok(query(&region, 11280, 12000));
        let right_pitch = ok(query(&right, 12000, 12720));
        assert_eq!(
            left_pitch["vocal_edit"]["note_overrides"][0]["end_frame"],
            12000
        );
        assert_eq!(
            right_pitch["vocal_edit"]["note_overrides"][0]["start_frame"],
            12000
        );
        let hops = |v: Value| v["pitch_frames"].as_array().unwrap().clone();
        let mut split = hops(left_pitch);
        split.extend(hops(right_pitch));
        let original = hops(targets);
        assert_eq!(split.len(), 6);
        for frame in &split {
            let hz = frame["target_f0_hz"].as_f64().unwrap();
            let cents = 1200.0 * (hz / frame["f0_hz"].as_f64().unwrap()).log2();
            assert!((cents - 200.0).abs() < 0.001, "{frame}, {cents} cents");
        }
        assert_eq!(split, original);
        ok(render("after.wav"));
        let after = read("after.wav");
        assert_eq!(after.len(), 48000);
        let step = |samples: &[f32]| (samples[12000] - samples[11999]).abs();
        eprintln!(
            "seam targets (Hz) {:?} -> {:?}, adjacent delta {} -> {}",
            [&original[2]["target_f0_hz"], &original[3]["target_f0_hz"]],
            [&split[2]["target_f0_hz"], &split[3]["target_f0_hz"]],
            step(&before),
            step(&after)
        );
        assert!(step(&after) < 0.025);
        assert_eq!(step(&after), step(&before));
        assert!(after.iter().eq(&before), "split changed the waveform");
        let pitch = estimate_pitch(&after, 48000, PitchConfig::default()).unwrap();
        for frame in &pitch.frames[1..pitch.frames.len() - 1] {
            let cents = 1200.0 * (frame.f0_hz / 220.0).log2();
            assert!((cents - 200.0).abs() < 25.0, "{frame:?}, {cents} cents");
        }

        let revision = ok(json!({"op":"session_summary"}))["revision"].clone();
        ok(
            json!({"op":"desktop_edit","action":"vocal_patch","track_id":region["track_id"],
            "region_id":right["region_id"],"expected_revision":revision,"patch":{"op":"reset"}}),
        );
        assert!(hops(ok(query(&right, 12000, 12720)))[0]["target_f0_hz"].is_null());
        assert_eq!(hops(ok(query(&region, 11280, 12000))), original[..3]);
    }

    #[test]
    fn vocal_split_exports_three_minutes_within_audio_budget() {
        let dir = tempfile::tempdir().unwrap();
        let frames = 180 * 48000;
        let (mut ok, region) = edited_vocal(dir.path(), frames);
        for cut in [2 * frames / 3, frames / 3] {
            ok(json!({"op":"audio_split","track_id":region["track_id"],
                "region_id":region["region_id"],"position_samples":cut}));
        }
        let path = dir.path().join("mix.wav");
        ok(json!({"op":"export_wav","path":path,"end_samples":frames,"tail_seconds":0}));
        let wav = hound::WavReader::open(path).unwrap();
        assert_eq!(wav.spec().sample_rate, 48000);
        assert_eq!(wav.duration(), frames);
    }

    #[test]
    fn vocal_region_renders_pitch_and_keeps_identity_on_the_dry_stream() {
        use crate::dsp::vocal::{estimate_pitch, PitchConfig};

        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("voice.wav");
        let (native_rate, rate) = (24000, 48000);
        let native_frames = 14400;
        let mut wav = hound::WavWriter::create(
            &source,
            hound::WavSpec {
                channels: 2,
                sample_rate: native_rate,
                bits_per_sample: 32,
                sample_format: hound::SampleFormat::Float,
            },
        )
        .unwrap();
        for i in 0..native_frames {
            let phase = std::f64::consts::TAU * 220.0 * i as f64 / f64::from(native_rate);
            let sample = 0.4 * phase.sin() as f32;
            wav.write_sample(sample).unwrap();
            wav.write_sample(sample * 0.5).unwrap();
        }
        wav.finalize().unwrap();

        let mut engine = Engine::new().unwrap();
        let ok = |engine: &mut Engine, q: Value| {
            let mut response = engine.handle(q);
            assert_eq!(response["status"], "succeeded", "{response}");
            response["result"].take()
        };
        ok(
            &mut engine,
            json!({"op":"create","path":dir.path().join("project"),"sample_rate":rate}),
        );
        let imported = ok(
            &mut engine,
            json!({"op":"audio_import","path":source,"track_name":"Voice"}),
        );
        let track = imported["track_id"].as_str().unwrap();
        let id = &imported["region_id"];
        let length = imported["length_samples"].as_u64().unwrap() as usize;
        assert!(length > 3 * CHUNK_FRAMES);
        let render = |engine: &mut Engine, name| {
            let path = dir.path().join(name);
            ok(
                engine,
                json!({"op":"export_stem","track_id":track,"path":path,
                "start_samples":0,"end_samples":length,"tail_seconds":0}),
            );
            std::fs::read(path).unwrap()
        };
        let dry = render(&mut engine, "dry.wav");
        let project = &mut engine.session.as_mut().unwrap().project;
        let region = &mut project.track_mut(track).unwrap().audio_regions[0];
        let stream = audio_io::stream::StreamCache::default()
            .open(Path::new(&region.source_path), Some(region))
            .unwrap();
        let mut streamed = vec![[0.; 2]; length];
        stream.read(rate, 0, &mut streamed).unwrap();
        let dry_samples: Vec<_> = hound::WavReader::new(std::io::Cursor::new(&dry))
            .unwrap()
            .into_samples::<f32>()
            .map(Result::unwrap)
            .collect();
        assert!(dry_samples
            .iter()
            .copied()
            .eq(streamed.into_iter().flatten()));
        region.vocal_edit = Some(serde_json::from_value(json!({
            "base_sample_rate":native_rate,"algorithm_version":1,
            "warp_anchors":[{"src_frame":0,"dst_frame":0},{"src_frame":native_frames,"dst_frame":native_frames}],
        })).unwrap());
        assert_eq!(render(&mut engine, "identity.wav"), dry);
        engine
            .session
            .as_mut()
            .unwrap()
            .project
            .track_mut(track)
            .unwrap()
            .audio_regions[0]
            .vocal_edit = None;

        ok(
            &mut engine,
            json!({"op":"desktop_edit","action":"apply","track_id":track,
            "expected_revision":imported["revision"],"steps":[
                {"op":"vocal_patch","region_id":id,"patch":{"op":"set","strength":0,
                    "note_overrides":[{"start_frame":0,"end_frame":native_frames,"pitch_shift_cents":300}]}},
                {"op":"audio_envelope","region_id":id,"gain_db":-6,"fade_in_samples":32,"fade_out_samples":32}
            ]}),
        );
        let wet = render(&mut engine, "edited.wav");
        let wet: Vec<_> = hound::WavReader::new(std::io::Cursor::new(wet))
            .unwrap()
            .into_samples::<f32>()
            .map(Result::unwrap)
            .collect();
        assert_eq!(wet.len(), 2 * length);
        assert_eq!(wet[0], 0.0);
        assert_eq!(wet[wet.len() - 2], 0.0);
        assert!(wet
            .as_chunks::<2>()
            .0
            .iter()
            .all(|x| x[0].is_finite() && x[0].abs() < 0.25 && x[1] == x[0] * 0.5));
        let left: Vec<_> = wet.into_iter().step_by(2).collect();
        let pitch = estimate_pitch(&left, rate, PitchConfig::default()).unwrap();
        let expected = 220.0 * 2f32.powf(3.0 / 12.0);
        for frame in &pitch.frames[5..pitch.frames.len() - 5] {
            let cents = 1200.0 * (frame.f0_hz / expected).log2();
            assert!(cents.abs() < 25.0, "{frame:?}, {cents} cents");
        }
    }

    #[test]
    fn true_peak_natural_tail_includes_serial_reverb_delay_and_drains_pdc() {
        let mut project = crate::protocol::project::empty();
        let mut track = Track::new("voice".into(), "Voice".into(), "audio".into());
        track.effects.push(effects::Effect::new("reverb").unwrap());
        project.tracks.push(track);
        project.master.effects = vec![
            effects::Effect::new("delay").unwrap(),
            effects::Effect::new("limiter").unwrap(),
        ];
        let rate = project.sample_rate;
        let reverb = effects::modern_tail(&project.tracks[0].effects, rate);
        let delay = effects::tail_frames(&project.master.effects, rate);
        assert!(reverb > 0 && delay > 0 && effects::latency(&project.master.effects, rate) > 0);
        let catalog = Catalog::new().unwrap();
        let rendered = render(
            &project,
            &catalog,
            &[("master", None)],
            (0, 8193, None),
            None,
            None,
            None,
        )
        .unwrap();
        assert!(!rendered.tail_truncated);
        assert_eq!(rendered.tail_samples, reverb + delay);
        assert_eq!(rendered.metrics[0].basic()["frames"], 8193 + reverb + delay);
    }

    #[test]
    fn audio_envelope_pcm_gain_and_fade_endpoints() {
        let streams = Mutex::new(audio_io::stream::StreamCache::default());
        let mut scratch = [[0.0; 2]; 8];
        for (gain_db, expected_gain) in [(6.0, 1.9952623), (-6.0, 0.5011872)] {
            let region = AudioRegion {
                region_id: "region-1".into(),
                position_samples: 40,
                length_samples: 8,
                source: "fixture.wav".into(),
                source_path: String::new(),
                source_sample_rate: 48000,
                source_frames: 12,
                sha256: String::new(),
                offset_samples: 2,
                gain_db,
                fade_in_samples: 3,
                fade_out_samples: 3,
                vocal_edit: None,
                vocal_split_context: None,
            };
            let audio = Audio {
                region: &region,
                position: 40,
                end: 48,
                source: AudioSource::Pcm(Arc::new(vec![[1.0, -1.0]; 12])),
                linear_in: false,
                linear_out: false,
            };
            let mut out = [[0.0; 2]; 8];
            audio
                .mix(&streams, 48000, 40, &mut out[..2], &mut scratch)
                .unwrap();
            audio
                .mix(&streams, 48000, 42, &mut out[2..6], &mut scratch)
                .unwrap();
            audio
                .mix(&streams, 48000, 46, &mut out[6..], &mut scratch)
                .unwrap();
            let half = std::f32::consts::FRAC_1_SQRT_2;
            for (sample, weight) in out.iter().zip([0.0, half, 1.0, 1.0, 1.0, 1.0, half, 0.0]) {
                assert!((sample[0] - weight * expected_gain).abs() < 1e-6);
                assert_eq!(sample[0], -sample[1]);
            }
        }
    }

    #[test]
    fn audio_envelope_streaming_same_source_crossfade_stays_at_unity() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("unity.wav");
        let alias = dir.path().join("same-content.wav");
        let frames = 2 * CHUNK_FRAMES;
        let mut wav = hound::WavWriter::create(
            &source,
            hound::WavSpec {
                channels: 1,
                sample_rate: 48000,
                bits_per_sample: 32,
                sample_format: hound::SampleFormat::Float,
            },
        )
        .unwrap();
        for _ in 0..frames {
            wav.write_sample(1.0_f32).unwrap();
        }
        wav.finalize().unwrap();
        std::fs::copy(&source, &alias).unwrap();

        let mut engine = Engine::new().unwrap();
        let mut ok = |q| {
            let mut response = engine.handle(q);
            assert_eq!(response["status"], "succeeded", "{response}");
            response["result"].take()
        };
        ok(json!({"op":"create","path":dir.path().join("project"),"sample_rate":48000}));
        let left = ok(json!({"op":"audio_import","path":source,"track_name":"Audio"}));
        let right_start = CHUNK_FRAMES - 1000;
        let left_end = CHUNK_FRAMES + 1000;
        let track = &left["track_id"];
        let right = ok(json!({"op":"audio_import","path":alias,"track_id":track,
            "position_samples":right_start}));
        ok(
            json!({"op":"desktop_edit","action":"apply","track_id":track,"expected_revision":2,
            "steps":[
                {"op":"audio_crop","region_id":left["region_id"],"length_samples":left_end},
                {"op":"audio_crop","region_id":right["region_id"],"length_samples":frames-right_start,
                    "source_offset_samples":right_start}
            ]}),
        );
        ok(
            json!({"op":"desktop_edit","action":"audio_envelope","track_id":track,"expected_revision":3,
            "crossfade":{"left_region_id":left["region_id"],"right_region_id":right["region_id"],
                "length_samples":left_end-right_start}}),
        );

        for (start, end) in [(0, frames), (CHUNK_FRAMES - 4, CHUNK_FRAMES + 4)] {
            let rendered = dir.path().join(format!("render-{start}.wav"));
            ok(json!({"op":"export_stem","track_id":track,"path":rendered,
                "start_samples":start,"end_samples":end,"tail_seconds":0}));
            let mut wav = hound::WavReader::open(rendered).unwrap();
            assert_eq!(wav.duration() as usize, end - start);
            for sample in wav.samples::<f32>() {
                assert!((sample.unwrap() - 1.0).abs() < 0.001);
            }
        }
    }

    #[test]
    fn mixed_source_noise_reduction_matches_full_render_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.wav");
        let second = dir.path().join("second.wav");
        crate::test_fixtures::wav(&first, 48000, 16, false, 1);
        crate::test_fixtures::wav(&second, 48000, 32, true, 2);
        let mut engine = Engine::new().unwrap();
        let mut ok = |q| {
            let mut response = engine.handle(q);
            assert_eq!(response["status"], "succeeded", "{response}");
            response["result"].take()
        };
        ok(json!({"op":"create","path":dir.path().join("project"),
            "schema_version":"2.0","sample_rate":48000}));
        let a = ok(json!({"op":"audio_import","path":first,"track_name":"Voice"}));
        let track = &a["track_id"];
        let end = a["length_samples"].as_u64().unwrap();
        ok(
            json!({"op":"audio_learn_noise_profile","track_id":track,"region_id":a["region_id"],
            "start_sample":0,"end_sample":end,"profile_id":"room","expected_revision":a["revision"]}),
        );
        ok(json!({"op":"effect_attach","track_id":track,
            "effect_id":"noise_reduction","profile_id":"room"}));
        // Leave silence for the STFT lookahead at the preview boundary.
        let later = end + 2048;
        let b = ok(json!({"op":"audio_import","path":second,"track_id":track,
            "position_samples":later}));
        let mut render = |name, stop| {
            let path = dir.path().join(name);
            ok(json!({"op":"export_stem","track_id":track,"path":path,
                "start_samples":0,"end_samples":stop,"tail_seconds":0}));
            hound::WavReader::open(path)
                .unwrap()
                .samples::<f32>()
                .map(Result::unwrap)
                .collect::<Vec<_>>()
        };
        let preview = render("preview.wav", end);
        let full = render("full.wav", later + b["length_samples"].as_u64().unwrap());
        assert_eq!(preview.len(), 2 * end as usize);
        assert!(preview.iter().any(|&sample| sample != 0.0));
        assert!(preview == full[..preview.len()]);
    }

    #[test]
    fn schema_2_renders_and_exports_33_distinct_short_sources() {
        let dir = tempfile::tempdir().unwrap();
        let mut engine = Engine::new().unwrap();
        let mut ok = |q| {
            let mut response = engine.handle(q);
            assert_eq!(response["status"], "succeeded", "{response}");
            response["result"].take()
        };
        ok(json!({"op":"create","path":dir.path().join("project"),
            "schema_version":"2.0","sample_rate":48000}));
        let mut track = Value::Null;
        let frames = 4096;
        for i in 0..33 {
            let path = dir.path().join(format!("short-{i}.wav"));
            let mut wav = hound::WavWriter::create(
                &path,
                hound::WavSpec {
                    channels: 1,
                    sample_rate: 48000,
                    bits_per_sample: 16,
                    sample_format: hound::SampleFormat::Int,
                },
            )
            .unwrap();
            for j in 0..frames {
                let amplitude = (i + 1) as i16 * 256;
                wav.write_sample(if j % 2 == 0 { amplitude } else { -amplitude })
                    .unwrap();
            }
            wav.finalize().unwrap();
            let mut q = json!({"op":"audio_import","path":path,"position_samples":i * frames});
            if i == 0 {
                q["track_name"] = json!("Audio");
            } else {
                q["track_id"] = track;
            }
            track = ok(q)["track_id"].take();
        }
        let rendered = dir.path().join("render.wav");
        let exported = dir.path().join("export.wav");
        ok(json!({"op":"render_wav","path":rendered,"tail_seconds":0}));
        ok(json!({"op":"export_wav","path":exported,"tail_seconds":0}));
        assert!(std::fs::read(rendered).unwrap() == std::fs::read(&exported).unwrap());
        let mut wav = hound::WavReader::open(exported).unwrap();
        assert_eq!(wav.duration() as usize, 33 * frames);
        let mut samples = wav.samples::<f32>().step_by(2 * frames);
        for i in 1..=33 {
            assert_eq!(samples.next().unwrap().unwrap(), i as f32 / 128.);
        }
    }

    #[test]
    fn streaming_splits_reopen_export_and_master_true_peak_match() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.wav");
        let mut wav = hound::WavWriter::create(
            &source,
            hound::WavSpec {
                channels: 1,
                sample_rate: 11025,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for i in 0..3 * 11025 {
            wav.write_sample(((i * 193 % 16384) - 8192) as i16).unwrap();
        }
        wav.finalize().unwrap();

        let mut engine = Engine::new().unwrap();
        let mut ok = |q| {
            let mut response = engine.handle(q);
            assert_eq!(response["status"], "succeeded", "{response}");
            response["result"].take()
        };
        ok(json!({"op":"create","path":dir.path().join("project"),"sample_rate":48000}));
        let region = ok(json!({"op":"audio_import","track_name":"Audio","path":source}));
        let whole = dir.path().join("whole.wav");
        let sliced = dir.path().join("sliced.wav");
        let original = ok(json!({"op":"export_wav","path":whole}));

        // 128 regions exceed the legacy full-source budget even though the
        // audible signal is only three seconds. Split off the rightmost first.
        let frames = region["length_samples"].as_u64().unwrap();
        assert!(frames * 128 > audio_io::MAX_AUDIO_FRAMES as u64);
        let steps: Vec<_> = (1..128)
            .rev()
            .map(|i| {
                json!({"op":"audio_split","region_id":region["region_id"],
                "position_samples":i * frames / 128})
            })
            .collect();
        let revision = ok(json!({"op":"session_summary"}))["revision"].clone();
        ok(
            json!({"op":"desktop_edit","action":"apply","track_id":region["track_id"],
            "expected_revision":revision,"steps":steps}),
        );
        ok(json!({"op":"reopen"}));
        let exported = ok(json!({"op":"export_wav","path":sliced}));
        let reference = std::fs::read(whole).unwrap();
        assert!(reference == std::fs::read(sliced).unwrap());

        // Exercise the same late, unaligned range used by candidate previews.
        let window = dir.path().join("window.wav");
        let (start, end) = (132017, 142999);
        ok(
            json!({"op":"render_wav","path":window,"start_samples":start,
            "end_samples":end,"tail_seconds":0}),
        );
        let rendered = std::fs::read(window).unwrap();
        assert!(rendered[44..] == reference[44 + 8 * start..44 + 8 * end]);

        let p = &engine.session.as_ref().unwrap().project;
        assert_eq!(p.tracks[0].audio_regions.len(), 128);
        let catalog = Catalog::new().unwrap();
        let peak = master_true_peak(p, &catalog).unwrap();
        assert_eq!(original["ebu_r128"]["true_peak_dbtp"], peak);
        assert_eq!(exported["ebu_r128"]["true_peak_dbtp"], peak);
        let mut legacy = p.clone();
        legacy.schema_version = "1.0".into();
        assert_eq!(
            master_true_peak(&legacy, &catalog).unwrap_err(),
            "audio_budget_exceeded"
        );
    }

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
            gain_db: 0.0,
            fade_in_samples: 0,
            fade_out_samples: 0,
            vocal_edit: None,
            vocal_split_context: None,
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
