#!/usr/bin/env python3
"""Black-box E08.1 + E08.2 hardening, adversarial protocol, flock concurrency, and stem-range checks."""
from __future__ import annotations

import json
import pathlib
import shutil
import sys
import tempfile
import wave
import xml.etree.ElementTree as ET

from e05_client import midi_notes

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "examples"))
from reference_client import EngineClient, ok


def main() -> None:
    binary = (
        pathlib.Path(sys.argv[sys.argv.index("--binary") + 1])
        if "--binary" in sys.argv
        else pathlib.Path("build/headless_engine")
    )
    root = pathlib.Path(tempfile.mkdtemp(prefix="hme-e08-hardening-"))
    c: EngineClient | None = None
    c2: EngineClient | None = None
    try:
        c = EngineClient(binary)
        d = c.call("discover")
        assert d["status"] == "succeeded"
        assert len(d["result"]["capabilities"]) == 11

        # E08.2: Precondition check without an open session
        no_sess = c.call("midi_edit", track_id="trk-none", notes=[{"pitch": 60, "start": 0, "length": 1, "velocity": 90}])
        assert no_sess["status"] != "succeeded" and no_sess.get("error_code") == "NO_SESSION", no_sess

        p = root / "empty"
        assert c.call("create", path=str(p))["status"] == "succeeded"
        assert c.call("inspect")["result"]["tracks"] == []

        # E08.1: Duplicate request_id replays original terminal state
        def raw(body: dict) -> dict:
            assert c is not None
            c.proc.stdin.write(json.dumps(body) + "\n")
            c.proc.stdin.flush()
            return json.loads(c.proc.stdout.readline())

        first = raw({"request_id": "same", "op": "track_create", "kind": "midi", "name": "One"})
        second = raw({"request_id": "same", "op": "track_create", "kind": "midi", "name": "Two"})
        assert first == second and first["status"] == "succeeded"
        track_id = first["result"]["track_id"]

        # E08.1: Invalid JSON trailing tokens rejected before dispatch
        c.proc.stdin.write('{"request_id":"bad","op":"ping"} trailing\n')
        c.proc.stdin.flush()
        line = c.proc.stdout.readline()
        assert json.loads(line)["error_code"] == "invalid_request"

        for i, bad_op in enumerate(({}, {"op": 13}, {"op": None}, {"op": []})):
            reply = raw({"request_id": f"bad-op-{i}", **bad_op})
            assert reply["request_id"] == f"bad-op-{i}" and reply["error_code"] == "invalid_request", reply
        for stop in (True, False):
            batch = raw({"request_id": f"outer-{stop}", "op": "batch", "stop_on_error": stop, "steps": [
                {"op": "ping", "request_id": f"inner-{stop}"},
                None, {"op": 13, "request_id": f"invalid-{stop}"}, {"op": "ping"},
            ]})
            assert batch["request_id"] == f"outer-{stop}", batch
            result = batch["result"]
            assert result["partial_failure"] and result["failed_step_index"] == 1, batch
            assert [step["index"] for step in result["steps"]] == ([0, 1] if stop else [0, 1, 2, 3]), batch
            for step in result["steps"]:
                assert step["request_id"] == step["response"]["request_id"], step
                if step["index"] in (1, 2):
                    assert step["response"]["error_code"] == "invalid_request", step

        # An unwritable log must leave the applied operation and its replay observable.
        log = p / ".headless_operations.jsonl"
        log.unlink()
        log.mkdir()
        write = {"request_id": "log-failure", "op": "track_rename", "track_id": track_id, "name": "Still open"}
        terminal = raw(write)
        assert terminal["status"] == "succeeded" and raw(write) == terminal, terminal
        assert ok(c, "inspect")["tracks"][0]["name"] == "Still open"
        log.rmdir()

        # E08.2: Invalid pitch, invalid gain_db (> +6.0 dB), invalid CC value
        bad_pitch = c.call("midi_edit", track_id=track_id, notes=[{"pitch": 128, "start": 0, "length": 1, "velocity": 90}])
        assert bad_pitch["status"] != "succeeded" and bad_pitch.get("error_category") == "invalid_input", bad_pitch

        bad_gain = c.call("mix_set", track_id=track_id, gain_db=10.0)
        assert bad_gain["status"] != "succeeded" and bad_gain.get("error_code") == "invalid_gain_db", bad_gain

        bad_cc = c.call("midi_edit", track_id=track_id, cc=[{"controller": 64, "beat": 0, "value": 200}])
        assert bad_cc["status"] != "succeeded", bad_cc

        # E08.2: Dummy realtime audition explicitly unavailable
        dummy_play = c.call("play")
        assert dummy_play["status"] != "succeeded"
        assert dummy_play.get("error_code") == "realtime_backend_unavailable", dummy_play
        assert dummy_play.get("error_category") == "unavailable", dummy_play

        # E08.2: Custom export_stem sample range honored (288000 frames = 6.0s @ 48 kHz)
        assert c.call("sound_bind", track_id=track_id, sound_id="sf2.fluidr3_gm", preset_id="gm.piano")["status"] == "succeeded"
        assert (
            c.call(
                "midi_edit",
                track_id=track_id,
                notes=[
                    {"pitch": 60, "start": 0, "length": 2, "velocity": 90},
                    {"pitch": 64, "start": 2, "length": 2, "velocity": 92},
                    {"pitch": 67, "start": 4, "length": 4, "velocity": 95},
                ],
            )["status"]
            == "succeeded"
        )
        assert c.call("save")["status"] == "succeeded"
        stem_path = root / "stem_6s.wav"
        stem_res = c.call("export_stem", path=str(stem_path), track_id=track_id, start_samples=0, end_samples=288000)
        assert stem_res["status"] == "succeeded", stem_res
        with wave.open(str(stem_path), "rb") as wf:
            assert wf.getframerate() == 48000
            assert wf.getnframes() == 288000, f"expected 288000 stem frames, got {wf.getnframes()}"

        baseline = ok(c, "midi_query", track_id=track_id)
        valid = {"pitch": 65, "start": 2, "length": 1, "velocity": 100}
        for payload in (
            {"notes": None}, {"notes": [valid, "bad"]}, {"cc": {}}, {"cc": [False]},
            {"notes": [{**valid, "pitch": 0.5}]}, {"notes": [{**valid, "velocity": 1e100}]},
            {"notes": [{**valid, "channel": "1"}]}, {"notes": [{**valid, "length": 1e-8}]},
            {"cc": [{"controller": 1e100, "beat": 2, "value": 64}]},
        ):
            for operation, interval in (("midi_edit", {}), ("midi_range_replace", {"start": 2, "end": 4})):
                failure = c.call(operation, track_id=track_id, **interval, **payload)
                assert failure["status"] == "failed" and failure["error_category"] == "invalid_input", failure
                assert ok(c, "midi_query", track_id=track_id) == baseline

        # Failure to publish the actual render must never be reported as success.
        blocked = root / "blocked.wav"
        blocked.mkdir()
        for op, fields in (("export_wav", {}), ("export_stem", {"track_id": track_id})):
            invalid = c.call(op, path=str(root / "bad.wav"), start_samples=1e100, **fields)
            assert invalid["error_code"] == "invalid_range", invalid
            failure = c.call(op, path=str(blocked), end_samples=4096, **fields)
            assert failure["error_code"] == "export_failed" and str(root) not in json.dumps(failure), failure
        nonwav_name = root / "caller-name.audio"
        artifact = ok(c, "export_wav", path=str(nonwav_name), end_samples=4096)
        assert artifact["artifact"] == nonwav_name.name and nonwav_name.stat().st_size > 0

        audio_track = ok(c, "track_create", kind="audio", name="Sample validation")["track_id"]
        for value in (1e100, 0.5, "100", None):
            failure = c.call("audio_import", track_id=audio_track, path=str(stem_path), position_samples=value)
            assert failure["error_code"] == "invalid_audio_position", failure
        audio_region = ok(c, "audio_import", track_id=audio_track, path=str(stem_path))["region_id"]
        audio_baseline = ok(c, "audio_query", track_id=audio_track)
        for operation, fields, code in (
            ("audio_move", {"position_samples": 1e100}, "invalid_audio_position"),
            ("audio_crop", {"start_samples": 1e100, "length_samples": 1}, "invalid_audio_crop"),
            ("audio_crop", {"start_samples": 0, "length_samples": 0.5}, "invalid_audio_crop"),
        ):
            failure = c.call(operation, track_id=audio_track, region_id=audio_region, **fields)
            assert failure["error_code"] == code, failure
            assert ok(c, "audio_query", track_id=audio_track) == audio_baseline
        ok(c, "track_delete", track_id=audio_track)

        lock = root / f".{p.name}.headless_engine.lock"
        inode = lock.stat().st_ino
        alias = root / "project-alias"
        alias.symlink_to(p, target_is_directory=True)
        c2 = EngineClient(binary)
        busy = c2.call("open", path=str(alias))
        assert busy["status"] == "rejected" and busy["error_code"] == "ENGINE_BUSY", busy
        assert ok(c, "session_summary")["session_id"]

        # Give the persisted fixture a source offset and a new timeline position.
        ok(c, "midi_edit", track_id=track_id, cc=[
            {"controller": 11, "beat": beat, "value": value}
            for beat, value in [(0.5, 25), (1.5, 50), (2.5, 75), (4.5, 100), (6, 110)]
        ])
        ok(c, "save")
        ok(c, "close")
        assert lock.stat().st_ino == inode and lock.read_bytes() == b""
        session_file = p / "e02_session.ardour"
        session = ET.parse(session_file)
        region = session.find("./Playlists/Playlist/Region[@type='midi']")
        assert region is not None
        region.attrib.update(start="b1920", length="b7680@b19200", position="b19200")
        session.write(session_file, encoding="utf-8", xml_declaration=True)

        # Force a failure after constructing the Session, at identity persistence.
        identity = p / ".headless_identity.json"
        saved_identity = identity.read_bytes()
        identity.unlink()
        identity.mkdir()
        failure = c2.call("open", path=str(alias))
        assert failure["error_code"] == "atomic_rename_failed", failure
        assert c2.call("inspect")["error_code"] == "NO_SESSION"
        assert lock.stat().st_ino == inode and lock.read_bytes() == b""
        assert not (p / ".headless_active_op.json").exists()
        identity.rmdir()
        identity.write_bytes(saved_identity)

        assert ok(c, "open", path=str(alias))["recovered"] is False
        projected = ok(c, "midi_query", track_id=track_id)
        assert [(n["pitch"], n["start"], n["length"]) for n in projected["notes"]] == [
            (60, 10, 1), (64, 11, 2), (67, 13, 1),
        ], projected
        assert [(cc["beat"], cc["value"]) for cc in projected["cc"]] == [(10.5, 50), (11.5, 75), (13.5, 100)], projected
        summary = ok(c, "session_summary")["tracks"][0]
        assert summary["beat_range"] == {"start": 10, "end": 14} and summary["cc_count"] == 3
        midi = root / "cropped.mid"
        ok(c, "export_midi", path=str(midi))
        assert [(pitch, tick, length) for pitch, tick, length, _ in midi_notes(midi)] == [
            (60, 19200, 1920), (64, 21120, 3840), (67, 24960, 1920),
        ]
        before = c.call("midi_range_replace", track_id=track_id, start=9, end=13,
                        notes=[{**valid, "start": 9}])
        assert before["error_code"] == "invalid_note_time", before
        assert ok(c, "midi_query", track_id=track_id) == projected
        changed = ok(c, "midi_range_replace", track_id=track_id, start=11, end=14,
                     notes=[{**valid, "start": 11.5}], cc=[{"controller": 11, "beat": 11.25, "value": 88}])
        assert (changed["added"], changed["removed"]) == (1, 1), changed
        assert [(n["pitch"], n["start"]) for n in changed["notes"]] == [(60, 10), (65, 11.5), (67, 13)], changed
        assert [(cc["beat"], cc["value"]) for cc in changed["cc"]] == [(10.5, 50), (11.25, 88)], changed
        unchanged_notes = changed["notes"]
        cleared_cc = ok(c, "midi_range_replace", track_id=track_id, start=11, end=14, cc=[])
        assert cleared_cc["notes"] == unchanged_notes and [cc["beat"] for cc in cleared_cc["cc"]] == [10.5]
        # Equal-valued points before the range must survive both appends and middle inserts.
        for trailing in ([], [{"controller": 1, "beat": 13.5, "value": 90}]):
            ok(c, "midi_range_replace", track_id=track_id, start=10, end=14, cc=[
                {"controller": 1, "beat": beat, "value": 40} for beat in (10.25, 10.5)
            ] + trailing)
            same_value = ok(c, "midi_range_replace", track_id=track_id, start=11, end=13,
                            cc=[{"controller": 1, "beat": 11, "value": 40}])
            assert [(cc["beat"], cc["value"]) for cc in same_value["cc"]] == (
                [(10.25, 40), (10.5, 40), (11, 40)] + [(cc["beat"], cc["value"]) for cc in trailing]
            ), same_value
        ok(c, "close")
        assert lock.stat().st_ino == inode and lock.read_bytes() == b""
        assert ok(c2, "open", path=str(p))["recovered"] is False
        ok(c2, "close")
        c2.close()
        c2 = None
        c.close()
        c = None
        print("E08_HARDENING=PASS")
        print("E08_2_BOUNDARY_AND_STEM_RANGE=PASS")
    finally:
        if c2 is not None:
            try:
                c2.call("shutdown")
            except Exception:
                pass
            c2.close()
        if c is not None:
            try:
                c.call("shutdown")
            except Exception:
                pass
            c.close()
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()
