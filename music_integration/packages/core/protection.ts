import { ControlChange, Note, TrackSummary } from './contracts.js';

export type ProtectionKind = 'notes' | 'expression' | 'sound' | 'mix' | 'timeline' | 'artifact' | 'project_meta';

export interface ProtectionDiff {
  kind: ProtectionKind;
  passed: boolean;
  details: string;
  target?: string;
}

export interface ProtectionInput {
  before: any;
  after: any;
  targetTrackId: string;
  startBeat: number;
  endBeat: number;
  artifactBefore?: string[];
  preserveTargetCc?: boolean;
}

const stable = (v: any): string =>
  JSON.stringify(v, (k, x) => (k === 'route_pbd_id' || k === 'session_id' || k === 'revision' ? undefined : x));

function notesOutside(t?: TrackSummary, start = 0, end = 0) {
  return (t?.notes ?? [])
    .filter((n: Note) => n.start < start || n.start + n.length > end)
    .map((n) => ({ pitch: n.pitch, start: n.start, length: n.length, velocity: n.velocity, channel: n.channel }));
}

function allNotes(t?: TrackSummary) {
  return (t?.notes ?? []).map((n) => ({ pitch: n.pitch, start: n.start, length: n.length, velocity: n.velocity, channel: n.channel }));
}

function ccOutside(t?: TrackSummary, start = 0, end = 0) {
  return (t?.cc ?? [])
    .filter((c: ControlChange) => c.beat < start || c.beat >= end)
    .map((c) => ({
      controller: c.controller,
      beat: Math.round(c.beat * 1000) / 1000,
      value: c.value,
      channel: c.channel ?? 0,
    }))
    .sort((a, b) => a.beat - b.beat || a.controller - b.controller || a.channel - b.channel || a.value - b.value);
}

function allCc(t?: TrackSummary) {
  return (t?.cc ?? [])
    .map((c) => ({
      controller: c.controller,
      beat: Math.round(c.beat * 1000) / 1000,
      value: c.value,
      channel: c.channel ?? 0,
    }))
    .sort((a, b) => a.beat - b.beat || a.controller - b.controller || a.channel - b.channel || a.value - b.value);
}

export function protectionDiff(i: ProtectionInput): ProtectionDiff[] {
  const b = i.before ?? {};
  const a = i.after ?? {};
  const bt = (b.tracks ?? []) as TrackSummary[];
  const at = (a.tracks ?? []) as TrackSummary[];
  const targetB = bt.find((t) => t.track_id === i.targetTrackId);
  const targetA = at.find((t) => t.track_id === i.targetTrackId);
  const diffs: ProtectionDiff[] = [];
  const nonTargets = bt.filter((t) => t.track_id !== i.targetTrackId);
  const nonAfter = at.filter((t) => t.track_id !== i.targetTrackId);

  diffs.push({
    kind: 'notes',
    passed:
      stable(notesOutside(targetB, i.startBeat, i.endBeat)) === stable(notesOutside(targetA, i.startBeat, i.endBeat)) &&
      nonTargets.every((t) => stable(allNotes(t)) === stable(allNotes(nonAfter.find((x) => x.track_id === t.track_id)))),
    details: 'non-target tracks and out-of-range notes preserved',
    target: i.targetTrackId,
  });

  const hasExpression = [...bt, ...at].some((t) => Array.isArray(t.cc));
  const targetCc = (track?: TrackSummary) => i.preserveTargetCc ? allCc(track) : ccOutside(track, i.startBeat, i.endBeat);
  const exprPassed =
    !hasExpression ||
    (stable(targetCc(targetB)) === stable(targetCc(targetA)) &&
      nonTargets.every((t) => stable(allCc(t)) === stable(allCc(nonAfter.find((x) => x.track_id === t.track_id)))));
  diffs.push({
    kind: 'expression',
    passed: exprPassed,
    details: hasExpression
      ? exprPassed
        ? 'non-target tracks and out-of-range CC expression events preserved'
        : 'out-of-scope CC expression mutation detected'
      : 'expression data unsupported by provider',
    target: i.targetTrackId,
  });

  diffs.push({
    kind: 'sound',
    passed:
      stable(targetB?.sound_binding) === stable(targetA?.sound_binding) &&
      nonTargets.every(
        (t) => stable(t.sound_binding) === stable(nonAfter.find((x) => x.track_id === t.track_id)?.sound_binding),
      ),
    details: 'sound bindings preserved',
  });

  diffs.push({
    kind: 'mix',
    passed:
      stable(targetB?.automation) === stable(targetA?.automation) &&
      nonTargets.every(t => stable(t.automation) === stable(nonAfter.find(x => x.track_id === t.track_id)?.automation)) &&
      stable(targetB?.mix) === stable(targetA?.mix) &&
      nonTargets.every((t) => stable(t.mix) === stable(nonAfter.find((x) => x.track_id === t.track_id)?.mix)),
    details: 'mix and automation preserved',
  });

  diffs.push({
    kind: 'timeline',
    passed: stable(b.timeline) === stable(a.timeline),
    details: 'timeline preserved',
  });

  diffs.push({
    kind: 'artifact',
    passed: stable(i.artifactBefore ?? []) === stable(a.artifacts?.map((x: any) => x.artifact) ?? []),
    details: 'historical artifacts remain addressable',
  });

  const metaB = { ...b };
  const metaA = { ...a };
  delete metaB.tracks;
  delete metaA.tracks;
  delete metaB.artifacts;
  delete metaA.artifacts;
  delete metaB.dirty;
  delete metaA.dirty;
  delete metaB.transport;
  delete metaA.transport;
  delete metaB.edit_history;
  delete metaA.edit_history;
  diffs.push({
    kind: 'project_meta',
    passed: stable(metaB) === stable(metaA),
    details: 'project metadata preserved',
  });

  return diffs;
}
