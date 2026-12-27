import { PcmFrame, type AudioDecoder, type AudioEncoder, type OpusFrame } from '../core-types/audio.js';
import { CHANNELS, FRAME_DURATION_MS, SAMPLE_RATE_HZ } from '../core-types/audio.js';
import { EngineError } from '../core-types/error.js';
import { opusFrameNew } from '../core-types/audio.js';
import { requireFromModule } from '../runtime.js';

const MAX_OPUS_SAMPLES_PER_CH = 5760;
const DEFAULT_BITRATE_BPS = 128_000;

// opusscript is CommonJS; load lazily so consumers that only use passthrough never pay init cost.
interface OpusScriptInstance {
  encode(input: Buffer | Uint8Array, frameSize: number): Buffer;
  decode(input: Uint8Array | Buffer): Buffer;
  setBitrate(bitrate: number): void;
  encoderCTL(ctl: number, arg: number): void;
  decoderCTL(ctl: number, arg: number): void;
  delete(): void;
}

interface OpusScriptModule {
  new (sampleRate: number, channels: number, application: number): OpusScriptInstance;
  Application: { VOIP: number; AUDIO: number; RESTRICTED_LOWDELAY: number };
  default?: OpusScriptModule;
}

let opusScriptCtor: OpusScriptModule | null = null;

function loadOpusScript(): OpusScriptModule {
  if (opusScriptCtor) return opusScriptCtor;
  const mod = requireFromModule<OpusScriptModule>('opusscript');
  opusScriptCtor = mod.default ?? mod;
  return opusScriptCtor;
}

/** Computes the total 48 kHz sample count per channel from an Opus packet's TOC byte (RFC 6716). */
export function opusPacketSamples48k(packet: Uint8Array): number {
  if (packet.length === 0) return 960;
  const toc = packet[0]!;
  const config = toc >> 3;
  const frameCode = toc & 0x03;

  let frameSamples: number;
  if (config <= 11) {
    switch (config % 4) {
      case 0:
        frameSamples = 480;
        break;
      case 1:
        frameSamples = 960;
        break;
      case 2:
        frameSamples = 1920;
        break;
      default:
        frameSamples = 2880;
        break;
    }
  } else if (config <= 15) {
    frameSamples = config % 2 === 0 ? 480 : 960;
  } else {
    switch (config % 4) {
      case 0:
        frameSamples = 120;
        break;
      case 1:
        frameSamples = 240;
        break;
      case 2:
        frameSamples = 480;
        break;
      default:
        frameSamples = 960;
        break;
    }
  }

  let frameCount: number;
  switch (frameCode) {
    case 0:
      frameCount = 1;
      break;
    case 1:
    case 2:
      frameCount = 2;
      break;
    case 3:
      frameCount = packet.length >= 2 ? (packet[1]! & 0x3f) : 1;
      break;
    default:
      frameCount = 1;
  }

  return Math.max(120, frameSamples * frameCount);
}

/** Computes an Opus packet's duration in milliseconds from its TOC byte (rounded to nearest ms). */
export function opusPacketDurationMs(packet: Uint8Array): number {
  const samples = opusPacketSamples48k(packet);
  return Math.max(1, Math.floor((samples + 24) / 48));
}

function toOpusChannels(channels: number): number {
  if (channels === 1 || channels === 2) return channels;
  throw EngineError.codec(`unsupported Opus channel count: ${channels}`);
}

function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i]!;
    if (!Number.isFinite(s)) s = 0;
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

function int16BufferToFloat32(buf: Uint8Array): Float32Array {
  const count = buf.byteLength >> 1;
  const view = new DataView(buf.buffer, buf.byteOffset, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

/**
 * Opus decoder adapter backed by `opusscript` (WASM/asm.js, pure JS). Mirrors Rustlink's
 * `LibOpusDecoder`. It runs inline for local/library playback, or inside the pooled
 * `pipeline-worker.ts` worker thread when the engine enables `pipelineWorker`.
 */
export class OpusScriptDecoder implements AudioDecoder {
  private inner: OpusScriptInstance;
  readonly sampleRate: number;
  readonly channels: number;

  constructor(sampleRate: number, channels: number) {
    const c = toOpusChannels(channels);
    const O = loadOpusScript();
    try {
      this.inner = new O(sampleRate, c, O.Application.AUDIO);
    } catch (err) {
      throw EngineError.codec(`opus decoder init failed: ${String(err)}`);
    }
    this.sampleRate = sampleRate;
    this.channels = channels;
  }

  static newDiscord(): OpusScriptDecoder {
    return new OpusScriptDecoder(SAMPLE_RATE_HZ, CHANNELS);
  }

  decode(input: Uint8Array): PcmFrame {
    let pcm: Buffer;
    try {
      pcm = this.inner.decode(Buffer.from(input.buffer, input.byteOffset, input.byteLength));
    } catch (err) {
      throw EngineError.codec(`opus decode failed: ${String(err)}`);
    }
    const maxLen = MAX_OPUS_SAMPLES_PER_CH * this.channels * 2;
    const bytes = pcm.byteLength > maxLen ? pcm.subarray(0, maxLen) : pcm;
    return new PcmFrame(int16BufferToFloat32(bytes), this.sampleRate, this.channels);
  }

  decodePlc(): PcmFrame {
    const frameSamples = Math.floor((this.sampleRate * FRAME_DURATION_MS) / 1000);
    let pcm: Buffer;
    try {
      pcm = this.inner.decode(new Uint8Array(0));
    } catch (err) {
      throw EngineError.codec(`opus PLC decode failed: ${String(err)}`);
    }
    const needed = frameSamples * this.channels * 2;
    const bytes = pcm.byteLength > needed ? pcm.subarray(0, needed) : pcm;
    return new PcmFrame(int16BufferToFloat32(bytes), this.sampleRate, this.channels);
  }

  reset(): void {
    try {
      this.inner.delete();
    } catch {
      // ignore double delete
    }
    const O = loadOpusScript();
    this.inner = new O(this.sampleRate, this.channels, O.Application.AUDIO);
  }

  /** Releases the underlying WASM instance. */
  dispose(): void {
    try {
      this.inner.delete();
    } catch {
      // ignore
    }
  }
}

/**
 * Opus encoder adapter backed by `opusscript` (48 kHz stereo, `Application::Audio`, 128 kbps).
 * Mirrors Rustlink's `LibOpusEncoder`.
 */
export class OpusScriptEncoder implements AudioEncoder {
  private inner: OpusScriptInstance;
  readonly sampleRate: number;
  readonly channels: number;

  constructor(sampleRate: number, channels: number) {
    const c = toOpusChannels(channels);
    const O = loadOpusScript();
    try {
      this.inner = new O(sampleRate, c, O.Application.AUDIO);
      this.inner.setBitrate(DEFAULT_BITRATE_BPS);
    } catch (err) {
      throw EngineError.codec(`opus encoder init failed: ${String(err)}`);
    }
    this.sampleRate = sampleRate;
    this.channels = channels;
  }

  static newDiscord(): OpusScriptEncoder {
    return new OpusScriptEncoder(SAMPLE_RATE_HZ, CHANNELS);
  }

  encode(input: PcmFrame): OpusFrame {
    if (input.sampleRate !== this.sampleRate || input.channels !== this.channels) {
      throw EngineError.codec(
        `encoder expects ${this.sampleRate}Hz ${this.channels}ch, got ${input.sampleRate}Hz ${input.channels}ch`,
      );
    }
    const frameSize = input.framesPerChannel();
    const pcm16 = floatToInt16(input.samples);
    // opusscript's native `encode(buffer, frameSize)` expects a byte-oriented buffer
    // (Node `Buffer`/`Uint8Array`) whose element count is the PCM byte length; passing an
    // `Int16Array` forwards half the byte length and produces garbled Opus packets.
    const pcmBytes = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
    let encoded: Buffer;
    try {
      encoded = this.inner.encode(pcmBytes, frameSize);
    } catch (err) {
      throw EngineError.codec(`opus encode failed: ${String(err)}`);
    }
    const frames = BigInt(frameSize);
    const durationMs = Number((frames * 1000n) / BigInt(this.sampleRate));
    return opusFrameNew(new Uint8Array(encoded), Math.max(1, durationMs));
  }

  setBitrate(bitrateBps: number): void {
    try {
      this.inner.setBitrate(bitrateBps);
    } catch (err) {
      throw EngineError.codec(`opus set_bitrate failed: ${String(err)}`);
    }
  }

  reset(): void {
    try {
      this.inner.delete();
    } catch {
      // ignore
    }
    const O = loadOpusScript();
    this.inner = new O(this.sampleRate, this.channels, O.Application.AUDIO);
    this.inner.setBitrate(DEFAULT_BITRATE_BPS);
  }

  dispose(): void {
    try {
      this.inner.delete();
    } catch {
      // ignore
    }
  }
}

/** Rustlink-compatible aliases (`LibOpusDecoder` / `LibOpusEncoder`). */
export const LibOpusDecoder = OpusScriptDecoder;
export type LibOpusDecoder = OpusScriptDecoder;
export const LibOpusEncoder = OpusScriptEncoder;
export type LibOpusEncoder = OpusScriptEncoder;

export const opus_packet_samples_48k = opusPacketSamples48k;
export const opus_packet_duration_ms = opusPacketDurationMs;
