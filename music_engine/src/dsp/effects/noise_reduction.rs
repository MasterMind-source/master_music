//! Stereo-linked Ephraim–Malah MMSE-STSA. Keep one instance per insert across
//! render blocks. Feed one window of zeros to drain the delayed program audio.
use super::finite_sample;
use crate::model::{err, Res};
use rustfft::{num_complex::Complex64, Fft, FftPlanner};
use serde::{de, Deserialize, Serialize};
use std::{f64::consts::PI, fmt, sync::Arc};

/// (name, inclusive minimum, inclusive maximum, default). The chain owns enable.
pub const SPECS: [(&str, f64, f64, f64); 4] = [
    ("reduction_db", 0., 24., 12.),
    ("sensitivity", 0.5, 2., 1.),
    ("smoothing", 0., 1., 0.5),
    ("mix", 0., 1., 1.),
];

#[derive(Clone, Copy, Debug)]
pub struct NoiseReductionParams {
    /// Maximum attenuation in dB.
    pub reduction_db: f64,
    /// Multiplier on the estimated noise power.
    pub sensitivity: f64,
    /// Longer gain attack and release at higher values.
    pub smoothing: f64,
    /// Wet fraction. Both endpoints have identical latency.
    pub mix: f64,
}

impl Default for NoiseReductionParams {
    fn default() -> Self {
        Self {
            reduction_db: SPECS[0].3,
            sensitivity: SPECS[1].3,
            smoothing: SPECS[2].3,
            mix: SPECS[3].3,
        }
    }
}

/// Exact PDC in stereo frames, also the FFT length N. Hop = N/4.
pub fn latency_samples(sample_rate: u32) -> usize {
    match sample_rate {
        ..=24_000 => 512,
        24_001..=48_000 => 1024,
        _ => 2048,
    }
}

pub const PROFILE_BINS: usize = 128;
pub const MAX_PROFILE_SECONDS: u32 = 10;
const MIN_POWER: f64 = 1e-20;

// Keep low harmonics and mains hum at full resolution. Pool higher bins
// linearly, including Nyquist in the final band.
fn band(k: usize, n: usize) -> usize {
    if k < 32 {
        k
    } else {
        32 + (k - 32) * (PROFILE_BINS - 32) / (n / 2 + 1 - 32)
    }
}

/// Immutable, validated wire value. start_frame and frame_count refer to the
/// source decoded at the analysis (project) rate. bins hold mean FFT power.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "ProfileData")]
pub struct NoiseProfile(ProfileData);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileData {
    sample_rate: u32,
    source_sha256: String,
    start_frame: u64,
    frame_count: u32,
    #[serde(deserialize_with = "read_bins")]
    bins: Vec<f32>,
}

// Reject overlong input without first collecting an unbounded spectrum.
fn read_bins<'de, D: de::Deserializer<'de>>(d: D) -> Result<Vec<f32>, D::Error> {
    struct Bins;
    impl<'de> de::Visitor<'de> for Bins {
        type Value = Vec<f32>;

        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            write!(f, "{PROFILE_BINS} positive finite noise powers")
        }

        fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut bins = Vec::with_capacity(PROFILE_BINS);
            for i in 0..PROFILE_BINS {
                let x = seq
                    .next_element::<f32>()?
                    .ok_or_else(|| de::Error::invalid_length(i, &self))?;
                if !x.is_finite() || x <= 0. {
                    return Err(de::Error::custom("noise_profile_invalid"));
                }
                bins.push(x);
            }
            if seq.next_element::<de::IgnoredAny>()?.is_some() {
                return Err(de::Error::invalid_length(PROFILE_BINS + 1, &self));
            }
            Ok(bins)
        }
    }
    d.deserialize_seq(Bins)
}

fn validate_window(rate: u32, digest: &str, start: u64, count: usize) -> Res<()> {
    if !(8000..=192_000).contains(&rate)
        || digest.len() != 64
        || !digest
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        || !(latency_samples(rate)..=(rate * MAX_PROFILE_SECONDS) as usize).contains(&count)
        || start >= (1_u64 << 53) - count as u64
    {
        return err("noise_profile_invalid");
    }
    Ok(())
}

impl TryFrom<ProfileData> for NoiseProfile {
    type Error = String;
    fn try_from(data: ProfileData) -> Res<Self> {
        validate_window(
            data.sample_rate,
            &data.source_sha256,
            data.start_frame,
            data.frame_count as usize,
        )?;
        Ok(Self(data))
    }
}

impl NoiseProfile {
    /// Check against the independently verified media digest before use.
    pub fn validate_for(&self, sample_rate: u32, source_sha256: &str) -> Res<()> {
        if self.0.sample_rate != sample_rate || self.0.source_sha256 != source_sha256 {
            return err("noise_profile_mismatch");
        }
        Ok(())
    }
}

// Pack L + iR into a single complex transform. Applying the same real gain
// to k and N-k preserves the stereo image, including opposite-polarity audio.
struct Stft {
    forward: Arc<dyn Fft<f64>>,
    inverse: Arc<dyn Fft<f64>>,
    window: Vec<f64>,
    spectrum: Vec<Complex64>,
    scratch: Vec<Complex64>,
}

impl Stft {
    fn new(n: usize) -> Self {
        let mut planner = FftPlanner::new();
        let forward = planner.plan_fft_forward(n);
        let inverse = planner.plan_fft_inverse(n);
        let scratch_len = forward
            .get_inplace_scratch_len()
            .max(inverse.get_inplace_scratch_len());
        Self {
            forward,
            inverse,
            // Periodic sqrt-Hann. Four shifted window products sum to two.
            window: (0..n).map(|i| (PI * i as f64 / n as f64).sin()).collect(),
            spectrum: vec![Complex64::default(); n],
            scratch: vec![Complex64::default(); scratch_len],
        }
    }

    fn analyze(&mut self, frames: &[[f32; 2]], oldest: usize) {
        let (head, tail) = frames.split_at(oldest);
        for ((z, w), &[l, r]) in self
            .spectrum
            .iter_mut()
            .zip(&self.window)
            .zip(tail.iter().chain(head))
        {
            *z = Complex64::new(l as f64 * w, r as f64 * w);
        }
        self.forward
            .process_with_scratch(&mut self.spectrum, &mut self.scratch);
    }

    fn power(&self, k: usize) -> f64 {
        let mirror = (self.spectrum.len() - k) % self.spectrum.len();
        (self.spectrum[k].norm_sqr() + self.spectrum[mirror].norm_sqr()) * 0.25
    }
}

/// Learn from a selected quiet window of N frames through 10 seconds.
/// The caller supplies the SHA-256 of the entire source, not the PCM slice.
pub fn analyze_noise_profile(
    samples: &[[f32; 2]],
    sample_rate: u32,
    source_sha256: &str,
    start_frame: u64,
) -> Res<NoiseProfile> {
    validate_window(sample_rate, source_sha256, start_frame, samples.len())?;
    if samples.iter().flatten().any(|x| !x.is_finite()) {
        return err("non_finite_audio");
    }
    let n = latency_samples(sample_rate);
    let mut stft = Stft::new(n);
    let mut sums = [0.; PROFILE_BINS];
    let mut counts = [0usize; PROFILE_BINS];
    let last = samples.len() - n;
    // Include the exact end of the selection even for non-hop-aligned lengths.
    for start in (0..last).step_by(n / 4).chain([last]) {
        stft.analyze(&samples[start..start + n], 0);
        for k in 0..=n / 2 {
            let b = band(k, n);
            sums[b] += stft.power(k);
            counts[b] += 1;
        }
    }
    let bins = sums
        .into_iter()
        .zip(counts)
        .map(|(sum, count)| (sum / count as f64).clamp(MIN_POWER, f32::MAX as f64) as f32)
        .collect();
    Ok(NoiseProfile(ProfileData {
        sample_rate,
        source_sha256: source_sha256.into(),
        start_frame,
        frame_count: samples.len() as u32,
        bins,
    }))
}

/// Ephraim–Malah amplitude gain, with v = gamma * xi / (1 + xi).
fn mmse_stsa(xi: f64, gamma: f64) -> f64 {
    let wiener = xi / (1. + xi);
    let v = wiener * gamma;
    if v >= 32. {
        // Combined asymptotic series of the exponentially scaled I0 and I1.
        // Avoid forming either exp(-v/2) or an exponentially growing Bessel.
        let t = 1. / v;
        return (wiener * (1. + t * (0.25 + t * (1. / 32. + t * 3. / 128.)))).min(1.);
    }
    // Positive series on [0, 16) for I0(z) and I1(z), z = v/2.
    let z = v * 0.5;
    let mut term = 1.;
    let mut i0 = 1.;
    let mut i1 = z * 0.5;
    for j in 1..=40 {
        let j = j as f64;
        term *= (z * 0.5 / j).powi(2);
        i0 += term;
        i1 += term * z * 0.5 / (j + 1.);
        if term <= i0 * f64::EPSILON {
            break;
        }
    }
    (0.5 * (PI * wiener / gamma).sqrt() * (-z).exp() * ((1. + v) * i0 + v * i1)).min(1.)
}

#[derive(Default)]
struct Bin {
    noise: f64,
    smoothed: f64,
    minimum: f64,
    previous_min: f64,
    observations: u8,
    clean_power: f64,
    gain: f64,
}

impl Bin {
    // Bootstrap with eight observed frames, then track minima of smoothed
    // power over two adjacent half-second windows. Ignore padded silence.
    fn adapt(&mut self, power: f64, rotate: bool) {
        if power <= MIN_POWER {
            return;
        }
        if self.observations < 8 {
            self.observations += 1;
            self.noise += (power - self.noise) / f64::from(self.observations);
            self.smoothed = self.noise;
            self.minimum = self.noise;
            self.previous_min = self.noise;
            return;
        }
        self.smoothed += 0.1 * (power - self.smoothed);
        if rotate {
            self.previous_min = self.minimum;
            self.minimum = self.smoothed;
        }
        self.minimum = self.minimum.min(self.smoothed);
        // Compensate for the downward bias of the running minimum.
        let estimate = 1.5 * self.minimum.min(self.previous_min);
        self.noise += 0.1 * (estimate - self.noise);
    }
}

pub struct NoiseReduction {
    stft: Stft,
    input: Vec<[f32; 2]>,
    ola: Vec<Complex64>,
    pos: usize,
    primed: bool,
    bins: Vec<Bin>,
    adaptive: bool,
    min_period: usize,
    min_age: usize,
    floor: f64,
    sensitivity: f64,
    opening: f64,
    closing: f64,
    mix: f64,
}

impl NoiseReduction {
    /// None selects adaptive estimation. Some pairs the learned profile with
    /// the current source's independently obtained SHA-256.
    pub fn new(
        sample_rate: u32,
        params: NoiseReductionParams,
        profile: Option<(&NoiseProfile, &str)>,
    ) -> Res<Self> {
        let NoiseReductionParams {
            reduction_db,
            sensitivity,
            smoothing,
            mix,
        } = params;
        if !(8000..=192_000).contains(&sample_rate) {
            return err("invalid_sample_rate");
        }
        for (x, (_, lo, hi, _)) in [reduction_db, sensitivity, smoothing, mix]
            .into_iter()
            .zip(SPECS)
        {
            if !(lo..=hi).contains(&x) {
                return err("effect_parameter_range");
            }
        }
        if let Some((profile, digest)) = profile {
            profile.validate_for(sample_rate, digest)?;
        }
        let n = latency_samples(sample_rate);
        let hop_seconds = (n / 4) as f64 / sample_rate as f64;
        let floor = 10f64.powf(-reduction_db / 20.);
        let bins = (0..=n / 2)
            .map(|k| Bin {
                noise: profile.map_or(0., |(p, _)| p.0.bins[band(k, n)] as f64),
                gain: floor,
                ..Bin::default()
            })
            .collect();
        Ok(Self {
            stft: Stft::new(n),
            input: vec![[0.; 2]; n],
            ola: vec![Complex64::default(); n],
            pos: 0,
            primed: false,
            bins,
            adaptive: profile.is_none(),
            min_period: (0.5 / hop_seconds).round() as usize,
            min_age: 0,
            floor,
            sensitivity,
            opening: 1. - (-hop_seconds / (0.001 + smoothing * 0.006)).exp(),
            closing: 1. - (-hop_seconds / (0.005 + smoothing * 0.040)).exp(),
            mix,
        })
    }

    pub fn latency_samples(&self) -> usize {
        self.input.len()
    }

    pub fn process(&mut self, samples: &mut [[f32; 2]]) {
        let n = self.input.len();
        for frame in samples {
            // Read before overwrite. Input and overlap-add rings share the
            // same time origin, exactly N frames behind the incoming sample.
            let input = frame.map(|x| if x.is_normal() { x } else { 0. });
            let dry = std::mem::replace(&mut self.input[self.pos], input);
            let wet = std::mem::take(&mut self.ola[self.pos]);
            if self.primed {
                *frame = std::array::from_fn(|ch| {
                    let x = dry[ch] as f64;
                    let y = if ch == 0 { wet.re } else { wet.im };
                    finite_sample(x + self.mix * (y - x), true)
                });
            } else {
                *frame = [0.; 2];
            }
            self.pos = (self.pos + 1) % n;
            self.primed |= self.pos == 0;
            if self.pos.is_multiple_of(n / 4) {
                self.process_hop();
            }
        }
    }

    fn process_hop(&mut self) {
        let n = self.input.len();
        self.stft.analyze(&self.input, self.pos);
        self.min_age = (self.min_age + 1) % self.min_period;
        for (k, bin) in self.bins.iter_mut().enumerate() {
            let power = self.stft.power(k);
            if self.adaptive && self.primed {
                bin.adapt(power, self.min_age == 0);
            }
            let noise = (bin.noise * self.sensitivity).max(MIN_POWER);
            let gamma = (power / noise).clamp(1e-12, 1e12);
            // Decision-directed prior uses the previous *estimated* clean
            // power, before user floor and smoothing can feed back as speech.
            let xi = 0.98 * (bin.clean_power / noise).min(1e12) + 0.02 * (gamma - 1.).max(0.);
            let gain = mmse_stsa(xi, gamma);
            bin.clean_power = (gain * gain * power).max(MIN_POWER * 1e-12);
            let target = gain.max(self.floor);
            let speed = if target > bin.gain {
                self.opening
            } else {
                self.closing
            };
            bin.gain += speed * (target - bin.gain);
            self.stft.spectrum[k] *= bin.gain;
            if k != 0 && k != n / 2 {
                self.stft.spectrum[n - k] *= bin.gain;
            }
        }
        self.stft
            .inverse
            .process_with_scratch(&mut self.stft.spectrum, &mut self.stft.scratch);
        // Inverse FFT is unnormalized. Divide by N and the COLA sum of two.
        for (i, (z, w)) in self.stft.spectrum.iter().zip(&self.stft.window).enumerate() {
            self.ola[(self.pos + i) % n] += z * (w * 0.5 / n as f64);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const RATE: u32 = 48_000;
    const SHA: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    // Voss-McCartney pink noise with independent left/right update values.
    fn room(frames: usize) -> Vec<[f32; 2]> {
        let mut seed = 12345u32;
        let mut white = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            seed as i32 as f32 / i32::MAX as f32
        };
        let mut octaves = [[0.; 2]; 9];
        (1..=frames)
            .map(|i| {
                let row = i.trailing_zeros() as usize;
                if row < octaves.len() {
                    octaves[row] = [white(), white()];
                }
                std::array::from_fn(|c| {
                    0.003 * (white() + octaves.iter().map(|pair| pair[c]).sum::<f32>())
                })
            })
            .collect()
    }

    fn vocal(i: usize) -> f32 {
        let phase = 2. * PI * 220. * i as f64 / RATE as f64;
        (0.15 * phase.sin() + 0.08 * (2. * phase).sin() + 0.04 * (5. * phase).sin()) as f32
    }

    fn energy(samples: &[[f32; 2]]) -> f64 {
        samples.iter().flatten().map(|&x| (x as f64).powi(2)).sum()
    }

    fn flatness(samples: &[[f32; 2]]) -> f64 {
        let mut stft = Stft::new(1024);
        let (windows, _) = samples.as_chunks::<1024>();
        windows
            .iter()
            .map(|window| {
                stft.analyze(window, 0);
                let mut log_sum = 0.;
                let mut sum = 0.;
                for k in 1..=512 {
                    let p = stft.power(k).max(MIN_POWER);
                    log_sum += p.ln();
                    sum += p;
                }
                (log_sum / 512.).exp() / (sum / 512.)
            })
            .sum::<f64>()
            / windows.len() as f64
    }

    #[test]
    fn l1_cleanup_noise_deess_reduces_room_preserves_harmonics() {
        let mut audio = room(120_000);
        let profile = analyze_noise_profile(&audio[..24_000], RATE, SHA, 0).unwrap();
        for (i, frame) in audio.iter_mut().enumerate().take(84_000).skip(48_000) {
            *frame = frame.map(|x| x + vocal(i));
        }
        let mut fx = NoiseReduction::new(RATE, Default::default(), Some((&profile, SHA))).unwrap();
        let mut rendered = audio.clone();
        for block in rendered.chunks_mut(8192) {
            fx.process(block);
        }
        assert!(rendered.iter().flatten().all(|x| x.is_finite()));
        let out = &rendered[fx.latency_samples()..];
        for range in [28_000..46_000, 91_000..117_000] {
            let before = &audio[range.clone()];
            let after = &out[range];
            let db = 10. * (energy(before) / energy(after)).log10();
            assert!(db >= 6., "noise reduction {db} dB");
            let ratio = flatness(after) / flatness(before);
            assert!(ratio >= 0.75, "relative spectral flatness {ratio}");
        }
        let snr = |frames: &[[f32; 2]]| {
            let mut signal = 0.;
            let mut residual = 0.;
            for (i, &frame) in frames[..81_000].iter().enumerate().skip(51_000) {
                let clean = vocal(i) as f64;
                signal += 2. * clean.powi(2);
                for x in frame {
                    residual += (x as f64 - clean).powi(2);
                }
            }
            10. * (signal / residual).log10()
        };
        let improvement = snr(out) - snr(&audio);
        assert!(improvement >= 0., "harmonic SNR change {improvement} dB");
    }

    fn render(
        input: &[[f32; 2]],
        rate: u32,
        params: NoiseReductionParams,
        block: usize,
    ) -> Vec<[f32; 2]> {
        let mut fx = NoiseReduction::new(rate, params, None).unwrap();
        let mut out = input.to_vec();
        out.resize(input.len() + fx.latency_samples(), [0.; 2]);
        for frames in out.chunks_mut(block) {
            fx.process(frames);
        }
        out
    }

    #[test]
    fn adaptive_stream_is_identical_across_8192_and_1000_frame_boundaries() {
        let mut input = room(66_013);
        for (i, frame) in input.iter_mut().enumerate().skip(38_000) {
            frame[0] += vocal(i);
            frame[1] -= vocal(i);
        }
        let whole = render(&input, RATE, Default::default(), usize::MAX);
        assert!(whole.iter().flatten().all(|x| x.is_finite()));
        let aligned = &whole[latency_samples(RATE)..];
        assert!(energy(&aligned[24_000..36_000]) < 0.5 * energy(&input[24_000..36_000]));
        for block in [8192, 1000] {
            let split = render(&input, RATE, Default::default(), block);
            assert!(whole == split, "discontinuity with {block} frame chunks");
        }
    }

    #[test]
    fn dry_and_unity_wet_reconstruct_at_exact_latency_including_edges() {
        let mut input = room(17_123);
        input[0] = [0.8, -0.9];
        input[8192] = [-0.7, 0.25];
        *input.last_mut().unwrap() = [0.1, 0.6];
        for (rate, delay) in [(8000, 512), (44_100, 1024), (48_000, 1024), (192_000, 2048)] {
            assert_eq!(latency_samples(rate), delay);
            for params in [
                NoiseReductionParams {
                    mix: 0.,
                    ..Default::default()
                },
                NoiseReductionParams {
                    reduction_db: 0.,
                    ..Default::default()
                },
            ] {
                let out = render(&input, rate, params, 1000);
                assert!(out[..delay].iter().all(|x| *x == [0.; 2]));
                let error = input
                    .iter()
                    .flatten()
                    .zip(out[delay..].iter().flatten())
                    .map(|(a, b)| (a - b).abs())
                    .fold(0f32, f32::max);
                assert!(error < 1e-5, "rate {rate}, error {error}");
            }
        }
    }

    #[test]
    fn bounded_profile_roundtrip_rejects_malformed_and_stale_data() {
        let input = room(4097);
        let p = analyze_noise_profile(&input, RATE, SHA, 42).unwrap();
        let bytes = serde_json::to_vec(&p).unwrap();
        assert!(bytes.len() < 3072);
        let restored: NoiseProfile = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(p, restored);
        assert!(restored.validate_for(RATE, SHA).is_ok());
        assert!(restored.validate_for(44_100, SHA).is_err());
        let other = "a".repeat(64);
        assert!(NoiseReduction::new(RATE, Default::default(), Some((&p, &other))).is_err());
        let wire = json!(p);
        assert_eq!(wire["bins"].as_array().unwrap().len(), PROFILE_BINS);
        assert_eq!(wire["start_frame"], 42);
        assert_eq!(wire["frame_count"], input.len());
        for (field, invalid) in [
            ("bins", json!(vec![1.; PROFILE_BINS + 1])),
            ("bins", json!(vec![1.; PROFILE_BINS - 1])),
            ("bins", json!(vec![0.; PROFILE_BINS])),
            ("source_sha256", json!("g".repeat(64))),
            ("start_frame", json!(u64::MAX)),
            ("frame_count", json!(RATE * MAX_PROFILE_SECONDS + 1)),
            ("unknown", json!(1)),
        ] {
            let mut bad = wire.clone();
            bad[field] = invalid;
            assert!(
                serde_json::from_value::<NoiseProfile>(bad).is_err(),
                "{field}"
            );
        }
        assert!(analyze_noise_profile(&input[..100], RATE, SHA, 0).is_err());
        assert!(analyze_noise_profile(&input, RATE, "bad", 0).is_err());
        assert!(analyze_noise_profile(&vec![[0.; 2]; 80_001], 8000, SHA, 0).is_err());
    }

    #[test]
    fn silence_extremes_and_invalid_inputs_remain_safe() {
        let mut input = vec![[0.; 2]; 8192];
        let profile = analyze_noise_profile(&input, RATE, SHA, 0).unwrap();
        assert!(profile.0.bins.iter().all(|&x| x.is_finite() && x > 0.));
        input[0] = [f32::MAX, f32::MIN];
        input[1] = [f32::NAN, f32::INFINITY];
        assert!(analyze_noise_profile(&input, RATE, SHA, 0).is_err());
        let mut fx = NoiseReduction::new(RATE, Default::default(), Some((&profile, SHA))).unwrap();
        fx.process(&mut input);
        assert!(input.iter().flatten().all(|x| x.is_finite()));
        assert!(input[4096..].iter().all(|x| *x == [0.; 2]));
        let invalid = NoiseReductionParams {
            sensitivity: f64::NAN,
            ..Default::default()
        };
        assert!(NoiseReduction::new(RATE, invalid, None).is_err());
    }
}
