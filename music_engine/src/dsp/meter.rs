//! Streaming stereo BS.1770 / EBU R128. Only 100 ms energies and gated
//! observations are retained. No allocation proportional to the sample rate.
use serde_json::{json, Value};
use std::f64::consts::PI;

// One hour at the lowest supported sample rate, including 100 ms rounding.
const BLOCKS: usize = 36_050;
pub const HEAP_BYTES: usize = (BLOCKS + BLOCKS / 10) * size_of::<f64>();

pub(crate) fn clean(x: f64) -> f64 {
    if x.is_normal() {
        x
    } else {
        0.
    }
}

// Polyphase 49-tap windowed sinc interpolator. The integer phase is
// an exact delayed copy. The same detector drives the modern limiter.
#[derive(Clone)]
pub struct Peak {
    history: [[f64; 2]; 12],
    taps: [[f64; 12]; 3],
}
impl Peak {
    pub const LATENCY: usize = 6;
    pub fn new(rate: u32) -> Self {
        let taps = std::array::from_fn(|phase| {
            std::array::from_fn(|i| {
                let x = i as f64 - 6. + (phase + 1) as f64 / 4.;
                // At double rates the audio band leaves room for Blackman's
                // wider transition band and lower onset ringing. Keep all
                // four phases and the same group delay at every rate.
                let angle = PI * x / 6.;
                let window = if rate >= 88_200 {
                    0.42 + 0.5 * angle.cos() + 0.08 * (2. * angle).cos()
                } else {
                    0.5 + 0.5 * angle.cos()
                };
                (PI * x).sin() / (PI * x) * window
            })
        });
        Self {
            history: [[0.; 2]; 12],
            taps,
        }
    }
    #[inline]
    pub fn step(&mut self, x: [f64; 2]) -> ([f64; 2], f64) {
        self.history.copy_within(0..11, 1);
        self.history[0] = x;
        let center = self.history[6];
        let mut peak = center[0].abs().max(center[1].abs());
        for taps in &self.taps {
            let mut l = 0.;
            let mut r = 0.;
            for i in 0..12 {
                l += self.history[i][0] * taps[i];
                r += self.history[i][1] * taps[i];
            }
            peak = peak.max(l.abs()).max(r.abs());
        }
        (center, peak)
    }
}

#[derive(Default)]
struct Filter {
    b: [f64; 3],
    a: [f64; 2],
    z: [[f64; 2]; 2],
}
impl Filter {
    fn step(&mut self, ch: usize, x: f64) -> f64 {
        let y = x * self.b[0] + self.z[ch][0];
        self.z[ch][0] = clean(x * self.b[1] - y * self.a[0] + self.z[ch][1]);
        self.z[ch][1] = clean(x * self.b[2] - y * self.a[1]);
        clean(y)
    }
    fn k_weighting(rate: u32) -> [Self; 2] {
        let k = (PI * 1681.974450955533 / rate as f64).tan();
        let q = 0.7071752369554196;
        let h = 10f64.powf(3.999843853973347 / 20.);
        let mid = h.powf(0.4996667741545416);
        let d = 1. + k / q + k * k;
        let shelf = Self {
            b: [
                h + mid * k / q + k * k,
                2. * (k * k - h),
                h - mid * k / q + k * k,
            ]
            .map(|x| x / d),
            a: [2. * (k * k - 1.) / d, (1. - k / q + k * k) / d],
            ..Self::default()
        };
        let k = (PI * 38.13547087602444 / rate as f64).tan();
        let q = 0.5003270373238773;
        let d = 1. + k / q + k * k;
        let roll = Self {
            b: [1., -2., 1.],
            a: [2. * (k * k - 1.) / d, (1. - k / q + k * k) / d],
            ..Self::default()
        };
        [shelf, roll]
    }
}

pub struct Meter {
    filters: [Filter; 2],
    detector: Peak,
    peak: f64,
    interval: usize,
    min_frames: usize,
    samples: usize,
    power: f64,
    history: [f64; 30],
    momentary: Vec<f64>,
    short: Vec<f64>,
}
fn lu(e: f64) -> f64 {
    -0.691 + 10. * e.log10()
}
fn gated_mean(values: &[f64], gate: f64) -> Option<f64> {
    let mut sum = 0.;
    let mut count = 0;
    for &v in values {
        if v >= gate {
            sum += v;
            count += 1;
        }
    }
    (count > 0).then(|| sum / count as f64)
}
impl Meter {
    pub fn new(rate: u32) -> Self {
        Self {
            filters: Filter::k_weighting(rate),
            detector: Peak::new(rate),
            peak: 0.,
            interval: (rate as usize + 5) / 10,
            min_frames: (rate as usize * 2).div_ceil(5),
            samples: 0,
            power: 0.,
            history: [0.; 30],
            momentary: Vec::with_capacity(BLOCKS),
            short: Vec::with_capacity(BLOCKS / 10),
        }
    }
    pub fn add(&mut self, samples: &[[f32; 2]]) {
        for frame in samples {
            let x = frame.map(|s| if s.is_normal() { s as f64 } else { 0. });
            // Phase zero represents input frame samples - LATENCY.
            let peak = self.detector.step(x).1;
            if self.samples >= Peak::LATENCY {
                self.peak = self.peak.max(peak);
            }
            for (ch, v) in x.into_iter().enumerate() {
                let v = self.filters[0].step(ch, v);
                self.power += self.filters[1].step(ch, v).powi(2);
            }
            self.samples += 1;
            if self.samples.is_multiple_of(self.interval) {
                let i = self.samples / self.interval;
                self.history.rotate_left(1);
                self.history[29] = self.power / self.interval as f64;
                self.power = 0.;
                if i >= 4 {
                    let e = self.history[26..].iter().sum::<f64>() / 4.;
                    if e > 0. && lu(e) >= -70. {
                        self.momentary.push(e);
                    }
                }
                if i >= 30 && i.is_multiple_of(10) {
                    let e = self.history.iter().sum::<f64>() / 30.;
                    if e > 0. && lu(e) >= -70. {
                        self.short.push(e);
                    }
                }
            }
        }
    }
    pub fn report(&mut self, rms: f64) -> Value {
        let integrated = gated_mean(&self.momentary, 0.)
            .filter(|_| self.samples >= self.min_frames)
            .and_then(|v| gated_mean(&self.momentary, v * 0.1))
            .map(lu);
        let mut lra = 0.;
        if let Some(mean) = gated_mean(&self.short, 0.) {
            self.short.sort_unstable_by(f64::total_cmp);
            let gated = &self.short[self.short.partition_point(|v| *v < mean * 0.01)..];
            let percentile = |p: f64| lu(gated[((gated.len() - 1) as f64 * p).round() as usize]);
            lra = percentile(0.95) - percentile(0.10);
        }
        let db = |x: f64| {
            if x.is_normal() && x > 0. {
                20. * x.log10()
            } else {
                -120.
            }
        };
        // Drain only the interpolator. Reporting cannot advance either the
        // streaming detector or the loudness windows.
        let mut detector = self.detector.clone();
        let mut peak = self.peak;
        for i in 0..Peak::LATENCY {
            let delayed = detector.step([0.; 2]).1;
            if self.samples + i >= Peak::LATENCY {
                peak = peak.max(delayed);
            }
        }
        json!({"integrated_lufs":integrated,"lra_lu":lra,"true_peak_dbtp":db(peak),"rms_dbfs":db(rms)})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // libebur128 1.2.6, float stereo, mode I | LRA | TRUE_PEAK.
    #[test]
    fn ebu_reference_vectors() {
        for (rate, seconds, hz, lufs, range, tp) in [
            (48000, 30, 1000., -8.85387, 13.97943, -6.01788),
            (44100, 6, 997., -19.997216, 0., -19.99494),
            (96000, 6, 11997., -16.67042, 0., -20.),
            (48000, 6, 11997., -16.64834, 0., -20.),
            (48000, 10, 6000., -16.66148, 0., -19.89493),
        ] {
            let mut m = Meter::new(rate);
            let hop = rate as usize / 10;
            for j in 0..seconds * 10 {
                let a = if seconds == 30 {
                    [0.01, 0.1, 0.5][j / 100]
                } else {
                    0.1
                };
                let chunk: Vec<_> = (0..hop)
                    .map(|i| {
                        [(a * (2. * PI * hz * (j * hop + i) as f64 / rate as f64 + 0.17).sin())
                            as f32; 2]
                    })
                    .collect();
                m.add(&chunk);
            }
            let r = m.report(0.);
            for (key, expected, epsilon) in [
                ("integrated_lufs", lufs, 0.1),
                ("lra_lu", range, 0.2),
                ("true_peak_dbtp", tp, 0.1),
            ] {
                assert!(
                    (r[key].as_f64().unwrap() - expected).abs() <= epsilon,
                    "{r} {key}"
                );
            }
        }
    }
    #[test]
    fn gate_silence_and_short_fallback() {
        let mut last = Meter::new(48000);
        last.add(&[[0., 0.]; 64]);
        last.add(&[[0., -0.5]]);
        assert!((last.report(0.)["true_peak_dbtp"].as_f64().unwrap() + 6.0206).abs() < 0.001);
        for x in [0., 1e-5, f32::from_bits(1), f32::NAN, f32::INFINITY] {
            let mut m = Meter::new(48000);
            m.add(&vec![[x; 2]; 48000]);
            let r = m.report(0.);
            assert!(r["integrated_lufs"].is_null());
            assert_eq!(r["lra_lu"], 0.);
            if x == 1e-5 {
                assert!((-101. ..-98.).contains(&r["true_peak_dbtp"].as_f64().unwrap()));
            } else {
                assert_eq!(r["true_peak_dbtp"], -120.);
            }
        }
        let mut m = Meter::new(48000);
        let x: Vec<_> = (0..4800)
            .map(|i| [(0.1 * (2. * PI * 1000. * i as f64 / 48000. + 0.17).sin()) as f32; 2])
            .collect();
        m.add(&x);
        let r = m.report((x.iter().map(|s| (s[0] as f64).powi(2)).sum::<f64>() / 4800.).sqrt());
        assert!(r["integrated_lufs"].is_null());
        assert!((r["rms_dbfs"].as_f64().unwrap() + 23.0103).abs() < 0.001);
        assert!((r["true_peak_dbtp"].as_f64().unwrap() + 19.99728).abs() < 0.1);
    }

    #[test]
    fn fir_tail_and_last_frame_at_48_and_96_khz() {
        for rate in [48000, 96000] {
            let mut m = Meter::new(rate);
            m.add(&vec![[0.; 2]; rate as usize]);
            m.add(&[[0.9; 2]; 2]);
            m.add(&[[0.; 2]; 4]);
            let report = m.report(0.);
            let db = report["true_peak_dbtp"].as_f64().unwrap();
            assert!(db >= if rate == 48000 { 1.0 } else { -0.3 }, "{rate}: {db}");
            assert_eq!(report, m.report(0.));
            let mut m = Meter::new(rate);
            m.add(&vec![[0.; 2]; rate as usize]);
            m.add(&[[0., -1.]]);
            assert_eq!(m.report(0.)["true_peak_dbtp"], 0.);
        }
    }
}
