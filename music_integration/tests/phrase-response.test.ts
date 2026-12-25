import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeMidiSummary, compactFormAudit } from '../packages/core/analysis.js';
import { compileArrangementSpec, renderGenericSeamSection } from '../packages/core/arrangement-spec.js';
import { BUILTIN_STYLES, generateStyleBlueprint } from '../packages/core/style-engine.js';
import type { Note, SessionSummary } from '../packages/core/contracts.js';

const roles = ['lead', 'bass', 'harmony', 'drums'];
const base = generateStyleBlueprint(BUILTIN_STYLES.find(s => s.style_id === 'pop_ballad')!,
  { total_bars: 8, bpm: 90, key: 'C', roles });
const section = { ...base.sections[0]!, id: 'verse', name: 'Verse', role: 'verse' as const, start_bar: 0,
  end_bar: 8, harmony_progression: ['C', 'Am', 'F', 'G'], active_roles: roles, energy_target: 0.8 };
const blueprint = { ...base, sections: [section], anchor_section_id: section.id };
const spec = compileArrangementSpec(blueprint);
const tracks = roles.map((role, channel) => ({ track_id: role, role, channel: role === 'drums' ? 9 : channel }));
const phrase = [[72, 76, 79], [76, 72, 69], [69, 72, 77], [74, 71, 67]];
const lead = [...phrase, ...phrase].flatMap((pitches, bar) => pitches.map((pitch, i) => ({
  pitch, start: bar * 4 + [0, 0.5, 1][i]!, length: [0.45, 0.45, 1.25][i]!, velocity: [78, 72, 81][i]!, channel: 0,
})));
function render(leadNotes: Note[], start = 0, end = 32) {
  return renderGenericSeamSection(spec, blueprint, tracks, { start, end }, { leadNotes }).tracks;
}
function audit(notes: Note[], backing = render(notes), extra: Partial<SessionSummary> = {}) {
  const summary = { session_id: 'test', revision: 1, timeline: { bpm: 90, numerator: 4, denominator: 4 },
    tracks: [{ ...tracks[0], notes }, ...backing.map(t => ({ ...t, role: t.track_id }))], ...extra } as SessionSummary;
  return analyzeMidiSummary(summary, { start_beat: 0, end_beat: 32 }).phrase_review;
}
test('generic bass and harmony follow the lead while drums and unled bars stay stable', () => {
  const shifted = lead.map(n => ({ ...n, start: n.start + 1.5 }));
  const a = render(lead), b = render(shifted);
  for (const role of ['bass', 'harmony', 'drums']) {
    const notes = (rows: typeof a) => rows.find(t => t.track_id === role)!.notes;
    assert.ok(notes(a).length);
    assert.equal(JSON.stringify(notes(a)) === JSON.stringify(notes(b)), role === 'drums', role);
  }
  assert.deepEqual(render([], 16, 32), render(lead.slice(0, 12), 16, 32));
  assert.deepEqual(a, render(lead));
  assert.ok(render(lead, 16, 24).every(t => t.notes.every(n => n.start >= 16 && n.start + n.length <= 24)));
});

test('audit distinguishes exact return from development, counts actual answers and skips ambiguous material', () => {
  const a = audit(lead);
  assert.equal(a.status, 'compared');
  assert.ok('lead_relation' in a);
  assert.equal(a.lead_relation, 'repeat');
  assert.deepEqual([a.start_bar, a.split_bar, a.end_bar], [0, 4, 8]);
  assert.ok(a.answered_rests > 0 && a.answered_rests < a.rests);
  const changed = lead.map((n, i) => i === lead.length - 1 ? { ...n, length: 2.5 } : n);
  const b = audit(changed);
  assert.ok('lead_relation' in b);
  assert.equal(b.lead_relation, 'near_repeat');
  assert.equal(b.same_ending, false);
  assert.equal(audit([]).status, 'missing_lead');
  assert.equal(audit(lead.slice(0, 2)).status, 'insufficient_phrases');
  assert.ok(a.shared_attacks < a.backing_attacks / 2);
  assert.equal(audit(lead, [], { tracks: ['a', 'b'].map(track_id => ({ kind: 'midi', track_id, role: 'lead', notes: lead })) }).status, 'multiple_leads');
  assert.equal(audit(lead, [], { timeline: { bpm: 90, numerator: 4, denominator: 4, sample_rate: 48000, meter_map: [
    { beat: 0, numerator: 4, denominator: 4 }, { beat: 16, numerator: 7, denominator: 8 },
  ] } }).status, 'variable_meter');
});

test('register evidence only counts sustained close voicings in the response phrase', () => {
  const sustained = lead.filter(n => n.length > 1);
  const response = audit(lead, [{ track_id: 'harmony', notes: sustained.map(n => ({ ...n, pitch: n.pitch - 1 })) }]);
  assert.ok('near_lead_notes' in response);
  assert.equal(response.near_lead_notes, 4);
  assert.deepEqual(response.near_lead_track_ids, ['harmony']);
});

test('tail-only edits and light timing jitter still expose a repeated four-bar line', () => {
  const old = lead.map((n, i) => i === 23 ? { ...n, start: n.start + 0.5, length: 1.75 } :
    i === 22 ? { ...n, length: 0.95 } : i >= 12 ? { ...n, start: n.start + 0.03, velocity: 67 } : n);
  const a = audit(old);
  assert.ok('lead_relation' in a);
  assert.equal(a.lead_relation, 'near_repeat');
  assert.equal(a.matched_attacks, 11);
  const transposed = audit(lead.map((n, i) => i < 12 ? n : { ...n, pitch: n.pitch + 2 }));
  assert.ok('lead_relation' in transposed);
  assert.equal(transposed.lead_relation, 'different');
});

test('ensemble balance cues only flag large LU differences and respect measured headroom', async () => {
  const { balanceOption } = await import('../packages/core/balance-option.js');
  const stem = { status: 'audible', volume_db: -5 };
  const audit = (difference: number, headroom: number) => ({
    session_id: 'mix', revision: 1,
    stems: [{ ...stem, track_id: 'lead', role: 'lead' }, { ...stem, track_id: 'keys', role: 'harmony' }],
    ensemble_balance: { status: 'measured', lead_track_id: 'lead', backing_track_ids: ['keys'],
      backing_minus_lead_lu: difference, max_safe_backing_boost_db: headroom },
  });
  for (const difference of [-4, 0, 3]) assert.equal(balanceOption(audit(difference, 3)), undefined);
  const quiet = balanceOption(audit(-5, 0.75));
  assert.equal(quiet?.advisory_only, true);
  assert.equal(quiet?.candidates[0]?.audition_volume_db, -4.25);
  assert.equal(balanceOption(audit(-6, 0))?.candidates[0]?.audition_volume_db, undefined);
  assert.equal(balanceOption(audit(4, 0))?.candidates[0]?.audition_volume_db, -7);
});

test('Lite renders the new ballad balance with more backing and no gain stacking', async t => {
  const { MusicService } = await import('../packages/mcp-server/tools.js');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const workspace = await fs.mkdtemp(path.resolve('.tmp-balance-'));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ binary, workspace, backend: 'dummy', engineKind: 'lite' });
  t.after(async () => {
    try { await service.close(); } finally { await fs.rm(workspace, { recursive: true, force: true }); }
  });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'Lead and backing' });
  const setup = await service.invoke('music_arrange', { action: 'setup_from_blueprint', style_id: 'pop_ballad',
    total_bars: 8, bpm: 90, key: 'C', roles, apply_soundbox_mix: true });
  for (const row of [{ track_id: 'lead', notes: lead, cc: [] }, ...render(lead)]) {
    const target = setup.tracks.find((item: { role: string }) => item.role === row.track_id);
    await service.invoke('music_midi_edit', { track_id: target.track_id, notes: row.notes, cc: row.cc });
  }
  const revision = service.adapter.getRevision();
  const leadId = setup.tracks.find((t: { role: string }) => t.role === 'lead').track_id;
  const formInput = { mode: 'form_audit', sections: [{ name: 'A', start_bar: 0, end_bar: 8 }],
    phrase_roles: { [leadId]: 'unassigned' } };
  const form = await service.invoke('music_analyze', formInput);
  assert.ok(form.lead_checks.every((check: {status: string}) => check.status === 'not_applicable'));
  assert.equal(form.phrase_review.status, 'missing_lead');
  assert.equal(form.detail_level, 'compact');
  assert.equal(form.macro_metrics.section_similarity_matrix, undefined);
  assert.equal(form.phrase_review.voices, undefined);
  assert.equal(form.per_section[0].pitch_class_histogram, undefined);
  const detailed = await service.invoke('music_analyze', { ...formInput, detail_level: 'standard' });
  assert.equal(detailed.detail_level, 'standard');
  assert.equal(detailed.macro_metrics.section_similarity_matrix.length, 1);
  assert.equal(detailed.phrase_review.voices.length, roles.length);
  assert.equal(detailed.per_section[0].pitch_class_histogram.length, 12);
  assert.equal(form.per_section[0].mean_velocity, detailed.per_section[0].mean_velocity);
  assert.deepEqual(form.flag_codes, detailed.flag_codes);
  assert.equal(form.revision, detailed.revision);
  const midi = await service.invoke('music_analyze', { mode: 'midi' });
  assert.equal(midi.phrase_review.lead_track_id, leadId);
  assert.equal(midi.phrase_review.lead_relation, 'repeat');
  const audit = await service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 8 });
  assert.equal(service.adapter.getRevision(), revision);
  assert.deepEqual(audit.band_overlap.map(({ evidence_layer, band, start_hz, end_hz }: any) =>
    [evidence_layer, band, start_hz, end_hz]), [['fact', 'low_mid', 250, 800], ['fact', 'presence', 2000, 6000]]);
  assert.deepEqual(audit.blocking_flags, []);
  assert.deepEqual(audit.suggested_mix_deltas, []);
  for (const band of audit.band_overlap) {
    assert.ok(band.pairs.length > 0 && band.pairs.length <= 5);
    assert.ok(band.pairs.every((pair: any) => pair.overlap_fraction === Math.min(...pair.energy_fractions)));
  }
  assert.ok(audit.passed && audit.master_audio.peak_dbfs < -2);
  const expected = { lead: -13, bass: -1, harmony: 5, drums: -2 };
  assert.deepEqual(Object.fromEntries(audit.stems.map((s: any) => [s.role, s.volume_db])), expected);
  const harmony = audit.stems.find((s: any) => s.role === 'harmony');
  assert.ok(harmony.relative_rms_db > -5 && harmony.relative_rms_db < 2);
  assert.equal(audit.ensemble_balance.status, 'measured');
  assert.equal(audit.ensemble_balance.backing_track_ids.length, 3);
  assert.ok(audit.ensemble_balance.backing_minus_lead_lu >= -1 && audit.ensemble_balance.backing_minus_lead_lu < 4);
  assert.ok(audit.ensemble_balance.max_safe_backing_boost_db >= 0);
  assert.ok(audit.ensemble_balance.max_safe_backing_boost_db <= harmony.max_safe_boost_db);
  const partial = await service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 8,
    track_ids: [audit.ensemble_balance.lead_track_id, harmony.track_id] });
  assert.equal(partial.ensemble_balance, undefined);
  for (let i = 0; i < 2; i++) {
    const mix = await service.invoke('music_mix', { action: 'apply_style_mix', style_id: 'pop_ballad' });
    assert.deepEqual(Object.fromEntries(mix.applied.map((s: any) => [s.role, s.volume_db])), expected);
  }
  const unboundIds: string[] = [];
  for (const name of ['Unbound lead', 'Unbound harmony']) {
    const { track_id } = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name });
    await service.invoke('music_midi_edit', { track_id, notes: [lead[0]], cc: [] });
    unboundIds.push(track_id);
  }
  await assert.rejects(service.invoke('music_export_artifact', { format: 'wav', artifact: 'unbound.wav' }), error => {
    const failure = service.errorResponse(error);
    assert.equal(failure.error_code, 'instrument_missing');
    assert.deepEqual(failure.details, { unbound_track_ids: unboundIds });
    return true;
  });
});

test('the previous audition still repeats a three-attack cell despite changing the middle pitches', () => {
  const response = lead.map((n, i) => i < 15 ? n : ({ ...n,
    pitch: [72, 69, 76, 77, 72, 69, 74, 71, 67][i - 15]!,
    start: [20, 21, 21.5, 24, 24.5, 25.5, 28, 28.5, 29.5][i - 15]!,
    length: [0.95, 0.45, 1.25, 0.45, 0.95, 1.25, 0.45, 0.95, 1.75][i - 15]!,
  }));
  const previous = audit(response);
  assert.ok('lead_relation' in previous);
  assert.equal(previous.matched_attacks, 7);
  assert.equal(previous.repeated_pattern?.bars, 8);
  const varied = audit(response.filter((_, i) => ![12, 16, 20, 22].includes(i)));
  assert.ok('lead_relation' in varied);
  assert.equal(varied.repeated_pattern, undefined);
});

test('explicit phrase roles survive names and ordering and count gestures across changing bar lengths', () => {
  const note = (pitch: number, start: number, length: number) => ({ pitch, start, length, velocity: 80 });
  const summary: SessionSummary = {
    session_id: 'handoff', revision: 5, dirty: false,
    timeline: { bpm: 110, numerator: 3, denominator: 4, sample_rate: 48000,
      meter_map: [{ beat: 0, numerator: 3, denominator: 4 }, { beat: 6, numerator: 7, denominator: 8 }] },
    tracks: [
      { kind: 'midi', track_id: 'A', name: 'Harmony', notes: [note(73, 1, 1), note(77, 2.5, 2)] },
      { kind: 'midi', track_id: 'B', name: 'Bass', notes: [note(79, 6.5, 1), note(76, 8.5, 1)] },
      { kind: 'midi', track_id: 'C', name: 'Lead', notes: [note(51, 0, 3), note(55, 0, 3), note(63, 3, 1)] },
    ],
  };
  const options = { start_beat: 0, end_beat: 9.5, phrase_roles: { A: 'lead', B: 'lead', C: 'harmony' } };
  const a = analyzeMidiSummary(summary, options).phrase_review;
  const b = analyzeMidiSummary({ ...summary,
    tracks: [...summary.tracks].reverse().map(track => ({ ...track, name: 'Unrelated name' })) }, options).phrase_review;
  assert.deepEqual(a, b);
  assert.equal(a.status, 'variable_meter');
  assert.deepEqual(a.lead_handoffs, [{ from_track_id: 'A', to_track_id: 'B', start_beat: 6.5 }]);
  assert.equal(a.voices[0].cross_bar_attacks, 1);
  assert.equal(a.voices[2].attacks, 2);
  assert.equal(a.voices[2].barline_releases, 1);
});

test('explicit contemporary roles separate exact attacks, overlaps and rests across boundaries', () => {
  const n = (start: number, pitch: number, length=0.5) => ({start,pitch,length,velocity:80});
  const summary: SessionSummary = { session_id:'s', revision:1, dirty:false,
    timeline:{bpm:100,numerator:3,denominator:4,sample_rate:48000}, tracks:[
      {track_id:'a',kind:'midi',name:'support',notes:[n(0,60,2),n(3,65,1)]},
      {track_id:'b',kind:'midi',name:'Lead',notes:[n(0,62),n(0,66),n(0.01,65),n(1,59),n(2,64),n(4,62)]},
    ]};
  const read = () => analyzeMidiSummary(summary,{phrase_roles:{a:'lead',b:'response'}})
    .phrase_review.voices.find(v => v.track_id === 'b')!.interaction!;
  const result=read();
  assert.equal(result.simultaneous,1);
  assert.equal(result.during_lead,3);
  assert.equal(result.outside_lead,2);
  summary.tracks.reverse();
  assert.deepEqual(read(),result);
});

test('non-adjacent themes across meter and lead changes compare independent attributes',async () => {
  const {compareMotifs,compareLines} = await import('../packages/core/motif-comparison.js');
  const {analyzeFormAudit} = await import('../packages/core/analysis.js');
  const a=lead.slice(0,3);
  const b=a.map(n=>({...n,start:9+2*n.start, length:2*n.length, pitch:n.pitch-3,velocity:95}));
  const summary: SessionSummary={session_id:'s',revision:1,dirty:false,
    timeline:{bpm:90,numerator:3,denominator:4,sample_rate:48000,meter_map:[
      {beat:0,numerator:3,denominator:4},{beat:9,numerator:7,denominator:8}]},
    tracks:[{track_id:'a',kind:'midi',notes:a},{track_id:'b',kind:'midi',notes:b}]};
  const comparison=compareMotifs(summary,[{track_id:'a',start_bar:0,end_bar:1},{track_id:'b',start_bar:3,end_bar:5}]);
  assert.equal(comparison.status,'compared');
  assert.deepEqual([comparison.intervals,comparison.rhythm,comparison.durations,comparison.first_pitch_shift],[1,1,1,-3]);
  assert.equal(compareLines(a,[]).status,'insufficient_attacks');
  assert.equal(compareLines(a,[b[0]!,...b]).status,'overlapping_notes');
  const changed=compareLines(a,b.map((n,i)=>({...n,pitch:n.pitch+i})));
  assert.equal(changed.rhythm,1);
  assert.ok(changed.intervals!<1);
  const sections=[{name:'a',start_bar:0,end_bar:3},{name:'b',start_bar:3,end_bar:5}];
  const form=analyzeFormAudit(summary,{sections});
  assert.equal(form.wav_analyzed,false);
  assert.deepEqual(form.per_section[1]!.texture,{start_beat:9,end_beat:16,attacks_per_beat:0.429,sustained_in:0,entering:['b'],leaving:['a']});
});

test('form activity tracks transfers inside unchanged names and levels without counting chord tones twice', async () => {
  const {analyzeFormAudit}=await import('../packages/core/analysis.js');
  const n=(start:number,pitch:number,length:number)=>({start,pitch,length,velocity:65});
  const s:SessionSummary={session_id:'x',revision:1,dirty:false,timeline:{bpm:90,numerator:4,denominator:4,sample_rate:48000},
    tracks:[{track_id:'a',kind:'midi',notes:[n(0,60,5),n(0,64,2),n(6,69,1)]},
      {track_id:'b',kind:'midi',notes:[n(1,65,1),n(4,65,3)]}]};
  const sections=[{name:'a',start_bar:0,end_bar:1},{name:'b',start_bar:1,end_bar:2}];
  const read=()=>analyzeFormAudit(s,{sections}).section_flow;
  const flow=read();
  assert.deepEqual(flow.map(r=>[r.mean_active_tracks,r.collective_rest,r.occupancy_change]),[[1.25,0,null],[1.25,.25,.571]]);
  assert.deepEqual(flow.map(r=>r.voices[0]!.attacks_per_beat),[.25,.25]);
  assert.equal(flow[1]!.voices[0]!.occupancy,.5);
  sections[0]!.name='new name';
  for(const track of s.tracks) for(const note of track.notes!) note.velocity=90;
  assert.deepEqual(flow.map(r => [r.mean_velocity, r.velocity_span]), [[65, 0], [65, 0]]);
  assert.deepEqual(read().map(r => [r.mean_velocity, r.velocity_span]), [[90, 0], [90, 0]]);
});

test('generic section breathing follows the actual release and respects an explicit groove override', async()=>{
  const {GenericGrooveAndHarmonyProvider,GenericInstrumentIdiomRealizer}=await import('../packages/core/arrangement-seam-core.js');
  const groove=new GenericGrooveAndHarmonyProvider().buildGrooveGrid({numerator:3,denominator:4},'custom',.4);
  assert.deepEqual(groove.phrase_breath_bars,[]);
  const voicings=Array.from({length:6},(_,i)=>({start_beat:i*3,end_beat:i*3+3,bar:i,symbol:'C',intensity:.4,pitches:[65,69],bass_pitch:45}));
  const run=(at:number,breath:number[]=[])=>new GenericInstrumentIdiomRealizer().realize({
    track:{role:'strings',track_id:'x',channel:0},voicings,groove:{...groove,phrase_breath_bars:breath},
    range:{start:0,end:18},leadNotes:[{pitch:73,start:3,length:at-3,velocity:81}],
    section_context:{section_id:'s',section_role:'free',active_roles:['strings'],bass_present:false,harmony_dense:false,
      bpm:100,lead_gaps:[{start:at,end:7,lastPitch:73}]},
  }).notes;
  assert.equal(run(5)[1]!.length,2);
  assert.equal(run(5.5)[1]!.length,2.5);
  assert.ok(run(5,[3])[3]!.length<run(5)[3]!.length);
});

test('audit distinguishes held releases and unwritten-in-range attacks after the last declared bar', async () => {
  const {analyzeFormAudit} = await import('../packages/core/analysis.js');
  const note = (start:number,length:number) => ({start,length,velocity:90,pitch:67});
  const summary:SessionSummary = {session_id:'s',revision:1,dirty:false,
    timeline:{bpm:102,numerator:7,denominator:8,sample_rate:48000},
    tracks:[{track_id:'a',kind:'midi',notes:[note(0,3.5),note(3,1),note(3.5,1.25)]}]};
  const audit = (end_bar:number) => analyzeFormAudit(summary,{sections:[{name:'x',start_bar:0,end_bar}]}).midi_after_sections;
  assert.deepEqual(audit(1), {end_beat:3.5,voices:[{track_id:'a',attacks:1,sustained:1,last_release:4.75}]});
  assert.deepEqual(audit(2), {end_beat:7,voices:[]});
});

test('phrase dynamics use window onsets and CC, with bounded simultaneous pitched overlap across meter changes', () => {
  const note = (pitch: number, start: number, length: number, velocity: number, channel = 0) =>
    ({ pitch, start, length, velocity, channel });
  const s: SessionSummary = { session_id: 'expression', revision: 2, dirty: false,
    timeline: { bpm: 110, numerator: 3, denominator: 4, sample_rate: 48000,
      meter_map: [{ beat: 0, numerator: 3, denominator: 4 }, { beat: 6, numerator: 7, denominator: 8 }] },
    tracks: [
      { kind: 'midi', track_id: 'lead', role: 'lead',
        notes: [note(60, 2, 3, 125), note(64, 3, 2, 60), note(60, 5, 3, 80), note(90, 3, 5, 70, 9)],
        cc: [...Array.from({ length: 10 }, (_, controller) => ({ controller, beat: 3, value: 60 })),
          { controller: 9, beat: 6, value: 80 }, { controller: 9, beat: 2, value: 0 }, { controller: 9, beat: 9.5, value: 127 }] },
      ...Array.from({ length: 5 }, (_, i) => ({ kind: 'midi', track_id: 'answer-' + i, notes: [note(62, 3, 5, 90)] })),
      { kind: 'midi', track_id: 'drums', channel: 9, notes: [note(62, 3, 5, 96, 9)] },
      { kind: 'midi', track_id: 'other-drums', is_drums: true, notes: [note(62, 3, 5, 96)] },
      { kind: 'midi', track_id: 'silent', notes: [] },
      { kind: 'midi', track_id: 'tail', notes: [note(72, 2, 1.5, 70)] },
      { kind: 'midi', track_id: 'late', notes: [note(62, 8, 1, 50)] },
    ],
  };
  const review = analyzeMidiSummary(s, { start_beat: 3, end_beat: 9.5 }).phrase_review;
  assert.equal(review.status, 'variable_meter');
  const voice = (id: string) => review.voices.find(v => v.track_id === id)!;
  assert.deepEqual(voice('lead').velocity, { min: 60, max: 80, mean: 70, stddev: 8.165, distinct_values: 3 });
  assert.equal(voice('lead').cc_summary.length, 8);
  assert.deepEqual(voice('lead').cc_summary[0], { controller: 9, count: 2, min: 60, max: 80 });
  assert.deepEqual(voice('lead').cc_summary.map(c => c.controller), [9, 0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(voice('answer-0').velocity, { min: 90, max: 90, mean: 90, stddev: 0, distinct_values: 1 });
  assert.equal(voice('silent').velocity, null);
  assert.equal(voice('tail').velocity, null);
  assert.deepEqual(voice('silent').cc_summary, []);
  assert.deepEqual(voice('late').register_overlap, []);
  assert.deepEqual(voice('drums').register_overlap, []);
  assert.deepEqual(voice('other-drums').register_overlap, []);
  assert.equal(review.voices.flatMap(v => v.register_overlap).length, 4);
  assert.deepEqual(voice('answer-0').register_overlap, [
    { track_id: 'lead', shared_beats: 5, overlapping_beats: 2, overlap_ratio: 0.08, median_pitch_delta: 2 },
  ]);
  assert.ok(Buffer.byteLength(JSON.stringify(review)) < 24 * 1024);
});

test('form dynamics omit carried notes from the new-onset velocity mean and span', async () => {
  const { analyzeFormAudit } = await import('../packages/core/analysis.js');
  const s: SessionSummary = { session_id: 'dynamics', revision: 1, dirty: false,
    timeline: { bpm: 90, numerator: 3, denominator: 4, sample_rate: 48000,
      meter_map: [{ beat: 0, numerator: 3, denominator: 4 }, { beat: 6, numerator: 7, denominator: 8 }] },
    tracks: [{ kind: 'midi', track_id: 'lead', notes: [
      { pitch: 60, start: 5, length: 4, velocity: 100 },
      { pitch: 62, start: 9.5, length: 1, velocity: 40 },
      { pitch: 64, start: 10, length: 1, velocity: 60 },
    ] }] };
  const sections = Array.from({ length: 3 }, (_, i) => ({ name: String(i), start_bar: i + 1, end_bar: i + 2 }));
  const flow = analyzeFormAudit(s, { sections }).section_flow;
  assert.deepEqual(flow.map(r => [r.mean_velocity, r.velocity_span]), [[100, 0], [null, null], [50, 20]]);
});

test('harmonic clashes use clipped cross-track pitched overlaps without requiring a lead', () => {
  const note = (pitch: number, start: number, length: number, channel?: number) =>
    ({ pitch, start, length, velocity: 90, channel });
  const summary: SessionSummary = {
    session_id: 'clashes', revision: 1, dirty: false,
    timeline: { bpm: 90, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [
      { kind: 'midi', track_id: 'sustain', notes: [note(60, 0, 8), note(59, 1, 3)] },
      { kind: 'midi', track_id: 'minor-second', notes: [note(61, 0.5, 1.5), note(61, 0.5, 1.5)] },
      { kind: 'midi', track_id: 'major-seventh', notes: [note(71, 2, 0.25)] },
      { kind: 'midi', track_id: 'mixed', channel: 9, is_drums: true,
        notes: [note(73, 4, 4, 2), note(61, 2, 2, 9)] },
      { kind: 'midi', track_id: 'pure-drums', is_drums: true, notes: [note(61, 2, 2, 0)] },
      { kind: 'midi', track_id: 'passing', notes: [note(61, 3, 0.2499), note(61, 5, 1)] },
    ],
  };
  const scope = { start_beat: 1, end_beat: 5 };
  const result = analyzeMidiSummary(summary, scope).phrase_review;
  assert.equal(result.status, 'missing_lead');
  assert.deepEqual(result.harmonic_clashes, [
    { beat: 1, overlap_beats: 1, interval_semitones: 1, tracks: ['sustain', 'minor-second'], pitches: [60, 61] },
    { beat: 4, overlap_beats: 1, interval_semitones: 13, tracks: ['sustain', 'mixed'], pitches: [60, 73] },
    { beat: 2, overlap_beats: 0.25, interval_semitones: 11, tracks: ['sustain', 'major-seventh'], pitches: [60, 71] },
  ]);

  summary.timeline.meter_map = [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 4, numerator: 3, denominator: 4 }];
  const variable = analyzeMidiSummary(summary, scope).phrase_review;
  assert.equal(variable.status, 'variable_meter');
  assert.deepEqual(variable.harmonic_clashes, result.harmonic_clashes);
});

test('harmonic clashes report the eight longest distinct overlaps', () => {
  const note = (pitch: number, length: number) => ({ pitch, start: 0, length, velocity: 90 });
  const summary: SessionSummary = {
    session_id: 'clash-ranking', revision: 1, dirty: false,
    timeline: { bpm: 90, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [{ kind: 'midi', track_id: 'sustain', notes: [note(60, 16)] },
      ...Array.from({ length: 12 }, (_, i) => ({
        kind: 'midi' as const, track_id: String(i), notes: [note(61, i + 1)],
      }))],
  };
  const { harmonic_clashes } = analyzeMidiSummary(summary).phrase_review;
  assert.deepEqual(harmonic_clashes.map(item => item.overlap_beats), [12, 11, 10, 9, 8, 7, 6, 5]);
});

test('form contrast counts carried notes and bounds silent and always-active track IDs', async () => {
  const { analyzeFormAudit } = await import('../packages/core/analysis.js');
  const note = (start: number, length: number) => ({ pitch: 60, start, length, velocity: 90 });
  const common = Array.from({ length: 17 }, (_, i) => ({
    track_id: 'common-' + i, kind: 'midi' as const, notes: [note(0, 6)],
  }));
  const extras = Array.from({ length: 10 }, (_, i) => ({
    track_id: 'extra-' + i, kind: 'midi' as const, notes: [note(4, 1)],
  }));
  const summary: SessionSummary = {
    session_id: 'texture', revision: 1, dirty: false,
    timeline: { bpm: 90, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [...common, ...extras, { track_id: 'audio', kind: 'audio' }],
  };
  const sections = [{ name: 'sparse', start_bar: 0, end_bar: 1 }, { name: 'full', start_bar: 1, end_bar: 2 }];
  const audit = analyzeFormAudit(summary, { sections });
  assert.deepEqual(audit.section_flow.map(s => [s.active_track_ratio, s.silent_track_count, s.silent_track_ids]), [
    [0.63, 10, extras.slice(0, 8).map(t => t.track_id)], [1, 0, []],
  ]);
  assert.deepEqual(audit.texture_contrast, {
    min_active_tracks: 17, max_active_tracks: 27, full_cast_sections: 1, total_sections: 2,
    always_active_track_ids: common.slice(0, 16).map(t => t.track_id),
  });
  const empty = analyzeFormAudit({ ...summary, tracks: [] }, { sections });
  assert.equal(empty.section_flow[0]!.active_track_ratio, null);
  assert.deepEqual(empty.texture_contrast, {
    min_active_tracks: 0, max_active_tracks: 0, full_cast_sections: 0, total_sections: 2, always_active_track_ids: [],
  });
});

test('section peak pitch includes carried notes and excludes percussion', async () => {
  const { analyzeFormAudit } = await import('../packages/core/analysis.js');
  const summary: SessionSummary = {
    session_id: 'pitch', revision: 1, dirty: false,
    timeline: { bpm: 90, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [{ track_id: 'mixed', kind: 'midi', notes: [
      { pitch: 76, start: 3, length: 2, velocity: 90, channel: 0 },
      { pitch: 96, start: 4, length: 8, velocity: 90, channel: 9 },
    ] }],
  };
  const sections = [0, 1, 2].map(start_bar => ({ name: String(start_bar), start_bar, end_bar: start_bar + 1 }));
  assert.deepEqual(analyzeFormAudit(summary, { sections }).section_flow.map(s => s.peak_pitch), [76, 76, null]);
});

test('form audit deduplicates interval evidence and samples each warning type', async () => {
  const { analyzeFormAudit } = await import('../packages/core/analysis.js');
  const notes = (pitch: number, offset: number) => [0, 4, 8, 12, 16].flatMap(beat => {
    const note = { pitch, start: beat + offset, length: 1, velocity: 76 };
    return [note, { ...note }];
  });
  const summary: SessionSummary = {
    session_id: 'warning-samples', revision: 1, dirty: false,
    timeline: { bpm: 90, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [
      { kind: 'midi', track_id: 'bass', name: 'Bass', role: 'bass', notes: [...notes(48, 0), ...notes(64, 2)] },
      { kind: 'midi', track_id: 'harmony', name: 'Harmony', role: 'harmony', notes: [...notes(49, 0), ...notes(54, 2)] },
    ],
  };
  const full = analyzeFormAudit(summary, {
    sections: [{ name: 'A', start_bar: 0, end_bar: 5, harmony_progression: ['C'] }],
  });
  assert.deepEqual(full.warnings, full.lil_warnings);
  assert.deepEqual(full.lil_warnings.map(warning => warning.beat), [0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
  const compact = compactFormAudit(full);
  assert.deepEqual(compact.anomaly_counts, { diagnostic_flags: 0, lil_actual_warning: 5, lil_assumed_root_warning: 5 });
  assert.deepEqual(compact.lil_warnings, full.lil_warnings.slice(0, 6));
  assert.equal('warnings' in compact, false);
  assert.deepEqual(compact.harmony_metrics_by_section, full.harmony_metrics_by_section);
});

test('MIDI and form audits share explicit, live project, cached and inferred roles, including silent voices', async () => {
  const { analyzeFormAudit } = await import('../packages/core/analysis.js');
  const s: SessionSummary = {
    session_id: 'roles', revision: 2, dirty: false, timeline: { bpm: 90, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [
      { kind: 'midi', track_id: 'a', name: 'Bass', role: 'harmony', role_hint: 'bass', notes: lead },
      { kind: 'midi', track_id: 'b', name: 'Lead', role: ' BASS ', role_hint: 'lead', notes: lead },
      { kind: 'midi', track_id: 'c', name: 'Lead', role: 'unknown', role_hint: 'lead', notes: lead },
      { kind: 'midi', track_id: 'd', name: 'Lead', role_hint: 'response', notes: lead },
      { kind: 'midi', track_id: 'e', name: '和声', role_hint: 'unknown', notes: lead },
      { kind: 'midi', track_id: 'f', name: 'Lead', role: 'lead', notes: [] },
    ],
  };
  const options = { sections: [section], phrase_roles: { a: 'lead', f: 'unassigned' },
    role_map: new Map([['a', 'bass'], ['b', 'lead'], ['c', 'strings']]) };
  const form = analyzeFormAudit(s, options);
  const midi = analyzeMidiSummary(s, options);
  for (const review of [midi.phrase_review, form.phrase_review]) {
    assert.deepEqual(review.voices.map(v => v.role), ['lead', 'bass', 'strings', 'response', 'harmony', 'unassigned']);
    assert.equal(review.status, 'compared');
    assert.ok('lead_track_id' in review && review.lead_track_id === 'a');
    assert.equal(review.voices[0]!.velocity?.max, 81);
    assert.ok(review.voices[1]!.duration_modes.length);
    assert.ok(review.voices[1]!.register_overlap.length);
  }
  assert.deepEqual([...new Set(form.lead_checks.map(c => c.track_id))], ['a']);
  assert.equal(form.macro_metrics.section_similarity_matrix.length, 1);
  assert.equal(s.tracks[0]!.role, 'harmony');
});

test('handoffs, section activity and explicit diagnostics survive multi-lead and zero-lead audits', async () => {
  const { analyzeFormAudit } = await import('../packages/core/analysis.js');
  const s: SessionSummary = {
    session_id: 'group', revision: 3, dirty: false, timeline: { bpm: 90, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: ['a', 'b'].map((track_id, i) => ({ kind: 'midi', track_id, name: 'Solo', role: 'lead',
      notes: Array.from({ length: 16 }, (_, n) => ({ start: 16 * i + n, length: 1, pitch: 72, velocity: 90 })),
      cc: [{ beat: 16 * i, controller: 11, value: 64 }] })),
  };
  const sections = [{ name: 'A', start_bar: 0, end_bar: 4 }, { name: 'B', start_bar: 4, end_bar: 8 }];
  for (const role of ['lead', 'unassigned']) {
    const opts = { sections, phrase_roles: { a: role, b: role } };
    const result = analyzeFormAudit(s, opts);
    const midi = analyzeMidiSummary(s, opts);
    assert.deepEqual(result.flag_codes, []);
    assert.deepEqual(result.diagnostic_flags, []);
    assert.deepEqual(result.section_flow.map(x => x.silent_track_ids), [['b'], ['a']]);
    assert.equal(result.macro_metrics.section_similarity_matrix.length, 2);
    assert.ok(midi.technical_flags.includes('static_velocity'));
    for (const review of [result.phrase_review, midi.phrase_review]) {
      assert.equal(review.status, role === 'lead' ? 'multiple_leads' : 'missing_lead');
      assert.equal('lead_relation' in review, false);
      assert.deepEqual(review.lead_handoffs, role === 'lead' ? [{ from_track_id: 'a', to_track_id: 'b', start_beat: 16 }] : []);
      assert.ok(review.voices.every(v => v.velocity?.stddev === 0 && v.cc_summary.length === 1));
    }
    if (role === 'lead') assert.deepEqual([...new Set(result.lead_checks.filter(c => c.status === 'measured').map(c => c.track_id))], ['a', 'b']);
    else assert.ok(result.lead_checks.every(c => c.status === 'not_applicable'));
  }
});
