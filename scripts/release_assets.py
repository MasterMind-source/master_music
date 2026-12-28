"""Release invariants shared by CI promotion, tag pushes and manual releases."""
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
import time
from urllib.request import urlopen
from zipfile import ZipFile

VERSION = "0.4.0"
TAG = f"v{VERSION}"
TAG_REF = f"refs/tags/{TAG}"
PREVIEW_SHA256 = "ca0900ffce099be910f7f135d324e2d77a04547d50b2470ac04b159450a74e34"
FILES = {
    "windows": f"Master-Music-{VERSION}-win-x64-Setup.exe",
    "macos": f"Master-Music-{VERSION}-macos-arm64.zip",
    "debian": f"master-music-desktop_{VERSION}_amd64.deb",
    "fedora": f"master-music-desktop-{VERSION}-1.fc43.x86_64.rpm",
}
MANIFEST = "windows-manifest.json"
CI_LOCK = "ci-lock.json"
SUMS = "SHA256SUMS.txt"
UPLOAD = Path("upload")
NOTES = f"""Master Music {TAG}

### 更新亮点

- **一份作品，多条命名对话**　按分组整理作品。对话共享工程修订，各自保存历史、草稿和待发送队列。可派生独立作品，外置盘重新连接后可重试打开。
- **核对磁盘后继续创作**　受保护的对话中断后，可核对已保存的工程状态，在新对话继续未完成的部分。原对话的续作权随之封存。
- **用自然语言完成制作**　在自由创作、引导追问和仅建议之间切换。通过对话确认卡读取和保存参考预览、融合两种已学曲风、按五层配方编曲，或核对原曲骨架后保留旋律重编伴奏。
- **试听候选并交付音频**　隔离混音支持等响 A/B，修音候选可试听后独立采纳。可导出完整母带、纯伴奏、插入前干声及含混音效果的湿声，所选文件含完整自然尾音且真峰严格低于 −0.3 dBTP。

### Release highlights

- **One project, multiple named conversations.** Organize projects in groups. Conversations share project revisions and keep separate histories, drafts, and send queues. Create an independent project copy or retry opening a project after reconnecting its drive.
- **Resume after checking the saved project.** Verify the project on disk, then continue the unfinished work in a new conversation. The original conversation's recovery is sealed as part of the handoff.
- **Request production tasks in plain language.** Choose Free Create, Guided, or Advice Only. Use confirmation cards to read and save reference previews, blend two learned styles, arrange with a five-layer recipe, or verify the song structure before rearranging the accompaniment around the original melody.
- **Audition candidates and deliver audio.** Compare an isolated mix with the original at matched loudness, or audition a vocal tuning candidate before applying it. Export the full mix, instrumental mix, pre-insert dry vocals, and processed wet vocals. Each selected file includes natural tails and must measure strictly below −0.3 dBTP.

---

Windows Setup is unsigned. macOS has no Developer ID signature or notarization
(an ad-hoc signature is not publisher authentication). DEB and RPM are unsigned.
Verify package integrity against SHA256SUMS.txt. Windows bundles GPLv3 FFmpeg
and FFprobe separately from the LGPL engine. See the
[package sources guide](https://github.com/MasterMind-source/master_music/blob/{TAG}/docs/PACKAGE_SOURCES.md)."""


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
        # The trusted Windows CI job installs this exact package and checks AppId, version,
        # installed PE architecture and runtime. The Inno loader can have a different architecture.
        with package.open("rb") as binary:
            dos = binary.read(64)
            require(len(dos) == 64 and dos.startswith(b"MZ"), "invalid Windows Setup DOS header")
            pe_offset = struct.unpack_from("<I", dos, 0x3c)[0]
            require(pe_offset >= len(dos), "invalid Windows Setup PE offset")
            binary.seek(pe_offset)
            pe = binary.read(6)
            require(pe[:4] == b"PE\0\0" and int.from_bytes(pe[4:], "little") in (0x014c, 0x8664),
                    "invalid Windows Setup PE signature or machine")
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
        folder = Path("staged") / f"stage-{platform}"
        require({p.name for p in folder.iterdir()} == members(platform), f"unexpected {platform} files")
        if not summary:
            check_package(platform, folder)
        else:
            lock[platform + "_id"] = os.environ[platform.upper() + "_ID"]
            lock[platform + "_sha256"] = sha(folder / name)
    if summary:
        validate_lock(lock)
        Path(CI_LOCK).write_text(json.dumps(lock), "ascii")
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


def workflow_commit():
    sha = os.environ["GITHUB_SHA"]
    if os.environ.get("GITHUB_REF", "").startswith("refs/tags/"):
        require(os.environ["GITHUB_REF"] == TAG_REF, "unexpected release tag")
        return output("git", "rev-parse", "--verify", sha + "^{commit}")
    return sha


def verify_run(run, run_id):
    require(str(run["id"]) == run_id and run["path"] == ".github/workflows/ci.yml"
            and run["head_repository"]["full_name"] == os.environ["GITHUB_REPOSITORY"]
            and run["event"] in ("push", "workflow_dispatch") and run["head_branch"] == "main"
            and run["head_sha"] == workflow_commit(), "untrusted CI run")


def verify_source(lock):
    validate_lock(lock)
    run = api("actions/runs/" + lock["run_id"])
    verify_run(run, lock["run_id"])
    require(str(run["run_attempt"]) == lock["attempt"] and run["status"] == "completed"
            and run["conclusion"] == "success", "unsuccessful or stale CI attempt")
    # A local checkout alone cannot detect a tag moved while the draft was being checked.
    commit = output("git", "rev-parse", "--verify", TAG_REF + "^{commit}")
    require(run["head_sha"] == commit, "workflow, CI and tag must match")
    obj = api("git/ref/tags/" + TAG)["object"]
    if os.environ.get("GITHUB_REF") == TAG_REF:
        require(obj["type"] == "tag", "expected an annotated release tag")
        tag_sha = output("git", "rev-parse", "--verify", TAG_REF + "^{tag}")
        require(obj["sha"] == tag_sha and os.environ["GITHUB_SHA"] in (tag_sha, commit),
                "remote annotated tag changed")
    for _ in range(8):
        if obj["type"] != "tag":
            break
        obj = api("git/tags/" + obj["sha"])["object"]
    require(obj["type"] == "commit" and obj["sha"] == commit, "remote tag changed")


def require_tag_push():
    require(os.environ.get("GITHUB_EVENT_NAME") == "push" and os.environ.get("GITHUB_REF") == TAG_REF,
            "expected a push of " + TAG_REF)


def resolve():
    require_tag_push()
    commit = workflow_commit()
    run_id = None
    resource = f"actions/workflows/ci.yml/runs?branch=main&head_sha={commit}"
    for _ in range(30):
        runs = api(resource)["workflow_runs"]
        if runs:
            run_id = str(runs[0]["id"])
            break
        time.sleep(10)
    require(run_id and re.fullmatch("[1-9][0-9]*", run_id), "missing or invalid main CI run")
    # The resolve job has a timeout. Never fall back to an older successful attempt.
    while True:
        run = api("actions/runs/" + run_id)
        verify_run(run, run_id)
        if run["status"] == "completed":
            require(run["conclusion"] == "success", "CI run did not succeed")
            break
        time.sleep(25)

    attempt = str(run["run_attempt"])
    name = "ci-lock-" + attempt
    artifacts = api(f"actions/runs/{run_id}/artifacts?name={name}")["artifacts"]
    require(len(artifacts) == 1 and artifacts[0]["name"] == name and not artifacts[0]["expired"],
            "missing, expired or ambiguous CI lock")
    artifact = artifacts[0]
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp) / "lock.zip"
        api(f"actions/artifacts/{artifact['id']}/zip", destination=path)
        require(artifact["digest"] == "sha256:" + sha(path), "CI lock archive digest mismatch")
        with ZipFile(path) as archive:
            require(archive.namelist() == [CI_LOCK], "unexpected CI lock archive")
            lock = json.loads(archive.read(CI_LOCK))
    require(lock["run_id"] == run_id and lock["attempt"] == attempt, "CI lock belongs to another attempt")
    verify_source(lock)
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
        print("lock=" + json.dumps(lock), file=stream)


def download(lock, platform, folder):
    artifact_id = lock[platform + "_id"]
    artifact = api("actions/artifacts/" + artifact_id)
    require(str(artifact["id"]) == artifact_id and not artifact["expired"]
            and artifact["name"] == f"release-{lock['attempt']}-{platform}"
            and str(artifact["workflow_run"]["id"]) == lock["run_id"]
            and artifact["workflow_run"]["head_sha"] == workflow_commit(),
            f"wrong CI artifact for {platform}")
    with tempfile.TemporaryDirectory() as temp:
        package = Path(temp) / "artifact.zip"
        api(f"actions/artifacts/{artifact_id}/zip", destination=package)
        require(artifact["digest"] == "sha256:" + sha(package), f"CI archive digest mismatch for {platform}")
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
    require(proof == dict(result="PASS", commit=workflow_commit(), lock=lock,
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


def require_unused_tag(own_draft=None):
    # Listing with write access includes drafts. Fail closed on any API error.
    page = 1
    while True:
        releases = api(f"releases?per_page=100&page={page}")
        for item in releases:
            if item["tag_name"] == TAG:
                require(item["id"] == own_draft and item["draft"], "release already exists for " + TAG)
        if len(releases) < 100:
            return
        page += 1


def publish(lock, *, from_tag=False):
    if from_tag:
        require_tag_push()
    else:
        verify_upgrade(lock)
    verify_files(UPLOAD, lock)
    verify_source(lock)
    require_unused_tag()
    draft = api("releases", "POST", dict(tag_name=TAG, name="Master Music " + TAG,
                target_commitish=workflow_commit(), body=NOTES, draft=True, prerelease=False))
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
    require_unused_tag(rid)
    verify_source(lock)
    result = api(f"releases/{rid}", "PATCH", dict(draft=False, prerelease=False, make_latest="true"))
    require(result["prerelease"] is False and not result["draft"], "publication failed")
    verify_public(lock)


def main(action):
    if action in ("stage", "summary"):
        return stage(action == "summary")
    if action == "resolve":
        return resolve()
    lock = json.loads(os.environ["LOCK_JSON"])
    if action in ("publish", "publish-tag"):
        return publish(lock, from_tag=action == "publish-tag")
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
