pub(crate) mod auth;
mod library;
mod mapping;
pub mod pack;
pub(crate) mod pool;
mod sample;
pub(crate) mod sampler;
pub mod sf2;
mod sfz;
mod wavkit;
use crate::{model::*, state};
use auth::{environment_roots, open_authorized_sound_file, requested_roots, AuthorizedFile, Scope};
pub(crate) use pool::{Asset, RenderBudget};
use sampler::SamplerInstrument;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

struct LoadedSampler {
    instrument: SamplerInstrument,
    dependencies: Vec<auth::Dependency>,
    name: Option<String>,
    ignored_opcodes: BTreeMap<String, usize>,
}

enum SamplerFormat {
    WavKit,
    Sfz,
}

impl SamplerFormat {
    fn from_name(name: &str) -> Option<Self> {
        match name {
            "wavkit" => Some(Self::WavKit),
            "sfz" => Some(Self::Sfz),
            _ => None,
        }
    }

    fn of(resource: &Value) -> Option<Self> {
        Self::from_name(resource["format"].as_str()?)
    }

    fn load(&self, path: &Path, scope: Scope<'_>) -> Res<LoadedSampler> {
        let scope = Scope {
            allow_leaf_alias: false,
            ..scope
        };
        match self {
            Self::WavKit => wavkit::load(path, scope),
            Self::Sfz => sfz::load(path, scope),
        }
    }

    fn presets(&self, name: Option<&str>, supplied: Option<&Value>) -> Res<Vec<Value>> {
        let (id, label, channel, category) = match self {
            Self::WavKit => ("wavkit.default", name.unwrap_or("Kit"), 9, "drums"),
            Self::Sfz => ("sfz.default", "Instrument", 0, "instrument"),
        };
        let Some(presets) = supplied else {
            return Ok(vec![json!({
                "preset_id":id, "label":label, "midi_channel":channel, "category":category
            })]);
        };
        let a = presets
            .as_array()
            .filter(|a| a.len() == 1)
            .ok_or("invalid_presets")?;
        let mut p = a[0].clone();
        let id = p["preset_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("invalid_presets")?;
        optional_int(&p, "midi_channel", channel, 15, "invalid_presets")?;
        match (p.get("bank"), p.get("program")) {
            (Some(_), Some(_)) => {
                optional_int(&p, "bank", 0, 16383, "invalid_presets")?;
                optional_int(&p, "program", 0, 127, "invalid_presets")?;
            }
            (None, None) => {}
            _ => return err("invalid_presets"),
        }
        if p.get("label").is_none() {
            p["label"] = json!(id);
        }
        if p.get("midi_channel").is_none() {
            p["midi_channel"] = json!(channel);
        }
        if p.get("category").is_none() {
            p["category"] = json!(category);
        }
        Ok(vec![p])
    }
}

fn sampler_diagnostics(resource: &mut Value, ignored: &BTreeMap<String, usize>) {
    if ignored.is_empty() {
        resource.as_object_mut().unwrap().remove("ignored_opcodes");
    } else {
        resource["ignored_opcodes"] = json!(ignored);
    }
}

pub(crate) enum ResolvedSound {
    Sf2 {
        binding: Binding,
        file: AuthorizedFile,
        bank: u32,
        program: u8,
        fallback: bool,
    },
    Sampler {
        binding: Binding,
        instrument: SamplerInstrument,
        version: u64,
        gm: Option<(u32, u8)>,
        fallback: bool,
    },
}

impl ResolvedSound {
    pub fn into_binding(self) -> (Binding, bool) {
        match self {
            Self::Sf2 {
                binding, fallback, ..
            }
            | Self::Sampler {
                binding, fallback, ..
            } => (binding, fallback),
        }
    }

    pub fn midi_program(&self) -> Option<(u32, u8)> {
        match self {
            Self::Sf2 { bank, program, .. } => Some((*bank, *program)),
            Self::Sampler { gm, .. } => *gm,
        }
    }
}

#[derive(Clone)]
pub struct Catalog {
    pub resources: Vec<Value>,
    manifest: Option<PathBuf>,
    revision: u64,
    user_revision: u64,
    user_manifest: Option<PathBuf>,
    project_root: Option<PathBuf>,
    packs: Vec<Value>,
    packs_manifest: Option<PathBuf>,
}
pub fn host() -> Value {
    json!({"lv2_path_available":false,"vamp_path_available":false,"dummy_backend_available":true,"lv2_reason":"native SF2 synthesis; LV2 unavailable","vamp_reason":"native offline export; Vamp not required"})
}
fn public(r: &Value) -> Value {
    let mut v = r.clone();
    if let Some(fields) = v.as_object_mut() {
        fields.retain(|key, _| !key.starts_with("internal_"));
    }
    v
}
impl Catalog {
    pub fn new() -> Res<Self> {
        let mut resources: Vec<Value> = serde_json::from_str(include_str!("builtin.json")).unwrap();
        let path = std::env::var("HME_FLUIDR3_GM_SF2")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/usr/share/soundfonts/FluidR3_GM.sf2".into());
        resources[0]["internal_path"] = json!(state::absolute(Path::new(&path))?);
        resources[0]["loader"] = json!("native.oxisynth");
        resources[0]["plugin_uri"] = json!("");
        resources[1]["availability"] = json!("unsupported");
        resources[1]["reason"] = json!("LV2 deferred to Wave 4");
        resources[2]["loader"] = json!("native.symphonia");
        let manifest = std::env::var("HME_SOUND_REGISTRY")
            .ok()
            .filter(|s| !s.is_empty())
            .map(|s| state::absolute(Path::new(&s)))
            .transpose()?;
        let mut c = Self {
            resources,
            manifest,
            revision: 0,
            user_revision: 0,
            project_root: None,
            user_manifest: std::env::var_os("HME_USER_SOUND_REGISTRY")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from),
            packs: vec![],
            packs_manifest: None,
        };
        c.refresh()?;
        Ok(c)
    }
    #[cfg(test)]
    pub fn test_registry(&mut self, path: PathBuf) {
        self.manifest = Some(path);
    }
    fn read_registry(&mut self) -> Res<()> {
        if let Some(p) = &self.manifest {
            let persisted = if p.try_exists().map_err(|_| "manifest_read_failed")? {
                let v: Value = state::read_json_path(p, "manifest_read_failed")?;
                self.revision = v["catalog_revision"].as_u64().unwrap_or(0);
                v["sounds"]
                    .as_array()
                    .filter(|a| a.iter().all(Value::is_object))
                    .cloned()
                    .ok_or("manifest_read_failed")?
            } else {
                self.revision = 0;
                vec![]
            };
            self.resources.retain(|r| r["builtin"] == true);
            for mut r in persisted {
                r["builtin"] = json!(false);
                if !self
                    .resources
                    .iter()
                    .any(|b| b["builtin"] == true && b["sound_id"] == r["sound_id"])
                {
                    self.resources.push(r);
                }
            }
        }
        self.overlays()
    }
    pub fn refresh(&mut self) -> Res<()> {
        self.read_registry()?;
        self.inspect_resources();
        Ok(())
    }
    fn inspect_resources(&mut self) {
        for r in &mut self.resources {
            Self::inspect_resource(r);
            library::inspect(r);
        }
    }
    fn inspect_resource(r: &mut Value) {
        if r["format"] == "sf2" {
            r["loader"] = json!("native.oxisynth");
            r["plugin_uri"] = json!("");
            let native = Self::open_resource(r)
                .and_then(|f| sf2::presets(&f.file))
                .ok();
            let valid = native.is_some();
            if r["builtin"] == true {
                let mut presets: Vec<Value> =
                    serde_json::from_str::<Vec<Value>>(include_str!("builtin.json")).unwrap()[0]
                        ["presets"]
                        .as_array()
                        .unwrap()
                        .clone();
                if let Some(native) = native {
                    presets.extend(native);
                }
                r["presets"] = json!(presets);
            }
            r["availability"] = json!(if valid { "available" } else { "missing" });
            r["reason"] = json!(if valid {
                ""
            } else {
                "SF2 missing or invalid RIFF/sfbk/phdr"
            });
        } else if let Some(format) = SamplerFormat::of(r) {
            r["loader"] = json!("native.sampler");
            let validated = Self::open_sampler(r, &format).map(|sampler| {
                sampler_diagnostics(r, &sampler.ignored_opcodes);
            });
            r["availability"] = json!(if validated.is_ok() {
                "available"
            } else {
                "missing"
            });
            r["reason"] = json!(validated.err().unwrap_or_default());
        } else if r["format"] == "lv2" {
            r["availability"] = json!("unsupported");
            r["reason"] = json!("LV2 unavailable");
        }
    }
    pub fn public(&self) -> Vec<Value> {
        self.resources.iter().map(public).collect()
    }
    pub fn find(&self, id: &str) -> Res<&Value> {
        self.resources
            .iter()
            .find(|r| r["sound_id"] == id)
            .ok_or("sound_id_missing".into())
    }
    pub(crate) fn resolve(&self, id: &str, preset: &str, fallback: bool) -> Res<ResolvedSound> {
        let mut r = self.find(id)?;
        let mut fb = false;
        if r["availability"] != "available" && fallback {
            if let Some(f) = r["fallback_sound_id"].as_str().filter(|s| !s.is_empty()) {
                r = self.find(f)?;
                fb = true;
            }
        }
        let sampler_format = SamplerFormat::of(r);
        if r["format"] != "sf2" && sampler_format.is_none() {
            return err("sound_unsupported");
        }
        if r["availability"] != "available" {
            return err("sound_missing");
        }
        let ps = r["presets"].as_array().ok_or("invalid_presets")?;
        let p = if preset.is_empty() {
            ps.first()
        } else {
            ps.iter().find(|p| p["preset_id"] == preset)
        }
        .ok_or("preset_id_invalid")?;
        let gm = match (p.get("bank"), p.get("program")) {
            (Some(_), Some(_)) => Some((
                integer(p, "bank", 16383, "invalid_presets")? as u32,
                integer(p, "program", 127, "invalid_presets")? as u8,
            )),
            (None, None) => None,
            _ => return err("invalid_presets"),
        };
        let default_channel = match sampler_format {
            Some(SamplerFormat::WavKit) => 9,
            None if gm.is_some_and(|(bank, _)| bank == 128) => 9,
            _ => 0,
        };
        let binding = Binding {
            sound_id: r["sound_id"].as_str().ok_or("sound_id_missing")?.into(),
            preset_id: p["preset_id"].as_str().ok_or("invalid_presets")?.into(),
            midi_channel: optional_int(p, "midi_channel", default_channel, 15, "invalid_presets")?
                as u8,
            availability: "available".into(),
            resource_digest: Some(Self::identity(r)?),
            catalog_revision: Some(if r["internal_origin"] == "user" {
                self.user_revision
            } else {
                self.catalog_revision()
            }),
            display_name: Some(string(r, "name")?.into()),
        };
        if let Some(format) = sampler_format {
            let sampler = Self::open_sampler(r, &format)?;
            let version = mapping::resource_version(&sampler.dependencies);
            return Ok(ResolvedSound::Sampler {
                binding,
                instrument: sampler.instrument,
                version,
                gm,
                fallback: fb,
            });
        }
        let (bank, program) = gm.ok_or("invalid_presets")?;
        let file = Self::open_resource(r)?;
        if !sf2::presets(&file.file)?
            .iter()
            .any(|p| p["bank"] == bank && p["program"] == program)
        {
            return err("preset_id_invalid");
        }
        file.verify()?;
        Ok(ResolvedSound::Sf2 {
            binding,
            file,
            bank,
            program,
            fallback: fb,
        })
    }
    // Read registry and pack metadata as a consistent pair. Parse external
    // resources after releasing the flocks, then compare the pair at commit.
    fn snapshot(&self) -> Res<Self> {
        let mut snapshot = self.clone();
        let _guards = snapshot.locks()?;
        snapshot.read_registry()?;
        snapshot.read_packs()?;
        Ok(snapshot)
    }
    fn unchanged(&self) -> Res<(bool, Option<(fs::File, fs::File)>)> {
        let mut current = self.clone();
        let guards = current.locks()?;
        if self.manifest.is_none() {
            return Ok((true, guards));
        }
        current.read_registry()?;
        current.read_packs()?;
        Ok((
            current.revision == self.revision
                && current.user_revision == self.user_revision
                && current.manifest == self.manifest
                && current.packs_manifest == self.packs_manifest
                && current.resources == self.resources
                && current.packs == self.packs,
            guards,
        ))
    }
    fn transaction<T>(&mut self, change: impl Fn(&mut Self) -> Res<T>) -> Res<T> {
        for _ in 0..16 {
            let snapshot = self.snapshot()?;
            let mut next = snapshot.clone();
            next.inspect_resources();
            next.bump()?;
            let result = change(&mut next)?;
            let (unchanged, _guards) = snapshot.unchanged()?;
            if !unchanged {
                continue;
            }
            for r in &mut next.resources {
                if let Some(dependencies) = r
                    .as_object_mut()
                    .and_then(|o| o.remove("internal_pending_dependencies"))
                {
                    Self::recheck_resource(r, &dependencies)?;
                }
            }
            next.write_registry()?;
            *self = next;
            return Ok(result);
        }
        err("ENGINE_BUSY")
    }
    fn recheck_resource(r: &Value, dependencies: &Value) -> Res<()> {
        let dependencies = serde_json::from_value::<Vec<auth::Dependency>>(dependencies.clone())
            .map_err(|_| "sound_source_changed")?;
        let allowed = Self::recorded_roots(r)?;
        let env = environment_roots()?;
        auth::recheck(&dependencies, Self::scope(r, &allowed, &env))
    }
    pub fn artifact(&self, path: &Path, create_parent: bool) -> Res<state::Target> {
        let packs = self.packs_path();
        let canonical_packs = self
            .manifest
            .as_ref()
            .and_then(|p| p.canonicalize().ok())
            .map(|p| p.with_file_name("sound_packs.json"));
        let closure = self
            .project_root
            .as_ref()
            .map(|p| p.join("sound-closure.json"));
        let protected: Vec<_> = self
            .manifest
            .as_deref()
            .into_iter()
            .chain(self.user_manifest.as_deref())
            .chain(closure.as_deref())
            .chain(
                self.resources
                    .iter()
                    .filter_map(|r| r["internal_path"].as_str().map(Path::new)),
            )
            .chain(packs.as_deref())
            .chain(canonical_packs.as_deref())
            .chain(
                self.resources
                    .iter()
                    .filter_map(|r| r["internal_dependencies"].as_array())
                    .flatten()
                    .filter_map(|d| d["path"].as_str().map(Path::new)),
            )
            .collect();
        state::Target::artifact(path, &protected, create_parent)
    }
    pub fn recover(&mut self) -> Res<()> {
        let mut next = self.snapshot()?;
        next.inspect_resources();
        *self = next;
        Ok(())
    }
    fn scope<'a>(r: &'a Value, roots: &'a [PathBuf], env: &'a [PathBuf]) -> Scope<'a> {
        Scope {
            base_root: r["internal_pack_root"].as_str().map(Path::new),
            allowed_roots: roots,
            environment_roots: if r["builtin"] == true { &[] } else { env },
            allow_leaf_alias: r["format"] == "sf2" && r["managed"] != true,
            managed: r["managed"] == true,
        }
    }
    fn recorded_roots(r: &Value) -> Res<Vec<PathBuf>> {
        r.get("internal_allowed_roots")
            .map(|v| serde_json::from_value(v.clone()).map_err(|_| "invalid_allowed_roots".into()))
            .unwrap_or_else(|| Ok(vec![]))
    }
    fn open_resource(r: &Value) -> Res<AuthorizedFile> {
        let path = Path::new(r["internal_path"].as_str().ok_or("sf2_missing")?);
        let allowed = Self::recorded_roots(r)?;
        let env = if r["builtin"] == true {
            vec![]
        } else {
            environment_roots()?
        };
        let file = open_authorized_sound_file(path, Self::scope(r, &allowed, &env), "sf2_missing")?;
        if r.get("internal_pack_source").is_some() && file.canonical_path != path {
            return err("invalid_pack_path_escape");
        }
        sf2::check_size(&file)?;
        Ok(file)
    }
    fn open_sampler(r: &Value, format: &SamplerFormat) -> Res<LoadedSampler> {
        let path = Path::new(r["internal_path"].as_str().ok_or(match format {
            SamplerFormat::WavKit => "wavkit_missing",
            SamplerFormat::Sfz => "sfz_missing",
        })?);
        let allowed = Self::recorded_roots(r)?;
        let env = environment_roots()?;
        let sampler = format.load(path, Self::scope(r, &allowed, &env))?;
        if !r.get("internal_dependencies").is_some_and(|d| {
            serde_json::from_value::<Vec<auth::Dependency>>(d.clone())
                .is_ok_and(|old| old == sampler.dependencies)
        }) {
            return err("sound_source_changed");
        }
        Ok(sampler)
    }
    pub(crate) fn validate_binding_rate(&self, binding: &Binding, rate: u32) -> Res<()> {
        if rate > sf2::MAX_SAMPLE_RATE && self.find(&binding.sound_id)?["format"] == "sf2" {
            return err("unsupported_sample_rate");
        }
        Ok(())
    }
    pub(crate) fn verify_project_sounds(&self, project: &Project) -> Res<()> {
        for b in project
            .tracks
            .iter()
            .filter_map(|t| t.sound_binding.as_ref())
        {
            if self.available(b) {
                self.validate_binding_rate(b, project.sample_rate)?;
            }
        }
        Ok(())
    }
    pub fn catalog_revision(&self) -> u64 {
        self.revision.saturating_add(self.user_revision)
    }
    fn format<'a>(q: &'a Value, old: Option<&'a Value>) -> Res<&'a str> {
        let format = q
            .get("format")
            .map(|v| v.as_str().ok_or("invalid_input"))
            .transpose()?
            .or_else(|| old.and_then(|v| v["format"].as_str()))
            .unwrap_or("sf2");
        if format != "sf2" && SamplerFormat::from_name(format).is_none() {
            return err("sound_unsupported");
        }
        Ok(format)
    }
    fn make_resource(q: &Value, old: Option<&Value>) -> Res<Value> {
        Self::format(q, old)?;
        let raw = q
            .get("path")
            .map(|v| v.as_str().ok_or("invalid_input"))
            .transpose()?
            .or_else(|| old.and_then(|r| r["internal_path"].as_str()))
            .ok_or("sf2_missing")?;
        let env = environment_roots()?;
        let saved = old
            .map(Self::recorded_roots)
            .transpose()?
            .unwrap_or_default();
        let allowed = auth::intersect_roots(saved, requested_roots(q)?)?;
        let scope = old.map_or(
            Scope {
                allowed_roots: &allowed,
                environment_roots: &env,
                ..Scope::EXPLICIT
            },
            |r| Self::scope(r, &allowed, &env),
        );
        let scope = Scope {
            managed: scope.managed || q["managed_import"] == true,
            ..scope
        };
        let mut resource = Self::resource_from_path(q, old, Path::new(raw), scope)?;
        if !allowed.is_empty() {
            resource["internal_allowed_roots"] = json!(allowed);
        }
        Ok(resource)
    }
    fn resource_from_path(
        q: &Value,
        old: Option<&Value>,
        path: &Path,
        scope: Scope<'_>,
    ) -> Res<Value> {
        let id = string(q, "sound_id")?;
        let format = Self::format(q, old)?;
        let supplied_presets = q.get("presets").or_else(|| {
            if q.get("path").is_none() && old.is_some_and(|r| r["format"] == format) {
                old.and_then(|r| r.get("presets"))
            } else {
                None
            }
        });
        let mut r = old.cloned().unwrap_or_else(|| json!({"sound_id":id,"name":id,"category":format,"license":"user-registered","tags":[],"fallback_sound_id":"","builtin":false}));
        r["format"] = json!(format);
        r["plugin_uri"] = json!("");
        if let Some(format) = SamplerFormat::from_name(format) {
            let path = match format {
                SamplerFormat::WavKit => wavkit::manifest_path(path),
                SamplerFormat::Sfz => path.to_owned(),
            };
            let sampler = format.load(&path, scope)?;
            if scope.managed {
                let frames = sampler
                    .instrument
                    .sources
                    .iter()
                    .try_fold(0usize, |n, s| {
                        n.checked_add(s.frames.max(s.target_frames(48000)))
                    })
                    .ok_or("sound_decode_budget_exceeded")?;
                if frames > pool::INSTRUMENT_BYTES / 8 {
                    return err("sound_decode_budget_exceeded");
                }
            }
            r["internal_path"] = json!(sampler.dependencies[0].path());
            r["internal_dependencies"] = json!(sampler.dependencies);
            r["internal_pending_dependencies"] = r["internal_dependencies"].clone();
            r["presets"] = json!(format.presets(sampler.name.as_deref(), supplied_presets)?);
            r["loader"] = json!("native.sampler");
            r["validation"] = json!("headers_only");
            sampler_diagnostics(&mut r, &sampler.ignored_opcodes);
            if old.is_none() {
                if let Some(name) = sampler.name {
                    r["name"] = json!(name);
                }
            }
        } else {
            let file = open_authorized_sound_file(
                path,
                Scope {
                    allow_leaf_alias: !scope.managed,
                    ..scope
                },
                "sf2_missing",
            )?;
            if q.get("path").is_none()
                && old.is_some_and(|r| r.get("internal_pack_source").is_some())
                && file.canonical_path != path
            {
                return err("invalid_pack_path_escape");
            }
            sf2::check_size(&file)?;
            r["presets"] = json!(Self::sf2_presets(&file, supplied_presets)?);
            r["internal_path"] = json!(file.canonical_path);
            r["internal_pending_dependencies"] = json!([auth::Dependency::from(&file)]);
            r["loader"] = json!("native.oxisynth");
            r.as_object_mut().unwrap().remove("internal_dependencies");
            r.as_object_mut().unwrap().remove("validation");
            r.as_object_mut().unwrap().remove("ignored_opcodes");
        }
        for k in ["name", "category", "license", "fallback_sound_id"] {
            if let Some(v) = q.get(k) {
                if !v.is_string() {
                    return err("invalid_input");
                }
                r[k] = v.clone();
            }
        }
        if let Some(tags) = q.get("tags") {
            if !tags
                .as_array()
                .is_some_and(|a| a.iter().all(Value::is_string))
            {
                return err("invalid_input");
            }
            r["tags"] = tags.clone();
        }
        r["availability"] = json!("available");
        r["reason"] = json!("");
        if let Some(v) = q.get("display_name") {
            r["name"] = v.clone();
        }
        library::identify(&mut r, old)?;
        Ok(r)
    }
    fn sf2_presets(file: &AuthorizedFile, supplied_presets: Option<&Value>) -> Res<Vec<Value>> {
        let mut presets = sf2::presets(&file.file)?;
        file.verify()?;
        if let Some(v) = supplied_presets {
            let a = v.as_array().ok_or("invalid_presets")?;
            let actual = presets.clone();
            let mut seen = std::collections::HashSet::new();
            for p in a {
                let id = p["preset_id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or("invalid_presets")?;
                if !seen.insert(id) {
                    return err("invalid_presets");
                };
                let bank = optional_int(p, "bank", 0, 16383, "invalid_presets")?;
                let prog = optional_int(p, "program", 0, 127, "invalid_presets")?;
                optional_int(p, "midi_channel", 0, 15, "invalid_presets")?;
                if !actual
                    .iter()
                    .any(|v| v["bank"] == bank && v["program"] == prog)
                {
                    return err("preset_id_invalid");
                }
            }
            presets = a
                .iter()
                .map(|p| {
                    let mut p = p.clone();
                    if p.get("label").is_none() {
                        p["label"] = p["preset_id"].clone();
                    }
                    if p.get("bank").is_none() {
                        p["bank"] = json!(0)
                    }
                    if p.get("program").is_none() {
                        p["program"] = json!(0)
                    }
                    if p.get("midi_channel").is_none() {
                        p["midi_channel"] = json!(if p["bank"] == 128 { 9 } else { 0 })
                    }
                    if p.get("category").is_none() {
                        p["category"] = json!("instrument")
                    }
                    p
                })
                .collect();
        }
        Ok(presets)
    }
    pub fn handle(&mut self, op: &str, q: &Value) -> Res<Value> {
        if matches!(op, "sound_update" | "sound_remove" | "sound_register")
            && self.user_manifest.is_some()
        {
            self.refresh()?;
            if let Ok(resource) = self.find(string(q, "sound_id")?) {
                if resource["internal_origin"] == "user" || resource["internal_shared"] == true {
                    if op == "sound_register"
                        || q.get("path").is_some()
                        || q.get("presets").is_some()
                    {
                        return err("sound_identity_mismatch");
                    }
                    let mut library = self.clone();
                    library.manifest = library.user_manifest.take();
                    library.project_root = None;
                    library.packs_manifest = None;
                    library.user_revision = 0;
                    let out = library.handle(op, q)?;
                    self.refresh()?;
                    return Ok(out);
                }
            }
        }
        match op {
            "sound_catalog" | "catalog_list" | "discover_sounds" => {
                self.refresh()?;
                Ok(
                    json!({"resources":self.public(),"catalog_revision":self.catalog_revision(),"host":host()}),
                )
            }
            "sound_search" => {
                self.refresh()?;
                let query = q
                    .get("query")
                    .or_else(|| q.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let (kind, exact) = self.choices(query);
                let term = query.to_lowercase();
                let a: Vec<_> = if exact.is_empty() {
                    self.public()
                        .into_iter()
                        .filter(|r| r.to_string().to_lowercase().contains(&term))
                        .collect()
                } else {
                    exact.iter().map(|r| public(r)).collect()
                };
                let offset = optional_int(q, "offset", 0, 1 << 32, "invalid_offset")? as usize;
                let limit = optional_int(q, "limit", 50, 200, "invalid_limit")? as usize;
                if limit == 0 {
                    return err("invalid_limit");
                }
                let total = a.len();
                let candidates:Vec<_>=exact.iter().skip(offset).take(limit).map(|r|json!({"sound_id":r["sound_id"],"display_name":r["display_name"],"resource_digest":r["resource_digest"]})).collect();
                Ok(
                    json!({"resolution":kind,"ambiguous":exact.len()>1,"candidates":candidates,"resources":a.into_iter().skip(offset).take(limit).collect::<Vec<_>>(),"host":host(),"fallback":false,"total":total,"next_offset":(offset+limit<total).then_some(offset+limit),"catalog_revision":self.catalog_revision()}),
                )
            }
            "sound_register" | "sound_update" => self.transaction(|c| {
                let id = string(q, "sound_id")?;
                let idx = c.resources.iter().position(|r| r["sound_id"] == id);
                if idx.is_some_and(|i| c.resources[i]["builtin"] == true) {
                    return err("builtin_sound_protected");
                }
                if op == "sound_update" && idx.is_none() {
                    return err("sound_id_missing");
                }
                if op == "sound_register" && idx.is_some() && !boolean(q, "overwrite", false)? {
                    return err("sound_exists");
                }
                if idx.is_some_and(|i| c.resources[i]["internal_origin"] == "fork") {
                    return err("fork_sound_protected");
                }
                let r = Self::make_resource(q, idx.map(|i| &c.resources[i]))?;
                let out = public(&r);
                if let Some(i) = idx {
                    c.resources[i] = r
                } else {
                    c.resources.push(r)
                }
                for p in &c.packs {
                    if let Some(roles) = p["roles"].as_object() {
                        for role in roles.values() {
                            for b in std::iter::once(role).chain(role.get("fallback")) {
                                if b["sound_id"] == id {
                                    binding(c, b)?;
                                }
                            }
                        }
                    }
                }
                Ok(json!({"resource":out,"catalog_revision":c.catalog_revision()}))
            }),
            "sound_remove" => self.transaction(|c| {
                let id = string(q, "sound_id")?;
                let r = c.find(id)?;
                if r["internal_origin"] == "fork" {
                    return err("fork_sound_protected");
                }
                if r["builtin"] == true {
                    return err("builtin_sound_protected");
                }
                if c.packs.iter().any(|p| pack::references(p).contains(&id)) {
                    return err("sound_in_use");
                }
                c.resources.retain(|r| r["sound_id"] != id);
                Ok(json!({"removed":true,"sound_id":id,"catalog_revision":c.catalog_revision()}))
            }),
            "sound_validate" => {
                self.refresh()?;
                let one = |r: &Value| json!({"sound_id":r["sound_id"],"format":r["format"],"valid":r["availability"]=="available","availability":r["availability"],"preset_count":r["presets"].as_array().map_or(0,Vec::len),"fallback_sound_id":r["fallback_sound_id"],"fallback_available":r["fallback_sound_id"].as_str().and_then(|s|self.find(s).ok()).is_some_and(|v|v["availability"]=="available"),"reason":r["reason"]});
                match q.get("sound_id") {
                    None => {
                        Ok(json!({"results":self.resources.iter().map(one).collect::<Vec<_>>() }))
                    }
                    Some(Value::String(id)) if id.is_empty() => {
                        Ok(json!({"results":self.resources.iter().map(one).collect::<Vec<_>>() }))
                    }
                    Some(Value::String(id)) => Ok(one(self.find(id)?)),
                    _ => err("invalid_input"),
                }
            }
            "sound_scan" => {
                let root = PathBuf::from(
                    q.get("dir")
                        .or_else(|| q.get("path"))
                        .and_then(Value::as_str)
                        .ok_or("invalid_input")?,
                );
                if !root.is_dir() {
                    return err("invalid_input");
                }
                let mut files = vec![];
                let mut visited = 0;
                scan(&root, 0, &mut visited, &mut files)?;
                let mut discovered = vec![];
                let mut preset_count = 0;
                let mut budget = state::MAX_JSON_BYTES / 4;
                for p in &files {
                    let id = format!(
                        "sf2.scan.{}",
                        &state::hash(p.to_string_lossy().as_bytes())[..16]
                    );
                    let req = json!({"sound_id":id,"name":p.file_stem().unwrap_or_default().to_string_lossy(),"path":p});
                    if let Ok(r) = Self::make_resource(&req, None) {
                        charge_resource(&r, &mut preset_count, &mut budget)?;
                        discovered.push(r);
                    }
                }
                let register = boolean(q, "auto_register", false)?;
                let registered = if register && !discovered.is_empty() {
                    self.transaction(|c| {
                        let mut registered = 0;
                        for r in &discovered {
                            if !c
                                .resources
                                .iter()
                                .any(|old| old["sound_id"] == r["sound_id"])
                            {
                                c.resources.push(r.clone());
                                registered += 1;
                            }
                        }
                        Ok(registered)
                    })?
                } else {
                    0
                };
                let public: Vec<_> = discovered.iter().map(public).collect();
                Ok(
                    json!({"discovered_count":public.len(),"registered_count":registered,"truncated":visited>=2000,"discovered":public,"resources":public,"registered":registered,"scanned":visited,"max_depth":6,"max_entries":2000}),
                )
            }
            _ => err("unknown_operation"),
        }
    }
}
const MAX_DISCOVERED_PRESETS: usize = 32 * 1024;
fn charge_resource(resource: &Value, count: &mut usize, budget: &mut usize) -> Res<()> {
    *count += resource["presets"].as_array().map_or(0, Vec::len);
    if *count > MAX_DISCOVERED_PRESETS {
        return err("json_budget_exceeded");
    }
    *budget -= state::bounded_json(resource, false, *budget)?.len();
    Ok(())
}

fn scan(root: &Path, depth: usize, count: &mut usize, out: &mut Vec<PathBuf>) -> Res<()> {
    if depth > 6 || *count >= 2000 {
        return Ok(());
    }
    let mut entries: Vec<_> = fs::read_dir(root)
        .map_err(|_| "invalid_input")?
        .take(2000usize.saturating_sub(*count))
        .flatten()
        .collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        if *count >= 2000 {
            break;
        }
        *count += 1;
        if e.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let ty = e.file_type().map_err(|_| "invalid_input")?;
        if ty.is_symlink() {
            continue;
        }
        if ty.is_dir() {
            scan(&e.path(), depth + 1, count, out)?;
        } else if ty.is_file()
            && e.path()
                .extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("sf2"))
        {
            out.push(e.path())
        }
    }
    Ok(())
}

/// Resolve and enforce the SF2 percussion channel invariant for every new binding.
pub fn binding(c: &Catalog, q: &Value) -> Res<Binding> {
    let resolved = c.resolve(
        string(q, "sound_id")?,
        q.get("preset_id")
            .map(|v| v.as_str().ok_or("preset_id_invalid"))
            .transpose()?
            .unwrap_or(""),
        false,
    )?;
    let percussion = match &resolved {
        ResolvedSound::Sf2 { bank, .. } => Some(*bank == 128),
        ResolvedSound::Sampler { .. } => None,
    };
    let (mut b, _) = resolved.into_binding();
    b.check_digest(q)?;
    if q.get("resource_digest").is_some() {
        b.display_name = Some(string(q, "display_name")?.into());
        b.catalog_revision = Some(integer(
            q,
            "catalog_revision",
            (1 << 53) - 1,
            "invalid_catalog_revision",
        )?);
    }
    b.midi_channel = optional_int(
        q,
        "midi_channel",
        b.midi_channel as u64,
        15,
        "invalid_midi_channel",
    )? as u8;
    if percussion.is_some_and(|drums| drums != (b.midi_channel == 9)) {
        return err("invalid_drum_channel");
    }
    Ok(b)
}
