import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadOpenSoundIndex, openSoundIndexSchema } from '../packages/core/open-sound-index.js';
import { suggestInstallablePacks, suggestReferencePacks } from '../packages/core/reference-palette.js';
import type { SoundPaletteHint } from '../packages/core/reference-bundle.js';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

const hint: SoundPaletteHint = {
  roles: [{ role: 'harmony', confidence: 0.9, evidence: 'transcribed', programs: [0] },
    { role: 'drums', confidence: 0.8, evidence: 'transcribed', programs: [] }],
  preferred_formats: ['sf2', 'sfz', 'wavkit'],
};

test('strict shared schema rejects unsafe metadata and dangling references', async () => {
  const { index, sha256 } = await loadOpenSoundIndex();
  assert.match(sha256, /^[a-f0-9]{64}$/u);
  assert.equal(index.packs.length, 14);
  assert.equal(openSoundIndexSchema.safeParse(index).success, true);
  assert.equal(index.packs[0].assets[0].sha256, index.packs[1].assets[0].sha256);
  for (const corrupt of [
    (copy: any) => { copy.packs[0].assets[0].sha256 = 'fake'; },
    (copy: any) => { copy.packs[0].assets[0].size_bytes = 1.25; },
    (copy: any) => { copy.packs[0].assets[0].license.attribution = ''; },
    (copy: any) => { copy.packs[0].assets[0].url = 'https://raw.githubusercontent.com/owner/repo/main/sound.sf2'; },
    (copy: any) => { copy.packs[0].assets[0].url = copy.packs[0].assets[0].url.replace('https://', 'https://user@'); },
    (copy: any) => { copy.packs[0].roles.bass.sound_id = 'missing'; },
    (copy: any) => { copy.packs[0].sounds[0].asset_id = 'missing'; },
    (copy: any) => { copy.packs[0].sounds[0].path = '../outside.sf2'; },
    (copy: any) => { copy.packs[0].assets[0].kind = 'archive'; },
    (copy: any) => { copy.packs[0].roles.bass.midi_channel = 16; },
    (copy: any) => { copy.packs[0].roles.unexpected_role = copy.packs[0].roles.bass; },
    (copy: any) => { copy.packs[0].assets[0].unexpected = true; },
  ]) {
    const copy = structuredClone(index);
    corrupt(copy);
    assert.equal(openSoundIndexSchema.safeParse(copy).success, false, corrupt.toString());
  }
});

test('installable recommendations prioritize matching genres, then coverage and confidence', async () => {
  const { index } = await loadOpenSoundIndex();
  const rock = 'oss_rock_band_pack';
  const piano = 'oss_pop_piano_pack';
  const electronic = 'oss_electronic_808_pack';
  const folk = 'oss_chinese_folk_pack';
  const rank = (roles = hint.roles, tags: string[] = [], installed: string[] = []) =>
    suggestInstallablePacks({ ...hint, roles }, index, new Set(installed), tags).map(({ pack_id }) => pack_id);
  const popRanked = rank(hint.roles, ['pop', 'rock']);
  assert.equal(popRanked[0], rock);
  assert.ok(popRanked.includes(piano));
  const fullBandRoles = [
    { role: 'lead' as const, confidence: 0.9, evidence: 'transcribed' as const, programs: [] },
    { role: 'harmony' as const, confidence: 0.9, evidence: 'transcribed' as const, programs: [] },
    { role: 'drums' as const, confidence: 0.8, evidence: 'transcribed' as const, programs: [] },
  ];
  assert.equal(rank(fullBandRoles, ['808', 'electronic', 'trap'])[0], electronic);
  assert.equal(rank(fullBandRoles, ['guofeng', 'bamboo flute', 'guzheng'])[0], folk);
  assert.equal(rank(fullBandRoles, ['disco', 'house', 'dance piano'])[0], 'oss_disco_synthwave_pack');
  assert.equal(rank(fullBandRoles, ['classical guitar', 'flamenco', 'acoustic'])[0], 'oss_acoustic_classical_guitar_pack');
  assert.equal(rank(fullBandRoles, ['ambient', 'dream pop', 'fantasy bells'])[0], 'oss_ambient_dreampop_pack');
  assert.equal(rank(fullBandRoles, ['xiao', 'yangqin', 'qudi'])[0], 'oss_guofeng_acoustic_solo_pack');
  for (const [tag, packId] of [
    ['mandopop', 'oss_acoustic_band_pack'],
    ['indie folk', 'oss_indie_folk_cajon_pack'],
  ]) {
    assert.equal(rank(fullBandRoles, [tag])[0], packId, tag);
  }
  const scored = suggestInstallablePacks(hint, index, new Set(), ['pop ballad']);
  assert.equal(scored[0].pack_id, 'oss_acoustic_band_pack');
  assert.ok(scored.findIndex((pack) => pack.pack_id === piano) < scored.findIndex((pack) => pack.pack_id === rock));
  assert.equal(rank(fullBandRoles, ['classical guitar'])[0], 'oss_acoustic_classical_guitar_pack');
  assert.ok(scored.find((pack) => pack.pack_id === rock)!.matched_roles.length > scored.find((pack) => pack.pack_id === piano)!.matched_roles.length);
  assert.equal(index.packs.find((pack) => pack.pack_id === rock)?.roles.strings?.preset_id, 'sf2.b0.p18');
  assert.ok(!rank(hint.roles, [], [rock]).includes(rock));
  assert.deepEqual(suggestInstallablePacks({ ...hint, preferred_formats: ['sfz'] }, index, new Set(), []), []);
});

test('MCP preserves the ten tools and old recommendations while adding offline install hints', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'v42-index-'));
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary: 'unused' });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const pack = { pack_id: 'already-local', name: 'Local', formats: ['sf2'],
    roles: { harmony: { sound_id: 'test.piano', preset_id: 'sf2.b0.p0', program: 0 } } };
  t.mock.method(service.referenceBundles, 'getPreview', async () => ({
    manifest: { schema_version: 1, validity: 'valid', bundle_id: 'test-preview', sound_palette_hint: hint }, style: { name: 'Pop', tags: ['piano'] },
  }));
  const curated = { ...pack, pack_id: 'oss_rock_band_pack' };
  let registered = false;
  let available = false;
  t.mock.method(service.adapter, 'call', async (name: string) => {
    if (name === 'sound_pack_list') return { packs: registered ? [curated] : [] };
    if (name === 'sound_catalog') return { resources: available ? [{
      sound_id: 'test.piano', format: 'sf2', availability: 'available', presets: [{ preset_id: 'sf2.b0.p0' }],
    }] : [] };
    throw new Error('unexpected adapter call ' + name);
  });
  const invoke = (pack_candidates: unknown[]) => service.invoke('music_style', {
    action: 'suggest_reference_packs', preview_id: 'a'.repeat(64), pack_candidates,
  });
  const result = await invoke([pack]);
  assert.equal(V2_TOOL_NAMES.length, 10);
  assert.deepEqual(result.suggestions, suggestReferencePacks(hint, [pack]));
  assert.equal(result.installable_suggestions.length, 14);
  assert.ok(result.installable_suggestions.some((p: any) => p.install_hint === '/pack install oss_rock_band_pack'));
  assert.ok(result.installable_suggestions.some((p: any) => p.install_hint === '/pack install oss_chinese_folk_pack'));
  assert.ok(result.installable_suggestions.some((p: any) => p.install_hint === '/pack install oss_ambient_dreampop_pack'));
  assert.ok(result.installable_suggestions.some((p: any) => p.install_hint === '/pack install oss_kpop_modern_electronic_pack'));
  assert.ok(result.installable_suggestions.some((p: any) => p.install_hint === '/pack install oss_guofeng_erhu_zither_pack'));
  assert.equal((await invoke([curated])).installable_suggestions.length, 14);
  registered = true;
  assert.equal((await invoke([curated])).installable_suggestions.length, 14);
  available = true;
  const excluded = await invoke([curated]);
  assert.equal(excluded.installable_suggestions.length, 13);
  assert.ok(!excluded.installable_suggestions.some((p: any) => p.pack_id === 'oss_rock_band_pack'));
  assert.deepEqual(await readdir(root), []);
});
