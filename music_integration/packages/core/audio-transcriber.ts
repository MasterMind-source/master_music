import type { StemSignals } from './reference-facts.js';
import { createHash } from 'node:crypto';
import { statSync as requireStatSync } from 'node:fs';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { AMT_MAX_STEREO_SECONDS, AUDIO_SAMPLE_RATE, decodeAmtStereo, type IngestedAudio, type AudioDecodeProcessRegistry } from './audio-ingest.js';
import { AUDIO_FFT_SIZE, AUDIO_HOP_SIZE, AudioSpectrum, analyzeHarmonicStems, findAudioChord, gridFromTrackedBeats, hasReliableBeatGrid, trackedDupleMeter, normalizedBeatMapper, normalizedSecondsMapper, type AudioReadingReport, type BeatGrid } from './audio-reader.js';
import type { AuthorizedAudioSnapshot } from './sandbox.js';
import { IntegrationError, type ControlChange, type PitchBendEvent } from './contracts.js';
import { encodeMidiBuffer } from './midi-io.js';
import { timeMappingVersion, type RawSeconds, type SourceMode, transcriptionSourceSchema } from './amt-protocol.js';
import { createAmtProviders, measureMixSignal } from './amt-providers.js';
import { SubprocessGroupRegistry } from './subprocess-groups.js';

const MAX_NOTES = 20_000;
export const MAX_TRANSCRIPTION_MIDI_BYTES = 2 * 1024 * 1024;
const TPQ = 480;
export const TRANSCRIPTION_ROLES = ['melody', 'lead', 'harmony', 'bass', 'drums', 'strings'] as const;
type TranscriptionRole = typeof TRANSCRIPTION_ROLES[number];

interface TranscribedNote {
  /** Start and duration in quarter-note beats relative to the analyzed segment start. */
  start: number;
  length: number;
  pitch: number;
  velocity: number;
  confidence?: number;
}

export interface TranscribedTrackData {
  name: string;
  stem_name?: string;
  transcription_source?: import('zod').z.infer<typeof transcriptionSourceSchema>;
  role: TranscriptionRole;
  channel: number;
  program?: number;
  confidence: number;
  notes: TranscribedNote[];
  pitch_bend?: PitchBendEvent[];
  cc?: ControlChange[];
}

export interface TranscriptionInput {
  readonly source_mode?: SourceMode;
  readonly mono: Float32Array;
  readonly sampleRate: typeof AUDIO_SAMPLE_RATE;
  readonly reading: AudioReadingReport;
  readonly bpm: number;
  readonly meter: { numerator: number; denominator: number };
  readonly signal: AbortSignal;
  readonly stereo?: { left: Float32Array; right: Float32Array; sampleRate: 44100 };
  readonly beatGrid?: BeatGrid;
  readonly measureStems?: boolean;
}

/** Optional metadata lives on the result, preserving existing array-based providers. */
export type TranscriptionTracks = TranscribedTrackData[] & { stem_rms_db?: Record<string, number>; raw_seconds?: RawSeconds; loaded_weights?: Record<string, string>; stem_signals?: StemSignals; stem_cache_key?: string; amt_device?: "cpu" | "cuda" };

export interface AudioTranscriptionProvider {
  readonly id: string;
  readonly version: string;
  readonly weightVersions?: (signal?: AbortSignal) => Promise<Record<string, string>>;
  readonly sourceModes?: readonly SourceMode[];
  readonly priority?: number;
  readonly tier?: TranscriptionTier;
  readonly timeoutMs?: number;
  readonly maxConcurrency?: number;
  readonly isolationLevel?: 'in_process' | 'venv_offline_env';
  readonly supportedRoles?: readonly TranscriptionRole[];
  readonly defaultLimitations?: readonly string[];
  probe?(signal: AbortSignal): ProviderAvailability | Promise<ProviderAvailability>;
  /** @deprecated Compatibility for Wave 1 clients written against V3.6. */
  isAvailable?(signal: AbortSignal): boolean | Promise<boolean>;
  transcribe(input: TranscriptionInput): Promise<TranscriptionTracks>;
}

export type TranscriptionTier = 'draft_chord_and_melody' | 'ai_polyphonic_solo' | 'ai_stem_multitrack' | 'ai_e2e_multitrack';

export interface ProviderAvailability {
  id: string;
  version: string;
  priority: number;
  tier: TranscriptionTier;
  available: boolean;
  isolation_level: AudioTranscriptionProvider['isolationLevel'];
  supported_roles: TranscriptionRole[];
  limitations: string[];
  device?: 'cpu' | 'cuda' | 'unknown';
  reason?: string;
  install_hint?: string;
}

/** Reserved contract for a future real end-to-end multitrack provider. No instance is registered in Wave 1. */
export interface E2eMultitrackProviderContract extends AudioTranscriptionProvider {
  readonly tier: 'ai_e2e_multitrack';
}

export interface AudioTranscriptionReport {
  report_kind: 'audio_transcription';
  schema_version: 1;
  transcription_tier: TranscriptionTier;
  provider: string;
  provider_version: string;
  weight_versions?: Record<string, string>;
  loaded_weights?: Record<string, string>;
  source_mode?: SourceMode;
  raw_seconds?: RawSeconds;
  harmonic_evidence?: NonNullable<ReturnType<typeof analyzeHarmonicStems>>;
  stem_rms_db?: Record<string, number>;
  stem_signals?: StemSignals;
  stem_cache_key?: string;
  amt_device?: "cpu" | "cuda";
  available_providers: string[];
  upgraded_from_draft: boolean;
  fallback_reason?: string;
  provider_details: ProviderAvailability[];
  human_audition_required: true;
  sha256: string;
  audio_id: string;
  reading_key: string;
  source_ref: string;
  analyzed_range_seconds: AudioReadingReport['analyzed_range_seconds'];
  truncated: boolean;
  bpm: number;
  meter: TranscriptionInput['meter'];
  time_unit: 'quarter_note_beats';
  time_origin: 'analyzed_range_start';
  midi_sha256: string;
  midi_bytes: number;
  tracks: Array<Omit<TranscribedTrackData, 'notes'> & { note_count: number; pitch_range: [number, number] }>;
  warnings: string[];
  limitations: string[];
}

const cancelled = () => new IntegrationError('execution_failed', 'audio_transcription_cancelled');
const checkAbort = (signal: AbortSignal) => {
  if (signal.aborted) throw cancelled();
};

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(cancelled()); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    promise.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}
const invalidTracks = () => new IntegrationError('execution_failed', 'invalid_transcription_provider_output');

type PitchCandidate = { pitch: number; confidence: number; rms: number };
const HZ_PER_BIN = AUDIO_SAMPLE_RATE / AUDIO_FFT_SIZE;

function estimatePitch(spectrum: AudioSpectrum, mono: Float32Array, center: number, threshold: number): PitchCandidate | undefined {
  const rms = spectrum.read(mono, center, threshold);
  if (rms <= threshold) return;
  const mag = spectrum.magnitudes;
  const first = Math.floor(110 / HZ_PER_BIN);
  const last = Math.ceil(1400 / HZ_PER_BIN);
  let totalPower = 0;
  for (let k = 1; k < mag.length; k++) totalPower += mag[k] ** 2;
  const localAmplitude = (bin: number) => {
    const k = Math.round(bin);
    return Math.max(mag[k - 1], mag[k], mag[k + 1]);
  };
  let best: { pitch: number; score: number; strength: number } | undefined;
  for (let k = first; k <= last; k++) {
    if (mag[k] <= mag[k - 1] || mag[k] <= mag[k + 1] || mag[k] ** 2 / totalPower < 0.028) continue;
    const left = Math.log(Math.max(1e-20, mag[k - 1]));
    const peak = Math.log(mag[k]);
    const right = Math.log(Math.max(1e-20, mag[k + 1]));
    const bin = k + 0.5 * (left - right) / (left - 2 * peak + right);
    const hz = bin * HZ_PER_BIN;
    if (hz < 110 - 0.5 || hz > 1400 + 0.5) continue;
    const second = localAmplitude(2 * bin);
    const third = localAmplitude(3 * bin);
    const score = mag[k] + 0.72 * second + 0.45 * third;
    const strength = (mag[k] ** 2 + second ** 2 + third ** 2) / totalPower;
    if (!best || score > best.score) best = { pitch: Math.round(69 + 12 * Math.log2(hz / 440)), score, strength };
  }
  if (!best || best.strength < 0.14) return;
  return { pitch: best.pitch, confidence: Math.min(1, best.strength * 1.55), rms };
}

async function traceMelody(input: TranscriptionInput, duration: number): Promise<TranscribedTrackData> {
  const { mono, bpm, reading, signal, beatGrid } = input;
  const track: TranscribedTrackData = { name: 'Melody', role: 'melody', channel: 2, program: 0, confidence: 0, notes: [] };
  const spectrum = new AudioSpectrum();
  const frames = Math.ceil(mono.length / AUDIO_HOP_SIZE);
  const mapBeat = normalizedBeatMapper(bpm, beatGrid);
  const threshold = Math.max(0.003, 0.08 * 10 ** (reading.facts.rms_dbfs / 20));
  let before: PitchCandidate | undefined;
  let center: PitchCandidate | undefined;
  let run: { pitch: number; start: number; frames: number; rms: number; confidence: number } | undefined;
  let totalConfidence = 0;
  let voicedFrames = 0;
  const fromFrame = (frame: number) => Math.min(duration, mapBeat(frame * AUDIO_HOP_SIZE / AUDIO_SAMPLE_RATE));

  const finish = (frame: number) => {
    if (!run) return;
    const start = fromFrame(run.start);
    const end = fromFrame(frame);
    if (run.frames >= 2 && end - start >= 0.01) {
      const velocity = Math.round(44 + 50 * Math.min(1, Math.sqrt(run.rms / run.frames)));
      const previous = track.notes.at(-1);
      if (previous?.pitch === run.pitch && Math.abs(previous.start + previous.length - start) < 1e-9) {
        previous.length = end - previous.start;
      } else {
        track.notes.push({ pitch: run.pitch, start, length: end - start, velocity });
      }
      totalConfidence += run.confidence;
      voicedFrames += run.frames;
    }
    run = undefined;
  };
  for (let frame = 0; frame <= frames; frame++) {
    if (frame % 512 === 0) {
      checkAbort(signal);
      await yieldLoop();
      checkAbort(signal);
    }
    const next = frame < frames ? estimatePitch(spectrum, mono, frame * AUDIO_HOP_SIZE, threshold) : undefined;
    // Leave unvoiced frames empty. Median-filter pitch only when all three neighbors are voiced.
    let pitch = center?.pitch;
    if (before && center && next) {
      pitch = Math.max(Math.min(before.pitch, center.pitch), Math.min(Math.max(before.pitch, center.pitch), next.pitch));
    }
    if (pitch !== run?.pitch) finish(frame - 1);
    if (center && pitch !== undefined) {
      run ??= { pitch, start: frame - 1, frames: 0, rms: 0, confidence: 0 };
      run.frames++;
      run.rms += center.rms;
      run.confidence += center.confidence;
    }
    before = center;
    center = next;
  }
  finish(frames);
  track.confidence = voicedFrames ? totalConfidence / voicedFrames : 0;
  return track;
}

function durationBeats(input: TranscriptionInput): number {
  const range = input.reading.analyzed_range_seconds;
  return normalizedBeatMapper(input.bpm, input.beatGrid)(range.end - range.start);
}

const PITCH_RANGES: Partial<Record<TranscriptionRole, readonly [number, number]>> = {
  bass: [23, 72], melody: [36, 96], lead: [36, 100], strings: [28, 105],
};

export function postProcessTranscriptionTracks(
  tracks: TranscribedTrackData[], input: TranscriptionInput, raw?: RawSeconds,
): TranscribedTrackData[] {
  const { bpm, beatGrid, reading } = input;
  const mapBeat = normalizedBeatMapper(bpm, beatGrid);
  const duration = durationBeats(input);
  const groove = reading.musical.groove;
  const swing = groove?.status === 'estimated' && groove.confidence >= 0.5
    ? Math.max(-0.12, Math.min(0.2, groove.swing_offset)) : 0;
  const phase = hasReliableBeatGrid(beatGrid) ? mapBeat(beatGrid.beats[0].seconds - beatGrid.originSeconds) : 0;
  const processed = tracks.map((track, trackIndex) => {
    const seconds = raw?.tracks[trackIndex];
    const times = new Map(track.notes.map((note, index) => [note, seconds?.notes[index]]));
    const notes = [...track.notes].sort((a, b) => a.start - b.start);
    const range = PITCH_RANGES[track.role];
    const result = notes.flatMap((note, index) => {
      const confidence = note.confidence ?? track.confidence;
      const end = note.start + note.length;
      const isolated = (notes[index - 1]?.start ?? -Infinity) < note.start - 0.20 &&
        (notes[index + 1]?.start ?? Infinity) > end + 0.20;
      const outOfRange = range && (note.pitch < range[0] || note.pitch > range[1]);
      if (isolated && note.velocity < 50 && ((confidence < 0.2 && note.length < 0.07) ||
          (outOfRange && confidence < 0.35 && note.length < 0.12))) return [];

      const time = times.get(note);
      const startBeat = mapBeat(time?.start_sec ?? note.start * 60 / bpm);
      const endBeat = mapBeat(time ? time.start_sec + time.duration_sec : end * 60 / bpm);
      let start = startBeat;
      // Move only near an established subdivision. Preserve the tail and short ornament timing.
      if (beatGrid?.source !== 'manual' && track.role !== 'drums' && !seconds?.pitch_bend?.length && !seconds?.cc?.length && input.source_mode !== 'solo_monophonic' && groove?.status === 'estimated' && groove.confidence >= 0.5 && endBeat - startBeat >= 0.10) {
        const relative = startBeat - phase;
        const beat = Math.floor(relative);
        const targets = [beat, beat + 0.25, beat + 0.5 + swing, beat + 0.75 + swing / 2, beat + 1];
        const target = targets.reduce((best, value) => Math.abs(value - relative) < Math.abs(best - relative) ? value : best);
        if (Math.abs(target - relative) <= 0.045) start += 0.2 * (target - relative);
      }
      start = Math.max(0, start);
      return [{ ...note, start, length: endBeat - start }];
    });
    const eventBeat = (time: number) => Math.max(0, Math.min(duration, mapBeat(time)));
    return { ...track, notes: result,
      ...(seconds?.pitch_bend ? { pitch_bend: seconds.pitch_bend.map(({ time_sec, ...event }) => ({ ...event, beat: eventBeat(time_sec) })) } : {}),
      ...(seconds?.cc ? { cc: seconds.cc.map(({ time_sec, ...event }) => ({ ...event, beat: eventBeat(time_sec) })) } : {}),
    };
  });
  return normalizeTracks(processed, duration);
}

function normalizeTracks(tracks: TranscribedTrackData[], duration: number): TranscribedTrackData[] {
  for (const track of tracks) {
    const candidates = track.notes
      .filter((note) => Number.isFinite(note.start) && Number.isFinite(note.length) && note.start >= 0 &&
        note.start < duration - 0.01 && Number.isInteger(note.pitch) && Number.isInteger(note.velocity))
      .map((note) => ({ ...note, length: Math.min(note.length, duration - note.start) }))
      .filter((note) => note.length >= 0.01)
      .sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    const normalized: TranscribedNote[] = [];
    const lastByPitch = new Map<number, number>();
    for (const note of candidates) {
      const previousIndex = lastByPitch.get(note.pitch);
      const previous = previousIndex === undefined ? undefined : normalized[previousIndex];
      if (!previous) {
        lastByPitch.set(note.pitch, normalized.length);
        normalized.push(note);
        continue;
      }
      const nextTick = Math.round(note.start * TPQ);
      const previousEndTick = Math.max(Math.round(previous.start * TPQ) + 1,
        Math.round((previous.start + Math.max(0.01, previous.length)) * TPQ));
      if (nextTick >= previousEndTick) {
        lastByPitch.set(note.pitch, normalized.length);
        normalized.push(note);
        continue;
      }
      const trimmedLength = Math.min(previous.length, note.start - previous.start - 1e-9);
      if (trimmedLength >= 0.01 && Math.round((previous.start + trimmedLength) * TPQ) <= nextTick) {
        previous.length = trimmedLength;
        lastByPitch.set(note.pitch, normalized.length);
        normalized.push(note);
      } else if (note.velocity > previous.velocity) {
        normalized[previousIndex!] = note;
      }
    }
    track.notes = normalized.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  }
  return tracks;
}

export class DeterministicDraftTranscriber implements AudioTranscriptionProvider {
  readonly id = 'deterministic_draft';
  readonly version = '1';
  readonly priority = 100;
  readonly tier = 'draft_chord_and_melody' as const;
  readonly timeoutMs = 30_000;
  readonly isolationLevel = 'in_process' as const;
  readonly supportedRoles = TRANSCRIPTION_ROLES;
  readonly defaultLimitations = ['Deterministic heuristic transcription; human audition is required.'];
  probe(): ProviderAvailability { return availability(this, true); }

  async transcribe(input: TranscriptionInput): Promise<TranscribedTrackData[]> {
    const { reading, bpm, meter, signal } = input;
    checkAbort(signal);
    const duration = durationBeats(input);
    const melody = await traceMelody(input, duration);
    const { bars = [], groove } = reading.musical;
    if (input.source_mode === 'solo_monophonic' || input.source_mode === 'solo_piano') {
      return normalizeTracks(melody.notes.length ? [melody] : [], duration);
    }
    const harmony: TranscribedTrackData = { name: 'Harmony', role: 'harmony', channel: 0, program: 0, confidence: 0, notes: [] };
    const bass: TranscribedTrackData = { name: 'Bass', role: 'bass', channel: 1, program: 33, confidence: 0, notes: [] };
    const drums: TranscribedTrackData = { name: 'Drums', role: 'drums', channel: 9, confidence: 0, notes: [] };
    let chordCount = 0;
    const origin = reading.analyzed_range_seconds.start;
    const mapBeat = normalizedBeatMapper(bpm, input.beatGrid);
    const fromSeconds = (seconds: number) => Math.max(0, Math.min(duration, mapBeat(seconds - origin)));
    const renderDrums = groove.status === 'estimated' && groove.percussive_strength >= 0.3;
    const drumStep = meter.denominator === 8 ? 0.5 : 1;
    const nominalBarBeats = meter.numerator * 4 / meter.denominator;
    for (const bar of bars) {
      const start = fromSeconds(bar.start_seconds);
      const end = fromSeconds(bar.end_seconds);
      const length = end - start;
      if (length < 0.01) continue;
      const chord = findAudioChord(bar.chord);
      if (chord) {
        for (const interval of chord.intervals) harmony.notes.push({ start, length, pitch: 60 + chord.root + interval, velocity: 68 });
        bass.notes.push({ start, length, pitch: 36 + chord.root, velocity: 76 });
        chordCount++;
        harmony.confidence += bar.confidence;
      }
      if (!renderDrums) continue;
      for (let step = 0; step < meter.numerator; step++) {
        const beat = start + step * drumStep * length / nominalBarBeats;
        const drumLength = Math.min(0.12, end - beat);
        if (drumLength < 0.01) continue;
        drums.notes.push({ start: beat, length: drumLength, pitch: 42, velocity: 56 });
        if (step === 0 || step === Math.floor(meter.numerator / 2)) {
          drums.notes.push({ start: beat, length: drumLength, pitch: step === 0 ? 36 : 38, velocity: 82 });
        }
      }
    }
    if (chordCount) harmony.confidence /= chordCount;
    bass.confidence = harmony.confidence;
    if (renderDrums) drums.confidence = groove.confidence;
    return normalizeTracks([harmony, bass, melody, drums].filter((track) => track.notes.length), duration);
  }
}

function availability(provider: AudioTranscriptionProvider, available: boolean, reason?: string, install_hint?: string): ProviderAvailability {
  return { id: provider.id, version: provider.version, priority: provider.priority ?? 0, tier: provider.tier ?? 'draft_chord_and_melody',
    available, isolation_level: provider.isolationLevel ?? 'in_process', supported_roles: [...(provider.supportedRoles ?? TRANSCRIPTION_ROLES)],
    limitations: [...(provider.defaultLimitations ?? [])], ...(reason ? { reason } : {}), ...(install_hint ? { install_hint } : {}) };
}

function validateTracks(tracks: TranscribedTrackData[], duration: number, allowOverlaps = false) {
  if (!Array.isArray(tracks) || tracks.length > 16 || !Number.isFinite(duration) || duration <= 0) throw invalidTracks();
  const channels = new Set<number>();
  let noteCount = 0;
  const integerIn = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
  for (const track of tracks) {
    if (!track || typeof track.name !== 'string' || !track.name.trim() || Buffer.byteLength(track.name) > 128 ||
        (track.stem_name !== undefined && (typeof track.stem_name !== 'string' || !track.stem_name.trim() || Buffer.byteLength(track.stem_name) > 128)) ||
        !TRANSCRIPTION_ROLES.includes(track.role) || !integerIn(track.channel, 0, 15) || channels.has(track.channel) ||
        (track.channel === 9) !== (track.role === 'drums') ||
        (track.program !== undefined && !integerIn(track.program, 0, 127)) ||
        !Number.isFinite(track.confidence) || track.confidence < 0 || track.confidence > 1 ||
        !Array.isArray(track.notes)) throw invalidTracks();
    channels.add(track.channel);
    noteCount += track.notes.length;
    if (noteCount > MAX_NOTES) throw new IntegrationError('execution_failed', 'transcription_note_limit_exceeded');
    for (const note of track.notes) {
      if (!note || !Number.isFinite(note.start) || note.start < 0 || !Number.isFinite(note.length) || note.length <= 0 ||
          note.start + Math.max(0.01, note.length) > duration + 1e-8 ||
          (note.confidence !== undefined && (!Number.isFinite(note.confidence) || note.confidence < 0 || note.confidence > 1)) ||
          !integerIn(note.pitch, 0, 127) || !integerIn(note.velocity, 1, 127)) {
        throw invalidTracks();
      }
    }
    if (allowOverlaps) continue;
    const pitchEnd = new Map<number, number>();
    for (const note of [...track.notes].sort((a, b) => a.start - b.start)) {
      const tick = Math.round(note.start * TPQ);
      if (tick < (pitchEnd.get(note.pitch) ?? 0)) throw invalidTracks();
      pitchEnd.set(note.pitch, Math.max(tick + 1, Math.round((note.start + Math.max(0.01, note.length)) * TPQ)));
    }
  }
}

async function runProvider<T>(task: (signal: AbortSignal) => T | Promise<T>, signal: AbortSignal, timeoutMs: number, waitForCleanup = false): Promise<T> {
  checkAbort(signal);
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, deadline]);
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.aborted ? cancelled() : new IntegrationError('execution_failed', 'transcription_provider_timeout'));
    combined.addEventListener('abort', abort, { once: true });
  });
  const work = Promise.resolve().then(() => task(combined));
  try {
    return await Promise.race([work, interrupted]);
  } catch (error) {
    if (combined.aborted) {
      // A provider must settle after cancellation; AMT providers settle only after their
      // registered process group exits and their exclusive temporary directory is removed.
      const settled = work.catch(() => undefined);
      if (waitForCleanup) await settled;
      else await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    }
    throw error;
  } finally {
    combined.removeEventListener('abort', abort);
  }
}

export class TranscriptionRegistry {
  private readonly providers = new Map<string, AudioTranscriptionProvider>();
  private availabilityCache?: { key: string; expires: number; values: ProviderAvailability[] };
  private probeFlight?: { key: string; promise: Promise<ProviderAvailability[]> };
  private readonly inferenceFlights = new Map<string, { controller: AbortController; subscribers: number; work: Promise<TranscriptionTracks> }>();
  private readonly providerTails = new Map<string, Promise<void>>();

  constructor(extraProviders: AudioTranscriptionProvider[] = [], options: { includeBuiltinAmt?: boolean } = {}) {
    this.register(new DeterministicDraftTranscriber());
    if (options.includeBuiltinAmt !== false) {
      for (const provider of createAmtProviders(new SubprocessGroupRegistry())) this.register(provider);
    }
    for (const provider of extraProviders) this.register(provider);
  }

  register(provider: AudioTranscriptionProvider): void {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(provider.id) || provider.id === 'auto' || this.providers.has(provider.id)) {
      throw new IntegrationError('invalid_input', 'invalid_transcription_provider_id');
    }
    this.providers.set(provider.id, provider);
    this.availabilityCache = undefined;
  }

  private configKey(): string {
    const modelDir = process.env.HME_AMT_MODEL_DIR;
    let manifest = '';
    if (modelDir) {
      try {
        const st = requireStatSync(modelDir);
        manifest = `${st.dev}:${st.ino}:${st.mtimeMs}`;
      } catch { /* Missing model directory is part of the identity. */ }
    }
    return JSON.stringify([process.env.HME_AMT_PYTHON ?? '', modelDir ?? '', manifest, process.env.HME_AMT_DEVICE, process.env.HME_AMT_CACHE_DIR, process.env.HME_AMT_TIMEOUT_MS]);
  }

  async listProviders(signal: AbortSignal, options: { forceRefresh?: boolean } = {}): Promise<ProviderAvailability[]> {
    checkAbort(signal);
    const key = this.configKey();
    if (!options.forceRefresh && this.availabilityCache?.key === key && this.availabilityCache.expires > Date.now()) {
      return this.availabilityCache.values.map((value) => structuredClone(value));
    }
    const waitForFlight = (promise: Promise<ProviderAvailability[]>) =>
      waitFor(promise, signal).then((values) => values.map((value) => structuredClone(value)));
    if (!options.forceRefresh && this.probeFlight?.key === key) return waitForFlight(this.probeFlight.promise);
    const probeController = new AbortController();
    const promise = (async () => {
      const values = await Promise.all([...this.providers.values()].map(async (provider) => {
        const probe = provider.probe ?? (async (scoped: AbortSignal) => availability(provider,
          provider.isAvailable ? await provider.isAvailable(scoped) : false));
        if (provider.id === 'deterministic_draft') return probe.call(provider, probeController.signal);
        try {
          const result = await runProvider((scoped) => probe.call(provider, scoped), probeController.signal, 8_000);
          return {
            id: provider.id, version: provider.version, priority: provider.priority ?? 0,
            tier: provider.tier ?? 'draft_chord_and_melody', available: result.available === true,
            isolation_level: provider.isolationLevel ?? 'in_process',
            supported_roles: [...(provider.supportedRoles ?? TRANSCRIPTION_ROLES)],
            limitations: (Array.isArray(result.limitations) ? result.limitations : provider.defaultLimitations ?? [])
              .filter((item): item is string => typeof item === 'string').map((item) => item.replace(/[\r\n]/g, ' ').slice(0, 160)),
            ...(result.device && ['cpu', 'cuda', 'unknown'].includes(result.device) ? { device: result.device } : {}),
            ...(result.reason ? { reason: String(result.reason).replace(/[\r\n/\\]/g, ' ').slice(0, 80) } : {}),
            ...(result.install_hint ? { install_hint: String(result.install_hint).replace(/[\r\n/\\]/g, ' ').slice(0, 120) } : {}),
          } satisfies ProviderAvailability;
        }
        catch (error) {
          checkAbort(probeController.signal);
          return availability(provider, false, error instanceof IntegrationError ? error.code : 'provider_probe_failed', 'configure_provider_and_local_model_weights');
        }
      }));
      values.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
      this.availabilityCache = { key, expires: Date.now() + 30_000, values };
      return values;
    })();
    this.probeFlight = { key, promise };
    try { return await waitForFlight(promise); }
    finally { if (this.probeFlight?.promise === promise) this.probeFlight = undefined; }
  }

  async transcribe(
    audio: IngestedAudio, reading: AudioReadingReport,
    options: { provider?: string; source_mode?: SourceMode; bpm_hint?: number; bpm_override?: number; signal: AbortSignal; beatGrid?: BeatGrid; snapshot?: AuthorizedAudioSnapshot; decoder?: AudioDecodeProcessRegistry; includeWeightVersions?: boolean; measureStems?: boolean },
  ): Promise<{ report: AudioTranscriptionReport; midi: Buffer; tracks: TranscribedTrackData[]; sourceBeatGrid?: BeatGrid }> {
    const { signal } = options;
    checkAbort(signal);
    const requested = options.provider ?? 'auto';
    const sourceMode = options.source_mode ?? 'full_mix';
    const supportsMode = (id: string) => this.providers.get(id)?.sourceModes?.includes(sourceMode) ?? true;
    const providerDetails = await this.listProviders(signal);
    const demucsFailure = providerDetails.find((detail) => detail.id === 'demucs_basic_pitch' && !detail.available)?.reason;
    if (((requested === 'auto' && supportsMode('demucs_basic_pitch')) || requested === 'demucs_basic_pitch') &&
        (demucsFailure === 'amt_model_weight_identity_mismatch' || demucsFailure === 'amt_model_weight_hash_mismatch')) {
      throw new IntegrationError('precondition', demucsFailure);
    }
    const providers = providerDetails.filter((detail) => detail.available).map((detail) => detail.id);
    const selected = requested === 'auto'
      ? providerDetails.find((detail) => detail.available && supportsMode(detail.id))
      : providerDetails.find((detail) => detail.id === requested && detail.available);
    const id = selected?.id ?? '';
    const fallbackReason = requested === 'auto' && id === 'deterministic_draft'
      ? providerDetails.filter((detail) => detail.id !== 'deterministic_draft' && supportsMode(detail.id)).map((detail) => `${detail.id}:${detail.reason ?? 'unavailable'}`).join(', ') || undefined
      : undefined;
    const provider = id ? this.providers.get(id) : undefined;
    if (!provider) throw new IntegrationError('precondition', 'transcription_provider_unavailable', false, 'install_or_configure_the_requested_local_provider');
    const { tempo, meter: detectedMeter } = reading.musical;
    const { snapshot, decoder, beatGrid } = options;
    const manual = beatGrid?.source === 'manual' ? beatGrid : undefined;
    const bpm = manual ? 60 / manual.secondsPerBeatBefore
      : options.bpm_override ?? (tempo.status === 'estimated' ? tempo.bpm : options.bpm_hint ?? 120);
    let meter = detectedMeter.status === 'estimated'
      ? { numerator: detectedMeter.numerator, denominator: detectedMeter.denominator }
      : { numerator: 4, denominator: 4 };
    const { start, end } = reading.analyzed_range_seconds;
    if (provider.isolationLevel === 'venv_offline_env' && end - start > AMT_MAX_STEREO_SECONDS + 1e-8) {
      throw new IntegrationError('precondition', 'amt_audio_resource_limit_exceeded', false, 'select_a_range_of_300_seconds_or_less');
    }
    const input: TranscriptionInput = { mono: audio.mono, sampleRate: AUDIO_SAMPLE_RATE, reading, bpm, meter, signal, beatGrid, measureStems: options.measureStems,
      source_mode: options.source_mode ?? (id === 'basic_pitch_onnx' ? 'solo_piano' : sourceMode) };
    const measureMix = options.measureStems && input.source_mode !== 'full_mix';
    const stereoRequested = (id === 'demucs_basic_pitch' || measureMix) && snapshot && decoder;
    const run = (owner: AbortSignal) => runProvider(async (scoped) => {
      const previous = provider.maxConcurrency ? this.providerTails.get(id) ?? Promise.resolve() : undefined;
      let release: (() => void) | undefined;
      if (previous) {
        let finish!: () => void;
        const slot = new Promise<void>((resolve) => { finish = resolve; });
        release = finish;
        const queued = previous.then(() => slot);
        this.providerTails.set(id, queued);
        void queued.then(() => { if (this.providerTails.get(id) === queued) this.providerTails.delete(id); });
      }
      try {
        if (previous) await waitFor(previous, scoped);
        checkAbort(scoped);
        const stereo = stereoRequested
          ? await decodeAmtStereo(snapshot, decoder, { startSeconds: start, endSeconds: end, signal: scoped })
          : undefined;
        const tracks = await provider.transcribe({ ...input, signal: scoped, stereo: id === 'demucs_basic_pitch' ? stereo : undefined });
        if (Array.isArray(tracks) && measureMix && !Object.keys(tracks.stem_signals ?? {}).length) {
          checkAbort(scoped);
          tracks.stem_signals = { mix: measureMixSignal({ ...input, stereo }, end - start) };
        }
        return tracks;
      } finally {
        release?.();
      }
    }, owner, provider.timeoutMs ?? 30_000, provider.isolationLevel === 'venv_offline_env');
    let tracks: TranscriptionTracks;
    if (provider.isolationLevel === 'venv_offline_env') {
      const key = JSON.stringify([id, provider.version, this.configKey(), reading.sha256, start, end, bpm, meter,
        input.source_mode, Boolean(stereoRequested), Boolean(input.measureStems)]);
      let flight = this.inferenceFlights.get(key);
      if (!flight) {
        const controller = new AbortController();
        const work = run(controller.signal);
        flight = { controller, subscribers: 0, work };
        const active = flight;
        this.inferenceFlights.set(key, active);
        const clear = () => { if (this.inferenceFlights.get(key) === active) this.inferenceFlights.delete(key); };
        void work.then(clear, clear);
      }
      flight.subscribers++;
      try {
        tracks = structuredClone(await waitFor(flight.work, signal));
      } finally {
        if (--flight.subscribers === 0 && signal.aborted) {
          if (this.inferenceFlights.get(key) === flight) this.inferenceFlights.delete(key);
          flight.controller.abort();
          await flight.work.catch(() => undefined);
        }
      }
    } else tracks = await run(signal);
    if (!Array.isArray(tracks)) throw invalidTracks();
    const tracksMetadata = tracks;
    const stemRms = tracks.stem_rms_db;
    const loadedWeights = tracks.loaded_weights;
    if (!tracks.raw_seconds) {
      validateTracks(tracks, provider.id === 'deterministic_draft' ? durationBeats(input) : (end - start) * bpm / 60, true);
    }
    const elapsedSeconds = normalizedSecondsMapper(bpm, provider.id === 'deterministic_draft' ? beatGrid : undefined);
    const toSeconds = (beat: number) => Math.max(0, elapsedSeconds(beat));
    const rawSeconds = tracks.raw_seconds ?? {
      mapping_version: timeMappingVersion, beats_sec: [], downbeats_sec: [], beat_source: 'unavailable' as const,
      tracks: tracks.map(({ notes, pitch_bend, cc, ...track }) => ({
        ...track,
        notes: notes.map(({ start, length, ...note }) => ({ ...note, start_sec: toSeconds(start), duration_sec: toSeconds(start + length) - toSeconds(start) })),
        ...(pitch_bend ? { pitch_bend: pitch_bend.map(({ beat, ...event }) => ({ ...event, time_sec: toSeconds(beat) })) } : {}),
        ...(cc ? { cc: cc.map(({ beat, ...event }) => ({ ...event, time_sec: toSeconds(beat) })) } : {}),
      })),
    };
    if (stemRms !== undefined && (typeof stemRms !== 'object' || stemRms === null || Array.isArray(stemRms) ||
        Object.values(stemRms).some((value) => !Number.isFinite(value) || value < -120 || value > 12))) throw invalidTracks();
    checkAbort(signal);
    if (!manual && (detectedMeter.status === 'unknown' ||
        (detectedMeter.source === 'inferred' && meter.numerator === 4 && meter.denominator === 4))) {
      meter = trackedDupleMeter(rawSeconds) ?? meter;
    }
    const sourceBeatGrid = manual ?? gridFromTrackedBeats(rawSeconds, start, bpm, meter) ?? beatGrid;
    const mappedInput = { ...input, beatGrid: sourceBeatGrid };
    if (provider.id !== 'deterministic_draft') {
      tracks = postProcessTranscriptionTracks(tracks, mappedInput, rawSeconds);
    }
    validateTracks(tracks, durationBeats(mappedInput));
    const nonEmptyTracks = tracks.filter((track) => track.notes.length > 0);
    const midi = encodeMidiBuffer({ bpm, ...meter, ticks_per_quarter: TPQ, tracks: nonEmptyTracks.map((track) => ({
      ...track,
      notes: track.notes.map(({ pitch, start, length, velocity }) => ({ pitch, start, length, velocity })),
    })) });
    if (midi.length > MAX_TRANSCRIPTION_MIDI_BYTES) throw new IntegrationError('execution_failed', 'transcription_midi_size_limit_exceeded');
    const harmonicTracks = input.source_mode === 'solo_piano' && provider.id !== 'deterministic_draft'
      ? rawSeconds.tracks.map((track) => ({ ...track, stem_name: 'piano' })) : rawSeconds.tracks;
    const harmonicEvidence = analyzeHarmonicStems(harmonicTracks,
      !manual && rawSeconds.beats_sec.length >= 2 ? rawSeconds.beats_sec.map(({ time_sec }) => time_sec)
        : hasReliableBeatGrid(sourceBeatGrid) ? sourceBeatGrid.beats.map(({ seconds }) => seconds - start) : [], end - start);
    const warnings = [...reading.musical.low_confidence_warnings];
    if (!nonEmptyTracks.length) warnings.push('no_transcribable_notes');
    return {
      midi, tracks: nonEmptyTracks, sourceBeatGrid,
      report: {
        report_kind: 'audio_transcription', schema_version: 1, transcription_tier: provider.tier ?? 'draft_chord_and_melody',
        provider: id, provider_version: provider.version, available_providers: providers,
        ...(stemRms && Object.keys(stemRms).length ? { stem_rms_db: stemRms } : {}),
        stem_signals: tracksMetadata.stem_signals, stem_cache_key: tracksMetadata.stem_cache_key, amt_device: tracksMetadata.amt_device,
        source_mode: input.source_mode, raw_seconds: rawSeconds,
        ...(harmonicEvidence ? { harmonic_evidence: harmonicEvidence } : {}),
        ...(loadedWeights ? { loaded_weights: loadedWeights } : {}),
        ...(options.includeWeightVersions ? { weight_versions: loadedWeights ?? await provider.weightVersions?.(signal) ?? {} } : {}),
        upgraded_from_draft: provider.tier !== undefined && provider.tier !== 'draft_chord_and_melody', ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
        provider_details: providerDetails, human_audition_required: true,
        sha256: reading.sha256, audio_id: reading.audio_id, reading_key: reading.reading_key, source_ref: reading.source_ref,
        analyzed_range_seconds: reading.analyzed_range_seconds, truncated: reading.truncated,
        bpm, meter, time_unit: 'quarter_note_beats', time_origin: 'analyzed_range_start',
        midi_sha256: createHash('sha256').update(midi).digest('hex'), midi_bytes: midi.length,
        tracks: nonEmptyTracks.map(({ name, stem_name, transcription_source, role, channel, program, notes, confidence }) => {
          const pitches = notes.map((note) => note.pitch);
          return { name, ...(stem_name ? { stem_name } : {}), ...(transcription_source ? { transcription_source } : {}), role, channel,
            ...(program !== undefined ? { program } : {}), confidence: Number(confidence.toFixed(4)), note_count: notes.length,
            pitch_range: [Math.min(...pitches), Math.max(...pitches)] };
        }),
        warnings, limitations: [
          ...(provider.id === 'deterministic_draft' ? [
            'Melody follows a single dominant pitch (110–1400 Hz); polyphony, quiet passages and octave ambiguities may be missed.',
            'Harmony, bass and drums are synthesized from inferred harmony and rhythmic evidence.',
          ] : selected?.limitations ?? []),
          manual ? 'The MIDI uses the calibrated tempo and meter relative to the analyzed segment.'
            : 'The MIDI uses one tempo, one meter and an approximate beat grid relative to the analyzed segment.',
          ...(reading.musical.bars_omitted_count ? ['The reading capped accompaniment evidence at 256 bars.'] : []),
        ],
      },
    };
  }
}
