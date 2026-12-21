use super::{finite, hz, midi, PitchTrack, VocalFrameTarget, VocalNoteBubble, VocalSynthesisPlan};
use std::ops::Range;

fn bubble(track: &PitchTrack, range: Range<usize>) -> VocalNoteBubble {
    let hop = track.hop_samples;
    let frames = &track.frames[range.start / hop..range.end.div_ceil(hop)];
    let mut points = Vec::new();
    let mut power = 0.0;
    let mut voiced = 0;
    for frame in frames {
        let start = frame.start_frame.max(range.start);
        let end = (frame.start_frame + hop).min(range.end);
        let count = end - start;
        power += count as f32 * frame.rms.powi(2);
        if frame.f0_hz > 0.0 {
            voiced += count;
            let time =
                ((start - range.start) as f32 + count as f32 * 0.5) / track.sample_rate as f32;
            points.push((time, midi(frame.f0_hz)));
        }
    }
    let n = points.len() as f32;
    let mut pitches: Vec<_> = points.iter().map(|p| p.1).collect();
    pitches.sort_unstable_by(f32::total_cmp);
    let center_midi = (pitches[pitches.len() / 2] + pitches[(pitches.len() - 1) / 2]) * 0.5;
    let duration = range.len() as f32 / track.sample_rate as f32;
    let t_mean = points.iter().map(|p| p.0).sum::<f32>() / n;
    let mean = pitches.iter().sum::<f32>() / n;
    let mut covariance = 0.0;
    let mut variance = 0.0;
    for &(t, pitch) in &points {
        covariance += (pitch - mean) * (t - t_mean);
        variance += (t - t_mean).powi(2);
    }
    let slope = covariance / variance.max(1e-9);
    // Project the detrended contour onto the vocal vibrato band. Don't
    // estimate a rate until at least two cycles have been observed.
    let (mut depth, mut rate) = (0.0, 0.0);
    for bin in 30..=90 {
        let freq = bin as f32 / 10.0;
        if duration * freq < 2.0 {
            continue;
        }
        let (mut re, mut im) = (0.0, 0.0);
        for &(t, pitch) in &points {
            let cents = 100.0 * (pitch - mean - slope * (t - t_mean));
            let (s, c) = (std::f32::consts::TAU * freq * t).sin_cos();
            re += cents * c;
            im += cents * s;
        }
        let amplitude = 2.0 * re.hypot(im) / n;
        if amplitude > depth && amplitude >= 2.0 {
            depth = amplitude;
            rate = freq;
        }
    }
    VocalNoteBubble {
        start_frame: range.start,
        end_frame: range.end,
        center_midi,
        center_hz: hz(center_midi),
        drift_cents: 100.0 * slope * duration,
        vibrato_depth_cents: depth,
        vibrato_rate_hz: rate,
        voiced_ratio: voiced as f32 / range.len() as f32,
        rms_db: 10.0 * (power / range.len() as f32).max(1e-12).log10(),
    }
}

/// Split at sustained pitch steps or gaps, then apply exact sample splits.
/// A merge range overlapping consecutive notes joins them, including the gap.
pub fn segment_notes(
    track: &PitchTrack,
    split_frames: &[usize],
    merge_ranges: &[Range<usize>],
) -> Vec<VocalNoteBubble> {
    let mut ranges = Vec::new();
    let mut start = None;
    for (i, frame) in track.frames.iter().enumerate() {
        if frame.f0_hz <= 0.0 || frame.rms < 1e-5 {
            if let Some(s) = start.take() {
                ranges.push(s..frame.start_frame);
            }
            continue;
        }
        let s = *start.get_or_insert(frame.start_frame);
        if frame.start_frame - s >= 3 * track.hop_samples && i + 3 <= track.frames.len() {
            let before = track.frames[i - 3..i]
                .iter()
                .map(|f| midi(f.f0_hz))
                .sum::<f32>()
                / 3.0;
            let direction = (midi(frame.f0_hz) - before).signum();
            if track.frames[i..i + 3]
                .iter()
                .all(|f| f.f0_hz > 0.0 && (midi(f.f0_hz) - before) * direction >= 0.75)
            {
                ranges.push(s..frame.start_frame);
                start = Some(frame.start_frame);
            }
        }
    }
    if let Some(s) = start {
        ranges.push(s..track.source_frames);
    }
    let mut splits = split_frames.to_vec();
    splits.sort_unstable();
    splits.dedup();
    let mut joined: Vec<Range<usize>> = Vec::new();
    for range in ranges {
        let mut s = range.start;
        let first = splits.partition_point(|&x| x <= s);
        for end in splits[first..]
            .iter()
            .copied()
            .take_while(|&x| x < range.end)
            .chain([range.end])
        {
            if let Some(last) = joined
                .last_mut()
                .filter(|prev| merge_ranges.iter().any(|r| r.start < prev.end && r.end > s))
            {
                last.end = end;
            } else {
                joined.push(s..end);
            }
            s = end;
        }
    }
    joined.into_iter().map(|r| bubble(track, r)).collect()
}

fn snap(center: f32, scale: &[bool; 12]) -> f32 {
    let nearest = center.round() as i32;
    (nearest - 6..=nearest + 6)
        .filter(|n| scale[n.rem_euclid(12) as usize])
        .map(|n| n as f32)
        .min_by(|a, b| (a - center).abs().total_cmp(&(b - center).abs()))
        .unwrap_or(center)
}

/// One target per absolute analysis hop. Strength scales the center correction.
/// Manual shifts are additive. Stability removes linear drift independently
/// of the residual (vibrato) multiplier. Smooth corrections in semitones, so
/// the original portamento is retained. Never smooth across a dry region.
pub fn compute_target_f0_curve(
    track: &PitchTrack,
    notes: &[VocalNoteBubble],
    plan: &VocalSynthesisPlan,
) -> Vec<VocalFrameTarget> {
    let strength = finite(plan.strength).clamp(0.0, 1.0);
    let stability = finite(plan.stability).clamp(0.0, 1.0);
    let vibrato = finite(plan.vibrato_preservation).clamp(0.0, 2.0);
    let mut curve: Vec<_> = track
        .frames
        .iter()
        .map(|frame| VocalFrameTarget {
            target_f0_hz: frame.f0_hz,
            gain_linear: 1.0,
            voiced_override: None,
        })
        .collect();
    for note in notes {
        let snapped = snap(note.center_midi, &plan.scale);
        let hop = track.hop_samples;
        for i in note.start_frame / hop..note.end_frame.div_ceil(hop) {
            let frame = track.frames[i];
            let center = (frame.start_frame + hop / 2).min(track.source_frames - 1);
            if center < note.start_frame || center >= note.end_frame || frame.f0_hz == 0.0 {
                continue;
            }
            let index = plan
                .note_overrides
                .partition_point(|e| e.end_frame <= center);
            let edit = plan
                .note_overrides
                .get(index)
                .filter(|e| e.start_frame <= center)
                .copied()
                .unwrap_or_default();
            if edit.bypass {
                curve[i].voiced_override = Some(false);
                continue;
            }
            let target = edit
                .target_midi
                .filter(|m| m.is_finite())
                .unwrap_or(snapped);
            let strength = edit.strength.unwrap_or(strength);
            let stability = edit.stability.unwrap_or(stability);
            let vibrato = edit.vibrato_preservation.unwrap_or(vibrato);
            let shift = strength * (target.clamp(0.0, 127.0) - note.center_midi)
                + finite(edit.shift_semitones).clamp(-48.0, 48.0);
            let position = (center - note.start_frame) as f32
                / (note.end_frame - note.start_frame) as f32
                - 0.5;
            let drift = position * note.drift_cents / 100.0;
            let residual = midi(frame.f0_hz) - note.center_midi - drift;
            let correction = shift - stability * drift + (vibrato - 1.0) * residual;
            curve[i].target_f0_hz = frame.f0_hz * (correction / 12.0).exp2();
            curve[i].gain_linear = 10.0f32.powf(finite(edit.gain_db).clamp(-120.0, 48.0) / 20.0);
        }
    }
    let raw = curve.clone();
    for (i, out) in curve.iter_mut().enumerate() {
        let dry = |j: usize| raw[j].voiced_override == Some(false) || track.frames[j].f0_hz == 0.0;
        if dry(i) {
            continue;
        }
        let mut delta = 0.0;
        let mut gain = 0.0;
        let mut sum = 0.0;
        for j in i.saturating_sub(3)..=(i + 3).min(raw.len() - 1) {
            if (i.min(j)..=i.max(j)).any(dry) {
                continue;
            }
            let weight = (4 - i.abs_diff(j)) as f32;
            delta += weight * (raw[j].target_f0_hz / track.frames[j].f0_hz).log2();
            gain += weight * raw[j].gain_linear;
            sum += weight;
        }
        out.target_f0_hz = (track.frames[i].f0_hz * (delta / sum).exp2()).clamp(65.0, 1100.0);
        out.gain_linear = gain / sum;
    }
    curve
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::vocal::{NoteOverride, PitchFrame};

    #[test]
    fn split_merge_and_edit_in_source_coordinates() {
        let track = PitchTrack {
            sample_rate: 48000,
            hop_samples: 240,
            source_frames: 9600,
            frames: (0..40)
                .map(|i| PitchFrame {
                    start_frame: i * 240,
                    f0_hz: match i {
                        0..=9 => hz(58.0),
                        10..=19 => hz(59.0),
                        20..=21 => 0.0,
                        _ => hz(61.0),
                    },
                    rms: 0.5,
                    ..Default::default()
                })
                .collect(),
        };
        let notes = segment_notes(&track, &[7001, 7001], &[]);
        assert_eq!(notes.len(), 4);
        assert_eq!((notes[0].end_frame, notes[1].end_frame), (2400, 4800));
        assert_eq!((notes[2].start_frame, notes[3].start_frame), (5280, 7001));
        let merged = segment_notes(&track, &[7001], std::slice::from_ref(&(2400..9600)));
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[1].center_hz, hz(61.0));
        assert!((merged[1].voiced_ratio - 28.0 / 30.0).abs() < 1e-5);
        assert!((merged[1].rms_db + 6.02).abs() < 0.01);
        let mut plan = VocalSynthesisPlan {
            scale: [false; 12],
            ..Default::default()
        };
        plan.scale[0] = true;
        plan.note_overrides = vec![
            NoteOverride {
                start_frame: 2400,
                end_frame: 4800,
                bypass: true,
                ..Default::default()
            },
            NoteOverride {
                start_frame: 5280,
                end_frame: 7001,
                shift_semitones: 1.0,
                gain_db: -6.0,
                ..Default::default()
            },
        ];
        let curve = compute_target_f0_curve(&track, &notes, &plan);
        assert!((midi(curve[5].target_f0_hz) - 59.6).abs() < 1e-4);
        assert_eq!(curve[10].voiced_override, Some(false));
        assert_eq!(curve[20].target_f0_hz, 0.0);
        assert!((midi(curve[24].target_f0_hz) - 61.2).abs() < 1e-4);
        assert!((curve[24].gain_linear - 0.5012).abs() < 1e-4);
        assert!(curve[28].gain_linear < curve[29].gain_linear && curve[29].gain_linear < 1.0);
    }
}
