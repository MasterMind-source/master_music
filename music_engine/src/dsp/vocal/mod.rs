//! Native-rate, source-relative vocal editing. All intervals are half open.
//! PCM frames are [f32; 1] or [f32; 2]. Analysis uses mono (L + R)/2.
//! TD-PSOLA links marks and weights. WORLD retunes the mid and preserves
//! the stereo residual and the original channels during dry passthrough.
//! Rates are 16_000..=192_000 Hz. Hop i covers samples starting at
//! i * floor(sample_rate / 200), independent of any audition window.

pub mod cache;
mod pyin;
mod segment;

// TdPsola's legacy constructor accepts only a preview plan. Narrow the
// selection here. Production preview already uses from_targets directly.
#[path = "."]
mod preview {
    use super::{
        compute_target_f0_curve, finite, PitchTrack, TimeWarpSegment, VocalAnalysis,
        VocalFrameTarget,
    };

    #[cfg_attr(not(test), allow(dead_code))]
    pub enum VocalBackendKind {
        TdPsola,
    }

    pub struct VocalSynthesisPlan<'a> {
        #[cfg_attr(not(test), allow(dead_code))]
        backend: VocalBackendKind,
        plan: &'a super::VocalSynthesisPlan,
    }

    impl std::ops::Deref for VocalSynthesisPlan<'_> {
        type Target = super::VocalSynthesisPlan;
        fn deref(&self) -> &Self::Target {
            self.plan
        }
    }

    pub(crate) fn extract_marks(mono: &[f32], track: &PitchTrack) -> Vec<usize> {
        td_psola::extract_marks(mono, track)
    }
    #[cfg_attr(not(test), allow(dead_code))]
    impl super::VocalSynthesisPlan {
        pub fn as_preview(&self) -> Result<VocalSynthesisPlan<'_>, &'static str> {
            match self.backend {
                super::VocalBackendKind::TdPsola => Ok(VocalSynthesisPlan {
                    backend: VocalBackendKind::TdPsola,
                    plan: self,
                }),
                super::VocalBackendKind::WorldBypass => Err("expected a TD-PSOLA plan"),
            }
        }
    }

    pub mod td_psola;
}

#[cfg_attr(not(test), allow(dead_code))]
mod world_bypass;
#[cfg_attr(not(test), allow(dead_code))]
pub mod world_ffi;
#[cfg_attr(not(test), allow(unused_imports))]
pub use world_bypass::WorldBypass;

pub(crate) use preview::extract_marks;
pub use preview::td_psola::TdPsola;
pub use pyin::estimate_pitch;
pub(crate) use pyin::estimate_pitch_cancellable;
pub use segment::{compute_target_f0_curve, segment_notes};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum VocalBackendKind {
    #[default]
    TdPsola,
    #[cfg_attr(not(test), allow(dead_code))]
    WorldBypass,
}

/// Select a nonempty subrange of 65..=1100 Hz for voiced candidates.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PitchConfig {
    pub fmin_hz: f32,
    pub fmax_hz: f32,
}

impl Default for PitchConfig {
    fn default() -> Self {
        Self {
            fmin_hz: 65.0,
            fmax_hz: 1100.0,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PitchFrame {
    /// Native sample index, always i * hop_samples from source zero.
    pub start_frame: usize,
    /// Zero denotes unvoiced, including silence.
    pub f0_hz: f32,
    pub voiced_probability: f32,
    pub rms: f32,
}

#[derive(Clone, Debug)]
pub struct PitchTrack {
    pub sample_rate: u32,
    pub source_frames: usize,
    pub hop_samples: usize,
    pub frames: Vec<PitchFrame>,
}

#[derive(Clone, Debug)]
pub struct VocalNoteBubble {
    pub start_frame: usize,
    pub end_frame: usize,
    pub center_midi: f32,
    pub center_hz: f32,
    /// Signed fitted pitch change over this interval.
    pub drift_cents: f32,
    /// Peak amplitude, not peak-to-peak.
    pub vibrato_depth_cents: f32,
    pub vibrato_rate_hz: f32,
    pub voiced_ratio: f32,
    pub rms_db: f32,
}

#[derive(Clone, Debug)]
pub struct VocalAnalysis {
    pub track: PitchTrack,
    pub notes: Vec<VocalNoteBubble>,
    pub pitch_marks: Vec<usize>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct NoteOverride {
    pub start_frame: usize,
    pub end_frame: usize,
    pub target_midi: Option<f32>,
    pub shift_semitones: f32,
    pub strength: Option<f32>,
    pub stability: Option<f32>,
    pub vibrato_preservation: Option<f32>,
    pub gain_db: f32,
    pub bypass: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct TimeWarpSegment {
    pub source_start: usize,
    pub source_end: usize,
    pub output_start: usize,
    pub output_end: usize,
}

#[derive(Clone, Debug)]
pub struct VocalSynthesisPlan {
    pub backend: VocalBackendKind,
    pub strength: f32,
    pub stability: f32,
    pub vibrato_preservation: f32,
    /// Eligible pitch classes from C through B. All false disables snapping.
    pub scale: [bool; 12],
    /// Sorted, non-overlapping source ranges, evaluated at each hop center.
    pub note_overrides: Vec<NoteOverride>,
    /// Empty for identity, otherwise a continuous mapping with fixed endpoints.
    pub warp: Vec<TimeWarpSegment>,
}

impl Default for VocalSynthesisPlan {
    fn default() -> Self {
        Self {
            backend: VocalBackendKind::TdPsola,
            strength: 0.8,
            stability: 0.0,
            vibrato_preservation: 1.0,
            scale: [true; 12],
            note_overrides: Vec::new(),
            warp: Vec::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct VocalFrameTarget {
    pub target_f0_hz: f32,
    pub gain_linear: f32,
    /// Some(false) forces dry synthesis. No override can create missing marks.
    pub voiced_override: Option<bool>,
}

fn finite(x: f32) -> f32 {
    if x.is_finite() {
        x
    } else {
        0.0
    }
}

fn midi(hz: f32) -> f32 {
    69.0 + 12.0 * (hz / 440.0).log2()
}

fn hz(midi: f32) -> f32 {
    440.0 * ((midi - 69.0) / 12.0).exp2()
}

/// Analyze once per immutable source. Re-segmentation and edits reuse the
/// absolute grid and pitch marks without reading the waveform again.
pub fn analyze<const C: usize>(
    source: &[[f32; C]],
    sample_rate: u32,
    config: PitchConfig,
) -> Result<VocalAnalysis, &'static str> {
    if C != 1 && C != 2 {
        return Err("unsupported vocal channel count");
    }
    let mono: Vec<_> = source
        .iter()
        .map(|frame| {
            if C == 1 {
                finite(frame[0])
            } else {
                0.5 * finite(frame[0]) + 0.5 * finite(frame[1])
            }
        })
        .collect();
    let track = estimate_pitch(&mono, sample_rate, config).map_err(|_| "invalid vocal analysis")?;
    let notes = segment_notes(&track, &[], &[]);
    let pitch_marks = preview::extract_marks(&mono, &track);
    Ok(VocalAnalysis {
        track,
        notes,
        pitch_marks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::TAU;
    use std::io::Write;
    use std::time::Instant;

    const RATE: u32 = 48_000;

    fn tone(rate: u32, freq: f32, count: usize) -> Vec<[f32; 1]> {
        (0..count)
            .map(|i| [(TAU * i as f64 * freq as f64 / rate as f64).sin() as f32 * 0.4])
            .collect()
    }

    fn cents(a: f32, b: f32) -> f32 {
        (1200.0 * (a / b).log2()).abs()
    }

    fn percentile(values: &mut [f32], fraction: f32) -> f32 {
        values.sort_unstable_by(f32::total_cmp);
        values[((values.len() - 1) as f32 * fraction).round() as usize]
    }

    // L1-pitch-vibrato. Label every sample with the oscillator's instantaneous
    // frequency, including attacks, releases and the linear tail drift.
    pub(super) type PitchFixture = (Vec<[f32; 1]>, Vec<(f32, f32)>, VocalSynthesisPlan);

    pub(super) fn vibrato_fixture() -> PitchFixture {
        let rate = RATE as usize;
        let mut audio = Vec::new();
        let mut truth = Vec::new();
        let mut plan = VocalSynthesisPlan {
            strength: 1.0,
            stability: 1.0,
            vibrato_preservation: 0.0,
            ..Default::default()
        };
        for (key, offset) in [(55.0, -3.0), (60.0, 0.5), (64.0, -0.5), (69.0, 3.0)] {
            let start = audio.len();
            let mut phase = 0.0;
            for i in 0..rate {
                let t = i as f64 / rate as f64;
                let vibrato = 0.30 * (TAU * 5.5 * t).sin();
                let drift = -0.38 * ((t - 0.6) / 0.4).max(0.0);
                let f0 = hz(key + offset + (vibrato + drift) as f32);
                phase += TAU * f0 as f64 / rate as f64;
                let mut sample = 0.0;
                for harmonic in 1..=16 {
                    let h = harmonic as f64;
                    let resonance = |center: f64, width: f64| {
                        (-0.5 * ((h * f0 as f64 - center) / width).powi(2)).exp()
                    };
                    let envelope = 1.0
                        + 2.4 * resonance(720.0, 100.0)
                        + 1.7 * resonance(1250.0, 130.0)
                        + resonance(2600.0, 180.0);
                    sample += (h * phase).sin() * envelope / h;
                }
                let fade = (i.min(rate - 1 - i) as f64 / 480.0).min(1.0);
                audio.push([(sample * fade * 0.14) as f32]);
                truth.push((f0, hz(key)));
            }
            plan.note_overrides.push(NoteOverride {
                start_frame: start,
                end_frame: audio.len(),
                target_midi: Some(key),
                ..Default::default()
            });
            audio.resize(audio.len() + rate / 10, [0.0]);
            truth.resize(audio.len(), (0.0, 0.0));
        }
        (audio, truth, plan)
    }

    #[test]
    fn l1_pitch_vibrato() {
        let (audio, truth, plan) = vibrato_fixture();
        let analysis = analyze(&audio, RATE, PitchConfig::default()).unwrap();
        assert_eq!(analysis.notes.len(), 4);
        for note in &analysis.notes {
            assert!((note.vibrato_rate_hz - 5.5).abs() < 0.4, "{note:?}");
            assert!((note.vibrato_depth_cents - 30.0).abs() < 8.0);
            assert!(note.drift_cents < -10.0);
        }
        let rendered = TdPsola::new(&analysis, &plan.as_preview().unwrap())
            .unwrap()
            .synthesize(&audio)
            .unwrap();
        assert!(rendered
            .iter()
            .all(|x| x[0].is_finite() && x[0].abs() < 1.0));
        let check = analyze(&rendered, RATE, PitchConfig::default()).unwrap();
        let mut errors = Vec::new();
        let mut residuals = Vec::new();
        let mut expected = 0;
        for (input, output) in analysis.track.frames.iter().zip(&check.track.frames) {
            let (f0, target) = truth[input.start_frame + analysis.track.hop_samples / 2];
            if f0 == 0.0 {
                continue;
            }
            expected += 1;
            if input.f0_hz > 0.0 {
                errors.push(cents(input.f0_hz, f0));
            }
            if output.f0_hz > 0.0 {
                residuals.push(cents(output.f0_hz, target));
            }
        }
        assert!(errors.len() >= expected * 95 / 100 && residuals.len() >= expected * 95 / 100);
        let octaves = errors.iter().filter(|&&e| e >= 600.0).count();
        let median = percentile(&mut errors, 0.5);
        let residual = percentile(&mut residuals, 0.5);
        let p95 = percentile(&mut residuals, 0.95);
        let max = residuals.last().unwrap();
        writeln!(
            std::io::stderr(),
            "L1-pitch-vibrato: octaves {octaves}/{}, median {median:.3} cents, TD-PSOLA {}/{expected} median {residual:.3} p95 {p95:.3} max {max:.3} cents",
            errors.len(), residuals.len()
        ).unwrap();
        assert_eq!(octaves, 0);
        assert!(median < 10.0 && *max <= 35.0);
    }

    #[test]
    fn consonant_bypass() {
        let mut audio = tone(RATE, 220.0, 24000);
        for (i, frame) in audio[9600..14400].iter_mut().enumerate() {
            let t = i as f64 / RATE as f64;
            frame[0] = (0.24 * (TAU * (4000.0 * t + 30000.0 * t * t)).sin()) as f32;
        }
        let a = analyze(&audio, RATE, PitchConfig::default()).unwrap();
        assert!(a.track.frames[40..60].iter().all(|f| f.f0_hz == 0.0));
        let plan = VocalSynthesisPlan {
            note_overrides: vec![NoteOverride {
                end_frame: 24000,
                shift_semitones: 2.0,
                ..Default::default()
            }],
            ..Default::default()
        };
        let result = TdPsola::new(&a, &plan.as_preview().unwrap())
            .unwrap()
            .synthesize(&audio)
            .unwrap();
        assert_eq!(result[9600..14400], audio[9600..14400]);
        assert_ne!(result[1000..8000], audio[1000..8000]);
    }

    #[test]
    fn linked_stereo_local_window_with_warp() {
        let audio: Vec<_> = tone(RATE, 233.0, 48000)
            .iter()
            .map(|x| [x[0], x[0] * 0.5])
            .collect();
        let a = analyze(&audio, RATE, PitchConfig::default()).unwrap();
        let plan = VocalSynthesisPlan {
            warp: vec![
                TimeWarpSegment {
                    source_start: 0,
                    source_end: 24000,
                    output_start: 0,
                    output_end: 30000,
                },
                TimeWarpSegment {
                    source_start: 24000,
                    source_end: 48000,
                    output_start: 30000,
                    output_end: 48000,
                },
            ],
            note_overrides: vec![NoteOverride {
                end_frame: 48000,
                shift_semitones: -2.0,
                ..Default::default()
            }],
            ..Default::default()
        };
        let full = TdPsola::new(&a, &plan.as_preview().unwrap())
            .unwrap()
            .synthesize(&audio)
            .unwrap();
        let start = Instant::now();
        let preview_plan = plan.as_preview().unwrap();
        let synth = TdPsola::new(&a, &preview_plan).unwrap();
        let left = synth
            .synthesize_window(&audio[17600..26400], 17600, 25001, 29923)
            .unwrap();
        let right = synth
            .synthesize_window(&audio[21500..33100], 21500, 29923, 35001)
            .unwrap();
        let elapsed = start.elapsed();
        writeln!(
            std::io::stderr(),
            "TD-PSOLA local (plan + 10000 frames): {elapsed:?}"
        )
        .unwrap();
        assert!(elapsed.as_millis() < 200);
        assert_eq!([left, right].concat(), full[25001..35001]);
        assert!(full.iter().all(|x| x[1] == x[0] * 0.5));
    }

    #[test]
    fn anti_phase_mixdown_and_unvoiced_warp() {
        let audio: Vec<_> = tone(RATE, 220.0, 4800)
            .into_iter()
            .map(|[x]| [x, -x])
            .collect();
        let analysis = analyze(&audio, RATE, PitchConfig::default()).unwrap();
        assert!(analysis.pitch_marks.is_empty());
        assert!(analysis.track.frames.iter().all(|f| f.rms == 0.0));
        let mut plan = VocalSynthesisPlan::default();
        plan.warp.push(TimeWarpSegment {
            source_start: 0,
            source_end: 2400,
            output_start: 0,
            output_end: 1200,
        });
        assert!(TdPsola::new(&analysis, &plan.as_preview().unwrap()).is_err());
        plan.warp.push(TimeWarpSegment {
            source_start: 2400,
            source_end: 4800,
            output_start: 1200,
            output_end: 4800,
        });
        let result = TdPsola::new(&analysis, &plan.as_preview().unwrap())
            .unwrap()
            .synthesize(&audio)
            .unwrap();
        for i in 0..1200 {
            assert_eq!(result[i], audio[i * 2]);
            assert_eq!(result[1200 + i * 3], audio[2400 + i * 2]);
        }
    }

    #[test]
    fn supported_rates_and_degenerate_pcm() {
        for rate in [16000, 44100, 48000, 96000, 192000] {
            for freq in [65.0, 440.0, 1100.0] {
                let pcm = tone(rate, freq, rate as usize / 8);
                let a = analyze(&pcm, rate, PitchConfig::default()).unwrap();
                assert_eq!(a.track.hop_samples, (rate / 200) as usize);
                assert!(
                    cents(a.track.frames[10].f0_hz, freq) < 10.0,
                    "{rate} {freq} {:?}",
                    a.track.frames[10]
                );
            }
        }
        assert!(estimate_pitch(&[], 8000, PitchConfig::default()).is_err());
        for pcm in [
            vec![],
            vec![0.0; 4800],
            vec![0.5; 4800],
            vec![f32::NAN, f32::INFINITY],
            {
                let mut v = vec![0.0; 4800];
                v[2000] = 1.0;
                v
            },
        ] {
            let track = estimate_pitch(&pcm, RATE, PitchConfig::default()).unwrap();
            assert!(track
                .frames
                .iter()
                .all(|f| f.f0_hz == 0.0 && f.rms.is_finite() && f.voiced_probability.is_finite()));
        }
    }
}
