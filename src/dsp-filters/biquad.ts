import {
  EQ_BAND_COUNT,
  EQ_BAND_FREQUENCIES,
  EQ_Q_FACTOR,
} from '../core-types/filters.js';

const PI = Math.PI;

/** Stereo biquad IIR filter implemented in Direct Form II Transposed (f64 internal precision). */
export class StereoBiquad {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private z1: [number, number] = [0, 0];
  private z2: [number, number] = [0, 0];
  private bypassed = true;

  static identity(): StereoBiquad {
    return new StereoBiquad();
  }

  get isBypassed(): boolean {
    return this.bypassed;
  }

  reset(): void {
    this.z1 = [0, 0];
    this.z2 = [0, 0];
  }

  /** Configures this biquad as a peaking EQ filter (RBJ Audio EQ Cookbook). */
  setPeaking(sampleRate: number, freqHz: number, q: number, gainDb: number): void {
    if (Math.abs(gainDb) < 1e-4 || freqHz <= 0 || freqHz >= sampleRate * 0.499) {
      this.b0 = 1;
      this.b1 = 0;
      this.b2 = 0;
      this.a1 = 0;
      this.a2 = 0;
      this.bypassed = true;
      return;
    }
    const a = 10 ** (gainDb / 40);
    const w0 = (2 * PI * freqHz) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(0.05, q));

    const b0 = 1 + alpha * a;
    const b1 = -2 * cosW0;
    const b2 = 1 - alpha * a;
    const a0 = 1 + alpha / a;
    const a1 = -2 * cosW0;
    const a2 = 1 - alpha / a;

    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b2 / a0;
    this.a1 = a1 / a0;
    this.a2 = a2 / a0;
    this.bypassed = false;
  }

  /** Configures this biquad as a constant-0-dB-peak-gain bandpass filter. */
  setBandpass(sampleRate: number, centerHz: number, q: number): void {
    const clampedFreq = Math.min(sampleRate * 0.48, Math.max(20, centerHz));
    const w0 = (2 * PI * clampedFreq) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(0.05, q));

    const b0 = alpha;
    const b1 = 0;
    const b2 = -alpha;
    const a0 = 1 + alpha;
    const a1 = -2 * cosW0;
    const a2 = 1 - alpha;

    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b2 / a0;
    this.a1 = a1 / a0;
    this.a2 = a2 / a0;
    this.bypassed = false;
  }

  /** Processes a single sample for `channel` (0 or 1). */
  processSample(channel: number, input: number): number {
    if (this.bypassed) return input;
    const x = input;
    const y = this.b0 * x + this.z1[channel]!;
    this.z1[channel] = this.b1 * x - this.a1 * y + this.z2[channel]!;
    this.z2[channel] = this.b2 * x - this.a2 * y;
    return y;
  }
}

/** 15-band stereo graphic equalizer matching Rustlink's `GraphicEqualizer`. */
export class GraphicEqualizer {
  private readonly sampleRate: number;
  private readonly gains: number[] = new Array<number>(EQ_BAND_COUNT).fill(0);
  private readonly bands: StereoBiquad[];
  private active = false;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.bands = Array.from({ length: EQ_BAND_COUNT }, () => StereoBiquad.identity());
    this.active = false;
  }

  /** Maps Lavalink EQ gain `[-0.25, 1.0]` to decibels `[-12.0, +15.0]`. */
  static lavalinkGainToDb(gain: number): number {
    const clamped = Math.min(1, Math.max(-0.25, gain));
    return clamped >= 0 ? clamped * 15 : clamped * 48;
  }

  /** Updates band gains, recomputing coefficients only for changed bands. */
  update(newGains: readonly number[], sampleRateOverride?: number): void {
    const sr = sampleRateOverride ?? this.sampleRate;
    let anyActive = false;
    for (let i = 0; i < EQ_BAND_COUNT; i++) {
      const rawGain = newGains[i] ?? 0;
      const clamped = Math.min(1, Math.max(-0.25, rawGain));
      if (Math.abs(clamped - this.gains[i]!) > 1e-6) {
        this.gains[i] = clamped;
        const db = GraphicEqualizer.lavalinkGainToDb(clamped);
        this.bands[i]!.setPeaking(sr, EQ_BAND_FREQUENCIES[i]!, EQ_Q_FACTOR, db);
      }
      if (!this.bands[i]!.isBypassed) anyActive = true;
    }
    this.active = anyActive;
  }

  reset(): void {
    for (const band of this.bands) band.reset();
  }

  process(samples: Float32Array, channels: number): void {
    if (!this.active || channels === 0) return;
    for (const band of this.bands) {
      if (band.isBypassed) continue;
      for (let off = 0; off < samples.length; off += channels) {
        const maxCh = Math.min(2, channels);
        for (let ch = 0; ch < maxCh; ch++) {
          samples[off + ch] = band.processSample(ch, samples[off + ch]!);
        }
      }
    }
  }
}
