pub mod generator;
mod instrument;
pub(crate) mod modulator;
mod preset;
mod sample;
mod sample_data;

use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Read, Seek},
    sync::Arc,
};

use crate::error::LoadError;

pub(crate) use {
    instrument::InstrumentZone, preset::PresetZone, sample::Sample, sample_data::SampleData,
};

pub use preset::Preset;

#[derive(Clone)]
pub struct SoundFont {
    presets: Arc<[Arc<Preset>]>,
    memory_bytes: usize,
}

// SondFont::load() might be slow due to IO or SF3 vorbis decompression,
// so we want to allow the font to be loaded on a different thread.
//
// Technically we could also do `load_asnyc()` variant, but IMO that's redundant.
const _: fn() = {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<SoundFont>
};

impl SoundFont {
    /// Load SoundFont™ file, once loaded it can be added to the synth with [crate::Synth::add_font()].
    ///
    /// This operation might be quite slow due to blocking IO operations and potential SF3 vorbis decompression,
    /// so you might consider loading on a secondary thread. [SoundFont] is both [Send] and [Sync].
    pub fn load<F: Read + Seek>(file: &mut F) -> Result<Self, LoadError> {
        Self::load_with_budget(file, |bytes| bytes <= 512 * 1024 * 1024)
    }

    /// Call the admission check after parsing metadata and before allocating PCM.
    pub fn load_with_budget<F: Read + Seek>(
        file: &mut F,
        admit: impl FnOnce(usize) -> bool,
    ) -> Result<Self, LoadError> {
        let sf2 = soundfont::SoundFont2::load(file)?;

        #[cfg(feature = "sf3")]
        let max_ver = 3;
        #[cfg(not(feature = "sf3"))]
        let max_ver = 2;

        if sf2.info.version.major > max_ver {
            return Err(LoadError::Version {
                version: sf2.info.version,
                max: max_ver,
            });
        }

        let sf2 = sf2.sort_presets();

        let smpl = sf2
            .sample_data
            .smpl
            .as_ref()
            .ok_or(soundfont::Error::InvalidStructure)?;
        // Account conservatively for persistent zone arrays, names, Arc headers and alignment.
        let zone_bytes = |z: &soundfont::Zone| 4096 + z.mod_list.len() * 128;
        let memory_bytes = smpl.len as usize
            + 4096
            + sf2.sample_headers.len() * 256
            + (sf2.presets.len() + sf2.instruments.len()) * 512
            + sf2
                .presets
                .iter()
                .flat_map(|p| &p.zones)
                .map(zone_bytes)
                .sum::<usize>()
            + sf2
                .instruments
                .iter()
                .flat_map(|i| &i.zones)
                .map(zone_bytes)
                .sum::<usize>();
        if !admit(memory_bytes) {
            return Err(soundfont::Error::InvalidStructure.into());
        }
        let sample_data = SampleData::load(file, smpl)?;
        let samples = sf2
            .sample_headers
            .iter()
            .map(|sample| Sample::import(sample, sample_data.clone()))
            .collect::<Result<Vec<_>, _>>()?;
        let instruments = sf2
            .instruments
            .iter()
            .map(|i| instrument::Instrument::import(i, &samples).map(Arc::new))
            .collect::<Result<Vec<_>, _>>()?;
        let presets = sf2
            .presets
            .iter()
            .map(|p| Preset::import(p, &instruments).map(Arc::new))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            presets: presets.into(),
            memory_bytes,
        })
    }

    /// Conservative upper bound on the owned PCM and synthesized font metadata.
    pub fn memory_bytes(&self) -> usize {
        self.memory_bytes
    }

    /// Key/velocity intersections visited by the note-on renderer for this preset.
    /// Each item is [key low, key high, velocity low, velocity high], inclusive.
    pub fn preset_sample_ranges(
        &self,
        bank: u32,
        program: u8,
        limit: usize,
    ) -> Option<Vec<[u8; 4]>> {
        let mut ranges = BTreeSet::new();
        self.visit_sample_zones(bank, program, limit, |range, _| {
            ranges.insert(range);
        })?;
        Some(ranges.into_iter().collect())
    }

    /// Sanitized sample names for single-key zones and narrow percussion zones.
    pub fn preset_key_labels(
        &self,
        bank: u32,
        program: u8,
        limit: usize,
    ) -> Option<BTreeMap<u8, Vec<String>>> {
        let mut labels = BTreeMap::<_, BTreeSet<_>>::new();
        self.visit_sample_zones(bank, program, limit, |[low, high, _, _], sample| {
            if low == high || (bank == 128 && high - low <= 2) {
                if let Some(label) = sample_label(sample.name()) {
                    for key in low..=high.min(127) {
                        let names = labels.entry(key).or_default();
                        names.insert(label.clone());
                        if names.len() > 3 {
                            names.pop_last();
                        }
                    }
                }
            }
        })?;
        Some(
            labels
                .into_iter()
                .map(|(key, names)| (key, names.into_iter().collect()))
                .collect(),
        )
    }

    fn visit_sample_zones(
        &self,
        bank: u32,
        program: u8,
        limit: usize,
        mut visit: impl FnMut([u8; 4], &Sample),
    ) -> Option<()> {
        let preset = self.preset(bank, program)?;
        let mut visited = 0;
        for zone in preset.zones() {
            let Some(instrument) = zone.inst.as_ref() else {
                continue;
            };
            for sample_zone in instrument.zones() {
                visited += 1;
                if visited > limit {
                    return None;
                }
                let Some(sample) = sample_zone
                    .sample
                    .as_ref()
                    .filter(|s| !s.sample_type().is_rom())
                else {
                    continue;
                };
                let key_low = zone.key_low.max(sample_zone.key_low);
                let key_high = zone.key_high.min(sample_zone.key_high);
                let vel_low = zone.vel_low.max(sample_zone.vel_low).max(1);
                let vel_high = zone.vel_high.min(sample_zone.vel_high);
                if key_low <= key_high && vel_low <= vel_high {
                    visit([key_low, key_high, vel_low, vel_high], sample);
                }
            }
        }
        Some(())
    }

    pub(crate) fn preset(&self, bank: u32, prenum: u8) -> Option<Arc<Preset>> {
        self.presets
            .iter()
            .find(|p| p.banknum() == bank && p.num() == prenum as u32)
            .cloned()
    }
}

/// Reduce untrusted sample metadata to a bounded display label.
pub fn sample_label(name: &str) -> Option<String> {
    let name = name.rsplit(['/', '\\']).next()?;
    // Drop drive prefixes as well as directory components.
    let name = match name.as_bytes() {
        [letter, b':', ..] if letter.is_ascii_alphabetic() => &name[2..],
        _ => name,
    };
    let clean: String = name.chars().filter(|c| !c.is_control()).collect();
    let clean = clean.replace("..", "");
    let clean = clean.trim();
    let mut end = clean.len().min(40);
    while !clean.is_char_boundary(end) {
        end -= 1;
    }
    let clean = clean[..end].trim_end();
    (!clean.is_empty()).then(|| clean.to_owned())
}
