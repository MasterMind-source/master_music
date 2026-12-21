//! One dependency order for post-fader sends, detectors and the master.
//! Routing IDs are stable across track reordering. Only audio edges are summed.
use super::{
    effects::{self, Effect},
    meter,
};
use crate::model::automation::Automation;
use crate::model::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::Arc;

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
    #[serde(default)]
    target_slot: Option<usize>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bus {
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
    returns: Option<Vec<Bus>>,
    groups: Vec<Bus>,
    sidechains: Vec<Value>,
    send_automation: Vec<Value>,
    master: BTreeMap<String, Value>,
    dsp: BTreeMap<String, Value>,
}

pub fn default_returns(p: &Project) -> Vec<Value> {
    ["reverb", "delay"]
        .into_iter()
        .filter(|id| p.track(id).is_err())
        .map(|id| json!({"bus_id":id,"effects":[{"effect_id":id,"parameters":{"blend":1.0}}]}))
        .collect()
}

#[derive(Clone, PartialEq)]
pub struct Gain {
    pub linear: f32,
    pub automation: Option<Arc<Automation>>,
}
impl Gain {
    fn fixed(linear: f32) -> Self {
        Self {
            linear,
            automation: None,
        }
    }
    pub fn at(&self, p: &Project, sample: usize) -> f32 {
        self.automation
            .as_ref()
            .and_then(|lane| lane.value(p.timeline.sample_to_beat(sample, p.sample_rate)))
            .map_or(self.linear, |db| 10f32.powf(db as f32 / 20.))
    }
}

#[derive(Clone)]
pub struct Node {
    pub id: String,
    pub track: Option<usize>,
    pub group: bool,
    pub mix: Mix,
    pub effects: Vec<Effect>,
    pub inputs: Vec<(usize, Gain)>,
    pub keys: Vec<(Option<usize>, usize)>,
    pub fader: Gain,
    pub arrival: usize,
    pub latency: usize,
    pub tail: usize,
    pub output: Option<usize>,
    pub needed: bool,
    pub on_audio_path: bool,
}

impl Node {
    pub fn key_delay(&self, slot: Option<usize>, source: &Node, rate: u32) -> usize {
        self.arrival - source.latency
            + slot.map_or(0, |i| effects::insert_latency(&self.effects[..i], rate))
    }

    pub fn node_id(&self) -> String {
        if self.group {
            format!("group:{}", self.id)
        } else if self.track.is_none() && self.id != "master" {
            format!("return:{}", self.id)
        } else {
            self.id.clone()
        }
    }
}

pub const MAX_GROUPS: usize = 16;

#[derive(Clone)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub(super) pre_insert: bool,
}

impl Graph {
    pub fn build(p: &Project) -> Res<Self> {
        let slots: Slots = match &p.mix_buses {
            Some(v) => {
                // serde also accepts positional sequences for structs. Routing
                // and group definitions must be objects with named fields.
                if !v.is_object()
                    || v.get("returns").is_some_and(Value::is_null)
                    || v["groups"]
                        .as_array()
                        .is_some_and(|a| a.len() > MAX_GROUPS || a.iter().any(|g| !g.is_object()))
                {
                    return err("invalid_mix_buses");
                }
                if v.get("send_automation")
                    .is_some_and(|a| a.as_array().is_none_or(|a| a.len() > 512))
                {
                    return err("invalid_automation");
                }
                if v.get("sidechains")
                    .is_some_and(|a| a.as_array().is_none_or(|a| a.len() > 81))
                {
                    return err("invalid_sidechain");
                }
                serde_json::from_value(v.clone()).map_err(|_| "invalid_mix_buses")?
            }
            None => Slots::default(),
        };
        if slots.master.keys().any(|k| k != "gain_automation")
            || slots.dsp.iter().any(|(k, v)| k != "version" || v != 1)
            || slots.sends.len() > 512
        {
            return err("invalid_mix_buses");
        }
        let mut pending = BTreeMap::new();
        let mut insert = |id: &str, track, group, mix: Mix, effects| {
            pending
                .insert(
                    id.to_owned(),
                    Node {
                        id: id.into(),
                        track,
                        group,
                        fader: Gain::fixed(10f32.powf(mix.gain_db as f32 / 20.)),
                        mix,
                        effects,
                        inputs: vec![],
                        keys: vec![],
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
            false,
            p.master.mix.clone(),
            p.master.effects.clone(),
        );
        for (i, t) in p.tracks.iter().enumerate() {
            insert(
                &t.track_id,
                Some(i),
                false,
                t.mix.clone(),
                t.effects.clone(),
            );
        }
        let returns = match slots.returns {
            Some(buses) => buses,
            None => serde_json::from_value(Value::Array(default_returns(p)))
                .map_err(|_| "invalid_return")?,
        };
        if returns.len() > 16 {
            return err("invalid_mix_buses");
        }
        let mut buses = HashSet::new();
        let mut groups = HashSet::new();
        for (bus, group) in returns
            .into_iter()
            .map(|b| (b, false))
            .chain(slots.groups.into_iter().map(|b| (b, true)))
        {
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
                || (group && p.track(&format!("group:{id}")).is_ok())
                || !insert(&id, None, group, mix, chain)
            {
                return err(if group {
                    "invalid_group"
                } else {
                    "invalid_return"
                });
            }
            if group {
                groups.insert(id);
            } else {
                buses.insert(id);
            }
        }
        if let Some(points) = slots.master.get("gain_automation") {
            if !points.as_array().is_some_and(Vec::is_empty) {
                pending.get_mut("master").unwrap().fader.automation =
                    Some(Arc::new(Automation::gain(points)?));
            }
        }
        let mut edges = BTreeMap::<String, BTreeMap<String, Gain>>::new();
        let mut keys = BTreeMap::<String, BTreeMap<Option<usize>, String>>::new();
        // Each source has exactly one main destination. Sends are separate taps.
        for (id, node) in pending.iter().filter(|(id, _)| *id != "master") {
            let destination = match node.track.and_then(|i| p.tracks[i].output_bus.as_ref()) {
                Some(bus) if groups.contains(bus) => bus.clone(),
                Some(_) => return err("invalid_output_bus"),
                None => "master".into(),
            };
            edges
                .entry(destination)
                .or_default()
                .insert(id.clone(), Gain::fixed(1.));
        }
        for s in slots.sends {
            if !buses.contains(&s.bus_id)
                || s.track_id == "master"
                || groups.contains(&s.track_id)
                || !pending.contains_key(&s.track_id)
                || !(-120.0..=6.).contains(&s.gain_db)
                || edges
                    .entry(s.bus_id)
                    .or_default()
                    .insert(s.track_id, Gain::fixed(10f32.powf(s.gain_db as f32 / 20.)))
                    .is_some()
            {
                return err("invalid_send");
            }
        }
        for lane in slots.send_automation {
            let fields = lane
                .as_object()
                .filter(|o| o.len() == 3)
                .ok_or("invalid_automation")?;
            let source = fields
                .get("source_id")
                .and_then(Value::as_str)
                .ok_or("invalid_automation")?;
            let bus = fields
                .get("bus_id")
                .and_then(Value::as_str)
                .filter(|id| buses.contains(*id))
                .ok_or("invalid_automation")?;
            let gain = edges
                .get_mut(bus)
                .and_then(|m| m.get_mut(source))
                .filter(|g| g.automation.is_none())
                .ok_or("invalid_automation")?;
            gain.automation = Some(Arc::new(Automation::gain(&lane["points"])?));
        }
        for edge in slots.sidechains {
            if !edge.is_object() || edge.get("target_slot").is_some_and(Value::is_null) {
                return err("invalid_sidechain");
            }
            let k: Key = serde_json::from_value(edge).map_err(|_| "invalid_sidechain")?;
            let target = pending.get(&k.target_id).ok_or("invalid_sidechain")?;
            let bindings = keys.entry(k.target_id.clone()).or_default();
            if groups.contains(&k.source_id)
                || groups.contains(&k.target_id)
                || !pending.contains_key(&k.source_id)
                || (!bindings.is_empty()
                    && (k.target_slot.is_none() || bindings.contains_key(&None)))
                || bindings.insert(k.target_slot, k.source_id).is_some()
            {
                return err("invalid_sidechain");
            }
            if !target.effects.iter().any(|e| e.effect_id == "compressor") {
                return err("sidechain_requires_compressor");
            }
            if k.target_slot.is_some_and(|slot| {
                target
                    .effects
                    .get(slot)
                    .is_none_or(|e| e.effect_id != "compressor")
            }) {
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
                .chain(keys.get(id).into_iter().flat_map(|m| m.values()))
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
            node.keys = keys
                .remove(&id)
                .unwrap_or_default()
                .into_iter()
                .map(|(slot, s)| (slot, indices[&s]))
                .collect();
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
        Ok(Self {
            nodes,
            pre_insert: false,
        })
    }

    // Freeze arrival times from the full mix. Removing a source must neither
    // shorten the PDC path nor turn an external key into a self-detector.
    pub(super) fn isolate(&mut self, include: impl Fn(usize) -> bool) {
        let mut live = Vec::with_capacity(self.nodes.len());
        for n in &mut self.nodes {
            n.inputs.retain(|&(src, _)| live[src]);
            live.push(n.track.map_or_else(|| !n.inputs.is_empty(), &include));
        }
        // A muted key may have been needed solely by an excluded compressor.
        // Recompute dependencies without changing latency or tail metadata.
        self.mark_dependencies(|src| live[src]);
    }

    // Send raw source blocks straight to a unity summing node. Its edge
    // delays supply the entire common PDC, cropped by the normal writer.
    pub(super) fn tap_pre_insert(&mut self, vocals: &HashSet<usize>, pdc: usize) {
        self.pre_insert = true;
        let mut inputs = Vec::new();
        for (i, n) in self.nodes.iter_mut().enumerate() {
            let source = n.track.is_some_and(|t| vocals.contains(&t));
            n.needed = source || n.output.is_some();
            n.on_audio_path = n.needed;
            if !n.needed {
                continue;
            }
            n.keys.clear();
            n.effects.clear();
            n.inputs.clear();
            n.mix = Mix::default();
            n.fader = Gain::fixed(1.);
            n.arrival = if source { 0 } else { pdc };
            n.latency = n.arrival;
            if source {
                inputs.push((i, Gain::fixed(1.)));
            } else {
                n.inputs = std::mem::take(&mut inputs);
            }
        }
    }

    fn muted_members(&self) -> HashSet<usize> {
        self.nodes
            .iter()
            .filter(|n| n.group && n.mix.mute)
            .flat_map(|n| &n.inputs)
            .filter_map(|&(i, _)| self.nodes[i].track)
            .collect()
    }

    // Prune EVERY audio edge at the source before taking the dependency
    // closure. Pulling a key into the closure can never restore its sends.
    pub fn select(
        &mut self,
        rate: u32,
        audible: impl Fn(usize) -> bool,
        outputs: &[&str],
    ) -> usize {
        // Mute at the member's audio fork, including sends. Keep detector
        // dependencies and explicit dry outputs independent of this gate.
        let muted = self.muted_members();
        let mut live_tracks = 0;
        // A shared return may feed both a detector and an audible bus. Keep
        // the full signal in a private branch only where pruning changes it.
        // Track synthesis is shared. The reverse pass discards unused branches.
        let mut audio = Vec::<Option<usize>>::new();
        let mut detector = Vec::<usize>::new();
        for mut n in std::mem::take(&mut self.nodes) {
            if n.track.is_none() && n.mix.mute {
                n.inputs.clear();
                n.keys.clear();
            }
            for (_, src) in &mut n.keys {
                *src = detector[*src];
            }
            let key_index = self.nodes.len();
            if !n.group
                && n.id != "master"
                && n.inputs.iter().any(|&(s, _)| audio[s] != Some(detector[s]))
            {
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
            let live = match n.track {
                Some(i) => audible(i) && !muted.contains(&i),
                None => !n.inputs.is_empty(),
            };
            live_tracks += usize::from(live && n.track.is_some());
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
            n.arrival = n
                .inputs
                .iter()
                .map(|(s, _)| *s)
                .chain(n.keys.iter().map(|&(_, src)| src))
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
        self.mark_dependencies(|_| true);
        live_tracks
    }

    fn mark_dependencies(&mut self, live: impl Fn(usize) -> bool) {
        for n in &mut self.nodes {
            n.needed = n.output.is_some();
            n.on_audio_path = n.output.is_some();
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
                for s in n
                    .inputs
                    .iter()
                    .map(|(s, _)| *s)
                    .chain(n.keys.iter().map(|&(_, src)| src))
                {
                    prev[s].needed |= live(s);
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
                + n.keys
                    .iter()
                    .map(|&(slot, s)| n.key_delay(slot, &self.nodes[s], rate))
                    .sum::<usize>()
                + if n.track.is_some() { n.arrival } else { 0 };
            bytes = bytes.saturating_add(
                effects::modern_state_bytes(&n.effects, rate) - size_of::<effects::Chain>()
                    + (delays + super::renderer::CHUNK_FRAMES * (1 + n.keys.len())) * 8
                    + n.inputs.len() * super::renderer::graph::EDGE_SLOT
                    + n.keys.len() * super::renderer::graph::KEY_SLOT
                    + n.inputs
                        .iter()
                        .map(|(_, g)| g)
                        .chain([&n.fader])
                        .filter_map(|g| g.automation.as_ref())
                        .map(|a| {
                            size_of::<Automation>()
                                + 2 * size_of::<usize>()
                                + a.parameter.capacity()
                                + a.points.capacity() * size_of::<automation::Point>()
                                + a.points.iter().map(|p| p.curve.capacity()).sum::<usize>()
                        })
                        .sum::<usize>(),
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
