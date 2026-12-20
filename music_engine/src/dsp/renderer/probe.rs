use super::*;

const PROBE_RATE: u32 = 48_000;
const PROBE_HOLD: usize = 24_000;

#[derive(serde::Serialize)]
pub struct ProbeMetrics {
    rms_dbfs: Option<f64>,
    k_weighted_lufs: Option<f64>,
    spectral_centroid_hz: Option<f64>,
    spectrum_bands: Option<SpectrumBands>,
}

#[derive(serde::Serialize)]
struct SpectrumBands {
    sub: f64,
    low: f64,
    low_mid: f64,
    mid: f64,
    presence: f64,
    air: f64,
}

pub struct NoteProbe {
    pub peak: f32,
    pub metrics: Option<ProbeMetrics>,
}

/// Probe the dry, isolated renderer at a fixed rate with a 500 ms hold and tail.
pub fn isolated_note_probe(
    resolved: ResolvedSound,
    pitch: u8,
    velocity: u8,
    channel: Option<u8>,
) -> Res<NoteProbe> {
    let mut hold = Vec::with_capacity(PROBE_HOLD);
    let peak = render_isolated_note(resolved, pitch, velocity, channel, &mut hold)?;
    Ok(NoteProbe {
        peak,
        metrics: (peak > 0.).then(|| probe_metrics(&hold)),
    })
}

fn render_isolated_note(
    resolved: ResolvedSound,
    pitch: u8,
    velocity: u8,
    channel: Option<u8>,
    hold: &mut Vec<[f32; 2]>,
) -> Res<f32> {
    const FRAMES: usize = 2 * PROBE_HOLD;
    let mut budget = RenderBudget::default();
    let (mut synth, events, _font) = match resolved {
        ResolvedSound::Sf2 {
            binding,
            file,
            bank,
            program,
            ..
        } => {
            let events = probe_events(
                channel.unwrap_or(binding.midi_channel),
                pitch,
                velocity,
                PROBE_HOLD,
            );
            let font = sf2::load(file, &mut budget)?;
            let Asset::Sf2(data) = &font.asset else {
                unreachable!()
            };
            let synth = sf2::synth(data, PROBE_RATE, bank, program, binding.midi_channel)?;
            (TrackSynth::Sf2(Box::new(synth)), events, Some(font))
        }
        ResolvedSound::Sampler {
            binding,
            instrument,
            ..
        } => {
            let events = probe_events(
                channel.unwrap_or(binding.midi_channel),
                pitch,
                velocity,
                PROBE_HOLD,
            );
            let synth = SamplerSynth::prepare(
                instrument,
                PROBE_RATE,
                &events,
                FRAMES,
                &mut 0,
                MAX_RENDER_WORK,
                &mut budget,
            )?;
            (TrackSynth::Sampler(Box::new(synth)), events, None)
        }
    };
    let mut peak: f32 = 0.;
    let mut block = [[0.; 2]; CHUNK_FRAMES];
    for (index, (_, _, event)) in events.into_iter().enumerate() {
        synth.send_event(event)?;
        let span = if index == 0 {
            PROBE_HOLD
        } else {
            FRAMES - PROBE_HOLD
        };
        for pos in (0..span).step_by(CHUNK_FRAMES) {
            let frames = &mut block[..CHUNK_FRAMES.min(span - pos)];
            synth.write(frames);
            audio_io::validate_samples(frames)?;
            if index == 0 {
                hold.extend_from_slice(frames);
            }
            for sample in frames.iter().flatten() {
                peak = peak.max(sample.abs());
            }
        }
    }
    Ok(peak)
}

fn probe_metrics(hold: &[[f32; 2]]) -> ProbeMetrics {
    // BS.1770-4 48 kHz pre-filter (shelf) and RLB high-pass, in processing order.
    const K_WEIGHT: [([f64; 3], [f64; 2]); 2] = [
        (
            [1.53512485958697, -2.69169618940638, 1.19839281085285],
            [-1.69065929318241, 0.73248077421585],
        ),
        ([1., -2., 1.], [-1.99004745483398, 0.99007225036621]),
    ];
    let mut state = [[[0.; 2]; 2]; 2];
    let mut square_sum = 0.;
    let mut weighted_sum = 0.;
    for frame in hold {
        for (&sample, stages) in frame.iter().zip(&mut state) {
            let mut x = f64::from(sample);
            square_sum += x * x;
            for ((b, a), z) in K_WEIGHT.iter().zip(stages) {
                let y = b[0] * x + z[0];
                z[0] = b[1] * x - a[0] * y + z[1];
                z[1] = b[2] * x - a[1] * y;
                x = y;
            }
            weighted_sum += x * x;
        }
    }
    let db = |energy: f64, offset: f64| {
        (energy.is_finite() && energy > 0.).then(|| offset + 10. * energy.log10())
    };
    let (spectral_centroid_hz, spectrum_bands) = probe_spectrum(hold);
    ProbeMetrics {
        rms_dbfs: db(square_sum / (2 * hold.len()) as f64, 0.),
        k_weighted_lufs: db(weighted_sum / hold.len() as f64, -0.691),
        spectral_centroid_hz,
        spectrum_bands,
    }
}

fn probe_spectrum(hold: &[[f32; 2]]) -> (Option<f64>, Option<SpectrumBands>) {
    use rustfft::{num_complex::Complex64, Fft, FftPlanner};
    const N: usize = 4096;
    const HOP: usize = N / 2;
    const EDGES: [f64; 7] = [20., 80., 250., 800., 2000., 6000., 20000.];
    static FFT: OnceLock<Arc<dyn Fft<f64>>> = OnceLock::new();
    let fft = FFT.get_or_init(|| FftPlanner::new().plan_fft_forward(N));
    let window: [f64; N] =
        std::array::from_fn(|i| 0.5 - 0.5 * (std::f64::consts::TAU * i as f64 / N as f64).cos());
    let mut bins = vec![Complex64::default(); N];
    let mut scratch = vec![Complex64::default(); fft.get_inplace_scratch_len()];
    let mut powers = [0.; N / 2];
    // Center each Hann frame on the hop grid and zero-pad outside the hold.
    for center in (0..=hold.len().div_ceil(HOP) * HOP).step_by(HOP) {
        for channel in 0..2 {
            for (i, (bin, &weight)) in bins.iter_mut().zip(&window).enumerate() {
                let sample = (center + i).checked_sub(HOP).and_then(|j| hold.get(j));
                *bin = Complex64::new(sample.map_or(0., |s| f64::from(s[channel])) * weight, 0.);
            }
            fft.process_with_scratch(&mut bins, &mut scratch);
            for (power, bin) in powers.iter_mut().zip(&bins) {
                *power += bin.norm_sqr();
            }
        }
    }

    let mut bands = [0.; 6];
    let mut moment = 0.;
    for (i, power) in powers.into_iter().enumerate() {
        let hz = i as f64 * f64::from(PROBE_RATE) / N as f64;
        if let Some(band) = EDGES
            .windows(2)
            .position(|edge| (edge[0]..edge[1]).contains(&hz))
        {
            bands[band] += power;
            moment += hz * power;
        }
    }
    let total: f64 = bands.iter().sum();
    if total <= 0. || !total.is_finite() {
        return (None, None);
    }
    let [sub, low, low_mid, mid, presence, air] =
        bands.map(|power| (power / total * 10_000.).round() / 10_000.);
    (
        Some(moment / total),
        Some(SpectrumBands {
            sub,
            low,
            low_mid,
            mid,
            presence,
            air,
        }),
    )
}

fn probe_events(channel: u8, key: u8, vel: u8, hold: usize) -> [Event; 2] {
    [
        (0, 2, MidiEvent::NoteOn { channel, key, vel }),
        (hold, 0, MidiEvent::NoteOff { channel, key }),
    ]
}

#[cfg(test)]
mod probe_tests {
    use super::*;

    fn tone(hz: f64) -> Vec<[f32; 2]> {
        (0..PROBE_HOLD)
            .map(|i| {
                let x = (std::f64::consts::TAU * hz * i as f64 / f64::from(PROBE_RATE)).sin()
                    as f32
                    * 0.25;
                [x, -x]
            })
            .collect()
    }

    #[test]
    fn probe_measures_channel_power_and_k_weighting() {
        let low = probe_metrics(&tone(100.));
        let high = probe_metrics(&tone(3000.));
        let expected_rms_db = 20. * (0.25 / std::f64::consts::SQRT_2).log10();
        for metrics in [&low, &high] {
            assert!((metrics.rms_dbfs.unwrap() - expected_rms_db).abs() < 0.001);
        }
        assert!((high.k_weighted_lufs.unwrap() - low.k_weighted_lufs.unwrap()) > 3.);
        assert!((high.k_weighted_lufs.unwrap() + 9.).abs() < 1.);
        let silent = probe_metrics(&vec![[0.; 2]; PROBE_HOLD]);
        assert!(silent.rms_dbfs.is_none());
        assert!(silent.k_weighted_lufs.is_none());
        assert!(silent.spectral_centroid_hz.is_none());
        assert!(silent.spectrum_bands.is_none());
    }

    #[test]
    fn probe_assigns_power_to_all_six_bands() {
        for (index, hz) in [50., 150., 500., 1250., 3600., 10000.]
            .into_iter()
            .enumerate()
        {
            let metrics = probe_metrics(&tone(hz));
            let bands = metrics.spectrum_bands.unwrap();
            let ratios = [
                bands.sub,
                bands.low,
                bands.low_mid,
                bands.mid,
                bands.presence,
                bands.air,
            ];
            assert!(ratios[index] > 0.96, "{hz}: {ratios:?}");
            assert!((ratios.iter().sum::<f64>() - 1.).abs() < 0.0004);
            assert!((metrics.spectral_centroid_hz.unwrap() - hz).abs() < 4.);
        }
    }
}
