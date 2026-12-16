import { IntegrationError } from './contracts.js';

interface Resource {
  sound_id: string;
  name?: string;
  display_name?: string;
  aliases?: string[];
  content_sha256?: string;
  resource_digest?: string;
  availability: string;
}

export function resolveSound<T extends Resource>(resources: T[], query: string) {
  const tiers = [
    ['sound_id', (r: T) => r.sound_id === query],
    ['display_name', (r: T) => (r.display_name ?? r.name) === query],
    ['alias', (r: T) => r.aliases?.includes(query)],
    ['relink', (r: T) => r.content_sha256 === query],
  ] as const;
  for (const [kind, test] of tiers) {
    const matches = resources.filter(test);
    if (!matches.length) continue;
    const candidates = matches.map(({ sound_id, name, display_name, resource_digest, availability }) =>
      ({ sound_id, display_name: display_name ?? name, resource_digest, availability }));
    return { kind, matches, candidates, ambiguous: matches.length > 1 };
  }
}

export function selectSound<T extends Resource>(resources: T[], query: string) {
  const result = resolveSound(resources, query);
  if (!result) throw new IntegrationError('invalid_input', 'sound_id_missing');
  if (result.kind === 'relink' || result.ambiguous) {
    throw new IntegrationError('precondition', result.kind === 'relink' ? 'confirm_sound_relink' : 'ambiguous_sound',
      false, 'choose_an_exact_sound_id', { candidates: result.candidates });
  }
  return result.matches[0];
}
