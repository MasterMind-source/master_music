//! Project requirements follow the current features, never a previous save's marker.
use super::{Effect, Project};
use crate::dsp::effects::{canonical, is_vocal_effect};
use serde_json::Value;

// In release order. Compare floors before converting to wire strings.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum AppVersion {
    V020,
    V021,
    V022,
    V025,
    V030,
}

impl AppVersion {
    fn as_str(self) -> &'static str {
        match self {
            Self::V020 => "0.2.0",
            Self::V021 => "0.2.1",
            Self::V022 => "0.2.2",
            Self::V025 => "0.2.5",
            Self::V030 => "0.3.0",
        }
    }
}

// The v0.2.5 routing gate and project version floor use independent features.
struct Features {
    inserts: AppVersion,
    mix_controls: AppVersion,
    audio_envelope: bool,
    vocal_edit: bool,
    vocal_fx: bool,
}

impl Features {
    fn inserts(&mut self, chain: &[Effect]) {
        Self::chain(
            chain.iter().map(|e| {
                (
                    e.effect_id.as_str(),
                    e.parameters.contains_key("blend"),
                    e.spatial_mode.is_some(),
                )
            }),
            self,
        );
    }

    fn bus_inserts(&mut self, bus: &Value) {
        Self::chain(
            bus["effects"].as_array().into_iter().flatten().map(|e| {
                (
                    e["effect_id"].as_str().unwrap_or_default(),
                    e["parameters"].get("blend").is_some(),
                    e.get("spatial_mode").is_some(),
                )
            }),
            self,
        );
    }

    // Bypassed inserts are still saved and can be re-enabled. EQ count is per chain.
    fn chain<'a>(effects: impl Iterator<Item = (&'a str, bool, bool)>, features: &mut Self) {
        use AppVersion::*;
        let mut seen_eq = false;
        let floor = &mut features.inserts;
        for (id, has_blend, spatial) in effects {
            if spatial {
                *floor = (*floor).max(V025);
            }
            features.vocal_fx |= is_vocal_effect(id);
            match canonical(id) {
                "saturation" => *floor = (*floor).max(V021),
                "compressor" if has_blend => *floor = (*floor).max(V022),
                "eq" if seen_eq => *floor = (*floor).max(V025),
                "eq" => seen_eq = true,
                _ => {}
            }
        }
    }

    fn mix(&self) -> AppVersion {
        self.inserts.max(self.mix_controls)
    }

    fn floor(&self) -> AppVersion {
        if self.audio_envelope || self.vocal_edit || self.vocal_fx {
            self.mix().max(AppVersion::V030)
        } else {
            self.mix()
        }
    }
}

impl Project {
    fn features(&self) -> Features {
        use AppVersion::*;
        let mut features = Features {
            inserts: V020,
            mix_controls: V020,
            audio_envelope: false,
            vocal_edit: false,
            vocal_fx: !self.master.noise_profiles.is_empty(),
        };
        features.inserts(&self.master.effects);
        for track in &self.tracks {
            if track.output_bus.is_some() {
                features.mix_controls = features.mix_controls.max(V025);
            }
            if track.mix.input_trim_db.is_some() {
                features.mix_controls = features.mix_controls.max(V022);
            }
            features.inserts(&track.effects);
            for region in &track.audio_regions {
                features.audio_envelope |= region.has_envelope();
                features.vocal_edit |= region.vocal_edit.is_some();
            }
        }
        if let Some(buses) = &self.mix_buses {
            let populated = |v: &Value| v.as_array().is_some_and(|items| !items.is_empty());
            if populated(&buses["groups"])
                || populated(&buses["send_automation"])
                || populated(&buses["master"]["gain_automation"])
                || buses["sidechains"]
                    .as_array()
                    .is_some_and(|edges| edges.iter().any(|edge| edge.get("target_slot").is_some()))
            {
                features.mix_controls = features.mix_controls.max(V025);
            }
            for key in ["groups", "returns"] {
                for bus in buses[key].as_array().into_iter().flatten() {
                    features.bus_inserts(bus);
                }
            }
            features.bus_inserts(&buses["master"]);
        }
        features
    }

    pub(crate) fn uses_mix_v025(&self) -> bool {
        self.features().mix() >= AppVersion::V025
    }

    pub(crate) fn uses_vocal_fx(&self) -> bool {
        self.features().vocal_fx
    }

    pub(crate) fn needs_version_refresh(&self) -> bool {
        self.features().floor() >= AppVersion::V025
    }

    pub fn required_version(&self) -> Option<&'static str> {
        let floor = self.features().floor();
        (floor > AppVersion::V020).then(|| floor.as_str())
    }

    pub fn refresh_version(&mut self) {
        let floor = self.features().floor();
        // Saturation was reported in summaries before files carried a marker.
        self.minimum_app_version = (floor >= AppVersion::V022).then(|| floor.as_str().to_owned());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        model::{AudioRegion, Track},
        protocol::project,
        sound::Catalog,
    };
    use serde_json::json;

    fn region() -> AudioRegion {
        serde_json::from_value(json!({
            "region_id":"r","position_samples":10,"length_samples":200,
            "source":"v.wav","source_path":"v.wav","source_sample_rate":24000,
            "source_frames":100,"sha256":"abc","offset_samples":0
        }))
        .unwrap()
    }

    #[test]
    fn vocal_edit_version_tracks_presence_independently_and_checks_source_coordinates() {
        let mut p = project::empty();
        let mut track = Track::new("v".into(), "Voice".into(), "audio".into());
        let mut r = region();
        assert!(json!(r).get("vocal_edit").is_none());
        r.vocal_edit = Some(
            serde_json::from_value(json!({
                "base_sample_rate":24000,"algorithm_version":1
            }))
            .unwrap(),
        );
        track.audio_regions.push(r);
        p.tracks.push(track);
        p.refresh_version();
        p.validate().unwrap();
        assert_eq!(p.minimum_app_version.as_deref(), Some("0.3.0"));
        assert_eq!(p.required_version(), Some("0.3.0"));
        assert!(!p.uses_mix_v025() && !p.uses_vocal_fx());
        let dump = project::dump(&p);
        assert_eq!(
            dump["tracks"][0]["audio_regions"][0]["vocal_edit"]["base_sample_rate"],
            24000
        );
        p.schema_version = "1.0".into();
        assert_eq!(p.validate().unwrap_err(), "vocal_edit_requires_schema_2");
        p.schema_version = "2.0".into();
        p.tracks[0].audio_regions[0]
            .vocal_edit
            .as_mut()
            .unwrap()
            .base_sample_rate = p.sample_rate;
        assert_eq!(p.validate().unwrap_err(), "invalid_vocal_sample_rate");
        let edit = p.tracks[0].audio_regions[0].vocal_edit.as_mut().unwrap();
        edit.base_sample_rate = 24000;
        edit.split_frames.push(101);
        assert_eq!(p.validate().unwrap_err(), "invalid_vocal_split");
        p.tracks[0].audio_regions[0].vocal_edit = None;
        p.refresh_version();
        assert_eq!(p.minimum_app_version, None);
    }

    #[test]
    fn vocal_edit_schema_1_rejects_raw_keys_on_load_restore_merge_replace_import_and_edit() {
        use crate::{
            protocol::Engine,
            state::{self, Session},
        };
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        let mut engine = Engine::new().unwrap();
        let create = json!({"op":"create","path":root,"schema_version":"1.0"});
        assert_eq!(engine.handle(create)["status"], "succeeded");
        let path = root.join("voice.wav");
        crate::test_fixtures::wav(&path, 24000, 16, false, 1);
        let import = json!({"op":"audio_import","track_name":"Voice","path":path});
        assert_eq!(engine.handle(import.clone())["status"], "succeeded");
        let original = json!(Session::read(&root).unwrap());
        let file = root.join("project.mproj.json");
        let id = "0123456789abcdef0123456789abcdef";
        let checkpoint = root.join(format!(".checkpoint-{id}.json"));
        let code = "vocal_edit_requires_schema_2";
        let mut catalog = Catalog::new().unwrap();
        for value in [
            Value::Null,
            json!({"base_sample_rate":24000,"algorithm_version":1}),
            json!({"analysis_id":"bad"}),
        ] {
            let mut raw = original.clone();
            raw["tracks"][0]["audio_regions"][0]["vocal_edit"] = value.clone();
            state::atomic_json(&file, &raw).unwrap();
            assert_eq!(Session::read(&root).unwrap_err(), code);
            assert_eq!(project::load(&file, &mut catalog).unwrap_err(), code);
            state::atomic_json(&checkpoint, &raw).unwrap();
            let restore = json!({"op":"project_checkpoint_restore","snapshot_id":id});
            assert_eq!(engine.handle(restore)["error_code"], code);
            for mode in ["merge", "replace"] {
                let q = json!({"op":"project_apply","mode":mode,"project":raw});
                assert_eq!(engine.handle(q)["error_code"], code);
            }
            raw["schema_version"] = json!("2.0");
            let merge = json!({"op":"project_apply","mode":"merge","project":raw});
            assert_eq!(engine.handle(merge)["error_code"], code);
            let mut q = import.clone();
            q["vocal_edit"] = value.clone();
            assert_eq!(engine.handle(q)["error_code"], code);
            let step = json!({"op":"audio_move","region_id":"region-1","track_id":"trk-1",
                "position_samples":1,"vocal_edit":value});
            assert_eq!(engine.handle(step.clone())["error_code"], code);
            let edit = json!({"op":"desktop_edit","action":"apply","track_id":"trk-1",
                "expected_revision":1,"steps":[step]});
            assert_eq!(engine.handle(edit)["error_code"], code);
            let wrapper = json!({"op":"desktop_edit","action":"undo","track_id":"trk-1",
                "expected_revision":1,"vocal_edit":value});
            assert_eq!(engine.handle(wrapper)["error_code"], code);
            assert_eq!(json!(engine.session.as_ref().unwrap().project), original);
        }
        let mut modern = original;
        modern["schema_version"] = json!("2.0");
        let edit = json!({"base_sample_rate":24000,"algorithm_version":1,"split_frames":[10]});
        modern["tracks"][0]["audio_regions"][0]["vocal_edit"] = edit;
        state::atomic_json(&file, &modern).unwrap();
        let loaded = Session::read(&root).unwrap();
        assert_eq!(loaded.minimum_app_version.as_deref(), Some("0.3.0"));
        let dump = project::dump(&loaded);
        for mode in ["merge", "replace"] {
            let applied = project::apply(&loaded, &dump, mode, &mut catalog, &root).unwrap();
            assert_eq!(project::dump(&applied), dump);
        }
    }

    #[test]
    fn audio_envelope_validation_uses_project_samples_and_omits_defaults() {
        let mut p = project::empty();
        let mut t = Track::new("v".into(), "Voice".into(), "audio".into());
        let mut r = region();
        let mut raw = json!(r);
        for key in ["gain_db", "fade_in_samples", "fade_out_samples"] {
            assert!(raw.get(key).is_none());
            assert!(r.public().get(key).is_none());
        }
        raw["extra"] = json!(1);
        assert!(serde_json::from_value::<AudioRegion>(raw).is_err());
        r.fade_in_samples = 150;
        r.fade_out_samples = 50;
        r.gain_db = -60.0;
        t.audio_regions.push(r);
        p.tracks.push(t);
        p.validate().unwrap();
        p.tracks[0].audio_regions[0].gain_db = 24.0;
        p.validate().unwrap();
        for gain in [-60.01, 24.01, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            p.tracks[0].audio_regions[0].gain_db = gain;
            assert_eq!(p.validate().unwrap_err(), "invalid_gain_db");
        }
        for (start, end) in [(150, 51), (201, 0), (0, 201), (u64::MAX, 1)] {
            let r = &mut p.tracks[0].audio_regions[0];
            r.gain_db = 0.0;
            r.fade_in_samples = start;
            r.fade_out_samples = end;
            assert_eq!(p.validate().unwrap_err(), "invalid_audio_fade");
        }
    }

    #[test]
    fn version_scans_bypassed_inserts_on_every_bus_and_track() {
        let mut p = project::empty();
        let fx = json!({"effect_id":"comp","parameters":{"blend":0.5},"bypassed":true});
        for key in ["groups", "returns"] {
            p.mix_buses = Some(json!({(key):[{"effects":[]},{"effects":[fx]}]}));
            // A group already requires 0.2.5, so check its inserts independently.
            assert_eq!(p.features().inserts, AppVersion::V022);
        }
        p.mix_buses = None;
        p.master.effects.push(Effect::from_value(&fx).unwrap());
        assert_eq!(p.required_version(), Some("0.2.2"));
        p.tracks
            .push(Track::new("a".into(), "A".into(), "audio".into()));
        p.tracks
            .push(Track::new("b".into(), "B".into(), "audio".into()));
        p.tracks[1].effects = std::mem::take(&mut p.master.effects);
        assert_eq!(p.required_version(), Some("0.2.2"));
    }

    #[test]
    fn version_vocal_fx_includes_bypassed_effects_and_unattached_profiles() {
        for id in ["noise_reduction", "deesser"] {
            let mut p = project::empty();
            let mut effect = Effect::new(id).unwrap();
            effect.bypassed = true;
            p.master.effects.push(effect.clone());
            p.refresh_version();
            assert_eq!(p.minimum_app_version.as_deref(), Some("0.3.0"));
            assert!(!p.uses_mix_v025());
            p.master.effects.clear();
            let mut track = Track::new("voice".into(), "Voice".into(), "audio".into());
            track.effects.push(effect.clone());
            p.tracks.push(track);
            p.refresh_version();
            assert_eq!(p.minimum_app_version.as_deref(), Some("0.3.0"));
            p.tracks[0].effects.clear();
            for field in ["groups", "returns"] {
                p.mix_buses = Some(json!({(field):[{"bus_id":"voice_bus","effects":[effect]}]}));
                p.refresh_version();
                assert_eq!(p.minimum_app_version.as_deref(), Some("0.3.0"));
                p.validate().unwrap();
            }
        }
        let mut p = project::empty();
        let digest = "a".repeat(64);
        let profile = crate::dsp::effects::noise_reduction::analyze_noise_profile(
            &[[0.; 2]; 1024],
            p.sample_rate,
            &digest,
            0,
        )
        .unwrap();
        p.master.noise_profiles.insert("room".into(), profile);
        p.refresh_version();
        assert_eq!(p.minimum_app_version.as_deref(), Some("0.3.0"));
        assert!(!p.uses_mix_v025());
        p.validate().unwrap();
    }

    #[test]
    fn version_envelopes_outweigh_spatial_mode_without_enabling_mix_features() {
        let mut p = project::empty();
        let mut spatial = Effect::new("reverb").unwrap();
        spatial.spatial_mode = Some("plate".into());
        spatial.bypassed = true;
        p.master.effects.push(spatial);
        p.tracks
            .push(Track::new("a".into(), "A".into(), "audio".into()));
        p.tracks
            .push(Track::new("b".into(), "B".into(), "audio".into()));
        p.tracks[1].audio_regions.push(region());
        assert_eq!(p.required_version(), Some("0.2.5"));
        for key in ["gain_db", "fade_in_samples", "fade_out_samples"] {
            let mut raw = json!(region());
            raw[key] = json!(1);
            p.tracks[1].audio_regions[0] = serde_json::from_value(raw).unwrap();
            p.refresh_version();
            assert_eq!(p.minimum_app_version.as_deref(), Some("0.3.0"));
            assert_eq!(p.required_version(), Some("0.3.0"));
            assert!(p.uses_mix_v025());
        }
        p.master.effects.clear();
        assert!(!p.uses_mix_v025());
        assert_eq!(p.required_version(), Some("0.3.0"));
        p.tracks[1].audio_regions.clear();
        p.refresh_version();
        assert!(p.minimum_app_version.is_none());
    }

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
