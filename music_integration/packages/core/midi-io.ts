import { ControlChange, IntegrationError, Note, PitchBendEvent } from './contracts.js';

export interface ParsedMidiTrack {
  index: number;
  name: string;
  channel: number;
  program: number | null;
  is_drums: boolean;
  role_hint?: string;
  notes: Note[];
  cc: ControlChange[];
  pitch_bend?: PitchBendEvent[];
}

export interface ParsedMidi {
  format: number;
  bpm: number;
  numerator: number;
  denominator: number;
  ticks_per_quarter: number;
  total_beats: number;
  tracks: ParsedMidiTrack[];
}

export interface SmfPosition {
  tick: number;
  beat: number;
  seconds: number;
}

export interface SmfTempo extends SmfPosition {
  bpm: number;
  microseconds_per_quarter: number;
}

export interface SmfMeter extends SmfPosition {
  numerator: number;
  denominator: number;
  clocks_per_click: number;
  notated_32nds_per_quarter: number;
}

interface SmfEvent {
  tick: number;
  /** Event ordinal within the physical track, shared by its logical tracks. */
  order: number;
}

interface SmfBank {
  msb: number;
  lsb: number;
}

interface SmfNote extends Note, SmfEvent {
  end_tick: number;
  /** Null when the key was still held at End of Track. */
  end_order: number | null;
}

interface SmfControlChange extends ControlChange, SmfEvent {}
interface SmfPitchBend extends PitchBendEvent, SmfEvent {}
interface SmfProgram extends SmfEvent {
  beat: number;
  program: number;
  bank: SmfBank;
}

export interface ParsedSmfTrack extends ParsedMidiTrack {
  physical_track: number;
  logical_track: number;
  /** Bank of the patch at the first note, or the initial patch on a track without notes. */
  initial_bank: SmfBank;
  bank_changes: SmfControlChange[];
  program_changes: SmfProgram[];
  note_count: number;
  cc_count: number;
  pitch_bend_count: number;
  pitch_range: { min: number; max: number } | null;
  notes: SmfNote[];
  cc: SmfControlChange[];
  pitch_bend?: SmfPitchBend[];
}

export interface SmfBar {
  /** One-based bar number on the returned timeline. */
  number: number;
  start: SmfPosition;
  end: SmfPosition;
  numerator: number;
  denominator: number;
}

interface SmfText extends SmfEvent {
  physical_track: number;
  type: number;
  text: string;
}

export interface ParsedSmf extends ParsedMidi {
  format: 0 | 1;
  physical_track_count: number;
  tracks: ParsedSmfTrack[];
  tempo_map: SmfTempo[];
  meter_map: SmfMeter[];
  meta_text: SmfText[];
  bars: SmfBar[];
  first_note: SmfPosition | null;
  last_note_end: SmfPosition | null;
  end_of_track: SmfPosition;
  /** Source position of the returned timeline's origin. */
  trim_offset: SmfPosition;
  /** Note-on alignment to the source timeline's quarter-note grid. */
  grid_alignment: {
    subdivision: 4;
    tolerance_ticks: 10;
    note_count: number;
    strict_count: number;
    within_tolerance_count: number;
    strict_ratio: number;
    within_tolerance_ratio: number;
  };
}

export interface ParseMidiOptions {
  /** Start a new timeline at the first note or at the start of its source bar. */
  trim_leading_silence?: 'first_note' | 'bar';
}

const MAX_PITCH_BENDS = 1_048_576;
const MAX_SMF_EVENTS = 1_048_576;
const MAX_SMF_BARS = 100_000;
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const GB18030 = new TextDecoder('gb18030');

function decodeText(data: Buffer): string {
  try {
    return UTF8.decode(data);
  } catch {
    return GB18030.decode(data);
  }
}

function readVlq(buf: Buffer, offset: number, end: number): { value: number; next: number } {
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4; i += 1) {
    if (pos >= end) throw new IntegrationError('invalid_input', 'midi_truncated_vlq');
    const b = buf[pos++]!;
    value = (value << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) return { value, next: pos };
  }
  throw new IntegrationError('invalid_input', 'midi_invalid_vlq');
}

type RawTempo = Omit<SmfTempo, 'beat' | 'seconds' | 'bpm'>;
type RawMeter = Omit<SmfMeter, 'beat' | 'seconds'>;
type RawNote = SmfEvent & { pitch: number; velocity: number; end_tick: number; end_order: number | null };
type RawCc = SmfEvent & Pick<ControlChange, 'controller' | 'value'>;
type RawBend = SmfEvent & Pick<PitchBendEvent, 'value'>;
type RawProgram = Omit<SmfProgram, 'beat'>;
type OpenNote = SmfEvent & { velocity: number };

interface ChannelEvents {
  bank: SmfBank;
  notes: RawNote[];
  cc: RawCc[];
  bends: RawBend[];
  programs: RawProgram[];
  active: Map<number, { notes: OpenNote[]; head: number }>;
}

interface SmfEvents {
  count: number;
  bendCount: number;
  tempos: RawTempo[];
  meters: RawMeter[];
  text: SmfText[];
}

function readTrack(buf: Buffer, pos: number, end: number, physicalTrack: number, events: SmfEvents) {
  const channels = new Map<number, ChannelEvents>();
  let name = `Track ${physicalTrack + 1}`;
  let tick = 0;
  let runningStatus = 0;
  let order = 0;
  let ended = false;

  while (pos < end) {
    if (++events.count > MAX_SMF_EVENTS) throw new IntegrationError('invalid_input', 'midi_event_budget_exceeded');
    const delta = readVlq(buf, pos, end);
    tick += delta.value;
    pos = delta.next;
    const at = { tick, order: order++ };
    if (pos >= end) throw new IntegrationError('invalid_input', 'midi_truncated_event');

    let status = buf[pos]!;
    if (status < 0x80) {
      if (!runningStatus) throw new IntegrationError('invalid_input', 'midi_missing_running_status');
      status = runningStatus;
    } else {
      pos += 1;
      runningStatus = status < 0xf0 ? status : 0;
    }

    if (status === 0xff || status === 0xf0 || status === 0xf7) {
      if (status === 0xff && pos >= end) throw new IntegrationError('invalid_input', 'midi_truncated_meta');
      const type = status === 0xff ? buf[pos++]! : null;
      const length = readVlq(buf, pos, end);
      const data = length.next;
      pos = data + length.value;
      if (pos > end) throw new IntegrationError('invalid_input', 'midi_truncated_event_payload');
      if (type === null) continue;

      if (type === 0x2f) {
        if (length.value !== 0 || pos !== end) throw new IntegrationError('invalid_input', 'midi_invalid_end_of_track');
        ended = true;
        break;
      }
      if (type === 0x51) {
        if (length.value !== 3 || buf.readUIntBE(data, 3) === 0) throw new IntegrationError('invalid_input', 'midi_invalid_tempo');
        events.tempos.push({ tick, microseconds_per_quarter: buf.readUIntBE(data, 3) });
      } else if (type === 0x58) {
        if (length.value !== 4 || buf[data] === 0) throw new IntegrationError('invalid_input', 'midi_invalid_meter');
        events.meters.push({ tick, numerator: buf[data]!, denominator: 2 ** buf[data + 1]!,
          clocks_per_click: buf[data + 2]!, notated_32nds_per_quarter: buf[data + 3]! });
      } else if (type >= 0x01 && type <= 0x09) {
        const decoded = decodeText(buf.subarray(data, pos));
        events.text.push({ ...at, physical_track: physicalTrack, type, text: decoded });
        if (type === 0x03 && decoded.trim()) name = decoded.trim();
      }
      continue;
    }
    if (status >= 0xf0) throw new IntegrationError('invalid_input', 'midi_invalid_status');
    const kind = status & 0xf0;
    const channel = status & 0x0f;
    const size = kind === 0xc0 || kind === 0xd0 ? 1 : 2;
    const a = buf[pos]!;
    const b = size === 2 ? buf[pos + 1]! : 0;
    if (pos + size > end || a > 127 || b > 127) {
      throw new IntegrationError('invalid_input', kind === 0xe0 ? 'invalid_pitch_bend' : 'midi_invalid_channel_event');
    }
    pos += size;

    let track = channels.get(channel);
    if (!track) {
      track = { bank: { msb: 0, lsb: 0 }, notes: [], cc: [], bends: [], programs: [], active: new Map() };
      channels.set(channel, track);
    }
    if (kind === 0x90 && b > 0) {
      const queue = track.active.get(a) ?? { notes: [], head: 0 };
      queue.notes.push({ ...at, velocity: b });
      track.active.set(a, queue);
    } else if (kind === 0x80 || kind === 0x90) {
      const queue = track.active.get(a);
      if (!queue) continue;
      const open = queue.notes[queue.head++]!;
      track.notes.push({ ...open, pitch: a, end_tick: tick, end_order: at.order });
      if (queue.head === queue.notes.length) track.active.delete(a);
    } else if (kind === 0xb0) {
      track.cc.push({ ...at, controller: a, value: b });
      if (a === 0) track.bank.msb = b;
      if (a === 32) track.bank.lsb = b;
    } else if (kind === 0xc0) {
      track.programs.push({ ...at, program: a, bank: { ...track.bank } });
    } else if (kind === 0xe0) {
      if (++events.bendCount > MAX_PITCH_BENDS) throw new IntegrationError('invalid_input', 'pitch_bend_budget_exceeded');
      track.bends.push({ ...at, value: (a | (b << 7)) - 8192 });
    }
  }

  if (!ended) throw new IntegrationError('invalid_input', 'midi_missing_end_of_track', false, undefined, { physical_track: physicalTrack });
  for (const channel of channels.values()) {
    for (const [pitch, queue] of channel.active) {
      for (let i = queue.head; i < queue.notes.length; i += 1) {
        channel.notes.push({ ...queue.notes[i]!, pitch, end_tick: tick, end_order: null });
      }
    }
    channel.notes.sort((a, b) => a.tick - b.tick || a.pitch - b.pitch || a.order - b.order);
  }
  return { name, channels, endTick: tick };
}

/** Last point at or before the target, including the last of any same-position changes. */
function pointIndex<T>(points: readonly T[], target: number, key: (point: T) => number): number {
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (key(points[mid]!) <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

const tickOf = (point: { tick: number }) => point.tick;

function buildTempoMap(points: RawTempo[], ppq: number): SmfTempo[] {
  let seconds = 0;
  let previous: SmfTempo | undefined;
  return points.map(point => {
    if (previous) seconds += (point.tick - previous.tick) * previous.microseconds_per_quarter / (ppq * 1e6);
    previous = { ...point, beat: point.tick / ppq, seconds, bpm: 60e6 / point.microseconds_per_quarter };
    return previous;
  });
}

type SmfClock = Pick<ParsedSmf, 'tempo_map' | 'ticks_per_quarter'>;

export function midiTickToSeconds(midi: SmfClock, tick: number): number {
  const tempo = midi.tempo_map[Math.max(0, pointIndex(midi.tempo_map, tick, tickOf))]!;
  return tempo.seconds + (tick - tempo.tick) * tempo.microseconds_per_quarter / (midi.ticks_per_quarter * 1e6);
}

export function midiSecondsToTick(midi: SmfClock, seconds: number): number {
  const tempo = midi.tempo_map[Math.max(0, pointIndex(midi.tempo_map, seconds, point => point.seconds))]!;
  return tempo.tick + (seconds - tempo.seconds) * midi.ticks_per_quarter * 1e6 / tempo.microseconds_per_quarter;
}

export function midiBeatToSeconds(midi: SmfClock, beat: number): number {
  return midiTickToSeconds(midi, beat * midi.ticks_per_quarter);
}

export function midiSecondsToBeat(midi: SmfClock, seconds: number): number {
  return midiSecondsToTick(midi, seconds) / midi.ticks_per_quarter;
}

function position(clock: SmfClock, tick: number): SmfPosition {
  return { tick, beat: tick / clock.ticks_per_quarter, seconds: midiTickToSeconds(clock, tick) };
}

function rebaseMap<T extends { tick: number }>(points: T[], offset: number): T[] {
  if (!offset) return points;
  const before = pointIndex(points, offset, tickOf);
  // At an exact boundary keep every point on that boundary in source order.
  let start = before;
  while (start > 0 && points[start - 1]!.tick === offset) start -= 1;
  return points.slice(start).map(point => ({ ...point, tick: Math.max(0, point.tick - offset) }));
}

function ticksPerBar(meter: RawMeter, ppq: number): number {
  return ppq * meter.numerator * 4 / meter.denominator;
}

function buildBars(clock: SmfClock, meters: SmfMeter[], endTick: number): SmfBar[] {
  const bars: SmfBar[] = [];
  for (let i = 0; i < meters.length; i += 1) {
    const meter = meters[i]!;
    if (meter.tick >= endTick) break;
    const next = meters[i + 1]?.tick ?? Infinity;
    const width = ticksPerBar(meter, clock.ticks_per_quarter);
    const count = Math.ceil((Math.min(next, endTick) - meter.tick) / width);
    if (bars.length + count > MAX_SMF_BARS || (count > 0 && meter.tick + width === meter.tick)) {
      throw new IntegrationError('invalid_input', 'midi_bar_budget_exceeded');
    }
    for (let bar = 0; bar < count; bar += 1) {
      const start = meter.tick + bar * width;
      const end = Math.min(next, meter.tick + (bar + 1) * width);
      bars.push({ number: bars.length + 1, start: position(clock, start), end: position(clock, end),
        numerator: meter.numerator, denominator: meter.denominator });
    }
  }
  return bars;
}

function inheritedCc(cc: RawCc[], before: number, priorProgram?: RawProgram): RawCc[] {
  const latest = new Map<number, RawCc>();
  const parameterEdits: RawCc[] = [];
  const patchBank = new Map<number, RawCc>();
  for (let i = 0; i <= before; i += 1) {
    const event = cc[i]!;
    const controller = event.controller;
    // All Sound Off and All Notes Off are momentary commands.
    if (controller === 120 || controller === 123) continue;
    // Replay RPN/NRPN writes and resets in order to preserve their effects.
    if (controller === 6 || controller === 38 || (controller >= 96 && controller <= 101) || controller === 121) {
      parameterEdits.push(event);
    } else {
      latest.set(controller, event);
    }
    if (priorProgram && event.order < priorProgram.order && (controller === 0 || controller === 32)) {
      patchBank.set(controller, event);
    }
  }
  return [...new Set([...latest.values(), ...parameterEdits, ...patchBank.values()])].sort((a, b) => a.order - b.order);
}

function buildLogicalTrack(raw: ChannelEvents, physicalTrack: number, index: number, channel: number, name: string,
  ppq: number, offset: number): ParsedSmfTrack {
  const first = raw.notes[0];
  // Source ordering distinguishes a patch change before a note from one after it at the same tick.
  let onsetOrder = first?.order ?? Infinity;
  for (const note of raw.notes) {
    if (note.tick !== first.tick) break;
    onsetOrder = Math.min(onsetOrder, note.order);
  }
  const initialProgram = first ? raw.programs[pointIndex(raw.programs, onsetOrder - 1, event => event.order)] : raw.programs[0];
  const initialBank = { msb: 0, lsb: 0 };
  if (!initialProgram) {
    for (const event of raw.cc) {
      if (event.order >= onsetOrder) break;
      if (event.controller === 0) initialBank.msb = event.value;
      if (event.controller === 32) initialBank.lsb = event.value;
    }
  }
  const before = (events: SmfEvent[]) => pointIndex(events, Math.ceil(offset) - 1, tickOf);
  const priorProgram = before(raw.programs);
  const priorBend = before(raw.bends);
  const priorCc = before(raw.cc);
  const place = <T extends SmfEvent>(event: T) => {
    const tick = Math.max(0, event.tick - offset);
    return { ...event, tick, beat: tick / ppq };
  };
  const cc = [...inheritedCc(raw.cc, priorCc, raw.programs[priorProgram]), ...raw.cc.slice(priorCc + 1)]
    .map(event => ({ ...place(event), channel }));
  const bends = raw.bends.slice(Math.max(0, priorBend)).map(event => ({ ...place(event), channel }));
  let min = Infinity, max = -Infinity;
  const notes = raw.notes.map(note => {
    min = Math.min(min, note.pitch);
    max = Math.max(max, note.pitch);
    const tick = note.tick - offset;
    return { ...note, channel, tick, end_tick: note.end_tick - offset, start: tick / ppq,
      length: (note.end_tick - note.tick) / ppq };
  });
  return {
    index, physical_track: physicalTrack, logical_track: index, channel, name, program: initialProgram?.program ?? null,
    initial_bank: initialProgram?.bank ?? initialBank, is_drums: channel === 9, notes, cc,
    bank_changes: cc.filter(event => event.controller === 0 || event.controller === 32),
    program_changes: raw.programs.slice(Math.max(0, priorProgram)).map(place),
    note_count: notes.length, cc_count: cc.length, pitch_bend_count: bends.length,
    pitch_range: notes.length ? { min, max } : null,
    ...(bends.length ? { pitch_bend: bends } : {}),
  };
}

export function parseMidiBuffer(buf: Buffer, options: ParseMidiOptions = {}): ParsedSmf {
  if (buf.length < 14 || buf.toString('latin1', 0, 4) !== 'MThd') {
    throw new IntegrationError('invalid_input', 'invalid_midi_header');
  }
  const headerLen = buf.readUInt32BE(4);
  if (headerLen < 6 || 8 + headerLen > buf.length) {
    throw new IntegrationError('invalid_input', 'invalid_midi_header_length');
  }
  const format = buf.readUInt16BE(8);
  if (format !== 0 && format !== 1) {
    throw new IntegrationError('invalid_input', format === 2 ? 'midi_type_2_unsupported' : 'midi_format_unsupported',
      false, undefined, { format });
  }
  const trackCount = buf.readUInt16BE(10);
  if (!trackCount || (format === 0 && trackCount !== 1)) {
    throw new IntegrationError('invalid_input', 'midi_invalid_track_count', false, undefined, { format, track_count: trackCount });
  }
  const ppq = buf.readUInt16BE(12);
  if (ppq & 0x8000) throw new IntegrationError('invalid_input', 'midi_smpte_timecode_unsupported', false, undefined, { division: ppq });
  if (!ppq) throw new IntegrationError('invalid_input', 'midi_invalid_ppq');

  const events: SmfEvents = { count: 0, bendCount: 0, tempos: [], meters: [], text: [] };
  const physicalTracks: ReturnType<typeof readTrack>[] = [];
  let first = Infinity, last = -Infinity, lastEvent = 0, endTick = 0;
  let noteCount = 0, strict = 0, within = 0;

  for (let cursor = 8 + headerLen; cursor < buf.length;) {
    if (cursor + 8 > buf.length) throw new IntegrationError('invalid_input', 'midi_truncated_chunk_header');
    const id = buf.toString('latin1', cursor, cursor + 4);
    const start = cursor + 8;
    cursor = start + buf.readUInt32BE(cursor + 4);
    if (cursor > buf.length) throw new IntegrationError('invalid_input', 'midi_truncated_chunk');
    if (id !== 'MTrk') continue;
    if (physicalTracks.length === trackCount) throw new IntegrationError('invalid_input', 'midi_unexpected_track');
    const track = readTrack(buf, start, cursor, physicalTracks.length, events);
    physicalTracks.push(track);
    endTick = Math.max(endTick, track.endTick);
    for (const channel of track.channels.values()) {
      for (const note of channel.notes) {
        first = Math.min(first, note.tick);
        last = Math.max(last, note.end_tick);
        // Work in quarter-ticks so odd PPQ values keep exact subdivision distances.
        const remainder = (note.tick * 4) % ppq;
        const distance = Math.min(remainder, ppq - remainder);
        noteCount += 1;
        if (distance === 0) strict += 1;
        if (distance <= 40) within += 1;
      }
      lastEvent = Math.max(lastEvent, last, channel.cc.at(-1)?.tick ?? 0, channel.bends.at(-1)?.tick ?? 0);
    }
  }
  if (physicalTracks.length !== trackCount) throw new IntegrationError('invalid_input', 'midi_missing_track');

  // Stable sorting keeps physical-track order for simultaneous changes across tracks.
  events.tempos.sort((a, b) => a.tick - b.tick);
  events.meters.sort((a, b) => a.tick - b.tick);
  events.text.sort((a, b) => a.tick - b.tick);
  if (events.tempos[0]?.tick !== 0) events.tempos.unshift({ tick: 0, microseconds_per_quarter: 500_000 });
  if (events.meters[0]?.tick !== 0) events.meters.unshift({
    tick: 0, numerator: 4, denominator: 4, clocks_per_click: 24, notated_32nds_per_quarter: 8,
  });
  let offset = 0;
  if (Number.isFinite(first)) {
    if (options.trim_leading_silence === 'first_note') offset = first;
    if (options.trim_leading_silence === 'bar') {
      const meter = events.meters[pointIndex(events.meters, first, tickOf)]!;
      const width = ticksPerBar(meter, ppq);
      offset = meter.tick + Math.floor((first - meter.tick) / width) * width;
    }
  }
  const sourceClock = { ticks_per_quarter: ppq, tempo_map: buildTempoMap(events.tempos, ppq) };
  const clock = offset ? { ...sourceClock, tempo_map: buildTempoMap(rebaseMap(events.tempos, offset), ppq) } : sourceClock;
  const meters = rebaseMap(events.meters, offset).map(meter => ({ ...meter, ...position(clock, meter.tick) }));
  const tracks: ParsedSmfTrack[] = [];
  for (const [physicalTrack, track] of physicalTracks.entries()) {
    for (const [channel, raw] of [...track.channels.entries()].sort(([a], [b]) => a - b)) {
      tracks.push(buildLogicalTrack(raw, physicalTrack, tracks.length, channel, track.name, ppq, offset));
    }
  }
  const { numerator, denominator } = meters[pointIndex(meters, 0, tickOf)]!;
  const end = endTick - offset;
  const bars = buildBars(clock, meters, end);
  // End of Track is exclusive for durations, but a note onset at that tick occupies its bar.
  if (tracks.some(track => track.notes.at(-1)?.tick === end) && (bars.at(-1)?.end.tick ?? 0) === end) {
    const meter = meters[pointIndex(meters, end, tickOf)]!;
    if (bars.length >= MAX_SMF_BARS) throw new IntegrationError('invalid_input', 'midi_bar_budget_exceeded');
    bars.push({ number: bars.length + 1, start: position(clock, end), end: position(clock, end + ticksPerBar(meter, ppq)),
      numerator: meter.numerator, denominator: meter.denominator });
  }
  return {
    ...clock, format, physical_track_count: trackCount, bpm: clock.tempo_map[pointIndex(clock.tempo_map, 0, tickOf)]!.bpm,
    numerator, denominator, total_beats: Math.max(0, lastEvent - offset) / ppq, tracks, meter_map: meters, bars,
    meta_text: events.text.filter(event => event.tick >= offset).map(event => ({ ...event, tick: event.tick - offset })),
    first_note: Number.isFinite(first) ? position(clock, first - offset) : null,
    last_note_end: Number.isFinite(last) ? position(clock, last - offset) : null,
    end_of_track: position(clock, end), trim_offset: position(sourceClock, offset),
    grid_alignment: {
      subdivision: 4, tolerance_ticks: 10, note_count: noteCount, strict_count: strict, within_tolerance_count: within,
      strict_ratio: noteCount ? strict / noteCount : 0, within_tolerance_ratio: noteCount ? within / noteCount : 0,
    },
  };
}

function writeVlq(value: number): number[] {
  const v = Math.max(0, Math.round(value));
  const bytes: number[] = [v & 0x7f];
  let rem = v >>> 7;
  while (rem > 0) {
    bytes.push((rem & 0x7f) | 0x80);
    rem >>>= 7;
  }
  bytes.reverse();
  return bytes;
}

export interface EncodeMidiTrackInput {
  name?: string;
  channel?: number;
  program?: number;
  notes: Note[];
  cc?: ControlChange[];
  pitch_bend?: PitchBendEvent[];
}

export function encodeMidiBuffer(input: {
  bpm: number;
  numerator?: number;
  denominator?: number;
  ticks_per_quarter?: number;
  tracks: EncodeMidiTrackInput[];
}): Buffer {
  const tpq = input.ticks_per_quarter ?? 480;
  const bpm = Math.max(20, Math.min(320, input.bpm || 120));
  const numerator = input.numerator ?? 4;
  const denominator = input.denominator ?? 4;
  const denomPow = Math.max(0, Math.round(Math.log2(denominator)));
  const usPerQuarter = Math.round(60_000_000 / bpm);

  const trackChunks: Buffer[] = [];

  // Track 0: tempo & time signature meta track
  const metaBytes: number[] = [];
  metaBytes.push(0x00, 0xff, 0x51, 0x03, (usPerQuarter >> 16) & 0xff, (usPerQuarter >> 8) & 0xff, usPerQuarter & 0xff);
  metaBytes.push(0x00, 0xff, 0x58, 0x04, numerator & 0xff, denomPow & 0xff, 24, 8);
  metaBytes.push(0x00, 0xff, 0x2f, 0x00);
  const metaHdr = Buffer.alloc(8);
  metaHdr.write('MTrk', 0, 'ascii');
  metaHdr.writeUInt32BE(metaBytes.length, 4);
  trackChunks.push(Buffer.concat([metaHdr, Buffer.from(metaBytes)]));

  let bendCount = 0;
  for (let idx = 0; idx < input.tracks.length; idx += 1) {
    const tr = input.tracks[idx]!;
    const ch = (tr.channel ?? tr.notes[0]?.channel ?? 0) & 0x0f;
    const events: Array<{ tick: number; order: number; bytes: number[] }> = [];

    if (tr.name) {
      const nb = Buffer.from(tr.name, 'utf8');
      events.push({ tick: 0, order: 0, bytes: [0xff, 0x03, ...writeVlq(nb.length), ...nb] });
    }
    if (tr.program !== undefined) {
      events.push({ tick: 0, order: 1, bytes: [0xc0 | ch, tr.program & 0x7f] });
    }
    for (const c of tr.cc ?? []) {
      const cCh = (c.channel ?? ch) & 0x0f;
      events.push({
        tick: Math.max(0, Math.round(c.beat * tpq)),
        order: 2,
        bytes: [0xb0 | cCh, c.controller & 0x7f, Math.max(0, Math.min(127, Math.round(c.value)))],
      });
    }
    bendCount += tr.pitch_bend?.length ?? 0;
    if (bendCount > MAX_PITCH_BENDS) throw new IntegrationError('invalid_input', 'pitch_bend_budget_exceeded');
    const bends = [...(tr.pitch_bend ?? [])].sort((a, b) => a.beat - b.beat);
    for (const bend of bends) {
      const channel = bend.channel ?? ch;
      const tick = Math.round(bend.beat * tpq);
      if (!Number.isFinite(tick) || bend.beat < 0 || tick > 0x0fff_ffff ||
          !Number.isInteger(bend.value) || bend.value < -8192 || bend.value > 8191 ||
          !Number.isInteger(channel) || channel < 0 || channel > 15) {
        throw new IntegrationError('invalid_input', 'invalid_pitch_bend');
      }
      const raw = bend.value + 8192;
      events.push({ tick, order: 4, bytes: [0xe0 | channel, raw & 0x7f, (raw >> 7) & 0x7f] });
    }
    for (const n of tr.notes) {
      const nCh = (n.channel ?? ch) & 0x0f;
      const onTick = Math.max(0, Math.round(n.start * tpq));
      const offTick = Math.max(onTick + 1, Math.round((n.start + Math.max(0.01, n.length)) * tpq));
      const pitch = Math.max(0, Math.min(127, Math.round(n.pitch)));
      const vel = Math.max(1, Math.min(127, Math.round(n.velocity)));
      events.push({ tick: onTick, order: 5, bytes: [0x90 | nCh, pitch, vel] });
      events.push({ tick: offTick, order: 3, bytes: [0x80 | nCh, pitch, 0] });
    }

    events.sort((a, b) => a.tick - b.tick || a.order - b.order);
    const bytes: number[] = [];
    let prevTick = 0;
    for (const ev of events) {
      bytes.push(...writeVlq(ev.tick - prevTick), ...ev.bytes);
      prevTick = ev.tick;
    }
    bytes.push(0x00, 0xff, 0x2f, 0x00);
    const hdr = Buffer.alloc(8);
    hdr.write('MTrk', 0, 'ascii');
    hdr.writeUInt32BE(bytes.length, 4);
    trackChunks.push(Buffer.concat([hdr, Buffer.from(bytes)]));
  }

  const mthd = Buffer.alloc(14);
  mthd.write('MThd', 0, 'ascii');
  mthd.writeUInt32BE(6, 4);
  mthd.writeUInt16BE(1, 8);
  mthd.writeUInt16BE(trackChunks.length, 10);
  mthd.writeUInt16BE(tpq, 12);

  return Buffer.concat([mthd, ...trackChunks]);
}

/** Rebuild a reference from its immutable parsed events. A tempo edit changes seconds, never ticks. */
export function calibrateSmf(source: ParsedSmf, overrides: {
  bpm?: number; meter?: string; trim_leading_silence?: 'none' | 'first_note' | 'bar';
}): ParsedSmf {
  const ppq = source.ticks_per_quarter;
  const first = source.first_note?.tick ?? 0;
  const [numerator, denominator] = overrides.meter?.split('/').map(Number) ?? [];
  const meters = overrides.meter ? [{ ...source.meter_map[0], numerator, denominator }] : source.meter_map;
  const initial = meters[pointIndex(meters, first, tickOf)];
  const width = ticksPerBar(initial, ppq);
  const offset = overrides.trim_leading_silence === 'first_note' ? first : overrides.trim_leading_silence === 'bar'
    ? initial.tick + Math.floor((first - initial.tick) / width) * width : 0;
  if (!offset && !overrides.bpm && !overrides.meter) return source;
  const tempos = overrides.bpm ? [{ tick: 0, microseconds_per_quarter: 60e6 / overrides.bpm }] : rebaseMap(source.tempo_map, offset);
  const clock = { ticks_per_quarter: ppq, tempo_map: buildTempoMap(tempos, ppq) };
  if (overrides.bpm) clock.tempo_map[0].bpm = overrides.bpm;
  const meter_map = rebaseMap(meters, offset).map(m => ({ ...m, ...position(clock, m.tick) }));
  const active = meter_map[pointIndex(meter_map, 0, tickOf)];
  const end = source.end_of_track.tick - offset;
  const tracks = !offset ? source.tracks : source.tracks.map(t => buildLogicalTrack({
    bank: t.initial_bank, notes: t.notes, cc: t.cc, bends: t.pitch_bend ?? [], programs: t.program_changes, active: new Map(),
  }, t.physical_track, t.index, t.channel, t.name, ppq, offset));
  return {
    ...source, ...clock, tracks, meter_map, bpm: clock.tempo_map[pointIndex(clock.tempo_map, 0, tickOf)].bpm,
    numerator: active.numerator, denominator: active.denominator, total_beats: source.total_beats - offset / ppq,
    bars: buildBars(clock, meter_map, end), end_of_track: position(clock, end), trim_offset: position(source, offset),
    first_note: position(clock, first - offset),
    last_note_end: source.last_note_end && position(clock, source.last_note_end.tick - offset),
    meta_text: source.meta_text.filter(e => e.tick >= offset).map(e => ({ ...e, tick: e.tick - offset })),
  };
}
