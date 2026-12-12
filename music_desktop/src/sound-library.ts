import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { extract } from "tar";
import { XzReadableStream } from "xz-decompress";
import type { CatalogSound } from "./desktop-types";

type SoundArchive = { member: string; bytes: number };
type CatalogAsset = CatalogSound & {
  url: string;
  sha256: string;
  archive?: SoundArchive;
  drumPreset?: boolean;
};

function avlDrumkit(id: string, name: string, purpose: string, filename: string, size: number, sha256: string,
  category = "原声鼓组"): CatalogAsset {
  return {
    id: "library.avl-" + id,
    name: "AVL Drumkits · " + name,
    category,
    drumPreset: true,
    purpose,
    license: "CC-BY-SA-3.0",
    author: "Glen MacArthur",
    source: "https://x42-plugins.com/x42/x42-avldrums",
    url: "https://raw.githubusercontent.com/x42/avldrums.lv2/9389f16f139410d9a55f9006976bd54cbd8b7806/sf2/" + filename,
    size,
    sha256,
  };
}

function freePatsSound(
  sound: Omit<CatalogAsset, "url" | "source">,
  folder: string,
  page: string,
): CatalogAsset {
  const base = "https://freepats.zenvoid.org/";
  return { ...sound, source: base + page + ".html", url: base + folder + ".tar.xz" };
}

const catalog: readonly CatalogAsset[] = [
  {
    id: "library.timgm6mb",
    name: "TimGM6mb",
    category: "通用编曲",
    purpose: "轻量通用 MIDI 音源，适合快速试听钢琴、弦乐、鼓组和多轨编曲。",
    license: "GPL-2.0",
    author: "Tim Brechbill",
    source: "https://github.com/arbruijn/TimGM6mb/tree/7a5b35d47baf5bae91ab55520b6838ff5bd16d6e",
    url: "https://raw.githubusercontent.com/arbruijn/TimGM6mb/7a5b35d47baf5bae91ab55520b6838ff5bd16d6e/TimGM6mb.sf2",
    size: 5969788,
    sha256: "c5378b62028c920cb11e4803327983fee2f2cdff5dc89c708e39da417e51c854",
  },
  {
    id: "library.generaluser-gs",
    name: "GeneralUser GS",
    category: "通用编曲",
    purpose: "完整 GM/GS 音色库，适合用钢琴、电吉他、贝斯和鼓组做流行、摇滚或爵士编曲。",
    license: "GeneralUser GS License",
    author: "S. Christian Collins",
    source: "https://www.schristiancollins.com/generaluser.php",
    url: "https://raw.githubusercontent.com/mrbumpy409/GeneralUser-GS/684543d5e5efaef08d02be50dcda8d552478fa60/GeneralUser-GS.sf2",
    size: 32319396,
    sha256: "9575028c7a1f589f5770fccc8cff2734566af40cd26ed836944e9a5152688cfe",
  },
  {
    id: "library.musescore-general",
    name: "MuseScore General",
    category: "通用编曲",
    purpose: "较完整的通用配器库，覆盖键盘、吉他、管弦乐与打击乐，适合乐谱播放和交响草稿。",
    license: "MIT",
    author: "Frank Wen、Christian Collins 等",
    source: "https://musescore.org/en/handbook/3/soundfonts-and-sfz-files",
    url: "https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf2",
    size: 215614036,
    sha256: "ee51d2c4b1525e70f19a45909c4fd7a2e26d91d115fa89dbf5a6bc413d8b9bf3",
  },
  {
    id: "library.opl3-fm",
    name: "OPL-3 FM 128M",
    category: "电子合成",
    purpose: "模拟 Sound Blaster 16 的 OPL3 FM 音色，适合复古游戏配乐、合成贝斯与电子编曲。",
    license: "CC-BY-SA-4.0",
    author: "Zandro Reveille",
    source: "https://github.com/Mindwerks/opl3-soundfont",
    url: "https://media.githubusercontent.com/media/Mindwerks/opl3-soundfont/1f44b4e340c7ab2578ae68dc1fae64bdc24e0bd8/OPL-3_FM_128M.sf2",
    size: 135020964,
    sha256: "39bff96eee3dcfbce9665e3968701b894ca2136c7d0bd580281b2bbf59e80392",
  },
  avlDrumkit("black-pearl", "Black Pearl", "多力度原声架子鼓，适合流行和摇滚的实录鼓音。",
    "Black_Pearl_4_LV2.sf2", 19448258, "e0542ec19f2816ef4e0d00aeb087e7aa311e888d6f4805f971688bb267c6d405"),
  avlDrumkit("red-zeppelin", "Red Zeppelin", "多力度原声套鼓，适合强调底鼓和通鼓的复古摇滚编排。",
    "Red_Zeppelin_4_LV2.sf2", 26470546, "289fc3e30a4859eb74ae14eb08ddef453e8bf8eab3e501772dcf96fd8328a71a"),
  avlDrumkit("blonde-bop", "Blonde Bop", "紧凑原声套鼓，适合 Bop 爵士、小编制和轻量节奏伴奏。",
    "Blonde_Bop_LV2.sf2", 31399792, "7fdb2ab1810604127f06e27f45669e0ed4ffd8d997f1929c0cad5b96a940b979"),
  avlDrumkit("buskmans-holiday", "Buskman's Holiday", "包含箱鼓、康加鼓、沙锤与拍手等，适合原声伴奏和世界音乐。",
    "Buskmans_Holiday_LV2.sf2", 44513548, "868a67ff7ce85308d9a5cbbb20fad94a7d8da643a19c7f8e44e0117af6d7cf74", "手打与民族乐器"),
  freePatsSound({
    id: "library.freepats-steel-guitar",
    name: "FreePats · FSS 钢弦吉他",
    purpose: "采自 Seagull 钢弦原声吉他，适合民谣分解和弦与节奏拨弦。",
    category: "吉他与贝斯",
    author: "FlameStudios / FreePats",
    license: "GPL-3.0-or-later（含 FreePats 特别例外）",
    size: 2749164,
    sha256: "4efc464d2c7ade96287fce5c2447ff6b7627d88bb080a8a732f729c79cff643b",
    archive: { member: "FSS-SteelStringGuitar-small-SF2-20200521/FSS-SteelStringGuitar-small-20200521.sf2", bytes: 5349124 },
  }, "Guitar/FSS-SteelStringGuitar/FSS-SteelStringGuitar-small-SF2-20200521", "Guitar/steel-acoustic-guitar"),
  freePatsSound({
    id: "library.freepats-concert-harp",
    name: "FreePats · 音乐会竖琴",
    purpose: "两层力度的实录音乐会竖琴，适合分解和弦、琶音与管弦乐配器。",
    category: "管弦乐",
    author: "Versilian Studios / Roberto（FreePats）",
    license: "CC0-1.0",
    size: 9513292,
    sha256: "a328faa1996369154f20f960dde2e255b96e823574d5cf80eb9e7f00aed6a150",
    archive: { member: "ConcertHarp-SF2-20200702/ConcertHarp-20200702.sf2", bytes: 18810604 },
  }, "OrchestralStrings/ConcertHarp/ConcertHarp-SF2-20200702", "OrchestralStrings/harp"),
  freePatsSound({
    id: "library.freepats-clarinet",
    name: "FreePats · 单簧管",
    purpose: "实录单簧管，适合室内乐独奏、管乐配器和爵士旋律。",
    category: "管弦乐",
    author: "Tyler Dence / Kaili Dence",
    license: "CC0-1.0",
    size: 6965072,
    sha256: "3f06aa4747cf52fb595d5778b147070a2a0213bcea331005e319d8b11d606a5e",
    archive: { member: "Clarinet-SF2-20190818/Clarinet-20190818.sf2", bytes: 7394048 },
  }, "Reed/Clarinet1/Clarinet-SF2-20190818", "Reed/clarinet"),
  freePatsSound({
    id: "library.freepats-kalimba",
    name: "FreePats · 卡林巴",
    purpose: "实录拇指琴，适合木质拨奏、氛围配乐和世界音乐旋律。",
    category: "手打与民族乐器",
    author: "Xavimart / Gonzalo / Roberto（FreePats）",
    license: "CC0-1.0",
    size: 3848000,
    sha256: "c391c9c9ed4e91f33843383d6ffefe785d99acfa9594d9fc1945afba4b582476",
    archive: { member: "Kalimba-SF2-20190723/Kalimba-20190723.sf2", bytes: 9889978 },
  }, "Ethnic/Kalimba/Kalimba-SF2-20190723", "Ethnic/kalimba"),
];

export function catalogSound(id: string) {
  return catalog.find(sound => sound.id === id);
}

export function soundLibraryCatalog() {
  return catalog.map(({ id, name, purpose, license, author, source, size, category }) =>
    ({ id, name, purpose, license, author, source, size, category }));
}

async function unpackSoundfont(file: string, staging: string, archive: SoundArchive, signal: AbortSignal) {
  const tarFile = join(staging, "sound.tar");
  const compressed = Readable.toWeb(createReadStream(file));
  const decoded = new XzReadableStream(compressed as unknown as globalThis.ReadableStream<Uint8Array>);
  let bytes = 0;
  const bound = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > archive.bytes + 512 * 1024) return callback(Error("音源解压大小与索引不符"));
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(decoded as ReadableStream<Uint8Array>), bound,
    createWriteStream(tarFile, { flags: "wx", mode: 0o600 }), { signal });
  await extract({
    file: tarFile,
    cwd: staging,
    strict: true,
    noChmod: true,
    filter: (name, entry) => name === archive.member && entry.type === "File" && entry.size === archive.bytes,
  });
  const soundfont = join(staging, archive.member);
  if ((await stat(soundfont)).size !== archive.bytes) throw Error("音源解压大小与索引不符");
  return soundfont;
}

export async function downloadCatalogSound(root: string, sound: NonNullable<ReturnType<typeof catalogSound>>) {
  const staging = await mkdtemp(join(root, ".sound-download-"));
  const file = join(staging, "download");
  const signal = AbortSignal.timeout(sound.size > 128 * 1024 ** 2 ? 240_000 : 90_000);
  try {
    // The renderer supplies an index ID. Only this pinned HTTPS URL is fetched.
    const response = await fetch(sound.url, { redirect: "error", credentials: "omit", signal });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw Error(`音源下载失败（HTTP ${response.status}）`);
    }
    const source = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
    const hash = createHash("sha256");
    let size = 0;
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > sound.size) return callback(Error("音源文件大小与索引不符"));
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(source, verify, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
    if (size !== sound.size || hash.digest("hex") !== sound.sha256)
      throw Error("音源文件校验失败，请重试下载");
    const soundfont = sound.archive ? await unpackSoundfont(file, staging, sound.archive, signal) : file;
    const asset = sound.id + ".sf2";
    await rename(soundfont, join(root, asset));
    return asset;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
