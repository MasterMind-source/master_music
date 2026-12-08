use super::*;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TempoPoint {
    pub beat: f64,
    pub bpm: f64,
    #[serde(default = "step")]
    pub curve: String,
}
fn step() -> String {
    "step".into()
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MeterPoint {
    pub beat: f64,
    pub numerator: u32,
    pub denominator: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Timeline {
    pub bpm: f64,
    pub numerator: u32,
    pub denominator: u32,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tempo_map: Vec<TempoPoint>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub meter_map: Vec<MeterPoint>,
}
impl Default for Timeline {
    fn default() -> Self {
        Self {
            bpm: 120.,
            numerator: 4,
            denominator: 4,
            tempo_map: vec![],
            meter_map: vec![],
        }
    }
}
impl Timeline {
    pub fn validate(&self) -> Res<()> {
        let bpm = |b: f64| b.is_finite() && (1. ..=1000.).contains(&b);
        let meter = |n: u32, d: u32| (1..=64).contains(&n) && d <= 64 && d.is_power_of_two();
        if !bpm(self.bpm) || !meter(self.numerator, self.denominator) {
            return err("invalid_timeline");
        }
        for (i, p) in self.tempo_map.iter().enumerate() {
            if !bpm(p.bpm)
                || !p.beat.is_finite()
                || (i == 0 && p.beat != 0.)
                || (i > 0 && p.beat <= self.tempo_map[i - 1].beat)
                || !matches!(p.curve.as_str(), "step" | "linear")
            {
                return err("invalid_tempo_map");
            }
        }
        for (i, p) in self.meter_map.iter().enumerate() {
            if !meter(p.numerator, p.denominator)
                || !p.beat.is_finite()
                || (i == 0 && p.beat != 0.)
                || (i > 0 && p.beat <= self.meter_map[i - 1].beat)
            {
                return err("invalid_meter_map");
            }
        }
        Ok(())
    }
    fn segment(b0: f64, b1: f64, width: f64, x: f64, linear: bool) -> f64 {
        let k = if linear { (b1 - b0) / width } else { 0. };
        if k.abs() < 1e-9 {
            60. * x / b0
        } else {
            60. / k * (k * x / b0).ln_1p()
        }
    }
    pub fn beat_to_seconds(&self, beat: f64) -> f64 {
        if self.tempo_map.is_empty() {
            return beat * 60. / self.bpm;
        }
        let mut time = 0.;
        for (i, p) in self.tempo_map.iter().enumerate() {
            if let Some(n) = self.tempo_map.get(i + 1) {
                let x = (beat - p.beat).min(n.beat - p.beat).max(0.);
                time += Self::segment(p.bpm, n.bpm, n.beat - p.beat, x, p.curve == "linear");
                if beat < n.beat {
                    return time;
                }
            } else {
                time += (beat - p.beat).max(0.) * 60. / p.bpm;
            }
        }
        time
    }
    pub fn seconds_to_beat(&self, mut time: f64) -> f64 {
        if self.tempo_map.is_empty() {
            return time * self.bpm / 60.;
        }
        for (i, p) in self.tempo_map.iter().enumerate() {
            if let Some(n) = self.tempo_map.get(i + 1) {
                let width = n.beat - p.beat;
                let duration = Self::segment(p.bpm, n.bpm, width, width, p.curve == "linear");
                if time > duration {
                    time -= duration;
                    continue;
                }
                let k = if p.curve == "linear" {
                    (n.bpm - p.bpm) / width
                } else {
                    0.
                };
                return p.beat
                    + if k.abs() < 1e-9 {
                        time * p.bpm / 60.
                    } else {
                        p.bpm / k * (time * k / 60.).exp_m1()
                    };
            }
            return p.beat + time * p.bpm / 60.;
        }
        0.
    }
    pub fn beat_to_sample(&self, beat: f64, rate: u32) -> usize {
        (self.beat_to_seconds(beat) * rate as f64).round() as usize
    }
    pub fn sample_to_beat(&self, sample: usize, rate: u32) -> f64 {
        self.seconds_to_beat(sample as f64 / rate as f64)
    }
    pub fn bpm_at(&self, beat: f64) -> f64 {
        let Some(i) = self.tempo_map.iter().rposition(|p| p.beat <= beat) else {
            return self.bpm;
        };
        let p = &self.tempo_map[i];
        if let Some(n) = self.tempo_map.get(i + 1).filter(|_| p.curve == "linear") {
            p.bpm + (n.bpm - p.bpm) * (beat - p.beat) / (n.beat - p.beat)
        } else {
            p.bpm
        }
    }
    pub fn public(&self) -> Value {
        let mut v = serde_json::to_value(self).unwrap();
        v["musical_time"] = json!("beats (quarter-note ticks, PPQN=1920)");
        v["audio_time"] = json!("samples at session sample rate");
        v
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn analytic_ramp_roundtrip() {
        let t = Timeline {
            tempo_map: vec![
                TempoPoint {
                    beat: 0.,
                    bpm: 120.,
                    curve: "step".into(),
                },
                TempoPoint {
                    beat: 8.,
                    bpm: 120.,
                    curve: "linear".into(),
                },
                TempoPoint {
                    beat: 24.,
                    bpm: 60.,
                    curve: "linear".into(),
                },
                TempoPoint {
                    beat: 48.,
                    bpm: 60.000000001,
                    curve: "step".into(),
                },
            ],
            ..Default::default()
        };
        t.validate().unwrap();
        assert!((t.beat_to_seconds(24.) - (4. + 16. * 2f64.ln())).abs() < 1e-10);
        for rate in [8000, 44100, 48000, 192000] {
            for sample in (0..rate as usize * 80).step_by(137) {
                let beat = t.sample_to_beat(sample, rate);
                assert!((t.beat_to_seconds(beat) * rate as f64 - sample as f64).abs() < 1e-6);
                assert_eq!(t.beat_to_sample(beat, rate), sample);
            }
        }
    }
}
