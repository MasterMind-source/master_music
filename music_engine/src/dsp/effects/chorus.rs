use super::{filters::Biquad, Effect};
use std::f64::consts::{FRAC_PI_2, TAU};

const BASE_DELAY_MS: f64 = 15.;
pub(super) const MAX_DEPTH_MS: f64 = 10.;
const MAX_DELAY_MS: usize = BASE_DELAY_MS as usize + MAX_DEPTH_MS as usize;
const MAX_DELAY_SLOPE: f64 = 0.85;
const WET_HPF_HZ: f64 = 120.;

pub(super) fn validate_modulation(rate_hz: f64, depth_ms: f64) -> crate::model::Res<()> {
    if TAU * rate_hz * (depth_ms / 1000.) < MAX_DELAY_SLOPE {
        Ok(())
    } else {
        crate::model::err("chorus_modulation_range")
    }
}

fn bounded_depth_ms(rate_hz: f64, depth_ms: f64) -> f64 {
    // Leave a margin for rounding at the strict slope limit.
    let slope_limit = MAX_DELAY_SLOPE - 0.001;
    depth_ms.clamp(0., MAX_DEPTH_MS.min(slope_limit * 1000. / (TAU * rate_hz)))
}

fn buffer_frames(rate: u32) -> usize {
    (rate as usize * MAX_DELAY_MS).div_ceil(1000)
}

pub(super) fn heap_bytes(rate: u32) -> usize {
    buffer_frames(rate) * size_of::<[f32; 2]>()
}

fn wet_filter(rate: u32) -> Biquad {
    Biquad::butterworth(WET_HPF_HZ, rate, true)
}

pub(super) fn tail_frames(e: &Effect, rate: u32) -> usize {
    let feedback = e.parameters["feedback"];
    const DECAY: f64 = 0.001;
    let repeats = if feedback > 0. {
        (DECAY.ln() / feedback.ln()).ceil() as usize
    } else {
        0
    };
    let longest_tap =
        ((BASE_DELAY_MS + e.parameters["depth_ms"]) * f64::from(rate) / 1000.).ceil() as usize;
    (1 + repeats) * longest_tap + wet_filter(rate).decay_frames(DECAY).ceil() as usize
}

pub(super) struct Chorus {
    modern: bool,
    buffer: Vec<[f32; 2]>,
    cursor: usize,
    phase: f64,
    phase_step: f64,
    phase_offset: f64,
    base_frames: f64,
    depth_frames: f64,
    feedback: f64,
    blend: f64,
    hp: Biquad,
}

impl Chorus {
    pub(super) fn new(e: &Effect, rate: u32, modern: bool) -> Self {
        let p = &e.parameters;
        let rate_hz = p["rate_hz"].clamp(0.05, 5.);
        // Keep a margin below the strict limit even if a caller bypasses
        // parameter validation. The rate of change of either tap is bounded
        // by angular frequency times depth, so the read position advances.
        let depth_ms = bounded_depth_ms(rate_hz, p["depth_ms"]);
        Self {
            modern,
            buffer: vec![[0.; 2]; buffer_frames(rate)],
            cursor: 0,
            phase: 0.,
            phase_step: TAU * rate_hz / f64::from(rate),
            phase_offset: FRAC_PI_2 * p["width"],
            base_frames: BASE_DELAY_MS * f64::from(rate) / 1000.,
            depth_frames: depth_ms * f64::from(rate) / 1000.,
            feedback: p["feedback"],
            blend: p["blend"],
            hp: wet_filter(rate),
        }
    }

    fn tap_delay(&self, phase: f64) -> f64 {
        (self.base_frames + self.depth_frames * phase.sin()).min(self.buffer.len() as f64)
    }

    fn tap(&self, ch: usize, phase: f64) -> f64 {
        let delay = self.tap_delay(phase);
        let len = self.buffer.len();
        let newer = (self.cursor + len - delay.floor() as usize) % len;
        let older = (newer + len - 1) % len;
        let fraction = delay.fract();
        f64::from(self.buffer[newer][ch]) * (1. - fraction)
            + f64::from(self.buffer[older][ch]) * fraction
    }

    pub(super) fn process(&mut self, samples: &mut [[f32; 2]]) {
        for sample in samples {
            let taps = [
                self.tap(0, self.phase),
                self.tap(1, self.phase + self.phase_offset),
            ];
            let dry = sample.map(f64::from);
            // Linear interpolation is a convex average. Keeping the HPF
            // outside the feedback loop bounds each repeat by the feedback gain.
            self.buffer[self.cursor] = std::array::from_fn(|ch| {
                super::finite_sample(dry[ch] + self.feedback * taps[ch], self.modern)
            });
            let wet = self.hp.process_f64(taps);
            *sample = std::array::from_fn(|ch| {
                super::finite_sample(
                    dry[ch] * (1. - self.blend) + wet[ch] * self.blend,
                    self.modern,
                )
            });
            self.cursor = (self.cursor + 1) % self.buffer.len();
            self.phase += self.phase_step;
            if self.phase >= TAU {
                self.phase -= TAU;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::effects::{state_bytes, work_weight, Chain};

    fn effect(settings: &[(&str, f64)]) -> Effect {
        let mut effect = Effect::new("chorus").unwrap();
        effect.set("blend", 1.).unwrap();
        for &(key, value) in settings {
            effect.set(key, value).unwrap();
        }
        effect
    }

    fn wet_tone(rate: u32, hz: f64, width: f64) -> Vec<[f32; 2]> {
        let mut tone: Vec<_> = (0..rate)
            .map(|i| [(TAU * hz * f64::from(i) / f64::from(rate)).sin() as f32; 2])
            .collect();
        Chorus::new(&effect(&[("width", width), ("feedback", 0.)]), rate, false).process(&mut tone);
        tone.split_off(rate as usize / 2)
    }

    #[test]
    fn quadrature_widens_mono_and_zero_width_centers_it() {
        let wide = wet_tone(48_000, 440., 1.);
        assert!(wide.iter().any(|s| (s[0] - s[1]).abs() > 0.5));
        let centered = wet_tone(48_000, 440., 0.);
        assert!(centered.iter().all(|s| s[0] == s[1]));
    }

    #[test]
    fn wet_path_rejects_sub_bass_and_passes_higher_frequencies() {
        for rate in [8_000, 192_000] {
            let rms = |hz| {
                let tone = wet_tone(rate, hz, 1.);
                (tone.iter().map(|s| f64::from(s[0]).powi(2)).sum::<f64>() / tone.len() as f64)
                    .sqrt()
            };
            assert!(rms(20.) < 0.03);
            assert!((0.46..0.54).contains(&rms(120.)));
            assert!(rms(440.) > 0.68);
        }
    }

    #[test]
    fn modulation_obeys_strict_slope_and_buffer_bounds() {
        let boundary_hz = MAX_DELAY_SLOPE / TAU;
        assert!(validate_modulation(boundary_hz * 0.999, 1000.).is_ok());
        assert!(validate_modulation(boundary_hz, 1000.).is_err());
        assert!(validate_modulation(boundary_hz * 1.001, 1000.).is_err());
        assert!(validate_modulation(20., 10.).is_err());
        let clamped = bounded_depth_ms(20., 10.);
        assert!(clamped < 10.);
        validate_modulation(20., clamped).unwrap();

        let effect = effect(&[("rate_hz", 5.), ("depth_ms", 10.), ("width", 1.)]);
        effect.validate().unwrap();
        for rate in [8_000, 44_101, 192_000] {
            let chorus = Chorus::new(&effect, rate, false);
            assert!(chorus.phase_step * chorus.depth_frames < MAX_DELAY_SLOPE);
            for phase in [FRAC_PI_2, 3. * FRAC_PI_2] {
                let delay = chorus.tap_delay(phase);
                assert!(delay >= f64::from(rate) * 0.005 - 1e-9);
                assert!(delay <= chorus.buffer.len() as f64);
            }
            for frame in 0..rate / 5 {
                let phase = f64::from(frame) * chorus.phase_step;
                for phase in [phase, phase + chorus.phase_offset] {
                    let advance =
                        1. + chorus.tap_delay(phase) - chorus.tap_delay(phase + chorus.phase_step);
                    assert!(advance > 1. - MAX_DELAY_SLOPE);
                }
            }
        }
    }

    #[test]
    fn maximum_feedback_decays_and_budgets_match_the_stereo_buffer() {
        for rate in [8_000, 44_101, 192_000] {
            let effect = effect(&[("rate_hz", 5.), ("depth_ms", 10.), ("feedback", 0.6)]);
            let active = std::slice::from_ref(&effect);
            let tail = super::super::tail_frames(active, rate);
            assert_eq!(work_weight(active, rate), 3);
            let expected_heap = 8 * (rate as usize).div_ceil(40);
            assert_eq!(heap_bytes(rate), expected_heap);
            assert_eq!(
                state_bytes(active, rate) - state_bytes(&[], rate),
                expected_heap + size_of::<super::super::Processor>()
            );
            let mut impulse = vec![[0.; 2]; rate as usize];
            impulse[0] = [1.; 2];
            Chain::new(active, rate).process(&mut impulse).unwrap();
            assert!(impulse.iter().flatten().any(|&x| x.abs() > 0.1));
            assert!(impulse
                .iter()
                .flatten()
                .all(|&x| x.is_finite() && x.abs() <= 1.));
            assert!(impulse[tail..].iter().flatten().all(|&x| x.abs() < 0.001));

            for key in ["blend", "enable"] {
                let mut inactive = effect.clone();
                inactive.set(key, 0.).unwrap();
                let inactive = &[inactive];
                assert_eq!(work_weight(inactive, rate), 0);
                assert_eq!(state_bytes(inactive, rate), state_bytes(&[], rate));
                assert_eq!(super::super::tail_frames(inactive, rate), 0);
            }
        }
    }
}
