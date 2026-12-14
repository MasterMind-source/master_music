use super::{Controls, Instance, LoopMode, OffMode, SampleZone, TriggerMode};

pub(super) const MAX_VOICES: usize = 128;
const FIR_RADIUS: usize = 16;
const FIR_TAPS: usize = 2 * FIR_RADIUS + 1;
const ALIAS_RATIO: f64 = 1.2599210498948732; // Four semitones.

#[derive(Clone, Copy, Debug)]
pub(crate) struct Envelope {
    pub attack: f32,
    pub hold: f32,
    pub decay: f32,
    pub sustain: f32,
    pub release: f32,
}

impl Default for Envelope {
    fn default() -> Self {
        Self {
            attack: 0.,
            hold: 0.,
            decay: 0.,
            sustain: 1.,
            release: 0.005,
        }
    }
}

struct Biquad {
    b: [f32; 3],
    a: [f32; 2],
    z: [[f32; 2]; 2],
}

impl Biquad {
    fn low_pass(rate: u32, cutoff: f32, resonance: f32) -> Self {
        let w = std::f32::consts::TAU * cutoff.min(rate as f32 * 0.45) / rate as f32;
        let (sin, cos) = w.sin_cos();
        let q = std::f32::consts::FRAC_1_SQRT_2 * 10f32.powf(resonance / 20.);
        let alpha = sin / (2. * q);
        let a0 = 1. + alpha;
        let b = (1. - cos) / (2. * a0);
        Self {
            b: [b, 2. * b, b],
            a: [-2. * cos / a0, (1. - alpha) / a0],
            z: [[0.; 2]; 2],
        }
    }

    fn process(&mut self, mut input: [f32; 2]) -> [f32; 2] {
        for (x, z) in input.iter_mut().zip(&mut self.z) {
            let y = self.b[0] * *x + z[0];
            z[0] = self.b[1] * *x - self.a[0] * y + z[1];
            z[1] = self.b[2] * *x - self.a[1] * y;
            *x = y;
        }
        input
    }
}

pub(super) fn ratio(zone: &SampleZone, key: u8) -> f64 {
    let cents =
        (f64::from(key) - f64::from(zone.pitch_keycenter)) * 100. + f64::from(zone.tune_cents);
    2f64.powf(cents.clamp(-2400., 2400.) / 1200.)
}

pub(super) fn work_weight(ratio: f64, looping: bool) -> usize {
    let taps = if ratio > ALIAS_RATIO { 4 * FIR_TAPS } else { 1 };
    taps * if looping { 2 } else { 1 }
}

fn bandlimit(ratio: f64) -> [f32; FIR_TAPS] {
    // Blackman-windowed sinc. Leave a transition band below the output
    // Nyquist, then apply Hermite to the filtered source lattice.
    let cutoff = 0.40 / ratio;
    let mut weights = std::array::from_fn(|i| {
        let n = i as f64 - FIR_RADIUS as f64;
        let phase = std::f64::consts::PI * n / FIR_RADIUS as f64;
        let window = 0.42 + 0.5 * phase.cos() + 0.08 * (2. * phase).cos();
        let x = std::f64::consts::TAU * cutoff * n;
        let sinc = if n == 0. {
            2. * cutoff
        } else {
            x.sin() / (std::f64::consts::PI * n)
        };
        (window * sinc) as f32
    });
    let sum: f32 = weights.iter().sum();
    for w in &mut weights {
        *w /= sum;
    }
    weights
}

#[derive(Clone, Copy)]
struct Loop {
    start: f64,
    end: f64,
    overlap: f64,
}

pub(super) struct Voice {
    pub zone: usize,
    pub channel: u8,
    pub instance: u64,
    pos: f64,
    ratio: f64,
    kernel: Option<[f32; FIR_TAPS]>,
    looping: Option<Loop>,
    exit_after_overlap: bool,
    attack: usize,
    hold: usize,
    decay: usize,
    release_frames: usize,
    age: usize,
    level: f32,
    release: Option<(f32, usize, usize)>,
    fade: Option<(usize, usize)>,
    gain: f32,
    filter: Option<Biquad>,
    finished: bool,
}

impl Voice {
    pub fn new(
        index: usize,
        zone: &SampleZone,
        note: Instance,
        channel: u8,
        elapsed: usize,
        rate: u32,
        loop_points: Option<(usize, usize)>,
        max_bend: f64,
    ) -> Self {
        let frames = |seconds: f32| (seconds * rate as f32).round() as usize;
        let ratio = ratio(zone, note.key);
        let max_ratio = ratio * max_bend;
        let velocity = (f32::from(note.velocity) / 127.).max(1. / 127.);
        let velocity_gain = if zone.amp_veltrack >= 0. {
            1. + (velocity - 1.) * zone.amp_veltrack
        } else {
            1. - velocity * -zone.amp_veltrack
        };
        let decay_db = if zone.trigger == TriggerMode::Release {
            zone.rt_decay * elapsed as f32 / rate as f32
        } else {
            0.
        };
        let looping = loop_points.map(|(start, end)| Loop {
            start: start as f64,
            end: end as f64,
            overlap: (end - start).div_euclid(4).max(1).min(frames(0.005).max(1)) as f64,
        });
        Self {
            zone: index,
            channel,
            instance: note.id,
            pos: 0.,
            ratio,
            // Keep the same kernel for the voice, including during a bend.
            kernel: (max_ratio > ALIAS_RATIO).then(|| bandlimit(max_ratio)),
            looping,
            exit_after_overlap: false,
            attack: frames(zone.ampeg.attack),
            hold: frames(zone.ampeg.hold),
            decay: frames(zone.ampeg.decay),
            release_frames: frames(zone.ampeg.release),
            age: 0,
            level: 0.,
            release: None,
            fade: None,
            gain: velocity_gain * 10f32.powf((zone.volume_db - decay_db) / 20.),
            filter: zone
                .cutoff
                .map(|cutoff| Biquad::low_pass(rate, cutoff, zone.resonance)),
            finished: false,
        }
    }

    pub fn finished(&self) -> bool {
        self.finished
    }

    pub fn release(&mut self, zone: &SampleZone) {
        if zone.trigger == TriggerMode::Release
            || zone.loop_mode == LoopMode::OneShot
            || self.release.is_some()
        {
            return;
        }
        self.release = Some((self.level, 0, self.release_frames));
        if zone.loop_mode == LoopMode::LoopSustain {
            if self
                .looping
                .is_some_and(|lp| self.pos >= lp.end - lp.overlap)
            {
                self.exit_after_overlap = true;
            } else {
                self.looping = None;
            }
        }
    }

    pub fn choke(&mut self, zone: &SampleZone, rate: u32) {
        let smooth = rate as usize / 200;
        self.fade(match zone.off_mode {
            OffMode::Fast => smooth,
            OffMode::Normal => smooth.max(self.release_frames),
        });
    }

    pub fn fade(&mut self, frames: usize) {
        if self.fade.is_none() {
            self.fade = Some((0, frames));
        } else if let Some((age, length)) = &mut self.fade {
            // Stealing an already choked voice preserves its current level.
            let remaining = *length - *age;
            if remaining > frames {
                let factor = remaining as f32 / *length as f32;
                *length = (frames as f32 / factor).ceil() as usize;
                *age = *length - frames;
            }
        }
    }

    fn lattice(&self, pcm: &[[f32; 2]], index: isize) -> [f32; 2] {
        // The two crossfade taps follow the original sample trajectory. At a
        // file endpoint hold the last sample for Hermite/FIR neighbors.
        let raw = |i: isize| pcm[i.clamp(0, pcm.len() as isize - 1) as usize];
        self.kernel.as_ref().map_or_else(
            || raw(index),
            |weights| {
                let mut out = [0.; 2];
                for (tap, &weight) in weights.iter().enumerate() {
                    let x = raw(index + tap as isize - FIR_RADIUS as isize);
                    out[0] += x[0] * weight;
                    out[1] += x[1] * weight;
                }
                out
            },
        )
    }

    fn interpolate(&self, pcm: &[[f32; 2]], pos: f64) -> [f32; 2] {
        let i = pos as isize;
        let t = (pos - i as f64) as f32;
        if t == 0. && self.kernel.is_none() {
            return self.lattice(pcm, i);
        }
        let a = self.lattice(pcm, i - 1);
        let b = self.lattice(pcm, i);
        let c = self.lattice(pcm, i + 1);
        let d = self.lattice(pcm, i + 2);
        std::array::from_fn(|ch| {
            let m0 = (c[ch] - a[ch]) * 0.5;
            let m1 = (d[ch] - b[ch]) * 0.5;
            b[ch]
                + t * (m0
                    + t * (3. * (c[ch] - b[ch]) - 2. * m0 - m1
                        + t * (2. * (b[ch] - c[ch]) + m0 + m1)))
        })
    }

    fn envelope(&mut self, sustain: f32) -> f32 {
        if let Some((level, age, duration)) = &mut self.release {
            if *age >= *duration {
                self.finished = true;
                return 0.;
            }
            let gain = *level * (1. - *age as f32 / *duration as f32);
            *age += 1;
            return gain;
        }
        let mut age = self.age;
        self.age += 1;
        if age < self.attack {
            return age as f32 / self.attack as f32;
        }
        age -= self.attack;
        if age < self.hold {
            return 1.;
        }
        age -= self.hold;
        if age < self.decay {
            return 1. - (1. - sustain) * age as f32 / self.decay as f32;
        }
        sustain
    }

    pub fn write(
        &mut self,
        zone: &SampleZone,
        pcm: &[[f32; 2]],
        controls: Controls,
        mut bend: super::BendRamp,
        out: &mut [[f32; 2]],
    ) {
        let cc_pan = (f32::from(controls.pan) - 64.) / if controls.pan < 64 { 64. } else { 63. };
        let pan = (zone.pan + cc_pan).clamp(-1., 1.);
        let gain =
            self.gain * f32::from(controls.volume) / 127. * f32::from(controls.expression) / 127.;
        let mix = [gain * (1. - pan.max(0.)), gain * (1. + pan.min(0.))];
        for frame in out {
            if self.pos >= pcm.len() as f64 {
                self.finished = true;
                break;
            }
            self.level = self.envelope(zone.ampeg.sustain);
            let mut level = self.level;
            if let Some((age, duration)) = &mut self.fade {
                if *age >= *duration {
                    self.finished = true;
                } else {
                    let t = *age as f32 / *duration as f32;
                    level *= 1. - t * t * (3. - 2. * t);
                    *age += 1;
                }
            }
            if self.finished {
                break;
            }
            let mut sample = self.interpolate(pcm, self.pos);
            if let Some(lp) = self.looping {
                let blend = self.pos - (lp.end - lp.overlap);
                if blend >= 0. {
                    let head = self.interpolate(pcm, lp.start + blend);
                    let t = (blend / lp.overlap) as f32;
                    let t = t * t * (3. - 2. * t);
                    for ch in 0..2 {
                        sample[ch] += (head[ch] - sample[ch]) * t;
                    }
                }
            }
            if let Some(filter) = &mut self.filter {
                sample = filter.process(sample);
            }
            for ch in 0..2 {
                frame[ch] += sample[ch] * level * mix[ch];
            }
            self.pos += self.ratio * bend.current;
            bend.advance(1);
            if let Some(lp) = self.looping.filter(|lp| self.pos >= lp.end) {
                let span = lp.end - lp.start - lp.overlap;
                self.pos = lp.start + lp.overlap + (self.pos - lp.end) % span;
                if self.exit_after_overlap {
                    self.looping = None;
                }
            }
        }
        self.finished |= self.pos >= pcm.len() as f64;
    }
}
