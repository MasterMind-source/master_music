//! Pack metadata and resource transactions share a fixed registry -> packs lock order.
use super::*;
use std::{collections::HashSet, fs::File};

impl Catalog {
    pub(super) fn packs_path(&self) -> Option<PathBuf> {
        self.packs_manifest.clone().or_else(|| {
            self.manifest
                .as_ref()
                .map(|p| p.with_file_name("sound_packs.json"))
        })
    }
    pub(super) fn locks(&mut self) -> Res<Option<(File, File)>> {
        let Some(p) = &self.manifest else {
            return Ok(None);
        };
        let p = state::canonical_file(p)?;
        if p.file_name().is_some_and(|s| s == "sound_packs.json") {
            return err("invalid_registry_path");
        }
        let registry = state::lock(Path::new(&format!("{}.lock", p.display())), true)
            .map_err(|_| "manifest_save_failed")?;
        self.manifest = Some(p);
        let packs = state::canonical_file(&self.packs_path().unwrap())?;
        if self.manifest.as_ref() == Some(&packs) {
            return err("invalid_registry_path");
        }
        let lock_path = PathBuf::from(format!("{}.lock", packs.display()));
        if let Ok(other) = state::regular_file(&lock_path) {
            let a = auth::FileIdentity::read(&registry, "invalid_registry_lock_alias")?;
            let b = auth::FileIdentity::read(&other, "invalid_registry_lock_alias")?;
            if (a.dev, a.ino) == (b.dev, b.ino) {
                return err("invalid_registry_lock_alias");
            }
        }
        self.packs_manifest = Some(packs.clone());
        let packs = state::lock(Path::new(&format!("{}.lock", packs.display())), true)
            .map_err(|_| "pack_save_failed")?;
        Ok(Some((registry, packs)))
    }
    pub(super) fn read_packs(&mut self) -> Res<()> {
        if let Some(p) = self.packs_path() {
            self.packs = if p.try_exists().map_err(|_| "pack_read_failed")? {
                let v: Value = state::read_json_path(&p, "pack_read_failed")?;
                v["packs"].as_array().ok_or("pack_read_failed")?.clone()
            } else {
                vec![]
            };
        }
        Ok(())
    }
    pub(super) fn write_registry(&self) -> Res<()> {
        #[derive(serde::Serialize)]
        struct Registry<'a> {
            schema_version: u8,
            catalog_revision: u64,
            sounds: Vec<&'a Value>,
        }
        let v = Registry {
            schema_version: 1,
            catalog_revision: self.revision,
            sounds: self
                .resources
                .iter()
                .filter(|r| r["builtin"] != true && r.get("internal_origin").is_none())
                .collect(),
        };
        let bytes = state::bounded_json(&v, true, state::MAX_JSON_BYTES)?;
        if let Some(p) = &self.manifest {
            state::atomic_bytes(p, &bytes).map_err(|e| {
                state::commit_error(e, "manifest_save_failed", "manifest_commit_uncertain")
            })?;
        }
        Ok(())
    }
    fn write_packs(&self) -> Res<()> {
        #[derive(serde::Serialize)]
        struct Packs<'a> {
            schema_version: u8,
            packs: &'a [Value],
        }
        let v = Packs {
            schema_version: 1,
            packs: &self.packs,
        };
        let bytes = state::bounded_json(&v, true, state::MAX_JSON_BYTES)?;
        if let Some(p) = self.packs_path() {
            state::atomic_bytes(&p, &bytes).map_err(|e| {
                state::commit_error(e, "pack_save_failed", "manifest_commit_uncertain")
            })?;
        }
        Ok(())
    }
    fn pack(&self, id: &str) -> Res<&Value> {
        self.packs
            .iter()
            .find(|p| p["pack_id"] == id)
            .ok_or("pack_missing".into())
    }
    pub(super) fn validate_pack(&self, p: &Value) -> Res<Value> {
        let id = string(p, "pack_id")?;
        let roles = p["roles"].as_object().ok_or("invalid_pack_roles")?;
        let mut roles_out = serde_json::Map::new();
        for (role, r) in roles {
            if role.trim().is_empty() {
                return err("invalid_pack_role");
            }
            let b = super::binding(self, r)?;
            let gain = optional_num(r, "default_gain_db", 0., "invalid_gain_db")?;
            let pan = optional_num(r, "default_pan", 0., "invalid_pan")?;
            if !(-120. ..=6.).contains(&gain) {
                return err("invalid_gain_db");
            }
            if !(-1. ..=1.).contains(&pan) {
                return err("invalid_pan");
            }
            let mut out = json!({"sound_id":b.sound_id,"preset_id":b.preset_id,"midi_channel":b.midi_channel,"default_gain_db":gain,"default_pan":pan});
            if let Some(f) = r.get("fallback").filter(|f| !f.is_null()) {
                let b = super::binding(self, f)?;
                out["fallback"] = json!({"sound_id":b.sound_id,"preset_id":b.preset_id,"midi_channel":b.midi_channel});
            }
            roles_out.insert(role.clone(), out);
        }
        let tags = p.get("tags").cloned().unwrap_or(json!([]));
        if !tags
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_string))
        {
            return err("invalid_pack");
        }
        Ok(
            json!({"pack_id":id,"name":p.get("name").map(|_|string(p,"name")).transpose()?.unwrap_or(id),"version":p.get("version").map(|_|string(p,"version")).transpose()?.unwrap_or("1.0"),"tags":tags,"roles":roles_out}),
        )
    }
    pub fn pack_handle(&mut self, op: &str, q: &Value) -> Res<Value> {
        if op == "sound_pack_import" {
            return self.import_pack(q);
        }
        for _ in 0..16 {
            let snapshot = self.snapshot()?;
            if op == "sound_pack_list" {
                return Ok(json!({"packs":snapshot.packs}));
            }
            let id = string(q, "pack_id")?;
            if op == "sound_pack_get" {
                return Ok(json!({"pack":snapshot.pack(id)?}));
            }
            let mut next = snapshot.clone();
            next.inspect_resources();
            let idx = next.packs.iter().position(|p| p["pack_id"] == id);
            let result = match op {
                "sound_pack_create" | "sound_pack_update" => {
                    if op == "sound_pack_create" && idx.is_some() {
                        return err("pack_exists");
                    }
                    if op == "sound_pack_update" && idx.is_none() {
                        return err("pack_missing");
                    }
                    let mut p = idx.map(|i| next.packs[i].clone()).unwrap_or(json!({}));
                    for k in ["pack_id", "name", "version", "tags", "roles"] {
                        if let Some(v) = q.get(k) {
                            p[k] = v.clone();
                        }
                    }
                    let p = next.validate_pack(&p)?;
                    if let Some(i) = idx {
                        next.packs[i] = p.clone();
                    } else {
                        next.packs.push(p.clone());
                    }
                    json!({"pack":p})
                }
                "sound_pack_delete" => {
                    if idx.is_none() {
                        return err("pack_missing");
                    }
                    next.packs.retain(|p| p["pack_id"] != id);
                    json!({"pack_id":id,"deleted":true})
                }
                _ => return err("unknown_operation"),
            };
            let (unchanged, _guards) = snapshot.unchanged()?;
            if !unchanged {
                continue;
            }
            if let Some(pack) = result.get("pack") {
                next.recheck_pack_dependencies(pack)?;
            }
            next.write_packs()?;
            *self = next;
            return Ok(result);
        }
        err("ENGINE_BUSY")
    }
    fn recheck_pack_dependencies(&self, pack: &Value) -> Res<()> {
        for id in references(pack).into_iter().collect::<HashSet<_>>() {
            let resource = self.find(id)?;
            if let Some(dependencies) = resource.get("internal_dependencies") {
                Self::recheck_resource(resource, dependencies)?;
            }
        }
        Ok(())
    }
    pub fn apply_pack(&mut self, p: &mut Project, q: &Value) -> Res<Value> {
        self.recover()?;
        let pack = self.pack(string(q, "pack_id")?)?;
        let roles = pack["roles"].as_object().ok_or("invalid_pack_roles")?;
        // Explicit map uses track_id -> role, otherwise match track role then exact name.
        let explicit = q
            .get("track_role_map")
            .map(|v| v.as_object().ok_or("invalid_track_role_map"))
            .transpose()?;
        let mut assignments = vec![];
        if let Some(map) = explicit {
            for (id, role) in map {
                p.track(id)?;
                assignments.push((
                    id.clone(),
                    role.as_str().ok_or("invalid_track_role_map")?.to_owned(),
                ));
            }
        } else {
            for t in &p.tracks {
                if t.kind != "midi" {
                    continue;
                }
                let role = if !t.role.is_empty() {
                    t.role.clone()
                } else {
                    t.name.to_lowercase()
                };
                if !roles.contains_key(&role) {
                    return err("pack_role_missing");
                }
                assignments.push((t.track_id.clone(), role));
            }
        }
        if assignments.is_empty() {
            return err("invalid_track_role_map");
        }
        let mix = boolean(q, "apply_default_mix", false)?;
        let remap = boolean(q, "allow_automation", false)?;
        let mut work = p.clone();
        let mut applied = vec![];
        for (id, role) in assignments {
            let r = roles.get(&role).ok_or("pack_role_missing")?;
            let b = super::binding(self, r).or_else(|e| {
                r.get("fallback")
                    .map_or(Err(e), |f| super::binding(self, f))
            })?;
            self.validate_binding_rate(&b, work.sample_rate)?;
            let t = work.track_mut(&id)?;
            if t.kind != "midi" {
                return err("invalid_track_kind");
            }
            for n in &mut t.notes {
                n.channel = b.midi_channel;
            }
            // A preset change alone does not authorize collapsing MIDI lanes.
            let sf2 = self.find(&b.sound_id)?["format"] == "sf2";
            let incompatible = |channel: u8| sf2 && (channel == 9) != (b.midi_channel == 9);
            if remap {
                for c in &mut t.cc {
                    c.channel = b.midi_channel;
                }
                let mut controllers = HashSet::new();
                for a in t.automation.iter_mut().filter(|a| a.parameter == "cc") {
                    if !controllers.insert(a.controller) {
                        return err("automation_channel_collision");
                    }
                    a.channel = b.midi_channel;
                }
            } else if t.cc.iter().any(|c| incompatible(c.channel))
                || t.automation
                    .iter()
                    .any(|a| a.parameter == "cc" && incompatible(a.channel))
            {
                return err("incompatible_automation_channel");
            }
            if t.clips.iter().any(|clip| {
                clip.cc.iter().any(|c| incompatible(c.channel))
                    || clip.notes.iter().any(|n| incompatible(n.channel))
            }) {
                return err("invalid_drum_channel");
            }
            t.sound_binding = Some(b.for_schema(&p.schema_version));
            t.role = role;
            if mix {
                t.mix.gain_db = number(r, "default_gain_db", "invalid_gain_db")?;
                t.mix.pan = number(r, "default_pan", "invalid_pan")?;
            }
            applied.push(id);
        }
        work.validate()?;
        *p = work;
        Ok(json!({"pack_id":pack["pack_id"],"track_ids":applied}))
    }
    pub fn export_pack(&self, p: &Project, q: &Value) -> Res<Value> {
        let mut roles = serde_json::Map::new();
        for t in &p.tracks {
            if let Some(b) = &t.sound_binding {
                let role = if t.role.is_empty() {
                    t.name.to_lowercase()
                } else {
                    t.role.clone()
                };
                if roles.contains_key(&role) {
                    return err("invalid_duplicate_role");
                }
                roles.insert(role,json!({"sound_id":b.sound_id,"preset_id":b.preset_id,"midi_channel":b.midi_channel,"default_gain_db":t.mix.gain_db,"default_pan":t.mix.pan}));
            }
        }
        let pack=self.validate_pack(&json!({"pack_id":string(q,"pack_id")?,"name":q["name"].as_str().unwrap_or(&p.name),"roles":roles}))?;
        if let Some(path) = q.get("path") {
            let target = self.artifact(Path::new(path.as_str().ok_or("invalid_input")?), false)?;
            target.write_bytes(&state::bounded_json(&pack, true, state::MAX_JSON_BYTES)?)?;
        }
        Ok(json!({"pack":pack,"artifact":q["path"].as_str().map(|p|state::artifact(Path::new(p)))}))
    }
    fn import_pack(&mut self, q: &Value) -> Res<Value> {
        let raw = string(q, "path")?;
        let path = Path::new(raw);
        let env_roots = environment_roots()?;
        let allowed = requested_roots(q)?;
        let allow = boolean(q, "allow_external_paths", false)?;
        let open_sound = |request: &Value, path: &Path, root: &Path| -> Res<Value> {
            let scope = Scope {
                base_root: (!allow).then_some(root),
                allowed_roots: &allowed,
                environment_roots: &env_roots,
                ..Scope::EXPLICIT
            };
            let mut resource = Self::resource_from_path(request, None, path, scope)?;
            resource["internal_pack_source"] = json!(true);
            if !allow {
                resource["internal_pack_root"] = json!(root);
            }
            if !allowed.is_empty() {
                resource["internal_allowed_roots"] = json!(allowed);
            }
            Ok(resource)
        };
        let manifest = path.is_dir().then(|| path.join("sound_pack.json"));
        let scan_mode = if let Some(p) = &manifest {
            match fs::symlink_metadata(p) {
                Ok(_) => false,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
                Err(_) => return err("invalid_pack_path"),
            }
        } else {
            false
        };
        let mut resources = vec![];
        let mut preset_count = 0;
        let mut budget = state::MAX_JSON_BYTES / 2;
        let mut candidates = vec![];
        let mut diagnostics = vec![];
        let mut pack_manifest = None;
        let (mut pack, scanned) = if scan_mode {
            let id = string(q, "pack_id")?;
            let root = fs::canonicalize(path).map_err(|_| "invalid_pack_path")?;
            let mut files = vec![];
            let mut count = 0;
            super::scan(&root, 0, &mut count, &mut files)?;
            for file in files {
                let sid = format!(
                    "sf2.pack.{}",
                    &state::hash(file.to_string_lossy().as_bytes())[..16]
                );
                match open_sound(&json!({"sound_id":sid}), &file, &root) {
                    Ok(r) => {
                        charge_resource(&r, &mut preset_count, &mut budget)?;
                        for preset in r["presets"].as_array().unwrap() {
                            let bank = preset["bank"].as_u64().unwrap();
                            let program = preset["program"].as_u64().unwrap();
                            let role = if bank == 128 {
                                Some("drums")
                            } else if bank != 0 {
                                None
                            } else {
                                match program {
                                    0..=3 => Some("piano"),
                                    4..=7 => Some("keys"),
                                    24..=31 => Some("guitar"),
                                    32..=39 => Some("bass"),
                                    40..=55 => Some("strings"),
                                    56..=63 => Some("brass"),
                                    64..=79 => Some("woodwind"),
                                    80..=103 => Some("synth"),
                                    _ => None,
                                }
                            };
                            if let Some(role) = role {
                                candidates.push(json!({"role":role,"sound_id":sid,"preset_id":preset["preset_id"],"midi_channel":preset["midi_channel"],"confidence":if bank==128 {0.95}else{0.7},"reason":if bank==128 {"SF2 percussion bank 128"}else{"GM bank 0 program family; user confirmation required"}}));
                            } else {
                                diagnostics.push(json!({"sound_id":sid,"preset_id":preset["preset_id"],"code":"unmapped_preset","bank":bank,"program":program}));
                            }
                        }
                        resources.push(r);
                    }
                    Err(code) => {
                        diagnostics.push(json!({"source":state::artifact(&file),"code":code}))
                    }
                }
            }
            (
                json!({"pack_id":id,"name":q["name"].as_str().unwrap_or(id),"roles":{}}),
                count,
            )
        } else {
            let manifest = open_authorized_sound_file(
                manifest.as_deref().unwrap_or(path),
                Scope::EXPLICIT,
                "invalid_pack_path",
            )?;
            let root = manifest
                .canonical_path
                .parent()
                .ok_or("invalid_pack_path")?;
            let p: Value = state::read_json(&manifest.file, "invalid_pack_manifest")?;
            manifest.verify()?;
            pack_manifest = Some(auth::Dependency::from(&manifest));
            if let Some(sounds) = p.get("sounds") {
                for sound in sounds.as_array().ok_or("invalid_pack_manifest")? {
                    let rel = Path::new(string(sound, "path")?);
                    let resource = open_sound(sound, &root.join(rel), root)?;
                    charge_resource(&resource, &mut preset_count, &mut budget)?;
                    resources.push(resource);
                }
            }
            (p, 0)
        };
        if !pack.is_object() {
            return err("invalid_pack_manifest");
        }
        if let Some(id) = q.get("pack_id") {
            pack["pack_id"] = id.clone();
        }
        // Installer manifests opt in to replacing their own registry entries. Both the old
        // and new resources must be managed blobs under the same installer root.
        let managed_root =
            if pack["open_sound_index"] == true && allow && q.get("pack_id").is_none() {
                pack_manifest.as_ref().and_then(|_| {
                    let folder = path.parent()?;
                    (path.file_name()?.to_str()? == "sound_pack.json"
                        && folder.file_name()?.to_str()? == pack["pack_id"].as_str()?)
                    .then(|| folder.parent().unwrap_or(folder).join("registry_blobs"))
                })
            } else {
                None
            };
        let managed = |resource: &Value| {
            managed_root.as_ref().is_some_and(|root| {
                resource["builtin"] != true
                    && resource["tags"]
                        .as_array()
                        .is_some_and(|tags| tags.iter().any(|tag| tag == "open-sound-index"))
                    && resource["internal_path"]
                        .as_str()
                        .is_some_and(|path| Path::new(path).starts_with(root))
            })
        };
        let id = string(&pack, "pack_id")?;
        for _ in 0..16 {
            let snapshot = self.snapshot()?;
            let mut next = snapshot.clone();
            next.inspect_resources();
            let previous = next.packs.iter().position(|old| old["pack_id"] == id);
            let replacing = if let Some(i) = previous {
                managed_root.is_some()
                    && !resources.is_empty()
                    && resources.iter().all(managed)
                    && !references(&next.packs[i]).is_empty()
                    && references(&next.packs[i])
                        .into_iter()
                        .all(|id| next.find(id).is_ok_and(managed))
            } else {
                false
            };
            let mut created = vec![];
            let mut updated = false;
            for mut r in resources.iter().cloned() {
                r.as_object_mut()
                    .unwrap()
                    .remove("internal_pending_dependencies");
                let sound_id = r["sound_id"].as_str().unwrap().to_owned();
                if let Some(i) = next
                    .resources
                    .iter()
                    .position(|old| old["sound_id"] == sound_id)
                {
                    let old = &next.resources[i];
                    let same_source = old["format"] == r["format"]
                        && old["internal_path"] == r["internal_path"]
                        && (SamplerFormat::of(&r).is_none()
                            || old["internal_dependencies"] == r["internal_dependencies"]);
                    if replacing
                        && managed(old)
                        && managed(&r)
                        && old != &r
                        && !next.packs.iter().enumerate().any(|(index, other)| {
                            Some(index) != previous
                                && references(other).contains(&sound_id.as_str())
                        })
                    {
                        next.resources[i] = r;
                        updated = true;
                    } else if !same_source || (replacing && old["tags"] != r["tags"]) {
                        return err("sound_exists");
                    }
                } else {
                    next.resources.push(r);
                    created.push(sound_id);
                }
            }
            let p = next.validate_pack(&pack)?;
            if previous.is_some() && !replacing {
                return err("pack_exists");
            }
            if let Some(i) = previous {
                if next.packs[i] == p && !updated && created.is_empty() {
                    return err("pack_exists");
                }
            }
            let result = json!({"pack":p,"created_sound_ids":created,"candidates":candidates,"unmapped":diagnostics,"scanned":scanned,"truncated":scanned>=2000,"max_depth":6,"max_entries":2000,"requires_role_confirmation":scan_mode});
            let (unchanged, _guards) = snapshot.unchanged()?;
            if !unchanged {
                continue;
            }
            if let Some(manifest) = &pack_manifest {
                auth::recheck(std::slice::from_ref(manifest), Scope::EXPLICIT)?;
            }
            for r in &resources {
                Self::recheck_resource(r, &r["internal_pending_dependencies"])?;
            }
            next.recheck_pack_dependencies(&p)?;
            if updated || !created.is_empty() {
                next.bump()?;
                if let Err(cause) = next.write_registry() {
                    return if state::uncertain(&cause) {
                        Err(import_uncertain(&p, &created, &cause, "registry", None))
                    } else {
                        Err(cause)
                    };
                }
            }
            if let Some(i) = previous {
                next.packs[i] = p.clone();
                if let Err(cause) = next.write_packs() {
                    if state::uncertain(&cause) {
                        return Err(import_uncertain(&p, &created, &cause, "packs", None));
                    }
                    if (updated || !created.is_empty()) && snapshot.write_registry().is_err() {
                        return Err(import_uncertain(
                            &p,
                            &created,
                            &cause,
                            "registry_rollback",
                            None,
                        ));
                    }
                    return Err(cause);
                }
                *self = next;
            } else {
                next.packs.push(p.clone());
                self.finish_import(next, &p, &created)?;
            }
            return Ok(result);
        }
        err("ENGINE_BUSY")
    }
    fn finish_import(&mut self, mut next: Self, pack: &Value, created: &[String]) -> Res<()> {
        if let Err(cause) = next.write_packs() {
            if state::uncertain(&cause) {
                let visible = next.read_packs().ok().map(|()| {
                    next.packs
                        .iter()
                        .any(|p| p["pack_id"] == pack["pack_id"] && p == pack)
                });
                return Err(import_uncertain(pack, created, &cause, "packs", visible));
            }
            next.packs.retain(|p| p["pack_id"] != pack["pack_id"]);
            let referenced: HashSet<_> = next.packs.iter().flat_map(references).collect();
            let residual: Vec<_> = created
                .iter()
                .filter(|id| !referenced.contains(id.as_str()))
                .cloned()
                .collect();
            if !residual.is_empty() {
                next.resources
                    .retain(|r| !residual.iter().any(|id| r["sound_id"] == *id));
                if let Err(cleanup) = next.write_registry() {
                    if state::uncertain(&cleanup) {
                        return Err(import_uncertain(
                            pack,
                            created,
                            &cleanup,
                            "registry_cleanup",
                            Some(false),
                        ));
                    }
                    return Err(format!(
                        "partial_import_cleanup_failed|{}",
                        json!({
                            "pack_id":pack["pack_id"],"residual_sound_ids":residual,"cause":cause,
                            "recovery_hint":"check_registry_and_remove_unreferenced_residual_sound_ids_before_retry"
                        })
                    ));
                }
            }
            return Err(cause);
        }
        *self = next;
        Ok(())
    }
}
fn import_uncertain(
    pack: &Value,
    ids: &[String],
    cause: &str,
    phase: &str,
    visible: Option<bool>,
) -> String {
    format!(
        "partial_import_commit_uncertain|{}",
        json!({
            "pack_id":pack["pack_id"],"created_sound_ids":ids,"cause":cause,
            "commit_phase":phase,"pack_visible":visible,
            "recovery_hint":"open_reopen_or_close_then_check_sound_pack_get_and_the_registry_before_retry"
        })
    )
}

pub(super) fn references(pack: &Value) -> Vec<&str> {
    let mut ids = vec![];
    if let Some(roles) = pack["roles"].as_object() {
        for r in roles.values() {
            if let Some(id) = r["sound_id"].as_str() {
                ids.push(id);
            }
            if let Some(id) = r["fallback"]["sound_id"].as_str() {
                ids.push(id);
            }
        }
    }
    ids
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn second_write_failure_rolls_back_only_new_resources() {
        let d = tempfile::tempdir().unwrap();
        let mut c = Catalog::new().unwrap();
        c.manifest = Some(d.path().join("sounds.json"));
        c.resources
            .push(json!({"sound_id":"existing","builtin":false}));
        c.write_registry().unwrap();
        let mut next = c.clone();
        next.resources
            .push(json!({"sound_id":"created","builtin":false}));
        next.write_registry().unwrap();
        fs::create_dir(d.path().join("sound_packs.json")).unwrap();
        assert_eq!(
            c.finish_import(next, &json!({"pack_id":"new"}), &["created".into()])
                .unwrap_err(),
            "pack_save_failed"
        );
        let disk: Value =
            state::read_json_path(&d.path().join("sounds.json"), "read_failed").unwrap();
        assert_eq!(disk["sounds"].as_array().unwrap().len(), 1);
        assert_eq!(disk["sounds"][0]["sound_id"], "existing");
    }

    #[test]
    fn post_rename_sync_failure_identifies_pack_without_new_resources() {
        let d = tempfile::tempdir().unwrap();
        let mut c = Catalog::new().unwrap();
        c.manifest = Some(d.path().join("sounds.json"));
        let mut next = c.clone();
        let pack = json!({"pack_id":"new","roles":{}});
        next.packs.push(pack.clone());
        state::SYNC_FAILURE.with(|flag| flag.set(1));
        let e = c.finish_import(next, &pack, &[]).unwrap_err();
        let response = crate::protocol::failure(&json!({}), &e);
        assert_eq!(response["error_code"], "partial_import_commit_uncertain");
        assert_eq!(response["error_category"], "uncertain");
        assert_eq!(response["pack_id"], "new");
        assert_eq!(response["pack_visible"], true);
        assert!(c.packs.is_empty());
        c.recover().unwrap();
        assert_eq!(c.packs, vec![pack]);
    }
}
