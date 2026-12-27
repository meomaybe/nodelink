import { SAMPLES_PER_CHANNEL } from '../core-types/audio.js';
import { defaultTimescaleConfig, type TimescaleConfig } from '../core-types/filters.js';

const PI = Math.PI;
const WIN_LEN = 1920; // 40ms at 48kHz
const HOP_OUT = WIN_LEN / 2; // 960 samples = 20ms
const TOLERANCE = 480; // +/- 10ms search window
const COARSE_STRIDE = 4;

/** Streaming WSOLA time-stretcher operating at fixed sample rate. */
class WsolaStretcher {
  private readonly channels: number;
  private readonly hann: Float32Array;
  private inBuf: number[] = [];
  private readonly outBuf: Float64Array;
  private initialized = false;
  private prevBestPos = 0;
  private nominalInPos = 0;

  constructor(channels: number) {
    this.channels = channels;
    this.hann = new Float32Array(WIN_LEN);
    for (let i = 0; i < WIN_LEN; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * PI * i) / WIN_LEN));
    }
    this.outBuf = new Float64Array(WIN_LEN * channels);
  }

  reset(): void {
    this.inBuf = [];
    this.outBuf.fill(0);
    this.initialized = false;
    this.prevBestPos = 0;
    this.nominalInPos = 0;
  }

  private availableFrames(): number {
    return this.channels === 0 ? 0 : Math.floor(this.inBuf.length / this.channels);
  }

  private dropPrefix(frames: number): void {
    if (frames <= 0) return;
    const sampleCount = frames * this.channels;
    if (sampleCount >= this.inBuf.length) {
      this.inBuf = [];
    } else {
      // Array.prototype.splice on large arrays is acceptable here (bounded <= ~2k frames).
      this.inBuf = this.inBuf.slice(sampleCount);
    }
  }

  /** Processes input samples and appends stretched audio into `out`. */
  process(input: Float32Array | number[], stretchFactor: number, out: number[]): void {
    const c = this.channels;
    if (c === 0) return;
    for (let i = 0; i < input.length; i++) this.inBuf.push(input[i]!);

    const hopIn = HOP_OUT / Math.min(10, Math.max(0.1, stretchFactor));

    for (;;) {
      const avail = this.availableFrames();
      if (!this.initialized) {
        if (avail < WIN_LEN) break;
        // First frame: unity on [0..HOP_OUT], Hann fade-out on [HOP_OUT..WIN_LEN].
        for (let i = 0; i < HOP_OUT * c; i++) out.push(this.inBuf[i]!);
        for (let i = HOP_OUT; i < WIN_LEN; i++) {
          const w = this.hann[i]!;
          for (let ch = 0; ch < c; ch++) {
            this.outBuf[(i - HOP_OUT) * c + ch] = this.inBuf[i * c + ch]! * w;
          }
        }
        this.outBuf.fill(0, HOP_OUT * c);
        this.initialized = true;
        this.prevBestPos = 0;
        this.nominalInPos = hopIn;
        continue;
      }

      const nominal = Math.round(this.nominalInPos);
      const searchMin = Math.max(0, nominal - TOLERANCE);
      const searchMax = Math.max(0, nominal + TOLERANCE);
      const refStart = this.prevBestPos + HOP_OUT;
      const needed = Math.max(searchMax + WIN_LEN, refStart + HOP_OUT);

      if (avail < needed) break;

      const bestPos = this.findBestMatch(refStart, searchMin, searchMax);

      // Overlap-add bestPos..bestPos+WIN_LEN into outBuf.
      for (let i = 0; i < WIN_LEN; i++) {
        const w = this.hann[i]!;
        for (let ch = 0; ch < c; ch++) {
          this.outBuf[i * c + ch]! += this.inBuf[(bestPos + i) * c + ch]! * w;
        }
      }

      // Emit completed first half [0..HOP_OUT].
      for (let i = 0; i < HOP_OUT * c; i++) out.push(this.outBuf[i]!);

      // Shift outBuf left by HOP_OUT.
      this.outBuf.copyWithin(0, HOP_OUT * c, WIN_LEN * c);
      this.outBuf.fill(0, HOP_OUT * c);

      this.prevBestPos = bestPos;
      this.nominalInPos += hopIn;

      // Drop consumed input prefix no longer reachable by ref or search window.
      const nextMin = Math.max(0, Math.floor(this.nominalInPos) - TOLERANCE);
      const safeDrop = Math.min(this.prevBestPos, nextMin);
      if (safeDrop > 0) {
        this.dropPrefix(safeDrop);
        this.prevBestPos -= safeDrop;
        this.nominalInPos -= safeDrop;
      }
    }
  }

  flush(stretchFactor: number, out: number[]): void {
    if (this.channels === 0 || this.inBuf.length === 0) {
      this.reset();
      return;
    }
    const targetFrames = this.availableFrames();
    const padFrames = WIN_LEN + TOLERANCE + HOP_OUT;
    const zeros = new Float32Array(padFrames * this.channels);
    const temp: number[] = [];
    this.process(zeros, stretchFactor, temp);
    // Keep roughly the portion corresponding to non-padding audio.
    const expected = Math.ceil(targetFrames * stretchFactor) * this.channels;
    const take = Math.min(expected, temp.length);
    for (let i = 0; i < take; i++) out.push(temp[i]!);
    this.reset();
  }

  private findBestMatch(refStart: number, searchMin: number, searchMax: number): number {
    let bestPos = Math.min(searchMax, Math.max(searchMin, Math.floor((searchMin + searchMax) / 2)));
    let bestScore = -Infinity;

    const refEnergy = this.monoEnergy(refStart, HOP_OUT, COARSE_STRIDE);
    if (refEnergy < 1e-8) return bestPos;

    for (let pos = searchMin; pos <= searchMax; pos += COARSE_STRIDE) {
      const score = this.nccScore(refStart, pos, COARSE_STRIDE, refEnergy);
      if (score > bestScore) {
        bestScore = score;
        bestPos = pos;
      }
    }

    const fineMin = Math.max(searchMin, bestPos - COARSE_STRIDE);
    const fineMax = Math.min(searchMax, bestPos + COARSE_STRIDE);
    for (let cand = fineMin; cand <= fineMax; cand++) {
      const score = this.nccScore(refStart, cand, 2, refEnergy);
      if (score > bestScore) {
        bestScore = score;
        bestPos = cand;
      }
    }
    return bestPos;
  }

  private monoAt(frameIdx: number): number {
    const c = this.channels;
    if (c === 1) return this.inBuf[frameIdx]!;
    const base = frameIdx * c;
    return 0.5 * (this.inBuf[base]! + this.inBuf[base + 1]!);
  }

  private monoEnergy(start: number, len: number, stride: number): number {
    let e = 0;
    for (let i = 0; i < len; i += stride) {
      const v = this.monoAt(start + i);
      e += v * v;
    }
    return e;
  }

  private nccScore(refStart: number, candStart: number, stride: number, refEnergy: number): number {
    let dot = 0;
    let candEnergy = 0;
    for (let i = 0; i < HOP_OUT; i += stride) {
      const r = this.monoAt(refStart + i);
      const c = this.monoAt(candStart + i);
      dot += r * c;
      candEnergy += c * c;
    }
    const denom = Math.sqrt(refEnergy * candEnergy);
    return denom < 1e-8 ? 0 : dot / denom;
  }
}

/** 4-point Catmull-Rom cubic resampler for variable pitch/rate playback. */
class CubicResampler {
  private readonly channels: number;
  private buf: number[] = [];
  private pos = 1;

  constructor(channels: number) {
    this.channels = channels;
    this.reset();
  }

  reset(): void {
    this.buf = new Array<number>(this.channels).fill(0);
    this.pos = 1;
  }

  process(input: Float32Array | number[], step: number, out: number[]): void {
    const c = this.channels;
    if (c === 0) return;
    for (let i = 0; i < input.length; i++) this.buf.push(input[i]!);
    const availFrames = Math.floor(this.buf.length / c);
    const clampedStep = Math.min(10, Math.max(0.1, step));

    while (Math.floor(this.pos) + 2 < availFrames) {
      const idx = Math.floor(this.pos);
      const t = this.pos - idx;
      for (let ch = 0; ch < c; ch++) {
        const y0 = this.buf[(idx - 1) * c + ch]!;
        const y1 = this.buf[idx * c + ch]!;
        const y2 = this.buf[(idx + 1) * c + ch]!;
        const y3 = this.buf[(idx + 2) * c + ch]!;

        const a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
        const a1 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
        const a2 = -0.5 * y0 + 0.5 * y2;
        const a3 = y1;
        out.push(((a0 * t + a1) * t + a2) * t + a3);
      }
      this.pos += clampedStep;
    }

    const drainFrames = Math.max(0, Math.floor(this.pos) - 1);
    if (drainFrames > 0) {
      this.buf = this.buf.slice(drainFrames * c);
      this.pos -= drainFrames;
    }
  }

  flush(step: number, out: number[]): void {
    if (this.channels === 0) return;
    this.process(new Float32Array(3 * this.channels), step, out);
    this.reset();
  }
}

/** Combined WSOLA time-stretcher + cubic resampler producing exact 20ms chunks. */
export class TimescaleProcessor {
  private readonly channels: number;
  private config: TimescaleConfig = defaultTimescaleConfig();
  private readonly wsola: WsolaStretcher;
  private readonly resampler: CubicResampler;
  private outAccum: number[] = [];
  private tempWsola: number[] = [];
  private tempResample: number[] = [];

  constructor(channels: number) {
    this.channels = channels;
    this.wsola = new WsolaStretcher(channels);
    this.resampler = new CubicResampler(channels);
  }

  update(config: TimescaleConfig): void {
    const clamped: TimescaleConfig = {
      speed: Math.min(8, Math.max(0.1, config.speed)),
      pitch: Math.min(8, Math.max(0.1, config.pitch)),
      rate: Math.min(8, Math.max(0.1, config.rate)),
    };
    if (this.isNeutral(clamped) && !this.isNeutral(this.config)) {
      this.wsola.reset();
      this.resampler.reset();
    }
    this.config = clamped;
  }

  reset(): void {
    this.wsola.reset();
    this.resampler.reset();
    this.outAccum = [];
  }

  private isNeutral(cfg: TimescaleConfig): boolean {
    return (
      Math.abs(cfg.speed - 1) < 1e-4 &&
      Math.abs(cfg.pitch - 1) < 1e-4 &&
      Math.abs(cfg.rate - 1) < 1e-4
    );
  }

  isActive(): boolean {
    return !this.isNeutral(this.config);
  }

  /** Feeds interleaved PCM samples and pops exact `SAMPLES_PER_CHANNEL`-frame chunks. */
  process(input: Float32Array): Float32Array[] {
    if (this.channels === 0) return [];
    const chunkLen = SAMPLES_PER_CHANNEL * this.channels;

    if (!this.isActive() && this.outAccum.length === 0) {
      if (input.length === chunkLen) return [input.slice()];
    }

    if (!this.isActive()) {
      for (let i = 0; i < input.length; i++) this.outAccum.push(input[i]!);
      return this.drainChunks();
    }

    const stretchFactor = this.config.pitch / this.config.speed;
    const resampleStep = this.config.pitch * this.config.rate;

    let afterWsola: Float32Array | number[];
    if (Math.abs(stretchFactor - 1) > 1e-4) {
      this.tempWsola = [];
      this.wsola.process(input, stretchFactor, this.tempWsola);
      afterWsola = this.tempWsola;
    } else {
      this.wsola.reset();
      afterWsola = input;
    }

    if (Math.abs(resampleStep - 1) > 1e-4) {
      this.tempResample = [];
      this.resampler.process(afterWsola, resampleStep, this.tempResample);
      for (let i = 0; i < this.tempResample.length; i++) this.outAccum.push(this.tempResample[i]!);
    } else {
      this.resampler.reset();
      for (let i = 0; i < afterWsola.length; i++) this.outAccum.push(afterWsola[i]!);
    }

    return this.drainChunks();
  }

  /** Flushes internal buffers, zero-padding any partial trailing chunk to 20ms. */
  flush(): Float32Array[] {
    if (this.channels === 0) return [];
    if (this.isActive()) {
      const stretchFactor = this.config.pitch / this.config.speed;
      const resampleStep = this.config.pitch * this.config.rate;
      this.tempWsola = [];
      if (Math.abs(stretchFactor - 1) > 1e-4) {
        this.wsola.flush(stretchFactor, this.tempWsola);
      }
      if (Math.abs(resampleStep - 1) > 1e-4) {
        this.tempResample = [];
        this.resampler.process(this.tempWsola, resampleStep, this.tempResample);
        this.resampler.flush(resampleStep, this.tempResample);
        for (let i = 0; i < this.tempResample.length; i++) this.outAccum.push(this.tempResample[i]!);
      } else {
        for (let i = 0; i < this.tempWsola.length; i++) this.outAccum.push(this.tempWsola[i]!);
      }
    }

    const chunks = this.drainChunks();
    const chunkLen = SAMPLES_PER_CHANNEL * this.channels;
    if (this.outAccum.length > 0) {
      const tail = new Float32Array(chunkLen);
      tail.set(this.outAccum);
      this.outAccum = [];
      chunks.push(tail);
    }
    return chunks;
  }

  private drainChunks(): Float32Array[] {
    const chunkLen = SAMPLES_PER_CHANNEL * this.channels;
    const chunks: Float32Array[] = [];
    while (this.outAccum.length >= chunkLen) {
      chunks.push(Float32Array.from(this.outAccum.slice(0, chunkLen)));
      this.outAccum = this.outAccum.slice(chunkLen);
    }
    return chunks;
  }
}
