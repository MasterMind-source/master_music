import { extractMidiReference, midiSkillDraft } from '../core/midi-reference.js';
import { calibrateSmf } from '../core/midi-io.js';
import { planMidiImport } from '../core/midi-import.js';
import { matchImportReceipt, ReferenceImportReceipts, referenceImportDigest, referenceImportTrackDigest, referenceImportTimelineDigest, type ReferenceImportPlan } from '../core/reference-import-receipts.js';
import { isAudioReference, ReferenceBundleLibrary, exportReferenceFactSkillDraft } from '../core/reference-bundle.js';
import { hasReferenceHarmonyEvidence } from '../core/reference-facts.js';
import { suggestInstallablePacks, suggestReferencePacks, type ReferencePackMetadata } from '../core/reference-palette.js';
import { loadOpenSoundIndex } from '../core/open-sound-index.js';
import type { SoundCapabilityIndex } from '../core/sound-capabilities.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { EngineAdapter } from '../core/engine-adapter.js';
import { selectSound } from '../core/sound-resolution.js';
import { IntegrationError, type ControlChange, type Note, type TrackSummary } from '../core/contracts.js';
import type { Sandbox } from '../core/sandbox.js';
import { planTranscriptionImport } from '../core/transcription-timeline.js';
import { validateTimeline, barsToBeats } from '../core/time.js';
import { analyzeWavBuffer, inferRoleFromTrack } from '../core/analysis.js';
import { listAvailableSeams } from '../core/arrangement-seams.js';
import {
  ArrangementSpec, compileArrangementSpec, compileGenericSeamArranger, GENERIC_SEAM_ARRANGER_ID, renderGenericSeamSection, resolveSectionRealizer,
} from '../core/arrangement-spec.js';
import { authorizedMixPlan, type MixPermissions, cabinetEqForPreset } from '../core/soundbox-mix.js';
import { recipeSkeletonSchema, resolveRecipeSection, type StyleRecipe } from '../core/style-recipe.js';
import { swingGridBeat } from '../core/arrangement-seam-core.js';
import { ParsedMidi, parseMidiBuffer } from '../core/midi-io.js';
import {
  cloneStyleRoles,
  StyleBlueprint,
  StyleLibrary,
  StyleProfile,
  extractStyleProfileFromMidi,
  extractStyleProfileFromParsedMidis,
  generateStyleBlueprint,
} from '../core/style-engine.js';
import {
  FormLibrary,
  FormProfile,
  resolveHarmonySlot,
  learnFormFromMidiBuffers,
  learnFormFromParsedMidis,
} from '../core/form-engine.js';
import { copySectionEvents, generateTransitionEvents, mergeTransitionNotes, OverhangPolicy, parseChordSymbol, TransitionPrimitiveKind } from '../core/music-transforms.js';
import { CheckpointStore, type RearrangementCheckpoint } from '../core/checkpoints.js';
import { ArrangementRecipe, ArrangerDescriptor, ArrangerRegistry, rearrangeSectionHarmony, sustainedMelody } from '../core/arranger-engine.js';
import { ArrangerLibrary } from '../core/arranger-library.js';
import type { ArrangerPatternSpec } from '../core/arranger-pattern-spec.js';
import { ACCOMPANIMENT_ROLES, matchesArrangerFilter, quarterBeatsPerBar, supportsMeter } from '../core/arranger-pattern-spec.js';
import { extractArrangerPatternFromMidi, extractArrangerPatternFromParsedMidis } from '../core/arranger-learner.js';
import { note, type ReferenceTrackImport } from './tool-schemas.ts';

type SoundBinding = NonNullable<TrackSummary['sound_binding']>;

// Zero-based General MIDI programs for the Engine's built-in preset IDs.
const GM_PRESET_PROGRAMS = new Map(Object.entries({
  'gm.piano': 0, 'gm.bright_piano': 1, 'gm.electric_piano': 4, 'gm.harpsichord': 6, 'gm.drawbar_organ': 16,
  'gm.nylon_guitar': 24, 'gm.steel_guitar': 25, 'gm.clean_electric_guitar': 27, 'gm.overdriven_guitar': 29,
  'gm.acoustic_bass': 32, 'gm.electric_bass_finger': 33, 'gm.electric_bass_pick': 34, 'gm.synth_bass': 38,
  'gm.violin': 40, 'gm.cello': 42, 'gm.pizzicato_strings': 45, 'gm.string_ensemble': 48, 'gm.slow_strings': 49,
  'gm.trumpet': 56, 'gm.brass_section': 61, 'gm.alto_sax': 65, 'gm.flute': 73,
  'gm.synth_lead': 80, 'gm.warm_pad': 89, 'gm.synth_drum': 118,
  'gm.drums_standard': 0, 'gm.drums_room': 8, 'gm.drums_electronic': 24,
}));

function referenceHarmonyRanges(bars: readonly { index: number; chord: string }[]) {
  const ranges: { start_bar: number; end_bar: number }[] = [];
  for (const bar of [...bars].sort((a, b) => a.index - b.index)) {
    if (!bar.chord.trim() || bar.chord === 'N') continue;
    try { parseChordSymbol(bar.chord); } catch { continue; }
    const last = ranges.at(-1);
    if (last?.end_bar === bar.index) last.end_bar = bar.index + 1;
    else ranges.push({ start_bar: bar.index, end_bar: bar.index + 1 });
  }
  return ranges;
}

const REARRANGE_ROLES = new Set<string>([...ACCOMPANIMENT_ROLES, 'strings']);
const REARRANGE_ROLE_BANDS = {
  band: { drums: [-2, 0], bass: [-4, -1.5], harmony: [-6, -3.5], strings: [-12, -9] },
  acoustic: { drums: [-14, -9], bass: [-8, -5], harmony: [-5.5, -2.5], strings: [-10, -7] },
  orchestral: { drums: [-10, -6], bass: [-7, -4], harmony: [-7, -4], strings: [-6.5, -3.5] },
  electronic: { drums: [-1.5, 0.5], bass: [-3, -1], harmony: [-6.5, -4], strings: [-11, -8] },
  mandopop: { drums: [-7.5, -4.5], bass: [-6, -3.5], harmony: [-4.5, -2], strings: [-7.5, -4.5] },
  jazz: { drums: [-8, -4.5], bass: [-5.5, -3], harmony: [-7, -4.5], strings: [-12, -9] },
} as const;

export function resolveRearrangeRoleBands(style: Pick<StyleProfile, 'style_id' | 'tags'>, mix: StyleRecipe['mix_layer']['preset']) {
  const { style_id: id, tags } = style;
  // The jazz mixes explicitly select a jazz balance. Wide reverb also serves acoustic
  // styles, so a known style keeps its own balance with wide_cinematic or v32_glued.
  if (mix === 'live_jazz' || mix === 'dry_lofi') return REARRANGE_ROLE_BANDS.jazz;
  if (id === 'mandopop_ballad' || tags.includes('mandopop')) return REARRANGE_ROLE_BANDS.mandopop;
  if (id === 'guofeng' || id === 'acoustic_folk') return REARRANGE_ROLE_BANDS.acoustic;
  if (id === 'cinematic' || id === 'light_orchestral') return REARRANGE_ROLE_BANDS.orchestral;
  if (id === 'electronic') return REARRANGE_ROLE_BANDS.electronic;
  if (id === 'jazz_swing' || id === 'lofi_jazz') return REARRANGE_ROLE_BANDS.jazz;
  if (id === 'band_rock' || id === 'pop_ballad') return REARRANGE_ROLE_BANDS.band;
  if (tags.some((tag) => ['guofeng', 'pentatonic', 'folk'].includes(tag))) return REARRANGE_ROLE_BANDS.acoustic;
  if (tags.some((tag) => ['cinematic', 'orchestral'].includes(tag))) return REARRANGE_ROLE_BANDS.orchestral;
  if (tags.includes('electronic')) return REARRANGE_ROLE_BANDS.electronic;
  if (tags.some((tag) => ['jazz', 'swing'].includes(tag))) return REARRANGE_ROLE_BANDS.jazz;
  return mix === 'wide_cinematic' ? REARRANGE_ROLE_BANDS.orchestral : REARRANGE_ROLE_BANDS.band;
}

type ProjectEffect = { effect_id: string; parameters: Record<string, number> };
interface RearrangementTrack extends Omit<TrackSummary, 'notes' | 'cc' | 'mix' | 'sound_binding'> {
  notes: Note[];
  cc: ControlChange[];
  clips?: Array<{ clip_id: string; start: number; length: number; source_offset: number;
    notes: Note[]; cc: ControlChange[]; pitch_bend?: TrackSummary['pitch_bend'] }>;
  mix: { gain_db: number; pan: number; mute: boolean; solo: boolean };
  sound_binding: SoundBinding | null;
  effects: ProjectEffect[];
  automation: Array<{ parameter: string; controller?: number; channel: number; points: unknown[] }>;
}
export interface RearrangementProject {
  tracks: RearrangementTrack[];
  timeline: { bpm: number; numerator: number; denominator: number; meter_map?: unknown[] };
  master: { effects: ProjectEffect[] } & Record<string, unknown>;
}

// The summary projects clip offsets and trims into song time. Keep the dump intact for rollback.
function rearrangementEvents(tracks: TrackSummary[]) {
  const playback = new Map(tracks.map(track => [track.track_id, track]));
  return (track: RearrangementTrack) => {
    if (!track.clips?.length) return track;
    const events = playback.get(track.track_id);
    if (!events?.notes || !events.cc) throw new IntegrationError('precondition', 'rearrange_clip_events_missing');
    return { notes: events.notes, cc: events.cc, pitch_bend: events.pitch_bend };
  };
}

// Clip sources require explicit project-wide note IDs, including notes outside the visible crop.
function firstFreeNoteId(tracks: RearrangementTrack[]) {
  let next = 0;
  for (const track of tracks) {
    for (const source of [track, ...(track.clips ?? [])]) {
      for (const note of source.notes) {
        if (typeof note.note_id === 'number') next = Math.max(next, note.note_id + 1);
      }
    }
  }
  return next;
}

function replaceMixEffects(effects: ProjectEffect[], replacements: Record<string, Record<string, number> | undefined>) {
  return [...effects.filter(({ effect_id }) => !Object.hasOwn(replacements, effect_id)),
    ...Object.entries(replacements).flatMap(([effect_id, parameters]) => parameters ? [{ effect_id, parameters }] : [])];
}

function transitionAllowsRole(kind: TransitionPrimitiveKind, role: ReturnType<typeof inferRoleFromTrack>, explicit: boolean): boolean {
  if (kind === 'drum_fill' || kind === 'cymbal_crash') return role === 'drums';
  if (kind === 'turnaround_bass') return role === 'bass';
  if (kind === 'mute_drop') return explicit || ['drums', 'bass', 'harmony'].includes(role);
  return role !== 'drums';
}

function midiRegionCount(track: any): number | undefined {
  return track.midi_region_count ?? track.region_count ?? (track.midi_regions ?? track.regions)?.length;
}

function hasUnsupportedMidiRegions(track: any, notes: Note[]): boolean {
  const noteIds = notes.flatMap((n) => n.note_id === undefined ? [] : [n.note_id]);
  const regions = track.midi_regions ?? track.regions;
  return (midiRegionCount(track) ?? 0) > 1 || new Set(noteIds).size < noteIds.length ||
    (Array.isArray(regions) && regions.some((region) => (region.start_beat ?? region.position_beat ?? 0) !== 0 ||
      (region.source_start_beat ?? 0) !== 0));
}

function windowNotes(notes: Note[], start: number, end: number): Note[] {
  return notes.filter((n) => n.start >= start - 1e-6 && n.start + n.length <= end + 1e-6);
}

function windowCc(cc: ControlChange[], start: number, end: number): ControlChange[] {
  return cc.filter((c) => c.beat >= start - 1e-6 && c.beat < end - 1e-6);
}

function midiFingerprint(notes: Note[], cc: ControlChange[], channel: number): string {
  return JSON.stringify([
    notes.map((n) => JSON.stringify([n.start, n.pitch, n.length, n.velocity, n.channel ?? channel])).sort(),
    cc.map((c) => JSON.stringify([c.beat, c.controller, c.value, c.channel ?? channel])).sort(),
  ]);
}

function arrangerMetadata({ enhanceBlueprint: _enhance, planAccompaniment: _plan, planGlue: _glue, ...metadata }: ArrangerDescriptor) {
  return metadata;
}

function trackMidiFingerprint(track: any, channel: number): string | undefined {
  if (!Array.isArray(track?.notes) || !Array.isArray(track?.cc)) return undefined;
  return JSON.stringify([midiRegionCount(track), midiFingerprint(track.notes, track.cc, channel)]);
}

function arrangerWriteMatches(track: any, plan: {
  channel: number;
  expectedNotes: Note[];
  expectedCc: ControlChange[];
  regionCount?: number;
}): boolean {
  if (trackMidiFingerprint(track, plan.channel) === undefined || hasUnsupportedMidiRegions(track, track.notes)) return false;
  const count = midiRegionCount(track);
  if (plan.regionCount !== undefined && count !== Math.max(plan.regionCount,
    plan.expectedNotes.length || plan.expectedCc.length ? 1 : 0)) return false;

  // The engine stores musical time in ticks. Allow sub-tick rounding on successful readback.
  const withinTick = (a: number, b: number) => Math.abs(a - b) <= 1 / 1920;
  const noteKey = (note: Note) => 128 * (note.channel ?? plan.channel) + note.pitch;
  const ccKey = (cc: ControlChange) => 128 * (cc.channel ?? plan.channel) + cc.controller;
  const sortNotes = (notes: Note[]) => [...notes].sort((a, b) =>
    noteKey(a) - noteKey(b) || a.velocity - b.velocity || a.start - b.start || a.length - b.length);
  const sortCc = (cc: ControlChange[]) => [...cc].sort((a, b) =>
    ccKey(a) - ccKey(b) || a.value - b.value || a.beat - b.beat);
  if (track.notes.length !== plan.expectedNotes.length || track.cc.length !== plan.expectedCc.length) return false;
  const notes = sortNotes(track.notes);
  const cc = sortCc(track.cc);
  return sortNotes(plan.expectedNotes).every((expected, i) => {
    const actual = notes[i]!;
    return noteKey(actual) === noteKey(expected) && actual.velocity === expected.velocity &&
      withinTick(actual.start, expected.start) && withinTick(actual.length, expected.length);
  }) && sortCc(plan.expectedCc).every((expected, i) => {
    const actual = cc[i]!;
    return ccKey(actual) === ccKey(expected) && actual.value === expected.value && withinTick(actual.beat, expected.beat);
  });
}

export interface BlueprintSetup {
  blueprint: StyleBlueprint;
  arrangementSpec: ArrangementSpec;
  revision: number;
  useGenericSeams: boolean;
}

export interface TransitionReceipt {
  signature: string;
  fingerprint?: string;
  result?: any;
}

interface StyleArrangeContext {
  adapter: EngineAdapter;
  sandbox: Sandbox;
  styles: StyleLibrary;
  forms: FormLibrary;
  referenceBundles: ReferenceBundleLibrary;
  checkpoints: CheckpointStore;
  arrangers: ArrangerRegistry;
  soundCapabilities: SoundCapabilityIndex;
  explicitCopyTargets?: boolean;
  currentSessionId(): string | undefined;
  sid(input: any): string;
  summary(options?: { include_notes?: boolean }): Promise<any>;
  rolesFor(sessionId: string): ReadonlyMap<string, string> | undefined;
  blueprintSetup(sessionId: string): BlueprintSetup | undefined;
  beginBlueprintSetup(sessionId: string): {
    roles: ReadonlyMap<string, string>;
    recordRole(trackId: string, role: string): void;
  };
  setBlueprintSetup(sessionId: string, setup: BlueprintSetup): void;
  adoptBlueprint(blueprint: StyleBlueprint): void;
  transitionReceipt(key: string): TransitionReceipt | undefined;
  rememberTransition(key: string, receipt: TransitionReceipt): void;
  requestSignature(value: unknown): string;
  signMidiPreview(value: unknown): string;
  recoveryRequired(): boolean;
  requireRecovery(): void;
  validateSoundCandidates(track: TrackSummary | undefined, notes: Note[]): Promise<void>;
  compositeMix(input: any, payload: Record<string, unknown>, binding?: Record<string, unknown>, setup?: boolean): Promise<any>;
  errorResponse(error: unknown): unknown;
}

/** Runs in the caller's queue slot and uses the caller's project context. */
export class StyleArrangeHandlers {
  constructor(private readonly context: StyleArrangeContext) {}

  private summaryToParsedMidi(sum: any): ParsedMidi {
    const tl = validateTimeline(sum.timeline ?? {});
    let maxBeat = 0;
    const roles = this.context.rolesFor(sum.session_id);
    const tracks = (sum.tracks ?? [])
      .filter((t: any) => t.kind === 'midi')
      .map((t: any, idx: number) => {
        const ch = t.sound_binding?.midi_channel ?? 0;
        const notes: Note[] = Array.isArray(t.notes) ? t.notes : [];
        const cc: ControlChange[] = Array.isArray(t.cc) ? t.cc : [];
        const bends = (t as TrackSummary).pitch_bend ?? [];
        for (const bend of bends) maxBeat = Math.max(maxBeat, bend.beat);
        for (const n of notes) maxBeat = Math.max(maxBeat, n.start + n.length);
        return {
          index: idx,
          name: t.name ?? `Track ${idx + 1}`,
          channel: ch,
          program: GM_PRESET_PROGRAMS.get(t.sound_binding?.preset_id) ?? null,
          role_hint: roles?.get(t.track_id),
          is_drums: ch === 9 || roles?.get(t.track_id) === 'drums' || /drum|perc|kit/i.test(String(t.name ?? '')),
          notes,
          cc,
          ...(bends.length ? { pitch_bend: bends } : {}),
        };
      });
    return {
      format: 1,
      bpm: tl.bpm,
      numerator: tl.numerator,
      denominator: tl.denominator,
      ticks_per_quarter: 480,
      total_beats: maxBeat,
      tracks,
    };
  }

  private async resolveMidiBuffer(input: any, relPath: string): Promise<Buffer> {
    if (relPath.startsWith('transcriptions/')) {
      return this.context.sandbox.readAuthorizedTranscriptionMidi(relPath, input.expected_midi_sha256);
    }
    if (path.win32.isAbsolute(relPath) || path.posix.isAbsolute(relPath))
      throw new IntegrationError('invalid_input', 'workspace_path_unsafe');
    let data: Buffer | undefined;
    if (input.session_id || this.context.currentSessionId()) {
      const file = this.context.sandbox.safeArtifact(this.context.sid(input), relPath);
      data = await fs.readFile(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
    }
    data ??= await fs.readFile(this.context.sandbox.safeWorkspaceFile(relPath));
    if (input.expected_midi_sha256 && crypto.createHash('sha256').update(data).digest('hex') !== input.expected_midi_sha256.toLowerCase())
      throw new IntegrationError('conflict', 'expected_midi_sha256_mismatch');
    return data;
  }

  private async compileBlueprint(input: any) {
    if (!input.style_id) throw new IntegrationError('invalid_input', 'style_id_required', false, 'provide_style_id_for_blueprint');
    const profile = await this.context.styles.get(input.style_id);
    const arrangerId = input.arranger_id !== 'generic' ? input.arranger_id : undefined;
    const selectedArrangerId = arrangerId ?? (input.arrangement_preset ? GENERIC_SEAM_ARRANGER_ID : undefined);
    const arranger = selectedArrangerId ? await this.context.arrangers.get(selectedArrangerId) : undefined;
    const formId = input.form_id ?? arranger?.supported_forms.find((id) => id !== '*');
    const form = formId ? await this.context.forms.get(formId) : undefined;
    let roles: string[] | undefined = input.roles?.length ? input.roles : undefined;
    if (!roles && input.action === 'setup_from_blueprint') {
      roles = ['drums', 'bass', 'harmony', 'lead'];
      if (arranger && arranger.arranger_id !== 'jazz_combo') roles.push(...arranger.glue_roles);
    } else if (!roles && arranger) {
      roles = arranger.arranger_id === 'jazz_combo' ? Object.keys(profile.role_profiles).filter((role) => role !== 'strings')
        : [...new Set([...Object.keys(profile.role_profiles), ...arranger.glue_roles])];
    }
    let blueprint = generateStyleBlueprint(profile, {
      total_bars: input.total_bars ?? form?.default_total_bars ?? (profile.style_id === 'jazz_swing' ? undefined : 32),
      key: input.key,
      bpm: input.bpm,
      roles,
      form,
      meter: input.meter,
      section_overrides: input.section_overrides,
    });
    const spec = () => compileArrangementSpec(blueprint, input);
    if (!arranger) return { blueprint, arrangement_spec: spec() };
    this.checkArrangerBlueprint(arranger, blueprint);
    for (const role of arranger.glue_roles) {
      if (!roles?.includes(role)) delete blueprint.role_profiles[role];
      else if (!blueprint.role_profiles[role] && blueprint.role_profiles.harmony) {
        blueprint.role_profiles[role] = { ...blueprint.role_profiles.harmony, pitch_range: [...arranger.glue_pitch_range] };
      }
    }
    blueprint = arranger.enhanceBlueprint(blueprint, input.section_overrides);
    return { blueprint, arrangement_spec: spec(), arranger_meta: { ...arrangerMetadata(arranger), mode: 'augment' } };
  }

  private checkArrangerBlueprint(arranger: ArrangerDescriptor, blueprint: StyleBlueprint) {
    if (!matchesArrangerFilter(arranger.supported_styles, blueprint.style_id) ||
        !matchesArrangerFilter(arranger.supported_forms, blueprint.form_id)) {
      throw new IntegrationError('invalid_input', 'arranger_style_or_form_unsupported', false, 'check_arranger_descriptor');
    }
    if (!supportsMeter(arranger.supported_meters, blueprint.meter)) {
      throw new IntegrationError('invalid_input', 'arranger_meter_unsupported', false, 'check_arranger_descriptor');
    }
  }

  private midiBaseline(track: any, channel: number, action: string): string {
    const baseline = trackMidiFingerprint(track, channel);
    const details = { track_id: track.track_id };
    if (baseline === undefined) {
      throw new IntegrationError('precondition', `${action}_midi_readback_unavailable`, true,
        'inspect_track_midi_before_retrying', details);
    }
    if (hasUnsupportedMidiRegions(track, track.notes)) {
      throw new IntegrationError('precondition', `${action}_unsupported_region_layout`, false,
        'use_tracks_with_a_single_uncropped_midi_region_at_project_start', details);
    }
    if (midiRegionCount(track) === undefined && !this.context.adapter.isMidiTrackCreatedInCurrentOpenSession(track.track_id)) {
      throw new IntegrationError('precondition', `${action}_region_layout_unverified`, false,
        'use_an_engine_with_region_readback_or_a_track_created_in_this_open_session', details);
    }
    return baseline;
  }

  private async readMidiTracks(sessionId: string): Promise<Map<string, any> | undefined> {
    try {
      const current = await this.context.summary({ include_notes: true });
      if (current.session_id !== sessionId) return undefined;
      return new Map(current.tracks.map((track: any) => [track.track_id, track]));
    } catch {
      return undefined;
    }
  }

  private async applyArrangerStage(input: any) {
    const action = 'apply_arranger_stage';
    const sessionId = this.context.sid(input);
    const setup = this.context.blueprintSetup(sessionId);
    const generic = input.arranger_id === GENERIC_SEAM_ARRANGER_ID;
    const arranger = generic && setup ? compileGenericSeamArranger(setup.arrangementSpec) : await this.context.arrangers.get(input.arranger_id);
    const glue = input.stage === 'glue';
    if (!arranger.supported_modes.includes('delegate_stage') || !arranger.delegatable_stages.includes(input.stage)) {
      throw new IntegrationError('invalid_input', 'arranger_stage_unsupported');
    }
    const blueprint = setup?.blueprint;
    const roleMap = this.context.rolesFor(sessionId);
    if (!blueprint || !roleMap) {
      throw new IntegrationError('precondition', 'arranger_blueprint_setup_required', false, 'run_setup_from_blueprint_first');
    }
    this.checkArrangerBlueprint(arranger, blueprint);
    const section = input.section_id === undefined ? undefined : blueprint.sections.find((sec) => sec.id === input.section_id);
    if (input.section_id !== undefined && !section) throw new IntegrationError('invalid_input', 'arranger_section_not_found');
    const startBar = section?.start_bar ?? input.start_bar;
    const endBar = section?.end_bar ?? input.end_bar;
    if (endBar > blueprint.total_bars) throw new IntegrationError('invalid_input', 'arranger_range_outside_blueprint');

    const sum = await this.context.summary({ include_notes: true });
    if (sum.session_id !== sessionId) throw new IntegrationError('conflict', 'session_mismatch', false, 'refresh_session_summary_and_retry');
    this.context.adapter.checkRevision(input.expected_revision);
    const timeline = validateTimeline(sum.timeline);
    if (timeline.numerator !== blueprint.meter.numerator || timeline.denominator !== blueprint.meter.denominator) {
      throw new IntegrationError('precondition', 'arranger_blueprint_meter_mismatch');
    }
    const range = { start: barsToBeats(timeline, startBar), end: barsToBeats(timeline, endBar) };
    const midi = new Map<string, any>(sum.tracks.filter((track: any) => track.kind === 'midi')
      .map((track: any) => [track.track_id, track]));
    const leadIds = new Set<string>(input.lead_context_track_ids ??
      [...roleMap].flatMap(([trackId, role]) => role === 'lead' ? [trackId] : []));
    if (input.lead_context_track_ids && [...leadIds].some(id => !midi.has(id))) {
      throw new IntegrationError('invalid_input', 'arranger_lead_context_track_missing');
    }
    const excluded = new Set<string>(input.exclude_roles);
    const glueRoles = new Set(arranger.glue_roles);
    const knownRoles = new Set([...Object.keys(blueprint.role_profiles), ...roleMap.values(), 'lead', ...glueRoles]);
    if ([...excluded].some((role) => !knownRoles.has(role))) throw new IntegrationError('invalid_input', 'arranger_exclude_role_unknown');
    const selectedIds: string[] = input.track_ids ?? [...midi.keys()];
    if (input.track_ids && selectedIds.some((trackId) => !midi.has(trackId))) {
      throw new IntegrationError('invalid_input', 'no_matching_midi_tracks', false, 'check_track_ids_via_music_inspect');
    }
    if (input.track_ids && selectedIds.some((trackId) => !roleMap.has(trackId))) {
      throw new IntegrationError('precondition', 'arranger_track_role_unresolved', false,
        glue ? 'select_confirmed_glue_tracks' : 'select_confirmed_accompaniment_tracks');
    }
    if (glue && input.track_ids && selectedIds.some((trackId) => !glueRoles.has(roleMap.get(trackId)!))) {
      throw new IntegrationError('invalid_input', 'arranger_glue_track_role_mismatch', false, 'select_confirmed_glue_tracks');
    }
    const eligible = selectedIds.flatMap((trackId) => {
      const role = roleMap.get(trackId);
      if (!role || excluded.has(role) || leadIds.has(trackId)) return [];
      if (glue ? !glueRoles.has(role) : !ACCOMPANIMENT_ROLES.some((candidate) => candidate === role)) return [];
      const channel = midi.get(trackId).sound_binding?.midi_channel ?? blueprint.role_profiles[role]?.midi_channel ?? 0;
      return [{ track_id: trackId, role, channel }];
    });
    const readLeadNotes = () => {
      const leadNotes: Note[] = [];
      for (const trackId of leadIds) {
        const track = midi.get(trackId);
        if (!track || !Array.isArray(track.notes) ||
            (typeof track.note_count === 'number' && track.note_count !== track.notes.length) ||
            track.notes.some((event: unknown) => !note.safeParse(event).success ||
              !Number.isFinite((event as Note).start + (event as Note).length))) {
          throw new IntegrationError('precondition', 'arranger_glue_lead_readback_unavailable', true,
            'inspect_lead_midi_before_retrying', { track_id: trackId });
        }
        leadNotes.push(...track.notes);
      }
      return leadNotes;
    };
    let recipe: ArrangementRecipe;
    let noOpReason = 'no_active_accompaniment_tracks';
    if (glue) {
      const sections = blueprint.sections.filter((sec) => barsToBeats(timeline, sec.start_bar) < range.end &&
        barsToBeats(timeline, sec.end_bar) > range.start);
      const roleLabel = arranger.arranger_id === 'jazz_combo' ? 'strings' : 'glue';
      if (![...midi.keys()].some((trackId) => glueRoles.has(roleMap.get(trackId) ?? ''))) noOpReason = `no_${roleLabel}_track`;
      else if (!eligible.length) noOpReason = `no_selected_${roleLabel}_tracks`;
      else if (!sections.some((sec) => sec.active_roles.some((role) => glueRoles.has(role)))) noOpReason = `${roleLabel}_role_inactive_in_target_range`;
      else noOpReason = 'no_glue_events_in_target_range';
      if (noOpReason !== 'no_glue_events_in_target_range') {
        recipe = { section_ids: sections.map((sec) => sec.id ?? sec.name), tracks: [] };
      } else {
        recipe = arranger.planGlue(blueprint, eligible, readLeadNotes(), range);
      }
    } else {
      recipe = arranger.planAccompaniment(blueprint, eligible, range, generic ? readLeadNotes() : undefined);
    }
    const eligibleById = new Map(eligible.map((track) => [track.track_id, track]));
    const recipeIds = recipe.tracks.map((track) => track.track_id);
    if (new Set(recipeIds).size !== recipeIds.length || recipeIds.some((trackId) =>
      !eligibleById.has(trackId))) {
      throw new IntegrationError('execution_failed', 'arranger_recipe_track_mismatch');
    }
    const omittedAccents: Array<{ track_id: string; count: number }> = [];
    if (generic && !glue) {
      for (const events of recipe.tracks) {
        const track = midi.get(events.track_id);
        const binding = track?.sound_binding;
        if (eligibleById.get(events.track_id)?.role !== 'drums' || !binding?.preset_id) continue;
        const notes = await this.context.soundCapabilities.mappedPercussion(binding, events.notes);
        const count = events.notes.length - notes.length;
        if (count) omittedAccents.push({ track_id: events.track_id, count });
        events.notes = notes;
      }
    }
    const plans = recipe.tracks.sort((a, b) => a.track_id < b.track_id ? -1 : a.track_id === b.track_id ? 0 : 1).map((events) => {
      const track = midi.get(events.track_id);
      const { role, channel } = eligibleById.get(events.track_id)!;
      const [minPitch, maxPitch] = arranger.glue_pitch_range;
      const controllers = glue ? arranger.glue_cc_controllers : generic ? [11] : [64];
      // A hybrid harmony track can own sustain in one section and preserve the user's sustain events in another.
      const sectionControllers = generic && !glue ? setup.arrangementSpec.section_plans.flatMap((plan) => {
        if (plan.start_bar >= endBar || plan.end_bar <= startBar) return [];
        const spec = setup.arrangementSpec;
        const sourceId = spec.section_realizer_overrides?.[plan.section_id]?.[role] ?? spec.realizer_ids[role]!;
        const controlled = spec.pattern_arrangers?.[sourceId] ? [] : resolveSectionRealizer(spec, plan.section_id, role, blueprint.meter).cc_controllers;
        return controlled?.length ? [{
          start: barsToBeats(timeline, plan.start_bar), end: barsToBeats(timeline, plan.end_bar), controlled,
        }] : [];
      }) : [];
      const scopedCc = (cc: ControlChange) => (cc.channel ?? channel) === channel &&
        (controllers.includes(cc.controller) || sectionControllers.some(({ start, end, controlled }) =>
          cc.beat >= start && cc.beat < end && controlled.includes(cc.controller)));
      if (glue && (events.notes.some((note) => note.channel !== channel || note.pitch < minPitch || note.pitch > maxPitch ||
        !(note.start >= range.start && note.start + note.length <= range.end)) ||
        events.cc?.some((cc) => !scopedCc(cc) || cc.channel !== channel || !(cc.beat >= range.start && cc.beat < range.end)))) {
        throw new IntegrationError('execution_failed', 'arranger_glue_recipe_events_out_of_scope');
      }
      const baseline = this.midiBaseline(track, channel, action);
      const backupNotes = windowNotes(track.notes, range.start, range.end);
      const readWindowCc = (cc: ControlChange[]) => glue ? cc.filter((event) => event.beat >= range.start && event.beat < range.end)
        : windowCc(cc, range.start, range.end);
      const windowEvents = readWindowCc(track.cc);
      const backupCc = glue || generic ? windowEvents.filter(scopedCc) : windowEvents;
      const untouchedNotes = (track.notes as Note[]).filter((note) => !backupNotes.includes(note));
      const untouchedCc = (track.cc as ControlChange[]).filter((event) => !windowEvents.includes(event));
      // Engine's range API physically replaces every CC in the window. Carry through unrelated pairs.
      const mergeCc = (current: ControlChange[], replacement: ControlChange[]) =>
        [...readWindowCc(current).filter((event) => !scopedCc(event)), ...replacement]
          .sort((a, b) => a.beat - b.beat || a.controller - b.controller);
      const cc = events.cc === undefined ? undefined : mergeCc(track.cc, events.cc);
      return {
        trackId: events.track_id, channel, baseline, backupNotes, backupCc, mergeCc, events: { ...events, cc },
        expectedNotes: [...untouchedNotes, ...events.notes],
        expectedCc: cc === undefined ? track.cc : [...untouchedCc, ...cc],
        generatedCcCount: events.cc?.length ?? 0,
        regionCount: midiRegionCount(track),
        mayCreateUnobservedRegion: midiRegionCount(track) === undefined && !track.notes.length && !track.cc.length &&
          Boolean(events.notes.length || cc?.length),
      };
    }).filter((plan) => plan.events.notes.length || plan.backupNotes.length ||
      (plan.events.cc !== undefined && (plan.generatedCcCount || plan.backupCc.length)));
    const targets = new Map<string, TrackSummary>(sum.tracks.map((t: TrackSummary) => [t.track_id, t]));
    for (const plan of plans) await this.context.validateSoundCandidates(targets.get(plan.trackId), plan.events.notes);
    const attempted: typeof plans = [];
    const verifiedWrites = new Set<string>();
    const acknowledged = new Set<string>();
    let observed: Map<string, any> | undefined;
    try {
      for (const plan of plans) {
        attempted.push(plan);
        await this.context.adapter.call('midi_range_replace', { ...range, ...plan.events });
        acknowledged.add(plan.trackId);
      }
      if (plans.length) {
        observed = await this.readMidiTracks(sessionId);
        for (const plan of plans) {
          const track = observed?.get(plan.trackId);
          if (arrangerWriteMatches(track, plan)) verifiedWrites.add(plan.trackId);
        }
        if (verifiedWrites.size !== plans.length) throw new IntegrationError('uncertain', 'arranger_write_readback_mismatch');
      }
    } catch (error) {
      if (this.context.adapter.inCandidate()) throw error;
      const current = observed ?? await this.readMidiTracks(sessionId);
      const restoreAttempted = new Set<string>();
      for (const plan of [...attempted].reverse()) {
        const track = current?.get(plan.trackId);
        const fingerprint = trackMidiFingerprint(track, plan.channel);
        if (fingerprint === undefined || fingerprint === plan.baseline || hasUnsupportedMidiRegions(track, track.notes)) continue;
        try {
          restoreAttempted.add(plan.trackId);
          await this.context.adapter.call('midi_range_replace', {
            ...range, track_id: plan.trackId, notes: plan.backupNotes,
            ...(plan.events.cc === undefined ? {} : { cc: glue || generic ? plan.mergeCc(track.cc, plan.backupCc) : plan.backupCc }),
          });
        } catch {
          // Readback determines whether an unsuccessful response still restored the data.
        }
      }
      const final = restoreAttempted.size ? await this.readMidiTracks(sessionId) : current;
      const tracks = plans.map((plan) => {
        const track = final?.get(plan.trackId);
        const baselineVerified = !(attempted.includes(plan) && plan.mayCreateUnobservedRegion) &&
          trackMidiFingerprint(track, plan.channel) === plan.baseline && !hasUnsupportedMidiRegions(track, track.notes);
        return {
          track_id: plan.trackId,
          write_attempted: attempted.includes(plan),
          write_acknowledged: acknowledged.has(plan.trackId),
          write_verified: verifiedWrites.has(plan.trackId),
          rollback_attempted: restoreAttempted.has(plan.trackId),
          baseline_verified: baselineVerified,
        };
      });
      const restored = tracks.every((track) => track.baseline_verified);
      throw new IntegrationError(restored ? 'partial_failure' : 'uncertain', 'apply_arranger_stage_write_failed', false,
        restored ? 'inspect_session_summary_before_retrying' : 'RECOVERY_REQUIRED_read_session_summary_before_any_write_retry',
        { rollback_status: restored ? 'rolled_back' : 'uncertain', baseline_revision: sum.revision,
          source_revision: sum.revision, tracks, cause: this.context.errorResponse(error) });
    }

    if (plans.length) {
      setup.useGenericSeams = generic;
      this.context.adoptBlueprint(blueprint);
    }
    return this.context.sandbox.sanitize({
      status: 'succeeded', arranger_id: arranger.arranger_id, stage: input.stage, section_ids: recipe.section_ids,
      start_bar: startBar, end_bar: endBar, operation_id: input.operation_id,
      source_revision: sum.revision,
      ...(glue ? { total_notes_written: plans.reduce((total, plan) => total + plan.events.notes.length, 0) } : {}),
      effective_track_ids: plans.map((plan) => plan.trackId),
      excluded_track_ids: selectedIds.filter((trackId) => excluded.has(roleMap.get(trackId) ?? '')),
      ...(omittedAccents.length ? { omitted_unmapped_accents: omittedAccents } : {}),
      tracks_updated: plans.map((plan) => ({ track_id: plan.trackId, notes_written: plan.events.notes.length, cc_written: generic || (glue && arranger.arranger_id !== 'jazz_combo') ? plan.generatedCcCount : plan.events.cc?.length ?? 0 })),
      ...(plans.length ? {} : { no_op_reason: noOpReason }),
      revision: this.context.adapter.getRevision(),
    });
  }

  private async recipePatterns(recipe: StyleRecipe) {
    const selected = new Set([recipe.arrangement_layers, ...Object.values(recipe.section_overrides ?? {})
      .map((override) => override.arrangement_layers ?? {})].flatMap((layers) =>
        Object.entries(layers).filter(([role]) => role !== 'lead_phrasing').map(([, id]) => id)));
    return Object.fromEntries((await new ArrangerLibrary(this.context.sandbox.root).list())
      .filter((pattern) => selected.has(pattern.arranger_id)).map((pattern) => [pattern.arranger_id, pattern]));
  }

  private async recipeBlueprint(recipe: StyleRecipe, input: {
    total_bars?: number; key?: string; bpm?: number; meter?: StyleBlueprint['meter'];
  }, locked?: StyleBlueprint, melody: readonly Note[] = [], patterns?: Record<string, ArrangerPatternSpec>) {
    const pattern_arrangers = patterns ?? await this.recipePatterns(recipe);
    const form = await this.context.forms.get(recipe.form_layer.form_id);
    const profile = await this.context.styles.get(recipe.harmony_layer.style_id);
    const target = locked ?? generateStyleBlueprint(profile, { ...input, form });
    const leadSources = new Map<string, FormProfile>();
    for (const id of new Set([recipe.arrangement_layers.lead_phrasing, ...Object.values(recipe.section_overrides ?? {})
      .flatMap((override) => override.arrangement_layers?.lead_phrasing ?? [])])) {
      if (id !== 'inherit') leadSources.set(id, await this.context.forms.get(id));
    }
    const blueprint = { ...target, style_id: profile.style_id, style_name: profile.name,
      role_profiles: { ...target.role_profiles, ...profile.role_profiles },
      sections: target.sections.map((section) => ({ ...section })) };
    const spec = compileArrangementSpec(blueprint, { style_recipe: recipe, pattern_arrangers });
    for (const [index, section] of blueprint.sections.entries()) {
      const resolved = resolveRecipeSection(recipe, section.id ?? section.name);
      const harmony = resolved.style_id === profile.style_id ? profile : await this.context.styles.get(resolved.style_id);
      const slot = form.sections.find((item) => item.id === section.id)?.harmony_slot ?? section.name;
      const progression = (Object.keys(harmony.harmony_progressions).length
        ? resolveHarmonySlot(harmony.harmony_progressions, slot, section.role) : [])
        .map((entry) => entry.split('|').map((symbol) => symbol.includes(':') ? symbol : blueprint.key + ':' + symbol).join('|'));
      if (locked) {
        section.harmony_progression = rearrangeSectionHarmony(section, spec.section_plans[index]!.groove_grid,
          resolved.reharmonize_mode, harmony, melody, progression, { key: blueprint.key, mode: harmony.mode_hint });
      } else {
        section.harmony_progression = progression;
        const phrasing = leadSources.get(resolved.arrangement_layers.lead_phrasing);
        const phrasingSection = phrasing?.sections.find((item) => item.id === section.id) ??
          phrasing?.sections.find((item) => item.role === section.role);
        if (phrasingSection?.melody_directive) section.melody_directive = structuredClone(phrasingSection.melody_directive);
      }
    }
    blueprint.swing_ratio = spec.groove_grid.swing_ratio;
    return { blueprint, arrangement_spec: compileArrangementSpec(blueprint, { style_recipe: recipe, pattern_arrangers }) };
  }

  private async calibrateRearrangement(
    leads: RearrangementTrack[], plans: Array<{ track_id: string; role: string }>, endBeat: number, bpm: number,
    relativeDb: Partial<Record<string, number>>, bands: ReturnType<typeof resolveRearrangeRoleBands>, permissions: MixPermissions, signal?: AbortSignal,
  ) {
    const check = () => { if (signal?.aborted) throw new IntegrationError('execution_failed', 'rearrange_cancelled'); };
    const { project } = await this.context.adapter.call('project_dump') as { project: RearrangementProject };
    const eventsFor = rearrangementEvents(project.tracks.some(track => track.clips?.length)
      ? (await this.context.summary({ include_notes: true })).tracks : []);
    const leadTracks = project.tracks.filter(track => leads.some(({ track_id }) => track_id === track.track_id))
      .map(track => ({ track_id: track.track_id, notes: eventsFor(track).notes }));
    const leadNotes = leadTracks.flatMap(({ notes }) => notes).sort((a, b) => a.start - b.start);
    const duration = bpm / 60 * 16;
    const windowAt = (start_beat: number) => ({ start_beat, end_beat: Math.min(endBeat, start_beat + duration) });
    const initial = windowAt(Math.min(endBeat - 0.01, Math.max(0, leadNotes[0]?.start ?? endBeat)));
    const sounding = (notes: readonly Note[], window: ReturnType<typeof windowAt>) =>
      notes.some((note) => note.start < window.end_beat && note.start + note.length > window.start_beat);
    const overlapStart = (notes: readonly Note[]) => {
      const targetNotes = [...notes].sort((a, b) => a.start - b.start);
      let i = 0;
      let j = 0;
      while (i < leadNotes.length && j < targetNotes.length) {
        const lead = leadNotes[i]!;
        const target = targetNotes[j]!;
        const start = Math.max(lead.start, target.start, initial.end_beat);
        const leadEnd = lead.start + lead.length;
        const targetEnd = target.start + target.length;
        if (start < Math.min(leadEnd, targetEnd, endBeat)) return start;
        if (leadEnd <= targetEnd) i += 1;
        else j += 1;
      }
    };
    const parent = this.context.sandbox.safeOutput('.tmp_rearrange_balance');
    await fs.mkdir(parent, { recursive: true });
    const directory = await fs.mkdtemp(path.join(parent, 'balance-'));
    const file = path.join(directory, 'stem.wav');
    const leadLevels = new Map<number, number>();
    const updates: Array<{ track_id: string; mix: { gain_db: number }; automation?: RearrangementTrack['automation']; effects?: ProjectEffect[] }> = [];
    const results: Array<Record<string, unknown>> = [];
    const measure = async (track_id: string, window: ReturnType<typeof windowAt>) => {
      check();
      await this.context.adapter.call('export_stem', { track_id, path: file, ...window, tail_seconds: 0 },
        undefined, async () => { await fs.rm(directory, { recursive: true, force: true }); });
      return analyzeWavBuffer(await fs.readFile(file));
    };
    const measureLead = async (window: ReturnType<typeof windowAt>) => {
      const cached = leadLevels.get(window.start_beat);
      if (cached !== undefined) return cached;
      let rms = -Infinity;
      for (const track of leadTracks) {
        if (sounding(track.notes, window)) rms = Math.max(rms, (await measure(track.track_id, window)).rms_dbfs);
      }
      leadLevels.set(window.start_beat, rms);
      return rms;
    };
    try {
      if (await measureLead(initial) <= -100) return { status: 'skipped_silent_lead', ...initial, tracks: results };
      for (const { track_id, role } of plans) {
        check();
        const track = project.tracks.find((item) => item.track_id === track_id)!;
        const { notes } = eventsFor(track);
        const lateStart = sounding(notes, initial) ? undefined : overlapStart(notes);
        const window = lateStart === undefined ? initial : windowAt(lateStart);
        const leadRms = await measureLead(window);
        const stem = sounding(notes, window) && leadRms > -100 ? await measure(track_id, window) : undefined;
        if (!stem || stem.rms_dbfs <= -100) {
          results.push({ track_id, role, status: 'skipped_silent_or_tacet' });
          continue;
        }
        // Keep the measured reference relationship within an audible band-level budget.
        const [minimum, maximum] = bands[role as keyof typeof bands];
        const target = Math.max(minimum, Math.min(maximum, relativeDb[role] ?? minimum));
        const requested = leadRms + target - stem.rms_dbfs;
        const delta = Math.max(-12, Math.min(12, requested, -3 - stem.peak_dbfs));
        const gainPoints = track.automation.filter((item) => item.parameter === 'gain_db')
          .flatMap((item) => item.points as Array<{ value: number }>).map(({ value }) => value);
        if (gainPoints.length && !permissions.allow_automation) {
          results.push({ track_id, role, status: 'skipped_protected_automation' });
          continue;
        }
        const peakGain = Math.max(track.mix.gain_db, ...gainPoints);
        // Lite faders stop at +6 dB. Put any bounded remainder in its existing EQ trim.
        const faderDelta = Math.max(-120 - Math.min(track.mix.gain_db, ...gainPoints), Math.min(6 - peakGain, delta));
        const eq = track.effects.find(({ effect_id }) => effect_id === 'eq');
        const oldTrim = eq?.parameters.master_gain ?? 0;
        const trimDelta = permissions.allow_effects ? Math.max(-20 - oldTrim, Math.min(20 - oldTrim, delta - faderDelta)) : 0;
        const actual = faderDelta + trimDelta;
        updates.push({ track_id, mix: { gain_db: track.mix.gain_db + faderDelta },
          ...(permissions.allow_automation && { automation: track.automation.map((item) => item.parameter === 'gain_db' ? { ...item,
            points: (item.points as Array<{ value: number }>).map((point) => ({ ...point, value: point.value + faderDelta })) } : item) }),
          ...(trimDelta && { effects: replaceMixEffects(track.effects, { eq: { ...eq?.parameters, enable: 1, master_gain: oldTrim + trimDelta } }) }) });
        results.push({ track_id, role, ...window, measured_rms_dbfs: stem.rms_dbfs, target_relative_db: target,
          gain_adjustment_db: actual, predicted_relative_db: stem.rms_dbfs + actual - leadRms,
          status: Math.abs(requested - actual) > 0.1 ? 'bounded' : 'calibrated' });
      }
      check();
      if (updates.length) await this.context.adapter.call('project_apply', { mode: 'merge', project: { tracks: updates } });
      return { status: 'calibrated', ...initial, tracks: results };
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  private async rearrangeWithStyle(input: MixPermissions & {
    style_recipe: StyleRecipe; expected_revision?: number; allow_lead_swing?: boolean;
    source_skeleton: ReturnType<typeof recipeSkeletonSchema.parse>;
    skeleton_confirmed: true; balance_from_bundle_id?: string;
  }, signal?: AbortSignal) {
    if (this.context.adapter.getEngineKind() !== 'lite') {
      throw new IntegrationError('unavailable', 'rearrange_requires_atomic_project_apply');
    }
    const before = await this.context.summary({ include_notes: true });
    const session = this.context.adapter.getSessionId() ?? before.session_id;
    const { project } = await this.context.adapter.call('project_dump') as { project: RearrangementProject };
    const { timeline } = project;
    if ((timeline.meter_map?.length ?? 0) > 1) throw new IntegrationError('precondition', 'rearrange_requires_fixed_meter');
    const meter = { numerator: timeline.numerator, denominator: timeline.denominator };
    const beats = quarterBeatsPerBar(meter);
    const role = (track: RearrangementTrack) => {
      const assigned = this.context.rolesFor(before.session_id)?.get(track.track_id) ?? inferRoleFromTrack(track);
      return assigned === 'melody' ? 'lead' : assigned;
    };
    const eventsFor = rearrangementEvents(before.tracks);
    const leads = project.tracks.filter((track) => track.kind === 'midi' && role(track) === 'lead');
    const targets = project.tracks.filter((track) => track.kind === 'midi' && REARRANGE_ROLES.has(role(track)));
    if (!leads.length) throw new IntegrationError('precondition', 'rearrange_lead_track_required');
    if (!targets.length) throw new IntegrationError('precondition', 'rearrange_accompaniment_tracks_missing');

    const previous = await this.context.checkpoints.arrangement(session);
    const recipe = input.style_recipe;
    const { key, sections } = input.source_skeleton;
    const roles = [...new Set([...targets, ...leads].map(role))];
    const profile = await this.context.styles.get(recipe.harmony_layer.style_id);
    const total = sections.at(-1)!.end_bar;
    const mandopop = profile.style_id === 'mandopop_ballad';
    const form = mandopop ? await this.context.forms.get(recipe.form_layer.form_id) : undefined;
    const base = generateStyleBlueprint(profile, { key, bpm: timeline.bpm, meter, form });
    const source: StyleBlueprint = { ...base, role_profiles: { ...cloneStyleRoles(), ...base.role_profiles }, total_bars: total, anchor_section_id: sections[0]!.section_id,
      sections: sections.map((section) => {
        const sectionId = section.section_id.toLowerCase().replace(/[\s-]+/g, '_');
        const slot = form?.sections.find(({ id }) => id === sectionId) ??
          form?.sections.find(({ role }) => role === sectionId.replace(/_\d+$/, ''));
        const energy = slot?.energy_target ?? 0.65;
        return {
          ...base.sections[0]!, id: section.section_id, name: section.section_id, role: slot?.role ?? 'custom',
          melody_directive: undefined, active_roles: roles, energy, energy_target: energy,
          start_bar: section.start_bar, end_bar: section.end_bar, harmony_progression: section.chords,
        };
      }),
    };
    const endBeat = source.total_bars * beats;
    for (const track of targets) {
      const { notes, cc } = eventsFor(track);
      if (notes.some((note) => note.start >= endBeat) || cc.some((event) => event.beat > endBeat)) {
        throw new IntegrationError('precondition', 'rearrange_skeleton_does_not_cover_accompaniment');
      }
    }
    const original = source;
    const pattern_arrangers = await this.recipePatterns(recipe);
    const leadSpec = compileArrangementSpec(original, { style_recipe: recipe, pattern_arrangers });
    const leadPlans = leads.map((track) => ({ track, notes: track.notes.map((note) => {
      if (!input.allow_lead_swing) return note;
      const section = leadSpec.section_plans.find((plan) => plan.start_bar * beats <= note.start && note.start < plan.end_bar * beats);
      if (!section) return note;
      const start = swingGridBeat(note.start, section.groove_grid);
      return start === note.start || start + note.length > section.end_bar * beats ? note : { ...note, start };
    }) }));
    const melody = leadPlans.flatMap(({ track, notes }) => {
      const events = track.clips?.length ? eventsFor(track) : { notes, cc: track.cc };
      return sustainedMelody(events.notes, events.cc, endBeat);
    });
    const compiled = await this.recipeBlueprint(recipe, {}, original, melody, pattern_arrangers);
    const { blueprint, arrangement_spec: spec } = compiled;
    const { pack_id: packId, role_sound_overrides: overrides } = recipe.instrument_layer;
    const pack = packId ? (await this.context.adapter.call('sound_pack_get', { pack_id: packId })).pack : undefined;
    if (pack) {
      const missing_roles = [...new Set(targets.map(role))].filter((name) =>
        !pack.roles?.[name] && !overrides?.[name as keyof typeof overrides]);
      if (missing_roles.length) throw new IntegrationError('invalid_input', 'pack_role_missing', false,
        'supply_role_sound_overrides_or_choose_another_pack', { missing_roles });
    }
    const hasOverrides = Object.keys(overrides ?? {}).some((item) => REARRANGE_ROLES.has(item));
    const hasBoundHarmony = targets.some((track) => role(track) === 'harmony' && track.sound_binding);
    const catalog = pack || hasOverrides || hasBoundHarmony ? (await this.context.adapter.call('sound_catalog')).resources as Array<{
      sound_id: string; availability: string;
      presets?: Array<{ preset_id: string; midi_channel?: number; label?: string; bank?: number; program?: number }>;
    }> : [];
    const plans = targets.map((track) => {
      const trackRole = role(track) as keyof NonNullable<StyleRecipe['instrument_layer']['role_sound_overrides']>;
      const override = overrides?.[trackRole];
      const entry = pack?.roles?.[trackRole];
      let binding: Pick<SoundBinding, 'sound_id' | 'preset_id' | 'midi_channel'> | undefined;
      const channel = track.sound_binding?.midi_channel ?? (trackRole === 'drums' ? 9 : 0);
      if (override) {
        const { sound_id, preset_id } = typeof override === 'string' ? { sound_id: override, preset_id: undefined } : override;
        const resource = selectSound(catalog, sound_id);
        if (resource.availability !== 'available' || (track.sound_binding && resource.sound_id !== sound_id)) {
          throw new IntegrationError('invalid_input', 'rearrange_sound_override_unavailable');
        }
        const preset = resource?.presets?.find((item) => (preset_id === undefined || item.preset_id === preset_id) &&
          (item.midi_channel === undefined || (item.midi_channel === 9) === (trackRole === 'drums')));
        if (!preset) throw new IntegrationError('invalid_input', 'rearrange_sound_override_unavailable');
        binding = { sound_id: resource.sound_id, preset_id: preset.preset_id, midi_channel: preset.midi_channel ?? channel };
      } else if (entry) {
        binding = catalog.some((item) => item.sound_id === entry.sound_id && item.availability === 'available')
          ? entry : entry.fallback ?? entry;
      }
      return { track, track_id: track.track_id, role: trackRole, channel: binding?.midi_channel ?? channel, binding };
    });
    const generated = renderGenericSeamSection(spec, blueprint, plans, { start: 0, end: endBeat }, { leadNotes: melody });
    const planned = new Map(plans.map(plan => [plan.track_id, plan]));
    for (const track of generated.tracks) {
      const plan = planned.get(track.track_id);
      if (!plan) continue;
      const binding = plan.binding ?? plan.track.sound_binding ?? undefined;
      if (plan.role === 'drums' && binding?.preset_id) {
        track.notes = await this.context.soundCapabilities.mappedPercussion({ ...binding, preset_id: binding.preset_id }, track.notes);
      }
      await this.context.validateSoundCandidates({ track_id: track.track_id, kind: 'midi', sound_binding: binding }, track.notes);
    }
    const mix = authorizedMixPlan(input, spec, plans, blueprint);
    const calibrate = input.calibrate_band === true;
    const balanceId = input.balance_from_bundle_id ?? recipe.mix_layer.balance_from_bundle_id;
    const bundles = !calibrate || balanceId ? [] : (await this.context.referenceBundles.list()).filter(isAudioReference).filter(({ manifest }) => manifest.validity === 'valid');
    const sectionStyles = new Set(Object.values(recipe.section_overrides ?? {}).flatMap((override) => override.style_id ?? []));
    const bundle = !calibrate ? undefined : balanceId ? await this.context.referenceBundles.get(balanceId) :
      bundles.find(({ manifest }) => manifest.style_id === recipe.harmony_layer.style_id) ??
      bundles.find(({ manifest }) => manifest.form_id === recipe.form_layer.form_id) ??
      bundles.find(({ manifest }) => Object.hasOwn(pattern_arrangers, manifest.arranger_id) || sectionStyles.has(manifest.style_id));
    if (bundle && !isAudioReference(bundle)) throw new IntegrationError('precondition', 'audio_reference_required');
    if (bundle?.manifest.validity === 'invalidated') throw new IntegrationError('precondition', 'reference_bundle_invalidated');
    let nextNoteId = targets.some(track => track.clips?.length) ? firstFreeNoteId(project.tracks) : 0;
    const clipPlayback = new Map<string, { expectedNotes: Note[]; expectedCc: ControlChange[]; bends: TrackSummary['pitch_bend'] }>();
    const tracks = plans.map(({ track, track_id, binding, role, channel }) => {
      const events = generated.tracks.find((item) => item.track_id === track_id);
      const trackMix = mix?.tracks.find((item) => item.track_id === track_id);
      const notes = events?.notes ?? [];
      const keepCc = !input.allow_automation && (track.cc.length > 0 || track.clips?.some(clip => clip.cc.length));
      const cc = keepCc ? track.cc : events?.cc ?? [];
      // A new note clip can bridge gaps in channel ownership. Materialize the engine's
      // projected bends (including automatic resets) in song time, independent of CC crops.
      const originalEvents = eventsFor(track);
      const bends = originalEvents.pitch_bend;
      if (track.clips?.length) clipPlayback.set(track_id, { expectedNotes: notes, expectedCc: keepCc ? originalEvents.cc : cc, bends });
      const clips = track.clips?.length ? [
        ...track.clips.filter(clip => keepCc && clip.cc.length)
          .map(({ pitch_bend: _bends, ...clip }) => ({ ...clip, notes: [] })),
        ...(bends?.length ? [{ clip_id: crypto.randomUUID(), start: 0, source_offset: 0,
          length: track.clips.reduce((end, clip) => Math.max(end, clip.start + clip.length), endBeat),
          notes: [], cc: [], pitch_bend: bends }] : []),
        { clip_id: crypto.randomUUID(), start: 0, length: endBeat, source_offset: 0,
          notes: notes.map(note => ({ ...note, channel: note.channel ?? channel, note_id: nextNoteId++ })),
          cc: cc.map(event => ({ ...event, channel: event.channel ?? channel })) },
      ] : undefined;
      const midi = {
        track_id, ...(clips ? { clips } : { notes, cc }),
        ...(binding ? { sound_binding: binding } : {}),
      };
      if (!trackMix) return midi;
      const sectionPan = trackMix.section_pan;
      const effectiveBinding = binding ?? track.sound_binding;
      const preset = role !== 'drums' && effectiveBinding
        ? catalog.find(({ sound_id }) => sound_id === effectiveBinding.sound_id)?.presets?.find(
          ({ preset_id }) => preset_id === effectiveBinding.preset_id) ?? effectiveBinding
        : undefined;
      const automation = track.automation.filter((item) => item.parameter !== 'pan' && item.parameter !== 'gain_db');
      return {
        ...midi,
        mix: { pan: trackMix.pan },
        ...(input.allow_effects && { effects: replaceMixEffects(track.effects, { eq: cabinetEqForPreset(trackMix.eq, preset,
          calibrate && binding && role === 'harmony' ? track.sound_binding?.preset_id : undefined),
          reverb: trackMix.reverb ? { ...trackMix.reverb } : undefined }) }),
        ...(input.allow_automation && { automation: [...automation, { parameter: 'gain_db', points: trackMix.gain_automation.map((section) => ({
          beat: section.start_bar * beats, value: Math.max(-120, Math.min(6, track.mix.gain_db + section.gain_db)), curve: 'step',
        })) }, ...(sectionPan ? [{ parameter: 'pan', points: sectionPan.map((section) => ({
          beat: section.start_bar * beats, value: section.pan, curve: 'step',
        })) }] : [])] }),
      };
    });
    const adapted = leadPlans.filter(({ track, notes }) => notes.some((note, index) => note !== track.notes[index]));
    const master = mix && input.allow_master && input.allow_effects ? { effects: replaceMixEffects(project.master.effects, {
      compressor: mix.master_compressor, limiter: calibrate
        ? { enable: 1, ceiling_db: -1, release_ms: 60, ...mix.master_limiter, drive_db: 0 }
        : mix.master_limiter,
    }) } : undefined;
    const priorArrangement = previous ?? { blueprint: original, arrangement_spec: compileArrangementSpec(original) };
    const snapshot: RearrangementCheckpoint = {
      tracks: [...targets, ...adapted.map(({ track }) => track)].map(({ audio_regions: _audio, ...track }: RearrangementTrack & { audio_regions?: unknown }) => ({ ...track })),
      master: project.master, timeline, lead_changed: adapted.length > 0,
      previous_arrangement: priorArrangement,
    };
    if (signal?.aborted) throw new IntegrationError('execution_failed', 'rearrange_cancelled');
    const checkpoint = await this.context.checkpoints.save(session, { ...before, session_id: session }, {
      label: 'rearrange_with_style:' + recipe.harmony_layer.style_id, rearrangement: snapshot,
    });
    if (signal?.aborted) throw new IntegrationError('execution_failed', 'rearrange_cancelled');
    const updates = [...tracks, ...adapted.map(({ track, notes }) => ({ track_id: track.track_id, notes }))];
    let mixBalance: Awaited<ReturnType<StyleArrangeHandlers['calibrateRearrangement']>> | undefined;
    let applied = false;
    try {
      await this.context.adapter.call('project_apply', { mode: 'merge', project: { tracks: updates, ...(master && { master }) } }, input.expected_revision, undefined, 60_000);
      applied = true;
      if (calibrate) mixBalance = await this.calibrateRearrangement(leads, plans, endBeat, timeline.bpm,
        bundle?.manifest.mix_balance_hint?.role_relative_db ?? {},
        resolveRearrangeRoleBands(profile, recipe.mix_layer.preset), input, signal);
      const { project: after } = await this.context.adapter.call('project_dump') as { project: RearrangementProject };
      const expected = project.tracks.filter((track) => !targets.includes(track)).map((track) => ({
        ...track, ...(adapted.find((item) => item.track === track)?.notes ? { notes: adapted.find((item) => item.track === track)!.notes } : {}),
      }));
      const protectedIds = new Set(expected.map(({ track_id }) => track_id));
      if (this.context.requestSignature(after.tracks.filter(({ track_id }) => protectedIds.has(track_id))) !== this.context.requestSignature(expected) ||
          this.context.requestSignature(after.timeline) !== this.context.requestSignature(timeline) ||
          this.context.requestSignature(after.tracks.map(({ track_id }) => track_id)) !== this.context.requestSignature(project.tracks.map(({ track_id }) => track_id))) {
        throw new IntegrationError('uncertain', 'rearrange_protected_readback_mismatch');
      }
      const playback = rearrangementEvents(clipPlayback.size ? (await this.context.summary({ include_notes: true })).tracks : []);
      for (const plan of plans) {
        const update = tracks.find(({ track_id }) => track_id === plan.track_id)!;
        const actual = after.tracks.find(({ track_id }) => track_id === plan.track_id);
        let matches: boolean;
        if ('clips' in update) {
          const expected = clipPlayback.get(plan.track_id)!;
          const projected = playback(plan.track);
          matches = this.context.requestSignature(actual?.clips) === this.context.requestSignature(update.clips) &&
            this.context.requestSignature(projected.pitch_bend ?? []) === this.context.requestSignature(expected.bends ?? []) &&
            arrangerWriteMatches(projected, { channel: plan.channel, ...expected });
        } else {
          matches = arrangerWriteMatches(actual, { channel: plan.channel, expectedNotes: update.notes, expectedCc: update.cc });
        }
        if (!matches) throw new IntegrationError('uncertain', 'rearrange_accompaniment_readback_mismatch');
      }
      await this.context.checkpoints.setArrangement(session, compiled);
    } catch (error) {
      let restored = false;
      try {
        const { project: current } = await this.context.adapter.call('project_dump');
        restored = this.context.requestSignature(current) === this.context.requestSignature(project);
        if (!restored && applied && this.context.adapter.getSessionId() === session) {
          await this.context.adapter.call('project_apply', { mode: 'merge', project: { tracks: snapshot.tracks, master: snapshot.master } });
          restored = this.context.requestSignature((await this.context.adapter.call('project_dump')).project) === this.context.requestSignature(project);
        }
      } catch {
        // No further writes are safe without a verified baseline.
      }
      const uncertain = error instanceof IntegrationError && error.category === 'uncertain' && !restored;
      if (restored && !applied && !uncertain) throw error;
      throw new IntegrationError(restored && !uncertain ? 'partial_failure' : 'uncertain', 'rearrange_write_failed', false,
        'inspect_project_and_checkpoint', { checkpoint_id: checkpoint.checkpoint_id,
          rollback_status: restored && !uncertain ? 'rolled_back' : 'uncertain', cause: this.context.errorResponse(error) });
    }
    this.context.setBlueprintSetup(before.session_id, { blueprint, arrangementSpec: spec, revision: this.context.adapter.getRevision(), useGenericSeams: true });
    this.context.adoptBlueprint(blueprint);
    return this.context.sandbox.sanitize({
      checkpoint_id: checkpoint.checkpoint_id, tracks_updated: tracks.map(({ track_id }) => track_id),
      harmony_mode: recipe.harmony_layer.reharmonize_mode ?? 'keep', ...(mix && { mix_preset: recipe.mix_layer.preset }),
      lead_preserved: adapted.length === 0, lead_swing_adapted: adapted.length > 0,
      ...(mixBalance ? { mix_balance: { ...mixBalance, ...(bundle ? { bundle_id: bundle.manifest.bundle_id } : {}) } } : {}),
      arrangement_spec: spec, harmony_by_section: blueprint.sections.map(({ id, name, harmony_progression }) => ({
        section_id: id ?? name, chords: harmony_progression,
      })), revision: this.context.adapter.getRevision(),
    });
  }

  private async reconcileImport(receipts: ReferenceImportReceipts, plan: ReferenceImportPlan) {
    const actual = (await this.context.adapter.call('project_dump', {}).catch(() => undefined))?.project;
    if (!actual) return { status: 'uncertain' as const, track_ids: [], tempo_map_applied: false };
    const match = matchImportReceipt(plan, actual);
    if (match.status === 'succeeded' && plan.committedRevision === undefined) {
      plan.committedRevision = this.context.adapter.getRevision();
      await receipts.write(plan, true).catch(() => {}); // The pending receipt remains recoverable.
    }
    return match;
  }

  async midiImport(input: {
    staged_ref: string; source_sha256: string; preview_id?: string; import_id?: string; expected_revision?: number;
    track_indexes?: number[]; timeline_policy?: 'keep' | 'apply'; trim_leading_silence?: boolean;
  }, signal?: AbortSignal, receiptOnly = false) {
    const projectPath = this.context.adapter.getProjectPath();
    const session_id = this.context.currentSessionId();
    if (!projectPath || !session_id || this.context.adapter.getEngineKind() !== 'lite')
      throw new IntegrationError('precondition', 'midi_import_requires_open_lite_project');
    const { staged_ref, source_sha256, preview_id, import_id, expected_revision, track_indexes,
      timeline_policy = 'keep', trim_leading_silence = false } = input;
    const source = { staged_ref, source_sha256 };
    const store = this.context.sandbox.midiStaging();
    const options = { ...source, timeline_policy, trim_leading_silence };
    const signature = referenceImportDigest(this.context.requestSignature(['import_midi', preview_id, expected_revision, track_indexes, options]));
    const receipts = import_id ? new ReferenceImportReceipts(this.context.sandbox.root, projectPath, import_id) : undefined;
    const finish = async (plan: ReferenceImportPlan, replay: boolean, uncertain = false) => {
      const match = await this.reconcileImport(receipts!, plan);
      const result = { ...match, import_id, source_revision: expected_revision, session_id,
        revision: this.context.adapter.getRevision(), committed_revision: plan.committedRevision };
      if (match.status !== 'succeeded') {
        if (uncertain || match.status === 'uncertain') {
          this.context.requireRecovery();
          return { ...result, status: 'uncertain', recovery_condition: 'RECOVERY_REQUIRED' };
        }
        return { ...result, partial_failure: match.status === 'partial', recovery_hint: 'preview_again_with_new_import_id' };
      }
      const state = await this.context.summary().catch(() => undefined);
      if (!state) {
        this.context.requireRecovery();
        return { ...result, status: 'uncertain', recovery_condition: 'RECOVERY_REQUIRED' };
      }
      const cleanup_pending = await store.discard(source).then(() => false, () => true);
      return { ...result, idempotent_replay: replay, cleanup_pending,
        tracks: state.tracks, timeline: state.timeline, meter_map_applied: match.tempo_map_applied };
    };
    // A retry must work after cleanup and after reopening, without another merge.
    const previous = await receipts?.read();
    if (previous) {
      if (previous.signature !== signature) throw new IntegrationError('conflict', 'midi_import_id_already_used');
      return finish(previous, true);
    }
    if (receiptOnly) throw new IntegrationError('uncertain', 'midi_import_receipt_missing');
    this.context.adapter.checkRevision(expected_revision);
    if (!this.context.adapter.supportsUndoableProjectMerge())
      throw new IntegrationError('unavailable', 'undoable_project_merge_unavailable');
    const midi = parseMidiBuffer(await store.read(source), trim_leading_silence ? { trim_leading_silence: 'first_note' } : {});
    const catalog = await this.context.adapter.call('sound_catalog');
    // summary() exposes Integration's revision, not the Engine fence needed by project_apply.
    const state = await this.context.adapter.call('session_summary', { include_notes: false });
    if (!Number.isSafeInteger(state.revision) || state.revision < 0)
      throw new IntegrationError('precondition', 'engine_revision_required');
    const revision = this.context.adapter.getRevision();
    const plan = planMidiImport(midi, catalog.resources, state.tracks.length, { track_indexes, timeline_policy });
    const indexes = plan.selected.map(t => t.logical_track);
    const token = this.context.signMidiPreview([
      projectPath, session_id, revision, state.revision, options, plan.selected,
    ]);
    if (!receipts || !import_id) {
      return this.context.sandbox.sanitize({
        report_kind: 'midi_preview', ...options, session_id, revision, expected_revision: revision, preview_id: token,
        track_indexes: indexes, logical_tracks: plan.logical_tracks, project_track_count: state.tracks.length,
        format: midi.format, ticks_per_quarter: midi.ticks_per_quarter, physical_track_count: midi.physical_track_count,
        time_maps: plan.maps, tempo_map_count: plan.maps.tempo_map.length, meter_map_count: plan.maps.meter_map.length,
        leading_silence: trim_leading_silence ? midi.trim_offset : midi.first_note, trim_offset: midi.trim_offset,
        grid_alignment: midi.grid_alignment, bars: midi.bars.length, total_beats: midi.total_beats,
        missing_instrument_indexes: plan.selected.filter(t => !t.instrument).map(t => t.logical_track),
      });
    }
    if (preview_id !== token) throw new IntegrationError('conflict', 'midi_preview_mismatch');
    const { receipt, uncertain } = await this.mergeMidi(plan.tracks(import_id), plan.timeline, state.revision,
      expected_revision!, receipts, signature, signal);
    return finish(receipt, false, uncertain);
  }

  private async mergeMidi(tracks: ReturnType<ReturnType<typeof planMidiImport>['tracks']>,
    timeline: ReturnType<typeof planMidiImport>['timeline'], engineRevision: number, expected_revision: number,
    receipts: ReferenceImportReceipts, signature: string, signal?: AbortSignal) {
    const receipt: ReferenceImportPlan = {
      signature, digestVersion: 2,
      tracks: tracks.map(track => ({ id: track.track_id, digest: referenceImportTrackDigest(track, true) })),
      ...(timeline ? { timeline: referenceImportTimelineDigest(timeline) } : {}),
    };
    signal?.throwIfAborted();
    await receipts.write(receipt, false);
    try {
      await this.context.adapter.call('project_apply', { mode: 'merge', record_undo: true,
        expected_engine_revision: engineRevision, project: { tracks, ...(timeline ? { timeline } : {}) },
      }, expected_revision, undefined, 60_000);
    } catch (error) {
      if (error instanceof IntegrationError && ['uncertain', 'partial_failure'].includes(error.category))
        return { receipt, uncertain: true };
      await receipts.discard();
      throw error;
    }
    return { receipt, uncertain: false };
  }

  async importReferenceTracks(input: {
    preview_id?: string; bundle_id?: string; reference_import: ReferenceTrackImport;
    expected_revision: number;
  }, signal?: AbortSignal, receiptOnly = false) {
    const { import_id, reconcile_only, ...selection } = input.reference_import;
    const projectPath = this.context.adapter.getProjectPath();
    if (this.context.adapter.getEngineKind() !== 'lite' || !projectPath || !this.context.currentSessionId())
      throw new IntegrationError('precondition', 'transcription_import_requires_open_lite_project');
    const receipts = new ReferenceImportReceipts(this.context.sandbox.root, projectPath, import_id);
    const signature = referenceImportDigest(this.context.requestSignature([input.preview_id, input.bundle_id, input.expected_revision,
      { ...selection, track_indexes: [...selection.track_indexes].sort((a, b) => a - b) }]));
    const previous = await receipts.read();
    if (previous && previous.signature !== signature) throw new IntegrationError('conflict', 'reference_import_id_already_used');
    const result = (status: 'succeeded' | 'failed' | 'partial' | 'uncertain', track_ids: string[], tempo_map_applied: boolean, revision = this.context.adapter.getRevision()) =>
      ({ status, ...(status === 'partial' ? { partial_failure: true } : {}),
        import_id, source_revision: input.expected_revision, revision, track_ids, tempo_map_applied });
    const reconcile = async (plan: ReferenceImportPlan) => {
      const match = await this.reconcileImport(receipts, plan);
      return { ...result(match.status, match.track_ids, match.tempo_map_applied,
        match.status === 'succeeded' ? plan.committedRevision : undefined),
        ...(previous && match.status === 'succeeded' && !reconcile_only ? { idempotent_replay: true } : {}) };
    };
    if (previous) return reconcile(previous);
    if (receiptOnly) throw new IntegrationError('uncertain', 'reference_import_receipt_missing');
    if (reconcile_only) return result('uncertain', [], false);
    if (this.context.recoveryRequired()) throw new IntegrationError('precondition', 'RECOVERY_REQUIRED');
    this.context.adapter.checkRevision(input.expected_revision);
    const bundle = input.preview_id ? await this.context.referenceBundles.getPreview(input.preview_id) : await this.context.referenceBundles.get(input.bundle_id!);
    if (!isAudioReference(bundle)) {
      if (bundle.manifest.validity !== 'valid') throw new IntegrationError('precondition', 'reference_bundle_invalidated');
      if (!this.context.adapter.supportsUndoableProjectMerge()) throw new IntegrationError('unavailable', 'undoable_project_merge_unavailable');
      const midi = calibrateSmf(bundle.skeleton, bundle.manifest.calibration.overrides);
      const catalog = await this.context.adapter.call('sound_catalog');
      const state = await this.context.adapter.call('session_summary', { include_notes: false });
      if (!Number.isSafeInteger(state.revision) || state.revision < 0) throw new IntegrationError('precondition', 'engine_revision_required');
      const plan = planMidiImport(midi, catalog.resources, state.tracks.length, {
        track_indexes: selection.track_indexes, timeline_policy: selection.apply_tempo_map ? 'apply' : 'keep',
      });
      const tracks = plan.tracks(referenceImportDigest(import_id).slice(0, 24));
      for (const track of tracks) {
        for (const note of track.notes) note.start += selection.insert_beat;
        for (const event of [...track.cc, ...track.pitch_bend]) event.beat += selection.insert_beat;
      }
      const { receipt, uncertain } = await this.mergeMidi(tracks, plan.timeline, state.revision,
        input.expected_revision, receipts, signature, signal);
      const match = await reconcile(receipt);
      if (match.status !== 'succeeded' && (uncertain || match.status === 'uncertain')) {
        this.context.requireRecovery();
        return { ...match, status: 'uncertain', recovery_condition: 'RECOVERY_REQUIRED' };
      }
      if (match.status === 'succeeded') {
        const summary = await this.context.summary();
        return { ...match, session_id: this.context.currentSessionId(), tracks: summary.tracks, timeline: summary.timeline };
      }
      return match;
    }
    if (bundle.manifest.validity !== 'valid' || !bundle.skeleton.raw_seconds)
      throw new IntegrationError('precondition', 'reference_raw_transcription_required');
    const raw = bundle.skeleton.raw_seconds;
    const sorted = [...selection.track_indexes].sort((a, b) => a - b);
    const selected = sorted.map(index => raw.tracks[index]);
    if (selected.some(track => !track?.notes.length)) throw new IntegrationError('invalid_input', 'invalid_reference_track_selection');
    const actual = (await this.context.adapter.call('project_dump', {})).project;
    this.context.adapter.checkRevision(input.expected_revision);
    if (selection.apply_tempo_map && actual.tracks.length)
      throw new IntegrationError('precondition', 'reference_tempo_map_requires_empty_project');
    const { time_mapping: mapping } = bundle.skeleton;
    const { tracks, timeline } = planTranscriptionImport({ ...raw, tracks: selected }, actual.timeline, {
      emptyLite: actual.tracks.length === 0, useTempoMap: selection.apply_tempo_map,
      insertBeat: selection.insert_beat, bpm: mapping.bpm, meter: mapping.meter,
      grid: mapping.beat_grid, originSeconds: mapping.origin_seconds, sections: bundle.skeleton.sections,
    });
    if (selection.apply_tempo_map && !timeline) throw new IntegrationError('precondition', 'reference_tempo_map_requires_beat_grid');
    const prefix = 'ref-' + crypto.createHash('sha256').update(import_id).digest('hex').slice(0, 24) + '-';
    if (actual.tracks.some((track: { track_id: string }) => track.track_id.startsWith(prefix)))
      throw new IntegrationError('conflict', 'reference_import_track_id_conflict');
    const countBends = (items: Array<{ pitch_bend?: unknown[]; clips?: Array<{ pitch_bend?: unknown[] }> }>) =>
      items.reduce((total, track) => total + (track.pitch_bend?.length ?? 0) +
        (track.clips ?? []).reduce((count, clip) => count + (clip.pitch_bend?.length ?? 0), 0), 0);
    if (countBends(actual.tracks) + countBends(tracks) > 1_048_576)
      throw new IntegrationError('precondition', 'reference_import_pitch_bend_limit');
    const assignments = tracks.map(({ channel, notes, cc, pitch_bend, name }, index) => ({
      track_id: prefix + sorted[index], name, kind: 'midi', role: selected[index].role,
      notes: notes.map(note => ({ ...note, channel })),
      cc: cc.map(event => ({ ...event, channel: event.channel ?? channel })),
      pitch_bend: pitch_bend.map(event => ({ ...event, channel: event.channel ?? channel })),
    }));
    const timelineWrite = timeline && {
      bpm: timeline.bpm, numerator: timeline.numerator, denominator: timeline.denominator, tempo_map: timeline.tempo_map,
    };
    const plan: ReferenceImportPlan = {
      signature, digestVersion: 2, tracks: assignments.map(track => ({ id: track.track_id, digest: referenceImportTrackDigest(track, true) })),
      ...(timelineWrite ? { timeline: referenceImportTimelineDigest({ ...timelineWrite, meter_map: actual.timeline.meter_map }) } : {}),
    };
    signal?.throwIfAborted();
    await receipts.write(plan, false);
    try {
      await this.context.adapter.call('project_apply', { mode: 'merge', project: {
        tracks: assignments, ...(timelineWrite ? { timeline: timelineWrite } : {}),
      } }, input.expected_revision, undefined, 60_000);
    } catch (error) {
      if (error instanceof IntegrationError && ['uncertain', 'partial_failure'].includes(error.category)) {
        const receipt = await reconcile(plan);
        if (receipt.status !== 'succeeded') this.context.requireRecovery();
        return receipt;
      }
      await receipts.discard();
      throw error;
    }
    plan.committedRevision = this.context.adapter.getRevision();
    await receipts.write(plan, true).catch(() => {}); // A pending receipt remains recoverable from actual objects.
    return result('succeeded', assignments.map(track => track.track_id), !!timeline, plan.committedRevision);
  }

  async handleStyleTool(input: any, signal?: AbortSignal): Promise<any> {
    switch (input.action) {
      case 'learn_reference_bundle': {
        signal?.throwIfAborted();
        const previous = input.staged_ref ? undefined : input.preview_id
          ? await this.context.referenceBundles.getPreview(input.preview_id) : await this.context.referenceBundles.get(input.bundle_id);
        if (previous && (isAudioReference(previous) || previous.manifest.validity !== 'valid'))
          throw new IntegrationError('precondition', 'valid_midi_reference_required');
        const source = previous?.skeleton ?? parseMidiBuffer(await this.context.sandbox.midiStaging().read(input));
        const sha = previous?.manifest.source_sha256 ?? input.source_sha256;
        const current = await this.context.referenceBundles.midiCalibration(sha);
        const overrides = input.midi_overrides ?? current.overrides;
        const revision = current.revision + Number(this.context.requestSignature(overrides) !== this.context.requestSignature(current.overrides));
        const bundle = extractMidiReference(source, sha, previous?.manifest.name ?? input.name ?? 'MIDI', { revision, overrides });
        signal?.throwIfAborted();
        return this.context.sandbox.sanitize(this.context.referenceBundles.preview(bundle));
      }
      case 'list_reference_bundles': {
        const bundles = await this.context.referenceBundles.list();
        return this.context.sandbox.sanitize({
          report_kind: 'reference_bundle_list', bundles: bundles.map(({ manifest }) => manifest),
          bundle_names: Object.fromEntries(bundles.map(b => [b.manifest.bundle_id, isAudioReference(b) ? b.style.name : b.manifest.name])),
          ...(input.include_harmony_sources ? {
            harmony_sources: bundles.filter(isAudioReference).flatMap(({ manifest, skeleton, style }) => {
              if (manifest.validity !== 'valid') return [];
              const ranges = referenceHarmonyRanges(skeleton.bars);
              if (!ranges.length) return [];
              return [{
                bundle_id: manifest.bundle_id, name: style.name, source_sha256: manifest.source_sha256,
                calibration_revision: manifest.calibration.revision,
                analyzed_range_seconds: manifest.analyzed_range_seconds,
                last_bar: skeleton.bars.reduce((last, bar) => Math.max(last, bar.index + 1), 0),
                usable_bar_ranges: ranges,
              }];
            }),
          } : {}),
        });
      }
      case 'get_reference_bundle':
        return this.context.sandbox.sanitize({ report_kind: 'reference_bundle', bundle: input.preview_id
          ? await this.context.referenceBundles.getPreview(input.preview_id) : await this.context.referenceBundles.get(input.bundle_id) });
      case 'export_reference_fact_draft': {
        const bundle = input.preview_id ? await this.context.referenceBundles.getPreview(input.preview_id) : await this.context.referenceBundles.get(input.bundle_id);
        if (!isAudioReference(bundle)) return midiSkillDraft(bundle);
        if (!input.preview_id && bundle.manifest.validity === 'valid' &&
            (!bundle.fact_profile || !hasReferenceHarmonyEvidence(bundle.skeleton.harmonic_evidence))) {
          throw new IntegrationError('precondition', 'reference_fact_and_harmony_evidence_required');
        }
        return exportReferenceFactSkillDraft(bundle);
      }
      case 'import_reference_tracks':
        return this.importReferenceTracks(input, signal);
      case 'save_reference_bundle':
        return this.context.sandbox.sanitize(await this.context.referenceBundles.savePreview(input.preview_id, { ...input, signal }));
      case 'invalidate_reference_bundles':
        return this.context.sandbox.sanitize(await this.context.referenceBundles.invalidate(input.source_sha256, input.analyzed_range_seconds, input.overrides));
      case 'suggest_reference_packs': {
        const bundle = input.preview_id ? await this.context.referenceBundles.getPreview(input.preview_id) : await this.context.referenceBundles.get(input.bundle_id);
        if (!isAudioReference(bundle)) throw new IntegrationError('precondition', 'audio_reference_required');
        if (bundle.manifest.validity !== 'valid') throw new IntegrationError('conflict', 'reference_bundle_invalidated');
        const listed = await this.context.adapter.call('sound_pack_list');
        const catalog = await this.context.adapter.call('sound_catalog');
        const sounds: any[] = catalog.resources ?? [];
        const registered: ReferencePackMetadata[] = (listed.packs ?? []).map((pack: any) => ({
          pack_id: pack.pack_id, name: pack.name, formats: [],
          roles: Object.fromEntries(Object.entries(pack.roles ?? {}).map(([role, raw]) => {
            const binding = raw as any;
            const sound = sounds.find((sound) => sound.sound_id === binding.sound_id);
            const preset = sound?.presets?.find((preset: any) => preset.preset_id === binding.preset_id);
            return [role, { sound_id: binding.sound_id, preset_id: binding.preset_id,
              ...(Number.isInteger(preset?.program) ? { program: preset.program } : {}),
              ...(sound?.format ? { format: sound.format } : {}),
              available: sound?.availability === 'available' && (!binding.preset_id || !!preset) }];
          })),
        }));
        const metadata = new Map((input.pack_candidates ?? []).map((pack: ReferencePackMetadata) => [pack.pack_id, pack]));
        for (const pack of registered) metadata.set(pack.pack_id, pack);
        const registry = await loadOpenSoundIndex().catch(() => undefined);
        const installable = registry && suggestInstallablePacks(bundle.manifest.sound_palette_hint, registry.index,
          new Set(registered.filter((pack) => Object.keys(pack.roles).length > 0 &&
            Object.values(pack.roles).every((binding) => binding.available)).map((pack) => pack.pack_id)),
          [bundle.style.name, ...bundle.style.tags]);
        return this.context.sandbox.sanitize({ report_kind: 'reference_pack_suggestions', bundle_id: bundle.manifest.bundle_id,
          suggestions: suggestReferencePacks(bundle.manifest.sound_palette_hint, [...metadata.values()] as ReferencePackMetadata[]),
          ...(installable?.length ? { installable_suggestions: installable } : {}) });
      }

      case 'list': {
        const styles = await this.context.styles.list({ tag: input.tag, source: input.source });
        return this.context.sandbox.sanitize({
          count: styles.length,
          styles: styles.map((s) => ({
            style_id: s.style_id,
            name: s.name,
            source: s.source,
            builtin: s.builtin,
            tags: s.tags,
            default_bpm: s.default_bpm,
            bpm_range: s.bpm_range,
            key_hint: s.key_hint,
            mode_hint: s.mode_hint,
            swing_ratio: s.swing_ratio,
          })),
        });
      }
      case 'get':
        return this.context.sandbox.sanitize({ profile: await this.context.styles.get(input.style_id) });
      case 'learn_midi': {
        let learned;
        if (input.from_current_session) {
          const sum = await this.context.summary({ include_notes: true });
          const parsed = this.summaryToParsedMidi(sum);
          learned = extractStyleProfileFromParsedMidis([parsed], {
            style_id: input.save_as ?? input.style_id,
            name: input.name,
            tags: input.tags,
          });
        } else {
          const paths: string[] = Array.isArray(input.reference_paths)
            ? input.reference_paths
            : input.reference_path
              ? [input.reference_path]
              : input.artifact
                ? [input.artifact]
                : [];
          if (!paths.length) throw new IntegrationError('invalid_input', 'reference_paths_required');
          const buffers: Buffer[] = [];
          for (const p of paths) buffers.push(await this.resolveMidiBuffer(input, p));
          learned = extractStyleProfileFromMidi(buffers, {
            style_id: input.save_as ?? input.style_id,
            name: input.name,
            tags: input.tags,
          });
        }
        let saved = false;
        if (input.save_as || input.save) {
          learned.profile = await this.context.styles.save(learned.profile, Boolean(input.overwrite));
          saved = true;
        }
        return this.context.sandbox.sanitize({ ...learned, saved });
      }
      case 'save': {
        if (!input.profile) throw new IntegrationError('invalid_input', 'profile_required');
        const profile = await this.context.styles.save(input.profile as StyleProfile, Boolean(input.overwrite));
        return this.context.sandbox.sanitize({ saved: true, profile });
      }
      case 'update': {
        if (!input.style_id) throw new IntegrationError('invalid_input', 'style_id_required');
        const profile = await this.context.styles.update(input.style_id, input.patch ?? {});
        return this.context.sandbox.sanitize({ updated: true, profile });
      }
      case 'delete':
        if (!input.style_id) throw new IntegrationError('invalid_input', 'style_id_required');
        return this.context.sandbox.sanitize(await this.context.styles.delete(input.style_id));
      case 'blend': {
        if (!input.style_a || !input.style_b || !input.new_style_id) {
          throw new IntegrationError('invalid_input', 'style_a_style_b_new_style_id_required');
        }
        const profile = await this.context.styles.blend({
          style_a: input.style_a,
          style_b: input.style_b,
          weight_a: input.weight_a ?? 0.5,
          new_style_id: input.new_style_id,
          name: input.name,
          save: input.save !== false,
        });
        return this.context.sandbox.sanitize({ blended: true, profile });
      }
      case 'arranger_list': {
        const arrangers = (await this.context.arrangers.list(input)).map(arrangerMetadata);
        return this.context.sandbox.sanitize({ count: arrangers.length, arrangers });
      }
      case 'seam_list':
        return this.context.sandbox.sanitize(listAvailableSeams());
      case 'arranger_get':
        return this.context.sandbox.sanitize({ arranger: arrangerMetadata(await this.context.arrangers.get(input.arranger_id)) });
      case 'arranger_delete':
        return this.context.arrangers.delete(input.arranger_id);
      case 'learn_arranger': {
        const options = {
          arranger_id: input.save_as ?? input.arranger_id, name: input.name, tags: input.tags,
          supported_styles: input.style_id ? [input.style_id] : undefined,
          supported_forms: input.form_id ? [input.form_id] : undefined,
          role_overrides: input.role_overrides,
        };
        let learned;
        if (input.from_current_session) {
          const sum = await this.context.summary({ include_notes: true });
          if (sum.tracks.some((track: any) => track.kind === 'midi' && (!Array.isArray(track.notes) ||
              !Array.isArray(track.cc) || (typeof track.note_count === 'number' && track.note_count !== track.notes.length)))) {
            throw new IntegrationError('precondition', 'arranger_reference_midi_readback_unavailable');
          }
          learned = extractArrangerPatternFromParsedMidis([this.summaryToParsedMidi(sum)], options);
        } else {
          const paths: string[] = input.reference_paths ?? [input.reference_path ?? input.artifact].filter(Boolean);
          if (!paths.length) throw new IntegrationError('invalid_input', 'reference_paths_required', false,
            'provide_reference_paths_or_from_current_session');
          const buffers = [];
          for (const file of paths) buffers.push(await this.resolveMidiBuffer(input, file));
          learned = extractArrangerPatternFromMidi(buffers, options);
        }
        const saved = Boolean(input.save_as || input.save);
        if (saved) {
          if (learned.confidence_level === 'heuristic_low_confidence' && input.allow_low_confidence_save !== true) {
            throw new IntegrationError('invalid_input', 'low_confidence_arranger_requires_review', false,
              'inspect_learned_arranger_or_set_allow_low_confidence_save',
              { overall_confidence: learned.overall_confidence, degradation_flags: learned.degradation_flags });
          }
          learned.spec = await this.context.arrangers.save(learned.spec, Boolean(input.overwrite));
        }
        return this.context.sandbox.sanitize({ ...learned, saved });
      }
      case 'blueprint': {
        if (input.style_recipe) return this.context.sandbox.sanitize(await this.recipeBlueprint(input.style_recipe, {
          total_bars: input.total_bars, key: input.key, bpm: input.bpm, meter: input.meter,
        }));
        const result = await this.compileBlueprint(input);
        this.context.adoptBlueprint(result.blueprint);
        return this.context.sandbox.sanitize(result);
      }
      case 'form_list': {
        const forms = await this.context.forms.list({ tag: input.tag, source: input.source });
        return this.context.sandbox.sanitize({
          count: forms.length,
          forms: forms.map((f) => ({
            form_id: f.form_id,
            name: f.name,
            source: f.source,
            builtin: f.builtin,
            tags: f.tags,
            default_total_bars: f.default_total_bars,
            anchor_section_id: f.anchor_section_id,
            section_count: f.sections.length,
            evidence_layer: f.evidence_layer,
          })),
        });
      }
      case 'form_get': {
        if (!input.form_id) {
          throw new IntegrationError('invalid_input', 'form_id_required', false, 'provide_form_id_for_form_get');
        }
        return this.context.sandbox.sanitize({ form: await this.context.forms.get(input.form_id) });
      }
      case 'form_save': {
        if (!input.form_profile || typeof input.form_profile !== 'object') {
          throw new IntegrationError('invalid_input', 'form_profile_required', false, 'provide_form_profile_for_form_save');
        }
        const form = await this.context.forms.save(input.form_profile as FormProfile, Boolean(input.overwrite));
        return this.context.sandbox.sanitize({ saved: true, form });
      }
      case 'form_update': {
        if (!input.form_id) {
          throw new IntegrationError('invalid_input', 'form_id_required', false, 'provide_form_id_for_form_update');
        }
        if (!input.form_patch || typeof input.form_patch !== 'object') {
          throw new IntegrationError('invalid_input', 'form_patch_required', false, 'provide_form_patch_for_form_update');
        }
        const form = await this.context.forms.update(input.form_id, input.form_patch as Partial<FormProfile>);
        return this.context.sandbox.sanitize({ updated: true, form });
      }
      case 'form_delete': {
        if (!input.form_id) {
          throw new IntegrationError('invalid_input', 'form_id_required', false, 'provide_form_id_for_form_delete');
        }
        return this.context.sandbox.sanitize(await this.context.forms.delete(input.form_id));
      }
      case 'learn_form': {
        let learned;
        if (input.from_current_session) {
          const sum = await this.context.summary({ include_notes: true });
          const parsed = this.summaryToParsedMidi(sum);
          learned = learnFormFromParsedMidis([parsed], {
            form_id: input.save_as ?? input.form_id,
            name: input.name,
            tags: input.tags,
            min_confidence: input.min_confidence,
          });
        } else {
          const paths: string[] = Array.isArray(input.reference_paths)
            ? input.reference_paths
            : input.reference_path
              ? [input.reference_path]
              : input.artifact
                ? [input.artifact]
                : [];
          if (!paths.length) {
            throw new IntegrationError('invalid_input', 'reference_paths_required', false, 'provide_reference_paths_or_from_current_session');
          }
          const buffers: Buffer[] = [];
          for (const p of paths) buffers.push(await this.resolveMidiBuffer(input, p));
          learned = learnFormFromMidiBuffers(buffers, {
            form_id: input.save_as ?? input.form_id,
            name: input.name,
            tags: input.tags,
            min_confidence: input.min_confidence,
          });
        }

        let saved = false;
        if (input.save_as || input.save) {
          if (learned.confidence_level === 'heuristic_low_confidence' && input.allow_low_confidence_save !== true) {
            throw new IntegrationError(
              'invalid_input',
              'low_confidence_form_requires_review',
              false,
              'inspect_learned_form_without_save_as_or_set_allow_low_confidence_save',
              {
                overall_confidence: learned.overall_confidence,
                degradation_flags: learned.degradation_flags,
                coverage: learned.measured_bar_summary.coverage,
              },
            );
          }
          learned.profile = await this.context.forms.save(learned.profile, Boolean(input.overwrite));
          saved = true;
        }
        return this.context.sandbox.sanitize({ ...learned, saved });
      }
      default:
        throw new IntegrationError('invalid_input', `unknown_style_action:${input.action}`);
    }
  }

  async handleArrangement(input: any, signal?: AbortSignal, binding?: Record<string, unknown>): Promise<any> {
    switch (input.action) {
      case 'setup_from_blueprint': {
        if (!input.style_id) {
          throw new IntegrationError('invalid_input', 'style_id_required', false, 'provide_style_id_for_setup_from_blueprint');
        }
        const sessionId = this.context.sid(input);
        const { blueprint, arranger_meta, arrangement_spec } = await this.compileBlueprint(input);
        const glueRoles = arranger_meta?.arranger_id === 'jazz_combo' ? [] : arranger_meta?.glue_roles ?? [];
        const roles: string[] = input.roles?.length ? input.roles : ['drums', 'bass', 'harmony', 'lead', ...glueRoles];
        const trackPlans = roles.map((role) => {
          const rp = blueprint.role_profiles[role] ?? blueprint.role_profiles.harmony;
          if (!rp?.sound_id || !rp.preset_id || !Number.isFinite(rp.volume_db) || !Number.isFinite(rp.pan)) {
            throw new IntegrationError('invalid_input', 'invalid_blueprint_role_profile', false,
              'check_style_role_profiles', { role });
          }
          const trackName = role.charAt(0).toUpperCase() + role.slice(1);
          return { role, rp, trackName };
        });
        const engineKind = this.context.adapter.getEngineKind();
        if (!this.context.adapter.supportsMixBusesV1()) {
          throw new IntegrationError('unavailable', 'mix_buses_v1_required');
        }
        await this.context.adapter.call('timeline_set', { bpm: blueprint.bpm, ...blueprint.meter });
        const created: Array<{ role: string; track_id: string; name: string; sound_id: string; preset_id: string }> = [];
        const { roles: roleMap, recordRole } = this.context.beginBlueprintSetup(sessionId);
        for (const { role, rp, trackName } of trackPlans) {
          const tr = await this.context.adapter.call('track_create', { kind: 'midi', name: trackName });
          recordRole(tr.track_id, role.toLowerCase());
          await this.context.adapter.call('sound_bind', {
            track_id: tr.track_id,
            sound_id: rp.sound_id,
            preset_id: rp.preset_id,
            allow_fallback: true,
          });
          created.push({
            role,
            track_id: tr.track_id,
            name: trackName,
            sound_id: rp.sound_id,
            preset_id: rp.preset_id,
          });
        }
        let soundboxMixApplied: { tracks_updated: number; reverbs_attached: number } | undefined;
        const plan = authorizedMixPlan(input, arrangement_spec,
          created.map(({ role, track_id }) => ({ role, track_id, channel: 0 })), blueprint,
          { engineKind, profile: input.soundbox_mix_profile ?? 'v31_basic' });
        const tracks = created.map(({ track_id }, index) => {
          const { rp } = trackPlans[index]!;
          const mix = plan?.tracks[index];
          return { track_id, mix: { gain_db: rp.volume_db, pan: mix?.pan ?? rp.pan },
            ...(mix && { effects: replaceMixEffects([], { eq: mix.eq, reverb: mix.reverb && { ...mix.reverb } }) }) };
        });
        let master;
        if (plan?.master_limiter || plan?.master_compressor) {
          const { effects } = await this.context.adapter.call('effect_query', { track_id: 'master' });
          master = { effects: replaceMixEffects(effects, {
            ...(plan.master_compressor && { compressor: plan.master_compressor }),
            ...(plan.master_limiter && { limiter: plan.master_limiter }),
          }) };
        }
        await this.context.compositeMix({ operation_id: input.operation_id }, { tracks, master }, binding, true);
        if (plan) soundboxMixApplied = { tracks_updated: tracks.length,
          reverbs_attached: plan.tracks.filter(t => t.reverb).length };
        this.context.setBlueprintSetup(sessionId, {
          blueprint: structuredClone(blueprint),
          arrangementSpec: structuredClone(arrangement_spec),
          revision: this.context.adapter.getRevision(),
          useGenericSeams: arranger_meta?.arranger_id === GENERIC_SEAM_ARRANGER_ID,
        });
        this.context.adoptBlueprint(blueprint);
        return this.context.sandbox.sanitize({
          style_id: blueprint.style_id,
          form_id: blueprint.form_id,
          bpm: blueprint.bpm,
          tracks: created,
          role_map: Object.fromEntries(roleMap),
          ...(arranger_meta ? { arranger_meta } : {}),
          blueprint,
          arrangement_spec,
          ...(soundboxMixApplied ? { soundbox_mix_applied: soundboxMixApplied } : {}),
        });
      }
      case 'copy_section': {
        if (
          typeof input.src_start_bar !== 'number' ||
          typeof input.src_end_bar !== 'number' ||
          typeof input.dst_start_bar !== 'number'
        ) {
          throw new IntegrationError(
            'invalid_input',
            'copy_section_bars_required',
            false,
            'provide_src_start_bar_src_end_bar_and_dst_start_bar',
          );
        }
        const sum = await this.context.summary({ include_notes: true });
        const tl = validateTimeline(sum.timeline ?? {});
        const srcStartBeat = barsToBeats(tl, input.src_start_bar);
        const srcEndBeat = barsToBeats(tl, input.src_end_bar);
        const dstStartBeat = barsToBeats(tl, input.dst_start_bar);
        const spanBars = input.src_end_bar - input.src_start_bar;
        const dstEndBar = input.dst_start_bar + spanBars;
        const dstEndBeat = barsToBeats(tl, dstEndBar);

        if (spanBars <= 0) {
          throw new IntegrationError('invalid_input', 'invalid_copy_section_range');
        }
        if (input.dst_start_bar < input.src_end_bar - 1e-6 && dstEndBar > input.src_start_bar + 1e-6) {
          throw new IntegrationError('invalid_input', 'overlapping_copy_range', false, 'choose_non_overlapping_dst_start_bar');
        }

        const allMidiTracks: any[] = (sum.tracks ?? []).filter((t: any) => t.kind === 'midi');
        const requestedIds: string[] = input.track_ids ?? [];
        const initialTracks = requestedIds.length
          ? allMidiTracks.filter((t: any) => requestedIds.includes(t.track_id))
          : allMidiTracks;
        if (!initialTracks.length || requestedIds.some((id) => !initialTracks.some((t: any) => t.track_id === id))) {
          throw new IntegrationError('invalid_input', 'no_matching_midi_tracks', false, 'check_track_ids_via_music_inspect');
        }
        const roleMap = this.context.rolesFor(sum.session_id);
        const excludedRoles = new Set<string>((input.exclude_roles ?? []).map((role: string) => role.toLowerCase()));
        const excludedTrackIds: string[] = [];
        const targetTracks = initialTracks.filter((track: any) => {
          const role = track.role ?? roleMap?.get(track.track_id);
          if (!role) {
            if (excludedRoles.size && !requestedIds.length) throw new IntegrationError('precondition', 'copy_section_role_unresolved',
              false, 'specify_track_ids_explicitly_to_copy_unclassified_tracks', { track_id: track.track_id });
            return true;
          }
          if (excludedRoles.has(role.toLowerCase())) {
            excludedTrackIds.push(track.track_id);
            return false;
          }
          return true;
        });
        if (!targetTracks.length) return this.context.sandbox.sanitize({
          copied_notes: 0, excluded_track_ids: excludedTrackIds, effective_track_ids: [],
          role_resolution_confidence: 'authoritative', no_op_reason: 'all_tracks_excluded',
          revision: this.context.adapter.getRevision(),
        });

        const doubleOctaveRoles = new Set<string>(input.double_octave_roles?.map((r: string) => r.toLowerCase()));
        const replaceTarget = input.replace_target ?? !this.context.explicitCopyTargets;
        const includeCc = input.include_cc !== false;
        const warnings: string[] = [];
        const plans = targetTracks.map((track: any) => {
          const trackId: string = track.track_id;
          const role = track.role ?? roleMap?.get(trackId) ?? inferRoleFromTrack(track);
          const isDrums = role === 'drums';
          const channel: number = track.sound_binding?.midi_channel ?? (isDrums ? 9 : 0);
          const baseline = this.midiBaseline(track, channel, 'copy_section');
          const notes: Note[] = track.notes;
          const cc: ControlChange[] = track.cc;
          if (this.context.explicitCopyTargets && input.replace_target === undefined &&
              (notes.some(n => n.start < dstEndBeat && n.start + n.length > dstStartBeat) ||
               (includeCc && cc.some(c => c.beat >= dstStartBeat && c.beat < dstEndBeat)))) {
            throw new IntegrationError('precondition', 'copy_section_destination_occupied', false,
              'ask_user_to_merge_or_replace_then_set_replace_target_false_or_true',
              { track_id: trackId, dst_start_bar: input.dst_start_bar, dst_end_bar: dstEndBar });
          }
          const targetOverhang = notes.filter((n) => n.start + n.length > dstStartBeat + 1e-6 &&
            n.start < dstEndBeat - 1e-6 && (n.start < dstStartBeat - 1e-6 || n.start + n.length > dstEndBeat + 1e-6));
          if (targetOverhang.length) {
            warnings.push(`track ${trackId} has ${targetOverhang.length} existing overhanging note(s) crossing target [${input.dst_start_bar}, ${dstEndBar})`);
          }
          const transformed = copySectionEvents({
            notes,
            cc,
            src_start_beat: srcStartBeat,
            src_end_beat: srcEndBeat,
            dst_start_beat: dstStartBeat,
            is_drums: isDrums,
            include_cc: includeCc,
            overhang_policy: input.overhang_policy as OverhangPolicy | undefined,
            close_sustain_cc64: input.close_sustain_cc64 !== false,
            transpose_semitones: input.transpose_semitones,
            velocity_scale: input.velocity_scale,
            density_scale: input.density_scale,
            double_octave: doubleOctaveRoles.has(role),
            default_channel: channel,
          });
          if (this.context.explicitCopyTargets && input.replace_target === false && transformed.cc.length) {
            // midi_edit overwrites CCs sharing a beat, controller and channel. Merge keeps the destination value.
            const key = (c: ControlChange) => `${c.beat}:${c.controller}:${c.channel ?? channel}`;
            const existing = new Set(cc.map(key));
            transformed.cc = transformed.cc.filter(c => !existing.has(key(c)));
          }
          return {
            trackId, role, channel, baseline, transformed,
            mayCreateUnobservedRegion: midiRegionCount(track) === undefined && !notes.length && !cc.length &&
              Boolean(transformed.notes.length || transformed.cc.length),
            backupNotes: structuredClone(windowNotes(notes, dstStartBeat, dstEndBeat)),
            backupCc: structuredClone(windowCc(cc, dstStartBeat, dstEndBeat)),
          };
        });

        const attempted: typeof plans = [];
        const written: string[] = [];
        let totalCopiedNotes = 0;
        let totalClipped = 0;
        const sustainClosedTracks: string[] = [];
        const perTrackSummary: Array<{ track_id: string; role: string; copied_notes: number; copied_cc: number }> = [];
        const range = { start: dstStartBeat, end: dstEndBeat };

        try {
          for (const plan of plans) {
            const { trackId, role, transformed } = plan;
            if (replaceTarget || transformed.notes.length || transformed.cc.length) {
              attempted.push(plan);
              const events = { track_id: trackId, notes: transformed.notes, ...(includeCc ? { cc: transformed.cc } : {}) };
              if (replaceTarget) await this.context.adapter.call('midi_range_replace', { ...events, ...range });
              else await this.context.adapter.call('midi_edit', events);
              written.push(trackId);
            }
            totalCopiedNotes += transformed.notes.length;
            totalClipped += transformed.clipped_overhang_count;
            if (transformed.sustain_closed) sustainClosedTracks.push(trackId);
            perTrackSummary.push({ track_id: trackId, role, copied_notes: transformed.notes.length, copied_cc: transformed.cc.length });
          }
        } catch (error) {
          if (this.context.adapter.inCandidate()) throw error;
          const failedTrack = attempted.at(-1)?.trackId;
          const reread = () => this.readMidiTracks(sum.session_id);
          const current = await reread();
          const restoreAttempted: string[] = [];
          for (const plan of [...attempted].reverse()) {
            const track = current?.get(plan.trackId);
            const observed = trackMidiFingerprint(track, plan.channel);
            if (observed === undefined || observed === plan.baseline) continue;
            try {
              restoreAttempted.push(plan.trackId);
              await this.context.adapter.call('midi_range_replace', {
                track_id: plan.trackId,
                ...range,
                notes: plan.backupNotes,
                ...(includeCc ? { cc: plan.backupCc } : {}),
              });
            } catch {
              // A failed restore request can also have taken effect. Verify the terminal state below.
            }
          }
          const final = restoreAttempted.length ? await reread() : current;
          const verified = attempted.filter((plan) => !plan.mayCreateUnobservedRegion &&
            trackMidiFingerprint(final?.get(plan.trackId), plan.channel) === plan.baseline).map((plan) => plan.trackId);
          const restored = verified.length === attempted.length;
          throw new IntegrationError(
            restored ? 'partial_failure' : 'uncertain',
            'copy_section_write_failed',
            false,
            restored ? 'inspect_session_summary_before_retrying' : 'RECOVERY_REQUIRED_read_session_summary_before_any_write_retry',
            {
              rollback_status: restored ? 'rolled_back' : 'uncertain',
              baseline_revision: sum.revision,
              attempted_track_ids: attempted.map((plan) => plan.trackId),
              written_track_ids: written,
              failed_track_id: failedTrack,
              baseline_verified_track_ids: verified,
              rollback_attempted_track_ids: restoreAttempted,
              cause: this.context.errorResponse(error),
            },
          );
        }

        return this.context.sandbox.sanitize({
          src_start_bar: input.src_start_bar,
          src_end_bar: input.src_end_bar,
          dst_start_bar: input.dst_start_bar,
          dst_end_bar: dstEndBar,
          copied_notes: totalCopiedNotes,
          clipped_overhang_count: totalClipped,
          sustain_closed_tracks: sustainClosedTracks,
          tracks_updated: perTrackSummary,
          warnings,
          excluded_track_ids: excludedTrackIds,
          effective_track_ids: targetTracks.map((track: any) => track.track_id),
          role_resolution_confidence: initialTracks.every((track: any) => roleMap?.has(track.track_id))
            ? 'authoritative' : requestedIds.length ? 'explicit_track_ids' : 'heuristic',
          revision: this.context.adapter.getRevision(),
        });
      }
      case 'apply_arranger_stage':
        return this.applyArrangerStage(input);
      case 'rearrange_with_style':
        return this.rearrangeWithStyle(input, signal);
      case 'apply_transition': {
        if (typeof input.boundary_bar !== 'number' || !Number.isFinite(input.boundary_bar) || input.boundary_bar < 0) {
          throw new IntegrationError('invalid_input', 'boundary_bar_required', false, 'provide_non_negative_boundary_bar');
        }
        const kind = input.kind as TransitionPrimitiveKind | undefined;
        if (!kind) {
          throw new IntegrationError('invalid_input', 'transition_kind_required', false, 'choose_drum_fill_mute_drop_cc11_swell_cc11_fade_turnaround_bass_or_cymbal_crash');
        }
        const transitionBars = typeof input.transition_bars === 'number' ? input.transition_bars : 1;
        if (!Number.isFinite(transitionBars) || transitionBars < 0.5 || transitionBars > 2) {
          throw new IntegrationError('invalid_input', 'invalid_transition_bars', false, 'use_transition_bars_between_0.5_and_2');
        }

        const sid = this.context.sid(input);
        const sum = await this.context.summary({ include_notes: true });
        const tl = validateTimeline(sum.timeline ?? {});
        const boundaryBeat = barsToBeats(tl, input.boundary_bar);
        const windowBeats = barsToBeats(tl, transitionBars);
        const allMidiTracks: any[] = (sum.tracks ?? []).filter((t: any) => t.kind === 'midi');

        const explicitIds: string[] = [...new Set<string>(input.track_ids ?? [])].sort();
        const explicit = explicitIds.length > 0;
        const seed: number = input.seed ?? 42;
        const rootPitch: number | undefined = input.target_root_pitch ?? (kind === 'turnaround_bass' ? 36 : undefined);
        const sampleEv = generateTransitionEvents({
          kind, boundary_beat: boundaryBeat, window_beats: windowBeats, target_root_pitch: rootPitch, seed,
        });
        const winStart = sampleEv.window_start_beat;
        const winEnd = sampleEv.window_end_beat;
        const givenTransitionId: string | undefined = input.transition_id?.trim() || undefined;
        const request = [kind, input.boundary_bar, transitionBars, explicitIds, seed, rootPitch];
        const targetTracks = allMidiTracks
          .filter((t) => !explicit || explicitIds.includes(t.track_id))
          .map((track) => {
            const role = track.role ?? this.context.rolesFor(sum.session_id)?.get(track.track_id) ?? inferRoleFromTrack(track);
            return {
              trackId: String(track.track_id), role, track,
              channel: Number(track.sound_binding?.midi_channel ?? (role === 'drums' ? 9 : 0)),
            };
          })
          .sort((a, b) => a.trackId < b.trackId ? -1 : a.trackId > b.trackId ? 1 : 0);
        const applicableTracks = targetTracks.filter((t) => transitionAllowsRole(kind, t.role, explicit));
        const signature = this.context.requestSignature([request, winStart, winEnd,
          applicableTracks.map(({ trackId, channel, role }) => [trackId, channel, role])]);
        const transitionId = givenTransitionId ?? `tr_${crypto.createHash('sha256').update(signature).digest('hex').slice(0, 12)}`;
        const cacheKey = JSON.stringify([sid, transitionId]);
        const cached = this.context.transitionReceipt(cacheKey);
        if (cached && cached.signature !== signature) {
          throw new IntegrationError('conflict', 'transition_id_conflict', false, 'use_a_new_transition_id_for_different_arguments');
        }
        if (explicit) {
          for (const trackId of explicitIds) {
            if (!targetTracks.some((t) => t.trackId === trackId)) {
              throw new IntegrationError('invalid_input', 'transition_track_not_found', false,
                'check_track_ids_via_music_inspect', { track_id: trackId });
            }
            if (!applicableTracks.some((t) => t.trackId === trackId)) {
              throw new IntegrationError('invalid_input', 'transition_track_role_mismatch', false,
                'choose_tracks_suitable_for_the_transition', { track_id: trackId, kind });
            }
          }
        }
        if (!applicableTracks.length) {
          throw new IntegrationError('invalid_input', `no_target_tracks_for_transition:${kind}`, false,
            'pass_explicit_track_ids_or_create_matching_role_tracks');
        }

        const fingerprint = (track: any, channel: number) => {
          if (!Array.isArray(track?.notes) || !Array.isArray(track?.cc)) return undefined;
          const notes = track.notes.filter((n: Note) => n.start < winEnd - 1e-6 && n.start + n.length > winStart + 1e-6);
          return midiFingerprint(notes, windowCc(track.cc, winStart, winEnd), channel);
        };

        const preFingerprints = applicableTracks.map(({ track, channel }) => fingerprint(track, channel));
        if (preFingerprints.includes(undefined)) {
          throw new IntegrationError('precondition', 'transition_midi_readback_unavailable', true, 'inspect_track_midi_before_retrying');
        }
        if (cached?.result && cached.fingerprint === JSON.stringify(preFingerprints)) {
          return this.context.sandbox.sanitize({
            ...cached.result,
            idempotent_hit: true,
            revision: this.context.adapter.getRevision(),
          });
        }

        const plans = applicableTracks.map(({ trackId, role, channel, track }, index) => {
          const generated = generateTransitionEvents({
            kind, boundary_beat: boundaryBeat, window_beats: windowBeats, channel,
            target_root_pitch: rootPitch, seed: seed + index,
          });
          const existingNotes = windowNotes(track.notes, winStart, winEnd);
          const existingCc = windowCc(track.cc, winStart, winEnd);
          const notes = mergeTransitionNotes(existingNotes, generated, kind, channel, track.notes);
          const cc = generated.cc.length
            ? [...existingCc.filter((c) => c.controller !== 11 || (c.channel ?? channel) !== channel), ...generated.cc]
              .sort((a, b) => a.beat - b.beat || a.controller - b.controller)
            : undefined;
          return {
            trackId, role, channel, notes, cc, baseline: preFingerprints[index],
            addedNotes: generated.clear_existing_notes ? notes.length : notes.length - existingNotes.length,
            addedCc: generated.cc.length,
            removedNotes: generated.clear_existing_notes ? existingNotes.length : 0,
          };
        });
        this.context.rememberTransition(cacheKey, { signature });
        const affectedTracks: Array<{ track_id: string; role: string; added_notes: number; added_cc: number; removed_notes: number }> = [];
        const attempted: string[] = [];
        let failedTrackId: string | undefined;
        const readback = async () => {
          const current = await this.context.summary({ include_notes: true });
          if (current.session_id !== sum.session_id) throw new IntegrationError('uncertain', 'transition_session_changed');
          return new Map<string, any>(current.tracks.map((track: any) => [track.track_id, track]));
        };

        let postFingerprints: Array<string | undefined>;
        try {
          for (const plan of plans) {
            const { trackId, role, notes, cc, addedNotes, addedCc, removedNotes } = plan;
            if (addedNotes || addedCc || removedNotes) {
              attempted.push(trackId);
              failedTrackId = trackId;
              await this.context.adapter.call('midi_range_replace', {
                track_id: trackId, start: winStart, end: winEnd, notes, ...(cc ? { cc } : {}),
              });
              failedTrackId = undefined;
            }
            affectedTracks.push({ track_id: trackId, role, added_notes: addedNotes, added_cc: addedCc, removed_notes: removedNotes });
          }

          const postTracks = await readback();
          postFingerprints = plans.map(({ trackId, channel }) => fingerprint(postTracks.get(trackId), channel));
          if (postFingerprints.includes(undefined)) throw new IntegrationError('uncertain', 'transition_readback_unavailable');
        } catch (error) {
          if (this.context.adapter.inCandidate()) throw error;
          const observed = await readback().catch(() => undefined);
          const affectedTrackIds = new Set(affectedTracks.map((t) => t.track_id));
          const trackStatuses = plans.map((plan) => {
            const after = fingerprint(observed?.get(plan.trackId), plan.channel);
            const status = !attempted.includes(plan.trackId) ? 'not_written'
              : after !== undefined ? (after === plan.baseline ? 'unchanged' : 'changed')
              : affectedTrackIds.has(plan.trackId) ? 'write_acknowledged' : 'uncertain';
            return { track_id: plan.trackId, status };
          });
          const uncertain = trackStatuses.some((t) => t.status === 'uncertain' || t.status === 'write_acknowledged');
          throw new IntegrationError(
            uncertain ? 'uncertain' : 'partial_failure', 'apply_transition_write_failed', false,
            'RECOVERY_REQUIRED_read_session_summary_before_any_write_retry', {
              transition_id: transitionId,
              failed_track_id: failedTrackId,
              attempted_track_ids: attempted,
              changed_track_ids: trackStatuses.filter((t) => t.status === 'changed').map((t) => t.track_id),
              affected_tracks: affectedTracks,
              track_statuses: trackStatuses,
              cause: this.context.errorResponse(error),
            },
          );
        }
        const resultPayload = {
          transition_id: transitionId,
          idempotent_hit: false,
          kind,
          boundary_bar: input.boundary_bar,
          transition_bars: transitionBars,
          window_beats: [winStart, winEnd],
          transition_events: affectedTracks.reduce((total, t) => total + t.added_notes + t.added_cc, 0),
          removed_notes_count: affectedTracks.reduce((total, t) => total + t.removed_notes, 0),
          affected_tracks: affectedTracks,
          revision: this.context.adapter.getRevision(),
        };
        this.context.rememberTransition(cacheKey, { signature, fingerprint: JSON.stringify(postFingerprints), result: resultPayload });
        return this.context.sandbox.sanitize(resultPayload);
      }
      default:
        throw new IntegrationError('invalid_input', `unknown_arrange_action:${input.action}`);
    }
  }
}
