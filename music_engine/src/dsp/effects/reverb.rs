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
    fn comb(&mut self, input: f32, feedback: f32, damp: f32) -> f32 {
        let out = self.buf[self.pos];
        self.filter = out * (1.0 - damp) + self.filter * damp;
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
const COMB: [[usize; 8]; 2] = [
    [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617],
    [1139, 1211, 1300, 1379, 1445, 1514, 1580, 1640],
];
const ALLPASS: [[usize; 4]; 2] = [[556, 441, 341, 225], [579, 464, 364, 248]];

fn line_frames(size: usize, rate: u32) -> usize {
    ((size as f64 * (rate as f64 / 44100.)).round() as usize).max(1)
}

fn make_lines(sizes: &[usize], rate: u32) -> Vec<Delay> {
    sizes
        .iter()
        .map(|&size| Delay::new(line_frames(size, rate)))
        .collect()
}

fn pre_delay_frames(e: &Effect, rate: u32) -> usize {
    (e.parameters.get("pre_delay_ms").copied().unwrap_or(0.) * f64::from(rate) / 1000.).round()
        as usize
}

pub(super) fn heap_bytes(e: &Effect, rate: u32) -> usize {
    let delay_frames: usize = COMB
        .iter()
        .flatten()
        .chain(ALLPASS.iter().flatten())
        .map(|&size| line_frames(size, rate))
        .sum();
    (delay_frames + pre_delay_frames(e, rate)) * size_of::<f32>()
        + (COMB[0].len() + ALLPASS[0].len()) * 2 * size_of::<Delay>()
}

pub(super) struct Reverb {
    comb: [Vec<Delay>; 2],
    ap: [Vec<Delay>; 2],
    blend: f32,
    feedback: f32,
    damp: f32,
    hp_alpha: f32,
    hp_x: f32,
    hp_y: f32,
    pre_delay: Option<(Vec<f32>, usize)>,
}
impl Reverb {
    pub(super) fn new(e: &Effect, rate: u32) -> Self {
        let comb = COMB.map(|sizes| make_lines(&sizes, rate));
        let ap = ALLPASS.map(|sizes| make_lines(&sizes, rate));
        let blend = e.parameters["blend"] as f32;
        let feedback = (0.7 + 0.28 * e.parameters["room_size"]) as f32;
        let damp = e
            .parameters
            .get("damping")
            .copied()
            .unwrap_or(0.45)
            .clamp(0., 0.95) as f32;
        let frames = pre_delay_frames(e, rate);
        Self {
            damp,
            hp_alpha: (1.0 / (1.0 + std::f64::consts::TAU * 150.0 / rate as f64)) as f32,
            hp_x: 0.,
            hp_y: 0.,
            pre_delay: (frames > 0).then(|| (vec![0.; frames], 0)),
            comb,
            ap,
            blend,
            feedback,
        }
    }
    pub(super) fn process(&mut self, samples: &mut [[f32; 2]]) {
        for s in samples {
            let mut input = (s[0] + s[1]) * 0.015;
            self.hp_y = self.hp_alpha * (self.hp_y + input - self.hp_x);
            self.hp_x = input;
            input = self.hp_y;
            if let Some((buf, pos)) = &mut self.pre_delay {
                std::mem::swap(&mut input, &mut buf[*pos]);
                *pos = (*pos + 1) % buf.len();
            }
            for ch in 0..2 {
                let mut wet = self.comb[ch]
                    .iter_mut()
                    .map(|d| d.comb(input, self.feedback, self.damp))
                    .sum();
                for d in &mut self.ap[ch] {
                    wet = d.allpass(wet);
                }
                s[ch] = s[ch] * (1. - self.blend) + wet * self.blend;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wet_reverb_attenuates_low_frequency_energy() {
        let rate = 48_000;
        let mut effect = Effect::new("reverb").unwrap();
        effect.set("blend", 1.).unwrap();
        let energy = |hz: f64| {
            let mut samples: Vec<_> = (0..rate)
                .map(|frame| {
                    let sample = (std::f64::consts::TAU * hz * f64::from(frame) / f64::from(rate))
                        .sin() as f32
                        * 0.5;
                    [sample; 2]
                })
                .collect();
            Reverb::new(&effect, rate).process(&mut samples);
            samples[rate as usize / 2..]
                .iter()
                .flatten()
                .map(|sample| f64::from(*sample).powi(2))
                .sum::<f64>()
        };
        let low = energy(50.);
        let high = energy(1000.);
        assert!(low < high * 0.25, "50 Hz energy {low}, 1 kHz energy {high}");
    }
}
