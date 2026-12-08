use super::Effect;
struct Delay {
    buf: Vec<f32>,
    pos: usize,
    filter: f32,
}
impl Delay {
    fn new(n: usize) -> Self {
        Self {
            buf: vec![0.; n.max(1)],
            pos: 0,
            filter: 0.,
        }
    }
    fn comb(&mut self, input: f32, feedback: f32) -> f32 {
        let out = self.buf[self.pos];
        self.filter = out * 0.55 + self.filter * 0.45;
        self.buf[self.pos] = input + self.filter * feedback;
        self.pos = (self.pos + 1) % self.buf.len();
        out
    }
    fn allpass(&mut self, input: f32) -> f32 {
        let v = self.buf[self.pos];
        let out = v - input;
        self.buf[self.pos] = input + v * 0.5;
        self.pos = (self.pos + 1) % self.buf.len();
        out
    }
}
pub(super) struct Reverb {
    comb: [Vec<Delay>; 2],
    ap: [Vec<Delay>; 2],
    blend: f32,
    feedback: f32,
}
impl Reverb {
    pub(super) fn new(e: &Effect, rate: u32) -> Self {
        let scale = rate as f64 / 44100.;
        let comb_sizes = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
        let ap_sizes = [556, 441, 341, 225];
        let comb: [Vec<Delay>; 2] = std::array::from_fn(|ch| {
            comb_sizes
                .iter()
                .map(|n| Delay::new(((*n + ch * 23) as f64 * scale).round() as usize))
                .collect()
        });
        let ap: [Vec<Delay>; 2] = std::array::from_fn(|ch| {
            ap_sizes
                .iter()
                .map(|n| Delay::new(((*n + ch * 23) as f64 * scale).round() as usize))
                .collect()
        });
        let blend = e.parameters["blend"] as f32;
        let feedback = (0.7 + 0.28 * e.parameters["room_size"]) as f32;
        Self {
            comb,
            ap,
            blend,
            feedback,
        }
    }
    pub(super) fn process(&mut self, samples: &mut [[f32; 2]]) {
        for s in samples {
            let input = (s[0] + s[1]) * 0.015;
            for ch in 0..2 {
                let mut wet = self.comb[ch]
                    .iter_mut()
                    .map(|d| d.comb(input, self.feedback))
                    .sum();
                for d in &mut self.ap[ch] {
                    wet = d.allpass(wet);
                }
                s[ch] = s[ch] * (1. - self.blend) + wet * self.blend;
            }
        }
    }
}
