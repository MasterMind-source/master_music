pub mod bundle;
mod edits;
mod effect;
#[cfg(test)]
mod merge_tests;
pub mod project;
pub(crate) mod transactions;
use crate::{
    dsp::{audio_io, renderer},
    model::*,
    sound::{self, Catalog},
    state::{self, Session},
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
pub use transactions::PreviewHost;
const CACHE_BYTES: usize = 32 * 1024 * 1024;
const MAX_BATCH_STEPS: usize = 1024;
const MIX_V025_CAPABILITY: &str = "mix_v025_bus_auto_v1";
static BATCH_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum RequestKey {
    Explicit(String),
    Mix(String),
    Anonymous(u64),
    Child(Box<RequestKey>, usize),
}
impl RequestKey {
    fn memory(&self) -> usize {
        match self {
            Self::Explicit(id) | Self::Mix(id) => id.capacity(),
            Self::Anonymous(_) => 0,
            Self::Child(parent, _) => std::mem::size_of::<Self>() + parent.memory(),
        }
    }
}
struct Cached {
    preview: Option<tempfile::TempPath>,
    digest: String,
    response: Vec<u8>,
    bytes: usize,
}

#[derive(Default)]
struct ReplayCache {
    responses: HashMap<RequestKey, Cached>,
    bytes: usize,
    order: VecDeque<RequestKey>,
}

impl ReplayCache {
    fn cache_response(
        &mut self,
        key: RequestKey,
        digest: String,
        response: Vec<u8>,
        preview: Option<tempfile::TempPath>,
    ) {
        // Two owned keys, serialized response capacity and a conservative per-entry overhead.
        let bytes = response.capacity() + digest.capacity() + 2 * key.memory() + 512;
        if bytes > CACHE_BYTES {
            return;
        }
        if let Some(old) = self.responses.remove(&key) {
            self.bytes -= old.bytes;
            self.order.retain(|k| k != &key);
        }
        while self.order.len() >= 4096 || self.bytes + bytes > CACHE_BYTES {
            if let Some(old) = self
                .order
                .pop_front()
                .and_then(|key| self.responses.remove(&key))
            {
                self.bytes -= old.bytes;
            } else {
                break;
            }
        }
        self.bytes += bytes;
        self.order.push_back(key.clone());
        self.responses.insert(
            key,
            Cached {
                preview,
                digest,
                response,
                bytes,
            },
        );
    }
}

pub struct Engine {
    pub session: Option<Session>,
    catalog: Catalog,
    replay: ReplayCache,
    active: HashSet<RequestKey>,
    history: edits::History,
    transaction: Option<transactions::Transaction>,
    staging: bool,
    pub shutdown: bool,
    last_path: Option<PathBuf>,
    uncertain: bool,
    group_recovery: bool,
    pending_project: Option<(Session, bool)>,
}

fn batch_size(q: &Value, depth: usize, remaining: &mut usize) -> Res<()> {
    if q["op"] != "batch" {
        return Ok(());
    }
    let Some(steps) = q["steps"].as_array() else {
        return Ok(());
    };
    if depth >= 32 || steps.len() > *remaining {
        return err("invalid_steps");
    }
    *remaining -= steps.len();
    for step in steps {
        batch_size(step, depth + 1, remaining)?;
    }
    Ok(())
}

fn recovery_op(op: &str) -> bool {
    matches!(op, "open" | "reopen" | "close")
}

fn export_track_ids<'a>(p: &Project, q: &'a Value) -> Res<Option<HashSet<&'a str>>> {
    let field = if q.get("source_track_ids").is_some() {
        // The renderer validates remaining Return IDs against the resolved graph,
        // including the implicit reverb and delay buses.
        let target = string(q, "track_id")?;
        if q["op"] != "export_stem"
            || q.get("track_ids").is_some()
            || p.schema_version != "2.0"
            || matches!(target, "master" | "master_bus")
            || p.track(target).is_ok()
        {
            return err("invalid_track_ids");
        }
        "source_track_ids"
    } else {
        "track_ids"
    };
    let Some(value) = q.get(field) else {
        return Ok(None);
    };
    let ids = value
        .as_array()
        .filter(|ids| !ids.is_empty())
        .ok_or("invalid_track_ids")?;
    let mut selected = HashSet::with_capacity(ids.len());
    for id in ids {
        let id = id
            .as_str()
            .filter(|id| !id.trim().is_empty() && !id.chars().any(char::is_control))
            .ok_or("invalid_track_ids")?;
        if !selected.insert(id) {
            return err("invalid_track_ids");
        }
        p.track(id)?;
    }
    Ok(Some(selected))
}

fn master_trim(q: &Value) -> Res<Option<f32>> {
    let db = optional_num(q, "master_trim_db", 0., "invalid_master_trim_db")?;
    if !(-120. ..=0.).contains(&db) {
        return err("invalid_master_trim_db");
    }
    Ok((db != 0.).then(|| 10f64.powf(db / 20.) as f32))
}

fn suggest_master_trim(result: &mut Value) {
    let peak = result["ebu_r128"]["true_peak_dbtp"]
        .as_f64()
        .or_else(|| result["master"]["metrics"]["ebu_r128"]["true_peak_dbtp"].as_f64());
    if let Some(p) = peak.filter(|p| p.is_finite() && *p >= -0.3) {
        result["suggested_master_trim_db"] = json!(-0.4 - p);
    }
}

fn wav_result(
    rendered: renderer::RenderResult,
    artifact: &str,
    content: usize,
    master: bool,
) -> Value {
    let mut result =
        json!({"artifact":artifact,"content_samples":content,"tail_samples":rendered.tail_samples});
    if !rendered.metrics[0].ebu.is_null() {
        result["ebu_r128"] = rendered.metrics[0].ebu.clone();
    }
    if master {
        suggest_master_trim(&mut result);
    }
    if !rendered.gr_stats.is_empty() {
        result["gr_stats"] = Value::Array(rendered.gr_stats);
    }
    if rendered.tail_truncated {
        result["tail_truncated"] = json!(true);
    }
    result
}

fn export_cancel_file(q: &Value) -> Res<Option<PathBuf>> {
    let Some(job) = q.get("export_job_id") else {
        return Ok(None);
    };
    let job = job
        .as_str()
        .filter(|id| {
            id.len() == 36
                && id.bytes().enumerate().all(|(i, b)| {
                    if matches!(i, 8 | 13 | 18 | 23) {
                        b == b'-'
                    } else {
                        b.is_ascii_hexdigit()
                    }
                })
        })
        .ok_or("invalid_export_job_id")?;
    Ok(std::env::var_os("HME_EXPORT_CANCEL_DIR").map(|dir| PathBuf::from(dir).join(job)))
}

fn read_op(op: &str, q: &Value) -> bool {
    matches!(
        op,
        "ping"
            | "discover"
            | "capabilities"
            | "shutdown"
            | "batch"
            | "sound_catalog"
            | "catalog_list"
            | "discover_sounds"
            | "sound_search"
            | "sound_validate"
            | "sound_mapping"
            | "sound_pack_list"
            | "sound_pack_get"
            | "session_summary"
            | "inspect"
            | "timeline_get"
            | "clip_query"
            | "midi_query"
            | "sound_binding_get"
            | "binding_get"
            | "instrument_get"
            | "mix_get"
            | "mix_query"
            | "audio_query"
            | "transport_get"
            | "playback_status"
            | "effect_query"
            | "project_dump"
            | "preview_range_edit"
    ) || (op == "sound_scan" && q["auto_register"] != true)
}
pub fn failure(q: &Value, code: &str) -> Value {
    let (code, details) = code.split_once('|').map_or((code, None), |(c, d)| {
        (c, serde_json::from_str::<Value>(d).ok())
    });
    let rejected = matches!(
        code,
        "NO_SESSION" | "SESSION_ALREADY_OPEN" | "ENGINE_BUSY" | "edit_while_playing"
    );
    let uncertain = state::uncertain(code);
    let category = if uncertain {
        "uncertain"
    } else if matches!(
        code,
        "NO_SESSION"
            | "SESSION_ALREADY_OPEN"
            | "edit_while_playing"
            | "tempo_map_requires_empty_lite_project"
            | "meter_map_requires_empty_lite_project"
            | "timeline_requires_empty_lite_project"
            | "explicit_sound_id_required"
            | "ambiguous_sound"
            | "confirm_sound_relink"
            | "candidate_operation_forbidden"
    ) {
        "precondition"
    } else if matches!(
        code,
        "ENGINE_BUSY"
            | "edit_conflict"
            | "invalid_txn_id"
            | "sound_catalog_drift"
            | "session_generation_mismatch"
            | "stale_candidate_revision"
            | "history_group_mismatch"
            | "transaction_busy"
            | "locked_scope"
            | "true_peak_rejected"
            | "track_id_conflict"
            | "stale_expected_revision"
            | "destination_exists"
            | "sound_exists"
            | "request_id_payload_mismatch"
    ) {
        "conflict"
    } else if matches!(
        code,
        "realtime_backend_unavailable"
            | "missing_dependency"
            | "sound_missing"
            | "sound_id_missing"
            | "sound_unsupported"
            | "sf2_missing"
            | "wavkit_missing"
            | "wavkit_sample_missing"
            | "sfz_missing"
            | "sfz_include_missing"
            | "sfz_sample_missing"
            | "sound_source_changed"
            | "effect_unavailable"
            | "midi_export_unavailable"
            | "unsupported_legacy_session"
            | "audio_source_missing"
            | "audio_source_changed"
    ) {
        "unavailable"
    } else if code.starts_with("invalid")
        || code.contains("_invalid")
        || matches!(
            code,
            "unknown_operation"
                | "mix_cycle"
                | "sidechain_requires_compressor"
                | "unsupported_mix_buses"
                | "input_trim_requires_track"
                | "input_trim_requires_schema_2"
                | "unsupported_app_version"
                | "effect_requires_schema_2"
                | "unsupported_schema_version"
                | "builtin_sound_protected"
                | "unsupported_sample_rate"
                | "wav_capacity_exceeded"
                | "render_budget_exceeded"
                | "effect_state_memory_budget_exceeded"
                | "resource_budget_exceeded"
                | "json_budget_exceeded"
                | "history_budget_exceeded"
                | "request_too_large"
        )
    {
        "invalid_input"
    } else {
        "execution_failed"
    };
    let retryable = uncertain
        || matches!(code, "ENGINE_BUSY" | "realtime_backend_unavailable")
        || (code == "resource_budget_exceeded"
            && details.as_ref().is_some_and(|d| d["scope"] == "process"));
    let hint = match code {
        "resource_budget_exceeded" => "reduce_sound_residency_or_release_concurrent_renders",
        "effect_state_memory_budget_exceeded" => {
            "reduce_delay_times_disable_effects_or_lower_sample_rate"
        }
        "instrument_missing" => "bind_a_sound_to_each_unbound_track_and_retry",
        "true_peak_rejected" => "verify_full_render_and_lower_true_peak_below_minus_0_3_dbtp",
        "NO_SESSION" => "create_or_open_session_then_retry",
        "SESSION_ALREADY_OPEN" => "close_or_reuse_current_session",
        "ENGINE_BUSY" => "wait_for_the_other_engine_process_and_retry",
        "edit_while_playing" => "pause_or_stop_transport_then_retry",
        "realtime_backend_unavailable" => "restart_with_dummy_or_a_working_jack_pipewire_backend",
        "missing_dependency" | "sound_missing" | "sound_id_missing" | "sound_unsupported" => {
            "call_discover_or_sound_catalog_and_choose_an_available_sound"
        }
        "builtin_sound_protected" => "modify_or_register_a_custom_sound_id_instead_of_builtin",
        "sound_exists" => "set_overwrite_true_or_use_sound_update_or_choose_a_new_sound_id",
        "invalid_request" | "invalid_input" => "correct_the_request_fields_and_retry",
        _ if uncertain => "open_reopen_or_close_to_verify_disk_state_before_retry",
        _ => "inspect_the_error_and_retry_only_after_the_precondition_is_resolved",
    };
    let response_op = q["op"].as_str().filter(|op| op.len() <= 128).unwrap_or("");
    let request_id = q
        .get("request_id")
        .filter(|id| id.as_str().is_some_and(|s| s.len() <= 1280));
    let mut response = json!({"status":if rejected{"rejected"}else{"failed"},"op":response_op,
        "request_id":request_id,"error_code":code,"error_category":category,
        "retryable":retryable,"recovery_hint":hint});

    if let Some(Value::Object(details)) = details {
        for (k, v) in details {
            response[k] = v;
        }
    }
    response
}
impl Engine {
    fn render_bundle(&self, q: &Value) -> Res<Value> {
        bundle::render(self.project()?, &self.catalog, q)
    }
    pub fn new() -> Res<Self> {
        Ok(Self {
            session: None,
            catalog: Catalog::new()?,
            replay: ReplayCache::default(),
            active: HashSet::new(),
            history: edits::History::default(),
            transaction: None,
            staging: false,
            shutdown: false,
            last_path: None,
            uncertain: false,
            group_recovery: false,
            pending_project: None,
        })
    }
    pub fn handle(&mut self, q: Value) -> Value {
        // Reject the entire batch before a preceding step can run, abort the
        // transaction, or consult a committed replay entry.
        if transactions::contains_preview(&q) {
            return failure(&q, "candidate_operation_forbidden");
        }
        // Live metadata stays outside cached results and durable commit receipts.
        let publish_groups = matches!(
            q["op"].as_str(),
            Some("txn_commit" | "desktop_edit" | "project_apply" | "batch")
        ) && (q["txn_id"].is_null() || q["op"] == "txn_commit");
        let mut response = self.route(q);
        if publish_groups && response["status"] == "succeeded" {
            response["history_groups"] = self.history.groups();
        }
        response
    }
    fn checked_request(&mut self, q: Value) -> Value {
        if q.get("request_id")
            .is_some_and(|id| !id.is_null() && !valid_id(id))
        {
            return failure(&q, "invalid_request_id");
        }
        let mut remaining = MAX_BATCH_STEPS;
        if let Err(e) = batch_size(&q, 0, &mut remaining) {
            return failure(&q, &e);
        }
        let key = q["request_id"]
            .as_str()
            .map(|id| RequestKey::Explicit(id.to_owned()));
        self.handle_operation(q, key)
    }

    fn handle_operation(&mut self, q: Value, fallback: Option<RequestKey>) -> Value {
        // Transport IDs may change on retry. Hash the canonical JSON envelope
        // (including both revisions and the reserved candidate fields).
        if (q["op"] == "desktop_edit" && q["action"] == "mix_composite" || self.staging)
            && q.get("operation_id").is_some()
        {
            if !valid_id(&q["operation_id"]) {
                return failure(&q, "invalid_request_id");
            }
            let session = self.session.as_ref().map(|s| &s.project.session_id);
            let key = RequestKey::Mix(json!([session, q["operation_id"]]).to_string());
            if self.staging
                && self
                    .transaction
                    .as_ref()
                    .is_some_and(|t| t.previews.responses.contains_key(&key))
            {
                return failure(&q, "request_id_payload_mismatch");
            }
            let mut request = q;
            let transport = request["request_id"].take();
            let mut response = self.handle_key(request, Some(key));
            response["request_id"] = transport;
            return response;
        }
        self.handle_key(q, fallback)
    }

    fn handle_key(&mut self, q: Value, key: Option<RequestKey>) -> Value {
        let op = q["op"].as_str().unwrap_or("");
        if self.staging
            && !q["candidate_revision"].is_null()
            && self
                .transaction
                .as_ref()
                .is_some_and(|t| t.revision != q["candidate_revision"])
            && !key
                .as_ref()
                .is_some_and(|key| self.replay.responses.contains_key(key))
        {
            return failure(&q, "stale_candidate_revision");
        }
        if self.group_recovery && matches!(op, "batch" | "open" | "close") {
            return failure(&q, "state_uncertain");
        }
        let recovery = self.uncertain && recovery_op(op);
        if self.uncertain && !recovery && !read_op(op, &q) {
            return failure(&q, "state_uncertain");
        }
        let digest = if key.is_some() {
            match state::bounded_json(&q, false, state::MAX_JSON_BYTES + 2048) {
                Ok(bytes) => state::hash(&bytes),
                Err(e) => return failure(&q, &e),
            }
        } else {
            String::new()
        };
        if let Some(key) = &key {
            if self.active.contains(key) {
                return failure(&q, "request_id_payload_mismatch");
            }
            if let Some(entry) = self.replay.responses.get(key) {
                if entry.digest != digest {
                    return failure(&q, "request_id_payload_mismatch");
                }
                if !recovery {
                    if let Ok(response) = serde_json::from_slice(&entry.response) {
                        return response;
                    }
                }
            }
            self.active.insert(key.clone());
        }

        let mut response = match self.dispatch(&q, key.as_ref()) {
            Ok(result) => {
                json!({"status":"succeeded","op":op,"request_id":q["request_id"],"result":result})
            }
            Err(code) => {
                self.uncertain |= state::uncertain(&code);
                failure(&q, &code)
            }
        };
        if self.staging && response["status"] == "succeeded" {
            let t = self.transaction.as_ref().unwrap();
            if response["result"].is_object() {
                response["result"]["candidate_revision"] = json!(t.revision);
                if !read_op(op, &q) || op == "batch" {
                    response["result"]["staged"] = json!(true);
                    response["result"]["revision"] = json!(t.project.revision);
                }
            }
            response["candidate_revision"] = json!(t.revision);
        }
        let encoded =
            state::bounded_json(&response, false, state::MAX_JSON_BYTES).unwrap_or_else(|_| {
                response = failure(&q, "response_budget_exceeded");
                serde_json::to_vec(&response).unwrap_or_default()
            });
        if let Some(key) = key {
            self.active.remove(&key);
            self.replay.cache_response(key, digest, encoded, None);
        }
        response
    }

    fn project(&self) -> Res<&Project> {
        if self.staging {
            return Ok(&self.transaction.as_ref().ok_or("invalid_txn_id")?.project);
        }
        self.session
            .as_ref()
            .map(|s| &s.project)
            .ok_or("NO_SESSION".into())
    }
    fn mutate(&mut self, q: &Value, f: impl FnOnce(&mut Project) -> Res<Value>) -> Res<Value> {
        let mut p = self.project()?.clone();
        let v = f(&mut p)?;
        self.commit(q, p, None)?;
        Ok(v)
    }
    fn commit(&mut self, q: &Value, mut p: Project, mut entry: Option<edits::Entry>) -> Res<()> {
        if entry.is_some()
            || q.get("locked_tracks")
                .is_some_and(|v| v.as_array().is_none_or(|a| !a.is_empty()))
        {
            let scope = transactions::checked_scope(q, self.project()?, &p)?;
            if let Some(e) = &mut entry {
                if scope["track_ids"].as_array().unwrap().is_empty()
                    && scope["global"] == false
                    && scope["buses"] == false
                {
                    // An unchanged gesture must not replace the redo branch.
                    entry = None;
                } else {
                    e.scope = scope;
                }
            }
        }
        p.commit_identity = None;
        p.refresh_version();
        if self.staging {
            return self.stage(p);
        }
        let s = self.session.as_mut().ok_or("NO_SESSION")?;
        p.revision = p.revision.checked_add(1).ok_or("invalid_revision")?;
        p.dirty = true;
        s.write(&p)?;
        s.project = p;
        if let Some(e) = entry {
            self.history.record(e);
        }
        Ok(())
    }
    fn summary(
        &self,
        inspect: bool,
        include_notes: bool,
        include_automation: bool,
        include_effects: bool,
    ) -> Res<Value> {
        let p = self.project()?;
        let playback = clips::playback(p);
        let tracks: Vec<_> = playback.tracks.iter().zip(&p.tracks).map(|(t,source)| {
            let mut track = json!({"track_id":t.track_id,"name":t.name,"kind":t.kind,"mix":t.mix.public()});
            if let Some(bus) = &t.output_bus {
                track["output_bus"] = json!(bus);
            }
            if !t.role.is_empty() {
                track["role"] = json!(t.role);
            }
            track["automation_summary"] = automation::summary(&t.automation);
            if inspect || include_effects {
                track["effects"] = json!(t.effects);
            }
            if inspect || include_automation {
                track["automation"] = json!(t.automation);
            }
            if t.kind == "midi" {
                if !source.clips.is_empty(){track["clip_count"]=json!(source.clips.len());}
                if include_notes {
                    track["notes"] = json!(t.notes);
                    track["cc"] = json!(t.cc);
                    if !t.pitch_bend.is_empty() { track["pitch_bend"] = json!(t.pitch_bend); }
                }
                if !inspect || t.sound_binding.is_some() {
                    track["sound_binding"] = json!(t.sound_binding);
                    if t.sound_binding.as_ref().is_some_and(|b|!self.catalog.available(b)){
                        track["missing_dependency"]=json!(true);
                        track["sound_binding"]["availability"]=json!("missing_dependency");
                    }
                }
                if !inspect {
                    track["note_count"] = json!(t.notes.len());
                    track["cc_count"] = json!(t.cc.len());
                    if !t.pitch_bend.is_empty() { track["pitch_bend_count"] = json!(t.pitch_bend.len()); }
                    track["midi_region_count"] = json!(source.clips.len().max(usize::from(!t.notes.is_empty() || !t.cc.is_empty() || !t.pitch_bend.is_empty())));
                    let start = t.notes.iter().map(|n| n.start).chain(t.pitch_bend.iter().map(|b| b.beat)).reduce(f64::min);
                    let end = t.notes.iter().map(|n| n.start + n.length).chain(t.pitch_bend.iter().map(|b| b.beat)).reduce(f64::max);
                    track["beat_range"] = match start.zip(end) {
                        Some((start, end)) => json!({"start":start,"end":end}),
                        None => Value::Null,
                    };
                    if let Some(end) = source.clips.iter().map(|clip| clip.start + clip.length).reduce(f64::max)
                        .or_else(|| clips::legacy_length(source)) {
                        track["clip_end_beat"] = json!(end);
                    }
                }
            } else if inspect {
                track["audio_regions"] = json!(t.audio_regions.iter().map(AudioRegion::public).collect::<Vec<_>>());
            } else {
                track["audio_region_count"] = json!(t.audio_regions.len());
                track["sample_range"] = if t.audio_regions.is_empty() {
                    Value::Null
                } else {
                    json!({"start":t.audio_regions.iter().map(|a|a.position_samples).min(),
                        "end":t.audio_regions.iter().map(|a|a.position_samples+a.length_samples).max()})
                };
            }
            track
        }).collect();
        let mut v = json!({"name":p.name,"schema_version":p.schema_version,"mix_buses":p.mix_buses,"session_id":p.session_id,"revision":p.revision,"dirty":p.dirty,"sample_rate":p.sample_rate,"timeline":p.timeline.public(),"transport":transport(!inspect),"tracks":tracks});
        if let Some(version) = p.required_version() {
            v["minimum_app_version"] = json!(version);
        }
        v["catalog_revision"] = json!(self.catalog.catalog_revision());
        v["tempo_map_count"] = json!(p.timeline.tempo_map.len());
        if !self.staging && !inspect {
            v["project_digest"] = json!(state::hash(&serde_json::to_vec(p).unwrap()));
        }
        v["edit_history"] = if self.staging {
            edits::History::default().cursor()
        } else {
            self.history.cursor()
        };
        if !self.staging {
            if let Some(identity) = &p.commit_identity {
                v["commit_identity"] = identity.clone();
            }
        }
        if inspect || include_effects {
            v["master"] = json!({"mix":p.master.public(),"effects":p.master.effects});
        }
        if inspect {
            v["host"] = sound::host();
            let diagnostics:Vec<_>=p.tracks.iter().filter(|t|t.kind=="midi"&&t.sound_binding.is_none()).map(|t|json!({"track_id":t.track_id,"code":"missing_instrument","availability":"missing","reason":"MIDI track has no bound SF2 instrument"})).collect();
            let mut diagnostics = diagnostics;
            diagnostics.extend(p.tracks.iter().filter(|t| t.sound_binding.as_ref().is_some_and(|b| !self.catalog.available(b))).map(|t|json!({"track_id":t.track_id,"code":"missing_dependency","availability":"missing_dependency"})));
            v["resource_diagnostics"] = json!(diagnostics);
            let outputs = p
                .tracks
                .iter()
                .map(|t| {
                    let destination = t
                        .output_bus
                        .as_ref()
                        .map_or_else(|| "Master".into(), |id| format!("group:{id}"));
                    json!({"track_id":t.track_id, "destination":destination})
                })
                .collect::<Vec<_>>();
            v["routing"] = json!({"master_bus":"Master","track_outputs":outputs});
            v["lock"] = json!("held");
        }
        Ok(v)
    }
    fn discover(&mut self) -> Res<Value> {
        self.catalog.refresh()?;
        let capabilities: Value = serde_json::from_str(include_str!("capabilities.json")).unwrap();
        let mut result = json!({"engine_version":"music-engine-0.1.0","sound_mapping":{"version":1},"desktop_edit":{"version":1,"sound_catalog_v2":true,"mix_buses_v1":true,"saturation_fx_v1":true,"query":"clip_query","transaction":"desktop_edit","velocity_patch":true,"range_preview":true,"scoped_inspection":true,"undoable_midi_range":true,"undoable_project_merge":true,"undoable_transaction_group":true},"protocol":{"name":"stdio-jsonl","draft_version":"0.1"},"backend":{"mode":"Dummy","realtime_audition":{"availability":"unavailable","reason":"Dummy backend selected; realtime audition is disabled"},"offline_export":{"availability":"available","reason":"native SF2, WavKit and SFZ, DSP, WAV/FLAC and SMF1 offline rendering"}},"capabilities":capabilities["capabilities"],"sound_capabilities":capabilities["sound_capabilities"],"sound_catalog":self.catalog.public(),"error_model":{"categories":["precondition","unavailable","invalid_input","conflict","execution_failed","uncertain"],"fields":["error_code","error_category","retryable","recovery_hint"]},"limitations":["single writer per directory project","SF2, WavKit and SFZ offline synthesis","native DSP; parameters aligned to Wave 0 TTL","Dummy transport; realtime audition unavailable","OxiSynth internal 64-sample scheduling granularity"]});
        // Only mirror implemented extensions from engine.mix.control. Keep both
        // discovery surfaces silent until the full extension is available.
        let mix = capabilities["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|cap| cap["capability_id"] == "engine.mix.control")
            .unwrap();
        for key in ["mix_v022_fx_v1", MIX_V025_CAPABILITY] {
            if mix[key] == true {
                result["desktop_edit"][key] = json!(true);
            }
        }
        result["catalog_revision"] = json!(self.catalog.catalog_revision());
        result["midi_pitch_bend"] = json!({"version":1});
        result["midi_export"] = json!({"range":true});
        result["artifact_export"] = json!({"track_ids":true,"cancel_job":true});
        Ok(result)
    }
    fn create(&mut self, q: &Value) -> Res<Value> {
        if self.session.is_some() {
            return err("SESSION_ALREADY_OPEN");
        }
        let version = schema(q.get("schema_version"), "2.0")?;
        self.catalog.set_project(None)?;
        let path = Path::new(string(q, "path")?);
        let sample_rate = optional_int(q, "sample_rate", 48000, 192000, "invalid_input")? as u32;
        if sample_rate < 8000 {
            return err("invalid_input");
        }
        let templ = q["template"].as_str().unwrap_or("");
        let sf2 = q["sf2"].as_str();
        if sample_rate > sound::sf2::MAX_SAMPLE_RATE
            && (sf2.is_some()
                || (templ == "e02_demo" && q["sound_id"].as_str().is_none_or(str::is_empty)))
        {
            return err("unsupported_sample_rate");
        }
        let mut sound = q["sound_id"].as_str().unwrap_or("").to_string();
        if let Some(sf2) = sf2 {
            let id = format!("sf2.local.{}", &state::hash(sf2.as_bytes())[..16]);
            self.catalog.handle(
                "sound_register",
                &json!({"sound_id":id,"path":sf2,"overwrite":true}),
            )?;
            sound = id;
        }
        if templ == "e02_demo" && sound.is_empty() {
            sound = "sf2.fluidr3_gm".into();
        }
        let binding = if sound.is_empty() {
            None
        } else {
            let binding = self.catalog.resolve(&sound, "", false)?.into_binding().0;
            self.catalog.validate_binding_rate(&binding, sample_rate)?;
            Some(binding)
        };
        let (dir, file) = Session::acquire(path, true)?;
        let mut p = Project {
            commit_identity: None,
            minimum_app_version: None,
            mix_buses: None,
            schema_version: version.clone(),
            session_id: format!("sess-{}", &state::hash(state::unique().as_bytes())[..16]),
            name: q["name"].as_str().unwrap_or("Untitled").into(),
            sample_rate,
            revision: 0,
            dirty: false,
            next_track_seq: 1,
            next_note_id: 0,
            next_region_seq: 1,
            timeline: Timeline::default(),
            master: Master::default(),
            tracks: vec![],
        };
        if !templ.is_empty() || binding.is_some() {
            let mut t = Track::new("trk-1".into(), "MIDI 1".into(), "midi".into());
            t.sound_binding = binding.map(|b| b.for_schema(&version));
            p.tracks.push(t);
            p.next_track_seq = 2;
        }
        let sid = p.session_id.clone();
        let s = Session {
            project: p,
            dir: dir.clone(),
            _lock: file,
        };
        self.create_project(s, true)?;
        Ok(json!({"session_id":sid,"recovered":false}))
    }
    fn create_project(&mut self, next: Session, activate: bool) -> Res<()> {
        next.project.validate()?;
        fs::create_dir(&next.dir).map_err(|_| "save_failed")?;
        if let Err(code) = next.write(&next.project) {
            if state::uncertain(&code) {
                self.pending_project = Some((next, activate));
            } else {
                let _ = fs::remove_dir(&next.dir);
            }
            return Err(code);
        }
        if activate {
            self.last_path = Some(next.dir.clone());
            self.session = Some(next);
        }
        Ok(())
    }
    fn confirm_disk(&mut self) -> Res<()> {
        let pending = self
            .pending_project
            .as_ref()
            .map(|(s, _)| Session::read(&s.dir))
            .transpose()?;
        let current = self
            .session
            .as_ref()
            .map(|s| Session::read(&s.dir))
            .transpose()?;
        self.catalog.recover()?;
        for project in [&pending, &current].into_iter().flatten() {
            self.catalog.verify_project_sounds(project)?;
        }
        if let (Some(s), Some(project)) = (&mut self.session, current) {
            s.project = project;
        }
        if let (Some((mut next, true)), Some(project)) = (self.pending_project.take(), pending) {
            next.project = project;
            self.last_path = Some(next.dir.clone());
            self.session = Some(next);
        }
        Ok(())
    }
    fn open(&mut self, q: &Value, reopen: bool, recovery: bool) -> Res<Value> {
        if self.session.is_some() && !reopen && !recovery {
            return err("SESSION_ALREADY_OPEN");
        }
        let path = q["path"]
            .as_str()
            .map(PathBuf::from)
            .or_else(|| {
                reopen
                    .then(|| {
                        self.session
                            .as_ref()
                            .map(|s| s.dir.clone())
                            .or_else(|| self.last_path.clone())
                    })
                    .flatten()
            })
            .ok_or("invalid_input")?;
        let same = self
            .session
            .as_ref()
            .is_some_and(|s| path.canonicalize().ok().as_ref() == Some(&s.dir));
        if same {
            let s = self.session.as_mut().ok_or("NO_SESSION")?;
            if !recovery {
                let project = Session::read(&s.dir)?;
                self.catalog.refresh()?;
                self.catalog.verify_project_sounds(&project)?;
                s.project = project;
            }
        } else {
            let s = Session::open(&path)?;
            self.catalog.set_project(Some(&s.dir))?;
            self.catalog.verify_project_sounds(&s.project)?;
            self.last_path = Some(s.dir.clone());
            self.session = Some(s);
        }
        let p = self.project()?;
        let mut response = json!({"schema_version":p.schema_version,"session_id":p.session_id,"recovered":recovery});
        if recovery {
            response["revision"] = json!(p.revision);
        }
        Ok(response)
    }
    fn dispatch(&mut self, q: &Value, key: Option<&RequestKey>) -> Res<Value> {
        if !q.is_object() {
            return err("invalid_request");
        }
        let op = string(q, "op")?;
        if recovery_op(op) {
            let recovery = self.uncertain;
            if recovery {
                self.confirm_disk()?;
            }
            let result = if op == "close" {
                if !recovery {
                    self.project()?;
                }
                self.session = None;
                Ok(json!({"closed":true}))
            } else {
                self.open(q, op == "reopen", recovery)
            };
            if result.is_ok() {
                self.history = edits::History::default();
                self.transaction = None;
                self.uncertain = false;
                self.group_recovery = false;
            }
            return result;
        }
        match op {
            "ping" => Ok(json!({"healthy":true,"host":sound::host()})),
            "discover" | "capabilities" => self.discover(),
            "shutdown" => {
                self.session = None;
                self.shutdown = true;
                Ok(json!({"stopped":true}))
            }
            "sound_catalog" | "catalog_list" | "discover_sounds" | "sound_search"
            | "sound_register" | "sound_update" | "sound_remove" | "sound_scan"
            | "sound_validate" => self.catalog.handle(op, q),
            "sound_mapping" => self.catalog.mapping(q),
            "sound_preview" => {
                self.catalog.refresh()?;
                renderer::preview(&self.catalog, q)
            }
            "create" => self.create(q),
            "save" => {
                self.catalog.refresh()?;
                self.catalog.verify_project_sounds(self.project()?)?;
                let s = self.session.as_mut().unwrap();
                let mut p = s.project.clone();
                p.revision = p.revision.checked_add(1).ok_or("invalid_revision")?;
                p.dirty = false;
                p.commit_identity = None;
                p.refresh_version();
                s.write(&p)?;
                s.project = p;
                Ok(json!({"revision":s.project.revision}))
            }
            "save_as" => {
                self.catalog.refresh()?;
                self.catalog.verify_project_sounds(self.project()?)?;
                let s = self.session.as_ref().ok_or("NO_SESSION")?;
                let (dir, file) = Session::acquire(Path::new(string(q, "path")?), true)?;
                let mut p = s.project.clone();
                p.revision = p.revision.checked_add(1).ok_or("invalid_revision")?;
                p.dirty = false;
                p.commit_identity = None;
                p.refresh_version();
                let next = Session {
                    project: p,
                    dir: dir.clone(),
                    _lock: file,
                };
                let sid = next.project.session_id.clone();
                self.create_project(next, true)?;
                Ok(json!({"session_id":sid}))
            }
            "snapshot" => {
                let s = self.session.as_ref().ok_or("NO_SESSION")?;
                let sid = format!("snapshot-{}", state::unique());
                let dir = s.dir.with_file_name(format!(
                    "{}.{}",
                    s.dir.file_name().unwrap().to_string_lossy(),
                    sid
                ));
                let (dir, file) = Session::acquire(&dir, true)?;
                let next = Session {
                    project: s.project.clone(),
                    dir,
                    _lock: file,
                };
                self.create_project(next, false)?;
                Ok(json!({"snapshot_id":sid}))
            }
            "session_summary" => {
                self.catalog.refresh()?;
                if q["track_identity_only"] == true {
                    let p = self.project()?;
                    let id = string(q, "track_id")?;
                    let (index, t) = p
                        .tracks
                        .iter()
                        .enumerate()
                        .find(|(_, t)| t.track_id == id)
                        .ok_or("track_missing")?;
                    return Ok(
                        json!({"track_id":t.track_id,"name":t.name,"kind":t.kind,"track_number":index+1,
                        "timeline":p.timeline.public(),"sample_rate":p.sample_rate}),
                    );
                }
                self.summary(
                    false,
                    boolean(q, "include_notes", true)?,
                    boolean(q, "include_automation", false)?,
                    boolean(q, "include_effects", false)?,
                )
            }
            "inspect" => {
                self.catalog.refresh()?;
                self.summary(true, true, true, true)
            }
            "timeline_get" => Ok(self.project()?.timeline.public()),
            "timeline_set" | "set_tempo" | "set_tempo_meter" | "tempo_set" => self.mutate(q, |p| {
                let bpm = optional_num(q, "bpm", p.timeline.bpm, "invalid_bpm")?;
                if !(1. ..=1000.).contains(&bpm) {
                    return err("invalid_bpm");
                }
                let (num, den) = if let Some(m) = q.get("meter") {
                    let s = m.as_str().ok_or("invalid_meter")?;
                    let (a, b) = s.split_once('/').ok_or("invalid_meter")?;
                    (
                        a.parse::<u32>().map_err(|_| "invalid_meter")?,
                        b.parse::<u32>().map_err(|_| "invalid_meter")?,
                    )
                } else {
                    (
                        optional_int(
                            q,
                            "numerator",
                            p.timeline.numerator as u64,
                            64,
                            "invalid_meter",
                        )? as u32,
                        optional_int(
                            q,
                            "denominator",
                            p.timeline.denominator as u64,
                            64,
                            "invalid_meter",
                        )? as u32,
                    )
                };
                if num == 0 || num > 64 || den > 64 || !den.is_power_of_two() {
                    return err("invalid_meter");
                }
                let mut timeline = p.timeline.clone();
                timeline.bpm = bpm;
                timeline.numerator = num;
                timeline.denominator = den;
                if let Some(map) = q.get("tempo_map") {
                    if !p.tracks.is_empty() {
                        return err("tempo_map_requires_empty_lite_project");
                    }
                    timeline.tempo_map =
                        serde_json::from_value(map.clone()).map_err(|_| "invalid_tempo_map")?;
                    if timeline.tempo_map.len() > 128 {
                        return err("invalid_tempo_map");
                    }
                }
                if let Some(map) = q.get("meter_map") {
                    if !p.tracks.is_empty() {
                        return err("meter_map_requires_empty_lite_project");
                    }
                    timeline.meter_map =
                        serde_json::from_value(map.clone()).map_err(|_| "invalid_meter_map")?;
                    if timeline.meter_map.len() > 128 {
                        return err("invalid_meter_map");
                    }
                }
                if let Some(first) = timeline.tempo_map.first() {
                    if q.get("bpm").is_some() && bpm != first.bpm {
                        return err("invalid_tempo_map");
                    }
                    timeline.bpm = first.bpm;
                }
                if let Some(first) = timeline.meter_map.first() {
                    if (q.get("meter").is_some() || q.get("numerator").is_some())
                        && num != first.numerator
                        || (q.get("meter").is_some() || q.get("denominator").is_some())
                            && den != first.denominator
                    {
                        return err("invalid_meter_map");
                    }
                    timeline.numerator = first.numerator;
                    timeline.denominator = first.denominator;
                }
                p.timeline = timeline;
                p.timeline.validate()?;
                Ok(p.timeline.public())
            }),
            "track_create" | "create_track" => self.mutate(q, |p| {
                let kind = q["kind"].as_str().unwrap_or("midi");
                if !matches!(kind, "midi" | "audio") {
                    return err("invalid_track_kind");
                }
                let name =
                    q["name"]
                        .as_str()
                        .unwrap_or(if kind == "midi" { "MIDI 1" } else { "Audio 1" });
                if name.trim().is_empty() {
                    return err("invalid_track_name");
                }
                let id = format!("trk-{}", p.next_track_seq);
                p.next_track_seq += 1;
                let t = Track::new(id.clone(), name.into(), kind.into());
                p.tracks.push(t);
                Ok(json!({"track_id":id,"name":name,"kind":kind}))
            }),
            "track_rename" | "rename_track" => self.mutate(q, |p| {
                let t = p.track_mut(string(q, "track_id")?)?;
                let name = string(q, "name")?;
                if name.trim().is_empty() {
                    return err("invalid_track_name");
                }
                t.name = name.into();
                Ok(json!({"track_id":t.track_id,"name":t.name}))
            }),
            "track_delete" | "delete_track" => self.mutate(q, |p| {
                let id = string(q, "track_id")?;
                p.track(id)?;
                p.tracks.retain(|t| t.track_id != id);
                Ok(json!({"deleted":true}))
            }),
            "desktop_edit" => self.desktop_edit(q),
            "preview_range_edit" => self.preview_range_edit(q),
            "clip_create" | "clip_place" => self.mutate(q, |p| clips::edit(p, q)),
            "clip_query" => {
                let t = self.project()?.track(string(q, "track_id")?)?;
                if q["metadata_only"] == true {
                    return Ok(clips::metadata(t, q["clip_id"].as_str()));
                }
                Ok(clips::query(t))
            }
            "midi_query" => {
                if q.get("event_kind").is_some() {
                    let t = self.project()?.track(string(q, "track_id")?)?;
                    return clips::midi_page(t, q);
                }
                let timeline = clips::playback(self.project()?);
                let t = timeline.track(string(q, "track_id")?)?;
                if t.kind != "midi" {
                    return err("track_missing");
                }
                Ok(crate::model::midi::query(t))
            }
            "midi_edit" | "midi_batch" | "midi_range_replace" => {
                self.mutate(q, |p| clips::edit_midi(p, q, op == "midi_range_replace"))
            }
            "sound_bind"
            | "bind_sound"
            | "instrument_bind"
            | "sound_preset_set"
            | "preset_set"
            | "instrument_preset_set" => {
                let p = self.project()?;
                let id = string(q, "track_id")?.to_owned();
                let t = p.track(&id)?;
                if t.kind != "midi" {
                    return err("track_missing");
                }
                let sample_rate = p.sample_rate;
                let version = p.schema_version.clone();
                let existing = t.sound_binding.is_some();
                let previous = t.sound_binding.clone();
                let sid = q["sound_id"]
                    .as_str()
                    .or_else(|| t.sound_binding.as_ref().map(|b| b.sound_id.as_str()))
                    .ok_or("sound_not_bound")?
                    .to_owned();
                self.catalog.refresh()?;
                if q["sound_id"].as_str().is_none()
                    && previous
                        .as_ref()
                        .is_some_and(|b| !self.catalog.available(b))
                {
                    return err("missing_dependency");
                }
                let sid = self.catalog.select_id(&sid, existing)?;
                let (binding, fb) = self
                    .catalog
                    .resolve(
                        &sid,
                        q["preset_id"].as_str().unwrap_or(""),
                        boolean(q, "allow_fallback", false)?,
                    )?
                    .into_binding();
                binding.check_digest(q)?;
                let binding = binding.for_schema(&version);
                self.catalog.validate_binding_rate(&binding, sample_rate)?;
                self.mutate(q,|p|{p.track_mut(&id)?.sound_binding=Some(binding.clone());Ok(json!({"track_id":id,"sound_id":binding.sound_id,"binding":binding,"fallback_used":fb,"fallback":fb||q["preset_id"].as_str().is_none_or(str::is_empty)}))})
            }
            "sound_binding_get" | "binding_get" | "instrument_get" => {
                self.catalog.refresh()?;
                let t = self.project()?.track(string(q, "track_id")?)?;
                let mut result = json!({"track_id":t.track_id,"binding":t.sound_binding});
                if t.sound_binding
                    .as_ref()
                    .is_some_and(|b| !self.catalog.available(b))
                {
                    result["binding"]["availability"] = json!("missing_dependency");
                }
                Ok(result)
            }
            "mix_get" | "mix_query" => {
                let p = self.project()?;
                let id = string(q, "track_id")?;
                let m = if matches!(id, "master" | "master_bus") {
                    &p.master.mix
                } else {
                    &p.track(id)?.mix
                };
                Ok(json!({"mix":m.public()}))
            }
            "mix_set" => self.mutate(q, |p| {
                let id = string(q, "track_id")?;
                let master = matches!(id, "master" | "master_bus");
                if let Some(value) = q.get("automation") {
                    if master {
                        return err("invalid_automation_track");
                    }
                    let expected =
                        integer(q, "expected_revision", (1 << 53) - 1, "invalid_revision")?;
                    if expected != p.revision {
                        return err("stale_expected_revision");
                    }
                    automation::merge(p.track_mut(id)?, value)?;
                }
                let m = if master {
                    &mut p.master.mix
                } else {
                    &mut p.track_mut(id)?.mix
                };
                let gain = optional_num(q, "gain_db", m.gain_db, "invalid_gain_db")?;
                let pan = optional_num(q, "pan", m.pan, "invalid_pan")?;
                if !(-120. ..=6.).contains(&gain) {
                    return err("invalid_gain_db");
                }
                if !(-1. ..=1.).contains(&pan) {
                    return err("invalid_pan");
                }
                if q.get("input_trim_db").is_some() {
                    m.input_trim_db = Some(number(q, "input_trim_db", "invalid_input_trim_db")?);
                }
                m.gain_db = gain;
                m.pan = pan;
                m.mute = boolean(q, "mute", m.mute)?;
                m.solo = boolean(q, "solo", m.solo)?;
                let mix = m.public();
                let lanes = if master {
                    &[][..]
                } else {
                    &p.track(id)?.automation[..]
                };
                Ok(json!({"mix":mix,"automation_summary":automation::summary(lanes)}))
            }),
            "audio_import" => {
                let p = self.project()?;
                let target = if q.get("track_id").is_some() {
                    let id = string(q, "track_id")?;
                    if p.track(id)?.kind != "audio" {
                        return err("track_missing");
                    }
                    Some(id)
                } else {
                    None
                };
                let name = if target.is_none() {
                    Some(string(q, "track_name")?)
                } else {
                    None
                };
                let path = state::absolute(Path::new(string(q, "path")?))?;
                let remaining = p.tracks.iter().flat_map(|t| &t.audio_regions).try_fold(
                    audio_io::MAX_AUDIO_FRAMES,
                    |left, region| {
                        left.checked_sub(audio_io::decode_frames(region, p.sample_rate)?)
                            .ok_or_else(|| "audio_budget_exceeded".to_owned())
                    },
                )?;
                let d = audio_io::decode(&path, p.sample_rate, remaining, None, &mut 0)?;
                let position = optional_int(
                    q,
                    "position_samples",
                    0,
                    1u64 << 53,
                    "invalid_audio_position",
                )?;
                self.mutate(q, |p| {
                    let a = AudioRegion {
                        region_id: format!("region-{}", p.next_region_seq),
                        position_samples: position,
                        length_samples: d.samples.len() as u64,
                        source: path
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into(),
                        source_path: path.to_string_lossy().into(),
                        source_sample_rate: d.rate,
                        source_frames: d.frames as u64,
                        sha256: d.hash,
                        offset_samples: 0,
                    };
                    p.next_region_seq += 1;
                    let track_id = match target {
                        Some(id) => id.to_owned(),
                        None => {
                            let id = format!("trk-{}", p.next_track_seq);
                            p.next_track_seq += 1;
                            p.tracks.push(Track::new(
                                id.clone(),
                                name.unwrap_or("Audio").into(),
                                "audio".into(),
                            ));
                            id
                        }
                    };
                    let mut v = a.public();
                    v["track_id"] = json!(&track_id);
                    p.track_mut(&track_id)?.audio_regions.push(a);
                    Ok(v)
                })
            }
            "audio_query" => {
                let t = self.project()?.track(string(q, "track_id")?)?;
                if t.kind != "audio" {
                    return err("track_missing");
                }
                let p = self.project()?;
                let mut out = Vec::new();
                let mut bytes = 0;
                for a in &t.audio_regions {
                    if q["region_id"].as_str().is_some_and(|id| a.region_id != id) {
                        continue;
                    }
                    let mut r = a.public();
                    r["max_length_samples"] =
                        json!(((a.source_frames as f64 * p.sample_rate as f64
                            / a.source_sample_rate as f64)
                            .round() as u64)
                            .saturating_sub(a.offset_samples));
                    r["start_beat"] = json!(p
                        .timeline
                        .sample_to_beat(a.position_samples as usize, p.sample_rate));
                    r["end_beat"] = json!(p.timeline.sample_to_beat(
                        (a.position_samples + a.length_samples) as usize,
                        p.sample_rate
                    ));
                    if q["waveform"] == true {
                        r["peaks"] = json!(audio_io::waveform(a, p.sample_rate, &mut bytes)?);
                    }
                    out.push(r);
                }
                Ok(json!({"regions":out}))
            }
            "audio_move" | "audio_crop" | "audio_delete" => self.mutate(q, |p| {
                let t = p.track_mut(string(q, "track_id")?)?;
                let id = q["region_id"].as_str().ok_or("region_id_required")?;
                let i = t
                    .audio_regions
                    .iter()
                    .position(|a| a.region_id == id)
                    .ok_or("region_missing")?;
                if op == "audio_delete" {
                    t.audio_regions.remove(i);
                    return Ok(json!({"deleted":true}));
                }
                let a = &mut t.audio_regions[i];
                if op == "audio_move" {
                    a.position_samples =
                        integer(q, "position_samples", 1u64 << 53, "invalid_audio_position")?;
                } else {
                    let start = integer(q, "start_samples", 1u64 << 53, "invalid_audio_crop")?;
                    let len = integer(q, "length_samples", 1u64 << 53, "invalid_audio_crop")?;
                    if len == 0
                        || start < a.position_samples
                        || start
                            .checked_add(len)
                            .is_none_or(|v| v > a.position_samples + a.length_samples)
                    {
                        return err("invalid_audio_crop");
                    }
                    a.offset_samples += start - a.position_samples;
                    a.position_samples = start;
                    a.length_samples = len;
                }
                Ok(a.public())
            }),
            "export_wav" | "render_wav" | "export_stem" => {
                let trim = if op == "export_stem" {
                    None
                } else {
                    master_trim(q)?
                };
                self.catalog.refresh()?;
                let p = self.project()?;
                let ids = export_track_ids(p, q)?;
                if q.get("track_ids").is_some()
                    && (op == "export_stem" || q.get("track_id").is_some())
                {
                    return err("invalid_track_ids");
                }
                let (start, end, tail) = renderer::range(p, q)?;
                let target = if op == "export_stem" {
                    Some(string(q, "track_id")?)
                } else {
                    None
                };
                let path = Path::new(string(q, "path")?);
                let artifact = self.catalog.artifact(path, true)?;
                let cancel = export_cancel_file(q)?.or_else(|| {
                    matches!(
                        path.file_name().and_then(|s| s.to_str()),
                        Some("desktop-preview.wav" | "desktop-stem-preview.wav")
                    )
                    .then(|| std::env::var_os("HME_DESKTOP_PREVIEW_CANCEL"))
                    .flatten()
                    .map(PathBuf::from)
                });
                let rendered = renderer::render_selected_wavs(
                    p,
                    &self.catalog,
                    &[(target.unwrap_or("master"), &artifact)],
                    (start, end, tail),
                    cancel.as_deref(),
                    ids.as_ref(),
                    trim,
                )?;
                let count = rendered.effective_track_count;
                let mut result = wav_result(
                    rendered,
                    &state::artifact(path),
                    end - start,
                    target.is_none(),
                );
                if target.is_none() {
                    result["effective_track_count"] = json!(count);
                }
                Ok(result)
            }
            "transport_get" | "playback_status" => {
                self.project()?;
                Ok(transport(true))
            }
            "play" | "pause" | "stop" | "seek" | "loop" => err("realtime_backend_unavailable"),
            "effect_query" => effect::query(self.project()?, q),
            "effect_attach" | "effect_set" | "effect_remove" => {
                self.mutate(q, |p| effect::edit(p, op, q))
            }
            "export_midi" => {
                self.catalog.refresh()?;
                let p = self.project()?;
                let ids = export_track_ids(p, q)?;
                if ids.is_some() && q.get("track_id").is_some() {
                    return err("invalid_track_ids");
                }
                let selection = ids.as_ref().map(|ids| {
                    let mut view = p.clone();
                    view.tracks
                        .retain(|t| t.kind == "midi" && ids.contains(t.track_id.as_str()));
                    view
                });
                if selection
                    .as_ref()
                    .is_some_and(|view| view.tracks.is_empty())
                {
                    return err("export_no_midi_tracks");
                }
                let range = if q.get("start_beat").is_some() || q.get("end_beat").is_some() {
                    Some((
                        number(q, "start_beat", "invalid_midi_range")?,
                        number(q, "end_beat", "invalid_midi_range")?,
                    ))
                } else {
                    None
                };
                let cancel = export_cancel_file(q)?;
                crate::dsp::midi_export::export(
                    selection.as_ref().unwrap_or(p),
                    &self.catalog,
                    Path::new(string(q, "path")?),
                    range,
                    cancel.as_deref(),
                )
            }
            "sound_pack_import" | "sound_pack_create" | "sound_pack_update"
            | "sound_pack_delete" | "sound_pack_list" | "sound_pack_get" => {
                self.catalog.pack_handle(op, q)
            }
            "sound_pack_apply" => {
                let mut work = self.project()?.clone();
                let out = self.catalog.apply_pack(&mut work, q)?;
                self.mutate(q, |p| {
                    *p = work;
                    Ok(out)
                })
            }
            "sound_pack_export" => {
                self.catalog.refresh()?;
                self.catalog.export_pack(self.project()?, q)
            }
            "project_checkpoint_save" => {
                let session = self.session.as_ref().ok_or("NO_SESSION")?;
                session.save_checkpoint(string(q, "snapshot_id")?)?;
                Ok(json!({"saved":true}))
            }
            "project_checkpoint_restore" => {
                let session = self.session.as_ref().ok_or("NO_SESSION")?;
                let mut snapshot = session.read_checkpoint(string(q, "snapshot_id")?)?;
                self.catalog.refresh()?;
                let current = &session.project;
                if snapshot.session_id != current.session_id {
                    return err("invalid_checkpoint_session");
                }
                snapshot.revision = current.revision;
                snapshot.next_track_seq = snapshot.next_track_seq.max(current.next_track_seq);
                snapshot.next_region_seq = snapshot.next_region_seq.max(current.next_region_seq);
                snapshot.next_note_id = snapshot.next_note_id.max(current.next_note_id);
                let restored = self.mutate(q, |p| {
                    *p = snapshot;
                    Ok(json!({"restored":true}))
                })?;
                self.history = edits::History::default();
                Ok(restored)
            }
            "project_apply" => self.project_apply(q),
            "project_dump" => Ok(json!({"project":project::dump(self.project()?)})),
            "render_bundle" => {
                self.catalog.refresh()?;
                self.render_bundle(q)
            }
            "batch" => self.batch(q, key),
            _ => err("unknown_operation"),
        }
    }
    fn batch(&mut self, q: &Value, key: Option<&RequestKey>) -> Res<Value> {
        let steps = q["steps"]
            .as_array()
            .filter(|s| !s.is_empty())
            .ok_or("invalid_steps")?;
        let stop = self.staging || boolean(q, "stop_on_error", true)?;
        let seq;
        let anonymous;
        let parent = match key {
            Some(key) => key,
            None => {
                seq = BATCH_SEQ
                    .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
                    .map_err(|_| "invalid_steps")?;
                anonymous = RequestKey::Anonymous(seq);
                &anonymous
            }
        };
        let parent_id = match parent {
            RequestKey::Anonymous(seq) => format!("anonymous-batch-{seq}"),
            RequestKey::Mix(_) if self.staging => string(q, "operation_id")?.to_owned(),
            _ => q["request_id"]
                .as_str()
                .ok_or("invalid_request_id")?
                .to_owned(),
        };
        let mut out = vec![];
        let mut failed = None;
        let mut bytes = 1024usize;
        for (i, s) in steps.iter().enumerate() {
            let provided = s.get("request_id").or_else(|| s.get("step_id"));
            let step_id = provided
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{parent_id}:{i}"));
            let mut request = s.clone();
            let r = if !s.is_object() {
                failure(&json!({"request_id":step_id}), "invalid_request")
            } else if provided.is_some_and(|id| !valid_id(id)) {
                failure(s, "invalid_request_id")
            } else {
                let key = if provided.is_some() {
                    RequestKey::Explicit(step_id.clone())
                } else {
                    RequestKey::Child(Box::new(parent.clone()), i)
                };
                request["request_id"] = json!(step_id);
                if let Some(locks) = q.get("locked_tracks") {
                    let mut inherited = locks.as_array().ok_or("invalid_locks")?.clone();
                    if let Some(child) = s.get("locked_tracks") {
                        inherited.extend_from_slice(child.as_array().ok_or("invalid_locks")?);
                    }
                    request["locked_tracks"] = json!(inherited);
                }
                if self.staging {
                    request["txn_id"] = q["txn_id"].clone();
                    request["candidate_revision"] =
                        json!(self.transaction.as_ref().unwrap().revision);
                }
                if !self.staging
                    && (!request["txn_id"].is_null() || !request["candidate_revision"].is_null())
                {
                    failure(&request, "invalid_txn_id")
                } else {
                    if !self.staging && !read_op(request["op"].as_str().unwrap_or(""), &request) {
                        self.abort_active();
                    }
                    self.handle_operation(request, Some(key))
                }
            };
            let step = json!({"index":i,"request_id":step_id,"response":r});
            let size = state::bounded_json(
                &step,
                false,
                (state::MAX_JSON_BYTES - 8192).saturating_sub(bytes),
            )
            .map(|v| v.len());
            let Ok(size) = size else {
                failed.get_or_insert(i);
                out.push(json!({"index":i,"request_id":step_id,"response":failure(
                    &json!({"request_id":step_id,"op":s["op"]}), "response_budget_exceeded")}));
                break;
            };
            bytes += size + 1;
            let bad = step["response"]["status"] != "succeeded";
            out.push(step);
            if bad {
                failed.get_or_insert(i);
                if stop {
                    break;
                }
            }
        }
        let mut result =
            json!({"stop_on_error":stop,"steps":out,"partial_failure":failed.is_some()});
        if let Some(i) = failed {
            result["failed_step_index"] = json!(i);
            result["recovery_hint"] =
                json!("review_completed_steps_and_resume_from_the_failed_step");
        }
        if self.staging && failed.is_some() {
            return err("candidate_step_failed");
        }
        Ok(result)
    }
}

fn valid_id(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|id| !id.trim().is_empty() && id.len() <= 1024)
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::test_fixtures::sf2_fixture;

    #[test]
    fn mix_version_discovery_only_advertises_supported_extensions() {
        let mut engine = Engine::new().unwrap();
        for op in ["discover", "capabilities"] {
            let reply = engine.handle(json!({"op":op}));
            let result = &reply["result"];
            assert_eq!(result["desktop_edit"]["version"], 1);
            let mix = result["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .find(|cap| cap["capability_id"] == "engine.mix.control")
                .unwrap();
            for surface in [&result["desktop_edit"], mix] {
                assert_eq!(surface["mix_v022_fx_v1"], true);
                assert_eq!(surface[MIX_V025_CAPABILITY], true);
            }
            assert_eq!(mix["availability"], "available");
            assert_eq!(
                mix["mix_v025"],
                json!({"schema_version":"2.0","minimum_app_version":"0.2.5"})
            );
        }
    }

    fn assert_uncertain(response: &Value, code: &str) {
        assert_eq!(response["status"], "failed", "{response}");
        assert_eq!(response["error_code"], code);
        assert_eq!(response["error_category"], "uncertain");
        assert_eq!(response["retryable"], true);
        assert!(response["recovery_hint"].as_str().is_some());
    }

    #[test]
    fn project_commit_before_and_after_rename_are_distinct_and_reopen_recovers() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project");
        let path = dir.join("project.mproj.json");
        let mut engine = Engine::new().unwrap();
        assert_eq!(
            engine.handle(json!({"op":"create","path":dir}))["status"],
            "succeeded"
        );
        let disk_before = fs::read(&path).unwrap();
        let holding = temp.path().join("saved.json");
        fs::rename(&path, &holding).unwrap();
        fs::create_dir(&path).unwrap();
        let edit = json!({"op":"track_create","kind":"midi","name":"Before rename"});
        let error = engine.handle(edit);
        assert_eq!(error["error_code"], "atomic_rename_failed");
        assert_eq!(engine.project().unwrap().revision, 0);
        assert!(!engine.uncertain);
        fs::remove_dir(&path).unwrap();
        fs::rename(&holding, &path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), disk_before);

        let reopen = json!({"op":"reopen","request_id":"reopen"});
        assert_eq!(engine.handle(reopen.clone())["status"], "succeeded");
        state::SYNC_FAILURE.with(|counter| counter.set(1));
        let edit = json!({"op":"project_apply","project":{"name":"Visible after rename"}});
        assert_uncertain(&engine.handle(edit), "save_verify_uncertain");
        assert_eq!(engine.project().unwrap().revision, 0);
        let committed = Session::read(&dir).unwrap();
        assert_eq!(committed.revision, 1);
        assert_eq!(committed.name, "Visible after rename");

        let disk = fs::read(&path).unwrap();
        assert_uncertain(&engine.handle(json!({"op":"save"})), "state_uncertain");
        assert_uncertain(
            &engine.handle(json!({"op":"export_wav","path":temp.path().join("frozen.wav")})),
            "state_uncertain",
        );
        assert_eq!(fs::read(&path).unwrap(), disk);
        let recovered = engine.handle(reopen);
        assert_eq!(recovered["result"]["recovered"], true);
        assert_eq!(recovered["result"]["revision"], 1);
        assert_eq!(engine.project().unwrap().name, "Visible after rename");
        assert_eq!(engine.handle(json!({"op":"save"}))["result"]["revision"], 2);
    }

    #[test]
    fn save_and_new_project_uncertainty_keep_locks_until_recovery() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project");
        let mut engine = Engine::new().unwrap();
        state::SYNC_FAILURE.with(|counter| counter.set(1));
        assert_uncertain(
            &engine.handle(json!({"op":"create","path":dir})),
            "save_verify_uncertain",
        );
        assert!(engine.session.is_none());
        assert_eq!(Session::open(&dir).err().as_deref(), Some("ENGINE_BUSY"));
        let opened = engine.handle(json!({"op":"open","path":dir}));
        assert_eq!(opened["result"]["revision"], 0);
        assert_eq!(opened["result"]["recovered"], true);
        state::SYNC_FAILURE.with(|counter| counter.set(1));
        assert_uncertain(
            &engine.handle(json!({"op":"save"})),
            "save_verify_uncertain",
        );
        assert_eq!(engine.project().unwrap().revision, 0);
        assert_eq!(
            engine.handle(json!({"op":"close"}))["result"]["closed"],
            true
        );
        assert_eq!(Session::open(&dir).unwrap().project.revision, 1);
    }

    #[test]
    fn pack_both_commit_phases_freeze_and_recover_with_target_identity() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let font = sf2_fixture();
        fs::copy(font, dir.join("lead.sf2")).unwrap();
        let manifest = dir.join("pack.json");
        fs::write(
            &manifest,
            br#"{"pack_id":"target","roles":{},"sounds":[{"path":"lead.sf2","sound_id":"lead"}]}"#,
        )
        .unwrap();

        for phase in [1, 2] {
            let store = dir.join(format!("store-{phase}"));
            let mut engine = Engine::new().unwrap();
            engine.catalog.test_registry(store.join("sounds.json"));
            state::SYNC_FAILURE.with(|counter| counter.set(phase));
            let import = json!({"op":"sound_pack_import","path":manifest});
            let error = engine.handle(import.clone());
            assert_uncertain(&error, "partial_import_commit_uncertain");
            assert_eq!(error["pack_id"], "target");
            assert_eq!(
                error["commit_phase"],
                if phase == 1 { "registry" } else { "packs" }
            );
            if phase == 2 {
                assert_eq!(error["pack_visible"], true);
            }
            assert_uncertain(
                &engine.handle(json!({"op":"sound_pack_delete","pack_id":"target"})),
                "state_uncertain",
            );
            assert_eq!(engine.handle(json!({"op":"close"}))["status"], "succeeded");
            assert_eq!(
                engine.handle(json!({"op":"sound_validate","sound_id":"lead"}))["result"]["valid"],
                true
            );
            if phase == 1 {
                assert_eq!(engine.handle(import)["status"], "succeeded");
            }
            assert_eq!(
                engine.handle(json!({"op":"sound_pack_get","pack_id":"target"}))["result"]["pack"]
                    ["pack_id"],
                "target"
            );
        }
    }

    #[test]
    fn registry_commit_uncertain_uses_the_same_write_gate() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = Engine::new().unwrap();
        engine
            .catalog
            .test_registry(temp.path().join("sounds.json"));
        let font = sf2_fixture();
        state::SYNC_FAILURE.with(|counter| counter.set(1));
        let error = engine.handle(json!({"op":"sound_register","sound_id":"lead","path":font}));
        assert_uncertain(&error, "manifest_commit_uncertain");
        assert_uncertain(
            &engine.handle(json!({"op":"sound_remove","sound_id":"lead"})),
            "state_uncertain",
        );
        assert_eq!(engine.handle(json!({"op":"close"}))["status"], "succeeded");
        assert_eq!(
            engine.handle(json!({"op":"sound_remove","sound_id":"lead"}))["status"],
            "succeeded"
        );
    }

    #[test]
    fn idempotency_cache_evicts_by_bytes_before_4096_entries() {
        let mut engine = Engine::new().unwrap();
        for i in 0..4 {
            engine.replay.cache_response(
                RequestKey::Anonymous(i),
                "digest".into(),
                vec![b' '; 9 * 1024 * 1024],
                None,
            );
        }
        assert!(engine.replay.bytes <= CACHE_BYTES);
        assert_eq!(engine.replay.order.len(), 3);
        assert!(!engine
            .replay
            .responses
            .contains_key(&RequestKey::Anonymous(0)));
        assert!(engine
            .replay
            .responses
            .contains_key(&RequestKey::Anonymous(3)));
    }
}
