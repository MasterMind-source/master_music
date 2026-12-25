import { z } from 'zod';
import {
  effectIds, effectRanges, isVocalEffect, noiseProfileIdPattern, normalizeMix, usesVocalFxV1,
  vocalFxParameterDescription, type FieldPath,
} from '../../mix-wire.js';
import { IntegrationError } from '../core/contracts.js';
import { audioLearnNoiseProfileFields } from '../core/engine-adapter.js';

type Row = Record<string, any>;
const id = z.string().regex(/\S/);
const busId = id.refine(v => Buffer.byteLength(v) <= 128, 'Bus ID exceeds 128 UTF-8 bytes');
const gain = z.number().finite().min(-120).max(6);
const fader = { gain_db: gain.optional(), pan: z.number().finite().min(-1).max(1).optional(), mute: z.boolean().optional() };
const slot = z.number().int().safe().nonnegative();
const mode = z.enum(['plate', 'room', 'hall']);
const profileId = z.string().regex(noiseProfileIdPattern);
const insert = {
  effect_id: z.enum(effectIds),
  parameters: z.record(z.number().finite()).describe(vocalFxParameterDescription).optional(),
  bypassed: z.boolean().optional(),
  spatial_mode: mode.optional(),
  profile_id: profileId.nullable().describe(
    'Noise reduction only. Bind a learned profile ID, or send null to clear it. Omit on set to keep the binding.',
  ).optional(),
};
const effects = z.array(z.object({ ...insert, uri: id.optional() }).strict());
const change = { ...insert, action: z.enum(['attach', 'set', 'remove']), slot: slot.optional() };
const chain = { effects: effects.optional(), effect: z.object(change).strict().optional() };
const bus = z.object({ bus_id: busId, ...fader, effects }).strict();
const lanes = z.array(z.object({
  parameter: z.enum(['gain_db', 'pan', 'cc']),
  controller: z.number().int().min(0).max(127).optional(),
  channel: z.number().int().min(0).max(15).optional(),
  points: z.array(z.object({ beat: z.number().finite().nonnegative(), value: z.number().finite(),
    curve: z.enum(['step', 'linear']).optional() }).strict()).max(8192),
}).strict()).min(1).max(128).optional();
const points = z.array(z.object({ beat: z.number().finite().nonnegative(), value: gain,
  curve: z.enum(['linear', 'step']).optional() }).strict()).max(8192);
const trim = z.number().finite().min(-24).max(24).optional();
const solo = z.boolean().optional();
export const updateFields = {
  track_id: id, volume_db: gain.optional(), gain_db: gain.optional(), input_trim_db: trim,
  pan: fader.pan, mute: fader.mute, solo, automation: lanes, output_bus: busId.nullable().optional(),
  effect: z.object({ ...change, params: insert.parameters }).strict().optional(),
};
export const mixFields = {
  ...updateFields, track_id: id.optional(), style_id: id.optional(),
  action: z.enum(['update', 'apply_style_mix', 'mix_composite', 'effect_attach', 'effect_set', 'effect_remove',
    'effect_query', 'audio_learn_noise_profile']).describe(
    'audio_learn_noise_profile requires a live Schema 2.0 project with vocal_fx_v1, track_id, region_id, start_sample, end_sample and expected_revision.',
  ).default('update'),
  node_id: id.optional(), slot: slot.optional(), ...insert, effect_id: insert.effect_id.optional(),
  region_id: audioLearnNoiseProfileFields.region_id.optional(),
  start_sample: audioLearnNoiseProfileFields.start_sample.describe('Project-rate sample offset within the region, inclusive.').optional(),
  end_sample: audioLearnNoiseProfileFields.end_sample.describe('Project-rate sample offset within the region, exclusive.').optional(),
  tracks: z.array(z.object({ track_id: id, output_bus: busId.nullable().optional(), ...chain,
    mix: z.object({ ...fader, solo, input_trim_db: trim }).strict().optional(), automation: lanes }).strict()).max(64).optional(),
  master: z.object({ ...fader, solo, mix: z.object({ ...fader, solo }).strict().optional(),
    ...chain, gain_automation: points.optional() }).strict().optional(),
  groups: z.array(bus).max(16).optional(), returns: z.array(bus).max(16).optional(),
  sends: z.array(z.object({ track_id: id.optional(), source_id: id.optional(), bus_id: busId,
    gain_db: gain }).strict()).max(512).optional(),
  sidechains: z.array(z.object({ source_id: id, target_id: id, target_slot: slot.optional() }).strict()).max(81).optional(),
  send_automation: z.array(z.object({ source_id: id, bus_id: busId, points: points.min(1) }).strict()).max(512).optional(),
  dsp: z.object({ version: z.literal(1).optional() }).strict().optional(),
};
export const masterTrim = z.number().finite().min(-120).max(0).optional();
export const targetIds = z.array(id).refine(ids => new Set(ids).size === ids.length, 'Duplicate IDs');

function invalid(path: FieldPath, code: string, hint = 'Correct this field and retry with a fresh operation_id.'): never {
  throw new IntegrationError('invalid_input', code, false, hint, [{ path, code }]);
}

export function normalizeMixInput(raw: Row) {
  return normalizeMix(raw, path => invalid(path, 'conflicting_gain_aliases',
    'Use one of volume_db and gain_db, or give both the same value.'));
}

const canonical = (id: string) => id === 'comp' ? 'compressor' : id;
function validateEffect(fx: Row, path: FieldPath, action = fx.action) {
  const id = canonical(fx.effect_id);
  if (fx.profile_id !== undefined && (id !== 'noise_reduction' || ['remove', 'effect_remove', 'effect_query'].includes(action)))
    invalid([...path, 'profile_id'], 'effect_parameter_invalid');
  if (action === 'remove' && (fx.slot !== undefined || fx.spatial_mode !== undefined) || action === 'effect_remove' || action === 'effect_query') {
    for (const key of ['params', 'parameters', 'spatial_mode', 'bypassed'])
      if (fx[key] !== undefined) invalid([...path, key], 'effect_parameter_invalid');
  }
  if (!fx.effect_id && action === 'effect_query') return;
  if (!Object.hasOwn(effectRanges, id)) invalid([...path, 'effect_id'], 'effect_id_invalid');
  if (fx.spatial_mode !== undefined && id !== 'reverb') invalid([...path, 'spatial_mode'], 'effect_parameter_invalid');
  if (fx.params && fx.parameters) invalid([...path, 'parameters'], 'effect_parameter_invalid', 'Supply only one parameter map.');
  const map = fx.params ? 'params' : 'parameters';
  for (const [key, value] of Object.entries<number>(fx[map] ?? {})) {
    const range = key === 'enable' && !isVocalEffect(id) ? [0, 1] : Object.hasOwn(effectRanges[id], key) && effectRanges[id][key];
    if (!range) invalid([...path, map, key], 'effect_parameter_invalid');
    if (value < range[0] || value > range[1] || key.endsWith('_type') && !Number.isInteger(value))
      invalid([...path, map, key], 'effect_parameter_range', 'Use a value in ' + range.join('..') + '.');
  }
}

function validatePoints(list: Row[], path: FieldPath, min = -120, max = 6) {
  list.forEach((point, i) => {
    if (i && point.beat <= list[i - 1].beat)
      invalid([...path, i, 'beat'], 'invalid_automation', 'Use strictly increasing beat positions.');
    if (point.value < min || point.value > max) invalid([...path, i, 'value'], 'invalid_automation');
  });
}

export function validateMix(args: Row) {
  const action = args.action ?? 'update';
  const routing = ['tracks', 'groups', 'sends', 'send_automation', 'returns', 'sidechains', 'master', 'dsp'];
  const allowed = action === 'mix_composite' ? routing : action === 'update' ? Object.keys(updateFields) :
    action === 'apply_style_mix' ? ['style_id'] : action === 'audio_learn_noise_profile' ?
      Object.keys(audioLearnNoiseProfileFields) : ['node_id', 'slot', ...Object.keys(insert)];
  for (const key of Object.keys(args))
    if (args[key] !== undefined && !['operation_id', 'session_id', 'expected_revision', 'action', ...allowed].includes(key))
      invalid([key], 'invalid_mix_composite');
  if (action === 'apply_style_mix' && !args.style_id) invalid(['style_id'], 'style_id_required');
  if (action === 'audio_learn_noise_profile') {
    for (const [key, schema] of Object.entries(audioLearnNoiseProfileFields)) {
      if (!schema.safeParse(args[key]).success) invalid([key], 'invalid_noise_profile_request');
    }
    if (args.end_sample <= args.start_sample) invalid(['end_sample'], 'invalid_noise_profile_window');
    return;
  }
  if (action.startsWith('effect_')) {
    if (!args.node_id) invalid(['node_id'], 'invalid_node_id');
    if (args.slot === undefined) invalid(['slot'], 'invalid_effect_slot');
    validateEffect(args, [], action);
    return;
  }
  if (action === 'mix_composite' && !routing.some(key => args[key] !== undefined)) invalid(['tracks'], 'invalid_mix_composite');
  if (action === 'update') {
    if (!args.track_id) invalid(['track_id'], 'track_id_required');
    if (args.automation && args.effect) invalid(['automation'], 'automation_and_effect_require_separate_updates');
    if (['master', 'master_bus'].includes(args.track_id)) {
      if (args.output_bus !== undefined) invalid(['output_bus'], 'invalid_output_bus');
      if (args.input_trim_db !== undefined) invalid(['input_trim_db'], 'invalid_input_trim_db');
      if (args.automation) invalid(['automation'], 'invalid_automation_track', 'Write automation per MIDI/audio track instead.');
    }
  }
  const channel = (row: Row, path: FieldPath) => {
    if (row.effect && row.effects) invalid([...path, 'effect'], 'invalid_effects');
    if (row.effect) validateEffect(row.effect, [...path, 'effect']);
    const seen = new Set<string>();
    row.effects?.forEach((fx: Row, i: number) => {
      validateEffect(fx, [...path, 'effects', i]);
      const id = canonical(fx.effect_id);
      if (seen.has(id) && !['compressor', 'limiter', 'eq'].includes(id))
        invalid([...path, 'effects', i, 'effect_id'], 'effect_exists');
      seen.add(id);
    });
    row.automation?.forEach((lane: Row, i: number) => {
      const cc = lane.parameter === 'cc', pan = lane.parameter === 'pan';
      const key = JSON.stringify([lane.parameter, lane.controller, lane.channel ?? 0]);
      const scope = [...path, 'automation', i];
      if (cc !== (lane.controller !== undefined)) invalid([...scope, 'controller'], 'invalid_automation');
      if (!cc && lane.channel) invalid([...scope, 'channel'], 'invalid_automation');
      if (seen.has(key)) invalid([...scope, 'parameter'], 'invalid_automation');
      seen.add(key);
      validatePoints(lane.points, [...scope, 'points'], cc ? 0 : pan ? -1 : -120, cc ? 127 : pan ? 1 : 6);
    });
  };
  if (action === 'update') channel(args, []);
  for (const list of ['tracks', 'groups', 'returns'])
    args[list]?.forEach((row: Row, i: number) => channel(row, [list, i]));
  if (args.master) {
    channel(args.master, ['master']);
    if (args.master.mix) for (const key of [...Object.keys(fader), 'solo'])
      if (args.master[key] !== undefined) invalid(['master', key], 'invalid_mix', 'Put all master faders inside mix or all at the same level.');
    if (args.master.gain_automation) validatePoints(args.master.gain_automation, ['master', 'gain_automation']);
  }
  args.sends?.forEach((row: Row, i: number) => {
    if (!!row.track_id === !!row.source_id) invalid(['sends', i, 'track_id'], 'invalid_send');
  });
  args.send_automation?.forEach((lane: Row, i: number) => validatePoints(lane.points, ['send_automation', i, 'points']));
}

// Simulate only routing and slot identities on a disposable summary. No engine
// calls, session caches, memory or candidate state are reachable from here.
export function preflightMix(snapshot: Row, args: Row) {
  if (args.action === 'apply_style_mix') return;
  if (snapshot.schema_version === '1.0' && usesVocalFxV1(args))
    invalid(['action'], 'effect_requires_schema_2');
  const tracks: Row[] = snapshot.tracks;
  const trackIds = new Set(tracks.map(t => t.track_id));
  const buses = snapshot.mix_buses ??= {};
  const master = snapshot.master ??= { effects: [] };
  const implicit = ['reverb', 'delay'].filter(id => !trackIds.has(id))
    .map(bus_id => ({ bus_id, effects: [{ effect_id: bus_id }] }));
  const oldReturns: Row[] = buses.returns ?? implicit;
  const returns: Row[] = args.returns ?? oldReturns;
  const groups: Row[] = args.groups ?? buses.groups ?? [];
  const ids = new Set([...trackIds, 'master', 'master_bus']);
  const groupIds = new Set<string>(), returnIds = new Set<string>();
  for (const [list, entries, keys] of [['returns', returns, returnIds], ['groups', groups, groupIds]] as const) {
    entries.forEach(({ bus_id }, i) => {
      if (ids.has(bus_id) || list === 'groups' && trackIds.has('group:' + bus_id))
        invalid([list, i, 'bus_id'], list === 'groups' ? 'invalid_group' : 'invalid_return', 'Use a unique bus ID.');
      ids.add(bus_id);
      keys.add(bus_id);
    });
  }
  const update = args.action === 'update';
  const onMaster = update && ['master', 'master_bus'].includes(args.track_id);
  const patches: Row[] = update && !onMaster ? [args] : args.tracks ?? [];
  const changed = new Set<string>();
  const channels = new Map<string, Row>(tracks.map(t => [t.track_id, t]));
  channels.set('master', master);
  for (const row of returns) channels.set(row.bus_id, row);
  let sidechains: Row[] = buses.sidechains ?? [];
  function edit(row: Row, target: string, fx: Row, path: FieldPath) {
    const effects: Row[] = row.effects ??= [];
    const id = canonical(fx.effect_id);
    const action = fx.action.replace(/^effect_/, '');
    const first = effects.findIndex(e => canonical(e.effect_id) === id);
    const index = fx.slot ?? (action === 'attach' ? effects.length : first);
    if (action === 'attach') {
      if (index !== effects.length) invalid([...path, 'slot'], 'invalid_effect_slot', 'Append at effects.length.');
      if (first >= 0 && (fx.slot === undefined || !['eq', 'compressor', 'limiter'].includes(id)))
        invalid([...path, 'effect_id'], 'effect_already_attached');
      effects.push({ effect_id: id });
    } else {
      if (fx.slot === undefined && first < 0) invalid([...path, 'effect_id'], 'effect_missing');
      if (!effects[index]) invalid([...path, 'slot'], 'invalid_effect_slot', 'Read the current zero-based effects array.');
      if (id && canonical(effects[index].effect_id) !== id) invalid([...path, 'effect_id'], 'invalid_effect_slot');
      if (action === 'remove') {
        effects.splice(index, 1);
        sidechains = sidechains.flatMap(edge => {
          if ((edge.target_id ?? edge.target_track_id) !== target) return [edge];
          if (edge.target_slot === undefined) return effects.some(e => canonical(e.effect_id) === 'compressor') ? [edge] : [];
          if (edge.target_slot === index) return [];
          return [edge.target_slot > index ? { ...edge, target_slot: edge.target_slot - 1 } : edge];
        });
      }
    }
  }
  const checkReplacement = (id: string, before: Row[], after: Row[]) => {
    if (args.sidechains) return;
    const types = (list: Row[]) => list.map(e => canonical(e.effect_id));
    const a = types(before), b = types(after);
    for (const edge of sidechains) {
      if ((edge.target_id ?? edge.target_track_id) !== id || edge.target_slot === undefined) continue;
      if (a.slice(0, edge.target_slot + 1).some((v, i) => v !== b[i]) ||
          a.filter(v => v === 'compressor').length !== b.filter(v => v === 'compressor').length)
        invalid(['sidechains'], 'invalid_sidechain', 'Supply the final sidechains when changing bound insert slots.');
    }
  };
  if (args.returns) for (const row of oldReturns)
    checkReplacement(row.bus_id, row.effects, channels.get(row.bus_id)?.effects ?? []);
  function patch(row: Row, id: string, input: Row, path: FieldPath) {
    if (input.effects) {
      checkReplacement(id, row.effects ?? [], input.effects);
      row.effects = input.effects;
    }
    if (input.effect) edit(row, id, input.effect, [...path, 'effect']);
  }
  patches.forEach((input, i) => {
    const path = update ? [] : ['tracks', i];
    const id = input.track_id;
    if (!trackIds.has(id)) invalid([...path, 'track_id'], 'track_missing');
    if (changed.has(id)) invalid([...path, 'track_id'], 'track_id_conflict');
    changed.add(id);
    const row = channels.get(id)!;
    if (input.output_bus !== undefined) {
      if (input.output_bus !== null && !groupIds.has(input.output_bus))
        invalid([...path, 'output_bus'], 'invalid_output_bus', 'Use a group bus_id or null to unbind.');
      row.output_bus = input.output_bus;
    }
    input.automation?.forEach((lane: Row, j: number) => {
      if (lane.parameter === 'cc' && row.kind !== 'midi') invalid([...path, 'automation', j, 'parameter'], 'invalid_automation');
    });
    patch(row, id, input, path);
  });
  if (args.master || onMaster) patch(master, 'master', onMaster ? args : args.master, onMaster ? [] : ['master']);
  if (tracks.some(t => t.output_bus != null && !groupIds.has(t.output_bus)))
    invalid(['groups'], 'invalid_output_bus', 'Unbind or reassign all members before removing their group.');
  if (args.node_id || args.action === 'effect_query') {
    const nodes = [...tracks.map(t => [t.track_id, t.track_id, t] as const), ['master', 'master', master] as const,
      ...groups.map(g => ['group:' + g.bus_id, g.bus_id, g] as const),
      ...returns.map(r => ['return:' + r.bus_id, r.bus_id, r] as const)];
    const matches = nodes.filter(([id]) => id === args.node_id);
    if (matches.length !== 1) invalid(['node_id'], 'invalid_node_id');
    const [[node_id, target, row]] = matches;
    if (args.action === 'effect_query') {
      const chain: Row[] = row.effects ?? [];
      const index = slot.safeParse(args.slot);
      const effect = index.success ? chain[index.data] : undefined;
      const field = !effect ? 'slot' : args.effect_id !== undefined &&
        canonical(args.effect_id) !== canonical(effect.effect_id) ? 'effect_id' : undefined;
      if (field) {
        const available_slots = chain.map(({ effect_id }, slot) => ({ slot, effect_id }));
        const slots = available_slots.map(({ slot, effect_id }) => `${slot} (${effect_id})`).join(', ');
        throw new IntegrationError('invalid_input', 'invalid_effect_slot', false,
          `Available zero-based slots for node_id ${JSON.stringify(node_id)}: ${slots || 'none'}.`,
          [{ path: [field], code: 'invalid_effect_slot', node_id, available_slots }]);
      }
      return;
    }
    edit(row, target, args, []);
  }
  const links = new Map<string, string[]>();
  function link(from: string, to: string, path: FieldPath) {
    const seen = new Set([to]);
    for (const node of seen) {
      if (node === from) invalid(path, 'mix_cycle', 'Remove the circular routing dependency.');
      for (const child of links.get(node) ?? []) seen.add(child);
    }
    links.set(from, [...links.get(from) ?? [], to]);
  }
  for (const id of channels.keys()) if (id !== 'master') link(id, 'master', []);
  const sends: Row[] = args.sends ?? buses.sends ?? [];
  const edges = new Set<string>();
  const key = (row: Row) => JSON.stringify([row.track_id ?? row.source_id, row.bus_id]);
  sends.forEach((row, i) => {
    const source = row.track_id ?? row.source_id;
    const path = args.sends ? ['sends', i] : ['returns'];
    if (!args.sends && (!channels.has(source) || !returnIds.has(row.bus_id)))
      invalid(['returns'], 'invalid_send', 'Update sends in the same request when removing a connected return.');
    if (!channels.has(source) || source === 'master') invalid([...path, row.track_id ? 'track_id' : 'source_id'], 'invalid_send');
    if (!returnIds.has(row.bus_id) || edges.has(key(row))) invalid([...path, 'bus_id'], 'invalid_send');
    edges.add(key(row));
    link(source, row.bus_id, path);
  });
  const curves = new Set<string>();
  args.send_automation?.forEach((row: Row, i: number) => {
    if (!edges.has(key(row)) || curves.has(key(row)))
      invalid(['send_automation', i, 'bus_id'], 'invalid_automation', 'Bind one curve per existing source and return pair.');
    curves.add(key(row));
  });
  const bindings = new Map<string, Set<number | undefined>>();
  sidechains = args.sidechains ?? sidechains;
  sidechains.forEach((row, i) => {
    const source = row.source_id ?? row.source_track_id, target = row.target_id ?? row.target_track_id;
    const path = ['sidechains', i];
    if (!channels.has(source)) invalid([...path, 'source_id'], 'invalid_sidechain');
    if (!channels.has(target)) invalid([...path, 'target_id'], 'invalid_sidechain');
    const slots = bindings.get(target) ?? new Set<number | undefined>();
    const effects: Row[] = channels.get(target)!.effects ?? [];
    const index = row.target_slot;
    if (slots.has(index) || slots.has(undefined) || slots.size && index === undefined ||
        index !== undefined && canonical(effects[index]?.effect_id) !== 'compressor')
      invalid([...path, 'target_slot'], 'invalid_sidechain', 'Bind each compressor slot at most once.');
    if (!effects.some(e => canonical(e.effect_id) === 'compressor'))
      invalid([...path, 'target_id'], 'sidechain_requires_compressor');
    slots.add(index);
    bindings.set(target, slots);
    link(source, target, path);
  });
  Object.assign(buses, { returns, groups, sends, sidechains });
}
