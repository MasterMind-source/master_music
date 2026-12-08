#!/usr/bin/env python3
"""Black-box contract-path checks for the seven EIP-001 response classes."""
from __future__ import annotations

import argparse
import json
import pathlib
import subprocess
import sys
import tempfile
from typing import Any

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from examples.reference_client import EngineClient


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--binary", type=pathlib.Path, default=pathlib.Path("build/headless_engine"))
    args = ap.parse_args()
    binary = args.binary.resolve()
    evidence: dict[str, Any] = {}
    with tempfile.TemporaryDirectory(prefix="hme-contract-") as td:
        root = pathlib.Path(td)
        project = root / "project"
        first = EngineClient(binary)
        try:
            # 1 success
            response = first.call("ping")
            assert response["status"] == "succeeded" and response["result"]["healthy"] is True
            evidence["success"] = response
            # Prepare a real project for execution, concurrency and local-scope checks.
            created = first.call("create", path=str(project), sound_id="sf2.fluidr3_gm")
            assert created["status"] == "succeeded", created
            inspected = first.call("inspect")
            track_id = inspected["result"]["tracks"][0]["track_id"]
            # 2 no capability / precondition: Dummy has no real-time transport.
            response = first.call("play")
            assert response["status"] == "failed" and response["error_code"] == "realtime_backend_unavailable"
            evidence["unavailable_or_precondition"] = response
            # 3 invalid input
            response = first.call("midi_edit", track_id=track_id, notes=[{"pitch": 128, "start": 0, "length": 1, "velocity": 90}])
            assert response["status"] == "failed" and response["error_category"] == "invalid_input"
            evidence["invalid_input"] = response
            # 4 execution failure: a syntactically valid request with a missing public reference.
            response = first.call("mix_get", track_id="trk-does-not-exist")
            assert response["status"] == "failed" and response["error_code"] == "track_missing"
            evidence["execution_failed"] = response
            # 6 concurrency conflict: second process cannot claim the same project.
            second = EngineClient(binary)
            try:
                response = second.call("open", path=str(project))
                assert response["status"] == "rejected" and response["error_code"] == "ENGINE_BUSY"
                evidence["concurrency_conflict"] = response
            finally:
                second.close()
            # 7 local range protection: beats outside [2, 4) and other fields survive.
            first.call("midi_edit", track_id=track_id, notes=[
                {"pitch": 60, "start": 0, "length": 1, "velocity": 90},
                {"pitch": 62, "start": 2, "length": 1, "velocity": 90},
                {"pitch": 64, "start": 6, "length": 1, "velocity": 90},
            ])
            before_notes = first.call("inspect")["result"]["tracks"][0]["notes"]
            response = first.call("midi_range_replace", track_id=track_id, start=2, end=4,
                                  notes=[{"pitch": 67, "start": 2, "length": 1, "velocity": 100}])
            assert response["status"] == "succeeded"
            after = first.call("inspect")
            notes = after["result"]["tracks"][0]["notes"]
            note_key = lambda note: (
                float(note["start"]), float(note["length"]), int(note["pitch"]),
                int(note["velocity"]), int(note.get("channel", 0)),
            )
            outside_before = sorted(
                (note for note in before_notes if not (2 <= float(note["start"]) < 4)),
                key=note_key,
            )
            outside_after = sorted(
                (note for note in notes if not (2 <= float(note["start"]) < 4)),
                key=note_key,
            )
            target_starts = sorted(
                round(float(note["start"]), 6)
                for note in notes if 2 <= float(note["start"]) < 4
            )
            assert outside_after == outside_before
            assert target_starts == [2.0]
            evidence["local_scope_protection"] = {
                "response": response,
                "protected_outside_range": outside_after,
                "target_starts": target_starts,
            }
        finally:
            first.close()

    # 5 uncertain is a typed fixture because it depends on a real storage fault;
    # the harness must never fabricate a save failure or retry a possibly applied write.
    uncertain = json.loads((pathlib.Path(__file__).with_name("uncertain_save_response.json")).read_text())
    assert uncertain["error_category"] == "uncertain" and uncertain["retryable"] is True
    evidence["state_uncertain_fixture"] = uncertain
    print(json.dumps({"contract_samples": evidence, "result": "PASS"}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
