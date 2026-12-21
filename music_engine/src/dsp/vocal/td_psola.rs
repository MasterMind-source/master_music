use super::{
    compute_target_f0_curve, finite, PitchTrack, TimeWarpSegment, VocalAnalysis, VocalBackendKind,
    VocalFrameTarget, VocalSynthesisPlan,
};
use std::ops::Range;

pub(super) fn extract_marks(mono: &[f32], track: &PitchTrack) -> Vec<usize> {
    let mut marks = Vec::new();
    let mut i = 0;
    while i < track.frames.len() {
        if track.frames[i].f0_hz == 0.0 {
            i += 1;
            continue;
        }
        let start = i * track.hop_samples;
        while i < track.frames.len() && track.frames[i].f0_hz > 0.0 {
            i += 1;
        }
        let end = (i * track.hop_samples).min(mono.len());
        let period = |pos: usize| {
            (track.sample_rate as f32 / track.frames[pos / track.hop_samples].f0_hz).round()
                as usize
        };
        let mut search = start..(start + period(start)).min(end);
        while let Some(peak) = search.max_by(|&a, &b| mono[a].total_cmp(&mono[b])) {
            marks.push(peak);
            let step = period(peak);
            let predicted = peak + step;
            search = predicted - step / 4..(predicted + step / 4 + 1).min(end);
        }
    }
    marks
}

fn map(frame: f64, warp: &[TimeWarpSegment], inverse: bool) -> f64 {
    if warp.is_empty() {
        return frame;
    }
    let index = warp.partition_point(|s| {
        let end = if inverse { s.output_end } else { s.source_end };
        end as f64 <= frame
    });
    let s = warp[index.min(warp.len() - 1)];
    let (a, b, c, d) = if inverse {
        (s.output_start, s.output_end, s.source_start, s.source_end)
    } else {
        (s.source_start, s.source_end, s.output_start, s.output_end)
    };
    c as f64 + (frame - a as f64) * (d - c) as f64 / (b - a) as f64
}

struct Grain {
    source: usize,
    output: usize,
    radius: usize,
    support: Range<usize>,
}

/// Cached absolute synthesis schedule. Preparation uses only compact analysis
/// data. Window rendering visits just the intersecting Hann grains and dry PCM.
pub struct TdPsola<'a> {
    track: &'a PitchTrack,
    warp: &'a [TimeWarpSegment],
    targets: Vec<VocalFrameTarget>,
    grains: Vec<Grain>,
}

impl<'a> TdPsola<'a> {
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "Production uses from_targets with precomputed edits"
        )
    )]
    pub fn new(
        analysis: &'a VocalAnalysis,
        plan: &'a VocalSynthesisPlan,
    ) -> Result<Self, &'static str> {
        match plan.backend {
            VocalBackendKind::TdPsola => Self::from_targets(
                analysis,
                compute_target_f0_curve(&analysis.track, &analysis.notes, plan),
                &plan.warp,
            ),
        }
    }

    pub fn from_targets(
        analysis: &'a VocalAnalysis,
        targets: Vec<VocalFrameTarget>,
        warp: &'a [TimeWarpSegment],
    ) -> Result<Self, &'static str> {
        let track = &analysis.track;
        if targets.len() != track.frames.len()
            || targets.iter().any(|t| {
                !t.gain_linear.is_finite()
                    || t.gain_linear < 0.0
                    || (t.target_f0_hz != 0.0 && !(65.0..=1100.0).contains(&t.target_f0_hz))
            })
        {
            return Err("invalid vocal target curve");
        }
        let mut ends = (0, 0);
        for s in warp {
            if ends != (s.source_start, s.output_start)
                || s.source_end <= s.source_start
                || s.output_end <= s.output_start
            {
                return Err("invalid vocal warp");
            }
            ends = (s.source_end, s.output_end);
        }
        if !warp.is_empty() && ends != (track.source_frames, track.source_frames) {
            return Err("invalid vocal warp endpoints");
        }

        let mut grains = Vec::new();
        let voiced = |i: usize| {
            track.frames[i].f0_hz > 0.0
                && targets[i].target_f0_hz > 0.0
                && targets[i].voiced_override != Some(false)
        };
        let mut i = 0;
        let marks = &analysis.pitch_marks;
        while i < targets.len() {
            if !voiced(i) {
                i += 1;
                continue;
            }
            let first = i;
            while i < targets.len() && voiced(i) {
                i += 1;
            }
            if warp.is_empty()
                && (first..i).all(|j| targets[j].target_f0_hz == track.frames[j].f0_hz)
            {
                continue;
            }
            let start = first * track.hop_samples;
            let end = (i * track.hop_samples).min(track.source_frames);
            let run =
                &marks[marks.partition_point(|&m| m < start)..marks.partition_point(|&m| m < end)];
            if run.len() < 2 {
                continue;
            }
            let mut output = map(run[0] as f64, warp, false);
            let output_end = map(end as f64, warp, false);
            let mut nearest = 0;
            while output < output_end {
                let source = map(output, warp, true);
                while nearest + 1 < run.len()
                    && source > 0.5 * (run[nearest] + run[nearest + 1]) as f64
                {
                    nearest += 1;
                }
                let mark = run[nearest];
                let f0 = track.frames[mark / track.hop_samples].f0_hz;
                let target = targets[((source as usize) / track.hop_samples).clamp(first, i - 1)]
                    .target_f0_hz;
                // Keep both source and output inside this voiced island.
                // Even for steep warp segments bound source reads to 50 ms
                // from the inverse-mapped output (including the grain radius).
                let radius = (track.sample_rate as f32 / f0).round() as usize;
                let padding = track.sample_rate as usize / 20 - radius;
                let lo = map(mark.saturating_sub(padding).max(start) as f64, warp, false);
                let hi = map((mark + padding).min(end) as f64, warp, false);
                let center = output.round() as usize;
                let left = center.saturating_sub(radius.min(mark - start));
                let right = center + radius.min(end - mark);
                grains.push(Grain {
                    source: mark,
                    output: center,
                    radius,
                    support: left.max(lo.ceil() as usize)..right.min(hi.ceil() as usize),
                });
                output += track.sample_rate as f64 / target as f64;
            }
        }
        Ok(Self {
            track,
            warp,
            targets,
            grains,
        })
    }

    pub fn synthesize<const C: usize>(
        &self,
        source: &[[f32; C]],
    ) -> Result<Vec<[f32; C]>, &'static str> {
        self.synthesize_window(source, 0, 0, self.track.source_frames)
    }

    /// Output coordinates [win_start, win_end). Supply the full PCM or a
    /// source slice beginning at source_start, including 50 ms on either side
    /// of the inverse-mapped window (clipped to the source).
    pub fn synthesize_window<const C: usize>(
        &self,
        source: &[[f32; C]],
        source_start: usize,
        win_start: usize,
        win_end: usize,
    ) -> Result<Vec<[f32; C]>, &'static str> {
        let len = self.track.source_frames;
        if !(1..=2).contains(&C)
            || win_start > win_end
            || win_end > len
            || source_start > len
            || source.len() > len - source_start
        {
            return Err("invalid vocal window");
        }
        let read = |index: usize| {
            index
                .checked_sub(source_start)
                .and_then(|i| source.get(i))
                .ok_or("missing vocal window padding")
        };
        let rate = self.track.sample_rate as usize;
        let mut audio = vec![[0.0; C]; win_end - win_start];
        let mut weights = vec![0.0; audio.len()];
        let guard = rate.div_ceil(65);
        let first = self
            .grains
            .partition_point(|g| g.output + guard <= win_start);
        for g in &self.grains[first..] {
            if g.output >= win_end + guard {
                break;
            }
            let begin = g.support.start.max(win_start);
            let end = g.support.end.min(win_end);
            for out in begin..end {
                let offset = out as isize - g.output as isize;
                let src = g.source.saturating_add_signed(offset);
                let w = 0.5 + 0.5 * (std::f32::consts::PI * offset as f32 / g.radius as f32).cos();
                let j = out - win_start;
                let frame = read(src)?;
                for ch in 0..C {
                    audio[j][ch] += w * finite(frame[ch]);
                }
                weights[j] += w;
            }
        }
        let hop = self.track.hop_samples;
        for (j, frame) in audio.iter_mut().enumerate() {
            let pos = map((j + win_start) as f64, self.warp, true);
            let index = (pos as usize).min(len - 1);
            let frac = (pos - index as f64) as f32;
            let a = read(index)?;
            let b = if frac == 0.0 {
                a
            } else {
                read((index + 1).min(len - 1))?
            };
            let k = index / hop;
            let t = self.targets[k];
            let dry_at = |i: usize| {
                self.targets.get(i).is_none_or(|v| {
                    v.target_f0_hz == 0.0
                        || v.voiced_override == Some(false)
                        || self.track.frames[i].f0_hz == 0.0
                })
            };
            let phase = (index % hop) as f32 / hop as f32;
            let (prev, next) = (k.saturating_sub(1), (k + 1).min(self.targets.len() - 1));
            let mut fade = if dry_at(k) { 0.0 } else { 1.0 };
            if k == 0 || dry_at(prev) {
                fade *= phase;
            }
            if dry_at(k + 1) {
                fade *= ((len - index) as f32 / hop as f32).min(1.0 - phase);
            }
            let wet = fade * (weights[j] * 4.0).min(1.0);
            let neighbor = if phase < 0.5 { prev } else { next };
            let interpolated = t.gain_linear
                + (self.targets[neighbor].gain_linear - t.gain_linear) * (phase - 0.5).abs();
            let gain = 1.0 + fade * (interpolated - 1.0);
            for ch in 0..C {
                let dry = finite(a[ch]) * (1.0 - frac) + finite(b[ch]) * frac;
                let shifted = frame[ch] / weights[j].max(1e-8);
                frame[ch] = finite((dry + wet * (shifted - dry)) * gain);
            }
        }
        Ok(audio)
    }
}
