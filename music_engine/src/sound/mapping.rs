use super::{sf2, Asset, Catalog, RenderBudget, ResolvedSound};
use crate::{dsp::renderer, model::*};
use serde_json::{json, Value};
use std::hash::{DefaultHasher, Hash, Hasher};

const MAX_ZONES: usize = 4096;
fn resolved_version(sound: &ResolvedSound, id: &str, preset: &str) -> u64 {
    match sound {
        ResolvedSound::Sf2 {
            bank,
            program,
            file,
            ..
        } => resource_version((file.identity, bank, program)),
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
        let resolved = catalog.resolve(id, preset, false)?;
        let version = resolved_version(&resolved, id, preset);
        let token = format!("{version:016x}");
        let mut budget = RenderBudget::default();
        let (ranges, evidence, discrete) = match resolved {
            ResolvedSound::Sf2 {
                bank,
                program,
                file,
                ..
            } => {
                let ranges = if request["known_version"] == token {
                    None
                } else {
                    // Use the same decoded, bounded sample asset as the renderer.
                    let asset = sf2::load(file, &mut budget)?;
                    let Asset::Sf2(font) = &asset.asset else {
                        unreachable!()
                    };
                    Some(font.preset_sample_ranges(bank, program, MAX_ZONES))
                };
                (ranges, "sf2_sample_zones", bank == 128)
            }
            ResolvedSound::Sampler { instrument, .. } => {
                let zones = &instrument.zones;
                let discrete = catalog.find(id)?["format"] == "wavkit";
                // Release triggers and sequence conditions are conservatively mapped.
                let ranges = (request["known_version"] != token).then(|| {
                    (zones.len() <= MAX_ZONES).then(|| {
                        zones
                            .iter()
                            .filter(|z| z.hivel > 0)
                            .map(|z| [z.lokey, z.hikey, z.lovel.max(1), z.hivel])
                            .collect()
                    })
                });
                (ranges, "sampler_zones", discrete)
            }
        };
        let mut result = json!({
            "resource_version":token, "evidence":evidence,
            "mapping_type":if discrete { "discrete" } else { "pitched" }
        });
        if let Some(ranges) = ranges {
            result["ranges"] = json!(ranges);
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
                let peak = renderer::isolated_note_peak(
                    sound,
                    pitch,
                    velocity,
                    (channel < 16).then_some(channel),
                )?;
                measurements.push(json!({"pitch":pitch, "velocity":velocity,
                    "channel":(channel < 16).then_some(channel), "peak":peak,
                    "status":if peak > 0. { "measured_audible" } else { "measured_silent" }
                }));
            }
            result["measurements"] = json!(measurements);
        }
        Ok(result)
    }
}
