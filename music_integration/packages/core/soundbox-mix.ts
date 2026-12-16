import type { AccompanimentTrack } from './arranger-engine.js';
import { soundboxRoleBalance, type SoundboxBalancePolicy } from './arrangement-seam-core.js';
import type { ArrangementSpec } from './arrangement-spec.js';
import { resolveRecipeSection } from './style-recipe.js';
import type { StyleBlueprint } from './style-engine.js';

export interface SoundboxReverbPlan { readonly blend: number; readonly room_size: number }
export type SoundboxMixProfile = 'v31_basic' | 'v32_glued' | 'dry_lofi' | 'wide_cinematic' | 'live_jazz';

export function cabinetEqForPreset(eq: Record<string, number> | undefined,
  preset?: { preset_id?: string; label?: string; bank?: number; program?: number },
  previousPresetId?: string) {
  if (!preset || !(/^(?:sf2\.b0\.p|gm\.p?)(29|30)$/i.test(preset.preset_id ?? '') ||
      /overdriv|distort/i.test(`${preset.preset_id ?? ''} ${preset.label ?? ''}`) ||
      ((preset.bank ?? 0) === 0 && (preset.program === 29 || preset.program === 30)))) return eq;
  // Lite EQ centers the body band at 300 Hz and brackets 3–5 kHz with the 2.5 and 6 kHz bands.
  return {
    ...eq,
    enable: 1,
    // A sustained driven patch replacing a piano attack needs a lower input
    // level before stem calibration. Set an absolute trim, never accumulate it.
    ...(/^(gm\.piano|sf2\.b0\.p0)$/i.test(previousPresetId ?? '') ? { master_gain: -9 } : {}),
    band1_gain: Math.max(eq?.band1_gain ?? 0, 1.5),
    band3_gain: Math.min(eq?.band3_gain ?? 0, -4.5),
    band4_gain: Math.min(eq?.band4_gain ?? 0, -4),
    high_gain: Math.min(eq?.high_gain ?? 0, -5),
  };
}
export interface SoundboxTrackMixPlan {
  readonly track_id: string;
  readonly role: string;
  readonly pan: number;
  readonly eq?: Record<string, number>;
  readonly reverb?: SoundboxReverbPlan;
  readonly section_pan?: readonly { start_bar: number; pan: number }[];
  readonly gain_automation: readonly { section_id: string; start_bar: number; end_bar: number; gain_db: number }[];
}

const reverbByDepth: Readonly<Record<'front' | 'mid' | 'back', SoundboxReverbPlan>> = Object.freeze({
  front: Object.freeze({ blend: 0.08, room_size: 0.55 }),
  mid: Object.freeze({ blend: 0.18, room_size: 0.68 }),
  back: Object.freeze({ blend: 0.32, room_size: 0.8 }),
});

const gluedReverbByDepth = Object.freeze({
  front: Object.freeze({ blend: 0.03, room_size: 0.52 }),
  mid: Object.freeze({ blend: 0.08, room_size: 0.58 }),
  back: Object.freeze({ blend: 0.14, room_size: 0.64 }),
});

// Only the current command grants write access. A stored recipe is descriptive.
export interface MixPermissions {
  apply_soundbox_mix?: boolean;
  calibrate_band?: boolean;
  allow_master?: boolean;
  allow_effects?: boolean;
  allow_automation?: boolean;
}

export function authorizedMixPlan(input: MixPermissions, ...args: Parameters<typeof buildSoundboxMixPlan>) {
  if (input.apply_soundbox_mix !== true) return undefined;
  const plan = buildSoundboxMixPlan(...args);
  return input.allow_master && input.allow_effects ? plan : { ...plan, master_compressor: undefined, master_limiter: undefined };
}

export function buildSoundboxMixPlan(
  spec: ArrangementSpec, tracks: readonly AccompanimentTrack[], blueprint: StyleBlueprint,
  opts: { engineKind?: 'lite' | 'ardour'; profile?: SoundboxMixProfile; reverbScale?: number; widthScale?: number } = {},
): {
  readonly tracks: readonly SoundboxTrackMixPlan[];
  readonly master_compressor?: Record<string, number>;
  readonly master_limiter?: Record<string, number>;
} {
  const recipe = spec.style_recipe;
  const profile = opts.profile ?? recipe?.mix_layer.preset;
  const glued = profile === 'v32_glued';
  const dry = profile === 'dry_lofi';
  const wide = profile === 'wide_cinematic';
  const live = profile === 'live_jazz';
  const mandopop = blueprint.style_id === 'mandopop_ballad' || recipe?.harmony_layer.style_id === 'mandopop_ballad';
  const reverbScale = opts.reverbScale ?? recipe?.mix_layer.reverb_scale ?? 1;
  const widthScale = opts.widthScale ?? recipe?.mix_layer.width_scale ?? 1;
  const energies = spec.section_plans.map((section) => blueprint.sections.find((item) => (item.id ?? item.name) === section.section_id)?.energy_target ?? 0.5);
  const maxEnergy = Math.max(0.01, ...energies);
  return {
    tracks: tracks.map((track) => {
      const budget = spec.soundbox_budget[track.role];
      const depth = budget?.depth ?? 'mid';
      const eq: Record<string, number> | undefined = track.role === 'lead' ? { enable: 1, low_gain: -2, band4_gain: -1 }
        : track.role === 'bass' ? { enable: 1, low_gain: -1.5, band1_gain: -1.0 }
        : track.role === 'strings' && glued ? { enable: 1, low_gain: -4.0, band1_gain: -3.5 }
        : track.role === 'harmony' || track.role === 'strings'
          ? { enable: 1, low_gain: -2, band3_gain: -1.5, band4_gain: -1.5 } : undefined;
      const gentleEq: Record<string, number> = dry ? { enable: 1, low_gain: -1, high_gain: -2 }
        : wide ? { enable: 1, low_gain: -1.5, band1_gain: -1 }
        : { enable: 1, low_gain: -1, band3_gain: -0.75 };
      const roomDepth = track.role === 'lead' ? 'front' : track.role === 'harmony' ? 'mid' : track.role === 'strings' ? 'back' : depth;
      const reverb = dry ? undefined : glued
        ? track.role === 'bass' || track.role === 'drums' ? undefined : gluedReverbByDepth[roomDepth]
        : live ? (track.role === 'drums' || track.role === 'bass' ? undefined : { blend: 0.24, room_size: 0.72 })
        : wide ? (track.role === 'drums' ? undefined : { blend: 0.3, room_size: 0.9 })
        : track.role === 'drums' || depth === 'front' ? undefined : reverbByDepth[depth];
      const pan = (width: number) => Math.max(-1, Math.min(1, (budget?.pan ?? 0) * (wide ? 1.7 : live ? 1.2 : 1) * width)) || 0;
      const sectionPan = recipe && Object.values(recipe.section_overrides ?? {}).some((override) => override.mix_layer?.width_scale !== undefined)
        ? spec.section_plans.map((section) => ({
          start_bar: section.start_bar, pan: pan(resolveRecipeSection(recipe, section.section_id).mix_layer.width_scale ?? widthScale),
        })) : undefined;
      return {
        track_id: track.track_id,
        role: track.role,
        pan: pan(widthScale),
        ...(sectionPan ? { section_pan: sectionPan } : {}),
        ...(track.role === 'harmony' && mandopop && (glued || wide)
          ? { eq: { enable: 1, low_gain: -3.5, band3_gain: 2, band4_gain: 2.5, high_gain: 2 } }
          : glued && eq ? { eq } : dry || wide || live ? { eq: gentleEq } : {}),
        ...(reverb && reverbScale > 0 ? { reverb: { blend: Math.min(1, reverb.blend * reverbScale), room_size: reverb.room_size } } : {}),
        gain_automation: spec.section_plans.map((section, index) => ({
          section_id: section.section_id,
          start_bar: section.start_bar,
          end_bar: section.end_bar,
          gain_db: Math.round(Math.max(-2, Math.min(0, (energies[index]! / maxEnergy - 1) * 2)) * 100) / 100,
        })),
      };
    }),
    ...(glued || live ? {
      master_compressor: { enable: 1, threshold: -16, ratio: 2, attack: 15, release: 120, makeup: 0 },
      master_limiter: { enable: 1, drive_db: 5.5, ceiling_db: -1.0, release_ms: 60.0 },
    } : dry || wide ? { master_limiter: { enable: 1, drive_db: 0, ceiling_db: -1, release_ms: 60 } } : {}),
  };
}

interface TrackAdvisory {
  readonly track_id?: string;
  readonly role: string;
  readonly advisory_volume_db?: number | null;
}

export interface SoundboxCalibrationProbe extends TrackAdvisory {
  readonly measured_peak_dbfs?: number | null;
  readonly measured_rms_dbfs?: number | null;
  readonly used_fallback?: boolean;
  readonly warnings?: readonly string[];
  readonly probe_flags?: readonly string[];
  readonly error_code?: string;
  readonly advisory_by_track?: readonly TrackAdvisory[];
}

export function computeSafeCalibratedGains(
  probes: readonly SoundboxCalibrationProbe[], policy: SoundboxBalancePolicy,
  opts: { target_rms_dbfs?: number } = {},
): { gains_by_role: Record<string, number>; gains_by_track: Record<string, number>; skipped: SoundboxCalibrationProbe[] } {
  const byRole = new Map<string, number>();
  const byTrack = new Map<string, number>();
  const skipped: SoundboxCalibrationProbe[] = [];
  for (const probe of probes) {
    const flags = [...(probe.warnings ?? []), ...(probe.probe_flags ?? [])];
    if (probe.error_code || probe.used_fallback || flags.includes('probe_silent') || flags.includes('probe_fallback_used')) {
      skipped.push(probe);
      continue;
    }
    // Without a peak measurement, reserve headroom from full scale.
    const measuredPeak = Number.isFinite(probe.measured_peak_dbfs) ? probe.measured_peak_dbfs! : 0;
    const upper = Math.min(6, -3 - measuredPeak);
    for (const entry of probe.advisory_by_track ?? [probe]) {
      if (!Number.isFinite(entry.advisory_volume_db) || upper < -24) {
        skipped.push(entry === probe ? probe : { ...probe, ...entry, advisory_by_track: undefined });
        continue;
      }
      // The emitted advisory already includes the calibration policy's role offset.
      const target = Number.isFinite(opts.target_rms_dbfs) && Number.isFinite(probe.measured_rms_dbfs)
        ? opts.target_rms_dbfs! + soundboxRoleBalance(policy, entry.role).target_relative_rms_db - probe.measured_rms_dbfs!
        : entry.advisory_volume_db!;
      const gain = Math.max(-24, Math.min(upper, target));
      byRole.set(entry.role, Math.min(byRole.get(entry.role) ?? gain, gain));
      if (entry.track_id !== undefined) byTrack.set(entry.track_id, Math.min(byTrack.get(entry.track_id) ?? gain, gain));
    }
  }
  return { gains_by_role: Object.fromEntries(byRole), gains_by_track: Object.fromEntries(byTrack), skipped };
}

export function computeSafeMasterTrimDb(
  measuredPeakDbfs: number, currentMasterGainDb: number,
  opts: { target_peak_dbfs?: number; max_master_gain_db?: number; min_master_gain_db?: number } = {},
): number {
  const current = Number.isFinite(currentMasterGainDb) ? currentMasterGainDb : 0;
  if (!Number.isFinite(measuredPeakDbfs) || measuredPeakDbfs < -80) return current;
  const target = Number.isFinite(opts.target_peak_dbfs) ? opts.target_peak_dbfs! : -1;
  const max = Number.isFinite(opts.max_master_gain_db) ? opts.max_master_gain_db! : 6;
  const min = Number.isFinite(opts.min_master_gain_db) ? Math.min(opts.min_master_gain_db!, max) : Math.min(-24, max);
  return Math.max(min, Math.min(max, current + (target - measuredPeakDbfs)));
}
