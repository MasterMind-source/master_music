//! Stereo early reflections and an eight-line feedback delay network.
//! Orthogonal scattering keeps decay independent of the diffusion pattern.
use super::{
    finite_sample,
    plate::{predelay, Line},
    Effect,
};
use crate::dsp::meter::clean;

struct Layout {
    pre: usize,
    early: [usize; 8],
    diffuse: [usize; 4],
    late: [usize; 8],
    rt60: f64,
    width: f64,
}
impl Layout {
    fn new(e: &Effect, rate: u32) -> Self {
        let hall = e.spatial_mode.as_deref() == Some("hall");
        let size = 2. * e.parameters["room_size"] - 1.;
        let scale = rate as f64 * 0.001 * (1. + 0.35 * size) * if hall { 2.65 } else { 1. };
        let frames = |ms: f64| (ms * scale).round() as usize;
        Self {
            pre: predelay(e, rate),
            early: [3.7, 5.3, 7.9, 9.1, 11.7, 13.4, 16.1, 19.3].map(frames),
            diffuse: [1.21, 1.73, 3.11, 4.37].map(frames),
            late: [13.37, 15.71, 17.89, 19.97, 22.21, 24.43, 27.19, 30.07].map(frames),
            rt60: if hall {
                2.6 + 3.8 * size
            } else {
                0.55 + 0.95 * size
            },
            width: if hall { 1. } else { 0.62 },
        }
    }
}

pub fn heap_bytes(e: &Effect, rate: u32) -> usize {
    let l = Layout::new(e, rate);
    size_of::<Space>()
        + (l.pre + l.early[7] + l.diffuse.iter().sum::<usize>() + l.late.iter().sum::<usize>())
            * size_of::<f64>()
}

pub fn tail(e: &Effect, rate: u32) -> usize {
    let l = Layout::new(e, rate);
    // Allow for the longest initial reflection, diffusion and first return,
    // then the same -80 dB envelope as the plate estimate.
    l.pre
        + l.early[7]
        + l.diffuse.iter().sum::<usize>()
        + l.late[7]
        + (rate as f64 * l.rt60 * 80. / 60.).ceil() as usize
}

pub struct Space {
    pre: Line,
    reflections: Line,
    diffuse: [Line; 4],
    lines: [Line; 8],
    gains: [f64; 8],
    low: [f64; 8],
    layout: Layout,
    blend: f64,
    damp: f64,
}
impl Space {
    pub fn new(e: &Effect, rate: u32) -> Self {
        let layout = Layout::new(e, rate);
        Self {
            pre: Line::new(layout.pre),
            reflections: Line::new(layout.early[7]),
            diffuse: layout.diffuse.map(Line::new),
            lines: layout.late.map(Line::new),
            gains: layout
                .late
                .map(|n| 10f64.powf(-3. * n as f64 / (rate as f64 * layout.rt60))),
            low: [0.; 8],
            layout,
            blend: e.parameters["blend"],
            damp: 0.85 * e.parameters.get("damping").copied().unwrap_or(0.45),
        }
    }

    pub fn process(&mut self, samples: &mut [[f32; 2]]) {
        for sample in samples {
            let x = self.pre.push((sample[0] as f64 + sample[1] as f64) * 0.5);
            let [a, b, c, d, e, f, g, h] = self.layout.early.map(|n| self.reflections.tap(n));
            self.reflections.push(x);
            let left = 0.34 * a - 0.21 * d + 0.15 * e + 0.1 * h;
            let right = 0.32 * b + 0.23 * c - 0.16 * f + 0.11 * g;
            let mut input = x + 0.5 * (left + right);
            for line in &mut self.diffuse {
                input = line.diffuse(input, 0.63, 0.);
            }
            let mut v = std::array::from_fn::<_, 8, _>(|i| self.lines[i].tap(self.layout.late[i]));
            // Walsh-Hadamard butterfly. Two orthogonal outputs decorrelate the stereo field.
            for step in [1, 2, 4] {
                for pair in v.chunks_exact_mut(2 * step) {
                    for i in 0..step {
                        let (a, b) = (pair[i], pair[i + step]);
                        pair[i] = a + b;
                        pair[i + step] = a - b;
                    }
                }
            }
            let mid = (left + right) * 0.5 + 0.12 * v[3];
            let side = ((left - right) * 0.5 + 0.12 * v[5]) * self.layout.width;
            for (y, wet) in sample.iter_mut().zip([mid + side, mid - side]) {
                *y = finite_sample(*y as f64 * (1. - self.blend) + self.blend * wet, true);
            }
            for (i, value) in v.into_iter().enumerate() {
                self.low[i] = clean(self.low[i] * self.damp + value * (1. - self.damp));
                let excitation = if matches!(i, 1 | 2 | 4 | 7) {
                    -input
                } else {
                    input
                };
                self.lines[i].push((excitation + self.gains[i] * self.low[i]) * (1. / 8f64.sqrt()));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::effects::{modern_state_bytes, modern_tail, plate::Plate, Chain};
    use serde_json::json;

    #[test]
    fn implicit_and_explicit_plate_are_sample_exact_and_acoustic_spaces_decay() {
        let rate = 16000;
        let mut effect = Effect::from_value(
            &json!({"effect_id":"reverb","parameters":{"blend":1.0,"pre_delay_ms":10}}),
        )
        .unwrap();
        let mut impulse = vec![[0.; 2]; rate as usize * 5];
        impulse[0] = [0.5; 2];
        let render = |e: &Effect, chunk| {
            let mut y = impulse.clone();
            let mut chain = Chain::build(std::slice::from_ref(e), rate, true);
            for block in y.chunks_mut(chunk) {
                chain.process(block).unwrap();
            }
            y
        };
        let mut original = impulse.clone();
        Plate::new(&effect, rate).process(&mut original);
        assert_eq!(render(&effect, 8192), original);
        assert!(json!(effect).get("spatial_mode").is_none());
        effect.spatial_mode = Some("plate".into());
        assert_eq!(render(&effect, 257), original);
        assert_eq!(json!(effect)["spatial_mode"], "plate");
        let mut spaces = vec![];
        for mode in ["room", "hall"] {
            effect.spatial_mode = Some(mode.into());
            let y = render(&effect, 8192);
            assert_eq!(y, render(&effect, 257));
            assert_ne!(y, original);
            let end = modern_tail(std::slice::from_ref(&effect), rate);
            let first = y.iter().position(|x| *x != [0.; 2]).unwrap();
            assert!(first > 160 && end < y.len());
            assert!(y[end..].iter().flatten().all(|s| s.abs() < 1e-5));
            assert!(y.iter().any(|[l, r]| l != r));
            assert!(
                modern_state_bytes(std::slice::from_ref(&effect), 192000)
                    >= heap_bytes(&effect, 192000)
            );
            let energy = |frames: &[[f32; 2]]| frames.iter().flatten().map(|x| x * x).sum::<f32>();
            let late = energy(&y[16000..32000]);
            assert!(late < energy(&y[..16000]));
            spaces.push((first, end, late));
        }
        let (room, hall) = (spaces[0], spaces[1]);
        assert!(room.0 < hall.0 && room.1 < hall.1 && hall.2 > 1e-7 && room.2 < hall.2 * 0.001);
    }
}
