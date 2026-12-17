use crate::{dsp::renderer, model::*, sound::Catalog};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};
pub fn render(p: &Project, c: &Catalog, q: &Value) -> Res<Value> {
    let (start, end, tail) = renderer::range(p, q)?;
    let mut ids = vec!["master".to_owned()];
    match q.get("track_ids") {
        None => {}
        Some(Value::String(s)) if s == "all" => {
            if p.tracks.len() >= renderer::MAX_OUTPUTS {
                return err("render_budget_exceeded");
            }
            ids.extend(p.tracks.iter().map(|t| t.track_id.clone()))
        }
        Some(Value::Array(a)) => {
            if a.len() >= renderer::MAX_OUTPUTS {
                return err("render_budget_exceeded");
            }
            for v in a {
                ids.push(v.as_str().ok_or("invalid_track_ids")?.to_owned());
            }
        }
        _ => return err("invalid_track_ids"),
    }
    let mut unique = HashSet::new();
    let mut names = vec![];
    let mut used_names = HashSet::new();
    for id in &ids {
        if !unique.insert(id.clone()) {
            return err("invalid_track_ids");
        }
        let name = if id == "master" {
            "master.wav".into()
        } else {
            p.track(id)?;
            let safe: String = id
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            format!("{safe}.wav")
        };
        if !used_names.insert(name.clone()) {
            return err("invalid_track_filename_collision");
        }
        names.push(name);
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
    let outputs = ids
        .iter()
        .map(String::as_str)
        .zip(&targets)
        .collect::<Vec<_>>();
    // The CLI uses [] for a master-only full mix.
    let subset = (p.schema_version == "2.0" && q["track_ids"].is_array() && ids.len() > 1)
        .then(|| ids[1..].iter().map(String::as_str).collect());
    let rendered =
        renderer::render_selected_wavs(p, c, &outputs, (start, end, tail), None, subset.as_ref())?;
    let tracks: Vec<_> = ids
        .iter()
        .zip(names)
        .zip(rendered.metrics)
        .map(
            |((id, name), meter)| json!({"track_id":id,"artifact":name,"metrics":meter.acoustic()}),
        )
        .collect();
    let deltas:Vec<_>=tracks.iter().map(|r|json!({"track_id":r["track_id"],"gain_db_delta":r["metrics"]["suggested_gain_db"],"reason":"target peak -3 dBFS and RMS -18 dBFS, bounded suggestion only"})).collect();
    let mut result = json!({"master":tracks[0],"tracks":tracks[1..],"content_samples":end-start,"tail_samples":rendered.tail_samples,"start_samples":start,"end_samples":end,"suggested_mix_deltas":deltas});
    if !rendered.gr_stats.is_empty() {
        result["gr_stats"] = Value::Array(rendered.gr_stats);
    }
    if rendered.tail_truncated {
        result["tail_truncated"] = json!(true);
    }
    Ok(result)
}
