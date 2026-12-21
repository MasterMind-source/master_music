use super::*;
use crate::dsp::effects::DelayLine as Delay;
use crate::dsp::routing::Graph;

type Frame = [f32; 2];

// Ok(None) is silence. Err(()) is synthesized, unverified or mixed-source
// audio. Only a single verified digest may select a learned profile.
fn merge_digests<'a>(left: Option<&'a str>, right: Option<&'a str>) -> Result<Option<&'a str>, ()> {
    if left.zip(right).is_some_and(|(a, b)| a != b) {
        Err(())
    } else {
        Ok(left.or(right))
    }
}

fn track_digest(track: &Track) -> Result<Option<&str>, ()> {
    if track.sound_binding.is_some() {
        return Err(());
    }
    // Eligibility is track-wide. Stream preparation verifies each contributing
    // source against its project digest before any samples reach the chain.
    track.audio_regions.iter().try_fold(None, |digest, a| {
        if has_source_digest(a) {
            merge_digests(digest, Some(a.sha256.as_str()))
        } else {
            Err(())
        }
    })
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
        let mut digests = vec![Ok(None); g.nodes.len()];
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
                    digests[idx] = if let Some(i) = n.track {
                        track_digest(&p.tracks[i])
                    } else {
                        n.inputs.iter().try_fold(None, |digest, &(src, _)| {
                            merge_digests(digest, digests[src]?)
                        })
                    };
                    let profile = digests[idx].ok().flatten().and_then(|digest| {
                        let id = n.effects.iter().find_map(|e| e.profile_id.as_ref())?;
                        p.master.noise_profiles.get(id).map(|p| (p, digest))
                    });
                    let mut chain = effects::Chain::build_with_profile(
                        &n.effects,
                        p.sample_rate,
                        true,
                        profile,
                    );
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
                            .map(|&(slot, s)| {
                                Delay::new(n.key_delay(slot, &g.nodes[s], p.sample_rate))
                            })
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
                if self.graph.pre_insert {
                    // Clip envelopes and vocal synthesis are already in the
                    // source block. Bypass trim, inserts, fader and limiter.
                    continue;
                }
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
                let Some(input) = &prev[src] else {
                    // Excluded source. Keep the external detector bound to silence.
                    detector.block[..len].fill([0.; 2]);
                    continue;
                };
                for (y, &x) in detector.block[..len].iter_mut().zip(&input.block) {
                    *y = delay.step(x);
                }
            }
            state.chain.keyed(block, &mut state.detectors)?;
            if let Some(id) = state.track {
                tracks[id].fader(
                    p,
                    pos,
                    n.arrival + effects::insert_latency(&n.effects, p.sample_rate),
                    block,
                );
            } else if n.mix.mute {
                block.fill([0.; 2]);
            } else if n.fader.automation.is_some() {
                let delay = n.arrival + effects::insert_latency(&n.effects, p.sample_rate);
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
