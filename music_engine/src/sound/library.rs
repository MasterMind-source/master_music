//! Content identity and the host-only managed import boundary.
use super::*;
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    io::{Read, Seek},
    path::Component,
};

const PACKAGE_BYTES: u64 = 512 * 1024 * 1024;
thread_local! {
    static HASHES:RefCell<HashMap<auth::FileIdentity,String>>=RefCell::default();
}

// Cache only after checking the opened file (including device, inode and change time).
fn digest(file: &AuthorizedFile) -> Res<String> {
    file.verify()?;
    if let Some(hash) = HASHES.with(|cache| cache.borrow().get(&file.identity).cloned()) {
        return Ok(hash);
    }
    let mut reader = &file.file;
    reader.rewind().map_err(|_| "sound_source_changed")?;
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = reader.read(&mut buf).map_err(|_| "sound_source_changed")?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    file.verify()?;
    let hash = format!("{:x}", hash.finalize());
    HASHES.with(|cache| {
        let mut cache = cache.borrow_mut();
        if cache.len() >= 1024 {
            cache.clear();
        }
        cache.insert(file.identity, hash.clone());
    });
    Ok(hash)
}

fn relative(path: &Path) -> Res<&Path> {
    if path
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
        || path.as_os_str().is_empty()
    {
        return err("invalid_pack_path_escape");
    }
    Ok(path)
}

fn metadata(r: &mut Value, old: Option<&Value>) -> Res<()> {
    let name = string(r, "name")?.trim().to_owned();
    if name.is_empty() {
        return err("invalid_sound_name");
    }
    let mut aliases = old.unwrap_or(r)["aliases"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if let Some(prev) = old
        .map(|o| &o["name"])
        .filter(|prev| prev.as_str() != Some(&name) && !aliases.contains(prev))
    {
        aliases.push(prev.clone());
    }
    r["aliases"] = json!(aliases);
    r["display_name"] = json!(name);
    r["name"] = json!(name);
    Ok(())
}

pub(super) fn identify(r: &mut Value, old: Option<&Value>) -> Res<()> {
    metadata(r, old)?;
    let main = Path::new(string(r, "internal_path")?);
    let base = main.parent().ok_or("invalid_pack_path_escape")?;
    let roots = Catalog::recorded_roots(r)?;
    let env = environment_roots()?;
    let scope = Catalog::scope(r, &roots, &env);
    let mut samples = BTreeMap::new();
    let mut bytes = 0;
    if let Some(deps) = r["internal_dependencies"].as_array() {
        for dep in deps {
            let path = Path::new(string(dep, "path")?);
            if path == main {
                continue;
            }
            let key = relative(
                path.strip_prefix(base)
                    .map_err(|_| "invalid_pack_path_escape")?,
            )?
            .to_str()
            .ok_or("invalid_sample_path")?
            .replace('\\', "/");
            if samples.contains_key(&key) {
                continue;
            }
            let f = open_authorized_sound_file(path, scope, "sound_source_changed")?;
            bytes += f.identity.len;
            if bytes > PACKAGE_BYTES {
                return err("sound_package_budget_exceeded");
            }
            samples.insert(key, digest(&f)?);
        }
    }
    let file = open_authorized_sound_file(main, scope, "sound_source_changed")?;
    if file.identity.len > PACKAGE_BYTES - bytes {
        return err("sound_package_budget_exceeded");
    }
    let hash = digest(&file)?;
    let resource = if samples.is_empty() {
        hash.clone()
    } else {
        state::hash(&serde_json::to_vec(&(&hash, &samples)).unwrap())
    };
    if old.is_some_and(|o| {
        o["managed"] == true
            && (o["resource_digest"] != resource
                || o["format"] != r["format"]
                || o["presets"] != r["presets"])
    }) {
        return err("sound_identity_mismatch");
    }
    r["content_sha256"] = json!(hash);
    r["resource_digest"] = json!(resource);
    r["sample_dependencies"] = json!(samples);
    if r["format"] == "sfz" {
        r["opcode_report"] = json!({"ignored":r.get("ignored_opcodes").cloned().unwrap_or(json!({})),"partial":r.get("ignored_opcodes").is_some()});
    }
    Ok(())
}

pub(super) fn inspect(r: &mut Value) {
    if r["display_name"].is_null() {
        r["display_name"] = r["name"].clone();
    }
    if r["aliases"].is_null() {
        r["aliases"] = json!([]);
    }
    if r["availability"] != "available" || r["builtin"] == true {
        return;
    }
    let prev = r["resource_digest"].clone();
    if identify(r, None).is_err()
        || (r["managed"] == true && !prev.is_null() && prev != r["resource_digest"])
    {
        r["resource_digest"] = prev;
        r["availability"] = json!("missing");
        r["reason"] = json!("sound_source_changed");
    }
}

fn snapshot(path: &Path, target: &Path, left: &mut u64) -> Res<()> {
    let file = open_authorized_sound_file(path, Scope::EXPLICIT, "sound_source_unsafe")?;
    *left = left
        .checked_sub(file.identity.len)
        .ok_or("sound_package_budget_exceeded")?;
    fs::create_dir_all(target.parent().unwrap()).map_err(|_| "sound_copy_failed")?;
    let mut out = fs::File::create_new(target).map_err(|_| "sound_copy_failed")?;
    state::audio_snapshot(path, file.identity.len, &mut out)?;
    out.sync_all().map_err(|_| "sound_copy_failed")?;
    drop(out);
    file.verify()?;
    if digest(&file)?
        != digest(&open_authorized_sound_file(
            target,
            Scope::EXPLICIT,
            "sound_copy_failed",
        )?)?
    {
        return err("sound_source_changed");
    }
    Ok(())
}

fn copy_package(r: &Value, dest: &Path) -> Res<PathBuf> {
    let mut left = PACKAGE_BYTES;
    let path = Path::new(string(r, "internal_path")?);
    let base = path.parent().ok_or("invalid_pack_path_escape")?;
    let target = dest.join(path.file_name().ok_or("invalid_sound_path")?);
    snapshot(path, &target, &mut left)?;
    if r["content_sha256"]
        != digest(&open_authorized_sound_file(
            &target,
            Scope::EXPLICIT,
            "sound_copy_failed",
        )?)?
    {
        return err("sound_source_changed");
    }
    if let Some(deps) = r["sample_dependencies"].as_object() {
        for (name, expected) in deps {
            let key = relative(Path::new(name))?;
            let out = dest.join(key);
            snapshot(&base.join(key), &out, &mut left)?;
            if expected
                != &digest(&open_authorized_sound_file(
                    &out,
                    Scope::EXPLICIT,
                    "sound_copy_failed",
                )?)?
            {
                return err("sound_source_changed");
            }
        }
    }
    Ok(target)
}

impl Catalog {
    pub(crate) fn choices(&self, query: &str) -> (&'static str, Vec<&Value>) {
        if query.is_empty() {
            return ("search", vec![]);
        }
        for field in ["sound_id", "display_name", "alias", "relink"] {
            let candidates: Vec<_> = self
                .resources
                .iter()
                .filter(|r| match field {
                    "alias" => r["aliases"]
                        .as_array()
                        .is_some_and(|aliases| aliases.iter().any(|v| v == query)),
                    "relink" => r["content_sha256"] == query,
                    _ => r[field] == query,
                })
                .collect();
            if !candidates.is_empty() {
                return (field, candidates);
            }
        }
        ("search", vec![])
    }
    pub(crate) fn select_id(&self, query: &str, existing: bool) -> Res<String> {
        let (field, choices) = self.choices(query);
        if choices.is_empty() {
            return err("sound_id_missing");
        }
        if field == "relink" || choices.len() > 1 || existing && field != "sound_id" {
            let code = if field == "relink" {
                "confirm_sound_relink"
            } else if choices.len() > 1 {
                "ambiguous_sound"
            } else {
                "explicit_sound_id_required"
            };
            let candidates:Vec<_>=choices.iter().map(|r|json!({"sound_id":r["sound_id"],"display_name":r["display_name"],"resource_digest":r["resource_digest"]})).collect();
            return Err(format!("{code}|{}", json!({"candidates":candidates})));
        }
        Ok(string(choices[0], "sound_id")?.into())
    }
    pub(super) fn bump(&mut self) -> Res<()> {
        self.revision = self
            .revision
            .checked_add(1)
            .filter(|n| *n < (1 << 53))
            .ok_or("invalid_catalog_revision")?;
        Ok(())
    }
    pub fn available(&self, b: &Binding) -> bool {
        self.find(&b.sound_id).is_ok_and(|r| {
            r["availability"] == "available"
                && r["presets"]
                    .as_array()
                    .is_some_and(|ps| ps.iter().any(|p| p["preset_id"] == b.preset_id))
                && b.resource_digest
                    .as_ref()
                    .is_none_or(|d| Self::identity(r).as_ref() == Ok(d))
        })
    }
    pub(super) fn identity(r: &Value) -> Res<String> {
        if r["format"] == "sf2" {
            digest(&Self::open_resource(r)?)
        } else {
            Ok(string(r, "resource_digest")?.into())
        }
    }
    pub(crate) fn resolve_bound(&self, b: &Binding) -> Res<ResolvedSound> {
        let sound = self
            .resolve(&b.sound_id, &b.preset_id, false)
            .map_err(|_| "missing_dependency")?;
        let actual = match &sound {
            ResolvedSound::Sf2 { binding, file, .. } => {
                if binding.resource_digest.as_deref() != Some(&digest(file)?) {
                    return err("missing_dependency");
                }
                binding
            }
            ResolvedSound::Sampler { binding, .. } => binding,
        };
        if b.resource_digest.is_some() && b.resource_digest != actual.resource_digest {
            return err("missing_dependency");
        }
        Ok(sound)
    }
    pub fn set_project(&mut self, root: Option<&Path>) -> Res<()> {
        self.project_root = root.map(Path::to_owned);
        self.refresh()
    }
    pub(super) fn overlays(&mut self) -> Res<()> {
        self.resources
            .retain(|r| r.get("internal_origin").is_none());
        self.user_revision = 0;
        if let Some(path) = &self.user_manifest {
            if path.is_file() {
                let v: Value = state::read_json_path(path, "manifest_read_failed")?;
                self.user_revision = v["catalog_revision"].as_u64().unwrap_or(0);
                for r in v["sounds"].as_array().ok_or("manifest_read_failed")? {
                    if r["managed"] != true
                        || self
                            .resources
                            .iter()
                            .any(|other| other["sound_id"] == r["sound_id"])
                    {
                        continue;
                    }
                    let mut r = r.clone();
                    r["internal_origin"] = json!("user");
                    self.resources.push(r);
                }
            }
        }
        if let Some(root) = &self.project_root {
            let path = root.join("sound-closure.json");
            if path.is_file() {
                let v: Value = state::read_json_path(&path, "manifest_read_failed")?;
                for data in v["sounds"].as_array().ok_or("manifest_read_failed")? {
                    let id = string(data, "sound_id")?;
                    let mut r = data.clone();
                    let path = root.join(relative(Path::new(string(data, "internal_path")?))?);
                    r["internal_path"] = json!(path);
                    r["internal_pack_root"] = json!(root);
                    r["internal_origin"] = json!("fork");
                    r["fork_copy"] = json!(true);
                    if let Some(deps) = r["internal_dependencies"].as_array_mut() {
                        for dep in deps {
                            dep["path"] =
                                json!(root.join(relative(Path::new(string(dep, "path")?))?));
                        }
                    }
                    if let Some(current) = self.resources.iter_mut().find(|x| x["sound_id"] == id) {
                        if current["builtin"] == true {
                            continue;
                        }
                        if current["resource_digest"] == r["resource_digest"] {
                            r["internal_shared"] = json!(current["internal_origin"] == "user");
                            for k in ["aliases", "display_name", "name", "tags"] {
                                r[k] = current[k].clone();
                            }
                        }
                        *current = r;
                    } else {
                        self.resources.push(r);
                    }
                }
            }
        }
        Ok(())
    }
    pub fn copy_sounds(&mut self, p: &Project, source: &Path, dest: &Path) -> Res<()> {
        self.set_project(Some(source))?;
        let mut seen = HashSet::new();
        let mut sounds = vec![];
        for b in p.tracks.iter().filter_map(|t| t.sound_binding.as_ref()) {
            self.resolve_bound(b)?;
            let r = self.find(&b.sound_id)?;
            if r["builtin"] == true || !seen.insert(&b.sound_id) {
                continue;
            }
            let target = copy_package(r, &dest.join(format!("sound-{}", seen.len())))?;
            let mut q = public(r);
            q["path"] = json!(target);
            let mut copy = Self::make_resource(&q, None)?;
            if copy["resource_digest"] != r["resource_digest"] {
                return err("sound_source_changed");
            }
            copy["aliases"] = r["aliases"].clone();
            copy["managed"] = json!(true);
            copy.as_object_mut()
                .unwrap()
                .remove("internal_pending_dependencies");
            copy["internal_path"] = json!(target.strip_prefix(dest).unwrap());
            if let Some(deps) = copy["internal_dependencies"].as_array_mut() {
                for dep in deps {
                    dep["path"] = json!(Path::new(string(dep, "path")?)
                        .strip_prefix(dest)
                        .map_err(|_| "sound_copy_failed")?);
                }
            }
            sounds.push(copy);
        }
        if !sounds.is_empty() {
            state::atomic_json(&dest.join("sound-closure.json"), &json!({"sounds":sounds}))?;
        }
        Ok(())
    }

    // Only a trusted local CLI caller can supply a path outside the task sandbox.
    pub fn import_managed(&mut self, id: &str, path: &Path, meta: &Value) -> Res<Value> {
        let root = self
            .manifest
            .as_ref()
            .and_then(|p| p.parent())
            .ok_or("invalid_registry_path")?;
        if path.components().any(|c| c == Component::ParentDir) {
            return err("invalid_pack_path_escape");
        }
        let dest = root.join(format!("asset-{}", state::unique()));
        fs::create_dir(&dest).map_err(|_| "sound_copy_failed")?;
        let result = (|| {
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let mut q = json!({"managed_import":true,"sound_id":id,"name":path.file_stem().and_then(|s|s.to_str()).ok_or("invalid_sound_name")?});
            for key in ["name", "tags", "presets", "license"] {
                if let Some(v) = meta.get(key) {
                    q[key] = v.clone();
                }
            }
            let target = match ext.as_str() {
                "wav" | "flac" => {
                    let sample = format!("sample.{ext}");
                    let mut budget = PACKAGE_BYTES;
                    snapshot(path, &dest.join(&sample), &mut budget)?;
                    let kit = dest.join("kit.json");
                    state::atomic_json(
                        &kit,
                        &json!({"version":1,"zones":[{"sample":sample,"note":36}]}),
                    )?;
                    q["format"] = json!("wavkit");
                    kit
                }
                "sf2" | "sfz" => {
                    q["format"] = json!(ext);
                    q["path"] = json!(path);
                    let resource = Self::make_resource(&q, None)?;
                    if meta
                        .get("sha256")
                        .is_some_and(|d| d != &resource["content_sha256"])
                    {
                        return err("sound_identity_mismatch");
                    }
                    // Validate the original spelling as well as canonical dependencies.
                    let mut resource = resource;
                    resource["internal_path"] = json!(path);
                    copy_package(&resource, &dest)?
                }
                _ => return err("sound_unsupported"),
            };
            q["path"] = json!(target);
            self.transaction(|c| {
                let mut q = q.clone();
                let old = c.resources.iter().position(|r| r["sound_id"] == id);
                if let Some(i) = old {
                    if c.resources[i]["managed"] != true || meta["relink"] != true {
                        return err("sound_exists");
                    }
                    for key in ["name", "tags", "license", "presets"] {
                        q[key] = c.resources[i][key].clone();
                    }
                }
                let mut r = Self::make_resource(&q, old.map(|i| &c.resources[i]))?;
                r["managed"] = json!(true);
                let result = json!({"resource":public(&r),"catalog_revision":c.revision});
                if let Some(i) = old {
                    c.resources[i] = r;
                } else {
                    c.resources.push(r);
                }
                Ok(result)
            })
        })();
        if result.as_ref().is_err_and(|code| !state::uncertain(code)) {
            let _ = fs::remove_dir_all(dest);
        }
        result
    }
}

// Keep the same registry locks as catalog writers until the project rename completes.
impl Catalog {
    pub(crate) fn freeze_catalog(&mut self) -> Res<(Vec<fs::File>, String)> {
        let mut guards = vec![];
        if let Some((registry, packs)) = self.locks()? {
            guards.extend([registry, packs]);
        }
        if let Some(path) = &self.user_manifest {
            let path = state::canonical_file(path)?;
            if Some(&path) != self.manifest.as_ref() && Some(&path) != self.packs_manifest.as_ref()
            {
                // Avoid waiting on an aliased lock while holding the registry pair.
                guards.push(state::lock(
                    Path::new(&format!("{}.lock", path.display())),
                    false,
                )?);
            }
        }
        self.refresh()?;
        let resources: Vec<_> = self
            .resources
            .iter()
            .map(|r| {
                let digest = if r["availability"] == "available" {
                    Self::identity(r).ok()
                } else {
                    None
                };
                json!([r["sound_id"], r["availability"], digest, r["presets"]])
            })
            .collect();
        Ok((
            guards,
            state::hash(
                &serde_json::to_vec(&(&self.revision, &self.user_revision, resources)).unwrap(),
            ),
        ))
    }
}
