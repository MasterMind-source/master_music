use crate::{model::*, sound::auth::FileIdentity, state};
use rubato::{FftFixedInOut, Resampler};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::File,
    io::{BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use symphonia::core::{
    audio::SampleBuffer, codecs::DecoderOptions, errors::Error, formats::FormatOptions,
    io::MediaSourceStream, meta::MetadataOptions, probe::Hint,
};
pub const MAX_AUDIO_FRAMES: usize = 16 * 1024 * 1024;
// Each region is charged for its entire source, even if cropped or shared.
pub fn decode_frames(region: &AudioRegion, rate: u32) -> Res<usize> {
    let source = usize::try_from(region.source_frames).map_err(|_| "audio_budget_exceeded")?;
    let resampled =
        (source as f64 * rate as f64 / region.source_sample_rate as f64).round() as usize;
    Ok(source.max(resampled))
}

const MAX_SOURCE_BYTES: u64 = 512 * 1024 * 1024;
pub struct Decoded {
    pub hash: String,
    pub rate: u32,
    pub frames: usize,
    pub samples: Vec<[f32; 2]>,
}
fn open_audio(path: &Path, code: &str) -> Res<(PathBuf, File)> {
    let canonical = path.canonicalize().map_err(|_| code)?;
    let file = state::regular_file(&canonical).map_err(|_| code)?;
    if file.metadata().map_err(|_| code)?.len() > MAX_SOURCE_BYTES {
        return err("audio_budget_exceeded");
    }
    Ok((canonical, file))
}
fn digest(file: &mut File, code: &str) -> Res<String> {
    let mut hash = Sha256::new();
    let bytes = std::io::copy(&mut file.take(MAX_SOURCE_BYTES + 1), &mut hash).map_err(|_| code)?;
    if bytes > MAX_SOURCE_BYTES {
        return err("audio_budget_exceeded");
    }
    Ok(format!("{:x}", hash.finalize()))
}
pub fn verify(a: &AudioRegion) -> Res<()> {
    let code = "audio_source_missing";
    let (_, mut file) = open_audio(Path::new(&a.source_path), code)?;
    if digest(&mut file, code)? != a.sha256 {
        return err("audio_source_changed");
    }
    Ok(())
}

struct AudioSource {
    canonical_path: PathBuf,
    file: File,
    identity: FileIdentity,
    hash: String,
    missing: &'static str,
}

impl AudioSource {
    fn open(path: &Path, expected: Option<&AudioRegion>, bytes_read: &mut u64) -> Res<Self> {
        let missing = if expected.is_some() {
            "audio_source_missing"
        } else {
            "audio_missing"
        };
        let (canonical_path, mut file) = open_audio(path, missing)?;
        let initial = file.metadata().map_err(|_| missing)?;
        *bytes_read = bytes_read
            .checked_add(initial.len())
            .filter(|&n| n <= MAX_SOURCE_BYTES)
            .ok_or("audio_budget_exceeded")?;
        let identity = FileIdentity::read(&file, missing)?;
        let hash = digest(&mut file, missing)?;
        if expected.is_some_and(|a| a.sha256 != hash) {
            return err("audio_source_changed");
        }
        Ok(Self {
            canonical_path,
            file,
            identity,
            hash,
            missing,
        })
    }
}

fn verify_identity(file: &File, identity: FileIdentity, missing: &str) -> Res<()> {
    if FileIdentity::read(file, missing)? != identity {
        return err("audio_source_changed");
    }
    Ok(())
}

#[derive(PartialEq, Eq, Hash)]
struct SourceKey {
    canonical_path: PathBuf,
    identity: FileIdentity,
    hash: String,
    source_rate: u32,
    source_frames: u64,
    target_rate: u32,
}

#[derive(Default)]
pub(super) struct RenderAudioCache {
    sources: HashMap<SourceKey, Arc<Vec<[f32; 2]>>>,
    bytes_read: u64,
    #[cfg(test)]
    decode_count: usize,
}

impl RenderAudioCache {
    pub(super) fn load(&mut self, region: &AudioRegion, rate: u32) -> Res<Arc<Vec<[f32; 2]>>> {
        let path = Path::new(&region.source_path);
        // Charge and hash every region, including cache hits.
        let source = AudioSource::open(path, Some(region), &mut self.bytes_read)?;
        let key = SourceKey {
            canonical_path: source.canonical_path.clone(),
            identity: source.identity,
            hash: source.hash.clone(),
            source_rate: region.source_sample_rate,
            source_frames: region.source_frames,
            target_rate: rate,
        };
        if let Some(samples) = self.sources.get(&key) {
            verify_identity(&source.file, source.identity, source.missing)?;
            return Ok(Arc::clone(samples));
        }

        let decoded = decode_source(path, source, rate, MAX_AUDIO_FRAMES, Some(region))?;
        #[cfg(test)]
        {
            self.decode_count += 1;
        }
        let samples = Arc::new(decoded.samples);
        self.sources.insert(key, Arc::clone(&samples));
        Ok(samples)
    }
}

pub fn decode(
    path: &Path,
    rate: u32,
    limit: usize,
    expected: Option<&AudioRegion>,
    bytes_read: &mut u64,
) -> Res<Decoded> {
    let source = AudioSource::open(path, expected, bytes_read)?;
    decode_source(path, source, rate, limit, expected)
}

fn decode_source(
    path: &Path,
    source: AudioSource,
    rate: u32,
    limit: usize,
    expected: Option<&AudioRegion>,
) -> Res<Decoded> {
    let mut samples = Vec::new();
    let (hash, source_rate, frames) =
        walk_audio(path, source, limit, expected, |_, _, channels, data| {
            samples
                .try_reserve(data.len() / channels)
                .map_err(|_| "audio_budget_exceeded")?;
            for frame in data.chunks_exact(channels) {
                let l = finite_source(frame[0]);
                let r = if channels == 1 {
                    l
                } else {
                    finite_source(frame[1])
                };
                samples.push([l, r]);
            }
            Ok(())
        })?;
    let limit = limit.min(MAX_AUDIO_FRAMES);
    if source_rate != rate {
        samples = resample(&samples, source_rate, rate, limit)?;
    }
    Ok(Decoded {
        hash,
        rate: source_rate,
        frames,
        samples,
    })
}

fn finite_source(sample: f32) -> f32 {
    if sample.is_finite() {
        sample
    } else {
        0.
    }
}
fn walk_audio(
    path: &Path,
    source: AudioSource,
    limit: usize,
    expected: Option<&AudioRegion>,
    mut visit: impl FnMut(usize, u32, usize, &[f32]) -> Res<()>,
) -> Res<(String, u32, usize)> {
    let AudioSource {
        file: mut source,
        identity,
        hash,
        missing,
        ..
    } = source;
    let file = source.try_clone().map_err(|_| missing)?;
    source
        .seek(SeekFrom::Start(0))
        .map_err(|_| "audio_import_failed")?;
    let limit = limit.min(MAX_AUDIO_FRAMES);
    let mss = MediaSourceStream::new(Box::new(source), Default::default());
    let mut hint = Hint::new();
    if let Some(e) = path.extension().and_then(|s| s.to_str()) {
        hint.with_extension(e);
    }
    let p = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|_| "audio_import_failed")?;
    let mut fmt = p.format;
    let track = fmt.default_track().ok_or("audio_import_failed")?;
    let id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|_| "audio_import_failed")?;
    let mut frames = 0usize;
    let mut source_rate = 0;
    loop {
        let packet = match fmt.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(_) => return err("audio_import_failed"),
        };
        if packet.track_id() != id {
            continue;
        }
        let data = decoder.decode(&packet).map_err(|_| "audio_import_failed")?;
        let spec = *data.spec();
        let channels = spec.channels.count();
        if channels == 0 || channels > 2 {
            return err("audio_channels_unsupported");
        }
        if source_rate != 0 && source_rate != spec.rate {
            return err("audio_import_failed");
        }
        source_rate = spec.rate;
        if !(8000..=192000).contains(&source_rate)
            || data.capacity() > 1024 * 1024
            || frames.saturating_add(data.frames()) > limit
        {
            return err("audio_budget_exceeded");
        }
        let mut buf = SampleBuffer::<f32>::new(data.capacity() as u64, spec);
        buf.copy_interleaved_ref(data);
        visit(frames, source_rate, channels, buf.samples())?;
        frames += buf.samples().len() / channels;
    }
    if source_rate == 0 || frames == 0 {
        return err("audio_import_failed");
    }
    verify_identity(&file, identity, missing)?;
    if expected
        .is_some_and(|a| a.source_sample_rate != source_rate || a.source_frames != frames as u64)
    {
        return err("audio_source_changed");
    }
    Ok((hash, source_rate, frames))
}

/// Source-amplitude envelope in the region's project-frame window, independent of the mix.
pub fn waveform(a: &AudioRegion, rate: u32, bytes_read: &mut u64) -> Res<Vec<f32>> {
    let stride = a.length_samples.div_ceil(256).max(1);
    let mut peaks = vec![0f32; a.length_samples.div_ceil(stride) as usize];
    let end = a
        .offset_samples
        .checked_add(a.length_samples)
        .ok_or("invalid_audio_crop")?;
    let path = Path::new(&a.source_path);
    let source = AudioSource::open(path, Some(a), bytes_read)?;
    walk_audio(
        path,
        source,
        MAX_AUDIO_FRAMES,
        Some(a),
        |first, source_rate, channels, data| {
            for (i, frame) in data.chunks_exact(channels).enumerate() {
                let n = (first + i) as u64;
                let from = (n * rate as u64 / source_rate as u64).max(a.offset_samples);
                let to = ((n + 1) * rate as u64)
                    .div_ceil(source_rate as u64)
                    .min(end);
                if from >= to {
                    continue;
                }
                let peak = frame
                    .iter()
                    .map(|v| finite_source(*v).abs())
                    .fold(0f32, f32::max);
                let left = ((from - a.offset_samples) / stride) as usize;
                let right = ((to - 1 - a.offset_samples) / stride) as usize;
                for slot in &mut peaks[left..=right] {
                    *slot = slot.max(peak);
                }
            }
            Ok(())
        },
    )?;
    Ok(peaks)
}
pub(crate) fn resample(input: &[[f32; 2]], from: u32, to: u32, limit: usize) -> Res<Vec<[f32; 2]>> {
    let target = (input.len() as f64 * to as f64 / from as f64).round() as usize;
    if target > limit {
        return err("audio_budget_exceeded");
    }
    let mut r = FftFixedInOut::<f32>::new(from as usize, to as usize, 1024, 2)
        .map_err(|_| "audio_resample_failed")?;
    let chunk = r.input_frames_next();
    let delay = r.output_delay();
    let mut channels = [Vec::new(), Vec::new()];
    let mut pos = 0;
    while channels[0].len() < target + delay {
        let mut block = vec![vec![0.; chunk]; 2];
        for i in 0..chunk {
            if let Some(s) = input.get(pos + i) {
                block[0][i] = s[0];
                block[1][i] = s[1];
            }
        }
        let out = r
            .process(&block, None)
            .map_err(|_| "audio_resample_failed")?;
        for ch in 0..2 {
            channels[ch].extend_from_slice(&out[ch]);
        }
        pos += chunk;
    }
    let samples: Vec<_> = (delay..delay + target)
        .map(|i| [channels[0][i], channels[1][i]])
        .collect();
    validate_samples(&samples)?;
    Ok(samples)
}

pub fn validate_samples(samples: &[[f32; 2]]) -> Res<()> {
    if samples.iter().flatten().all(|s| s.is_finite()) {
        Ok(())
    } else {
        err("non_finite_audio")
    }
}

pub fn wav_bytes(frames: usize) -> Res<u32> {
    frames
        .checked_mul(8)
        .filter(|&bytes| bytes <= u32::MAX as usize - 36)
        .map(|bytes| bytes as u32)
        .ok_or("wav_capacity_exceeded".into())
}

const WRITE_BUFFER: usize = 8192;
pub(super) const WRITER_BYTES: usize = size_of::<Wav>() + WRITE_BUFFER;

pub struct Wav<'a> {
    output: Option<(state::Stage<'a>, BufWriter<File>)>,
    remaining: usize,
    trim: Option<f32>,
    metrics: Metrics,
}

fn wav_io_error(error: std::io::Error, fallback: &str) -> String {
    use std::io::ErrorKind;
    match error.kind() {
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => "export_disk_full",
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => "export_permission_denied",
        _ => fallback,
    }
    .into()
}

impl<'a> Wav<'a> {
    pub fn new(
        target: Option<&'a state::Target>,
        rate: u32,
        frames: usize,
        modern: bool,
        trim: Option<f32>,
    ) -> Res<Self> {
        let Some(target) = target else {
            return Ok(Self {
                output: None,
                remaining: frames,
                trim,
                metrics: Metrics::new(rate, modern),
            });
        };
        let bytes = wav_bytes(frames)?;
        let (stage, file) =
            target.stage_with_open_error(|error| wav_io_error(error, "atomic_open_failed"))?;
        let mut writer = BufWriter::with_capacity(WRITE_BUFFER, file);
        let byte_rate = rate.checked_mul(8).ok_or("export_failed")?;
        let fields: &[&[u8]] = &[
            b"RIFF",
            &(bytes + 36).to_le_bytes(),
            b"WAVEfmt ",
            &16u32.to_le_bytes(),
            &3u16.to_le_bytes(),
            &2u16.to_le_bytes(),
            &rate.to_le_bytes(),
            &byte_rate.to_le_bytes(),
            &8u16.to_le_bytes(),
            &32u16.to_le_bytes(),
            b"data",
            &bytes.to_le_bytes(),
        ];
        for field in fields {
            writer
                .write_all(field)
                .map_err(|error| wav_io_error(error, "export_failed"))?;
        }
        Ok(Self {
            output: Some((stage, writer)),
            remaining: frames,
            trim,
            metrics: Metrics::new(rate, modern),
        })
    }

    pub fn write(&mut self, samples: &mut [[f32; 2]]) -> Res<()> {
        self.remaining = self
            .remaining
            .checked_sub(samples.len())
            .ok_or("export_failed")?;
        // Only the final Master writer receives trim. Both mixers have already
        // applied automation and the last limiter, including the tail.
        if let Some(gain) = self.trim {
            for sample in samples.iter_mut().flatten() {
                *sample *= gain;
            }
        }
        // Metrics and encoding use the same validated floating-point samples.
        self.metrics.add(samples)?;
        let Some((_, writer)) = &mut self.output else {
            return Ok(());
        };
        for frame in samples {
            for sample in frame {
                writer
                    .write_all(&sample.to_le_bytes())
                    .map_err(|error| wav_io_error(error, "export_failed"))?;
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> Res<(Option<state::Stage<'a>>, Metrics)> {
        if self.remaining != 0 {
            return err("export_failed");
        }
        let stage = if let Some((stage, mut writer)) = self.output {
            writer
                .flush()
                .map_err(|error| wav_io_error(error, "export_failed"))?;
            writer
                .get_ref()
                .sync_all()
                .map_err(|error| wav_io_error(error, "export_failed"))?;
            Some(stage)
        } else {
            None
        };
        if let Some(mut meter) = self.metrics.meter.take() {
            self.metrics.ebu = meter.report(self.metrics.rms());
        }
        Ok((stage, self.metrics))
    }
}

pub struct Metrics {
    meter: Option<super::meter::Meter>,
    pub ebu: serde_json::Value,
    rate: u32,
    frames: usize,
    peak: f64,
    sum: f64,
    clipped: u64,
    window_len: usize,
    window_frames: usize,
    window_power: f64,
    active: usize,
    windows: usize,
}
impl Metrics {
    fn new(rate: u32, modern: bool) -> Self {
        Self {
            meter: modern.then(|| super::meter::Meter::new(rate)),
            ebu: serde_json::Value::Null,
            rate,
            frames: 0,
            peak: 0.,
            sum: 0.,
            clipped: 0,
            window_len: (rate as usize / 20).max(1),
            window_frames: 0,
            window_power: 0.,
            active: 0,
            windows: 0,
        }
    }
    fn add(&mut self, samples: &[[f32; 2]]) -> Res<()> {
        validate_samples(samples)?;
        if let Some(meter) = &mut self.meter {
            meter.add(samples);
        }
        self.frames += samples.len();
        for frame in samples {
            for &sample in frame {
                let x = sample as f64;
                self.peak = self.peak.max(x.abs());
                self.sum += x * x;
                self.window_power += x * x;
                self.clipped += u64::from(x.abs() >= 1.);
            }
            self.window_frames += 1;
            if self.window_frames == self.window_len {
                self.active += usize::from(self.window_active());
                self.windows += 1;
                self.window_frames = 0;
                self.window_power = 0.;
            }
        }
        Ok(())
    }
    fn window_active(&self) -> bool {
        self.window_power > 1e-6 * (self.window_frames * 2) as f64
    }
    fn rms(&self) -> f64 {
        (self.sum / (self.frames.max(1) * 2) as f64).sqrt()
    }
    pub fn basic(&self) -> serde_json::Value {
        let rms = self.rms();
        serde_json::json!({"sample_rate":self.rate,"channels":2,"frames":self.frames,
            "duration_seconds":self.frames as f64/self.rate as f64,"peak":self.peak,"rms":rms,
            "clipped":self.clipped,"non_silent":self.peak>1e-3&&rms>1e-4})
    }
    pub fn acoustic(&self) -> serde_json::Value {
        let active = self.active + usize::from(self.window_active());
        let windows = self.windows + usize::from(self.window_frames != 0);
        let db = |v: f64| 20. * v.max(1e-6).log10();
        let peak = db(self.peak);
        let rms = db(self.rms());
        let mut result = serde_json::json!({"peak_dbfs":peak,"rms_dbfs":rms,
            "active_ratio":active as f64/windows.max(1) as f64,"clipping":self.clipped>0,
            "clipped_samples":self.clipped,"silent":active==0,
            "suggested_gain_db":if active==0 {0.}else{(-3.-peak).min(-18.-rms).clamp(-120.,6.)}});
        if !self.ebu.is_null() {
            result["ebu_r128"] = self.ebu.clone();
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn region_fixture(path: &Path) -> AudioRegion {
        crate::test_fixtures::wav(path, 24000, 16, false, 1);
        let source = decode(path, 48000, MAX_AUDIO_FRAMES, None, &mut 0).unwrap();
        AudioRegion {
            region_id: "region-1".into(),
            position_samples: 0,
            length_samples: source.samples.len() as u64,
            source: "source.wav".into(),
            source_path: path.to_str().unwrap().into(),
            source_sample_rate: source.rate,
            source_frames: source.frames as u64,
            sha256: source.hash,
            offset_samples: 0,
        }
    }

    #[test]
    fn audio_region_pcm_decodes_once_for_canonical_alias_and_different_crop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.wav");
        let region = region_fixture(&path);
        let mut copy = region.clone();
        copy.region_id = "region-2".into();
        copy.position_samples = 400;
        copy.offset_samples = 200;
        copy.length_samples = 500;
        fs::create_dir(dir.path().join("sub")).unwrap();
        copy.source_path = dir
            .path()
            .join("sub/../source.wav")
            .to_str()
            .unwrap()
            .into();

        let mut cache = RenderAudioCache::default();
        let pcm = cache.load(&region, 48000).unwrap();
        let reused = cache.load(&copy, 48000).unwrap();
        assert!(Arc::ptr_eq(&pcm, &reused));
        assert_eq!(cache.decode_count, 1);
        assert_eq!(pcm.len() as u64, region.length_samples);
        assert_eq!(cache.bytes_read, 2 * fs::metadata(&path).unwrap().len());

        let native = cache.load(&copy, 24000).unwrap();
        assert!(!Arc::ptr_eq(&pcm, &native));
        assert_eq!(native.len() as u64, region.source_frames);
        assert_eq!(cache.decode_count, 2);

        // A hard link has the same contents and file identity but a different canonical path.
        let link = dir.path().join("link.wav");
        fs::hard_link(&path, &link).unwrap();
        let current = cache.load(&region, 48000).unwrap();
        copy.source_path = link.to_str().unwrap().into();
        let linked = cache.load(&copy, 48000).unwrap();
        assert!(!Arc::ptr_eq(&current, &linked));
        assert_eq!(*current, *linked);
    }

    #[test]
    fn audio_region_pcm_rechecks_digest_identity_and_source_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.wav");
        let region = region_fixture(&path);
        let mut cache = RenderAudioCache::default();
        let pcm = cache.load(&region, 48000).unwrap();

        let mut wrong = region.clone();
        wrong.source_frames += 1;
        assert_eq!(
            cache.load(&wrong, 48000).unwrap_err(),
            "audio_source_changed"
        );
        wrong.source_frames = region.source_frames;
        wrong.source_sample_rate += 1;
        assert_eq!(
            cache.load(&wrong, 48000).unwrap_err(),
            "audio_source_changed"
        );

        let original = dir.path().join("original.wav");
        fs::rename(&path, &original).unwrap();
        fs::copy(&original, &path).unwrap();
        let replaced = cache.load(&region, 48000).unwrap();
        assert!(!Arc::ptr_eq(&pcm, &replaced));
        assert_eq!(*pcm, *replaced);

        let mut changed = fs::read(&path).unwrap();
        *changed.last_mut().unwrap() ^= 1;
        fs::write(&path, changed).unwrap();
        assert_eq!(
            cache.load(&region, 48000).unwrap_err(),
            "audio_source_changed"
        );
    }

    #[test]
    fn audio_region_pcm_charges_source_bytes_on_cache_hits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.wav");
        let region = region_fixture(&path);
        let mut cache = RenderAudioCache::default();
        cache.load(&region, 48000).unwrap();

        let source_bytes = fs::metadata(path).unwrap().len();
        cache.bytes_read = MAX_SOURCE_BYTES - source_bytes;
        cache.load(&region, 48000).unwrap();
        assert_eq!(cache.bytes_read, MAX_SOURCE_BYTES);
        assert_eq!(
            cache.load(&region, 48000).unwrap_err(),
            "audio_budget_exceeded"
        );
        assert_eq!(cache.decode_count, 1);
    }
}
