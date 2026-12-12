import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { decoderDirectory, findTool, npm, root, windows } from "./environment.mjs";
import { preparationFlags, prepare } from "./setup.mjs";

function checkPackagingTools() {
  const bundledDecoders = decoderDirectory();
  if (windows && !bundledDecoders)
    throw new Error("请运行 scripts/setup.ps1 -Package 安装 FFmpeg，或设置 MUSIC_DECODER_DIR。");
  if (process.platform === "darwin" && !bundledDecoders)
    throw new Error("请用 MUSIC_DECODER_DIR 指定可随 macOS 安装包分发的 ffmpeg、ffprobe 和 LICENSE.txt。");
  if (process.platform !== "linux") return;
  if (!bundledDecoders && !["ffmpeg", "ffprobe"].every(findTool))
    throw new Error("请安装系统 FFmpeg，或设置 MUSIC_DECODER_DIR。");
  if (existsSync("/etc/redhat-release")) {
    if (!findTool("rpmbuild")) throw new Error("请安装 rpm-build，以构建 RPM 安装包。");
  } else if (!["dpkg", "dpkg-deb", "fakeroot"].every(findTool)) {
    throw new Error("请安装 dpkg、dpkg-dev 和 fakeroot，以构建 DEB 安装包。");
  }
}

try {
  const flags = preparationFlags(process.argv.slice(2));
  if (flags.has("--help")) {
    console.log("用法：npm run package -- [--force] [--no-download]");
  } else {
    checkPackagingTools();
    const env = await prepare(flags, { scope: "desktop", buildResources: false });
    npm(["--prefix", "music_desktop", "run", "make"], { env });
    const out = windows
      ? path.join(root, "music_desktop", "out", "make", "windows", process.arch)
      : path.join(root, "music_desktop", "out", "make");
    for (const entry of readdirSync(out, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const instruction = {
        ".exe": "运行安装程序",
        ".zip": "解压后打开应用",
        ".deb": "使用 apt install 安装",
        ".rpm": "使用 dnf install 安装",
      }[path.extname(entry.name).toLowerCase()];
      if (instruction) console.log(`${path.join(entry.parentPath, entry.name)}\n  ${instruction}`);
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
