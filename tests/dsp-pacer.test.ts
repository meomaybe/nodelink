import dgram from 'node:dgram';
import { describe, expect, it } from 'vitest';
import {
  CHANNELS,
  FRAME_DURATION_MS,
  OPUS_SILENCE_BYTES,
  PcmFrame,
  SAMPLE_RATE_HZ,
  SAMPLES_PER_CHANNEL,
  defaultFilterState,
  opusFrameNew,
  type FilterState,
  type OpusFrame,
} from '../src/core-types/index.js';
import {
  AudioPacer,
  AudioPacerHandle,
  EncryptionMode,
  NoopDaveEncryptor,
  RTP_HEADER_SIZE,
  VoiceCipher,
  bufferedAfterPush,
  decryptRtpPacket,
  hchacha20,
  rtpHeaderNew,
  rtpHeaderParse,
  rtpHeaderToBytes,
  type DaveEncryptor,
  type PacerConfig,
} from '../src/audio-pacer/index.js';
import { DspChain } from '../src/dsp-filters/index.js';
import { RingBuffer, RingProducer } from '../src/audio-pacer/ring.js';

// ---------------------------------------------------------------------------
// DSP helpers
// ---------------------------------------------------------------------------

function sineFrame(freqHz: number, amp: number, startSample = 0): PcmFrame {
  const samples = new Float32Array(SAMPLES_PER_CHANNEL * CHANNELS);
  for (let i = 0; i < SAMPLES_PER_CHANNEL; i++) {
    const t = (startSample + i) / SAMPLE_RATE_HZ;
    const v = amp * Math.sin(2 * Math.PI * freqHz * t);
    samples[i * 2] = v;
    samples[i * 2 + 1] = v;
  }
  return new PcmFrame(samples, SAMPLE_RATE_HZ, CHANNELS);
}

function rms(samples: Float32Array): number {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) sumSq += samples[i]! * samples[i]!;
  return Math.sqrt(sumSq / samples.length);
}

function countZeroCrossings(samples: Float32Array, channel: number): number {
  let prev = samples[channel]!;
  let count = 0;
  for (let i = 1; i < samples.length / CHANNELS; i++) {
    const cur = samples[i * CHANNELS + channel]!;
    if ((prev < 0 && cur >= 0) || (prev >= 0 && cur < 0)) count++;
    prev = cur;
  }
  return count;
}

function concatSamples(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// DSP tests (port of crates/dsp-filters/src/lib.rs tests)
// ---------------------------------------------------------------------------

describe('DspChain (dsp-filters)', () => {
  it('neutral_chain_is_transparent', () => {
    const chain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    chain.updateFilters(defaultFilterState());

    const input = sineFrame(440, 0.5, 0);
    const out = chain.process(input);
    expect(out).toHaveLength(1);
    expect(out[0]!.framesPerChannel()).toBe(SAMPLES_PER_CHANNEL);
    for (let i = 0; i < input.samples.length; i++) {
      expect(Math.abs(input.samples[i]! - out[0]!.samples[i]!)).toBeLessThan(1e-6);
    }
    expect(chain.flush()).toHaveLength(0);
  });

  it('eq_boost_and_cut_affect_target_band', () => {
    const chain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    const state = defaultFilterState();
    // Band 8 is 1000 Hz. Boost +1.0 (+15 dB).
    state.equalizer[8] = 1.0;
    chain.updateFilters(state);

    let boostedRms = 0;
    for (let f = 0; f < 5; f++) {
      const out = chain.process(sineFrame(1000, 0.1, f * SAMPLES_PER_CHANNEL));
      boostedRms = rms(out[0]!.samples);
    }
    const baseRms = rms(sineFrame(1000, 0.1, 0).samples);
    expect(boostedRms).toBeGreaterThan(baseRms * 3.0);

    // Cut -0.25 (-12 dB).
    chain.reset();
    state.equalizer[8] = -0.25;
    chain.updateFilters(state);

    let cutRms = 0;
    for (let f = 0; f < 5; f++) {
      const out = chain.process(sineFrame(1000, 0.5, f * SAMPLES_PER_CHANNEL));
      cutRms = rms(out[0]!.samples);
    }
    const highBaseRms = rms(sineFrame(1000, 0.5, 0).samples);
    expect(cutRms).toBeLessThan(highBaseRms * 0.4);
  });

  it('timescale_speed_and_pitch_behave_independently', () => {
    // 1. Speed 2.0, pitch 1.0: roughly half output duration, pitch preserved.
    const chain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    const state: FilterState = {
      ...defaultFilterState(),
      timescale: { speed: 2.0, pitch: 1.0, rate: 1.0 },
    };
    chain.updateFilters(state);

    const outChunks: Float32Array[] = [];
    for (let f = 0; f < 20; f++) {
      for (const frame of chain.process(sineFrame(440, 0.5, f * SAMPLES_PER_CHANNEL))) {
        expect(frame.framesPerChannel()).toBe(SAMPLES_PER_CHANNEL);
        outChunks.push(frame.samples);
      }
    }
    for (const frame of chain.flush()) {
      expect(frame.framesPerChannel()).toBe(SAMPLES_PER_CHANNEL);
      outChunks.push(frame.samples);
    }
    const outSamples = concatSamples(outChunks);
    const outFrames = outSamples.length / (SAMPLES_PER_CHANNEL * CHANNELS);
    expect(outFrames).toBeGreaterThanOrEqual(8);
    expect(outFrames).toBeLessThanOrEqual(12);

    // Verify 440 Hz pitch preserved in middle segment (frames 2..5, stereo interleaved).
    const mid = outSamples.subarray(2 * 1920, 6 * 1920);
    const zc = countZeroCrossings(mid, 0);
    expect(zc).toBeGreaterThanOrEqual(62);
    expect(zc).toBeLessThanOrEqual(78);

    // 2. Pitch 2.0, speed 1.0: same duration (~20 frames), doubled frequency (880 Hz).
    const pitchChain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    pitchChain.updateFilters({
      ...defaultFilterState(),
      timescale: { speed: 1.0, pitch: 2.0, rate: 1.0 },
    });
    const pitchChunks: Float32Array[] = [];
    for (let f = 0; f < 20; f++) {
      for (const frame of pitchChain.process(sineFrame(440, 0.5, f * SAMPLES_PER_CHANNEL))) {
        pitchChunks.push(frame.samples);
      }
    }
    for (const frame of pitchChain.flush()) pitchChunks.push(frame.samples);
    const pitchSamples = concatSamples(pitchChunks);
    const pitchFrames = pitchSamples.length / (SAMPLES_PER_CHANNEL * CHANNELS);
    expect(pitchFrames).toBeGreaterThanOrEqual(18);
    expect(pitchFrames).toBeLessThanOrEqual(22);
    const midP = pitchSamples.subarray(4 * 1920, 8 * 1920);
    const zcP = countZeroCrossings(midP, 0);
    expect(zcP).toBeGreaterThanOrEqual(126);
    expect(zcP).toBeLessThanOrEqual(156);
  });

  it('rotation_8d_pans_left_and_right', () => {
    const chain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    chain.updateFilters({ ...defaultFilterState(), rotationHz: 1.0 });

    let maxLOverR = 0;
    let maxROverL = 0;
    for (let f = 0; f < 50; f++) {
      const out = chain.process(sineFrame(300, 0.5, f * SAMPLES_PER_CHANNEL));
      let lEnergy = 0;
      let rEnergy = 0;
      const s = out[0]!.samples;
      for (let i = 0; i < s.length; i += 2) {
        lEnergy += s[i]! * s[i]!;
        rEnergy += s[i + 1]! * s[i + 1]!;
      }
      if (rEnergy > 1e-6) maxLOverR = Math.max(maxLOverR, lEnergy / rEnergy);
      if (lEnergy > 1e-6) maxROverL = Math.max(maxROverL, rEnergy / lEnergy);
    }
    expect(maxLOverR).toBeGreaterThan(10);
    expect(maxROverL).toBeGreaterThan(10);
  });

  it('karaoke_attenuates_centered_band_and_preserves_side', () => {
    const chain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    chain.updateFilters({
      ...defaultFilterState(),
      karaoke: { level: 1.0, monoLevel: 1.0, filterBand: 500.0, filterWidth: 200.0 },
    });

    let centeredOutRms = 0;
    for (let f = 0; f < 8; f++) {
      const out = chain.process(sineFrame(500, 0.5, f * SAMPLES_PER_CHANNEL));
      centeredOutRms = rms(out[0]!.samples);
    }
    expect(centeredOutRms).toBeLessThan(0.1);

    chain.reset();
    const side = sineFrame(500, 0.5, 0);
    for (let i = 0; i < side.samples.length; i += 2) {
      side.samples[i + 1] = -side.samples[i]!;
    }
    const sideInRms = rms(side.samples);
    const sideOut = chain.process(side);
    const sideOutRms = rms(sideOut[0]!.samples);
    expect(Math.abs(sideInRms - sideOutRms)).toBeLessThan(1e-4);
  });

  it('tremolo_and_vibrato_modulate_signal', () => {
    const chain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    chain.updateFilters({
      ...defaultFilterState(),
      tremolo: { frequency: 5.0, depth: 0.9 },
    });

    let minRms = Number.POSITIVE_INFINITY;
    let maxRms = 0;
    for (let f = 0; f < 10; f++) {
      const out = chain.process(sineFrame(440, 0.5, f * SAMPLES_PER_CHANNEL));
      const r = rms(out[0]!.samples);
      minRms = Math.min(minRms, r);
      maxRms = Math.max(maxRms, r);
    }
    expect(maxRms).toBeGreaterThan(minRms * 2.0);

    const vibChain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    vibChain.updateFilters({
      ...defaultFilterState(),
      vibrato: { frequency: 6.0, depth: 0.8 },
    });
    const input = sineFrame(440, 0.5, 0);
    const inputCopy = new Float32Array(input.samples);
    const vibOut = vibChain.process(input);
    expect(vibOut).toHaveLength(1);
    for (const s of vibOut[0]!.samples) {
      expect(Number.isFinite(s)).toBe(true);
      expect(Math.abs(s)).toBeLessThanOrEqual(1.0);
    }
    // Output differs from input.
    let differs = false;
    for (let i = 0; i < inputCopy.length; i++) {
      if (Math.abs(inputCopy[i]! - vibOut[0]!.samples[i]!) > 1e-7) {
        differs = true;
        break;
      }
    }
    expect(differs).toBe(true);
  });

  it('low_pass_attenuates_high_frequencies', () => {
    const chain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    chain.updateFilters({ ...defaultFilterState(), lowPass: { smoothing: 30.0 } });

    let highRms = 0;
    for (let f = 0; f < 5; f++) {
      const out = chain.process(sineFrame(8000, 0.5, f * SAMPLES_PER_CHANNEL));
      highRms = rms(out[0]!.samples);
    }
    const baseRms = rms(sineFrame(8000, 0.5, 0).samples);
    expect(highRms).toBeLessThan(baseRms * 0.2);
  });

  it('distortion_channel_mix_and_soft_limiter', () => {
    const chain = new DspChain(SAMPLE_RATE_HZ, CHANNELS);
    chain.updateFilters({
      ...defaultFilterState(),
      distortion: {
        sinOffset: 0,
        sinScale: 1,
        cosOffset: 0,
        cosScale: 1,
        tanOffset: 0,
        tanScale: 1,
        offset: 0,
        scale: 1,
      },
      channelMix: { leftToLeft: 0, leftToRight: 1, rightToLeft: 0, rightToRight: 0 },
      volume: 5.0,
    });

    const input = PcmFrame.silence(SAMPLE_RATE_HZ, CHANNELS, FRAME_DURATION_MS);
    for (let i = 0; i < SAMPLES_PER_CHANNEL; i++) {
      input.samples[i * 2] = Math.sin(i * 0.05);
      input.samples[i * 2 + 1] = 0.0;
    }
    const out = chain.process(input);
    expect(out).toHaveLength(1);
    const s = out[0]!.samples;
    for (let i = 0; i < s.length; i += 2) {
      expect(Math.abs(s[i]!)).toBeLessThan(1e-6);
      expect(Number.isFinite(s[i + 1]!)).toBe(true);
      expect(Math.abs(s[i + 1]!)).toBeLessThanOrEqual(1.0);
    }
  });
});

// ---------------------------------------------------------------------------
// Crypto tests (port of crates/audio-pacer/src/crypto.rs tests)
// ---------------------------------------------------------------------------

describe('audio-pacer crypto', () => {
  it('mode_selection_prefers_xchacha20_then_aes256', () => {
    const both = [
      'xsalsa20_poly1305',
      'aead_aes256_gcm_rtpsize',
      'aead_xchacha20_poly1305_rtpsize',
    ];
    expect(EncryptionMode.selectPreferred(both)).toBe('aead_xchacha20_poly1305_rtpsize');
    expect(EncryptionMode.selectPreferred(['aead_aes256_gcm_rtpsize'])).toBe(
      'aead_aes256_gcm_rtpsize',
    );
    expect(EncryptionMode.selectPreferred(['xsalsa20_poly1305'])).toBeNull();
    expect(() => EncryptionMode.parse('xsalsa20_poly1305')).toThrow(
      'voice crypto error: unsupported Discord voice encryption mode: xsalsa20_poly1305',
    );
    expect(EncryptionMode.parse('aead_aes256_gcm_rtpsize')).toBe('aead_aes256_gcm_rtpsize');
  });

  it('hchacha20 matches the RFC draft test vector', () => {
    // draft-irtf-cfrg-xchacha section 2.2.1 test vector
    const key = Uint8Array.from(
      Array.from({ length: 32 }, (_, i) => i),
    );
    const nonce = Uint8Array.from([
      0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x4a, 0x00, 0x00, 0x00, 0x00, 0x31, 0x41, 0x59,
      0x27,
    ]);
    const out = hchacha20(key, nonce);
    const expected = [
      0x82, 0x41, 0x3b, 0x42, 0x27, 0xb2, 0x7b, 0xfe, 0xd3, 0x0e, 0x42, 0x50, 0x8a, 0x87, 0x7d,
      0x73, 0xa0, 0xf9, 0xe4, 0xd5, 0x8a, 0x74, 0xa8, 0x53, 0xc1, 0x2e, 0xc4, 0x13, 0x26, 0xd3,
      0xec, 0xdc,
    ];
    expect(Array.from(out)).toEqual(expected);
  });

  it('rtp_header_encoding_and_parsing', () => {
    const hdr = rtpHeaderNew(0x1234, 0xabcdef01, 0xdeadbeef);
    const bytes = rtpHeaderToBytes(hdr);
    expect(bytes).toHaveLength(RTP_HEADER_SIZE);
    expect(bytes[0]).toBe(0x80);
    expect(bytes[1]).toBe(0x78);
    expect(Array.from(bytes.subarray(2, 4))).toEqual([0x12, 0x34]);
    expect(Array.from(bytes.subarray(4, 8))).toEqual([0xab, 0xcd, 0xef, 0x01]);
    expect(Array.from(bytes.subarray(8, 12))).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(rtpHeaderParse(bytes)).toEqual(hdr);
    expect(() => rtpHeaderParse(new Uint8Array([0x80, 0x78]))).toThrow(/RTP packet too short/);
    const bad = Uint8Array.from(bytes);
    bad[0] = 0x00;
    expect(() => rtpHeaderParse(bad)).toThrow(/unexpected RTP header prefix/);
  });

  it('xchacha20_poly1305_rtpsize_encrypt_decrypt_roundtrip', () => {
    const key = new Uint8Array(32).fill(0x42);
    const ssrc = 0x11223344;
    const cipher = new VoiceCipher('aead_xchacha20_poly1305_rtpsize', key, ssrc);
    const payloads = [OPUS_SILENCE_BYTES, Buffer.from('opus-frame-one'), Buffer.from('opus-frame-two-extra')];
    for (let idx = 0; idx < payloads.length; idx++) {
      const payload = payloads[idx]!;
      const pkt = cipher.encryptPacket(payload);
      expect(pkt.length).toBe(RTP_HEADER_SIZE + payload.length + 16 + 4);
      const suffix =
        ((pkt[pkt.length - 4]! << 24) |
          (pkt[pkt.length - 3]! << 16) |
          (pkt[pkt.length - 2]! << 8) |
          pkt[pkt.length - 1]!) >>>
        0;
      expect(suffix).toBe(idx);
      const { header, payload: decrypted } = decryptRtpPacket(
        pkt,
        key,
        'aead_xchacha20_poly1305_rtpsize',
      );
      expect(header.ssrc).toBe(ssrc);
      expect(header.sequence).toBe(idx);
      expect(header.timestamp).toBe(idx * 960);
      expect(Array.from(decrypted)).toEqual(Array.from(payload));
    }
  });

  it('aes256_gcm_rtpsize_encrypt_decrypt_roundtrip', () => {
    const key = new Uint8Array(32).fill(0x99);
    const ssrc = 0x55667788;
    const cipher = new VoiceCipher('aead_aes256_gcm_rtpsize', key, ssrc);
    for (let idx = 0; idx < 3; idx++) {
      const payload = Buffer.from(`aes-opus-packet-${idx}`);
      const pkt = cipher.encryptPacket(payload);
      const suffix =
        ((pkt[pkt.length - 4]! << 24) |
          (pkt[pkt.length - 3]! << 16) |
          (pkt[pkt.length - 2]! << 8) |
          pkt[pkt.length - 1]!) >>>
        0;
      expect(suffix).toBe(idx);
      const { header, payload: decrypted } = decryptRtpPacket(
        pkt,
        key,
        'aead_aes256_gcm_rtpsize',
      );
      expect(header.ssrc).toBe(ssrc);
      expect(header.sequence).toBe(idx);
      expect(header.timestamp).toBe(idx * 960);
      expect(Buffer.from(decrypted).toString()).toBe(payload.toString());
    }
  });

  it('aead_detects_header_and_ciphertext_tampering', () => {
    const key = new Uint8Array(32).fill(0x7a);
    const cipher = new VoiceCipher('aead_xchacha20_poly1305_rtpsize', key, 999);
    const pkt = cipher.encryptPacket(Buffer.from('hello-opus'));

    const badAad = Uint8Array.from(pkt);
    badAad[5] = badAad[5]! ^ 0x01;
    expect(() =>
      decryptRtpPacket(badAad, key, 'aead_xchacha20_poly1305_rtpsize'),
    ).toThrow(/XChaCha20-Poly1305 decrypt failed/);

    const badCt = Uint8Array.from(pkt);
    badCt[RTP_HEADER_SIZE] = badCt[RTP_HEADER_SIZE]! ^ 0xff;
    expect(() =>
      decryptRtpPacket(badCt, key, 'aead_xchacha20_poly1305_rtpsize'),
    ).toThrow(/XChaCha20-Poly1305 decrypt failed/);

    const badNonce = Uint8Array.from(pkt);
    badNonce[badNonce.length - 1] = badNonce[badNonce.length - 1]! ^ 0x01;
    expect(() =>
      decryptRtpPacket(badNonce, key, 'aead_xchacha20_poly1305_rtpsize'),
    ).toThrow(/XChaCha20-Poly1305 decrypt failed/);

    // AES-GCM tampering also fails and reports the AES label.
    const aesKey = new Uint8Array(32).fill(0x11);
    const aesCipher = new VoiceCipher('aead_aes256_gcm_rtpsize', aesKey, 7);
    const aesPkt = aesCipher.encryptPacket(Buffer.from('hello'));
    aesPkt[RTP_HEADER_SIZE] = aesPkt[RTP_HEADER_SIZE]! ^ 0xff;
    expect(() => decryptRtpPacket(aesPkt, aesKey, 'aead_aes256_gcm_rtpsize')).toThrow(
      /AES-256-GCM decrypt failed/,
    );
  });

  it('noop_dave_encryptor_passes_bytes_unchanged', () => {
    const dave = new NoopDaveEncryptor();
    expect(dave.isActive()).toBe(false);
    const input = Buffer.from('raw-opus');
    expect(Buffer.from(dave.encryptFrame(input)).toString()).toBe('raw-opus');
  });

  it('rejects short key / short packets with EngineError.crypto messages', () => {
    expect(() => new VoiceCipher('aead_xchacha20_poly1305_rtpsize', new Uint8Array(31), 1)).toThrow(
      'voice crypto error: voice secret key must be 32 bytes',
    );
    expect(() =>
      decryptRtpPacket(new Uint8Array(10), new Uint8Array(32), 'aead_xchacha20_poly1305_rtpsize'),
    ).toThrow('voice crypto error: encrypted RTP packet too short: 10 bytes (minimum 32)');
  });
});

// ---------------------------------------------------------------------------
// Ring & Pacer tests (port of crates/audio-pacer/src/pacer.rs tests)
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(predicate: () => boolean, timeoutMs = 2000, stepMs = 5): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`pollUntil timed out after ${timeoutMs}ms`);
    await sleep(stepMs);
  }
}

interface RxSocket {
  socket: dgram.Socket;
  port: number;
}

async function bindRx(): Promise<RxSocket> {
  const socket = dgram.createSocket('udp4');
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => resolve());
  });
  const addr = socket.address();
  return { socket, port: addr.port };
}

function u32be(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>>
    0
  );
}

function makeConfig(
  rxPort: number,
  ssrc: number,
  keyFill: number,
  mode: 'aead_xchacha20_poly1305_rtpsize' | 'aead_aes256_gcm_rtpsize',
  extra: Partial<PacerConfig> = {},
): PacerConfig {
  return {
    remoteAddr: { address: '127.0.0.1', port: rxPort },
    ssrc,
    secretKey: new Uint8Array(32).fill(keyFill),
    encryptionMode: mode,
    ...extra,
  };
}

describe('audio-pacer ring & pacer', () => {
  it('buffered_after_push_counts_occupied_slots_plus_new_frame', () => {
    // Empty ring (all 256 slots free) -> 1 buffered frame, not 257.
    expect(bufferedAfterPush(256, 256)).toBe(1);
    // 250 free slots = 6 buffered before push -> 7 after push.
    expect(bufferedAfterPush(256, 250)).toBe(7);
    // Full ring (0 free) stays clamped at capacity.
    expect(bufferedAfterPush(256, 0)).toBe(256);
    // Defensive clamping for out-of-range inputs.
    expect(bufferedAfterPush(256, 999)).toBe(1);
    expect(bufferedAfterPush(256, -5)).toBe(256);
  });

  it('RingBuffer/RingProducer enforce capacity and slot accounting', () => {
    const ring = new RingBuffer<number>(3);
    expect(ring.capacity).toBe(3);
    const counts: number[] = [];
    const producer = new RingProducer<number>(ring, (n) => counts.push(n));
    expect(producer.slots()).toBe(3);
    producer.push(1);
    producer.push(2);
    expect(producer.slots()).toBe(1);
    expect(counts).toEqual([1, 2]);
    ring.push(3);
    expect(ring.isFull()).toBe(true);
    expect(() => producer.push(4)).toThrow('audio pacer error: audio pacer ring buffer is full');
    expect(ring.pop()).toBe(1);
    expect(ring.len).toBe(2);
    expect(ring.pop()).toBe(2);
    expect(ring.pop()).toBe(3);
    expect(ring.pop()).toBeUndefined();
    ring.push(10);
    ring.push(11);
    expect(ring.clear()).toBe(2);
    expect(ring.isEmpty()).toBe(true);

    producer.detach();
    expect(producer.isAttached()).toBe(false);
    expect(() => producer.push(5)).toThrow('audio pacer error: audio pacer producer has been returned');
    expect(() => new RingBuffer<number>(0)).toThrow('audio pacer error: ring_capacity must be greater than zero');
  });

  it('takeProducer keeps producer pushable for handoff and replaceProducer restores it', async () => {
    const rx = await bindRx();
    const pacer = AudioPacer.spawnWithNewSocket(makeConfig(rx.port, 1, 0x22, 'aead_xchacha20_poly1305_rtpsize'));
    pacer.setPaused(true);
    try {
      const producer = pacer.takeProducer();
      expect(producer).not.toBeNull();
      expect(pacer.takeProducer()).toBeNull();
      expect(() => pacer.pushFrame(opusFrameNew(new Uint8Array([1])))).toThrow(
        'invalid state: audio pacer producer has already been taken',
      );
      // Handed-off producer must still accept pushes (regression for the detach bug).
      producer!.push(opusFrameNew(new Uint8Array([1, 2, 3])));
      expect(pacer.bufferedFrames()).toBe(1);
      expect(pacer.replaceProducer(producer!)).toBe(true);
      expect(pacer.replaceProducer(producer!)).toBe(false);
      pacer.pushFrame(opusFrameNew(new Uint8Array([4, 5, 6])));
      expect(pacer.bufferedFrames()).toBe(2);
      pacer.flush();
      await pollUntil(() => pacer.bufferedFrames() === 0, 1000);
      expect(pacer.stats().packetsSent).toBe(0);
    } finally {
      pacer.stop();
      rx.socket.close();
    }
  });

  it('rejects invalid ring capacities and handles speaking callback errors', () => {
    expect(() =>
      AudioPacer.spawnWithNewSocket({
        ...makeConfig(9, 1, 1, 'aead_xchacha20_poly1305_rtpsize'),
        ringCapacity: 0,
      }),
    ).toThrow('audio pacer error: ring_capacity must be greater than zero');
  });

  it('udp_loopback_pacer_sends_encrypted_frames_and_five_trailing_silence_frames', async () => {
    const rx = await bindRx();
    const received: Array<{ raw: Uint8Array }> = [];
    rx.socket.on('message', (msg) => {
      received.push({ raw: new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength) });
    });

    const speakingEvents: boolean[] = [];
    const key = new Uint8Array(32).fill(0x3c);
    const ssrc = 0x10203040;
    const pacer: AudioPacerHandle = AudioPacer.spawnWithNewSocket(
      makeConfig(rx.port, ssrc, 0x3c, 'aead_xchacha20_poly1305_rtpsize', {
        onSpeakingChange: (s) => speakingEvents.push(s),
      }),
    );
    try {
      const producer = pacer.takeProducer();
      expect(producer).not.toBeNull();
      for (let i = 0; i < 3; i++) {
        producer!.push(opusFrameNew(new Uint8Array([0x10 + i, 0x20, 0x30]), 20));
      }

      // Receive 3 audio frames + 5 trailing silence frames on underrun = 8 packets total.
      await pollUntil(() => received.length >= 8, 3000, 10);
      // Verify no extra packets arrive after the 5 silence frames.
      const countAt8 = received.length;
      await sleep(120);
      expect(received.length).toBe(countAt8);
      expect(received).toHaveLength(8);

      for (let idx = 0; idx < 8; idx++) {
        const { header, payload } = decryptRtpPacket(
          received[idx]!.raw,
          key,
          'aead_xchacha20_poly1305_rtpsize',
        );
        expect(header.ssrc).toBe(ssrc);
        expect(header.sequence).toBe(idx);
        expect(header.timestamp).toBe(idx * 960);
        if (idx < 3) {
          expect(Array.from(payload)).toEqual([0x10 + idx, 0x20, 0x30]);
        } else {
          expect(Array.from(payload)).toEqual(Array.from(OPUS_SILENCE_BYTES));
        }
      }

      await pollUntil(() => pacer.stats().packetsSent === 8, 500);
      const stats = pacer.stats();
      expect(stats.packetsSent).toBe(8);
      expect(stats.packetsLost).toBe(1);
      expect(stats.positionMs).toBe(60);
      expect(stats.bufferHealthPct).toBeGreaterThanOrEqual(0);
      expect(pacer.isSpeaking()).toBe(false);
      expect(pacer.isPaused()).toBe(false);
      expect(speakingEvents).toEqual([true, false]);
    } finally {
      pacer.stop();
      rx.socket.close();
    }
  });

  it('pause_emits_five_silence_frames_and_preserves_buffer_until_resume', async () => {
    const rx = await bindRx();
    const received: Array<{ raw: Uint8Array; at: number }> = [];
    rx.socket.on('message', (msg) => {
      received.push({
        raw: new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength),
        at: Date.now(),
      });
    });

    const key = new Uint8Array(32).fill(0x5a);
    const pacer = AudioPacer.spawnWithNewSocket(
      makeConfig(rx.port, 777, 0x5a, 'aead_aes256_gcm_rtpsize'),
    );
    try {
      for (let i = 0; i < 6; i++) {
        pacer.pushFrame(opusFrameNew(new Uint8Array([0xa0 + i]), 20));
      }
      await pollUntil(() => received.length >= 1, 2000, 2);
      const first = decryptRtpPacket(received[0]!.raw, key, 'aead_aes256_gcm_rtpsize');
      expect(Array.from(first.payload)).toEqual([0xa0]);

      pacer.setPaused(true);
      expect(pacer.isPaused()).toBe(true);

      // Drain until 5 silence frames and a quiet window while paused.
      let quietSince = Date.now();
      let seenCount = received.length;
      for (;;) {
        await sleep(10);
        if (received.length !== seenCount) {
          seenCount = received.length;
          quietSince = Date.now();
        } else if (Date.now() - quietSince > 180) {
          break;
        }
        if (Date.now() > quietSince + 3000) throw new Error('timed out draining paused packets');
      }

      let audioSeen = 0;
      let silenceSeen = 0;
      for (const pkt of received) {
        const { payload } = decryptRtpPacket(pkt.raw, key, 'aead_aes256_gcm_rtpsize');
        if (Array.from(payload).join(',') === Array.from(OPUS_SILENCE_BYTES).join(',')) {
          silenceSeen++;
        } else {
          audioSeen++;
        }
      }
      expect(silenceSeen).toBe(5);
      expect(audioSeen).toBeLessThan(6);
      expect(pacer.bufferedFrames()).toBeGreaterThan(0);

      // Resume and receive remaining buffered audio frames + 5 trailing silence frames.
      const remainingExpected = 6 - audioSeen;
      const beforeResume = received.length;
      pacer.setPaused(false);
      await pollUntil(
        () => {
          // Wait until the remaining audio frames have arrived, then quiet.
          let resumedAudio = 0;
          for (let i = beforeResume; i < received.length; i++) {
            const { payload } = decryptRtpPacket(received[i]!.raw, key, 'aead_aes256_gcm_rtpsize');
            if (Array.from(payload).join(',') !== Array.from(OPUS_SILENCE_BYTES).join(',')) {
              resumedAudio++;
            }
          }
          return resumedAudio >= remainingExpected;
        },
        3000,
        10,
      );
      // Wait for the 5 trailing silence frames after the last buffered audio frame; timer ticks
      // can jitter under load, so poll instead of sleeping a fixed 5-frame window.
      await pollUntil(
        () => {
          let trailing = 0;
          for (let i = beforeResume; i < received.length; i++) {
            const { payload } = decryptRtpPacket(received[i]!.raw, key, 'aead_aes256_gcm_rtpsize');
            if (Array.from(payload).join(',') === Array.from(OPUS_SILENCE_BYTES).join(',')) {
              trailing++;
            }
          }
          return trailing >= 5;
        },
        3000,
        10,
      );
      await sleep(60);
      let resumedAudio = 0;
      let trailingSilence = 0;
      for (let i = beforeResume; i < received.length; i++) {
        const { payload } = decryptRtpPacket(received[i]!.raw, key, 'aead_aes256_gcm_rtpsize');
        if (Array.from(payload).join(',') === Array.from(OPUS_SILENCE_BYTES).join(',')) {
          trailingSilence++;
        } else {
          resumedAudio++;
        }
      }
      expect(resumedAudio).toBe(remainingExpected);
      expect(trailingSilence).toBeGreaterThanOrEqual(5);
    } finally {
      pacer.stop();
      rx.socket.close();
    }
  });

  it('flush_clears_the_ring_synchronously_and_preserves_frames_pushed_after_flush', async () => {
    const rx = await bindRx();
    const received: Uint8Array[] = [];
    rx.socket.on('message', (msg) => {
      received.push(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength));
    });
    const key = new Uint8Array(32).fill(0x33);
    const pacer = AudioPacer.spawnWithNewSocket(
      makeConfig(rx.port, 77, 0x33, 'aead_xchacha20_poly1305_rtpsize'),
    );
    try {
      pacer.setPaused(true);
      pacer.pushFrame(opusFrameNew(new Uint8Array([0x01]), 20));
      pacer.pushFrame(opusFrameNew(new Uint8Array([0x02]), 20));
      expect(pacer.bufferedFrames()).toBe(2);

      pacer.flush();
      // Synchronous drop: the old two frames are gone before the next pacer tick.
      expect(pacer.bufferedFrames()).toBe(0);

      // A frame pushed after flush (but before the next tick) must survive that tick.
      pacer.pushFrame(opusFrameNew(new Uint8Array([0x09, 0x08]), 20));
      expect(pacer.bufferedFrames()).toBe(1);
      await sleep(35);
      expect(pacer.bufferedFrames()).toBe(1);

      pacer.setPaused(false);
      await pollUntil(() => received.length >= 6, 2000, 5);
      const payloads = received.map((pkt) =>
        Array.from(decryptRtpPacket(pkt, key, 'aead_xchacha20_poly1305_rtpsize').payload),
      );
      const silence = Array.from(OPUS_SILENCE_BYTES);
      // Only the post-flush frame was transmitted (followed by the 5 trailing silence frames);
      // no stale frame leaked through.
      expect(payloads[0]).toEqual([0x09, 0x08]);
      expect(payloads.slice(1)).toEqual([silence, silence, silence, silence, silence]);
    } finally {
      pacer.stop();
      rx.socket.close();
    }
  });

  it('flush_drains_ring_buffer_and_dave_encryptor_transforms_non_silence', async () => {
    const rx = await bindRx();
    const received: Uint8Array[] = [];
    rx.socket.on('message', (msg) => {
      received.push(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength));
    });

    const key = new Uint8Array(32).fill(0x11);
    const staticDave: DaveEncryptor = {
      encryptFrame: (p) => Uint8Array.from(p, (b) => b ^ 0xaa),
      isActive: () => true,
    };
    const pacer = AudioPacer.spawnWithNewSocket(
      makeConfig(rx.port, 42, 0x11, 'aead_xchacha20_poly1305_rtpsize', {
        daveEncryptor: staticDave,
      }),
    );
    try {
      pacer.setPaused(true);
      for (let i = 0; i < 10; i++) {
        pacer.pushFrame(opusFrameNew(new Uint8Array([0x01, 0x02]), 20));
      }
      pacer.flush();
      await pollUntil(() => pacer.bufferedFrames() === 0, 1000, 5);
      expect(received).toHaveLength(0);

      // Counting DAVE transform installed while paused.
      let daveCallCount = 0;
      const countingDave: DaveEncryptor = {
        encryptFrame: (p) => {
          daveCallCount += 1;
          return Uint8Array.from(p, (b) => b ^ 0xaa);
        },
        isActive: () => true,
      };
      pacer.setDaveEncryptor(countingDave);
      await sleep(35);

      pacer.setPaused(false);
      pacer.pushFrame(opusFrameNew(new Uint8Array([0x01, 0x02]), 20));

      await pollUntil(() => received.length >= 2, 2000, 5);
      const p1 = decryptRtpPacket(received[0]!, key, 'aead_xchacha20_poly1305_rtpsize');
      expect(Array.from(p1.payload)).toEqual([0x01 ^ 0xaa, 0x02 ^ 0xaa]);
      const p2 = decryptRtpPacket(received[1]!, key, 'aead_xchacha20_poly1305_rtpsize');
      expect(Array.from(p2.payload)).toEqual(Array.from(OPUS_SILENCE_BYTES));
      await sleep(60);
      expect(daveCallCount).toBe(1);
    } finally {
      pacer.stop();
      rx.socket.close();
    }
  });
});
