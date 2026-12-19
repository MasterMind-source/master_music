"""Offline regression checks for the GitHub workflows and release trust boundaries."""
from io import BytesIO
import json
import os
from pathlib import Path
import plistlib
import struct
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import yaml

if __package__:
    from . import release_assets as release
else:
    import release_assets as release


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.lock = dict(run_id="10", attempt="2")
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        self.payload = {}
        for i, (platform, name) in enumerate(release.FILES.items(), 1):
            self.lock[platform + "_id"] = str(i)
            file = self.folder / name
            file.write_bytes(platform.encode())
            self.lock[platform + "_sha256"] = release.sha(file)
            self.payload[name] = file.read_bytes()
        sums = "".join(f"{self.lock[key + '_sha256']}  {name}\n" for key, name in release.FILES.items())
        (self.folder / release.SUMS).write_text(sums, "ascii")
        self.payload[release.SUMS] = sums.encode()
        self.proof = dict(result="PASS", commit="a" * 40, lock=self.lock, preview_sha256=release.PREVIEW_SHA256)
        env = patch.dict(os.environ, GITHUB_SHA="a" * 40, GITHUB_REPOSITORY="test/music",
                         APPROVED_10B_JSON=json.dumps(self.proof))
        env.start()
        self.addCleanup(env.stop)

    def test_workflow_dependencies_and_lock(self):
        workflows = Path(__file__).resolve().parents[1] / ".github/workflows"
        ci, publish = [yaml.load((workflows / name).read_text(), Loader=yaml.BaseLoader)
                       for name in ("ci.yml", "publish-release.yml")]
        promotion = ci["jobs"]["promote"]
        self.assertEqual(set(promotion["needs"]), set(ci["jobs"]) - {"promote"})
        self.assertNotIn("if", promotion)
        staged = {}
        for job in ci["jobs"].values():
            for step in job["steps"]:
                self.assertNotIn("continue-on-error", step)
                name = step.get("with", {}).get("name", "")
                if name.startswith("release-"):
                    self.assertIs(job, promotion)
                if name.startswith("stage-${{ github.run_attempt }}-"):
                    staged[name.rsplit("-", 1)[1]] = step["with"]["path"]
        uploads = [s for s in promotion["steps"] if s.get("uses", "").startswith("actions/upload-artifact")]
        self.assertEqual([s["id"] for s in uploads], list(release.FILES))
        for step in uploads:
            self.assertEqual(step["with"]["name"], "release-${{ github.run_attempt }}-" + step["id"])
            self.assertEqual(step["with"]["if-no-files-found"], "error")
        inputs = publish["on"]["workflow_dispatch"]["inputs"]
        self.assertEqual(set(inputs), set(self.lock))
        self.assertTrue(all(v["required"] == "true" and v["type"] == "string" for v in inputs.values()))
        self.assertEqual(publish["permissions"]["contents"], "read")
        self.assertEqual(publish["jobs"]["publish"]["needs"], "windows-payload")
        self.assertEqual(publish["jobs"]["publish"]["environment"], "release-10b")
        self.assertEqual(publish["jobs"]["publish"]["steps"][-1]["env"]["APPROVED_10B_JSON"],
                         "${{ secrets.APPROVED_10B_JSON }}")
        self.assertEqual(publish["jobs"]["publish"]["steps"][-1]["run"], "python3 scripts/release_assets.py publish")
        self.assertEqual(release.TAG, "v" + release.VERSION)
        windows = Path(__file__).with_name("windows-package.ps1").read_text("utf-8")
        self.assertIn(f"$version -cne '{release.VERSION}'", windows)
        self.assertIn(release.TAG, publish["name"])
        self.assertIn(release.TAG, publish["concurrency"]["group"])
        self.assertIn("upload/" + release.FILES["windows"], (workflows / "publish-release.yml").read_text())
        self.assertEqual(set(staged), set(release.FILES))
        for platform, asset in release.FILES.items():
            self.assertIn(asset, staged[platform])

    def test_lock_and_dereferenced_tag(self):
        commit = os.environ["GITHUB_SHA"]
        run = dict(id=10, run_attempt=2, status="completed", conclusion="success", head_sha=commit,
                   head_repository={"full_name": "test/music"}, event="push", head_branch="main",
                   path=".github/workflows/ci.yml")
        tag = {"object": dict(type="tag", sha="b" * 40)}
        with patch.object(release, "output", return_value=commit) as git, patch.object(release, "api") as api:
            api.side_effect = [run, tag, {"object": dict(type="commit", sha=commit)}]
            release.verify_source(self.lock)
            self.assertEqual(git.call_args.args[-1], f"refs/tags/{release.TAG}^{{commit}}")
            for change in [dict(run_attempt=1), dict(conclusion="failure"), dict(head_sha="c" * 40),
                           dict(event="pull_request"), dict(path=".github/workflows/other.yml")]:
                api.side_effect = [run | change]
                with self.assertRaises(ValueError):
                    release.verify_source(self.lock)
            api.side_effect = [run, tag, {"object": dict(type="commit", sha="c" * 40)}]
            with self.assertRaises(ValueError):
                release.verify_source(self.lock)
        for change in [dict(macos_id="1"), dict(attempt="02"), dict(debian_sha256=""), dict(run_id="../10")]:
            with self.assertRaises(ValueError):
                release.validate_lock(self.lock | change)

    def test_download_accept_headers(self):
        for resource, headers in [
            ("actions/artifacts/123/zip", []),
            ("releases/assets/456", ["-H", "Accept: application/octet-stream"]),
        ]:
            with self.subTest(resource=resource), patch.object(release.subprocess, "run") as run:
                release.api(resource, destination=self.folder / Path(resource).name)
                self.assertEqual(run.call_args.args[0], [
                    "gh", "api", "--method", "GET", f"repos/test/music/{resource}", *headers,
                ])

    def test_windows_archive_bound_to_attempt_and_manifest(self):
        meta = dict(id=1, expired=False, name="release-2-windows",
                    workflow_run=dict(id=10, head_sha=os.environ["GITHUB_SHA"]))
        name = release.FILES["windows"]
        manifest = dict(version=release.VERSION, appId="MasterMusic.Desktop", architecture="x64",
                        sha256=self.lock["windows_sha256"], installer=name, runtimeManifestSha256="c" * 64)

        def api(resource, destination=None):
            if destination is None:
                self.assertEqual(resource, "actions/artifacts/1")
                return meta
            with ZipFile(destination, "w") as archive:
                archive.writestr(name, b"windows")
                archive.writestr(release.MANIFEST, json.dumps(manifest))

        with patch.object(release, "api", api):
            dest = self.folder / "download"
            dest.mkdir()
            release.download(self.lock, "windows", dest)
            for key in manifest:
                (dest / release.MANIFEST).write_text(json.dumps(manifest | {key: "invalid"}))
                with self.assertRaises(ValueError):
                    release.check_package("windows", dest)
            meta["name"] = "release-1-windows"
            with self.assertRaises(ValueError):
                release.download(self.lock, "windows", dest)

    def test_internal_package_metadata(self):
        for version, arch in [(release.VERSION, 0x0100000c), ("0.2.2", 0x0100000c), (release.VERSION, 0x01000007)]:
            with ZipFile(self.folder / release.FILES["macos"], "w") as archive:
                info = dict(CFBundleVersion=version, CFBundleShortVersionString=version,
                            CFBundleExecutable="master-music-desktop")
                archive.writestr("Master Music.app/Contents/Info.plist", plistlib.dumps(info))
                archive.writestr("Master Music.app/Contents/MacOS/master-music-desktop",
                                 struct.pack("<II", 0xfeedfacf, arch))
            if version == release.VERSION and arch == 0x0100000c:
                release.check_package("macos", self.folder)
            else:
                with self.assertRaises(ValueError):
                    release.check_package("macos", self.folder)
        with patch.object(release, "output", side_effect=["master-music-desktop", release.VERSION, "arm64",
                                                         "master-music-desktop 0.2.2 1.fc43 x86_64"]):
            for key in ["debian", "fedora"]:
                with self.assertRaises(ValueError):
                    release.check_package(key, self.folder)

    def test_approved_upgrade_required_before_draft(self):
        self.assertIn(release.PREVIEW_SHA256, Path(__file__).with_name("smoke-windows.ps1").read_text("utf-8"))
        release.verify_upgrade(self.lock)
        bad = [None, self.proof | dict(result="FAIL"), self.proof | dict(commit="b" * 40),
               self.proof | dict(preview_sha256="0" * 64)]
        for key in self.lock:
            bad.append(self.proof | dict(lock=self.lock | {key: "changed"}))
        with patch.object(release, "api") as api:
            for proof in bad:
                with patch.dict(os.environ, APPROVED_10B_JSON=json.dumps(proof)), self.assertRaisesRegex(ValueError, "10B"):
                    release.publish(self.lock)
            api.assert_not_called()
        with self.assertRaises(ValueError):
            release.validate_lock(self.lock | dict(extra="11"))

    def test_public_downloads_match_frozen_assets_without_credentials(self):
        base = "https://github.com/test/music/releases/"
        urls = {base + "tag/" + release.TAG: release.TAG.encode()}
        urls.update({base + "download/" + release.TAG + "/" + name: data for name, data in self.payload.items()})
        for corrupted in [None, *urls]:
            seen = []

            def anonymous(url, timeout):
                seen.append(url)
                stream = BytesIO(b"wrong" if url == corrupted else urls[url])
                stream.status = 200
                return stream

            with patch.object(release, "UPLOAD", self.folder), patch.object(release, "urlopen", anonymous):
                if corrupted:
                    with self.assertRaises(ValueError):
                        release.verify_public(self.lock)
                else:
                    release.verify_public(self.lock)
                    self.assertCountEqual(seen, urls.keys())

    def test_draft_verification_precedes_publication(self):
        for failure in [None, "asset", "sums", "tag", "prerelease"]:
            published, downloaded = [], []
            draft = dict(draft=True, prerelease=False, tag_name=release.TAG, id=123, body=release.NOTES,
                         assets=[dict(name=name, id=i) for i, name in enumerate(self.payload)])

            def api(resource, method="GET", data=None, destination=None):
                if destination:
                    value = self.payload[destination.name]
                    if failure == ("sums" if destination.name == release.SUMS else "asset"):
                        value += b"changed"
                    destination.write_bytes(value)
                    downloaded.append(destination.name)
                elif method == "PATCH":
                    self.assertCountEqual(downloaded, self.payload)
                    self.assertEqual(source.call_count, 2)
                    self.assertEqual(data, dict(draft=False, prerelease=False))
                    published.append(resource)
                    return data
                else:
                    if method == "POST":
                        self.assertTrue(data["draft"])
                        self.assertIs(data["prerelease"], False)
                    return draft | {"prerelease": failure == "prerelease" and method == "GET"}

            with patch.object(release, "UPLOAD", self.folder), patch.object(release, "api", api), \
                 patch.object(release, "upload", lambda rid, f: list(self.payload).index(f.name)), \
                 patch.object(release, "verify_source") as source, patch.object(release, "verify_public") as public:
                if failure == "tag":
                    source.side_effect = [None, ValueError("tag moved")]
                if failure:
                    with self.assertRaises(ValueError):
                        release.publish(self.lock)
                    self.assertFalse(published)
                    public.assert_not_called()
                else:
                    release.publish(self.lock)
                    self.assertEqual(published, ["releases/123"])
                    public.assert_called_once_with(self.lock)


if __name__ == "__main__":
    unittest.main()
