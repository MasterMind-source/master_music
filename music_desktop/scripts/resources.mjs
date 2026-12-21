import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  rm,
  copyFile,
  rename,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { verifiedSkills } from "./skill-resources.mjs";
import { build } from "esbuild";
import { decoderDirectory } from "../../scripts/environment.mjs";
import { findSoundFont, soundFontHint, verifyBundledSoundFont } from "../../scripts/soundfont.mjs";

async function retryEngineFileOperation(operation) {
  const retries = 4;
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (process.platform !== "win32" || attempt === retries ||
          !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

const root = path.resolve(import.meta.dirname, ".."),
  out = path.join(root, "build/runtime");
const worldLicense = "WORLD-LICENSE.txt";
const engine =
  process.platform === "win32" ? "music-engine.exe" : "music-engine";
const enginePath = path.resolve(root, "../music_engine/target/release", engine);
try {
  await access(enginePath, constants.R_OK);
} catch {
  throw new Error(`找不到可读取的 ${engine}。请在仓库根目录运行 npm run setup 构建引擎。`);
}
const soundFont = findSoundFont();
if (!soundFont) throw new Error(soundFontHint);

const skills = await verifiedSkills(path.resolve(root, "../music_agent_core/skills"));
await mkdir(out, { recursive: true });
await copyFile(path.resolve(root, "../music_engine/vendor/world/LICENSE.txt"), path.join(out, worldLicense));
const logo = "master_music_logo.png";
let hasLogo = true;
try {
  await copyFile(
    path.resolve(root, "../music_agent_core/assets", logo),
    path.join(out, logo),
  );
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  hasLogo = false;
  await rm(path.join(out, logo), { force: true });
}
const skillDestination = path.join(out, "skills");
await rm(skillDestination, { recursive: true, force: true });
for (const [id, data] of skills) {
  await mkdir(path.join(skillDestination, id), { recursive: true });
  await writeFile(path.join(skillDestination, id, "SKILL.md"), data);
}
const bundledFont = path.join(out, "FluidR3_GM.sf2");
const bundledLicense = path.join(out, "FluidR3.txt");
await copyFile(soundFont, bundledFont);
await copyFile(path.join(root, "licenses/FluidR3.txt"), bundledLicense);
try {
  verifyBundledSoundFont(bundledFont, bundledLicense);
} catch (error) {
  await rm(bundledFont, { force: true });
  await rm(bundledLicense, { force: true });
  throw error;
}
const engineDestination = path.join(out, engine);
const temporaryEngine = engineDestination + "." + process.pid;
try {
  await retryEngineFileOperation(() => copyFile(enginePath, temporaryEngine));
  await retryEngineFileOperation(() => rename(temporaryEngine, engineDestination));
} finally {
  await retryEngineFileOperation(() => rm(temporaryEngine, { force: true }));
}
const results = [
  await copyFile(
    path.resolve(root, "../contracts/sound-registry/open_sound_index.json"),
    path.join(out, "open_sound_index.json"),
  ),
  await build({
    entryPoints: [
      path.resolve(root, "../music_integration/mcp.ts"),
    ],
    metafile: true,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: "import {createRequire as nativeRequire} from 'node:module';const require=nativeRequire(import.meta.url);",
    },
    outfile: path.join(out, "mcp.mjs"),
  }),
  await build({
    entryPoints: [path.join(root, "src/ptc-worker.mjs")], metafile: true, bundle: true,
    platform: "node", format: "esm", target: "node22",
    banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    outfile: path.join(out, "ptc-worker.mjs"),
  }),
  await build({
    entryPoints: [path.join(root, "src/pi-worker.mjs")],
    metafile: true,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: "import {createRequire as workerRequire} from 'node:module';const require=workerRequire(import.meta.url);",
    },
    outfile: path.join(out, "pi-worker.mjs"),
  }),
  await build({
    entryPoints: [path.resolve(root, "src/backend-entry.ts")],
    metafile: true,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: "import {createRequire as sessionRequire} from 'node:module';const require=sessionRequire(import.meta.url);",
    },
    outfile: path.join(out, "session.mjs"),
  }),
];

const notices = path.join(out, "notices");
await mkdir(notices, { recursive: true });
const packages = new Map();
for (const result of results) {
  for (const input of Object.keys(result?.metafile?.inputs ?? {})) {
    let dir = path.dirname(path.resolve(input));
    while (dir.includes("node_modules")) {
      let meta;
      try {
        meta = JSON.parse(
          await readFile(path.join(dir, "package.json"), "utf8"),
        );
      } catch {}
      if (meta?.name && meta.version) {
        const key = meta.name + "@" + meta.version;
        if (!packages.has(key)) {
          const files = (await readdir(dir, { withFileTypes: true })).filter(
            (e) =>
              e.isFile() &&
              /^(license|licence|copying|notice)(\.|$)/i.test(e.name),
          );
          const copied = [];
          for (const f of files) {
            const local = key.replace(/[^a-z0-9_.-]/gi, "_") + "-" + f.name;
            await copyFile(path.join(dir, f.name), path.join(notices, local));
            copied.push("notices/" + local);
          }
          if (key === "xz-decompress@0.2.3") {
            const local = "xz-decompress_0.2.3-NOTICE.txt";
            await copyFile(path.join(root, "licenses", local), path.join(notices, local));
            copied.push("notices/" + local);
          }
          packages.set(key, {
            name: meta.name,
            version: meta.version,
            license: meta.license ?? "NOASSERTION",
            notices: copied,
          });
        }
        break;
      }
      dir = path.dirname(dir);
    }
  }
}
const decoderFiles = [];
const decoderDir = path.join(out, "decoders");
await rm(decoderDir, { force: true, recursive: true });
const source = decoderDirectory();
if (source) {
  const exe = process.platform === "win32" ? ".exe" : "";
  await mkdir(decoderDir);
  // The build input must contain the upstream redistribution notices alongside standalone tools.
  for (const file of ["ffprobe" + exe, "ffmpeg" + exe, "LICENSE.txt"]) {
    await copyFile(path.join(source, file), path.join(decoderDir, file));
    decoderFiles.push("decoders/" + file);
  }
}
const decoderProvider = decoderFiles.length
  ? "bundled"
  : process.platform === "linux"
    ? "distribution:/usr/bin"
    : "unavailable";
const amtFiles = ["amt_worker.py", "amt_setup.py", "amt-models.json", "amt_cache.py"];
for (const file of amtFiles) {
  await copyFile(path.resolve(root, "../music_integration/scripts", file), path.join(out, file));
}
const example = "tide-letter.mproj.json";
await copyFile(path.join(root, "assets", example), path.join(out, example));
const assets = [];
for (const name of [
  engine,
  example,
  ...(hasLogo ? [logo] : []),
  ...decoderFiles,
  ...amtFiles,
  ...Array.from(skills.keys(), id => `skills/${id}/SKILL.md`),
  "FluidR3_GM.sf2",
  "FluidR3.txt",
  worldLicense,
  "mcp.mjs",
  "session.mjs",
  "pi-worker.mjs",
  "ptc-worker.mjs",
  "open_sound_index.json",
]) {
  const bytes = await readFile(path.join(out, name));
  assets.push({
    name,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}
await writeFile(
  path.join(out, "runtime-manifest.json"),
  JSON.stringify(
    {
      assets,
      decoder_provider: decoderProvider,
      engine_license: "LGPL-2.1-or-later",
      soundfont_notice: "FluidR3.txt",
      bundled_js_packages: [...packages.values()].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    },
    null,
    2,
  ),
);
