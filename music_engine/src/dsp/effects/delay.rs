use super::{filters::Biquad, finite_sample, Effect};

pub(super) struct Delay {
    modern: bool,
    buffer: Vec<[f32; 2]>,
    cursor: usize,
    fraction: f64,
    feedback: f64,
    ping_pong: f64,
    blend: f64,
    hp: Option<Biquad>,
    lp: Option<Biquad>,
}

fn delay_frames(e: &Effect, rate: u32) -> f64 {
    e.parameters["time_ms"] * f64::from(rate) / 1000.
}

fn pass_filter(cutoff: f64, rate: u32, high_pass: bool) -> Option<Biquad> {
    (cutoff > 0.).then(|| Biquad::butterworth(cutoff, rate, high_pass))
}

pub(super) fn heap_bytes(e: &Effect, rate: u32) -> usize {
    delay_frames(e, rate).ceil() as usize * size_of::<[f32; 2]>()
}

pub(super) fn tail_frames(e: &Effect, rate: u32) -> usize {
    let p = &e.parameters;
    if p["blend"] == 0. {
        return 0;
    }
    // Count the initial wet tap and each repeat through the -60 dB point.
    // Use the longest interpolation tap and unity filter gain as the envelope.
    const DECAY: f64 = 0.001;
    let repeats = if p["feedback"] > 0. {
        (DECAY.ln() / p["feedback"].ln()).ceil()
    } else {
        0.
    };
    let filter_decay: f64 = [
        pass_filter(p["hp_freq"], rate, true),
        pass_filter(p["lp_freq"], rate, false),
    ]
    .into_iter()
    .flatten()
    .map(|filter| filter.decay_frames(DECAY))
    .sum();
    // Add settling time for the filters. Recirculation can stretch their
    // decay even when the delay tap is short relative to the filter period.
    let settling = filter_decay / (1. - p["feedback"]);
    ((1. + repeats) * delay_frames(e, rate).ceil() + settling.ceil()) as usize
}

impl Delay {
    pub(super) fn new(e: &Effect, rate: u32, modern: bool) -> Self {
        let frames = delay_frames(e, rate);
        let p = &e.parameters;
        Self {
            modern,
            buffer: vec![[0.; 2]; frames.ceil() as usize],
            cursor: 0,
            fraction: frames.fract(),
            feedback: p["feedback"],
            ping_pong: p["ping_pong"],
            blend: p["blend"],
            hp: pass_filter(p["hp_freq"], rate, true),
            lp: pass_filter(p["lp_freq"], rate, false),
        }
    }

    pub(super) fn process(&mut self, samples: &mut [[f32; 2]]) {
        for sample in samples {
            let next = (self.cursor + 1) % self.buffer.len();
            let oldest = self.buffer[self.cursor].map(f64::from);
            let mut wet = oldest;
            if self.fraction > 0. {
                let newer = self.buffer[next].map(f64::from);
                wet = std::array::from_fn(|ch| {
                    oldest[ch] * self.fraction + newer[ch] * (1. - self.fraction)
                });
            }
            if let Some(hp) = &mut self.hp {
                wet = hp.process_f64(wet);
            }
            if let Some(lp) = &mut self.lp {
                wet = lp.process_f64(wet);
            }
            let dry = sample.map(f64::from);
            let stereo = 1. - self.ping_pong;
            let mono = 0.5 * (dry[0] + dry[1]);
            let feed = [dry[0] * stereo + mono * self.ping_pong, dry[1] * stereo];
            // Interpolation, Butterworth filters and the stereo crossfeed matrix
            // each have energy gain <= 1. The loop gain is bounded by feedback.
            self.buffer[self.cursor] = std::array::from_fn(|ch| {
                let crossed = wet[ch] * stereo + wet[1 - ch] * self.ping_pong;
                finite_sample(feed[ch] + self.feedback * crossed, self.modern)
            });
            *sample = std::array::from_fn(|ch| {
                finite_sample(
                    dry[ch] * (1. - self.blend) + wet[ch] * self.blend,
                    self.modern,
                )
            });
            self.cursor = next;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(values: &[(&str, f64)]) -> Effect {
        let mut effect = Effect::new("delay").unwrap();
        for &(key, value) in values {
            effect.set(key, value).unwrap();
        }
        effect
    }

    #[test]
    fn stereo_interpolation_and_ping_pong_keep_timing_across_blocks() {
        let effect = settings(&[("time_ms", 1.0625), ("feedback", 0.), ("blend", 1.)]);
        assert_eq!(heap_bytes(&effect, 8000), 9 * 8);
        assert_eq!(tail_frames(&effect, 8000), 9);
        let mut impulse = [[0.; 2]; 16];
        impulse[0] = [1., -0.5];
        let mut delay = Delay::new(&effect, 8000, false);
        for block in impulse.chunks_mut(5) {
            delay.process(block);
        }
        assert_eq!(impulse[8..10], [[0.5, -0.25]; 2]);
        assert!(impulse[..8]
            .iter()
            .chain(&impulse[10..])
            .all(|s| *s == [0.; 2]));

        for ping in [0., 0.25, 1.] {
            let effect = settings(&[
                ("time_ms", 1.),
                ("feedback", 0.5),
                ("blend", 1.),
                ("ping_pong", ping),
            ]);
            let mut impulse = [[0.; 2]; 33];
            impulse[0][0] = 1.;
            Delay::new(&effect, 8000, false).process(&mut impulse);
            let first_tap = (1. - 0.5 * ping) as f32;
            assert_eq!(impulse[8], [first_tap, 0.]);
            assert_eq!(
                impulse[16],
                [
                    first_tap * (0.5 * (1. - ping)) as f32,
                    first_tap * (0.5 * ping) as f32
                ]
            );
        }
    }

    #[test]
    fn centered_impulse_alternates_channels_at_full_ping_pong() {
        let effect = settings(&[
            ("time_ms", 1.),
            ("feedback", 0.5),
            ("blend", 1.),
            ("ping_pong", 1.),
        ]);
        let mut impulse = [[0.; 2]; 33];
        impulse[0] = [1., 1.];
        Delay::new(&effect, 8000, false).process(&mut impulse);

        let mut expected = [[0.; 2]; 33];
        expected[8] = [1., 0.];
        expected[16] = [0., 0.5];
        expected[24] = [0.25, 0.];
        expected[32] = [0., 0.125];
        assert_eq!(impulse, expected);
    }

    #[test]
    fn filters_shape_each_trip_through_the_feedback_path() {
        let rate = 48_000;
        let echo_energy = |key, hz: f64, repeat: usize| {
            let effect = settings(&[
                (key, 1000.),
                ("time_ms", 100.),
                ("blend", 1.),
                ("feedback", 0.8),
            ]);
            let mut samples = vec![[0.; 2]; 16_000];
            for (i, s) in samples[..2400].iter_mut().enumerate() {
                s[0] = (std::f64::consts::TAU * hz * i as f64 / f64::from(rate)).sin() as f32;
            }
            Delay::new(&effect, rate, false).process(&mut samples);
            let start = repeat * 4800 + 600;
            samples[start..start + 1200]
                .iter()
                .map(|s| f64::from(s[0]).powi(2))
                .sum::<f64>()
        };
        for (key, stop, pass) in [("hp_freq", 100., 4000.), ("lp_freq", 4000., 100.)] {
            assert!(echo_energy(key, pass, 1) > 550.);
            assert!(echo_energy(key, pass, 2) > 350.);
            assert!(echo_energy(key, stop, 1) < 4.);
            assert!(echo_energy(key, stop, 2) < echo_energy(key, stop, 1) * 0.02);
        }
    }

    #[test]
    fn feedback_stays_finite_and_decays_at_sample_rate_limits() {
        for rate in [8000, 44_100, 192_000] {
            for (hp, lp) in [
                (0., 0.),
                (2000., 20000.),
                (f64::MIN_POSITIVE, 450.),
                (100., f64::MIN_POSITIVE),
            ] {
                let effect = settings(&[
                    ("time_ms", 1.2),
                    ("feedback", 0.92),
                    ("blend", 1.),
                    ("ping_pong", 1.),
                    ("hp_freq", hp),
                    ("lp_freq", lp),
                ]);
                let mut impulse = vec![[0.; 2]; rate as usize];
                impulse[0][0] = 1.;
                Delay::new(&effect, rate, false).process(&mut impulse);
                let energy = |samples: &[[f32; 2]]| {
                    samples
                        .iter()
                        .flatten()
                        .map(|&x| f64::from(x).powi(2))
                        .sum::<f64>()
                };
                let (early, late) = impulse.split_at(rate as usize / 2);
                assert!(energy(&impulse) < 7., "rate={rate} hp={hp} lp={lp}");
                assert!(
                    energy(late) < energy(early) * 0.1,
                    "rate={rate} hp={hp} lp={lp}"
                );
            }
        }
    }
}
