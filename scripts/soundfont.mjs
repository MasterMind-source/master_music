import { createHash, randomUUID } from "node:crypto";
import { closeSync, createWriteStream, openSync, readSync, statSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { userData, windows } from "./environment.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cache = path.join(userData, "soundfonts", "FluidR3_GM.sf2");
const hash = "74594e8f4250680adf590507a306655a299935343583256f3b722c48a1bc1cb0";
const releaseBytes = 148398306;
const release =
  "https://github.com/pianobooster/fluid-soundfont/releases/download/v3.1/FluidR3_GM.sf2";

function isSoundFont(file) {
  let fd;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size < 12) return false;
    fd = openSync(file, "r");
    const header = Buffer.alloc(12);
    return readSync(fd, header, 0, header.length, 0) === header.length &&
      header.toString("ascii", 0, 4) === "RIFF" &&
      header.toString("ascii", 8, 12) === "sfbk" &&
      header.readUInt32LE(4) + 8 === stat.size;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function findSoundFont() {
  return [
    process.env.HME_FLUIDR3_GM_SF2,
    process.env.HME_TEST_SF2,
    cache,
    ...(windows
      ? [process.env.ProgramData, process.env.ProgramFiles]
          .filter(Boolean)
          .map((dir) => path.join(dir, "SoundFonts", "FluidR3_GM.sf2"))
      : []),
    "/usr/share/soundfonts/FluidR3_GM.sf2",
    "/usr/share/sounds/sf2/FluidR3_GM.sf2",
    "/usr/local/share/soundfonts/FluidR3_GM.sf2",
    "/opt/homebrew/share/soundfonts/FluidR3_GM.sf2",
    "/usr/share/soundfonts/default.sf2",
    "/Library/Audio/Sounds/Banks/FluidR3_GM.sf2",
  ]
    .filter(Boolean)
    .map((file) => path.resolve(file))
    .find(isSoundFont);
}

export const soundFontHint = `未找到可读的 FluidR3 GM SoundFont。可按系统安装音色：
  Fedora         dnf install fluid-soundfont-gm
  Ubuntu/Debian  apt install fluid-soundfont-gm
  Arch           pacman -S soundfont-fluid
  macOS          brew install fluid-synth（合成器）；另备 FluidR3_GM.sf2 音色文件
也可设置 HME_FLUIDR3_GM_SF2=/绝对路径/FluidR3_GM.sf2。`;

export async function ensureSoundFont() {
  const existing = findSoundFont();
  if (existing) return existing;
  await mkdir(path.dirname(cache), { recursive: true });
  const temp = cache + "." + randomUUID() + ".tmp";
  try {
    const signal = AbortSignal.timeout(600_000);
    const response = await fetch(
      process.env.MASTER_MUSIC_SOUNDFONT_URL || release,
      {
        signal,
      },
    );
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`SoundFont HTTP ${response.status}`);
    }
    const digest = createHash("sha256");
    let bytes = 0;
    const verify = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > releaseBytes) return callback(new Error("SoundFont 下载大小超出预期"));
        digest.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body),
      verify,
      createWriteStream(temp, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    if (bytes !== releaseBytes || digest.digest("hex") !== hash)
      throw new Error("SoundFont 下载大小或 SHA-256 校验失败");
    await rename(temp, cache);
    return cache;
  } finally {
    await rm(temp, { force: true });
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const file = process.argv.includes("--download")
    ? await ensureSoundFont()
    : findSoundFont();
  if (file) console.log(file);
  else {
    if (!process.argv.includes("--quiet")) console.error(soundFontHint);
    process.exitCode = 1;
  }
}
