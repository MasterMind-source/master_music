#!/usr/bin/env python3
"""Check public Markdown, showcase assets and planned release filenames offline."""

from collections import Counter
from functools import lru_cache
from html.parser import HTMLParser
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
from urllib.parse import unquote, urlsplit

from markdown_it import MarkdownIt
from PIL import Image

from public_privacy import check_privacy
from release_assets import FILES, VERSION, TAG


ROOT = Path(__file__).resolve().parents[1]
SHOWCASE = Path("examples/v024-showcase")
MANUAL = "docs/USER_MANUAL.md"
CAPTURE_FIXTURE = "music_desktop/tests/fixtures/manual-screenshots.cjs"
PRODUCT_GUIDES = {
    MANUAL, "README.md", "docs/PACKAGE_SOURCES.md", "music_desktop/README.md",
    "music_agent_core/README.md", "music_engine/README.md", "music_integration/README.md",
}
DOCUMENTS = PRODUCT_GUIDES | {
    "docs/README.md", "docs/ARCHITECTURE.md", "docs/DESIGN_PHILOSOPHY.md",
    "contracts/README.md", str(SHOWCASE / "README.md"),
}
MANUAL_SHOTS = (
    "workspace", "provider", "connection", "model-test", "direct", "guided",
    "blueprint", "piano-roll", "mixer", "refine", "export", "ai-mix",
)
MARKDOWN = MarkdownIt("commonmark").enable("table")
RELEASE_BASE = f"https://github.com/MasterMind-source/master_music/releases/download/{TAG}/"


class HTMLTargets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.targets = []
        self.anchors = set()

    def handle_starttag(self, tag, attrs):
        fields = dict(attrs)
        if tag == "a" and fields.get("href"):
            self.targets.append(("link", fields["href"]))
        if tag in {"img", "source"}:
            for attr, value in attrs:
                if attr == "src" and tag == "img":
                    self.targets.append(("image", value or ""))
                elif attr == "srcset":
                    # Local paths only. Literal spaces and commas must be URL encoded.
                    for candidate in (value or "").split(","):
                        parts = candidate.split()
                        if not parts or len(parts) > 2 or (len(parts) == 2 and not re.fullmatch(
                                r"(?:[1-9]\d*w|(?:\d*\.)?\d+x)", parts[1])):
                            raise ValueError("invalid srcset candidate")
                        self.targets.append(("image", parts[0]))
        if fields.get("id"):
            self.anchors.add(fields["id"])
        if tag == "a" and fields.get("name"):
            self.anchors.add(fields["name"])


@lru_cache(maxsize=None)
def inspect_markdown(file):
    refs = {}
    source = file.read_text(encoding="utf-8")
    tokens = MARKDOWN.parse(source, refs)
    html = HTMLTargets()
    for token in tokens:
        if token.type in {"html_block", "html_inline"}:
            html.feed(token.content)
        for child in token.children or []:
            if child.type == "link_open":
                html.targets.append(("link", child.attrGet("href")))
            elif child.type == "image":
                html.targets.append(("image", child.attrGet("src")))
            elif child.type == "html_inline":
                html.feed(child.content)
    for definition in refs.get("references", {}).values():
        html.targets.append(("definition", definition["href"]))
    count = Counter()
    for leading, line in zip(tokens, tokens[1:]):
        if leading.type != "heading_open":
            continue
        content = "".join(child.content for child in line.children or []
                          if child.type not in {"html_inline"})
        # GitHub keeps Unicode word characters and hyphens and suffixes duplicate slugs.
        slug = re.sub(r"[^\w\- ]", "", content.lower().strip()).replace(" ", "-")
        suffix = count[slug]
        while (anchor := slug if not suffix else f"{slug}-{suffix}") in html.anchors:
            suffix += 1
        count[slug] = suffix + 1
        html.anchors.add(anchor)
    return html.targets, html.anchors


def check_target(file, kind, target):
    if str(file.relative_to(ROOT)) in DOCUMENTS:
        check_privacy(target, kind)
    url = urlsplit(target)
    if not target.strip() or (not url.scheme and unquote(url.path).startswith(("/", "\\"))):
        raise ValueError("empty or absolute path")
    if url.scheme or url.netloc:
        if kind == "image" or url.scheme not in {"https", "http"} or not url.hostname or url.username or url.password:
            raise ValueError("invalid external target")
        if re.search(r"\s", target) or "." not in url.hostname:
            raise ValueError("invalid URL syntax")
        return None
    local = file.parent / unquote(url.path) if url.path else file
    if local.is_symlink():
        raise ValueError("symlink target")
    local = local.resolve()
    if not local.is_relative_to(ROOT) or not local.exists():
        raise ValueError("missing or outside the repository")
    if local.is_dir() and not any(path.is_relative_to(local.relative_to(ROOT)) for path in visible_files()):
        raise ValueError("link targets an untracked directory")
    if local.is_file() and local.relative_to(ROOT) not in visible_files():
        raise ValueError("link targets an ignored file")
    if kind == "image" and (not local.is_file() or local.suffix.lower() not in {".png", ".svg", ".jpg", ".jpeg", ".webp"}):
        raise ValueError("invalid local image")
    if url.fragment:
        if local.is_dir():
            local /= "README.md"
        fragment = unquote(url.fragment)
        lines = re.fullmatch(r"L(\d+)(?:-L(\d+))?", fragment)
        if lines and local.is_file():
            start, end = lines.groups()
            if not 1 <= int(start) <= int(end or start) <= len(local.read_bytes().splitlines()):
                raise ValueError("invalid source line range")
        elif local.suffix.lower() != ".md" or not local.is_file() or fragment not in inspect_markdown(local)[1]:
            raise ValueError("unresolved anchor")
    return local


def capture(pattern, file):
    match = re.search(pattern, (ROOT / file).read_text(), flags=re.M)
    if match is None:
        raise ValueError(f"could not derive an asset name from {file}")
    return match.group(1)


def verify_filenames():
    desktop = ROOT / "music_desktop"
    package = json.loads((desktop / "package.json").read_text())
    ci = (ROOT / ".github/workflows/ci.yml").read_text()
    forge = (desktop / "forge.config.js").read_text()
    if not all(label in ci for label in ("windows-2025", "macos-15", "fedora:43", "release-${{ github.run_attempt }}-debian")):
        raise ValueError("missing CI platform or uploader")
    if '@electron-forge/maker-deb' not in forge or '@electron-forge/maker-zip' not in forge:
        raise ValueError("missing desktop packaging target")
    win_template = capture(r"^OutputBaseFilename=(.+)$", "music_desktop/installer/windows/master-music.iss")
    win = win_template.replace("{#AppVersion}", VERSION).replace("{#AppArchitecture}", "x64") + ".exe"
    mac_template = capture(r"path\.join\(output, `(Master-Music-[^`]+\.zip)`", "music_desktop/scripts/make.mjs")
    mac = mac_template.replace("${version}", VERSION).replace("${process.arch}", "arm64")
    lock = json.loads((desktop / "package-lock.json").read_text())
    if not (package["version"] == lock["version"] == lock["packages"][""]["version"] == VERSION
            and TAG == f"v{VERSION}" and RELEASE_BASE.endswith(f"/{TAG}/")):
        raise ValueError("release and desktop versions disagree")

    # Forge MakerDeb maps x64 to amd64; its default Debian revision is empty.
    deb = f"{package['name']}_{VERSION}_amd64.deb"
    rpm_name = capture(r"const spec = `Name: ([^\n]+)", "music_desktop/scripts/make.mjs")
    rpm_release = capture(r"^Release: (\d+)%\{\?dist\}$", "music_desktop/scripts/make.mjs")
    rpm = f"{rpm_name}-{VERSION}-{rpm_release}.fc43.x86_64.rpm"
    expected = {win, mac, deb, rpm}
    if FILES != dict(windows=win, macos=mac, debian=deb, fedora=rpm) or not all(name in ci for name in expected):
        raise ValueError("CI/release workflow filenames differ from installer outputs")

    releases = RELEASE_BASE.split("/download/")[0]
    readme = ROOT / "README.md"
    source = readme.read_text(encoding="utf-8")
    if source.count(releases + "/tag/") != 1 or source.count(releases + "/download/") != 4:
        raise ValueError("README must contain one release page and four download URLs")
    section = source.partition("\n## 下载与开始\n")[2].split("\n## ", 1)[0]
    if section.count(f"{releases}/tag/{TAG}") != 1 or section.count(RELEASE_BASE) != 4:
        raise ValueError("release page and four package URLs must be in 下载与开始")
    links = [target for kind, target in inspect_markdown(readme)[0] if kind == "link"]
    if [link for link in links if link.startswith(releases + "/tag/")] != [f"{releases}/tag/{TAG}"]:
        raise ValueError("README release page differs from the target release")
    assets = [link for link in links if link.startswith(releases + "/download/")]
    if Counter(assets) != Counter(RELEASE_BASE + name for name in expected):
        raise ValueError(f"release download targets must be exactly {', '.join(sorted(expected))}")
    for name in sorted(expected):
        print(f"release asset: {name}")


def output(*args):
    return subprocess.run(args, cwd=ROOT, capture_output=True, text=True, timeout=30, check=True).stdout


@lru_cache(maxsize=1)
def visible_files():
    names = output("git", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
    return {Path(name) for name in names.split("\0")
            if name and (ROOT / name).is_file()}


def audit_privacy(files):
    # The frozen crate has a historical workstation path in WAVE1_ACCEPTANCE_REPORT.md.
    # Keep its Markdown in link validation, but audit every Git-visible file outside it.
    scope = {path for path in files if path.parts[0] != "music_engine"}
    errors = []
    for path in sorted(scope):
        file = ROOT / path
        if file.is_symlink():
            errors.append(f"{path}: linked file")
            continue
        raw = path.as_posix().encode() + b"\n" + file.read_bytes()
        raw = raw.replace(b"\\/", b"/").replace(b"%2F", b"/").replace(b"%2f", b"/")
        if re.search(rb"/home[/]master", raw):
            errors.append(f"{path}: private home directory")
        # Scan binary metadata as well as text. Test sources contain short, synthetic
        # redaction samples. Require a full-length token there, including for Bearer.
        minimum = 24 if "tests" in path.parts else 12
        if re.search(rb"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----"
                     rb"|(?:\b(?:[srp]k-|gh[pousr]_|github_pat_|xox[baprs]-|AIza)(?=[a-z0-9])"
                     rb"|\bbearer\s+(?![srp]k-)|(?:\b|_)(?:api[_-]?key|password|secret|token)[\"']?\s*[:=]\s*[\"'`]?)"
                     rb"[\w~+/-]{%d,}" % minimum, raw, re.I):
            errors.append(f"{path}: possible credential")
    return len(scope), errors


def check_json(data, name):
    # The mixer channel is a key in project, diff and meter records. Check all values.
    source = json.dumps(data, ensure_ascii=False).replace('"master":', '"Master":')
    check_privacy(source, name)


def check_audio(file, entry):
    raw = file.read_bytes()
    # MPEG-1 Layer III, 256 kbit/s at 48 kHz, unpadded 768-byte frames.
    if (len(raw) != entry["size_bytes"] or hashlib.sha256(raw).hexdigest() != entry["sha256"]
            or len(raw) != entry["frames_256k_cbr"] * 768
            or any(raw[i:i + 3] != b"\xff\xfb\xd4" for i in range(0, len(raw), 768))):
        raise ValueError(f"unexpected MP3 data or frame rate in {file.name}")
    info = json.loads(output("ffprobe", "-v", "error", "-protocol_whitelist", "file",
                             "-f", "mp3", "-show_format", "-show_streams", "-show_chapters",
                             "-of", "json", str(file.relative_to(ROOT))))
    stream, = info["streams"]
    if (stream["codec_name"] != "mp3" or stream["channels"] != 2 or stream["bit_rate"] != "256000"
            or stream["sample_rate"] != "48000" or stream.get("tags") or info["format"].get("tags")):
        raise ValueError("unexpected audio format or metadata")
    check_json(info, file.name)


def check_screenshot(file):
    with Image.open(file) as image:
        image.verify()
    with Image.open(file) as image:
        image.load()
        if (image.format != "PNG" or image.size != (1600, 1000) or image.mode != "RGB"
                or image.is_animated or image.info.keys() - {"gamma", "srgb", "dpi", "chromaticity"}
                or image.text or image.getexif()):
            raise ValueError(f"invalid showcase screenshot or metadata in {file.name}")
    ocr = output("tesseract", str(file), "stdout", "-l", "chi_sim+eng", "--psm", "11")
    if not ocr.strip():
        raise ValueError("no screenshot text detected")
    check_privacy(ocr, file.name)


def check_navigation():
    homepage = set(inspect_markdown(ROOT / "README.md")[0])
    required = {("link", name) for name in ("docs/USER_MANUAL.md", "docs/ARCHITECTURE.md",
                                           "docs/DESIGN_PHILOSOPHY.md", str(SHOWCASE / "README.md"))}
    required.add(("image", "docs/assets/manual/01-workspace.png"))
    if not required <= homepage:
        raise ValueError("missing homepage navigation or workspace image")
    source = (ROOT / "docs/ARCHITECTURE.md").read_text()
    diagrams = {t.content.splitlines()[0] for t in MARKDOWN.parse(source)
                if t.type == "fence" and t.info == "mermaid" and t.content.strip()}
    if not {"flowchart TD", "flowchart LR", "sequenceDiagram"} <= diagrams:
        raise ValueError("missing architecture diagrams")


def check_product_guide(source, name):
    if re.search(r"打开离线示例工程|(?:侧栏|项目导航)[^。\n]{0,40}打开(?:内置|离线)示例", source):
        raise ValueError("obsolete offline-example onboarding")
    if re.search(r"\.tmp/|\b(?:Batch\s*\d+|B\d+-\d+[a-z]?|Wave(?:\s*\d+\w*)?|audit[-_ ]id|task[-_ ]id)\b",
                 source, re.I):
        raise ValueError("internal development reference")
    if name == MANUAL:
        tokens = MARKDOWN.parse(source)
        layers = [body.content for heading, body in zip(tokens, tokens[1:])
                  if heading.type == "heading_open" and heading.tag == "h2"]
        if layers != [
            "零基础概念与手把手入门",
            "进阶：参考仿写、保留旋律换风格与精修",
            "专业混音、DAW 交接、错误码与隐私排障",
        ]:
            raise ValueError("the user manual must progress from beginner to advanced to professional")


def check_manual_capture_links(assets):
    _, anchors = inspect_markdown(ROOT / MANUAL)
    required = {"人声录制与精修", "清理人声并与伴奏融合", "多形态成品交付"}
    if not required <= anchors:
        raise ValueError("missing vocal production or delivery anchors in the user manual")
    fixture = (ROOT / CAPTURE_FIXTURE).read_text(encoding="utf-8")
    writers = Counter(re.findall(r'\bawait shot\("([\w-]+)",', fixture))
    if any(count != 1 for count in writers.values()) or any(writers[path.stem] != 1 for path in assets):
        raise ValueError("each manual screenshot must have a unique capture writer")


def audit_showcase():
    root = ROOT / SHOWCASE
    if root.resolve() != root:
        raise ValueError("linked showcase")
    files = set()
    for file in root.rglob("*"):
        name = file.relative_to(root).as_posix()
        check_privacy(name, "showcase path")
        if file.is_symlink():
            raise ValueError(f"linked showcase asset: {name}")
        if file.is_dir():
            continue
        if file.relative_to(ROOT) not in visible_files() or not file.stat().st_size:
            raise ValueError(f"empty, ignored or unavailable asset: {name}")
        files.add(name)
        if file.suffix == ".json":
            check_json(json.loads(file.read_text()), name)

    expected = {"README.md", "all_10_metrics.json", "mp3_verification.json",
                "t09/turn1/project.mproj.json", "t09/mixer_diff.json", "t10/pre_mix/project.mproj.json",
                "t10/mixer_diff.json", "t10/pre_mixer.json", "t10/after_rejection_mixer.json", "t10/post_mixer.json"}
    metrics = json.loads((root / "all_10_metrics.json").read_text())
    tracks = metrics["tracks"]
    if metrics["version"] not in {"0.2.4", VERSION} or [row["id"] for row in tracks] != [f"{i:02}" for i in range(1, 11)]:
        raise ValueError("expected ten ordered v0.2.4 tracks")
    index = {url for kind, url in inspect_markdown(root / "README.md")[0] if kind == "link"}
    homepage = {url for kind, url in inspect_markdown(ROOT / "README.md")[0] if kind in {"link", "image"}}
    comparisons = {"04": ("turn1", "turn3_run3"), "09": ("turn1", "turn2"), "10": ("pre_mix", "post_mix")}
    for track in tracks:
        key = track["id"]
        folder = f"t{key}"
        before, after = comparisons.get(key, (None, "final"))
        final = f"{folder}/{after}.mp3"
        project = f"{folder}/project.mproj.json"
        transcript = f"{folder}/conversation.json"
        images = [f"{folder}/screenshots/{view}.png" for view in ("arrange", "piano" if key == "06" else "mixer")]
        expected.update([final, project, transcript, *images])
        if before:
            first = f"{folder}/{before}.mp3"
            expected.add(first)
            if (track["comparison"]["before_mp3"], track["comparison"]["after_mp3"]) != (first, final):
                raise ValueError(f"incorrect comparison in {folder}")
        if ((track["mp3_filename"], track["project"], track["conversation"], track["screenshots"])
                != (final, project, transcript, images)
                or not {str(SHOWCASE / final), str(SHOWCASE / images[0])} <= homepage):
            raise ValueError(f"incorrect track references for {folder}")
        data = json.loads((root / project).read_text())
        notes = sum(len(t["notes"]) + sum(len(c["notes"]) for c in t.get("clips", [])) for t in data["tracks"])
        if (data["schema_version"] != "2.0" or data["dirty"] or data["name"] != track["title"]
                or data["timeline"]["bpm"] != track["bpm"] or len(data["tracks"]) != track["track_count"]
                or notes != track["note_count"] or not json.loads((root / transcript).read_text())):
            raise ValueError(f"project or conversation inconsistent with metrics for {folder}")
    missing_links = expected - {"README.md"} - index
    if files != expected or missing_links:
        raise ValueError(f"unexpected/missing files {sorted(files ^ expected)}, unlinked {sorted(missing_links)}")
    manifest = json.loads((root / "mp3_verification.json").read_text())
    audio = {entry["filename"]: entry for entry in manifest["files"]}
    if len(manifest["files"]) != 13 or audio.keys() != {name for name in files if name.endswith(".mp3")}:
        raise ValueError("expected 10 final MP3s and 3 comparisons")
    for name, entry in audio.items():
        check_audio(root / name, entry)
    for file in sorted(root.rglob("*.png")):
        check_screenshot(file)
    return len(files)


def main():
    os.environ.setdefault("OMP_THREAD_LIMIT", "1")
    errors = []
    scanned, privacy_errors = audit_privacy(visible_files())
    count = 0
    manual_images = []
    # Use the working tree, including new public files and excluding removed ones.
    docs = set(DOCUMENTS)
    for path in visible_files():
        if path.suffix.lower() == ".md" and "vendor" not in path.parts:
            docs.add(str(path))
    for name in sorted(docs):
        file = ROOT / name
        try:
            if file.resolve() != file or Path(name) not in visible_files():
                raise ValueError("linked or missing document")
            if name in DOCUMENTS:
                source = file.read_text(encoding="utf-8")
                check_privacy(source, name)
                if name in PRODUCT_GUIDES:
                    check_product_guide(source, name)
            targets, _ = inspect_markdown(file)
        except (OSError, ValueError) as error:
            errors.append(f"{name}: {error}")
            continue
        for kind, target in targets:
            count += 1
            try:
                local = check_target(file, kind, target)
                if name == MANUAL and kind == "image":
                    manual_images.append(local)
            except ValueError as error:
                errors.append(f"{name} {kind} #{count}: {error}")

    folder = ROOT / "docs/assets/manual"
    assets = {folder / f"{i:02}-{name}.png" for i, name in enumerate(MANUAL_SHOTS, 1)}
    if set(folder.glob("*.png")) != assets or Counter(manual_images) != Counter(assets):
        errors.append(f"The user manual must embed each of its {len(assets)} published screenshots once.")
    try:
        check_navigation()
        verify_filenames()
        public_count = audit_showcase()
    except (KeyError, ValueError, OSError, subprocess.SubprocessError) as error:
        errors.append(str(error))
    try:
        check_manual_capture_links(assets)
    except (ValueError, OSError) as error:
        errors.append(str(error))
    if not errors:
        print(f"{count}/{count} Markdown targets across {len(docs)} documents; {public_count} showcase files "
              f"(10 projects + 2 source versions, 13 CBR MP3s, 20 PNGs); {len(assets)} manual PNGs; 4/4 release names")
    if errors or privacy_errors:
        raise SystemExit("\n".join(errors + privacy_errors))
    print(f"Privacy: {scanned}/{scanned} Git-visible files outside music_engine/")


if __name__ == "__main__":
    main()
