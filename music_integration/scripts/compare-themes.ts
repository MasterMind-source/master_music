/** Local only. Input JSON lists exported MIDI files and explicit theme annotations.
 * Track indices are zero-based among tracks containing notes. No library scan or model I/O.
 */
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {parseMidiBuffer} from '../packages/core/midi-io.js';
import {compareLines} from '../packages/core/motif-comparison.js';

type Source = {id:string; midi:string; lead:number; start_beat?:number; backing:number[]};
const file = process.argv[2];
if (!file) throw Error('usage: node --import tsx scripts/compare-themes.ts cohort.json');
const sources:Source[] = JSON.parse(await readFile(file, 'utf8'));
const themes = await Promise.all(sources.map(async source => {
  const midi = parseMidiBuffer(await readFile(path.resolve(path.dirname(file),source.midi)));
  const tracks = midi.tracks.filter(t => t.notes.length);
  const lead = tracks[source.lead];
  if (!lead || source.backing.includes(source.lead)) throw Error('invalid theme annotation: '+source.id);
  const line = lead.notes.filter(n=>n.start >= (source.start_beat ?? 0)).sort((a,b)=>a.start-b.start).slice(0,8);
  // Count each backing gesture once per track. Represent positions relative to the theme span.
  const bins = Array<number>(16).fill(0);
  const first = line[0]?.start, last = line.at(-1);
  if (first !== undefined && last) for (const index of source.backing) {
    const voice = tracks[index];
    if (!voice) throw Error('invalid backing annotation: '+source.id);
    const span = last.start + last.length - first;
    for (const start of new Set(voice.notes.map(n=>n.start))) {
      const bin = Math.floor(16*(start-first)/span);
      if (bin>=0 && bin<bins.length) bins[bin]!++;
    }
  }
  return { id:source.id, track:lead.name, line, bins };
}));
const pairs = themes.flatMap((a,i) => themes.slice(i+1).map(b=>{
  const sum = (x:number[]) => x.reduce((total,n)=>total+n,0);
  const x=sum(a.bins), y=sum(b.bins);
  const backing = x && y ? +sum(a.bins.map((n,j)=>Math.min(n/x,b.bins[j]!/y))).toFixed(3) : null;
  const comparison = compareLines(a.line,b.line);
  return {left:a.id,right:b.id,backing,...comparison};
}));
console.log(JSON.stringify({themes,pairs},null,2));
