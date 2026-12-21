//! Zero-latency split-band vocal de-esser.
use super::finite_sample;
use crate::dsp::meter::clean;
use std::f64::consts::PI;

const HALF_KNEE_DB: f64 = 3.;
const ATTACK_SECONDS: f64 = 0.001;
const RELEASE_SECONDS: f64 = 0.045;
const DETECTOR_SECONDS: f64 = 0.0005;

#[derive(Clone, Copy, Debug)]
pub struct DeEsserParams {
    pub frequency_hz: f64,
    pub threshold_db: f64,
    pub max_reduction_db: f64,
    pub ratio: f64,
    pub mix: f64,
}

impl Default for DeEsserParams {
    fn default() -> Self {
        Self {
            frequency_hz: 6800.,
            threshold_db: -24.,
            max_reduction_db: 8.,
            ratio: 4.,
            mix: 1.,
        }
    }
}

#[derive(Clone, Copy)]
struct BandPass {
    b0: f64,
    a1: f64,
    a2: f64,
    state: [[f64; 2]; 2],
}

impl BandPass {
    fn new(low_hz: f64, high_hz: f64, rate: f64) -> Self {
        // Bilinear transform of a unity-peak band-pass. Prewarp the two
        // half-power edges so the peak lies between them even near Nyquist.
        let low = (PI * low_hz / rate).tan();
        let high = (PI * high_hz / rate).tan();
        let bandwidth = high - low;
        let center_squared = low * high;
        let a0 = 1. + bandwidth + center_squared;
        Self {
            b0: bandwidth / a0,
            a1: 2. * (center_squared - 1.) / a0,
            a2: (1. - bandwidth + center_squared) / a0,
            state: [[0.; 2]; 2],
        }
    }

    fn process(&mut self, frame: [f64; 2]) -> [f64; 2] {
        std::array::from_fn(|ch| {
            let input = self.b0 * frame[ch];
            let [z1, z2] = self.state[ch];
            let output = input + z1;
            self.state[ch] = [
                clean(z2 - self.a1 * output),
                clean(-input - self.a2 * output),
            ];
            output
        })
    }
}

pub struct DeEsser {
    filters: Option<[BandPass; 4]>,
    mix: f64,
    threshold_db: f64,
    max_reduction_db: f64,
    slope: f64,
    detector_coeff: f64,
    attack: f64,
    release: f64,
    detector_power: f64,
    reduction_db: f64,
}

impl DeEsser {
    pub fn new(params: DeEsserParams, sample_rate: u32) -> Self {
        let defaults = DeEsserParams::default();
        let bounded = |value: f64, low: f64, high: f64, default: f64| {
            if value.is_finite() {
                value.clamp(low, high)
            } else {
                default
            }
        };
        let center_hz = bounded(params.frequency_hz, 4000., 10000., defaults.frequency_hz);
        let threshold_db = bounded(params.threshold_db, -48., 0., defaults.threshold_db);
        let max_reduction_db = bounded(params.max_reduction_db, 0., 24., defaults.max_reduction_db);
        let ratio = bounded(params.ratio, 1.5, 12., defaults.ratio);
        let mix = bounded(params.mix, 0., 1., defaults.mix);

        let rate = f64::from(sample_rate.max(1));
        let low_hz = center_hz * (5000. / 6800.);
        let high_hz = center_hz * (9000. / 6800.);
        let limited_high_hz = high_hz.min(rate * 0.42);
        let bandwidth_fraction = (limited_high_hz - low_hz) / (high_hz - low_hz);
        // Fade the correction to dry as the usable band narrows. Below a
        // quarter of the requested bandwidth there is no filter to run.
        let headroom = ((bandwidth_fraction - 0.25) * 4.).clamp(0., 1.);
        let mix = mix * headroom * headroom * (3. - 2. * headroom);
        let filters = (mix > 0. && max_reduction_db > 0.)
            .then(|| [BandPass::new(low_hz, limited_high_hz, rate); 4]);
        let coefficient = |seconds: f64| (-1. / (seconds * rate)).exp();

        Self {
            filters,
            mix,
            threshold_db,
            max_reduction_db,
            slope: 1. - 1. / ratio,
            detector_coeff: coefficient(DETECTOR_SECONDS),
            attack: coefficient(ATTACK_SECONDS),
            release: coefficient(RELEASE_SECONDS),
            detector_power: 0.,
            reduction_db: 0.,
        }
    }

    #[cfg(test)]
    pub const fn latency_samples(&self) -> usize {
        0
    }

    #[cfg(test)]
    pub fn reset(&mut self) {
        if let Some(filters) = &mut self.filters {
            for filter in filters {
                filter.state = [[0.; 2]; 2];
            }
        }
        self.detector_power = 0.;
        self.reduction_db = 0.;
    }

    pub fn process(&mut self, samples: &mut [[f32; 2]]) {
        for frame in samples {
            for sample in frame.iter_mut() {
                if !sample.is_finite() || sample.is_subnormal() {
                    *sample = 0.;
                }
            }
            let Some([split, detector @ ..]) = &mut self.filters else {
                continue;
            };
            let dry = frame.map(f64::from);
            let band = split.process(dry);
            // Steepen the detector skirt to reject vowel harmonics.
            let key = detector
                .iter_mut()
                .fold(band, |key, filter| filter.process(key));
            // Link on the louder channel without summing potentially opposed phases.
            let peak = key[0].abs().max(key[1].abs());
            self.detector_power = clean(
                self.detector_coeff * self.detector_power
                    + (1. - self.detector_coeff) * peak * peak,
            );
            let over_db = 10. * self.detector_power.max(1e-24).log10() - self.threshold_db;
            let over_knee_db = if over_db <= -HALF_KNEE_DB {
                0.
            } else if over_db >= HALF_KNEE_DB {
                over_db
            } else {
                (over_db + HALF_KNEE_DB).powi(2) / (4. * HALF_KNEE_DB)
            };
            let target_db = (self.slope * over_knee_db).min(self.max_reduction_db);
            let coeff = if target_db > self.reduction_db {
                self.attack
            } else {
                self.release
            };
            self.reduction_db = target_db + coeff * (self.reduction_db - target_db);
            if self.reduction_db < 1e-6 {
                self.reduction_db = 0.;
                continue;
            }

            // Subtract only the attenuated fraction of the band. The original
            // dry sample is the whole output whenever the reduction is zero.
            let removed = self.mix * (1. - 10f64.powf(-self.reduction_db / 20.));
            *frame = std::array::from_fn(|ch| finite_sample(dry[ch] - removed * band[ch], true));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustfft::{num_complex::Complex, FftPlanner};
    use std::f64::consts::TAU;

    const RATE: u32 = 48_000;

    fn sine(frame: usize, hz: f64, rate: u32) -> f64 {
        (TAU * hz * frame as f64 / f64::from(rate)).sin()
    }

    fn vowel(frame: usize) -> f64 {
        (1..=12)
            .map(|harmonic| 0.18 / harmonic as f64 * sine(frame, 200. * harmonic as f64, RATE))
            .sum()
    }

    fn band_power(samples: &[[f32; 2]]) -> f64 {
        let len = samples.len();
        let mut bins: Vec<_> = samples
            .iter()
            .enumerate()
            .map(|(i, frame)| {
                let window = 0.5 - 0.5 * (TAU * i as f64 / len as f64).cos();
                Complex::new(window * f64::from(frame[0]), 0.)
            })
            .collect();
        FftPlanner::new().plan_fft_forward(len).process(&mut bins);
        let first = (5000 * len).div_ceil(RATE as usize);
        let last = 9000 * len / RATE as usize;
        bins[first..=last].iter().map(|bin| bin.norm_sqr()).sum()
    }

    #[test]
    fn l1_cleanup_noise_deess() {
        let pure_vowel: Vec<_> = (0..9600).map(|i| [vowel(i) as f32; 2]).collect();
        let burst = 2400..6240;
        let mut input = pure_vowel.clone();
        for (i, frame) in input[burst.clone()].iter_mut().enumerate() {
            let sibilance = 0.72 * sine(i, 6500., RATE) as f32;
            *frame = [frame[0] + sibilance, frame[1] - sibilance * 0.5];
        }
        let mut processor = DeEsser::new(DeEsserParams::default(), RATE);
        let mut output = input.clone();
        processor.process(&mut output);
        let attenuation =
            10. * (band_power(&input[burst.clone()]) / band_power(&output[burst])).log10();
        assert!(
            attenuation >= 6.,
            "6.5 kHz burst attenuation {attenuation:.3} dB"
        );

        processor.reset();
        let mut output = pure_vowel.clone();
        processor.process(&mut output);
        let power = |samples: &[[f32; 2]]| {
            samples
                .iter()
                .flatten()
                .map(|&sample| f64::from(sample).powi(2))
                .sum::<f64>()
        };
        let change_db = 10. * (power(&output) / power(&pure_vowel)).log10();
        assert!(
            change_db.abs() < 0.05,
            "vowel level change {change_db:.6} dB"
        );
        assert!(
            output == pure_vowel,
            "below-knee audio should pass through exactly"
        );
    }

    #[test]
    fn sample_rate_limits_and_finite_output() {
        for rate in [
            0, 8000, 11_000, 11_025, 16_000, 22_050, 44_100, 48_000, 96_000, 192_000,
        ] {
            for frequency_hz in [4000., 6800., 10_000.] {
                let params = DeEsserParams {
                    frequency_hz,
                    ..DeEsserParams::default()
                };
                let mut processor = DeEsser::new(params, rate);
                let hz = 6500f64.min(f64::from(rate) * 0.4);
                let input: Vec<_> = (0..2048)
                    .map(|i| {
                        let peak = 0.9 * sine(i, hz, rate.max(1)) as f32;
                        [peak, -peak]
                    })
                    .collect();
                let mut output = input.clone();
                processor.process(&mut output);
                assert!(
                    output
                        .iter()
                        .flatten()
                        .all(|s| s.is_finite() && s.abs() < 2.),
                    "rate {rate}, frequency {frequency_hz}"
                );
                if rate <= 8000 || (rate <= 11_025 && frequency_hz >= 6800.) {
                    assert_eq!(input, output);
                }
                if rate == 16_000 && frequency_hz == 6800. {
                    assert_ne!(input, output, "the truncated band still needs to de-ess");
                }
                let mut extremes = [[f32::MAX, -f32::MAX], [f32::NAN, f32::INFINITY], [0.; 2]];
                processor.process(&mut extremes);
                assert!(extremes.iter().flatten().all(|s| s.is_finite()));
            }
        }
    }

    #[test]
    fn chunk_continuity_reset_and_stereo_link() {
        let input: Vec<_> = (0..24_697)
            .map(|i| {
                let amplitude = if (7700..13_900).contains(&i) {
                    0.8
                } else {
                    0.01
                };
                let left = (amplitude * sine(i, 6500., RATE) + vowel(i) * 0.2) as f32;
                [left, -0.25 * left]
            })
            .collect();
        let mut processor = DeEsser::new(DeEsserParams::default(), RATE);
        assert_eq!(processor.latency_samples(), 0);
        let mut full = input.clone();
        processor.process(&mut full);
        assert!(full != input);
        assert!(full.iter().all(|s| s[1] == -0.25 * s[0]));

        let mut chunked = input;
        processor.reset();
        for block in chunked.chunks_mut(8192) {
            processor.process(block);
        }
        let max_diff = full
            .iter()
            .flatten()
            .zip(chunked.iter().flatten())
            .map(|(a, b)| (a - b).abs())
            .fold(0., f32::max);
        assert!(max_diff < 1e-5, "chunked output difference {max_diff}");
    }
}
