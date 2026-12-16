use super::{sf2, Asset, Catalog, RenderBudget, ResolvedSound};
use crate::{dsp::renderer, model::*};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    hash::{DefaultHasher, Hash, Hasher},
};

const MAX_ZONES: usize = 4096;
fn resolved_version(sound: &ResolvedSound, id: &str, preset: &str) -> u64 {
    match sound {
        ResolvedSound::Sf2 {
            binding,
            bank,
            program,
            file,
            ..
        } => resource_version((file.identity, bank, program, binding.midi_channel)),
        ResolvedSound::Sampler {
            binding, version, ..
        } => resource_version((version, id, preset, binding.midi_channel)),
    }
}

pub(super) fn resource_version(value: impl Hash) -> u64 {
    let mut h = DefaultHasher::new();
    value.hash(&mut h);
    h.finish()
}

impl Catalog {
    pub(crate) fn mapping(&self, request: &Value) -> Res<Value> {
        let id = string(request, "sound_id")?;
        let preset = string(request, "preset_id")?;
        let mut catalog = self.clone();
        catalog.read_registry()?;
        let resource = catalog
            .resources
            .iter_mut()
            .find(|resource| resource["sound_id"] == id)
            .ok_or("sound_id_missing")?;
        Self::inspect_resource(resource);
        super::library::inspect(resource);
        let resolved = catalog.resolve(id, preset, false)?;
        let version = resolved_version(&resolved, id, preset);
        let token = format!("{version:016x}");
        let mut budget = RenderBudget::default();
        let cached = request["known_version"] == token;
        let (ranges, key_labels, evidence, discrete) = match resolved {
            ResolvedSound::Sf2 {
                bank,
                program,
                file,
                ..
            } => {
                let (ranges, labels) = if cached {
                    (None, None)
                } else {
                    // Use the same decoded, bounded sample asset as the renderer.
                    let asset = sf2::load(file, &mut budget)?;
                    let Asset::Sf2(font) = &asset.asset else {
                        unreachable!()
                    };
                    (
                        Some(font.preset_sample_ranges(bank, program, MAX_ZONES)),
                        font.preset_key_labels(bank, program, MAX_ZONES),
                    )
                };
                (ranges, labels, "sf2_sample_zones", bank == 128)
            }
            ResolvedSound::Sampler { instrument, .. } => {
                let zones = &instrument.zones;
                let discrete = catalog.find(id)?["format"] == "wavkit";
                // Release triggers and sequence conditions are conservatively mapped.
                let ranges = (!cached).then(|| {
                    (zones.len() <= MAX_ZONES).then(|| {
                        zones
                            .iter()
                            .filter(|z| z.hivel > 0)
                            .map(|z| [z.lokey, z.hikey, z.lovel.max(1), z.hivel])
                            .collect()
                    })
                });
                let labels = (!cached && zones.len() <= MAX_ZONES).then(|| {
                    let mut labels = BTreeMap::<_, BTreeSet<_>>::new();
                    for zone in zones.iter().filter(|z| z.lokey == z.hikey && z.hivel > 0) {
                        let name = instrument.sources[zone.sample]
                            .file
                            .canonical_path
                            .file_name();
                        if let Some(label) =
                            name.and_then(|n| oxisynth::sample_label(&n.to_string_lossy()))
                        {
                            let names = labels.entry(zone.lokey).or_default();
                            names.insert(label);
                            if names.len() > 3 {
                                names.pop_last();
                            }
                        }
                    }
                    labels
                });
                (
                    ranges,
                    labels.map(|labels| {
                        labels
                            .into_iter()
                            .map(|(key, names)| (key, names.into_iter().collect()))
                            .collect()
                    }),
                    "sampler_zones",
                    discrete,
                )
            }
        };
        let mut result = json!({
            "resource_version":token, "evidence":evidence, "probe_schema_version":1,
            "mapping_type":if discrete { "discrete" } else { "pitched" }
        });
        if let Some(ranges) = ranges {
            result["ranges"] = json!(ranges);
        }
        if let Some(labels) = key_labels.filter(|labels| !labels.is_empty()) {
            result["key_labels"] = json!(labels);
        }
        if let Some(probes) = request.get("probes") {
            let probes = probes
                .as_array()
                .filter(|p| p.len() <= 16)
                .ok_or("invalid_probes")?;
            let mut measurements = Vec::with_capacity(probes.len());
            for probe in probes {
                let pitch = integer(probe, "pitch", 127, "invalid_pitch")? as u8;
                let velocity = integer(probe, "velocity", 127, "invalid_velocity")? as u8;
                if velocity == 0 {
                    return err("invalid_velocity");
                }
                let channel = optional_int(probe, "channel", 16, 16, "invalid_channel")? as u8;
                let sound = catalog.resolve(id, preset, false)?;
                if resolved_version(&sound, id, preset) != version {
                    return err("sound_source_changed");
                }
                let probe = renderer::isolated_note_probe(
                    sound,
                    pitch,
                    velocity,
                    (channel < 16).then_some(channel),
                )?;
                let mut measurement = json!({"pitch":pitch, "velocity":velocity,
                    "channel":(channel < 16).then_some(channel), "peak":probe.peak,
                    "status":if probe.peak > 0. { "measured_audible" } else { "measured_silent" }
                });
                if let Some(metrics) = probe.metrics {
                    let Value::Object(metrics) = json!(metrics) else {
                        unreachable!()
                    };
                    measurement.as_object_mut().unwrap().extend(metrics);
                }
                measurements.push(measurement);
            }
            result["measurements"] = json!(measurements);
        }
        Ok(result)
    }
}
