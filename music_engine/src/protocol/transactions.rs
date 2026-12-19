//! The stdio dispatcher owns the single writer. Only allowlisted operations can
//! enter the staged view. No session path, lock, or history stack is swapped.
use super::*;
mod preview;
pub(super) use preview::contains_preview;
pub use preview::PreviewHost;

#[derive(PartialEq)]
enum Phase {
    Active,
    Committing,
    Committed,
    Aborted,
    Uncertain,
}

pub(super) struct Transaction {
    id: String,
    phase: Phase,
    begin_signature: String,
    binding: Value,
    catalog: String,
    catalog_revision: u64,
    replay: ReplayCache,
    pub(super) previews: ReplayCache,
    pub(super) project: Project,
    pub(super) revision: u64,
}

fn signature(q: &Value) -> Res<String> {
    let mut payload = q.clone();
    payload
        .as_object_mut()
        .ok_or("invalid_request")?
        .remove("request_id");
    Ok(state::hash(&state::bounded_json(
        &payload,
        false,
        state::MAX_JSON_BYTES + 2048,
    )?))
}

fn binding(q: &Value) -> Res<Value> {
    for field in ["operation_id", "task_id", "session_generation"] {
        if !valid_id(&q[field]) {
            return err("invalid_transaction_binding");
        }
    }
    for (field, key) in [
        ("task_id", "MUSIC_TASK_ID"),
        ("session_generation", "MUSIC_SESSION_GENERATION"),
    ] {
        if std::env::var(key).is_ok_and(|v| q[field] != v) {
            return err("session_generation_mismatch");
        }
    }
    let rev = integer(q, "expected_revision", (1 << 53) - 1, "invalid_revision")?;
    if !q["engine_revision"].is_null() && q["engine_revision"] != rev {
        return err("stale_expected_revision");
    }
    let project = integer(q, "project_revision", (1 << 53) - 1, "invalid_revision")?;
    Ok(json!([q["task_id"], q["session_generation"], rev, project]))
}

fn allowed(q: &Value) -> bool {
    let op = q["op"].as_str().unwrap_or("");
    match op {
        "batch" => q["steps"].as_array().is_some_and(|steps| {
            steps
                .iter()
                .all(|s| s["txn_id"].is_null() && s["candidate_revision"].is_null() && allowed(s))
        }),
        "desktop_edit" => matches!(q["action"].as_str(), Some("apply" | "mix_composite")),
        "timeline_set"
        | "set_tempo"
        | "set_tempo_meter"
        | "tempo_set"
        | "track_create"
        | "create_track"
        | "track_rename"
        | "rename_track"
        | "track_delete"
        | "delete_track"
        | "clip_create"
        | "clip_place"
        | "midi_edit"
        | "midi_batch"
        | "midi_range_replace"
        | "sound_bind"
        | "bind_sound"
        | "instrument_bind"
        | "sound_preset_set"
        | "preset_set"
        | "instrument_preset_set"
        | "mix_set"
        | "audio_move"
        | "audio_crop"
        | "audio_delete"
        | "effect_attach"
        | "effect_set"
        | "effect_remove"
        | "project_apply" => true,
        _ => {
            read_op(op, q)
                && !matches!(
                    op,
                    "shutdown" | "preview_range_edit" | "sound_scan" | "sound_validate"
                )
        }
    }
}

fn conflict(kind: &str, bus: Option<&str>, tracks: &[&str]) -> String {
    let mut details = json!({"conflict_kind":kind, "locked_track_ids":tracks});
    if let Some(id) = bus {
        details["bus_id"] = json!(id);
    }
    format!("locked_scope|{}", json!({"details":details}))
}

pub(super) fn checked_scope(q: &Value, before: &Project, after: &Project) -> Res<Value> {
    let locks = match q.get("locked_tracks") {
        None => &[][..],
        Some(v) => v.as_array().ok_or("invalid_locks")?.as_slice(),
    };
    if locks.iter().any(|id| !valid_id(id)) {
        return err("locked_scope");
    }
    if locks.iter().any(|id| id == "all") {
        return Err(conflict("global_freeze", None, &[]));
    }
    // A title change has no track dependencies. Only a global freeze blocks it.
    let locked = |id: &str| locks.iter().any(|lock| lock == id);
    let mut ids = Vec::new();
    for (a, b) in [(before, after), (after, before)] {
        for t in &a.tracks {
            if !ids.contains(&t.track_id)
                && !b
                    .track(&t.track_id)
                    .is_ok_and(|other| json!(other) == json!(t))
            {
                ids.push(t.track_id.clone());
            }
        }
    }
    let timeline = json!(before.timeline) != json!(after.timeline);
    let buses = before.mix_buses != after.mix_buses;
    let master = json!(before.master) != json!(after.master)
        || before
            .mix_buses
            .as_ref()
            .and_then(|b| b["master"].get("gain_automation"))
            != after
                .mix_buses
                .as_ref()
                .and_then(|b| b["master"].get("gain_automation"));
    let order = before
        .tracks
        .iter()
        .map(|t| &t.track_id)
        .ne(after.tracks.iter().map(|t| &t.track_id));
    // Insertion/deletion alone need not affect other tracks. Detect moves
    // among surviving tracks even when another edit also changed their data.
    let reordered = order
        && before
            .tracks
            .iter()
            .map(|t| &t.track_id)
            .filter(|id| after.track(id).is_ok())
            .ne(after
                .tracks
                .iter()
                .map(|t| &t.track_id)
                .filter(|id| before.track(id).is_ok()));
    let solo_changed = before
        .tracks
        .iter()
        .filter(|t| t.mix.solo)
        .map(|t| &t.track_id)
        .ne(after
            .tracks
            .iter()
            .filter(|t| t.mix.solo)
            .map(|t| &t.track_id));
    let mut master_affected = master;
    let mut global = solo_changed
        || timeline
        || master
        || before.sample_rate != after.sample_rate
        || before.schema_version != after.schema_version
        || reordered;
    let mut shared_bus = None;
    let direct_count = ids.len();
    if !global && (before.mix_buses.is_some() || after.mix_buses.is_some()) {
        use crate::dsp::routing::Graph;
        let old = Graph::build(before)?;
        let new = Graph::build(after)?;
        let direct = ids.clone();
        // Compare resolved IDs, never topological indices. A removed route
        // matters just as much as a newly added one.
        for (graph, other) in [(&old, &new), (&new, &old)] {
            // Changing a group mute also changes its members' post-fader
            // sends. Ordinary strip changes only affect the group output.
            let mut changed_sends = vec![false; graph.nodes.len()];
            for group in graph.nodes.iter().filter(|n| n.group) {
                if other
                    .nodes
                    .iter()
                    .find(|n| n.group && n.id == group.id)
                    .is_some_and(|n| n.mix.mute != group.mix.mute)
                {
                    for &(member, _) in &group.inputs {
                        changed_sends[member] = true;
                    }
                }
            }
            let mut affected = vec![false; graph.nodes.len()];
            for (i, n) in graph.nodes.iter().enumerate() {
                let previous = other.nodes.iter().find(|m| m.id == n.id);
                let key_changed = n
                    .keys
                    .iter()
                    .map(|&(slot, k)| (slot, &graph.nodes[k].id))
                    .ne(previous
                        .into_iter()
                        .flat_map(|m| &m.keys)
                        .map(|&(slot, k)| (slot, &other.nodes[k].id)));
                let keyed = key_changed || n.keys.iter().any(|&(_, k)| affected[k]);
                if n.id == "master" {
                    // Ordinary summing is a sink. Only the master detector
                    // can turn a source change into a project-wide change.
                    master_affected |= keyed;
                    global |= keyed;
                    continue;
                }
                let bus_changed = buses
                    && n.track.is_none()
                    && previous.is_none_or(|m| {
                        n.group != m.group
                            || json!([n.mix, n.effects]) != json!([m.mix, m.effects])
                            || n.inputs
                                .iter()
                                .map(|&(k, ref g)| (&graph.nodes[k].id, g))
                                .ne(m.inputs.iter().map(|&(k, ref g)| (&other.nodes[k].id, g)))
                    });
                affected[i] = direct.contains(&n.id)
                    || keyed
                    || bus_changed
                    || n.inputs
                        .iter()
                        .any(|&(k, _)| affected[k] || changed_sends[k]);
            }
            // Protect members and tracks using a changed shared bus, including nested
            // sends. Do not feed these owners back into unrelated detectors.
            for (i, n) in graph.nodes.iter().enumerate().rev() {
                if !affected[i] {
                    continue;
                }
                if n.track.is_some() && !ids.contains(&n.id) {
                    ids.push(n.id.clone());
                }
                for &(source, _) in &n.inputs {
                    let owner = &graph.nodes[source];
                    if owner.track.is_some() && locked(&owner.id) && shared_bus.is_none() {
                        let kind = if n.group { "group" } else { "shared_return" };
                        shared_bus = Some((kind, n.id.clone(), owner.id.clone()));
                    }
                    affected[source] = true;
                }
            }
        }
    }
    if global && !locks.is_empty() {
        let tracks: Vec<_> = locks.iter().filter_map(Value::as_str).take(8).collect();
        return Err(if master_affected {
            conflict("master", Some("master"), &tracks)
        } else {
            conflict("global", None, &tracks)
        });
    }
    let direct: Vec<_> = ids[..direct_count]
        .iter()
        .map(String::as_str)
        .filter(|id| locked(id))
        .take(8)
        .collect();
    if !direct.is_empty() {
        return Err(conflict("track", None, &direct));
    }
    if let Some((kind, bus, track)) = shared_bus {
        return Err(conflict(kind, Some(&bus), &[&track]));
    }
    if let Some(id) = ids[direct_count..].iter().find(|id| locked(id)) {
        return Err(conflict("sidechain", None, &[id]));
    }
    Ok(
        json!({"track_ids":ids,"timeline":timeline,"master":master,"buses":buses,"order":order,"global":global}),
    )
}

// Only the latest receipt, never the snapshots, is part of the atomic document.
pub(super) fn stamp(
    p: &mut Project,
    q: &Value,
    group: &str,
    action: &str,
    no_op: bool,
) -> Res<Value> {
    p.commit_identity = Some(
        json!({"group_id":group,"action":action,"task_id":q["task_id"],
        "session_generation":q["session_generation"],"operation_id":q["operation_id"],
        "txn_id":q["txn_id"],"revision":p.revision,"no_op":no_op,"signature":signature(q)?}),
    );
    let digest = state::hash(&state::bounded_json(p, false, state::MAX_JSON_BYTES)?);
    let identity = p.commit_identity.as_mut().unwrap();
    identity["digest"] = json!(digest);
    Ok(identity.clone())
}

pub(crate) fn verify_stamp(p: &Project) -> Res<()> {
    if let Some(receipt) = &p.commit_identity {
        let mut copy = p.clone();
        copy.commit_identity
            .as_mut()
            .unwrap()
            .as_object_mut()
            .ok_or("invalid_commit_identity")?
            .remove("digest");
        if receipt["revision"] != p.revision
            || receipt["digest"]
                != state::hash(&state::bounded_json(&copy, false, state::MAX_JSON_BYTES)?)
        {
            return err("invalid_commit_identity");
        }
    }
    Ok(())
}

pub(super) fn verify_disk(session: &Session) -> Res<()> {
    let disk = Session::read(&session.dir).map_err(|_| "state_uncertain")?;
    if serde_json::to_vec(&disk).unwrap() != serde_json::to_vec(&session.project).unwrap() {
        return err("state_uncertain");
    }
    Ok(())
}

fn verify_resources(t: &Transaction, catalog: &mut Catalog) -> Res<Vec<fs::File>> {
    let (guards, digest) = catalog.freeze_catalog()?;
    if digest != t.catalog || catalog.catalog_revision() != t.catalog_revision {
        return err("sound_catalog_drift");
    }
    for b in t
        .project
        .tracks
        .iter()
        .filter_map(|t| t.sound_binding.as_ref())
    {
        if !catalog.available(b) {
            return err("sound_catalog_drift");
        }
    }
    for region in t
        .project
        .tracks
        .iter()
        .flat_map(|track| &track.audio_regions)
    {
        audio_io::verify(region).map_err(|_| "sound_catalog_drift")?;
    }
    Ok(guards)
}

impl Engine {
    pub(super) fn abort_active(&mut self) {
        if let Some(t) = self
            .transaction
            .as_mut()
            .filter(|t| t.phase == Phase::Active)
        {
            t.phase = Phase::Aborted;
            self.transaction = None;
        }
    }

    pub(super) fn route(&mut self, q: Value) -> Value {
        let op = q["op"].as_str().unwrap_or("");
        let scoped = !q["txn_id"].is_null() || !q["candidate_revision"].is_null();
        let control = matches!(op, "txn_begin" | "txn_commit" | "txn_abort");
        if self.uncertain
            && (scoped
                || control
                || self.group_recovery && matches!(op, "open" | "close" | "batch"))
        {
            return failure(&q, "state_uncertain");
        }
        if control
            && q.get("request_id")
                .is_some_and(|id| !id.is_null() && !valid_id(id))
        {
            return failure(&q, "invalid_request_id");
        }
        if control {
            let result = match op {
                "txn_begin" => self.begin(&q),
                "txn_abort" => self.abort(&q),
                _ => self.finish(&q),
            };
            return match result {
                Ok(v) => {
                    json!({"status":"succeeded","op":op,"request_id":q["request_id"],"result":v})
                }
                Err(code) => {
                    self.uncertain |= state::uncertain(&code);
                    self.group_recovery |= self.uncertain;
                    if op == "txn_commit"
                        && self
                            .transaction
                            .as_ref()
                            .is_some_and(|t| q["txn_id"] == t.id)
                    {
                        self.abort_active();
                    }
                    failure(&q, &code)
                }
            };
        }
        if !scoped {
            if !read_op(op, &q) || op == "shutdown" {
                self.abort_active();
            }
            return self.checked_request(q);
        }
        if !self
            .transaction
            .as_ref()
            .is_some_and(|t| t.phase == Phase::Active && q["txn_id"] == t.id)
        {
            // Preserve the existing mix operation-id collision diagnostic.
            if q["action"] == "mix_composite"
                && self.replay.responses.contains_key(&RequestKey::Mix(
                    json!([
                        self.session.as_ref().map(|s| &s.project.session_id),
                        q["operation_id"]
                    ])
                    .to_string(),
                ))
            {
                return failure(&q, "request_id_payload_mismatch");
            }
            return failure(&q, "invalid_txn_id");
        }
        let t = self.transaction.as_ref().unwrap();
        let invalid = [
            "task_id",
            "session_generation",
            "engine_revision",
            "project_revision",
        ]
        .iter()
        .enumerate()
        .any(|(i, k)| q.get(*k).is_some_and(|v| *v != t.binding[i]));
        if invalid || !q["candidate_revision"].is_u64() || !allowed(&q) {
            self.abort_active();
            return failure(
                &q,
                if invalid {
                    "session_generation_mismatch"
                } else if !allowed(&q) {
                    "candidate_operation_forbidden"
                } else {
                    "stale_candidate_revision"
                },
            );
        }
        // A candidate cannot consume, evict or replay main-session receipts.
        self.staging = true;
        std::mem::swap(
            &mut self.replay,
            &mut self.transaction.as_mut().unwrap().replay,
        );
        let answer = self.checked_request(q);
        std::mem::swap(
            &mut self.replay,
            &mut self.transaction.as_mut().unwrap().replay,
        );
        self.staging = false;
        if answer["status"] != "succeeded" {
            self.abort_active();
        }
        answer
    }

    fn begin(&mut self, q: &Value) -> Res<Value> {
        if !q["txn_id"].is_null() || !q["candidate_revision"].is_null() {
            return err("invalid_txn_id");
        }
        let envelope = binding(q)?;
        let sig = signature(q)?;
        if let Some(t) = self
            .transaction
            .as_ref()
            .filter(|t| t.phase == Phase::Active)
        {
            if t.begin_signature != sig {
                return err("transaction_busy");
            }
            return Ok(
                json!({"txn_id":t.id,"candidate_revision":0,"catalog_revision":t.catalog_revision,"state":"ACTIVE"}),
            );
        }
        let project = self.project()?.clone();
        if project.revision != envelope[2] {
            return err("stale_expected_revision");
        }
        state::bounded_json(&project, false, 8 << 20)?;
        let (_guards, catalog) = self.catalog.freeze_catalog()?;
        for b in project
            .tracks
            .iter()
            .filter_map(|t| t.sound_binding.as_ref())
        {
            if !self.catalog.available(b) {
                return err("missing_dependency");
            }
        }
        let id = state::hash(format!("{}:{}", state::unique(), sig).as_bytes());
        self.transaction = Some(Transaction {
            id: id.clone(),
            phase: Phase::Active,
            begin_signature: sig,
            binding: envelope,
            catalog,
            catalog_revision: self.catalog.catalog_revision(),
            replay: ReplayCache::default(),
            previews: ReplayCache::default(),
            project,
            revision: 0,
        });
        Ok(
            json!({"txn_id":id,"candidate_revision":0,"catalog_revision":self.catalog.catalog_revision(),"state":"ACTIVE"}),
        )
    }

    fn abort(&mut self, q: &Value) -> Res<Value> {
        let id = string(q, "txn_id")?;
        if let Some(identity) = &self.project()?.commit_identity {
            if identity["txn_id"] == id {
                return Ok(json!({"state":"COMMITTED","commit_identity":identity}));
            }
        }
        if !self
            .transaction
            .as_ref()
            .is_some_and(|t| t.phase == Phase::Active && t.id == id)
        {
            return err("invalid_txn_id");
        }
        self.abort_active();
        Ok(json!({"state":"ABORTED","txn_id":id}))
    }

    pub(super) fn stage(&mut self, mut p: Project) -> Res<()> {
        let t = self.transaction.as_mut().ok_or("invalid_txn_id")?;
        p.next_track_seq = p.next_track_seq.max(t.project.next_track_seq);
        p.next_note_id = p.next_note_id.max(t.project.next_note_id);
        p.next_region_seq = p.next_region_seq.max(t.project.next_region_seq);
        p.validate()?;
        state::bounded_json(&p, false, 8 << 20)?;
        state::bounded_json(&p, true, state::MAX_JSON_BYTES)?;
        t.revision = t.revision.checked_add(1).ok_or("invalid_revision")?;
        t.previews.discard_previews();
        t.project = p;
        Ok(())
    }

    fn finish(&mut self, q: &Value) -> Res<Value> {
        let id = string(q, "txn_id")?;
        let s = self.session.as_mut().ok_or("NO_SESSION")?;
        if let Some(identity) = &s.project.commit_identity {
            if identity["txn_id"] == id {
                if signature(q)? != identity["signature"] {
                    return err("request_id_payload_mismatch");
                }
                return Ok(receipt(identity));
            }
        }
        let t = self
            .transaction
            .as_mut()
            .filter(|t| t.phase == Phase::Active && id == t.id)
            .ok_or("invalid_txn_id")?;
        if t.binding != binding(q)? || q["expected_revision"] != s.project.revision {
            return err("stale_expected_revision");
        }
        if q["candidate_revision"] != t.revision {
            return err("stale_candidate_revision");
        }
        let _guards = verify_resources(t, &mut self.catalog)?;
        verify_disk(s)?;
        let mut next = t.project.clone();
        let no_op = serde_json::to_vec(&edits::business(&s.project)).unwrap()
            == serde_json::to_vec(&edits::business(&next)).unwrap();
        let entry = if no_op {
            // A create/delete pair consumes IDs even though it adds no history.
            next.dirty = s.project.dirty;
            None
        } else {
            let affected = checked_scope(q, &s.project, &next)?;
            let entry = edits::Entry::group(id.into(), &s.project, &next, affected)?;
            next.revision = s
                .project
                .revision
                .checked_add(1)
                .ok_or("invalid_revision")?;
            next.dirty = false;
            Some(entry)
        };
        if boolean(q, "verify_true_peak_before_commit", false)? {
            let peak = renderer::master_true_peak(&next, &self.catalog)
                .map_err(|_| "true_peak_rejected")?;
            if peak >= -0.3 {
                return Err(format!(
                    "true_peak_rejected|{}",
                    json!({"true_peak_dbtp":peak,"limit_dbtp":-0.3})
                ));
            }
            verify_disk(s)?;
        }
        let identity = stamp(&mut next, q, id, "commit", no_op)?;
        state::bounded_json(&next, true, state::MAX_JSON_BYTES)?;
        t.previews.discard_previews();
        t.phase = Phase::Committing;
        if s.write(&next).is_err() {
            t.phase = Phase::Uncertain;
            return err("save_verify_uncertain");
        }
        s.project = next;
        if let Some(entry) = entry {
            self.history.record(entry);
        }
        t.phase = Phase::Committed;
        self.transaction = None;
        Ok(receipt(&identity))
    }
}
fn receipt(identity: &Value) -> Value {
    json!({"state":"COMMITTED","saved":true,"revision":identity["revision"],"group_id":identity["group_id"],
        "no_op":identity["no_op"],"commit_identity":identity})
}
