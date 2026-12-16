import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// Reviewed release inputs. Never derive this list from the packaging directory at build time.
const digests = {
  "acoustic-guitar-folk": "2b4abc0b1a0d9d439d9f56f89af316d45fc348ee2399c163dcacfbbe7ebe9fb0",
  "chinese-traditional-fusion": "e5190b8ee37b07f784d44a2bf109a220fde369c6764f1283aecefcbe0cdaa7b3",
  "classical-piano": "b5bea777b093b2110ea51cfda6f7e820e6bad35eda6ce9f1284ba282f2ae9b8c",
  "clean-mixing-spatial": "11cd7c098a0ce23e54cc6f5cc9dc2e2235cf80050b7d72c2b64352700a65b77b",
  "cpop-ballad": "e8340d01d2566db0d2ec2f39146a953cd65767cb7bc1b63414a7c1e3aecaa0d8",
  "expressive-performance": "dcfaba6eddc5a2f5822b8d262861e3302510a43dc408f9b72bd20554f3d3b63a",
  "groove-and-drums": "6105818630cf05cd6f6e77cd56416502e2189f255e4c1028c582f704e6c28cc1",
  "kpop-electronic": "d5f8a987a150ca86f39ad9a1d07b303eea4651c405284d618ff00f2407567a46",
  "ref-genre-baroque-organ": "0acb1dabe3641846a396879c3d6363eb28ca3d96f33b25294d0d9a945b875b86",
  "ref-genre-classical-guitar": "ad5d27d0256e0453ed0254ae6d1ab13a16f46021971a5ccac30659774d626fa5",
  "ref-genre-classical-orchestra": "50c9926bd38438e734a7f0f6667e3950e4fd901bb1e0ff2ae190d44ea5ce2c8b",
  "ref-genre-romantic-lied": "4a4447db01edc849506e1a51d465150005079e46d334b8bf7ce8702aed0d4a6f",
  "ref-genre-satb-hymn": "3474151353bfc8ce5cf40c7076149b1293158ca015dc437d55d6c13232aa7750",
  "ref-piano-classical-sonata": "7fea709a65d39a3483b7c2fae60fc4694b1f81b3be632049f205be4001db9eeb",
  "ref-piano-fugue-counterpoint": "1d10a896b9db607025c669fc96642204a687c2275252fbfe9d37098cd03b295c",
  "ref-piano-impressionist-color": "5a65ab7c94882884bdaa9796cdf03a9e59f73b112066e604d2fd155881309281",
  "ref-piano-romantic-etude": "db2cfaf3d71f244709b314d9823a4a7a88ac52044c87c676e6af8f6b609e4bed",
  "ref-piano-romantic-miniature": "0cbf5808f1e162361f9210c542c073596ec7f0b0da8c2c8375e416d97501e8e3",
  "reference-style-authoring": "17d41833b5ed7be346ae38bc2245e94445e3c55205b32dc656b8918946440095",
  "transcription-cleanup": "0e67c92fc08a07af294a68ce87881c09cf23c16838efa63684afef8a5a5bdd19"
};

export async function verifiedSkills(directory) {
  if (!(await lstat(directory)).isDirectory()) throw Error("Invalid skills directory");
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !Object.hasOwn(digests, entry.name))
      throw Error("Unexpected skill entry: " + entry.name);
  }
  const skills = new Map();
  for (const [id, expected] of Object.entries(digests)) {
    if (!entries.some(entry => entry.name === id)) throw Error("Missing skill: " + id);
    const files = await readdir(join(directory, id), { withFileTypes: true });
    if (files.length !== 1 || files[0].name !== "SKILL.md" || !files[0].isFile())
      throw Error("Expected only SKILL.md for " + id);
    const data = await readFile(join(directory, id, "SKILL.md"));
    if (createHash("sha256").update(data).digest("hex") !== expected)
      throw Error("Skill SHA-256 mismatch: " + id);
    skills.set(id, data);
  }
  return skills;
}
