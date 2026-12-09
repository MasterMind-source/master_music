import { z } from 'zod';
import type { SoundPaletteHint } from './reference-bundle.js';
import type { OpenSoundIndex } from '@master-music/sound-registry';

/** Public advisory metadata only. Resource paths and import permissions stay outside this contract. */
export const referencePackMetadataSchema = z.object({
  pack_id: z.string().min(1).max(128), name: z.string().optional(),
  formats: z.array(z.string()), available: z.boolean().optional(),
  roles: z.record(z.object({ sound_id: z.string(), preset_id: z.string().optional(), program: z.number().int().min(0).max(127).optional(),
    format: z.string().optional(), available: z.boolean().optional() }).strict()),
}).strict();
export type ReferencePackMetadata = z.infer<typeof referencePackMetadataSchema>;

export function suggestReferencePacks(hint: SoundPaletteHint, packs: readonly ReferencePackMetadata[]) {
  return packs.map((pack) => {
    const matches = hint.roles.map((wanted) => {
      const binding = pack.roles[wanted.role];
      const reasons: string[] = [];
      let score = 0;
      if (binding) {
        score += 4; reasons.push('role_exact');
        if (binding.program !== undefined && wanted.programs.includes(binding.program)) { score += 2; reasons.push('gm_program_exact'); }
        else if (wanted.programs.length) reasons.push('instrument_unverified');
        const formats = binding.format ? [binding.format] : pack.formats;
        const supportedFormat = formats.some((format) => hint.preferred_formats.includes(format as never));
        if (supportedFormat) { score++; reasons.push('supported_format'); }
        else reasons.push('format_unsupported_or_unknown');
        if (pack.available === false || binding.available === false) { score = 0; reasons.push('resource_unavailable'); }
        else if (binding.available === true) { score++; reasons.push('catalog_available'); }
        else reasons.push('engine_validation_required');
        if (!supportedFormat) score = 0;
      } else reasons.push('role_missing');
      return { role: wanted.role, score, ...(binding ? { sound_id: binding.sound_id, preset_id: binding.preset_id } : {}),
        confidence: wanted.confidence, reasons };
    });
    return { pack_id: pack.pack_id, name: pack.name ?? pack.pack_id,
      score: matches.reduce((sum, match) => sum + match.score, 0), matches,
      missing_roles: matches.filter((match) => match.score === 0).map((match) => match.role), advisory_only: true as const };
  }).sort((a, b) => b.score - a.score || a.pack_id.localeCompare(b.pack_id));
}

export function suggestInstallablePacks(hint: SoundPaletteHint, index: OpenSoundIndex, installed: ReadonlySet<string>, tags: readonly string[]) {
  const words = (values: readonly string[]) => values.flatMap((value) => value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const context = new Set(words(tags));
  const phrases = tags.map((tag) => " " + words([tag]).join(" ") + " ");
  return index.packs.filter((pack) => !installed.has(pack.pack_id)).flatMap((pack) => {
    const matches = hint.roles.flatMap((wanted) => {
      const binding = pack.roles[wanted.role];
      const sound = binding && pack.sounds.find(({ sound_id }) => sound_id === binding.sound_id);
      if (!sound || !hint.preferred_formats.includes(sound.format)) return [];
      const program = /\.p(\d+)$/u.exec(binding.preset_id);
      const timbre = Number(!!program && wanted.programs.includes(Number(program[1]))) +
        Number(words(binding.timbre_tags).some((tag) => context.has(tag)));
      return [{ role: wanted.role, confidence: wanted.confidence, timbre }];
    });
    if (!matches.length) return [];
    return [{ coverage: matches.length, confidence: pack.confidence * matches.reduce((sum, match) => sum + match.confidence, 0),
      genreAffinity: pack.genres.reduce((score, genre) => {
        const phrase = " " + words([genre]).join(" ") + " ";
        return score + (phrases.includes(phrase) ? 2 : Number(phrases.some((tag) => tag.includes(phrase))));
      }, 0),
      affinity: matches.reduce((sum, match) => sum + match.timbre, 0) + new Set(words(pack.genres).filter((tag) => context.has(tag))).size,
      suggestion: { pack_id: pack.pack_id, name: pack.name, genres: pack.genres,
        total_size_bytes: pack.assets.reduce((sum, asset) => sum + asset.size_bytes, 0),
        licenses: pack.assets.map(({ asset_id, license }) => ({ asset_id, ...license })),
        matched_roles: matches.map(({ role }) => role), install_hint: `/pack install ${pack.pack_id}` } }];
  }).sort((a, b) => b.genreAffinity - a.genreAffinity || b.coverage - a.coverage || b.confidence - a.confidence || b.affinity - a.affinity ||
    a.suggestion.pack_id.localeCompare(b.suggestion.pack_id)).map(({ suggestion }) => suggestion);
}
