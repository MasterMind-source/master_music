#!/usr/bin/env python3
"""Check Batch 9 Markdown targets and planned release filenames offline."""

from collections import Counter
from functools import lru_cache
from html.parser import HTMLParser
import json
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit

from markdown_it import MarkdownIt

from release_assets import FILES, VERSION, TAG


ROOT = Path(__file__).resolve().parents[1]
DOCUMENTS = [
    "README.md",
    "docs/USER_MANUAL.md",
    "docs/PACKAGE_SOURCES.md",
    "music_desktop/README.md",
    "docs/architecture/TRANSFERABLE_ARCHITECTURE.md",
    "docs/README.md",
    "contracts/README.md",
]
MARKDOWN = MarkdownIt("commonmark").enable("table")
RELEASE_BASE = "https://github.com/MasterMind-source/master_music/releases/download/v0.2.1-beta/"
PACKAGE_VERSION = "0.2.1"


class HTMLTargets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.targets = []
        self.anchors = set()

    def handle_starttag(self, tag, attrs):
        fields = dict(attrs)
        if tag == "a" and fields.get("href"):
            self.targets.append(("link", fields["href"]))
        if tag == "img" and fields.get("src"):
            self.targets.append(("image", fields["src"]))
        if fields.get("id"):
            self.anchors.add(fields["id"])
        if tag == "a" and fields.get("name"):
            self.anchors.add(fields["name"])


@lru_cache(maxsize=None)
def inspect_markdown(file):
    refs = {}
    tokens = MARKDOWN.parse(file.read_text(), refs)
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
    url = urlsplit(target)
    if url.scheme or url.netloc:
        if kind == "image" or url.scheme not in {"https", "http"} or not url.hostname or url.username or url.password:
            raise ValueError("invalid external target")
        if re.search(r"\s", target) or "." not in url.hostname:
            raise ValueError("invalid URL syntax")
        return None
    local = (file.parent / unquote(url.path)).resolve() if url.path else file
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
    links = [target for kind, target in inspect_markdown(ROOT / "README.md")[0] if kind == "link"]
    if [link for link in links if link.startswith(releases + "/tag/")] != [f"{releases}/tag/{TAG}"]:
        raise ValueError("README release page differs from the target beta")
    assets = [link for link in links if link.startswith(releases + "/download/")]
    if Counter(assets) != Counter(RELEASE_BASE + name for name in expected):
        raise ValueError(f"release download targets must be exactly {', '.join(sorted(expected))}")
    for name in sorted(expected):
        print(f"release asset: {name}")


def main():
    manual_images = set()
    errors = []
    count = 0
    for name in DOCUMENTS:
        file = ROOT / name
        targets, _ = inspect_markdown(file)
        for kind, target in targets:
            count += 1
            try:
                local = check_target(file, kind, target)
                if name == "docs/USER_MANUAL.md" and kind == "image":
                    manual_images.add(local)
            except ValueError as error:
                errors.append(f"{name} {kind} {target!r}: {error}")

    assets = set((ROOT / "docs/assets/manual").glob("*.png"))
    if not assets or manual_images != assets:
        errors.append("The user manual must link all and only the verified manual PNGs.")
    try:
        verify_filenames()
    except ValueError as error:
        errors.append(str(error))
    if errors:
        raise SystemExit("\n".join(errors))
    print(f"{count}/{count} Markdown targets across {len(DOCUMENTS)} documents; {len(assets)} manual PNGs; 4/4 release names")


if __name__ == "__main__":
    main()
