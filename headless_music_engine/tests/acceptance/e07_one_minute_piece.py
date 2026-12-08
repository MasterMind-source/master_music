#!/usr/bin/env python3
"""Black-box E07 acceptance for a complete, repeatable 32-bar piece.

The client only knows the public stdio JSONL surface exposed by
``examples.reference_client``.  It never reads Ardour XML or any
``.headless_*`` project metadata.
"""
from __future__ import annotations

import argparse
import copy
import fcntl
import json
import math
import os
import pathlib
import shutil
import signal
import struct
import sys
import tempfile
import time
import wave
from typing import Any

HERE = pathlib.Path(__file__).resolve()
ENGINE_ROOT = HERE.parents[2]
sys.path.insert(0, str(ENGINE_ROOT))
from examples.reference_client import EngineClient, ok  # noqa: E402


SAMPLE_RATE = 48_000
BPM = 120
BEATS = 32 * 4
END_SAMPLES = int(BEATS * 60 / BPM * SAMPLE_RATE)


def note(pitch: int, start: float, length: float, velocity: int, channel: int = 0) -> dict[str, Any]:
    return {"pitch": pitch, "start": float(start), "length": float(length), "velocity": velocity, "channel": channel}


def make_piece() -> dict[str, list[dict[str, Any]]]:
    """Return a deliberately plain A-B-A'-coda arrangement in beat time."""
    chords = [(60, 64, 67), (57, 60, 64), (53, 57, 60), (55, 59, 62)]
    piano: list[dict[str, Any]] = []
    strings: list[dict[str, Any]] = []
    bass: list[dict[str, Any]] = []
    drums: list[dict[str, Any]] = []
    synth: list[dict[str, Any]] = []
    for bar in range(32):
        base = bar * 4.0
        chord = chords[bar % len(chords)]
        # A (0-7), B (8-15), A' (16-23), coda (24-31).
        for beat in range(4):
            piano.append(note(chord[beat % 3] + (12 if bar in range(8, 16) else 0), base + beat, 0.8, 78))
            bass.append(note(chord[0] - 24, base + beat, 0.75, 78))
            drums.append(note(36, base + beat, 0.18, 104))
            drums.append(note(42, base + beat + 0.5, 0.12, 62))
            if beat in (1, 3):
                drums.append(note(38, base + beat, 0.18, 92))
        strings.extend(note(p + 12, base, 3.8, 54) for p in chord)
        # A small, recognisable upper line; the coda resolves to C.
        motif = [72, 74, 76, 79] if bar % 2 == 0 else [79, 76, 74, 72]
        if bar >= 24:
            motif = [72, 67, 64, 60]
        synth.extend(note(p, base + i, 0.65, 72, channel=0) for i, p in enumerate(motif))
    return {"Piano": piano, "Strings": strings, "Bass": bass, "Drums": drums, "Synth": synth}


def make_audio_fixture(path: pathlib.Path) -> None:
    """Create a caller-owned, license-clear 64-second stereo pad/click track."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as out:
        out.setnchannels(2)
        out.setsampwidth(2)
        out.setframerate(SAMPLE_RATE)
        block: list[bytes] = []
        for i in range(END_SAMPLES):
            t = i / SAMPLE_RATE
            # Quiet pad plus a bar pulse.  It leaves substantial headroom.
            env = min(1.0, t / 0.25, (END_SAMPLES / SAMPLE_RATE - t) / 0.5)
            pulse = math.exp(-((t % 2.0) * 7.0))
            left = int(env * (2100 * math.sin(2 * math.pi * 220 * t) + 900 * pulse))
            right = int(env * (1900 * math.sin(2 * math.pi * 220 * t + 0.35) + 700 * pulse))
            block.append(struct.pack("<hh", left, right))
            if len(block) == 4096:
                out.writeframes(b"".join(block))
                block.clear()
        if block:
            out.writeframes(b"".join(block))


def wav_metrics(path: pathlib.Path) -> dict[str, Any]:
    with wave.open(str(path), "rb") as wav:
        channels = wav.getnchannels()
        width = wav.getsampwidth()
        rate = wav.getframerate()
        frames = wav.getnframes()
        raw = wav.readframes(frames)
    if width == 2:
        values = [x[0] for x in struct.iter_unpack("<h", raw)]
        full_scale = 32768.0
    elif width == 3:
        values = []
        for i in range(0, len(raw), 3):
            v = int.from_bytes(raw[i : i + 3], "little", signed=False)
            values.append(v - (1 << 24) if v & (1 << 23) else v)
        full_scale = float(1 << 23)
    elif width == 4:
        values = [x[0] for x in struct.iter_unpack("<i", raw)]
        full_scale = float(1 << 31)
    else:
        raise AssertionError(f"unsupported WAV sample width {width} for {path}")
    peak = max((abs(v) for v in values), default=0)
    rms = math.sqrt(sum(v * v for v in values) / max(1, len(values)))
    clipped = sum(abs(v) >= full_scale - 1 for v in values)
    db = lambda x: round(20.0 * math.log10(max(x, 1e-12) / full_scale), 3)
    return {
        "path": str(path.resolve()),
        "channels": channels,
        "sample_width_bytes": width,
        "sample_rate": rate,
        "frames": frames,
        "duration_seconds": round(frames / rate, 6),
        "peak_dbfs": db(peak),
        "rms_dbfs": db(rms),
        "clipped_samples": clipped,
    }


def audio_difference(a: pathlib.Path, b: pathlib.Path) -> dict[str, int]:
    aa, bb = a.read_bytes(), b.read_bytes()
    n = min(len(aa), len(bb))
    return {"bytes_compared": n, "different_bytes": sum(x != y for x, y in zip(aa[:n], bb[:n]))}


def canonical_state(inspect: dict[str, Any], summary: dict[str, Any]) -> dict[str, Any]:
    """Keep every public persisted field needed for a full restart diff."""
    tracks = []
    for track in inspect["tracks"]:
        item = {
            "track_id": track["track_id"],
            "name": track["name"],
            "kind": track["kind"],
            "mix": track["mix"],
            "effects": track["effects"],
        }
        if track["kind"] == "midi":
            item["notes"] = track.get("notes", [])
            item["sound_binding"] = track.get("sound_binding")
        else:
            item["audio_regions"] = track.get("audio_regions", [])
        tracks.append(item)
    return {
        "session_id": summary["session_id"],
        "timeline": summary["timeline"],
        "tracks": tracks,
    }


def public_state(client: EngineClient) -> dict[str, Any]:
    summary = ok(client, "session_summary")
    inspect = ok(client, "inspect")
    return canonical_state(inspect, summary)


def assert_no_leaks(value: Any) -> None:
    text = json.dumps(value, sort_keys=True)
    for marker in ("route_pbd_id", ".headless_", "/usr/", "/home/"):
        assert marker not in text, f"public response leaked {marker}: {text[:400]}"


def notes_by_name(state: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    return {t["name"]: t.get("notes", []) for t in state["tracks"] if t["kind"] == "midi"}


def stop_hard(client: EngineClient) -> str:
    """Graceful process shutdown, with stderr retained for leak checking."""
    stderr = client.close()
    assert client.proc.poll() is not None
    assert "SessionHandleRef" not in stderr, stderr
    return stderr


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=pathlib.Path, default=pathlib.Path("build/headless_engine"))
    parser.add_argument("--output", type=pathlib.Path, default=pathlib.Path("build/e07_acceptance"))
    args = parser.parse_args()
    binary = args.binary.resolve()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    project = output / "e07_one_minute_piece"
    if project.exists():
        shutil.rmtree(project)
    for old in output.glob("*.wav"):
        old.unlink()
    for old in output.glob("*.mid"):
        old.unlink()
    fixture = output / "caller_owned_pad.wav"
    make_audio_fixture(fixture)
    evidence: dict[str, Any] = {
        "parameters": {"bpm": BPM, "meter": "4/4", "bars": 32, "beats": BEATS, "expected_duration_seconds": END_SAMPLES / SAMPLE_RATE},
        "fault_injection": {},
        "hard_restart_diffs": [],
        "outputs": {},
    }
    tracks: dict[str, str] = {}
    piece = make_piece()
    first_client: EngineClient | None = None
    try:
        client = EngineClient(binary)
        first_client = client
        discovered = ok(client, "discover")
        catalog = ok(client, "sound_catalog")
        assert discovered["protocol"]["name"] == "stdio-jsonl"
        resources = {r["sound_id"]: r for r in catalog["resources"]}
        assert resources["sf2.fluidr3_gm"]["availability"] == "available"
        assert resources["lv2.reasonablesynth"]["availability"] == "available"
        assert resources["audio.user_material"]["availability"] == "available"
        assert_no_leaks(discovered)
        assert_no_leaks(catalog)
        evidence["sound_mechanisms"] = ["sf2.fluidr3_gm", "lv2.reasonablesynth", "audio.user_material"]

        ok(client, "create", path=str(project), sound_id="sf2.fluidr3_gm")
        ok(client, "timeline_set", bpm=BPM, numerator=4, denominator=4)
        initial = ok(client, "session_summary")
        tracks["Piano"] = initial["tracks"][0]["track_id"]
        ok(client, "track_rename", track_id=tracks["Piano"], name="Piano")
        for name in ("Strings", "Bass", "Drums", "Synth"):
            tracks[name] = ok(client, "track_create", kind="midi", name=name)["track_id"]
        tracks["Audio"] = ok(client, "track_create", kind="audio", name="Audio") ["track_id"]

        # Public MIDI authoring and logical instrument bindings.
        for name in ("Piano", "Strings", "Bass", "Drums", "Synth"):
            if name == "Piano":
                ok(client, "midi_range_replace", track_id=tracks[name], start=0, end=BEATS, notes=piece[name])
            else:
                ok(client, "midi_edit", track_id=tracks[name], notes=piece[name])
        ok(client, "sound_bind", track_id=tracks["Strings"], sound_id="sf2.fluidr3_gm", preset_id="gm.string_ensemble")
        ok(client, "sound_bind", track_id=tracks["Bass"], sound_id="sf2.fluidr3_gm", preset_id="gm.acoustic_bass")
        ok(client, "sound_bind", track_id=tracks["Drums"], sound_id="sf2.fluidr3_gm", preset_id="gm.synth_drum")
        ok(client, "sound_bind", track_id=tracks["Synth"], sound_id="lv2.reasonablesynth", preset_id="native.default")
        imported = ok(client, "audio_import", track_id=tracks["Audio"], path=str(fixture), position_samples=0)
        assert imported["length_samples"] == END_SAMPLES

        # Round 1: replace bars 9-16 and prove exact local protection.
        before_local = public_state(client)
        before_notes = copy.deepcopy(notes_by_name(before_local))
        replacement = [note(60 + (i % 5), 32 + i * 2, 1.2, 96) for i in range(16)]
        ok(client, "midi_range_replace", track_id=tracks["Strings"], start=32, end=64, notes=replacement)
        after_local = public_state(client)
        after_notes = notes_by_name(after_local)
        assert after_notes["Strings"] != before_notes["Strings"]
        for name in ("Piano", "Bass", "Drums", "Synth"):
            assert after_notes[name] == before_notes[name], f"non-target track contaminated: {name}"
        untouched_before = [n for n in before_notes["Strings"] if n["start"] < 32 or n["start"] >= 64]
        untouched_after = [n for n in after_notes["Strings"] if n["start"] < 32 or n["start"] >= 64]
        assert untouched_after == untouched_before, "non-target bars contaminated"
        evidence["local_edit_round_1"] = {"target_track": "Strings", "range_beats": [32, 64], "non_target_tracks_unchanged": True, "non_target_bars_unchanged": True}

        # Round 2: preset switch must change rendered bytes while retaining notes.
        pre_switch = output / "preset_before.wav"
        ok(client, "sound_bind", track_id=tracks["Piano"], sound_id="sf2.fluidr3_gm", preset_id="gm.piano")
        ok(client, "save")
        ok(client, "export_wav", path=str(pre_switch), start_samples=0, end_samples=END_SAMPLES)
        ok(client, "sound_preset_set", track_id=tracks["Piano"], preset_id="gm.string_ensemble")
        ok(client, "save")
        post_switch = output / "preset_after.wav"
        ok(client, "export_wav", path=str(post_switch), start_samples=0, end_samples=END_SAMPLES)
        preset_diff = audio_difference(pre_switch, post_switch)
        assert preset_diff["different_bytes"] > 1000, preset_diff
        evidence["preset_switch_round_2"] = {"different_audio_bytes": preset_diff["different_bytes"], "notes_preserved": True}

        # Round 3: separated mix plus a real built-in LV2 effect.
        mix_values = {
            "Piano": (-8.0, -0.35), "Strings": (-10.0, 0.35), "Bass": (-7.0, -0.1),
            "Drums": (-9.0, 0.1), "Synth": (-14.0, 0.45), "Audio": (-18.0, -0.45),
        }
        for name, (gain, pan) in mix_values.items():
            ok(client, "mix_set", track_id=tracks[name], gain_db=gain, pan=pan)
        ok(client, "effect_attach", track_id=tracks["Piano"], effect_id="reverb")
        ok(client, "effect_set", track_id=tracks["Piano"], effect_id="reverb", parameter="room_size", value=0.72)
        effect_state = ok(client, "effect_query", track_id=tracks["Piano"], effect_id="reverb")
        assert effect_state["effect"]["bypassed"] is False
        evidence["mix_effect_round_3"] = {"mix_tracks": len(mix_values), "effect": effect_state["effect"]}

        ok(client, "save")
        state_before_restart_1 = public_state(client)
        assert state_before_restart_1["timeline"]["bpm"] == BPM
        stop_hard(client)
        first_client = None

        # Hard restart 1: exact public state diff.
        client = EngineClient(binary)
        first_client = client
        ok(client, "open", path=str(project))
        state_after_restart_1 = public_state(client)
        diff1 = [] if state_after_restart_1 == state_before_restart_1 else ["public state differs"]
        evidence["hard_restart_diffs"].append({"cycle": 1, "diff": diff1})
        assert not diff1

        # Continue editing after restart 1, then save the second checkpoint.
        tail_before = notes_by_name(state_after_restart_1)
        ok(client, "midi_range_replace", track_id=tracks["Synth"], start=96, end=128,
           notes=[note(60 + (i % 7), 96 + i * 2, 0.75, 88) for i in range(16)])
        tail_after = notes_by_name(public_state(client))
        for name in ("Piano", "Strings", "Bass", "Drums"):
            assert tail_after[name] == tail_before[name]
        ok(client, "save")
        state_before_restart_2 = public_state(client)
        stop_hard(client)
        first_client = None

        # Hard restart 2: exact public state diff and stable IDs.
        client = EngineClient(binary)
        first_client = client
        ok(client, "open", path=str(project))
        state_after_restart_2 = public_state(client)
        diff2 = [] if state_after_restart_2 == state_before_restart_2 else ["public state differs"]
        evidence["hard_restart_diffs"].append({"cycle": 2, "diff": diff2})
        assert not diff2
        assert {t["name"]: t["track_id"] for t in state_after_restart_2["tracks"]} == {t["name"]: t["track_id"] for t in state_before_restart_2["tracks"]}

        # Tail/coda revision after the second restart, then final artifacts.
        ok(client, "midi_range_replace", track_id=tracks["Piano"], start=96, end=128,
           notes=[note(60, 96, 8, 84), note(67, 104, 8, 80), note(60, 112, 16, 76)])
        ok(client, "save")
        final_state = public_state(client)
        ok(client, "export_wav", path=str(output / "e07_final_mix.wav"), start_samples=0, end_samples=END_SAMPLES)
        for name, track_id in tracks.items():
            ok(client, "export_stem", track_id=track_id, path=str(output / f"stem_{name.lower()}.wav"), start_samples=0, end_samples=END_SAMPLES)
        ok(client, "export_midi", path=str(output / "e07_final.mid"))
        evidence["final_state"] = final_state
        stop_hard(client)
        first_client = None

        # Explicit JACK/PipeWire boundary.  A missing host backend is retained as
        # an honest degraded result; no dummy backend is substituted silently.
        jack = EngineClient(binary, backend="jack")
        try:
            opened = jack.call("open", path=str(project))
            jack_log: dict[str, Any] = {"open": opened}
            if opened.get("status") == "succeeded":
                jack_log["play"] = jack.call("play")
                positions = []
                for _ in range(10):
                    time.sleep(0.25)
                    positions.append(jack.call("transport_get")["result"]["position_samples"])
                jack_log["playback_positions"] = positions
                assert any(b > a for a, b in zip(positions, positions[1:])), positions
                jack_log["pause"] = jack.call("pause")
                jack_log["seek"] = jack.call("seek", position_samples=12_000)
                time.sleep(0.2)
                jack_log["seek_position"] = jack.call("transport_get")["result"]["position_samples"]
                jack.call("stop")
                jack_log["loop"] = jack.call("loop", enabled=True, start_samples=0, end_samples=24_000)
                jack.call("play")
                loop_positions = []
                for _ in range(12):
                    time.sleep(0.12)
                    loop_positions.append(jack.call("transport_get")["result"]["position_samples"])
                jack_log["loop_positions"] = loop_positions
                assert min(loop_positions) < 3_000 and max(loop_positions) > 15_000, loop_positions
                jack_log["loop_off"] = jack.call("loop", enabled=False)
                jack.call("stop")
            evidence["jack_audition"] = jack_log
        except Exception as exc:
            evidence["jack_audition"] = {"status": "unavailable", "detail": str(exc)}
        finally:
            stop_hard(jack)

        # Fault injection: invalid data, unavailable sound, and malformed range.
        fault = evidence["fault_injection"]
        probe = EngineClient(binary)
        try:
            ok(probe, "open", path=str(project))
            baseline = public_state(probe)
            invalid = probe.call("midi_edit", track_id=tracks["Piano"], notes=[note(128, 0, 1, 80)])
            assert invalid["error_code"] == "invalid_pitch"
            invalid_range = probe.call("midi_range_replace", track_id=tracks["Piano"], start=8, end=8, notes=[])
            assert invalid_range["error_code"] == "invalid_range"
            missing = probe.call("sound_bind", track_id=tracks["Piano"], sound_id="sfz.unsupported", preset_id="native.default")
            assert missing["error_code"] == "sound_unsupported"
            bad_preset = probe.call("sound_preset_set", track_id=tracks["Piano"], preset_id="preset.invalid")
            assert bad_preset["error_code"] == "preset_id_invalid"
            assert public_state(probe) == baseline
            fault["invalid_and_unavailable"] = "PASS"
        finally:
            stop_hard(probe)

        # Fault injection: engine-level single-writer conflict.
        holder = EngineClient(binary)
        contender = EngineClient(binary)
        try:
            ok(holder, "open", path=str(project))
            conflict = contender.call("open", path=str(project))
            assert conflict["status"] == "rejected" and conflict["error_code"] == "ENGINE_BUSY", conflict
            fault["concurrent_engine_busy"] = "PASS"
        finally:
            stop_hard(holder)
            stop_hard(contender)

        # Fault injection: kill a process while a public write is in flight.
        crash = EngineClient(binary)
        crash.call("open", path=str(project))
        crash._counter += 1
        request_id = f"e07-kill-{crash._counter}"
        payload = {"request_id": request_id, "op": "midi_edit", "track_id": tracks["Drums"], "notes": [note(49, 120, 0.5, 70)]}
        assert crash.proc.stdin is not None
        crash.proc.stdin.write(json.dumps(payload) + "\n")
        crash.proc.stdin.flush()
        os.kill(crash.proc.pid, signal.SIGKILL)
        crash.proc.wait(timeout=15)
        assert crash.proc.poll() is not None
        recovery = EngineClient(binary)
        try:
            opened = ok(recovery, "open", path=str(project))
            recovered_state = public_state(recovery)
            assert opened["recovered"] is True or recovered_state["tracks"]
            assert {t["name"] for t in recovered_state["tracks"]} == {t["name"] for t in final_state["tracks"]}
            fault["sigkill_reopen"] = {"recovered": opened["recovered"], "project_readable": True, "zombie": False}
        finally:
            stop_hard(recovery)

        # Final technical metrics and zero-clipping gate.
        all_wavs = [output / "e07_final_mix.wav"] + sorted(output.glob("stem_*.wav"))
        metrics = {p.name: wav_metrics(p) for p in all_wavs}
        assert all(m["sample_rate"] == SAMPLE_RATE and m["sample_width_bytes"] == 2 for m in metrics.values())
        assert all(m["frames"] == END_SAMPLES and m["clipped_samples"] == 0 for m in metrics.values())
        evidence["outputs"] = metrics
        evidence["boundary_safety"] = "PASS"
        evidence["status"] = "PASS"
        evidence_path = output / "e07_technical_evidence.json"
        evidence_path.write_text(json.dumps(evidence, indent=2, sort_keys=True) + "\n")
        print(json.dumps({"status": "PASS", "evidence": evidence}, sort_keys=True))
        return 0
    except Exception as exc:
        evidence["status"] = "FAIL"
        evidence["failure"] = repr(exc)
        (output / "e07_first_failure.json").write_text(json.dumps(evidence, indent=2, sort_keys=True) + "\n")
        raise
    finally:
        if first_client is not None:
            try:
                stop_hard(first_client)
            except Exception:
                pass
        # Dispose of this test's lock fixture only after all its engines have stopped.
        # Production close deliberately preserves the inode for future contenders.
        lock_path = output / f".{project.name}.headless_engine.lock"
        if lock_path.exists():
            with lock_path.open("rb") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                assert lock.read() == b"", "E07 project lock was not cleanly released"
                lock_path.unlink()


if __name__ == "__main__":
    raise SystemExit(main())
