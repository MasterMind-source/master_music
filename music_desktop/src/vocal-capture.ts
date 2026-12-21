import type {
  BackingPreview,
  BackingPreviewOptions,
  DesktopRecordingApi,
  MicGrantResult,
  Summary,
  VocalCaptureBeginRequest,
  VocalCaptureBeginResult,
  VocalCaptureFinishedTake,
} from "./desktop-types";
import { beatSeconds } from "./transport.ts";

const chunkCredits = 8;
const setupTimeoutMs = 30_000;
const flushTimeoutMs = 2_000;
const diskDrainTimeoutMs = 15_000;
const clockLeadSec = 0.15;

type WorkletMessage =
  | { type: "level"; rms: number; peak: number }
  | { type: "chunk"; pcm: ArrayBuffer }
  | { type: "done" }
  | { type: "error"; code: string };

export type VocalCapturePhase =
  | { phase: "idle" | "preparing" | "stopping" }
  | { phase: "count-in" | "recording"; beat: number; beatsPerBar: number; contextTime: number };

export type VocalCaptureCallbacks = {
  onLevel?: (rms: number, peak: number) => void;
  onPhase?: (phase: VocalCapturePhase) => void;
  onTake?: (take: VocalCaptureFinishedTake) => void;
  onError?: (error: Error) => void;
};

export type VocalCaptureOptions = {
  timeline: Summary["timeline"];
  startBeat: number;
  deviceId?: string;
  channels?: VocalCaptureBeginRequest["channels"];
  maxDurationSec?: number;
  countIn?: boolean;
  metronome?: boolean;
  /** Prepare this before the record click. The preview starts on its first bar. */
  backing?: BackingPreview;
};

export interface VocalCaptureController {
  prepareBackingPreview(options?: BackingPreviewOptions): Promise<BackingPreview>;
  /** Call directly from the trusted record button click. Resolves when the capture clock is armed. */
  start(options: VocalCaptureOptions): Promise<void>;
  /** Flushes a take, or returns null if capture ended before the first frame. */
  stop(): Promise<VocalCaptureFinishedTake | null>;
  cancel(): Promise<void>;
  dispose(): Promise<void>;
  setMetronome(enabled: boolean): void;
}

export type LoopbackCalibrationOptions = { taskId: string; deviceId?: string; signal?: AbortSignal };
export type LoopbackCalibrationResult = { latencySamples: number; sampleRate: number; confidence: number };

export async function listVocalCaptureDevices(): Promise<MediaDeviceInfo[]> {
  return (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === "audioinput");
}

function notify<Args extends unknown[]>(callback: ((...args: Args) => void) | undefined, ...args: Args) {
  try {
    callback?.(...args);
  } catch (error) {
    globalThis.reportError(error);
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    // Observe late errors even when the caller has already aborted.
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function stopTracks(stream: MediaStream | undefined) {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

let activeGraph: MicGraph | undefined;

class MicGraph {
  context?: AudioContext;
  worklet?: AudioWorkletNode;
  audio?: HTMLAudioElement;
  private backingSource?: MediaElementAudioSourceNode;
  private micSource?: MediaStreamAudioSourceNode;
  private stream?: MediaStream;
  private grant?: Promise<MicGrantResult>;
  private closing?: Promise<void>;
  private readonly listeners = new AbortController();

  constructor(private api: DesktopRecordingApi, private taskId: string, private onError: (error: Error) => void) {
    if (activeGraph) throw new Error("recording_busy");
    activeGraph = this;
    window.addEventListener("pagehide", () => onError(new Error("recording_cancelled")),
      { once: true, signal: this.listeners.signal });
  }

  async open(
    channels: 1 | 2,
    deviceId: string | undefined,
    receive: (message: WorkletMessage) => void,
    signal: AbortSignal,
    begin?: (sampleRate: number) => Promise<number>,
    backing?: BackingPreview,
  ) {
    signal.throwIfAborted();
    // Preload checks the active event dispatch stack. Keep this before any await.
    this.grant = this.api.requestMicGrant(this.taskId);
    void this.grant.catch(() => {});
    // Using the output device rate lets Chromium convert the input once, onto this clock.
    const context = this.context = new AudioContext({ latencyHint: "interactive" });
    const resumed = context.resume();
    void resumed.catch(() => {});

    const setup = async () => {
      const grant = await this.grant!;
      signal.throwIfAborted();
      if (!grant.granted) throw new Error(grant.reason ?? "mic_grant_denied");
      const chunkLimit = begin ? await begin(context.sampleRate) : 262144;
      signal.throwIfAborted();
      if (Date.now() >= grant.expiresAt) throw new Error("mic_grant_required");

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      });
      if (signal.aborted) {
        stopTracks(stream);
        signal.throwIfAborted();
      }
      this.stream = stream;
      const tracks = stream.getAudioTracks();
      if (!tracks.length || tracks.some(track => track.readyState === "ended")) {
        throw new Error("recording_device_lost");
      }
      for (const track of tracks) {
        track.addEventListener("ended", () => this.onError(new Error("recording_device_lost")),
          { once: true, signal: this.listeners.signal });
      }

      await Promise.all([
        resumed,
        context.audioWorklet.addModule(new URL("./vocal-capture-worklet.js", document.baseURI).href),
        backing && this.loadBacking(context, backing, signal),
      ]);
      signal.throwIfAborted();
      if (context.state !== "running") throw new Error("recording_device_lost");
      context.addEventListener("statechange", () => {
        if (context.state !== "running") this.onError(new Error("recording_device_lost"));
      }, { signal: this.listeners.signal });

      this.micSource = context.createMediaStreamSource(stream);
      const worklet = this.worklet = new AudioWorkletNode(context, "vocal-capture", {
        channelCount: channels,
        channelCountMode: "explicit",
        outputChannelCount: [1],
        processorOptions: {
          channels,
          chunkFrames: Math.min(Math.floor(context.sampleRate / 4), Math.floor(chunkLimit / (4 * channels))),
          credits: chunkCredits,
        },
      });
      worklet.port.onmessage = ({ data }: MessageEvent<WorkletMessage>) => receive(data);
      worklet.addEventListener("processorerror", () => this.onError(new Error("recording_worklet_error")),
        { signal: this.listeners.signal });
      this.micSource.connect(worklet);
      worklet.connect(context.destination);
      return { context, worklet };
    };

    return abortable(setup(), signal);
  }

  private async loadBacking(context: AudioContext, preview: BackingPreview, signal: AbortSignal) {
    const audio = this.audio = document.createElement("audio");
    audio.preload = "auto";
    audio.crossOrigin = "anonymous";
    this.backingSource = context.createMediaElementSource(audio);
    this.backingSource.connect(context.destination);
    await abortable(new Promise<void>((resolve, reject) => {
      audio.addEventListener("canplay", () => resolve(), { once: true, signal: this.listeners.signal });
      audio.addEventListener("error", () => reject(new Error("recording_backing_error")),
        { once: true, signal: this.listeners.signal });
      audio.src = preview.url;
    }), signal);
    audio.addEventListener("error", () => this.onError(new Error("recording_backing_error")),
      { signal: this.listeners.signal });
  }

  haltInput() {
    stopTracks(this.stream);
    this.stream = undefined;
    this.micSource?.disconnect();
    this.micSource = undefined;
    if (this.audio) {
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.audio.load();
      this.audio = undefined;
    }
    this.backingSource?.disconnect();
    this.backingSource = undefined;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.listeners.abort();
    this.haltInput();
    if (this.worklet) {
      this.worklet.port.onmessage = null;
      this.worklet.port.close();
      this.worklet.disconnect();
    }
    const context = this.context;
    this.closing = Promise.allSettled([
      this.grant,
      this.api.revokeMicGrant(this.taskId),
      context && context.state !== "closed" ? context.close() : undefined,
    ]).then(() => {});
    return this.closing;
  }

  release() {
    if (activeGraph === this) activeGraph = undefined;
  }
}

function click(context: AudioContext, destination: AudioNode, time: number, accent: boolean) {
  const oscillator = context.createOscillator();
  const envelope = context.createGain();
  oscillator.frequency.value = accent ? 1560 : 1040;
  envelope.gain.setValueAtTime(0, time);
  envelope.gain.linearRampToValueAtTime(accent ? 0.23 : 0.13, time + 0.002);
  envelope.gain.exponentialRampToValueAtTime(0.001, time + 0.028);
  oscillator.connect(envelope);
  envelope.connect(destination);
  oscillator.onended = () => {
    oscillator.disconnect();
    envelope.disconnect();
  };
  oscillator.start(time);
  oscillator.stop(time + 0.03);
}

/** Times relative to the first captured frame. Count-in stays at the initial tempo. */
export function vocalMetronome({ timeline, startBeat, countIn }: VocalCaptureOptions) {
  const tempos = timeline.tempo_map ?? [];
  let index = tempos.length - 1;
  while (index >= 0 && tempos[index].beat > startBeat) index--;
  const tempo = tempos[index], nextTempo = tempos[index + 1];
  const bpm = tempo?.curve === "linear" && nextTempo
    ? tempo.bpm + (nextTempo.bpm - tempo.bpm) * (startBeat - tempo.beat) / (nextTempo.beat - tempo.beat)
    : tempo?.bpm ?? timeline.bpm;
  const meters = timeline.meter_map?.length ? timeline.meter_map : [{ ...timeline, beat: 0 }];
  let meterIndex = meters.length - 1;
  while (meterIndex >= 0 && meters[meterIndex].beat > startBeat) meterIndex--;
  if (meterIndex < 0 || !Number.isFinite(startBeat)) throw Error("recording_invalid_args");
  const initial = meters[meterIndex];
  const beatSec = (60 / bpm) * (4 / initial.denominator);
  // Timeline::validate allows 1–1000 BPM and meter denominators from 1 to 64.
  const minBeatSec = (60 / 1000) * (4 / 64);
  const maxBeatSec = (60 / 1) * (4 / 1);
  if (!Number.isFinite(beatSec) || beatSec < minBeatSec || beatSec > maxBeatSec ||
      !Number.isInteger(initial.numerator) || initial.numerator < 1 ||
      !Number.isInteger(initial.denominator) || initial.denominator < 1) throw Error("recording_invalid_args");
  const origin = beatSeconds(timeline, startBeat);
  let remaining = countIn ? 4 : 0;
  let pulse = Math.floor((startBeat - initial.beat) * initial.denominator / 4);
  return {
    countInSeconds: remaining * beatSec,
    next() {
      if (remaining) {
        const seconds = -remaining * beatSec;
        remaining--;
        return { phase: "count-in" as const, beat: 4 - remaining, beatsPerBar: 4, seconds, audible: true };
      }
      let meter = meters[meterIndex];
      let beat = meter.beat + pulse * 4 / meter.denominator;
      if (meters[meterIndex + 1]?.beat <= beat) {
        meter = meters[++meterIndex];
        beat = meter.beat;
        pulse = 0;
      }
      // A fractional start enters recording immediately, with the first click on the next grid beat.
      const beatInBar = pulse % meter.numerator + 1;
      pulse++;
      return { phase: "recording" as const, beat: beatInBar, beatsPerBar: meter.numerator,
        seconds: beat < startBeat ? 0 : beatSeconds(timeline, beat) - origin, audible: beat >= startBeat };
    },
  };
}

class VocalCaptureRun {
  private readonly graph: MicGraph;
  private readonly abort = new AbortController();
  private begin?: Promise<VocalCaptureBeginResult>;
  private session?: VocalCaptureBeginResult;
  private timer?: ReturnType<typeof setInterval>;
  private expiry?: ReturnType<typeof setTimeout>;
  private metroGain?: GainNode;
  private metronome: boolean;
  private armed = false;
  private ended = false;
  private seq = 0;
  private tail = Promise.resolve();
  private flush!: () => void;
  private readonly flushed = new Promise<void>(resolve => { this.flush = resolve; });
  private stopping?: Promise<VocalCaptureFinishedTake | null>;
  private publishing?: Promise<VocalCaptureFinishedTake | null>;
  private cancelling?: Promise<void>;

  constructor(
    private api: DesktopRecordingApi,
    private taskId: string,
    private options: VocalCaptureOptions,
    private callbacks: VocalCaptureCallbacks,
    private settled: () => void,
  ) {
    this.metronome = options.metronome ?? false;
    this.graph = new MicGraph(api, taskId, error => this.fail(error));
  }

  async start() {
    const { options } = this;
    const channels = options.channels ?? 1;
    try {
      const metro = vocalMetronome(options);

      const setup = this.graph.open(channels, options.deviceId, message => this.receive(message),
        AbortSignal.any([this.abort.signal, AbortSignal.timeout(setupTimeoutMs)]), async sampleRate => {
          this.begin = this.api.beginCapture(this.taskId, {
            sampleRate, channels, maxDurationSec: options.maxDurationSec,
          });
          this.session = await this.begin;
          return this.session.maxChunkBytes;
        }, options.backing);
      notify(this.callbacks.onPhase, { phase: "preparing" });
      const { context, worklet } = await setup;
      this.abort.signal.throwIfAborted();

      const firstFrame = Math.ceil((context.currentTime + clockLeadSec) * context.sampleRate);
      const startFrame = firstFrame + Math.round(metro.countInSeconds * context.sampleRate);
      const frameLimit = Math.floor(this.session!.maxBytes / (channels * 4));
      const startTime = startFrame / context.sampleRate;
      worklet.port.postMessage({ type: "start", startFrame, endFrame: startFrame + frameLimit });
      this.armed = true;

      this.metroGain = context.createGain();
      this.metroGain.connect(context.destination);
      this.setMetronome(this.metronome);
      this.schedule(context, startTime, metro, frameLimit / context.sampleRate);
    } catch (error) {
      this.fail(asError(error));
      await this.cancelling;
      throw error;
    }
  }

  private schedule(context: AudioContext, startTime: number, metro: ReturnType<typeof vocalMetronome>, duration: number) {
    const end = startTime + duration;
    const audio = this.graph.audio;
    let playRequested = false;
    let playing = false;
    let next = metro.next();
    const pending: Array<Extract<VocalCapturePhase, { contextTime: number }>> = [];
    const events = this.abort.signal;
    audio?.addEventListener("playing", () => { playing = true; }, { signal: events });
    audio?.addEventListener("waiting", () => {
      if (playing && audio === this.graph.audio && !audio.ended) {
        this.fail(new Error("recording_backing_error"));
      }
    }, { signal: events });

    const tick = () => {
      const now = context.currentTime;
      // HTMLMediaElement has no scheduled play API. Start it when the shared
      // audio clock reaches the capture boundary, using the preloaded element.
      if (audio && !playRequested && now >= startTime) {
        playRequested = true;
        void audio.play().catch(() => this.fail(new Error("recording_backing_error")));
      }
      if (audio && !playing && now > startTime + 0.25) {
        this.fail(new Error("recording_backing_error"));
        return;
      }
      if (now >= end) return;
      // Schedule audio ahead, but publish phase changes only when the audio clock reaches them.
      while (startTime + next.seconds <= now + 0.08 && next.seconds < duration) {
        const { phase, beat, beatsPerBar, seconds, audible } = next;
        const contextTime = startTime + seconds;
        if (audible && contextTime >= now)
          click(context, phase === "count-in" ? context.destination : this.metroGain!, contextTime, beat === 1);
        pending.push({ phase, beat, beatsPerBar, contextTime });
        next = metro.next();
      }
      let current = pending.length - 1;
      while (current >= 0 && pending[current].contextTime > now) current--;
      if (current >= 0) {
        const event = pending[current];
        pending.splice(0, current + 1);
        notify(this.callbacks.onPhase, event);
      }
    };
    this.timer = setInterval(() => {
      try {
        tick();
      } catch (error) {
        this.fail(asError(error));
      }
    }, 10);
    this.expiry = setTimeout(() => this.fail(new Error("recording_expired")),
      (end - context.currentTime) * 1000 + flushTimeoutMs);
    tick();
  }

  setMetronome(enabled: boolean) {
    this.metronome = enabled;
    if (this.metroGain) {
      this.metroGain.gain.setValueAtTime(Number(enabled), this.metroGain.context.currentTime);
    }
  }

  private receive(message: WorkletMessage) {
    if (this.abort.signal.aborted) return;
    switch (message.type) {
      case "level":
        if (!this.stopping) notify(this.callbacks.onLevel, message.rms, message.peak);
        break;
      case "chunk":
        this.tail = this.tail.then(() => this.write(message.pcm)).catch(error => this.fail(asError(error)));
        break;
      case "done":
        this.ended = true;
        this.flush();
        void this.stop().catch(() => {});
        break;
      case "error":
        this.fail(new Error(message.code));
        break;
    }
  }

  private async write(pcm: ArrayBuffer) {
    const signal = this.abort.signal;
    const seq = this.seq;
    const deadline = performance.now() + flushTimeoutMs;
    // Keep a single unacknowledged seq. Main checks seq before its inflight
    // limit, so pipelining following seqs could invalidate them on rejection.
    while (!signal.aborted) {
      try {
        const ack = await this.api.writeCaptureChunk(this.taskId, this.session!.sessionId, seq, pcm);
        if (ack.ackSeq !== seq) throw new Error("recording_invalid_seq");
        this.seq++;
        if (!this.ended && !signal.aborted) this.graph.worklet!.port.postMessage({ type: "credit" });
        return;
      } catch (error) {
        if (!/(?:^|: )recording_backpressure$/.test(asError(error).message) || performance.now() >= deadline)
          throw error;
        // Earlier writes have already ACKed. Retry this same buffer after main yields.
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  }

  private halt() {
    clearInterval(this.timer);
    clearTimeout(this.expiry);
    this.metroGain?.disconnect();
    this.metroGain = undefined;
    this.graph.haltInput();
  }

  stop(): Promise<VocalCaptureFinishedTake | null> {
    if (this.cancelling) return this.cancelling.then(() => null);
    if (this.stopping) return this.stopping;
    if (!this.armed) return this.cancel().then(() => null);
    const context = this.graph.context!;
    const endFrame = Math.ceil(context.currentTime * context.sampleRate);
    this.halt();
    if (!this.ended) this.graph.worklet!.port.postMessage({ type: "stop", endFrame });
    this.stopping = this.finish();
    notify(this.callbacks.onPhase, { phase: "stopping" });
    return this.stopping;
  }

  private async finish() {
    const signal = this.abort.signal;
    try {
      await abortable(this.flushed, AbortSignal.any([signal, AbortSignal.timeout(flushTimeoutMs)]));
      const closed = this.graph.close();
      await abortable(Promise.all([this.tail, closed]),
        AbortSignal.any([signal, AbortSignal.timeout(diskDrainTimeoutMs)]));
      signal.throwIfAborted();
      if (this.seq === 0) {
        await this.cancel();
        return null;
      }
      this.publishing = this.api.finishCapture(this.taskId, this.session!.sessionId).then(async take => {
        if (!signal.aborted) return take;
        await this.api.discardTake(this.taskId, take.takeId);
        return null;
      });
      const take = await this.publishing;
      if (take && signal.aborted) {
        await this.api.discardTake(this.taskId, take.takeId);
        return null;
      }
      if (take) {
        this.abort.abort();
        this.complete();
        notify(this.callbacks.onTake, take);
      }
      return take;
    } catch (error) {
      if (signal.aborted) return null;
      this.fail(asError(error));
      throw error;
    }
  }

  cancel(): Promise<void> {
    if (this.cancelling) return this.cancelling;
    this.abort.abort(new Error("recording_cancelled"));
    this.halt();
    const closed = this.graph.close();
    const cancelWriter = async () => {
      const session = this.session ?? await this.begin;
      if (session) await this.api.cancelCapture(this.taskId, session.sessionId);
    };
    this.cancelling = Promise.allSettled([closed, cancelWriter(), this.publishing]).then(() => this.complete());
    return this.cancelling;
  }

  private complete() {
    this.graph.release();
    this.settled();
    notify(this.callbacks.onPhase, { phase: "idle" });
  }

  private fail(error: Error) {
    if (this.abort.signal.aborted) return;
    void this.cancel();
    notify(this.callbacks.onError, error);
  }
}

export function createVocalCaptureController(
  taskId: string, callbacks: VocalCaptureCallbacks = {},
): VocalCaptureController {
  const api = window.desktop.recording;
  let run: VocalCaptureRun | undefined;
  let disposed = false;
  return {
    prepareBackingPreview: async (options = {}) => {
      if (disposed) throw new Error("recording_cancelled");
      return api.prepareBackingPreview(taskId, options);
    },
    async start(options) {
      if (disposed) throw new Error("recording_cancelled");
      if (run) throw new Error("recording_busy");
      const capture = run = new VocalCaptureRun(api, taskId, options, callbacks, () => { run = undefined; });
      await capture.start();
    },
    stop: () => run?.stop() ?? Promise.resolve(null),
    cancel: () => run?.cancel() ?? Promise.resolve(),
    dispose: () => {
      disposed = true;
      return run?.cancel() ?? Promise.resolve();
    },
    setMetronome: enabled => run?.setMetronome(enabled),
  };
}

function calibrationChirp(rate: number): Float32Array<ArrayBuffer> {
  const samples = new Float32Array(Math.round(rate * 0.012));
  const duration = samples.length / rate;
  for (let i = 0; i < samples.length; i++) {
    const time = i / rate;
    const phase = 2 * Math.PI * (900 * time + (2400 / (2 * duration)) * time ** 2);
    const envelope = Math.sin(Math.PI * i / (samples.length - 1)) ** 2;
    samples[i] = 0.25 * envelope * Math.sin(phase);
  }
  return samples;
}

function correlateLoopback(
  pcm: Float32Array, chirp: Float32Array, pulseOffset: number, maxLag: number, rate: number,
): LoopbackCalibrationResult | null {
  const stride = Math.max(1, Math.floor(rate / 16_000));
  let referenceEnergy = 0;
  let taps = 0;
  for (let i = 0; i < chirp.length; i += stride) {
    referenceEnergy += chirp[i] ** 2;
    taps++;
  }
  let noiseEnergy = 0;
  for (let i = 0; i < pulseOffset; i++) noiseEnergy += pcm[i] ** 2;
  const minimumEnergy = taps * Math.max(0.0005 ** 2, 6.25 * noiseEnergy / pulseOffset);

  let confidence = 0.45;
  let best = -1;
  for (let lag = 0; lag <= maxLag; lag++) {
    let dot = 0;
    let energy = 0;
    const offset = pulseOffset + lag;
    for (let i = 0; i < chirp.length; i += stride) {
      const sample = pcm[offset + i];
      dot += sample * chirp[i];
      energy += sample * sample;
    }
    if (energy < minimumEnergy) continue;
    // A microphone or amplifier can invert the pulse polarity.
    const score = Math.abs(dot) / Math.sqrt(energy * referenceEnergy);
    if (score > confidence) {
      confidence = score;
      best = lag;
    }
  }
  return best < 0 ? null : { latencySamples: best, sampleRate: rate, confidence: Math.min(1, confidence) };
}

/**
 * Call from a trusted button[data-record-mic] click. Records only into memory.
 * Returns null for weak/no return. Scale latencySamples by projectRate/sampleRate
 * before using the result for project-rate take placement.
 */
export async function calibrateLoopbackLatency({
  taskId, deviceId, signal,
}: LoopbackCalibrationOptions): Promise<LoopbackCalibrationResult | null> {
  signal?.throwIfAborted();
  const abort = new AbortController();
  const captureSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(setupTimeoutMs), ...(signal ? [signal] : [])]);
  const graph = new MicGraph(window.desktop.recording, taskId, error => abort.abort(error));
  let pcm: Float32Array;
  let frames = 0;
  let done!: () => void;
  const captured = new Promise<void>(resolve => { done = resolve; });
  try {
    // Main's one-shot media permission is independent of beginCapture. This
    // short calibration uses the grant but opens no recording writer.
    const { context, worklet } = await graph.open(1, deviceId, message => {
      if (message.type === "error") abort.abort(new Error(message.code));
      if (message.type === "done") done();
      if (message.type === "chunk") {
        const data = new DataView(message.pcm);
        for (let offset = 0; offset < data.byteLength; offset += 4) {
          pcm[frames++] = data.getFloat32(offset, true);
        }
        graph.worklet!.port.postMessage({ type: "credit" });
      }
    }, captureSignal);
    captureSignal.throwIfAborted();

    const rate = context.sampleRate;
    const chirp = calibrationChirp(rate);
    const pulseOffset = Math.ceil(0.08 * rate);
    const maxLag = Math.min(rate, 48_000);
    pcm = new Float32Array(pulseOffset + maxLag + chirp.length);
    const startFrame = Math.ceil((context.currentTime + clockLeadSec) * rate);
    const pulse = context.createBufferSource();
    pulse.buffer = context.createBuffer(1, chirp.length, rate);
    pulse.buffer.copyToChannel(chirp, 0);
    pulse.connect(context.destination);
    pulse.onended = () => pulse.disconnect();
    worklet.port.postMessage({ type: "start", startFrame, endFrame: startFrame + pcm.length });
    pulse.start((startFrame + pulseOffset) / rate);

    await abortable(captured, AbortSignal.any([captureSignal, AbortSignal.timeout(2500)]));
    const closed = graph.close();
    const result = frames === pcm.length ? correlateLoopback(pcm, chirp, pulseOffset, maxLag, rate) : null;
    await closed;
    signal?.throwIfAborted();
    return result;
  } finally {
    abort.abort();
    await graph.close();
    graph.release();
  }
}
