import test from 'node:test';
import assert from 'node:assert/strict';
import { phraseOptions, type Comparison } from '../packages/core/phrase-options.js';
import { balanceOption } from '../packages/core/balance-option.js';
import { presetIndex } from '../packages/core/sound-capabilities.js';
import { compositionReview } from '../packages/core/composition-review.js';

const base:Comparison = {session_id:'s',revision:3,status:'compared',lead_track_id:'a',backing_track_ids:['b'],
  start_bar:0,split_bar:4,end_bar:8,end_beat:32,lead_relation:'repeat',same_ending:true,rests:2,
  answered_rests:1,shared_attacks:0,backing_attacks:5};

test('ending option stretches the last two notes without moving the entry',()=>{
  const ending=[{pitch:71,start:28.5,length:.45,velocity:72},{pitch:67,start:29,length:1.25,velocity:81}];
  const out=phraseOptions({...base,ending})?.ending;
  assert.equal(out?.[0]?.start,28.5);
  assert.equal(out?.[1]?.start,29.5);
  assert.equal(ending[1]!.start,29);
});

test('middle candidate uses the supplied chord tones and remains in the selected bar',()=>{
  const events = [76, 72, 69].map((pitch, i) => ({ start: 20 + i / 2, length: 0.45, velocity: 70, pitch }));
  const idea=phraseOptions({...base,lead_relation:'near_repeat',development_bars:[{start_beat:20,end_beat:24,events}]})?.development?.[0]?.events;
  assert.ok(idea);
  assert.deepEqual(idea.map(e => e.pitch), [72, 69, 76]);
  assert.ok(idea.every(n => n.start >= 20 && n.start + n.length <= 24));
  assert.notDeepEqual(idea.map(e => e.start), events.map(e => e.start));
});

test('stem headroom and solo checks bound the fader option',()=>{
  const stem = { track_id: "piano", role: "harmony", volume_db: -10, status: "under_target", peak_dbfs: -15,
    comparison_status: "compared", reference_track_id: "flute", target_relative_rms_db: -3.5, relative_rms_db: -19,
    muted: false, solo_active: false };
  const report = { session_id: "s", revision: 3, master_audio: { peak_dbfs: -10 },
    stems: [stem, { track_id: "flute", role: "lead", status: "audible" }] };

  const read=()=>balanceOption(report)?.candidate;
  assert.equal(read()?.audition_volume_db, -4);
  report.master_audio.peak_dbfs = -4;
  assert.equal(read()?.audition_volume_db, -8);
  report.master_audio.peak_dbfs = -1;
  assert.equal(read(), undefined);
  report.master_audio.peak_dbfs = -10;

  stem.solo_active = true;
  assert.equal(read(), undefined);
  stem.solo_active = false;
  stem.comparison_status = "comparison_unavailable";
  assert.equal(read(), undefined);
  stem.comparison_status = "compared";
});

test('complete answer keeps the original bar limits and channel',()=>{
  const answer_context = [[72, 76, 79], [72, 69, 76], [77, 72, 69], [74, 71, 67]].map((pitches, i) => ({
    start_beat: 16 + 4*i, end_beat: 20 + 4*i, pitch_classes: pitches.map(p => p % 12),
    events: pitches.map((pitch, j) => ({ pitch, start: 16 + i*4 + j/2, length: 0.45, velocity: 78, channel: 1 })),
  }));
  const bars=phraseOptions({...base,lead_relation:"varied_return",repeated_pattern:{bars:8,attacks_per_bar:3},answer_context})?.development as typeof answer_context;
  assert.equal(bars.length, 4);
  assert.ok(bars[0].events[0].start > 17);
  assert.ok(new Set(bars.map(bar => bar.events.length)).size >= 2);
  assert.ok(bars.some(bar => bar.events.some(n => n.length > 2)));
  assert.ok(bars.every(bar => bar.events.every((n, i) => n.channel === 1 && n.pitch >= 67 && n.pitch <= 79 &&
    n.start >= bar.start_beat && n.start + n.length <= (bar.events[i + 1]?.start ?? bar.end_beat))));
  assert.notEqual(bars.at(-1)?.events.at(-1)?.pitch, 67);
});

test('ensemble option is bounded by the hottest part',()=>{
  const report = {
    session_id: "s", revision: 3, master_audio: { peak_dbfs: -12 },
    ensemble_balance: { status: "measured", lead_track_id: "flute", backing_track_ids: ["piano", "low"],
      backing_minus_lead_lu: -5.2, backing_true_peak_dbtp: -12 },
    stems: [{ track_id: "flute", role: "lead", status: "audible" },
      { track_id: "piano", role: "harmony", status: "audible", volume_db: 3, peak_dbfs: -15 },
      { track_id: "low", role: "bass", status: "audible", volume_db: -3, peak_dbfs: -12 }],
  };
  assert.deepEqual(balanceOption(report)?.candidates?.map(s => s.audition_volume_db), [6, 0]);
  report.ensemble_balance.backing_minus_lead_lu = 1.6;
  assert.equal(balanceOption(report), undefined);
  report.ensemble_balance.backing_minus_lead_lu = -5.2;
});

test("catalog indexing retains named presets beyond the prefix",()=>{
  const presets=Array.from({length:300},(_,i)=>({preset_id:"opaque"+i,label:"Sound "+i,midi_channel:0}));
  const index=presetIndex(presets)!;
  assert.ok(index.preset_index?.some(r=>r[0]==="Sound 216" && r[1]==="opaque216"));
  assert.equal(index.omitted,44);
});

test("a change of evidence moves the boundary inquiry without imposing a form",async()=>{
  const section_flow=[null,.1,.6].map((occupancy_change,i)=>({start_bar:i*5,end_bar:i*5+5,occupancy_change,attacks_per_beat:i}));
  const query=()=>compositionReview({section_flow});
  assert.equal(query()?.boundary,5);
  section_flow[1]!.occupancy_change=.9;
  assert.equal(query()?.boundary,10);
  section_flow[1]!.start_bar=6;
  section_flow[2]!.occupancy_change=null;
  assert.equal(query(),undefined);
  const pair={left:0,right:1,rhythm:0,contour:0,intervals:0,palette_overlap:1};
  assert.equal(compositionReview({sketch_review:{pairs:[pair]}})?.focus,"justify_shared_instrumentation");
});

test("composition review checks development and abrupt boundaries independently",async()=>{
  const profile={development:{intervals:1,rhythm:1}};
  const sketch=compositionReview({sketch_review:{pairs:[],profiles:[{},profile]}});
  assert.deepEqual(sketch?.unchanged_interval_and_rhythm,[1]);
  const section_flow=[null,.1,.6].map((occupancy_change,i)=>({start_bar:i*5,end_bar:i*5+5,occupancy_change,attacks_per_beat:i}));
  const advice=compositionReview({section_flow,diagnostic_flags:[{code:"abrupt_section_boundary",boundary_bars:[10,23]}]});
  assert.deepEqual(advice?.check_cuts,[10]);
  assert.equal(advice?.boundary,5);
});
