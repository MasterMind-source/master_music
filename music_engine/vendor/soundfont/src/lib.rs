pub mod raw;

#[doc(hidden)]
#[deprecated = "use `raw` instead"]
pub use raw as data;

pub mod error;
pub use error::Error;

mod riff;

use raw::{
    Bag, Generator, GeneratorAmountRange, GeneratorType, Info, InstrumentHeader, Modulator,
    PresetHeader, RawSoundFontData, SampleData, SampleHeader,
};

use std::io::{Read, Seek};

#[derive(Debug)]
pub struct Preset {
    pub header: PresetHeader,
    pub zones: Vec<Zone>,
}

#[derive(Debug)]
pub struct Instrument {
    pub header: InstrumentHeader,
    pub zones: Vec<Zone>,
}

#[derive(Debug)]
pub struct SoundFont2 {
    pub info: Info,
    pub presets: Vec<Preset>,
    pub instruments: Vec<Instrument>,
    pub sample_headers: Vec<SampleHeader>,
    pub sample_data: SampleData,
}

impl SoundFont2 {
    pub fn load<F: Read + Seek>(file: &mut F) -> Result<Self, Error> {
        let data = RawSoundFontData::load(file)?;
        Self::from_raw(data)
    }

    fn from_raw(data: RawSoundFontData) -> Result<Self, Error> {
        fn valid_indices(indices: impl Iterator<Item = u16>, terminal: usize) -> bool {
            let mut previous = 0;
            for (i, index) in indices.enumerate() {
                let index = usize::from(index);
                if index < previous || index > terminal || (i == 0 && index != 0) {
                    return false;
                }
                previous = index;
            }
            previous == terminal
        }

        fn valid_zones(
            ids: impl Iterator<Item = u16>,
            bags: &[Bag],
            mods: &[Modulator],
            gens: &[Generator],
            link: GeneratorType,
            link_count: usize,
        ) -> bool {
            !bags.is_empty()
                && !mods.is_empty()
                && !gens.is_empty()
                && valid_indices(ids, bags.len() - 1)
                && valid_indices(bags.iter().map(|b| b.modulator_id), mods.len() - 1)
                && valid_indices(bags.iter().map(|b| b.generator_id), gens.len() - 1)
                && mods.iter().all(|m| m.dest != GeneratorType::EndOper)
                && bags
                    .windows(2)
                    .all(|b| b[1].modulator_id - b[0].modulator_id <= 64)
                && gens[..gens.len() - 1].iter().all(|g| {
                    if g.ty == GeneratorType::Instrument || g.ty == GeneratorType::SampleID {
                        g.ty == link
                            && g.amount
                                .as_u16()
                                .is_some_and(|id| usize::from(*id) < link_count)
                    } else {
                        true
                    }
                })
        }

        fn zones(
            bags: &[Bag],
            mods: &[Modulator],
            gens: &[Generator],
            start: u16,
            end: u16,
        ) -> Vec<Zone> {
            bags[usize::from(start)..=usize::from(end)]
                .windows(2)
                .map(|pair| {
                    let [a, b] = [&pair[0], &pair[1]];
                    Zone {
                        mod_list: mods[usize::from(a.modulator_id)..usize::from(b.modulator_id)]
                            .to_vec(),
                        gen_list: gens[usize::from(a.generator_id)..usize::from(b.generator_id)]
                            .to_vec(),
                    }
                })
                .collect()
        }

        let mut h = data.hydra;
        let pcm = data
            .sample_data
            .smpl
            .as_ref()
            .ok_or(Error::InvalidStructure)?
            .len
            / 2;
        if h.preset_headers.len() < 2
            || h.instrument_headers.len() < 2
            || h.sample_headers.len() < 2
            || h.preset_headers.last().is_none_or(|p| p.name != "EOP")
            || h.instrument_headers.last().is_none_or(|i| i.name != "EOI")
            || h.sample_headers.last().is_none_or(|s| s.name != "EOS")
            || !valid_zones(
                h.preset_headers.iter().map(|p| p.bag_id),
                &h.preset_bags,
                &h.preset_modulators,
                &h.preset_generators,
                GeneratorType::Instrument,
                h.instrument_headers.len() - 1,
            )
            || !valid_zones(
                h.instrument_headers.iter().map(|i| i.bag_id),
                &h.instrument_bags,
                &h.instrument_modulators,
                &h.instrument_generators,
                GeneratorType::SampleID,
                h.sample_headers.len() - 1,
            )
        {
            return Err(Error::InvalidStructure);
        }

        let mut sample_headers = std::mem::take(&mut h.sample_headers);
        sample_headers.pop();
        let mut loop_work = 0u64;
        for s in &sample_headers {
            if (s.sample_type.is_left() || s.sample_type.is_right() || s.sample_type.is_linked())
                && usize::from(s.sample_link) >= sample_headers.len()
            {
                return Err(Error::InvalidStructure);
            }
            if s.sample_type.is_rom() {
                continue;
            }
            if s.sample_type.is_vorbis()
                || s.start > s.end
                || s.end >= pcm
                || s.loop_start > s.loop_end
                || s.loop_end > pcm
                || !(1..=192_000).contains(&s.sample_rate)
            {
                return Err(Error::InvalidStructure);
            }
            loop_work += u64::from(s.loop_end - s.loop_start);
        }
        if loop_work > u64::from(pcm) * 2 + 1024 * 1024 {
            return Err(Error::InvalidStructure);
        }

        let presets: Vec<_> = h
            .preset_headers
            .windows(2)
            .map(|p| Preset {
                header: p[0].clone(),
                zones: zones(
                    &h.preset_bags,
                    &h.preset_modulators,
                    &h.preset_generators,
                    p[0].bag_id,
                    p[1].bag_id,
                ),
            })
            .collect();
        let instruments: Vec<_> = h
            .instrument_headers
            .windows(2)
            .map(|i| Instrument {
                header: i[0].clone(),
                zones: zones(
                    &h.instrument_bags,
                    &h.instrument_modulators,
                    &h.instrument_generators,
                    i[0].bag_id,
                    i[1].bag_id,
                ),
            })
            .collect();
        for (zone_list, link) in presets
            .iter()
            .map(|p| (&p.zones, GeneratorType::Instrument))
            .chain(
                instruments
                    .iter()
                    .map(|i| (&i.zones, GeneratorType::SampleID)),
            )
        {
            let global_mods = zone_list
                .first()
                .filter(|z| !z.gen_list.iter().any(|g| g.ty == link))
                .map_or(0, |z| z.mod_list.len());
            if zone_list
                .iter()
                .skip(usize::from(global_mods != 0))
                .any(|z| z.mod_list.len() + global_mods > 64)
            {
                return Err(Error::InvalidStructure);
            }
        }
        for p in &presets {
            let expanded =
                p.zones
                    .iter()
                    .filter_map(Zone::instrument)
                    .try_fold(0usize, |sum, id| {
                        let total = sum + instruments[usize::from(*id)].zones.len();
                        (total <= 4096).then_some(total)
                    });
            if expanded.is_none() {
                return Err(Error::InvalidStructure);
            }
        }
        Ok(Self {
            info: data.info,
            presets,
            instruments,
            sample_headers,
            sample_data: data.sample_data,
        })
    }

    pub fn sort_presets(mut self) -> Self {
        self.presets
            .sort_by_key(|p| (p.header.bank, p.header.preset));
        self
    }
}

#[derive(Debug, Clone)]
pub struct Zone {
    pub mod_list: Vec<Modulator>,
    pub gen_list: Vec<Generator>,
}

impl Zone {
    pub fn key_range(&self) -> Option<&GeneratorAmountRange> {
        self.gen_list
            .iter()
            .find(|g| g.ty == GeneratorType::KeyRange)
            .and_then(|g| g.amount.as_range())
    }
    pub fn vel_range(&self) -> Option<&GeneratorAmountRange> {
        self.gen_list
            .iter()
            .find(|g| g.ty == GeneratorType::VelRange)
            .and_then(|g| g.amount.as_range())
    }
    pub fn instrument(&self) -> Option<&u16> {
        self.gen_list
            .iter()
            .find(|g| g.ty == GeneratorType::Instrument)
            .and_then(|g| g.amount.as_u16())
    }
    pub fn sample(&self) -> Option<&u16> {
        self.gen_list
            .iter()
            .find(|g| g.ty == GeneratorType::SampleID)
            .and_then(|g| g.amount.as_u16())
    }
}

/// In SoundFont™ world where specification might as well be a suggestion
/// we have to support people putting random values in random places.
///
/// In places where spec valolations commonly occcu we use [`SfEnum`].
/// When value is spec compliant it will be [`SfEnum::Value`],
/// otherwise the value will be stored as a raw int in [`SfEnum::Unknown`].
#[derive(Debug, PartialEq, Eq, Copy, Clone)]
pub enum SfEnum<T, RAW> {
    Value(T),
    Unknown(RAW),
}

impl<T: PartialEq, RAW> PartialEq<T> for SfEnum<T, RAW> {
    #[inline]
    fn eq(&self, other: &T) -> bool {
        if let Self::Value(ty) = self {
            ty == other
        } else {
            false
        }
    }
}
