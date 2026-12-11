import { readdirSync } from "node:fs";
import path from "node:path";
import {
  decoderDirectory,
  findTool,
  npm,
  root,
  run,
  windows,
} from "./environment.mjs";

if (windows && !decoderDirectory()) {
  throw new Error(
    "请运行 scripts/setup.ps1 -Package 安装可随 Windows 安装包分发的 FFmpeg，或设置 MUSIC_DECODER_DIR。",
  );
}
if (process.platform === "darwin" && !decoderDirectory()) {
  throw new Error(
    "请设置 MUSIC_DECODER_DIR，提供可随 macOS 安装包分发的 ffmpeg、ffprobe 和 LICENSE.txt。",
  );
}
if (
  process.platform === "linux" &&
  !decoderDirectory() &&
  !["ffmpeg", "ffprobe"].every((name) => findTool(name))
) {
  throw new Error("请安装系统 FFmpeg，或设置 MUSIC_DECODER_DIR。");
}
run(process.execPath, ["scripts/setup.mjs", ...process.argv.slice(2)]);
npm(["--prefix", "music_desktop", "run", "make"]);
const out = path.join(root, "music_desktop", "out", "make");
for (const entry of readdirSync(out, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile()) continue;
  const instruction = {
    ".exe": "运行安装程序",
    ".zip": "解压后打开应用",
    ".deb": "使用 apt install 安装",
    ".rpm": "使用 dnf install 安装",
  }[path.extname(entry.name).toLowerCase()];
  if (instruction)
    console.log(`${path.join(entry.parentPath, entry.name)}\n  ${instruction}`);
}
