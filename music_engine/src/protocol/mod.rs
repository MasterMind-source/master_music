pub mod bundle;
mod edits;
mod effect;
#[cfg(test)]
mod merge_tests;
pub mod project;
pub(crate) mod transactions;
use crate::{
    dsp::{
        audio_io,
        effects::noise_reduction::{self, MAX_PROFILE_SECONDS},
        renderer,
        vocal::{
            cache::{CancelToken, VocalChunkCache, VocalGrid},
            compute_target_f0_curve, PitchConfig, VocalAnalysis, VocalBackendKind, VocalNoteBubble,
        },
    },
    model::*,
    sound::{self, Catalog},
    state::{self, Session},
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Instant,
};
pub use transactions::PreviewHost;
const CACHE_BYTES: usize = 32 * 1024 * 1024;
const MAX_BATCH_STEPS: usize = 1024;
const VOCAL_ANALYSIS_CACHE_ENTRIES: usize = 4;
// 8 seconds of stereo float at 192 kHz fits the JSONL budget after Base64 encoding.
const MAX_VOCAL_PREVIEW_SECONDS: u64 = 8;
const MAX_VOCAL_NOTES: u64 = 64;
const MAX_VOCAL_PITCH_FRAMES: u64 = 4096;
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

#[derive(PartialEq)]
struct VocalAnalysisKey {
    source_sha256: String,
    sample_rate: u32,
    algorithm_version: u32,
    fmin_hz: u32,
    fmax_hz: u32,
}

#[derive(Default)]
struct VocalAnalysisCache {
    entries: VecDeque<(VocalAnalysisKey, Arc<VocalAnalysis>)>,
    streams: audio_io::stream::StreamCache,
}

impl VocalAnalysisKey {
    fn new(info: &audio_io::stream::StreamInfo, config: PitchConfig) -> Self {
        Self {
            source_sha256: info.content_sha256.clone(),
            sample_rate: info.sample_rate,
            algorithm_version: clips::VOCAL_ALGORITHM_VERSION,
            fmin_hz: config.fmin_hz.to_bits(),
            fmax_hz: config.fmax_hz.to_bits(),
        }
    }
}

impl VocalAnalysisCache {
    fn open(&mut self, region: &AudioRegion) -> Res<Arc<audio_io::stream::AudioStream>> {
        self.streams.reset_request_work();
        self.streams
            .open(Path::new(&region.source_path), Some(region))
    }

    fn touch(&mut self, key: &VocalAnalysisKey) -> bool {
        let Some(index) = self.entries.iter().position(|(cached, _)| cached == key) else {
            return false;
        };
        let entry = self.entries.remove(index).unwrap();
        self.entries.push_back(entry);
        true
    }

    fn cached(&mut self, stream: &audio_io::stream::AudioStream) -> Res<Option<&VocalAnalysis>> {
        let info = stream.info();
        if !self.touch(&VocalAnalysisKey::new(info, PitchConfig::default())) {
            return Ok(None);
        }
        // Only TD-PSOLA needs waveform marks. Derive them lazily from the
        // cached full track, preserving its source-zero grain schedule.
        let analysis = &mut self.entries.back_mut().unwrap().1;
        if analysis.pitch_marks.is_empty() && analysis.track.frames.iter().any(|f| f.f0_hz > 0.) {
            let total = analysis.track.source_frames;
            let mut mono = Vec::with_capacity(total);
            let block = audio_io::stream::MAX_READ_FRAMES;
            for start in (0..total).step_by(block) {
                let native =
                    audio_io::read_vocal_native(stream, start..(start + block).min(total))?;
                mono.extend(native.into_iter().map(|[l, r]| 0.5 * l + 0.5 * r));
            }
            Arc::make_mut(analysis).pitch_marks =
                crate::dsp::vocal::extract_marks(&mono, &analysis.track);
            VocalChunkCache::shared().remember_query(
                &info.content_sha256,
                analysis,
                &CancelToken::default(),
            )?;
        }
        Ok(Some(analysis))
    }

    fn get(
        &mut self,
        stream: &audio_io::stream::AudioStream,
        config: PitchConfig,
        token: &CancelToken,
    ) -> Res<Arc<VocalAnalysis>> {
        token.check()?;
        let info = stream.info();
        let key = VocalAnalysisKey::new(info, config);
        if self.touch(&key) {
            return Ok(Arc::clone(&self.entries.back().unwrap().1));
        }
        audio_io::vocal_source_frames(info)?;
        if config == PitchConfig::default() {
            if let Some(analysis) =
                VocalChunkCache::shared().rendered_analysis(&info.content_sha256)?
            {
                return Ok(analysis);
            }
        }
        Ok(Arc::new(audio_io::analyze_vocal_source(
            stream, config, token,
        )?))
    }

    fn publish(
        &mut self,
        info: &audio_io::stream::StreamInfo,
        config: PitchConfig,
        analysis: Arc<VocalAnalysis>,
        token: &CancelToken,
    ) -> Res<()> {
        token.check()?;
        let key = VocalAnalysisKey::new(info, config);
        if !self.touch(&key) {
            if config == PitchConfig::default() {
                VocalChunkCache::shared().remember_query(&info.content_sha256, &analysis, token)?;
            }
            if self.entries.len() == VOCAL_ANALYSIS_CACHE_ENTRIES {
                self.entries.pop_front();
            }
            self.entries.push_back((key, analysis));
        }
        Ok(())
    }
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
    vocal_analysis: VocalAnalysisCache,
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
            | "audio_waveform_window"
            | "vocal_analyze"
            | "vocal_query"
            | "vocal_dry_preview"
            | "audio_noise_profile_query"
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
            | "noise_profile_exists"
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
                | "audio_envelope_requires_schema_2"
                | "vocal_edit_requires_schema_2"
                | "noise_profiles_require_schema_2"
                | "noise_profile_budget_exceeded"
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
// Legacy audio commands and gesture steps otherwise ignore extra keys.
fn check_audio_schema(p: &Project, q: &Value) -> Res<()> {
    if p.schema_version == "1.0" {
        AudioRegion::check_legacy_fields(q)?;
    }
    Ok(())
}

fn vocal_pitch_config(q: &Value) -> Res<PitchConfig> {
    let defaults = PitchConfig::default();
    let invalid = "invalid_vocal_pitch_range";
    let fmin = optional_num(q, "fmin_hz", f64::from(defaults.fmin_hz), invalid)?;
    let fmax = optional_num(q, "fmax_hz", f64::from(defaults.fmax_hz), invalid)?;
    if fmin < 65.0 || fmax > 1100.0 || (fmin as f32) >= (fmax as f32) {
        return err(invalid);
    }
    Ok(PitchConfig {
        fmin_hz: fmin as f32,
        fmax_hz: fmax as f32,
    })
}

fn vocal_note_json(note: &VocalNoteBubble) -> Value {
    json!({
        "start_frame":note.start_frame,"end_frame":note.end_frame,
        "center_midi":note.center_midi,"center_hz":note.center_hz,
        "drift_cents":note.drift_cents,"vibrato_depth_cents":note.vibrato_depth_cents,
        "vibrato_rate_hz":note.vibrato_rate_hz,"voiced_ratio":note.voiced_ratio,"rms_db":note.rms_db,
    })
}

fn wav_base64(wav: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity(wav.len().div_ceil(3) * 4);
    for chunk in wav.chunks(3) {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or(0);
        let c = chunk.get(2).copied().unwrap_or(0);
        encoded.push(ALPHABET[(a >> 2) as usize] as char);
        encoded.push(ALPHABET[((a & 3) << 4 | b >> 4) as usize] as char);
        encoded.push(if chunk.len() >= 2 {
            ALPHABET[((b & 15) << 2 | c >> 6) as usize] as char
        } else {
            '='
        });
        encoded.push(if chunk.len() == 3 {
            ALPHABET[(c & 63) as usize] as char
        } else {
            '='
        });
    }
    encoded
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
            vocal_analysis: VocalAnalysisCache::default(),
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
            Some(
                "txn_commit"
                    | "desktop_edit"
                    | "project_apply"
                    | "audio_import"
                    | "audio_learn_noise_profile"
                    | "batch"
            )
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

    /// Learn from a half-open window relative to the region at project rate.
    /// The stored start frame is absolute in the resampled source, so moving
    /// a clip on the timeline does not change the profile's source reference.
    fn learn_noise_profile(&mut self, q: &Value) -> Res<Value> {
        let p = self.project()?;
        if p.schema_version != "2.0" {
            return err("noise_profiles_require_schema_2");
        }
        let expected = integer(q, "expected_revision", (1 << 53) - 1, "invalid_revision")?;
        if expected != p.revision {
            return err("stale_expected_revision");
        }
        let installed = &p.master.noise_profiles;
        if installed.len() >= MAX_NOISE_PROFILES {
            return err("noise_profile_budget_exceeded");
        }
        let id = match q.get("profile_id") {
            Some(value) => noise_profile_id(value)?.to_owned(),
            None => format!("noise-{}", state::unique()),
        };
        if installed.contains_key(&id) {
            return err("noise_profile_exists");
        }
        let track = p.track(string(q, "track_id")?)?;
        if track.kind != "audio" {
            return err("track_missing");
        }
        let region_id = string(q, "region_id")?;
        let region = track
            .audio_regions
            .iter()
            .find(|r| r.region_id == region_id)
            .ok_or("region_missing")?;
        let invalid = "invalid_noise_profile_window";
        let start = q["start_sample"].as_u64().ok_or(invalid)?;
        let end = q["end_sample"]
            .as_u64()
            .filter(|&end| end <= region.length_samples)
            .ok_or(invalid)?;
        let min = noise_reduction::latency_samples(p.sample_rate) as u64;
        let max = u64::from(p.sample_rate * MAX_PROFILE_SECONDS);
        let count = end
            .checked_sub(start)
            .filter(|n| (min..=max).contains(n))
            .ok_or(invalid)?;
        let source_start = region
            .offset_samples
            .checked_add(start)
            .filter(|&start| start < (1u64 << 53) - count)
            .ok_or(invalid)?;
        let stream = audio_io::stream::StreamCache::default()
            .open(Path::new(&region.source_path), Some(region))?;
        let mut samples = vec![[0.; 2]; count as usize];
        for (i, chunk) in samples
            .chunks_mut(audio_io::stream::MAX_READ_FRAMES)
            .enumerate()
        {
            let offset = source_start + (i * audio_io::stream::MAX_READ_FRAMES) as u64;
            stream.read(p.sample_rate, offset, chunk)?;
        }
        let profile = noise_reduction::analyze_noise_profile(
            &samples,
            p.sample_rate,
            &stream.info().content_sha256,
            source_start,
        )?;
        let mut work = p.clone();
        work.master
            .noise_profiles
            .insert(id.clone(), profile.clone());
        work.refresh_version();
        let group = format!("noise-profile-{}", state::unique());
        let scope = transactions::checked_scope(q, p, &work)?;
        let entry = edits::Entry::group(group.clone(), p, &work, scope)?;
        self.commit(q, work, Some(entry))?;
        Ok(
            json!({"profile_id":id,"profile":profile,"revision":self.project()?.revision,"undo_group_id":group}),
        )
    }

    fn query_noise_profiles(&self, q: &Value) -> Res<Value> {
        let p = self.project()?;
        if p.schema_version != "2.0" {
            return err("noise_profiles_require_schema_2");
        }
        let profiles = &p.master.noise_profiles;
        if let Some(value) = q.get("profile_id") {
            let id = noise_profile_id(value)?;
            let profile = profiles.get(id).ok_or("noise_profile_missing")?;
            Ok(json!({"profile_id":id,"profile":profile,"revision":p.revision}))
        } else {
            Ok(json!({"noise_profiles":profiles,"revision":p.revision}))
        }
    }

    fn vocal_read(&mut self, q: &Value, cancel: Option<PathBuf>) -> Res<Value> {
        let token = CancelToken::for_render(cancel.as_deref());
        token.check()?;
        let region = clips::audio_region(
            self.project()?,
            string(q, "track_id")?,
            string(q, "region_id")?,
        )?
        .clone();
        let analyze = q["op"] == "vocal_analyze";
        let total = region.source_frames;
        let invalid = "invalid_vocal_query";
        let (start, end, max_notes, max_frames) = if analyze {
            (0, total, 0, 0)
        } else {
            let start = optional_int(q, "start_frame", 0, total, invalid)?;
            let end = optional_int(q, "end_frame", total, total, invalid)?;
            if start >= end {
                return err(invalid);
            }
            let notes = optional_int(q, "max_notes", MAX_VOCAL_NOTES, u64::MAX, invalid)?
                .min(MAX_VOCAL_NOTES);
            let frames = optional_int(q, "max_pitch_frames", 2048, u64::MAX, invalid)?
                .min(MAX_VOCAL_PITCH_FRAMES);
            (
                start,
                end,
                notes as usize,
                if boolean(q, "include_pitch_frames", true)? {
                    frames as usize
                } else {
                    0
                },
            )
        };
        let config = if analyze {
            vocal_pitch_config(q)?
        } else {
            PitchConfig::default()
        };
        if !(16000..=192000).contains(&region.source_sample_rate) {
            return err("invalid_vocal_sample_rate");
        }
        if let Some(edit) = &region.vocal_edit {
            if edit.base_sample_rate != region.source_sample_rate {
                return err("invalid_vocal_sample_rate");
            }
            edit.validate(Some(total))?;
        }
        let stream = self.vocal_analysis.open(&region)?;
        let info = stream.info();
        let analysis = self.vocal_analysis.get(&stream, config, &token)?;
        let synthesis = region.vocal_synthesis_edit();
        let notes = audio_io::vocal_notes(&analysis, synthesis);
        token.check()?;
        let hop = analysis.track.hop_samples;
        let mut result = json!({
            "source_sha256":info.content_sha256,"sample_rate":info.sample_rate,
            "total_frames":info.total_frames,"hop_samples":hop,
            "algorithm_version":clips::VOCAL_ALGORITHM_VERSION,"vocal_edit":region.vocal_edit,
        });
        if analyze {
            result["channels"] = json!(info.channels);
            result["note_count"] = json!(notes.len());
            result["frame_count"] = json!(analysis.track.frames.len());
            self.vocal_analysis
                .publish(info, config, analysis, &token)?;
            return Ok(result);
        }
        let start = start as usize;
        let end = end as usize;
        let first_note = notes.partition_point(|n| n.end_frame <= start);
        let last_note = notes.partition_point(|n| n.start_frame < end);
        let page_end = (first_note + max_notes).min(last_note);
        let more = page_end < last_note;
        let first_pitch = start / hop;
        let end_pitch = end.div_ceil(hop).min(first_pitch + max_frames);
        let targets = synthesis.filter(|_| first_pitch < end_pitch).map(|spec| {
            let plan = audio_io::vocal_synthesis_plan(spec, VocalBackendKind::WorldBypass);
            compute_target_f0_curve(&analysis.track, &notes, &plan)
        });
        let pitch_frames: Vec<_> = (first_pitch..end_pitch)
            .map(|i| {
                let frame = analysis.track.frames[i];
                json!({
                    "start_frame":frame.start_frame,"f0_hz":frame.f0_hz,
                    "voiced_probability":frame.voiced_probability,"rms":frame.rms,
                    "target_f0_hz":targets.as_ref().map(|curve| curve[i].target_f0_hz),
                })
            })
            .collect();
        result["start_frame"] = json!(start);
        result["end_frame"] = json!(end);
        result["notes"] = Value::Array(
            notes[first_note..page_end]
                .iter()
                .map(vocal_note_json)
                .collect(),
        );
        result["pitch_frames"] = Value::Array(pitch_frames);
        result["has_more_notes"] = json!(more);
        result["next_note_start_frame"] = json!(more.then(|| notes[page_end].start_frame));
        self.vocal_analysis
            .publish(info, config, analysis, &token)?;
        Ok(result)
    }

    fn vocal_dry_preview(&mut self, q: &Value) -> Res<Value> {
        let started = Instant::now();
        let invalid = "invalid_vocal_preview_window";
        if q.get("output_path").is_some() {
            return err("invalid_vocal_preview_output");
        }
        let region = clips::audio_region(
            self.project()?,
            string(q, "track_id")?,
            string(q, "region_id")?,
        )?
        .clone();
        let start = integer(q, "start_frame", region.source_frames, invalid)?;
        let end = integer(q, "end_frame", region.source_frames, invalid)?;
        if start >= end
            || end - start > MAX_VOCAL_PREVIEW_SECONDS * u64::from(region.source_sample_rate)
        {
            return err(invalid);
        }
        let backend = match q.get("backend") {
            None => VocalBackendKind::TdPsola,
            Some(v) if v == "td_psola" => VocalBackendKind::TdPsola,
            Some(v) if v == "world" => VocalBackendKind::WorldBypass,
            _ => return err("invalid_vocal_backend"),
        };
        let bypass = boolean(q, "bypass_edit", false)?;
        let edit = if bypass {
            None
        } else if let Some(override_spec) = q.get("vocal_edit") {
            Some(
                serde_json::from_value::<VocalEditSpec>(override_spec.clone())
                    .map_err(|_| "invalid_vocal_edit")?,
            )
        } else {
            region.vocal_synthesis_edit().cloned()
        };
        let stream = self.vocal_analysis.open(&region)?;
        let info = stream.info();
        if let Some(spec) = &edit {
            audio_io::validate_vocal_edit(spec, info.sample_rate, info.total_frames)?;
        }
        let window = start as usize..end as usize;
        let (samples, dsp_ms, analysis_cache_hit) = if let Some(spec) =
            edit.filter(|spec| !spec.is_identity())
        {
            if backend == VocalBackendKind::WorldBypass {
                let dsp_started = Instant::now();
                let grid = VocalGrid::new(&stream, &spec, CancelToken::default())?;
                let mut samples = vec![[0.; 2]; window.len()];
                let hit =
                    VocalChunkCache::shared().read(&stream, &grid, window.start, &mut samples)?;
                (samples, dsp_started.elapsed().as_secs_f64() * 1000.0, hit)
            } else {
                let total = audio_io::vocal_source_frames(info)?;
                let source = audio_io::vocal_window_source(&spec, window.clone(), total);
                let native = audio_io::read_vocal_native(&stream, source.clone())?;
                let dsp_started = Instant::now();
                let local;
                let cached = self.vocal_analysis.cached(&stream)?;
                let analysis = if let Some(analysis) = cached {
                    analysis
                } else {
                    local = audio_io::analyze_vocal_window(
                        &native,
                        source.start,
                        total,
                        info.sample_rate,
                    )?;
                    &local
                };
                let plan = audio_io::vocal_synthesis_plan(&spec, backend);
                let synth = audio_io::vocal_psola(analysis, &spec, &plan)?;
                let samples = if window == (0..total) {
                    synth.synthesize(&native)?
                } else {
                    synth.synthesize_window(&native, source.start, window.start, window.end)?
                };
                (
                    samples,
                    dsp_started.elapsed().as_secs_f64() * 1000.0,
                    cached.is_some(),
                )
            }
        } else {
            (audio_io::read_vocal_native(&stream, window)?, 0.0, false)
        };
        let wav = audio_io::vocal_preview_wav(&samples, info.sample_rate, info.channels)?;
        let content_sha256 = state::hash(&wav);
        let encoded = wav_base64(&wav);
        let total_ms = started.elapsed().as_secs_f64() * 1000.0;
        Ok(json!({
            "sample_rate":info.sample_rate,"channels":info.channels,
            "start_frame":start,"end_frame":end,"frames":samples.len(),
            "dsp_ms":dsp_ms,"total_ms":total_ms,"analysis_cache_hit":analysis_cache_hit,
            "content_sha256":content_sha256,"wav_base64":encoded,
        }))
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
                    e.set_scope(scope)?;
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
        let pending = entry.map(|e| self.history.prepare(e));
        s.write(&p)?;
        s.project = p;
        if let Some(pending) = pending {
            self.history.publish(pending);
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
        for key in ["mix_v022_fx_v1", MIX_V025_CAPABILITY, "vocal_fx_v1"] {
            if mix[key] == true {
                result["desktop_edit"][key] = json!(true);
            }
        }
        let audio = capabilities["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|cap| cap["capability_id"] == "engine.audio.import")
            .unwrap();
        for key in ["vocal_edit_v1", "vocal_analysis_v1"] {
            result["desktop_edit"][key] = audio[key].clone();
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
            self.vocal_analysis = VocalAnalysisCache::default();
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
                self.vocal_analysis = VocalAnalysisCache::default();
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
                self.vocal_analysis = VocalAnalysisCache::default();
                self.shutdown = true;
                Ok(json!({"stopped":true}))
            }
            "sound_catalog" | "catalog_list" | "discover_sounds" | "sound_search"
            | "sound_register" | "sound_update" | "sound_remove" | "sound_scan"
            | "sound_validate" => self.catalog.handle(op, q),
            "sound_mapping" => self.catalog.mapping(q),
            "sound_preview" => {
                self.catalog.refresh()?;
                renderer::preview(&self.catalog, q, self.project().ok())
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
                let mut result = p.timeline.public();
                if q.get("sample_rate").is_some() {
                    let rate = project::request_sample_rate(q)?;
                    if rate != p.sample_rate {
                        let mut sources = audio_io::stream::StreamCache::default();
                        for track in &mut p.tracks {
                            project::retime_audio_regions(
                                &mut track.audio_regions,
                                p.sample_rate,
                                rate,
                                &mut sources,
                            )?;
                        }
                        p.sample_rate = rate;
                    }
                    result["sample_rate"] = json!(rate);
                }
                Ok(result)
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
            "desktop_edit" => {
                // Check the wrapper and non-audio steps too, which can ignore extra keys.
                if self.project()?.schema_version == "1.0"
                    && std::iter::once(q)
                        .chain(q["steps"].as_array().into_iter().flatten())
                        .any(AudioRegion::has_vocal_fields)
                {
                    return err("vocal_edit_requires_schema_2");
                }
                self.desktop_edit(q)
            }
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
                check_audio_schema(p, q)?;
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
                let long_media = boolean(q, "long_media", false)?;
                let (source_sample_rate, source_frames, sha256, length_samples) = if long_media {
                    if p.schema_version != "2.0" {
                        return err("audio_stream_v1_unavailable");
                    }
                    let (info, length) = audio_io::stream::inspect_import(&path, p.sample_rate)?;
                    (
                        info.sample_rate,
                        info.total_frames,
                        info.content_sha256,
                        length,
                    )
                } else {
                    let remaining = p.tracks.iter().flat_map(|t| &t.audio_regions).try_fold(
                        audio_io::MAX_AUDIO_FRAMES,
                        |left, region| {
                            left.checked_sub(audio_io::decode_frames(region, p.sample_rate)?)
                                .ok_or_else(|| "audio_budget_exceeded".to_owned())
                        },
                    )?;
                    let d = audio_io::decode(&path, p.sample_rate, remaining, None, &mut 0)?;
                    (d.rate, d.frames as u64, d.hash, d.samples.len() as u64)
                };
                let position = optional_int(
                    q,
                    "position_samples",
                    0,
                    1u64 << 53,
                    "invalid_audio_position",
                )?;
                let offset_samples = match q.get("source_offset_samples") {
                    None => 0,
                    Some(value) => value.as_u64().ok_or("invalid_audio_offset")?,
                };
                if offset_samples >= length_samples {
                    return err("invalid_audio_offset");
                }
                let fade = |key: &str| match q.get(key) {
                    None => Ok(0),
                    Some(value) => value.as_u64().ok_or("invalid_audio_fade"),
                };
                let region = AudioRegion {
                    region_id: format!("region-{}", p.next_region_seq),
                    position_samples: position,
                    length_samples: length_samples - offset_samples,
                    source: path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into(),
                    source_path: path.to_string_lossy().into(),
                    source_sample_rate,
                    source_frames,
                    sha256,
                    offset_samples,
                    gain_db: optional_num(q, "gain_db", 0.0, "invalid_gain_db")?,
                    fade_in_samples: fade("fade_in_samples")?,
                    fade_out_samples: fade("fade_out_samples")?,
                    vocal_edit: None,
                    vocal_split_context: None,
                };
                region.validate_envelope(p.schema_version == "2.0")?;
                let mut work = p.clone();
                work.next_region_seq = p.next_region_seq.checked_add(1).ok_or("invalid_project")?;
                let track_id = match target {
                    Some(id) => id.to_owned(),
                    None => {
                        let id = format!("trk-{}", p.next_track_seq);
                        work.next_track_seq =
                            p.next_track_seq.checked_add(1).ok_or("invalid_project")?;
                        work.tracks.push(Track::new(
                            id.clone(),
                            name.unwrap_or("Audio").into(),
                            "audio".into(),
                        ));
                        id
                    }
                };
                let mut result = region.public();
                result["track_id"] = json!(track_id);
                work.track_mut(&track_id)?.audio_regions.push(region);
                let entry = edits::Entry::audio_import(&track_id, p, &work)?;
                self.commit(q, work, Some(entry))?;
                result["undo_track_id"] = json!(track_id);
                result["revision"] = json!(self.project()?.revision);
                Ok(result)
            }
            "audio_learn_noise_profile" => self.learn_noise_profile(q),
            "audio_noise_profile_query" => self.query_noise_profiles(q),
            "vocal_analyze" | "vocal_query" => self.vocal_read(q, export_cancel_file(q)?),
            "vocal_dry_preview" => self.vocal_dry_preview(q),
            "audio_waveform_window" => {
                let track = self.project()?.track(string(q, "track_id")?)?;
                if track.kind != "audio" {
                    return err("track_missing");
                }
                let id = q["region_id"].as_str().ok_or("region_id_required")?;
                let region = track
                    .audio_regions
                    .iter()
                    .find(|a| a.region_id == id)
                    .ok_or("region_missing")?;
                // Native source coordinates are independent of project placement.
                let invalid = "invalid_waveform_window";
                let start = integer(q, "start_sample", region.source_frames, invalid)?;
                let end = integer(q, "end_sample", region.source_frames, invalid)?;
                let buckets = integer(q, "buckets", audio_io::stream::MAX_BUCKETS as u64, invalid)?;
                if start >= end || buckets == 0 {
                    return err(invalid);
                }
                let stream = audio_io::stream::StreamCache::default()
                    .open(Path::new(&region.source_path), Some(region))?;
                let window = match renderer::active_vocal_edit(region) {
                    Some(edit) => stream.vocal_waveform(start, end, buckets as usize, edit)?,
                    None => stream.waveform(start, end, buckets as usize)?,
                };
                Ok(json!(window))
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
                check_audio_schema(p, q)?;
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
                    clips::clamp_audio_fades(a);
                }
                Ok(a.public())
            }),
            "audio_copy" | "audio_split" => self.mutate(q, |p| {
                check_audio_schema(p, q)?;
                clips::copy_or_split_audio(p, string(q, "track_id")?, q)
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

    fn vocal_fx_ok(engine: &mut Engine, q: Value) -> Value {
        let mut response = engine.handle(q);
        assert_eq!(response["status"], "succeeded", "{response}");
        response["result"].take()
    }

    fn decode_vocal_preview(result: &Value) -> (hound::WavSpec, Vec<f32>) {
        let digits = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut bytes = Vec::new();
        for group in result["wav_base64"]
            .as_str()
            .unwrap()
            .as_bytes()
            .as_chunks::<4>()
            .0
        {
            let mut word = 0;
            let mut padding = 0;
            for &digit in group {
                word <<= 6;
                if digit == b'=' {
                    padding += 1;
                } else {
                    word |= digits.iter().position(|&v| v == digit).unwrap();
                }
            }
            bytes.extend((padding..3).rev().map(|i| (word >> (8 * i)) as u8));
        }
        assert_eq!(result["content_sha256"], state::hash(&bytes));
        let wav = hound::WavReader::new(std::io::Cursor::new(bytes)).unwrap();
        (wav.spec(), wav.into_samples().map(Result::unwrap).collect())
    }

    #[test]
    fn legacy_vocal_raw_fields_reject_explicit_null() {
        for field in ["vocal_edit", "vocal_split_context"] {
            assert_eq!(
                AudioRegion::check_legacy_fields(&json!({(field):null})).unwrap_err(),
                "vocal_edit_requires_schema_2"
            );
        }
    }

    #[test]
    fn vocal_dry_preview_is_local_and_isolates_candidate_errors() {
        use crate::dsp::vocal::estimate_pitch;
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("voice.wav");
        let root = dir.path().join("project");
        let rate = 24000;
        let frames = 2 * rate;
        let tone =
            |i| (std::f64::consts::TAU * 220.0 * f64::from(i) / f64::from(rate)).sin() as f32 * 0.4;
        vocal_fx_write_wav(&path, rate, (0..frames).map(tone));
        let mut engine = Engine::new().unwrap();
        vocal_fx_ok(
            &mut engine,
            json!({"op":"create","path":root,"sample_rate":48000}),
        );
        // Even the project's dry signal starts nearly an hour into its timeline.
        let imported = vocal_fx_ok(
            &mut engine,
            json!({"op":"audio_import","path":path,"track_name":"Voice",
            "position_samples":3590 * 48000,"source_offset_samples":240}),
        );
        let track = &imported["track_id"];
        let id = &imported["region_id"];
        let start = 24001;
        let end = 30002;
        let before = fs::read(root.join("project.mproj.json")).unwrap();
        let txn = vocal_fx_ok(
            &mut engine,
            json!({"op":"txn_begin","task_id":"t","session_generation":"g",
            "operation_id":"begin-dry-preview","expected_revision":1,"project_revision":1}),
        );
        let request = json!({"op":"vocal_dry_preview","track_id":track,"region_id":id,"start_frame":start,"end_frame":end,
            "txn_id":txn["txn_id"],"candidate_revision":0,
            "vocal_edit":{"base_sample_rate":rate,"algorithm_version":1,"strength":0,
                "warp_anchors":[{"src_frame":0,"dst_frame":0},{"src_frame":rate,"dst_frame":27000},
                    {"src_frame":frames,"dst_frame":frames}],
                "note_overrides":[{"start_frame":0,"end_frame":frames,"pitch_shift_cents":300}]}});
        let cold = vocal_fx_ok(&mut engine, request.clone());
        assert_eq!(cold["analysis_cache_hit"], false);
        assert!(engine.vocal_analysis.entries.is_empty());
        vocal_fx_ok(
            &mut engine,
            json!({"op":"vocal_analyze","track_id":track,"region_id":id}),
        );
        let mut warm_request = request.clone();
        warm_request["request_id"] = json!("warm");
        let response = engine.handle(warm_request);
        assert_eq!(response["status"], "succeeded");
        assert_eq!(response["request_id"], "warm");
        assert_eq!(response["candidate_revision"], 0);
        let warm = &response["result"];
        assert_eq!(warm["analysis_cache_hit"], true);
        let mut bypass = request.clone();
        bypass["bypass_edit"] = json!(true);
        let dry = vocal_fx_ok(&mut engine, bypass);
        assert_eq!(dry["dsp_ms"], 0.0);

        for (name, result) in [("cold", &cold), ("warm", warm), ("bypass", &dry)] {
            let (spec, signal) = decode_vocal_preview(result);
            assert_eq!(spec.channels, 1);
            assert_eq!(spec.sample_rate, rate);
            assert_eq!(spec.bits_per_sample, 32);
            assert_eq!(spec.sample_format, hound::SampleFormat::Float);
            assert_eq!(signal.len(), (end - start) as usize);
            assert_eq!(result["sample_rate"], rate);
            assert_eq!(result["channels"], 1);
            assert_eq!(result["start_frame"], start);
            assert_eq!(result["end_frame"], end);
            assert_eq!(result["frames"], end - start);
            assert_eq!(result["candidate_revision"], 0);
            assert!(signal.iter().all(|v| v.is_finite() && v.abs() < 1.0));
            if name == "bypass" {
                assert!(signal.iter().copied().eq((start..end).map(tone)));
            } else {
                let pitch = estimate_pitch(&signal, rate, PitchConfig::default()).unwrap();
                let expected = 220.0 * 2f32.powf(3.0 / 12.0);
                assert!(pitch.frames[5..pitch.frames.len() - 5]
                    .iter()
                    .all(|f| (1200.0 * (f.f0_hz / expected).log2()).abs() < 25.0));
            }
            let dsp = result["dsp_ms"].as_f64().unwrap();
            let total = result["total_ms"].as_f64().unwrap();
            assert!(total >= dsp && (dsp > 0.0 || name == "bypass"));
            writeln!(
                std::io::stderr(),
                "vocal_dry_preview {name} (250 ms): dsp_ms={dsp:.3}, total_ms={total:.3}"
            )
            .unwrap();
        }
        assert_ne!(dry["content_sha256"], warm["content_sha256"]);
        let mut audition = request.clone();
        audition["backend"] = json!("td_psola");
        assert_eq!(
            vocal_fx_ok(&mut engine, audition.clone())["content_sha256"],
            warm["content_sha256"]
        );
        audition["backend"] = json!("world");
        let world = vocal_fx_ok(&mut engine, audition.clone());
        assert_ne!(world["content_sha256"], warm["content_sha256"]);
        assert_ne!(world["content_sha256"], dry["content_sha256"]);
        assert_eq!(world["frames"], end - start);
        audition["backend"] = json!("unknown");
        assert_eq!(
            engine.handle(audition)["error_code"],
            "invalid_vocal_backend"
        );

        let mut bad = request.clone();
        bad["end_frame"] = json!(start);
        assert_eq!(
            engine.handle(bad.clone())["error_code"],
            "invalid_vocal_preview_window"
        );
        let step = bad.as_object_mut().unwrap();
        step.remove("txn_id");
        step.remove("candidate_revision");
        let mut scoped_batch = json!({"op":"batch","txn_id":txn["txn_id"],"candidate_revision":0,
            "steps":[bad]});
        assert_eq!(
            engine.handle(scoped_batch.clone())["error_code"],
            "candidate_step_failed"
        );
        scoped_batch["steps"][0]["end_frame"] = json!(end);
        scoped_batch["steps"]
            .as_array_mut()
            .unwrap()
            .push(json!({"op":"track_delete","track_id":track}));
        assert_eq!(
            engine.handle(scoped_batch)["error_code"],
            "candidate_operation_forbidden"
        );
        let mut bad = request.clone();
        bad["vocal_edit"]["base_sample_rate"] = json!(48000);
        assert_eq!(
            engine.handle(bad)["error_code"],
            "invalid_vocal_sample_rate"
        );
        let mut bad = request.clone();
        bad["output_path"] = json!(root.join("project.mproj.json"));
        assert_eq!(
            engine.handle(bad)["error_code"],
            "invalid_vocal_preview_output"
        );
        let mut bad = request.clone();
        bad["candidate_revision"] = json!(1);
        assert_eq!(engine.handle(bad)["error_code"], "stale_candidate_revision");
        assert_eq!(
            vocal_fx_ok(&mut engine, request.clone())["candidate_revision"],
            0
        );
        // A warm analysis and an open decoder must not mask changed media.
        vocal_fx_write_wav(&path, rate, (0..frames).map(|_| 0.0));
        assert_eq!(engine.handle(request)["error_code"], "audio_source_changed");
        let summary = vocal_fx_ok(
            &mut engine,
            json!({"op":"session_summary","txn_id":txn["txn_id"],"candidate_revision":0}),
        );
        assert_eq!(summary["candidate_revision"], 0);
        let candidate = engine.transaction.as_ref().unwrap();
        assert_eq!(candidate.revision, 0);
        assert!(candidate
            .project
            .track(track.as_str().unwrap())
            .unwrap()
            .audio_regions[0]
            .vocal_edit
            .is_none());
        assert_eq!(fs::read(root.join("project.mproj.json")).unwrap(), before);
    }

    #[test]
    fn cancelled_vocal_reads_do_not_publish_analysis() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cancel.wav");
        let marker = dir.path().join("cancel");
        let rate = 16000;
        vocal_fx_write_wav(
            &path,
            rate,
            (0..rate * 16).map(|i| {
                (std::f64::consts::TAU * 245. * f64::from(i) / f64::from(rate)).sin() as f32 * 0.3
            }),
        );
        let mut engine = Engine::new().unwrap();
        vocal_fx_ok(
            &mut engine,
            json!({"op":"create","path":dir.path().join("project")}),
        );
        let region = vocal_fx_ok(
            &mut engine,
            json!({"op":"audio_import","path":path,"track_name":"Voice"}),
        );
        let mut read = json!({"op":"vocal_analyze","track_id":region["track_id"],"region_id":region["region_id"]});
        fs::write(&marker, []).unwrap();
        assert_eq!(
            engine.vocal_read(&read, Some(marker.clone())).unwrap_err(),
            "render_cancelled"
        );
        assert!(engine.vocal_analysis.entries.is_empty());
        for op in ["vocal_analyze", "vocal_query"] {
            read["op"] = json!(op);
            fs::remove_file(&marker).unwrap();
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    std::thread::sleep(std::time::Duration::from_millis(15));
                    fs::write(&marker, []).unwrap();
                });
                assert_eq!(
                    engine.vocal_read(&read, Some(marker.clone())).unwrap_err(),
                    "render_cancelled"
                );
            });
            assert!(engine.vocal_analysis.entries.is_empty());
            vocal_fx_ok(&mut engine, json!({"op":"ping"}));
        }
    }

    #[test]
    fn vocal_analysis_query_pages_and_isolates_candidate_errors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("voice.wav");
        let mut wav = hound::WavWriter::create(
            &path,
            hound::WavSpec {
                channels: 1,
                sample_rate: 24000,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for i in 0..6000 {
            let phase = std::f64::consts::TAU * 220.0 * f64::from(i) / 24000.0;
            wav.write_sample((phase.sin() * 12000.0) as i16).unwrap();
        }
        wav.finalize().unwrap();
        let root = dir.path().join("project");
        let mut e = Engine::new().unwrap();
        let discovery = vocal_fx_ok(&mut e, json!({"op":"discover"}));
        let audio = discovery["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|cap| cap["capability_id"] == "engine.audio.import")
            .unwrap();
        for key in ["vocal_edit_v1", "vocal_analysis_v1"] {
            assert_eq!(audio[key], true);
            assert_eq!(discovery["desktop_edit"][key], true);
        }
        vocal_fx_ok(&mut e, json!({"op":"create","path":root}));
        let imported = vocal_fx_ok(
            &mut e,
            json!({"op":"audio_import","path":path,
            "track_name":"Voice","source_offset_samples":240,"position_samples":7000}),
        );
        let track = &imported["track_id"];
        let id = &imported["region_id"];
        let read = |op| json!({"op":op,"track_id":track,"region_id":id});
        let mut analyze = read("vocal_analyze");
        let summary = vocal_fx_ok(&mut e, analyze.clone());
        assert_eq!(
            summary["source_sha256"],
            state::hash(&fs::read(&path).unwrap())
        );
        assert_eq!(summary["sample_rate"], 24000);
        assert_eq!(summary["channels"], 1);
        assert_eq!(summary["total_frames"], 6000);
        assert_eq!(summary["hop_samples"], 120);
        assert_eq!(summary["frame_count"], 50);
        assert_eq!(summary["note_count"], 1);
        assert!(summary["vocal_edit"].is_null());
        for fmin in [100, 110, 120, 130] {
            analyze["fmin_hz"] = json!(fmin);
            vocal_fx_ok(&mut e, analyze.clone());
        }
        assert_eq!(e.vocal_analysis.entries.len(), VOCAL_ANALYSIS_CACHE_ENTRIES);
        assert_eq!(
            e.vocal_analysis.entries.front().unwrap().0.fmin_hz,
            100_f32.to_bits()
        );
        let mut query = read("vocal_query");
        query["start_frame"] = json!(121);
        query["max_notes"] = json!(1);
        query["max_pitch_frames"] = json!(2);
        let dry = vocal_fx_ok(&mut e, query.clone());
        assert_eq!(dry["pitch_frames"].as_array().unwrap().len(), 2);
        assert_eq!(dry["pitch_frames"][0]["start_frame"], 120);
        assert!(dry["pitch_frames"][0]["target_f0_hz"].is_null());
        assert_eq!(
            e.vocal_analysis.entries.back().unwrap().0.fmin_hz,
            65_f32.to_bits()
        );
        let before = fs::read(root.join("project.mproj.json")).unwrap();
        let txn = vocal_fx_ok(
            &mut e,
            json!({"op":"txn_begin","task_id":"t","session_generation":"g",
            "operation_id":"begin-vocal","expected_revision":1,"project_revision":1}),
        );
        let scoped = |mut q: Value, revision: u64| {
            q["txn_id"] = txn["txn_id"].clone();
            q["candidate_revision"] = json!(revision);
            q
        };
        let staged = vocal_fx_ok(
            &mut e,
            scoped(
                json!({"op":"desktop_edit","action":"apply",
                "expected_revision":1,"track_id":track,"steps":[
                    {"op":"vocal_patch","region_id":id,"patch":{"op":"set","note_overrides":[
                        {"start_frame":0,"end_frame":6000,"pitch_shift_cents":100,"strength":0}]}},
                    {"op":"vocal_patch","region_id":id,"patch":{"op":"split","split_frames":[2400,4200]}}
                ]}),
                0,
            ),
        );
        assert_eq!(staged["candidate_revision"], 1);
        let first = vocal_fx_ok(&mut e, scoped(query.clone(), 1));
        assert_eq!(first["notes"][0]["end_frame"], 2400);
        assert_eq!(first["has_more_notes"], true);
        assert_eq!(first["next_note_start_frame"], 2400);
        let pitch = &first["pitch_frames"][0];
        assert!(pitch["target_f0_hz"].as_f64().unwrap() > pitch["f0_hz"].as_f64().unwrap() * 1.05);
        query["start_frame"] = first["next_note_start_frame"].clone();
        query["include_pitch_frames"] = json!(false);
        let second = vocal_fx_ok(&mut e, scoped(query.clone(), 1));
        assert_eq!(second["notes"][0]["start_frame"], 2400);
        assert_eq!(second["next_note_start_frame"], 4200);
        assert_eq!(second["pitch_frames"], json!([]));
        query["start_frame"] = second["next_note_start_frame"].clone();
        let last = vocal_fx_ok(&mut e, scoped(query.clone(), 1));
        assert_eq!(last["notes"][0]["start_frame"], 4200);
        assert_eq!(last["has_more_notes"], false);
        assert!(last["next_note_start_frame"].is_null());
        assert_eq!(
            vocal_fx_ok(&mut e, scoped(read("vocal_analyze"), 1))["note_count"],
            3
        );
        assert_eq!(vocal_fx_ok(&mut e, read("vocal_analyze"))["note_count"], 1);

        let mut wrong_pitch = scoped(read("vocal_analyze"), 1);
        wrong_pitch["fmax_hz"] = json!(64);
        let mut wrong_window = scoped(query.clone(), 1);
        wrong_window["end_frame"] = json!(4200);
        let mut wrong_binding = scoped(query.clone(), 1);
        wrong_binding["session_generation"] = json!("foreign");
        let mut missing_revision = scoped(query.clone(), 1);
        missing_revision
            .as_object_mut()
            .unwrap()
            .remove("candidate_revision");
        for (bad, code) in [
            (wrong_pitch, "invalid_vocal_pitch_range"),
            (wrong_window, "invalid_vocal_query"),
            (wrong_binding, "session_generation_mismatch"),
            (missing_revision, "stale_candidate_revision"),
            (scoped(query.clone(), 0), "stale_candidate_revision"),
        ] {
            assert_eq!(e.handle(bad)["error_code"], code);
            assert_eq!(
                vocal_fx_ok(&mut e, scoped(query.clone(), 1))["candidate_revision"],
                1
            );
        }
        let mut invalid_child = query.clone();
        invalid_child["end_frame"] = json!(4200);
        let batch = scoped(json!({"op":"batch","steps":[invalid_child]}), 1);
        assert_eq!(e.handle(batch)["error_code"], "candidate_step_failed");
        let mixed = scoped(
            json!({"op":"batch","steps":[
                {"op":"track_rename","track_id":track,"name":"Changed"}, query.clone()
            ]}),
            1,
        );
        assert_eq!(
            e.handle(mixed)["error_code"],
            "candidate_operation_forbidden"
        );
        assert_eq!(
            vocal_fx_ok(&mut e, scoped(query.clone(), 1))["candidate_revision"],
            1
        );

        let splits: Vec<_> = (1000..4700).step_by(40).collect();
        let staged = vocal_fx_ok(
            &mut e,
            scoped(
                json!({"op":"desktop_edit","action":"apply",
            "expected_revision":1,"track_id":track,"steps":[{"op":"vocal_patch","region_id":id,
                "patch":{"op":"split","split_frames":splits}}]}),
                1,
            ),
        );
        assert_eq!(staged["candidate_revision"], 2);
        query["start_frame"] = json!(0);
        query["max_notes"] = json!(1000);
        let capped = vocal_fx_ok(&mut e, scoped(query.clone(), 2));
        assert_eq!(capped["notes"].as_array().unwrap().len(), 64);
        assert_eq!(capped["has_more_notes"], true);
        fs::write(path, b"changed").unwrap();
        assert_eq!(
            e.handle(scoped(query, 2))["error_code"],
            "audio_source_changed"
        );
        assert_eq!(
            vocal_fx_ok(&mut e, scoped(json!({"op":"session_summary"}), 2))["candidate_revision"],
            2
        );
        assert_eq!(fs::read(root.join("project.mproj.json")).unwrap(), before);
    }

    fn vocal_fx_write_wav(path: &Path, rate: u32, samples: impl Iterator<Item = f32>) {
        let mut writer = hound::WavWriter::create(
            path,
            hound::WavSpec {
                channels: 1,
                sample_rate: rate,
                bits_per_sample: 32,
                sample_format: hound::SampleFormat::Float,
            },
        )
        .unwrap();
        for x in samples {
            writer.write_sample(x).unwrap();
        }
        writer.finalize().unwrap();
    }

    fn vocal_fx_read_wav(path: &Path) -> Vec<f32> {
        hound::WavReader::open(path)
            .unwrap()
            .samples::<f32>()
            .step_by(2)
            .map(Result::unwrap)
            .collect()
    }

    #[test]
    fn vocal_fx_deesser_discovers_and_edits_return_slot() {
        let dir = tempfile::tempdir().unwrap();
        let mut e = Engine::new().unwrap();
        let discovery = vocal_fx_ok(&mut e, json!({"op":"discover"}));
        let mix = discovery["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|cap| cap["capability_id"] == "engine.mix.control")
            .unwrap();
        assert_eq!(mix["vocal_fx_v1"], true);
        assert_eq!(mix["mix_v025_bus_auto_v1"], true);
        assert_eq!(discovery["desktop_edit"]["vocal_fx_v1"], true);
        vocal_fx_ok(
            &mut e,
            json!({"op":"create","path":dir.path().join("project")}),
        );
        vocal_fx_ok(
            &mut e,
            json!({"op":"desktop_edit","action":"mix_composite","expected_revision":0,
            "payload":{"returns":[{"bus_id":"voice","effects":[]}]}}),
        );
        let added = vocal_fx_ok(
            &mut e,
            json!({"op":"effect_attach","node_id":"return:voice","slot":0,"effect_id":"deesser"}),
        );
        assert_eq!(
            added["effect"]["parameters"],
            json!({"frequency_hz":6800.,"threshold_db":-24.,
            "max_reduction_db":8.,"ratio":4.,"mix":1.})
        );
        let revision = e.project().unwrap().revision;
        let mut edit = json!({"op":"effect_set","node_id":"return:voice","slot":0,"effect_id":"deesser",
            "parameters":{"frequency_hz":4000.,"threshold_db":-48.,"max_reduction_db":24.,"ratio":12.,"mix":0.}});
        edit["parameters"]["frequency_hz"] = json!(3999.99);
        assert_eq!(
            e.handle(edit.clone())["error_code"],
            "effect_parameter_range"
        );
        assert_eq!(e.project().unwrap().revision, revision);
        edit["parameters"]["frequency_hz"] = json!(4000.);
        edit["bypassed"] = json!(true);
        let updated = vocal_fx_ok(&mut e, edit);
        let queried = vocal_fx_ok(
            &mut e,
            json!({"op":"effect_query","node_id":"return:voice","slot":0}),
        );
        assert_eq!(updated, queried);
        assert_eq!(
            e.project().unwrap().minimum_app_version.as_deref(),
            Some("0.3.0")
        );
        vocal_fx_ok(
            &mut e,
            json!({"op":"effect_remove","node_id":"return:voice","slot":0,"effect_id":"deesser"}),
        );
        assert_eq!(e.project().unwrap().minimum_app_version, None);
    }

    #[test]
    fn vocal_fx_pdc_aligns_parallel_tracks_groups_returns_and_master() {
        const FRAMES: usize = 9013;
        for rate in [24_000, 48_000, 96_000] {
            let dir = tempfile::tempdir().unwrap();
            let mut e = Engine::new().unwrap();
            vocal_fx_ok(
                &mut e,
                json!({"op":"create","path":dir.path().join("project"),"sample_rate":rate}),
            );
            for (name, peak) in [("wet", 0.125), ("dry", -0.25)] {
                let path = dir.path().join(format!("{name}.wav"));
                vocal_fx_write_wav(
                    &path,
                    rate,
                    (0..FRAMES).map(|i| {
                        if [17, 8191, FRAMES - 1].contains(&i) {
                            peak
                        } else {
                            0.
                        }
                    }),
                );
                vocal_fx_ok(
                    &mut e,
                    json!({"op":"audio_import","path":path,"track_name":name}),
                );
            }
            let nr = json!({"effect_id":"noise_reduction","parameters":{"mix":0}});
            let rev = e.project().unwrap().revision;
            vocal_fx_ok(
                &mut e,
                json!({"op":"desktop_edit","action":"mix_composite","expected_revision":rev,
                "payload":{"tracks":[{"track_id":"trk-1","effects":[nr,{"effect_id":"deesser","parameters":{"mix":0}}]},
                    {"track_id":"trk-2","mix":{"gain_db":-6.020599913279624}}]}}),
            );
            let graph = &mut crate::dsp::routing::Graph::build(e.project().unwrap()).unwrap();
            graph.select(rate, |_| true, &["master"]);
            let latency = noise_reduction::latency_samples(rate);
            assert_eq!(
                graph
                    .nodes
                    .iter()
                    .find(|n| n.id == "master")
                    .unwrap()
                    .latency,
                latency
            );
            let summed = dir.path().join("parallel.wav");
            vocal_fx_ok(
                &mut e,
                json!({"op":"render_wav","path":summed,"end_samples":FRAMES,"tail_seconds":0}),
            );
            let samples = vocal_fx_read_wav(&summed);
            assert_eq!(samples.len(), FRAMES);
            assert!(samples.iter().all(|x| x.abs() < 1e-7));
            let stem = dir.path().join("stem.wav");
            vocal_fx_ok(
                &mut e,
                json!({"op":"export_stem","track_id":"trk-1","path":stem,
                "end_samples":FRAMES,"tail_seconds":0}),
            );
            let samples = vocal_fx_read_wav(&stem);
            assert_eq!(samples.len(), FRAMES);
            for i in [17, 8191, FRAMES - 1] {
                assert_eq!(samples[i], 0.125);
            }

            let rev = e.project().unwrap().revision;
            vocal_fx_ok(
                &mut e,
                json!({"op":"desktop_edit","action":"mix_composite","expected_revision":rev,
                "payload":{"tracks":[{"track_id":"trk-1","output_bus":"group"},
                    {"track_id":"trk-2","mix":{"gain_db":0}}],
                    "groups":[{"bus_id":"group","effects":[nr]}],
                    "returns":[{"bus_id":"return","effects":[nr]}],
                    "sends":[{"track_id":"trk-1","bus_id":"return","gain_db":0}],
                    "master":{"effects":[nr]}}}),
            );
            let graph = &mut crate::dsp::routing::Graph::build(e.project().unwrap()).unwrap();
            graph.select(rate, |_| true, &["master"]);
            assert_eq!(
                graph
                    .nodes
                    .iter()
                    .find(|n| n.id == "master")
                    .unwrap()
                    .latency,
                3 * latency
            );
            let summed = dir.path().join("buses.wav");
            vocal_fx_ok(
                &mut e,
                json!({"op":"render_wav","path":summed,"end_samples":FRAMES,"tail_seconds":0}),
            );
            let samples = vocal_fx_read_wav(&summed);
            assert_eq!(samples.len(), FRAMES);
            assert!(samples.iter().all(|x| x.abs() < 1e-7));
        }
    }

    #[test]
    fn noise_profile_learn_attach_render_and_undo() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("room.wav");
        let root = dir.path().join("project");
        let mut seed = 987654321u32;
        vocal_fx_write_wav(
            &path,
            48_000,
            (0..96_000).map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                0.015 * (seed as i32 as f32 / i32::MAX as f32)
            }),
        );
        let mut e = Engine::new().unwrap();
        vocal_fx_ok(&mut e, json!({"op":"create","path":root}));
        let region = vocal_fx_ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice","position_samples":3000}),
        );
        vocal_fx_ok(
            &mut e,
            json!({"op":"audio_crop","track_id":region["track_id"],"region_id":region["region_id"],
            "start_samples":4000,"length_samples":95_000}),
        );
        let mut learn = json!({"op":"audio_learn_noise_profile","track_id":region["track_id"],"region_id":region["region_id"],
            "start_sample":200,"end_sample":24_200,"profile_id":"room","expected_revision":1});
        assert_eq!(
            e.handle(learn.clone())["error_code"],
            "stale_expected_revision"
        );
        learn["expected_revision"] = json!(2);
        let learned = vocal_fx_ok(&mut e, learn);
        let query = json!({"op":"audio_noise_profile_query","profile_id":"room"});
        let profile = &learned["profile"];
        assert_eq!(profile["start_frame"], 1200);
        assert_eq!(profile["frame_count"], 24_000);
        assert_eq!(profile["sample_rate"], 48_000);
        assert_eq!(
            profile["source_sha256"],
            state::hash(&fs::read(&path).unwrap())
        );
        assert_eq!(profile["bins"].as_array().unwrap().len(), 128);
        assert_eq!(vocal_fx_ok(&mut e, query.clone())["profile"], *profile);
        let group = &learned["undo_group_id"];
        vocal_fx_ok(
            &mut e,
            json!({"op":"desktop_edit","action":"undo","group_id":group,"expected_revision":3}),
        );
        assert_eq!(
            e.handle(query.clone())["error_code"],
            "noise_profile_missing"
        );
        vocal_fx_ok(
            &mut e,
            json!({"op":"desktop_edit","action":"redo","group_id":group,"expected_revision":4}),
        );
        assert_eq!(vocal_fx_ok(&mut e, query.clone())["profile"], *profile);

        let dry = dir.path().join("dry.wav");
        vocal_fx_ok(
            &mut e,
            json!({"op":"render_wav","path":dry,"tail_seconds":0}),
        );
        let effect = vocal_fx_ok(
            &mut e,
            json!({"op":"effect_attach","track_id":region["track_id"],
            "effect_id":"noise_reduction","profile_id":"room"}),
        );
        assert_eq!(effect["effect"]["profile_id"], "room");
        assert_eq!(
            effect["effect"]["parameters"],
            json!({"reduction_db":12.,"sensitivity":1.,"smoothing":0.5,"mix":1.})
        );
        let wet = dir.path().join("wet.wav");
        let result = vocal_fx_ok(&mut e, json!({"op":"render_wav","path":wet}));
        assert_eq!(result["tail_samples"], 1023);
        let power = |path: &Path| {
            vocal_fx_read_wav(path)[36_000..94_000]
                .iter()
                .map(|&x| f64::from(x).powi(2))
                .sum::<f64>()
        };
        let db = 10. * (power(&dry) / power(&wet)).log10();
        assert!(db >= 6., "learned noise reduction {db} dB");

        let mut unrelated = profile.clone();
        unrelated["source_sha256"] = json!("a".repeat(64));
        vocal_fx_ok(
            &mut e,
            json!({"op":"project_apply","mode":"merge","project":{"noise_profiles":{"room":profile,"other":unrelated}}}),
        );
        vocal_fx_ok(
            &mut e,
            json!({"op":"effect_set","track_id":region["track_id"],"effect_id":"noise_reduction","profile_id":"other"}),
        );
        let mismatch = dir.path().join("mismatch.wav");
        vocal_fx_ok(
            &mut e,
            json!({"op":"render_wav","path":mismatch,"tail_seconds":0}),
        );
        vocal_fx_ok(
            &mut e,
            json!({"op":"effect_set","track_id":region["track_id"],"effect_id":"noise_reduction","profile_id":null}),
        );
        let adaptive = dir.path().join("adaptive.wav");
        vocal_fx_ok(
            &mut e,
            json!({"op":"render_wav","path":adaptive,"tail_seconds":0}),
        );
        assert_eq!(vocal_fx_read_wav(&mismatch), vocal_fx_read_wav(&adaptive));
        assert_ne!(
            vocal_fx_read_wav(&wet)[36_000..94_000],
            vocal_fx_read_wav(&adaptive)[36_000..94_000]
        );

        let mut too_many = serde_json::Map::new();
        for i in 0..=MAX_NOISE_PROFILES {
            too_many.insert(format!("room-{i}"), profile.clone());
        }
        assert_eq!(
            e.handle(
                json!({"op":"project_apply","mode":"merge","project":{"noise_profiles":too_many}})
            )["error_code"],
            "invalid_noise_profiles"
        );
        let dump = vocal_fx_ok(&mut e, json!({"op":"project_dump"}));
        assert_eq!(dump["project"]["noise_profiles"]["room"], *profile);
        assert_eq!(dump["project"]["minimum_app_version"], "0.3.0");
        vocal_fx_ok(&mut e, json!({"op":"close"}));
        vocal_fx_ok(&mut e, json!({"op":"open","path":root}));
        assert_eq!(vocal_fx_ok(&mut e, query)["profile"], *profile);
    }

    #[test]
    fn vocal_fx_legacy_load_restore_merge_replace_and_effect_edits_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("legacy");
        let mut e = Engine::new().unwrap();
        vocal_fx_ok(
            &mut e,
            json!({"op":"create","path":root,"schema_version":"1.0"}),
        );
        let checkpoint = "12345678901234567890123456789012";
        let cp = root.join(format!(".checkpoint-{checkpoint}.json"));
        let p = root.join("project.mproj.json");
        let raw: Value = serde_json::from_slice(&fs::read(&p).unwrap()).unwrap();
        let read = |file: &Path| state::read_project(file, "session_missing").unwrap_err();
        for (patch, code) in [
            (
                json!({"noise_profiles":{}}),
                "noise_profiles_require_schema_2",
            ),
            (
                json!({"master":{"noise_profiles":{}}}),
                "noise_profiles_require_schema_2",
            ),
            (
                json!({"master":{"effects":[crate::dsp::effects::Effect::new("noise_reduction").unwrap()]}}),
                "effect_requires_schema_2",
            ),
            (
                json!({"master":{"effects":[crate::dsp::effects::Effect::new("deesser").unwrap()]}}),
                "effect_requires_schema_2",
            ),
        ] {
            for mode in ["merge", "replace"] {
                let mut project = patch.clone();
                project["schema_version"] = json!("1.0");
                assert_eq!(
                    e.handle(json!({"op":"project_apply","mode":mode,"project":project}))
                        ["error_code"],
                    code
                );
            }
            let mut native = raw.clone();
            for (key, value) in patch.as_object().unwrap() {
                native[key] = value.clone();
            }
            let bytes = serde_json::to_vec(&native).unwrap();
            fs::write(&cp, &bytes).unwrap();
            assert_eq!(
                e.handle(json!({"op":"project_checkpoint_restore","snapshot_id":checkpoint}))
                    ["error_code"],
                code
            );
            fs::write(&p, bytes).unwrap();
            assert_eq!(read(&p), code);
        }
        for effect_id in ["noise_reduction", "deesser"] {
            for op in ["effect_attach", "effect_set"] {
                assert_eq!(
                    e.handle(json!({"op":op,"track_id":"master","effect_id":effect_id}))
                        ["error_code"],
                    "effect_requires_schema_2"
                );
            }
        }
        assert_eq!(e.handle(json!({"op":"project_apply","mode":"merge","project":{"schema_version":"2.0","noise_profiles":{}}}))
            ["error_code"], "noise_profiles_require_schema_2");
        assert_eq!(
            e.handle(json!({"op":"audio_learn_noise_profile"}))["error_code"],
            "noise_profiles_require_schema_2"
        );
        assert_eq!(e.project().unwrap().revision, 0);
    }

    use crate::test_fixtures::sf2_fixture;

    #[test]
    fn long_media_import_accepts_large_native_pcm_in_a_bounded_stream() {
        use std::io::{Seek, SeekFrom, Write};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("long.wav");
        // Extend a quarter-second PCM fixture with sparse silence (~257 MiB).
        let frames = 33_685_498u32;
        crate::test_fixtures::wav(&path, 192_000, 32, false, 2);
        let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        let header = file.metadata().unwrap().len() as u32 - 48_000 * 8;
        let bytes = frames * 8;
        file.set_len(u64::from(header + bytes)).unwrap();
        file.seek(SeekFrom::Start(4)).unwrap();
        file.write_all(&(header + bytes - 8).to_le_bytes()).unwrap();
        file.seek(SeekFrom::Start(u64::from(header - 4))).unwrap();
        file.write_all(&bytes.to_le_bytes()).unwrap();
        drop(file);

        let mut engine = Engine::new().unwrap();
        let create = json!({"op":"create","path":dir.path().join("project"),
            "schema_version":"2.0","sample_rate":48000});
        assert_eq!(engine.handle(create)["status"], "succeeded");
        let mut q = json!({"op":"audio_import","track_name":"Audio","path":path,"long_media":true});
        let response = engine.handle(q.clone());
        assert_eq!(response["status"], "succeeded", "{response}");
        let region = &engine.project().unwrap().tracks[0].audio_regions[0];
        assert_eq!(region.source_frames, u64::from(frames));
        assert_eq!(region.source_sample_rate, 192_000);
        assert_eq!(region.length_samples, 8_421_375);
        assert_eq!(region.sha256.len(), 64);

        // A subsequent default import still charges the full existing source.
        q.as_object_mut().unwrap().remove("long_media");
        assert_eq!(engine.handle(q)["error_code"], "audio_budget_exceeded");
        assert_eq!(engine.project().unwrap().revision, 1);
    }

    #[test]
    fn recording_offset_at_zero_uses_project_frames_and_one_undo() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("take.wav");
        crate::test_fixtures::wav(&path, 24000, 16, false, 1);
        let bytes = fs::read(&path).unwrap();
        let mut e = Engine::new().unwrap();
        vocal_fx_ok(
            &mut e,
            json!({"op":"create","path":dir.path().join("project"),
                "schema_version":"2.0","sample_rate":48000}),
        );
        let mut import = json!({"op":"audio_import","track_name":"Voice","path":path,
            "position_samples":0,"long_media":true});
        for invalid in [json!(-1), json!(0.5), json!(12000), json!(12001)] {
            import["source_offset_samples"] = invalid;
            assert_eq!(
                e.handle(import.clone())["error_code"],
                "invalid_audio_offset"
            );
        }
        import["source_offset_samples"] = json!(2400);
        let result = vocal_fx_ok(&mut e, import);
        assert_eq!(result["revision"], 1);
        let region = &e.project().unwrap().tracks[0].audio_regions[0];
        assert_eq!(region.position_samples, 0);
        assert_eq!(region.offset_samples, 2400);
        assert_eq!(region.length_samples, 9600);
        assert_eq!(region.source_frames, 6000);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        vocal_fx_ok(
            &mut e,
            json!({"op":"desktop_edit","action":"undo","track_id":result["undo_track_id"],
                "expected_revision":1}),
        );
        assert!(e.project().unwrap().tracks.is_empty());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn audio_waveform_window_reflects_vocal_gain_only_on_the_edited_region() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("voice.wav");
        vocal_fx_write_wav(
            &path,
            48000,
            (0..24000).map(|i| {
                let phase = std::f64::consts::TAU * 220.0 * f64::from(i) / 48000.0;
                (0.3 * phase.sin() + 0.075 * (2.0 * phase).sin()) as f32
            }),
        );
        let mut engine = Engine::new().unwrap();
        let mut ok = |q| vocal_fx_ok(&mut engine, q);
        ok(json!({"op":"create","path":dir.path().join("project"),"sample_rate":48000}));
        let region = ok(json!({"op":"audio_import","path":path,"track_name":"Voice"}));
        let track = &region["track_id"];
        let id = &region["region_id"];
        let copy = ok(json!({"op":"audio_copy","track_id":track,"region_id":id,
            "position_samples":24000}));
        let window = |region_id: &Value| {
            json!({"op":"audio_waveform_window","track_id":track,"region_id":region_id,
                "start_sample":2400,"end_sample":4800,"buckets":32})
        };
        let dry = ok(window(id));
        ok(
            json!({"op":"desktop_edit","action":"vocal_patch","track_id":track,
            "region_id":id,"expected_revision":2,"patch":{"op":"set","note_overrides":[
                {"start_frame":0,"end_frame":24000,"gain_db":-18}]}}),
        );
        let edited = ok(window(id));
        assert_eq!(ok(window(&copy["region_id"]))["peaks"], dry["peaks"]);
        assert_eq!(edited["content_sha256"], dry["content_sha256"]);
        assert_eq!(edited["bucket_span"], 128);
        assert_eq!(edited["peaks"].as_array().unwrap().len(), 19);
        let peak = |window: &Value| {
            window["peaks"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|bucket| [&bucket["min"], &bucket["max"]])
                .map(|v| v.as_f64().unwrap().abs())
                .fold(0.0, f64::max)
        };
        // WORLD resynthesizes voiced samples, so allow for a changed crest factor.
        let ratio = peak(&edited) / peak(&dry);
        assert!((0.06..0.22).contains(&ratio), "edited/dry peak: {ratio}");
    }

    #[test]
    fn audio_waveform_window_is_read_only_and_uses_native_frames() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.wav");
        crate::test_fixtures::wav(&path, 24000, 16, false, 1);
        let mut engine = Engine::new().unwrap();
        let mut ok = |q| {
            let mut response = engine.handle(q);
            assert_eq!(response["status"], "succeeded", "{response}");
            response["result"].take()
        };
        ok(json!({"op":"create","path":dir.path().join("project"),"sample_rate":48000}));
        let region = ok(json!({"op":"audio_import","path":path,"track_name":"Audio",
            "position_samples":7000}));
        let track = &region["track_id"];
        let id = &region["region_id"];
        let legacy = ok(json!({"op":"audio_query","track_id":track,"waveform":true}));
        let peaks = legacy["regions"][0]["peaks"].as_array().unwrap();
        assert_eq!(peaks.len(), 256);
        assert!(peaks.iter().all(Value::is_number));

        let revision = ok(json!({"op":"session_summary"}))["revision"].clone();
        let txn = ok(
            json!({"op":"txn_begin","task_id":"t","session_generation":"g",
            "operation_id":"begin","expected_revision":revision,"project_revision":1}),
        );
        let mut q = json!({"op":"audio_waveform_window","track_id":track,"region_id":id,
            "start_sample":17,"end_sample":102,"buckets":3});
        let result = ok(q.clone());
        assert_eq!(result["sample_rate"], 24000);
        assert_eq!(result["channels"], 1);
        assert_eq!(result["total_frames"], 6000);
        assert_eq!(
            result["content_sha256"],
            state::hash(&fs::read(&path).unwrap())
        );
        assert_eq!(result["start_sample"], 17);
        assert_eq!(result["end_sample"], 102);
        assert_eq!(result["bucket_span"], 32);
        assert_eq!(result["level"], 5);
        assert_eq!(result["peaks"].as_array().unwrap().len(), 3);
        assert!(result["peaks"][0]["min"].as_f64().unwrap() < 0.);
        assert!(result["peaks"][0]["max"].as_f64().unwrap() > 0.);
        let mut candidate = q.clone();
        candidate["txn_id"] = txn["txn_id"].clone();
        candidate["candidate_revision"] = json!(0);
        candidate["request_id"] = json!("window");
        let staged = ok(candidate.clone());
        assert_eq!(staged["candidate_revision"], 0);
        assert!(staged.get("staged").is_none());
        assert_eq!(staged["peaks"], result["peaks"]);
        assert_eq!(ok(json!({"op":"session_summary"}))["revision"], revision);
        let moved = ok(json!({"op":"audio_move","track_id":track,"region_id":id,
            "position_samples":8000,"txn_id":txn["txn_id"],"candidate_revision":0}));
        assert_eq!(moved["candidate_revision"], 1);
        // A scoped read only succeeds on the same ACTIVE transaction and revision.
        let live = json!({"op":"session_summary","txn_id":txn["txn_id"],"candidate_revision":1});
        assert_eq!(
            engine.handle(candidate.clone())["error_code"],
            "stale_candidate_revision"
        );
        assert_eq!(engine.handle(live.clone())["candidate_revision"], 1);
        candidate["request_id"] = Value::Null;
        candidate["candidate_revision"] = json!(1);
        let mut outside = candidate.clone();
        outside["end_sample"] = json!(6001);
        assert_eq!(
            engine.handle(outside)["error_code"],
            "invalid_waveform_window"
        );
        assert_eq!(engine.handle(candidate.clone())["candidate_revision"], 1);

        for (field, value) in [
            ("start_sample", json!(102)),
            ("end_sample", json!(6001)),
            ("buckets", json!(0)),
            ("buckets", json!(4097)),
            ("buckets", json!(1.5)),
        ] {
            let mut bad = q.clone();
            bad[field] = value;
            assert_eq!(engine.handle(bad)["error_code"], "invalid_waveform_window");
        }
        fs::write(path, b"changed").unwrap();
        assert_eq!(
            engine.handle(candidate)["error_code"],
            "audio_source_changed"
        );
        assert_eq!(engine.handle(live)["candidate_revision"], 1);
        assert_eq!(
            engine.handle(q.clone())["error_code"],
            "audio_source_changed"
        );
        q["region_id"] = json!("missing");
        assert_eq!(engine.handle(q)["error_code"], "region_missing");
    }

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
