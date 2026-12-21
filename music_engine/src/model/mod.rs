pub mod automation;
pub mod clips;
pub mod midi;
pub mod timeline;
mod version;
pub mod vocal_edit;
use crate::dsp::effects::{self, noise_reduction::NoiseProfile, Effect};
pub use midi::PitchBendEvent;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
pub use timeline::Timeline;
pub use vocal_edit::VocalEditSpec;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Mix {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "trim_db"
    )]
    pub input_trim_db: Option<f64>,
    pub gain_db: f64,
    pub pan: f64,
    pub mute: bool,
    pub solo: bool,
}
// An omitted trim is unity. Explicit null must not silently clear a saved trim.
fn trim_db<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
    f64::deserialize(d).map(Some)
}
impl Default for Mix {
    fn default() -> Self {
        Self {
            input_trim_db: None,
            gain_db: 0.,
            pan: 0.,
            mute: false,
            solo: false,
        }
    }
}
impl Mix {
    pub fn public(&self) -> Value {
        let mut mix = serde_json::to_value(self).unwrap();
        mix["gain_linear"] = json!(10f64.powf(self.gain_db / 20.));
        mix
    }
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Master {
    #[serde(flatten)]
    pub mix: Mix,
    pub effects: Vec<Effect>,
    // Project-wide storage. The master strip is serialized in native projects
    // and already participates in routing snapshots and transaction scope.
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        deserialize_with = "read_noise_profiles"
    )]
    pub noise_profiles: BTreeMap<String, NoiseProfile>,
}

pub const MAX_NOISE_PROFILES: usize = 32;

pub fn valid_noise_profile_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn noise_profile_id(value: &Value) -> Res<&str> {
    value
        .as_str()
        .filter(|id| valid_noise_profile_id(id))
        .ok_or_else(|| "invalid_noise_profile_id".into())
}

pub(crate) fn read_noise_profiles<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<BTreeMap<String, NoiseProfile>, D::Error> {
    use serde::de::{Error, MapAccess, Visitor};
    struct Profiles;
    impl<'de> Visitor<'de> for Profiles {
        type Value = BTreeMap<String, NoiseProfile>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "at most {MAX_NOISE_PROFILES} noise profiles keyed by ID")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Self::Value, A::Error> {
            let mut profiles = BTreeMap::new();
            while let Some(id) = access.next_key::<String>()? {
                if profiles.len() == MAX_NOISE_PROFILES {
                    return Err(A::Error::custom("noise_profile_budget_exceeded"));
                }
                if !valid_noise_profile_id(&id) || profiles.contains_key(&id) {
                    return Err(A::Error::custom("invalid_noise_profile_id"));
                }
                profiles.insert(id, access.next_value()?);
            }
            Ok(profiles)
        }
    }
    d.deserialize_map(Profiles)
}

// Inspect raw fields before defaulting or omitting them in a legacy document.
pub(crate) fn check_legacy_vocal_fx(input: &Value) -> Res<()> {
    if input.get("noise_profiles").is_some() || input["master"].get("noise_profiles").is_some() {
        return err("noise_profiles_require_schema_2");
    }
    let buses = &input["mix_buses"];
    let strips = input["tracks"]
        .as_array()
        .into_iter()
        .flatten()
        .chain([&input["master"], &buses["master"]])
        .chain(
            ["groups", "returns"]
                .into_iter()
                .flat_map(|k| buses[k].as_array().into_iter().flatten()),
        );
    if strips
        .flat_map(|strip| strip["effects"].as_array().into_iter().flatten())
        .any(|e| {
            e.get("profile_id").is_some()
                || e["effect_id"]
                    .as_str()
                    .is_some_and(effects::is_vocal_effect)
        })
    {
        return err("effect_requires_schema_2");
    }
    Ok(())
}
impl std::ops::Deref for Master {
    type Target = Mix;
    fn deref(&self) -> &Mix {
        &self.mix
    }
}
impl std::ops::DerefMut for Master {
    fn deref_mut(&mut self) -> &mut Mix {
        &mut self.mix
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Note {
    pub note_id: u64,
    pub pitch: u8,
    pub start: f64,
    pub length: f64,
    pub velocity: u8,
    pub channel: u8,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cc {
    pub controller: u8,
    pub channel: u8,
    pub beat: f64,
    pub value: u8,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub sound_id: String,
    pub preset_id: String,
    pub midi_channel: u8,
    pub availability: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}
impl Binding {
    pub fn for_schema(mut self, schema: &str) -> Self {
        if schema == "1.0" {
            self.resource_digest = None;
            self.catalog_revision = None;
            self.display_name = None;
        }
        self
    }
    pub fn check_digest(&self, q: &Value) -> Res<()> {
        if q.get("resource_digest")
            .is_some_and(|v| v.as_str() != self.resource_digest.as_deref())
        {
            return err("missing_dependency");
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AudioRegion {
    pub region_id: String,
    pub position_samples: u64,
    pub length_samples: u64,
    pub source: String,
    pub source_path: String,
    pub source_sample_rate: u32,
    pub source_frames: u64,
    pub sha256: String,
    pub offset_samples: u64,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub gain_db: f64,
    /// Both fades count project-rate samples inward from the region edges,
    /// in the same coordinates as length_samples. They may meet but not overlap.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub fade_in_samples: u64,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub fade_out_samples: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vocal_edit: Option<VocalEditSpec>,
    /// Source-wide synthesis inputs before the first cut, until this half is edited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vocal_split_context: Option<Box<VocalEditSpec>>,
}
fn is_zero<T: Default + PartialEq>(value: &T) -> bool {
    *value == T::default()
}
impl AudioRegion {
    pub fn vocal_synthesis_edit(&self) -> Option<&VocalEditSpec> {
        self.vocal_split_context
            .as_deref()
            .or(self.vocal_edit.as_ref())
    }

    pub fn has_vocal_fields(raw: &Value) -> bool {
        raw.get("vocal_edit").is_some() || raw.get("vocal_split_context").is_some()
    }

    // Check before serde erases explicit nulls and zeros.
    pub fn check_legacy_fields(raw: &Value) -> Res<()> {
        if Self::has_vocal_fields(raw) {
            return err("vocal_edit_requires_schema_2");
        }
        if ["gain_db", "fade_in_samples", "fade_out_samples"]
            .iter()
            .any(|key| raw.get(key).is_some())
        {
            return err("audio_envelope_requires_schema_2");
        }
        Ok(())
    }

    pub fn has_envelope(&self) -> bool {
        self.gain_db != 0.0 || self.fade_in_samples != 0 || self.fade_out_samples != 0
    }

    pub fn validate_envelope(&self, modern: bool) -> Res<()> {
        if !modern && self.has_envelope() {
            return err("audio_envelope_requires_schema_2");
        }
        if !self.gain_db.is_finite() || !(-60.0..=24.0).contains(&self.gain_db) {
            return err("invalid_gain_db");
        }
        if self
            .fade_in_samples
            .checked_add(self.fade_out_samples)
            .is_none_or(|sum| sum > self.length_samples)
        {
            return err("invalid_audio_fade");
        }
        Ok(())
    }

    pub fn public(&self) -> Value {
        let mut region = json!({"region_id":self.region_id,"position_samples":self.position_samples,"length_samples":self.length_samples,"offset_samples":self.offset_samples,"source":self.source});
        if self.gain_db != 0.0 {
            region["gain_db"] = json!(self.gain_db);
        }
        if self.fade_in_samples != 0 {
            region["fade_in_samples"] = json!(self.fade_in_samples);
        }
        if self.fade_out_samples != 0 {
            region["fade_out_samples"] = json!(self.fade_out_samples);
        }
        region
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Track {
    pub track_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_bus: Option<String>,
    pub name: String,
    pub kind: String,
    pub mix: Mix,
    pub sound_binding: Option<Binding>,
    pub notes: Vec<Note>,
    pub cc: Vec<Cc>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pitch_bend: Vec<PitchBendEvent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub clips: Vec<clips::Clip>,
    pub audio_regions: Vec<AudioRegion>,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub effects: Vec<Effect>,
    #[serde(default)]
    pub automation: Vec<automation::Automation>,
}
impl Track {
    pub fn new(id: String, name: String, kind: String) -> Self {
        Self {
            track_id: id,
            output_bus: None,
            name,
            kind,
            mix: Mix::default(),
            sound_binding: None,
            notes: vec![],
            cc: vec![],
            pitch_bend: vec![],
            clips: vec![],
            audio_regions: vec![],
            role: String::new(),
            effects: vec![],
            automation: vec![],
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Project {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_identity: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum_app_version: Option<String>,
    pub schema_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mix_buses: Option<Value>,
    pub session_id: String,
    pub name: String,
    pub sample_rate: u32,
    pub revision: u64,
    pub dirty: bool,
    pub next_track_seq: u64,
    pub next_note_id: u64,
    pub next_region_seq: u64,
    pub timeline: Timeline,
    pub master: Master,
    pub tracks: Vec<Track>,
}
pub type Res<T> = Result<T, String>;
pub fn err<T>(s: &str) -> Res<T> {
    Err(s.to_owned())
}
pub fn string<'a>(q: &'a Value, key: &str) -> Res<&'a str> {
    q.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("invalid_input".into())
}
pub fn number(q: &Value, key: &str, code: &str) -> Res<f64> {
    q.get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .ok_or(code.into())
}
pub fn integer(q: &Value, key: &str, max: u64, code: &str) -> Res<u64> {
    let v = number(q, key, code)?;
    if v < 0. || v.fract() != 0. || v > max as f64 {
        return err(code);
    }
    Ok(v as u64)
}
pub fn optional_num(q: &Value, key: &str, default: f64, code: &str) -> Res<f64> {
    if q.get(key).is_some() {
        number(q, key, code)
    } else {
        Ok(default)
    }
}
pub fn optional_int(q: &Value, key: &str, default: u64, max: u64, code: &str) -> Res<u64> {
    if q.get(key).is_some() {
        integer(q, key, max, code)
    } else {
        Ok(default)
    }
}
pub fn boolean(q: &Value, key: &str, default: bool) -> Res<bool> {
    match q.get(key) {
        None => Ok(default),
        Some(Value::Bool(b)) => Ok(*b),
        _ => err("invalid_input"),
    }
}
pub fn quantize(v: f64) -> f64 {
    (v * 1920.).round() / 1920.
}
pub fn transport(summary: bool) -> Value {
    if summary {
        json!({"backend":"None (Dummy)","realtime_available":false,"state":"stopped","position_samples":0,"loop_enabled":false})
    } else {
        json!({"backend":"None (Dummy)","state":"stopped","position_samples":0,"loop_enabled":false,"loop_start_samples":0,"loop_end_samples":0})
    }
}
pub fn schema(value: Option<&Value>, default: &str) -> Res<String> {
    match value {
        None => Ok(default.into()),
        Some(Value::String(v)) if matches!(v.as_str(), "1.0" | "2.0") => Ok(v.clone()),
        _ => err("unsupported_schema_version"),
    }
}
impl Project {
    pub fn track(&self, id: &str) -> Res<&Track> {
        self.tracks
            .iter()
            .find(|t| t.track_id == id)
            .ok_or("track_missing".into())
    }
    pub fn track_mut(&mut self, id: &str) -> Res<&mut Track> {
        self.tracks
            .iter_mut()
            .find(|t| t.track_id == id)
            .ok_or("track_missing".into())
    }
    pub(crate) fn omit_empty_extensions(&mut self) {
        if let Some(Value::Object(buses)) = &mut self.mix_buses {
            let mut cleared = false;
            for k in ["groups", "send_automation"] {
                if buses
                    .get(k)
                    .and_then(Value::as_array)
                    .is_some_and(Vec::is_empty)
                {
                    buses.remove(k);
                    cleared = true;
                }
            }
            if let Some(Value::Object(master)) = buses.get_mut("master") {
                if master
                    .get("gain_automation")
                    .and_then(Value::as_array)
                    .is_some_and(Vec::is_empty)
                {
                    master.remove("gain_automation");
                    if master.is_empty() {
                        buses.remove("master");
                    }
                    cleared = true;
                }
            }
            if cleared && buses.is_empty() {
                self.mix_buses = None;
            }
        }
    }

    pub fn validate(&self) -> Res<()> {
        if !matches!(self.schema_version.as_str(), "1.0" | "2.0") {
            return err("unsupported_schema_version");
        }
        if self.schema_version == "1.0" && !self.master.noise_profiles.is_empty() {
            return err("noise_profiles_require_schema_2");
        }
        if self.master.noise_profiles.len() > MAX_NOISE_PROFILES {
            return err("noise_profile_budget_exceeded");
        }
        if self
            .master
            .noise_profiles
            .keys()
            .any(|id| !valid_noise_profile_id(id))
        {
            return err("invalid_noise_profile_id");
        }
        let has_routing =
            self.mix_buses.is_some() || self.tracks.iter().any(|t| t.output_bus.is_some());
        if self.schema_version == "1.0" && has_routing {
            return err("unsupported_mix_buses");
        }
        if self.session_id.is_empty() || !(8000..=192000).contains(&self.sample_rate) {
            return err("invalid_project");
        }
        if self.master.input_trim_db.is_some() {
            return err("input_trim_requires_track");
        }
        if self
            .minimum_app_version
            .as_deref()
            .is_some_and(|v| Some(v) != self.required_version())
        {
            return err("unsupported_app_version");
        }
        midi::validate_pitch_bends(self)?;
        self.timeline.validate()?;
        crate::dsp::effects::validate_chain(&self.master.effects, self.schema_version == "2.0")?;
        let mut tids = std::collections::HashSet::new();
        let mut nids = std::collections::HashSet::new();
        for m in std::iter::once(&self.master.mix).chain(self.tracks.iter().map(|t| &t.mix)) {
            if !m.gain_db.is_finite()
                || !(-120. ..=6.).contains(&m.gain_db)
                || !m.pan.is_finite()
                || !(-1. ..=1.).contains(&m.pan)
            {
                return err("invalid_project");
            }
        }
        let mut clip_ids = std::collections::HashSet::new();
        for t in &self.tracks {
            if let Some(trim) = t.mix.input_trim_db {
                if self.schema_version != "2.0" {
                    return err("input_trim_requires_schema_2");
                }
                if !(-24.0..=24.0).contains(&trim) {
                    return err("invalid_input_trim_db");
                }
            }
            if !t.clips.is_empty()
                && (t.kind != "midi"
                    || !t.notes.is_empty()
                    || !t.cc.is_empty()
                    || !t.pitch_bend.is_empty()
                    || t.clips
                        .iter()
                        .any(|c| !c.valid() || !clip_ids.insert(&c.clip_id)))
            {
                return err("invalid_clip");
            }
            crate::dsp::effects::validate_chain(&t.effects, self.schema_version == "2.0")?;
            let mut lanes = std::collections::HashSet::new();
            for a in &t.automation {
                a.validate()?;
                let key = (
                    &a.parameter,
                    if a.parameter == "cc" {
                        a.controller
                    } else {
                        None
                    },
                    if a.parameter == "cc" { a.channel } else { 0 },
                );
                if !lanes.insert(key) {
                    return err("invalid_automation");
                }
            }
            if t.track_id.is_empty()
                || matches!(t.track_id.as_str(), "master" | "master_bus")
                || t.name.trim().is_empty()
                || !tids.insert(&t.track_id)
                || !matches!(t.kind.as_str(), "midi" | "audio")
            {
                return err("invalid_project");
            }
            if (t.kind == "audio"
                && (!t.notes.is_empty()
                    || !t.cc.is_empty()
                    || !t.pitch_bend.is_empty()
                    || t.sound_binding.is_some()
                    || t.automation.iter().any(|a| a.parameter == "cc")))
                || (t.kind == "midi" && !t.audio_regions.is_empty())
            {
                return err("invalid_track_content");
            }
            for n in t.notes.iter().chain(t.clips.iter().flat_map(|c| &c.notes)) {
                if !nids.insert(n.note_id)
                    || n.note_id >= self.next_note_id
                    || n.pitch > 127
                    || n.velocity > 127
                    || n.channel > 15
                    || !n.start.is_finite()
                    || n.start < 0.
                    || !n.length.is_finite()
                    || n.length <= 0.
                    || !(n.start + n.length).is_finite()
                {
                    return err("invalid_project");
                }
            }
            for c in t.cc.iter().chain(t.clips.iter().flat_map(|c| &c.cc)) {
                if c.controller > 127
                    || c.value > 127
                    || c.channel > 15
                    || !c.beat.is_finite()
                    || c.beat < 0.
                {
                    return err("invalid_project");
                }
            }
            if let Some(b) = &t.sound_binding {
                let valid = match (&b.resource_digest, b.catalog_revision, &b.display_name) {
                    (None, None, None) => self.schema_version == "1.0",
                    (Some(d), Some(rev), Some(name)) => {
                        self.schema_version == "2.0"
                            && rev < (1 << 53)
                            && !name.is_empty()
                            && d.len() == 64
                            && d.bytes()
                                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                    }
                    _ => false,
                };
                if !valid || b.midi_channel > 15 {
                    return err("invalid_project");
                }
            }
            for a in &t.audio_regions {
                if a.vocal_split_context.is_some() && a.vocal_edit.is_none() {
                    return err("invalid_vocal_edit");
                }
                for edit in [a.vocal_edit.as_ref(), a.vocal_split_context.as_deref()]
                    .into_iter()
                    .flatten()
                {
                    if self.schema_version != "2.0" {
                        return err("vocal_edit_requires_schema_2");
                    }
                    if edit.base_sample_rate != a.source_sample_rate {
                        return err("invalid_vocal_sample_rate");
                    }
                    edit.validate(Some(a.source_frames))?;
                }
                a.validate_envelope(self.schema_version == "2.0")?;
                if a.length_samples == 0
                    || a.source_sample_rate == 0
                    || a.source_frames == 0
                    || a.position_samples.checked_add(a.length_samples).is_none()
                    || a.offset_samples
                        .checked_add(a.length_samples)
                        .is_none_or(|end| {
                            end > (a.source_frames as f64 * self.sample_rate as f64
                                / a.source_sample_rate as f64)
                                .round() as u64
                        })
                {
                    return err("invalid_project");
                }
            }
        }
        if self.schema_version == "1.0" {
            for e in self
                .tracks
                .iter()
                .flat_map(|t| &t.effects)
                .chain(&self.master.effects)
            {
                let base = crate::dsp::effects::specs(&e.effect_id)?;
                if matches!(e.effect_id.as_str(), "ms_width" | "saturation")
                    || e.parameters
                        .keys()
                        .any(|k| !base.iter().any(|(key, ..)| key == k))
                {
                    return err("effect_requires_schema_2");
                }
            }
        }
        if self
            .mix_buses
            .as_ref()
            .is_some_and(|b| b.get("groups").is_some())
            || self.uses_mix_v025()
            || self.uses_vocal_fx()
        {
            crate::dsp::routing::Graph::validate_edit(self)?;
        } else if has_routing {
            crate::dsp::routing::Graph::build(self)?;
        }
        Ok(())
    }
}
