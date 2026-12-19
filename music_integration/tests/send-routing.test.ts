import assert from 'node:assert/strict';
import test from 'node:test';
import { sendLevelPatch } from '../index.js';

test('incremental send changes preserve unrelated edges and require the current Schema 2.0 revision', () => {
  const lead = { track_id: 'lead', bus_id: 'reverb', gain_db: -18 };
  const bass = { track_id: 'bass', bus_id: 'reverb', gain_db: -23 };
  const state = { revision: 7, schema_version: '2.0', mix_buses: { sends: [lead, bass] } };
  assert.deepEqual(sendLevelPatch(state, 7, { ...lead, gain_db: -12 }), {
    action: 'mix_composite', sends: [bass, { ...lead, gain_db: -12 }],
  });
  assert.deepEqual(sendLevelPatch(state, 7, { ...lead, gain_db: null }), {
    action: 'mix_composite', sends: [bass],
  });
  assert.deepEqual(state.mix_buses.sends, [lead, bass]);
  assert.throws(() => sendLevelPatch(state, 6, lead), /stale_expected_revision/);
  assert.throws(() => sendLevelPatch({ ...state, schema_version: '1.0' }, 7, lead), /mix_buses_v1_required/);
});

test('an edited send retains its original source spelling and edge attributes', () => {
  const edge = { source_id: 'lead', bus_id: 'hall', gain_db: -8, metadata: { label: 'main' } };
  const state = { revision: 1, schema_version: '2.0', mix_buses: { sends: [edge], groups: [] } };
  const patch = sendLevelPatch(state, 1, { track_id: 'lead', bus_id: 'hall', gain_db: -3 });
  assert.deepEqual(patch.sends, [{ ...edge, gain_db: -3 }]);
  assert.equal(edge.gain_db, -8);
});
