#!/usr/bin/env python3
"""Independent black-box E02 client for the persistent Ardour engine."""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import signal
import subprocess
import tempfile
import time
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
            stderr=subprocess.DEVNULL, text=True, bufsize=1, env=env,
        )
        self.seq = 0

    def call(self, op: str, **body: Any) -> dict[str, Any]:
        self.seq += 1
        request = {"request_id": f"{id(self)}-{self.seq}", "op": op, **body}
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps(request) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise AssertionError(f"engine exited during {op}: rc={self.proc.poll()}")
        response = json.loads(line)
        if response.get("op") == op and response.get("status") == "failed":
            return response
        return response

    def stop(self) -> None:
        if self.proc.poll() is None:
            try:
                self.call("shutdown")
            finally:
                self.proc.wait(timeout=10)


def expect_ok(response: dict[str, Any], op: str) -> dict[str, Any]:
    if response.get("status") != "succeeded":
        raise AssertionError(f"{op} failed: {response}")
    return response["result"]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=pathlib.Path, default=pathlib.Path("build/headless_engine"))
    parser.add_argument("--sf2", type=pathlib.Path, default=pathlib.Path("/usr/share/soundfonts/FluidR3_GM.sf2"))
    args = parser.parse_args()
    binary = args.binary.resolve()
    sf2 = args.sf2.resolve()
    if not sf2.is_file():
        raise SystemExit(f"missing SF2: {sf2}")

    evidence: dict[str, Any] = {}
    with tempfile.TemporaryDirectory(prefix="e02-client-") as td:
        root = pathlib.Path(td)
        project = root / "lifecycle"
        engine = Engine(binary)
        try:
            rejected = engine.call("save")
            assert rejected["status"] == "rejected" and rejected["error_code"] == "NO_SESSION", rejected
            missing = engine.call("open", path=str(root / "missing-project"))
            assert missing["status"] == "failed" and missing["error_code"] == "session_missing", missing
            created = expect_ok(engine.call("create", path=str(project), sf2=str(sf2)), "create")
            session_id = created["session_id"]
            first_track_id = None
            revisions: list[int] = []
            for round_no in range(1, 11):
                expect_ok(engine.call("modify", gain=0.30 + round_no / 100.0), "modify")
                saved = expect_ok(engine.call("save"), "save")
                revisions.append(saved["revision"])
                expect_ok(engine.call("close"), "close")
                reopened = expect_ok(engine.call("open", path=str(project)), "open")
                assert reopened["session_id"] == session_id, (reopened, session_id)
                inspected = expect_ok(engine.call("inspect"), "inspect")
                assert inspected["session_id"] == session_id
                assert inspected["dirty"] is False
                assert len(inspected["tracks"]) == 1
                track_id = inspected["tracks"][0]["track_id"]
                first_track_id = first_track_id or track_id
                assert track_id == first_track_id, (track_id, first_track_id)
            evidence["ten_round_revisions"] = revisions
            evidence["session_id"] = session_id
            evidence["track_id"] = first_track_id

            # Explicit idempotency check: replaying the last request id returns
            # the exact terminal response (the protocol client uses a stable id
            # in this direct probe).
            duplicate = {"request_id": "idempotency-probe", "op": "inspect"}
            assert engine.proc.stdin and engine.proc.stdout
            engine.proc.stdin.write(json.dumps(duplicate) + "\n")
            engine.proc.stdin.flush()
            first = json.loads(engine.proc.stdout.readline())
            engine.proc.stdin.write(json.dumps(duplicate) + "\n")
            engine.proc.stdin.flush()
            second = json.loads(engine.proc.stdout.readline())
            assert first == second, (first, second)
            evidence["idempotency"] = True
            snap = expect_ok(engine.call("snapshot"), "snapshot")
            assert snap["snapshot_id"].startswith("snapshot-"), snap
            evidence["snapshot"] = True
            expect_ok(engine.call("close"), "close")
        finally:
            engine.stop()

        # Verify that save_as creates a second real project while preserving
        # the opaque identity mapping.
        copy_project = root / "lifecycle-copy"
        copy_engine = Engine(binary)
        try:
            expect_ok(copy_engine.call("open", path=str(project)), "save_as open")
            copied = expect_ok(copy_engine.call("save_as", path=str(copy_project)), "save_as")
            assert copied["session_id"] == session_id
            copied_state = expect_ok(copy_engine.call("inspect"), "save_as inspect")
            assert copied_state["session_id"] == session_id
            expect_ok(copy_engine.call("close"), "save_as close")
            evidence["save_as"] = True
        finally:
            copy_engine.stop()

        # Two engine processes opening one project: the second writer is
        # rejected by the adjacent project lock while the first is alive.
        holder = Engine(binary)
        try:
            expect_ok(holder.call("open", path=str(project)), "holder open")
            contender = Engine(binary)
            try:
                conflict = contender.call("open", path=str(project))
                assert conflict["status"] == "rejected" and conflict["error_code"] == "ENGINE_BUSY", conflict
                evidence["concurrency_conflict"] = "ENGINE_BUSY"
            finally:
                contender.stop()
        finally:
            holder.stop()

        # SIGKILL leaves the adjacent lock behind. A fresh process must classify
        # it as stale, reopen the real Ardour file, and clear its owner on close.
        crashed = Engine(binary)
        expect_ok(crashed.call("open", path=str(project)), "crash open")
        lock_path = project.parent / f".{project.name}.headless_engine.lock"
        lock_inode = lock_path.stat().st_ino
        expect_ok(crashed.call("modify", gain=0.55), "crash modify")
        os.kill(crashed.proc.pid, signal.SIGKILL)
        crashed.proc.wait(timeout=10)
        assert lock_path.stat().st_ino == lock_inode and lock_path.read_bytes()
        recovery = Engine(binary)
        try:
            recovered = expect_ok(recovery.call("open", path=str(project)), "recovery open")
            assert recovered["recovered"] is True, recovered
            state = expect_ok(recovery.call("inspect"), "recovery inspect")
            assert state["session_id"] == session_id and state["dirty"] is False, state
            expect_ok(recovery.call("close"), "recovery close")
            assert lock_path.stat().st_ino == lock_inode and lock_path.read_bytes() == b""
            evidence["sigkill_recovery"] = {"recovered": True, "dirty_after_reopen": state["dirty"]}
        finally:
            recovery.stop()

    print(json.dumps({"status": "PASS", "evidence": evidence}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
