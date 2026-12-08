#!/usr/bin/env python3
"""Minimal black box client for the E06 public draft.

The client knows only the stdio JSONL contract.  It does not import Engine
modules or inspect Ardour files.
"""
from __future__ import annotations

import json
import os
import pathlib
import select
import subprocess
from typing import Any


class EngineClient:
    def __init__(self, binary: pathlib.Path, *, backend: str | None = None):
        binary = binary.resolve()
        prefix = binary.parent / "ardour-9.10"
        lib = prefix / "lib" / "ardour9"
        env = os.environ.copy()
        env.pop("DISPLAY", None)
        env.pop("WAYLAND_DISPLAY", None)
        env.update(
            ARDOUR_DATA_PATH=str(prefix / "share" / "ardour9"),
            ARDOUR_CONFIG_PATH=str(prefix / "etc"),
            ARDOUR_DLL_PATH=str(lib),
            LV2_PATH=f"{lib}/LV2:/usr/lib64/lv2",
            VAMP_PATH=str(lib / "vamp"),
            E02_ARDOUR_LOCALE=str(prefix / "share" / "ardour9" / "locale"),
            LD_LIBRARY_PATH=f"{lib}:" + env.get("LD_LIBRARY_PATH", ""),
        )
        if backend:
            env["HME_AUDIO_BACKEND"] = backend
        else:
            env.pop("HME_AUDIO_BACKEND", None)
        self.proc = subprocess.Popen(
            [str(binary)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, bufsize=1, env=env
        )
        self._counter = 0

    def call(self, op: str, **body: Any) -> dict[str, Any]:
        self._counter += 1
        request = {"request_id": f"reference-{self._counter}", "op": op, **body}
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps(request) + "\n")
        self.proc.stdin.flush()
        ready, _, _ = select.select([self.proc.stdout], [], [], 30)
        if not ready:
            raise RuntimeError(f"engine timeout during {op}")
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError(f"engine exited during {op}: rc={self.proc.poll()}")
        return json.loads(line)

    def close(self) -> str:
        if self.proc.poll() is None:
            try:
                self.call("shutdown")
            except Exception:
                self.proc.kill()
            self.proc.wait(timeout=10)
        return self.proc.stderr.read() if self.proc.stderr else ""


def ok(client: EngineClient, op: str, **body: Any) -> dict[str, Any]:
    response = client.call(op, **body)
    if response.get("status") != "succeeded":
        raise RuntimeError(f"{op} failed: {response}")
    return response.get("result", {})


__all__ = ["EngineClient", "ok"]
