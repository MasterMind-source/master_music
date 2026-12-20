use super::*;
use crate::dsp::routing::Graph;

type Frame = [f32; 2];
struct Delay {
    buf: Vec<Frame>,
    pos: usize,
}
impl Delay {
    fn new(len: usize) -> Self {
        Self {
            buf: vec![[0.; 2]; len],
            pos: 0,
        }
    }
    fn step(&mut self, x: Frame) -> Frame {
        if self.buf.is_empty() {
            return x;
        }
        let y = std::mem::replace(&mut self.buf[self.pos], x);
        self.pos = (self.pos + 1) % self.buf.len();
        y
    }
}
struct State {
    block: Vec<Frame>,
    raw: Delay,
    inputs: Vec<Delay>,
    key_delays: Vec<Delay>,
    detectors: Vec<effects::Detector>,
    chain: effects::Chain,
    track: Option<usize>,
}
// Vec<Option<State>> reserves the inline slot even for pruned nodes.
pub(in crate::dsp) const STATE_SLOT: usize = size_of::<Option<State>>();
pub(in crate::dsp) const EDGE_SLOT: usize = size_of::<Delay>();

pub(in crate::dsp) const KEY_SLOT: usize = EDGE_SLOT + size_of::<effects::Detector>();

pub(super) struct Mixer {
    graph: Graph,
    states: Vec<Option<State>>,
}
impl Mixer {
    pub fn new(
        g: Graph,
        p: &Project,
        tracks: &mut [TrackRender<'_>],
        export: Option<std::ops::Range<usize>>,
    ) -> Self {
        let states = g
            .nodes
            .iter()
            .enumerate()
            .map(|(idx, n)| {
                n.needed.then(|| {
                    let edge = |s: usize| Delay::new(n.arrival - g.nodes[s].latency);
                    let track = n.track.map(|_| {
                        tracks
                            .iter()
                            .position(|t| t.track.track_id == n.id)
                            .unwrap()
                    });
                    if let Some(i) = track {
                        tracks[i].node = Some(idx);
                    }
                    let mut chain = effects::Chain::build(&n.effects, p.sample_rate, true);
                    if let Some(window) = export.as_ref().filter(|_| n.on_audio_path) {
                        chain.meter_export(
                            window.start + n.arrival,
                            window.end + n.arrival,
                            p.sample_rate,
                        );
                    }
                    State {
                        block: vec![[0.; 2]; CHUNK_FRAMES],
                        raw: Delay::new(if track.is_some() { n.arrival } else { 0 }),
                        inputs: n.inputs.iter().map(|&(s, _)| edge(s)).collect(),
                        key_delays: n
                            .keys
                            .iter()
                            .map(|&(slot, s)| Delay::new(n.key_delay(slot, &g.nodes[s])))
                            .collect(),
                        detectors: n
                            .keys
                            .iter()
                            .map(|&(slot, _)| effects::Detector {
                                slot,
                                block: vec![[0.; 2]; CHUNK_FRAMES],
                            })
                            .collect(),
                        chain,
                        track,
                    }
                })
            })
            .collect();
        Self { graph: g, states }
    }
    pub fn gr_stats(&self) -> Vec<serde_json::Value> {
        let mut rows = Vec::new();
        for (n, state) in self.graph.nodes.iter().zip(&self.states) {
            if n.on_audio_path {
                let id = n.node_id();
                state
                    .as_ref()
                    .unwrap()
                    .chain
                    .gr_stats(&n.effects, &id, &mut rows);
            }
        }
        rows
    }

    pub fn begin(&mut self, len: usize) {
        for state in self.states.iter_mut().flatten() {
            state.block[..len].fill([0.; 2]);
        }
    }
    pub fn source(&mut self, id: usize, block: &[Frame]) {
        self.states[id].as_mut().unwrap().block[..block.len()].copy_from_slice(block);
    }
    pub fn process(
        &mut self,
        p: &Project,
        tracks: &[TrackRender<'_>],
        writers: &mut [audio_io::Wav<'_>],
        pos: usize,
        len: usize,
        output: std::ops::Range<usize>,
    ) -> Res<()> {
        let std::ops::Range { start, end } = output;
        for (i, n) in self.graph.nodes.iter().enumerate() {
            let (prev, rest) = self.states.split_at_mut(i);
            let Some(state) = &mut rest[0] else { continue };
            let block = &mut state.block[..len];
            if state.track.is_some() {
                // Feed silence while draining PDC, including synth release.
                block[end.saturating_sub(pos).min(len)..].fill([0.; 2]);
                if n.arrival != 0 {
                    for x in &mut *block {
                        *x = state.raw.step(*x);
                    }
                }
            }
            for (&(src, ref gain), delay) in n.inputs.iter().zip(&mut state.inputs) {
                let input = &prev[src].as_ref().unwrap().block;
                for (j, (y, &x)) in block.iter_mut().zip(input).enumerate() {
                    let x = delay.step(x);
                    let gain = gain.at(p, (pos + j).saturating_sub(n.arrival));
                    y[0] += x[0] * gain;
                    y[1] += x[1] * gain;
                }
            }
            if let (Some(_), Some(db)) = (n.track, n.mix.input_trim_db) {
                let gain = 10f32.powf(db as f32 / 20.);
                for sample in block.iter_mut().flatten() {
                    *sample *= gain;
                }
            }
            for ((&(_, src), delay), detector) in n
                .keys
                .iter()
                .zip(&mut state.key_delays)
                .zip(&mut state.detectors)
            {
                let input = &prev[src].as_ref().unwrap().block;
                for (y, &x) in detector.block[..len].iter_mut().zip(input) {
                    *y = delay.step(x);
                }
            }
            state.chain.keyed(block, &mut state.detectors)?;
            if let Some(id) = state.track {
                tracks[id].fader(
                    p,
                    pos,
                    n.arrival + effects::insert_latency(&n.effects),
                    block,
                );
            } else if n.mix.mute {
                block.fill([0.; 2]);
            } else if n.fader.automation.is_some() {
                let delay = n.arrival + effects::insert_latency(&n.effects);
                for (j, sample) in block.iter_mut().enumerate() {
                    let gain = n.fader.at(p, (pos + j).saturating_sub(delay));
                    sample[0] *= (1. - n.mix.pan.max(0.)) as f32 * gain;
                    sample[1] *= (1. + n.mix.pan.min(0.)) as f32 * gain;
                }
            } else {
                apply_mix(block, &n.mix);
            }
            state.chain.limit_output(block)?;
            if let Some(writer) = n.output {
                // Each output has its own cumulative latency. Crop independently
                // after preroll and drain the longest path through the final frame.
                let first = (start + n.latency).saturating_sub(pos).min(len);
                let last = (end + n.latency).saturating_sub(pos).min(len);
                if last > first {
                    writers[writer].write(&mut block[first..last])?;
                }
            }
        }
        Ok(())
    }
}
