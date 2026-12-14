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

const MAX_PITCH_BENDS = 1_048_576;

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

function roundBeat(v: number): number {
  return Math.round(v * 10000) / 10000;
}

export function parseMidiBuffer(buf: Buffer): ParsedMidi {
  if (buf.length < 14 || buf.toString('ascii', 0, 4) !== 'MThd') {
    throw new IntegrationError('invalid_input', 'invalid_midi_header');
  }
  const headerLen = buf.readUInt32BE(4);
  if (headerLen < 6 || 8 + headerLen > buf.length) {
    throw new IntegrationError('invalid_input', 'invalid_midi_header_length');
  }
  const format = buf.readUInt16BE(8);
  const trackCount = buf.readUInt16BE(10);
  const division = buf.readUInt16BE(12);
  if ((division & 0x8000) !== 0 || division === 0) {
    throw new IntegrationError('invalid_input', 'midi_smpte_timecode_unsupported');
  }
  const tpq = division;

  let bpm = 120;
  let tempoFound = false;
  let numerator = 4;
  let denominator = 4;
  let timeSigFound = false;
  let maxBeat = 0;
  let bendCount = 0;

  const tracks: ParsedMidiTrack[] = [];
  let cursor = 8 + headerLen;

  for (let ti = 0; ti < trackCount && cursor + 8 <= buf.length; ti += 1) {
    const chunkId = buf.toString('ascii', cursor, cursor + 4);
    const chunkLen = buf.readUInt32BE(cursor + 4);
    const trackStart = cursor + 8;
    const trackEnd = Math.min(buf.length, trackStart + chunkLen);
    cursor = trackEnd;
    if (chunkId !== 'MTrk') continue;

    let pos = trackStart;
    let tick = 0;
    let runningStatus = 0;
    let name = `Track ${ti + 1}`;
    let primaryChannel: number | null = null;
    let program: number | null = null;
    const channelPrograms = new Map<number, number>();
    const active = new Map<string, Array<{ tick: number; velocity: number }>>();
    const notes: Note[] = [];
    const cc: ControlChange[] = [];
    const pitchBend: PitchBendEvent[] = [];

    while (pos < trackEnd) {
      const delta = readVlq(buf, pos, trackEnd);
      tick += delta.value;
      pos = delta.next;
      if (pos >= trackEnd) break;

      let status = buf[pos]!;
      if (status < 0x80) {
        if (!runningStatus) throw new IntegrationError('invalid_input', 'midi_missing_running_status');
        status = runningStatus;
      } else {
        pos += 1;
        if (status < 0xf0) runningStatus = status;
        else runningStatus = 0; // Per SMF spec, Meta (0xFF) & SysEx (0xF0/0xF7) cancel running status
      }

      if (status === 0xff) {
        if (pos >= trackEnd) break;
        const metaType = buf[pos++]!;
        const lenInfo = readVlq(buf, pos, trackEnd);
        pos = lenInfo.next;
        const dataEnd = Math.min(trackEnd, pos + lenInfo.value);
        if (metaType === 0x03 && dataEnd > pos) {
          const decoded = buf.toString('utf8', pos, dataEnd).trim();
          if (decoded) name = decoded;
        } else if (metaType === 0x51 && dataEnd - pos === 3 && !tempoFound) {
          const usPerQuarter = (buf[pos]! << 16) | (buf[pos + 1]! << 8) | buf[pos + 2]!;
          if (usPerQuarter > 0) {
            bpm = Math.round((60_000_000 / usPerQuarter) * 100) / 100;
            tempoFound = true;
          }
        } else if (metaType === 0x58 && dataEnd - pos >= 2 && !timeSigFound) {
          numerator = buf[pos]!;
          denominator = 1 << buf[pos + 1]!;
          timeSigFound = true;
        } else if (metaType === 0x2f) {
          pos = dataEnd;
          break;
        }
        pos = dataEnd;
      } else if (status === 0xf0 || status === 0xf7) {
        const lenInfo = readVlq(buf, pos, trackEnd);
        pos = Math.min(trackEnd, lenInfo.next + lenInfo.value);
      } else {
        const hi = status & 0xf0;
        const ch = status & 0x0f;
        if (hi === 0x80 || hi === 0x90) {
          if (pos + 2 > trackEnd) break;
          const pitch = buf[pos++]! & 0x7f;
          const velocity = buf[pos++]! & 0x7f;
          if (primaryChannel === null) primaryChannel = ch;
          const key = `${ch}:${pitch}`;
          if (hi === 0x90 && velocity > 0) {
            const stack = active.get(key) ?? [];
            stack.push({ tick, velocity });
            active.set(key, stack);
          } else {
            const stack = active.get(key);
            const open = stack?.shift();
            if (open) {
              const startBeat = roundBeat(open.tick / tpq);
              const lenBeat = roundBeat(Math.max(1 / tpq, (tick - open.tick) / tpq));
              notes.push({ pitch, start: startBeat, length: lenBeat, velocity: open.velocity, channel: ch });
              maxBeat = Math.max(maxBeat, startBeat + lenBeat);
            }
          }
        } else if (hi === 0xe0) {
          if (pos + 2 > trackEnd || buf[pos]! > 127 || buf[pos + 1]! > 127) {
            throw new IntegrationError('invalid_input', 'invalid_pitch_bend');
          }
          if (++bendCount > MAX_PITCH_BENDS) throw new IntegrationError('invalid_input', 'pitch_bend_budget_exceeded');
          const raw = buf[pos++]! | (buf[pos++]! << 7);
          primaryChannel ??= ch;
          const beat = tick / tpq;
          pitchBend.push({ beat, value: raw - 8192, channel: ch });
          maxBeat = Math.max(maxBeat, beat);
        } else if (hi === 0xa0) {
          pos = Math.min(trackEnd, pos + 2);
        } else if (hi === 0xb0) {
          if (pos + 2 > trackEnd) break;
          const controller = buf[pos++]! & 0x7f;
          const value = buf[pos++]! & 0x7f;
          if (primaryChannel === null) primaryChannel = ch;
          const beat = roundBeat(tick / tpq);
          cc.push({ controller, beat, value, channel: ch });
          maxBeat = Math.max(maxBeat, beat);
        } else if (hi === 0xc0) {
          if (pos + 1 > trackEnd) break;
          const prog = buf[pos++]! & 0x7f;
          program = prog;
          channelPrograms.set(ch, prog);
          if (primaryChannel === null) primaryChannel = ch;
        } else if (hi === 0xd0) {
          pos = Math.min(trackEnd, pos + 1);
        } else {
          break;
        }
      }
    }

    // Close any dangling notes cleanly at track end
    const fallbackEndTick = Math.max(tick, tpq);
    for (const [key, stack] of active.entries()) {
      const [chStr, pitchStr] = key.split(':');
      const ch = Number(chStr);
      const pitch = Number(pitchStr);
      for (const open of stack) {
        const startBeat = roundBeat(open.tick / tpq);
        const lenBeat = roundBeat(Math.max(0.25, (fallbackEndTick - open.tick) / tpq));
        notes.push({ pitch, start: startBeat, length: lenBeat, velocity: open.velocity, channel: ch });
        maxBeat = Math.max(maxBeat, startBeat + lenBeat);
      }
    }

    notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    cc.sort((a, b) => a.beat - b.beat || a.controller - b.controller);

    if (notes.length > 0 || cc.length > 0 || pitchBend.length > 0) {
      const distinctChannels = new Set<number>();
      for (const n of notes) distinctChannels.add(n.channel ?? 0);
      for (const c of cc) distinctChannels.add(c.channel ?? 0);
      for (const bend of pitchBend) distinctChannels.add(bend.channel!);

      if (format === 0 && distinctChannels.size > 1) {
        const sortedChannels = [...distinctChannels].sort((a, b) => a - b);
        for (const ch of sortedChannels) {
          const chNotes = notes.filter((n) => (n.channel ?? 0) === ch);
          const chCc = cc.filter((c) => (c.channel ?? 0) === ch);
          const chBends = pitchBend.filter((bend) => bend.channel === ch);
          if (!chNotes.length && !chCc.length && !chBends.length) continue;
          const chName = ch === 9 ? 'Drums' : `${name} Ch${ch + 1}`;
          tracks.push({
            index: tracks.length,
            name: chName,
            channel: ch,
            program: channelPrograms.get(ch) ?? null,
            is_drums: ch === 9,
            notes: chNotes,
            cc: chCc,
            ...(chBends.length ? { pitch_bend: chBends } : {}),
          });
        }
      } else {
        const ch = primaryChannel ?? (notes[0]?.channel ?? 0);
        const isDrums = ch === 9 || /drum|perc|kit/i.test(name);
        tracks.push({
          index: tracks.length,
          name,
          channel: ch,
          program: channelPrograms.get(ch) ?? program,
          is_drums: isDrums,
          notes,
          cc,
          ...(pitchBend.length ? { pitch_bend: pitchBend } : {}),
        });
      }
    }
  }

  return {
    format,
    bpm,
    numerator,
    denominator,
    ticks_per_quarter: tpq,
    total_beats: roundBeat(maxBeat),
    tracks,
  };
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
