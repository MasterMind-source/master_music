#!/usr/bin/env python3
"""Capture and audit the desktop manual's PNGs with a fresh offline profile."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import struct
import subprocess
import tempfile
from urllib.parse import unquote, urlsplit

from PIL import Image, ImageChops, ImageStat


ROOT = Path(__file__).resolve().parents[1]
DESTINATION = ROOT / "docs/assets/manual"
SIZE = (1600, 1000)
SHOTS = {
    "01-welcome": "连接 AI",
    "02-provider": "选择供应商预设",
    "03-connection": "配置连接",
    "04-model-test": "选择模型并测试连接",
    "05-workspace": "直接播放",
    "06-run-ledger": "最后安全续跑点",
    "07-arranger-mixer": "清除全部独奏",
    "07a-saturation": "软饱和",
    "07b-mix-ab": "切换原版（撤销）",
    "08-sound-library": "SFZ Opcode 兼容性报告",
    "08a-sound-import": "WAVKIT",
    "09-relink": "重连原文件",
    "10-listen-undo": "撤销本次优化",
    "11-reference": "参考旋律.mid",
    "12-skills": "$ref-",
    "13-diagnostics": "已导出脱敏 JSON",
}
SAFE_HOSTS = {
    "api.example.invalid", "api.openai.com", "api.anthropic.com",
    "api.deepseek.com", "generativelanguage.googleapis.com", "www.w3.org",
}
SENSITIVE = {
    "local path": r"(?:file://|/(?:home|Users|root|tmp|var|mnt|media|run/user|private|workspace)(?:/|\\)|\b[A-Z]:[\\/]|\\\\[\w-]+\\)",
    "credential": r"(?:\b(?:sk|rk|pk)-(?:[a-z]+-)?[a-z0-9_-]{12,}|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AIza)[a-z0-9_-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bbearer\s+[a-z0-9._~+/-]{12,}|\b(?:api[_ -]?key|password|secret|token)\s*[:=]\s*[\w./+-]{12,}|\beyJ[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.)",
    "local or private proxy": r"(?:\b(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b|\bsocks[45h]*://|\b(?:https?_proxy|all_proxy|proxy[_ -]?url)\s*[:=]\s*\S+)",
}
BARE_HOST = re.compile(r"\b(?:[a-z0-9-]+\.)+(?:com|net|org|dev|io|cn|cloud|ai|local|lan|invalid)\b", re.I)
WEB_URL = re.compile(r"https?://[^\s<>\x22\x27]+", re.I)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def scan_sensitive(text, location, *, ocr=False):
    text = unquote(text)
    # OCR may misread characters in the reserved demonstration domain.
    def allowed_host(host):
        host = (host or "").lower()
        return host in SAFE_HOSTS or (ocr and host.endswith(".invalid"))

    for label, pattern in SENSITIVE.items():
        require(not re.search(pattern, text, re.I), f"{location}: {label}")
    for match in WEB_URL.findall(text):
        url = urlsplit(match.rstrip(".,);"))
        require(allowed_host(url.hostname) and not url.username and not url.password and url.port is None,
                f"{location}: unexpected URL or embedded credentials")
    for host in BARE_HOST.findall(text):
        require(allowed_host(host), f"{location}: unexpected host")


def verify_png(file):
    data = file.read_bytes()
    require(data.startswith(b"\x89PNG\r\n\x1a\n"), f"{file.name}: bad PNG signature")
    offset = 8
    chunk = None
    # Permit pixel data and standard color/DPI information only. Reject textual
    # chunks (including compressed iTXt/zTXt), EXIF, time and unknown payloads.
    while offset < len(data):
        require(offset + 12 <= len(data), f"{file.name}: truncated PNG chunk")
        size, chunk = struct.unpack_from(">I4s", data, offset)
        require(chunk in {b"IHDR", b"IDAT", b"IEND", b"sRGB", b"gAMA", b"cHRM", b"pHYs"},
                f"{file.name}: unexpected metadata chunk")
        if chunk in {b"IHDR", b"IEND", b"sRGB", b"gAMA", b"cHRM", b"pHYs"}:
            require(size == {b"IHDR": 13, b"IEND": 0, b"sRGB": 1, b"gAMA": 4, b"cHRM": 32, b"pHYs": 9}[chunk],
                    f"{file.name}: invalid metadata size")
        offset += size + 12
        if chunk == b"IEND":
            break
    require(chunk == b"IEND" and offset == len(data), f"{file.name}: missing end chunk or trailing data")
    with Image.open(file) as image:
        require(image.format == "PNG" and image.size == SIZE and image.mode == "RGB",
                f"{file.name}: expected opaque {SIZE[0]}×{SIZE[1]} RGB PNG")
        image.verify()
    with Image.open(file) as image:
        pixels = image.convert("L")
        entropy = pixels.entropy()
        contrast = ImageStat.Stat(pixels).stddev[0]
        low, high = pixels.getextrema()
    require(entropy >= 1.0 and contrast >= 12 and high - low >= 150,
            f"{file.name}: blank, flat or insufficient contrast ({entropy:.2f}, {contrast:.1f})")
    ocr = subprocess.run(["tesseract", str(file), "stdout", "-l", "chi_sim+eng", "--psm", "11"],
                         check=True, text=True, capture_output=True, timeout=30).stdout
    require(len(re.findall(r"[A-Za-z\u4e00-\u9fff]", ocr)) >= 35, f"{file.name}: insufficient readable text")
    scan_sensitive(ocr, f"{file.name} OCR", ocr=True)
    return hashlib.sha256(data).hexdigest(), entropy, contrast


def verify_dom(file, required):
    data = json.loads(file.read_text())
    require(required in data["text"], f"{file.name}: missing expected rendered text")
    scan_sensitive(data["text"], f"{file.name} rendered text")
    for node in data["dom"]:
        scan_sensitive(" ".join(node["text"]), f"{file.name} DOM text")
        attrs = dict(node["attributes"])
        for name, value in attrs.items():
            scan_sensitive(value, f"{file.name} DOM attribute {name}")
        if "value" in node:
            require(not (attrs.get("type") == "password" and node["value"]),
                    f"{file.name}: populated password field")
            scan_sensitive(node["value"], f"{file.name} DOM form value")


def audit(directory, with_dom=False):
    files = sorted(directory.glob("*.png"))
    require({file.stem for file in files} == SHOTS.keys(), f"{directory.name}: missing or extra screenshots")
    hashes = set()
    for file in files:
        if with_dom:
            verify_dom(file.with_suffix(".dom.json"), SHOTS[file.stem])
        digest, entropy, contrast = verify_png(file)
        require(digest not in hashes, f"{file.name}: duplicate screenshot")
        hashes.add(digest)
        checks = "pixels, OCR, PNG metadata" + (", rendered text and DOM" if with_dom else "")
        print(f"{file.name}: {checks} passed (H={entropy:.2f}, σ={contrast:.1f}, sha256={digest})")
    if with_dom:
        bundle = json.loads((directory / "demo-diagnostics.json").read_text())
        scan_sensitive(json.dumps(bundle), "exported diagnostics")
        require(bundle.get("schemaVersion") == 1 and bundle.get("receipts"), "missing diagnostic receipts")


def compare(first, second):
    for name in SHOTS:
        for shot in (first, second):
            require((shot / (name + ".png")).is_file(), f"{name}: missing repeat capture")
        with Image.open(first / (name + ".png")) as left, Image.open(second / (name + ".png")) as right:
            red, green, blue = ImageChops.difference(left, right).split()
            delta = ImageChops.lighter(ImageChops.lighter(red, green), blue)
            histogram = delta.histogram()
            changed = SIZE[0] * SIZE[1] - histogram[0]
            edges = sum(histogram[3:])
            magnitude = delta.getextrema()[1]
        text = [json.loads((shot / (name + ".dom.json")).read_text())["text"] for shot in (first, second)]
        # Tiny rasterization differences at antialiased edges can vary with the
        # compositor. Reject changed text, layout and visible pixel differences.
        require(text[0] == text[1], f"{name}: rendered text changed on repeat capture")
        require(changed <= 8_000 and edges <= 320 and magnitude <= 8,
                f"{name}: repeat capture drift ({changed} pixels at {delta.getbbox()}, max channel delta {magnitude})")
        print(f"{name}: repeatable (identical text; {changed} pixels differ, max delta {magnitude}/255)")


def capture_once(work, display, scratch):
    profile = work / "profile"
    capture = work / "capture"
    profile.mkdir(parents=True)
    capture.mkdir()
    env = dict(display,
        TMPDIR=str(scratch), CARGO_BUILD_JOBS="2", RUST_TEST_THREADS="1",
        OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1", OMP_THREAD_LIMIT="1", RAYON_NUM_THREADS="2",
        MUSIC_SINGLE_ELECTRON="1", LANG="C.UTF-8", TZ="Asia/Shanghai",
        XDG_CONFIG_HOME=str(profile / "config"), XDG_CACHE_HOME=str(profile / "cache"),
        DESKTOP_TEST_PROFILE=str(profile), DESKTOP_TEST_SCENARIO="manual",
        DESKTOP_MANUAL_CAPTURE_DIR=str(capture), MASTER_MUSIC_SKILLS_DIR=str(profile / "skills"),
    )
    command = ["music_desktop/node_modules/.bin/electron", "--ozone-platform=x11",
               "music_desktop/tests/fixtures/window.cjs"]
    with subprocess.Popen(command, cwd=ROOT, env=env, start_new_session=True) as electron:
        try:
            status = electron.wait(timeout=240)
        finally:
            if electron.poll() is None:
                # Give Main time to close engine and worker processes.
                electron.terminate()
                try:
                    electron.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    os.killpg(electron.pid, signal.SIGKILL)
                    electron.wait()
        require(status == 0, f"desktop capture exited with status {status}")
    audit(capture, with_dom=True)
    return capture


def generate(repeat):
    require(os.environ.get("DISPLAY"), "Run --generate under one 1600×1000 Xvfb display.")
    for family in ("Noto Sans CJK SC", "Noto Sans Mono CJK SC"):
        chosen = subprocess.check_output(["fc-match", "-f", "%{family}", family], text=True)
        require(chosen == family, f"Install the {family} font for repeatable captures.")

    # Inherit only the display/toolchain environment. The fixture uses a new
    # profile, bundled skills, generated music and a loopback model service.
    display = {key: os.environ[key] for key in ("DISPLAY", "XAUTHORITY", "PATH") if key in os.environ}
    scratch = ROOT / ".tmp"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch, prefix="manual-") as work:
        capture = capture_once(Path(work) / "first", display, scratch)
        if repeat:
            compare(capture, capture_once(Path(work) / "repeat", display, scratch))
        DESTINATION.mkdir(parents=True, exist_ok=True)
        require({file.stem for file in DESTINATION.glob("*.png")} <= SHOTS.keys(),
                "unexpected PNGs in the manual destination")
        for file in sorted(capture.glob("*.png")):
            shutil.copyfile(file, DESTINATION / file.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--generate", action="store_true", help="capture under Xvfb and publish verified PNGs")
    parser.add_argument("--repeat", action="store_true", help="check a second serial capture before publishing")
    args = parser.parse_args()
    if args.repeat and not args.generate:
        parser.error("--repeat requires --generate")
    if args.generate:
        generate(args.repeat)
    else:
        audit(DESTINATION)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(str(error)) from None
