#![allow(dead_code)]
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
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_music-engine"));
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
pub fn baseline(file: &str) -> Value {
    serde_json::from_str(
        &std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("wave0/0B_golden")
                .join(file),
        )
        .unwrap(),
    )
    .unwrap()
}
pub fn golden(file: &str, op: &str) -> Value {
    baseline(file)["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["request"]["op"] == op)
        .unwrap()["response"]
        .clone()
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

pub fn normalize(v: serde_json::Value) -> serde_json::Value {
    match v {
        serde_json::Value::Number(n) => serde_json::json!(n.as_f64().unwrap()),
        serde_json::Value::Array(a) => {
            serde_json::Value::Array(a.into_iter().map(normalize).collect())
        }
        serde_json::Value::Object(o) => {
            serde_json::Value::Object(o.into_iter().map(|(k, v)| (k, normalize(v))).collect())
        }
        v => v,
    }
}
