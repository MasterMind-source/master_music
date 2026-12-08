import { createHash } from 'node:crypto';
import { statSync as requireStatSync } from 'node:fs';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { AUDIO_SAMPLE_RATE, type IngestedAudio } from './audio-ingest.js';
import { AUDIO_FFT_SIZE, AUDIO_HOP_SIZE, AudioSpectrum, findAudioChord, type AudioReadingReport } from './audio-reader.js';
import { IntegrationError } from './contracts.js';
import { encodeMidiBuffer } from './midi-io.js';
import { createAmtProviders } from './amt-providers.js';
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
}

export interface TranscribedTrackData {
  name: string;
  role: TranscriptionRole;
  channel: number;
  program?: number;
  confidence: number;
  notes: TranscribedNote[];
}

export interface TranscriptionInput {
  readonly mono: Float32Array;
  readonly sampleRate: typeof AUDIO_SAMPLE_RATE;
  readonly reading: AudioReadingReport;
  readonly bpm: number;
  readonly meter: { numerator: number; denominator: number };
  readonly signal: AbortSignal;
}

export interface AudioTranscriptionProvider {
  readonly id: string;
  readonly version: string;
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
  transcribe(input: TranscriptionInput): Promise<TranscribedTrackData[]>;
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
  tracks: Array<Omit<TranscribedTrackData, 'notes' | 'program'> & { note_count: number; pitch_range: [number, number] }>;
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
  const { mono, bpm, reading, signal } = input;
  const track: TranscribedTrackData = { name: 'Melody', role: 'melody', channel: 2, program: 0, confidence: 0, notes: [] };
  const spectrum = new AudioSpectrum();
  const frames = Math.ceil(mono.length / AUDIO_HOP_SIZE);
  const frameBeats = AUDIO_HOP_SIZE / AUDIO_SAMPLE_RATE * bpm / 60;
  const grid = reading.musical.tempo.status === 'estimated' ? 0.25 : 0.5;
  const threshold = Math.max(0.003, 0.08 * 10 ** (reading.facts.rms_dbfs / 20));
  let before: PitchCandidate | undefined;
  let center: PitchCandidate | undefined;
  let run: { pitch: number; start: number; frames: number; rms: number; confidence: number } | undefined;
  let totalConfidence = 0;
  let voicedFrames = 0;
  const quantize = (beats: number) => Math.min(duration, Math.round(beats / grid) * grid);

  const finish = (frame: number) => {
    if (!run) return;
    const start = quantize(run.start * frameBeats);
    const end = quantize(frame * frameBeats);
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
  return (range.end - range.start) * input.bpm / 60;
}

function normalizeDraftTracks(tracks: TranscribedTrackData[], duration: number): TranscribedTrackData[] {
  for (const track of tracks) {
    const candidates = track.notes
      .filter((note) => Number.isFinite(note.start) && Number.isFinite(note.length) && note.start >= 0 &&
        note.start < duration - 0.01 && Number.isInteger(note.pitch) && Number.isInteger(note.velocity))
      .map((note) => ({ ...note, length: Math.min(note.length, duration - note.start) }))
      .filter((note) => note.length >= 0.01)
      .sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    const normalized: TranscribedNote[] = [];
    for (const note of candidates) {
      let previousIndex = normalized.length - 1;
      while (previousIndex >= 0 && normalized[previousIndex]!.pitch !== note.pitch) previousIndex--;
      const previous = normalized[previousIndex];
      if (!previous) {
        normalized.push(note);
        continue;
      }
      const nextTick = Math.round(note.start * TPQ);
      const previousEndTick = Math.max(Math.round(previous.start * TPQ) + 1,
        Math.round((previous.start + Math.max(0.01, previous.length)) * TPQ));
      if (nextTick >= previousEndTick) {
        normalized.push(note);
        continue;
      }
      const trimmedLength = Math.min(previous.length, note.start - previous.start - 1e-9);
      if (trimmedLength >= 0.01 && Math.round((previous.start + trimmedLength) * TPQ) <= nextTick) {
        previous.length = trimmedLength;
        normalized.push(note);
      } else if (note.velocity > previous.velocity) {
        normalized[previousIndex] = note;
      }
    }
    track.notes = normalized;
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
    const harmony: TranscribedTrackData = { name: 'Harmony', role: 'harmony', channel: 0, program: 0, confidence: 0, notes: [] };
    const bass: TranscribedTrackData = { name: 'Bass', role: 'bass', channel: 1, program: 33, confidence: 0, notes: [] };
    const drums: TranscribedTrackData = { name: 'Drums', role: 'drums', channel: 9, confidence: 0, notes: [] };
    let chordCount = 0;
    const origin = reading.analyzed_range_seconds.start;
    const fromSeconds = (seconds: number) => Math.max(0, Math.min(duration, (seconds - origin) * bpm / 60));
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
    return normalizeDraftTracks([harmony, bass, melody, drums].filter((track) => track.notes.length), duration);
  }
}

function availability(provider: AudioTranscriptionProvider, available: boolean, reason?: string, install_hint?: string): ProviderAvailability {
  return { id: provider.id, version: provider.version, priority: provider.priority ?? 0, tier: provider.tier ?? 'draft_chord_and_melody',
    available, isolation_level: provider.isolationLevel ?? 'in_process', supported_roles: [...(provider.supportedRoles ?? TRANSCRIPTION_ROLES)],
    limitations: [...(provider.defaultLimitations ?? [])], ...(reason ? { reason } : {}), ...(install_hint ? { install_hint } : {}) };
}

function canonicalTrackName(role: TranscriptionRole): string {
  return ({ melody: 'Melody', lead: 'Lead', harmony: 'Harmony', bass: 'Bass', drums: 'Drums', strings: 'Strings' })[role];
}

function validateTracks(tracks: TranscribedTrackData[], duration: number) {
  if (!Array.isArray(tracks) || tracks.length > 16 || !Number.isFinite(duration) || duration <= 0) throw invalidTracks();
  const channels = new Set<number>();
  let noteCount = 0;
  const integerIn = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
  for (const track of tracks) {
    if (!track || typeof track.name !== 'string' || !track.name.trim() || Buffer.byteLength(track.name) > 128 ||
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
          !integerIn(note.pitch, 0, 127) || !integerIn(note.velocity, 1, 127)) {
        throw invalidTracks();
      }
    }
    const pitchEnd = new Map<number, number>();
    for (const note of [...track.notes].sort((a, b) => a.start - b.start)) {
      const tick = Math.round(note.start * TPQ);
      if (tick < (pitchEnd.get(note.pitch) ?? 0)) throw invalidTracks();
      pitchEnd.set(note.pitch, Math.max(tick + 1, Math.round((note.start + Math.max(0.01, note.length)) * TPQ)));
    }
  }
}

async function runProvider<T>(task: (signal: AbortSignal) => T | Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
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
      await Promise.race([work.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))]);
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
      try { const st = (globalThis as any).process ? requireStatSync(`${modelDir}/amt_manifest.json`) : undefined;
        if (st) manifest = `${st.mtimeMs}:${st.size}`; } catch { /* Missing manifest is part of the identity. */ }
    }
    return JSON.stringify([process.env.HME_AMT_PYTHON ?? '', modelDir ?? '', manifest]);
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
    options: { provider?: string; bpm_hint?: number; signal: AbortSignal },
  ): Promise<{ report: AudioTranscriptionReport; midi: Buffer }> {
    const { signal } = options;
    checkAbort(signal);
    const requested = options.provider ?? 'auto';
    const providerDetails = await this.listProviders(signal);
    const providers = providerDetails.filter((detail) => detail.available).map((detail) => detail.id);
    const selected = requested === 'auto'
      ? providerDetails.find((detail) => detail.available)
      : providerDetails.find((detail) => detail.id === requested && detail.available);
    const id = selected?.id ?? '';
    const fallbackReason = requested === 'auto' && id === 'deterministic_draft'
      ? providerDetails.filter((detail) => detail.id !== 'deterministic_draft').map((detail) => `${detail.id}:${detail.reason ?? 'unavailable'}`).join(', ') || undefined
      : undefined;
    const provider = id ? this.providers.get(id) : undefined;
    if (!provider) throw new IntegrationError('precondition', 'transcription_provider_unavailable', false, 'install_or_configure_the_requested_local_provider');
    const { tempo, meter: detectedMeter } = reading.musical;
    const bpm = tempo.status === 'estimated' ? tempo.bpm : options.bpm_hint ?? 120;
    const meter = detectedMeter.status === 'estimated'
      ? { numerator: detectedMeter.numerator, denominator: detectedMeter.denominator }
      : { numerator: 4, denominator: 4 };
    const input: TranscriptionInput = { mono: audio.mono, sampleRate: AUDIO_SAMPLE_RATE, reading, bpm, meter, signal };
    const run = () => runProvider((scoped) => provider.transcribe({ ...input, signal: scoped }), signal, provider.timeoutMs ?? 30_000);
    let tracks: TranscribedTrackData[];
    if (provider.maxConcurrency && provider.maxConcurrency > 0) {
      const previous = this.providerTails.get(provider.id) ?? Promise.resolve();
      let release!: () => void;
      const tail = new Promise<void>((resolve) => { release = resolve; });
      const queued = previous.then(() => tail);
      this.providerTails.set(provider.id, queued);
      try {
        await waitFor(previous, signal);
        tracks = await run();
      } finally {
        release();
        // A cancelled request may release its turn while the previous task still owns the slot.
        void queued.then(() => {
          if (this.providerTails.get(provider.id) === queued) this.providerTails.delete(provider.id);
        });
      }
    } else tracks = await run();
    checkAbort(signal);
    validateTracks(tracks, durationBeats(input));
    const nonEmptyTracks = tracks.filter((track) => track.notes.length > 0);
    const midi = encodeMidiBuffer({ bpm, ...meter, ticks_per_quarter: TPQ, tracks: nonEmptyTracks.map((track) => ({
      ...track,
      name: canonicalTrackName(track.role),
      channel: track.role === 'drums' ? 9 : track.channel,
      notes: track.notes.map(({ pitch, start, length, velocity }) => ({ pitch, start, length, velocity })),
    })) });
    if (midi.length > MAX_TRANSCRIPTION_MIDI_BYTES) throw new IntegrationError('execution_failed', 'transcription_midi_size_limit_exceeded');
    const warnings = [...reading.musical.low_confidence_warnings];
    if (!nonEmptyTracks.length) warnings.push('no_transcribable_notes');
    return {
      midi,
      report: {
        report_kind: 'audio_transcription', schema_version: 1, transcription_tier: provider.tier ?? 'draft_chord_and_melody',
        provider: id, provider_version: provider.version, available_providers: providers,
        upgraded_from_draft: provider.tier !== undefined && provider.tier !== 'draft_chord_and_melody', ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
        provider_details: providerDetails, human_audition_required: true,
        sha256: reading.sha256, audio_id: reading.audio_id, reading_key: reading.reading_key, source_ref: reading.source_ref,
        analyzed_range_seconds: reading.analyzed_range_seconds, truncated: reading.truncated,
        bpm, meter, time_unit: 'quarter_note_beats', time_origin: 'analyzed_range_start',
        midi_sha256: createHash('sha256').update(midi).digest('hex'), midi_bytes: midi.length,
        tracks: nonEmptyTracks.map(({ role, channel, notes, confidence }) => {
          const pitches = notes.map((note) => note.pitch);
          return { name: canonicalTrackName(role), role, channel: role === 'drums' ? 9 : channel, confidence: Number(confidence.toFixed(4)), note_count: notes.length,
            pitch_range: [Math.min(...pitches), Math.max(...pitches)] };
        }),
        warnings, limitations: [
          'Melody follows a single dominant pitch (110–1400 Hz); polyphony, quiet passages and octave ambiguities may be missed.',
          'Harmony, bass and drums are synthesized from inferred harmony and rhythmic evidence.',
          'The MIDI uses one tempo, one meter and an approximate beat grid relative to the analyzed segment.',
          ...(reading.musical.bars_omitted_count ? ['The reading capped accompaniment evidence at 256 bars.'] : []),
        ],
      },
    };
  }
}
