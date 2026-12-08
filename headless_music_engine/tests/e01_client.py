#!/usr/bin/env python3
"""Independent black-box acceptance client for the E01 controller."""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import tempfile
import wave


def run(binary: pathlib.Path, *args: str) -> subprocess.CompletedProcess[str]:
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
            "E01_ARDOUR_LOCALE": str(prefix / "share" / "ardour9" / "locale"),
            "LD_LIBRARY_PATH": f"{lib}:{env.get('LD_LIBRARY_PATH', '')}",
        }
    )
    try:
        return subprocess.run([str(binary), *args], env=env, text=True, capture_output=True, timeout=20)
    except subprocess.TimeoutExpired as exc:
        stdout = exc.stdout.decode(errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        stderr = exc.stderr.decode(errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return subprocess.CompletedProcess([str(binary), *args], 124, stdout, stderr + "\nE01_CLIENT_TIMEOUT")


def expect_failure(binary: pathlib.Path, *args: str) -> str:
    result = run(binary, *args)
    if result.returncode == 0:
        raise AssertionError(f"expected failure for {args!r}")
    return (result.stdout + result.stderr).strip()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=pathlib.Path, default=pathlib.Path("build/e01_slice"))
    parser.add_argument("--session", type=pathlib.Path, default=pathlib.Path("build/e01-run-final2"))
    parser.add_argument("--sf2", type=pathlib.Path, default=pathlib.Path("/usr/share/soundfonts/FluidR3_GM.sf2"))
    args = parser.parse_args()
    binary = args.binary.resolve()
    session = args.session.resolve()

    with tempfile.TemporaryDirectory(prefix="e01-client-") as td:
        fresh = pathlib.Path(td) / "session"
        create = run(binary, "create", str(fresh), str(args.sf2.resolve()))
        if create.returncode != 0:
            raise AssertionError(create.stdout + create.stderr)
        verify = run(binary, "verify", str(fresh))
        if verify.returncode != 0 or "READBACK tracks=1 regions=1 notes=8 plugin=urn:ardour:a-fluidsynth" not in verify.stdout:
            raise AssertionError(verify.stdout + verify.stderr)
        out = pathlib.Path(td) / "client.wav"
        export = run(binary, "export", str(fresh), str(out))
        if export.returncode != 0 or not out.is_file():
            raise AssertionError(export.stdout + export.stderr)
        with wave.open(str(out), "rb") as wav:
            metrics = {"rate": wav.getframerate(), "frames": wav.getnframes(), "channels": wav.getnchannels()}

    negatives = {
        "missing_session": expect_failure(binary, "verify", str(session / "missing")),
        "missing_sf2": expect_failure(binary, "create", str(session / "negative"), str(session / "missing.sf2")),
        "invalid_midi": expect_failure(binary, "validate-midi", "128", "1"),
    }
    print(json.dumps({"readback": verify.stdout.strip(), "wav": metrics, "negative_cases": negatives}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
