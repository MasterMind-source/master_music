use super::*;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Point {
    pub beat: f64,
    pub value: f64,
    #[serde(default = "linear")]
    pub curve: String,
}
fn linear() -> String {
    "linear".into()
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Automation {
    #[serde(alias = "target")]
    pub parameter: String,
    #[serde(default)]
    pub controller: Option<u8>,
    #[serde(default)]
    pub channel: u8,
    pub points: Vec<Point>,
}
impl Automation {
    pub fn gain(points: &Value) -> Res<Self> {
        let list = points.as_array().ok_or("invalid_automation")?;
        if list.len() > 8192 || list.iter().any(|p| !p.is_object()) {
            return err("invalid_automation");
        }
        let lane = Self {
            parameter: "gain_db".into(),
            channel: 0,
            controller: None,
            points: serde_json::from_value(points.clone()).map_err(|_| "invalid_automation")?,
        };
        lane.validate()?;
        Ok(lane)
    }

    pub fn validate(&self) -> Res<()> {
        let (min, max) = match self.parameter.as_str() {
            "gain_db" => (-120., 6.),
            "pan" => (-1., 1.),
            "cc" if self.controller.is_some_and(|c| c < 128) && self.channel < 16 => (0., 127.),
            _ => return err("invalid_automation"),
        };
        if self.points.is_empty() {
            return err("invalid_automation");
        }
        for (i, p) in self.points.iter().enumerate() {
            if !p.beat.is_finite()
                || p.beat < 0.
                || !p.value.is_finite()
                || !(min..=max).contains(&p.value)
                || (i > 0 && p.beat <= self.points[i - 1].beat)
                || !matches!(p.curve.as_str(), "linear" | "step")
            {
                return err("invalid_automation");
            }
        }
        Ok(())
    }
    pub fn value(&self, beat: f64) -> Option<f64> {
        let i = self
            .points
            .partition_point(|p| p.beat <= beat)
            .checked_sub(1)?;
        let p = &self.points[i];
        Some(
            if let Some(n) = self.points.get(i + 1).filter(|_| p.curve == "linear") {
                p.value + (n.value - p.value) * (beat - p.beat) / (n.beat - p.beat)
            } else {
                p.value
            },
        )
    }
    /// Upper bound before expanding rounded transitions into individual events.
    pub fn cc_event_bound(&self) -> usize {
        self.points
            .windows(2)
            .filter(|p| p[0].curve == "linear")
            .fold(self.points.len(), |total, p| {
                total.saturating_add((p[0].value - p[1].value).abs().ceil() as usize)
            })
    }
    /// MIDI CC is integer-valued: emit at the exact beat of each rounded transition.
    pub fn cc_events(&self, end_beat: f64) -> Vec<(f64, u8)> {
        let mut out = vec![];
        for (i, p) in self.points.iter().enumerate() {
            if p.beat >= end_beat {
                break;
            }
            out.push((p.beat, p.value.round() as u8));
            if let Some(n) = self
                .points
                .get(i + 1)
                .filter(|n| p.curve == "linear" && n.value != p.value)
            {
                let lo = p.value.min(n.value).floor() as i32;
                let hi = p.value.max(n.value).ceil() as i32;
                for v in lo..hi {
                    let crossing = v as f64 + 0.5;
                    let f = (crossing - p.value) / (n.value - p.value);
                    if f > 0. && f < 1. {
                        let beat = p.beat + f * (n.beat - p.beat);
                        if beat < end_beat {
                            out.push((
                                beat,
                                if n.value > p.value {
                                    (v + 1) as u8
                                } else {
                                    v as u8
                                },
                            ));
                        }
                    }
                }
            }
        }
        out.sort_by(|a, b| a.0.total_cmp(&b.0));
        out
    }
}

pub fn summary(lanes: &[Automation]) -> Value {
    let parameters = ["gain_db", "pan", "cc"]
        .into_iter()
        .filter(|parameter| {
            lanes
                .iter()
                .any(|lane| lane.parameter == *parameter && !lane.points.is_empty())
        })
        .collect::<Vec<_>>();
    json!({"has_automation": !parameters.is_empty(), "active_parameters": parameters,
        "overrides_static_after_first_point": true})
}

pub fn merge(track: &mut Track, value: &Value) -> Res<()> {
    let patches: Vec<Automation> =
        serde_json::from_value(value.clone()).map_err(|_| "invalid_automation")?;
    if patches.is_empty() || patches.len() > 128 {
        return err("invalid_automation");
    }
    let key = |lane: &Automation| {
        if lane.parameter == "cc" {
            (lane.parameter.clone(), lane.controller, lane.channel)
        } else {
            (lane.parameter.clone(), None, 0)
        }
    };
    let mut seen = std::collections::BTreeSet::new();
    for patch in patches {
        let lane_key = key(&patch);
        if !seen.insert(lane_key.clone())
            || (patch.parameter == "cc"
                && (track.kind != "midi"
                    || !patch.controller.is_some_and(|c| c < 128)
                    || patch.channel >= 16))
            || (patch.parameter != "cc"
                && (!matches!(patch.parameter.as_str(), "gain_db" | "pan")
                    || patch.controller.is_some()
                    || patch.channel != 0))
            || patch.points.len() > 8192
        {
            return err("invalid_automation");
        }
        if !patch.points.is_empty() {
            patch.validate()?;
        }
        track.automation.retain(|lane| key(lane) != lane_key);
        if !patch.points.is_empty() {
            track.automation.push(patch);
        }
    }
    Ok(())
}
