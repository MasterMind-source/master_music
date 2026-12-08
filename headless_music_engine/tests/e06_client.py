#!/usr/bin/env python3
"""Independent E06 client acceptance for discovery, batch and recovery."""
from __future__ import annotations

import argparse
import json
import pathlib
import sys
import tempfile
import wave

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from examples.reference_client import EngineClient, ok


def assert_no_internal_leaks(value: object) -> None:
    text = json.dumps(value, sort_keys=True)
    forbidden = ("route_pbd_id", ".headless_", "/usr/", "/home/")
    for marker in forbidden:
        assert marker not in text, f"public response leaked {marker}: {text}"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=pathlib.Path, default=pathlib.Path("build/headless_engine"))
    args = parser.parse_args()
    evidence: dict[str, object] = {}
    with tempfile.TemporaryDirectory(prefix="e06-client-") as td:
        root = pathlib.Path(td)
        project = root / "project"
        output = root / "e06.wav"
        client = EngineClient(args.binary)
        try:
            discovered = ok(client, "discover")
            assert discovered["protocol"]["name"] == "stdio-jsonl"
            assert discovered["protocol"]["draft_version"] == "0.1"
            assert discovered["backend"]["realtime_audition"]["availability"] == "unavailable"
            assert any(c["capability_id"] == "engine.meta.discover_batch" and c["availability"] == "available" for c in discovered["capabilities"])
            assert_no_internal_leaks(discovered)
            assert_no_internal_leaks(client.call("sound_catalog"))
            evidence["discovery"] = {"engine_version": discovered["engine_version"], "sound_count": len(discovered["sound_catalog"])}

            ok(client, "create", path=str(project), sound_id="sf2.fluidr3_gm")
            assert_no_internal_leaks(client.call("inspect"))
            initial = ok(client, "session_summary")
            first_track = initial["tracks"][0]["track_id"]
            second_track = ok(client, "track_create", kind="midi", name="Melody")["track_id"]
            third_track = ok(client, "track_create", kind="midi", name="Bass")["track_id"]
            # A single batch performs multi-track edits and logical instrument bindings.
            batch = ok(
                client,
                "batch",
                stop_on_error=True,
                steps=[
                    {"op": "midi_edit", "track_id": first_track, "notes": [{"pitch": 60, "start": 0, "length": 1, "velocity": 100}]},
                    {"op": "midi_edit", "track_id": second_track, "notes": [{"pitch": 64, "start": 0, "length": 1, "velocity": 100}]},
                    {"op": "midi_edit", "track_id": third_track, "notes": [{"pitch": 48, "start": 0, "length": 1, "velocity": 100}]},
                    {"op": "sound_bind", "track_id": second_track, "sound_id": "sf2.fluidr3_gm", "preset_id": "gm.string_ensemble"},
                    {"op": "sound_bind", "track_id": third_track, "sound_id": "sf2.fluidr3_gm", "preset_id": "gm.acoustic_bass"},
                ],
            )
            assert batch["partial_failure"] is False
            evidence["batch_success"] = len(batch["steps"])
            local_edit = ok(
                client,
                "midi_range_replace",
                track_id=first_track,
                start=0,
                end=4,
                notes=[{"pitch": 72, "start": 2, "length": 1, "velocity": 110}],
            )
            assert local_edit["added"] == 1
            evidence["local_range_edit"] = True

            failed = client.call(
                "batch",
                stop_on_error=True,
                steps=[
                    {"op": "midi_edit", "track_id": first_track, "notes": [{"pitch": 61, "start": 1, "length": 1, "velocity": 100}]},
                    {"op": "midi_edit", "track_id": second_track, "notes": [{"pitch": 128, "start": 1, "length": 1, "velocity": 100}]},
                    {"op": "midi_edit", "track_id": third_track, "notes": [{"pitch": 50, "start": 1, "length": 1, "velocity": 100}]},
                ],
            )
            assert failed["status"] == "succeeded"
            assert failed["result"]["partial_failure"] is True
            assert failed["result"]["failed_step_index"] == 1
            assert failed["result"]["steps"][1]["response"]["error_category"] == "invalid_input"
            assert_no_internal_leaks(failed)
            evidence["batch_partial_failure"] = failed["result"]["failed_step_index"]
            recovered = ok(client, "midi_edit", track_id=second_track, notes=[{"pitch": 67, "start": 1, "length": 1, "velocity": 100}])
            assert recovered["added"] == 1

            ok(client, "mix_set", track_id=first_track, gain_db=-6.0, pan=-0.25)
            assert_no_internal_leaks(client.call("mix_get", track_id=first_track))
            ok(client, "effect_attach", track_id=first_track, effect_id="reverb")
            ok(client, "effect_set", track_id=first_track, effect_id="reverb", parameter="room_size", value=0.6)
            summary = ok(client, "session_summary")
            assert summary["dirty"] is True and summary["tracks"][0]["note_count"] >= 2
            assert_no_internal_leaks(summary)
            evidence["summary"] = {"tracks": len(summary["tracks"]), "note_count": summary["tracks"][0]["note_count"]}

            unavailable = client.call("sound_bind", track_id=first_track, sound_id="sfz.unsupported", preset_id="native.default")
            assert unavailable["error_category"] == "unavailable" and unavailable["retryable"] is False
            execution_failed = client.call("mix_get", track_id="trk-does-not-exist")
            assert execution_failed["error_category"] == "execution_failed"
            assert_no_internal_leaks(unavailable)
            assert_no_internal_leaks(execution_failed)
            evidence["error_recovery"] = {"unavailable": unavailable["recovery_hint"], "execution_failed": execution_failed["recovery_hint"]}

            ok(client, "save")
            ok(client, "close")
            ok(client, "open", path=str(project))
            reopened = ok(client, "session_summary")
            assert reopened["tracks"][0]["mix"]["pan"] == -0.25
            assert_no_internal_leaks(reopened)
            ok(client, "export_wav", path=str(output), start_samples=0, end_samples=192000)
            with wave.open(str(output), "rb") as wav:
                assert wav.getframerate() == 48000 and wav.getnframes() == 192000
            evidence["persistence_and_export"] = {"frames": 192000, "rate": 48000}
        finally:
            stderr = client.close()
            assert "SessionHandleRef" not in stderr, stderr
    print(json.dumps({"status": "PASS", "evidence": evidence}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
