/**
 * @deprecated V2.1 moved canonical style templates, reference MIDI style learning,
 * and blueprint generation into `music_integration` (`music_style` tool / `StyleLibrary`).
 * Prefer `fetchStyleBlueprint` + `SectionChunkPlanner` in `section-planner.ts`.
 * Retained here solely as an offline fallback compatibility shim for A09 tests.
 */
export type LongFormStyle = "pop_ballad" | "cinematic" | "lofi_jazz" | "electronic" | "band_rock";

export interface LongFormSection {
  readonly name: string;
  readonly start_bar: number;
  readonly end_bar: number;
  readonly energy: number;
  readonly active_roles: readonly string[];
  readonly harmony_progression: readonly string[];
  readonly density_target: number;
  readonly dynamic_velocity_range: readonly [number, number];
  readonly cc_expression_hint: string;
}

export interface LongFormPlan {
  readonly total_bars: number;
  readonly style: LongFormStyle;
  readonly key: string;
  readonly bpm: number;
  readonly sections: readonly LongFormSection[];
  readonly evidence_layer: "heuristic";
}

const SECTION_NAMES = ["Intro", "Verse", "Pre-Chorus", "Chorus", "Bridge", "Outro"] as const;

const STYLE_PROGRESSIONS: Record<LongFormStyle, Record<string, readonly string[]>> = {
  pop_ballad: {
    Intro: ["I", "V", "vi", "IV"],
    Verse: ["I", "V", "vi", "iii", "IV", "I", "IV", "V"],
    "Pre-Chorus": ["ii", "IV", "vi", "V"],
    Chorus: ["I", "V", "vi", "IV", "I", "V", "IV", "V"],
    Bridge: ["vi", "IV", "I", "V"],
    Outro: ["IV", "I", "V", "I"],
  },
  cinematic: {
    Intro: ["i", "VI", "III", "VII"],
    Verse: ["i", "VII", "VI", "v", "i", "III", "VI", "VII"],
    "Pre-Chorus": ["iv", "VI", "VII", "V"],
    Chorus: ["i", "VI", "III", "VII", "iv", "i", "V", "i"],
    Bridge: ["VI", "VII", "i", "V"],
    Outro: ["VI", "VII", "i", "i"],
  },
  lofi_jazz: {
    Intro: ["Imaj7", "vi7", "ii7", "V7"],
    Verse: ["Imaj7", "vi7", "ii7", "V7", "iii7", "vi7", "ii7", "V9"],
    "Pre-Chorus": ["IVmaj7", "iv7", "iii7", "VI7"],
    Chorus: ["ii9", "V13", "Imaj9", "vi7", "ii9", "V13", "Imaj9", "V7alt"],
    Bridge: ["IVmaj7", "V7/V", "iii7", "vi7"],
    Outro: ["ii9", "V13", "Imaj9", "Imaj9"],
  },
  electronic: {
    Intro: ["i", "i", "VI", "VII"],
    Verse: ["i", "VI", "III", "VII", "i", "VI", "iv", "V"],
    "Pre-Chorus": ["VI", "VII", "VI", "V"],
    Chorus: ["i", "VI", "III", "VII", "i", "VI", "VII", "i"],
    Bridge: ["iv", "VI", "i", "V"],
    Outro: ["i", "VI", "VII", "i"],
  },
  band_rock: {
    Intro: ["I", "IV", "V", "IV"],
    Verse: ["I", "I", "IV", "IV", "vi", "V", "IV", "V"],
    "Pre-Chorus": ["ii", "IV", "V", "V"],
    Chorus: ["I", "V", "vi", "IV", "I", "V", "IV", "I"],
    Bridge: ["vi", "IV", "ii", "V"],
    Outro: ["IV", "V", "I", "I"],
  },
};

const ENERGY_CURVE = [0.28, 0.48, 0.68, 0.92, 0.62, 0.30] as const;
const DENSITY_CURVE = [0.3, 0.5, 0.65, 0.85, 0.55, 0.32] as const;

export function buildLongFormPlan(input: {
  totalBars: number;
  style: LongFormStyle;
  key: string;
  bpm: number;
  roles?: readonly string[];
}): LongFormPlan {
  if (!Number.isInteger(input.totalBars) || input.totalBars < 16 || input.totalBars > 64) {
    throw new Error("totalBars must be an integer between 16 and 64");
  }
  const total = input.totalBars;
  const base = [4, 8, 4, 8, 4, 4];
  const scale = total / 32;
  const lengths = base.map((x) => Math.max(2, Math.round(x * scale)));
  const diff = total - lengths.reduce((a, b) => a + b, 0);
  lengths[3] = Math.max(2, lengths[3]! + diff);

  const roles = [...(input.roles ?? ["drums", "bass", "harmony", "lead"])];
  const progBySection = STYLE_PROGRESSIONS[input.style] ?? STYLE_PROGRESSIONS.pop_ballad;
  let cursor = 0;

  const sections: LongFormSection[] = SECTION_NAMES.map((name, i) => {
    const len = lengths[i]!;
    const start_bar = cursor;
    const end_bar = i === SECTION_NAMES.length - 1 ? total : start_bar + len;
    cursor = end_bar;
    const energy = ENERGY_CURVE[i]!;
    const active_roles =
      i === 0
        ? roles.filter((r) => r === "harmony" || r === "keys" || r === "pad" || roles.indexOf(r) < 2)
        : i === 5
          ? roles.filter((_, idx) => idx < Math.max(2, roles.length - 1))
          : roles;
    const rawProg = progBySection[name] ?? ["I", "V", "vi", "IV"];
    const harmony_progression = rawProg.map((deg) => `${input.key}:${deg}`);
    const velLo = Math.round(48 + energy * 32);
    const velHi = Math.min(122, Math.round(68 + energy * 48));
    const cc_expression_hint =
      i === 0
        ? "CC11 gentle fade-in (55->80); CC64 clean chord changes"
        : i === 2
          ? "CC11 pre-chorus swell (75->105)"
          : i === 3
            ? "CC11 full chorus phrasing (90->118) with phrase dips at bar boundaries"
            : i === 4
              ? "CC11 expressive bridge contrast (65->98)"
              : i === 5
                ? "CC11 gradual outro decrescendo (85->45)"
                : "CC11 conversational verse phrasing (65->92)";
    return Object.freeze({
      name,
      start_bar,
      end_bar,
      energy,
      active_roles: Object.freeze(active_roles.length ? active_roles : roles),
      harmony_progression: Object.freeze(harmony_progression),
      density_target: DENSITY_CURVE[i]!,
      dynamic_velocity_range: Object.freeze([velLo, velHi] as const),
      cc_expression_hint,
    });
  });

  return Object.freeze({
    total_bars: total,
    style: input.style,
    key: input.key,
    bpm: input.bpm,
    sections: Object.freeze(sections),
    evidence_layer: "heuristic",
  });
}

export interface ArrangementHeuristics {
  readonly evidence_layer: "heuristic";
  readonly kick_bass_separation: string;
  readonly voice_ranges: Readonly<Record<string, { readonly range: string; readonly midi_min: number; readonly midi_max: number }>>;
  readonly gm_presets: Readonly<Record<string, { readonly sound_id: string; readonly preset_id: string; readonly midi_channel: number }>>;
  readonly mix_suggestions: Readonly<Record<string, { readonly volume_db: number; readonly pan: number; readonly effect: string }>>;
}

export function evaluateArrangementHeuristics(_planOrTracks?: unknown): ArrangementHeuristics {
  return Object.freeze({
    evidence_layer: "heuristic",
    kick_bass_separation: "Keep Kick (Ch10 pitch 36) anchored on beats 1/3 transients; place Electric Bass primarily in E1–E3 (MIDI 28–52) and avoid dense simultaneous non-bass left-hand chords below G3 (MIDI 55).",
    voice_ranges: Object.freeze({
      drums: { range: "Ch10 Percussion (Kick 36, Snare 38, HH 42/46, Crash 49)", midi_min: 35, midi_max: 81 },
      bass: { range: "E1–G3", midi_min: 28, midi_max: 55 },
      harmony: { range: "G3–C5 (keep above MIDI 55 to avoid bass crowding)", midi_min: 55, midi_max: 72 },
      strings: { range: "G3–E5", midi_min: 55, midi_max: 76 },
      lead: { range: "G4–C6", midi_min: 67, midi_max: 84 },
    }),
    gm_presets: Object.freeze({
      drums: { sound_id: "sf2.fluidr3_gm", preset_id: "gm.drums_standard", midi_channel: 9 },
      bass: { sound_id: "sf2.fluidr3_gm", preset_id: "gm.electric_bass_finger", midi_channel: 0 },
      harmony: { sound_id: "sf2.fluidr3_gm", preset_id: "gm.electric_piano", midi_channel: 0 },
      strings: { sound_id: "sf2.fluidr3_gm", preset_id: "gm.string_ensemble", midi_channel: 0 },
      lead: { sound_id: "sf2.fluidr3_gm", preset_id: "gm.flute", midi_channel: 0 },
    }),
    mix_suggestions: Object.freeze({
      drums: { volume_db: -8, pan: 0, effect: "subtle room reverb" },
      bass: { volume_db: -7, pan: 0, effect: "clean low-end anchor" },
      harmony: { volume_db: -11, pan: -0.25, effect: "light chorus/reverb" },
      strings: { volume_db: -13, pan: 0.25, effect: "warm hall reverb" },
      lead: { volume_db: -8, pan: 0.15, effect: "medium plate reverb" },
    }),
  });
}
