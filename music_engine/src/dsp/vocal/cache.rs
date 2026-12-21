//! Absolute native-rate WORLD grid shared by offline rendering and auditions.
//! Only pitch metadata and cropped PCM survive a build. In particular, neither
//! WORLD matrix nor any region-sized PCM buffer belongs to a render graph.
use super::{
    compute_target_f0_curve, TimeWarpSegment, VocalAnalysis, VocalBackendKind, VocalFrameTarget,
    WorldBypass,
};
use crate::{
    dsp::audio_io::{self, stream::AudioStream},
    model::{err, vocal_edit::map_dst_to_src_f64, Res, VocalEditSpec},
};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    ops::Range,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, Weak},
    time::Duration,
};

type Frame = [f32; 2];
const BUDGET: usize = 64 * 1024 * 1024;
const MAX_ENTRIES: usize = 64;
const MAX_TRACK_BYTES: usize = 4 * 1024 * 1024;
const CACHE_OVERHEAD: usize = 64 * 1024;
const MAX_BUILDS: usize = 2;
const REBUILD: &str = "vocal_cache_rebuild_failed";
const SYNTH: &str = "vocal_synth_failed";

/// Clones identify one request generation. Hold the generation lock through
/// publication so invalidation cannot race a successful final check.
#[derive(Clone, Default)]
pub(crate) struct CancelToken {
    current: Arc<Mutex<u64>>,
    generation: u64,
    file: Option<Arc<PathBuf>>,
}

impl CancelToken {
    pub(crate) fn for_render(file: Option<&Path>) -> Self {
        Self {
            file: file.map(|p| Arc::new(p.into())),
            ..Self::default()
        }
    }

    #[cfg_attr(not(test), allow(dead_code))] // Also used by asynchronous candidate auditions.
    pub(crate) fn next_generation(&self) -> Res<Self> {
        let mut current = self.current.lock().map_err(|_| REBUILD)?;
        *current = current.checked_add(1).ok_or(REBUILD)?;
        Ok(Self {
            generation: *current,
            ..self.clone()
        })
    }

    pub(crate) fn check(&self) -> Res<()> {
        self.live().map(drop)
    }

    fn live(&self) -> Res<MutexGuard<'_, u64>> {
        let current = self.current.lock().map_err(|_| REBUILD)?;
        if *current != self.generation || self.file.as_ref().is_some_and(|p| p.exists()) {
            return err("render_cancelled");
        }
        Ok(current)
    }
}

#[derive(Debug)]
struct Chunk {
    // Core plus a right-hand overlap. The next core fades in over this tail.
    audible: Range<usize>,
    guarded: Range<usize>,
    input: Range<usize>,
}

fn partition(
    spec: &VocalEditSpec,
    total: usize,
    core: Range<usize>,
    chunks: &mut Vec<Chunk>,
) -> Res<()> {
    let rate = spec.base_sample_rate as usize;
    let guard = rate / 2;
    let guarded = core.start.saturating_sub(guard)..(core.end + guard).min(total);
    let inverse = |i: usize| map_dst_to_src_f64(&spec.warp_anchors, i as f64);
    // Include both interpolation neighbours even on a stretched last hop.
    let end =
        (inverse(guarded.end).ceil() as usize).max(inverse(guarded.end - 1).ceil() as usize + 1);
    let input = inverse(guarded.start).floor() as usize..end.min(total);
    // Reserve ten hops at a physical boundary for voiced edge extension.
    let edges = usize::from(guarded.start == 0) + usize::from(guarded.end == total);
    let limit = 21 * rate / 2;
    if input.len().max(guarded.len()) + edges * EDGE_HOPS * (rate / 200) > limit {
        let mid = core.start + core.len() / 2;
        if mid == core.start {
            return err(REBUILD);
        }
        partition(spec, total, core.start..mid, chunks)?;
        return partition(spec, total, mid..core.end, chunks);
    }
    chunks.push(Chunk {
        audible: core.start..(core.end + rate / 20).min(total),
        guarded,
        input,
    });
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct SourceKey {
    sha256: [u8; 64],
    rate: u32,
    channels: usize,
    frames: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Key {
    source: SourceKey,
    spec: [u8; 32],
    backend: VocalBackendKind,
    index: usize,
}

/// Prepared once per region. The grid depends on the whole edit and source,
/// never on a split, project offset, resampler block or requested crop.
pub(crate) struct VocalGrid<'a> {
    spec: &'a VocalEditSpec,
    key: Key,
    chunks: Vec<Chunk>,
    token: CancelToken,
}

impl<'a> VocalGrid<'a> {
    pub(crate) fn new(
        source: &AudioStream,
        spec: &'a VocalEditSpec,
        token: CancelToken,
    ) -> Res<Self> {
        let info = source.info();
        audio_io::validate_vocal_edit(spec, info.sample_rate, info.total_frames)?;
        // No whole-source PCM allocation here. Only the absolute hop grid
        // scales with duration. Bound it before building any chunk.
        let frames = usize::try_from(info.total_frames).map_err(|_| "audio_budget_exceeded")?;
        let hops = frames.div_ceil(info.sample_rate as usize / 200);
        if hops > MAX_TRACK_BYTES / size_of::<super::PitchFrame>() {
            return err("audio_budget_exceeded");
        }
        let source = SourceKey {
            sha256: info
                .content_sha256
                .as_bytes()
                .try_into()
                .map_err(|_| REBUILD)?,
            rate: info.sample_rate,
            channels: info.channels,
            frames,
        };
        let key = Key {
            source,
            spec: Sha256::digest(serde_json::to_vec(spec).map_err(|_| REBUILD)?).into(),
            backend: VocalBackendKind::WorldBypass,
            index: 0,
        };
        let mut chunks = Vec::new();
        let step = 8 * info.sample_rate as usize;
        for start in (0..frames).step_by(step) {
            partition(spec, frames, start..(start + step).min(frames), &mut chunks)?;
        }
        Ok(Self {
            spec,
            key,
            chunks,
            token,
        })
    }

    fn build(&self, source: &AudioStream, chunk: &Chunk, prior: Option<Prepared>) -> Res<Entry> {
        let mut plan = audio_io::vocal_synthesis_plan(self.spec, self.key.backend);
        let prepared = match prior {
            Some(prepared) => prepared,
            None => {
                let analysis =
                    audio_io::analyze_vocal_source(source, Default::default(), &self.token)?;
                Prepared {
                    analysis: Arc::new(analysis),
                    targets: None,
                }
            }
        };
        let analysis = prepared.analysis;
        let curve = prepared.targets.unwrap_or_else(|| {
            let notes = audio_io::vocal_notes(&analysis, Some(self.spec));
            compute_target_f0_curve(&analysis.track, &notes, &plan).into()
        });
        self.token.check()?;
        let mut native =
            audio_io::read_vocal_native(source, chunk.input.clone()).map_err(|_| REBUILD)?;
        // WORLD indexes the curve in absolute source hops, including warp
        // interpolation neighbours. Edge padding must never mutate the cache.
        let mut targets = curve.to_vec();
        let mut padded = Arc::clone(&analysis);
        let (left, right) = extend_edges(
            chunk,
            &mut native,
            &mut padded,
            &mut targets,
            &mut plan.warp,
        );
        let gain = targets.iter().map(|t| t.gain_linear).fold(1., f32::max);
        let world = WorldBypass::from_targets(&padded, targets, &plan.warp).map_err(|_| SYNTH)?;
        drop(self.token.live()?);
        let mut out = world
            .synthesize_window(
                &native,
                chunk.input.start,
                chunk.guarded.start,
                chunk.guarded.end + left + right,
            )
            .map_err(|_| SYNTH)?;
        audio_io::validate_samples(&out).map_err(|_| SYNTH)?;
        match_voiced_peak(
            &native,
            &mut out,
            chunk,
            &plan.warp,
            gain,
            padded.track.hop_samples,
        );
        source.verify()?;
        let first = left + chunk.audible.start - chunk.guarded.start;
        let pcm = out.get(first..first + chunk.audible.len()).ok_or(REBUILD)?;
        Ok(Entry {
            analysis,
            pcm: pcm.into(),
            curve,
        })
    }
}

/// A new excitation can concentrate energy into much higher peaks. Use one
/// linked attenuation for the guarded block, allowing the requested gain.
/// Ramp inside the wet runs only so consonants stay sample-exact.
fn match_voiced_peak(
    native: &[Frame],
    out: &mut [Frame],
    chunk: &Chunk,
    warp: &[TimeWarpSegment],
    gain: f32,
    hop: usize,
) {
    let peak = |pcm: &[Frame]| pcm.iter().flatten().map(|x| x.abs()).fold(0., f32::max);
    let reference = peak(native) * gain;
    let rendered = peak(out);
    if rendered <= reference || reference == 0. {
        return;
    }
    let reduction = 1. - reference / rendered;
    let dry = |i: usize| {
        if warp.is_empty() {
            return native[i];
        }
        let pos = chunk.guarded.start + i;
        let s = &warp[warp.partition_point(|s| s.output_end <= pos)];
        let local = s.source_start as f64
            + (pos - s.output_start) as f64 * (s.source_end - s.source_start) as f64
                / (s.output_end - s.output_start) as f64
            - chunk.input.start as f64;
        let a = (local as usize).min(native.len() - 1);
        let b = (a + 1).min(native.len() - 1);
        std::array::from_fn(|ch| {
            let x = native[a][ch] as f64;
            (x + (native[b][ch] as f64 - x) * local.fract()) as f32
        })
    };
    let mut i = 0;
    while i < out.len() {
        if out[i] == dry(i) {
            i += 1;
            continue;
        }
        let start = i;
        while i < out.len() && out[i] != dry(i) {
            i += 1;
        }
        let len = i - start;
        for (j, frame) in out[start..i].iter_mut().enumerate() {
            let fade = j.min(len - j - 1).min(hop) as f32 / hop as f32;
            let scale = 1. - reduction * fade;
            frame[0] *= scale;
            frame[1] *= scale;
        }
    }
}

const EDGE_HOPS: usize = 10;

/// A recording may start or end in the middle of a vowel. Without real
/// neighbours WORLD's endpoint voicing gate would crossfade that vowel back
/// to its original pitch. Continue the edge period and its already computed
/// target outside the file, then crop the extension after synthesis.
fn extend_edges(
    chunk: &Chunk,
    native: &mut Vec<Frame>,
    analysis: &mut Arc<VocalAnalysis>,
    targets: &mut Vec<VocalFrameTarget>,
    warp: &mut Vec<TimeWarpSegment>,
) -> (usize, usize) {
    let track = &analysis.track;
    let total = track.source_frames;
    let hop = track.hop_samples;
    let period = |i: usize| {
        let f = track.frames[i];
        if f.f0_hz > 0. && f.voiced_probability > 0.3 && targets[i].voiced_override != Some(false) {
            (track.sample_rate as f32 / f.f0_hz).round() as usize
        } else {
            0
        }
    };
    let first = period(0);
    let last = period(targets.len() - 1);
    let left = if chunk.guarded.start == 0 && (1..=native.len()).contains(&first) {
        EDGE_HOPS * hop
    } else {
        0
    };
    let right = if chunk.guarded.end == total && (1..=native.len()).contains(&last) {
        EDGE_HOPS * hop
    } else {
        0
    };
    if left + right == 0 {
        return (0, 0);
    }
    let track = &mut Arc::make_mut(analysis).track;
    if left != 0 {
        let prefix: Vec<_> = (0..left)
            .rev()
            .map(|i| native[first - 1 - i % first])
            .collect();
        native.splice(..0, prefix);
        track
            .frames
            .splice(..0, std::iter::repeat_n(track.frames[0], EDGE_HOPS));
        targets.splice(..0, std::iter::repeat_n(targets[0], EDGE_HOPS));
        if !warp.is_empty() {
            for s in warp.iter_mut() {
                s.source_start += left;
                s.source_end += left;
                s.output_start += left;
                s.output_end += left;
            }
            warp.insert(
                0,
                TimeWarpSegment {
                    source_start: 0,
                    source_end: left,
                    output_start: 0,
                    output_end: left,
                },
            );
        }
    }
    if right != 0 {
        for _ in 0..right {
            native.push(native[native.len() - last]);
        }
        let n = targets.len();
        track.frames.resize(n + EDGE_HOPS, track.frames[n - 1]);
        targets.resize(n + EDGE_HOPS, targets[n - 1]);
        if !warp.is_empty() {
            let start = left + total;
            warp.push(TimeWarpSegment {
                source_start: start,
                source_end: start + right,
                output_start: start,
                output_end: start + right,
            });
        }
    }
    track.source_frames += left + right;
    for (i, frame) in track.frames.iter_mut().enumerate() {
        frame.start_frame = i * hop;
    }
    (left, right)
}

struct Prepared {
    analysis: Arc<VocalAnalysis>,
    targets: Option<Arc<[VocalFrameTarget]>>,
}

struct Entry {
    analysis: Arc<VocalAnalysis>,
    pcm: Arc<[Frame]>,
    curve: Arc<[VocalFrameTarget]>,
}

impl Entry {
    fn bytes(&self) -> usize {
        // Count shared analysis conservatively for each edit. Include Arc
        // headers, Vec owners and allocation overhead in addition to payloads.
        let a = &self.analysis;
        512 + std::mem::size_of_val(&*self.pcm)
            + std::mem::size_of_val(&*self.curve)
            + a.track.frames.capacity() * size_of::<super::PitchFrame>()
            + a.notes.capacity() * size_of::<super::VocalNoteBubble>()
            + a.pitch_marks.capacity() * size_of::<usize>()
    }
}

#[derive(Default)]
struct State {
    entries: VecDeque<(Key, Entry)>,
    bytes: usize,
    building: Vec<Key>,
    // The protocol LRU owns these. Weak links let a first render reuse a
    // completed default-range query without retaining any evicted tracks.
    queried: VecDeque<([u8; 64], Weak<VocalAnalysis>)>,
}

impl State {
    fn insert(&mut self, key: Key, entry: Entry) -> Res<()> {
        let bytes = entry.bytes();
        // Reserve the entire bounded deque, permit list and locks up front
        // in the accounting, even when it contains only one small entry.
        let available = BUDGET - CACHE_OVERHEAD;
        if bytes > available {
            return err(REBUILD);
        }
        while self.bytes + bytes > available || self.entries.len() >= MAX_ENTRIES {
            let (_, old) = self.entries.pop_front().ok_or(REBUILD)?;
            self.bytes -= old.bytes();
        }
        self.bytes += bytes;
        self.entries.push_back((key, entry));
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct VocalChunkCache {
    state: Mutex<State>,
    wake: Condvar,
}

struct Permit<'a>(&'a VocalChunkCache, Key);

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.state.lock() {
            state.building.retain(|key| *key != self.1);
        }
        self.0.wake.notify_all();
    }
}

impl VocalChunkCache {
    pub(crate) fn shared() -> &'static Self {
        static CACHE: LazyLock<VocalChunkCache> = LazyLock::new(VocalChunkCache::default);
        &CACHE
    }

    pub(crate) fn rendered_analysis(&self, sha: &str) -> Res<Option<Arc<VocalAnalysis>>> {
        let state = self.state.lock().map_err(|_| REBUILD)?;
        Ok(state
            .entries
            .iter()
            .rev()
            .find(|(key, _)| key.source.sha256 == sha.as_bytes())
            .map(|(_, entry)| Arc::clone(&entry.analysis)))
    }

    pub(crate) fn remember_query(
        &self,
        sha: &str,
        analysis: &Arc<VocalAnalysis>,
        token: &CancelToken,
    ) -> Res<()> {
        let mut state = self.state.lock().map_err(|_| REBUILD)?;
        let _live = token.live()?;
        state
            .queried
            .retain(|(key, a)| a.strong_count() != 0 && key != sha.as_bytes());
        if state.queried.len() >= MAX_ENTRIES {
            state.queried.pop_front();
        }
        state.queried.push_back((
            sha.as_bytes().try_into().map_err(|_| REBUILD)?,
            Arc::downgrade(analysis),
        ));
        Ok(())
    }

    fn get_or_build(
        &self,
        key: Key,
        token: &CancelToken,
        build: impl FnOnce(Option<Prepared>) -> Res<Entry>,
    ) -> Res<(Arc<[Frame]>, bool)> {
        let mut state = self.state.lock().map_err(|_| REBUILD)?;
        loop {
            drop(token.live()?);
            if let Some(i) = state.entries.iter().position(|(k, _)| *k == key) {
                let item = state.entries.remove(i).ok_or(REBUILD)?;
                let pcm = Arc::clone(&item.1.pcm);
                state.entries.push_back(item);
                return Ok((pcm, true));
            }
            // High-rate WORLD spectra have wider FFT rows. Give those builds
            // both slots so their temporary matrices cannot overlap.
            if state.building.is_empty()
                || (key.source.rate <= 96000
                    && state.building.len() < MAX_BUILDS
                    && state
                        .building
                        .iter()
                        .all(|k| k.source.rate <= 96000 && k.source != key.source))
            {
                break;
            }
            // Also poll external file cancellation while both permits are busy.
            state = self
                .wake
                .wait_timeout(state, Duration::from_millis(10))
                .map_err(|_| REBUILD)?
                .0;
        }
        state.building.push(key);
        let prior = state
            .entries
            .iter()
            .rev()
            .filter(|(k, _)| k.source == key.source)
            .max_by_key(|(k, _)| k.spec == key.spec)
            .map(|(k, entry)| Prepared {
                analysis: Arc::clone(&entry.analysis),
                targets: (k.spec == key.spec).then(|| Arc::clone(&entry.curve)),
            })
            .or_else(|| {
                state
                    .queried
                    .iter()
                    .find(|(sha, _)| *sha == key.source.sha256)
                    .and_then(|(_, weak)| weak.upgrade())
                    .map(|analysis| Prepared {
                        analysis,
                        targets: None,
                    })
            });
        drop(state);
        let _permit = Permit(self, key);
        let hit = prior.is_some();
        drop(token.live()?);
        let entry = build(prior)?;
        let pcm = Arc::clone(&entry.pcm);
        let mut state = self.state.lock().map_err(|_| REBUILD)?;
        let _live = token.live()?;
        state.insert(key, entry)?;
        Ok((pcm, hit))
    }

    /// Returns true when every contributing chunk reused analysis or PCM.
    pub(crate) fn read(
        &self,
        source: &AudioStream,
        grid: &VocalGrid<'_>,
        start: usize,
        out: &mut [Frame],
    ) -> Res<bool> {
        let end = start.checked_add(out.len()).ok_or(REBUILD)?;
        if end > grid.key.source.frames
            || source.info().content_sha256.as_bytes() != grid.key.source.sha256
        {
            return err(REBUILD);
        }
        source.verify()?;
        let mut hit = true;
        let overlap = grid.key.source.rate as usize / 20;
        for (index, chunk) in grid.chunks.iter().enumerate() {
            let first = start.max(chunk.audible.start);
            let last = end.min(chunk.audible.end);
            if first >= last {
                continue;
            }
            let key = Key { index, ..grid.key };
            let (pcm, cached) =
                self.get_or_build(key, &grid.token, |prior| grid.build(source, chunk, prior))?;
            hit &= cached;
            let offset = first - chunk.audible.start;
            let dst = &mut out[first - start..last - start];
            let src = pcm.get(offset..offset + dst.len()).ok_or(REBUILD)?;
            // At most two contributors. Complementary raised cosines give
            // w_left + w_right = 1. Lerp preserves identical dry samples exactly.
            let blend = if index == 0 {
                0
            } else {
                overlap.saturating_sub(offset).min(dst.len())
            };
            for i in 0..blend {
                let phase = (offset + i) as f64 / (overlap - 1) as f64;
                let w = 0.5 - 0.5 * (std::f64::consts::PI * phase).cos();
                for ch in 0..2 {
                    let a = dst[i][ch] as f64;
                    dst[i][ch] = (a + (src[i][ch] as f64 - a) * w) as f32;
                }
            }
            dst[blend..].copy_from_slice(&src[blend..]);
        }
        drop(grid.token.live()?);
        Ok(hit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::audio_io::stream::StreamCache;
    use serde_json::json;
    use std::{sync::mpsc, thread};

    fn edit(rate: usize, frames: usize) -> VocalEditSpec {
        serde_json::from_value(json!({
            "base_sample_rate":rate,"algorithm_version":1,"strength":0,
            "note_overrides":[{"start_frame":0,"end_frame":frames,"pitch_shift_cents":200}]
        }))
        .unwrap()
    }

    fn key(index: usize) -> Key {
        Key {
            source: SourceKey {
                sha256: [b'a'; 64],
                rate: 48000,
                channels: 2,
                frames: 180 * 48000,
            },
            spec: [0; 32],
            backend: VocalBackendKind::WorldBypass,
            index,
        }
    }

    fn entry(len: usize) -> Entry {
        let mut analysis =
            audio_io::analyze_vocal(&[[0.; 2]; 240], 48000, Default::default()).unwrap();
        analysis.track.frames.resize(180 * 200, Default::default());
        Entry {
            curve: vec![
                VocalFrameTarget {
                    target_f0_hz: 0.,
                    gain_linear: 1.,
                    voiced_override: None
                };
                180 * 200
            ]
            .into(),
            analysis: Arc::new(analysis),
            pcm: vec![[0.25; 2]; len].into(),
        }
    }

    #[test]
    fn bounded_lru_across_180s() {
        let cache = VocalChunkCache::default();
        let token = CancelToken::default();
        let total = key(0).source.frames;
        let mut chunks = Vec::new();
        let spec = edit(48000, total);
        for start in (0..total).step_by(8 * 48000) {
            partition(
                &spec,
                total,
                start..(start + 8 * 48000).min(total),
                &mut chunks,
            )
            .unwrap();
        }
        let mut peak = 0;
        for (i, chunk) in chunks.iter().enumerate() {
            cache
                .get_or_build(key(i), &token, |_| Ok(entry(chunk.audible.len())))
                .unwrap();
            // Repeated access keeps the first chunk hotter than its successor.
            cache
                .get_or_build(key(0), &token, |_| panic!("lost hot entry"))
                .unwrap();
            let state = cache.state.lock().unwrap();
            assert_eq!(
                state.bytes,
                state.entries.iter().map(|(_, e)| e.bytes()).sum::<usize>()
            );
            peak = peak.max(state.bytes + CACHE_OVERHEAD);
        }
        let state = cache.state.lock().unwrap();
        assert!(peak <= BUDGET);
        assert!(state.entries.len() < chunks.len());
        assert!(state.entries.iter().all(|(k, _)| k.index != 1));
    }

    #[test]
    fn fourfold_warp_subdivides_before_world() {
        let rate = 44100;
        let total = 40 * rate;
        let mut spec = edit(rate, total);
        spec.warp_anchors = serde_json::from_value(json!([
            {"src_frame":0,"dst_frame":0},
            {"src_frame":32*rate,"dst_frame":8*rate},
            {"src_frame":total,"dst_frame":total}
        ]))
        .unwrap();
        spec.validate(Some(total as u64)).unwrap();
        let mut chunks = Vec::new();
        partition(&spec, total, 0..8 * rate, &mut chunks).unwrap();
        assert!(chunks.len() > 1);
        for chunk in chunks {
            assert!(chunk.input.len().max(chunk.guarded.len()) <= 21 * rate / 2);
            assert!(chunk.audible.end <= chunk.guarded.end);
        }
    }

    fn wav(path: &Path, samples: impl Iterator<Item = f32>) -> Arc<AudioStream> {
        let mut writer = hound::WavWriter::create(
            path,
            hound::WavSpec {
                sample_rate: 16000,
                channels: 1,
                bits_per_sample: 32,
                sample_format: hound::SampleFormat::Float,
            },
        )
        .unwrap();
        for x in samples {
            writer.write_sample(x).unwrap();
        }
        writer.finalize().unwrap();
        StreamCache::default().open(path, None).unwrap()
    }

    #[test]
    fn local_read_past_180s_only_builds_the_intersecting_chunk() {
        let dir = tempfile::tempdir().unwrap();
        let total = 181 * 16000;
        let source = wav(
            &dir.path().join("long.wav"),
            std::iter::repeat_n(0.125, total),
        );
        let spec = edit(16000, total);
        let grid = VocalGrid::new(&source, &spec, CancelToken::default()).unwrap();
        let cache = VocalChunkCache::default();
        let mut out = [[0.; 2]; 160];
        cache.read(&source, &grid, total - 160, &mut out).unwrap();
        assert_eq!(out, [[0.125; 2]; 160]);
        let state = cache.state.lock().unwrap();
        assert_eq!(state.entries.len(), 1);
        assert_eq!(state.entries[0].0.index, grid.chunks.len() - 1);
    }

    #[test]
    fn seam_is_continuous_and_bit_exact_on_cold_and_warm_crops() {
        let dir = tempfile::tempdir().unwrap();
        let cut = 8 * 16000;
        let total = cut + 8000;
        let tone = |i: usize| (std::f64::consts::TAU * 220. * i as f64 / 16000.).sin() as f32 * 0.2;
        let source = wav(&dir.path().join("tone.wav"), (0..total).map(tone));
        let spec = edit(16000, total);
        let grid = VocalGrid::new(&source, &spec, CancelToken::default()).unwrap();
        let mut full = vec![[0.; 2]; total];
        VocalChunkCache::default()
            .read(&source, &grid, 0, &mut full)
            .unwrap();
        let seam = &full[cut - 100..cut + 900];
        assert!(seam.windows(2).all(|p| (p[0][0] - p[1][0]).abs() < 0.08));
        assert!(seam
            .iter()
            .enumerate()
            .any(|(i, x)| (x[0] - tone(cut - 100 + i)).abs() > 0.1));
        let cache = VocalChunkCache::default();
        let mut local = vec![[f32::NAN; 2]; 1000];
        assert!(!cache.read(&source, &grid, cut - 100, &mut local).unwrap());
        assert_eq!(seam, local);
        assert!(cache
            .read(&source, &grid, cut + 133, &mut local[..311])
            .unwrap());
        assert_eq!(&seam[233..544], &local[..311]);

        let mut changed = spec.clone();
        changed.note_overrides[0].bypass = true;
        let bypass = VocalGrid::new(&source, &changed, CancelToken::default()).unwrap();
        assert!(cache.read(&source, &bypass, cut - 100, &mut local).unwrap());
        assert!(local
            .iter()
            .enumerate()
            .all(|(i, x)| *x == [tone(cut - 100 + i); 2]));
    }

    #[test]
    fn merged_note_across_world_chunks_matches_vocal_query() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("merged.wav");
        let rate = 16000;
        let total = 16 * rate;
        let mut phase = 0.;
        let source = wav(
            &path,
            (0..total).map(|i| {
                let midi = if i < 7 * rate {
                    60.
                } else if i < 9 * rate {
                    61.
                } else {
                    62.
                };
                phase += std::f64::consts::TAU * super::super::hz(midi) as f64 / rate as f64;
                phase.sin() as f32 * 0.3
            }),
        );
        let mut engine = crate::protocol::Engine::new().unwrap();
        let mut run = |q| {
            let mut response = engine.handle(q);
            assert_eq!(response["status"], "succeeded", "{response}");
            response["result"].take()
        };
        run(json!({"op":"create","path":dir.path().join("project")}));
        let region = run(json!({"op":"audio_import","path":path,"track_name":"Voice"}));
        let track = &region["track_id"];
        let id = &region["region_id"];
        let patched = run(
            json!({"op":"desktop_edit","action":"apply","track_id":track,"expected_revision":1,
            "steps":[
                {"op":"vocal_patch","region_id":id,"patch":{"op":"set","strength":1,"stability":1,"vibrato_preserve":0}},
                {"op":"vocal_patch","region_id":id,"patch":{"op":"merge","merge_ranges":[{"start_frame":0,"end_frame":total}]}}
            ]}),
        );
        let spec = serde_json::from_value(patched["steps"][1]["vocal_edit"].clone()).unwrap();
        let grid = VocalGrid::new(&source, &spec, CancelToken::default()).unwrap();
        let cache = VocalChunkCache::default();
        let center = 8 * rate + 440; // 8.0275 s, half a hop after 8.025 s
        let mut seam = [[0.; 2]; 640];
        cache.read(&source, &grid, center - 320, &mut seam).unwrap();
        let query = run(json!({"op":"vocal_query","track_id":track,"region_id":id,
            "start_frame":center,"end_frame":center+1}));
        assert_eq!(query["notes"].as_array().unwrap().len(), 1);
        let target = query["pitch_frames"][0]["target_f0_hz"].as_f64().unwrap() as f32;
        let check = |hz| assert!((super::super::midi(hz) - 61.).abs() * 100. < 15., "{hz} Hz");
        check(target);
        let state = cache.state.lock().unwrap();
        assert_eq!(state.entries.len(), 2);
        assert!(Arc::ptr_eq(
            &state.entries[0].1.curve,
            &state.entries[1].1.curve
        ));
        for (key, entry) in &state.entries {
            let hop = entry.analysis.track.hop_samples;
            assert_eq!(entry.curve[center / hop].target_f0_hz, target);
            let local = center - grid.chunks[key.index].audible.start;
            let mono: Vec<_> = entry.pcm[local - 320..local + 320]
                .iter()
                .map(|x| x[0])
                .collect();
            let pitch =
                super::super::estimate_pitch(&mono, rate as u32, Default::default()).unwrap();
            check(pitch.frames[3].f0_hz);
        }
    }

    #[test]
    fn cancellation_during_build_and_permit_wait_cannot_publish() {
        let cache = VocalChunkCache::default();
        let token = CancelToken::default();
        let (tx, rx) = mpsc::channel();
        thread::scope(|scope| {
            let mut release = Vec::new();
            for i in 0..3 {
                let (go, wait) = mpsc::channel();
                release.push(go);
                let (cache, token, tx) = (&cache, &token, tx.clone());
                scope.spawn(move || {
                    let mut distinct = key(i);
                    distinct.source.sha256[0] += i as u8;
                    let result = cache.get_or_build(distinct, token, |_| {
                        tx.send(()).unwrap();
                        wait.recv().unwrap();
                        Ok(entry(240))
                    });
                    assert_eq!(result.unwrap_err(), "render_cancelled");
                });
            }
            for _ in 0..2 {
                rx.recv_timeout(Duration::from_secs(5)).unwrap();
            }
            assert!(rx.recv_timeout(Duration::from_millis(40)).is_err());
            let _next = token.next_generation().unwrap();
            for go in release {
                let _ = go.send(());
            }
        });
        assert!(cache.state.lock().unwrap().entries.is_empty());
        let result = cache.get_or_build(key(0), &token, |_| panic!("stale build"));
        assert_eq!(result.unwrap_err(), "render_cancelled");
    }

    #[test]
    fn invalid_world_pcm_and_failed_rebuild_never_return_dry() {
        let dir = tempfile::tempdir().unwrap();
        let source = wav(
            &dir.path().join("invalid.wav"),
            std::iter::repeat_n(17., 1600),
        );
        let spec = edit(16000, 1600);
        let token = CancelToken::default();
        let grid = VocalGrid::new(&source, &spec, token.clone()).unwrap();
        let cache = VocalChunkCache::default();
        let mut out = [[-1.; 2]; 80];
        assert_eq!(cache.read(&source, &grid, 0, &mut out).unwrap_err(), SYNTH);
        assert_eq!(out, [[-1.; 2]; 80]);
        let failed = cache.get_or_build(grid.key, &token, |_| err(REBUILD));
        assert_eq!(failed.unwrap_err(), REBUILD);
        let state = cache.state.lock().unwrap();
        assert!(state.entries.is_empty() && state.building.is_empty());
    }
}
