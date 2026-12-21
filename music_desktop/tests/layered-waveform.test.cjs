const test = require("node:test");
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { buildSync } = require("esbuild");

const { outputFiles } = buildSync({
  stdin: {
    contents: 'export { audioClipCapabilities, importArrangementSample, createWaveformCache, drawRegionWaveform, loadWaveformWindow, visibleWaveformWindow, waveformCacheKey } from "./arranger";',
    resolveDir: resolve(__dirname, "../src"),
  },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
});
const ui = {};
const desktop = {};
new Function("module", "window", outputFiles[0].text)(ui, { desktop });
const { createWaveformCache, drawRegionWaveform, loadWaveformWindow, visibleWaveformWindow, waveformCacheKey } = ui.exports;

const timeline = {
  bpm: 120, sample_rate: 48_000, numerator: 4, denominator: 4,
  tempo_map: [{ beat: 0, bpm: 120 }, { beat: 4, bpm: 60 }],
};
const region = {
  region_id: "region-1", source: "voice.wav", content_sha256: "a".repeat(64),
  source_sample_rate: 24_000, source_frames: 78_000, start_beat: 2, end_beat: 6,
  position_samples: 48_000, offset_samples: 12_000, length_samples: 144_000,
  peaks: Array(256).fill(0.5),
};
const request = {
  track_id: "trk-1", region_id: region.region_id, start_sample: 30_000, end_sample: 54_000, buckets: 2,
};
const response = {
  sample_rate: 24_000, channels: 1, total_frames: 78_000, content_sha256: region.content_sha256,
  start_sample: 30_000, end_sample: 54_000, bucket_span: 16_384, level: 14,
  peaks: [{ min: -0.5, max: 0.75 }, { min: 0.25, max: 0.5 }],
};

test("trim handles and Alt/Option slip require explicit audio_envelope_v1 support", () => {
  for (const schema_version of ["1.0", "2.0"]) {
    for (const summary of [{ schema_version }, { schema_version, audio_envelope_v1: false }]) {
      assert.deepEqual(ui.exports.audioClipCapabilities(summary), { trimAndSlip: false, envelope: false });
    }
    assert.deepEqual(ui.exports.audioClipCapabilities({ schema_version, audio_envelope_v1: true }),
      { trimAndSlip: true, envelope: schema_version === "2.0" });
  }
});

test("picker and drop only opt in to long media for capable Schema 2.0 projects", () => {
  desktop.importSample = (...args) => args;
  desktop.dropAudioSample = (...args) => args;
  const files = [{ name: "voice.wav" }];
  for (const [summary, options] of [
    [{ schema_version: "2.0", audio_stream_v1: true }, { longMedia: true }],
    [{ schema_version: "2.0", audio_stream_v1: false }, undefined],
    [{ schema_version: "2.0" }, undefined],
    [{ schema_version: "1.0", audio_stream_v1: true }, undefined],
    [{ audio_stream_v1: true }, undefined],
  ]) {
    assert.deepEqual(ui.exports.importArrangementSample(summary, "id", "trk", 2, 3), ["id", "trk", 2, 3, options]);
    assert.deepEqual(ui.exports.importArrangementSample(summary, "id", null, 2, 3, files), ["id", files, null, 2, 3, options]);
  }
});

test("waveform keys distinguish sources, project and candidate revisions, windows and resolutions", () => {
  const key = waveformCacheKey("task/session", 3, region.content_sha256, request);
  for (const changed of [
    waveformCacheKey("task/session", 3, "b".repeat(64), request),
    waveformCacheKey("task/session", 4, region.content_sha256, request),
    waveformCacheKey("task/new-session", 3, region.content_sha256, request),
    waveformCacheKey("task/session", 3, region.content_sha256, { ...request, start_sample: 30_001 }),
    waveformCacheKey("task/session", 3, region.content_sha256, { ...request, end_sample: 54_001 }),
    waveformCacheKey("task/session", 3, region.content_sha256, { ...request, buckets: 4 }),
    waveformCacheKey("task/session", 3, region.content_sha256, { ...request, txn_id: "candidate", candidate_revision: 0 }),
  ]) assert.notEqual(changed, key);
  const candidate = { ...request, txn_id: "candidate", candidate_revision: 0 };
  assert.notEqual(waveformCacheKey("task/session", 3, region.content_sha256, candidate),
    waveformCacheKey("task/session", 3, region.content_sha256, { ...candidate, candidate_revision: 1 }));
});

test("visible windows use native frames, including trimmed offsets and tempo changes", () => {
  const visible = visibleWaveformWindow(region, timeline, 3, 5, 80);
  assert.deepEqual(visible, { start_sample: 17_408, end_sample: 54_272, buckets: 256 });
  assert.deepEqual(visibleWaveformWindow(region, timeline, 3.001, 5.001, 80), visible);
  assert.equal(visibleWaveformWindow(region, timeline, 3, 5, 20).buckets, 64);
  assert.deepEqual(visibleWaveformWindow(region, timeline, 0, 10, 10_000),
    { start_sample: 6_000, end_sample: 78_000, buckets: 4096 });
  assert.deepEqual(visibleWaveformWindow(region, timeline, 2, 2.00001, 80),
    { start_sample: 6_000, end_sample: 6_001, buckets: 1 });
  assert.equal(visibleWaveformWindow(region, timeline, 6, 7, 80), undefined);
  assert.equal(visibleWaveformWindow({ ...region, source_sample_rate: undefined }, timeline, 2, 6, 80), undefined);
});

test("the waveform cache evicts the least recently used window", () => {
  const cache = createWaveformCache(2);
  cache.set("first", response);
  cache.set("second", response);
  assert.equal(cache.get("first"), response);
  cache.set("third", response);
  assert.equal(cache.get("second"), undefined);
  assert.equal(cache.get("first"), response);
  assert.equal(cache.get("third"), response);
});

test("a late response from a replaced viewport cannot overwrite a newer result for the same key", async () => {
  const cache = createWaveformCache();
  const earlier = new AbortController();
  const later = new AbortController();
  const { promise, resolve: resolveEarlier } = Promise.withResolvers();
  const pending = loadWaveformWindow(cache, "window", request, region.content_sha256, () => promise, earlier.signal);
  earlier.abort();
  assert.equal(await loadWaveformWindow(cache, "window", request, region.content_sha256,
    async () => response, later.signal), true);
  resolveEarlier({ ...response, peaks: [{ min: 0, max: 0 }, { min: 0, max: 0 }] });
  assert.equal(await pending, false);
  assert.equal(cache.get("window"), response);
});

test("the canvas falls back to 256 legacy peaks during loading and after a failed or mismatched read", async () => {
  const cache = createWaveformCache();
  const { signal } = new AbortController();
  const { promise, reject } = Promise.withResolvers();
  const pending = loadWaveformWindow(cache, "visible", request, region.content_sha256, () => promise, signal);
  const draw = () => {
    const rectangles = [];
    drawRegionWaveform({ fillRect: (...args) => rectangles.push(args) }, region, timeline, cache.get("visible"),
      { x: 0, width: 320, center: 30, height: 44, zoom: 80 });
    return rectangles;
  };
  const legacy = draw();
  assert.equal(legacy.length, 256);
  assert.deepEqual(legacy[0], [0, 19, 1.25, 22]);
  reject(Error("audio_stream_v1_unavailable"));
  assert.equal(await pending, false);
  assert.equal(await loadWaveformWindow(cache, "visible", request, region.content_sha256,
    async () => ({ ...response, content_sha256: "b".repeat(64) }), signal), false);
  assert.deepEqual(draw(), legacy);
  assert.equal(await loadWaveformWindow(cache, "visible", request, region.content_sha256, async () => response, signal), true);
  const layered = draw();
  assert.equal(layered.length, 2);
  assert.equal(layered[0][0], 160);
  assert.equal(layered[0][1], 13.5);
  assert.equal(layered[0][3], 27.5);
  assert.equal(layered[1][0] + layered[1][2], 240);
});
