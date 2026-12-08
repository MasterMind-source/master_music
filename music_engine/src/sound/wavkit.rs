use super::{
    auth::{open_authorized_sound_file, Dependency, Scope},
    sample::SampleSource,
    sampler::{Envelope, LoopMode, OffMode, SampleZone, SamplerInstrument, TriggerMode},
    LoadedSampler,
};
use crate::model::*;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    io::Read,
    path::{Component, Path, PathBuf},
};

const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
const MAX_FILES: usize = 256;
const MAX_ZONES: usize = 4096;
const INVALID: &str = "invalid_wavkit";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Kit {
    name: Option<String>,
    version: Option<Value>,
    zones: Vec<Zone>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Zone {
    sample: String,
    #[serde(alias = "key")]
    note: u8,
    lovel: Option<u8>,
    hivel: Option<u8>,
    rr_group: Option<u32>,
    seq_length: Option<u16>,
    seq_position: Option<u16>,
    choke_group: Option<u32>,
    group: Option<u32>,
    off_by: Option<u32>,
    gain_db: Option<f32>,
    pan: Option<f32>,
    tune_cents: Option<f32>,
    decay_ms: Option<f32>,
    lokey: Option<u8>,
    hikey: Option<u8>,
    pitch_keycenter: Option<u8>,
    amp_veltrack: Option<f32>,
    trigger: Option<TriggerMode>,
    rt_decay: Option<f32>,
    loop_mode: Option<LoopMode>,
    loop_start: Option<usize>,
    loop_end: Option<usize>,
    off_mode: Option<OffMode>,
    ampeg_attack: Option<f32>,
    ampeg_hold: Option<f32>,
    ampeg_decay: Option<f32>,
    ampeg_sustain: Option<f32>,
    ampeg_release: Option<f32>,
    cutoff: Option<f32>,
    resonance: Option<f32>,
}

impl Zone {
    fn normalize(&self, sample: usize, frames: usize) -> Res<SampleZone> {
        let lokey = self.lokey.unwrap_or(self.note);
        let hikey = self.hikey.unwrap_or(self.note);
        let pitch_keycenter = self.pitch_keycenter.unwrap_or(self.note);
        let lovel = self.lovel.unwrap_or(1);
        let hivel = self.hivel.unwrap_or(127);
        let seq_length = self.seq_length.unwrap_or(1);
        let seq_position = self.seq_position.unwrap_or(1);
        let tune_cents = self.tune_cents.unwrap_or(0.);
        let volume_db = self.gain_db.unwrap_or(0.);
        let pan = self.pan.unwrap_or(0.);
        let amp_veltrack = self.amp_veltrack.unwrap_or(1.);
        let rt_decay = self.rt_decay.unwrap_or(0.);
        let resonance = self.resonance.unwrap_or(0.);
        let ampeg = Envelope {
            attack: self.ampeg_attack.unwrap_or(0.),
            hold: self.ampeg_hold.unwrap_or(0.),
            decay: self
                .ampeg_decay
                .or(self.decay_ms.map(|ms| ms * 0.001))
                .unwrap_or(0.),
            sustain: self
                .ampeg_sustain
                .unwrap_or(if self.decay_ms.is_some() { 0. } else { 1. }),
            release: self.ampeg_release.unwrap_or(0.005),
        };
        let loop_mode = self.loop_mode.unwrap_or(LoopMode::OneShot);
        let loops = matches!(loop_mode, LoopMode::LoopContinuous | LoopMode::LoopSustain);
        let loop_points = match (loops, self.loop_start, self.loop_end) {
            (false, None, None) => None,
            (true, Some(start), Some(end)) if end <= frames && end.saturating_sub(start) >= 2 => {
                Some((start, end))
            }
            _ => return err("invalid_sample_loop"),
        };
        if self.note > 127
            || lokey > hikey
            || hikey > 127
            || pitch_keycenter > 127
            || lovel == 0
            || lovel > hivel
            || hivel > 127
            || seq_length == 0
            || usize::from(seq_length) > MAX_ZONES
            || !(1..=seq_length).contains(&seq_position)
            || !(-2400. ..=2400.).contains(&tune_cents)
            || !(-120. ..=6.).contains(&volume_db)
            || !(-1. ..=1.).contains(&pan)
            || !(-1. ..=1.).contains(&amp_veltrack)
            || !(0. ..=120.).contains(&rt_decay)
            || !(0. ..=24.).contains(&resonance)
            || self.cutoff.is_some_and(|c| !(20. ..=96000.).contains(&c))
            || self
                .decay_ms
                .is_some_and(|ms| !(0. ..=60000.).contains(&ms))
            || [ampeg.attack, ampeg.hold, ampeg.decay, ampeg.release]
                .iter()
                .any(|s| !(0. ..=60.).contains(s))
            || !(0. ..=1.).contains(&ampeg.sustain)
        {
            return err("invalid_wavkit_zone");
        }
        let choke = self.choke_group.unwrap_or(0);
        Ok(SampleZone {
            sample,
            lokey,
            hikey,
            lovel,
            hivel,
            pitch_keycenter,
            tune_cents,
            volume_db,
            pan,
            amp_veltrack,
            rr_group: self.rr_group.unwrap_or(0),
            seq_length,
            seq_position,
            trigger: self.trigger.unwrap_or_default(),
            rt_decay,
            loop_mode,
            loop_points,
            group: self.group.unwrap_or(choke),
            off_by: self.off_by.unwrap_or(choke),
            off_mode: self.off_mode.unwrap_or_default(),
            ampeg,
            cutoff: self.cutoff,
            resonance,
        })
    }
}

pub(super) fn manifest_path(path: &Path) -> PathBuf {
    if path.is_dir() {
        path.join("kit.json")
    } else {
        path.to_owned()
    }
}

pub(super) fn load(path: &Path, scope: Scope<'_>) -> Res<LoadedSampler> {
    let manifest = open_authorized_sound_file(path, scope, "wavkit_missing")?;
    let root = manifest.canonical_path.parent().ok_or(INVALID)?;
    let sample_scope = Scope {
        base_root: Some(root),
        ..scope
    };
    if manifest.identity.len > MAX_TEXT_BYTES as u64 {
        return err("json_budget_exceeded");
    }
    let mut bytes = Vec::new();
    (&manifest.file)
        .take(MAX_TEXT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    if bytes.len() > MAX_TEXT_BYTES {
        return err("json_budget_exceeded");
    }
    let kit: Kit = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    manifest.verify()?;
    if kit.zones.is_empty()
        || kit.zones.len() > MAX_ZONES
        || kit.version.is_some_and(|v| !v.is_string() && !v.is_u64())
    {
        return err(INVALID);
    }

    let mut dependencies = vec![Dependency::from(&manifest)];
    let mut sources: Vec<SampleSource> = Vec::new();
    let mut paths = HashMap::new();
    let mut groups = HashMap::new();
    let mut zones = Vec::with_capacity(kit.zones.len());
    for z in kit.zones {
        let relative = Path::new(&z.sample);
        if z.sample.is_empty()
            || z.sample.contains('\\')
            || relative
                .components()
                .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
        {
            return err("invalid_pack_path_escape");
        }
        let path = root.join(relative);
        let index = if let Some(&index) = paths.get(&path) {
            index
        } else {
            if dependencies.len() >= MAX_FILES {
                return err("invalid_wavkit_file_count");
            }
            let file = open_authorized_sound_file(&path, sample_scope, "wavkit_sample_missing")?;
            dependencies.push(Dependency::from(&file));
            let index = sources.len();
            sources.push(SampleSource::inspect(file)?);
            paths.insert(path, index);
            index
        };
        let zone = z.normalize(index, sources[index].frames)?;
        if zone.rr_group != 0
            && groups
                .insert(zone.rr_group, zone.seq_length)
                .is_some_and(|n| n != zone.seq_length)
        {
            return err("invalid_wavkit_round_robin");
        }
        zones.push(zone);
    }
    Ok(LoadedSampler {
        instrument: SamplerInstrument { zones, sources },
        dependencies,
        name: kit.name,
        ignored_opcodes: Default::default(),
    })
}
