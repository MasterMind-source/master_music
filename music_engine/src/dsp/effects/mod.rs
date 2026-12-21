use crate::model::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
mod acoustic;
mod chorus;
pub mod deesser;
mod delay;
mod filters;
mod limiter;
pub mod noise_reduction;
mod plate;
mod reverb;
mod saturation;
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Effect {
    pub effect_id: String,
    pub uri: String,
    #[serde(default)]
    pub bypassed: bool,
    pub parameters: BTreeMap<String, f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "mode_string"
    )]
    pub spatial_mode: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "mode_string"
    )]
    pub profile_id: Option<String>,
}
fn mode_string<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}
pub fn canonical(id: &str) -> &str {
    if id == "comp" {
        "compressor"
    } else {
        id
    }
}
pub fn is_vocal_effect(id: &str) -> bool {
    matches!(id, "noise_reduction" | "deesser")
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
        "saturation" => vec![
            ("enable", 0., 1., 1.),
            ("drive_db", 0., 12., 6.),
            ("tone_db", -6., 6., 0.),
            ("output_db", -24., 12., 0.),
            ("blend", 0., 1., 1.),
        ],
        "ms_width" => vec![
            ("enable", 0., 1., 1.),
            ("width", 0., 2., 1.),
            ("mono_below_hz", 0., 500., 0.),
        ],
        "limiter" => vec![
            ("enable", 0., 1., 1.),
            ("drive_db", 0., 18., 0.),
            ("ceiling_db", -12., 0., -1.),
            ("release_ms", 5., 500., 60.),
        ],
        "noise_reduction" => noise_reduction::SPECS.to_vec(),
        "deesser" => vec![
            ("frequency_hz", 4000., 10000., 6800.),
            ("threshold_db", -48., 0., -24.),
            ("max_reduction_db", 0., 24., 8.),
            ("ratio", 1.5, 12., 4.),
            ("mix", 0., 1., 1.),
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
                "ms_width" | "chorus" | "delay" | "limiter" | "saturation" | "noise_reduction"
                | "deesser" => {
                    format!("urn:music-engine:{id}")
                }
                _ => format!("urn:ardour:a-{id}"),
            },
            bypassed: false,
            spatial_mode: None,
            profile_id: None,
            parameters,
        })
    }
    pub fn set(&mut self, key: &str, value: f64) -> Res<()> {
        let (lo, hi) = if let Some((_, lo, hi, _)) =
            specs(&self.effect_id)?.into_iter().find(|s| s.0 == key)
        {
            (lo, hi)
        } else if self.effect_id == "compressor" && key == "detector_hpf_hz" {
            (0., 2000.)
        } else if self.effect_id == "compressor" && key == "blend" {
            (0., 1.)
        } else if self.effect_id == "eq" {
            match key.split_once('_') {
                Some(("low" | "band1" | "band2" | "band3" | "band4" | "high", suffix)) => {
                    match suffix {
                        "freq" => (20., 20000.),
                        "q" => (0.1, 20.),
                        "type" if value.fract() == 0. => (0., 6.),
                        _ => return err("effect_parameter_invalid"),
                    }
                }
                _ => return err("effect_parameter_invalid"),
            }
        } else {
            return err("effect_parameter_invalid");
        };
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
    pub fn insert_value(v: &Value) -> Res<Self> {
        if !v.as_object().is_some_and(|m| {
            m.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "effect_id" | "uri" | "bypassed" | "parameters" | "spatial_mode" | "profile_id"
                )
            })
        }) {
            return err("effect_parameter_invalid");
        }
        let e = Self::from_value(v)?;
        if v.get("uri").is_some_and(|uri| uri != &e.uri) {
            return err("effect_parameter_invalid");
        }
        Ok(e)
    }
    pub fn from_value(v: &Value) -> Res<Self> {
        let mut e = Self::new(string(v, "effect_id")?)?;
        e.patch(v)?;
        Ok(e)
    }
    pub fn patch(&mut self, v: &Value) -> Res<()> {
        if let Some(id) = v.get("profile_id") {
            if self.effect_id != "noise_reduction" {
                return err("effect_parameter_invalid");
            }
            self.profile_id = if id.is_null() {
                None
            } else {
                Some(noise_profile_id(id)?.to_owned())
            };
        }
        if let Some(mode) = v.get("spatial_mode") {
            self.spatial_mode = Some(mode.as_str().ok_or("effect_parameter_invalid")?.to_owned());
            self.validate_mode()?;
        }
        if let Some(p) = v.get("parameters") {
            for (k, v) in p.as_object().ok_or("effect_parameter_invalid")? {
                if k == "spatial_mode" {
                    return err("effect_parameter_invalid");
                }
                self.set(k, v.as_f64().ok_or("effect_parameter_range")?)?;
            }
        }
        self.bypassed = boolean(v, "bypassed", self.bypassed)?;
        Ok(())
    }
    fn validate_mode(&self) -> Res<()> {
        match (self.effect_id.as_str(), self.spatial_mode.as_deref()) {
            (_, None) | ("reverb", Some("plate" | "room" | "hall")) => Ok(()),
            _ => err("effect_parameter_invalid"),
        }
    }
    fn acoustic(&self) -> bool {
        matches!(self.spatial_mode.as_deref(), Some("room" | "hall"))
    }
    pub fn validate(&self) -> Res<()> {
        self.validate_mode()?;
        if let Some(id) = &self.profile_id {
            if self.effect_id != "noise_reduction" || !valid_noise_profile_id(id) {
                return err("effect_parameter_invalid");
            }
        }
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

    pub fn latency_samples(&self, rate: u32) -> usize {
        if !active(self) {
            return 0;
        }
        match self.effect_id.as_str() {
            "noise_reduction" => noise_reduction::latency_samples(rate),
            "saturation" if insert(self) => saturation::LATENCY,
            "limiter" => limiter_latency(rate),
            _ => 0,
        }
    }
}
pub fn validate_chain(chain: &[Effect], modern: bool) -> Res<()> {
    let mut ids = HashSet::new();
    for e in chain {
        if !modern
            && (e.spatial_mode.is_some() || e.profile_id.is_some() || is_vocal_effect(&e.effect_id))
        {
            return err("effect_requires_schema_2");
        }
        e.validate()?;
        if !ids.insert(&e.effect_id)
            && !(modern && matches!(e.effect_id.as_str(), "eq" | "compressor" | "limiter"))
        {
            return err("effect_exists");
        }
    }
    Ok(())
}
pub const MAX_STATE_BYTES: usize = 128 * 1024 * 1024;

fn active(e: &Effect) -> bool {
    !e.bypassed
        && e.parameters
            .get("enable")
            .is_none_or(|&enable| enable >= 0.5)
}

pub fn work_weight(chain: &[Effect], rate: u32) -> usize {
    chain
        .iter()
        .filter(|e| active(e))
        .map(|e| match canonical(&e.effect_id) {
            "eq" => 1 + usize::from(filters::Eq::filter_count(e, rate) > 3),
            "reverb" => 3,
            "saturation" if insert(e) => 6,
            "ms_width" | "compressor" | "limiter" => 1,
            "delay" if e.parameters["blend"] > 0. => {
                2 + usize::from(
                    ["hp_freq", "lp_freq"]
                        .iter()
                        .any(|&key| e.parameters[key] > 0.),
                )
            }
            "chorus" if e.parameters["blend"] > 0. => 3,
            // Two FFTs every N/4 frames plus per-bin MMSE and overlap-add.
            "noise_reduction" => 16 + 2 * noise_reduction::latency_samples(rate).ilog2() as usize,
            "deesser" if insert(e) => 8,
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
            "chorus" | "delay" | "saturation" => e.parameters["blend"] > 0.,
            "deesser" => e.parameters["mix"] > 0. && e.parameters["max_reduction_db"] > 0.,
            _ => true,
        }
}

// The output limiter always follows the fader regardless of its slot.
// Compressor keys, in contrast, see only preceding inserts.
pub fn insert_latency(chain: &[Effect], rate: u32) -> usize {
    chain
        .iter()
        .filter(|e| insert(e))
        .map(|e| e.latency_samples(rate))
        .sum()
}
pub fn latency(chain: &[Effect], rate: u32) -> usize {
    insert_latency(chain, rate) + limiter_count(chain) * limiter_latency(rate)
}
fn limiter_count(chain: &[Effect]) -> usize {
    chain
        .iter()
        .filter(|e| active(e) && e.effect_id == "limiter")
        .count()
}
fn limiter_latency(rate: u32) -> usize {
    (rate as f64 * 0.0025).round() as usize + super::meter::Peak::LATENCY
}
pub fn modern_tail(chain: &[Effect], rate: u32) -> usize {
    tail_frames(chain, rate)
        + chain
            .iter()
            .filter(|e| insert(e))
            .map(|e| match e.effect_id.as_str() {
                // Spectral gain can spread a transient within its FFT window.
                // This tail is in addition to the latency drain.
                "noise_reduction" if e.parameters["mix"] > 0. => e.latency_samples(rate) - 1,
                // The split-band filter can ring after the input ends.
                "deesser" => (rate as usize).div_ceil(50),
                _ => 0,
            })
            .sum::<usize>()
        + chain
            .iter()
            .filter(|e| e.effect_id == "saturation" && insert(e))
            .map(|e| {
                // Post-ring after delay compensation, plus the 1 kHz tilt filter decay.
                saturation::LATENCY
                    + if e.parameters["tone_db"] != 0. {
                        (rate as usize).div_ceil(250)
                    } else {
                        0
                    }
            })
            .sum::<usize>()
        + chain
            .iter()
            .filter(|e| active(e) && e.effect_id == "reverb" && e.parameters["blend"] > 0.)
            .map(|e| {
                if e.acoustic() {
                    acoustic::tail(e, rate)
                } else {
                    plate::tail(e, rate)
                }
            })
            .sum::<usize>()
}
pub fn modern_state_bytes(chain: &[Effect], rate: u32) -> usize {
    memory(chain, rate, true)
}
pub fn state_bytes(chain: &[Effect], rate: u32) -> usize {
    memory(chain, rate, false)
}
fn memory(chain: &[Effect], rate: u32, modern: bool) -> usize {
    size_of::<Chain>()
        + limiter_count(chain) * (size_of::<limiter::Limiter>() + limiter::heap_bytes(rate))
        + chain
            .iter()
            .filter(|e| insert(e))
            .map(|e| {
                let heap = match canonical(&e.effect_id) {
                    "saturation" => size_of::<saturation::Saturation>(),
                    "eq" => filters::Eq::filter_count(e, rate) * size_of::<filters::Biquad>(),
                    "reverb" if modern && e.acoustic() => acoustic::heap_bytes(e, rate),
                    "reverb" if modern => plate::heap_bytes(e, rate),
                    "reverb" => reverb::heap_bytes(e, rate),
                    "chorus" => chorus::heap_bytes(rate),
                    "delay" => delay::heap_bytes(e, rate),
                    "noise_reduction" => {
                        // Per-instance bound for both FFT plans and scratch, window,
                        // spectrum, stereo input/key, complex OLA and bin history.
                        size_of::<noise_reduction::NoiseReduction>()
                            + e.latency_samples(rate) * 256
                            + 4096
                    }
                    "deesser" => size_of::<deesser::DeEsser>(),
                    _ => 0,
                };
                heap + size_of::<Processor>()
            })
            .sum::<usize>()
}

fn finite_sample(x: f64, modern: bool) -> f32 {
    // Prevent overflow at the f32 storage boundary even for extreme finite inputs.
    let y = x.clamp(-f64::from(f32::MAX), f64::from(f32::MAX)) as f32;
    if !modern || y.is_normal() {
        y
    } else {
        0.
    }
}

// Windows are in the local processor's output time, including its own PDC.
// Keep only two aggregates, regardless of the length of the export.
#[derive(Default)]
struct GainReduction {
    window: std::ops::Range<usize>,
    peak: f64,
    sum: f64,
}
impl GainReduction {
    fn add(&mut self, db: f64) {
        self.peak = self.peak.max(db);
        self.sum += db;
    }

    fn values(&self) -> (f64, f64) {
        (
            self.peak,
            (self.sum / self.window.len().max(1) as f64).min(self.peak),
        )
    }
}

enum Processor {
    Saturation(Box<saturation::Saturation>),
    NoiseReduction(Box<noise_reduction::NoiseReduction>, DelayLine),
    DeEsser(Box<deesser::DeEsser>),
    Plate(Box<plate::Plate>),
    Acoustic(Box<acoustic::Space>),
    Width(f64, Option<filters::Biquad>),
    Chorus(chorus::Chorus),
    Eq(filters::Eq),
    Reverb(reverb::Reverb),
    Delay(delay::Delay),
    Compressor(usize, Compressor),
}

pub(in crate::dsp) struct DelayLine {
    buf: Vec<[f32; 2]>,
    pos: usize,
}
impl DelayLine {
    pub fn new(len: usize) -> Self {
        Self {
            buf: vec![[0.; 2]; len],
            pos: 0,
        }
    }
    pub fn step(&mut self, x: [f32; 2]) -> [f32; 2] {
        if self.buf.is_empty() {
            return x;
        }
        let y = std::mem::replace(&mut self.buf[self.pos], x);
        self.pos = (self.pos + 1) % self.buf.len();
        y
    }
}

pub struct Detector {
    pub slot: Option<usize>,
    pub block: Vec<[f32; 2]>,
}

pub struct Chain {
    modern: bool,
    effects: Vec<Processor>,
    output_limiters: Vec<limiter::Limiter>,
}
impl Chain {
    pub fn new(chain: &[Effect], rate: u32) -> Self {
        Self::build(chain, rate, false)
    }
    pub fn build(chain: &[Effect], rate: u32, modern: bool) -> Self {
        Self::build_with_profile(chain, rate, modern, None)
    }
    pub fn build_with_profile(
        chain: &[Effect],
        rate: u32,
        modern: bool,
        profile: Option<(&noise_reduction::NoiseProfile, &str)>,
    ) -> Self {
        let mut output_limiters = Vec::with_capacity(limiter_count(chain));
        output_limiters.extend(
            chain
                .iter()
                .filter(|e| active(e) && e.effect_id == "limiter")
                .map(|e| {
                    let l = limiter::Limiter::new(e, rate);
                    if modern {
                        l.true_peak(rate)
                    } else {
                        l
                    }
                }),
        );
        let mut effects = Vec::with_capacity(chain.iter().filter(|e| insert(e)).count());
        effects.extend(
            chain
                .iter()
                .enumerate()
                .filter(|(_, e)| insert(e))
                .filter_map(|(slot, e)| match canonical(&e.effect_id) {
                    "saturation" => Some(Processor::Saturation(Box::new(
                        saturation::Saturation::new(e, rate),
                    ))),
                    "noise_reduction" if modern => {
                        let p = &e.parameters;
                        let params = noise_reduction::NoiseReductionParams {
                            reduction_db: p["reduction_db"],
                            sensitivity: p["sensitivity"],
                            smoothing: p["smoothing"],
                            mix: p["mix"],
                        };
                        let profile =
                            profile.filter(|(p, digest)| p.validate_for(rate, digest).is_ok());
                        let fx = noise_reduction::NoiseReduction::new(rate, params, profile)
                            .expect("validated noise reduction parameters and sample rate");
                        let key_delay = DelayLine::new(fx.latency_samples());
                        Some(Processor::NoiseReduction(Box::new(fx), key_delay))
                    }
                    "deesser" if modern => {
                        let p = &e.parameters;
                        let params = deesser::DeEsserParams {
                            frequency_hz: p["frequency_hz"],
                            threshold_db: p["threshold_db"],
                            max_reduction_db: p["max_reduction_db"],
                            ratio: p["ratio"],
                            mix: p["mix"],
                        };
                        Some(Processor::DeEsser(Box::new(deesser::DeEsser::new(
                            params, rate,
                        ))))
                    }
                    "eq" => Some(Processor::Eq(filters::Eq::new(e, rate))),
                    "reverb" if modern && e.acoustic() => {
                        Some(Processor::Acoustic(Box::new(acoustic::Space::new(e, rate))))
                    }
                    "reverb" if modern => {
                        Some(Processor::Plate(Box::new(plate::Plate::new(e, rate))))
                    }
                    "ms_width" => Some(Processor::Width(
                        e.parameters["width"],
                        (e.parameters["mono_below_hz"] > 0.).then(|| {
                            filters::Biquad::butterworth(e.parameters["mono_below_hz"], rate, true)
                        }),
                    )),
                    "reverb" => Some(Processor::Reverb(reverb::Reverb::new(e, rate))),
                    "chorus" => Some(Processor::Chorus(chorus::Chorus::new(e, rate, modern))),
                    "delay" => Some(Processor::Delay(delay::Delay::new(e, rate, modern))),
                    "compressor" => Some(Processor::Compressor(slot, Compressor::new(e, rate))),
                    _ => None,
                }),
        );
        Self {
            modern,
            effects,
            output_limiters,
        }
    }

    pub fn meter_export(&mut self, start: usize, end: usize, rate: u32) {
        let mut delay = 0;
        for processor in &mut self.effects {
            match processor {
                Processor::Saturation(_) => delay += saturation::LATENCY,
                Processor::NoiseReduction(fx, _) => delay += fx.latency_samples(),
                Processor::Compressor(_, c) => c.gr.window = start + delay..end + delay,
                _ => {}
            }
        }
        for limiter in &mut self.output_limiters {
            delay += limiter_latency(rate);
            limiter.gr.window = start + delay..end + delay;
        }
    }

    pub fn gr_stats(&self, chain: &[Effect], node: &str, rows: &mut Vec<Value>) {
        let mut compressors = self.effects.iter().filter_map(|fx| match fx {
            Processor::Compressor(_, c) => Some(&c.gr),
            _ => None,
        });
        let mut limiters = self.output_limiters.iter();
        for (slot, e) in chain.iter().enumerate() {
            let meter = match canonical(&e.effect_id) {
                "compressor" => active(e).then(|| compressors.next().unwrap()),
                "limiter" => active(e).then(|| &limiters.next().unwrap().gr),
                _ => continue,
            };
            let (peak, avg) = meter.map_or((0., 0.), GainReduction::values);
            rows.push(
                serde_json::json!({"node_id":node, "effect_id":canonical(&e.effect_id),
                "slot":slot, "peak_gr_db":peak, "avg_gr_db":avg}),
            );
        }
    }

    fn validate_block(modern: bool, samples: &mut [[f32; 2]]) -> Res<()> {
        if !modern {
            return super::audio_io::validate_samples(samples);
        }
        for x in samples.iter_mut().flatten() {
            if !x.is_finite() {
                return err("non_finite_audio");
            }
            if x.is_subnormal() {
                *x = 0.;
            }
        }
        Ok(())
    }

    pub fn process(&mut self, samples: &mut [[f32; 2]]) -> Res<()> {
        self.keyed(samples, &mut [])
    }
    pub fn keyed(&mut self, samples: &mut [[f32; 2]], keys: &mut [Detector]) -> Res<()> {
        Self::validate_block(self.modern, samples)?;
        for detector in keys.iter() {
            let Some(k) = detector.block.get(..samples.len()) else {
                return err("invalid_detector_length");
            };
            super::audio_io::validate_samples(k)?;
        }
        for fx in &mut self.effects {
            match fx {
                Processor::Saturation(fx) => {
                    fx.process(samples);
                    // Slot keys already include preceding insert latency at their input delay.
                    // Only the shared whole-node detector travels through this chain.
                    if let Some(k) = keys.first_mut().filter(|k| k.slot.is_none()) {
                        fx.delay_key(&mut k.block[..samples.len()]);
                    }
                }
                Processor::NoiseReduction(fx, delay) => {
                    fx.process(samples);
                    if let Some(k) = keys.first_mut().filter(|k| k.slot.is_none()) {
                        for frame in &mut k.block[..samples.len()] {
                            *frame = delay.step(*frame);
                        }
                    }
                }
                Processor::DeEsser(fx) => fx.process(samples),
                Processor::Acoustic(space) => space.process(samples),
                Processor::Plate(plate) => plate.process(samples),
                Processor::Width(width, highpass) => {
                    for s in samples.iter_mut() {
                        let [l, r] = s.map(f64::from);
                        let mid = 0.5 * (l + r);
                        let mut side = 0.5 * (l - r) * *width;
                        if let Some(filter) = highpass {
                            side = filter.process_f64([side, 0.])[0];
                        }
                        *s = [
                            finite_sample(mid + side, true),
                            finite_sample(mid - side, true),
                        ];
                    }
                }
                Processor::Eq(eq) => eq.process(samples),
                Processor::Reverb(reverb) => reverb.process(samples),
                Processor::Chorus(chorus) => {
                    chorus.process(samples);
                }
                Processor::Delay(delay) => {
                    delay.process(samples);
                }
                Processor::Compressor(slot, compressor) => {
                    let key = keys
                        .iter()
                        .find(|k| k.slot.is_none() || k.slot == Some(*slot));
                    compressor.process(samples, key.map(|k| &k.block[..samples.len()]));
                }
            }
            Self::validate_block(self.modern, samples)?;
        }
        Ok(())
    }

    // The limiter protects the output of the other inserts and the fader.
    pub fn limit_output(&mut self, samples: &mut [[f32; 2]]) -> Res<()> {
        Self::validate_block(self.modern, samples)?;
        for limiter in &mut self.output_limiters {
            limiter.process(samples);
            Self::validate_block(self.modern, samples)?;
        }
        Ok(())
    }
}

struct Compressor {
    gr: GainReduction,
    frame: usize,
    hp: Option<filters::Biquad>,
    attack: f64,
    release: f64,
    rms_coeff: f64,
    rms: f64,
    reduction: f64,
    slope: f64,
    threshold: f64,
    makeup: f64,
    blend: f32,
}
impl Compressor {
    fn new(e: &Effect, rate: u32) -> Self {
        let p = &e.parameters;
        Self {
            gr: GainReduction::default(),
            frame: 0,
            hp: p
                .get("detector_hpf_hz")
                .filter(|&&f| f > 0.)
                .map(|&f| filters::Biquad::butterworth(f, rate, true)),
            attack: (-1. / (p["attack"] * 0.001 * rate as f64)).exp(),
            release: (-1. / (p["release"] * 0.001 * rate as f64)).exp(),
            rms_coeff: (-1. / (0.01 * rate as f64)).exp(),
            rms: 0.,
            reduction: 0.,
            slope: 1. - 1. / p["ratio"],
            threshold: p["threshold"],
            makeup: p["makeup"],
            blend: p.get("blend").copied().unwrap_or(1.) as f32,
        }
    }
    fn process(&mut self, samples: &mut [[f32; 2]], key: Option<&[[f32; 2]]>) {
        if self.blend == 0. {
            return;
        }
        for (i, s) in samples.iter_mut().enumerate() {
            let mut x = key.map_or(*s, |k| k[i]).map(f64::from);
            if let Some(f) = &mut self.hp {
                x = f.process_f64(x);
            }
            let peak = x[0].abs().max(x[1].abs()).max(1e-12);
            self.rms = super::meter::clean(
                self.rms_coeff * self.rms
                    + (1. - self.rms_coeff) * (x[0] * x[0] + x[1] * x[1]) * 0.5,
            );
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
            self.reduction = super::meter::clean(coeff * self.reduction + (1. - coeff) * wanted);
            if self.gr.window.contains(&self.frame) {
                // Parallel attenuation before the wet path's makeup gain.
                let db = if self.blend == 1. {
                    self.reduction
                } else {
                    let wet = 10f64.powf(-self.reduction / 20.);
                    -20. * (1. + f64::from(self.blend) * (wet - 1.)).log10()
                };
                self.gr.add(db);
            }
            self.frame += 1;
            let g = 10f64.powf((self.makeup - self.reduction) / 20.) as f32;
            if self.blend == 1. {
                s[0] *= g;
                s[1] *= g;
            } else {
                for dry in s {
                    let wet = *dry * g;
                    *dry = *dry * (1. - self.blend) + wet * self.blend;
                }
            }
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
    #[test]
    fn vocal_fx_aligns_noise_reduction_whole_node_and_slot_detectors() {
        let rate = 48_000;
        let mut noise = Effect::new("noise_reduction").unwrap();
        noise.set("mix", 0.).unwrap();
        let mut comp = Effect::new("compressor").unwrap();
        comp.set("threshold", -30.).unwrap();
        comp.set("attack", 0.1).unwrap();
        comp.set("release", 10.).unwrap();
        let delay = noise.latency_samples(rate);
        let chain = [noise, comp];
        let input = vec![[0.1; 2]; 3500];
        let mut key = vec![[0.; 2]; input.len()];
        key[300..800].fill([0.8; 2]);
        let mut shifted = vec![[0.; 2]; input.len()];
        shifted[delay..].copy_from_slice(&key[..input.len() - delay]);
        let render = |slot, block: Vec<[f32; 2]>| {
            let mut out = input.clone();
            let mut fx = Chain::build(&chain, rate, true);
            for (samples, block) in out.chunks_mut(271).zip(block.chunks(271)) {
                fx.keyed(
                    samples,
                    &mut [Detector {
                        slot,
                        block: block.to_vec(),
                    }],
                )
                .unwrap();
            }
            out
        };
        let whole_node = render(None, key);
        assert_eq!(whole_node, render(Some(1), shifted));
        assert!(whole_node[delay + 700][0] < 0.05);
        assert!(modern_state_bytes(&chain, rate) > modern_state_bytes(&chain[1..], rate));
        assert!(work_weight(&chain, rate) > work_weight(&chain[1..], rate));
    }

    #[test]
    fn optional_compressor_blend_is_finite_and_latency_free() {
        let mut comp = Effect::new("compressor").unwrap();
        assert!(!comp.parameters.contains_key("blend"));
        for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert!(comp.set("blend", value).is_err());
        }
        for blend in [0., 0.5, 1.] {
            comp.set("blend", blend).unwrap();
            assert_eq!(latency(std::slice::from_ref(&comp), 48000), 0);
        }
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

#[cfg(test)]
mod modern_tests {
    use super::*;
    use crate::dsp::meter::Peak;
    fn tone(hz: f64) -> Vec<[f32; 2]> {
        (0..12000)
            .map(|i| {
                let v = (std::f64::consts::TAU * hz * i as f64 / 48000.).sin() as f32;
                [v, -v]
            })
            .collect()
    }
    fn power(x: &[[f32; 2]]) -> f32 {
        x[6000..].iter().map(|s| s[0] * s[0]).sum()
    }
    #[test]
    fn parametric_notch_detector_hpf_and_bass_mono() {
        let mut eq = Effect::new("eq").unwrap();
        for (k, v) in [("band1_freq", 700.), ("band1_type", 5.), ("band1_q", 8.)] {
            eq.set(k, v).unwrap();
        }
        assert!(eq.set("band2_type", 1.5).is_err());
        let mut width = Effect::new("ms_width").unwrap();
        width.set("width", 1.5).unwrap();
        width.set("mono_below_hz", 200.).unwrap();
        for (e, stop, pass) in [(eq, 700., 3000.), (width, 20., 3000.)] {
            for hz in [stop, pass] {
                let mut s = tone(hz);
                let input = power(&s);
                Chain::build(std::slice::from_ref(&e), 48000, true)
                    .process(&mut s)
                    .unwrap();
                if hz == stop {
                    assert!(power(&s) < input * 0.001);
                } else {
                    assert!(power(&s) > input * 0.98);
                }
            }
        }
        let mut comp = Effect::new("compressor").unwrap();
        comp.set("threshold", -20.).unwrap();
        comp.set("detector_hpf_hz", 300.).unwrap();
        let mut s = vec![[0.1; 2]; 12000];
        let mut other = s.clone();
        Chain::build(&[comp.clone()], 48000, true)
            .keyed(
                &mut s,
                &mut [Detector {
                    slot: None,
                    block: tone(20.),
                }],
            )
            .unwrap();
        Chain::build(&[comp], 48000, true)
            .keyed(
                &mut other,
                &mut [Detector {
                    slot: None,
                    block: tone(3000.),
                }],
            )
            .unwrap();
        assert!(power(&s) > 10. * power(&other));
    }
    #[test]
    fn true_peak_overshoot_budget_and_numerical_safety() {
        let mut l = Effect::new("limiter").unwrap();
        l.set("ceiling_db", -3.).unwrap();
        assert_eq!(
            state_bytes(&[l.clone()], 192000) - state_bytes(&[], 192000),
            size_of::<limiter::Limiter>() + 480 * 16 + 481 * 24
        );
        let mut x: Vec<_> = (0..10000)
            .map(|i| [if i % 4 < 2 { 0.69 } else { -0.69 }; 2])
            .collect();
        let mut c = Chain::build(&[l], 48000, true);
        c.limit_output(&mut x).unwrap();
        let mut peak = Peak::new(48000);
        let max = x
            .iter()
            .map(|s| peak.step(s.map(f64::from)).1)
            .fold(0., f64::max);
        assert!((0.69..=0.715).contains(&max), "{max}");
        let effects: Vec<_> = [
            "eq",
            "compressor",
            "reverb",
            "ms_width",
            "delay",
            "chorus",
            "limiter",
        ]
        .iter()
        .map(|id| Effect::new(id).unwrap())
        .collect();
        let mut c = Chain::build(&effects, 48000, true);
        for v in [f32::INFINITY, f32::NAN, f32::NEG_INFINITY] {
            assert!(c.process(&mut [[v; 2]]).is_err());
        }
        let mut samples = vec![[f32::from_bits(1); 2]; 4096];
        c.process(&mut samples).unwrap();
        c.limit_output(&mut samples).unwrap();
        assert!(samples.iter().flatten().all(|x| *x == 0.));
    }
}
