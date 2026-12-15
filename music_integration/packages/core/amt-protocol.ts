import { z } from 'zod';

export const sourceModeSchema = z.enum(['full_mix', 'solo_piano', 'solo_monophonic']);
export type SourceMode = z.infer<typeof sourceModeSchema>;
export const timeMappingVersion = 1;
export const AMT_TIMEOUT_MS = 900_000;
export const AMT_MAX_TIMEOUT_MS = 1_800_000;
export const AMT_BASIC_TIMEOUT_MS = 300_000;

const time = z.number().finite().nonnegative();
const channel = z.number().int().min(0).max(15);
const midi7 = z.number().int().min(0).max(127);
const confidence = z.number().finite().min(0).max(1);
const bend = { value: z.number().int().min(-8192).max(8191), channel: channel.optional() };
const cc = { controller: midi7, value: midi7, channel: channel.optional() };
export const beatBendSchema = z.object({ beat: time, ...bend }).strict();
export const beatCcSchema = z.object({ beat: time, ...cc }).strict();
const note = { pitch: midi7, velocity: midi7.min(1), confidence: confidence.optional() };
const track = {
  name: z.string().min(1).max(128), stem_name: z.string().min(1).max(128).optional(),
  role: z.enum(['melody', 'lead', 'harmony', 'bass', 'drums', 'strings']), channel, program: midi7.optional(), confidence,
};
const legacyTrack = z.object({ ...track, notes: z.array(z.object({ ...note, start: time, length: time.positive() }).strict()).max(20_000),
  pitch_bend: z.array(beatBendSchema).max(8192).optional(), cc: z.array(beatCcSchema).max(8192).optional() }).strict();
export const transcriptionSourceSchema = z.enum(['adtof_pytorch', 'dsp_drum_onsets', 'bytedance_piano', 'basic_pitch']);
export const secondsTrackSchema = z.object({
  ...track, transcription_source: transcriptionSourceSchema.optional(), notes: z.array(z.object({ ...note, start_sec: time, duration_sec: time.positive() }).strict()).max(20_000),
  pitch_bend: z.array(z.object({ time_sec: time, ...bend }).strict()).max(8192).optional(),
  cc: z.array(z.object({ time_sec: time, ...cc }).strict()).max(8192).optional(),
}).strict();
const beatTime = z.object({ time_sec: time }).strict();
const evidence = {
  beats_sec: z.array(beatTime).max(4096), downbeats_sec: z.array(beatTime).max(4096),
  beat_source: z.enum(['beat_this', 'librosa', 'dsp', 'unavailable']),
};
export const rawSecondsSchema = z.object({
  mapping_version: z.literal(timeMappingVersion), tracks: z.array(secondsTrackSchema).max(16), ...evidence,
}).strict();
export type RawSeconds = z.infer<typeof rawSecondsSchema>;
const common = { device: z.enum(['cpu', 'cuda']), stem_rms_db: z.record(z.number().finite().min(-120).max(12)).optional() };
export const loadedWeightsSchema = z.record(
  z.enum(['basic_pitch/nmp.onnx', 'hub/checkpoints/955717e8-8726e21a.th', 'hub/checkpoints/5c90dfd2-34c22ccb.th', 'htdemucs/demucs.th', 'beat_this/final0.ckpt', 'adtof_pytorch/drums.pt', 'bytedance_piano/key_release.pt']),
  z.string().regex(/^[a-f0-9]{64}$/),
);
export const workerResponseSchema = z.discriminatedUnion('protocol_version', [
  z.object({ ...common, protocol_version: z.literal(1), tracks: z.array(legacyTrack).max(16) }).strict(),
  z.object({ ...common, protocol_version: z.literal(2), tracks: z.array(secondsTrackSchema).max(16), ...evidence,
    stem_cache_key: z.string().regex(/^[a-f0-9]{64}$/).optional(), loaded_weights: loadedWeightsSchema }).strict(),
]);

export function readWorkerSeconds(result: z.infer<typeof workerResponseSchema>, bpm: number): RawSeconds {
  if (result.protocol_version === 2) {
    const { tracks, beats_sec, downbeats_sec, beat_source } = result;
    return { mapping_version: timeMappingVersion, tracks, beats_sec, downbeats_sec, beat_source };
  }
  const scale = 60 / bpm;
  return { mapping_version: timeMappingVersion, beats_sec: [], downbeats_sec: [], beat_source: 'unavailable',
    tracks: result.tracks.map(({ notes, pitch_bend, cc, ...track }) => ({
      ...track,
      notes: notes.map(({ start, length, ...note }) => ({ ...note, start_sec: start * scale, duration_sec: length * scale })),
      ...(pitch_bend ? { pitch_bend: pitch_bend.map(({ beat, ...event }) => ({ ...event, time_sec: beat * scale })) } : {}),
      ...(cc ? { cc: cc.map(({ beat, ...event }) => ({ ...event, time_sec: beat * scale })) } : {}),
    })),
  };
}
