//! Project requirements follow the current features, never a previous save's marker.
use super::{Effect, Project};
use crate::dsp::effects::canonical;
use serde_json::Value;

// In release order. Compare floors before converting to wire strings.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum AppVersion {
    V020,
    V021,
    V022,
    V025,
}

impl AppVersion {
    fn as_str(self) -> &'static str {
        match self {
            Self::V020 => "0.2.0",
            Self::V021 => "0.2.1",
            Self::V022 => "0.2.2",
            Self::V025 => "0.2.5",
        }
    }

    fn inserts(chain: &[Effect]) -> Self {
        if chain.iter().any(|e| e.spatial_mode.is_some()) {
            return Self::V025;
        }
        Self::chain(
            chain
                .iter()
                .map(|e| (e.effect_id.as_str(), e.parameters.contains_key("blend"))),
        )
    }

    fn chain<'a>(effects: impl Iterator<Item = (&'a str, bool)>) -> Self {
        let mut seen_eq = false;
        let mut floor = Self::V020;
        for (id, has_blend) in effects {
            let feature = match canonical(id) {
                "saturation" => Self::V021,
                "compressor" if has_blend => Self::V022,
                "eq" if seen_eq => Self::V025,
                "eq" => {
                    seen_eq = true;
                    Self::V020
                }
                _ => Self::V020,
            };
            floor = floor.max(feature);
        }
        floor
    }
}

impl Project {
    fn feature_floor(&self) -> AppVersion {
        use AppVersion::*;
        let mut floor = AppVersion::inserts(&self.master.effects);
        for track in &self.tracks {
            if track.output_bus.is_some() {
                floor = floor.max(V025);
            }
            if track.mix.input_trim_db.is_some() {
                floor = floor.max(V022);
            }
            floor = floor.max(AppVersion::inserts(&track.effects));
        }
        if let Some(buses) = &self.mix_buses {
            // Routing is stored as JSON. Recognizing a floor does not authorize
            // a field or bypass the routing and effect validators.
            let populated = |v: &Value| v.as_array().is_some_and(|items| !items.is_empty());
            if populated(&buses["groups"])
                || populated(&buses["send_automation"])
                || populated(&buses["master"]["gain_automation"])
                || buses["sidechains"]
                    .as_array()
                    .is_some_and(|edges| edges.iter().any(|edge| edge.get("target_slot").is_some()))
            {
                floor = floor.max(V025);
            }
            for bus in buses["returns"].as_array().into_iter().flatten() {
                let effects = bus["effects"].as_array().into_iter().flatten();
                if effects
                    .clone()
                    .any(|e| e["effect_id"] == "reverb" && e.get("spatial_mode").is_some())
                {
                    floor = floor.max(V025);
                }
                floor = floor.max(AppVersion::chain(effects.map(|e| {
                    (
                        e["effect_id"].as_str().unwrap_or_default(),
                        e["parameters"].get("blend").is_some(),
                    )
                })));
            }
        }
        floor
    }

    pub(crate) fn uses_mix_v025(&self) -> bool {
        self.feature_floor() >= AppVersion::V025
    }

    pub fn required_version(&self) -> Option<&'static str> {
        let floor = self.feature_floor();
        (floor > AppVersion::V020).then(|| floor.as_str())
    }

    pub fn refresh_version(&mut self) {
        let floor = self.feature_floor();
        // Saturation was reported in summaries before files carried a marker.
        self.minimum_app_version = (floor >= AppVersion::V022).then(|| floor.as_str().to_owned());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{model::Track, protocol::project, sound::Catalog};
    use serde_json::json;

    #[test]
    fn legacy_version_refresh_preserves_native_bytes_and_dump() {
        let mut p = project::empty();
        let mut track = Track::new("a".into(), "Audio".into(), "audio".into());
        track.effects.push(Effect::new("reverb").unwrap());
        p.tracks.push(track);
        let check = |p: &Project, summary: Option<&str>, marker: Option<&str>| {
            let mut expected = p.clone();
            expected.minimum_app_version = marker.map(str::to_owned);
            let bytes = serde_json::to_vec_pretty(&expected).unwrap();
            let mut actual: Project = serde_json::from_slice(&bytes).unwrap();
            actual.refresh_version();
            actual.validate().unwrap();
            assert_eq!(actual.required_version(), summary);
            assert_eq!(serde_json::to_vec_pretty(&actual).unwrap(), bytes);
            let dump = project::dump(&actual);
            assert_eq!(dump, project::dump(&expected));
            assert_eq!(
                dump.get("minimum_app_version").cloned(),
                marker.map(Value::from)
            );
        };
        p.schema_version = "1.0".into();
        check(&p, None, None);
        p.schema_version = "2.0".into();
        check(&p, None, None);
        p.master
            .effects
            .push(Effect::from_value(&json!({"effect_id":"saturation","bypassed":true})).unwrap());
        check(&p, Some("0.2.1"), None);
        p.tracks[0].mix.input_trim_db = Some(0.);
        check(&p, Some("0.2.2"), Some("0.2.2"));
        p.tracks[0].mix.input_trim_db = None;
        p.mix_buses = Some(json!({"returns":[{"bus_id":"wet","effects":[
            {"effect_id":"comp","parameters":{"blend":1.0},"bypassed":true}
        ]}]}));
        check(&p, Some("0.2.2"), Some("0.2.2"));
    }

    #[test]
    fn feature_floor_takes_highest_requirement_and_can_drop_again() {
        let mut p = project::empty();
        let mut track = Track::new("a".into(), "Audio".into(), "audio".into());
        track.mix.input_trim_db = Some(0.);
        track.effects.push(Effect::new("eq").unwrap());
        p.tracks.push(track);
        p.master.effects.push(Effect::new("eq").unwrap());
        p.master.effects.push(Effect::new("saturation").unwrap());
        p.refresh_version();
        assert_eq!(p.required_version(), Some("0.2.2"));
        for buses in [
            json!({"groups":[{"bus_id":"strings","effects":[]}]}),
            json!({"send_automation":[{"source_id":"a","bus_id":"wet","points":[{"beat":0,"value":0}]}]}),
            json!({"master":{"gain_automation":[{"beat":0,"value":0}]}}),
            json!({"sidechains":[{"source_id":"a","target_id":"master","target_slot":0}]}),
            json!({"returns":[{"bus_id":"wet","effects":[{"effect_id":"reverb","spatial_mode":"plate"}]}]}),
        ] {
            p.mix_buses = Some(buses);
            p.refresh_version();
            assert_eq!(p.minimum_app_version.as_deref(), Some("0.2.5"));
            assert_eq!(p.required_version(), Some("0.2.5"));
        }
        p.mix_buses =
            Some(json!({"groups":[],"send_automation":[],"master":{"gain_automation":[]}}));
        p.refresh_version();
        assert_eq!(p.minimum_app_version.as_deref(), Some("0.2.2"));
        p.mix_buses = None;
        p.tracks[0].output_bus = Some("strings".into());
        p.refresh_version();
        assert_eq!(p.minimum_app_version.as_deref(), Some("0.2.5"));
        assert_eq!(p.validate().unwrap_err(), "invalid_output_bus");
        p.tracks[0].output_bus = None;
        p.tracks[0].effects.push(Effect::new("eq").unwrap());
        p.refresh_version();
        assert_eq!(p.minimum_app_version.as_deref(), Some("0.2.5"));
        p.validate().unwrap();
        p.tracks[0].effects.pop();
        p.refresh_version();
        assert_eq!(p.minimum_app_version.as_deref(), Some("0.2.2"));
        p.tracks[0].mix.input_trim_db = None;
        p.refresh_version();
        assert_eq!(p.required_version(), Some("0.2.1"));
        assert_eq!(p.minimum_app_version, None);
    }

    #[test]
    fn declared_version_must_match_the_derived_serialized_marker() {
        let mut catalog = Catalog::new().unwrap();
        let mut apply = |input: &Value| {
            project::apply(
                &project::empty(),
                input,
                "replace",
                &mut catalog,
                std::path::Path::new("."),
            )
        };
        let mut input = json!({"tracks":[{"track_id":"a","mix":{"input_trim_db":0}}]});
        let derived = apply(&input).unwrap();
        assert_eq!(derived.minimum_app_version.as_deref(), Some("0.2.2"));
        apply(&project::dump(&derived)).unwrap();
        let mut native = derived.clone();
        native.minimum_app_version = Some("0.2.5".into());
        assert_eq!(native.validate().unwrap_err(), "unsupported_app_version");
        for invalid in [json!("0.2.1"), json!("0.2.5"), Value::Null, json!(2)] {
            input["minimum_app_version"] = invalid;
            assert_eq!(apply(&input).unwrap_err(), "unsupported_app_version");
        }
        for invalid in [json!("0.2.2"), Value::Null] {
            assert_eq!(
                apply(&json!({"minimum_app_version":invalid})).unwrap_err(),
                "unsupported_app_version"
            );
        }
    }
}
