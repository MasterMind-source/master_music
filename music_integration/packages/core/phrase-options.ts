type PhraseNote = { start: number; length: number; pitch: number; velocity: number; channel?: number };
export interface Comparison {
  session_id: string; revision: number; status: "compared";
  start_bar: number; split_bar: number; end_bar: number; end_beat: number;
  lead_track_id: string; backing_track_ids: string[];
  lead_relation: string; same_ending: boolean;
  rests: number; answered_rests: number; shared_attacks: number; backing_attacks: number;
  repeated_pattern?: { bars: number; attacks_per_bar: number };
  transposed_by?: number;
  answer_context?: { start_beat: number; end_beat: number; pitch_classes: number[]; events: PhraseNote[] }[];
  development_bars?: { start_beat: number; end_beat: number; events: PhraseNote[] }[];
  near_lead_notes?: number; ending?: PhraseNote[];
}

// Give space to a repeated cell by stretching its own intervals in time.
// The input identifies safe monophonic cells; never synthesize a replacement for missing context.
function answerPattern(review: Comparison) {
  const bars = review.answer_context;
  if (!review.repeated_pattern || !Array.isArray(bars) || !bars.length || bars.length > 16) return [];
  const result = [];
  for (const [i, bar] of bars.entries()) {
    if (!bar || !(bar.end_beat > bar.start_beat) || bar.end_beat > review.end_beat ||
        !Array.isArray(bar.events) || !bar.events.length || bar.events.length > 8 ||
        bar.events.some((n,j) => !Number.isInteger(n.pitch) || n.pitch < 0 || n.pitch > 127 ||
          !Number.isFinite(n.velocity) || n.start < bar.start_beat || !(n.length > 0) ||
          !(n.start+n.length <= (bar.events[j+1]?.start ?? bar.end_beat)) ||
          n.channel !== bar.events[0]!.channel || !bar.pitch_classes?.includes(n.pitch % 12))) return [];
    const span = bar.end_beat-bar.start_beat;
    const first = bar.events[0]!, last = bar.events.at(-1)!;
    const spare = bar.end_beat-last.start-last.length;
    const delay = i === 0 ? spare/2 : 0;
    const source = i === 0 && bar.events.length > 2 ? [first,last] : bar.events;
    const response = i === bars.length-1 && source.length > 1 ? source.slice(1).concat(first) : source;
    const events = source.map((n,j) => {
      const start = n.start+delay;
      const room = (source[j+1]?.start ?? bar.end_beat-delay)-n.start;
      return { ...n, pitch:response[j]!.pitch, start, length:Math.min(room, n.length +
        (room-n.length) * (i === bars.length-1 ? .6 : 1-n.length/span)) };
    });
    result.push({start_beat:bar.start_beat,end_beat:bar.end_beat,events});
  }
  return result;
}

// Keep the hook and cadence. Reuse the bar's chord tones and register, but change
// where the line turns and which attack gets time to breathe.
function developMiddle(review: Comparison) {
  const bars = review.development_bars;
  if (!Array.isArray(bars) || bars.length > 2) return [];
  const beats = review.end_beat / review.end_bar;
  return bars.flatMap(({ start_beat, end_beat, events }) => {
    if (!(start_beat >= (review.split_bar + 1) * beats && end_beat <= review.end_beat - beats) ||
        !Array.isArray(events) || events.length < 3 || events.length > 8 ||
        events.some((n, i) => !n || !Number.isInteger(n.pitch) || n.pitch < 0 || n.pitch > 127 ||
          !(n.start >= start_beat && n.length > 0 && n.start + n.length <= (events[i + 1]?.start ?? end_beat)))) return [];
    const pitches = events.map(n => n.pitch);
    const reverse = start_beat >= (review.split_bar + 2) * beats;
    const shapes = [pitches.slice(1).concat(pitches[0]!), [...pitches].reverse()];
    if (reverse) shapes.reverse();
    const shape = shapes.find(line => line.filter((p, i) => p !== pitches[i]).length >= 2 &&
      line.every((p, i) => !i || Math.abs(p - line[i - 1]!) <= 9));
    if (!shape) return [];
    const last = events.at(-1)!;
    const offset = Math.min(0.5, Math.floor((end_beat - last.start - last.length - 0.5) * 4) / 4);
    const pivot = reverse ? 1 : 0;
    const idea = events.map((n, i) => ({
      ...n, pitch: shape[i]!,
      start: n.start + (offset > 0 && i > pivot ? offset : 0),
      length: n.length + (offset > 0 && i === pivot ? offset : 0),
    }));
    return [{ start_beat, end_beat, events: idea }];
  });
}

// An audition idea only. Preserve pitches, first attack and phrase boundary, stretch into the rest.
function varyEnding(review: Comparison) {
  if (!Array.isArray(review.ending) || review.ending.length !== 2) return;
  const [a, b] = review.ending;
  if (!a || !b || ![a, b].every(n => Number.isFinite(n.start) && Number.isFinite(n.length) && n.length > 0)
      || a.start + a.length > b.start || b.start + b.length > review.end_beat) return;
  const room = review.end_beat - b.start - b.length;
  if (room < 0.75) {
    // A held cadence already reaches the boundary. Leave a breath before it instead.
    if (a.length < 0.75 || b.length < 0.5) return;
    return [{ ...a, length: a.length - 0.5 }, { ...b }];
  }
  const delay = room >= 1.5 ? 0.5 : 0.25;
  return [{ ...a, length: a.length + delay }, { ...b, start: b.start + delay, length: b.length + delay }];
}


// Candidate notes are calculated here only. Selection and authorization belong to the caller.
export function phraseOptions(review: Comparison) {
  if (review.lead_relation !== 'repeat' && review.lead_relation !== 'near_repeat' &&
      !review.repeated_pattern && review.transposed_by === undefined) return;
  const answer = answerPattern(review);
  const development = answer.length ? answer : developMiddle(review);
  return development.length ? { development } : { ending: varyEnding(review) };
}
