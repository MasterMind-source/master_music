use crate::model::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
mod chorus;
mod delay;
mod filters;
mod limiter;
mod reverb;
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Effect {
    pub effect_id: String,
    pub uri: String,
    #[serde(default)]
    pub bypassed: bool,
    pub parameters: BTreeMap<String, f64>,
}
pub fn canonical(id: &str) -> &str {
    if id == "comp" {
        "compressor"
    } else {
        id
    }
}
pub fn specs(id: &str) -> Res<Vec<(&'static str, f64, f64, f64)>> {
    Ok(match canonical(id) {
        "eq" => vec![
            ("hp_freq", 0., 2000., 0.),
            ("lp_freq", 0., 20000., 0.),
            ("low_gain", -20., 20., 0.),
            ("band1_gain", -20., 20., 0.),
            ("band2_gain", -20., 20., 0.),
            ("band3_gain", -20., 20., 0.),
            ("band4_gain", -20., 20., 0.),
            ("high_gain", -20., 20., 0.),
            ("master_gain", -20., 20., 0.),
            ("enable", 0., 1., 1.),
        ],
        "reverb" => vec![
            ("damping", 0., 1., 0.45),
            ("pre_delay_ms", 0., 100., 0.),
            ("blend", 0., 1., 0.3),
            ("room_size", 0.5, 1., 0.5),
            ("enable", 0., 1., 1.),
        ],
        "compressor" => vec![
            ("attack", 0.1, 100., 10.),
            ("release", 1., 2000., 80.),
            ("ratio", 1., 20., 4.),
            ("threshold", -60., 0., 0.),
            ("makeup", 0., 30., 0.),
            ("enable", 0., 1., 1.),
        ],
        "delay" => vec![
            ("time_ms", 1., 2000., 320.),
            ("feedback", 0., 0.92, 0.35),
            ("hp_freq", 0., 2000., 0.),
            ("lp_freq", 0., 20000., 0.),
            ("ping_pong", 0., 1., 0.),
            ("blend", 0., 1., 0.3),
            ("enable", 0., 1., 1.),
        ],
        "chorus" => vec![
            ("rate_hz", 0.05, 5., 0.8),
            ("depth_ms", 0.1, chorus::MAX_DEPTH_MS, 3.),
            ("feedback", 0., 0.6, 0.15),
            ("width", 0., 1., 0.8),
            ("blend", 0., 1., 0.35),
            ("enable", 0., 1., 1.),
        ],
        "limiter" => vec![
            ("enable", 0., 1., 1.),
            ("drive_db", 0., 18., 0.),
            ("ceiling_db", -12., 0., -1.),
            ("release_ms", 5., 500., 60.),
        ],
        _ => return err("effect_id_invalid"),
    })
}
impl Effect {
    pub fn new(id: &str) -> Res<Self> {
        let parameters = specs(id)?
            .into_iter()
            .map(|(k, _, _, d)| (k.into(), d))
            .collect();
        let id = canonical(id);
        Ok(Self {
            effect_id: id.into(),
            uri: match id {
                "compressor" => "urn:ardour:a-comp".into(),
                "chorus" | "delay" | "limiter" => format!("urn:music-engine:{id}"),
                _ => format!("urn:ardour:a-{id}"),
            },
            bypassed: false,
            parameters,
        })
    }
    pub fn set(&mut self, key: &str, value: f64) -> Res<()> {
        let (_, lo, hi, _) = specs(&self.effect_id)?
            .into_iter()
            .find(|s| s.0 == key)
            .ok_or("effect_parameter_invalid")?;
        if !value.is_finite() || (self.effect_id != "limiter" && !(lo..=hi).contains(&value)) {
            return err("effect_parameter_range");
        }
        if self.effect_id == "chorus" {
            let rate_hz = if key == "rate_hz" {
                value
            } else {
                self.parameters["rate_hz"]
            };
            let depth_ms = if key == "depth_ms" {
                value
            } else {
                self.parameters["depth_ms"]
            };
            chorus::validate_modulation(rate_hz, depth_ms)?;
        }
        self.parameters.insert(key.into(), value.clamp(lo, hi));
        Ok(())
    }
    pub fn from_value(v: &Value) -> Res<Self> {
        let mut e = Self::new(string(v, "effect_id")?)?;
        if let Some(p) = v.get("parameters") {
            for (k, v) in p.as_object().ok_or("effect_parameter_invalid")? {
                e.set(k, v.as_f64().ok_or("effect_parameter_range")?)?;
            }
        }
        e.bypassed = boolean(v, "bypassed", false)?;
        Ok(e)
    }
    pub fn validate(&self) -> Res<()> {
        let mut e = Self::new(&self.effect_id)?;
        if self.uri != e.uri
            || e.parameters.keys().any(|key| {
                !self.parameters.contains_key(key)
                    && !matches!(
                        (e.effect_id.as_str(), key.as_str()),
                        ("eq", "hp_freq" | "lp_freq") | ("reverb", "damping" | "pre_delay_ms")
                    )
            })
        {
            return err("effect_parameter_invalid");
        }
        for (k, v) in &self.parameters {
            e.set(k, *v)?;
            if e.parameters[k] != *v {
                return err("effect_parameter_range");
            }
        }
        Ok(())
    }
}
pub fn validate_chain(chain: &[Effect]) -> Res<()> {
    let mut ids = HashSet::new();
    for e in chain {
        e.validate()?;
        if !ids.insert(&e.effect_id) {
            return err("effect_exists");
        }
    }
    Ok(())
}
pub const MAX_STATE_BYTES: usize = 128 * 1024 * 1024;

fn active(e: &Effect) -> bool {
    !e.bypassed && e.parameters["enable"] >= 0.5
}

pub fn work_weight(chain: &[Effect], rate: u32) -> usize {
    chain
        .iter()
        .filter(|e| active(e))
        .map(|e| match canonical(&e.effect_id) {
            "eq" => 1 + usize::from(filters::Eq::filter_count(e, rate) > 3),
            "reverb" => 3,
            "compressor" | "limiter" => 1,
            "delay" if e.parameters["blend"] > 0. => {
                2 + usize::from(
                    ["hp_freq", "lp_freq"]
                        .iter()
                        .any(|&key| e.parameters[key] > 0.),
                )
            }
            "chorus" if e.parameters["blend"] > 0. => 3,
            _ => 0,
        })
        .sum()
}

pub fn tail_frames(chain: &[Effect], rate: u32) -> usize {
    chain
        .iter()
        .filter(|e| insert(e))
        .map(|e| match e.effect_id.as_str() {
            "delay" => delay::tail_frames(e, rate),
            "chorus" => chorus::tail_frames(e, rate),
            _ => 0,
        })
        .sum()
}

fn insert(e: &Effect) -> bool {
    active(e)
        && match e.effect_id.as_str() {
            "limiter" => false,
            "chorus" | "delay" => e.parameters["blend"] > 0.,
            _ => true,
        }
}

pub fn state_bytes(chain: &[Effect], rate: u32) -> usize {
    size_of::<Chain>()
        + chain
            .iter()
            .filter(|e| insert(e))
            .map(|e| {
                let heap = match canonical(&e.effect_id) {
                    "eq" => filters::Eq::filter_count(e, rate) * size_of::<filters::Biquad>(),
                    "reverb" => reverb::heap_bytes(e, rate),
                    "chorus" => chorus::heap_bytes(rate),
                    "delay" => delay::heap_bytes(e, rate),
                    _ => 0,
                };
                heap + size_of::<Processor>()
            })
            .sum::<usize>()
}

fn finite_sample(x: f64) -> f32 {
    // Prevent overflow at the f32 storage boundary even for extreme finite inputs.
    x.clamp(-f64::from(f32::MAX), f64::from(f32::MAX)) as f32
}

enum Processor {
    Chorus(chorus::Chorus),
    Eq(filters::Eq),
    Reverb(reverb::Reverb),
    Delay(delay::Delay),
    Compressor(Compressor),
}
pub struct Chain {
    effects: Vec<Processor>,
    output_limiter: Option<limiter::Limiter>,
}
impl Chain {
    pub fn new(chain: &[Effect], rate: u32) -> Self {
        let output_limiter = chain
            .iter()
            .find(|e| active(e) && e.effect_id == "limiter")
            .map(|e| limiter::Limiter::new(e, rate));
        let mut effects = Vec::with_capacity(chain.iter().filter(|e| insert(e)).count());
        effects.extend(chain.iter().filter(|e| insert(e)).filter_map(|e| {
            match canonical(&e.effect_id) {
                "eq" => Some(Processor::Eq(filters::Eq::new(e, rate))),
                "reverb" => Some(Processor::Reverb(reverb::Reverb::new(e, rate))),
                "chorus" => Some(Processor::Chorus(chorus::Chorus::new(e, rate))),
                "delay" => Some(Processor::Delay(delay::Delay::new(e, rate))),
                "compressor" => Some(Processor::Compressor(Compressor::new(e, rate))),
                _ => None,
            }
        }));
        Self {
            effects,
            output_limiter,
        }
    }

    pub fn process(&mut self, samples: &mut [[f32; 2]]) -> Res<()> {
        for fx in &mut self.effects {
            match fx {
                Processor::Eq(eq) => eq.process(samples),
                Processor::Reverb(reverb) => reverb.process(samples),
                Processor::Chorus(chorus) => {
                    super::audio_io::validate_samples(samples)?;
                    chorus.process(samples);
                }
                Processor::Delay(delay) => {
                    super::audio_io::validate_samples(samples)?;
                    delay.process(samples);
                }
                Processor::Compressor(compressor) => compressor.process(samples),
            }
            super::audio_io::validate_samples(samples)?;
        }
        Ok(())
    }

    // The limiter protects the output of the other inserts and the fader.
    pub fn limit_output(&mut self, samples: &mut [[f32; 2]]) -> Res<()> {
        if let Some(limiter) = &mut self.output_limiter {
            super::audio_io::validate_samples(samples)?;
            limiter.process(samples);
        }
        Ok(())
    }
}

struct Compressor {
    attack: f64,
    release: f64,
    rms_coeff: f64,
    rms: f64,
    reduction: f64,
    slope: f64,
    threshold: f64,
    makeup: f64,
}
impl Compressor {
    fn new(e: &Effect, rate: u32) -> Self {
        let p = &e.parameters;
        Self {
            attack: (-1. / (p["attack"] * 0.001 * rate as f64)).exp(),
            release: (-1. / (p["release"] * 0.001 * rate as f64)).exp(),
            rms_coeff: (-1. / (0.01 * rate as f64)).exp(),
            rms: 0.,
            reduction: 0.,
            slope: 1. - 1. / p["ratio"],
            threshold: p["threshold"],
            makeup: p["makeup"],
        }
    }
    fn process(&mut self, samples: &mut [[f32; 2]]) {
        // Stereo-linked RMS detector with a peak guard and a 6 dB soft knee.
        for s in samples {
            let peak = (s[0].abs().max(s[1].abs()) as f64).max(1e-12);
            self.rms = self.rms_coeff * self.rms
                + (1. - self.rms_coeff)
                    * (s[0] as f64 * s[0] as f64 + s[1] as f64 * s[1] as f64)
                    * 0.5;
            let db = 20. * self.rms.sqrt().max(peak * 0.5).max(1e-12).log10();
            let over = db - self.threshold;
            let wanted = if over <= -3. {
                0.
            } else if over >= 3. {
                self.slope * over
            } else {
                self.slope * (over + 3.).powi(2) / 12.
            };
            let coeff = if wanted > self.reduction {
                self.attack
            } else {
                self.release
            };
            self.reduction = coeff * self.reduction + (1. - coeff) * wanted;
            let g = 10f64.powf((self.makeup - self.reduction) / 20.) as f32;
            s[0] *= g;
            s[1] *= g;
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn process(chain: &[Effect], samples: &mut [[f32; 2]], rate: u32) {
        let mut chain = Chain::new(chain, rate);
        chain.process(samples).unwrap();
        chain.limit_output(samples).unwrap();
    }
    fn rms(s: &[[f32; 2]]) -> f64 {
        (s.iter()
            .flat_map(|s| s.iter())
            .map(|x| (*x as f64).powi(2))
            .sum::<f64>()
            / (s.len() * 2) as f64)
            .sqrt()
    }
    #[test]
    fn eq_pass_filters_and_low_rate_boundaries() {
        for rate in [8_000, 48_000] {
            let tone = |hz: f64| -> Vec<_> {
                (0..rate)
                    .map(|i| {
                        let x = (std::f64::consts::TAU * hz * f64::from(i) / f64::from(rate)).sin()
                            as f32;
                        [x, -x]
                    })
                    .collect()
            };
            let mut eq = Effect::new("eq").unwrap();
            let dry = tone(400.);
            let mut bypass = dry.clone();
            process(&[eq.clone()], &mut bypass, rate);
            assert_eq!(bypass, dry);
            eq.set("hp_freq", 19.99).unwrap();
            if rate == 8000 {
                eq.set("lp_freq", 3600.).unwrap();
                process(&[eq.clone()], &mut bypass, rate);
                assert_eq!(bypass, dry);
            }
            for (key, cutoff, stop, pass) in [
                ("hp_freq", 1000., 100., 3000.),
                ("lp_freq", 1000., 3000., 100.),
            ] {
                let mut eq = Effect::new("eq").unwrap();
                eq.set(key, cutoff).unwrap();
                let gain = |hz| {
                    let mut samples = tone(hz);
                    process(&[eq.clone()], &mut samples, rate);
                    rms(&samples[rate as usize / 2..]) / rms(&tone(hz))
                };
                assert!(gain(stop) < 0.12);
                assert!(gain(pass) > 0.98);
                assert!((gain(cutoff) - 1. / 2f64.sqrt()).abs() < 0.001);
            }
        }
        for lp in [f64::MIN_POSITIVE, 3599.999, 20000.] {
            let mut eq = Effect::new("eq").unwrap();
            eq.set("hp_freq", 2000.).unwrap();
            eq.set("lp_freq", lp).unwrap();
            let mut impulse = vec![[0.; 2]; 16_000];
            impulse[0] = [1., 0.];
            process(&[eq], &mut impulse, 8000);
            assert!(impulse.iter().all(|s| s[0].abs() <= 1. && s[1] == 0.));
            assert!(rms(&impulse[8000..]) < 1e-5);
        }
    }

    #[test]
    fn reverb_predelay_shifts_only_wet_path_and_damping_reduces_high_tail() {
        let mut reverb = Effect::new("reverb").unwrap();
        reverb.set("blend", 1.).unwrap();
        let impulse = |effect| {
            let mut samples = vec![[0.; 2]; 24_000];
            samples[0] = [1., 0.];
            process(&[effect], &mut samples, 48_000);
            samples
        };
        let dry_delay = impulse(reverb.clone());
        let mut legacy = reverb.clone();
        legacy.parameters.remove("pre_delay_ms");
        legacy.parameters.remove("damping");
        assert_eq!(impulse(legacy), dry_delay);
        reverb.set("pre_delay_ms", 37.5).unwrap();
        let delayed = impulse(reverb.clone());
        assert!(dry_delay.iter().any(|sample| *sample != [0.; 2]));
        assert!(delayed[..1800].iter().all(|sample| *sample == [0.; 2]));
        assert_eq!(delayed[1800..], dry_delay[..delayed.len() - 1800]);
        reverb.set("blend", 0.5).unwrap();
        assert_eq!(impulse(reverb)[0], [0.5, 0.]);

        let tail = |hz: f64, damping| {
            let mut fx = Effect::new("reverb").unwrap();
            fx.set("blend", 1.).unwrap();
            fx.set("damping", damping).unwrap();
            let mut samples = vec![[0.; 2]; 48_000];
            for (i, sample) in samples[..9600].iter_mut().enumerate() {
                let x = (std::f64::consts::TAU * hz * i as f64 / 48000.).sin() as f32;
                *sample = [x, x];
            }
            process(&[fx], &mut samples, 48_000);
            rms(&samples[16000..24000])
        };
        assert!(tail(9000., 0.9) / tail(9000., 0.) < tail(100., 0.9) / tail(100., 0.) * 0.5);
    }

    #[test]
    fn eq_gain_and_band_selectivity() {
        let tone = |f: f64| {
            (0..48000)
                .map(|i| {
                    let s = (i as f64 * f * std::f64::consts::TAU / 48000.).sin() as f32 * 0.1;
                    [s, s]
                })
                .collect::<Vec<_>>()
        };
        let mut e = Effect::new("eq").unwrap();
        e.set("band2_gain", 12.).unwrap();
        let mut a = tone(1000.);
        let mut b = tone(50.);
        process(&[e], &mut a, 48000);
        process(&[Effect::new("eq").unwrap()], &mut b, 48000);
        assert!(rms(&a[4800..]) / rms(&b[4800..]) > 3.7);
        let mut e = Effect::new("eq").unwrap();
        e.set("master_gain", -6.).unwrap();
        let mut a = tone(440.);
        process(&[e], &mut a, 48000);
        assert!((rms(&a) / rms(&tone(440.)) - 10f64.powf(-6. / 20.)).abs() < 1e-5);
    }
    #[test]
    fn compressor_reduces_loud_audio_and_reverb_has_stereo_tail() {
        let mut samples = vec![[0.8, 0.8]; 48000];
        let mut e = Effect::new("comp").unwrap();
        e.set("threshold", -18.).unwrap();
        process(&[e], &mut samples, 48000);
        assert!(rms(&samples[24000..]) < 0.25);
        let mut s = vec![[0.; 2]; 96000];
        s[0] = [1., 0.];
        let mut e = Effect::new("reverb").unwrap();
        e.set("blend", 1.).unwrap();
        process(&[e], &mut s, 48000);
        assert!(rms(&s[4800..48000]) > 1e-5);
        assert!(s.iter().any(|p| (p[0] - p[1]).abs() > 1e-5));
        assert!(rms(&s[72000..]) < rms(&s[4800..24000]));
    }
    #[test]
    fn chain_order_changes_compression_and_bypass_is_identity() {
        let dry: Vec<_> = (0..48000)
            .map(|i| {
                let x = (i as f32 * std::f32::consts::TAU * 440. / 48000.).sin() * 0.4;
                [x, x]
            })
            .collect();
        let mut eq = Effect::new("eq").unwrap();
        eq.set("master_gain", 12.).unwrap();
        let mut comp = Effect::new("comp").unwrap();
        comp.set("threshold", -24.).unwrap();
        comp.set("ratio", 10.).unwrap();
        let mut a = dry.clone();
        let mut b = dry.clone();
        process(&[eq.clone(), comp.clone()], &mut a, 48000);
        process(&[comp.clone(), eq.clone()], &mut b, 48000);
        assert!(rms(&a[24000..]) < rms(&b[24000..]) * 0.5);
        eq.bypassed = true;
        comp.bypassed = true;
        let mut c = dry.clone();
        process(&[eq, comp], &mut c, 48000);
        assert_eq!(c, dry);
    }
}
