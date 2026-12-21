//! Persistent edits use absolute native frames of the entire source, including
//! after a region is cropped or split. Both warp axes use the same sample rate.
//! Mapping and split helpers are consumed by the following edit/render batches.
#![cfg_attr(not(test), allow(dead_code))]

use super::{err, Res};
use serde::{Deserialize, Serialize};

pub const MAX_VOCAL_EDITS: usize = 2048;

fn default_strength() -> f64 {
    0.8
}

fn unity() -> f64 {
    1.0
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VocalEditSpec {
    pub base_sample_rate: u32,
    pub algorithm_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale_root: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale_mode: Option<String>,
    #[serde(default = "default_strength")]
    pub strength: f64,
    #[serde(default)]
    pub stability: f64,
    #[serde(default = "unity")]
    pub vibrato_preserve: f64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub note_overrides: Vec<VocalNoteOverride>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub split_frames: Vec<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub merge_ranges: Vec<FrameRange>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warp_anchors: Vec<WarpAnchor>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VocalNoteOverride {
    pub start_frame: u64,
    pub end_frame: u64,
    #[serde(default)]
    pub pitch_shift_cents: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_midi: Option<f64>,
    #[serde(default = "unity")]
    pub drift_scale: f64,
    #[serde(default = "unity")]
    pub vibrato_scale: f64,
    #[serde(default)]
    pub gain_db: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strength: Option<f64>,
    #[serde(default)]
    pub bypass: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FrameRange {
    pub start_frame: u64,
    pub end_frame: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WarpAnchor {
    pub src_frame: u64,
    pub dst_frame: u64,
}

fn valid_ranges(ranges: impl Iterator<Item = (u64, u64)>, limit: Option<u64>) -> bool {
    let mut previous_end = 0;
    for (start, end) in ranges {
        if start < previous_end || start >= end || limit.is_some_and(|n| end > n) {
            return false;
        }
        previous_end = end;
    }
    true
}

fn valid_warp(anchors: &[WarpAnchor], source_frames: Option<u64>) -> bool {
    let Some(last) = anchors.last() else {
        return true;
    };
    anchors.len() >= 2
        && anchors[0].src_frame == 0
        && anchors[0].dst_frame == 0
        && last.src_frame == last.dst_frame
        && source_frames.is_none_or(|n| n == last.src_frame)
        && anchors.windows(2).all(|pair| {
            let src = pair[1].src_frame.saturating_sub(pair[0].src_frame) as u128;
            let dst = pair[1].dst_frame.saturating_sub(pair[0].dst_frame) as u128;
            src > 0 && dst > 0 && dst <= 4 * src && src <= 4 * dst
        })
}

impl VocalEditSpec {
    pub fn validate(&self, source_frames: Option<u64>) -> Res<()> {
        if !(16000..=192000).contains(&self.base_sample_rate) {
            return err("invalid_vocal_sample_rate");
        }
        if self.algorithm_version != super::clips::VOCAL_ALGORITHM_VERSION {
            return err("invalid_vocal_algorithm_version");
        }
        if source_frames == Some(0)
            || self.scale_root.is_some_and(|root| root > 11)
            || !matches!(
                self.scale_mode.as_deref(),
                None | Some(
                    "chromatic" | "major" | "minor" | "pentatonic_major" | "pentatonic_minor"
                )
            )
            || [self.strength, self.stability, self.vibrato_preserve]
                .iter()
                .any(|v| !(0.0..=1.0).contains(v))
        {
            return err("invalid_vocal_edit");
        }
        if [
            self.note_overrides.len(),
            self.split_frames.len(),
            self.merge_ranges.len(),
            self.warp_anchors.len(),
        ]
        .into_iter()
        .any(|n| n > MAX_VOCAL_EDITS)
        {
            return err("invalid_vocal_edit_count");
        }
        if !valid_warp(&self.warp_anchors, source_frames) {
            return err("invalid_vocal_warp");
        }
        let limit = source_frames.or_else(|| self.warp_anchors.last().map(|a| a.src_frame));
        if !valid_ranges(
            self.note_overrides
                .iter()
                .map(|n| (n.start_frame, n.end_frame)),
            limit,
        ) || self.note_overrides.iter().any(|n| {
            !(-1200.0..=1200.0).contains(&n.pitch_shift_cents)
                || n.target_midi.is_some_and(|v| !(24.0..=108.0).contains(&v))
                || !(0.0..=1.0).contains(&n.drift_scale)
                || !(0.0..=2.0).contains(&n.vibrato_scale)
                || !(-24.0..=12.0).contains(&n.gain_db)
                || n.strength.is_some_and(|v| !(0.0..=1.0).contains(&v))
        }) {
            return err("invalid_vocal_note_override");
        }
        if self.split_frames.first() == Some(&0)
            || self.split_frames.windows(2).any(|w| w[0] >= w[1])
            || self
                .split_frames
                .last()
                .zip(limit)
                .is_some_and(|(&x, n)| x >= n)
        {
            return err("invalid_vocal_split");
        }
        if !valid_ranges(
            self.merge_ranges
                .iter()
                .map(|r| (r.start_frame, r.end_frame)),
            limit,
        ) {
            return err("invalid_vocal_merge");
        }
        Ok(())
    }

    pub fn is_identity(&self) -> bool {
        self.scale_root.is_none()
            && self.scale_mode.is_none()
            && self.strength == default_strength()
            && self.stability == 0.0
            && self.vibrato_preserve == 1.0
            && self.note_overrides.is_empty()
            && self.split_frames.is_empty()
            && self.merge_ranges.is_empty()
            && self.warp_anchors.iter().all(|a| a.src_frame == a.dst_frame)
    }

    /// Clip sparse edits to [start_frame, end_frame). Keep the full source map
    /// so neither the warp nor the source offset needs rebasing.
    pub fn slice_by_src_range(&self, start_frame: u64, end_frame: u64) -> Res<Self> {
        if start_frame >= end_frame
            || self
                .warp_anchors
                .last()
                .is_some_and(|a| end_frame > a.src_frame)
        {
            return err("invalid_vocal_range");
        }
        let mut slice = self.clone();
        let clip = |start: &mut u64, end: &mut u64| {
            *start = (*start).max(start_frame);
            *end = (*end).min(end_frame);
            *start < *end
        };
        slice
            .note_overrides
            .retain_mut(|n| clip(&mut n.start_frame, &mut n.end_frame));
        slice
            .merge_ranges
            .retain_mut(|r| clip(&mut r.start_frame, &mut r.end_frame));
        slice
            .split_frames
            .retain(|&x| start_frame < x && x < end_frame);
        Ok(slice)
    }

    /// Both halves share the same rounded inverse anchor. Reject cuts that
    /// cannot be represented by a legal integer anchor instead of moving a cut.
    pub fn split_at_dst_frame(&self, dst_frame: u64, source_frames: u64) -> Res<(Self, Self)> {
        self.validate(Some(source_frames))?;
        if dst_frame == 0 || dst_frame >= source_frames {
            return err("invalid_vocal_split");
        }
        let src_frame = map_dst_to_src(&self.warp_anchors, dst_frame);
        let mut common = self.clone();
        let anchors = &mut common.warp_anchors;
        if anchors.is_empty() {
            anchors.extend([0, source_frames].map(|x| WarpAnchor {
                src_frame: x,
                dst_frame: x,
            }));
        }
        if let Err(i) = anchors.binary_search_by_key(&dst_frame, |a| a.dst_frame) {
            anchors.insert(
                i,
                WarpAnchor {
                    src_frame,
                    dst_frame,
                },
            );
            common.validate(Some(source_frames))?;
        }
        Ok((
            common.slice_by_src_range(0, src_frame)?,
            common.slice_by_src_range(src_frame, source_frames)?,
        ))
    }
}

// Select an interval on the input axis. Fixed endpoints make the extension
// outside the map identity. All mapping APIs expect a validated anchor list.
fn segment(anchors: &[WarpAnchor], frame: u64, inverse: bool) -> Option<(u64, u64, u64, u64)> {
    let axes = |a: &WarpAnchor| {
        if inverse {
            (a.dst_frame, a.src_frame)
        } else {
            (a.src_frame, a.dst_frame)
        }
    };
    let i = anchors.partition_point(|a| axes(a).0 <= frame);
    let (x, y) = axes(anchors.get(i.checked_sub(1)?)?);
    let (next_x, next_y) = axes(anchors.get(i)?);
    Some((x, y, next_x.checked_sub(x)?, next_y.checked_sub(y)?))
}

/// Exact native time for chaining opposite maps without an intermediate
/// rounding step. A compressed segment cannot be bijective on integer frames.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RationalFrame {
    pub numerator: u128,
    pub denominator: u64,
}

impl From<u64> for RationalFrame {
    fn from(frame: u64) -> Self {
        Self {
            numerator: frame as u128,
            denominator: 1,
        }
    }
}

impl RationalFrame {
    fn rounded(self) -> u64 {
        ((self.numerator + self.denominator as u128 / 2) / self.denominator as u128) as u64
    }
}

fn map_exact(anchors: &[WarpAnchor], frame: RationalFrame, inverse: bool) -> Option<RationalFrame> {
    let den = frame.denominator;
    let whole = u64::try_from(frame.numerator.checked_div(den as u128)?).ok()?;
    let Some((x, y, dx, dy)) = segment(anchors, whole, inverse) else {
        return Some(frame);
    };
    // Cancel before multiplying. For a round trip, the first denominator
    // divides dy, so the inverse never needs a three-u64 product.
    let (mut gcd, mut b) = (den, dy);
    while b != 0 {
        (gcd, b) = (b, gcd % b);
    }
    let offset = frame.numerator - x as u128 * den as u128;
    let scaled = offset.checked_mul((dy / gcd) as u128)?;
    let denominator = (den / gcd).checked_mul(dx)?;
    let numerator = y as u128 * denominator as u128 + scaled;
    if numerator.is_multiple_of(denominator as u128) {
        return Some(((numerator / denominator as u128) as u64).into());
    }
    Some(RationalFrame {
        numerator,
        denominator,
    })
}

/// None indicates an invalid denominator or an unrepresentable arbitrary
/// fraction. Integer inputs and their exact inverses always fit.
pub fn map_src_to_dst_exact(anchors: &[WarpAnchor], frame: RationalFrame) -> Option<RationalFrame> {
    map_exact(anchors, frame, false)
}

pub fn map_dst_to_src_exact(anchors: &[WarpAnchor], frame: RationalFrame) -> Option<RationalFrame> {
    map_exact(anchors, frame, true)
}

/// Integer projections round to nearest, ties toward the later frame.
pub fn map_src_to_dst(anchors: &[WarpAnchor], src_frame: u64) -> u64 {
    map_src_to_dst_exact(anchors, src_frame.into())
        .unwrap()
        .rounded()
}

pub fn map_dst_to_src(anchors: &[WarpAnchor], dst_frame: u64) -> u64 {
    map_dst_to_src_exact(anchors, dst_frame.into())
        .unwrap()
        .rounded()
}

fn map_fractional(anchors: &[WarpAnchor], frame: f64, inverse: bool) -> f64 {
    if frame <= 0.0 || !frame.is_finite() {
        return frame;
    }
    let Some((x, y, dx, dy)) = segment(anchors, frame as u64, inverse) else {
        return frame;
    };
    y as f64 + (frame - x as f64) * dy as f64 / dx as f64
}

pub fn map_src_to_dst_f64(anchors: &[WarpAnchor], src_frame: f64) -> f64 {
    map_fractional(anchors, src_frame, false)
}

pub fn map_dst_to_src_f64(anchors: &[WarpAnchor], dst_frame: f64) -> f64 {
    map_fractional(anchors, dst_frame, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn spec() -> VocalEditSpec {
        serde_json::from_value(json!({"base_sample_rate":24000,"algorithm_version":1})).unwrap()
    }

    fn anchors(pairs: &[(u64, u64)]) -> Vec<WarpAnchor> {
        pairs
            .iter()
            .map(|&(src_frame, dst_frame)| WarpAnchor {
                src_frame,
                dst_frame,
            })
            .collect()
    }

    #[test]
    fn strict_schema_defaults_and_limits() {
        let mut s = spec();
        s.validate(None).unwrap();
        assert!(s.is_identity());
        assert_eq!(
            (s.strength, s.stability, s.vibrato_preserve),
            (0.8, 0.0, 1.0)
        );
        let raw = json!(s);
        assert!(raw.get("scale_root").is_none() && raw.get("scale_mode").is_none());
        for (key, value) in [
            ("analysis_id", json!("temporary")),
            (
                "note_overrides",
                json!([{"start_frame":0,"end_frame":1,"analysis_id":1}]),
            ),
            (
                "merge_ranges",
                json!([{"start_frame":0,"end_frame":1,"extra":0}]),
            ),
            (
                "warp_anchors",
                json!([{"src_frame":0,"dst_frame":0,"extra":0}]),
            ),
        ] {
            let mut invalid = raw.clone();
            invalid[key] = value;
            assert!(serde_json::from_value::<VocalEditSpec>(invalid).is_err());
        }
        for (key, value) in [
            ("base_sample_rate", json!(15999)),
            ("base_sample_rate", json!(192001)),
            ("algorithm_version", json!(0)),
            ("algorithm_version", json!(2)),
            ("scale_root", json!(12)),
            ("scale_mode", json!("custom")),
            ("strength", json!(1.1)),
            ("stability", json!(-0.1)),
            ("vibrato_preserve", json!(1.1)),
            ("split_frames", json!([0])),
            ("split_frames", json!([10])),
            ("split_frames", json!([3, 3])),
            ("split_frames", json!([3, 2])),
            (
                "merge_ranges",
                json!([{"start_frame":0,"end_frame":3},{"start_frame":2,"end_frame":4}]),
            ),
            ("merge_ranges", json!([{"start_frame":0,"end_frame":11}])),
        ] {
            let mut invalid = raw.clone();
            invalid[key] = value;
            let invalid: VocalEditSpec = serde_json::from_value(invalid).unwrap();
            assert!(invalid.validate(Some(10)).is_err(), "{key}");
        }
        s.strength = f64::NAN;
        assert!(s.validate(None).is_err());
        s = spec();
        s.split_frames = (1..=MAX_VOCAL_EDITS as u64).collect();
        s.validate(None).unwrap();
        s.split_frames.push(MAX_VOCAL_EDITS as u64 + 1);
        assert_eq!(s.validate(None).unwrap_err(), "invalid_vocal_edit_count");
    }

    #[test]
    fn note_overrides_require_sorted_bounded_half_open_ranges() {
        let note = |start, end| {
            serde_json::from_value::<VocalNoteOverride>(
                json!({"start_frame":start,"end_frame":end}),
            )
            .unwrap()
        };
        let mut s = spec();
        s.note_overrides = vec![note(0, 5), note(5, 10)];
        s.validate(Some(10)).unwrap();
        assert!(!s.is_identity());
        let n = &s.note_overrides[0];
        assert_eq!(
            (
                n.pitch_shift_cents,
                n.drift_scale,
                n.vibrato_scale,
                n.gain_db,
                n.bypass
            ),
            (0.0, 1.0, 1.0, 0.0, false)
        );
        for notes in [
            vec![note(5, 10), note(0, 5)],
            vec![note(0, 6), note(5, 10)],
            vec![note(1, 1)],
            vec![note(1, 0)],
            vec![note(0, 11)],
        ] {
            s.note_overrides = notes;
            assert!(s.validate(Some(10)).is_err());
        }
        let mut n = note(0, 1);
        n.pitch_shift_cents = -1200.0;
        n.target_midi = Some(108.0);
        n.drift_scale = 0.0;
        n.vibrato_scale = 2.0;
        n.gain_db = -24.0;
        n.strength = Some(1.0);
        s.note_overrides = vec![n.clone()];
        s.validate(Some(10)).unwrap();
        for bad in [
            VocalNoteOverride {
                pitch_shift_cents: 1200.1,
                ..n.clone()
            },
            VocalNoteOverride {
                target_midi: Some(23.9),
                ..n.clone()
            },
            VocalNoteOverride {
                drift_scale: f64::NAN,
                ..n.clone()
            },
            VocalNoteOverride {
                vibrato_scale: 2.1,
                ..n.clone()
            },
            VocalNoteOverride {
                gain_db: 12.1,
                ..n.clone()
            },
            VocalNoteOverride {
                strength: Some(f64::INFINITY),
                ..n
            },
        ] {
            s.note_overrides = vec![bad];
            assert!(s.validate(Some(10)).is_err());
        }
        s.note_overrides = (0..=MAX_VOCAL_EDITS).map(|i| note(i, i + 1)).collect();
        assert_eq!(s.validate(None).unwrap_err(), "invalid_vocal_edit_count");
    }

    #[test]
    fn warp_requires_fixed_endpoints_dual_monotonicity_and_local_ratio() {
        let mut s = spec();
        for invalid in [
            &[(0, 0)][..],
            &[(1, 0), (100, 100)],
            &[(0, 1), (100, 100)],
            &[(0, 0), (100, 99)],
            &[(0, 0), (99, 99)],
            &[(0, 0), (10, 10), (10, 12), (100, 100)],
            &[(0, 0), (10, 10), (12, 10), (100, 100)],
            &[(0, 0), (10, 10), (9, 12), (100, 100)],
            &[(0, 0), (10, 10), (12, 9), (100, 100)],
            &[(0, 0), (4, 17), (100, 100)],
            &[(0, 0), (17, 4), (100, 100)],
        ] {
            s.warp_anchors = anchors(invalid);
            assert_eq!(s.validate(Some(100)).unwrap_err(), "invalid_vocal_warp");
        }
        s.warp_anchors = anchors(&[(0, 0), (80, 20), (100, 100)]);
        s.validate(Some(100)).unwrap();
        assert!(!s.is_identity());
        s.warp_anchors[2].dst_frame = 99;
        assert!(s.validate(None).is_err());
    }

    #[test]
    fn exact_round_trips_and_monotone_projections_across_compression_and_expansion() {
        let mut s = spec();
        s.warp_anchors = anchors(&[(0, 0), (7, 3), (12, 16), (21, 21)]);
        s.validate(Some(21)).unwrap();
        let a = &s.warp_anchors;
        for p in a {
            assert_eq!(map_src_to_dst(a, p.src_frame), p.dst_frame);
            assert_eq!(map_dst_to_src(a, p.dst_frame), p.src_frame);
        }
        for i in 0..=21 {
            let x = RationalFrame::from(i);
            let y = map_src_to_dst_exact(a, x).unwrap();
            assert_eq!(map_dst_to_src_exact(a, y), Some(x));
            let y = map_dst_to_src_exact(a, x).unwrap();
            assert_eq!(map_src_to_dst_exact(a, y), Some(x));
            assert!(map_src_to_dst(a, i) <= map_src_to_dst(a, i + 1));
            assert!(map_dst_to_src(a, i) <= map_dst_to_src(a, i + 1));
            let t = i as f64 + 0.375;
            assert!((map_dst_to_src_f64(a, map_src_to_dst_f64(a, t)) - t).abs() < 1e-12);
        }
        assert_eq!(map_src_to_dst(a, 2), 1);
        assert_eq!(map_dst_to_src(a, 2), 5);
        assert_eq!(map_src_to_dst(&[], u64::MAX), u64::MAX);
        assert_eq!(map_dst_to_src_f64(&[], 2.5), 2.5);
    }

    #[test]
    fn u128_warp_preserves_low_bits_near_u64_max() {
        let m = u64::MAX;
        let mut s = spec();
        s.warp_anchors = anchors(&[(0, 0), (m - 5, m - 3), (m, m)]);
        s.validate(Some(m)).unwrap();
        let a = &s.warp_anchors;
        assert_eq!(map_src_to_dst(a, m - 6), m - 4);
        assert_eq!(map_dst_to_src(a, m - 4), m - 6);
        for i in [1, m / 2, m - 6, m - 5, m - 4, m - 1, m] {
            let x = i.into();
            assert_eq!(
                map_dst_to_src_exact(a, map_src_to_dst_exact(a, x).unwrap()),
                Some(x)
            );
            assert_eq!(
                map_src_to_dst_exact(a, map_dst_to_src_exact(a, x).unwrap()),
                Some(x)
            );
        }
    }

    #[test]
    fn split_at_dst_frame_inserts_common_anchor_and_clips_native_edits() {
        let mut s = spec();
        s.warp_anchors = anchors(&[(0, 0), (60, 30), (100, 100)]);
        s.note_overrides = serde_json::from_value(json!([
            {"start_frame":5,"end_frame":10},
            {"start_frame":15,"end_frame":40,"gain_db":-3},
            {"start_frame":40,"end_frame":60}
        ]))
        .unwrap();
        s.merge_ranges = vec![FrameRange {
            start_frame: 10,
            end_frame: 80,
        }];
        s.split_frames = vec![10, 20, 30];
        let (left, right) = s.split_at_dst_frame(10, 100).unwrap();
        assert_eq!(
            left.warp_anchors,
            anchors(&[(0, 0), (20, 10), (60, 30), (100, 100)])
        );
        assert_eq!(right.warp_anchors, left.warp_anchors);
        assert_eq!(left.note_overrides.len(), 2);
        assert_eq!(right.note_overrides.len(), 2);
        assert_eq!(left.note_overrides[1].end_frame, 20);
        assert_eq!(right.note_overrides[0].start_frame, 20);
        assert_eq!(right.note_overrides[0].gain_db, -3.0);
        assert_eq!(left.merge_ranges[0].end_frame, 20);
        assert_eq!(right.merge_ranges[0].start_frame, 20);
        assert_eq!(left.split_frames, [10]);
        assert_eq!(right.split_frames, [30]);
        left.validate(Some(100)).unwrap();
        right.validate(Some(100)).unwrap();
        assert_eq!(
            s.split_at_dst_frame(30, 100).unwrap().0.warp_anchors,
            s.warp_anchors
        );
        assert!(s.split_at_dst_frame(0, 100).is_err());
        assert!(s.split_at_dst_frame(100, 100).is_err());
        assert!(spec().split_at_dst_frame(3, 100).unwrap().0.is_identity());
        s.warp_anchors = anchors(&[(0, 0), (10, 40), (100, 100)]);
        assert!(s.split_at_dst_frame(1, 100).is_err());
    }
}
