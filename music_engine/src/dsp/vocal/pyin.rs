use super::{cache::CancelToken, finite, PitchConfig, PitchFrame, PitchTrack};

#[derive(Clone, Copy)]
struct State {
    hz: f32,
    cost: f32,
    previous: usize,
}

// Integral from x to 1 of Beta(2,18). Integrating exactly avoids threshold bins.
fn survival(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    (1.0 - x).powi(18) * (1.0 + 18.0 * x)
}

fn hypotheses(
    signal: &[f32],
    center: usize,
    rate: f32,
    config: PitchConfig,
    cmndf: &mut [f32],
) -> Vec<State> {
    let mut states = Vec::with_capacity(5);
    let max_lag = cmndf.len() - 1;
    let width = max_lag.min(signal.len() - max_lag);
    let start = center
        .saturating_sub(width / 2)
        .clamp(max_lag / 2, signal.len() - width - max_lag.div_ceil(2));
    let mut total = 0.0;
    cmndf[0] = 1.0;
    // Center each pair about the same instant even as lag changes.
    for (lag, value) in cmndf.iter_mut().enumerate().skip(1) {
        let left = start - lag / 2;
        let a = &signal[left..left + width];
        let b = &signal[left + lag..left + lag + width];
        let mut diff = 0.0;
        for i in 0..width {
            let d = a[i] - b[i];
            diff += d * d;
        }
        total += diff;
        *value = if total > 0.0 {
            diff * lag as f32 / total
        } else {
            1.0
        };
    }

    // Each threshold votes for the first trough below it. A deeper later
    // trough receives only the as-yet unassigned mass. The rest votes dry.
    let mut assigned = 0.0;
    let min_lag = (rate / config.fmax_hz).floor() as usize;
    for lag in min_lag..max_lag {
        let (a, b, c) = (cmndf[lag - 1], cmndf[lag], cmndf[lag + 1]);
        if b >= a || b > c {
            continue;
        }
        let delta = 0.5 * (a - c) / ((a - b) + (c - b));
        let refined = lag as f32 + delta;
        if refined < rate / config.fmax_hz - 0.5 || refined > rate / config.fmin_hz + 0.5 {
            continue;
        }
        let probability = survival(b + 0.25 * (c - a) * delta);
        let mass = probability - assigned;
        if mass > 0.0001 {
            states.push(State {
                hz: (rate / refined).clamp(config.fmin_hz, config.fmax_hz),
                cost: -mass.ln(),
                previous: 0,
            });
            assigned = probability;
        }
    }
    states.push(State {
        hz: 0.0,
        cost: -(1.0 - assigned).max(1e-6).ln(),
        previous: 0,
    });
    states
}

fn transition(a: f32, b: f32) -> f32 {
    if a == 0.0 || b == 0.0 {
        return if a == b { 0.0 } else { 2.5 };
    }
    let jump = (12.0 * (a / b).log2()).abs();
    0.4 * (jump - 0.2).clamp(0.0, 12.0) + if jump >= 10.0 { 2.5 } else { 0.0 }
}

fn decode(
    rows: &mut [Vec<State>],
    frames: &mut [PitchFrame],
    token: &CancelToken,
) -> crate::model::Res<()> {
    for i in 1..rows.len() {
        if i % 32 == 0 {
            token.check()?;
        }
        let (past, current) = rows.split_at_mut(i);
        let mut floor = f32::INFINITY;
        for candidate in &mut current[0] {
            let mut best = f32::INFINITY;
            for (j, prev) in past[i - 1].iter().enumerate() {
                let cost = prev.cost + transition(prev.hz, candidate.hz);
                if cost < best {
                    best = cost;
                    candidate.previous = j;
                }
            }
            candidate.cost += best;
            floor = floor.min(candidate.cost);
        }
        for state in &mut current[0] {
            state.cost -= floor;
        }
    }
    let Some(last) = rows.last() else {
        return Ok(());
    };
    let mut index = last
        .iter()
        .enumerate()
        .min_by(|a, b| a.1.cost.total_cmp(&b.1.cost))
        .unwrap()
        .0;
    for (row, frame) in rows.iter().zip(frames).rev() {
        frame.f0_hz = row[index].hz;
        index = row[index].previous;
    }
    token.check()
}

/// Mono pYIN. The estimator uses integer decimation with a box low-pass,
/// retaining the exact fractional analysis rate. Hop boundaries, gate and RMS
/// always use native samples, including the last partial hop.
pub fn estimate_pitch(
    mono: &[f32],
    sample_rate: u32,
    config: PitchConfig,
) -> crate::model::Res<PitchTrack> {
    estimate_pitch_cancellable(
        mono.len(),
        sample_rate,
        config,
        &CancelToken::default(),
        |range| Ok(mono[range].to_vec()),
    )
}

/// Stream PCM only. Preserve the decimation phase and correlation neighbours
/// across reads, then decode a single Viterbi path over all candidate rows.
pub(crate) fn estimate_pitch_cancellable(
    total: usize,
    sample_rate: u32,
    config: PitchConfig,
    token: &CancelToken,
    mut read: impl FnMut(std::ops::Range<usize>) -> crate::model::Res<Vec<f32>>,
) -> crate::model::Res<PitchTrack> {
    if !(16000..=192000).contains(&sample_rate) {
        return Err("unsupported vocal sample rate".into());
    }
    if !(65.0..=1100.0).contains(&config.fmin_hz)
        || !(config.fmin_hz..=1100.0).contains(&config.fmax_hz)
        || config.fmin_hz == config.fmax_hz
    {
        return Err("invalid vocal pitch range".into());
    }
    let hop_samples = (sample_rate / 200) as usize;
    let stride = (sample_rate / 12000) as usize;
    let rate = sample_rate as f32 / stride as f32;
    let sample = |x: &f32| finite(*x).clamp(-16.0, 16.0);
    let max_lag = (rate / config.fmin_hz).ceil() as usize + 1;
    let mut cmndf = vec![0.0; max_lag + 1];
    let mut frames = Vec::with_capacity(total.div_ceil(hop_samples));
    let mut rows = Vec::with_capacity(frames.capacity());
    let high_band = 4.0
        * (std::f32::consts::PI * 3200.0 / sample_rate as f32)
            .sin()
            .powi(2);
    let block = 256 * hop_samples;
    let guard = 2 * max_lag * stride;
    for first in (0..total).step_by(block) {
        token.check()?;
        let end = (first + block).min(total);
        let origin = first.saturating_sub(guard) / stride * stride;
        let mono = read(origin..(end + guard).min(total))?;
        let signal: Vec<f32> = mono
            .chunks(stride)
            .map(|chunk| chunk.iter().map(sample).sum::<f32>() / chunk.len() as f32)
            .collect();
        for (i, chunk) in mono[first - origin..end - origin]
            .chunks(hop_samples)
            .enumerate()
        {
            if i % 32 == 0 {
                token.check()?;
            }
            let start_frame = first + i * hop_samples;
            let mut energy = 0.0;
            let mut derivative = 0.0;
            let mut prev = sample(&chunk[0]);
            for x in chunk.iter().map(sample) {
                energy += x * x;
                derivative += (x - prev).powi(2);
                prev = x;
            }
            let rms = (energy / chunk.len() as f32).sqrt();
            // Gate on the short hop, not the longer correlation window. Sibilants
            // and silence must not inherit pitch from a neighboring vowel.
            let states = if rms < 1e-5
                || derivative >= high_band * energy
                || derivative == 0.0
                || signal.len() < max_lag + 16
            {
                vec![State {
                    hz: 0.0,
                    cost: 0.0,
                    previous: 0,
                }]
            } else {
                hypotheses(
                    &signal,
                    (start_frame - origin + chunk.len() / 2) / stride,
                    rate,
                    config,
                    &mut cmndf,
                )
            };
            frames.push(PitchFrame {
                start_frame,
                f0_hz: 0.0,
                rms,
                voiced_probability: 1.0 - (-states.last().unwrap().cost).exp(),
            });
            rows.push(states);
        }
    }
    decode(&mut rows, &mut frames, token)?;
    Ok(PitchTrack {
        sample_rate,
        source_frames: total,
        hop_samples,
        frames,
    })
}
