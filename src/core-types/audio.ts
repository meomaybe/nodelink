import type { EngineError } from './error.js';

/** Standard Discord voice sample rate (48 kHz). */
export const SAMPLE_RATE_HZ = 48000;
/** Standard Discord voice channel count (stereo). */
export const CHANNELS = 2;
/** Standard Opus frame duration in milliseconds. */
export const FRAME_DURATION_MS = 20;
/** Samples per channel in a 20ms frame at 48 kHz (960). */
export const SAMPLES_PER_CHANNEL = 960;
/** Standard Discord Opus silence packet bytes (`[0xF8, 0xFF, 0xFE]`). */
export const OPUS_SILENCE_BYTES: Uint8Array = new Uint8Array([0xf8, 0xff, 0xfe]);

/** Encoded Opus packet ready for the 20ms UDP pacer. */
export interface OpusFrame {
  data: Uint8Array;
  durationMs: number;
  isSilence: boolean;
}

/** Constructs a non-silence `OpusFrame` from encoded Opus packet bytes. */
export function opusFrameNew(data: Uint8Array, durationMs = FRAME_DURATION_MS): OpusFrame {
  return { data, durationMs, isSilence: false };
}

/** Constructs a canonical 20ms Discord Opus silence frame. */
export function opusFrameSilence(durationMs = FRAME_DURATION_MS): OpusFrame {
  return { data: OPUS_SILENCE_BYTES, durationMs, isSilence: true };
}

/** Interleaved floating-point PCM audio frame (`[-1.0, 1.0]`). */
export class PcmFrame {
  samples: Float32Array;
  sampleRate: number;
  channels: number;

  constructor(samples: Float32Array, sampleRate = SAMPLE_RATE_HZ, channels = CHANNELS) {
    this.samples = samples;
    this.sampleRate = sampleRate;
    this.channels = channels;
  }

  /** Creates a silent PCM frame for the given sample rate, channels, and duration. */
  static silence(
    sampleRate = SAMPLE_RATE_HZ,
    channels = CHANNELS,
    durationMs = FRAME_DURATION_MS,
  ): PcmFrame {
    const frames = Math.floor((sampleRate * durationMs) / 1000);
    return new PcmFrame(new Float32Array(frames * channels), sampleRate, channels);
  }

  /** Number of samples per channel in this frame. */
  framesPerChannel(): number {
    return this.channels === 0 ? 0 : Math.floor(this.samples.length / this.channels);
  }
}

/** Abstraction over an Opus (or compatible) frame decoder into interleaved `f32` PCM. */
export interface AudioDecoder {
  decode(input: Uint8Array): Promise<PcmFrame> | PcmFrame;
  decodePlc?(): Promise<PcmFrame> | PcmFrame;
  reset(): Promise<void> | void;
}

/** Abstraction over an interleaved `f32` PCM encoder into Opus packets. */
export interface AudioEncoder {
  encode(input: PcmFrame): Promise<OpusFrame> | OpusFrame;
  setBitrate(bitrateBps: number): Promise<void> | void;
  reset(): Promise<void> | void;
}

export type AudioCodecErrorFactory = (message: string) => EngineError;
