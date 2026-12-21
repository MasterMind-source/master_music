//! WORLD voiced resynthesis with time-aligned dry consonants.
use super::world_ffi::{buffer, world_analyze, world_synthesize, WorldAnalysisData, HOP_MS};
use super::{
    compute_target_f0_curve, PitchTrack, TimeWarpSegment, VocalAnalysis, VocalBackendKind,
    VocalFrameTarget, VocalSynthesisPlan,
};

pub struct WorldBypass<'a> {
    track: &'a PitchTrack,
    targets: Vec<VocalFrameTarget>,
    warp: &'a [TimeWarpSegment],
}

fn validate(track: &PitchTrack) -> Result<(), String> {
    if !(16000..=192000).contains(&track.sample_rate)
        || track.source_frames == 0
        || track.hop_samples != (track.sample_rate / 200) as usize
        || track.source_frames > isize::MAX as usize
        || track.frames.len() != track.source_frames.div_ceil(track.hop_samples)
        || track.frames.iter().enumerate().any(|(i, frame)| {
            frame.start_frame != i * track.hop_samples
                || !frame.f0_hz.is_finite()
                || !(0.0..=1.).contains(&frame.voiced_probability)
        })
    {
        return Err("invalid WORLD pitch track".into());
    }
    Ok(())
}

fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

impl<'a> WorldBypass<'a> {
    pub fn new(analysis: &'a VocalAnalysis, plan: &'a VocalSynthesisPlan) -> Result<Self, String> {
        validate(&analysis.track)?;
        if plan.backend != VocalBackendKind::WorldBypass
            || analysis.notes.iter().any(|n| {
                n.start_frame >= n.end_frame
                    || n.end_frame > analysis.track.source_frames
                    || !(0.0..=127.).contains(&n.center_midi)
            })
        {
            return Err("invalid WORLD plan".into());
        }
        Self::from_targets(
            analysis,
            compute_target_f0_curve(&analysis.track, &analysis.notes, plan),
            &plan.warp,
        )
    }

    pub fn from_targets(
        analysis: &'a VocalAnalysis,
        targets: Vec<VocalFrameTarget>,
        warp: &'a [TimeWarpSegment],
    ) -> Result<Self, String> {
        let track = &analysis.track;
        validate(track)?;
        if targets.len() != track.frames.len()
            || targets.iter().any(|t| {
                !(0.0..=256.0).contains(&t.gain_linear)
                    || (t.target_f0_hz != 0. && !(65.0..=1100.).contains(&t.target_f0_hz))
            })
        {
            return Err("invalid WORLD targets".into());
        }
        let mut end = (0, 0);
        for s in warp {
            if end != (s.source_start, s.output_start)
                || s.source_end <= s.source_start
                || s.output_end <= s.output_start
            {
                return Err("invalid WORLD warp".into());
            }
            end = (s.source_end, s.output_end);
        }
        if !warp.is_empty() && end != (track.source_frames, track.source_frames) {
            return Err("invalid WORLD warp endpoints".into());
        }
        Ok(Self {
            track,
            targets,
            warp,
        })
    }

    fn inverse(&self, pos: f64) -> f64 {
        if self.warp.is_empty() {
            return pos;
        }
        let i = self.warp.partition_point(|s| s.output_end as f64 <= pos);
        let s = self.warp[i.min(self.warp.len() - 1)];
        s.source_start as f64
            + (pos - s.output_start as f64) * (s.source_end - s.source_start) as f64
                / (s.output_end - s.output_start) as f64
    }

    fn voiced(&self, i: usize) -> bool {
        let t = self.targets[i];
        t.voiced_override != Some(false) && t.target_f0_hz > 0. && self.track.frames[i].f0_hz > 0.
    }

    // pYIN targets are centered on integer hops. Never interpolate F0
    // through zero at the edge of a voiced island.
    fn target(&self, pos: f64) -> (f64, f64) {
        let grid = pos / self.track.hop_samples as f64;
        let k = (grid as usize).min(self.targets.len() - 1);
        if !self.voiced(k) {
            return (0., 1.);
        }
        let phase = grid.fract() - 0.5;
        let j = if phase < 0. {
            k.saturating_sub(1)
        } else {
            (k + 1).min(self.targets.len() - 1)
        };
        let a = self.targets[k];
        let b = if self.voiced(j) { self.targets[j] } else { a };
        (
            lerp(a.target_f0_hz as f64, b.target_f0_hz as f64, phase.abs()),
            lerp(a.gain_linear as f64, b.gain_linear as f64, phase.abs()),
        )
    }

    pub fn synthesize<const C: usize>(&self, source: &[[f32; C]]) -> Result<Vec<[f32; C]>, String> {
        if source.len() != self.track.source_frames {
            return Err("WORLD source length mismatch".into());
        }
        self.synthesize_window(source, 0, 0, source.len())
    }

    /// Render one complete, guarded block. Coordinates are absolute.
    /// The cache chooses stable boundaries and crops/overlaps the guards.
    pub fn synthesize_window<const C: usize>(
        &self,
        source: &[[f32; C]],
        source_start: usize,
        win_start: usize,
        win_end: usize,
    ) -> Result<Vec<[f32; C]>, String> {
        let rate = self.track.sample_rate;
        let limit = self.track.source_frames;
        if !(1..=2).contains(&C)
            || source.is_empty()
            || source_start >= limit
            || source.len() > limit - source_start
            || win_start >= win_end
            || win_end > limit
            || source.len().max(win_end - win_start) > 12 * rate as usize
            || source
                .iter()
                .flatten()
                .any(|v| !v.is_finite() || v.abs() > 16.)
        {
            return Err("invalid WORLD window".into());
        }
        let len = win_end - win_start;
        let offset = source_start as f64;
        let first = self.inverse(win_start as f64);
        let last = self.inverse((win_end - 1) as f64).min((limit - 1) as f64);
        if first < offset || last > (source_start + source.len() - 1) as f64 {
            return Err("missing WORLD source padding".into());
        }
        let mut mono = buffer(source.len(), 0.)?;
        for (m, x) in mono.iter_mut().zip(source) {
            *m = (x[0] as f64 + x[C - 1] as f64) * 0.5;
        }
        let mut out = buffer(len, [0.; C])?;
        let mut mask = buffer(len, false)?;
        let hop = rate as f64 * HOP_MS / 1000.;
        let edited = !self.warp.is_empty()
            || self
                .targets
                .iter()
                .zip(&self.track.frames)
                .any(|(t, f)| t.target_f0_hz != f.f0_hz || t.gain_linear != 1.);
        let data = if edited && source.len().min(len) >= hop.ceil() as usize {
            Some(world_analyze(&mono, rate)?)
        } else {
            None
        };
        for (j, frame) in out.iter_mut().enumerate() {
            let pos = self.inverse((win_start + j) as f64).min(last);
            let local = pos - offset;
            let a = (local as usize).min(source.len() - 1);
            let b = (a + 1).min(source.len() - 1);
            for (ch, sample) in frame.iter_mut().enumerate() {
                *sample = lerp(source[a][ch] as f64, source[b][ch] as f64, local.fract()) as f32;
            }
            if let Some(d) = &data {
                let k = (pos as usize / self.track.hop_samples).min(self.targets.len() - 1);
                let row = ((local / hop).round() as usize).min(d.f0.len() - 1);
                mask[j] = self.voiced(k)
                    && d.f0[row] > 0.
                    && self.track.frames[k].voiced_probability > 0.3;
            }
        }
        let Some(data) = data.filter(|_| mask.iter().any(|&v| v)) else {
            return Ok(out);
        };
        let wet = self.render(data, offset, win_start, len, hop)?;

        // Project the linked mono correction back onto each channel. Leave
        // the component orthogonal to the mid signal (stereo ambience) dry.
        let mut balance = buffer(source.len().div_ceil(self.track.hop_samples), 0.)?;
        if C == 2 {
            for (pan, (chunk, mid)) in balance.iter_mut().zip(
                source
                    .chunks(self.track.hop_samples)
                    .zip(mono.chunks(self.track.hop_samples)),
            ) {
                let energy = mid.iter().map(|v| v * v).sum::<f64>();
                let side = chunk
                    .iter()
                    .zip(mid)
                    .map(|(x, m)| (x[0] as f64 - x[1] as f64) * 0.5 * m)
                    .sum::<f64>();
                *pan = (side / energy.max(1e-12)).clamp(-1., 1.);
            }
        }

        // Fade entirely inside voiced runs, leaving every dry sample intact.
        let mut start = 0;
        while start < len {
            if !mask[start] {
                start += 1;
                continue;
            }
            let mut end = start + 1;
            while end < len && mask[end] {
                end += 1;
            }
            for j in start..end {
                let dist = (j - start).min(end - 1 - j) as f64;
                let mix = 0.5 - 0.5 * (std::f64::consts::PI * (dist / hop).min(1.)).cos();
                let pos = self.inverse((win_start + j) as f64).min(last);
                let (_, gain) = self.target(pos);
                let p = ((pos - offset) / self.track.hop_samples as f64 - 0.5).max(0.);
                let i = (p as usize).min(balance.len() - 1);
                let pan = lerp(
                    balance[i],
                    balance[(i + 1).min(balance.len() - 1)],
                    p.fract(),
                );
                let dry_mid = (out[j][0] as f64 + out[j][C - 1] as f64) * 0.5;
                for (ch, x) in out[j].iter_mut().enumerate() {
                    let correction = (wet[j] - dry_mid) * if ch == 0 { 1. + pan } else { 1. - pan };
                    *x = lerp(*x as f64, (*x as f64 + correction) * gain, mix) as f32;
                }
            }
            start = end;
        }
        Ok(out)
    }

    fn render(
        &self,
        mut data: WorldAnalysisData,
        offset: f64,
        start: usize,
        len: usize,
        hop: f64,
    ) -> Result<Vec<f64>, String> {
        let bins = data.fft_size / 2 + 1;
        let rows = len * 200 / data.sample_rate as usize + 1;
        let mut pitch = buffer(rows, 0.)?;
        let mut positions = buffer(rows, 0.)?;
        for (j, f0) in pitch.iter_mut().enumerate() {
            let pos = self.inverse(start as f64 + j as f64 * hop);
            let p = ((pos - offset) / hop).clamp(0., (data.f0.len() - 1) as f64);
            positions[j] = p;
            if data.f0[p.round() as usize] > 0. {
                *f0 = self.target(pos).0;
            }
        }
        // Resample only along time. The frequency axis stays fixed so formants
        // do not move with the new excitation pitch.
        if !self.warp.is_empty() || start as f64 != offset || len != data.samples {
            for matrix in [&mut data.spectrogram, &mut data.aperiodicity] {
                let mut warped = buffer(rows * bins, 0.)?;
                for (row, &p) in warped.chunks_exact_mut(bins).zip(&positions) {
                    let a = p as usize * bins;
                    let b = (a + bins).min(matrix.len() - bins);
                    for (k, v) in row.iter_mut().enumerate() {
                        *v = lerp(matrix[a + k], matrix[b + k], p.fract());
                    }
                }
                *matrix = warped;
            }
        }
        data.samples = len;
        data.f0 = pitch;
        world_synthesize(&data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::vocal::{
        analyze, tests::vibrato_fixture, NoteOverride, PitchConfig, WorldBypass,
    };
    use rustfft::{num_complex::Complex, FftPlanner};
    use std::{f64::consts::TAU, io::Write};

    const RATE: u32 = 48000;

    #[test]
    fn l1_pitch_vibrato() {
        let (audio, truth, mut plan) = vibrato_fixture();
        plan.backend = VocalBackendKind::WorldBypass;
        assert!(plan.as_preview().is_err());
        let analysis = analyze(&audio, RATE, PitchConfig::default()).unwrap();
        let result = WorldBypass::new(&analysis, &plan)
            .unwrap()
            .synthesize(&audio)
            .unwrap();
        let check = analyze(&result, RATE, PitchConfig::default()).unwrap();
        let mut errors = Vec::new();
        let mut octaves = 0;
        let mut expected = 0;
        for frame in check.track.frames {
            let (_, target) = truth[frame.start_frame + check.track.hop_samples / 2];
            if target == 0. {
                continue;
            }
            expected += 1;
            if frame.f0_hz > 0. {
                let cents = (1200. * (frame.f0_hz / target).log2()).abs();
                octaves += usize::from(cents >= 600.);
                errors.push(cents);
            }
        }
        assert!(errors.len() >= expected * 95 / 100);
        errors.sort_unstable_by(f32::total_cmp);
        let max = errors.last().unwrap();
        writeln!(
            std::io::stderr(),
            "WORLD L1-pitch-vibrato octaves {octaves}/{} median {:.6} p95 {:.6} max {max:.6} cents",
            errors.len(),
            errors[errors.len() / 2],
            errors[errors.len() * 95 / 100]
        )
        .unwrap();
        assert_eq!(octaves, 0);
        assert!(*max <= 15.);
    }

    fn shift(len: usize) -> VocalSynthesisPlan {
        VocalSynthesisPlan {
            backend: VocalBackendKind::WorldBypass,
            note_overrides: vec![NoteOverride {
                end_frame: len,
                shift_semitones: 2.,
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    #[test]
    fn l1_consonant_bypass() {
        let mut seed = 77_u32;
        let audio: Vec<_> = (0..48000)
            .map(|i| {
                let t = i as f64 / RATE as f64;
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let x = match i {
                    9600..14400 => {
                        let u = t - 0.2;
                        0.25 * (TAU * (4000. * u + 30000. * u * u)).sin()
                    }
                    28800..36000 => (seed as f64 / u32::MAX as f64 - 0.5) * 0.09,
                    _ => (1..=12)
                        .map(|h| (TAU * 220. * t * h as f64).sin() * 0.2 / h as f64)
                        .sum(),
                };
                [x as f32]
            })
            .collect();
        let a = analyze(&audio, RATE, PitchConfig::default()).unwrap();
        let y = WorldBypass::new(&a, &shift(audio.len()))
            .unwrap()
            .synthesize(&audio)
            .unwrap();
        assert_ne!(audio[2400..7200], y[2400..7200]);
        for region in [9600..14400, 28800..36000] {
            let fft = FftPlanner::new().plan_fft_forward(region.len());
            let band = |x: &[[f32; 1]]| {
                let mut bins: Vec<_> = x.iter().map(|s| Complex::new(s[0] as f64, 0.)).collect();
                fft.process(&mut bins);
                bins[x.len() * 4000 / 48000..=x.len() * 10000 / 48000]
                    .iter()
                    .map(|z| z.norm())
                    .collect::<Vec<_>>()
            };
            let x = band(&audio[region.clone()]);
            let z = band(&y[region.clone()]);
            let dot = |a: &[f64], b: &[f64]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f64>();
            let db = 10. * (dot(&z, &z) / dot(&x, &x)).log10();
            let center = |v: &[f64]| {
                let mean = v.iter().sum::<f64>() / v.len() as f64;
                v.iter().map(|x| x - mean).collect::<Vec<_>>()
            };
            let (x, z) = (center(&x), center(&z));
            let corr = dot(&x, &z) / (dot(&x, &x) * dot(&z, &z)).sqrt();
            writeln!(
                std::io::stderr(),
                "WORLD L1-consonant-bypass {region:?} corr {corr:.9} deviation {db:.9} dB"
            )
            .unwrap();
            assert!(corr >= 0.99 && db.abs() <= 0.2);
            assert_eq!(audio[region.clone()], y[region]);
        }
    }

    #[test]
    fn guarded_window_uses_absolute_targets() {
        let pcm: Vec<_> = (0..48000)
            .map(|i| [(TAU * 230. * i as f64 / 48000.).sin() as f32 * 0.3])
            .collect();
        let analysis = analyze(&pcm, RATE, PitchConfig::default()).unwrap();
        let mut plan = shift(pcm.len());
        plan.note_overrides[0].start_frame = 24000;
        plan.note_overrides.insert(
            0,
            NoteOverride {
                end_frame: 24000,
                bypass: true,
                ..Default::default()
            },
        );
        let backend = WorldBypass::new(&analysis, &plan).unwrap();
        let block = backend
            .synthesize_window(&pcm[9600..43200], 9600, 14400, 38400)
            .unwrap();
        assert_eq!(block[..9600], pcm[14400..24000]);
        assert_ne!(block[12000..18000], pcm[26400..32400]);
        assert!(backend
            .synthesize_window(&pcm[9600..43200], 9600, 9599, 38400)
            .is_err());
        assert!(backend
            .synthesize_window(&pcm[9600..43200], 9600, 14400, 43201)
            .is_err());
    }

    #[test]
    fn linked_stereo_and_dry_warp() {
        let mut audio: Vec<_> = (0..22050)
            .map(|i| {
                let v = (TAU * 220. * i as f64 / 44100.).sin() as f32 * 0.3;
                [v, v * 0.5]
            })
            .collect();
        let mut plan = shift(audio.len());
        plan.warp = vec![
            TimeWarpSegment {
                source_start: 0,
                source_end: 12000,
                output_start: 0,
                output_end: 6000,
            },
            TimeWarpSegment {
                source_start: 12000,
                source_end: 22050,
                output_start: 6000,
                output_end: 22050,
            },
        ];
        let analysis = analyze(&audio, 44100, PitchConfig::default()).unwrap();
        let y = WorldBypass::new(&analysis, &plan)
            .unwrap()
            .synthesize(&audio)
            .unwrap();
        assert!(y.iter().all(|x| x[1] == x[0] * 0.5));
        assert_ne!(audio[1000], y[500]);
        for x in &mut audio {
            x[1] = -x[0];
        }
        let silent = analyze(&audio, 44100, PitchConfig::default()).unwrap();
        let y = WorldBypass::new(&silent, &plan)
            .unwrap()
            .synthesize(&audio)
            .unwrap();
        for i in 0..6000 {
            assert_eq!(y[i], audio[i * 2]);
        }
        plan.warp.pop();
        assert!(WorldBypass::new(&silent, &plan).is_err());
    }
}
