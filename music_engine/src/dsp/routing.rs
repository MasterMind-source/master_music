//! One dependency order for post-fader sends, detectors and the master.
//! Routing IDs are stable across track reordering. Only audio edges are summed.
use super::{
    effects::{self, Effect},
    meter,
};
use crate::model::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Send {
    #[serde(alias = "source_id")]
    track_id: String,
    bus_id: String,
    gain_db: f64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Key {
    #[serde(alias = "source_track_id")]
    source_id: String,
    #[serde(alias = "target_track_id")]
    target_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Return {
    bus_id: String,
    #[serde(default)]
    gain_db: f64,
    #[serde(default)]
    pan: f64,
    #[serde(default)]
    mute: bool,
    effects: Vec<Value>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Slots {
    sends: Vec<Send>,
    returns: Option<Vec<Return>>,
    sidechains: Vec<Key>,
    master: BTreeMap<String, Value>,
    dsp: BTreeMap<String, Value>,
}

#[derive(Clone)]
pub struct Node {
    pub id: String,
    pub track: Option<usize>,
    pub mix: Mix,
    pub effects: Vec<Effect>,
    pub inputs: Vec<(usize, f32)>,
    pub key: Option<usize>,
    pub arrival: usize,
    pub latency: usize,
    pub tail: usize,
    pub output: Option<usize>,
    pub needed: bool,
    pub on_audio_path: bool,
}

pub struct Graph {
    pub nodes: Vec<Node>,
}

impl Graph {
    pub fn build(p: &Project) -> Res<Self> {
        let slots: Slots = match &p.mix_buses {
            Some(v) if v.get("returns").is_some_and(Value::is_null) => {
                return err("invalid_mix_buses")
            }
            Some(v) => serde_json::from_value(v.clone()).map_err(|_| "invalid_mix_buses")?,
            None => Slots::default(),
        };
        if !slots.master.is_empty()
            || slots.dsp.iter().any(|(k, v)| k != "version" || v != 1)
            || slots.sends.len() > 512
            || slots.sidechains.len() > 81
        {
            return err("invalid_mix_buses");
        }
        let mut pending = BTreeMap::new();
        let mut insert = |id: &str, track, mix, effects| {
            pending
                .insert(
                    id.to_owned(),
                    Node {
                        id: id.into(),
                        track,
                        mix,
                        effects,
                        inputs: vec![],
                        key: None,
                        arrival: 0,
                        latency: 0,
                        tail: 0,
                        output: None,
                        needed: false,
                        on_audio_path: false,
                    },
                )
                .is_none()
        };
        insert(
            "master",
            None,
            p.master.mix.clone(),
            p.master.effects.clone(),
        );
        for (i, t) in p.tracks.iter().enumerate() {
            insert(&t.track_id, Some(i), t.mix.clone(), t.effects.clone());
        }
        let returns = slots.returns.unwrap_or_else(|| {
            ["reverb", "delay"]
                .into_iter()
                .filter(|id| !p.tracks.iter().any(|t| t.track_id == *id))
                .map(|id| Return {
                    bus_id: id.into(),
                    gain_db: 0.,
                    pan: 0.,
                    mute: false,
                    effects: vec![json!({"effect_id":id,"parameters":{"blend":1.0}})],
                })
                .collect()
        });
        if returns.len() > 16 {
            return err("invalid_mix_buses");
        }
        let mut buses = HashSet::new();
        for bus in returns {
            let id = bus.bus_id;
            let mix = Mix {
                input_trim_db: None,
                gain_db: bus.gain_db,
                pan: bus.pan,
                mute: bus.mute,
                solo: false,
            };
            let chain = bus
                .effects
                .iter()
                .map(Effect::insert_value)
                .collect::<Res<Vec<_>>>()?;
            effects::validate_chain(&chain, true)?;
            if id.trim().is_empty()
                || id.len() > 128
                || id == "master_bus"
                || !(-120.0..=6.).contains(&bus.gain_db)
                || !(-1.0..=1.).contains(&bus.pan)
                || !insert(&id, None, mix, chain)
            {
                return err("invalid_return");
            }
            buses.insert(id);
        }
        let mut edges = BTreeMap::<String, BTreeMap<String, f32>>::new();
        let mut keys = BTreeMap::new();
        for id in pending.keys().filter(|s| *s != "master") {
            edges
                .entry("master".into())
                .or_default()
                .insert(id.clone(), 1.);
        }
        for s in slots.sends {
            if !buses.contains(&s.bus_id)
                || !pending.contains_key(&s.track_id)
                || !(-120.0..=6.).contains(&s.gain_db)
                || edges
                    .entry(s.bus_id)
                    .or_default()
                    .insert(s.track_id, 10f32.powf(s.gain_db as f32 / 20.))
                    .is_some()
            {
                return err("invalid_send");
            }
        }
        for k in slots.sidechains {
            if !pending.contains_key(&k.source_id)
                || !pending.contains_key(&k.target_id)
                || keys.insert(k.target_id, k.source_id).is_some()
            {
                return err("invalid_sidechain");
            }
        }
        let mut next = BTreeMap::<String, Vec<String>>::new();
        let mut degrees = BTreeMap::new();
        let mut ready = BTreeSet::new();
        for id in pending.keys() {
            let mut n = 0;
            for src in edges
                .get(id)
                .into_iter()
                .flat_map(|m| m.keys())
                .chain(keys.get(id))
            {
                next.entry(src.clone()).or_default().push(id.clone());
                n += 1;
            }
            degrees.insert(id.clone(), n);
            if n == 0 {
                ready.insert(id.clone());
            }
        }
        let mut indices = BTreeMap::new();
        let mut nodes = Vec::with_capacity(pending.len());
        while let Some(id) = ready.pop_first() {
            let mut node = pending.remove(&id).unwrap();
            node.inputs = edges
                .remove(&id)
                .unwrap_or_default()
                .into_iter()
                .map(|(s, g)| (indices[&s], g))
                .collect();
            node.key = keys.get(&id).map(|s| indices[s]);
            indices.insert(id.clone(), nodes.len());
            nodes.push(node);
            for dest in next.remove(&id).unwrap_or_default() {
                let n = degrees.get_mut(&dest).unwrap();
                *n -= 1;
                if *n == 0 {
                    ready.insert(dest.clone());
                }
            }
        }
        if !pending.is_empty() {
            return err("mix_cycle");
        }
        if nodes
            .iter()
            .any(|n| n.key.is_some() && !n.effects.iter().any(|e| e.effect_id == "compressor"))
        {
            return err("sidechain_requires_compressor");
        }
        Ok(Self { nodes })
    }

    // Prune EVERY audio edge at the source before taking the dependency
    // closure. Pulling a key into the closure can never restore its sends.
    pub fn select(&mut self, rate: u32, audible: impl Fn(usize) -> bool, outputs: &[&str]) {
        // A shared return may feed both a detector and an audible bus. Keep
        // the full signal in a private branch only where pruning changes it.
        // Track synthesis is shared. The reverse pass discards unused branches.
        let mut audio = Vec::<Option<usize>>::new();
        let mut detector = Vec::<usize>::new();
        for mut n in std::mem::take(&mut self.nodes) {
            if n.track.is_none() && n.mix.mute {
                n.inputs.clear();
                n.key = None;
            }
            n.key = n.key.map(|src| detector[src]);
            let key_index = self.nodes.len();
            if n.id != "master" && n.inputs.iter().any(|&(s, _)| audio[s] != Some(detector[s])) {
                let mut private = n.clone();
                for (src, _) in &mut private.inputs {
                    *src = detector[*src];
                }
                self.nodes.push(private);
            }
            n.inputs.retain_mut(|(src, _)| {
                if let Some(index) = audio[*src] {
                    *src = index;
                    true
                } else {
                    false
                }
            });
            let live = n.track.map(&audible).unwrap_or(!n.inputs.is_empty());
            audio.push(live.then_some(self.nodes.len()));
            detector.push(key_index);
            n.output = outputs
                .iter()
                .position(|id| *id == n.id || (*id == "master_bus" && n.id == "master"));
            self.nodes.push(n);
        }
        for i in 0..self.nodes.len() {
            let (prev, rest) = self.nodes.split_at_mut(i);
            let n = &mut rest[0];
            n.needed = n.output.is_some();
            n.on_audio_path = n.output.is_some();
            n.arrival = n
                .inputs
                .iter()
                .map(|(s, _)| *s)
                .chain(n.key)
                .map(|s| prev[s].latency)
                .max()
                .unwrap_or(0);
            n.latency = n.arrival + effects::latency(&n.effects, rate);
            let upstream = n.inputs.iter().map(|(s, _)| prev[*s].tail).max();
            n.tail = if n.track.is_some() || upstream.is_some() && !n.mix.mute {
                upstream.unwrap_or(0) + effects::modern_tail(&n.effects, rate)
            } else {
                0
            };
        }
        for i in (0..self.nodes.len()).rev() {
            let (prev, rest) = self.nodes.split_at_mut(i);
            let n = &rest[0];
            // Detector-only sources and private return copies never own export meters.
            if n.on_audio_path {
                for &(src, _) in &n.inputs {
                    prev[src].on_audio_path = true;
                }
            }
            if n.needed {
                for s in n.inputs.iter().map(|(s, _)| *s).chain(n.key) {
                    prev[s].needed = true;
                }
            }
        }
    }

    pub fn budget(&self, rate: u32) -> Res<()> {
        // Raw synthesis scratch, the legacy summing block, and inline
        // track/render state coexist with graph buffers during rendering.
        let tracks = self
            .nodes
            .iter()
            .filter(|n| n.needed && n.track.is_some())
            .count();
        let mut bytes =
            (1 + tracks.min(super::renderer::PARALLEL_TRACKS)) * super::renderer::CHUNK_FRAMES * 8
                + tracks * size_of::<effects::Chain>()
                + self.nodes.len() * super::renderer::graph::STATE_SLOT;
        for n in self.nodes.iter().filter(|n| n.needed) {
            let delays = n
                .inputs
                .iter()
                .map(|(s, _)| *s)
                .map(|s| n.arrival - self.nodes[s].latency)
                .sum::<usize>()
                + n.key.map_or(0, |s| n.arrival - self.nodes[s].latency)
                + if n.track.is_some() { n.arrival } else { 0 };
            bytes = bytes.saturating_add(
                effects::modern_state_bytes(&n.effects, rate) - size_of::<effects::Chain>()
                    + (delays + super::renderer::CHUNK_FRAMES * (1 + usize::from(n.key.is_some())))
                        * 8
                    + n.inputs.len() * super::renderer::graph::EDGE_SLOT,
            );
            if n.output.is_some() {
                bytes += super::audio_io::WRITER_BYTES + meter::HEAP_BYTES;
            }
        }
        check_budget(bytes)
    }
    pub fn validate_edit(p: &Project) -> Res<()> {
        let mut g = Self::build(p)?;
        // Validate the configured state regardless of temporary mutes.
        for node in &mut g.nodes {
            node.mix.mute = false;
        }
        g.select(p.sample_rate, |_| true, &["master"]);
        for node in &mut g.nodes {
            node.needed = true;
        }
        g.budget(p.sample_rate)
    }
}

pub fn check_budget(bytes: usize) -> Res<()> {
    if bytes > effects::MAX_STATE_BYTES {
        return Err(format!(
            "effect_state_memory_budget_exceeded|{}",
            json!({"limit_bytes":effects::MAX_STATE_BYTES,"requested_bytes":bytes})
        ));
    }
    Ok(())
}
