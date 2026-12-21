// Public host API. The MCP server starts only through its executable entry.
export { CheckpointStore, type VersionEntry, type VersionKind } from './packages/core/checkpoints.js';
export { amtCacheDirectory, openCachedStem } from './packages/core/amt-cache.js';
export type { AudioReferenceBundle, ReferenceBundle } from './packages/core/reference-bundle.js';
export { hasReferenceHarmonyEvidence } from './packages/core/reference-facts.js';
export { recipeSkeletonSchema } from './packages/core/style-recipe.js';
export { MidiStagingStore, type StagedMidi } from './packages/core/midi-staging.js';
export { parseMidiBuffer } from './packages/core/midi-io.js';
export { sendLevelPatch } from './packages/core/send-routing.js';
export { masterHeadroom, TruePeakMeter } from './packages/core/true-peak.js';
export { measureWavPeak } from './packages/core/analysis.js';
