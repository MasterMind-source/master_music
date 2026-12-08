use crate::{model::*, state};
use rubato::{FftFixedInOut, Resampler};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{BufWriter, Read, Seek, SeekFrom, Write},
    path::Path,
};
use symphonia::core::{
    audio::SampleBuffer, codecs::DecoderOptions, errors::Error, formats::FormatOptions,
    io::MediaSourceStream, meta::MetadataOptions, probe::Hint,
};
pub const MAX_AUDIO_FRAMES: usize = 16 * 1024 * 1024;
const MAX_SOURCE_BYTES: u64 = 512 * 1024 * 1024;
pub struct Decoded {
    pub hash: String,
    pub rate: u32,
    pub frames: usize,
    pub samples: Vec<[f32; 2]>,
}
fn open_audio(path: &Path, code: &str) -> Res<File> {
    let canonical = path.canonicalize().map_err(|_| code)?;
    let file = state::regular_file(&canonical).map_err(|_| code)?;
    if file.metadata().map_err(|_| code)?.len() > MAX_SOURCE_BYTES {
        return err("audio_budget_exceeded");
    }
    Ok(file)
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
    let mut file = open_audio(Path::new(&a.source_path), code)?;
    if digest(&mut file, code)? != a.sha256 {
        return err("audio_source_changed");
    }
    Ok(())
}
pub fn decode(
    path: &Path,
    rate: u32,
    limit: usize,
    expected: Option<&AudioRegion>,
    bytes_read: &mut u64,
) -> Res<Decoded> {
    let missing = if expected.is_some() {
        "audio_source_missing"
    } else {
        "audio_missing"
    };
    let mut source = open_audio(path, missing)?;
    let initial = source.metadata().map_err(|_| missing)?;
    *bytes_read = bytes_read
        .checked_add(initial.len())
        .filter(|&n| n <= MAX_SOURCE_BYTES)
        .ok_or("audio_budget_exceeded")?;
    let file = source.try_clone().map_err(|_| missing)?;
    let hash = digest(&mut source, missing)?;
    if expected.is_some_and(|a| a.sha256 != hash) {
        return err("audio_source_changed");
    }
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
    let mut samples = vec![];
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
            || samples.len().saturating_add(data.frames()) > limit
        {
            return err("audio_budget_exceeded");
        }
        samples
            .try_reserve(data.frames())
            .map_err(|_| "audio_budget_exceeded")?;
        let mut buf = SampleBuffer::<f32>::new(data.capacity() as u64, spec);
        buf.copy_interleaved_ref(data);
        for frame in buf.samples().chunks_exact(channels) {
            // Preserve Wave 1 import behavior for non-finite float source media.
            let finite = |sample: f32| if sample.is_finite() { sample } else { 0. };
            let l = finite(frame[0]);
            let r = if channels == 1 { l } else { finite(frame[1]) };
            samples.push([l, r]);
        }
    }
    if source_rate == 0 || samples.is_empty() {
        return err("audio_import_failed");
    }
    use std::os::unix::fs::MetadataExt;
    let after = file.metadata().map_err(|_| missing)?;
    if (
        initial.len(),
        initial.mtime(),
        initial.mtime_nsec(),
        initial.ctime(),
        initial.ctime_nsec(),
    ) != (
        after.len(),
        after.mtime(),
        after.mtime_nsec(),
        after.ctime(),
        after.ctime_nsec(),
    ) {
        return err("audio_source_changed");
    }
    validate_samples(&samples)?;
    let frames = samples.len();
    if expected
        .is_some_and(|a| a.source_sample_rate != source_rate || a.source_frames != frames as u64)
    {
        return err("audio_source_changed");
    }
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

pub struct Wav<'a> {
    stage: state::Stage<'a>,
    writer: BufWriter<File>,
    remaining: usize,
    metrics: Metrics,
}

impl<'a> Wav<'a> {
    pub fn new(target: &'a state::Target, rate: u32, frames: usize) -> Res<Self> {
        let bytes = wav_bytes(frames)?;
        let (stage, file) = target.stage()?;
        let mut writer = BufWriter::new(file);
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
            writer.write_all(field).map_err(|_| "export_failed")?;
        }
        Ok(Self {
            stage,
            writer,
            remaining: frames,
            metrics: Metrics::new(rate),
        })
    }

    pub fn write(&mut self, samples: &[[f32; 2]]) -> Res<()> {
        self.remaining = self
            .remaining
            .checked_sub(samples.len())
            .ok_or("export_failed")?;
        // Metrics and encoding use the same validated floating-point samples.
        self.metrics.add(samples)?;
        for frame in samples {
            for sample in frame {
                self.writer
                    .write_all(&sample.to_le_bytes())
                    .map_err(|_| "export_failed")?;
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> Res<(state::Stage<'a>, Metrics)> {
        if self.remaining != 0 {
            return err("export_failed");
        }
        self.writer.flush().map_err(|_| "export_failed")?;
        self.writer
            .get_ref()
            .sync_all()
            .map_err(|_| "export_failed")?;
        Ok((self.stage, self.metrics))
    }
}

pub struct Metrics {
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
    fn new(rate: u32) -> Self {
        Self {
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
        serde_json::json!({"peak_dbfs":peak,"rms_dbfs":rms,
            "active_ratio":active as f64/windows.max(1) as f64,"clipping":self.clipped>0,
            "clipped_samples":self.clipped,"silent":active==0,
            "suggested_gain_db":if active==0 {0.}else{(-3.-peak).min(-18.-rms).clamp(-120.,6.)}})
    }
}
