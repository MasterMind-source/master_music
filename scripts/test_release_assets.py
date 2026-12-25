"""Offline regression checks for the GitHub workflows and release trust boundaries."""
from contextlib import chdir, redirect_stdout
import hashlib
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import plistlib
import re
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
            data = platform.encode()
            if platform == "windows":
                dos = bytearray(64)
                dos[:2] = b"MZ"
                struct.pack_into("<I", dos, 0x3c, len(dos))
                data = bytes(dos) + struct.pack("<4sH", b"PE\0\0", 0x014c)
            file.write_bytes(data)
            self.lock[platform + "_sha256"] = release.sha(file)
            self.payload[name] = file.read_bytes()
        sums = "".join(f"{self.lock[key + '_sha256']}  {name}\n" for key, name in release.FILES.items())
        (self.folder / release.SUMS).write_text(sums, "ascii")
        self.payload[release.SUMS] = sums.encode()
        self.proof = dict(result="PASS", commit="a" * 40, lock=self.lock, preview_sha256=release.PREVIEW_SHA256)
        env = patch.dict(os.environ, GITHUB_SHA="a" * 40, GITHUB_REPOSITORY="test/music",
                         GITHUB_REF="refs/heads/main",
                         APPROVED_10B_JSON=json.dumps(self.proof))
        env.start()
        self.addCleanup(env.stop)
        self.run_info = dict(id=10, run_attempt=2, status="completed", conclusion="success",
                             head_sha=self.proof["commit"], head_repository={"full_name": "test/music"},
                             event="push", head_branch="main", path=".github/workflows/ci.yml")
        self.tag_env = dict(GITHUB_EVENT_NAME="push", GITHUB_REF=f"refs/tags/{release.TAG}",
                            LOCK_JSON=json.dumps(self.lock))

    def test_ci_rerun_artifact_contract(self):
        workflows = Path(__file__).resolve().parents[1] / ".github/workflows"
        ci = yaml.load((workflows / "ci.yml").read_text(), Loader=yaml.BaseLoader)
        promotion = ci["jobs"]["promote"]
        self.assertEqual(set(promotion["needs"]), set(ci["jobs"]) - {"promote"})
        self.assertNotIn("if", promotion)
        staged = {}
        downloads = {}
        self.assertEqual(ci["permissions"]["actions"], "read")
        for job_id, job in ci["jobs"].items():
            for step in job["steps"]:
                self.assertNotIn("continue-on-error", step)
                params = step.get("with", {})
                action = step.get("uses", "")
                if action.startswith("actions/download-artifact"):
                    self.assertEqual(params["run-id"], "${{ github.run_id }}")
                    self.assertEqual(params["github-token"], "${{ github.token }}")
                    downloads[job_id] = params.get("name", params.get("pattern"))
                if not action.startswith("actions/upload-artifact"):
                    continue
                name = params["name"]
                self.assertEqual(params["if-no-files-found"], "error")
                if name.startswith(("release-", "ci-lock-")):
                    self.assertIs(job, promotion)
                    self.assertNotIn("overwrite", params)
                else:
                    self.assertEqual(params["overwrite"], "true")
                    if job_id == "soundfont":
                        self.assertEqual(name, "licensed-gm")
                    else:
                        self.assertTrue(name.startswith("stage-"))
                        staged[name.removeprefix("stage-")] = params["path"]
        self.assertEqual(downloads, {"fedora": "licensed-gm", "native-desktop": "licensed-gm", "promote": "stage-*"})
        uploads = [s for s in promotion["steps"] if s.get("uses", "").startswith("actions/upload-artifact")]
        self.assertEqual(uploads[-1]["with"]["name"], "ci-lock-${{ github.run_attempt }}")
        self.assertEqual(uploads[-1]["with"]["path"], release.CI_LOCK)
        self.assertEqual([s["id"] for s in uploads[:-1]], list(release.FILES))
        for step in uploads[:-1]:
            self.assertEqual(step["with"]["name"], "release-${{ github.run_attempt }}-" + step["id"])
            self.assertEqual(step["with"]["path"], f"staged/stage-{step['id']}/")
        self.assertEqual(set(staged), set(release.FILES))
        for platform, asset in release.FILES.items():
            self.assertIn(asset, staged[platform])
        native_steps = ci["jobs"]["native-desktop"]["steps"]
        windows_upload = next(step for step in native_steps if step.get("with", {}).get("name") == "stage-windows")
        smoke = next(step for step in native_steps if "scripts/smoke-windows.ps1" in step.get("run", ""))
        self.assertEqual(smoke["if"], windows_upload["if"])
        self.assertLess(native_steps.index(smoke), native_steps.index(windows_upload))
        summary = promotion["steps"][-2]
        self.assertIn("scripts/release_assets.py summary", summary["run"])
        for platform in release.FILES:
            self.assertEqual(summary["env"][platform.upper() + "_ID"],
                             "${{ steps." + platform + ".outputs.artifact-id }}")

    def test_ci_checks_cxx17_before_building_all_four_packages(self):
        root = Path(__file__).resolve().parents[1]
        ci = yaml.load((root / ".github/workflows/ci.yml").read_text(), Loader=yaml.BaseLoader)["jobs"]
        ubuntu = [step.get("run", "") for step in ci["checks"]["steps"]]
        ubuntu_preflight = ubuntu.index("node scripts/setup.mjs --check-cxx")
        self.assertEqual(ci["checks"]["env"]["CXX"], "g++")
        self.assertTrue(any("apt-get install" in run and "g++" in run for run in ubuntu[:ubuntu_preflight]))
        self.assertLess(ubuntu_preflight, next(i for i, run in enumerate(ubuntu) if "cargo build" in run))

        fedora = [step.get("run", "") for step in ci["fedora"]["steps"]]
        rpm_build = next(i for i, run in enumerate(fedora) if "npm run setup" in run)
        self.assertEqual(ci["fedora"]["env"]["CXX"], "g++")
        self.assertTrue(any("dnf install" in run and "gcc-c++" in run for run in fedora[:rpm_build]))
        self.assertIn("rpm -K --nosignature", fedora[rpm_build])
        self.assertIn("rpm -qpl", fedora[rpm_build])
        self.assertIn("music-engine WORLD-LICENSE.txt runtime-manifest.json", fedora[rpm_build])

        native = ci["native-desktop"]["steps"]
        macos = next(step for step in native if "npm run setup" in step.get("run", ""))
        self.assertEqual(macos["if"], "runner.os == 'macOS'")
        self.assertEqual(macos["env"]["CXX"], "clang++")
        windows = next(step for step in native if "scripts/setup.ps1 -Package" in step.get("run", ""))
        self.assertEqual(windows["if"], "runner.os == 'Windows'")
        self.assertLess(windows["run"].index("scripts/setup.ps1 -CheckCxx"),
                        windows["run"].index("scripts/setup.ps1 -Package"))

        setup = (root / "scripts/setup.mjs").read_text("utf-8")
        self.assertIn('"-std=c++17", "-fsyntax-only"', setup)
        self.assertRegex(setup, r'checkCxx\(cargoEnv\);[\s\S]*?run\("cargo", \["build"')
        powershell = (root / "scripts/setup.ps1").read_text("utf-8")
        self.assertIn("Microsoft.VisualStudio.Component.VC.Tools.x86.x64", powershell)
        self.assertIn("/std:c++17 /Zs", powershell)

    def test_windows_decoder_pin_matches_sources_and_prepared_check(self):
        root = Path(__file__).resolve().parents[1]
        setup = (root / "scripts/setup.ps1").read_text("utf-8").split("function Install-Decoders", 1)[1]
        ci = setup.split("} else {", 1)[0]
        pin = re.search(r"releases/download/(\d+(?:\.\d+)+)/(ffmpeg-\1-essentials_build\.zip)", ci)
        digest = re.search(r"Get-FileHash -LiteralPath \$zip -Algorithm SHA256\)\.Hash -ne '([0-9a-f]{64})'", ci)
        self.assertIsNotNone(pin)
        self.assertIsNotNone(digest)
        sources = (root / "docs/PACKAGE_SOURCES.md").read_text("utf-8")
        self.assertIn(pin[2], sources)
        self.assertIn(digest[1], sources)
        self.assertIn(re.escape(pin[1]) + "-essentials_build", (root / "scripts/test-windows.ps1").read_text("utf-8"))

    def test_world_notice_is_hashed_and_required_in_installed_runtime(self):
        scripts = Path(__file__).resolve().parents[1] / "music_desktop/scripts"
        resources = (scripts / "resources.mjs").read_text("utf-8")
        self.assertIn('const worldLicense = "WORLD-LICENSE.txt";', resources)
        self.assertRegex(resources, r'await copyFile\(path\.resolve\(root, "\.\./music_engine/vendor/world/LICENSE\.txt"\),\s*'
                                    r'path\.join\(out, worldLicense\)\);')
        assets, manifest = resources.split('path.join(out, "runtime-manifest.json")')
        names = assets.split("for (const name of [", 1)[1].split("\n]) {", 1)[0]
        self.assertIn("worldLicense,", names.split())
        self.assertIn('bytes: bytes.length,', assets)
        self.assertIn('sha256: createHash("sha256").update(bytes).digest("hex")', assets)
        self.assertRegex(manifest, r'\bassets,')

        smoke = (scripts / "smoke-installed.mjs").read_text("utf-8")
        self.assertIn('path.join(runtime, "runtime-manifest.json")', smoke)
        self.assertIn('required.add("WORLD-LICENSE.txt");', smoke)
        self.assertIn("for (const entry of manifest.assets)", smoke)
        self.assertIn("assert.equal((await stat(asset)).size, entry.bytes, entry.name);", smoke)
        self.assertIn('assert.equal(digest.digest("hex"), entry.sha256, entry.name);', smoke)
        self.assertIn('assert.deepEqual([...required], [], "missing assets in installed runtime");', smoke)
        self.assertIn('op: "discover"', smoke)
        self.assertIn("spawnSync(path.join(runtime, engine)", smoke)
        self.assertIn('"world_vocal_v1", "vocal_preview_v1"', smoke)

    def test_tag_and_manual_workflows_enforce_their_release_gates(self):
        workflows = Path(__file__).resolve().parents[1] / ".github/workflows"
        publish, tag = [yaml.load((workflows / name).read_text(), Loader=yaml.BaseLoader)
                        for name in ("publish-release.yml", "release-tag.yml")]
        self.assertEqual(tag["on"], {"push": {"tags": [release.TAG]}})
        self.assertEqual(tag["permissions"], {"contents": "read", "actions": "read"})
        for value in ("release-10b", "APPROVED_10B_JSON", "environment", "secrets"):
            self.assertNotIn(value, str(tag))
        resolve = tag["jobs"]["resolve"]
        self.assertEqual(resolve["runs-on"], "ubuntu-latest")
        self.assertEqual(resolve["steps"][-1]["run"], "python3 scripts/release_assets.py resolve")
        self.assertEqual(resolve["outputs"]["lock"], "${{ steps.ci.outputs.lock }}")
        auto = tag["jobs"]["publish-from-ci"]
        self.assertEqual(auto["needs"], "resolve")
        self.assertEqual(auto["runs-on"], "ubuntu-latest")
        self.assertEqual(auto["env"], {"LOCK_JSON": "${{ needs.resolve.outputs.lock }}"})
        self.assertEqual(auto["permissions"], {"contents": "write", "actions": "read"})
        self.assertEqual(auto["steps"][-1]["run"], "python3 scripts/release_assets.py publish-tag")
        for job in (resolve, auto):
            self.assertEqual(job["steps"][0]["with"], {
                "ref": "${{ github.sha }}", "fetch-depth": "0", "persist-credentials": "false",
            })
        self.assertEqual(tag["concurrency"], publish["concurrency"])
        self.assertEqual(tag["concurrency"]["cancel-in-progress"], "false")
        self.assertEqual(set(publish["on"]), {"workflow_dispatch"})
        self.assertEqual(publish["env"]["LOCK_JSON"], "${{ toJSON(inputs) }}")
        self.assertEqual(publish["jobs"]["windows-payload"]["if"], "github.ref == 'refs/heads/main'")
        for workflow in (tag, publish):
            self.assertNotIn("--clobber", str(workflow))
            self.assertNotIn("gh release", str(workflow))
        self.assertIn("scripts/release_assets.py windows", str(publish["jobs"]["windows-payload"]))
        for job in (auto, publish["jobs"]["publish"]):
            prepare = job["steps"][-2]["run"].splitlines()
            self.assertEqual(prepare, ["python3 scripts/release_assets.py prepare",
                                       "(cd upload && sha256sum --check --strict " + release.SUMS + ")"])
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

    def test_lock_and_dereferenced_tag(self):
        commit = os.environ["GITHUB_SHA"]
        run = self.run_info
        tag = {"object": dict(type="tag", sha="b" * 40)}
        with patch.object(release, "output", return_value=commit) as git, patch.object(release, "api") as api:
            api.side_effect = [run, tag, {"object": dict(type="commit", sha=commit)}]
            release.verify_source(self.lock)
            self.assertEqual(git.call_args.args[-1], f"refs/tags/{release.TAG}^{{commit}}")
            for change in [dict(run_attempt=1), dict(conclusion="failure"), dict(head_sha="c" * 40),
                           dict(id=11), dict(head_branch="topic"), dict(head_repository={"full_name": "fork/music"}),
                           dict(status="in_progress"),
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

    def test_partial_rerun_revalidates_stable_inputs_and_emits_new_lock(self):
        ids = {p.upper() + "_ID": self.lock[p + "_id"] for p in release.FILES}
        with chdir(self.folder), patch.dict(os.environ, GITHUB_RUN_ID="10", GITHUB_RUN_ATTEMPT="2", **ids):
            for platform, name in release.FILES.items():
                folder = Path("staged") / ("stage-" + platform)
                folder.mkdir(parents=True)
                (folder / name).write_bytes(self.payload[name])
            with self.assertRaisesRegex(ValueError, "unexpected windows"):
                release.main("stage")
            Path("staged/stage-windows", release.MANIFEST).write_text("{}")
            with patch.object(release, "check_package") as check:
                release.main("stage")
                self.assertEqual([c.args[0] for c in check.call_args_list], list(release.FILES))
            with redirect_stdout(StringIO()):
                release.main("summary")
            self.assertEqual(json.loads(Path(release.CI_LOCK).read_text()), self.lock)

    def test_tag_push_resolves_promoted_lock_without_dispatch_inputs(self):
        commit, tag_sha = self.proof["commit"], "b" * 40
        output = self.folder / "outputs"
        archive = self.folder / "lock.zip"
        with ZipFile(archive, "w") as z:
            z.writestr(release.CI_LOCK, json.dumps(self.lock))
        meta = dict(name="ci-lock-2", id=51, expired=False, digest="sha256:" + release.sha(archive))
        listing = f"actions/workflows/ci.yml/runs?branch=main&head_sha={commit}"
        artifacts = "actions/runs/10/artifacts?name=ci-lock-2"
        responses = {
            listing: {"workflow_runs": [self.run_info]},
            "actions/runs/10": self.run_info,
            artifacts: {"artifacts": [meta]},
            "git/ref/tags/" + release.TAG: {"object": dict(type="tag", sha=tag_sha)},
            "git/tags/" + tag_sha: {"object": dict(type="commit", sha=commit)},
        }
        waiting = {
            listing: {"workflow_runs": []},
            "actions/runs/10": self.run_info | dict(status="in_progress", conclusion=None),
        }

        def api(resource, destination=None):
            if destination:
                self.assertEqual(resource, "actions/artifacts/51/zip")
                destination.write_bytes(archive.read_bytes())
                return
            if resource in waiting:
                return waiting.pop(resource)
            return responses[resource]

        with patch.dict(os.environ, self.tag_env, GITHUB_SHA=tag_sha, GITHUB_OUTPUT=str(output)), \
             patch.object(release, "api", api), patch.object(release.time, "sleep") as sleep, \
             patch.object(release, "output",
                          side_effect=lambda *args: tag_sha if args[-1].endswith("^{tag}") else commit) as git:
            os.environ.pop("APPROVED_10B_JSON")
            release.main("resolve")
            self.assertEqual([call.args for call in sleep.call_args_list], [(10,), (25,)])
            git.assert_any_call("git", "rev-parse", "--verify", tag_sha + "^{commit}")
            self.assertEqual(output.read_text().splitlines(), ["lock=" + json.dumps(self.lock)])
            output.unlink()
            for change in [
                {"actions/runs/10": self.run_info | dict(conclusion="failure")},
                {"actions/runs/10": self.run_info | dict(head_branch="other")},
                {artifacts: {"artifacts": []}}, {artifacts: {"artifacts": [meta, meta]}},
                {artifacts: {"artifacts": [meta | dict(expired=True)]}},
                {artifacts: {"artifacts": [meta | dict(digest="sha256:" + "0" * 64)]}},
                {"git/ref/tags/" + release.TAG: {"object": dict(type="commit", sha=commit)}},
                {"git/ref/tags/" + release.TAG: {"object": dict(type="tag", sha="c" * 40)}},
                {"git/tags/" + tag_sha: {"object": dict(type="commit", sha="c" * 40)}},
            ]:
                with patch.dict(responses, change), self.assertRaises(ValueError):
                    release.main("resolve")
            with patch.dict(os.environ, GITHUB_REF="refs/tags/v0.0.0"), self.assertRaises(ValueError):
                release.main("resolve")
            with patch.dict(os.environ, GITHUB_SHA="c" * 40), self.assertRaisesRegex(ValueError, "annotated tag changed"):
                release.main("resolve")
            with ZipFile(archive, "w") as z:
                z.writestr(release.CI_LOCK, json.dumps(self.lock | dict(attempt="1")))
            meta["digest"] = "sha256:" + release.sha(archive)
            with self.assertRaisesRegex(ValueError, "another attempt"):
                release.main("resolve")
            self.assertFalse(output.exists())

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

    def test_prepare_verifies_every_promoted_id_and_only_exports_packages_and_sums(self):
        metadata, archives = {}, {}
        for platform in release.FILES:
            artifact_id = self.lock[platform + "_id"]
            data = BytesIO()
            with ZipFile(data, "w") as archive:
                for name in sorted(release.members(platform)):
                    archive.writestr(name, self.payload.get(name, b"{}"))
            archives[artifact_id] = data.getvalue()
            metadata[artifact_id] = dict(
                id=int(artifact_id), expired=False, name="release-2-" + platform,
                digest="sha256:" + hashlib.sha256(archives[artifact_id]).hexdigest(),
                workflow_run=dict(id=10, head_sha=self.proof["commit"]),
            )

        def api(resource, destination=None):
            artifact_id = resource.split("/")[2]
            if destination is None:
                return metadata[artifact_id]
            destination.write_bytes(archives[artifact_id])

        upload = self.folder / "prepared"
        with patch.dict(os.environ, self.tag_env), patch.object(release, "api", api), \
             patch.object(release, "UPLOAD", upload), patch.object(release, "verify_source") as source, \
             patch.object(release, "output", return_value=self.proof["commit"]), \
             patch.object(release, "check_package") as package:
            release.main("prepare")
            source.assert_called_once_with(self.lock)
            self.assertEqual([c.args[0] for c in package.call_args_list], list(release.FILES))
            self.assertEqual({f.name: f.read_bytes() for f in upload.iterdir()}, self.payload)
            for platform in release.FILES:
                artifact_id = self.lock[platform + "_id"]
                for field, value, message in (
                    ("id", 99, "wrong CI artifact"),
                    ("digest", "sha256:" + "0" * 64, "CI archive digest mismatch"),
                ):
                    with self.subTest(platform=platform, field=field), tempfile.TemporaryDirectory() as dest, \
                         patch.dict(metadata[artifact_id], {field: value}), \
                         self.assertRaisesRegex(ValueError, message):
                        release.download(self.lock, platform, Path(dest))
                with self.subTest(platform=platform, field="package digest"), tempfile.TemporaryDirectory() as dest, \
                     self.assertRaisesRegex(ValueError, "CI package digest mismatch"):
                    release.download(self.lock | {platform + "_sha256": "0" * 64}, platform, Path(dest))

    def test_windows_archive_bound_to_attempt_and_manifest(self):
        meta = dict(id=1, expired=False, name="release-2-windows",
                    workflow_run=dict(id=10, head_sha=os.environ["GITHUB_SHA"]))
        name = release.FILES["windows"]
        manifest = dict(version=release.VERSION, appId="MasterMusic.Desktop", architecture="x64",
                        sha256=self.lock["windows_sha256"], installer=name, runtimeManifestSha256="c" * 64)
        archive = self.folder / "windows.zip"
        with ZipFile(archive, "w") as zip_file:
            zip_file.writestr(name, self.payload[name])
            zip_file.writestr(release.MANIFEST, json.dumps(manifest))
        meta["digest"] = "sha256:" + release.sha(archive)

        def api(resource, destination=None):
            if destination is None:
                self.assertEqual(resource, "actions/artifacts/1")
                return meta
            destination.write_bytes(archive.read_bytes())

        with patch.object(release, "api", api):
            dest = self.folder / "download"
            dest.mkdir()
            release.download(self.lock, "windows", dest)
            for key in manifest:
                (dest / release.MANIFEST).write_text(json.dumps(manifest | {key: "invalid"}))
                with self.assertRaises(ValueError):
                    release.check_package("windows", dest)
            for malformed, message in (
                (b"windows", "DOS header"),
                (b"MZ" + bytes(62), "PE offset"),
                (self.payload[name][:-2] + b"\x64\xaa", "PE signature or machine"),
            ):
                (dest / name).write_bytes(malformed)
                with self.assertRaisesRegex(ValueError, message):
                    release.check_package("windows", dest)
            meta["name"] = "release-1-windows"
            with self.assertRaises(ValueError):
                release.download(self.lock, "windows", dest)
            meta["name"] = "release-2-windows"
            other = self.folder / "download2"
            other.mkdir()
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                release.download(self.lock | dict(windows_sha256="0" * 64), "windows", other)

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

    def test_ungated_publication_requires_the_version_tag_push(self):
        with patch.dict(os.environ, self.tag_env), patch.object(release, "api") as api:
            os.environ.pop("APPROVED_10B_JSON")
            for change in (
                dict(GITHUB_EVENT_NAME="workflow_dispatch"),
                dict(GITHUB_REF="refs/heads/main"),
                dict(GITHUB_REF="refs/tags/v0.0.0"),
            ):
                with patch.dict(os.environ, change), self.assertRaisesRegex(ValueError, "expected a push"):
                    release.main("publish-tag")
            api.assert_not_called()

    def test_public_downloads_match_frozen_assets_without_credentials(self):
        base = "https://github.com/test/music/releases/"
        urls = {base + "tag/" + release.TAG: release.TAG.encode()}
        urls.update({base + "download/" + release.TAG + "/" + name: data for name, data in self.payload.items()})
        for corrupted, unavailable in [(None, None), *((url, None) for url in urls), *((None, url) for url in urls)]:
            seen = []

            def anonymous(url, timeout):
                seen.append(url)
                stream = BytesIO(b"wrong" if url == corrupted else urls[url])
                stream.status = 206 if url == unavailable else 200
                return stream

            with patch.object(release, "UPLOAD", self.folder), patch.object(release, "urlopen", anonymous):
                if corrupted or unavailable:
                    with self.assertRaises(ValueError):
                        release.verify_public(self.lock)
                else:
                    release.verify_public(self.lock)
                    self.assertCountEqual(seen, urls.keys())

    def test_existing_release_or_draft_is_never_modified(self):
        for action in ("publish", "publish-tag"):
            env = self.tag_env if action == "publish-tag" else dict(LOCK_JSON=json.dumps(self.lock))
            for draft in (True, False):
                existing = dict(id=7, tag_name=release.TAG, draft=draft)
                with self.subTest(action=action, draft=draft), patch.dict(os.environ, env), \
                     patch.object(release, "UPLOAD", self.folder), patch.object(release, "verify_source"), \
                     patch.object(release, "api", side_effect=[[dict(tag_name="old")] * 100, [existing]]) as api, \
                     patch.object(release, "upload") as upload:
                    if action == "publish-tag":
                        os.environ.pop("APPROVED_10B_JSON")
                    with self.assertRaisesRegex(ValueError, "already exists"):
                        release.main(action)
                    self.assertEqual([call.args for call in api.call_args_list],
                                     [("releases?per_page=100&page=1",), ("releases?per_page=100&page=2",)])
                    upload.assert_not_called()

    def test_draft_verification_precedes_publication(self):
        for failure in [None, "asset", "sums", "tag", "prerelease", "concurrent"]:
            published, downloaded = [], []
            draft = dict(draft=True, prerelease=False, tag_name=release.TAG, id=123, body=release.NOTES,
                         assets=[dict(name=name, id=i) for i, name in enumerate(self.payload)])

            def api(resource, method="GET", data=None, destination=None):
                if resource.startswith("releases?"):
                    if not downloaded:
                        return []
                    if failure == "concurrent":
                        return [draft, draft | dict(id=456, draft=False)]
                    return [draft]
                if destination:
                    value = self.payload[destination.name]
                    if failure == ("sums" if destination.name == release.SUMS else "asset"):
                        value += b"changed"
                    destination.write_bytes(value)
                    downloaded.append(destination.name)
                elif method == "PATCH":
                    self.assertCountEqual(downloaded, self.payload)
                    self.assertEqual(source.call_count, 2)
                    self.assertEqual(data, dict(draft=False, prerelease=False, make_latest="true"))
                    published.append(resource)
                    return data
                else:
                    if method == "POST":
                        self.assertTrue(data["draft"])
                        self.assertIs(data["prerelease"], False)
                        self.assertEqual(data["body"], release.NOTES)
                    return draft | {"prerelease": failure == "prerelease" and method == "GET"}

            with patch.dict(os.environ, self.tag_env), patch.object(release, "UPLOAD", self.folder), \
                 patch.object(release, "api", api), patch.object(release, "output", return_value=self.proof["commit"]), \
                 patch.object(release, "upload", lambda rid, f: list(self.payload).index(f.name)), \
                 patch.object(release, "verify_source") as source, patch.object(release, "verify_public") as public:
                os.environ.pop("APPROVED_10B_JSON")
                if failure == "tag":
                    source.side_effect = [None, ValueError("tag moved")]
                if failure:
                    with self.assertRaises(ValueError):
                        release.main("publish-tag")
                    self.assertFalse(published)
                    public.assert_not_called()
                else:
                    release.main("publish-tag")
                    self.assertEqual(published, ["releases/123"])
                    public.assert_called_once_with(self.lock)


if __name__ == "__main__":
    unittest.main()
