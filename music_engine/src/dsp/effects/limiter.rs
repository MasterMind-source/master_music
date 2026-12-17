use super::Effect;
use std::collections::VecDeque;

pub(super) struct Limiter {
    pub(super) gr: super::GainReduction,
    detector: Option<crate::dsp::meter::Peak>,
    drive: f64,
    ceiling: f64,
    release: f64,
    delay: Vec<[f64; 2]>,
    gains: Vec<f64>,
    gain_sum: f64,
    minimums: VecDeque<(usize, f64)>,
    frame: usize,
    gain: f64,
}

pub(super) fn heap_bytes(rate: u32) -> usize {
    let n = (rate as f64 * 0.0025).round() as usize;
    n * size_of::<[f64; 2]>() + (n + 1) * (size_of::<f64>() + size_of::<(usize, f64)>())
}
impl Limiter {
    pub(super) fn new(effect: &Effect, rate: u32) -> Self {
        let p = &effect.parameters;
        let delay = (rate as f64 * 0.0025).round() as usize;
        let ceiling = 10f64.powf(p["ceiling_db"] / 20.);
        let rounded = ceiling as f32;
        // Float WAVs count full-scale samples as clipped, including at 0 dBFS.
        let safe_ceiling = if f64::from(rounded) >= ceiling {
            f32::from_bits(rounded.to_bits() - 1)
        } else {
            rounded
        };
        Self {
            gr: super::GainReduction::default(),
            detector: None,
            drive: 10f64.powf(p["drive_db"] / 20.),
            ceiling: f64::from(safe_ceiling),
            release: (-1. / (p["release_ms"] * 0.001 * rate as f64)).exp(),
            delay: vec![[0.; 2]; delay],
            gains: vec![1.; delay + 1],
            gain_sum: (delay + 1) as f64,
            minimums: VecDeque::with_capacity(delay + 1),
            frame: 0,
            gain: 1.,
        }
    }

    pub(super) fn true_peak(mut self, rate: u32) -> Self {
        self.detector = Some(crate::dsp::meter::Peak::new(rate));
        self
    }
    pub(super) fn process(&mut self, samples: &mut [[f32; 2]]) {
        let lookahead = self.delay.len();
        let knee_width = self.ceiling * 0.001;
        let knee = self.ceiling - knee_width;
        for sample in samples {
            let input = sample.map(|x| f64::from(x) * self.drive);
            let (input, peak) = if let Some(d) = &mut self.detector {
                d.step(input)
            } else {
                (input, input[0].abs().max(input[1].abs()))
            };
            let required = self.ceiling / peak.max(self.ceiling);
            let oldest = self.frame.saturating_sub(lookahead);
            if self.minimums.front().is_some_and(|&(at, _)| at < oldest) {
                self.minimums.pop_front();
            }
            while self.minimums.back().is_some_and(|&(_, g)| g >= required) {
                self.minimums.pop_back();
            }
            self.minimums.push_back((self.frame, required));

            // Average the running minimum over the lookahead window to ramp
            // into gain reduction. When a frame exits the delay, that frame
            // has been included in every minimum in the average.
            let slot = self.frame % self.gains.len();
            let minimum = self.minimums[0].1;
            self.gain_sum += minimum - self.gains[slot];
            self.gains[slot] = minimum;
            let target = (self.gain_sum / self.gains.len() as f64).clamp(0., 1.);
            let released = target + (self.gain - target) * self.release;
            self.gain = target.min(released);

            let delayed = std::mem::replace(&mut self.delay[self.frame % lookahead], input);
            let mut output = delayed.map(|x| x * self.gain);
            let peak = output[0].abs().max(output[1].abs());
            let mut applied = self.gain;
            if peak > knee {
                // A narrow soft knee preserves the stereo image and bounds
                // rounding error at the ceiling.
                let over = peak - knee;
                let safe_peak = knee + knee_width * (over / (over + knee_width));
                let scale = safe_peak / peak;
                output = output.map(|x| x * scale);
                applied *= scale;
            }
            if self.gr.window.contains(&self.frame) && applied < 1. {
                self.gr.add(-20. * applied.max(f64::MIN_POSITIVE).log10());
            }
            *sample = output.map(|x| x.clamp(-self.ceiling, self.ceiling) as f32);
            self.frame += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lookahead_links_stereo_and_preserves_state_across_blocks() {
        let mut effect = Effect::new("limiter").unwrap();
        effect.set("drive_db", 12.).unwrap();
        effect.set("ceiling_db", 0.).unwrap();
        let mut limiter = Limiter::new(&effect, 48_000);
        let delay = limiter.delay.len();
        let transient = 8191;
        let mut input = vec![[0.05, -0.025]; 16_384];
        input[transient] = [10f32.powf(-3. / 20.), 0.05];
        let mut blocks = input.clone();
        for block in blocks.chunks_mut(8192) {
            limiter.process(block);
        }
        limiter = Limiter::new(&effect, 48_000);
        limiter.process(&mut input);
        assert_eq!(input, blocks);
        assert!(input
            .iter()
            .flatten()
            .all(|x| x.is_finite() && x.abs() < 1.));
        assert!(input[..delay].iter().all(|s| *s == [0.; 2]));
        assert!(input[transient + delay][0] > 0.999);
        assert!(input[transient + delay][1] < 0.09);
        for i in (transient..transient + delay - 1).step_by(8) {
            assert!(input[i][0] > input[i + 1][0]);
            assert_eq!(input[i][1], -input[i][0] / 2.);
        }
        assert!(input[transient + delay + 1000][0] > input[transient + delay + 1][0]);
    }
}
