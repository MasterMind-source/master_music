//! Effect operations share raw insert indices, including bypassed and post-fader slots.
use crate::{
    dsp::{
        effects::{canonical, is_vocal_effect, Effect},
        routing::{default_returns, Graph, Node},
    },
    model::*,
};
use serde_json::{json, Value};

fn addressed(q: &Value) -> bool {
    q.get("node_id").is_some() || q.get("slot").is_some()
}

fn resolve(p: &Project, q: &Value) -> Res<Node> {
    if q.get("track_id").is_some() {
        return err("invalid_node_id");
    }
    let id = q["node_id"].as_str().ok_or("invalid_node_id")?;
    if p.schema_version != "2.0" {
        return err("effect_requires_schema_2");
    }
    let mut matches = Graph::build(p)?
        .nodes
        .into_iter()
        .filter(|n| n.node_id() == id);
    let node = matches.next().ok_or("invalid_node_id")?;
    if matches.next().is_some() {
        return err("invalid_node_id");
    }
    if q.get("slot").is_none() {
        return err("invalid_effect_slot");
    }
    let write = matches!(q["op"].as_str(), Some("effect_attach" | "effect_set"));
    if q.as_object().unwrap().keys().any(|key| match key.as_str() {
        "op" | "request_id" | "task_id" | "session_generation" | "operation_id"
        | "expected_revision" | "engine_revision" | "project_revision" | "txn_id"
        | "candidate_revision" | "locked_tracks" | "node_id" | "slot" | "effect_id" => false,
        "parameters" | "bypassed" | "spatial_mode" | "profile_id" => !write,
        _ => true,
    }) {
        return err("effect_parameter_invalid");
    }
    Ok(node)
}

fn index(chain: &[Effect], op: &str, q: &Value) -> Res<usize> {
    let slot = q["slot"]
        .as_u64()
        .and_then(|i| usize::try_from(i).ok())
        .ok_or("invalid_effect_slot")?;
    if op == "effect_attach" {
        if slot != chain.len() {
            return err("invalid_effect_slot");
        }
    } else {
        let e = chain.get(slot).ok_or("invalid_effect_slot")?;
        if q.get("effect_id")
            .is_some_and(|id| id.as_str().map(canonical) != Some(&e.effect_id))
        {
            return err("invalid_effect_slot");
        }
    }
    Ok(slot)
}

pub(super) fn query(p: &Project, q: &Value) -> Res<Value> {
    if addressed(q) {
        let n = resolve(p, q)?;
        let slot = index(&n.effects, "effect_query", q)?;
        return Ok(json!({"node_id":q["node_id"],"slot":slot,"effect":n.effects[slot]}));
    }
    let id = string(q, "track_id")?;
    let chain = if matches!(id, "master" | "master_bus") {
        &p.master.effects
    } else {
        &p.track(id)?.effects
    };
    if let Some(id) = q.get("effect_id") {
        let id = canonical(id.as_str().ok_or("effect_id_invalid")?);
        Ok(json!({"effect":chain.iter().find(|e|e.effect_id==id).ok_or("effect_missing")?}))
    } else {
        Ok(json!({"effects":chain}))
    }
}

pub(super) fn change(
    chain: &mut Vec<Effect>,
    op: &str,
    q: &Value,
    node_id: &str,
    modern: bool,
) -> Res<(Value, usize)> {
    let explicit = addressed(q);
    if op == "effect_remove" && (q.get("spatial_mode").is_some() || q.get("profile_id").is_some()) {
        return err("effect_parameter_invalid");
    }
    if !modern
        && (explicit
            || q.get("spatial_mode").is_some()
            || q.get("profile_id").is_some()
            || q["effect_id"].as_str().is_some_and(is_vocal_effect))
    {
        return err("effect_requires_schema_2");
    }
    let slot = if explicit {
        index(chain, op, q)?
    } else {
        let id = canonical(string(q, "effect_id")?);
        let first = chain.iter().position(|e| e.effect_id == id);
        if op == "effect_attach" {
            if first.is_some() {
                return err("effect_already_attached");
            }
            chain.len()
        } else {
            first.ok_or("effect_missing")?
        }
    };
    let id = canonical(string(q, "effect_id")?);
    let mut result = if op == "effect_remove" {
        chain.remove(slot);
        json!({"removed":true,"effect_id":id})
    } else {
        if op == "effect_attach" {
            chain.push(Effect::from_value(q)?);
        } else {
            let e = &mut chain[slot];
            if q.get("parameter").is_some() {
                if explicit || q["parameter"] == "spatial_mode" {
                    return err("effect_parameter_invalid");
                }
                e.set(
                    string(q, "parameter")?,
                    number(q, "value", "effect_parameter_range")?,
                )?;
            }
            e.patch(q)?;
        }
        json!({"effect":chain[slot]})
    };
    if explicit {
        result["node_id"] = json!(node_id);
        result["slot"] = json!(slot);
    }
    Ok((result, slot))
}

pub(super) fn removed(p: &mut Project, target: &str, slot: usize, has_compressor: bool) {
    let Some(edges) = p
        .mix_buses
        .as_mut()
        .and_then(|b| b.get_mut("sidechains"))
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    edges.retain_mut(|edge| {
        if edge.get("target_id").unwrap_or(&edge["target_track_id"]) != target {
            return true;
        }
        let Some(bound) = edge["target_slot"].as_u64() else {
            return has_compressor;
        };
        if bound > slot as u64 {
            edge["target_slot"] = json!(bound - 1);
        }
        bound != slot as u64
    });
}

pub(super) fn edit(p: &mut Project, op: &str, q: &Value) -> Res<Value> {
    let modern = p.schema_version == "2.0";
    let mut resolved = addressed(q).then(|| resolve(p, q)).transpose()?;
    let id = match &resolved {
        Some(n) => n.id.clone(),
        None => string(q, "track_id")?.to_owned(),
    };
    let target = if id == "master_bus" { "master" } else { &id };
    let node_id = resolved
        .as_ref()
        .map_or(target, |_| q["node_id"].as_str().unwrap());
    let chain = if target == "master" {
        &mut p.master.effects
    } else if let Some(bus) = resolved.as_mut().filter(|n| n.track.is_none()) {
        &mut bus.effects
    } else {
        &mut p.track_mut(target)?.effects
    };
    let (result, slot) = change(chain, op, q, node_id, modern)?;
    let has_compressor = chain.iter().any(|e| e.effect_id == "compressor");
    if let Some(bus) = resolved
        .as_ref()
        .filter(|n| n.track.is_none() && n.id != "master")
    {
        let key = if bus.group { "groups" } else { "returns" };
        if !bus.group && p.mix_buses.as_ref().and_then(|b| b.get(key)).is_none() {
            let defaults = default_returns(p);
            p.mix_buses.get_or_insert_with(|| json!({}))[key] = Value::Array(defaults);
        }
        // Preserve the original sparse JSON of every untouched insert.
        let raw = p
            .mix_buses
            .as_mut()
            .and_then(|b| b.get_mut(key))
            .and_then(Value::as_array_mut)
            .and_then(|buses| buses.iter_mut().find(|b| b["bus_id"] == target))
            .and_then(|b| b["effects"].as_array_mut())
            .ok_or("invalid_node_id")?;
        match op {
            "effect_attach" => raw.push(result["effect"].clone()),
            "effect_remove" => {
                raw.remove(slot);
            }
            _ => raw[slot] = result["effect"].clone(),
        }
    }
    if op == "effect_remove" {
        removed(p, target, slot, has_compressor);
    }
    if modern && addressed(q) {
        Graph::validate_edit(p)?;
    }
    Ok(result)
}

// Full replacements carry no stable instance IDs. A changed prefix can move a
// detector even if the resulting slot happens to contain another compressor.
pub(super) fn check_replacements(p: &Project, patch: &Value, routing: &Value) -> Res<()> {
    let Some(edges) = p
        .mix_buses
        .as_ref()
        .and_then(|b| b["sidechains"].as_array())
    else {
        return Ok(());
    };
    if !edges.iter().any(|e| e.get("target_slot").is_some()) {
        return Ok(());
    }
    for n in Graph::build(p)?.nodes {
        let Some(last) = n.keys.iter().filter_map(|&(slot, _)| slot).max() else {
            continue;
        };
        let replacement = if n.id == "master" {
            patch["master"].get("effects")
        } else if n.track.is_some() {
            patch["tracks"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|t| t["track_id"] == n.id)
                .and_then(|t| t.get("effects"))
        } else if let Some(returns) = routing.get("returns") {
            let chain = returns
                .as_array()
                .into_iter()
                .flatten()
                .find(|b| b["bus_id"] == n.id)
                .and_then(|b| b.get("effects"));
            if chain.is_none() && routing.get("sidechains").is_none() {
                return err("invalid_sidechain");
            }
            chain
        } else {
            None
        };
        if let Some(list) = replacement.and_then(Value::as_array) {
            if let Some(final_edges) = routing.get("sidechains") {
                // A dangling binding on a replaced chain is a structural error,
                // including when the last compressor was removed.
                for edge in final_edges.as_array().into_iter().flatten() {
                    if edge.get("target_id").unwrap_or(&edge["target_track_id"]) == &n.id
                        && edge["target_slot"]
                            .as_u64()
                            .is_some_and(|i| i >= list.len() as u64)
                    {
                        return err("invalid_sidechain");
                    }
                }
                continue;
            }
            let ids = list
                .iter()
                .map(|e| canonical(e["effect_id"].as_str().unwrap_or_default()));
            let old = n.effects.iter().map(|e| e.effect_id.as_str());
            if ids.clone().take(last + 1).ne(old.clone().take(last + 1))
                || ids.filter(|&id| id == "compressor").count()
                    != old.filter(|&id| id == "compressor").count()
            {
                return err("invalid_sidechain");
            }
        }
    }
    Ok(())
}
