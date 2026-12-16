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
    // A successful edit replaces the redo branch. Count only the retained undo stack.
    fn would_exceed(&self, entry: &Entry) -> bool {
        self.undo.len() >= MAX_HISTORY_ENTRIES
            || self.undo.iter().map(|e| e.size).sum::<usize>() + entry.size > MAX_HISTORY_BYTES
    }
    fn record(&mut self, entry: Entry) {
        self.redo.clear();
        // Desktop gestures evict old entries. Explicit merges preflight this limit.
        while self.would_exceed(&entry) {
            self.undo.remove(0);
        }
        self.undo.push(entry);
    }

    pub(super) fn cursor(&self) -> Value {
        let undo = self.undo.last();
        let redo = self.redo.last();
        json!({
            "undo": undo.map(|entry| &entry.track),
            "redo": redo.map(|entry| &entry.track),
            "undo_track_only": undo.is_some_and(Entry::track_only),
            "redo_track_only": redo.is_some_and(Entry::track_only),
        })
    }
}
struct Entry {
    track: String,
    before: Snapshot,
    after: Snapshot,
    size: usize,
}
impl Entry {
    fn new(track: String, before: Snapshot, after: Snapshot) -> Res<Self> {
        let size = state::bounded_json(&before, false, MAX_SNAPSHOT_BYTES)?.len()
            + state::bounded_json(&after, false, MAX_SNAPSHOT_BYTES)?.len();
        Ok(Self {
            track,
            before,
            after,
            size,
        })
    }

    fn track_only(&self) -> bool {
        self.before.buses.is_none() && self.before.order.is_none() && self.before.tracks.len() == 1
    }
}
#[derive(Clone, serde::Serialize)]
struct Snapshot {
    tracks: Vec<(String, Option<Track>)>,
    order: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timeline: Option<Timeline>,
    #[serde(skip_serializing_if = "Option::is_none")]
    buses: Option<(Master, Option<Value>)>,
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
    }
}
impl Snapshot {
    fn restore(self, p: &mut Project) {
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
        let old = &self.session.as_ref().ok_or("NO_SESSION")?.project;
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
        let entry = if let Some(ids) = added {
            // Capture order even for one added track. The cursor can be absent on redo.
            let timeline = input.get("timeline");
            let before = capture(&old.tracks, &ids, true, timeline.map(|_| &old.timeline));
            let after = capture(&work.tracks, &ids, true, timeline.map(|_| &work.timeline));
            let entry = Entry::new(ids[0].clone(), before, after)?;
            if self.history.would_exceed(&entry) {
                return err("history_budget_exceeded");
            }
            Some(entry)
        } else {
            None
        };
        let count = work.tracks.len();
        self.commit(work)?;
        if let Some(entry) = entry {
            self.history.record(entry);
        }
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
            if !q["txn_id"].is_null() || !q["candidate_revision"].is_null() {
                return err("candidate_unavailable");
            }
            if q.get("engine_revision").is_some() && q["engine_revision"] != expected {
                return err("stale_expected_revision");
            }
            let patch = q.get("payload").ok_or("invalid_mix")?;
            let old = self.project()?;
            let mut work = old.clone();
            let mut out = project::composite(&mut work, patch)?;
            let ids: Vec<_> = out["tracks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v["track_id"].as_str().unwrap().to_owned())
                .collect();
            let anchor = ids.first().cloned().unwrap_or_else(|| "master".into());
            let snapshot = |p: &Project| {
                let mut s = capture(&p.tracks, &ids, false, None);
                // Even a single fader can drive another track's detector or
                // change solo audibility. Never advertise a mix as track-only.
                s.buses = Some((p.master.clone(), p.mix_buses.clone()));
                s
            };
            let entry = Entry::new(anchor.clone(), snapshot(old), snapshot(&work))?;
            if self.history.would_exceed(&entry) {
                return err("history_budget_exceeded");
            }
            self.commit(work)?;
            self.history.record(entry);
            out["revision"] = json!(expected + 1);
            out["undo_track_id"] = json!(anchor);
            return Ok(out);
        }
        let id = string(q, "track_id")?.to_owned();
        match string(q, "action")? {
            "apply" => {
                let steps = q["steps"]
                    .as_array()
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .ok_or("invalid_steps")?;
                let mut entry = None;
                let result = self.mutate(|p| {
                    let (results, captured) = apply_steps(p, &id, steps)?;
                    entry = Some(captured);
                    Ok(json!({"revision":expected+1,"steps":results}))
                })?;
                self.history.record(entry.unwrap());
                Ok(result)
            }
            action @ ("undo" | "redo") => {
                let undo = action == "undo";
                let stack = if undo {
                    &self.history.undo
                } else {
                    &self.history.redo
                };
                let entry = stack.last().ok_or("history_empty")?;
                if entry.track != id {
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
                if serde_json::to_value(current).unwrap()
                    != serde_json::to_value(expected_state).unwrap()
                {
                    return err("edit_conflict");
                }
                let target = target.clone();
                let result = self.mutate(|p| {
                    target.restore(p);
                    Ok(json!({"revision":expected+1}))
                })?;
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
