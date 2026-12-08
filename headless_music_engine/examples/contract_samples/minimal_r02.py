#!/usr/bin/env python3
"""Executable R02 minimum real integration scenario.

This is deliberately a black-box client: it only sends stdio JSONL requests and
checks public responses/artifacts.  The script prints a compact request/response
trace as JSON so an Integration adapter can compare its own transcript.
"""
from __future__ import annotations

import argparse
import json
import pathlib
import sys
import tempfile
import wave
from typing import Any

# Allow execution from the project root or from any caller working directory.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from examples.reference_client import EngineClient


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=pathlib.Path, default=pathlib.Path("build/headless_engine"))
    args = parser.parse_args()
    binary = args.binary.resolve()
    trace: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory(prefix="hme-r02-") as td:
        root = pathlib.Path(td)
        project = root / "r02-project"
        wav = root / "r02-render.wav"
        client = EngineClient(binary)

        def call(op: str, **body: Any) -> dict[str, Any]:
            request = {"request_id": f"r02-{len(trace) + 1}", "op": op, **body}
            response = client.call(op, **body)
            trace.append({"request": request, "response": response})
            return response

        try:
            ping = call("ping")
            assert ping["status"] == "succeeded" and ping["result"]["healthy"] is True
            discover = call("discover")
            assert discover["status"] == "succeeded"
            create = call("create", path=str(project))
            assert create["status"] == "succeeded", create
            inspect = call("inspect")
            assert inspect["status"] == "succeeded"
            assert inspect["result"]["tracks"] == []
            created_track = call("track_create", kind="midi", name="R02 MIDI")
            assert created_track["status"] == "succeeded", created_track
            track_id = created_track["result"]["track_id"]
            midi = call(
                "midi_range_replace",
                track_id=track_id,
                start=0,
                end=8,
                notes=[
                    {"pitch": 60, "start": 0, "length": 1, "velocity": 96},
                    {"pitch": 64, "start": 1, "length": 1, "velocity": 96},
                    {"pitch": 67, "start": 2, "length": 2, "velocity": 96},
                ],
            )
            assert midi["status"] == "succeeded", midi
            bound = call("sound_bind", track_id=track_id, sound_id="sf2.fluidr3_gm", preset_id="gm.piano")
            assert bound["status"] == "succeeded", bound
            summary_before = call("session_summary")
            assert summary_before["status"] == "succeeded"
            saved = call("save")
            assert saved["status"] == "succeeded", saved
            call("close")
            reopened = call("open", path=str(project))
            assert reopened["status"] == "succeeded", reopened
            summary_after = call("session_summary")
            assert summary_after["status"] == "succeeded"
            assert summary_after["result"]["tracks"][0]["note_count"] == 3
            exported = call("export_wav", path=str(wav), start_samples=0, end_samples=96000)
            assert exported["status"] == "succeeded", exported
            assert wav.is_file() and wav.stat().st_size > 44
            with wave.open(str(wav), "rb") as rendered:
                assert rendered.getframerate() == 48000
                assert rendered.getnframes() == 96000
        finally:
            stderr = client.close()
            if "SessionHandleRef" in stderr:
                raise AssertionError(stderr)

    print(json.dumps({"scenario": "R02_minimal_real_integration", "trace": trace, "result": "PASS"}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
