import { assertFiniteRange, Timeline } from './contracts.js';
export const SAMPLE_RATE=48000;
export function validateTimeline(t:Partial<Timeline>):Timeline { const bpm=t.bpm??120,numerator=t.numerator??4,denominator=t.denominator??4; assertFiniteRange(bpm,'bpm',1,1000); if(!Number.isInteger(numerator)||numerator<1||numerator>32) throw new Error('invalid_numerator'); if(!Number.isInteger(denominator)||denominator<1||denominator>32) throw new Error('invalid_denominator'); return {bpm,numerator,denominator,sample_rate:SAMPLE_RATE}; }
export function beatsPerBar(t:Timeline){return t.numerator*4/t.denominator}
export function barsToBeats(t:Timeline,bars:number){assertFiniteRange(bars,'bars',0,1e9);return bars*beatsPerBar(t)}
export function beatsToSeconds(t:Timeline,beats:number){assertFiniteRange(beats,'beats',0,1e12);return beats*60/t.bpm}
export function secondsToSamples(seconds:number){assertFiniteRange(seconds,'seconds',0,1e12);return Math.round(seconds*SAMPLE_RATE)}
export function beatsToSamples(t:Timeline,beats:number){return secondsToSamples(beatsToSeconds(t,beats))}
export function barsToSamples(t:Timeline,bars:number){return beatsToSamples(t,barsToBeats(t,bars))}
export function rangeToSamples(t:Timeline,range:{start_bar?:number;end_bar?:number;start_beat?:number;end_beat?:number;start_seconds?:number;end_seconds?:number}){const startBeat=range.start_beat??(range.start_bar!==undefined?barsToBeats(t,range.start_bar):(range.start_seconds??0)*t.bpm/60); const endBeat=range.end_beat??(range.end_bar!==undefined?barsToBeats(t,range.end_bar):(range.end_seconds??0)*t.bpm/60); const start=range.start_seconds!==undefined?secondsToSamples(range.start_seconds):beatsToSamples(t,startBeat); const end=range.end_seconds!==undefined?secondsToSamples(range.end_seconds):beatsToSamples(t,endBeat); if(end<=start) throw new Error('invalid_half_open_range'); return {start_samples:start,end_samples:end,start_beat:startBeat,end_beat:endBeat};}
