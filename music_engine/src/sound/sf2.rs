use super::{
    auth::{AuthorizedFile, FileIdentity},
    pool::{Asset, Key, RenderBudget, Resident, SamplePool},
};
use crate::model::*;
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{BufReader, Read, Seek, SeekFrom},
    sync::Arc,
};

const MAX_METADATA_SCRATCH: usize = 64 * 1024 * 1024;

pub(super) const MAX_FONT_BYTES: usize = super::pool::INSTRUMENT_BYTES;
pub const MAX_SAMPLE_RATE: u32 = 96_000;

/// Walk just the RIFF directory and preset headers for catalog operations.
pub fn presets(mut f: &File) -> Res<Vec<Value>> {
    f.seek(SeekFrom::Start(0))
        .map_err(|_| "sound_unsupported")?;
    let size = f.metadata().map_err(|_| "sf2_missing")?.len();
    let mut h = [0; 12];
    f.read_exact(&mut h).map_err(|_| "sound_unsupported")?;
    let end = u32::from_le_bytes(h[4..8].try_into().unwrap()) as u64 + 8;
    if &h[..4] != b"RIFF" || &h[8..] != b"sfbk" || end != size || end < 12 {
        return err("sound_unsupported");
    }

    fn chunks(
        mut f: &File,
        mut pos: u64,
        end: u64,
        limit: usize,
        mut visit: impl FnMut([u8; 4], u64, u64) -> Res<()>,
    ) -> Res<()> {
        for _ in 0..limit {
            if pos == end {
                return Ok(());
            }
            if end - pos < 8 {
                break;
            }
            f.seek(SeekFrom::Start(pos))
                .map_err(|_| "sound_unsupported")?;
            let mut h = [0; 8];
            f.read_exact(&mut h).map_err(|_| "sound_unsupported")?;
            let len = u32::from_le_bytes(h[4..].try_into().unwrap()) as u64;
            let data = pos + 8;
            pos = data + len + len % 2;
            if pos > end {
                break;
            }
            visit(h[..4].try_into().unwrap(), data, len)?;
        }
        if pos == end {
            Ok(())
        } else {
            err("sound_unsupported")
        }
    }

    let mut result = None;
    chunks(f, 12, end, 3, |tag, data, len| {
        if &tag != b"LIST" || len < 4 {
            return err("sound_unsupported");
        }
        let mut kind = [0; 4];
        f.read_exact(&mut kind).map_err(|_| "sound_unsupported")?;
        if &kind != b"pdta" {
            return Ok(());
        }
        chunks(f, data + 4, data + len, 9, |tag, _, len| {
            if &tag != b"phdr" {
                return Ok(());
            }
            if result.is_some() || len < 76 || len % 38 != 0 || len > 38 * 32768 {
                return err("sound_unsupported");
            }
            let count = len as usize / 38;
            let mut ps = Vec::with_capacity(count - 1);
            let mut r = [0; 38];
            for _ in 0..count - 1 {
                f.read_exact(&mut r).map_err(|_| "sound_unsupported")?;
                let label = String::from_utf8_lossy(&r[..20])
                    .trim_end_matches('\0')
                    .trim()
                    .to_owned();
                let program = u16::from_le_bytes(r[20..22].try_into().unwrap());
                let bank = u16::from_le_bytes(r[22..24].try_into().unwrap());
                if program > 127 || bank > 16383 {
                    return err("invalid_presets");
                }
                ps.push(json!({"preset_id":format!("sf2.b{bank}.p{program}"),"label":label,"bank":bank,"program":program,"category":if bank==128{"drums"}else{"instrument"},"midi_channel":if bank==128{9}else{0}}));
            }
            f.read_exact(&mut r).map_err(|_| "sound_unsupported")?;
            if !r.starts_with(b"EOP\0") {
                return err("sound_unsupported");
            }
            result = Some(ps);
            Ok(())
        })
    })?;
    result.ok_or("sound_unsupported".into())
}

pub(super) fn check_size(file: &AuthorizedFile) -> Res<()> {
    if file.identity.len > MAX_FONT_BYTES as u64 {
        return err("sound_invalid");
    }
    Ok(())
}

pub(crate) fn load(file: AuthorizedFile, budget: &mut RenderBudget) -> Res<Arc<Resident>> {
    file.verify()?;
    let key = Key::Sf2(file.identity);
    let asset = load_fd(&file.file, file.identity)?;
    file.verify()?;
    let Asset::Sf2(font) = &asset.asset else {
        unreachable!()
    };
    budget.pin(key, font.memory_bytes())?;
    Ok(asset)
}

fn load_fd(file: &File, identity: FileIdentity) -> Res<Arc<Resident>> {
    if identity.len > MAX_FONT_BYTES as u64 {
        return err("sound_invalid");
    }
    load_in_pool(SamplePool::global(), file, identity)
}

fn load_in_pool(pool: &SamplePool, file: &File, identity: FileIdentity) -> Res<Arc<Resident>> {
    pool.load(Key::Sf2(identity), |admission| {
        admission.reserve(0, MAX_METADATA_SCRATCH)?;
        let mut reader = BufReader::new(file);
        let mut reserved = Ok(());
        let font = oxisynth::SoundFont::load_with_budget(&mut reader, |bytes| {
            reserved = admission.reserve(bytes, MAX_METADATA_SCRATCH);
            reserved.is_ok()
        });
        reserved?;
        let font = font.map_err(|_| "preset_load_failed")?;
        if FileIdentity::read(file, "sf2_missing")? != identity {
            return err("sound_invalid");
        }
        let bytes = font.memory_bytes();
        Ok((Asset::Sf2(font), bytes))
    })
}

pub(crate) fn pitch_bend(event: crate::model::PitchBendEvent) -> oxisynth::MidiEvent {
    oxisynth::MidiEvent::PitchBend {
        channel: event.channel,
        value: event.raw(),
    }
}

pub fn synth(
    font: &oxisynth::SoundFont,
    rate: u32,
    bank: u32,
    program: u8,
    channel: u8,
) -> Res<oxisynth::Synth> {
    if rate > MAX_SAMPLE_RATE {
        return err("unsupported_sample_rate");
    }
    let mut s = oxisynth::Synth::new(oxisynth::SynthDescriptor {
        sample_rate: rate as f32,
        reverb_active: false,
        chorus_active: false,
        gain: 1.,
        polyphony: 256,
        ..Default::default()
    })
    .map_err(|_| "preset_load_failed")?;
    let id = s.add_font(font.clone(), false);
    for ch in 0..16 {
        if ch == 9 && channel != 9 && s.select_program(ch, id, 128, program).is_ok() {
            continue;
        }
        let _ = s.select_program(ch, id, bank, program);
    }
    s.select_program(channel, id, bank, program)
        .map_err(|_| "preset_load_failed")?;
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::super::auth::{open_authorized_sound_file, Scope};
    use super::*;
    use crate::test_fixtures::{riff_chunk, sf2_fixture};
    use std::io::Write;

    fn fixture() -> Vec<u8> {
        std::fs::read(sf2_fixture()).unwrap()
    }

    fn load(bytes: &[u8]) -> Res<Arc<Resident>> {
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(bytes).unwrap();
        load_fd(&file, FileIdentity::read(&file, "sf2_missing")?)
    }

    fn generator_offset(bytes: &[u8], table: std::ops::Range<usize>, opcode: u16) -> usize {
        let index = bytes[table.clone()]
            .as_chunks::<4>()
            .0
            .iter()
            .position(|entry| entry[..2] == opcode.to_le_bytes())
            .unwrap();
        table.start + index * 4
    }

    #[test]
    fn malformed_complete_load_rejects_riff_and_hydra_bounds() {
        let original = fixture();
        assert!(load(&original).is_ok());
        let pdta = riff_chunk(&original, 12..original.len(), b"pdta");
        let sdta = riff_chunk(&original, 12..original.len(), b"sdta");
        let phdr = riff_chunk(&original, pdta.clone(), b"phdr").start;
        let pbag = riff_chunk(&original, pdta.clone(), b"pbag").start;
        let pgen = riff_chunk(&original, pdta.clone(), b"pgen");
        let igen = riff_chunk(&original, pdta.clone(), b"igen");
        let shdr = riff_chunk(&original, pdta, b"shdr").start;
        let smpl = riff_chunk(&original, sdta.clone(), b"smpl").start;
        let instrument_ref = generator_offset(&original, pgen, 41);
        let sample_ref = generator_offset(&original, igen, 53);
        for (at, bytes) in [
            (4, u32::MAX.to_le_bytes().to_vec()),
            (smpl - 4, u32::MAX.to_le_bytes().to_vec()),
            (sdta.start - 8, 12u32.to_le_bytes().to_vec()),
            (phdr + 24, u16::MAX.to_le_bytes().to_vec()),
            (pbag + 4, u16::MAX.to_le_bytes().to_vec()),
            (pbag + 6, u16::MAX.to_le_bytes().to_vec()),
            (instrument_ref + 2, u16::MAX.to_le_bytes().to_vec()),
            (sample_ref + 2, u16::MAX.to_le_bytes().to_vec()),
            (shdr + 24, u32::MAX.to_le_bytes().to_vec()),
            (shdr + 32, u32::MAX.to_le_bytes().to_vec()),
        ] {
            let mut broken = original.clone();
            broken[at..at + bytes.len()].copy_from_slice(&bytes);
            assert_eq!(
                load(&broken).err().as_deref(),
                Some("preset_load_failed"),
                "offset {at}"
            );
        }
        let file = tempfile::tempfile().unwrap();
        file.set_len(MAX_FONT_BYTES as u64 + 1).unwrap();
        assert_eq!(
            load_fd(&file, FileIdentity::read(&file, "sf2_missing").unwrap())
                .err()
                .as_deref(),
            Some("sound_invalid")
        );
    }

    #[test]
    fn inspection_and_loading_use_the_same_open_file_after_path_replacement() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("font.sf2");
        std::fs::write(&path, fixture()).unwrap();
        let file = open_authorized_sound_file(&path, Scope::EXPLICIT, "sf2_missing")
            .unwrap()
            .file;
        std::fs::rename(&path, temp.path().join("old.sf2")).unwrap();
        std::fs::write(&path, b"invalid replacement").unwrap();
        assert!(!presets(&file).unwrap().is_empty());
        assert!(load_fd(&file, FileIdentity::read(&file, "sf2_missing").unwrap()).is_ok());
    }

    #[test]
    fn font_cache_evicts_by_bytes_and_does_not_charge_shared_pcm_twice() {
        let mut first = tempfile::tempfile().unwrap();
        let mut second = tempfile::tempfile().unwrap();
        let input = fixture();
        first.write_all(&input).unwrap();
        second.write_all(&input).unwrap();
        let a = FileIdentity::read(&first, "sf2_missing").unwrap();
        let b = FileIdentity::read(&second, "sf2_missing").unwrap();
        let probe = load_fd(&first, a).unwrap();
        let Asset::Sf2(font) = &probe.asset else {
            unreachable!()
        };
        let bytes = font.memory_bytes();
        let pool = SamplePool::new(bytes * 2 + MAX_METADATA_SCRATCH);
        let mut pinned = RenderBudget::default();
        let font_a = load_in_pool(&pool, &first, a).unwrap();
        assert!(Arc::ptr_eq(
            &font_a,
            &load_in_pool(&pool, &first, a).unwrap()
        ));
        pinned.pin(Key::Sf2(a), bytes).unwrap();
        pinned.pin(Key::Sf2(a), bytes).unwrap();
        let font_b = load_in_pool(&pool, &second, b).unwrap();
        let b_address = Arc::downgrade(&font_b);
        drop(font_b);
        let mut third = tempfile::tempfile().unwrap();
        third.write_all(&input).unwrap();
        let c = FileIdentity::read(&third, "sf2_missing").unwrap();
        let _font_c = load_in_pool(&pool, &third, c).unwrap();
        assert!(b_address.upgrade().is_none());
        assert!(Arc::ptr_eq(
            &font_a,
            &load_in_pool(&pool, &first, a).unwrap()
        ));
    }
}
