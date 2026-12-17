//! Matched linear-phase interpolation and decimation around a soft clipper.
//! Four phases per frame. Each filter delays 16 input frames, including dry PDC.
use super::{finite_sample, Effect};
use crate::dsp::meter::clean;
use std::{f64::consts::PI, sync::OnceLock};

const HALF: usize = 16;
pub(super) const LATENCY: usize = 2 * HALF;
const N: usize = LATENCY + 1;
type Frame = [f64; 2];
type Phases = [[f64; N]; 4];

fn taps() -> &'static Phases {
    static TAPS: OnceLock<Phases> = OnceLock::new();
    TAPS.get_or_init(|| {
        std::array::from_fn(|phase| {
            // Blackman-windowed sinc, cutoff at the original Nyquist frequency.
            let mut phase_taps: [f64; N] = std::array::from_fn(|i| {
                let x = i as f64 - HALF as f64 + phase as f64 / 4.;
                if phase == 0 {
                    return f64::from(i == HALF);
                }
                if x >= HALF as f64 {
                    return 0.;
                }
                let a = PI * x / HALF as f64;
                (PI * x).sin() / (PI * x) * (0.42 + 0.5 * a.cos() + 0.08 * (2. * a).cos())
            });
            let sum: f64 = phase_taps.iter().sum();
            for w in &mut phase_taps {
                *w /= sum;
            }
            phase_taps
        })
    })
}

pub(super) struct Saturation {
    input: [Frame; N],
    key: [[f32; 2]; LATENCY],
    key_pos: usize,
    wet: [[Frame; N]; 4],
    low: Frame,
    alpha: f64,
    bass: f64,
    treble: f64,
    drive: f64,
    output: f64,
    blend: f64,
}

impl Saturation {
    pub(super) fn delay_key(&mut self, key: &mut [[f32; 2]]) {
        for frame in key {
            std::mem::swap(frame, &mut self.key[self.key_pos]);
            self.key_pos = (self.key_pos + 1) % LATENCY;
        }
    }

    pub(super) fn new(effect: &Effect, rate: u32) -> Self {
        let p = &effect.parameters;
        let treble = 10f64.powf(p["tone_db"] / 40.);
        Self {
            input: [[0.; 2]; N],
            key: [[0.; 2]; LATENCY],
            key_pos: 0,
            wet: [[[0.; 2]; N]; 4],
            low: [0.; 2],
            alpha: 1. - (-2. * PI * 1000. / rate as f64).exp(),
            treble,
            bass: treble.recip(),
            drive: std::f64::consts::FRAC_1_SQRT_2 * 10f64.powf(p["drive_db"] / 20.),
            output: 10f64.powf(p["output_db"] / 20.),
            blend: p["blend"],
        }
    }

    pub(super) fn process(&mut self, block: &mut [[f32; 2]]) {
        let taps = taps();
        for sample in block {
            self.input.copy_within(..LATENCY, 1);
            self.input[0] = sample.map(f64::from);
            let mut y = [0.; 2];
            for (phase, (coeff, history)) in taps.iter().zip(&mut self.wet).enumerate() {
                let x = if phase == 0 {
                    self.input[HALF]
                } else {
                    dot(&self.input, coeff.iter())
                };
                history.copy_within(..LATENCY, 1);
                history[0] = x.map(|s| clean((s * self.drive).tanh()));
                // Mirroring each phase implements h[4*i - phase] on decimation.
                let filtered = if phase == 0 {
                    history[HALF]
                } else {
                    dot(history, coeff.iter().rev())
                };
                y[0] += filtered[0] * 0.25;
                y[1] += filtered[1] * 0.25;
            }
            for ch in 0..2 {
                self.low[ch] = clean(self.low[ch] + self.alpha * (y[ch] - self.low[ch]));
                let wet = self.treble * y[ch] + (self.bass - self.treble) * self.low[ch];
                let dry = self.input[LATENCY][ch];
                sample[ch] = finite_sample(
                    dry * (1. - self.blend) + self.blend * wet * self.output,
                    true,
                );
            }
        }
    }
}

#[inline]
fn dot<'a>(history: &[Frame; N], taps: impl Iterator<Item = &'a f64>) -> Frame {
    let mut y = [0.; 2];
    for (x, w) in history.iter().zip(taps) {
        y[0] += x[0] * w;
        y[1] += x[1] * w;
    }
    y
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::effects::{modern_state_bytes, work_weight, Chain};
    #[test]
    fn full_scale_10khz_at_48khz_alias_rejection() {
        // 24 frames span exactly five cycles. Every non-fundamental bin is
        // unwanted because even the third harmonic lies above Nyquist.
        for drive in [0., 6., 12.] {
            let mut e = Effect::new("saturation").unwrap();
            e.set("drive_db", drive).unwrap();
            let mut fx = Saturation::new(&e, 48000);
            let mut signal: Vec<_> = (0..24 * 128)
                .map(|i| [(2. * PI * 5. * i as f64 / 24.).sin() as f32; 2])
                .collect();
            for block in signal.chunks_mut(37) {
                fx.process(block);
            }
            let power = |bin: usize| {
                let mut xy = [0.; 2];
                for (i, x) in signal[24 * 64..].iter().enumerate() {
                    let (s, c) = (2. * PI * bin as f64 * i as f64 / 24.).sin_cos();
                    xy[0] += x[0] as f64 * s;
                    xy[1] += x[0] as f64 * c;
                }
                xy[0].powi(2) + xy[1].powi(2)
            };
            let fundamental = power(5);
            let aliases: f64 = (0..=12).filter(|&i| i != 5).map(power).sum();
            let rejection = 10. * (fundamental / aliases).log10();
            eprintln!("drive {drive} dB, alias rejection {rejection:.2} dB");
            assert!(fundamental > 1. && rejection >= 60.);
        }
    }
    #[test]
    fn saturation_budget_enable_and_numeric_boundaries() {
        let mut e = Effect::new("saturation").unwrap();
        e.set("tone_db", 6.).unwrap();
        e.set("output_db", 12.).unwrap();
        let mut chain = Chain::build(&[e.clone()], 48000, true);
        let mut samples = [[f32::MAX, f32::from_bits(1)]; 256];
        chain.process(&mut samples).unwrap();
        assert!(samples.iter().all(|x| x[0].is_finite() && x[1] == 0.));
        assert!(chain.process(&mut [[f32::NAN, 0.]]).is_err());
        let enabled = modern_state_bytes(&[e.clone()], 48000);
        assert!(work_weight(&[e.clone()], 48000) > 0);
        e.set("enable", 0.).unwrap();
        assert!(enabled - modern_state_bytes(&[e.clone()], 48000) >= size_of::<Saturation>());
        assert_eq!(super::super::latency(&[e.clone()], 48000), 0);
        assert_eq!(work_weight(&[e], 48000), 0);
    }
}
