#!/usr/bin/env python3
"""Capture and audit the desktop manual's PNGs with a fresh offline profile."""

import argparse
import hashlib
from io import BytesIO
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

from public_privacy import check_privacy


ROOT = Path(__file__).resolve().parents[1]
DESTINATION = ROOT / "docs/assets/manual"
SIZE = (1600, 1000)
MANUAL_SHOTS = {
    "01-workspace": ("潮汐来信", "晚风 · 长笛", "律动 · 鼓组", "缩放全曲", "版本历史"),
    "02-provider": ("添加供应商", "API 请求地址", "测试连接"),
    "03-connection": ("API Key", "API 请求地址", "默认模型"),
    "04-model-test": ("默认推理档位", "gpt-5.4", "测试连接"),
    "05-direct": ("自由直写", "八分音符", "查看编曲台", "试听与优化"),
    "06-guided": ("引导追问", "① 等船", "② 离港", "③ 入夜"),
    "07-blueprint": ("创作蓝图", "启用蓝图", "特别要求或禁忌"),
    "08-piano-roll": ("试听此片段", "应用相对力度", "统一力度"),
    "09-mixer": ("Return · 混响", "混响发送", "EQ · 槽 1", "压缩器", "限幅器", "LUFS", "dBTP"),
    "10-refine": ("工程已保存", "尼龙吉他稍微靠右", "电钢琴移到了左侧"),
    "11-export": ("导出 WAV", "导出 MP3", "导出整曲 MIDI", "导出 MusicXML", "导出分轨", "导出 DAW 交接包"),
    "12-ai-mix": ("让 AI 混音优化", "混音方向", "开始混音"),
}
# These capture-only views exercise entry points explained in the manual text.
UI_SHOTS = {
    "13-other-functions": ("其他功能", "保留旋律换风格", "输入目标风格"),
    "14-appearance": ("外观与快捷键", "外观主题", "极简", "深炭", "暖纸", "霓虹", "Alt+← / →"),
    "15-telemetry": ("对话偏好", "隐私与匿名诊断上报", "默认关闭", "始终不会上传"),
}
CAPTURE_SHOTS = MANUAL_SHOTS | UI_SHOTS
SAFE_HOSTS = {
    "api.example.invalid", "api.openai.com", "api.anthropic.com",
    "api.deepseek.com", "generativelanguage.googleapis.com", "www.w3.org",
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

    check_privacy(text, location)
    for match in WEB_URL.findall(text):
        url = urlsplit(match.rstrip(".,);"))
        require(allowed_host(url.hostname) and not url.username and not url.password and url.port is None,
                f"{location}: unexpected URL or embedded credentials")
    for host in BARE_HOST.findall(text):
        require(allowed_host(host), f"{location}: unexpected host")


def optimize(file):
    original = file.read_bytes()
    with Image.open(BytesIO(original)) as source:
        encoded = BytesIO()
        source.save(encoded, format="PNG", optimize=True)
        if encoded.tell() < len(original):
            file.write_bytes(encoded.getvalue())
        if shutil.which("optipng"):
            subprocess.run(["optipng", "-quiet", "-o2", "-nx", str(file)], check=True, timeout=60)
        with Image.open(file) as optimized:
            require(source.mode == optimized.mode and source.size == optimized.size
                    and source.tobytes() == optimized.tobytes(), f"{file.name}: lossy optimization")


def verify_png(file):
    data = file.read_bytes()
    require(len(data) < 1_000_000, f"{file.name}: unusually large screenshot")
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
        digest = hashlib.sha256(image.tobytes()).digest()
        pixels = image.convert("L")
        entropy = pixels.entropy()
        contrast = ImageStat.Stat(pixels).stddev[0]
        low, high = pixels.getextrema()
    require(entropy >= 1.0 and contrast >= 12 and high - low >= 150,
            f"{file.name}: blank, flat or insufficient contrast ({entropy:.2f}, {contrast:.1f})")
    ocr = subprocess.run(["tesseract", str(file), "stdout", "-l", "chi_sim+eng", "--psm", "11"],
                         check=True, text=True, capture_output=True, timeout=30,
                         env=dict(os.environ, OMP_THREAD_LIMIT="1")).stdout
    require(len(re.findall(r"[A-Za-z\u4e00-\u9fff]", ocr)) >= 35, f"{file.name}: insufficient readable text")
    scan_sensitive(ocr, f"{file.name} OCR", ocr=True)
    return hashlib.sha256(data).hexdigest(), digest, entropy, contrast


def verify_dom(file, required):
    data = json.loads(file.read_text())
    require(all(label in data["text"] for label in required), f"{file.name}: missing expected rendered text")
    fields = {dict(node["attributes"]).get("aria-label"): node["value"]
              for node in data["dom"] if "value" in node}
    if file.name == "03-connection.dom.json":
        require(fields.get("Base URL") == "https://api.example.invalid/v1", "missing demo URL")
    if file.name == "04-model-test.dom.json":
        require(fields.get("Model ID") == "gpt-5.4"
                and any(node.get("value") == "high" for node in data["dom"]), "missing reasoning effort")
    if file.name == "11-export.dom.json":
        controls = [(dict(node["attributes"]), "".join(node["text"]).strip()) for node in data["dom"]]
        toggles = [(attrs, label) for attrs, label in controls if attrs.get("data-testid") == "vocal-export-toggle"]
        require(len(toggles) == 1 and toggles[0][0].get("aria-expanded") == "false"
                and toggles[0][1] == "多形态成品交付", "export overview must show the collapsed delivery control")
        require(all(attrs.get("data-testid") != "vocal-export-panel" for attrs, _ in controls),
                "export overview must keep the vocal delivery panel closed")
    if file.name == "15-telemetry.dom.json":
        toggles = [node for node in data["dom"] if dict(node["attributes"]).get("data-testid") == "telemetry-toggle"]
        require(len(toggles) == 1 and toggles[0].get("checked") is False,
                "anonymous diagnostics must be off in a fresh profile")
    scan_sensitive(data["text"], f"{file.name} rendered text")
    for node in data["dom"]:
        scan_sensitive(" ".join(node["text"]), f"{file.name} DOM text")
        attrs = dict(node["attributes"])
        for name, value in attrs.items():
            # Internal mixer identifiers and the preview URI scheme are not usernames.
            if name == "src":
                value = value.removeprefix("master-media://preview/")
            if (name, value) in {
                ("class", "master-meter"), ("data-channel", "master"),
                ("data-testid", "mixer-strip-master-master"), ("data-testid", "mixer-select-master"),
            }:
                continue
            scan_sensitive(value, f"{file.name} DOM attribute {name}")
        if "value" in node:
            require(not (attrs.get("type") == "password" and node["value"]),
                    f"{file.name}: populated password field")
            scan_sensitive(node["value"], f"{file.name} DOM form value")


def audit(directory, with_dom=False):
    expected = CAPTURE_SHOTS if with_dom else MANUAL_SHOTS
    files = sorted(directory.glob("*.png"))
    actual = {file.stem for file in files}
    require(actual == expected.keys(),
            f"{directory.name}: missing {sorted(expected.keys() - actual)}, extra {sorted(actual - expected.keys())}")
    hashes = set()
    for file in files:
        if with_dom:
            verify_dom(file.with_suffix(".dom.json"), expected[file.stem])
        digest, pixels, entropy, contrast = verify_png(file)
        require(pixels not in hashes, f"{file.name}: duplicate screenshot")
        hashes.add(pixels)
        checks = "pixels, OCR, PNG metadata" + (", rendered text and DOM" if with_dom else "")
        print(f"{file.name}: {checks} passed (H={entropy:.2f}, σ={contrast:.1f}, sha256={digest})")


def compare(first, second):
    for name in CAPTURE_SHOTS:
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
    for file in sorted(capture.glob("*.png")):
        optimize(file)
    audit(capture, with_dom=True)
    return capture


def generate(repeat):
    require(os.environ.get("DISPLAY"), "Run --generate under one 1600×1000 Xvfb display.")
    for family in ("Noto Sans CJK SC", "Noto Sans Mono CJK SC"):
        chosen = subprocess.check_output(["fc-match", "-f", "%{family}", family], text=True)
        require(chosen == family, f"Install the {family} font for repeatable captures.")

    # Inherit only the display/toolchain environment. The fixture starts with a
    # fresh profile, a seeded project, bundled skills and a loopback model service.
    display = {key: os.environ[key] for key in ("DISPLAY", "XAUTHORITY", "PATH") if key in os.environ}
    scratch = ROOT / ".tmp"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch, prefix="manual-") as work:
        capture = capture_once(Path(work) / "first", display, scratch)
        if repeat:
            compare(capture, capture_once(Path(work) / "repeat", display, scratch))
        DESTINATION.mkdir(parents=True, exist_ok=True)
        require({file.stem for file in DESTINATION.glob("*.png")} <= MANUAL_SHOTS.keys(),
                "unexpected PNGs in the manual destination")
        for name in MANUAL_SHOTS:
            shutil.copyfile(capture / (name + ".png"), DESTINATION / (name + ".png"))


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
