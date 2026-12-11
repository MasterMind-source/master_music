import { accessSync, constants, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { userData, windows } from "./environment.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cache = path.join(userData, "soundfonts", "FluidR3_GM.sf2");
const hash = "74594e8f4250680adf590507a306655a299935343583256f3b722c48a1bc1cb0";
const release =
  "https://github.com/pianobooster/fluid-soundfont/releases/download/v3.1/FluidR3_GM.sf2";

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
    .find((file) => {
      try {
        accessSync(file, constants.R_OK);
        return statSync(file).isFile();
      } catch {
        return false;
      }
    });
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
    const response = await fetch(
      process.env.MASTER_MUSIC_SOUNDFONT_URL || release,
      {
        signal: AbortSignal.timeout(600_000),
      },
    );
    if (!response.ok || !response.body)
      throw new Error(`SoundFont HTTP ${response.status}`);
    await pipeline(
      Readable.fromWeb(response.body),
      createWriteStream(temp, { flags: "wx" }),
    );
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(temp)) digest.update(chunk);
    if (digest.digest("hex") !== hash)
      throw new Error("SoundFont SHA-256 校验失败");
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
