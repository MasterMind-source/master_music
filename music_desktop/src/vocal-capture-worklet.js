/* global AudioWorkletProcessor, currentFrame, registerProcessor, sampleRate */
class VocalCaptureProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions: { channels, chunkFrames, credits } }) {
    super();
    this.channels = channels;
    this.chunkBytes = chunkFrames * channels * 4;
    this.credits = credits;
    this.allocate();
    this.startFrame = Infinity;
    this.endFrame = Infinity;
    this.started = false;
    this.done = false;
    this.levelFrames = 0;
    this.energy = 0;
    this.peak = 0;
    this.port.onmessage = ({ data }) => {
      if (this.done) return;
      if (data.type === "start") {
        this.startFrame = data.startFrame;
        this.endFrame = data.endFrame;
      } else if (data.type === "credit") {
        this.credits++;
      } else if (data.type === "stop") {
        if (this.started) {
          const trailingFrames = Math.max(0, this.capturedEndFrame - data.endFrame);
          this.bytes = Math.max(0, this.bytes - trailingFrames * this.channels * 4);
        }
        this.finish();
      }
    };
  }

  allocate() {
    this.pcm = new DataView(new ArrayBuffer(this.chunkBytes));
    this.bytes = 0;
  }

  fail(code) {
    this.done = true;
    this.port.postMessage({ type: "error", code });
  }

  flush() {
    if (!this.bytes) return true;
    if (!this.credits) {
      this.fail("recording_backpressure");
      return false;
    }
    this.credits--;
    const buffer = this.bytes === this.chunkBytes
      ? this.pcm.buffer : this.pcm.buffer.slice(0, this.bytes);
    this.port.postMessage({ type: "chunk", pcm: buffer }, [buffer]);
    this.allocate();
    return true;
  }

  finish() {
    if (!this.flush()) return;
    this.done = true;
    this.port.postMessage({ type: "done" });
  }

  process([input], [output]) {
    if (this.done) return false;
    // The output stays silent so the microphone is never monitored locally.
    const frames = output[0].length;
    const end = Math.min(frames, this.endFrame - currentFrame);
    const start = Math.max(0, this.startFrame - currentFrame);
    if (!this.started && currentFrame > this.startFrame) {
      this.fail("recording_clock_missed");
      return false;
    }
    for (let frame = 0; frame < frames; frame++) {
      const capture = frame >= start && frame < end;
      for (let channel = 0; channel < this.channels; channel++) {
        const value = (input[channel] ?? input[0])?.[frame];
        const sample = Number.isFinite(value) ? value : 0;
        this.energy += sample * sample;
        this.peak = Math.max(this.peak, Math.abs(sample));
        if (capture) {
          this.pcm.setFloat32(this.bytes, sample, true);
          this.bytes += 4;
        }
      }
      if (capture) {
        this.started = true;
        this.capturedEndFrame = currentFrame + frame + 1;
        if (this.bytes === this.chunkBytes && !this.flush()) return false;
      }
    }
    this.levelFrames += frames;
    if (this.levelFrames >= sampleRate / 20) {
      this.port.postMessage({
        type: "level",
        rms: Math.sqrt(this.energy / (this.levelFrames * this.channels)),
        peak: this.peak,
      });
      this.levelFrames = 0;
      this.energy = 0;
      this.peak = 0;
    }
    if (currentFrame + frames >= this.endFrame) this.finish();
    return !this.done;
  }
}

registerProcessor("vocal-capture", VocalCaptureProcessor);
