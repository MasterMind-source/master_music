"""Release invariants shared by CI promotion and the manual release workflow."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile

VERSION = "0.2.6"
TAG = "v0.2.6"
PREVIEW_SHA256 = "ca0900ffce099be910f7f135d324e2d77a04547d50b2470ac04b159450a74e34"
FILES = {
    "windows": "Master-Music-0.2.6-win-x64-Setup.exe",
    "macos": "Master-Music-0.2.6-macos-arm64.zip",
    "debian": "master-music-desktop_0.2.6_amd64.deb",
    "fedora": "master-music-desktop-0.2.6-1.fc43.x86_64.rpm",
}
MANIFEST = "windows-manifest.json"
SUMS = "SHA256SUMS.txt"
UPLOAD = Path("upload")
NOTES = """Master Music v0.2.6

### 更新亮点
- **极简直出模型配置界面**：彻底去掉供应商预设模板墙与冗余徽章（移除「待验证」「预设」「推荐」提示），提供清晰的直填表单（名称/备注、API Key、接口协议 + 请求地址与内联测试连接、模型列表获取与手动添加、默认模型、可修改的默认上下文窗口 128000 与最大输出 16384）。
- **轻量模型切换器**：清理模型下拉冗余能力标签，仅保留模型名称、当前勾选与推理强度调节。

---

Windows Setup is unsigned. macOS has no Developer ID signature or notarization
(an ad-hoc signature is not publisher authentication). DEB and RPM are unsigned.
Verify package integrity against SHA256SUMS.txt. Windows bundles GPLv3 FFmpeg
and FFprobe separately from the LGPL engine. See docs/PACKAGE_SOURCES.md."""


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def sha(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def members(platform):
    return {FILES[platform], MANIFEST} if platform == "windows" else {FILES[platform]}


def check_package(platform, folder):
    package = folder / FILES[platform]
    if platform == "windows":
        # The native job additionally installs this exact hash and inspects the registered version and PE.
        meta = json.loads((folder / MANIFEST).read_bytes())
        require(meta == dict(version=VERSION, architecture="x64", appId="MasterMusic.Desktop",
                             installer=package.name, sha256=sha(package),
                             runtimeManifestSha256=meta["runtimeManifestSha256"])
                and re.fullmatch("[0-9a-f]{64}", meta["runtimeManifestSha256"]), "Windows manifest mismatch")
    elif platform == "macos":
        prefix = "Master Music.app/Contents/"
        exe = "master-music-desktop"
        with ZipFile(package) as archive:
            for entry in ("Info.plist", "MacOS/" + exe):
                require(archive.namelist().count(prefix + entry) == 1, "ambiguous macOS payload")
            info = plistlib.loads(archive.read(prefix + "Info.plist"))
            require(info["CFBundleShortVersionString"] == info["CFBundleVersion"] == VERSION
                    and info["CFBundleExecutable"] == exe, "macOS app version/executable mismatch")
            with archive.open(prefix + "MacOS/" + exe) as binary:
                require(struct.unpack("<II", binary.read(8)) == (0xfeedfacf, 0x0100000c), "expected arm64 Mach-O")
    elif platform == "debian":
        fields = [output("dpkg-deb", "-f", package, field) for field in ("Package", "Version", "Architecture")]
        require(fields == ["master-music-desktop", VERSION, "amd64"], "DEB metadata mismatch")
    elif platform == "fedora":
        fields = output("rpm", "-qp", "--qf", "%{NAME} %{VERSION} %{RELEASE} %{ARCH}", package)
        require(fields == f"master-music-desktop {VERSION} 1.fc43 x86_64", "RPM metadata mismatch")


def stage(summary):
    attempt = os.environ["GITHUB_RUN_ATTEMPT"]
    lock = dict(run_id=os.environ["GITHUB_RUN_ID"], attempt=attempt)
    for platform, name in FILES.items():
        folder = Path("staged") / f"stage-{attempt}-{platform}"
        require({p.name for p in folder.iterdir()} == members(platform), f"unexpected {platform} files")
        if not summary:
            check_package(platform, folder)
        else:
            lock[platform + "_id"] = os.environ[platform.upper() + "_ID"]
            lock[platform + "_sha256"] = sha(folder / name)
    if summary:
        validate_lock(lock)
        print("Commit", os.environ["GITHUB_SHA"], "\n\n~~~json\n" + json.dumps(lock, indent=2) + "\n~~~")


def validate_lock(lock):
    require(set(lock) == {"run_id", "attempt"} | {key + suffix for key in FILES for suffix in ("_id", "_sha256")},
            "expected exactly ten CI identities")
    ids = [lock[key + "_id"] for key in FILES]
    require(len(set(ids)) == 4, "duplicate artifact ID")
    for value in [lock["run_id"], lock["attempt"], *ids]:
        require(re.fullmatch("[1-9][0-9]*", value), "invalid run, attempt or artifact ID")
    for key in FILES:
        require(re.fullmatch("[a-f0-9]{64}", lock[key + "_sha256"]), "invalid package SHA-256")


def api(resource, method="GET", data=None, destination=None):
    args = ["gh", "api", "--method", method, f"repos/{os.environ['GITHUB_REPOSITORY']}/{resource}"]
    if destination:
        if resource.startswith("releases/assets/"):
            args += ["-H", "Accept: application/octet-stream"]
        with destination.open("xb") as stream:
            subprocess.run(args, stdout=stream, check=True)
        return
    if data is not None:
        args += ["--input", "-"]
    return json.loads(subprocess.check_output(args, input=json.dumps(data).encode() if data else None))


def verify_source(lock):
    validate_lock(lock)
    repo = os.environ["GITHUB_REPOSITORY"]
    run = api("actions/runs/" + lock["run_id"])
    require(str(run["id"]) == lock["run_id"] and str(run["run_attempt"]) == lock["attempt"]
            and run["status"] == "completed" and run["conclusion"] == "success"
            and run["path"] == ".github/workflows/ci.yml" and run["head_repository"]["full_name"] == repo
            and run["event"] in ("push", "workflow_dispatch") and run["head_branch"] == "main",
            "untrusted or stale CI attempt")
    # A local checkout alone cannot detect a tag moved while the draft was being checked.
    commit = output("git", "rev-parse", "--verify", f"refs/tags/{TAG}^{{commit}}")
    require(run["head_sha"] == commit == os.environ["GITHUB_SHA"], "workflow, CI and tag must match")
    obj = api("git/ref/tags/" + TAG)["object"]
    for _ in range(8):
        if obj["type"] != "tag":
            break
        obj = api("git/tags/" + obj["sha"])["object"]
    require(obj["type"] == "commit" and obj["sha"] == commit, "remote tag changed")


def download(lock, platform, folder):
    artifact_id = lock[platform + "_id"]
    artifact = api("actions/artifacts/" + artifact_id)
    require(str(artifact["id"]) == artifact_id and not artifact["expired"]
            and artifact["name"] == f"release-{lock['attempt']}-{platform}"
            and str(artifact["workflow_run"]["id"]) == lock["run_id"]
            and artifact["workflow_run"]["head_sha"] == os.environ["GITHUB_SHA"],
            f"wrong CI artifact for {platform}")
    with tempfile.TemporaryDirectory() as temp:
        package = Path(temp) / "artifact.zip"
        api(f"actions/artifacts/{artifact_id}/zip", destination=package)
        with ZipFile(package) as archive:
            require(sorted(archive.namelist()) == sorted(members(platform)), "unexpected archive entries")
            for name in members(platform):
                with archive.open(name) as src, (folder / name).open("xb") as dst:
                    shutil.copyfileobj(src, dst)
    require(sha(folder / FILES[platform]) == lock[platform + "_sha256"], "CI package digest mismatch")
    check_package(platform, folder)


def verify_files(folder, lock):
    expected = {name: lock[key + "_sha256"] for key, name in FILES.items()}
    require({f.name for f in folder.iterdir()} == {*expected, SUMS}, "unexpected release assets")
    lines = (folder / SUMS).read_text("ascii").splitlines()
    require(sorted(lines) == sorted(f"{digest}  {name}" for name, digest in expected.items()), "invalid sums")
    for line in lines:
        digest, name = line.split("  ")
        require(sha(folder / name) == digest, f"digest mismatch for {name}")


def upload(release_id, file):
    conn = http.client.HTTPSConnection("uploads.github.com", timeout=600)
    try:
        path = f"/repos/{os.environ['GITHUB_REPOSITORY']}/releases/{release_id}/assets?name={file.name}"
        with file.open("rb") as body:
            conn.request("POST", path, body, {
                "Authorization": "Bearer " + os.environ["GH_TOKEN"], "User-Agent": "master-music-ci",
                "Content-Type": "application/octet-stream", "Content-Length": str(file.stat().st_size),
            })
            response = conn.getresponse()
            require(response.status == 201, "draft asset upload failed: " + file.name)
            return json.load(response)["id"]
    finally:
        conn.close()


def verify_upgrade(lock):
    validate_lock(lock)
    proof = json.loads(os.environ.get("APPROVED_10B_JSON") or "null")
    require(proof == dict(result="PASS", commit=os.environ["GITHUB_SHA"], lock=lock,
                          preview_sha256=PREVIEW_SHA256), "missing or stale approved 10B evidence")


def verify_public(lock):
    base = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/releases"
    # No gh client, cookies or token on the public download path.
    with urlopen(f"{base}/tag/{TAG}", timeout=60) as page:
        require(page.status == 200 and TAG.encode() in page.read(), "public release page unavailable")
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        for name in [SUMS, *FILES.values()]:
            with urlopen(f"{base}/download/{TAG}/{name}", timeout=600) as response, (folder / name).open("xb") as dst:
                require(response.status == 200, "public download failed: " + name)
                shutil.copyfileobj(response, dst)
        require(sha(folder / SUMS) == sha(UPLOAD / SUMS), "public sums changed")
        verify_files(folder, lock)


def publish(lock):
    verify_upgrade(lock)
    verify_files(UPLOAD, lock)
    verify_source(lock)
    draft = api("releases", "POST", dict(tag_name=TAG, name="Master Music " + TAG,
                target_commitish=os.environ["GITHUB_SHA"], body=NOTES, draft=True, prerelease=False))
    require(draft["draft"] and draft["prerelease"] is False and draft["tag_name"] == TAG, "expected standard release draft")
    rid = draft["id"]
    uploaded = {f.name: upload(rid, f) for f in UPLOAD.iterdir()}
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        for name, asset_id in uploaded.items():
            api(f"releases/assets/{asset_id}", destination=folder / name)
        require(sha(folder / SUMS) == sha(UPLOAD / SUMS), "draft sums changed")
        verify_files(folder, lock)
    current = api(f"releases/{rid}")
    require(current["draft"] and current["prerelease"] is False and current["tag_name"] == TAG
            and current["body"].replace("\r\n", "\n") == NOTES
            and sorted((a["name"], a["id"]) for a in current["assets"]) == sorted(uploaded.items()),
            "draft changed during verification")
    verify_source(lock)
    result = api(f"releases/{rid}", "PATCH", dict(draft=False, prerelease=False))
    require(result["prerelease"] is False and not result["draft"], "publication failed")
    verify_public(lock)


def main(action):
    if action in ("stage", "summary"):
        return stage(action == "summary")
    lock = json.loads(os.environ["LOCK_JSON"])
    if action == "publish":
        return publish(lock)
    require(action in ("windows", "prepare"), "unexpected action")
    verify_source(lock)
    UPLOAD.mkdir()
    if action == "windows":
        return download(lock, "windows", UPLOAD)
    for platform in FILES:
        download(lock, platform, UPLOAD)
    (UPLOAD / MANIFEST).unlink()
    (UPLOAD / SUMS).write_text("".join(f"{sha(UPLOAD / name)}  {name}\n" for name in FILES.values()), "ascii")
    verify_files(UPLOAD, lock)


if __name__ == "__main__":
    main(sys.argv[1])
