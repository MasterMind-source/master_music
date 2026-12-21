mod cli;
mod dsp;
mod model;
mod protocol;
mod sound;
mod state;
#[cfg(test)]
#[path = "../tests/support/fixtures.rs"]
mod test_fixtures;
use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, Write},
    path::Path,
};

// The CLI audio source ceiling matches the engine decoder's source budget.
const MAX_AUDIO_SOURCE_BYTES: u64 = 512 * 1024 * 1024;
const SAMPLE_SNAPSHOT_BYTES: u64 = 256 * 1024 * 1024;
const REFERENCE_SNAPSHOT_BYTES: u64 = 100 * 1024 * 1024;
const SNAPSHOT_SIZE_ERROR: &str = "audio_read_size_limit_exceeded";

fn main() {
    if std::env::var("HME_AUDIO_BACKEND").is_ok_and(|v| v.eq_ignore_ascii_case("jack")) {
        eprintln!("realtime_backend_unavailable");
        std::process::exit(2)
    }
    let args: Vec<_> = std::env::args().skip(1).collect();
    if let [op, path, limit, options @ ..] = args.as_slice() {
        if op == "audio-snapshot" {
            let result = audio_snapshot(Path::new(path), limit, options, &mut io::stdout().lock());
            if let Err(code) = result {
                eprintln!("{code}");
                std::process::exit(1);
            }
            return;
        }
    }
    if let [op, path] = args.as_slice() {
        if op == "task-lease" {
            let result = (|| -> model::Res<()> {
                if !path.ends_with(".events.json.lock") {
                    return model::err("invalid_lease_path");
                }
                let _owner = state::lock(std::path::Path::new(path), false)?;
                println!("READY");
                std::io::stdout()
                    .flush()
                    .map_err(|_| "lease_output_closed")?;
                std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink())
                    .map_err(|_| "lease_input_closed")?;
                Ok(())
            })();
            if let Err(code) = result {
                eprintln!("{code}");
                std::process::exit(1);
            }
            return;
        }
    }
    if !args.is_empty() {
        let q = serde_json::json!({"op":args[0]});
        let (value, code) = match cli::run(&args) {
            Ok(v) => (serde_json::json!({"status":"succeeded","result":v}), 0),
            Err(e) => (protocol::failure(&q, &e), 1),
        };
        println!("{value}");
        std::process::exit(code);
    }
    let mut engine = match protocol::Engine::new() {
        Ok(e) => e,
        Err(code) => {
            eprintln!("{code}");
            std::process::exit(1)
        }
    };
    let preview_host = protocol::PreviewHost::from_env();
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    let mut input = stdin.lock();
    let mut line = Vec::new();
    loop {
        let response = match read_line(&mut input, &mut line) {
            Ok(Some(true)) => protocol::failure(&serde_json::Value::Null, "request_too_large"),
            Ok(Some(false)) => {
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                match serde_json::from_slice(&line) {
                    Ok(q) => match &preview_host {
                        Some(host) => host.handle(&mut engine, q),
                        None => engine.handle(q),
                    },
                    Err(_) => protocol::failure(&serde_json::Value::Null, "invalid_request"),
                }
            }
            Ok(None) | Err(_) => break,
        };
        if serde_json::to_writer(&mut stdout, &response).is_err()
            || writeln!(stdout).is_err()
            || stdout.flush().is_err()
        {
            break;
        }
        if engine.shutdown {
            break;
        }
    }
}

fn snapshot_limit(requested: &str, options: &[String]) -> model::Res<(u64, bool)> {
    let options = options.iter().map(String::as_str).collect::<Vec<_>>();
    let (ceiling, explicit) = match options.as_slice() {
        [] => (REFERENCE_SNAPSHOT_BYTES, false),
        ["--sample"] => (SAMPLE_SNAPSHOT_BYTES, false),
        ["--max-bytes", max]
        | ["--sample", "--max-bytes", max]
        | ["--max-bytes", max, "--sample"] => {
            let ceiling = max
                .parse::<u64>()
                .ok()
                .filter(|max| (1..=MAX_AUDIO_SOURCE_BYTES).contains(max))
                .ok_or(SNAPSHOT_SIZE_ERROR)?;
            (ceiling, true)
        }
        _ => return model::err(SNAPSHOT_SIZE_ERROR),
    };
    let limit = requested
        .parse::<u64>()
        .ok()
        .filter(|limit| (1..=ceiling).contains(limit))
        .ok_or(SNAPSHOT_SIZE_ERROR)?;
    Ok((limit, explicit))
}

fn audio_snapshot(
    path: &Path,
    requested: &str,
    options: &[String],
    output: &mut impl Write,
) -> model::Res<()> {
    let (limit, explicit) = snapshot_limit(requested, options)?;
    let check_wav = explicit
        && path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"));
    // Reuse the guarded reader for small Unix snapshots and the streaming
    // Windows reader when no container check is needed.
    #[cfg(unix)]
    let can_write_directly = limit <= 64 * 1024;
    #[cfg(windows)]
    let can_write_directly = true;
    if can_write_directly && !check_wav {
        return state::audio_snapshot(path, limit, output);
    }

    // A private temporary file keeps the snapshot bounded in memory and lets
    // us finish all source and container checks before writing to stdout.
    const WRITE_ERROR: &str = "audio_snapshot_write_failed";
    let mut stage = tempfile::tempfile().map_err(|_| WRITE_ERROR)?;
    #[cfg(unix)]
    stage_unix_snapshot(path, limit, &mut stage)?;
    #[cfg(windows)]
    state::audio_snapshot(path, limit, &mut stage)?;
    let size = stage.metadata().map_err(|_| WRITE_ERROR)?.len();
    stage.rewind().map_err(|_| WRITE_ERROR)?;
    if check_wav {
        validate_wav(&mut stage, size)?;
    }
    if io::copy(&mut stage.take(size), output).map_err(|_| WRITE_ERROR)? != size {
        return model::err(WRITE_ERROR);
    }
    output.flush().map_err(|_| WRITE_ERROR)?;
    Ok(())
}

#[cfg(unix)]
fn stage_unix_snapshot(path: &Path, limit: u64, stage: &mut File) -> model::Res<()> {
    use crate::sound::auth::FileIdentity;
    use std::{
        ffi::CString,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::{ffi::OsStrExt, fs::MetadataExt},
        },
        path::Component,
    };

    const UNSAFE: &str = "audio_read_source_unsafe";
    const CHANGED: &str = "audio_read_source_changed";
    let mut components = path.components().peekable();
    if components.next() != Some(Component::RootDir) || components.peek().is_none() {
        return model::err(UNSAFE);
    }
    let mut file = File::open("/").map_err(|_| UNSAFE)?;
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return model::err(UNSAFE);
        };
        let name = CString::new(name.as_bytes()).map_err(|_| UNSAFE)?;
        // Resolve each component from the open parent, refusing all symlinks.
        let mut flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;
        if components.peek().is_some() {
            flags |= libc::O_DIRECTORY;
        }
        let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return model::err(
                if io::Error::last_os_error().kind() == io::ErrorKind::NotFound {
                    "audio_read_source_not_found"
                } else {
                    UNSAFE
                },
            );
        }
        file = unsafe { File::from_raw_fd(fd) };
    }
    let before = FileIdentity::read(&file, UNSAFE)?;
    if file.metadata().map_err(|_| UNSAFE)?.nlink() != 1 {
        return model::err(UNSAFE);
    }
    if before.len == 0 || before.len > limit {
        return model::err(SNAPSHOT_SIZE_ERROR);
    }
    let bytes = io::copy(&mut (&file).take(before.len + 1), stage)
        .map_err(|_| "audio_snapshot_write_failed")?;
    if bytes != before.len
        || FileIdentity::read(&file, UNSAFE)? != before
        || file.metadata().map_err(|_| UNSAFE)?.nlink() != 1
    {
        return model::err(CHANGED);
    }
    Ok(())
}

// Check container lengths without loading or decoding any audio payload.
fn validate_wav(file: &mut File, file_size: u64) -> model::Res<()> {
    const INVALID: &str = "invalid_wav_header";
    const CAPACITY: &str = "wav_capacity_exceeded";
    let mut reader = BufReader::new(file);
    let mut riff = [0; 12];
    reader.read_exact(&mut riff).map_err(|_| INVALID)?;
    if &riff[..4] != b"RIFF" || &riff[8..] != b"WAVE" {
        return model::err(INVALID);
    }
    let riff_end = 8 + u64::from(u32::from_le_bytes(riff[4..8].try_into().unwrap()));
    if riff_end > MAX_AUDIO_SOURCE_BYTES {
        return model::err(CAPACITY);
    }
    if riff_end != file_size {
        return model::err(INVALID);
    }

    let mut position = 12;
    let mut has_format = false;
    let mut has_data = false;
    while position < riff_end {
        let mut chunk = [0; 8];
        if riff_end - position < chunk.len() as u64 {
            return model::err(INVALID);
        }
        reader.read_exact(&mut chunk).map_err(|_| INVALID)?;
        let size = u64::from(u32::from_le_bytes(chunk[4..].try_into().unwrap()));
        let end = position + 8 + size;
        if end > MAX_AUDIO_SOURCE_BYTES {
            return model::err(CAPACITY);
        }
        if end > riff_end {
            return model::err(INVALID);
        }
        match &chunk[..4] {
            b"fmt " if size >= 16 => has_format = true,
            b"data" if has_format => has_data = true,
            b"fmt " | b"data" => return model::err(INVALID),
            _ => {}
        }
        // Some writers omit the final pad byte, but interior chunks need it.
        let pad = if end < riff_end { size % 2 } else { 0 };
        position = end + pad;
        reader
            .seek_relative((size + pad) as i64)
            .map_err(|_| INVALID)?;
    }
    if !has_data {
        return model::err(INVALID);
    }
    reader.rewind().map_err(|_| INVALID)?;
    Ok(())
}

// Drain oversized lines through the next delimiter without growing the allocation.
fn read_line(input: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<Option<bool>> {
    line.clear();
    let mut oversized = false;
    loop {
        let buffer = input.fill_buf()?;
        if buffer.is_empty() {
            return Ok((oversized || !line.is_empty()).then_some(oversized));
        }
        let newline = buffer.iter().position(|&b| b == b'\n');
        let end = newline.unwrap_or(buffer.len());
        oversized |= line.len().saturating_add(end) > state::MAX_JSON_BYTES;
        if !oversized {
            line.extend_from_slice(&buffer[..end]);
        }
        input.consume(end + usize::from(newline.is_some()));
        if newline.is_some() {
            return Ok(Some(oversized));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn audio_snapshot_sample_default_rejects_257_mib() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("sample.wav");
        let sample = ["--sample".into()];
        fs::write(&path, b"RIFFtest").unwrap();
        let mut output = Vec::new();
        audio_snapshot(
            &path,
            &SAMPLE_SNAPSHOT_BYTES.to_string(),
            &sample,
            &mut output,
        )
        .unwrap();
        assert_eq!(output, b"RIFFtest");
        output.clear();
        assert_eq!(
            audio_snapshot(&path, &(257u64 << 20).to_string(), &sample, &mut output).unwrap_err(),
            SNAPSHOT_SIZE_ERROR
        );
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(257u64 << 20)
            .unwrap();
        assert_eq!(
            audio_snapshot(
                &path,
                &SAMPLE_SNAPSHOT_BYTES.to_string(),
                &sample,
                &mut output
            )
            .unwrap_err(),
            SNAPSHOT_SIZE_ERROR
        );
        assert!(output.is_empty());
    }

    #[test]
    fn audio_snapshot_max_bytes_allows_opt_in_up_to_engine_ceiling() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("sample.WAV");
        test_fixtures::wav(&path, 48_000, 16, false, 1);
        let max = MAX_AUDIO_SOURCE_BYTES.to_string();
        let options = ["--sample".into(), "--max-bytes".into(), max.clone()];
        let mut output = Vec::new();
        audio_snapshot(&path, &max, &options, &mut output).unwrap();
        assert_eq!(output, fs::read(&path).unwrap());
        assert_eq!(
            snapshot_limit(&max, &options[1..]).unwrap(),
            (MAX_AUDIO_SOURCE_BYTES, true)
        );
        for (limit, ceiling) in [
            ("1", (MAX_AUDIO_SOURCE_BYTES + 1).to_string()),
            ("2", "1".into()),
            ("1", "0".into()),
        ] {
            assert_eq!(
                snapshot_limit(limit, &["--max-bytes".into(), ceiling]).unwrap_err(),
                SNAPSHOT_SIZE_ERROR
            );
        }
        assert!(snapshot_limit(&REFERENCE_SNAPSHOT_BYTES.to_string(), &[]).is_ok());
        assert_eq!(
            snapshot_limit(&(REFERENCE_SNAPSHOT_BYTES + 1).to_string(), &[]).unwrap_err(),
            SNAPSHOT_SIZE_ERROR
        );
    }

    #[test]
    fn audio_snapshot_streams_a_wav_above_the_legacy_limit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("long.wav");
        test_fixtures::wav(&path, 48_000, 16, false, 1);
        let size = 257u32 << 20;
        let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.seek(io::SeekFrom::Start(4)).unwrap();
        file.write_all(&(size - 8).to_le_bytes()).unwrap();
        file.seek(io::SeekFrom::Start(40)).unwrap();
        file.write_all(&(size - 44).to_le_bytes()).unwrap();
        file.set_len(u64::from(size)).unwrap();
        drop(file);
        let limit = size.to_string();
        let options = ["--max-bytes".into(), limit.clone()];
        audio_snapshot(&path, &limit, &options, &mut io::sink()).unwrap();
    }

    #[test]
    fn audio_snapshot_validates_riff_and_chunk_lengths_before_output() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("sample.wav");
        test_fixtures::wav(&path, 48_000, 16, false, 1);
        let valid = fs::read(&path).unwrap();
        assert_eq!(&valid[36..40], b"data");
        let max = MAX_AUDIO_SOURCE_BYTES.to_string();
        let options = ["--max-bytes".into(), max.clone()];
        for (offset, size, error) in [
            (4, u32::MAX, "wav_capacity_exceeded"),
            (4, valid.len() as u32, "invalid_wav_header"),
            (40, u32::MAX, "wav_capacity_exceeded"),
            (40, valid.len() as u32, "invalid_wav_header"),
            (16, 15, "invalid_wav_header"),
        ] {
            let mut bytes = valid.clone();
            bytes[offset..offset + 4].copy_from_slice(&size.to_le_bytes());
            fs::write(&path, bytes).unwrap();
            let mut output = Vec::new();
            assert_eq!(
                audio_snapshot(&path, &max, &options, &mut output).unwrap_err(),
                error
            );
            assert!(output.is_empty());
        }
    }
}
