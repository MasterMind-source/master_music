use super::{
    auth::{open_authorized_sound_file, AuthorizedFile, Dependency, FileIdentity, Scope},
    sample::SampleSource,
    sampler::{Envelope, LoopMode, OffMode, SampleZone, SamplerInstrument, TriggerMode},
    LoadedSampler,
};
use crate::model::*;
use std::{
    collections::{BTreeMap, HashMap},
    io::Read,
    ops::RangeInclusive,
    path::{Component, Path, PathBuf},
    rc::Rc,
    str::FromStr,
};

const INVALID: &str = "invalid_sfz";
const INVALID_ZONE: &str = "invalid_sfz_zone";
const ESCAPE: &str = "invalid_pack_path_escape";
const MAX_INCLUDE_DEPTH: usize = 8;
const MAX_TEXT_FILES: usize = 256;
const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 64 * 1024;
const MAX_SAMPLES: usize = 256;
const MAX_ZONES: usize = 4096;

#[derive(Clone)]
struct Region {
    sample: Option<Rc<Path>>,
    zone: SampleZone,
    tune: f32,
    transpose: f32,
    loop_start: Option<usize>,
    loop_end: Option<usize>,
}

impl Default for Region {
    fn default() -> Self {
        Self {
            sample: None,
            zone: SampleZone {
                sample: 0,
                lokey: 0,
                hikey: 127,
                lovel: 1,
                hivel: 127,
                pitch_keycenter: 60,
                tune_cents: 0.,
                volume_db: 0.,
                pan: 0.,
                amp_veltrack: 1.,
                rr_group: 0,
                seq_length: 1,
                seq_position: 1,
                trigger: TriggerMode::Attack,
                rt_decay: 0.,
                loop_mode: LoopMode::NoLoop,
                loop_points: None,
                group: 0,
                off_by: 0,
                off_mode: OffMode::Fast,
                ampeg: Envelope::default(),
                cutoff: None,
                resonance: 0.,
            },
            tune: 0.,
            transpose: 0.,
            loop_start: None,
            loop_end: None,
        }
    }
}

impl Region {
    fn opcode(&mut self, name: &str, value: &str, root: &Path, base: &Path) -> Res<bool> {
        let zone = &mut self.zone;
        match name {
            "sample" => self.sample = Some(relative_path(root, base, value)?.into()),
            "key" => {
                let key = note(value)?;
                zone.lokey = key;
                zone.hikey = key;
                zone.pitch_keycenter = key;
            }
            "lokey" => zone.lokey = note(value)?,
            "hikey" => zone.hikey = note(value)?,
            "pitch_keycenter" => zone.pitch_keycenter = note(value)?,
            "lovel" => zone.lovel = number::<u8>(value, 0..=127)?.max(1),
            "hivel" => zone.hivel = number(value, 1..=127)?,
            "tune" => self.tune = number(value, -2400. ..=2400.)?,
            "transpose" => self.transpose = f32::from(number::<i16>(value, -127..=127)?),
            "seq_length" => zone.seq_length = number(value, 1..=MAX_ZONES as u16)?,
            "seq_position" => zone.seq_position = number(value, 1..=MAX_ZONES as u16)?,
            "trigger" => zone.trigger = variant(value)?,
            "rt_decay" => zone.rt_decay = number(value, 0. ..=120.)?,
            "loop_mode" => zone.loop_mode = variant(value)?,
            "loop_start" => self.loop_start = Some(number(value, 0..=usize::MAX)?),
            "loop_end" => self.loop_end = Some(number(value, 0..=usize::MAX)?),
            "group" => zone.group = number(value, 0..=u32::MAX)?,
            "off_by" => zone.off_by = number(value, 0..=u32::MAX)?,
            "off_mode" => zone.off_mode = variant(value)?,
            "ampeg_attack" => zone.ampeg.attack = number(value, 0. ..=60.)?,
            "ampeg_hold" => zone.ampeg.hold = number(value, 0. ..=60.)?,
            "ampeg_decay" => zone.ampeg.decay = number(value, 0. ..=60.)?,
            "ampeg_sustain" => zone.ampeg.sustain = number::<f32>(value, 0. ..=100.)? / 100.,
            "ampeg_release" => zone.ampeg.release = number(value, 0. ..=60.)?,
            "volume" => zone.volume_db = number(value, -144. ..=6.)?,
            "pan" => zone.pan = number::<f32>(value, -100. ..=100.)? / 100.,
            "amp_veltrack" => zone.amp_veltrack = number::<f32>(value, -100. ..=100.)? / 100.,
            "cutoff" => zone.cutoff = Some(number(value, 20. ..=96000.)?),
            "resonance" => zone.resonance = number(value, 0. ..=24.)?,
            _ => return Ok(false),
        }
        Ok(true)
    }

    fn compile(self, sample: usize, frames: usize) -> Res<SampleZone> {
        let mut zone = self.zone;
        if zone.lokey > zone.hikey || zone.lovel > zone.hivel || zone.seq_position > zone.seq_length
        {
            return err(INVALID_ZONE);
        }
        let looping = matches!(
            zone.loop_mode,
            LoopMode::LoopContinuous | LoopMode::LoopSustain
        );
        let start = self.loop_start.unwrap_or(0);
        let end = self.loop_end.unwrap_or(frames);
        if (looping || self.loop_start.is_some() || self.loop_end.is_some())
            && (start >= end || end > frames || (looping && end - start < 2))
        {
            return err("invalid_sample_loop");
        }
        zone.loop_points = looping.then_some((start, end));
        zone.sample = sample;
        zone.tune_cents = self.transpose * 100. + self.tune;
        Ok(zone)
    }
}

fn number<T: FromStr + PartialOrd>(value: &str, range: RangeInclusive<T>) -> Res<T> {
    value
        .parse()
        .ok()
        .filter(|v| range.contains(v))
        .ok_or_else(|| INVALID_ZONE.into())
}

fn variant<T: serde::de::DeserializeOwned>(value: &str) -> Res<T> {
    T::deserialize(
        serde::de::value::StrDeserializer::<serde::de::value::Error>::new(
            &value.to_ascii_lowercase(),
        ),
    )
    .map_err(|_| INVALID_ZONE.into())
}

fn note(value: &str) -> Res<u8> {
    if let Ok(key) = number(value, 0..=127) {
        return Ok(key);
    }
    let mut bytes = value.bytes();
    let pitch = match bytes.next().map(|b| b.to_ascii_lowercase()) {
        Some(b'c') => 0,
        Some(b'd') => 2,
        Some(b'e') => 4,
        Some(b'f') => 5,
        Some(b'g') => 7,
        Some(b'a') => 9,
        Some(b'b') => 11,
        _ => return err(INVALID_ZONE),
    };
    let (accidental, octave) = match bytes.next() {
        Some(b'#') => (1, &value[2..]),
        Some(b'b' | b'B') => (-1, &value[2..]),
        _ => (0, &value[1..]),
    };
    let octave = number::<i16>(octave, -2..=10)?;
    let key = (octave + 1) * 12 + pitch + accidental;
    if !(0..=127).contains(&key) {
        return err(INVALID_ZONE);
    }
    Ok(key as u8)
}

fn relative_path(root: &Path, base: &Path, value: &str) -> Res<PathBuf> {
    let value = value.replace('\\', "/");
    // Reject Windows drive letters as well as Unix and UNC absolute paths.
    if value.is_empty() || value.as_bytes().get(1) == Some(&b':') || value.contains('\0') {
        return err(ESCAPE);
    }
    let mut path = base.to_owned();
    for part in Path::new(&value).components() {
        match part {
            Component::Normal(name) => path.push(name),
            Component::CurDir => {}
            Component::ParentDir if path != root => {
                path.pop();
            }
            _ => return err(ESCAPE),
        }
    }
    Ok(path)
}

#[derive(Clone, Copy)]
enum Section {
    Control,
    Global,
    Master,
    Group,
    Region,
    Unknown,
}

struct Parser<'a> {
    root: &'a Path,
    scope: Scope<'a>,
    stack: Vec<FileIdentity>,
    text_files: usize,
    text_bytes: usize,
    dependencies: Vec<Dependency>,
    sources: Vec<SampleSource>,
    sample_paths: HashMap<Rc<Path>, usize>,
    zones: Vec<SampleZone>,
    ignored_opcodes: BTreeMap<String, usize>,
    section: Section,
    default_path: Option<PathBuf>,
    global: Region,
    master: Option<Region>,
    group: Option<Region>,
    region: Option<Region>,
}

impl Parser<'_> {
    fn open_dependency(&self, path: &Path, missing: &str) -> Res<AuthorizedFile> {
        let file = open_authorized_sound_file(path, self.scope, missing)?;
        if file.canonical_path != path {
            return err(ESCAPE);
        }
        Ok(file)
    }

    fn parse_file(&mut self, mut file: AuthorizedFile) -> Res<()> {
        // The root is depth zero. Repeated includes count against the file and
        // byte limits, and only an active file can form a cycle.
        if self.stack.len() > MAX_INCLUDE_DEPTH {
            return err("invalid_sfz_include_depth");
        }
        if self.stack.contains(&file.identity) {
            return err("invalid_sfz_include_cycle");
        }
        if self.text_files == MAX_TEXT_FILES {
            return err("invalid_sfz_include_count");
        }
        let remaining = (MAX_TEXT_BYTES - self.text_bytes) as u64;
        if file.identity.len > remaining {
            return err("invalid_sfz_text_bytes");
        }
        let mut bytes = Vec::new();
        (&mut file.file)
            .take(remaining + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| INVALID)?;
        if bytes.len() as u64 > remaining {
            return err("invalid_sfz_text_bytes");
        }
        self.text_files += 1;
        self.text_bytes += bytes.len();
        self.dependencies.push(Dependency::from(&file));
        self.stack.push(file.identity);

        let text = String::from_utf8(strip_comments(bytes)?).map_err(|_| INVALID)?;
        let text = text.trim_start_matches('\u{feff}');
        let directory = file.canonical_path.parent().ok_or(INVALID)?;
        for line in text.split('\n') {
            if line.len() > MAX_LINE_BYTES {
                return err("invalid_sfz_line_bytes");
            }
            self.parse_line(directory, line)?;
        }
        file.verify()?;
        self.stack.pop();
        Ok(())
    }

    fn parse_line(&mut self, directory: &Path, mut line: &str) -> Res<()> {
        loop {
            line = line.trim_start();
            if line.is_empty() {
                return Ok(());
            }
            if let Some(header) = line.strip_prefix('<') {
                let (name, rest) = header.split_once('>').ok_or(INVALID)?;
                self.header(name.trim())?;
                line = rest;
            } else if let Some(directive) = line.strip_prefix('#') {
                let args = directive
                    .strip_prefix("include")
                    .filter(|rest| rest.starts_with(char::is_whitespace))
                    .ok_or("invalid_sfz_directive")?;
                let (name, rest) = quoted(args.trim_start()).ok_or("invalid_sfz_include")?;
                self.check_relative(name)?;
                let path = relative_path(self.root, directory, name)?;
                self.parse_file(self.open_dependency(&path, "sfz_include_missing")?)?;
                line = rest;
            } else {
                let Some((name, rest)) = assignment(line) else {
                    return err(INVALID);
                };
                let (value, rest) = if rest.starts_with('"') {
                    quoted(rest).ok_or(INVALID)?
                } else {
                    unquoted(rest)
                };
                self.opcode(directory, &name.to_ascii_lowercase(), value)?;
                line = rest;
            }
        }
    }

    fn header(&mut self, name: &str) -> Res<()> {
        self.finish_region()?;
        self.section = match name.to_ascii_lowercase().as_str() {
            "control" => Section::Control,
            "global" => {
                self.global = Region::default();
                self.master = None;
                self.group = None;
                Section::Global
            }
            "master" => {
                self.master = Some(self.global.clone());
                self.group = None;
                Section::Master
            }
            "group" => {
                self.group = Some(self.master.as_ref().unwrap_or(&self.global).clone());
                Section::Group
            }
            "region" => {
                self.region = Some(
                    self.group
                        .as_ref()
                        .or(self.master.as_ref())
                        .unwrap_or(&self.global)
                        .clone(),
                );
                Section::Region
            }
            _ => Section::Unknown,
        };
        Ok(())
    }

    fn check_relative(&self, path: &str) -> Res<()> {
        if self.scope.managed
            && path
                .split(['/', '\\'])
                .any(|part| part == ".." || part.contains(':'))
        {
            return err(ESCAPE);
        }
        Ok(())
    }

    fn opcode(&mut self, directory: &Path, name: &str, value: &str) -> Res<()> {
        if matches!(name, "sample" | "default_path") {
            self.check_relative(value)?;
        }
        if matches!(self.section, Section::Control) && name == "default_path" {
            self.default_path = if value.is_empty() {
                None
            } else {
                Some(relative_path(self.root, directory, value)?)
            };
            return Ok(());
        }
        let region = match self.section {
            Section::Global => Some(&mut self.global),
            Section::Master => self.master.as_mut(),
            Section::Group => self.group.as_mut(),
            Section::Region => self.region.as_mut(),
            Section::Control | Section::Unknown => None,
        };
        if let Some(region) = region {
            let base = self.default_path.as_deref().unwrap_or(directory);
            if region.opcode(name, value, self.root, base)? {
                return Ok(());
            }
        }
        *self.ignored_opcodes.entry(name.into()).or_default() += 1;
        Ok(())
    }

    fn finish_region(&mut self) -> Res<()> {
        let Some(region) = self.region.take() else {
            return Ok(());
        };
        if self.zones.len() == MAX_ZONES {
            return err("invalid_sfz_zone_count");
        }
        let path = region.sample.as_ref().ok_or(INVALID_ZONE)?;
        let sample = if let Some(&index) = self.sample_paths.get(path) {
            index
        } else {
            if self.sources.len() == MAX_SAMPLES {
                return err("invalid_sfz_sample_count");
            }
            let file = self.open_dependency(path, "sfz_sample_missing")?;
            self.dependencies.push(Dependency::from(&file));
            let index = self.sources.len();
            self.sources.push(SampleSource::inspect(file)?);
            self.sample_paths.insert(Rc::clone(path), index);
            index
        };
        self.zones
            .push(region.compile(sample, self.sources[sample].frames)?);
        Ok(())
    }
}

pub(super) fn load(path: &Path, scope: Scope<'_>) -> Res<LoadedSampler> {
    let file = open_authorized_sound_file(path, scope, "sfz_missing")?;
    let root = file.canonical_path.parent().ok_or(INVALID)?.to_owned();
    let mut parser = Parser {
        root: &root,
        scope: Scope {
            base_root: Some(&root),
            ..scope
        },
        stack: vec![],
        text_files: 0,
        text_bytes: 0,
        dependencies: vec![],
        sources: vec![],
        sample_paths: HashMap::new(),
        zones: vec![],
        ignored_opcodes: BTreeMap::new(),
        section: Section::Unknown,
        default_path: None,
        global: Region::default(),
        master: None,
        group: None,
        region: None,
    };
    parser.parse_file(file)?;
    parser.finish_region()?;
    if parser.zones.is_empty() {
        return err(INVALID);
    }
    Ok(LoadedSampler {
        instrument: SamplerInstrument {
            zones: parser.zones,
            sources: parser.sources,
        },
        dependencies: parser.dependencies,
        name: None,
        ignored_opcodes: parser.ignored_opcodes,
    })
}

fn strip_comments(mut text: Vec<u8>) -> Res<Vec<u8>> {
    let mut i = 0;
    let mut in_quotes = false;
    while i < text.len() {
        if text[i] == b'"' {
            in_quotes = !in_quotes;
        }
        if !in_quotes && text[i..].starts_with(b"//") {
            while i < text.len() && text[i] != b'\n' {
                text[i] = b' ';
                i += 1;
            }
        } else if !in_quotes && text[i..].starts_with(b"/*") {
            text[i..i + 2].fill(b' ');
            i += 2;
            while i < text.len() && !text[i..].starts_with(b"*/") {
                if text[i] != b'\n' {
                    text[i] = b' ';
                }
                i += 1;
            }
            if i == text.len() {
                return err(INVALID);
            }
            text[i..i + 2].fill(b' ');
            i += 2;
        } else {
            i += 1;
        }
    }
    Ok(text)
}

fn quoted(text: &str) -> Option<(&str, &str)> {
    text.strip_prefix('"')?.split_once('"')
}

fn assignment(text: &str) -> Option<(&str, &str)> {
    let end = text
        .find(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .unwrap_or(text.len());
    let (name, rest) = text.split_at(end);
    if name.is_empty() {
        return None;
    }
    Some((name, rest.trim_start().strip_prefix('=')?.trim_start()))
}

// An unquoted value can contain spaces and equals signs. A new assignment
// starts at a word boundary, while headers may immediately follow a value.
fn unquoted(text: &str) -> (&str, &str) {
    if text.starts_with(['<', '#']) {
        return ("", text);
    }
    let mut in_word = true;
    for (i, c) in text.char_indices() {
        if c == '<'
            || (!in_word
                && !c.is_whitespace()
                && (text[i..].starts_with("#include") || assignment(&text[i..]).is_some()))
        {
            return (text[..i].trim_end(), &text[i..]);
        }
        in_word = !c.is_whitespace();
    }
    (text.trim_end(), "")
}
