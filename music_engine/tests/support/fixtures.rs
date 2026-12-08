use std::{
    env,
    ops::Range,
    path::{Path, PathBuf},
    process::Command,
};

pub fn sf2_fixture() -> PathBuf {
    env::var_os("HME_TEST_SF2")
        .map(PathBuf::from)
        .into_iter()
        .chain([
            PathBuf::from("/usr/share/soundfonts/FluidR3_GM.sf2"),
            PathBuf::from("/usr/share/sounds/sf2/FluidR3_GM.sf2"),
            PathBuf::from("/usr/share/soundfonts/default.sf2"),
        ])
        .filter_map(|path| path.canonicalize().ok())
        .find(|path| path.is_file())
        .expect("set HME_TEST_SF2 to a GM SoundFont or install FluidR3_GM.sf2")
}

pub fn wav(path: &Path, rate: u32, bits: u16, float: bool, channels: u16) {
    let mut w = hound::WavWriter::create(
        path,
        hound::WavSpec {
            channels,
            sample_rate: rate,
            bits_per_sample: bits,
            sample_format: if float {
                hound::SampleFormat::Float
            } else {
                hound::SampleFormat::Int
            },
        },
    )
    .unwrap();
    for i in 0..rate / 4 {
        let s = (i as f32 * 440. * 2. * std::f32::consts::PI / rate as f32).sin() * 0.2;
        for _ in 0..channels {
            if float {
                w.write_sample(s).unwrap()
            } else {
                w.write_sample((s * ((1u64 << (bits - 1)) - 1) as f32) as i32)
                    .unwrap()
            }
        }
    }
    w.finalize().unwrap();
}

pub fn flac(path: &Path) {
    let temp = tempfile::tempdir().unwrap();
    let input = temp.path().join("input.wav");
    wav(&input, 48000, 16, false, 1);
    let output = Command::new("ffmpeg")
        .args(["-nostdin", "-v", "error", "-i"])
        .arg(&input)
        .arg(path)
        .output()
        .expect("ffmpeg is required to generate the FLAC test fixture");
    assert!(
        output.status.success(),
        "ffmpeg: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

pub fn riff_chunk(bytes: &[u8], parent: Range<usize>, id: &[u8; 4]) -> Range<usize> {
    let mut header = parent.start;
    while header + 8 <= parent.end {
        let start = header + 8;
        let len = u32::from_le_bytes(bytes[header + 4..start].try_into().unwrap()) as usize;
        let end = start + len;
        assert!(end <= parent.end);
        if &bytes[header..header + 4] == id {
            return start..end;
        }
        if &bytes[header..header + 4] == b"LIST" && &bytes[start..start + 4] == id {
            return start + 4..end;
        }
        header = end + len % 2;
    }
    panic!("missing RIFF chunk {id:?}")
}
