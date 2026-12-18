import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import windowsPowerShellEnv from "./windows-powershell-env.cjs";
const forge = path.resolve(
  "node_modules/@electron-forge/cli/dist/electron-forge.js",
);
const rpm = process.platform === "linux" && existsSync("/etc/redhat-release");
const windows = process.platform === "win32";
execFileSync(process.execPath, [forge, rpm || windows ? "package" : "make"], {
  stdio: "inherit",
});
const { version, productName } = JSON.parse(await readFile("package.json", "utf8"));
if (process.platform === "darwin") {
  const output = path.resolve("out/make/zip/darwin", process.arch);
  await rename(
    path.join(output, `${productName}-darwin-${process.arch}-${version}.zip`),
    path.join(output, `Master-Music-${version}-macos-${process.arch}.zip`),
  );
}
if (windows) {
  const architecture = process.arch;
  execFileSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy", "Bypass",
    "-File", path.resolve("installer/windows/build.ps1"),
    "-PackageDirectory", path.resolve("out", `${productName}-win32-${architecture}`),
    "-Architecture", architecture,
    "-Version", version,
    "-OutputDirectory", path.resolve("out/make/windows", architecture),
  ], { stdio: "inherit", env: windowsPowerShellEnv() });
}
if (rpm) {
  const source = path.resolve("out", `Master Music-linux-${process.arch}`);
  const root = path.resolve("build/rpmbuild"),
    dest = path.resolve("out/make/rpm");
  await mkdir(root, { recursive: true });
  await mkdir(dest, { recursive: true });
  const spec = `Name: master-music-desktop
Version: ${version}
Release: 1%{?dist}
Summary: Master Music local composition workbench
License: NOASSERTION
AutoReqProv: no
Requires: gtk3, nss, alsa-lib, libX11, mesa-libgbm, libdrm, /usr/bin/ffmpeg, /usr/bin/ffprobe
%global debug_package %{nil}
%global __os_install_post %{nil}
%description
Local music composition workbench with the Lite audio engine.
%install
mkdir -p "%{buildroot}/usr/lib/%{name}" "%{buildroot}/usr/bin" "%{buildroot}/usr/share/applications"
cp -a "$DESKTOP_PACKAGE_DIR/." "%{buildroot}/usr/lib/%{name}/"
chmod 0755 "%{buildroot}/usr/lib/%{name}"
ln -s ../lib/%{name}/%{name} "%{buildroot}/usr/bin/%{name}"
cat >"%{buildroot}/usr/share/applications/%{name}.desktop" <<'ENTRY'
[Desktop Entry]
Type=Application
Name=Master Music
Exec=master-music-desktop
Categories=AudioVideo;Audio;
ENTRY
%files
/usr/lib/%{name}
/usr/bin/%{name}
/usr/share/applications/%{name}.desktop
`;
  const file = path.join(root, "desktop.spec");
  await writeFile(file, spec);
  execFileSync(
    "rpmbuild",
    [
      "-bb",
      file,
      "--define",
      "_topdir " + root,
      "--define",
      "_rpmdir " + dest,
      "--define",
      "_binary_payload w3.zstdio",
    ],
    { stdio: "inherit", env: { ...process.env, DESKTOP_PACKAGE_DIR: source } },
  );
}
