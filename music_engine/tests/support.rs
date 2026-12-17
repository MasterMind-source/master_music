#![allow(dead_code)]
#[path = "support/fixtures.rs"]
mod fixtures;
#[allow(unused_imports)]
pub use fixtures::{flac, riff_chunk, sf2_fixture, wav};

#[cfg(unix)]
#[allow(unused_imports)]
pub use std::os::unix::fs::{symlink as symlink_dir, symlink as symlink_file};
#[cfg(windows)]
pub fn symlink_dir(target: impl AsRef<Path>, link: impl AsRef<Path>) -> std::io::Result<()> {
    let target: std::path::PathBuf = target.as_ref().components().collect();
    std::os::windows::fs::symlink_dir(target, link)
}

#[cfg(windows)]
pub fn symlink_file(target: impl AsRef<Path>, link: impl AsRef<Path>) -> std::io::Result<()> {
    let target: std::path::PathBuf = target.as_ref().components().collect();
    std::os::windows::fs::symlink_file(target, link)
}

use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};
pub struct Client {
    pub child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    seq: usize,
}
impl Client {
    pub fn new(cwd: &Path) -> Self {
        Self::with_env(cwd, &[])
    }
    pub fn with_env(cwd: &Path, env: &[(&str, &str)]) -> Self {
        Self::with_binary(cwd, Path::new(env!("CARGO_BIN_EXE_music-engine")), env)
    }
    pub fn with_binary(cwd: &Path, binary: &Path, env: &[(&str, &str)]) -> Self {
        let mut cmd = Command::new(binary);
        cmd.current_dir(cwd)
            .env("HME_AUDIO_BACKEND", "dummy")
            .env("HME_SOUND_REGISTRY", "")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().unwrap();
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            input,
            output,
            seq: 0,
        }
    }
    pub fn raw(&mut self, q: Value) -> Value {
        writeln!(self.input, "{q}").unwrap();
        self.input.flush().unwrap();
        let mut line = String::new();
        assert!(
            self.output.read_line(&mut line).unwrap() > 0,
            "engine exited"
        );
        let r: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            r["request_id"],
            q.get("request_id").cloned().unwrap_or(Value::Null)
        );
        r
    }
    pub fn call(&mut self, mut q: Value) -> Value {
        self.seq += 1;
        q["request_id"] = json!(format!("test-{}", self.seq));
        self.raw(q)
    }
    pub fn ok(&mut self, q: Value) -> Value {
        let r = self.call(q);
        assert_eq!(r["status"], "succeeded", "{r}");
        r["result"].clone()
    }
    pub fn create(&mut self) {
        self.ok(json!({"op":"create","path":"project"}));
    }
    pub fn track(&mut self, kind: &str) -> String {
        self.ok(json!({"op":"track_create","name":"Lead","kind":kind}))["track_id"]
            .as_str()
            .unwrap()
            .into()
    }
    pub fn bind(&mut self, id: &str, preset: &str) {
        self.ok(
            json!({"op":"sound_bind","track_id":id,"sound_id":"sf2.fluidr3_gm","preset_id":preset}),
        );
    }
}
impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
pub fn note(pitch: u8, start: f64, length: f64) -> Value {
    json!({"pitch":pitch,"start":start,"length":length,"velocity":96})
}
pub fn cc(ctrl: u8, beat: f64, value: u8) -> Value {
    json!({"controller":ctrl,"beat":beat,"value":value})
}
