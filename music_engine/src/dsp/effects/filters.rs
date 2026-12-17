use super::Effect;
pub(super) struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
    z: [[f64; 2]; 2],
}
impl Biquad {
    fn new(kind: usize, f: f64, db: f64, rate: u32, q: Option<f64>) -> Self {
        let a = 10f64.powf(db / 40.);
        let w = std::f64::consts::TAU * f.min(rate as f64 * 0.45) / rate as f64;
        let (s, c) = w.sin_cos();
        let alpha = if let Some(q) = q {
            s / (2. * q)
        } else if kind == 1 {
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
            3 => (
                [(1. + c) * 0.5, -1. - c, (1. + c) * 0.5],
                1. + alpha,
                -2. * c,
                1. - alpha,
            ),
            4 => (
                [(1. - c) * 0.5, 1. - c, (1. - c) * 0.5],
                1. + alpha,
                -2. * c,
                1. - alpha,
            ),
            5 => ([1., -2. * c, 1.], 1. + alpha, -2. * c, 1. - alpha),
            6 => ([alpha, 0., -alpha], 1. + alpha, -2. * c, 1. - alpha),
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
    pub(super) fn butterworth(cutoff: f64, rate: u32, high_pass: bool) -> Self {
        let rate = f64::from(rate.max(1));
        let cutoff = cutoff.clamp(rate * 1e-6, rate * 0.45);
        let (s, c) = (std::f64::consts::TAU * cutoff / rate).sin_cos();
        let alpha = s / std::f64::consts::SQRT_2;
        let a0 = 1. + alpha;
        let b0 = if high_pass {
            (1. + c) * 0.5
        } else {
            (1. - c) * 0.5
        };
        let b1 = if high_pass { -2. * b0 } else { 2. * b0 };
        Self {
            b: [b0 / a0, b1 / a0, b0 / a0],
            a: [-2. * c / a0, (1. - alpha) / a0],
            z: [[0.; 2]; 2],
        }
    }

    fn process(&mut self, s: &mut [f32; 2]) {
        *s = self.process_f64(s.map(f64::from)).map(|x| x as f32);
    }

    pub(super) fn process_f64(&mut self, s: [f64; 2]) -> [f64; 2] {
        std::array::from_fn(|ch| {
            let x = s[ch];
            let y = self.b[0] * x + self.z[ch][0];
            self.z[ch][0] = self.b[1] * x - self.a[0] * y + self.z[ch][1];
            self.z[ch][1] = self.b[2] * x - self.a[1] * y;
            self.z[ch] = self.z[ch].map(crate::dsp::meter::clean);
            y
        })
    }

    pub(super) fn decay_frames(&self, amplitude: f64) -> f64 {
        // The Butterworth poles are conjugates with radius sqrt(a2).
        amplitude.ln() / (0.5 * self.a[1].ln())
    }
}
pub(super) struct Eq {
    filters: Vec<Biquad>,
    gain: f32,
}
impl Eq {
    const BAND_KEYS: [&'static str; 6] = [
        "low_gain",
        "band1_gain",
        "band2_gain",
        "band3_gain",
        "band4_gain",
        "high_gain",
    ];
    fn pass_filters(e: &Effect, rate: u32) -> (bool, bool) {
        let hp = e.parameters.get("hp_freq").copied().unwrap_or(0.);
        let lp = e.parameters.get("lp_freq").copied().unwrap_or(0.);
        (hp >= 20., lp > 0. && lp < f64::from(rate) * 0.45)
    }

    pub(super) fn filter_count(e: &Effect, rate: u32) -> usize {
        let (hp, lp) = Self::pass_filters(e, rate);
        Self::bands(e, rate).count() + usize::from(hp) + usize::from(lp)
    }
    fn bands(e: &Effect, rate: u32) -> impl Iterator<Item = Biquad> + '_ {
        let freq = [160., 300., 1000., 2500., 6000., 9000.];
        Self::BAND_KEYS
            .iter()
            .enumerate()
            .filter_map(move |(i, key)| {
                let prefix = key.trim_end_matches("_gain");
                let get = |name: &str| e.parameters.get(&format!("{prefix}_{name}")).copied();
                let kind = get("type").map(|v| v as usize).unwrap_or(match i {
                    0 => 0,
                    5 => 2,
                    _ => 1,
                });
                let gain = e.parameters[*key];
                (gain != 0. || kind >= 3).then(|| {
                    Biquad::new(kind, get("freq").unwrap_or(freq[i]), gain, rate, get("q"))
                })
            })
    }
    pub(super) fn new(e: &Effect, rate: u32) -> Self {
        let bands = Self::bands(e, rate);
        let hp = e.parameters.get("hp_freq").copied().unwrap_or(0.);
        let lp = e.parameters.get("lp_freq").copied().unwrap_or(0.);
        let (use_hp, use_lp) = Self::pass_filters(e, rate);
        let high_pass = use_hp.then(|| Biquad::butterworth(hp, rate, true));
        let low_pass = use_lp.then(|| Biquad::butterworth(lp, rate, false));
        let mut filters = Vec::with_capacity(Self::filter_count(e, rate));
        filters.extend(high_pass.into_iter().chain(bands).chain(low_pass));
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

#[test]
fn desktop_eq_response_vectors() {
    use serde_json::Value;
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../contracts/engine-integration/eq-response.json"
    ))
    .unwrap();
    for case in cases["cases"].as_array().unwrap() {
        let rate = case["rate"].as_u64().unwrap() as u32;
        let mut effect = Effect::insert_value(&case["effect"]).unwrap();
        // The UI mask removes an entire band, including gain-independent types.
        if let Some(mask) = case["bypass"].as_array() {
            for prefix in mask {
                let prefix = prefix.as_str().unwrap();
                if matches!(prefix, "hp" | "lp") {
                    effect.set(&format!("{prefix}_freq"), 0.).unwrap();
                } else {
                    effect.set(&format!("{prefix}_type"), 1.).unwrap();
                    effect.set(&format!("{prefix}_gain"), 0.).unwrap();
                }
            }
        }
        let eq = Eq::new(&effect, rate);
        let frequencies = cases["hz"].as_array().unwrap();
        let expected = case["db"].as_array().unwrap();
        assert_eq!(frequencies.len(), expected.len());
        for (hz, reference) in frequencies.iter().zip(expected) {
            let w = std::f64::consts::TAU * hz.as_f64().unwrap() / f64::from(rate);
            // Factor out exp(-jw) and evaluate each section's magnitude.
            let magnitude =
                |x: f64, y: f64, z: f64| ((x + z) * w.cos() + y).hypot((x - z) * w.sin());
            let mut gain = f64::from(eq.gain);
            for f in &eq.filters {
                gain *= magnitude(f.b[0], f.b[1], f.b[2]) / magnitude(1., f.a[0], f.a[1]);
            }
            let db = if super::active(&effect) {
                20. * gain.log10()
            } else {
                0.
            };
            assert!(
                (db - reference.as_f64().unwrap()).abs() < 1e-6,
                "{case} at {hz}: {db}"
            );
        }
    }
}
