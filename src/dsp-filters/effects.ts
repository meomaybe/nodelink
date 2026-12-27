import { StereoBiquad } from './biquad.js';
import type {
  ChannelMixConfig,
  DistortionConfig,
  KaraokeConfig,
  LowPassConfig,
  TremoloConfig,
  VibratoConfig,
} from '../core-types/filters.js';

const PI = Math.PI;
const VIBRATO_RING_SIZE = 2048;
const VIBRATO_RING_MASK = VIBRATO_RING_SIZE - 1;
const SOFT_LIMITER_KNEE = 0.95;
const SOFT_LIMITER_HEADROOM = 1 - SOFT_LIMITER_KNEE;

function configsEqual<T extends object>(a: T | null, b: T | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  for (const k of Object.keys(a) as Array<keyof T>) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

/** Mid/side vocal reduction with bandpass targeting. */
export class KaraokeProcessor {
  private readonly sampleRate: number;
  private config: KaraokeConfig | null = null;
  private readonly bandpass: StereoBiquad = StereoBiquad.identity();

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
  }

  update(config: KaraokeConfig | null): void {
    if (config) {
      const changed = !configsEqual(this.config, config);
      if (changed) {
        const width = Math.max(10, config.filterWidth);
        const band = Math.min(
          this.sampleRate * 0.48,
          Math.max(20, config.filterBand),
        );
        const q = Math.min(20, Math.max(0.1, band / width));
        this.bandpass.setBandpass(this.sampleRate, band, q);
      }
      this.config = { ...config };
    } else {
      if (this.config !== null) this.bandpass.reset();
      this.config = null;
    }
  }

  reset(): void {
    this.bandpass.reset();
  }

  process(samples: Float32Array, channels: number): void {
    const cfg = this.config;
    if (!cfg || channels < 2) return;
    const level = Math.min(2, Math.max(0, cfg.level));
    const monoLevel = Math.min(2, Math.max(0, cfg.monoLevel));
    const scale = level * monoLevel;
    for (let off = 0; off < samples.length; off += channels) {
      const l = samples[off]!;
      const r = samples[off + 1]!;
      const mid = 0.5 * (l + r);
      const targeted = this.bandpass.processSample(0, mid);
      const sub = scale * targeted;
      samples[off] = l - sub;
      samples[off + 1] = r - sub;
    }
  }
}

/** LFO amplitude modulation (tremolo). */
export class TremoloProcessor {
  private readonly sampleRate: number;
  private config: TremoloConfig | null = null;
  private phase = 0;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
  }

  update(config: TremoloConfig | null): void {
    if (config === null && this.config !== null) this.phase = 0;
    this.config = config ? { ...config } : null;
  }

  reset(): void {
    this.phase = 0;
  }

  process(samples: Float32Array, channels: number): void {
    const cfg = this.config;
    if (!cfg || channels === 0) return;
    const freq = Math.min(50, Math.max(0.05, cfg.frequency));
    const depth = Math.min(1, Math.max(0, cfg.depth));
    const phaseInc = (2 * PI * freq) / this.sampleRate;
    const twoPi = 2 * PI;
    for (let off = 0; off < samples.length; off += channels) {
      const lfo = 0.5 * (1 - Math.cos(this.phase));
      const gain = 1 - depth * lfo;
      for (let ch = 0; ch < channels; ch++) samples[off + ch]! *= gain;
      this.phase = (this.phase + phaseInc) % twoPi;
    }
  }
}

/** Fractional delay-line pitch modulation (vibrato). */
export class VibratoProcessor {
  private readonly sampleRate: number;
  private config: VibratoConfig | null = null;
  private phase = 0;
  private readonly ring = new Float64Array(VIBRATO_RING_SIZE * 2);
  private writeIdx = 0;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
  }

  update(config: VibratoConfig | null): void {
    if (config === null && this.config !== null) this.reset();
    this.config = config ? { ...config } : null;
  }

  reset(): void {
    this.phase = 0;
    this.ring.fill(0);
    this.writeIdx = 0;
  }

  process(samples: Float32Array, channels: number): void {
    const cfg = this.config;
    if (!cfg || channels === 0) return;
    const freq = Math.min(25, Math.max(0.05, cfg.frequency));
    const depth = Math.min(1, Math.max(0, cfg.depth));
    const modAmp = depth * 0.005 * this.sampleRate;
    const baseDelay = modAmp + 4;
    const phaseInc = (2 * PI * freq) / this.sampleRate;
    const twoPi = 2 * PI;
    for (let off = 0; off < samples.length; off += channels) {
      const rw = this.writeIdx * 2;
      const maxCh = Math.min(2, channels);
      for (let ch = 0; ch < maxCh; ch++) this.ring[rw + ch] = samples[off + ch]!;

      const delay = baseDelay + modAmp * Math.sin(this.phase);
      const readPos = this.writeIdx - delay + VIBRATO_RING_SIZE;
      const floorPos = Math.floor(readPos);
      const idx0 = floorPos & VIBRATO_RING_MASK;
      const idx1 = (idx0 + 1) & VIBRATO_RING_MASK;
      const frac = readPos - floorPos;

      for (let ch = 0; ch < maxCh; ch++) {
        const s0 = this.ring[idx0 * 2 + ch]!;
        const s1 = this.ring[idx1 * 2 + ch]!;
        samples[off + ch] = s0 + (s1 - s0) * frac;
      }

      this.writeIdx = (this.writeIdx + 1) & VIBRATO_RING_MASK;
      this.phase = (this.phase + phaseInc) % twoPi;
    }
  }
}

/** Equal-power 8D stereo rotation LFO (`cos` / `sin`). */
export class RotationProcessor {
  private readonly sampleRate: number;
  private rotationHz = 0;
  private phase = 0;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
  }

  update(rotationHz: number): void {
    if (Math.abs(rotationHz) < 1e-4 && Math.abs(this.rotationHz) >= 1e-4) this.phase = 0;
    this.rotationHz = rotationHz;
  }

  reset(): void {
    this.phase = 0;
  }

  process(samples: Float32Array, channels: number): void {
    if (Math.abs(this.rotationHz) < 1e-4 || channels < 2) return;
    const phaseInc = (2 * PI * this.rotationHz) / this.sampleRate;
    const twoPi = 2 * PI;
    for (let off = 0; off < samples.length; off += channels) {
      const theta = 0.25 * PI * (1 + Math.sin(this.phase));
      const gainL = Math.cos(theta);
      const gainR = Math.sin(theta);
      samples[off] = samples[off]! * gainL;
      samples[off + 1] = samples[off + 1]! * gainR;
      this.phase = (this.phase + phaseInc) % twoPi;
      if (this.phase < 0) this.phase += twoPi;
    }
  }
}

/** One-pole smoothing low-pass filter. */
export class LowPassProcessor {
  private config: LowPassConfig | null = null;
  private state: [number, number] = [0, 0];

  update(config: LowPassConfig | null): void {
    if (config === null && this.config !== null) this.state = [0, 0];
    this.config = config ? { ...config } : null;
  }

  reset(): void {
    this.state = [0, 0];
  }

  process(samples: Float32Array, channels: number): void {
    const cfg = this.config;
    if (!cfg || channels === 0 || cfg.smoothing <= 1) return;
    const alpha = 1 / cfg.smoothing;
    for (let off = 0; off < samples.length; off += channels) {
      const maxCh = Math.min(2, channels);
      for (let ch = 0; ch < maxCh; ch++) {
        this.state[ch]! += (samples[off + ch]! - this.state[ch]!) * alpha;
        samples[off + ch] = this.state[ch]!;
      }
    }
  }
}

/** Trigonometric waveshaper distortion with safety clamping. */
export class DistortionProcessor {
  private config: DistortionConfig | null = null;

  update(config: DistortionConfig | null): void {
    this.config = config ? { ...config } : null;
  }

  process(samples: Float32Array): void {
    const cfg = this.config;
    if (!cfg) return;
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i]!;
      const sinPart = Math.sin(x * cfg.sinScale + cfg.sinOffset);
      const cosPart = Math.cos(x * cfg.cosScale + cfg.cosOffset);
      const tanRaw = Math.tan(x * cfg.tanScale + cfg.tanOffset);
      const tanPart = Number.isFinite(tanRaw) ? Math.min(4, Math.max(-4, tanRaw)) : 0;
      const shaped = (sinPart + cosPart + tanPart) * cfg.scale + cfg.offset;
      samples[i] = Number.isFinite(shaped) ? Math.min(1.5, Math.max(-1.5, shaped)) : 0;
    }
  }
}

/** 2x2 stereo channel mixing matrix. */
export class ChannelMixProcessor {
  private config: ChannelMixConfig | null = null;

  update(config: ChannelMixConfig | null): void {
    this.config = config ? { ...config } : null;
  }

  process(samples: Float32Array, channels: number): void {
    const cfg = this.config;
    if (!cfg || channels < 2) return;
    for (let off = 0; off < samples.length; off += channels) {
      const l = samples[off]!;
      const r = samples[off + 1]!;
      samples[off] = l * cfg.leftToLeft + r * cfg.rightToLeft;
      samples[off + 1] = l * cfg.leftToRight + r * cfg.rightToRight;
    }
  }
}

/** Applies volume scaling and smooth `tanh` soft limiting above 0.95. */
export function applyVolumeAndSoftLimiter(samples: Float32Array, volume: number): void {
  const vol = Math.max(0, volume);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const scaled = Number.isFinite(s) ? s * vol : 0;
    const abs = Math.abs(scaled);
    if (abs <= SOFT_LIMITER_KNEE) {
      samples[i] = scaled;
    } else {
      const excess = abs - SOFT_LIMITER_KNEE;
      const limited = SOFT_LIMITER_KNEE + SOFT_LIMITER_HEADROOM * Math.tanh(excess / SOFT_LIMITER_HEADROOM);
      samples[i] = Math.sign(scaled) * limited;
    }
  }
}
