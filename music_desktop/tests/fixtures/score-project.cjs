const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");
const runtime = path.resolve(__dirname, "../../build/runtime");
const { pathToFileURL } = require("node:url");

exports.withScore = async function (base, name, check, setup) {
  const { openTask } = await import(pathToFileURL(path.join(runtime, "session.mjs")).href);
  const root = path.join(base, name);
  const ref = "projects/song";
  await fs.mkdir(root, { recursive: true });
  const practice = name === "节拍练习";
  if (!practice) {
    const song = JSON.parse(await fs.readFile(path.join(runtime, "tide-letter.mproj.json")));
    setup?.(song);
    await fs.mkdir(path.join(root, ref), { recursive: true });
    await fs.writeFile(path.join(root, "desktop-project-ref"), ref);
    await fs.writeFile(path.join(root, ref, "project.mproj.json"), JSON.stringify(song));
  }
  await fs.writeFile(path.join(root, "song-meta.json"), JSON.stringify({ composer: "林晓风", lyricist: "陈雨晴" }));
  const task = await openTask(root, runtime, process.execPath);
  try {
    if (practice) {
      const file = path.resolve(__dirname, "../../../music_integration/tests/fixtures/节拍练习.mid");
      const { preview } = await task.stageMidi(file);
      const selected = await task.previewMidi(preview.staged_ref, { track_indexes: preview.track_indexes,
        timeline_policy: "apply", trim_leading_silence: false });
      assert.equal((await task.commitMidi(preview.staged_ref, selected.preview_id)).status, "succeeded");
      await task.renameProject(name, (await task.summary()).revision);
    }
    const state = await task.summary();
    const count = practice ? 146 : Math.ceil(Math.max(...state.tracks.map(t => t.clip_end_beat || 0)) / 4);
    return await check({ task, state, count, root });
  } finally {
    await task.close();
  }
};
