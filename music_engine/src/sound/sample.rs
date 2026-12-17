use super::{
    auth::AuthorizedFile,
    pool::{self, Asset, Key, Resident, SamplePool},
};
use crate::{dsp::audio_io, model::*};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    sync::Arc,
};
use symphonia::core::{
    audio::SampleBuffer,
    codecs::DecoderOptions,
    errors::Error,
    formats::{FormatOptions, FormatReader},
    io::MediaSourceStream,
    meta::MetadataOptions,
    probe::Hint,
};

const INVALID: &str = "invalid_sample_header";
const MAX_HEADER_BYTES: u64 = 4 * 1024 * 1024;
const MAX_HEADER_CHUNKS: usize = 256;

pub(super) struct SampleSource {
    pub file: AuthorizedFile,
    pub frames: usize,
    pub rate: u32,
    channels: usize,
}

pub(crate) struct DecodedSample {
    pub samples: Vec<[f32; 2]>,
    pub sample_rate: u32,
}

fn read<const N: usize>(file: &mut impl Read) -> Res<[u8; N]> {
    let mut bytes = [0; N];
    file.read_exact(&mut bytes).map_err(|_| INVALID)?;
    Ok(bytes)
}

fn seek(file: &mut impl Seek, offset: u64) -> Res<()> {
    file.seek(SeekFrom::Start(offset)).map_err(|_| INVALID)?;
    Ok(())
}

// Bound metadata traversal before handing the stream to Symphonia. In WAV,
// also check that the declared PCM extent fits the physically opened file.
fn container(mut file: &File, size: u64) -> Res<Option<usize>> {
    seek(&mut file, 0)?;
    match &read::<4>(&mut file)? {
        b"RIFF" => {
            let end = 8 + u64::from(u32::from_le_bytes(read(&mut file)?));
            if &read::<4>(&mut file)? != b"WAVE" || end > size || end < 12 {
                return err(INVALID);
            }
            let mut offset = 12;
            let mut alignment = None;
            let mut frames = None;
            for _ in 0..MAX_HEADER_CHUNKS {
                if offset == end && frames.is_some() {
                    return Ok(frames);
                }
                if offset + 8 > end || (frames.is_none() && offset > MAX_HEADER_BYTES) {
                    return err(INVALID);
                }
                seek(&mut file, offset)?;
                let kind = read::<4>(&mut file)?;
                let len = u64::from(u32::from_le_bytes(read(&mut file)?));
                let data = offset + 8;
                offset = data + len + len % 2;
                // Some writers omit padding on a final odd-sized data chunk.
                if offset == end + 1 && data + len == end {
                    offset = end;
                }
                if offset > end
                    || (frames.is_none() && &kind != b"data" && offset > MAX_HEADER_BYTES)
                {
                    return err(INVALID);
                }
                match &kind {
                    b"fmt " if frames.is_none() && alignment.is_none() && len >= 16 => {
                        let fmt = read::<16>(&mut file)?;
                        let channels = u16::from_le_bytes(fmt[2..4].try_into().unwrap());
                        let rate = u32::from_le_bytes(fmt[4..8].try_into().unwrap());
                        let byte_rate = u32::from_le_bytes(fmt[8..12].try_into().unwrap());
                        let align = u16::from_le_bytes(fmt[12..14].try_into().unwrap());
                        let bits = u16::from_le_bytes(fmt[14..16].try_into().unwrap());
                        let encoding = u16::from_le_bytes(fmt[..2].try_into().unwrap());
                        if !(1..=2).contains(&channels)
                            || !(8000..=192000).contains(&rate)
                            || !matches!(bits, 8 | 16 | 24 | 32 | 64)
                            || !matches!(encoding, 1 | 3 | 0xfffe)
                            || align != channels * (bits / 8)
                            || byte_rate != rate * u32::from(align)
                        {
                            return err(INVALID);
                        }
                        alignment = Some(u64::from(align));
                    }
                    b"data" if frames.is_none() => {
                        let align = alignment.ok_or(INVALID)?;
                        if len == 0 || len % align != 0 {
                            return err(INVALID);
                        }
                        frames = Some((len / align) as usize);
                    }
                    b"fmt " | b"data" => return err(INVALID),
                    _ => {}
                }
            }
            err(INVALID)
        }
        b"fLaC" => {
            let mut offset = 4;
            for block in 0..MAX_HEADER_CHUNKS {
                seek(&mut file, offset)?;
                let h = read::<4>(&mut file)?;
                let kind = h[0] & 127;
                let len = u64::from(u32::from_be_bytes([0, h[1], h[2], h[3]]));
                if (block == 0) != (kind == 0) || (kind == 0 && len != 34) || kind == 127 {
                    return err(INVALID);
                }
                offset += 4 + len;
                if offset >= size || offset > MAX_HEADER_BYTES {
                    return err(INVALID);
                }
                if h[0] & 128 != 0 {
                    return Ok(None);
                }
            }
            err(INVALID)
        }
        _ => err(INVALID),
    }
}

fn reader(file: &File) -> Res<Box<dyn FormatReader>> {
    let mut fd = file.try_clone().map_err(|_| INVALID)?;
    seek(&mut fd, 0)?;
    let stream = MediaSourceStream::new(Box::new(fd), Default::default());
    Ok(symphonia::default::get_probe()
        .format(
            &Hint::new(),
            stream,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|_| INVALID)?
        .format)
}

impl SampleSource {
    pub fn inspect(file: AuthorizedFile) -> Res<Self> {
        let wav_frames = container(&file.file, file.identity.len)?;
        let format = reader(&file.file)?;
        let params = &format.default_track().ok_or(INVALID)?.codec_params;
        let rate = params
            .sample_rate
            .filter(|r| (8000..=192000).contains(r))
            .ok_or(INVALID)?;
        let channels = params
            .channels
            .map(|c| c.count())
            .filter(|c| (1..=2).contains(c))
            .ok_or(INVALID)?;
        let frames = params
            .n_frames
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| *n > 0)
            .ok_or(INVALID)?;
        if wav_frames.is_some_and(|n| n != frames) {
            return err(INVALID);
        }
        symphonia::default::get_codecs()
            .make(params, &DecoderOptions::default())
            .map_err(|_| INVALID)?;
        file.verify()?;
        Ok(Self {
            file,
            frames,
            rate,
            channels,
        })
    }

    pub fn target_frames(&self, rate: u32) -> usize {
        scale_frames(self.frames, self.rate, rate)
    }

    pub fn bytes(&self, rate: u32) -> usize {
        self.target_frames(rate)
            .saturating_mul(size_of::<[f32; 2]>())
    }

    pub fn load(&self, rate: u32) -> Res<Arc<Resident>> {
        self.file.verify()?;
        let resident =
            SamplePool::global().load(Key::Sample(self.file.identity, rate), |admission| {
                let target = self.bytes(rate);
                let scratch = if self.rate == rate {
                    4 * 1024 * 1024
                } else {
                    // Source PCM, Rubato buffers/FFT plans and channel accumulators.
                    self.frames
                        .saturating_mul(8)
                        .saturating_add(3 * target)
                        .saturating_add(64 * 1024 * 1024)
                };
                admission.reserve(target, scratch)?;
                let samples = self.decode(rate)?;
                Ok((
                    Asset::Sample(DecodedSample {
                        samples,
                        sample_rate: rate,
                    }),
                    target,
                ))
            })?;
        self.file.verify()?;
        Ok(resident)
    }

    fn decode(&self, rate: u32) -> Res<Vec<[f32; 2]>> {
        const DECODE: &str = "sample_decode_failed";
        let mut format = reader(&self.file.file)?;
        let track = format.default_track().ok_or(DECODE)?;
        let id = track.id;
        let options = DecoderOptions { verify: true };
        let mut decoder = symphonia::default::get_codecs()
            .make(&track.codec_params, &options)
            .map_err(|_| DECODE)?;
        let mut samples = Vec::new();
        samples.try_reserve_exact(self.frames).map_err(|_| {
            pool::exceeded(
                "instrument",
                pool::INSTRUMENT_BYTES,
                self.frames.saturating_mul(8),
            )
        })?;
        loop {
            let packet = match format.next_packet() {
                Ok(packet) => packet,
                Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(_) => return err(DECODE),
            };
            if packet.track_id() != id {
                continue;
            }
            let data = decoder.decode(&packet).map_err(|_| DECODE)?;
            let spec = *data.spec();
            if spec.channels.count() != self.channels
                || spec.rate != self.rate
                || samples.len().saturating_add(data.frames()) > self.frames
                || data.capacity() > 65536
            {
                return err(DECODE);
            }
            let mut pcm = SampleBuffer::<f32>::new(data.frames() as u64, spec);
            pcm.copy_interleaved_ref(data);
            for frame in pcm.samples().chunks_exact(self.channels) {
                let left = frame[0];
                let right = frame[self.channels - 1];
                if !left.is_finite() || !right.is_finite() {
                    return err("non_finite_audio");
                }
                samples.push([left, right]);
            }
        }
        if samples.len() != self.frames || decoder.finalize().verify_ok == Some(false) {
            return err(DECODE);
        }
        if rate != self.rate {
            samples = audio_io::resample(&samples, self.rate, rate, self.target_frames(rate))?;
        }
        if samples.is_empty() {
            return err(DECODE);
        }
        self.file.verify()?;
        Ok(samples)
    }
}

pub(super) fn scale_frames(frames: usize, from: u32, to: u32) -> usize {
    (frames as f64 * f64::from(to) / f64::from(from)).round() as usize
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sound::auth::{open_authorized_sound_file, Scope};
    use crate::test_fixtures::flac;
    use std::fs;

    #[test]
    fn header_and_decode_share_the_validated_descriptor_after_path_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original");
        fs::create_dir(&original).unwrap();
        let path = original.join("sample.flac");
        flac(&path);
        let source = SampleSource::inspect(
            open_authorized_sound_file(&path, Scope::EXPLICIT, "wavkit_sample_missing").unwrap(),
        )
        .unwrap();

        #[cfg(unix)]
        {
            fs::rename(&original, dir.path().join("moved")).unwrap();
            fs::create_dir(&original).unwrap();
        }
        // Windows prevents moving a directory containing an open file.
        #[cfg(windows)]
        {
            // Wait past a Windows clock tick so the rename advances NTFS ChangeTime.
            std::thread::sleep(std::time::Duration::from_millis(50));
            fs::rename(&path, dir.path().join("moved.flac")).unwrap();
        }
        fs::write(&path, b"replacement").unwrap();

        #[cfg(unix)]
        {
            let asset = source.load(48000).unwrap();
            let Asset::Sample(decoded) = &asset.asset else {
                panic!("expected decoded sample")
            };
            assert_eq!(decoded.samples.len(), source.frames);
            assert!(decoded.samples.iter().any(|frame| frame[0].abs() > 0.01));
        }
        // NTFS updates ChangeTime when the open file itself is renamed.
        #[cfg(windows)]
        assert!(matches!(source.load(48000), Err(code) if code == "sound_source_changed"));
    }
}
