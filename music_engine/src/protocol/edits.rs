//! In-memory undo history is bounded and belongs to one open session.
use super::*;
use crate::model::clips::gesture;
#[derive(Default)]
pub struct History {
    undo: Vec<Entry>,
    redo: Vec<Entry>,
}
impl History {
    pub(super) fn cursor(&self) -> Value {
        json!({"undo": self.undo.last().map(|e| &e.track), "redo": self.redo.last().map(|e| &e.track)})
    }
}
struct Entry {
    track: String,
    before: Snapshot,
    after: Snapshot,
    size: usize,
}
#[derive(Clone, serde::Serialize)]
struct Snapshot {
    tracks: Vec<(String, Option<Track>)>,
    order: Option<Vec<String>>,
}
fn order(tracks: &[Track]) -> Vec<String> {
    tracks.iter().map(|t| t.track_id.clone()).collect()
}
fn capture(tracks: &[Track], ids: &[String], with_order: bool) -> Snapshot {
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
    }
}
impl Snapshot {
    fn restore(self, p: &mut Project) {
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
impl Engine {
    pub(super) fn desktop_edit(&mut self, q: &Value) -> Res<Value> {
        let expected = integer(q, "expected_revision", (1 << 53) - 1, "invalid_revision")?;
        if self.project()?.revision != expected {
            return err("stale_expected_revision");
        }
        let id = string(q, "track_id")?.to_owned();
        match string(q, "action")? {
            "apply" => {
                let steps = q["steps"]
                    .as_array()
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .ok_or("invalid_steps")?;
                self.project()?.track(&id)?;
                let mut entry = None;
                let result = self.mutate(|p| {
                    let original = p.tracks.clone();
                    let mut touched = vec![id.clone()];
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
                        let r = gesture(p, &id, &step)?;
                        for other in [
                            r["new_track_id"].as_str(),
                            step["destination_track_id"].as_str(),
                        ]
                        .into_iter()
                        .flatten()
                        {
                            if !touched.iter().any(|t| t == other) {
                                touched.push(other.to_owned());
                            }
                        }
                        results.push(r);
                    }
                    let reordered = order(&original) != order(&p.tracks);
                    let before = capture(&original, &touched, reordered);
                    let after = capture(&p.tracks, &touched, reordered);
                    let size = state::bounded_json(&before, false, 8 << 20)?.len()
                        + state::bounded_json(&after, false, 8 << 20)?.len();
                    entry = Some(Entry {
                        track: id.clone(),
                        before,
                        after,
                        size,
                    });
                    Ok(json!({"revision":expected+1,"steps":results}))
                })?;
                self.history.redo.clear();
                self.history.undo.push(entry.unwrap());
                while self.history.undo.len() > 64
                    || self.history.undo.iter().map(|e| e.size).sum::<usize>() > 32 << 20
                {
                    self.history.undo.remove(0);
                }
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
                let current = capture(
                    &self.project()?.tracks,
                    &ids,
                    expected_state.order.is_some(),
                );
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
