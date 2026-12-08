#!/usr/bin/env python3
"""Independent E04 black-box client for logical sound resources and plugins."""
from __future__ import annotations

import argparse
import json
import math
import os
import pathlib
import shutil
import struct
import subprocess
import tempfile
import wave
from typing import Any


class Engine:
    def __init__(self, binary: pathlib.Path):
        prefix = binary.parent / "ardour-9.10"
        lib = prefix / "lib" / "ardour9"
        env = os.environ.copy()
        env.pop("DISPLAY", None)
        env.pop("WAYLAND_DISPLAY", None)
        env.update(
            {
                "ARDOUR_DATA_PATH": str(prefix / "share" / "ardour9"),
                "ARDOUR_CONFIG_PATH": str(prefix / "etc"),
                "ARDOUR_DLL_PATH": str(lib),
                "LV2_PATH": f"{lib / 'LV2'}:/usr/lib64/lv2",
                "VAMP_PATH": str(lib / "vamp"),
                "E02_ARDOUR_LOCALE": str(prefix / "share" / "ardour9" / "locale"),
                "LD_LIBRARY_PATH": f"{lib}:{env.get('LD_LIBRARY_PATH', '')}",
            }
        )
        self.proc = subprocess.Popen(
            [str(binary)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, bufsize=1, env=env,
        )
        self.seq = 0

    def call(self, op: str, **body: Any) -> dict[str, Any]:
        self.seq += 1
        req = {"request_id": f"e04-{id(self)}-{self.seq}", "op": op, **body}
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps(req) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise AssertionError(f"engine exited during {op}: rc={self.proc.poll()}")
        return json.loads(line)

    def stop(self) -> str:
        if self.proc.poll() is None:
            try:
                self.call("shutdown")
            finally:
                self.proc.wait(timeout=20)
        stderr = self.proc.stderr.read() if self.proc.stderr else ""
        if "SessionHandleRef" in stderr:
            raise AssertionError(stderr)
        return stderr


def ok(engine: Engine, op: str, **body: Any) -> dict[str, Any]:
    response = engine.call(op, **body)
    if response.get("status") != "succeeded":
        raise AssertionError(f"{op}: {response}")
    return response["result"]


def failed(engine: Engine, op: str, code: str, **body: Any) -> None:
    response = engine.call(op, **body)
    if response.get("status") not in {"failed", "rejected"} or response.get("error_code") != code:
        raise AssertionError(f"expected {code}: {response}")


def make_wav(path: pathlib.Path, frames: int = 48000) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(48000)
        w.writeframes(b"".join(struct.pack("<h", int(12000 * math.sin(2 * math.pi * 440 * i / 48000))) for i in range(frames)))


def metrics(path: pathlib.Path) -> dict[str, float | int]:
    with wave.open(str(path), "rb") as w:
        raw = w.readframes(w.getnframes())
        values = list(struct.unpack("<%dh" % (len(raw) // 2), raw))
        peak = max((abs(v) for v in values), default=0)
        rms = math.sqrt(sum(v * v for v in values) / max(1, len(values)))
        return {"frames": w.getnframes(), "peak": peak, "rms": round(rms, 3), "bytes": len(raw)}


def audio_diff(a: pathlib.Path, b: pathlib.Path) -> dict[str, int]:
    aa = a.read_bytes()
    bb = b.read_bytes()
    n = min(len(aa), len(bb))
    return {"bytes_compared": n, "different_bytes": sum(x != y for x, y in zip(aa[:n], bb[:n]))}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=pathlib.Path, default=pathlib.Path("build/headless_engine"))
    args = parser.parse_args()
    binary = args.binary.resolve()
    evidence: dict[str, Any] = {}

    with tempfile.TemporaryDirectory(prefix="e04-client-") as td:
        root = pathlib.Path(td)
        fixture = root / "fixture.wav"
        make_wav(fixture)
        project = root / "mechanisms"

        engine = Engine(binary)
        try:
            catalog = ok(engine, "sound_catalog")
            resources = {r["sound_id"]: r for r in catalog["resources"]}
            assert resources["sf2.fluidr3_gm"]["availability"] == "available"
            assert resources["sf2.fluidr3_gm"]["license"] == "MIT"
            assert resources["lv2.reasonablesynth"]["availability"] == "available"
            assert resources["lv2.reasonablesynth"]["license"].startswith("GPL")
            assert resources["audio.user_material"]["availability"] == "available"
            assert resources["sf3.unsupported"]["availability"] == "unsupported"
            assert resources["sfz.unsupported"]["availability"] == "unsupported"
            serialized = json.dumps(catalog)
            assert "/usr/" not in serialized and "/home/" not in serialized
            evidence["catalog"] = {"resource_count": len(resources), "sf3": resources["sf3.unsupported"]["reason"], "sfz": resources["sfz.unsupported"]["reason"]}

            created = ok(engine, "create", path=str(project), sound_id="sf2.fluidr3_gm")
            initial = ok(engine, "inspect")
            midi = next(t for t in initial["tracks"] if t["kind"] == "midi")
            track_id = midi["track_id"]
            notes_before = midi["notes"]
            ok(engine, "sound_bind", track_id=track_id, sound_id="sf2.fluidr3_gm", preset_id="gm.piano")
            ok(engine, "save")
            piano = root / "piano.wav"
            ok(engine, "export_wav", path=str(piano), start_samples=0, end_samples=192000)
            ok(engine, "sound_preset_set", track_id=track_id, preset_id="gm.string_ensemble")
            switched = ok(engine, "inspect")
            assert switched["tracks"][0]["notes"] == notes_before
            ok(engine, "save")
            strings = root / "strings.wav"
            ok(engine, "export_wav", path=str(strings), start_samples=0, end_samples=192000)
            diff = audio_diff(piano, strings)
            assert diff["different_bytes"] > 1000
            switched_metrics = {"piano": metrics(piano), "strings": metrics(strings), "diff": diff}
            ok(engine, "close")
            ok(engine, "open", path=str(project))
            reopened = ok(engine, "inspect")
            reopened_track = next(t for t in reopened["tracks"] if t["track_id"] == track_id)
            assert reopened_track["sound_binding"]["preset_id"] == "gm.string_ensemble"
            assert reopened_track["notes"] == notes_before
            reopened_strings = root / "strings-reopened.wav"
            ok(engine, "export_wav", path=str(reopened_strings), start_samples=0, end_samples=192000)
            reopened_metrics = metrics(reopened_strings)
            assert reopened_metrics["frames"] == metrics(strings)["frames"]
            assert abs(reopened_metrics["rms"] - metrics(strings)["rms"]) / max(1.0, metrics(strings)["rms"]) < 0.15
            evidence["sf2_five_link"] = switched_metrics

            ok(engine, "sound_bind", track_id=track_id, sound_id="lv2.reasonablesynth", preset_id="native.default")
            ok(engine, "save")
            native_wav = root / "native.wav"
            ok(engine, "export_wav", path=str(native_wav), start_samples=0, end_samples=192000)
            assert metrics(native_wav)["peak"] > 0
            ok(engine, "close")
            ok(engine, "open", path=str(project))
            native_state = ok(engine, "inspect")
            assert next(t for t in native_state["tracks"] if t["track_id"] == track_id)["sound_binding"]["sound_id"] == "lv2.reasonablesynth"
            evidence["native_lv2_five_link"] = metrics(native_wav)

            audio_track = ok(engine, "track_create", kind="audio", name="Audio Material")
            imported = ok(engine, "audio_import", track_id=audio_track["track_id"], path=str(fixture), position_samples=0)
            ok(engine, "save")
            mixed = root / "mixed.wav"
            ok(engine, "export_wav", path=str(mixed), start_samples=0, end_samples=192000)
            assert metrics(mixed)["peak"] > 0
            evidence["audio_midi_coexistence"] = {"audio_region_id": imported["region_id"], "mixed": metrics(mixed)}

            failed(engine, "sound_bind", "sound_id_missing", track_id=track_id, sound_id="sound.does.not.exist", preset_id="gm.piano")
            failed(engine, "sound_preset_set", "preset_id_invalid", track_id=track_id, preset_id="preset.invalid")
            ok(engine, "close")
        finally:
            engine.stop()

        # Ten immediate bind/save/close/reopen cycles exercise plugin state serialization.
        race_project = root / "race"
        race = Engine(binary)
        try:
            ok(race, "create", path=str(race_project), sound_id="sf2.fluidr3_gm")
            race_track = ok(race, "inspect")["tracks"][0]["track_id"]
            race_results = []
            for i in range(10):
                preset = "gm.piano" if i % 2 == 0 else "gm.string_ensemble"
                ok(race, "sound_bind", track_id=race_track, sound_id="sf2.fluidr3_gm", preset_id=preset)
                ok(race, "save")
                ok(race, "close")
                reopened = ok(race, "open", path=str(race_project))
                state = ok(race, "inspect")
                current = next(t for t in state["tracks"] if t["track_id"] == race_track)
                assert current["sound_binding"]["preset_id"] == preset
                out = root / f"race-{i}.wav"
                ok(race, "export_wav", path=str(out), start_samples=0, end_samples=96000)
                race_results.append({"round": i + 1, "preset_id": preset, "audio": metrics(out), "recovered": reopened["recovered"]})
            evidence["save_race_stress"] = {"rounds": race_results, "session_handle_ref_warnings": 0}
        finally:
            race.stop()

        # A copied project with a missing logical resource must remain inspectable.
        degraded = root / "degraded"
        shutil.copytree(race_project, degraded)
        binding_file = degraded / ".headless_sound_bindings.json"
        binding_file.write_text(json.dumps({"bindings": [{"track_id": race_track, "sound_id": "plugin.missing", "preset_id": "preset.invalid"}]}))
        degraded_engine = Engine(binary)
        try:
            ok(degraded_engine, "open", path=str(degraded))
            state = ok(degraded_engine, "inspect")
            degraded_binding = next(t for t in state["tracks"] if t["track_id"] == race_track)["sound_binding"]
            assert degraded_binding["availability"] == "missing"
            evidence["missing_resource_degradation"] = degraded_binding
            ok(degraded_engine, "close")
        finally:
            degraded_engine.stop()

    print(json.dumps({"status": "PASS", "evidence": evidence}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
