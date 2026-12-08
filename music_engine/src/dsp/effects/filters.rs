use super::Effect;
struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
    z: [[f64; 2]; 2],
}
impl Biquad {
    fn new(kind: usize, f: f64, db: f64, rate: u32) -> Self {
        let a = 10f64.powf(db / 40.);
        let w = std::f64::consts::TAU * f.min(rate as f64 * 0.45) / rate as f64;
        let (s, c) = w.sin_cos();
        let alpha = if kind == 1 {
            s * (std::f64::consts::LN_2 * 0.5 * w / s).sinh()
        } else {
            s / std::f64::consts::SQRT_2
        };
        let t = 2. * a.sqrt() * alpha;
        let (b, a0, a1, a2) = match kind {
            0 => (
                [
                    a * ((a + 1.) - (a - 1.) * c + t),
                    2. * a * ((a - 1.) - (a + 1.) * c),
                    a * ((a + 1.) - (a - 1.) * c - t),
                ],
                (a + 1.) + (a - 1.) * c + t,
                -2. * ((a - 1.) + (a + 1.) * c),
                (a + 1.) + (a - 1.) * c - t,
            ),
            2 => (
                [
                    a * ((a + 1.) + (a - 1.) * c + t),
                    -2. * a * ((a - 1.) + (a + 1.) * c),
                    a * ((a + 1.) + (a - 1.) * c - t),
                ],
                (a + 1.) - (a - 1.) * c + t,
                2. * ((a - 1.) - (a + 1.) * c),
                (a + 1.) - (a - 1.) * c - t,
            ),
            _ => (
                [1. + alpha * a, -2. * c, 1. - alpha * a],
                1. + alpha / a,
                -2. * c,
                1. - alpha / a,
            ),
        };
        Self {
            b: b.map(|v| v / a0),
            a: [a1 / a0, a2 / a0],
            z: [[0.; 2]; 2],
        }
    }
    fn process(&mut self, s: &mut [f32; 2]) {
        for (ch, x) in s.iter_mut().enumerate() {
            let x0 = *x as f64;
            let y = self.b[0] * x0 + self.z[ch][0];
            self.z[ch][0] = self.b[1] * x0 - self.a[0] * y + self.z[ch][1];
            self.z[ch][1] = self.b[2] * x0 - self.a[1] * y;
            *x = y as f32;
        }
    }
}
pub(super) struct Eq {
    filters: Vec<Biquad>,
    gain: f32,
}
impl Eq {
    pub(super) fn new(e: &Effect, rate: u32) -> Self {
        let keys = [
            "low_gain",
            "band1_gain",
            "band2_gain",
            "band3_gain",
            "band4_gain",
            "high_gain",
        ];
        let freq = [160., 300., 1000., 2500., 6000., 9000.];
        let filters: Vec<_> = keys
            .iter()
            .enumerate()
            .filter(|(_, k)| e.parameters[**k] != 0.)
            .map(|(i, k)| {
                Biquad::new(
                    if i == 0 {
                        0
                    } else if i == 5 {
                        2
                    } else {
                        1
                    },
                    freq[i],
                    e.parameters[*k],
                    rate,
                )
            })
            .collect();
        let gain = 10f64.powf(e.parameters["master_gain"] / 20.) as f32;
        Self { filters, gain }
    }
    pub(super) fn process(&mut self, samples: &mut [[f32; 2]]) {
        for s in samples {
            for f in &mut self.filters {
                f.process(s);
            }
            s[0] *= self.gain;
            s[1] *= self.gain;
        }
    }
}
