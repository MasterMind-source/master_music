// Sparse reproducible ten-minute score. Timings are for this fixture, not arbitrary sessions.
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { openTask } from "../build/runtime/session.mjs";
const resources = path.resolve(import.meta.dirname, "../build/runtime");
const root = await mkdtemp(path.join(tmpdir(), "music-benchmark-"));
let task;
try {
  task = await openTask(root, resources, process.execPath);
  for (let i = 0; i < 32; i++) {
    const s = await task.add("轨道 " + (i + 1), "gm.piano");
    if (s.bindError) throw Error(s.bindError);
    await task.appendNote(
      s.addedTrack,
      48 + i,
      i === 31 ? 1199 : i * 32,
      1,
      72,
      s.revision,
    );
  }
  const summary = await task.summary(),
    timestamps = [];
  for (let i = 0; i < 1000; i++) {
    const t = performance.now();
    if (
      !summary.tracks.find(
        (x) => x.track_id === summary.tracks[i % 32].track_id,
      )
    )
      throw Error();
    timestamps.push(performance.now() - t);
  }
  const fullStart = performance.now();
  const full = await task.exportFiles("wav", root, 0, 300);
  const fullBytes = (await stat(path.join(root, full.folder, "混音.wav"))).size;
  if (fullBytes !== 600 * 48000 * 2 * 4 + 44)
    throw Error("Incomplete 10-minute export");
  console.log(
    JSON.stringify({
      full_export: "pass",
      ms: performance.now() - fullStart,
      bytes: fullBytes,
    }),
  );
  // Solo one lane for the diagnostic short-range comparison; this timing is not for the 32-lane mix.
  await task.mix(summary.tracks[0].track_id, "solo", true, summary.revision);
  const t = performance.now(),
    out = await task.exportFiles("wav", root, 0, 4);
  console.log(
    JSON.stringify({
      tracks: 32,
      beats: 1200,
      bpm: 120,
      minutes: 10,
      cached_summary_lookup_p95_ms: timestamps.sort((a, b) => a - b)[950],
      four_bar_solo_export_ms: performance.now() - t,
      wav_bytes: (await stat(path.join(root, out.folder, "混音.wav"))).size,
    }),
  );
} finally {
  await task?.close();
  await rm(root, { force: true, recursive: true });
}
