#!/usr/bin/env python3
"""Check public Markdown, showcase assets and planned release filenames offline."""

from collections import Counter
from functools import lru_cache
from html.parser import HTMLParser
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
DOCUMENTS = [
    "README.md",
    "docs/TUTORIAL.md",
    "docs/USER_MANUAL.md",
    "docs/PACKAGE_SOURCES.md",
    "music_desktop/README.md",
    "docs/architecture/TRANSFERABLE_ARCHITECTURE.md",
    "docs/README.md",
    "contracts/README.md",
]
SHOWCASES = ["examples/v022-mix-showcase", "examples/v023-multistyle-showcase"]
DOCUMENTS += sorted(str(file.relative_to(ROOT)) for folder in SHOWCASES
                    for file in (ROOT / folder).rglob("*.md"))
MARKDOWN = MarkdownIt("commonmark").enable("table")
RELEASE_BASE = "https://github.com/MasterMind-source/master_music/releases/download/v0.2.3-beta/"
PACKAGE_VERSION = "0.2.3"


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
    if kind == "image" and (not local.is_file() or local.suffix.lower() not in {".png", ".svg", ".jpg", ".jpeg", ".webp"}):
        raise ValueError("invalid local image")
    if url.fragment:
        if local.is_dir():
            local /= "README.md"
        fragment = unquote(url.fragment)
        if local.suffix != ".md" or not local.is_file() or fragment not in inspect_markdown(local)[1]:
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
    win = win_template.replace("{#AppVersion}", PACKAGE_VERSION).replace("{#AppArchitecture}", "x64") + ".exe"
    mac_template = capture(r"path\.join\(output, `(Master-Music-[^`]+\.zip)`", "music_desktop/scripts/make.mjs")
    mac = mac_template.replace("${version}", PACKAGE_VERSION).replace("${process.arch}", "arm64")
    lock = json.loads((desktop / "package-lock.json").read_text())
    if not (package["version"] == lock["version"] == lock["packages"][""]["version"] == VERSION == PACKAGE_VERSION
            and TAG == f"v{VERSION}-beta" and RELEASE_BASE.endswith(f"/{TAG}/")):
        raise ValueError("release and desktop versions disagree")

    # Forge MakerDeb maps x64 to amd64; its default Debian revision is empty.
    deb = f"{package['name']}_{PACKAGE_VERSION}_amd64.deb"
    rpm_name = capture(r"const spec = `Name: ([^\n]+)", "music_desktop/scripts/make.mjs")
    rpm_release = capture(r"^Release: (\d+)%\{\?dist\}$", "music_desktop/scripts/make.mjs")
    rpm = f"{rpm_name}-{PACKAGE_VERSION}-{rpm_release}.fc43.x86_64.rpm"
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
        raise ValueError("README release page differs from the target beta")
    assets = [link for link in links if link.startswith(releases + "/download/")]
    if Counter(assets) != Counter(RELEASE_BASE + name for name in expected):
        raise ValueError(f"release download targets must be exactly {', '.join(sorted(expected))}")
    for name in sorted(expected):
        print(f"release asset: {name}")


def output(*args):
    return subprocess.run(args, cwd=ROOT, capture_output=True, text=True, timeout=30, check=True).stdout


def check_json(data, name):
    # Decode escaped strings too. The top-level project bus is a schema key.
    if name.endswith(".mproj.json") and isinstance(data, dict) and isinstance(data.get("master"), dict):
        data = [data["master"], {key: value for key, value in data.items() if key != "master"}]
    check_privacy(json.dumps(data, ensure_ascii=False), name)


def check_asset(file):
    name = file.name
    ext = file.suffix.lower()
    if ext in {".md", ".musicxml"}:
        check_privacy(file.read_text(encoding="utf-8"), name)
    elif ext == ".json":
        check_json(json.loads(file.read_text(encoding="utf-8")), name)
    elif ext in {".mp3", ".m4a"}:
        # Do not let demuxer probing open playlists or remote resources.
        kind = "mp3" if ext == ".mp3" else "mov"
        info = json.loads(output("ffprobe", "-v", "error", "-protocol_whitelist", "file",
                                 "-f", kind, "-show_format", "-show_streams", "-show_chapters",
                                 "-of", "json", str(file.relative_to(ROOT))))
        if any(stream["codec_type"] != "audio" for stream in info["streams"]):
            raise ValueError("unexpected non-audio stream")
        check_json(info, name)
    elif ext == ".pdf":
        for args in ((), ("-meta",), ("-url",)):
            check_privacy(output("pdfinfo", *args, str(file)), name)
        check_privacy(output("pdftotext", str(file), "-"), name)
        if re.search(rb"/(?:JS|Launch|EmbeddedFile|URI)\b", file.read_bytes()):
            raise ValueError("unexpected active PDF content")
    elif ext == ".mid":
        # SMF text events start with FF, type 01–09 and a variable-length size.
        raw = file.read_bytes()
        if not raw.startswith(b"MThd"):
            raise ValueError("invalid MIDI")
        for event in re.finditer(rb"\xff[\x01-\x09]([\x80-\xff]{0,3}[\x00-\x7f])", raw):
            size = 0
            for byte in event[1]:
                size = size * 128 + (byte & 127)
            text = raw[event.end():event.end() + size]
            if len(text) != size:
                raise ValueError("truncated MIDI text")
            check_privacy(text.decode("utf-8"), name)
    elif ext in {".png", ".webp"}:
        with Image.open(file) as image:
            image.verify()
        with Image.open(file) as image:
            if image.format != ext[1:].upper() or image.getexif() or image.is_animated:
                raise ValueError("invalid screenshot or unexpected EXIF")
            image.load()
            allowed = {"transparency", "gamma", "srgb", "dpi", "loop", "background", "duration", "timestamp"}
            if image.info.keys() - allowed or getattr(image, "text", {}):
                raise ValueError("unexpected screenshot metadata")
        ocr = output("tesseract", str(file), "stdout", "-l", "chi_sim+eng", "--psm", "11")
        if not ocr.strip():
            raise ValueError("no screenshot text detected")
        check_privacy(ocr, name)
    else:
        raise ValueError("unsupported public asset type")


def audit_showcases():
    # Local drafts may be new, but ignored files would vanish at checkout.
    args = [] if os.environ.get("GITHUB_ACTIONS") == "true" else ["--others", "--exclude-standard"]
    visible = set(output("git", "ls-files", "-z", "--cached", *args, "--", *SHOWCASES).split("\0"))
    count = 0
    for folder in SHOWCASES:
        root = ROOT / folder
        if not root.is_dir() or root.resolve() != root:
            raise ValueError("missing or linked showcase")
        for file in sorted(root.rglob("*")):
            relative = str(file.relative_to(ROOT))
            check_privacy(relative, "showcase path")
            if file.is_symlink():
                raise ValueError(f"symlink in showcase: {relative}")
            if file.is_dir():
                continue
            if relative not in visible or not file.is_file() or not file.stat().st_size:
                raise ValueError(f"empty, ignored or unavailable asset: {relative}")
            check_asset(file)
            count += 1
    return count


def main():
    manual_images = []
    errors = []
    count = 0
    for name in DOCUMENTS:
        file = ROOT / name
        try:
            if file.resolve() != file:
                raise ValueError("linked document")
            check_privacy(file.read_text(encoding="utf-8"), name)
            targets, _ = inspect_markdown(file)
        except (OSError, ValueError) as error:
            errors.append(f"{name}: {error}")
            continue
        for kind, target in targets:
            count += 1
            try:
                local = check_target(file, kind, target)
                if name == "docs/USER_MANUAL.md" and kind == "image":
                    manual_images.append(local)
            except ValueError as error:
                errors.append(f"{name} {kind} #{count}: {error}")

    assets = set((ROOT / "docs/assets/manual").glob("*.png"))
    if len(assets) != 16 or Counter(manual_images) != Counter(assets):
        errors.append("The user manual must link all and only the verified manual PNGs.")
    try:
        verify_filenames()
        public_count = audit_showcases()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        errors.append(str(error))
    if errors:
        raise SystemExit("\n".join(errors))
    print(f"{count}/{count} Markdown targets across {len(DOCUMENTS)} documents; {public_count} showcase files privacy checked; {len(assets)} manual PNGs; 4/4 release names")


if __name__ == "__main__":
    main()
