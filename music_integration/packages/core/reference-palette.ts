import { z } from 'zod';
import type { SoundPaletteHint } from './reference-bundle.js';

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
