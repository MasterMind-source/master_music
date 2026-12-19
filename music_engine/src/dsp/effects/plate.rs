//! Dattorro plate topology. Delay lengths are specified at 29.761 kHz.
//! Four input diffusers drive two cross-coupled, modulated decay tanks.
use super::{finite_sample, Effect};
use crate::dsp::meter::clean;

const LENGTHS: [usize; 12] = [
    142, 107, 379, 277, 672, 4453, 1800, 3720, 908, 4217, 2656, 3163,
];
fn scale(n: usize, rate: u32) -> usize {
    (n as f64 * rate as f64 / 29761.).round() as usize
}
pub(super) fn predelay(e: &Effect, rate: u32) -> usize {
    (e.parameters.get("pre_delay_ms").copied().unwrap_or(0.) * rate as f64 / 1000.).round() as usize
}
pub fn heap_bytes(e: &Effect, rate: u32) -> usize {
    size_of::<Plate>()
        + (LENGTHS.iter().map(|n| scale(*n, rate)).sum::<usize>() + predelay(e, rate)) * 8
}
fn decay(e: &Effect) -> f64 {
    0.25 + 0.72 * e.parameters["room_size"]
}
pub fn tail(e: &Effect, rate: u32) -> usize {
    // Allow a complete tank circulation plus decay to -80 dB.
    let turns = (1e-4f64.ln() / (4. * decay(e).ln())).ceil() as usize;
    predelay(e, rate) + scale(24000, rate) * (1 + turns)
}
pub(super) struct Line {
    buf: Vec<f64>,
    i: usize,
}
impl Line {
    pub(super) fn new(n: usize) -> Self {
        Self {
            buf: vec![0.; n],
            i: 0,
        }
    }
    pub(super) fn tap(&self, n: usize) -> f64 {
        self.buf[(self.i + self.buf.len() - n) % self.buf.len()]
    }
    pub(super) fn push(&mut self, x: f64) -> f64 {
        if self.buf.is_empty() {
            return x;
        }
        let y = std::mem::replace(&mut self.buf[self.i], clean(x));
        self.i = (self.i + 1) % self.buf.len();
        y
    }
    pub(super) fn diffuse(&mut self, x: f64, g: f64, modulation: f64) -> f64 {
        let delay = self.buf.len() - modulation.floor() as usize;
        let y = self.tap(delay);
        let y = y + (self.tap(delay - 1) - y) * modulation.fract();
        let v = x - g * y;
        self.push(v);
        clean(y + g * v)
    }
}
pub struct Plate {
    lines: [Line; 12],
    pre: Line,
    taps: [[usize; 7]; 2],
    feedback: [f64; 2],
    low: [f64; 2],
    band: f64,
    blend: f64,
    decay: f64,
    damp: f64,
    phase: f64,
    step: f64,
    depth: f64,
}
impl Plate {
    pub fn new(e: &Effect, rate: u32) -> Self {
        Self {
            lines: LENGTHS.map(|n| Line::new(scale(n, rate))),
            pre: Line::new(predelay(e, rate)),
            taps: [
                [266, 2974, 1913, 1996, 1990, 187, 1066],
                [353, 3627, 1228, 2673, 2111, 335, 121],
            ]
            .map(|s| s.map(|n| scale(n, rate))),
            feedback: [0.; 2],
            low: [0.; 2],
            band: 0.,
            blend: e.parameters["blend"],
            decay: decay(e),
            damp: e
                .parameters
                .get("damping")
                .copied()
                .unwrap_or(0.45)
                .min(0.99),
            phase: 0.,
            step: std::f64::consts::TAU * 0.9 / rate as f64,
            depth: rate as f64 * 0.00027,
        }
    }
    pub fn process(&mut self, samples: &mut [[f32; 2]]) {
        for sample in samples {
            let x = self.pre.push((sample[0] as f64 + sample[1] as f64) * 0.5);
            self.band = clean(self.band + 0.9995 * (x - self.band));
            let mut v = self.band;
            for (i, g) in [0.75, 0.75, 0.625, 0.625].into_iter().enumerate() {
                v = self.lines[i].diffuse(v, g, 0.);
            }
            let old = self.feedback;
            let osc = self.phase.sin();
            self.phase = (self.phase + self.step) % std::f64::consts::TAU;
            for ch in 0..2 {
                let i = 4 + 4 * ch;
                let m = self.depth * (1. + if ch == 0 { osc } else { -osc });
                let a = self.lines[i].diffuse(v + old[1 - ch] * self.decay, -0.7, m);
                let b = self.lines[i + 1].push(a);
                self.low[ch] = clean(self.low[ch] * self.damp + (1. - self.damp) * b);
                let c = self.lines[i + 2].diffuse(self.low[ch] * self.decay, 0.5, 0.);
                self.feedback[ch] = self.lines[i + 3].push(c);
            }
            for (ch, y) in sample.iter_mut().enumerate() {
                let [a, b, c, d, e, f, g] = self.taps[ch];
                let i = 4 + 4 * ch;
                let j = 12 - i;
                let l = &self.lines;
                let wet = l[j + 1].tap(a) + l[j + 1].tap(b) - l[j + 2].tap(c) + l[j + 3].tap(d)
                    - l[i + 1].tap(e)
                    - l[i + 2].tap(f)
                    - l[i + 3].tap(g);
                *y = finite_sample(*y as f64 * (1. - self.blend) + wet * self.blend * 0.3, true);
            }
        }
    }
}
