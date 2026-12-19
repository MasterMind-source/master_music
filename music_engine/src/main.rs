mod cli;
mod dsp;
mod model;
mod protocol;
mod sound;
mod state;
#[cfg(test)]
#[path = "../tests/support/fixtures.rs"]
mod test_fixtures;
use std::io::{self, BufRead, Write};
fn main() {
    if std::env::var("HME_AUDIO_BACKEND").is_ok_and(|v| v.eq_ignore_ascii_case("jack")) {
        eprintln!("realtime_backend_unavailable");
        std::process::exit(2)
    }
    let args: Vec<_> = std::env::args().skip(1).collect();
    if let [op, path, limit, mode @ ..] = args.as_slice() {
        if op == "audio-snapshot" {
            let max_mib = match mode {
                [] => 100,
                [flag] if flag == "--sample" => 256,
                _ => 0,
            };
            let result = limit
                .parse::<u64>()
                .ok()
                .filter(|limit| (1..=max_mib * 1024 * 1024).contains(limit))
                .ok_or_else(|| "audio_read_size_limit_exceeded".to_owned())
                .and_then(|limit| {
                    state::audio_snapshot(
                        std::path::Path::new(path),
                        limit,
                        &mut io::stdout().lock(),
                    )
                });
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
