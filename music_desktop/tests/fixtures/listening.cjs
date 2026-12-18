const { execFileSync } = require("node:child_process");
function probeAnswer(data, ffmpeg) {
  const pcm = execFileSync(
    ffmpeg,
    [
      "-nostdin", "-hide_banner",
      "-threads",
      "1",
      "-filter_threads",
      "1",
      "-v",
      "error",
      "-f",
      "mp3",
      "-i",
      "pipe:0",
      "-f",
      "s16le",
      "-ac",
      "1",
      "-ar",
      "24000",
      "pipe:1",
    ],
    { input: Buffer.from(data, "base64") },
  );
  const beeps = [];
  let current;
  for (let offset = 0; offset + 480 <= pcm.length; offset += 480) {
    let peak = 0;
    let crossings = 0;
    for (let pos = offset; pos < offset + 480; pos += 2) {
      const sample = pcm.readInt16LE(pos);
      peak = Math.max(peak, Math.abs(sample));
      if (pos > offset && sample >= 0 !== pcm.readInt16LE(pos - 2) >= 0) crossings++;
    }
    if (peak > 2000) {
      if (!current) {
        current = { frames: 0, high: 0 };
        beeps.push(current);
      }
      current.frames++;
      if (crossings > 12) current.high++;
    } else current = undefined;
  }
  return (
    beeps.map((beep) => (beep.high > beep.frames / 2 ? "H" : "L")).join("") +
    " " +
    (1 + beeps.findIndex((beep) => beep.frames > 50))
  );
}
function assertRefineTools(tools) {
  const assert = require("node:assert/strict");
  const names = tools.map(tool => tool.function.name);
  assert.deepEqual(names.filter(name => name !== "music_skill").sort(), [
    "music_analyze", "music_arrange", "music_audition_render", "music_batch", "music_inspect",
    "music_mix", "music_project", "music_revise", "music_sound", "music_style",
  ]);
  assert.equal(names.filter(name => name === "music_skill").length, 1);
}
module.exports = { probeAnswer, assertRefineTools };
