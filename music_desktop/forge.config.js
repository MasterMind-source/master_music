const fedora = require("node:fs").existsSync("/etc/redhat-release");
const path = require("node:path");
const e = process.env;
const windowsSign =
  process.platform === "win32" && e.MUSIC_WINDOWS_PFX
    ? {
        certificateFile: e.MUSIC_WINDOWS_PFX,
        certificatePassword: e.MUSIC_WINDOWS_PFX_PASSWORD,
      }
    : undefined;
const osxSign =
  process.platform === "darwin" && e.MUSIC_MAC_IDENTITY
    ? { identity: e.MUSIC_MAC_IDENTITY }
    : undefined;
const osxNotarize =
  osxSign && e.MUSIC_APPLE_KEYCHAIN_PROFILE
    ? { keychainProfile: e.MUSIC_APPLE_KEYCHAIN_PROFILE }
    : undefined;
module.exports = {
  packagerConfig: {
    windowsSign,
    ...(process.platform === "win32"
      ? { icon: path.join(__dirname, "installer/windows/master-music.ico") }
      : {}),
    osxSign,
    osxNotarize,
    executableName: "master-music-desktop",
    asar: true,
    extraResource: ["build/runtime"],
    electronZipDir: process.env.ELECTRON_ZIP_DIR,
    // All UI and service modules have been bundled. Exclude developer dependencies and source.
    ignore: /^\/(?!dist(?:\/|$)|package\.json$)/,
  },
  makers: [
    fedora
      ? {
          name: "@electron-forge/maker-rpm",
          platforms: ["linux"],
          config: { options: { license: "UNLICENSED" } },
        }
      : {
          name: "@electron-forge/maker-deb",
          platforms: ["linux"],
          config: {
            options: {
              maintainer: "Master Music contributors",
              depends: ["ffmpeg"],
            },
          },
        },
    { name: "@electron-forge/maker-zip", platforms: ["darwin"] },
  ],
};
