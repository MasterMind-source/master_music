use crate::{
    dsp::{renderer, routing},
    model::*,
    sound::Catalog,
};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};

#[derive(Default)]
struct Selection<'a> {
    sources: Option<HashSet<&'a str>>,
    tracks: Vec<&'a str>,
    groups: Vec<&'a str>,
}

fn id_array<'a>(value: &'a Value, error: &str) -> Res<Vec<&'a str>> {
    let mut seen = HashSet::new();
    value
        .as_array()
        .ok_or(error)?
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|id| seen.insert(*id))
                .ok_or_else(|| error.to_owned())
        })
        .collect()
}

fn selection<'a>(p: &'a Project, q: &'a Value) -> Res<Selection<'a>> {
    let mut selected = Selection::default();
    if let Some(legacy) = q.get("track_ids") {
        if q.get("source_track_ids").is_some() || q.get("output_targets").is_some() {
            return err("invalid_track_ids");
        }
        // Only a nonempty legacy array narrows the 2.0 master.
        match legacy {
            Value::String(s) if s == "all" => {
                if p.tracks.len() > renderer::MAX_TRACKS {
                    return err("render_budget_exceeded");
                }
                selected
                    .tracks
                    .extend(p.tracks.iter().map(|t| t.track_id.as_str()));
            }
            Value::Array(a) => {
                if a.len() > renderer::MAX_TRACKS {
                    return err("render_budget_exceeded");
                }
                selected.tracks = a
                    .iter()
                    .map(|v| v.as_str().ok_or("invalid_track_ids"))
                    .collect::<Result<_, _>>()?;
                let mut seen = HashSet::from(["master"]);
                for &id in &selected.tracks {
                    if !seen.insert(id) {
                        return err("invalid_track_ids");
                    }
                    p.track(id)?;
                }
                if p.schema_version == "2.0" && !a.is_empty() {
                    selected.sources = Some(selected.tracks.iter().copied().collect());
                }
            }
            _ => return err("invalid_track_ids"),
        }
        return Ok(selected);
    }

    if let Some(value) = q.get("source_track_ids") {
        let ids = id_array(value, "invalid_track_ids")?;
        if ids.is_empty() || ids.iter().any(|id| p.track(id).is_err()) {
            return err("invalid_track_ids");
        }
        selected.sources = Some(ids.into_iter().collect());
    }
    if let Some(targets) = q.get("output_targets") {
        const INVALID: &str = "invalid_output_targets";
        if !targets.as_object().is_some_and(|m| {
            m.keys()
                .all(|k| matches!(k.as_str(), "track_ids" | "group_ids"))
        }) {
            return err(INVALID);
        }
        if let Some(v) = targets.get("track_ids") {
            selected.tracks = id_array(v, INVALID)?;
            if selected.tracks.iter().any(|id| {
                p.track(id).is_err()
                    || selected
                        .sources
                        .as_ref()
                        .is_some_and(|ids| !ids.contains(id))
            }) {
                return err(INVALID);
            }
        }
        if let Some(v) = targets.get("group_ids") {
            selected.groups = id_array(v, INVALID)?;
            let groups = p.mix_buses.as_ref().and_then(|b| b["groups"].as_array());
            if selected
                .groups
                .iter()
                .any(|id| !groups.is_some_and(|list| list.iter().any(|b| b["bus_id"] == *id)))
            {
                return err(INVALID);
            }
        }
        if selected.tracks.len() > renderer::MAX_TRACKS
            || selected.groups.len() > routing::MAX_GROUPS
        {
            return err("render_budget_exceeded");
        }
    }
    Ok(selected)
}

fn filename(id: &str, group: bool) -> String {
    let safe: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if group {
        format!("group_{safe}.wav")
    } else {
        format!("{safe}.wav")
    }
}

pub fn render(p: &Project, c: &Catalog, q: &Value) -> Res<Value> {
    let trim = super::master_trim(q)?;
    let (start, end, tail) = renderer::range(p, q)?;
    let selected = selection(p, q)?;
    let ids: Vec<_> = std::iter::once("master")
        .chain(selected.tracks.iter().copied())
        .chain(selected.groups.iter().copied())
        .collect();
    let first_group = 1 + selected.tracks.len();
    let names: Vec<_> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| filename(id, i >= first_group))
        .collect();
    let mut used_names = HashSet::new();
    for name in &names {
        let key = if cfg!(any(windows, target_os = "macos")) {
            name.to_ascii_lowercase()
        } else {
            name.clone()
        };
        if !used_names.insert(key) {
            return err("invalid_track_filename_collision");
        }
    }
    let dir = Path::new(
        q.get("out_dir")
            .or_else(|| q.get("path"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("invalid_output_dir")?,
    );
    let targets = names
        .iter()
        .map(|name| c.artifact(&dir.join(name), true))
        .collect::<Res<Vec<_>>>()?;
    let outputs = ids.iter().copied().zip(&targets).collect::<Vec<_>>();
    let rendered = renderer::render_selected_wavs(
        p,
        c,
        &outputs,
        (start, end, tail),
        None,
        selected.sources.as_ref(),
        trim,
    )
    .map_err(|e| {
        if e == "wav_capacity_exceeded" {
            "render_budget_exceeded".to_owned()
        } else {
            e
        }
    })?;
    let mut tracks = Vec::new();
    let mut groups = Vec::new();
    for (i, meter) in rendered.metrics.into_iter().enumerate() {
        let id = ids[i];
        if i < first_group {
            tracks.push(json!({"track_id":id,"artifact":names[i],"metrics":meter.acoustic()}));
        } else {
            groups.push(json!({"bus_id":id, "node_id":format!("group:{id}"),"artifact":names[i],"metrics":meter.acoustic()}));
        }
    }
    let deltas:Vec<_>=tracks.iter().map(|r|json!({"track_id":r["track_id"],"gain_db_delta":r["metrics"]["suggested_gain_db"],"reason":"target peak -3 dBFS and RMS -18 dBFS, bounded suggestion only"})).collect();
    let mut result = json!({"master":tracks[0],"tracks":tracks[1..],"content_samples":end-start,"tail_samples":rendered.tail_samples,"start_samples":start,"end_samples":end,"suggested_mix_deltas":deltas});
    if !groups.is_empty() {
        result["groups"] = Value::Array(groups);
    }
    if !rendered.gr_stats.is_empty() {
        result["gr_stats"] = Value::Array(rendered.gr_stats);
    }
    if rendered.tail_truncated {
        result["tail_truncated"] = json!(true);
    }
    super::suggest_master_trim(&mut result);
    Ok(result)
}
