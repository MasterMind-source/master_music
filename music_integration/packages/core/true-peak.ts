// Master readings only. A hot individual stem does not imply an overloaded mix.
export function masterHeadroom(peak?: number, trim?: number): {
  true_peak_dbtp?: number; true_peak_warning?: 'master_clipping'; suggested_master_trim_db?: number;
} {
  if (peak === undefined || !Number.isFinite(peak)) return {};
  return { true_peak_dbtp: peak, ...(peak >= -0.3 && {
    true_peak_warning: 'master_clipping' as const,
    suggested_master_trim_db: Number.isFinite(trim) ? trim : -0.4 - peak,
  }) };
}

// Same four phases, rate-dependent window and six-frame delay as the Lite
// detector. Keep the first maximum, including the fractional sample position.
export class TruePeakMeter {
  private readonly taps: Float64Array[];
  private readonly left = new Float64Array(12);
  private readonly right = new Float64Array(12);
  private frame = -6;
  private amplitude = 0;
  private position = 0;

  constructor(rate: number) {
    this.taps = [0.25, 0.5, 0.75].map(phase => Float64Array.from({ length: 12 }, (_, i) => {
      const x = Math.PI * (i - 6 + phase);
      const window = rate >= 88200 ? 0.42 + 0.5 * Math.cos(x / 6) + 0.08 * Math.cos(x / 3)
        : 0.5 + 0.5 * Math.cos(x / 6);
      return Math.sin(x) / x * window;
    }));
  }

  add(l: number, r: number) {
    if (!Number.isFinite(l) || !Number.isFinite(r)) throw Error('invalid_peak_sample');
    const { left, right } = this;
    for (let i = 11; i > 0; i--) {
      left[i] = left[i - 1];
      right[i] = right[i - 1];
    }
    left[0] = l;
    right[0] = r;
    const frame = this.frame++;
    if (frame < 0) return;
    this.observe(Math.max(Math.abs(left[6]), Math.abs(right[6])), frame);
    for (let phase = 0; phase < 3; phase++) {
      const taps = this.taps[phase];
      let a = 0, b = 0;
      for (let i = 0; i < 12; i++) {
        a += left[i] * taps[i];
        b += right[i] * taps[i];
      }
      this.observe(Math.max(Math.abs(a), Math.abs(b)), frame + (phase + 1) / 4);
    }
  }

  private observe(value: number, position: number) {
    if (value > this.amplitude) {
      this.amplitude = value;
      this.position = position;
    }
  }

  finish() {
    if (this.frame === -6) throw Error('empty_peak_window');
    for (let i = 0; i < 6; i++) this.add(0, 0);
    return { true_peak_dbtp: this.amplitude ? 20 * Math.log10(this.amplitude) : -120,
      sample: this.amplitude ? this.position : null };
  }
}
