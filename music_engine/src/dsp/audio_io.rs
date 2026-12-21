use super::vocal::{
    self,
    cache::{CancelToken, VocalChunkCache, VocalGrid},
    PitchConfig, TdPsola, VocalAnalysis, VocalBackendKind, VocalNoteBubble, VocalSynthesisPlan,
};
use crate::{model::*, sound::auth::FileIdentity, state};
use rubato::{FftFixedInOut, Resampler};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::File,
    io::{BufWriter, Read, Seek, SeekFrom, Write},
    ops::Range,
    path::{Path, PathBuf},
    sync::Arc,
};
use symphonia::core::{
    audio::SampleBuffer, codecs::DecoderOptions, errors::Error, formats::FormatOptions,
    io::MediaSourceStream, meta::MetadataOptions, probe::Hint,
};
pub const MAX_AUDIO_FRAMES: usize = 16 * 1024 * 1024;
// Each legacy PCM region is charged for its entire source, even if cropped or shared.
pub fn decode_frames(region: &AudioRegion, rate: u32) -> Res<usize> {
    let source = usize::try_from(region.source_frames).map_err(|_| "audio_budget_exceeded")?;
    let resampled =
        (source as f64 * rate as f64 / region.source_sample_rate as f64).round() as usize;
    Ok(source.max(resampled))
}

const MAX_SOURCE_BYTES: u64 = 512 * 1024 * 1024;
pub struct Decoded {
    pub hash: String,
    pub rate: u32,
    pub frames: usize,
    pub samples: Vec<[f32; 2]>,
}
fn open_audio(path: &Path, code: &str) -> Res<(PathBuf, File)> {
    let canonical = path.canonicalize().map_err(|_| code)?;
    let file = state::regular_file(&canonical).map_err(|_| code)?;
    if file.metadata().map_err(|_| code)?.len() > MAX_SOURCE_BYTES {
        return err("audio_budget_exceeded");
    }
    Ok((canonical, file))
}
fn digest(file: &mut File, code: &str) -> Res<String> {
    let mut hash = Sha256::new();
    let bytes = std::io::copy(&mut file.take(MAX_SOURCE_BYTES + 1), &mut hash).map_err(|_| code)?;
    if bytes > MAX_SOURCE_BYTES {
        return err("audio_budget_exceeded");
    }
    Ok(format!("{:x}", hash.finalize()))
}
pub fn verify(a: &AudioRegion) -> Res<()> {
    let code = "audio_source_missing";
    let (_, mut file) = open_audio(Path::new(&a.source_path), code)?;
    if digest(&mut file, code)? != a.sha256 {
        return err("audio_source_changed");
    }
    Ok(())
}

struct AudioSource {
    canonical_path: PathBuf,
    file: File,
    identity: FileIdentity,
    hash: String,
    missing: &'static str,
}

impl AudioSource {
    fn open(path: &Path, expected: Option<&AudioRegion>, bytes_read: &mut u64) -> Res<Self> {
        let missing = if expected.is_some() {
            "audio_source_missing"
        } else {
            "audio_missing"
        };
        let (canonical_path, mut file) = open_audio(path, missing)?;
        let initial = file.metadata().map_err(|_| missing)?;
        *bytes_read = bytes_read
            .checked_add(initial.len())
            .filter(|&n| n <= MAX_SOURCE_BYTES)
            .ok_or("audio_budget_exceeded")?;
        let identity = FileIdentity::read(&file, missing)?;
        let hash = digest(&mut file, missing)?;
        if expected.is_some_and(|a| a.sha256 != hash) {
            return err("audio_source_changed");
        }
        Ok(Self {
            canonical_path,
            file,
            identity,
            hash,
            missing,
        })
    }
}

fn verify_identity(file: &File, identity: FileIdentity, missing: &str) -> Res<()> {
    if FileIdentity::read(file, missing)? != identity {
        return err("audio_source_changed");
    }
    Ok(())
}

#[derive(PartialEq, Eq, Hash)]
struct SourceKey {
    canonical_path: PathBuf,
    identity: FileIdentity,
    hash: String,
    source_rate: u32,
    source_frames: u64,
    target_rate: u32,
}

#[derive(Default)]
pub(super) struct RenderAudioCache {
    sources: HashMap<SourceKey, Arc<Vec<[f32; 2]>>>,
    bytes_read: u64,
    #[cfg(test)]
    decode_count: usize,
}

impl RenderAudioCache {
    pub(super) fn load(&mut self, region: &AudioRegion, rate: u32) -> Res<Arc<Vec<[f32; 2]>>> {
        let path = Path::new(&region.source_path);
        // Charge and hash every region, including cache hits.
        let source = AudioSource::open(path, Some(region), &mut self.bytes_read)?;
        let key = SourceKey {
            canonical_path: source.canonical_path.clone(),
            identity: source.identity,
            hash: source.hash.clone(),
            source_rate: region.source_sample_rate,
            source_frames: region.source_frames,
            target_rate: rate,
        };
        if let Some(samples) = self.sources.get(&key) {
            verify_identity(&source.file, source.identity, source.missing)?;
            return Ok(Arc::clone(samples));
        }

        let decoded = decode_source(path, source, rate, MAX_AUDIO_FRAMES, Some(region))?;
        #[cfg(test)]
        {
            self.decode_count += 1;
        }
        let samples = Arc::new(decoded.samples);
        self.sources.insert(key, Arc::clone(&samples));
        Ok(samples)
    }
}

pub fn decode(
    path: &Path,
    rate: u32,
    limit: usize,
    expected: Option<&AudioRegion>,
    bytes_read: &mut u64,
) -> Res<Decoded> {
    let source = AudioSource::open(path, expected, bytes_read)?;
    decode_source(path, source, rate, limit, expected)
}

fn decode_source(
    path: &Path,
    source: AudioSource,
    rate: u32,
    limit: usize,
    expected: Option<&AudioRegion>,
) -> Res<Decoded> {
    let mut samples = Vec::new();
    let (hash, source_rate, frames) =
        walk_audio(path, source, limit, expected, |_, _, channels, data| {
            samples
                .try_reserve(data.len() / channels)
                .map_err(|_| "audio_budget_exceeded")?;
            for frame in data.chunks_exact(channels) {
                let l = finite_source(frame[0]);
                let r = if channels == 1 {
                    l
                } else {
                    finite_source(frame[1])
                };
                samples.push([l, r]);
            }
            Ok(())
        })?;
    let limit = limit.min(MAX_AUDIO_FRAMES);
    if source_rate != rate {
        samples = resample(&samples, source_rate, rate, limit)?;
    }
    Ok(Decoded {
        hash,
        rate: source_rate,
        frames,
        samples,
    })
}

fn finite_source(sample: f32) -> f32 {
    if sample.is_finite() {
        sample
    } else {
        0.
    }
}

fn probe(path: &Path, mut source: File) -> Res<Box<dyn symphonia::core::formats::FormatReader>> {
    source
        .seek(SeekFrom::Start(0))
        .map_err(|_| "audio_import_failed")?;
    let mss = MediaSourceStream::new(Box::new(source), Default::default());
    let mut hint = Hint::new();
    if let Some(e) = path.extension().and_then(|s| s.to_str()) {
        hint.with_extension(e);
    }
    let p = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|_| "audio_import_failed")?;
    Ok(p.format)
}

fn walk_audio(
    path: &Path,
    source: AudioSource,
    limit: usize,
    expected: Option<&AudioRegion>,
    mut visit: impl FnMut(usize, u32, usize, &[f32]) -> Res<()>,
) -> Res<(String, u32, usize)> {
    let AudioSource {
        file: source,
        identity,
        hash,
        missing,
        ..
    } = source;
    let file = source.try_clone().map_err(|_| missing)?;
    let limit = limit.min(MAX_AUDIO_FRAMES);
    let mut fmt = probe(path, source)?;
    let track = fmt.default_track().ok_or("audio_import_failed")?;
    let id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|_| "audio_import_failed")?;
    let mut frames = 0usize;
    let mut source_rate = 0;
    loop {
        let packet = match fmt.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(_) => return err("audio_import_failed"),
        };
        if packet.track_id() != id {
            continue;
        }
        let data = decoder.decode(&packet).map_err(|_| "audio_import_failed")?;
        let spec = *data.spec();
        let channels = spec.channels.count();
        if channels == 0 || channels > 2 {
            return err("audio_channels_unsupported");
        }
        if source_rate != 0 && source_rate != spec.rate {
            return err("audio_import_failed");
        }
        source_rate = spec.rate;
        if !(8000..=192000).contains(&source_rate)
            || data.capacity() > 1024 * 1024
            || frames.saturating_add(data.frames()) > limit
        {
            return err("audio_budget_exceeded");
        }
        let mut buf = SampleBuffer::<f32>::new(data.capacity() as u64, spec);
        buf.copy_interleaved_ref(data);
        visit(frames, source_rate, channels, buf.samples())?;
        frames += buf.samples().len() / channels;
    }
    if source_rate == 0 || frames == 0 {
        return err("audio_import_failed");
    }
    verify_identity(&file, identity, missing)?;
    if expected
        .is_some_and(|a| a.source_sample_rate != source_rate || a.source_frames != frames as u64)
    {
        return err("audio_source_changed");
    }
    Ok((hash, source_rate, frames))
}

/// Source-amplitude envelope in the region's project-frame window, independent of the mix.
pub fn waveform(a: &AudioRegion, rate: u32, bytes_read: &mut u64) -> Res<Vec<f32>> {
    let stride = a.length_samples.div_ceil(256).max(1);
    let mut peaks = vec![0f32; a.length_samples.div_ceil(stride) as usize];
    let end = a
        .offset_samples
        .checked_add(a.length_samples)
        .ok_or("invalid_audio_crop")?;
    let path = Path::new(&a.source_path);
    let source = AudioSource::open(path, Some(a), bytes_read)?;
    walk_audio(
        path,
        source,
        MAX_AUDIO_FRAMES,
        Some(a),
        |first, source_rate, channels, data| {
            for (i, frame) in data.chunks_exact(channels).enumerate() {
                let n = (first + i) as u64;
                let from = (n * rate as u64 / source_rate as u64).max(a.offset_samples);
                let to = ((n + 1) * rate as u64)
                    .div_ceil(source_rate as u64)
                    .min(end);
                if from >= to {
                    continue;
                }
                let peak = frame
                    .iter()
                    .map(|v| finite_source(*v).abs())
                    .fold(0f32, f32::max);
                let left = ((from - a.offset_samples) / stride) as usize;
                let right = ((to - 1 - a.offset_samples) / stride) as usize;
                for slot in &mut peaks[left..=right] {
                    *slot = slot.max(peak);
                }
            }
            Ok(())
        },
    )?;
    Ok(peaks)
}
const FFT_INPUT_HINT: usize = 1024;

fn fft_block_sizes(from: u32, rate: u32) -> (usize, usize) {
    let (mut a, mut b) = (from, rate);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    let blocks = FFT_INPUT_HINT.div_ceil((from / a) as usize);
    (blocks * (from / a) as usize, blocks * (rate / a) as usize)
}

pub(crate) fn resample(input: &[[f32; 2]], from: u32, to: u32, limit: usize) -> Res<Vec<[f32; 2]>> {
    let target = (input.len() as f64 * to as f64 / from as f64).round() as usize;
    if target > limit {
        return err("audio_budget_exceeded");
    }
    let mut r = FftFixedInOut::<f32>::new(from as usize, to as usize, FFT_INPUT_HINT, 2)
        .map_err(|_| "audio_resample_failed")?;
    let chunk = r.input_frames_next();
    let delay = r.output_delay();
    let mut channels = [Vec::new(), Vec::new()];
    let mut pos = 0;
    while channels[0].len() < target + delay {
        let mut block = vec![vec![0.; chunk]; 2];
        for i in 0..chunk {
            if let Some(s) = input.get(pos + i) {
                block[0][i] = s[0];
                block[1][i] = s[1];
            }
        }
        let out = r
            .process(&block, None)
            .map_err(|_| "audio_resample_failed")?;
        for ch in 0..2 {
            channels[ch].extend_from_slice(&out[ch]);
        }
        pos += chunk;
    }
    let samples: Vec<_> = (delay..delay + target)
        .map(|i| [channels[0][i], channels[1][i]])
        .collect();
    validate_samples(&samples)?;
    Ok(samples)
}

pub(crate) fn vocal_notes<'a>(
    analysis: &'a VocalAnalysis,
    spec: Option<&VocalEditSpec>,
) -> std::borrow::Cow<'a, [VocalNoteBubble]> {
    let Some(spec) = spec.filter(|s| !s.split_frames.is_empty() || !s.merge_ranges.is_empty())
    else {
        return std::borrow::Cow::Borrowed(&analysis.notes);
    };
    let splits: Vec<_> = spec
        .split_frames
        .iter()
        .map(|&frame| frame as usize)
        .collect();
    let merges: Vec<_> = spec
        .merge_ranges
        .iter()
        .map(|r| r.start_frame as usize..r.end_frame as usize)
        .collect();
    std::borrow::Cow::Owned(vocal::segment_notes(&analysis.track, &splits, &merges))
}

pub(crate) fn vocal_synthesis_plan(
    spec: &VocalEditSpec,
    backend: VocalBackendKind,
) -> VocalSynthesisPlan {
    let degrees: &[usize] = match spec.scale_mode.as_deref() {
        Some("major") => &[0, 2, 4, 5, 7, 9, 11],
        Some("minor") => &[0, 2, 3, 5, 7, 8, 10],
        Some("pentatonic_major") => &[0, 2, 4, 7, 9],
        Some("pentatonic_minor") => &[0, 3, 5, 7, 10],
        _ => &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    };
    let mut scale = [false; 12];
    for &degree in degrees {
        scale[(degree + usize::from(spec.scale_root.unwrap_or(0))) % 12] = true;
    }
    VocalSynthesisPlan {
        strength: spec.strength as f32,
        stability: spec.stability as f32,
        vibrato_preservation: spec.vibrato_preserve as f32,
        scale,
        note_overrides: spec
            .note_overrides
            .iter()
            .map(|n| vocal::NoteOverride {
                start_frame: n.start_frame as usize,
                end_frame: n.end_frame as usize,
                shift_semitones: (n.pitch_shift_cents / 100.0) as f32,
                target_midi: n.target_midi.map(|m| m as f32),
                strength: n.strength.map(|v| v as f32),
                stability: Some((1.0 - (1.0 - spec.stability) * n.drift_scale) as f32),
                vibrato_preservation: Some((spec.vibrato_preserve * n.vibrato_scale) as f32),
                gain_db: n.gain_db as f32,
                bypass: n.bypass,
            })
            .collect(),
        warp: spec
            .warp_anchors
            .windows(2)
            .map(|pair| vocal::TimeWarpSegment {
                source_start: pair[0].src_frame as usize,
                source_end: pair[1].src_frame as usize,
                output_start: pair[0].dst_frame as usize,
                output_end: pair[1].dst_frame as usize,
            })
            .collect(),
        backend,
    }
}

pub(crate) fn validate_vocal_edit(spec: &VocalEditSpec, rate: u32, frames: u64) -> Res<()> {
    if spec.base_sample_rate != rate {
        return err("invalid_vocal_sample_rate");
    }
    spec.validate(Some(frames))
}

pub(crate) fn vocal_source_frames(info: &stream::StreamInfo) -> Res<usize> {
    usize::try_from(info.total_frames)
        .ok()
        .filter(|&n| {
            n <= MAX_AUDIO_FRAMES && info.total_frames <= u64::from(info.sample_rate) * 180
        })
        .ok_or("audio_budget_exceeded".into())
}

pub(crate) fn read_vocal_native(
    source: &stream::AudioStream,
    range: Range<usize>,
) -> Res<Vec<[f32; 2]>> {
    let mut samples = vec![[0.0; 2]; range.len()];
    for (i, chunk) in samples.chunks_mut(stream::MAX_READ_FRAMES).enumerate() {
        let start = range.start + i * stream::MAX_READ_FRAMES;
        source.read(source.info().sample_rate, start as u64, chunk)?;
    }
    Ok(samples)
}

pub(crate) fn analyze_vocal(
    samples: &[[f32; 2]],
    rate: u32,
    config: PitchConfig,
) -> Res<VocalAnalysis> {
    // Native PCM represents mono with two identical lanes, so both the
    // analysis mixdown and linked synthesis preserve the mono signal.
    vocal::analyze(samples, rate, config).map_err(|_| "invalid_vocal_analysis".into())
}

/// The full-source pitch path is identical for queries and WORLD. Keep the
/// waveform bounded even when a long source contributes just one render crop.
pub(crate) fn analyze_vocal_source(
    source: &stream::AudioStream,
    config: PitchConfig,
    token: &CancelToken,
) -> Res<VocalAnalysis> {
    let info = source.info();
    let total = usize::try_from(info.total_frames).map_err(|_| "audio_budget_exceeded")?;
    let track =
        vocal::estimate_pitch_cancellable(total, info.sample_rate, config, token, |range| {
            let native = read_vocal_native(source, range)?;
            Ok(native.into_iter().map(|[l, r]| 0.5 * l + 0.5 * r).collect())
        })?;
    let notes = vocal::segment_notes(&track, &[], &[]);
    source.verify()?;
    token.check()?;
    Ok(VocalAnalysis {
        track,
        notes,
        pitch_marks: Vec::new(),
    })
}

/// Analyze a cold audition on the source's absolute hop grid. Only compact
/// unvoiced metadata is filled outside the PCM window. This analysis is
/// specific to the audition and cannot substitute for the full-source cache.
pub(crate) fn analyze_vocal_window(
    samples: &[[f32; 2]],
    start: usize,
    total: usize,
    rate: u32,
) -> Res<VocalAnalysis> {
    let hop = rate as usize / 200;
    let origin = start.div_ceil(hop) * hop;
    let mut analysis = analyze_vocal(&samples[origin - start..], rate, PitchConfig::default())?;
    let mut frames: Vec<_> = (0..total.div_ceil(hop))
        .map(|i| vocal::PitchFrame {
            start_frame: i * hop,
            ..Default::default()
        })
        .collect();
    for (dst, mut frame) in frames[origin / hop..].iter_mut().zip(analysis.track.frames) {
        frame.start_frame += origin;
        *dst = frame;
    }
    analysis.track.frames = frames;
    analysis.track.source_frames = total;
    for note in &mut analysis.notes {
        note.start_frame += origin;
        note.end_frame += origin;
    }
    for mark in &mut analysis.pitch_marks {
        *mark += origin;
    }
    Ok(analysis)
}

pub(crate) fn vocal_window_source(
    spec: &VocalEditSpec,
    output: Range<usize>,
    total: usize,
) -> Range<usize> {
    use crate::model::vocal_edit::map_dst_to_src_f64;
    let guard = spec.base_sample_rate as usize / 20;
    let source = |frame| map_dst_to_src_f64(&spec.warp_anchors, frame as f64);
    (source(output.start).floor() as usize).saturating_sub(guard)
        ..(source(output.end).ceil() as usize + guard).min(total)
}

pub(crate) fn vocal_psola<'a>(
    analysis: &'a VocalAnalysis,
    spec: &VocalEditSpec,
    plan: &'a VocalSynthesisPlan,
) -> Res<TdPsola<'a>> {
    let notes = vocal_notes(analysis, Some(spec));
    let targets = vocal::compute_target_f0_curve(&analysis.track, &notes, plan);
    Ok(TdPsola::from_targets(analysis, targets, &plan.warp)?)
}

/// Fetch just the native chunk intersections needed by this render block.
/// Preserve the source-zero FFT grid, with one overlap block on each side.
pub(super) fn read_vocal_project(
    source: &stream::AudioStream,
    grid: &VocalGrid<'_>,
    rate: u32,
    start: usize,
    out: &mut [[f32; 2]],
) -> Res<()> {
    let info = source.info();
    let cache = VocalChunkCache::shared();
    if rate == info.sample_rate {
        cache.read(source, grid, start, out)?;
        return Ok(());
    }
    let (input, output) = fft_block_sizes(info.sample_rate, rate);
    let first = (start / output).saturating_sub(1);
    let end = ((start + out.len()).div_ceil(output) + 1) * input;
    let mut edited = vec![[0.; 2]; end.min(info.total_frames as usize) - first * input];
    cache.read(source, grid, first * input, &mut edited)?;
    let samples = resample(&edited, info.sample_rate, rate, MAX_AUDIO_FRAMES)?;
    let offset = start - first * output;
    out.copy_from_slice(
        samples
            .get(offset..offset + out.len())
            .ok_or("audio_resample_failed")?,
    );
    Ok(())
}

/// Opt-in audio_stream_v1 backend. One cache per render or query batch.
/// Parallel renderers pin a stream only while reading the current block.
#[allow(dead_code)]
pub mod stream {
    use super::*;
    use serde::Serialize;
    use std::collections::VecDeque;
    use std::sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    };
    use symphonia::core::{
        codecs::Decoder,
        formats::{FormatReader, SeekMode, SeekTo},
    };

    // Independent limits: 1 MiB native PCM per source, 32 pairs of file
    // handles, bounded read/codec blocks, and aggregate work across all tracks.
    const PAGE: usize = 8192;
    const PAGES: usize = 16;
    const SOURCES: usize = 32;
    pub const MAX_READ_FRAMES: usize = 65536;
    const MAX_WORK: u64 = 1 << 30;
    pub const MAX_BUCKETS: usize = 4096;
    const BUDGET: &str = "audio_budget_exceeded";
    const INVALID: &str = "audio_import_failed";
    const CHANGED: &str = "audio_source_changed";
    const RESAMPLE: &str = "audio_resample_failed";

    #[derive(Clone, Debug, Serialize)]
    pub struct StreamInfo {
        pub sample_rate: u32,
        pub channels: usize,
        pub total_frames: u64,
        pub content_sha256: String,
    }

    impl StreamInfo {
        /// Length in project frames, rounded once at the end of the source.
        pub fn frames_at(&self, rate: u32) -> Res<u64> {
            if !(8000..=192000).contains(&rate) || !(8000..=192000).contains(&self.sample_rate) {
                return err(RESAMPLE);
            }
            let from = u128::from(self.sample_rate);
            u64::try_from((u128::from(self.total_frames) * u128::from(rate) + from / 2) / from)
                .map_err(|_| BUDGET.into())
        }
    }

    #[derive(Clone, Copy, Debug, Serialize, PartialEq)]
    pub struct Peak {
        pub min: f32,
        pub max: f32,
    }

    impl Peak {
        fn merge(&mut self, other: Self) {
            self.min = self.min.min(other.min);
            self.max = self.max.max(other.max);
        }

        fn of(frames: &[[f32; 2]]) -> Self {
            let mut peak = Self {
                min: f32::INFINITY,
                max: f32::NEG_INFINITY,
            };
            for &[l, r] in frames {
                peak.min = peak.min.min(l).min(r);
                peak.max = peak.max.max(l).max(r);
            }
            peak
        }
    }

    #[derive(Debug, Serialize)]
    pub struct WaveformWindow {
        #[serde(flatten)]
        pub source: StreamInfo,
        pub start_sample: u64,
        pub end_sample: u64,
        pub bucket_span: u64,
        pub level: u32,
        pub peaks: Vec<Peak>,
    }

    /// Reuse for every region of the same render, including overlapping copies.
    #[derive(Default)]
    pub struct StreamCache {
        // Least recently used first. A linear lookup is bounded by SOURCES.
        sources: VecDeque<Arc<AudioStream>>,
        work: Arc<AtomicU64>,
    }

    pub struct AudioStream {
        info: StreamInfo,
        pub(in crate::dsp) identity: FileIdentity,
        file: File,
        work: Arc<AtomicU64>,
        reader: Mutex<Reader>,
    }

    impl StreamCache {
        /// Session media reads retain verified file identities and PCM pages,
        /// while each serialized request gets its own work budget.
        pub(crate) fn reset_request_work(&mut self) {
            self.work.store(0, Ordering::Relaxed);
        }

        pub fn get(&mut self, identity: FileIdentity) -> Option<Arc<AudioStream>> {
            let index = self.sources.iter().position(|s| s.identity == identity)?;
            let hit = self.sources.remove(index)?;
            self.sources.push_back(Arc::clone(&hit));
            Some(hit)
        }

        /// Pass Some(region) for project media, None when probing a new import.
        /// Each identity (including mtime and ctime) owns its own page namespace.
        pub fn open(
            &mut self,
            path: &Path,
            expected: Option<&AudioRegion>,
        ) -> Res<Arc<AudioStream>> {
            let missing = if expected.is_some() {
                "audio_source_missing"
            } else {
                "audio_missing"
            };
            let (_, mut file) = open_audio(path, missing)?;
            let identity = FileIdentity::read(&file, missing)?;
            let stream = if let Some(hit) = self.get(identity) {
                hit
            } else {
                let hash = digest(&mut file, missing)?;
                if expected.is_some_and(|a| a.sha256 != hash) {
                    return err(CHANGED);
                }
                if self.sources.len() == SOURCES {
                    // Never evict a reader still in use by a parallel track.
                    let lru = self
                        .sources
                        .iter()
                        .position(|s| Arc::strong_count(s) == 1)
                        .ok_or(BUDGET)?;
                    self.sources.remove(lru);
                }
                let format = probe(path, file.try_clone().map_err(|_| missing)?)?;
                let track = format.default_track().ok_or(INVALID)?;
                let params = &track.codec_params;
                let info = StreamInfo {
                    sample_rate: params.sample_rate.ok_or(INVALID)?,
                    channels: params.channels.ok_or(INVALID)?.count(),
                    total_frames: params.n_frames.filter(|&n| n > 0).ok_or(INVALID)?,
                    content_sha256: hash,
                };
                if !(1..=2).contains(&info.channels) {
                    return err("audio_channels_unsupported");
                }
                if !(8000..=192000).contains(&info.sample_rate)
                    || params
                        .max_frames_per_packet
                        .is_some_and(|n| n > MAX_READ_FRAMES as u64)
                {
                    return err(BUDGET);
                }
                let decoder = symphonia::default::get_codecs()
                    .make(params, &DecoderOptions::default())
                    .map_err(|_| INVALID)?;
                let native = Native {
                    track: track.id,
                    format,
                    decoder,
                    packet: None,
                    pages: Default::default(),
                    summaries: HashMap::new(),
                };
                let stream = Arc::new(AudioStream {
                    info,
                    identity,
                    file,
                    work: Arc::clone(&self.work),
                    reader: Mutex::new(Reader {
                        native,
                        converter: None,
                    }),
                });
                self.sources.push_back(Arc::clone(&stream));
                stream
            };
            let info = stream.info();
            if expected.is_some_and(|a| {
                a.sha256 != info.content_sha256
                    || a.source_sample_rate != info.sample_rate
                    || a.source_frames != info.total_frames
            }) {
                return err(CHANGED);
            }
            stream.verify()?;
            Ok(stream)
        }
    }

    /// Check the declared duration and exercise the final seek and resampler
    /// before committing, using the same bounded reader as playback.
    pub fn inspect_import(path: &Path, rate: u32) -> Res<(StreamInfo, u64)> {
        let stream = StreamCache::default().open(path, None)?;
        let info = stream.info();
        let length = info.frames_at(rate)?;
        if info.total_frames.saturating_add(length) > MAX_WORK {
            return err(BUDGET);
        }
        let last = length.checked_sub(1).ok_or(INVALID)?;
        stream.read(rate, last, &mut [[0.; 2]])?;
        Ok((info.clone(), length))
    }

    impl AudioStream {
        pub fn info(&self) -> &StreamInfo {
            &self.info
        }

        pub(crate) fn verify(&self) -> Res<()> {
            verify_identity(&self.file, self.identity, CHANGED)
        }

        fn charge(&self, frames: u64) -> Res<()> {
            self.work
                .try_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                    used.checked_add(frames).filter(|&n| n <= MAX_WORK)
                })
                .map(|_| ())
                .map_err(|_| BUDGET.into())
        }

        /// Overwrite a stereo window. offset_samples is absolute in the source
        /// at project rate: region.offset_samples + (first - region.position_samples).
        pub fn read(&self, rate: u32, offset_samples: u64, out: &mut [[f32; 2]]) -> Res<()> {
            if out.len() > MAX_READ_FRAMES {
                return err(BUDGET);
            }
            let total = self.info.frames_at(rate)?;
            if offset_samples
                .checked_add(out.len() as u64)
                .is_none_or(|end| end > total)
            {
                return err("invalid_audio_crop");
            }
            let mut reader = self.reader.lock().map_err(|_| INVALID)?;
            self.verify()?;
            self.charge(out.len() as u64)?;
            let Reader { native, converter } = &mut *reader;
            if rate == self.info.sample_rate {
                native.visit(self, offset_samples, out.len(), |i, frames| {
                    out[i..i + frames.len()].copy_from_slice(frames);
                })?;
            } else {
                if converter.as_ref().is_none_or(|c| c.rate != rate) {
                    *converter = Some(Converter::new(self.info.sample_rate, rate)?);
                }
                converter
                    .as_mut()
                    .ok_or(RESAMPLE)?
                    .read(self, native, offset_samples, out)?;
                validate_samples(out)?;
            }
            self.verify()
        }

        /// Signed extrema across channels. Buckets start at start_sample in
        /// native frames, span 2^level frames and clip exactly at end_sample.
        fn waveform_window(
            &self,
            start_sample: u64,
            end_sample: u64,
            buckets: usize,
        ) -> Res<WaveformWindow> {
            if !(1..=MAX_BUCKETS).contains(&buckets)
                || start_sample >= end_sample
                || end_sample > self.info.total_frames
            {
                return err("invalid_waveform_window");
            }
            let span = (end_sample - start_sample)
                .div_ceil(buckets as u64)
                .checked_next_power_of_two()
                .ok_or(BUDGET)?;
            self.verify()?;
            Ok(WaveformWindow {
                source: self.info.clone(),
                start_sample,
                end_sample,
                bucket_span: span,
                level: span.ilog2(),
                peaks: Vec::with_capacity(buckets),
            })
        }

        pub fn waveform(
            &self,
            start_sample: u64,
            end_sample: u64,
            buckets: usize,
        ) -> Res<WaveformWindow> {
            let mut window = self.waveform_window(start_sample, end_sample, buckets)?;
            let mut reader = self.reader.lock().map_err(|_| INVALID)?;
            let mut start = start_sample;
            while start < end_sample {
                let end = start.saturating_add(window.bucket_span).min(end_sample);
                window.peaks.push(reader.native.peak(self, start, end)?);
                start = end;
            }
            self.verify()?;
            Ok(window)
        }

        pub(crate) fn vocal_waveform(
            &self,
            start_sample: u64,
            end_sample: u64,
            buckets: usize,
            edit: &VocalEditSpec,
        ) -> Res<WaveformWindow> {
            let mut window = self.waveform_window(start_sample, end_sample, buckets)?;
            // Cache misses read from this stream, so leave its reader unlocked.
            let grid = VocalGrid::new(self, edit, CancelToken::default())?;
            let cache = VocalChunkCache::shared();
            let len = (end_sample - start_sample) as usize;
            let span = window.bucket_span as usize;
            let mut samples = vec![[0.; 2]; len.min(MAX_READ_FRAMES)];
            for offset in (0..len).step_by(MAX_READ_FRAMES) {
                let block = &mut samples[..(len - offset).min(MAX_READ_FRAMES)];
                cache.read(self, &grid, start_sample as usize + offset, block)?;
                // Both sizes are powers of two. A block either starts on a
                // bucket boundary or continues a single larger bucket.
                if offset % span == 0 {
                    window.peaks.extend(block.chunks(span).map(Peak::of));
                } else {
                    window.peaks[offset / span].merge(Peak::of(block));
                }
            }
            self.verify()?;
            Ok(window)
        }
    }

    struct Reader {
        native: Native,
        converter: Option<Converter>,
    }

    type PcmPage = (u64, Vec<[f32; 2]>);

    struct Native {
        track: u32,
        format: Box<dyn FormatReader>,
        decoder: Box<dyn Decoder>,
        packet: Option<(u64, SampleBuffer<f32>)>,
        pages: [Option<PcmPage>; PAGES],
        summaries: HashMap<u64, Peak>,
    }

    impl Native {
        // Keep the packet straddling a page boundary. Sequential pages never
        // seek or decode it twice. Random reads restart at an accurate timestamp.
        fn fill(&mut self, source: &AudioStream, mut at: u64, out: &mut [[f32; 2]]) -> Res<()> {
            let channels = source.info.channels;
            let mut written = 0;
            while written < out.len() {
                let mut seek = true;
                if let Some((ts, buf)) = &self.packet {
                    let end = ts + (buf.len() / channels) as u64;
                    if (*ts..end).contains(&at) {
                        let skip = (at - ts) as usize * channels;
                        let frames = buf.samples()[skip..].chunks_exact(channels);
                        let count = frames.len().min(out.len() - written);
                        for (dst, frame) in out[written..].iter_mut().zip(frames) {
                            *dst = [finite_source(frame[0]), finite_source(frame[channels - 1])];
                        }
                        written += count;
                        at += count as u64;
                        continue;
                    }
                    seek = at != end;
                }
                self.packet = None;
                if seek {
                    self.format
                        .seek(
                            SeekMode::Accurate,
                            SeekTo::TimeStamp {
                                ts: at,
                                track_id: self.track,
                            },
                        )
                        .map_err(|_| INVALID)?;
                    self.decoder.reset();
                }
                let packet = self.format.next_packet().map_err(|_| INVALID)?;
                if packet.track_id() != self.track || packet.ts() > at {
                    return err(INVALID);
                }
                if packet.dur() > MAX_READ_FRAMES as u64 {
                    return err(BUDGET);
                }
                let data = self.decoder.decode(&packet).map_err(|_| INVALID)?;
                let spec = *data.spec();
                if spec.rate != source.info.sample_rate
                    || spec.channels.count() != channels
                    || packet
                        .ts()
                        .checked_add(data.frames() as u64)
                        .is_none_or(|end| end <= at)
                {
                    return err(INVALID);
                }
                if data.capacity() > MAX_READ_FRAMES {
                    return err(BUDGET);
                }
                source.charge(data.frames() as u64)?;
                let mut buf = SampleBuffer::new(data.frames() as u64, spec);
                buf.copy_interleaved_ref(data);
                self.packet = Some((packet.ts(), buf));
            }
            Ok(())
        }

        fn page(&mut self, source: &AudioStream, index: u64) -> Res<&[[f32; 2]]> {
            let slot = index as usize % PAGES;
            if self.pages[slot]
                .as_ref()
                .is_none_or(|(key, _)| *key != index)
            {
                let start = index * PAGE as u64;
                let len = (source.info.total_frames - start).min(PAGE as u64) as usize;
                let mut page = self.pages[slot]
                    .take()
                    .map(|(_, pcm)| pcm)
                    .unwrap_or_else(|| Vec::with_capacity(PAGE));
                page.resize(len, [0.; 2]);
                self.fill(source, start, &mut page)?;
                self.pages[slot] = Some((index, page));
            }
            Ok(&self.pages[slot].as_ref().ok_or(INVALID)?.1)
        }

        fn visit(
            &mut self,
            source: &AudioStream,
            start: u64,
            len: usize,
            mut visit: impl FnMut(usize, &[[f32; 2]]),
        ) -> Res<()> {
            let mut i = 0;
            while i < len {
                let at = start + i as u64;
                let page = self.page(source, at / PAGE as u64)?;
                let rest = &page[at as usize % PAGE..];
                let count = rest.len().min(len - i);
                visit(i, &rest[..count]);
                i += count;
            }
            Ok(())
        }

        // Merge a bounded coarse layer for complete pages. Only the two
        // clipped edges of a coarse bucket need sample-level extrema.
        fn peak(&mut self, source: &AudioStream, mut at: u64, end: u64) -> Res<Peak> {
            let mut peak = Peak {
                min: f32::INFINITY,
                max: f32::NEG_INFINITY,
            };
            while at < end {
                let index = at / PAGE as u64;
                let from = at as usize % PAGE;
                let len = (end - at).min((PAGE - from) as u64) as usize;
                if len == PAGE {
                    if let Some(summary) = self.summaries.get(&index) {
                        peak.merge(*summary);
                        at += len as u64;
                        continue;
                    }
                }
                source.charge(len as u64)?;
                let summary = Peak::of(&self.page(source, index)?[from..from + len]);
                if len == PAGE && self.summaries.len() < MAX_BUCKETS {
                    self.summaries.insert(index, summary);
                }
                peak.merge(summary);
                at += len as u64;
            }
            Ok(peak)
        }
    }

    // The same FFT grid and delay as resample(). Block k consumes exactly
    // [k*in, (k+1)*in), where in/out = source_rate/project_rate. Overlap-add
    // has one block of history, so a seek only needs to prime block k-1.
    struct Converter {
        rate: u32,
        fft: FftFixedInOut<f32>,
        input: [Vec<f32>; 2],
        output: [Vec<f32>; 2],
        current: Option<u64>,
    }

    impl Converter {
        fn new(from: u32, rate: u32) -> Res<Self> {
            // Coprime rates can force a large FFT even with a 1024-frame hint.
            let (input, output) = fft_block_sizes(from, rate);
            if input.max(output) > MAX_READ_FRAMES {
                return err(BUDGET);
            }
            let fft = FftFixedInOut::new(from as usize, rate as usize, FFT_INPUT_HINT, 2)
                .map_err(|_| RESAMPLE)?;
            Ok(Self {
                rate,
                input: std::array::from_fn(|_| vec![0.; fft.input_frames_next()]),
                output: std::array::from_fn(|_| vec![0.; fft.output_frames_next()]),
                fft,
                current: None,
            })
        }

        fn process(&mut self, source: &AudioStream, native: &mut Native, block: u64) -> Res<()> {
            self.current = None;
            let n = self.input[0].len();
            let start = block.checked_mul(n as u64).ok_or(BUDGET)?;
            let len = source.info.total_frames.saturating_sub(start).min(n as u64) as usize;
            source.charge(self.output[0].len() as u64)?;
            native.visit(source, start, len, |i, frames| {
                for (j, &[l, r]) in frames.iter().enumerate() {
                    self.input[0][i + j] = l;
                    self.input[1][i + j] = r;
                }
            })?;
            for channel in &mut self.input {
                channel[len..].fill(0.);
            }
            self.fft
                .process_into_buffer(&self.input, &mut self.output, None)
                .map_err(|_| RESAMPLE)?;
            self.current = Some(block);
            Ok(())
        }

        fn read(
            &mut self,
            source: &AudioStream,
            native: &mut Native,
            offset: u64,
            mut out: &mut [[f32; 2]],
        ) -> Res<()> {
            let width = self.output[0].len() as u64;
            let mut pos = offset
                .checked_add(self.fft.output_delay() as u64)
                .ok_or(BUDGET)?;
            while !out.is_empty() {
                let block = pos / width;
                if self.current != Some(block) {
                    if block == 0 || self.current != Some(block - 1) {
                        self.fft.reset();
                        if block > 0 {
                            self.process(source, native, block - 1)?;
                        }
                    }
                    self.process(source, native, block)?;
                }
                let first = (pos % width) as usize;
                let count = out.len().min(width as usize - first);
                for (dst, i) in out.iter_mut().zip(first..first + count) {
                    *dst = [self.output[0][i], self.output[1][i]];
                }
                pos += count as u64;
                out = &mut out[count..];
            }
            Ok(())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::atomic::Ordering::Relaxed;

        fn writer(path: &Path, channels: u16) -> hound::WavWriter<BufWriter<File>> {
            hound::WavWriter::create(
                path,
                hound::WavSpec {
                    channels,
                    sample_rate: 48000,
                    bits_per_sample: 16,
                    sample_format: hound::SampleFormat::Int,
                },
            )
            .unwrap()
        }

        fn region(path: &Path, info: &StreamInfo, rate: u32) -> AudioRegion {
            AudioRegion {
                region_id: "region-1".into(),
                position_samples: 501,
                length_samples: info.frames_at(rate).unwrap(),
                source: "source.wav".into(),
                source_path: path.to_str().unwrap().into(),
                source_sample_rate: info.sample_rate,
                source_frames: info.total_frames,
                sha256: info.content_sha256.clone(),
                offset_samples: 0,
                gain_db: 0.0,
                fade_in_samples: 0,
                fade_out_samples: 0,
                vocal_edit: None,
                vocal_split_context: None,
            }
        }

        fn cached_bytes(stream: &AudioStream) -> usize {
            stream
                .reader
                .lock()
                .unwrap()
                .native
                .pages
                .iter()
                .flatten()
                .map(|(_, pcm)| pcm.capacity() * size_of::<[f32; 2]>())
                .sum()
        }

        // L1-stream-180s: compare independent readers, including cold seeks,
        // without materializing either complete signal in memory.
        #[test]
        fn l1_stream_180s() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("source.wav");
            let mut wav = writer(&path, 1);
            let cycle: [i16; 480] = std::array::from_fn(|i| {
                ((i as f64 * std::f64::consts::TAU / 480.).sin() * 16384.) as i16
            });
            for i in 0..180 * 48000 {
                wav.write_sample(cycle[i % cycle.len()]).unwrap();
            }
            wav.finalize().unwrap();

            let whole = StreamCache::default().open(&path, None).unwrap();
            let mut cache = StreamCache::default();
            let rate = 44100;
            let original = region(&path, whole.info(), rate);
            let split = cache.open(&path, Some(&original)).unwrap();
            assert_eq!(original.length_samples, 180 * 44100);
            let mut reference = vec![[0.; 2]; MAX_READ_FRAMES];
            let mut actual = reference.clone();
            let mut last = 0.;
            let mut regions = 0;
            for start in (0..original.length_samples).step_by(MAX_READ_FRAMES) {
                let n = (original.length_samples - start).min(MAX_READ_FRAMES as u64) as usize;
                whole.read(rate, start, &mut reference[..n]).unwrap();
                // Read slices in reverse order to force overlap priming at
                // non-integral phases, including a single-frame region.
                let mut end = n;
                while end > 0 {
                    let len = [1, 11003, 8179, 16385][regions % 4].min(end);
                    let first = end - len;
                    let mut part = original.clone();
                    part.offset_samples = start + first as u64;
                    part.position_samples += part.offset_samples;
                    part.length_samples = len as u64;
                    let s = cache.open(&path, Some(&part)).unwrap();
                    assert!(Arc::ptr_eq(&split, &s));
                    s.read(rate, part.offset_samples, &mut actual[first..end])
                        .unwrap();
                    regions += 1;
                    end = first;
                }
                for i in 0..n {
                    assert_eq!(reference[i].map(f32::to_bits), actual[i].map(f32::to_bits));
                    // A 100 Hz sine at -6 dBFS changes by at most ~0.0072 per frame.
                    assert!((actual[i][0] - last).abs() < 0.009);
                    last = actual[i][0];
                }
                for stream in [&whole, &split] {
                    assert!(cached_bytes(stream) <= PAGES * PAGE * size_of::<[f32; 2]>());
                }
            }
            assert!(regions > 500);
            assert_eq!(cache.sources.len(), 1);
            assert_eq!(cached_bytes(&split), 1024 * 1024);
            for at in [PAGE - 1, PAGE * 257 - 1, 180 * 48000 - 2] {
                let mut native = [[0.; 2]; 2];
                split.read(48000, at as u64, &mut native).unwrap();
                for (i, frame) in native.iter().enumerate() {
                    assert_eq!(*frame, [cycle[(at + i) % cycle.len()] as f32 / 32768.; 2]);
                }
            }
        }

        #[test]
        fn random_windows_match_full_fft_including_delay_and_last_frame() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("source.wav");
            crate::test_fixtures::wav(&path, 24000, 16, false, 2);
            let stream = StreamCache::default().open(&path, None).unwrap();
            for rate in [44100, 48000, 16000] {
                let reference = decode(&path, rate, MAX_AUDIO_FRAMES, None, &mut 0).unwrap();
                let n = reference.samples.len();
                for start in [n - 1, 991, 0, n - 137, 1, n / 2] {
                    let mut out = vec![[0.; 2]; 333.min(n - start)];
                    stream.read(rate, start as u64, &mut out).unwrap();
                    for (actual, expected) in out.iter().zip(&reference.samples[start..]) {
                        assert_eq!(actual.map(f32::to_bits), expected.map(f32::to_bits));
                    }
                }
            }
        }

        #[test]
        fn waveform_levels_clip_edges_and_preserve_legacy_summary() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("source.wav");
            let mut wav = writer(&path, 2);
            for i in 0..PAGE * 4 {
                wav.write_sample(if i == PAGE - 2 { i16::MIN } else { -8192i16 })
                    .unwrap();
                wav.write_sample(if i == PAGE { 24576i16 } else { 4096i16 })
                    .unwrap();
            }
            wav.finalize().unwrap();
            let s = StreamCache::default().open(&path, None).unwrap();
            let a = region(&path, s.info(), 48000);
            let full = s.waveform(0, a.source_frames, 2).unwrap();
            assert_eq!((full.source.sample_rate, full.source.channels), (48000, 2));
            assert_eq!(full.source.total_frames, (PAGE * 4) as u64);
            assert_eq!(full.source.content_sha256, a.sha256);
            assert_eq!((full.level, full.bucket_span), (14, 16384));
            let base = Peak {
                min: -0.25,
                max: 0.125,
            };
            assert_eq!(
                full.peaks,
                [
                    Peak {
                        min: -1.,
                        max: 0.75
                    },
                    base
                ]
            );
            let used = s.work.load(Relaxed);
            assert_eq!(s.waveform(0, a.source_frames, 4).unwrap().peaks.len(), 4);
            assert_eq!(s.work.load(Relaxed), used);
            let zoom = s.waveform(8191, 8194, 80).unwrap();
            assert_eq!((zoom.level, zoom.bucket_span), (0, 1));
            assert_eq!(
                zoom.peaks,
                [
                    base,
                    Peak {
                        min: -0.25,
                        max: 0.75
                    },
                    base
                ]
            );
            let partial = s.waveform(8191, 8194, 2).unwrap();
            assert_eq!(partial.peaks, [zoom.peaks[1], base]);
            for args in [
                (0, 1, 0),
                (2, 1, 1),
                (0, 1, MAX_BUCKETS + 1),
                (0, a.source_frames + 1, 1),
            ] {
                assert!(s.waveform(args.0, args.1, args.2).is_err());
            }
            let legacy = super::super::waveform(&a, 48000, &mut 0).unwrap();
            assert_eq!(legacy.len(), 256);
            assert_eq!(&legacy[63..66], &[1., 0.75, 0.25]);
        }

        #[test]
        fn stream_budgets_and_identity_are_independent_of_region_count() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("source.wav");
            crate::test_fixtures::wav(&path, 48000, 16, false, 1);
            let mut cache = StreamCache::default();
            let s = cache.open(&path, None).unwrap();
            let mut a = region(&path, s.info(), 48000);
            a.sha256.clear();
            assert_eq!(cache.open(&path, Some(&a)).err().unwrap(), CHANGED);
            assert_eq!(
                s.read(48000, 0, &mut vec![[0.; 2]; MAX_READ_FRAMES + 1])
                    .unwrap_err(),
                BUDGET
            );
            assert!(s.read(48000, u64::MAX, &mut [[0.; 2]]).is_err());
            assert_eq!(cache.work.load(Relaxed), 0);
            for i in 1..SOURCES {
                let copy = dir.path().join(format!("{i}.wav"));
                std::fs::copy(&path, &copy).unwrap();
                cache.open(&copy, None).unwrap();
            }
            let copy = dir.path().join("extra.wav");
            std::fs::copy(&path, &copy).unwrap();
            let first = Arc::downgrade(&cache.sources[1]);
            let second = Arc::downgrade(&cache.sources[2]);
            cache.open(&dir.path().join("1.wav"), None).unwrap();
            cache.open(&copy, None).unwrap();
            assert_eq!(cache.sources.len(), SOURCES);
            assert!(first.upgrade().is_some());
            assert!(second.upgrade().is_none());
            let reopened = cache.open(&dir.path().join("2.wav"), None).unwrap();
            assert_eq!(cache.sources.len(), SOURCES);
            assert!(Arc::ptr_eq(&reopened.work, &s.work));
            let hit = cache.open(&path, None).unwrap();
            hit.read(48000, 0, &mut [[0.; 2]]).unwrap();
            assert!(cache.work.load(Relaxed) > 1);
            cache.work.store(MAX_WORK - 1, Relaxed);
            hit.read(48000, 0, &mut [[0.; 2]]).unwrap();
            assert_eq!(s.read(48000, 0, &mut [[0.; 2]]).unwrap_err(), BUDGET);
            std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap()
                .write_all(&[0])
                .unwrap();
            assert_eq!(s.read(48000, 0, &mut [[0.; 2]]).unwrap_err(), CHANGED);
        }
    }
}

pub fn validate_samples(samples: &[[f32; 2]]) -> Res<()> {
    if samples.iter().flatten().all(|s| s.is_finite()) {
        Ok(())
    } else {
        err("non_finite_audio")
    }
}

pub fn wav_bytes(frames: usize) -> Res<u32> {
    float_wav_data_size(frames, 2)
}

fn float_wav_data_size(frames: usize, channels: u16) -> Res<u32> {
    frames
        .checked_mul(4 * usize::from(channels))
        .filter(|&bytes| bytes <= u32::MAX as usize - 36)
        .map(|bytes| bytes as u32)
        .ok_or("wav_capacity_exceeded".into())
}

const WRITE_BUFFER: usize = 8192;
pub(super) const WRITER_BYTES: usize = size_of::<Wav>() + WRITE_BUFFER;

pub struct Wav<'a> {
    output: Option<(state::Stage<'a>, BufWriter<File>)>,
    remaining: usize,
    trim: Option<f32>,
    metrics: Metrics,
}

fn wav_io_error(error: std::io::Error, fallback: &str) -> String {
    use std::io::ErrorKind;
    match error.kind() {
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => "export_disk_full",
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => "export_permission_denied",
        _ => fallback,
    }
    .into()
}

fn write_float_wav_header(mut writer: impl Write, rate: u32, bytes: u32, channels: u16) -> Res<()> {
    let block_align = channels * 4;
    let byte_rate = rate
        .checked_mul(u32::from(block_align))
        .ok_or("export_failed")?;
    let fields: &[&[u8]] = &[
        b"RIFF",
        &(bytes + 36).to_le_bytes(),
        b"WAVEfmt ",
        &16u32.to_le_bytes(),
        &3u16.to_le_bytes(),
        &channels.to_le_bytes(),
        &rate.to_le_bytes(),
        &byte_rate.to_le_bytes(),
        &block_align.to_le_bytes(),
        &32u16.to_le_bytes(),
        b"data",
        &bytes.to_le_bytes(),
    ];
    for field in fields {
        writer
            .write_all(field)
            .map_err(|error| wav_io_error(error, "export_failed"))?;
    }
    Ok(())
}

pub(crate) fn vocal_preview_wav(samples: &[[f32; 2]], rate: u32, channels: usize) -> Res<Vec<u8>> {
    validate_samples(samples)?;
    let bytes = float_wav_data_size(samples.len(), channels as u16)?;
    let mut wav = Vec::with_capacity(44 + bytes as usize);
    write_float_wav_header(&mut wav, rate, bytes, channels as u16)?;
    for frame in samples {
        for sample in &frame[..channels] {
            wav.extend_from_slice(&sample.to_le_bytes());
        }
    }
    Ok(wav)
}

impl<'a> Wav<'a> {
    pub fn new(
        target: Option<&'a state::Target>,
        rate: u32,
        frames: usize,
        modern: bool,
        trim: Option<f32>,
    ) -> Res<Self> {
        let Some(target) = target else {
            return Ok(Self {
                output: None,
                remaining: frames,
                trim,
                metrics: Metrics::new(rate, modern),
            });
        };
        let bytes = wav_bytes(frames)?;
        let (stage, file) =
            target.stage_with_open_error(|error| wav_io_error(error, "atomic_open_failed"))?;
        let mut writer = BufWriter::with_capacity(WRITE_BUFFER, file);
        write_float_wav_header(&mut writer, rate, bytes, 2)?;
        Ok(Self {
            output: Some((stage, writer)),
            remaining: frames,
            trim,
            metrics: Metrics::new(rate, modern),
        })
    }

    pub fn write(&mut self, samples: &mut [[f32; 2]]) -> Res<()> {
        self.remaining = self
            .remaining
            .checked_sub(samples.len())
            .ok_or("export_failed")?;
        // Only the final Master writer receives trim. Both mixers have already
        // applied automation and the last limiter, including the tail.
        if let Some(gain) = self.trim {
            for sample in samples.iter_mut().flatten() {
                *sample *= gain;
            }
        }
        // Metrics and encoding use the same validated floating-point samples.
        self.metrics.add(samples)?;
        let Some((_, writer)) = &mut self.output else {
            return Ok(());
        };
        for frame in samples {
            for sample in frame {
                writer
                    .write_all(&sample.to_le_bytes())
                    .map_err(|error| wav_io_error(error, "export_failed"))?;
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> Res<(Option<state::Stage<'a>>, Metrics)> {
        if self.remaining != 0 {
            return err("export_failed");
        }
        let stage = if let Some((stage, mut writer)) = self.output {
            writer
                .flush()
                .map_err(|error| wav_io_error(error, "export_failed"))?;
            writer
                .get_ref()
                .sync_all()
                .map_err(|error| wav_io_error(error, "export_failed"))?;
            Some(stage)
        } else {
            None
        };
        if let Some(mut meter) = self.metrics.meter.take() {
            self.metrics.ebu = meter.report(self.metrics.rms());
        }
        Ok((stage, self.metrics))
    }
}

pub struct Metrics {
    meter: Option<super::meter::Meter>,
    pub ebu: serde_json::Value,
    rate: u32,
    frames: usize,
    peak: f64,
    sum: f64,
    clipped: u64,
    window_len: usize,
    window_frames: usize,
    window_power: f64,
    active: usize,
    windows: usize,
}
impl Metrics {
    fn new(rate: u32, modern: bool) -> Self {
        Self {
            meter: modern.then(|| super::meter::Meter::new(rate)),
            ebu: serde_json::Value::Null,
            rate,
            frames: 0,
            peak: 0.,
            sum: 0.,
            clipped: 0,
            window_len: (rate as usize / 20).max(1),
            window_frames: 0,
            window_power: 0.,
            active: 0,
            windows: 0,
        }
    }
    fn add(&mut self, samples: &[[f32; 2]]) -> Res<()> {
        validate_samples(samples)?;
        if let Some(meter) = &mut self.meter {
            meter.add(samples);
        }
        self.frames += samples.len();
        for frame in samples {
            for &sample in frame {
                let x = sample as f64;
                self.peak = self.peak.max(x.abs());
                self.sum += x * x;
                self.window_power += x * x;
                self.clipped += u64::from(x.abs() >= 1.);
            }
            self.window_frames += 1;
            if self.window_frames == self.window_len {
                self.active += usize::from(self.window_active());
                self.windows += 1;
                self.window_frames = 0;
                self.window_power = 0.;
            }
        }
        Ok(())
    }
    fn window_active(&self) -> bool {
        self.window_power > 1e-6 * (self.window_frames * 2) as f64
    }
    fn rms(&self) -> f64 {
        (self.sum / (self.frames.max(1) * 2) as f64).sqrt()
    }
    pub fn basic(&self) -> serde_json::Value {
        let rms = self.rms();
        serde_json::json!({"sample_rate":self.rate,"channels":2,"frames":self.frames,
            "duration_seconds":self.frames as f64/self.rate as f64,"peak":self.peak,"rms":rms,
            "clipped":self.clipped,"non_silent":self.peak>1e-3&&rms>1e-4})
    }
    pub fn acoustic(&self) -> serde_json::Value {
        let active = self.active + usize::from(self.window_active());
        let windows = self.windows + usize::from(self.window_frames != 0);
        let db = |v: f64| 20. * v.max(1e-6).log10();
        let peak = db(self.peak);
        let rms = db(self.rms());
        let mut result = serde_json::json!({"peak_dbfs":peak,"rms_dbfs":rms,
            "active_ratio":active as f64/windows.max(1) as f64,"clipping":self.clipped>0,
            "clipped_samples":self.clipped,"silent":active==0,
            "suggested_gain_db":if active==0 {0.}else{(-3.-peak).min(-18.-rms).clamp(-120.,6.)}});
        if !self.ebu.is_null() {
            result["ebu_r128"] = self.ebu.clone();
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn region_fixture(path: &Path) -> AudioRegion {
        crate::test_fixtures::wav(path, 24000, 16, false, 1);
        let source = decode(path, 48000, MAX_AUDIO_FRAMES, None, &mut 0).unwrap();
        AudioRegion {
            region_id: "region-1".into(),
            position_samples: 0,
            length_samples: source.samples.len() as u64,
            source: "source.wav".into(),
            source_path: path.to_str().unwrap().into(),
            source_sample_rate: source.rate,
            source_frames: source.frames as u64,
            sha256: source.hash,
            offset_samples: 0,
            gain_db: 0.0,
            fade_in_samples: 0,
            fade_out_samples: 0,
            vocal_edit: None,
            vocal_split_context: None,
        }
    }

    #[test]
    fn audio_region_pcm_decodes_once_for_canonical_alias_and_different_crop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.wav");
        let region = region_fixture(&path);
        let mut copy = region.clone();
        copy.region_id = "region-2".into();
        copy.position_samples = 400;
        copy.offset_samples = 200;
        copy.length_samples = 500;
        fs::create_dir(dir.path().join("sub")).unwrap();
        copy.source_path = dir
            .path()
            .join("sub/../source.wav")
            .to_str()
            .unwrap()
            .into();

        let mut cache = RenderAudioCache::default();
        let pcm = cache.load(&region, 48000).unwrap();
        let reused = cache.load(&copy, 48000).unwrap();
        assert!(Arc::ptr_eq(&pcm, &reused));
        assert_eq!(cache.decode_count, 1);
        assert_eq!(pcm.len() as u64, region.length_samples);
        assert_eq!(cache.bytes_read, 2 * fs::metadata(&path).unwrap().len());

        let native = cache.load(&copy, 24000).unwrap();
        assert!(!Arc::ptr_eq(&pcm, &native));
        assert_eq!(native.len() as u64, region.source_frames);
        assert_eq!(cache.decode_count, 2);

        // A hard link has the same contents and file identity but a different canonical path.
        let link = dir.path().join("link.wav");
        fs::hard_link(&path, &link).unwrap();
        let current = cache.load(&region, 48000).unwrap();
        copy.source_path = link.to_str().unwrap().into();
        let linked = cache.load(&copy, 48000).unwrap();
        assert!(!Arc::ptr_eq(&current, &linked));
        assert_eq!(*current, *linked);
    }

    #[test]
    fn audio_region_pcm_rechecks_digest_identity_and_source_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.wav");
        let region = region_fixture(&path);
        let mut cache = RenderAudioCache::default();
        let pcm = cache.load(&region, 48000).unwrap();

        let mut wrong = region.clone();
        wrong.source_frames += 1;
        assert_eq!(
            cache.load(&wrong, 48000).unwrap_err(),
            "audio_source_changed"
        );
        wrong.source_frames = region.source_frames;
        wrong.source_sample_rate += 1;
        assert_eq!(
            cache.load(&wrong, 48000).unwrap_err(),
            "audio_source_changed"
        );

        let original = dir.path().join("original.wav");
        fs::rename(&path, &original).unwrap();
        fs::copy(&original, &path).unwrap();
        let replaced = cache.load(&region, 48000).unwrap();
        assert!(!Arc::ptr_eq(&pcm, &replaced));
        assert_eq!(*pcm, *replaced);

        let mut changed = fs::read(&path).unwrap();
        *changed.last_mut().unwrap() ^= 1;
        fs::write(&path, changed).unwrap();
        assert_eq!(
            cache.load(&region, 48000).unwrap_err(),
            "audio_source_changed"
        );
    }

    #[test]
    fn audio_region_pcm_charges_source_bytes_on_cache_hits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.wav");
        let region = region_fixture(&path);
        let mut cache = RenderAudioCache::default();
        cache.load(&region, 48000).unwrap();

        let source_bytes = fs::metadata(path).unwrap().len();
        cache.bytes_read = MAX_SOURCE_BYTES - source_bytes;
        cache.load(&region, 48000).unwrap();
        assert_eq!(cache.bytes_read, MAX_SOURCE_BYTES);
        assert_eq!(
            cache.load(&region, 48000).unwrap_err(),
            "audio_budget_exceeded"
        );
        assert_eq!(cache.decode_count, 1);
    }
}
