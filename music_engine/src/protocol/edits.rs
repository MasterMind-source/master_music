//! In-memory undo history is bounded and belongs to one open session.
use super::*;
use crate::model::clips::gesture;

const MAX_SNAPSHOT_BYTES: usize = 8 << 20;
const MAX_HISTORY_BYTES: usize = 32 << 20;
const MAX_HISTORY_ENTRIES: usize = 64;

#[derive(Default)]
pub struct History {
    undo: Vec<Entry>,
    redo: Vec<Entry>,
}
impl History {
    // Plan against the retained undo stack only. A failed write must preserve
    // both the redo branch and entries that would otherwise be evicted.
    pub(super) fn prepare(&self, entry: Entry) -> PendingEntry {
        // Both snapshots and their scope have already been budgeted.
        let mut bytes = entry.size + self.undo.iter().map(|e| e.size).sum::<usize>();
        let mut drop_count = 0;
        while self.undo.len() - drop_count >= MAX_HISTORY_ENTRIES || bytes > MAX_HISTORY_BYTES {
            bytes -= self.undo[drop_count].size;
            drop_count += 1;
        }
        PendingEntry { entry, drop_count }
    }

    pub(super) fn publish(&mut self, pending: PendingEntry) {
        self.redo.clear();
        self.undo.drain(..pending.drop_count);
        self.undo.push(pending.entry);
    }

    pub(super) fn record(&mut self, entry: Entry) {
        self.publish(self.prepare(entry));
    }

    pub(super) fn groups(&self) -> Value {
        json!({
            "undo_group_ids": self.undo.iter().filter_map(|e|e.group.as_ref()).collect::<Vec<_>>(),
            "redo_group_ids": self.redo.iter().filter_map(|e|e.group.as_ref()).collect::<Vec<_>>(),
        })
    }

    pub(super) fn cursor(&self) -> Value {
        let undo = self.undo.last();
        let redo = self.redo.last();
        let mut cursor = json!({
            "undo": undo.and_then(|entry| entry.track.as_ref()),
            "redo": redo.and_then(|entry| entry.track.as_ref()),
            "undo_group_id":undo.and_then(|e|e.group.as_ref()),
            "redo_group_id":redo.and_then(|e|e.group.as_ref()),
            "undo_scope":undo.map(|e|&e.scope),
            "redo_scope":redo.map(|e|&e.scope),
            "undo_track_only": undo.is_some_and(Entry::track_only),
            "redo_track_only": redo.is_some_and(Entry::track_only),
        });
        cursor
            .as_object_mut()
            .unwrap()
            .extend(self.groups().as_object().unwrap().clone());
        cursor
    }
}
pub(super) struct PendingEntry {
    entry: Entry,
    drop_count: usize,
}
pub(super) struct Entry {
    track: Option<String>,
    group: Option<String>,
    scope: Value,
    before: Snapshot,
    after: Snapshot,
    size: usize,
}
impl Entry {
    pub(super) fn audio_import(id: &str, before: &Project, after: &Project) -> Res<Self> {
        let ids = [id.to_owned()];
        let created = before.tracks.len() != after.tracks.len();
        let snapshot = |p: &Project| {
            let mut side = capture(&p.tracks, &ids, created, None);
            if !created {
                side.exclude_automation();
            }
            side
        };
        Self::new(id.to_owned(), snapshot(before), snapshot(after))
    }

    fn new(track: String, before: Snapshot, after: Snapshot) -> Res<Self> {
        let size = state::bounded_json(&before, false, MAX_SNAPSHOT_BYTES)?.len()
            + state::bounded_json(&after, false, MAX_SNAPSHOT_BYTES)?.len();
        Ok(Self {
            track: Some(track),
            group: None,
            // Filled from both complete routing graphs at publication.
            scope: Value::Null,
            before,
            after,
            size,
        })
    }

    pub(super) fn set_scope(&mut self, scope: Value) -> Res<()> {
        // A routing change can include many track IDs outside the two snapshots.
        let metadata = (&self.track, &self.group, &scope);
        self.size += state::bounded_json(&metadata, false, MAX_HISTORY_BYTES - self.size)
            .map_err(|_| "history_budget_exceeded")?
            .len();
        self.scope = scope;
        Ok(())
    }

    pub(super) fn group(id: String, before: &Project, after: &Project, scope: Value) -> Res<Self> {
        let before = business(before);
        let after = business(after);
        let size = state::bounded_json(&before, false, MAX_SNAPSHOT_BYTES)?.len()
            + state::bounded_json(&after, false, MAX_SNAPSHOT_BYTES)?.len();
        let mut entry = Self {
            track: scope["track_ids"][0].as_str().map(str::to_owned),
            group: Some(id),
            scope: Value::Null,
            before: Snapshot::full(before),
            after: Snapshot::full(after),
            size,
        };
        entry.set_scope(scope)?;
        Ok(entry)
    }
    fn track_only(&self) -> bool {
        self.before.order.is_none()
            && self.before.tracks.len() == 1
            && self.scope["global"] == false
            && self.scope["buses"] == false
            && self.scope["track_ids"]
                .as_array()
                .is_some_and(|ids| ids.len() == 1)
    }
}
#[derive(Clone, serde::Serialize)]
struct Snapshot {
    #[serde(skip)]
    project: Option<Box<Project>>,
    tracks: Vec<(String, Option<Track>)>,
    order: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timeline: Option<Timeline>,
    #[serde(skip_serializing_if = "Option::is_none")]
    buses: Option<(Master, Option<Value>)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    automation_hash: Option<String>,
}
fn order(tracks: &[Track]) -> Vec<String> {
    tracks.iter().map(|t| t.track_id.clone()).collect()
}
fn capture(
    tracks: &[Track],
    ids: &[String],
    with_order: bool,
    timeline: Option<&Timeline>,
) -> Snapshot {
    Snapshot {
        project: None,
        tracks: ids
            .iter()
            .map(|id| {
                (
                    id.clone(),
                    tracks.iter().find(|t| &t.track_id == id).cloned(),
                )
            })
            .collect(),
        order: with_order.then(|| order(tracks)),
        timeline: timeline.cloned(),
        buses: None,
        automation_hash: None,
    }
}
pub(super) fn business(p: &Project) -> Project {
    let mut result = p.clone();
    result.revision = 0;
    result.dirty = false;
    result.commit_identity = None;
    result.next_note_id = 0;
    result.next_region_seq = 0;
    result.next_track_seq = 0;
    result
}
impl Snapshot {
    fn full(p: Project) -> Self {
        Self {
            project: Some(Box::new(p)),
            tracks: vec![],
            order: None,
            timeline: None,
            buses: None,
            automation_hash: None,
        }
    }
    // Imports change only regions on an existing track. Retain the conflict
    // check for automation without storing its points in either snapshot.
    fn exclude_automation(&mut self) {
        if let Some((_, Some(track))) = self.tracks.first_mut() {
            let lanes = std::mem::take(&mut track.automation);
            self.automation_hash = Some(state::hash(&serde_json::to_vec(&lanes).unwrap()));
        }
    }
    fn restore(self, p: &mut Project) {
        if let Some(mut full) = self.project {
            full.revision = p.revision;
            full.next_track_seq = p.next_track_seq;
            full.next_region_seq = p.next_region_seq;
            full.next_note_id = p.next_note_id;
            *p = *full;
            return;
        }
        if let Some((master, buses)) = self.buses {
            p.master = master;
            p.mix_buses = buses;
        }
        if let Some(timeline) = self.timeline {
            p.timeline = timeline;
        }
        for (id, track) in self.tracks {
            let index = p.tracks.iter().position(|t| t.track_id == id);
            match (index, track) {
                (Some(i), Some(t)) if self.automation_hash.is_some() => {
                    p.tracks[i].audio_regions = t.audio_regions;
                }
                (Some(i), Some(t)) => p.tracks[i] = t,
                (Some(i), None) => {
                    p.tracks.remove(i);
                }
                (None, Some(t)) => p.tracks.push(t),
                _ => {}
            }
        }
        if let Some(ids) = self.order {
            let positions: HashMap<_, _> = ids
                .iter()
                .enumerate()
                .map(|(i, s)| (s.as_str(), i))
                .collect();
            p.tracks.sort_by_key(|t| positions[t.track_id.as_str()]);
        }
    }
}
fn apply_steps(p: &mut Project, id: &str, steps: &[Value]) -> Res<(Vec<Value>, Entry)> {
    p.track(id)?;
    let original = p.tracks.clone();
    let mut touched = vec![id.to_owned()];
    let mut results: Vec<Value> = Vec::with_capacity(steps.len());
    for step in steps {
        if step["op"] == "vocal_patch" {
            if p.schema_version != "2.0" {
                return err("vocal_edit_requires_schema_2");
            }
            if step.get("track_id").is_some() && step["track_id"] != id {
                return err("invalid_track_id");
            }
            if step.get("expected_revision").is_some() && step["expected_revision"] != p.revision {
                return err("stale_expected_revision");
            }
        }
        if step["op"]
            .as_str()
            .is_some_and(|op| op.starts_with("audio_"))
        {
            check_audio_schema(p, step)?;
        }
        let mut step = step.clone();
        if step["clip_id"] == "@created" {
            let prev = results
                .last()
                .and_then(|v| v["clip_id"].as_str())
                .ok_or("clip_missing")?;
            step["clip_id"] = json!(prev);
        }
        let result = gesture(p, id, &step)?;
        for other in [
            result["new_track_id"].as_str(),
            step["destination_track_id"].as_str(),
        ]
        .into_iter()
        .flatten()
        {
            if !touched.iter().any(|track| track == other) {
                touched.push(other.to_owned());
            }
        }
        results.push(result);
    }
    let reordered = order(&original) != order(&p.tracks);
    let before = capture(&original, &touched, reordered, None);
    let after = capture(&p.tracks, &touched, reordered, None);
    Ok((results, Entry::new(id.to_owned(), before, after)?))
}

impl Engine {
    pub(super) fn project_apply(&mut self, q: &Value) -> Res<Value> {
        let old = if self.staging {
            &self.transaction.as_ref().ok_or("invalid_txn_id")?.project
        } else {
            &self.session.as_ref().ok_or("NO_SESSION")?.project
        };
        let input = q.get("project").ok_or("invalid_project")?;
        let mode = q
            .get("mode")
            .map(|v| v.as_str().ok_or("invalid_project_mode"))
            .transpose()?
            .unwrap_or("replace");
        let added = if boolean(q, "record_undo", false)? {
            if mode != "merge" {
                return err("invalid_project_mode");
            }
            let expected = integer(
                q,
                "expected_engine_revision",
                (1 << 53) - 1,
                "invalid_revision",
            )?;
            if old.revision != expected {
                return err("stale_expected_revision");
            }
            Some(project::undoable_merge_ids(old, input)?)
        } else {
            None
        };
        let base = std::env::current_dir().map_err(|_| "invalid_input")?;
        let work = project::apply(old, input, mode, &mut self.catalog, &base)?;
        let entry = if let Some(ids) = added.filter(|_| !self.staging) {
            // Capture order even for one added track. The cursor can be absent on redo.
            let timeline = input.get("timeline");
            let before = capture(&old.tracks, &ids, true, timeline.map(|_| &old.timeline));
            let after = capture(&work.tracks, &ids, true, timeline.map(|_| &work.timeline));
            let entry = Entry::new(ids[0].clone(), before, after)?;
            Some(entry)
        } else {
            None
        };
        let count = work.tracks.len();
        self.commit(q, work, entry)?;
        Ok(json!({"applied":true,"track_count":count}))
    }

    pub(super) fn preview_range_edit(&self, q: &Value) -> Res<Value> {
        let current = self.project()?;
        let expected = integer(q, "expected_revision", (1 << 53) - 1, "invalid_revision")?;
        if current.revision != expected {
            return err("stale_expected_revision");
        }
        let mut candidate = current.clone();
        let step = q
            .get("step")
            .filter(|step| step["op"] == "replace_range_notes")
            .ok_or("invalid_edit_step")?;
        let (results, _) = apply_steps(
            &mut candidate,
            string(q, "track_id")?,
            std::slice::from_ref(step),
        )?;
        candidate.validate()?;
        let (start, end, tail) = renderer::range(current, q)?;
        if end - start > current.sample_rate as usize * 24 || tail.unwrap_or(0) != 0 {
            return err("invalid_preview_range");
        }
        let original = self
            .catalog
            .artifact(Path::new(string(q, "original_path")?), true)?;
        let modified = self
            .catalog
            .artifact(Path::new(string(q, "candidate_path")?), true)?;
        let cancel = std::env::var_os("HME_DESKTOP_PREVIEW_CANCEL").map(std::path::PathBuf::from);
        renderer::render_wavs_interruptible(
            current,
            &self.catalog,
            &[("master", &original)],
            (start, end, Some(0)),
            cancel.as_deref(),
        )?;
        renderer::render_wavs_interruptible(
            &candidate,
            &self.catalog,
            &[("master", &modified)],
            (start, end, Some(0)),
            cancel.as_deref(),
        )?;
        Ok(json!({"notes":results[0],"revision":expected,"content_samples":end-start}))
    }

    pub(super) fn desktop_edit(&mut self, q: &Value) -> Res<Value> {
        let expected = integer(q, "expected_revision", (1 << 53) - 1, "invalid_revision")?;
        if self.project()?.revision != expected {
            return err("stale_expected_revision");
        }
        if q["action"] == "mix_composite" {
            if q.get("engine_revision").is_some() && q["engine_revision"] != expected {
                return err("stale_expected_revision");
            }
            let patch = q.get("payload").ok_or("invalid_mix")?;
            let old = self.project()?;
            let mut work = old.clone();
            let mut out = project::composite(&mut work, patch)?;
            if self.staging {
                self.commit(q, work, None)?;
                return Ok(out);
            }
            let ids: Vec<_> = out["tracks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v["track_id"].as_str().unwrap().to_owned())
                .collect();
            let anchor = ids.first().cloned().unwrap_or_else(|| "master".into());
            let snapshot = |p: &Project| {
                let mut s = capture(&p.tracks, &ids, false, None);
                // Keep the full bus conflict fence even for a single fader.
                s.buses = Some((p.master.clone(), p.mix_buses.clone()));
                s
            };
            let entry = Entry::new(anchor.clone(), snapshot(old), snapshot(&work))?;
            self.commit(q, work, Some(entry))?;
            out["revision"] = json!(expected + 1);
            out["undo_track_id"] = json!(anchor);
            return Ok(out);
        }
        match string(q, "action")? {
            action @ ("audio_envelope" | "vocal_patch") => {
                let id = string(q, "track_id")?;
                let mut step = q.clone();
                step["op"] = json!(action);
                let mut work = self.project()?.clone();
                let (mut results, entry) = apply_steps(&mut work, id, &[step])?;
                self.commit(q, work, Some(entry))?;
                let mut result = results.remove(0);
                result["revision"] = json!(expected + 1);
                result["undo_track_id"] = json!(id);
                Ok(result)
            }
            "apply" => {
                let id = string(q, "track_id")?;
                let steps = q["steps"]
                    .as_array()
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .ok_or("invalid_steps")?;
                let mut work = self.project()?.clone();
                let (results, entry) = apply_steps(&mut work, id, steps)?;
                self.commit(q, work, (!self.staging).then_some(entry))?;
                Ok(json!({"revision":expected+1,"steps":results}))
            }
            action @ ("undo" | "redo") => {
                let undo = action == "undo";
                let stack = if undo {
                    &self.history.undo
                } else {
                    &self.history.redo
                };
                let entry = stack.last().ok_or("history_empty")?;
                if let Some(group) = q.get("group_id") {
                    if group.as_str().is_none() || entry.group.as_deref() != group.as_str() {
                        return err("history_group_mismatch");
                    }
                } else if entry.track.as_deref() != Some(string(q, "track_id")?) {
                    return err("history_track_mismatch");
                }
                let (expected_state, target) = if undo {
                    (&entry.after, &entry.before)
                } else {
                    (&entry.before, &entry.after)
                };
                let ids = expected_state
                    .tracks
                    .iter()
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>();
                let project = self.project()?;
                let mut current = capture(
                    &project.tracks,
                    &ids,
                    expected_state.order.is_some(),
                    expected_state.timeline.as_ref().map(|_| &project.timeline),
                );
                if expected_state.buses.is_some() {
                    current.buses = Some((project.master.clone(), project.mix_buses.clone()));
                }
                if expected_state.automation_hash.is_some() {
                    current.exclude_automation();
                }
                if let Some(full) = &expected_state.project {
                    if serde_json::to_vec(&business(project)).unwrap()
                        != serde_json::to_vec(full).unwrap()
                    {
                        return err("edit_conflict");
                    }
                } else if serde_json::to_value(current).unwrap()
                    != serde_json::to_value(expected_state).unwrap()
                {
                    return err("edit_conflict");
                }
                let mut work = project.clone();
                target.clone().restore(&mut work);
                let result = if let Some(group) = entry.group.clone() {
                    work.validate()?;
                    super::transactions::checked_scope(q, project, &work)?;
                    work.revision = expected.checked_add(1).ok_or("invalid_revision")?;
                    work.dirty = false;
                    let identity = super::transactions::stamp(&mut work, q, &group, action, false)?;
                    let s = self.session.as_mut().ok_or("NO_SESSION")?;
                    state::bounded_json(&work, true, state::MAX_JSON_BYTES)?;
                    self.group_recovery = true;
                    super::transactions::verify_disk(s)?;
                    s.write(&work).map_err(|_| "save_verify_uncertain")?;
                    self.group_recovery = false;
                    s.project = work;
                    json!({"revision":expected+1,"group_id":group,"commit_identity":identity})
                } else {
                    self.commit(q, work, None)?;
                    json!({"revision":expected+1})
                };
                let h = &mut self.history;
                if undo {
                    h.redo.push(h.undo.pop().unwrap())
                } else {
                    h.undo.push(h.redo.pop().unwrap())
                }
                Ok(result)
            }
            _ => err("invalid_edit_action"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(engine: &mut Engine, q: Value) -> Value {
        let mut response = engine.handle(q);
        assert_eq!(response["status"], "succeeded", "{response}");
        if matches!(
            response["op"].as_str(),
            Some("audio_import" | "desktop_edit")
        ) {
            assert_eq!(response["history_groups"], engine.history.groups());
        }
        response["result"].take()
    }

    fn setup(schema: &str) -> (tempfile::TempDir, Engine, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        let mut e = Engine::new().unwrap();
        ok(
            &mut e,
            json!({"op":"create","path":root,"schema_version":schema}),
        );
        let media = root.join("media");
        fs::create_dir(&media).unwrap();
        let path = media.join("3a2ad7db-371d-42d7-a1c4-ec214777382a.wav");
        crate::test_fixtures::wav(&path, 24000, 16, false, 1);
        (dir, e, path)
    }

    fn edit(action: &str, id: &str, revision: u64) -> Value {
        json!({"op":"desktop_edit","action":action,"track_id":id,"expected_revision":revision})
    }

    fn vocal_patch_request(region: &Value, revision: u64, patch: Value) -> Value {
        json!({"op":"desktop_edit","action":"vocal_patch","track_id":region["track_id"],
            "region_id":region["region_id"],"expected_revision":revision,"patch":patch})
    }

    #[test]
    fn vocal_patch_rejects_unsupported_rate_and_version_before_commit() {
        for (rate, patch, code) in [
            (
                8000,
                json!({"op":"set","strength":0.5}),
                "invalid_vocal_sample_rate",
            ),
            (
                24000,
                json!({"op":"set","strength":0.5,"algorithm_version":2}),
                "invalid_vocal_patch",
            ),
        ] {
            let (_dir, mut e, path) = setup("2.0");
            crate::test_fixtures::wav(&path, rate, 16, false, 1);
            let region = ok(
                &mut e,
                json!({"op":"audio_import","path":path,"track_name":"Voice"}),
            );
            let file = e.session.as_ref().unwrap().dir.join("project.mproj.json");
            let bytes = fs::read(&file).unwrap();
            let project = project::dump(e.project().unwrap());
            let history = e.history.groups();
            let response = e.handle(vocal_patch_request(&region, 1, patch));
            assert_eq!(response["error_code"], code, "{response}");

            // The patch schema disallows setting the version. A persisted
            // spec can supply one, so exercise model validation directly too.
            let mut invalid = project.clone();
            invalid["tracks"][0]["audio_regions"][0]["vocal_edit"] = json!({
                "base_sample_rate":rate,"algorithm_version":if rate == 8000 {1} else {2},"strength":0.5
            });
            let response =
                e.handle(json!({"op":"project_apply","mode":"replace","project":invalid}));
            let expected = if rate == 8000 {
                code
            } else {
                "invalid_vocal_algorithm_version"
            };
            assert_eq!(response["error_code"], expected, "{response}");
            assert_eq!(project::dump(e.project().unwrap()), project);
            assert_eq!(e.history.groups(), history);
            assert_eq!(fs::read(file).unwrap(), bytes);
        }
    }

    #[test]
    fn vocal_patch_actions_validate_atomically_and_support_undo_redo() {
        let (_dir, mut e, path) = setup("2.0");
        let region = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice"}),
        );
        let patch = |revision, patch| vocal_patch_request(&region, revision, patch);
        let set = ok(
            &mut e,
            patch(
                1,
                json!({"op":"set","scale_root":2,"scale_mode":"minor",
            "strength":0.6,"stability":0.1,"vibrato_preserve":0.9,
            "note_overrides":[{"start_frame":100,"end_frame":4000,"gain_db":3}]}),
            ),
        );
        assert_eq!(set["revision"], 2);
        assert_eq!(set["undo_track_id"], region["track_id"]);
        assert_eq!(set["vocal_edit"]["base_sample_rate"], 24000);
        assert_eq!(set["vocal_edit"]["scale_mode"], "minor");
        let upsert = ok(
            &mut e,
            patch(
                2,
                json!({"op":"set","scale_root":null,
            "note_overrides":[{"start_frame":100,"end_frame":4000,"pitch_shift_cents":150}]}),
            ),
        );
        assert!(upsert["vocal_edit"].get("scale_root").is_none());
        assert_eq!(
            upsert["vocal_edit"]["note_overrides"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            upsert["vocal_edit"]["note_overrides"][0]["pitch_shift_cents"],
            150.0
        );
        let warp = ok(
            &mut e,
            patch(
                3,
                json!({"op":"warp","warp_anchors":[
            {"src_frame":0,"dst_frame":0},{"src_frame":3000,"dst_frame":4500},
            {"src_frame":6000,"dst_frame":6000}]}),
            ),
        );
        let mut split = edit("apply", "trk-1", 4);
        split["steps"] = json!([{"op":"vocal_patch","track_id":"trk-1","expected_revision":4,
            "region_id":region["region_id"],"patch":{"op":"split","split_frames":[2000,1000]}}]);
        let split = ok(&mut e, split)["steps"][0]["vocal_edit"].clone();
        assert_eq!(split["split_frames"], json!([1000, 2000]));
        assert_eq!(split["note_overrides"][0]["end_frame"], 1000);
        assert_eq!(split["note_overrides"][1]["start_frame"], 1000);
        assert_eq!(split["note_overrides"][2]["start_frame"], 2000);
        assert_eq!(split["warp_anchors"], warp["vocal_edit"]["warp_anchors"]);
        let merged = ok(
            &mut e,
            patch(
                5,
                json!({"op":"merge","merge_ranges":[
            {"start_frame":800,"end_frame":1500}]}),
            ),
        )["vocal_edit"]
            .clone();
        assert_eq!(merged["split_frames"], json!([2000]));
        assert_eq!(merged["note_overrides"], split["note_overrides"]);

        let file = e.session.as_ref().unwrap().dir.join("project.mproj.json");
        let bytes = fs::read(&file).unwrap();
        for (invalid, code) in [
            (
                json!({"op":"warp","warp_anchors":[{"src_frame":0,"dst_frame":0},
                {"src_frame":10,"dst_frame":100},{"src_frame":6000,"dst_frame":6000}]}),
                "invalid_vocal_warp",
            ),
            (
                json!({"op":"split","split_frames":[6000]}),
                "invalid_vocal_split",
            ),
            (
                json!({"op":"merge","merge_ranges":[{"start_frame":1000,"end_frame":2200}]}),
                "invalid_vocal_merge",
            ),
            (
                json!({"op":"set","note_overrides":[{"start_frame":900,"end_frame":1100}]}),
                "invalid_vocal_note_override",
            ),
            (
                json!({"op":"set","note_overrides":[{"start_frame":5000,"end_frame":6100}]}),
                "invalid_vocal_note_override",
            ),
        ] {
            assert_eq!(e.handle(patch(6, invalid))["error_code"], code);
            assert_eq!(fs::read(&file).unwrap(), bytes);
        }
        let reset = ok(
            &mut e,
            patch(
                6,
                json!({"op":"reset","scope":"note_range",
            "note_range":{"start_frame":1000,"end_frame":2000}}),
            ),
        );
        assert_eq!(
            reset["vocal_edit"]["note_overrides"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let reset = ok(
            &mut e,
            patch(
                7,
                json!({"op":"set","remove_note_overrides":[
            {"start_frame":100,"end_frame":1000},{"start_frame":2000,"end_frame":4000}]}),
            ),
        );
        assert!(reset["vocal_edit"].get("note_overrides").is_none());
        let cleared = ok(&mut e, patch(8, json!({"op":"reset"})));
        assert!(cleared["vocal_edit"].is_null());
        ok(&mut e, edit("undo", "trk-1", 9));
        assert_eq!(
            json!(e.project().unwrap().tracks[0].audio_regions[0].vocal_edit),
            reset["vocal_edit"]
        );
        ok(&mut e, edit("redo", "trk-1", 10));
        assert!(e.project().unwrap().tracks[0].audio_regions[0]
            .vocal_edit
            .is_none());
        let identity = ok(
            &mut e,
            patch(
                11,
                json!({"op":"warp","warp_anchors":[
            {"src_frame":0,"dst_frame":0},{"src_frame":6000,"dst_frame":6000}]}),
            ),
        );
        assert!(identity["vocal_edit"].is_null());
    }

    #[test]
    fn vocal_patch_rejects_schema_one_at_both_entry_points() {
        let (_dir, mut e, path) = setup("1.0");
        let region = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice"}),
        );
        let direct = vocal_patch_request(&region, 1, json!({"op":"reset","scope":"all"}));
        assert_eq!(
            e.handle(direct)["error_code"],
            "vocal_edit_requires_schema_2"
        );
        let mut apply = edit("apply", "trk-1", 1);
        apply["steps"] =
            json!([{"op":"vocal_patch","region_id":region["region_id"],"patch":{"op":"reset"}}]);
        assert_eq!(
            e.handle(apply)["error_code"],
            "vocal_edit_requires_schema_2"
        );
        assert_eq!(e.project().unwrap().revision, 1);
    }

    #[test]
    fn audio_clips_keep_vocal_native_frames_through_edits_and_sample_rate_changes() {
        let (_dir, mut e, path) = setup("2.0");
        let region = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice",
            "position_samples":100,"source_offset_samples":600}),
        );
        let id = &region["region_id"];
        ok(
            &mut e,
            vocal_patch_request(
                &region,
                1,
                json!({"op":"set","note_overrides":[
            {"start_frame":100,"end_frame":4000,"target_midi":61}]}),
            ),
        );
        let mut warp = edit("apply", "trk-1", 2);
        warp["steps"] = json!([{"op":"vocal_patch","region_id":id,"patch":{"op":"warp","warp_anchors":[
            {"src_frame":0,"dst_frame":0},{"src_frame":3000,"dst_frame":4500},
            {"src_frame":6000,"dst_frame":6000}]}}]);
        ok(&mut e, warp);
        let original = e.project().unwrap().tracks[0].audio_regions[0]
            .vocal_edit
            .clone();
        let mut crop_move = edit("apply", "trk-1", 3);
        crop_move["steps"] = json!([
            {"op":"audio_crop","region_id":id,"start_sample":200,"length_samples":10000},
            {"op":"audio_move","region_id":id,"position_samples":1000}
        ]);
        ok(&mut e, crop_move);
        assert_eq!(
            e.project().unwrap().tracks[0].audio_regions[0].vocal_edit,
            original
        );

        let right = ok(
            &mut e,
            json!({"op":"audio_split","track_id":"trk-1","region_id":id,"position_samples":6300}),
        );
        let right_id = &right["region_id"];
        {
            let regions = &e.project().unwrap().tracks[0].audio_regions;
            let left = regions[0].vocal_edit.as_ref().unwrap();
            let right = regions[1].vocal_edit.as_ref().unwrap();
            assert_eq!(left.warp_anchors, right.warp_anchors);
            assert_eq!(left.warp_anchors[1].src_frame, 2000);
            assert_eq!(left.warp_anchors[1].dst_frame, 3000);
            assert_eq!(left.note_overrides[0].end_frame, 2000);
            assert_eq!(right.note_overrides[0].start_frame, 2000);
            assert_eq!(regions[1].offset_samples, 6000);
        }
        ok(
            &mut e,
            json!({"op":"audio_copy","track_id":"trk-1","region_id":right_id,"position_samples":12000}),
        );
        ok(
            &mut e,
            json!({"op":"audio_crop","track_id":"trk-1","region_id":right_id,
            "start_samples":6320,"length_samples":2000}),
        );
        ok(
            &mut e,
            json!({"op":"audio_move","track_id":"trk-1","region_id":right_id,"position_samples":6400}),
        );
        let mut second = edit("apply", "trk-1", 8);
        second["steps"] = json!([
            {"op":"audio_copy","region_id":id,"position_samples":18000},
            {"op":"audio_split","region_id":id,"position_samples":3300}
        ]);
        ok(&mut e, second);

        let previous = e.project().unwrap().tracks[0].audio_regions.clone();
        assert_eq!(previous[1].vocal_edit, previous[2].vocal_edit);
        assert!(previous[3].vocal_edit.is_some());
        assert_eq!(
            previous[4].vocal_edit.as_ref().unwrap().note_overrides[0].start_frame,
            1000
        );
        ok(&mut e, json!({"op":"timeline_set","sample_rate":96000}));
        let project = e.project().unwrap();
        assert_eq!(project.sample_rate, 96000);
        for (after, before) in project.tracks[0].audio_regions.iter().zip(&previous) {
            assert_eq!(after.vocal_edit, before.vocal_edit);
            assert_eq!(after.offset_samples, before.offset_samples * 2);
            assert_eq!(after.length_samples, before.length_samples * 2);
        }
        ok(
            &mut e,
            json!({"op":"project_apply","mode":"merge","project":{"sample_rate":48000}}),
        );
        let dump = project::dump(e.project().unwrap());
        assert_eq!(e.project().unwrap().sample_rate, 48000);
        for (after, before) in e.project().unwrap().tracks[0]
            .audio_regions
            .iter()
            .zip(&previous)
        {
            assert_eq!(after.vocal_edit, before.vocal_edit);
            assert_eq!(after.position_samples, before.position_samples);
            assert_eq!(after.offset_samples, before.offset_samples);
        }
        let file = e.session.as_ref().unwrap().dir.join("project.mproj.json");
        let before = fs::read(&file).unwrap();
        let mut invalid = dump.clone();
        invalid["tracks"][0]["audio_regions"][0]["vocal_edit"]["base_sample_rate"] = json!(48000);
        for mode in ["merge", "replace"] {
            assert_eq!(
                e.handle(json!({"op":"project_apply","mode":mode,"project":invalid}))["error_code"],
                "invalid_vocal_sample_rate"
            );
            assert_eq!(fs::read(&file).unwrap(), before);
        }
        assert_eq!(project::dump(e.project().unwrap()), dump);
    }

    #[test]
    fn audio_clips_reject_an_unrepresentable_vocal_split_atomically() {
        let (_dir, mut e, path) = setup("2.0");
        let region = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice"}),
        );
        ok(
            &mut e,
            vocal_patch_request(
                &region,
                1,
                json!({"op":"warp","warp_anchors":[
            {"src_frame":0,"dst_frame":0},{"src_frame":100,"dst_frame":400},
            {"src_frame":6000,"dst_frame":6000}]}),
            ),
        );
        let file = e.session.as_ref().unwrap().dir.join("project.mproj.json");
        let before = fs::read(&file).unwrap();
        let mut split = json!({"op":"audio_split","track_id":"trk-1","region_id":region["region_id"],"position_samples":2});
        assert_eq!(e.handle(split.clone())["error_code"], "invalid_vocal_warp");
        split.as_object_mut().unwrap().remove("track_id");
        let mut apply = edit("apply", "trk-1", 2);
        apply["steps"] = json!([split]);
        assert_eq!(e.handle(apply)["error_code"], "invalid_vocal_warp");
        assert_eq!(fs::read(&file).unwrap(), before);
        assert_eq!(e.project().unwrap().tracks[0].audio_regions.len(), 1);
        assert_eq!(e.project().unwrap().revision, 2);
    }

    #[test]
    fn audio_envelope_updates_one_region_and_rejects_invalid_patches() {
        let (_dir, mut e, path) = setup("2.0");
        let imported = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice"}),
        );
        let mut q = edit("audio_envelope", "trk-1", 1);
        q["region_id"] = imported["region_id"].clone();
        q["gain_db"] = json!(-6.5);
        q["fade_in_samples"] = json!(600);
        q["fade_out_samples"] = json!(400);
        let out = ok(&mut e, q.clone());
        assert_eq!(out["revision"], 2);
        assert_eq!(out["undo_track_id"], "trk-1");
        let region = &out["regions"][0];
        assert_eq!(region["gain_db"], -6.5);
        assert_eq!(region["fade_in_samples"], 600);
        assert_eq!(region["fade_out_samples"], 400);

        let mut patch = edit("audio_envelope", "trk-1", 2);
        patch["region_id"] = q["region_id"].clone();
        patch["fade_out_samples"] = json!(0);
        let cleared = ok(&mut e, patch.clone());
        assert_eq!(cleared["regions"][0]["gain_db"], -6.5);
        assert_eq!(cleared["regions"][0]["fade_in_samples"], 600);
        assert!(cleared["regions"][0].get("fade_out_samples").is_none());

        let before = json!(e.project().unwrap());
        let cursor = e.history.cursor();
        patch["expected_revision"] = json!(3);
        for (field, value, code) in [
            (
                "fade_out_samples",
                imported["length_samples"].clone(),
                "invalid_audio_fade",
            ),
            ("fade_out_samples", json!(0.5), "invalid_audio_fade"),
            ("gain_db", json!(24.1), "invalid_gain_db"),
            ("gain_db", json!("NaN"), "invalid_gain_db"),
        ] {
            let mut invalid = patch.clone();
            invalid[field] = value;
            assert_eq!(e.handle(invalid)["error_code"], code);
        }
        assert_eq!(json!(e.project().unwrap()), before);
        assert_eq!(e.history.cursor(), cursor);

        let discover = ok(&mut e, json!({"op":"discover"}));
        let audio = discover["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|cap| cap["capability_id"] == "engine.audio.import")
            .unwrap();
        assert_eq!(audio["audio_envelope_v1"], true);
        assert_eq!(audio["audio_stream_v1"], true);
    }

    #[test]
    fn audio_envelope_crossfade_validates_and_undoes_as_one_edit() {
        let (_dir, mut e, path) = setup("2.0");
        let left = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice",
            "fade_in_samples":1024,"fade_out_samples":10}),
        );
        let length = left["length_samples"].as_u64().unwrap();
        let right = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_id":"trk-1",
            "position_samples":length-600,"fade_in_samples":20,"fade_out_samples":1024}),
        );
        let distant = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_id":"trk-1",
            "position_samples":length*2}),
        );
        let foreign = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Other",
            "position_samples":length-600}),
        );
        let before = json!(e.project().unwrap())["tracks"].clone();
        let cursor = e.history.cursor();
        let mut q = edit("audio_envelope", "trk-1", 4);
        q["crossfade"] =
            json!({"left_region_id":left["region_id"],"right_region_id":right["region_id"]});
        let mut wrong_length = q.clone();
        wrong_length["crossfade"]["length_samples"] = json!(599);
        assert_eq!(
            e.handle(wrong_length)["error_code"],
            "invalid_audio_crossfade"
        );
        for (id, code) in [
            (&left["region_id"], "invalid_audio_crossfade"),
            (&distant["region_id"], "invalid_audio_crossfade"),
            (&foreign["region_id"], "region_missing"),
        ] {
            let mut invalid = q.clone();
            invalid["crossfade"]["right_region_id"] = id.clone();
            assert_eq!(e.handle(invalid)["error_code"], code);
        }
        // A valid overlap can still exceed the space available beside either fade.
        let mut invalid = edit("apply", "trk-1", 4);
        let mut fade = q.clone();
        fade["op"] = json!("audio_envelope");
        invalid["steps"] = json!([
            {"op":"audio_envelope","region_id":right["region_id"],"fade_out_samples":length-500},
            fade,
        ]);
        assert_eq!(e.handle(invalid)["error_code"], "invalid_audio_fade");
        assert_eq!(json!(e.project().unwrap())["tracks"], before);
        assert_eq!(e.history.cursor(), cursor);

        let result = ok(&mut e, q);
        assert_eq!(result["revision"], 5);
        assert_eq!(result["regions"][0]["fade_out_samples"], 600);
        assert_eq!(result["regions"][1]["fade_in_samples"], 600);
        let after = json!(e.project().unwrap())["tracks"].clone();
        ok(&mut e, edit("undo", "trk-1", 5));
        assert_eq!(json!(e.project().unwrap())["tracks"], before);
        ok(&mut e, edit("redo", "trk-1", 6));
        assert_eq!(json!(e.project().unwrap())["tracks"], after);
    }

    #[test]
    fn audio_envelope_action_rejects_schema_1_even_when_clearing_values() {
        let (_dir, mut e, path) = setup("1.0");
        let r = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice"}),
        );
        let mut q = edit("audio_envelope", "trk-1", 1);
        q["region_id"] = r["region_id"].clone();
        q["gain_db"] = json!(0);
        assert_eq!(
            e.handle(q)["error_code"],
            "audio_envelope_requires_schema_2"
        );
        assert_eq!(e.project().unwrap().revision, 1);
    }

    #[test]
    fn top_level_audio_crop_clamps_and_persists_fades() {
        let (_dir, mut e, path) = setup("2.0");
        let imported = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice",
                "fade_in_samples":600,"fade_out_samples":400}),
        );
        let cropped = ok(
            &mut e,
            json!({"op":"audio_crop","track_id":"trk-1","region_id":imported["region_id"],
                "start_samples":100,"length_samples":800}),
        );
        let disk = Session::read(&e.session.as_ref().unwrap().dir).unwrap();
        for region in [cropped, disk.tracks[0].audio_regions[0].public()] {
            assert_eq!(region["length_samples"], 800);
            assert_eq!(region["fade_in_samples"], 480);
            assert_eq!(region["fade_out_samples"], 320);
        }
    }

    #[test]
    fn audio_clips_trim_slip_split_copy_and_move_preserve_envelopes() {
        let (_dir, mut e, path) = setup("2.0");
        let r = ok(
            &mut e,
            json!({"op":"audio_import","path":path,"track_name":"Voice",
            "position_samples":100,"gain_db":6,"fade_in_samples":600,"fade_out_samples":400}),
        );
        let id = &r["region_id"];
        let slip_offset = r["length_samples"].as_u64().unwrap() - 800;
        let mut crop = edit("apply", "trk-1", 1);
        crop["steps"] = json!([
            {"op":"audio_crop","region_id":id,"start_sample":300,"length_samples":800},
            {"op":"audio_crop","region_id":id,"source_offset_samples":slip_offset},
        ]);
        let cropped = ok(&mut e, crop);
        let trimmed = &cropped["steps"][0];
        let slipped = &cropped["steps"][1];
        assert_eq!(trimmed["offset_samples"], 200);
        assert_eq!(slipped["offset_samples"], slip_offset);
        for r in [trimmed, slipped] {
            assert_eq!(r["position_samples"], 300);
            assert_eq!(r["length_samples"], 800);
            assert_eq!(r["gain_db"], 6.0);
            assert_eq!(r["fade_in_samples"], 480);
            assert_eq!(r["fade_out_samples"], 320);
        }
        let mut invalid = edit("apply", "trk-1", 2);
        invalid["steps"] = json!([
            {"op":"audio_crop","region_id":id,"source_offset_samples":slip_offset+1},
        ]);
        assert_eq!(e.handle(invalid)["error_code"], "invalid_audio_crop");

        let mut split = edit("apply", "trk-1", 2);
        split["steps"] = json!([{"op":"audio_split","region_id":id,"position_samples":700}]);
        let right = ok(&mut e, split)["steps"][0].clone();
        let mut change = edit("apply", "trk-1", 3);
        change["steps"] = json!([
            {"op":"audio_copy","region_id":right["region_id"],"position_samples":1600},
            {"op":"audio_move","region_id":id,"position_samples":0},
            {"op":"audio_place","region_id":right["region_id"],"length_samples":200},
        ]);
        let result = ok(&mut e, change);
        let copy = &result["steps"][0];
        let left = &result["steps"][1];
        let placed = &result["steps"][2];
        assert_eq!(left["position_samples"], 0);
        assert_eq!(left["fade_in_samples"], 400);
        assert!(left.get("fade_out_samples").is_none());
        assert_eq!(placed["fade_out_samples"], 200);
        assert_eq!(copy["offset_samples"], slip_offset + 400);
        assert_eq!(copy["fade_out_samples"], 320);
        for r in [&right, copy, placed] {
            assert!(r.get("fade_in_samples").is_none());
        }
        for r in [left, &right, copy, placed] {
            assert_eq!(r["gain_db"], 6.0);
        }
    }

    #[test]
    fn audio_import_undo_redo_keeps_order_media_and_high_water_marks() {
        let (_dir, mut e, path) = setup("2.0");
        let bytes = fs::read(&path).unwrap();
        ok(
            &mut e,
            json!({"op":"project_apply","project":{"tracks":[
                {"track_id":"z"},{"track_id":"a","kind":"audio","automation":[
                    {"parameter":"gain_db","points":[{"beat":0,"value":-2.0}]}
                ]},{"track_id":"m"}
            ]}}),
        );
        let original = project::dump(e.project().unwrap());
        let q = json!({"op":"audio_import","track_id":"a","path":path,"gain_db":-3,
            "fade_in_samples":8000,"fade_out_samples":4000});
        let imported = ok(&mut e, q);
        assert_eq!(imported["revision"], 2);
        assert_eq!(imported["undo_track_id"], "a");
        assert_eq!(imported["length_samples"], 12000);
        assert_eq!(imported["region_id"], "region-1");
        let first = project::dump(e.project().unwrap());
        assert_eq!(first["minimum_app_version"], "0.3.0");
        assert_eq!(first["tracks"][1]["audio_regions"][0]["gain_db"], -3.0);
        let disk = Session::read(&e.session.as_ref().unwrap().dir).unwrap();
        assert_eq!(project::dump(&disk), first);
        let mut legacy = first.clone();
        legacy["schema_version"] = json!("1.0");
        let merge = json!({"op":"project_apply","mode":"merge","project":legacy});
        assert_eq!(
            e.handle(merge)["error_code"],
            "audio_envelope_requires_schema_2"
        );
        assert_eq!(e.history.cursor()["undo_track_only"], true);
        let side = &e.history.undo.last().unwrap().after;
        assert!(side.tracks[0].1.as_ref().unwrap().automation.is_empty());
        ok(&mut e, edit("undo", "a", 2));
        assert_eq!(project::dump(e.project().unwrap()), original);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        ok(&mut e, edit("redo", "a", 3));
        assert_eq!(project::dump(e.project().unwrap()), first);

        let q = json!({"op":"audio_import","track_name":"Take","path":path,"long_media":true});
        let added = ok(&mut e, q.clone());
        assert_eq!(added["undo_track_id"], "trk-1");
        assert_eq!(added["track_id"], "trk-1");
        assert_eq!(added["region_id"], "region-2");
        let second = project::dump(e.project().unwrap());
        let history = ok(&mut e, json!({"op":"session_summary"}))["edit_history"].clone();
        assert_eq!(history["undo"], "trk-1");
        assert_eq!(history["undo_track_only"], false);
        ok(&mut e, edit("undo", "trk-1", 5));
        assert_eq!(project::dump(e.project().unwrap()), first);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(e.history.cursor()["redo"], "trk-1");
        ok(&mut e, edit("redo", "trk-1", 6));
        assert_eq!(project::dump(e.project().unwrap()), second);
        ok(&mut e, edit("undo", "trk-1", 7));
        let disk = Session::read(&e.session.as_ref().unwrap().dir).unwrap();
        assert_eq!((disk.next_track_seq, disk.next_region_seq), (2, 3));
        let branch = ok(&mut e, q);
        assert_eq!(branch["track_id"], "trk-2");
        assert_eq!(branch["region_id"], "region-3");
        assert!(e.history.cursor()["redo"].is_null());
        assert_eq!(fs::read(path).unwrap(), bytes);
    }

    #[test]
    fn audio_import_undo_checks_automation_and_replay_does_not_reimport() {
        let (_dir, mut e, path) = setup("2.0");
        ok(
            &mut e,
            json!({"op":"project_apply","project":{"tracks":[{"track_id":"a","kind":"audio"}]}}),
        );
        let import = json!({"op":"audio_import","track_id":"a","path":path,"request_id":"take"});
        let result = ok(&mut e, import.clone());
        ok(
            &mut e,
            json!({"op":"project_apply","mode":"merge","project":{"tracks":[
                {"track_id":"a","automation":[{"parameter":"gain_db","points":[{"beat":0,"value":-1}]}]}
            ]}}),
        );
        assert_eq!(
            e.handle(edit("undo", "a", 3))["error_code"],
            "edit_conflict"
        );
        assert_eq!(ok(&mut e, import), result);
        assert_eq!(e.history.undo.len(), 1);
        assert_eq!(e.project().unwrap().revision, 3);
    }

    #[test]
    fn audio_envelope_schema_1_rejects_load_merge_replace_restore_and_commands() {
        let (dir, mut e, path) = setup("1.0");
        let import = json!({"op":"audio_import","track_name":"Voice","path":path});
        ok(&mut e, import.clone());
        let root = e.session.as_ref().unwrap().dir.clone();
        let id = "0123456789abcdef0123456789abcdef";
        let checkpoint = root.join(format!(".checkpoint-{id}.json"));
        let original = json!(e.project().unwrap());
        Session::read(&root).unwrap();
        let file = dir.path().join("project.mproj.json");
        let code = "audio_envelope_requires_schema_2";
        for (key, value) in ["gain_db", "fade_in_samples", "fade_out_samples"]
            .into_iter()
            .flat_map(|key| [json!(1), json!(0), json!(0.0)].map(|value| (key, value)))
        {
            let mut raw = original.clone();
            raw["tracks"][0]["audio_regions"][0][key] = value.clone();
            state::atomic_json(&file, &raw).unwrap();
            assert_eq!(Session::read(dir.path()).unwrap_err(), code);
            assert_eq!(
                project::load(&file, &mut Catalog::new().unwrap()).unwrap_err(),
                code
            );
            state::atomic_json(&checkpoint, &raw).unwrap();
            let restore = json!({"op":"project_checkpoint_restore","snapshot_id":id});
            assert_eq!(e.handle(restore)["error_code"], code);
            for mode in ["merge", "replace"] {
                let q = json!({"op":"project_apply","mode":mode,"project":raw});
                assert_eq!(e.handle(q)["error_code"], code);
            }
            let mut modern = raw.clone();
            modern["schema_version"] = json!("2.0");
            let q = json!({"op":"project_apply","mode":"merge","project":modern});
            assert_eq!(e.handle(q)["error_code"], code);
            let mut q = import.clone();
            q[key] = value.clone();
            assert_eq!(e.handle(q)["error_code"], code);
            let mut step = json!({"op":"audio_move","region_id":"region-1","track_id":"trk-1","position_samples":1});
            step[key] = value;
            assert_eq!(e.handle(step.clone())["error_code"], code);
            step["op"] = json!("audio_place");
            let mut q = edit("apply", "trk-1", 1);
            q["steps"] = json!([step]);
            assert_eq!(e.handle(q)["error_code"], code);
            assert_eq!(json!(e.project().unwrap()), original);
        }
    }

    #[test]
    fn audio_envelope_schema_2_accepts_explicit_zero_fields() {
        let (_dir, mut e, path) = setup("2.0");
        ok(
            &mut e,
            json!({"op":"audio_import","track_name":"Voice","path":path}),
        );
        let root = e.session.as_ref().unwrap().dir.clone();
        let mut raw = json!(Session::read(&root).unwrap());
        let region = &mut raw["tracks"][0]["audio_regions"][0];
        region["gain_db"] = json!(0.0);
        region["fade_in_samples"] = json!(0);
        region["fade_out_samples"] = json!(0);
        state::atomic_json(&root.join("project.mproj.json"), &raw).unwrap();
        Session::read(&root).unwrap();
        for mode in ["merge", "replace"] {
            ok(
                &mut e,
                json!({"op":"project_apply","mode":mode,"project":raw}),
            );
        }
    }

    #[test]
    fn audio_envelope_schema_1_rejects_undo_and_redo_after_replace() {
        for action in ["undo", "redo"] {
            let (_dir, mut e, path) = setup("2.0");
            ok(
                &mut e,
                json!({"op":"audio_import","track_name":"V","path":path,"gain_db":3}),
            );
            if action == "undo" {
                let mut q = edit("apply", "trk-1", 1);
                q["steps"] = json!([{"op":"audio_delete","region_id":"region-1"}]);
                ok(&mut e, q);
            } else {
                ok(&mut e, edit("undo", "trk-1", 1));
            }
            let mut legacy = project::dump(e.project().unwrap());
            legacy["schema_version"] = json!("1.0");
            ok(
                &mut e,
                json!({"op":"project_apply","mode":"replace","project":legacy}),
            );
            let cursor = e.history.cursor();
            let response = e.handle(edit(action, "trk-1", 3));
            assert_eq!(response["error_code"], "audio_envelope_requires_schema_2");
            assert_eq!(e.history.cursor(), cursor);
            assert_eq!(e.project().unwrap().revision, 3);
        }
    }

    #[test]
    fn audio_import_undo_budgets_8_mib_each_side_and_16_mib_disk_before_writing() {
        let (_dir, mut e, path) = setup("2.0");
        let import = json!({"op":"audio_import","path":path,"track_name":"Take"});
        ok(&mut e, import.clone());
        ok(&mut e, edit("undo", "trk-1", 1));
        let cursor = e.history.cursor();
        let file = e.session.as_ref().unwrap().dir.join("project.mproj.json");
        let original = fs::read(&file).unwrap();

        let mut too_large = import.clone();
        too_large["track_name"] = Value::String("x".repeat(8 << 20));
        assert_eq!(e.handle(too_large)["error_code"], "json_budget_exceeded");
        assert_eq!(fs::read(&file).unwrap(), original);
        assert_eq!(e.history.cursor(), cursor);

        // Fill the existing project to exactly the pretty JSON limit. The
        // import snapshots are small, but even a single new region cannot fit.
        let s = e.session.as_mut().unwrap();
        s.project.name.clear();
        let bytes = serde_json::to_vec_pretty(&s.project).unwrap().len();
        s.project.name = "x".repeat((16 << 20) - bytes);
        s.write(&s.project).unwrap();
        let digest = state::hash(&fs::read(&file).unwrap());
        assert_eq!(e.handle(import)["error_code"], "json_budget_exceeded");
        assert_eq!(state::hash(&fs::read(&file).unwrap()), digest);
        assert_eq!(e.history.cursor(), cursor);
        assert_eq!(e.project().unwrap().revision, 2);

        // Independently exercise the before-side limit.
        let mut before = project::empty();
        before
            .tracks
            .push(Track::new("a".into(), "x".repeat(8 << 20), "audio".into()));
        let mut after = project::empty();
        after
            .tracks
            .push(Track::new("a".into(), "A".into(), "audio".into()));
        assert_eq!(
            Entry::audio_import("a", &before, &after).err().unwrap(),
            "json_budget_exceeded"
        );
    }

    #[test]
    fn audio_import_undo_evicts_oldest_groups_at_32_mib_or_64_entries() {
        for (count, padding, name_size) in [(64, 1, 1), (3, 5 << 20, 2 << 20)] {
            let (_dir, mut e, path) = setup("2.0");
            let mut p = project::empty();
            p.name = "p".repeat(padding);
            for i in 0..count {
                let entry = Entry::group(format!("g{i}"), &p, &p, json!({"track_ids":[]})).unwrap();
                e.history.record(entry);
            }
            let groups = e.history.groups();
            assert_eq!(groups["undo_group_ids"].as_array().unwrap().len(), count);
            let q = json!({"op":"audio_import","path":path,"track_name":"x".repeat(name_size)});
            state::RENAME_FAILURE.set(true);
            assert_eq!(e.handle(q.clone())["error_code"], "atomic_rename_failed");
            assert_eq!(e.history.groups(), groups);
            let response = e.handle(q);
            assert_eq!(response["status"], "succeeded");
            let retained = &groups["undo_group_ids"].as_array().unwrap()[1..];
            assert_eq!(
                response["history_groups"]["undo_group_ids"],
                json!(retained)
            );
            assert_eq!(response["history_groups"]["redo_group_ids"], json!([]));
            assert_eq!(e.history.undo.len(), count);
            assert!(e.history.undo.iter().map(|entry| entry.size).sum::<usize>() <= 32 << 20);
        }
    }
}
