#!/usr/bin/env python3
"""Independent black-box E03 acceptance client for the real Ardour engine."""
from __future__ import annotations
import argparse, json, math, os, pathlib, struct, subprocess, tempfile, wave
from typing import Any

class Engine:
    def __init__(self, binary: pathlib.Path):
        prefix = binary.parent / "ardour-9.10"; lib = prefix / "lib" / "ardour9"
        env = os.environ.copy(); env.pop("DISPLAY", None); env.pop("WAYLAND_DISPLAY", None)
        env.update({"ARDOUR_DATA_PATH": str(prefix/"share"/"ardour9"), "ARDOUR_CONFIG_PATH": str(prefix/"etc"), "ARDOUR_DLL_PATH": str(lib), "LV2_PATH": f"{lib/'LV2'}:/usr/lib64/lv2", "VAMP_PATH": str(prefix/"lib"/"ardour9"/"vamp"), "E02_ARDOUR_LOCALE": str(prefix/"share"/"ardour9"/"locale"), "LD_LIBRARY_PATH": f"{lib}:{env.get('LD_LIBRARY_PATH','')}"})
        self.p = subprocess.Popen([str(binary)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1, env=env); self.n = 0; self.stderr = ""
    def call(self, op: str, **body: Any) -> dict[str, Any]:
        self.n += 1; req = {"request_id": f"e03-{self.n}", "op": op, **body}; assert self.p.stdin and self.p.stdout
        self.p.stdin.write(json.dumps(req) + "\n"); self.p.stdin.flush(); line = self.p.stdout.readline()
        if not line: raise AssertionError(f"engine exited during {op}: rc={self.p.poll()}")
        return json.loads(line)
    def stop(self):
        if self.p.poll() is None:
            try: self.call("shutdown")
            finally:
                self.p.wait(timeout=20)
                self.stderr = self.p.stderr.read() if self.p.stderr else ""
                if "SessionHandleRef" in self.stderr: raise AssertionError(self.stderr)

def ok(e: Engine, op: str, **body: Any) -> dict[str, Any]:
    r = e.call(op, **body)
    if r.get("status") != "succeeded": raise AssertionError(f"{op}: {r}")
    return r["result"]
def fail(e: Engine, op: str, code: str, **body: Any):
    r = e.call(op, **body)
    if r.get("status") != "failed" or r.get("error_code") != code: raise AssertionError(f"expected {code}: {r}")

def track(result: dict[str, Any], name: str) -> dict[str, Any]:
    for t in result["tracks"]:
        if t["name"] == name: return t
    raise AssertionError((name, result["tracks"]))
def note_signature(t: dict[str, Any]):
    return [(n["pitch"], round(n["start"], 6), round(n["length"], 6), n["velocity"], n["channel"]) for n in t.get("notes", [])]

def make_wav(path: pathlib.Path, frames: int = 48000):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(48000)
        w.writeframes(b"".join(struct.pack("<h", int(12000*math.sin(2*math.pi*440*i/48000))) for i in range(frames)))

def main() -> int:
    ap = argparse.ArgumentParser(); ap.add_argument("--binary", type=pathlib.Path, default=pathlib.Path("build/headless_engine")); ap.add_argument("--sf2", type=pathlib.Path, default=pathlib.Path("/usr/share/soundfonts/FluidR3_GM.sf2")); args = ap.parse_args()
    evidence: dict[str, Any] = {}
    with tempfile.TemporaryDirectory(prefix="e03-client-") as td:
        root = pathlib.Path(td); project = root / "e03-project"; audio = root / "fixture.wav"; make_wav(audio)
        e = Engine(args.binary.resolve())
        try:
            created = ok(e, "create", path=str(project), sf2=str(args.sf2.resolve())); sid = created["session_id"]
            initial = ok(e, "inspect"); accompaniment = track(initial, "E02 MIDI");
            ok(e, "track_rename", track_id=accompaniment["track_id"], name="Accompaniment")
            ok(e, "track_create", kind="midi", name="Melody"); ok(e, "track_create", kind="midi", name="Bass"); ok(e, "track_create", kind="audio", name="Audio")
            temp_track = ok(e, "track_create", kind="midi", name="TempDelete"); ok(e, "track_delete", track_id=temp_track["track_id"])
            state = ok(e, "inspect"); acc = track(state, "Accompaniment"); melody = track(state, "Melody"); bass = track(state, "Bass"); audio_track = next(t for t in state["tracks"] if t["kind"] == "audio")
            evidence["track_crud"] = True
            # 12 bars in 4/4 = 48 quarter-note beats. The initial E02 phrase is replaced atomically.
            phrase = lambda base: [{"pitch": base + bar % 5, "start": float(bar*4), "length": 1.0, "velocity": 90 + bar} for bar in range(12)]
            ok(e, "midi_range_replace", track_id=acc["track_id"], start=0, end=48, notes=phrase(48))
            ok(e, "midi_edit", track_id=melody["track_id"], notes=phrase(72)); ok(e, "midi_edit", track_id=bass["track_id"], notes=phrase(36))
            baseline = ok(e, "inspect"); base_acc = note_signature(track(baseline, "Accompaniment")); base_melody = note_signature(track(baseline, "Melody")); base_bass = note_signature(track(baseline, "Bass"))
            # Core gate: replace bars 5-8 (beats 16..32), preserving all crossing and outside notes.
            ok(e, "midi_range_replace", track_id=acc["track_id"], start=16, end=32, notes=[{"pitch": 84+i, "start": 16+i*4, "length": 1, "velocity": 110} for i in range(4)])
            edited = ok(e, "inspect"); edited_acc = note_signature(track(edited, "Accompaniment"));
            assert [n for n in base_acc if n[1] < 16 or n[1] >= 32] == [n for n in edited_acc if n[1] < 16 or n[1] >= 32]
            assert note_signature(track(edited, "Melody")) == base_melody and note_signature(track(edited, "Bass")) == base_bass
            ok(e, "save"); ok(e, "close"); ok(e, "open", path=str(project)); reopened = ok(e, "inspect")
            assert note_signature(track(reopened, "Melody")) == base_melody and note_signature(track(reopened, "Bass")) == base_bass
            assert [n for n in note_signature(track(reopened, "Accompaniment")) if n[1] < 16 or n[1] >= 32] == [n for n in edited_acc if n[1] < 16 or n[1] >= 32]
            stable_ids = {t["name"]: t["track_id"] for t in reopened["tracks"]}; stable_ids["Audio"] = next(t["track_id"] for t in reopened["tracks"] if t["kind"] == "audio"); evidence["local_protection"] = True
            # Five continuous edits and tempo changes. MIDI remains in BeatTime; output range is explicitly AudioTime samples.
            round_exports = []
            for i, start in enumerate((0, 8, 16, 24, 32), 1):
                ok(e, "midi_range_replace", track_id=stable_ids["Accompaniment"], start=start, end=start+4, notes=[{"pitch": 50+i, "start": start+1, "length": 1, "velocity": 100+i}])
                bpm_i = 80 + i*10; ok(e, "set_tempo", bpm=bpm_i, numerator=4, denominator=4)
                duration_i = int(round(48 * 60 / bpm_i * 48000)); out_i = root / f"range-{i}.wav"; ok(e, "export_wav", path=str(out_i), start_samples=0, end_samples=duration_i)
                with wave.open(str(out_i), "rb") as w:
                    raw = w.readframes(w.getnframes()); assert w.getframerate() == 48000 and w.getnframes() == duration_i
                peak = max((abs(v) for (v,) in struct.iter_unpack("<h", raw)), default=0); assert peak > 0
                round_exports.append({"bpm": bpm_i, "frames": duration_i, "peak": peak})
            ok(e, "save"); evidence["five_rounds"] = round_exports
            # Audio import is copied into the session's interchange/audiofiles tree, then queried/moved/cropped/deleted.
            imported = ok(e, "audio_import", track_id=stable_ids["Audio"], path=str(audio), position_samples=0); rid = imported["region_id"]
            ok(e, "save"); ok(e, "close"); ok(e, "open", path=str(project)); after_import = ok(e, "inspect"); ar = next(t for t in after_import["tracks"] if t["kind"] == "audio")["audio_regions"][0]; assert ar["length_samples"] > 0 and pathlib.Path(ar["source"]).is_file()
            moved = ok(e, "audio_move", track_id=stable_ids["Audio"], region_id=rid, position_samples=24000); assert moved["position_samples"] == 24000
            cropped = ok(e, "audio_crop", track_id=stable_ids["Audio"], region_id=rid, start_samples=100, length_samples=10000); assert cropped["length_samples"] == 10000
            ok(e, "audio_delete", track_id=stable_ids["Audio"], region_id=rid); ok(e, "save"); evidence["audio_import_reopen"] = True
            # Negative and boundary paths leave the real project usable.
            fail(e, "midi_query", "track_missing", track_id="trk-does-not-exist")
            fail(e, "midi_range_replace", "invalid_range", track_id=stable_ids["Accompaniment"], start=4, end=4, notes=[])
            fail(e, "midi_edit", "invalid_pitch", track_id=stable_ids["Accompaniment"], notes=[{"pitch": 128, "start": 0, "length": 1, "velocity": 100}])
            fail(e, "midi_edit", "invalid_velocity", track_id=stable_ids["Accompaniment"], notes=[{"pitch": 60, "start": 0, "length": 1, "velocity": 128}])
            corrupt = root / "corrupt.wav"; corrupt.write_bytes(b"not-a-wave")
            fail(e, "audio_import", "audio_import_failed", track_id=stable_ids["Audio"], path=str(corrupt), position_samples=0)
            evidence["boundary_safety"] = True
            ok(e, "close")
        finally: e.stop()
    print(json.dumps({"status": "PASS", "session_id": sid, "evidence": evidence}, sort_keys=True)); return 0
if __name__ == "__main__": raise SystemExit(main())
