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
    detector: Option<(Delay, Vec<Frame>)>,
    chain: effects::Chain,
    track: Option<usize>,
}
// Vec<Option<State>> reserves the inline slot even for pruned nodes.
pub(in crate::dsp) const STATE_SLOT: usize = size_of::<Option<State>>();
pub(in crate::dsp) const EDGE_SLOT: usize = size_of::<Delay>();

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
                        detector: n.key.map(|s| (edge(s), vec![[0.; 2]; CHUNK_FRAMES])),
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
                let id = if n.track.is_none() && n.id != "master" {
                    format!("return:{}", n.id)
                } else {
                    n.id.clone()
                };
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
        start: usize,
        end: usize,
    ) -> Res<()> {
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
            for (&(src, gain), delay) in n.inputs.iter().zip(&mut state.inputs) {
                let input = &prev[src].as_ref().unwrap().block;
                for (y, &x) in block.iter_mut().zip(input) {
                    let x = delay.step(x);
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
            let key = state.detector.as_mut().map(|(delay, buffer)| {
                let input = &prev[n.key.unwrap()].as_ref().unwrap().block;
                for (y, &x) in buffer[..len].iter_mut().zip(input) {
                    *y = delay.step(x);
                }
                &mut buffer[..len]
            });
            state.chain.keyed(block, key)?;
            if let Some(id) = state.track {
                tracks[id].fader(
                    p,
                    pos,
                    n.arrival + effects::insert_latency(&n.effects),
                    block,
                );
            } else if n.mix.mute {
                block.fill([0.; 2]);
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
                    writers[writer].write(&block[first..last])?;
                }
            }
        }
        Ok(())
    }
}
