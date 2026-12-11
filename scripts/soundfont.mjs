import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function findSoundFont() {
  return [
    process.env.HME_FLUIDR3_GM_SF2,
    process.env.HME_TEST_SF2,
    "/usr/share/soundfonts/FluidR3_GM.sf2",
    "/usr/share/sounds/sf2/FluidR3_GM.sf2",
    "/usr/local/share/soundfonts/FluidR3_GM.sf2",
    "/opt/homebrew/share/soundfonts/FluidR3_GM.sf2",
    "/usr/share/soundfonts/default.sf2",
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = findSoundFont();
  if (file) console.log(file);
  else {
    if (process.argv[2] !== "--quiet") console.error(soundFontHint);
    process.exitCode = 1;
  }
}
