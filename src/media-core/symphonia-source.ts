import { CHANNELS, PcmFrame, SAMPLE_RATE_HZ, SAMPLES_PER_CHANNEL } from '../core-types/audio.js';
import { EngineError, errorMessage } from '../core-types/error.js';
import { optionalImport } from '../runtime.js';
import { OpusDemuxerFactory } from './demuxer.js';
import { OpusScriptDecoder } from './opus-codec.js';
import { StreamReader, type MediaStream } from './stream.js';

const OUT_CHUNK_SAMPLES = SAMPLES_PER_CHANNEL * CHANNELS; // 1920 interleaved floats (20ms)
// 1024-frame decode packets mirror Symphonia's PCM packet granularity (keeps streaming
// resampler boundary rounding identical to the Rust implementation).
const SOURCE_CHUNK_FRAMES = 1024;
const ZERO_BOUNDARY = new Float32Array(4);

interface DecodedChunk {
  channelData: Float32Array[];
  sampleRate: number;
}

type StreamDecoder = ((chunk?: Uint8Array) => Promise<DecodedChunk>) & {
  free?: () => void;
};

type StreamDecodeFormat = 'mp3' | 'm4a' | 'aac';

type AudioDecodeFn = ((input: Uint8Array) => Promise<DecodedChunk>) &
  Partial<Record<StreamDecodeFormat, () => Promise<StreamDecoder>>>;

const STREAM_DECODE_CHUNK = 64 * 1024;

interface WavInfo {
  formatTag: number;
  channels: number;
  sampleRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataOffset: number;
  dataLength: number | null;
}

interface DecodedAudio {
  channelData: Float32Array[];
  sampleRate: number;
  totalFrames: number;
}

/**
 * Fallback decoder adapter producing 48 kHz stereo 20 ms `PcmFrame`s.
 *
 * Mirrors Rustlink's `SymphoniaSource`:
 * - WAV (PCM 8/16/24/32-bit and IEEE float 32/64) is decoded natively (no optional dependency).
 * - Ogg/WebM Opus is demuxed natively and decoded via `opusscript` (handles mono Ogg too).
 * - Everything else (MP3, FLAC, AAC/M4A, Vorbis, …) falls back to the optional `audio-decode`
 *   package, with built-in stereo conversion + cubic resampling to 48 kHz.
 */
export class SymphoniaSource {
  private mode: 'wav' | 'opus' | 'stream' | 'decoded' = 'decoded';
  private position = 0;
  private eof = false;
  private readonly outAccum: number[] = [];
  private readonly resampler = new StereoCubicResampler(SAMPLE_RATE_HZ, SAMPLE_RATE_HZ);
  private closed = false;

  // WAV state
  private wav: WavInfo | null = null;
  private wavRemaining: number | null = 0;

  // Opus fallback state
  private demuxer: Awaited<ReturnType<typeof OpusDemuxerFactory.open>> | null = null;
  private opusDecoder: OpusScriptDecoder | null = null;

  // Streaming decode state (MP3 / AAC-ADTS / fMP4 M4A via audio-decode chunked decoders)
  private streamDec: StreamDecoder | null = null;
  private streamFinished = false;
  private streamEmptyChunks = 0;

  // Whole-file fallback state
  private decoded: DecodedAudio | null = null;
  private decodedFrameIndex = 0;

  private constructor(private readonly reader: StreamReader) {}

  /** Opens a media stream and prepares 48 kHz stereo PCM output. */
  static async open(stream: MediaStream, extensionHint?: string | null): Promise<SymphoniaSource> {
    const reader = new StreamReader(stream);
    const src = new SymphoniaSource(reader);

    const head = await reader.readUpTo(12);
    reader.unreadBuffered(head.length);

    // 1. Native WAV decoder.
    if (
      head.length >= 12 &&
      matchesAscii(head, 0, 'RIFF') &&
      matchesAscii(head, 8, 'WAVE')
    ) {
      await src.initWav();
      return src;
    }

    // 2. Native Ogg / WebM Opus container via demuxer + opusscript.
    const isOgg = head.length >= 4 && matchesAscii(head, 0, 'OggS');
    const isEbml =
      head.length >= 4 &&
      head[0] === 0x1a &&
      head[1] === 0x45 &&
      head[2] === 0xdf &&
      head[3] === 0xa3;
    if (isOgg || isEbml) {
      try {
        const hint = extensionHint ?? (isOgg ? 'ogg' : 'webm');
        const demuxer = await OpusDemuxerFactory.openWithReader(reader, hint);
        const channels = 'channelCount' in demuxer ? demuxer.channelCount : 2;
        const decoder = new OpusScriptDecoder(SAMPLE_RATE_HZ, channels === 1 ? 1 : 2);
        src.mode = 'opus';
        src.demuxer = demuxer;
        src.opusDecoder = decoder;
        src.resampler.setInputRate(SAMPLE_RATE_HZ);
        return src;
      } catch (err) {
        // Fall through to the generic whole-file decoder (e.g. Ogg Vorbis) when the stream
        // can be rewound to byte 0; non-seekable streams cannot replay consumed bytes.
        if (!reader.seekable) throw err;
        await reader.seek(0);
        src.resampler.reset();
        src.outAccum.length = 0;
      }
    }

    // Muxed MPEG-TS HLS variants have no audio-only rendition we can decode; fail fast instead of
    // draining the whole stream through the generic fallback.
    if (head.length >= 1 && head[0] === 0x47) {
      throw EngineError.demux(
        'symphonia probe failed: MPEG-TS segments are not supported (HLS variant lacks an audio-only rendition)',
      );
    }

    // 3. Streaming decode for common formats (MP3, fMP4/M4A, ADTS AAC) via the optional
    // `audio-decode` chunked decoders, so playback starts before the whole body is downloaded.
    const streamFormat = detectStreamDecodeFormat(head);
    if (streamFormat !== null) {
      const decode = await optionalImport<AudioDecodeFn>('audio-decode');
      const factory = decode?.[streamFormat];
      if (typeof factory === 'function') {
        try {
          const streamDec = await factory();
          src.mode = 'stream';
          src.streamDec = streamDec;
          src.streamFinished = false;
          return src;
        } catch {
          // Fall through to the whole-file fallback (stream position is untouched: only `head`
          // was buffered and unread).
        }
      }
    }

    // 4. Generic whole-file fallback via the optional `audio-decode` package.
    await src.initDecoded();
    return src;
  }

  /** Position in milliseconds of the next frame to be emitted. */
  positionMs(): number {
    return this.position;
  }

  /** Seeks to `targetMs` and resets internal resampler/chunk buffers. */
  async seekMs(targetMs: number): Promise<number> {
    const target = Math.max(0, Math.trunc(targetMs));
    if (this.mode === 'wav') {
      if (!this.reader.seekable) throw EngineError.demux('symphonia seek failed: stream is not seekable');
      const wav = this.wav!;
      const srcFrame = Math.floor((target * wav.sampleRate) / 1000);
      const maxBytes = wav.dataLength ?? Number.MAX_SAFE_INTEGER;
      const byteOff = Math.min(maxBytes, srcFrame * wav.blockAlign);
      try {
        await this.reader.seek(wav.dataOffset + byteOff);
      } catch (err) {
        throw EngineError.demux(`symphonia seek failed: ${errorMessage(err)}`);
      }
      this.wavRemaining = wav.dataLength === null ? null : Math.max(0, wav.dataLength - byteOff);
      this.resampler.reset();
      this.outAccum.length = 0;
      this.eof = false;
      this.position = target;
      return target;
    }
    if (this.mode === 'opus') {
      let actual: number;
      try {
        actual = await this.demuxer!.seekMs(target);
      } catch (err) {
        throw EngineError.demux(`symphonia seek failed: ${errorMessage(err)}`);
      }
      this.opusDecoder?.reset();
      this.resampler.reset();
      this.outAccum.length = 0;
      this.eof = false;
      this.position = actual;
      return actual;
    }
    if (this.mode === 'stream') {
      throw EngineError.demux('symphonia seek failed: streaming decode mode is not seekable');
    }
    // Whole-file decoded mode.
    const dec = this.decoded!;
    const targetFrame = Math.min(dec.totalFrames, Math.floor((target * dec.sampleRate) / 1000));
    this.decodedFrameIndex = targetFrame;
    this.resampler.reset();
    this.outAccum.length = 0;
    this.eof = targetFrame >= dec.totalFrames;
    this.position = target;
    return target;
  }

  /** Returns the next exact 20 ms (960 samples/ch) 48 kHz stereo `PcmFrame`, or `null` at EOF. */
  async nextFrame(): Promise<PcmFrame | null> {
    for (;;) {
      if (this.outAccum.length >= OUT_CHUNK_SAMPLES) {
        const samples = new Float32Array(OUT_CHUNK_SAMPLES);
        for (let i = 0; i < OUT_CHUNK_SAMPLES; i++) samples[i] = this.outAccum[i]!;
        this.outAccum.splice(0, OUT_CHUNK_SAMPLES);
        this.position += 20;
        return new PcmFrame(samples, SAMPLE_RATE_HZ, CHANNELS);
      }

      if (this.eof) {
        if (this.outAccum.length > 0) {
          const samples = new Float32Array(OUT_CHUNK_SAMPLES);
          for (let i = 0; i < this.outAccum.length && i < OUT_CHUNK_SAMPLES; i++) {
            samples[i] = this.outAccum[i]!;
          }
          this.outAccum.length = 0;
          this.position += 20;
          return new PcmFrame(samples, SAMPLE_RATE_HZ, CHANNELS);
        }
        return null;
      }

      await this.produceMore();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.mode === 'opus' && this.demuxer) {
      try {
        await this.demuxer.close();
      } catch {
        // ignore
      }
      this.demuxer = null;
    } else {
      await this.reader.close();
    }
    if (this.mode === 'stream' && this.streamDec && !this.streamFinished) {
      this.streamFinished = true;
      try {
        this.streamDec.free?.();
      } catch {
        // ignore
      }
    }
    this.streamDec = null;
    this.opusDecoder?.dispose();
    this.opusDecoder = null;
  }

  // --------------------------------------------------------------------------
  // WAV initialization & decoding
  // --------------------------------------------------------------------------

  private async initWav(): Promise<void> {
    const header = await this.reader.readExact(12);
    if (!header) throw EngineError.demux('symphonia probe failed: empty WAV');
    let formatTag = 0;
    let channels = 0;
    let sampleRate = 0;
    let blockAlign = 0;
    let bitsPerSample = 0;
    let dataOffset = 0;
    let dataLength: number | null = null;

    const byteLength = this.reader.byteLength;
    let sawData = false;
    for (;;) {
      const ch = await this.reader.readExact(8);
      if (!ch) break;
      const id = String.fromCharCode(ch[0]!, ch[1]!, ch[2]!, ch[3]!);
      const dv = new DataView(ch.buffer, ch.byteOffset, ch.byteLength);
      const size = dv.getUint32(4, true);
      if (id === 'fmt ') {
        const body = await this.reader.readExact(size);
        if (!body || body.length < 16) throw EngineError.demux('symphonia probe failed: truncated WAV fmt chunk');
        const fv = new DataView(body.buffer, body.byteOffset, body.byteLength);
        formatTag = fv.getUint16(0, true);
        channels = fv.getUint16(2, true);
        sampleRate = fv.getUint32(4, true);
        blockAlign = fv.getUint16(12, true);
        bitsPerSample = fv.getUint16(14, true);
        if (formatTag === 0xfffe && body.length >= 40) {
          // WAVE_FORMAT_EXTENSIBLE: real format tag is the first 2 bytes of SubFormat GUID.
          formatTag = fv.getUint16(24, true);
        }
      } else if (id === 'data') {
        dataOffset = this.reader.position();
        if (size === 0 || size === 0xffffffff) {
          dataLength = byteLength !== null ? Math.max(0, byteLength - dataOffset) : null;
        } else {
          const avail = byteLength !== null ? Math.max(0, byteLength - dataOffset) : null;
          dataLength = avail !== null ? Math.min(size, avail) : size;
        }
        sawData = true;
        break;
      } else {
        await this.reader.skip(size + (size & 1));
      }
    }

    if (!sawData || channels === 0 || sampleRate === 0) {
      throw EngineError.demux('symphonia probe failed: WAV missing fmt/data chunk');
    }
    const isPcm = formatTag === 1;
    const isFloat = formatTag === 3;
    if (!isPcm && !isFloat) {
      throw EngineError.demux(`symphonia probe failed: unsupported WAV format tag ${formatTag}`);
    }
    if (isPcm && ![8, 16, 24, 32].includes(bitsPerSample)) {
      throw EngineError.demux(`symphonia probe failed: unsupported PCM bit depth ${bitsPerSample}`);
    }
    if (isFloat && bitsPerSample !== 32 && bitsPerSample !== 64) {
      throw EngineError.demux(`symphonia probe failed: unsupported float bit depth ${bitsPerSample}`);
    }
    const bytesPerSample = bitsPerSample / 8;
    if (blockAlign === 0) blockAlign = channels * bytesPerSample;

    this.mode = 'wav';
    this.wav = {
      formatTag,
      channels,
      sampleRate,
      blockAlign,
      bitsPerSample,
      dataOffset,
      dataLength,
    };
    this.wavRemaining = dataLength;
    this.resampler.setInputRate(sampleRate);
  }

  private async readAtMost(want: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let total = 0;
    while (total < want) {
      const chunk = await this.reader.readUpTo(want - total);
      if (chunk.length === 0) break;
      parts.push(chunk);
      total += chunk.length;
    }
    if (parts.length === 1) return parts[0]!;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }

  private async produceMore(): Promise<void> {
    if (this.mode === 'wav') return this.produceWav();
    if (this.mode === 'opus') return this.produceOpus();
    if (this.mode === 'stream') return this.produceStreamDecoded();
    return this.produceDecoded();
  }

  private markEof(): void {
    if (this.eof) return;
    this.eof = true;
    this.resampler.flush(this.outAccum);
  }

  private async produceWav(): Promise<void> {
    const wav = this.wav!;
    const remaining = this.wavRemaining;
    if (remaining !== null && remaining < wav.blockAlign) {
      this.wavRemaining = 0;
      this.markEof();
      return;
    }
    let want = SOURCE_CHUNK_FRAMES * wav.blockAlign;
    if (remaining !== null) want = Math.min(want, remaining - (remaining % wav.blockAlign));
    if (want <= 0) {
      this.markEof();
      return;
    }
    const raw = await this.readAtMost(want);
    const usable = raw.length - (raw.length % wav.blockAlign);
    if (usable === 0) {
      this.markEof();
      return;
    }
    if (this.wavRemaining !== null) {
      this.wavRemaining = Math.max(0, this.wavRemaining - usable);
    }
    const interleaved = decodeWavSamples(raw.subarray(0, usable), wav);
    const stereo = convertToStereo(interleaved, wav.channels);
    this.resampler.setInputRate(wav.sampleRate);
    this.resampler.process(stereo, this.outAccum);
    if (this.wavRemaining !== null && this.wavRemaining <= 0) this.markEof();
  }

  // --------------------------------------------------------------------------
  // Opus-in-Ogg/WebM fallback (40ms/60ms packets are decoded to 48k PCM)
  // --------------------------------------------------------------------------

  private async produceOpus(): Promise<void> {
    const frame = await this.demuxer!.nextFrame();
    if (!frame) {
      this.markEof();
      return;
    }
    const pcm = this.opusDecoder!.decode(frame.data);
    const stereo = convertToStereo(pcm.samples, pcm.channels);
    this.resampler.setInputRate(pcm.sampleRate);
    this.resampler.process(stereo, this.outAccum);
  }

  // --------------------------------------------------------------------------
  // Streaming decode (MP3 / AAC-ADTS / fMP4 M4A via audio-decode chunked decoders)
  // --------------------------------------------------------------------------

  private async produceStreamDecoded(): Promise<void> {
    const dec = this.streamDec!;
    if (this.streamFinished) {
      this.markEof();
      return;
    }
    const chunk = await this.reader.readUpTo(STREAM_DECODE_CHUNK);
    let result: DecodedChunk;
    try {
      if (chunk.length === 0) {
        this.streamFinished = true;
        result = await dec();
      } else {
        result = await dec(chunk);
      }
    } catch (err) {
      this.streamFinished = true;
      throw EngineError.demux(`symphonia decode failed: ${errorMessage(err)}`);
    }
    const produced = this.ingestDecodedChunk(result);
    if (produced) {
      this.streamEmptyChunks = 0;
    } else if (chunk.length > 0) {
      this.streamEmptyChunks += 1;
      if (this.streamEmptyChunks > 16) {
        this.streamFinished = true;
        throw EngineError.demux('symphonia probe failed: decoder produced no audio');
      }
    }
    if (this.streamFinished || chunk.length === 0) {
      this.streamFinished = true;
      this.markEof();
    }
  }

  /** Feeds decoded channel data into the resampler; returns true when audio frames were produced. */
  private ingestDecodedChunk(result: DecodedChunk | null | undefined): boolean {
    if (!result || !result.sampleRate || !Array.isArray(result.channelData)) return false;
    const channelData = result.channelData;
    const frames = channelData[0]?.length ?? 0;
    if (frames <= 0 || channelData.length === 0) return false;
    const nCh = channelData.length;
    const interleaved = new Float32Array(frames * nCh);
    for (let ch = 0; ch < nCh; ch++) {
      const src = channelData[ch]!;
      const n = Math.min(frames, src.length);
      for (let i = 0; i < n; i++) interleaved[i * nCh + ch] = src[i]!;
    }
    const stereo = convertToStereo(interleaved, nCh);
    this.resampler.setInputRate(result.sampleRate);
    this.resampler.process(stereo, this.outAccum);
    return true;
  }

  // --------------------------------------------------------------------------
  // Whole-file fallback via optional `audio-decode`
  // --------------------------------------------------------------------------

  private async initDecoded(): Promise<void> {
    // Drain everything already buffered in the reader, then the rest of the stream.
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const chunk = await this.reader.readUpTo(64 * 1024);
      if (chunk.length === 0) break;
      parts.push(chunk);
      total += chunk.length;
    }
    const all = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      all.set(p, off);
      off += p.length;
    }
    const decode = await optionalImport<AudioDecodeFn>('audio-decode');
    if (!decode) {
      throw EngineError.demux(
        'symphonia probe failed: unsupported format (install optional dependency "audio-decode")',
      );
    }
    let result: { channelData: Float32Array[]; sampleRate: number };
    try {
      result = await decode(all);
    } catch (err) {
      throw EngineError.demux(`symphonia probe failed: ${errorMessage(err)}`);
    }
    const channelData = result.channelData ?? [];
    if (channelData.length === 0 || !result.sampleRate) {
      throw EngineError.demux('symphonia probe failed: decoder returned no audio');
    }
    const totalFrames = channelData[0]!.length;
    this.decoded = {
      channelData,
      sampleRate: result.sampleRate,
      totalFrames,
    };
    this.decodedFrameIndex = 0;
    this.resampler.setInputRate(result.sampleRate);
    this.mode = 'decoded';
  }

  private async produceDecoded(): Promise<void> {
    const dec = this.decoded!;
    if (this.decodedFrameIndex >= dec.totalFrames) {
      this.markEof();
      return;
    }
    const frames = Math.min(SOURCE_CHUNK_FRAMES, dec.totalFrames - this.decodedFrameIndex);
    const nCh = dec.channelData.length;
    const interleaved = new Float32Array(frames * nCh);
    const start = this.decodedFrameIndex;
    for (let ch = 0; ch < nCh; ch++) {
      const src = dec.channelData[ch]!;
      for (let i = 0; i < frames; i++) interleaved[i * nCh + ch] = src[start + i]!;
    }
    this.decodedFrameIndex += frames;
    const stereo = convertToStereo(interleaved, nCh);
    this.resampler.setInputRate(dec.sampleRate);
    this.resampler.process(stereo, this.outAccum);
    if (this.decodedFrameIndex >= dec.totalFrames) this.markEof();
  }
}

function decodeWavSamples(raw: Uint8Array, wav: WavInfo): Float32Array {
  const bytesPerSample = wav.bitsPerSample / 8;
  const sampleCount = Math.floor(raw.length / bytesPerSample);
  const out = new Float32Array(sampleCount);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (wav.formatTag === 3) {
    if (wav.bitsPerSample === 32) {
      for (let i = 0; i < sampleCount; i++) out[i] = dv.getFloat32(i * 4, true);
    } else {
      for (let i = 0; i < sampleCount; i++) out[i] = dv.getFloat64(i * 8, true);
    }
    return out;
  }
  switch (wav.bitsPerSample) {
    case 8:
      for (let i = 0; i < sampleCount; i++) out[i] = (raw[i]! - 128) / 128;
      break;
    case 16:
      for (let i = 0; i < sampleCount; i++) out[i] = dv.getInt16(i * 2, true) / 32768;
      break;
    case 24:
      for (let i = 0; i < sampleCount; i++) {
        const o = i * 3;
        let v = raw[o]! | (raw[o + 1]! << 8) | (raw[o + 2]! << 16);
        if (v & 0x800000) v |= ~0xffffff;
        out[i] = v / 8388608;
      }
      break;
    case 32:
      for (let i = 0; i < sampleCount; i++) out[i] = dv.getInt32(i * 4, true) / 2147483648;
      break;
    default:
      break;
  }
  return out;
}

/** Folds arbitrary channel layouts to interleaved stereo (mirrors Rustlink's `convert_to_stereo`). */
export function convertToStereo(interleaved: Float32Array, srcChannels: number): Float32Array {
  if (srcChannels === 2) return interleaved;
  if (srcChannels === 1) {
    const out = new Float32Array(interleaved.length * 2);
    for (let i = 0; i < interleaved.length; i++) {
      const m = interleaved[i]!;
      out[i * 2] = m;
      out[i * 2 + 1] = m;
    }
    return out;
  }
  const frames = Math.floor(interleaved.length / srcChannels);
  const out = new Float32Array(frames * 2);
  for (let f = 0; f < frames; f++) {
    const base = f * srcChannels;
    let l = interleaved[base]!;
    let r = interleaved[base + 1]!;
    if (srcChannels >= 3) {
      const c = interleaved[base + 2]! * 0.70710677;
      l += c;
      r += c;
    }
    if (srcChannels >= 6) {
      l += interleaved[base + 4]! * 0.5;
      r += interleaved[base + 5]! * 0.5;
    }
    out[f * 2] = l < -1 ? -1 : l > 1 ? 1 : l;
    out[f * 2 + 1] = r < -1 ? -1 : r > 1 ? 1 : r;
  }
  return out;
}

/** Streaming stereo Catmull-Rom cubic resampler (`srcRate -> dstRate`). */
export class StereoCubicResampler {
  private srcRate: number;
  private readonly dstRate: number;
  private buf: number[] = [0, 0]; // 1 frame zero history for idx - 1
  private pos = 1.0;

  constructor(srcRate: number, dstRate: number) {
    this.srcRate = Math.max(1, srcRate);
    this.dstRate = Math.max(1, dstRate);
  }

  setInputRate(srcRate: number): void {
    const r = Math.max(1, srcRate);
    if (r !== this.srcRate) this.srcRate = r;
  }

  reset(): void {
    this.buf = [0, 0];
    this.pos = 1.0;
  }

  process(stereoIn: Float32Array | number[], out: number[]): void {
    if (this.srcRate === this.dstRate && this.buf.length <= 2) {
      for (let i = 0; i < stereoIn.length; i++) out.push(stereoIn[i]!);
      return;
    }
    const buf = this.buf;
    for (let i = 0; i < stereoIn.length; i++) buf.push(stereoIn[i]!);
    const step = this.srcRate / this.dstRate;
    const availFrames = Math.floor(buf.length / 2);

    while (Math.floor(this.pos) + 2 < availFrames) {
      const idx = Math.floor(this.pos);
      const t = this.pos - idx;
      for (let ch = 0; ch < 2; ch++) {
        const y0 = buf[(idx - 1) * 2 + ch]!;
        const y1 = buf[idx * 2 + ch]!;
        const y2 = buf[(idx + 1) * 2 + ch]!;
        const y3 = buf[(idx + 2) * 2 + ch]!;

        const a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
        const a1 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
        const a2 = -0.5 * y0 + 0.5 * y2;
        const a3 = y1;
        out.push(((a0 * t + a1) * t + a2) * t + a3);
      }
      this.pos += step;
    }

    const drainFrames = Math.max(0, Math.floor(this.pos) - 1);
    if (drainFrames > 0) {
      buf.splice(0, drainFrames * 2);
      this.pos -= drainFrames;
    }
  }

  flush(out: number[]): void {
    if (this.srcRate === this.dstRate && this.buf.length <= 2) {
      this.reset();
      return;
    }
    this.process(ZERO_BOUNDARY, out);
    this.reset();
  }
}

function matchesAscii(buf: Uint8Array, offset: number, text: string): boolean {
  if (buf.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (buf[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function detectStreamDecodeFormat(head: Uint8Array): StreamDecodeFormat | null {
  if (head.length >= 3 && matchesAscii(head, 0, 'ID3')) return 'mp3';
  if (head.length >= 8 && matchesAscii(head, 4, 'ftyp')) return 'm4a';
  if (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) {
    // ADTS AAC has layer bits 00; MPEG audio (MP1/2/3) has layer bits 01..11.
    const layer = (head[1]! >> 1) & 0x03;
    return layer === 0 ? 'aac' : 'mp3';
  }
  return null;
}
