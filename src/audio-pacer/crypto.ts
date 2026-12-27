import {
  createCipheriv,
  createDecipheriv,
  type CipherGCM,
  type DecipherGCM,
} from 'node:crypto';
import { EngineError } from '../core-types/error.js';
import { SAMPLES_PER_CHANNEL } from '../core-types/audio.js';

/** Standard RTP header size in bytes (without CSRC or header extensions). */
export const RTP_HEADER_SIZE = 12;
/** RTP version 2, padding=0, extension=0, CSRC count=0 (`0b1000_0000`). */
export const RTP_VERSION_FLAGS = 0x80;
/** Discord Opus RTP payload type (`120`). */
export const RTP_PAYLOAD_TYPE_OPUS = 0x78;
/** AEAD authentication tag size in bytes (16 bytes for both Poly1305 and AES-GCM). */
export const AEAD_TAG_SIZE = 16;
/** Size in bytes of the 32-bit big-endian nonce counter suffix appended in `_rtpsize` modes. */
export const NONCE_SUFFIX_SIZE = 4;

/** Supported Discord Voice Gateway v8 AEAD RTP encryption modes. */
export type EncryptionMode =
  | 'aead_xchacha20_poly1305_rtpsize'
  | 'aead_aes256_gcm_rtpsize';

export const EncryptionMode = {
  AeadXChaCha20Poly1305RtpSize: 'aead_xchacha20_poly1305_rtpsize' as EncryptionMode,
  AeadAes256GcmRtpSize: 'aead_aes256_gcm_rtpsize' as EncryptionMode,

  /** Selects the highest-priority supported encryption mode from Discord's offered list. */
  selectPreferred(modes: Iterable<string>): EncryptionMode | null {
    let hasAes = false;
    for (const mode of modes) {
      if (mode === 'aead_xchacha20_poly1305_rtpsize') return 'aead_xchacha20_poly1305_rtpsize';
      if (mode === 'aead_aes256_gcm_rtpsize') hasAes = true;
    }
    return hasAes ? 'aead_aes256_gcm_rtpsize' : null;
  },

  /** Parses a wire mode name, throwing `EngineError.crypto` for unsupported modes. */
  parse(mode: string): EncryptionMode {
    if (mode === 'aead_xchacha20_poly1305_rtpsize' || mode === 'aead_aes256_gcm_rtpsize') {
      return mode;
    }
    throw EngineError.crypto(`unsupported Discord voice encryption mode: ${mode}`);
  },
};

/** DAVE (Discord Audio/Video E2EE) frame-level encryption hook. */
export interface DaveEncryptor {
  /**
   * Transforms `opusPayload` prior to RTP/AEAD transport encryption.
   * Implementations should return the encrypted payload bytes.
   */
  encryptFrame(opusPayload: Uint8Array): Uint8Array;
  /** Returns true when DAVE E2EE is actively encrypting media frames. */
  isActive(): boolean;
}

/** Default pass-through DAVE encryptor used when DAVE E2EE is inactive (protocol version 0). */
export class NoopDaveEncryptor implements DaveEncryptor {
  encryptFrame(opusPayload: Uint8Array): Uint8Array {
    return opusPayload;
  }

  isActive(): boolean {
    return false;
  }
}

/** Standard 12-byte Discord Opus RTP header. */
export interface RtpHeader {
  sequence: number;
  timestamp: number;
  ssrc: number;
}

export function rtpHeaderNew(sequence: number, timestamp: number, ssrc: number): RtpHeader {
  return { sequence: sequence & 0xffff, timestamp: timestamp >>> 0, ssrc: ssrc >>> 0 };
}

export function rtpHeaderToBytes(header: RtpHeader): Uint8Array {
  const buf = new Uint8Array(RTP_HEADER_SIZE);
  buf[0] = RTP_VERSION_FLAGS;
  buf[1] = RTP_PAYLOAD_TYPE_OPUS;
  buf[2] = (header.sequence >>> 8) & 0xff;
  buf[3] = header.sequence & 0xff;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint32(4, header.timestamp >>> 0, false);
  view.setUint32(8, header.ssrc >>> 0, false);
  return buf;
}

export function rtpHeaderParse(buf: Uint8Array): RtpHeader {
  if (buf.length < RTP_HEADER_SIZE) {
    throw EngineError.crypto(`RTP packet too short for header: ${buf.length} bytes`);
  }
  if (buf[0] !== RTP_VERSION_FLAGS || buf[1] !== RTP_PAYLOAD_TYPE_OPUS) {
    const h0 = `0x${buf[0]!.toString(16).padStart(2, '0')}`;
    const h1 = `0x${buf[1]!.toString(16).padStart(2, '0')}`;
    throw EngineError.crypto(`unexpected RTP header prefix: [${h0}, ${h1}]`);
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    sequence: view.getUint16(2, false),
    timestamp: view.getUint32(4, false),
    ssrc: view.getUint32(8, false),
  };
}

// ---------------------------------------------------------------------------
// HChaCha20 (RFC draft-irtf-cfrg-xchacha) implemented in TypeScript, since
// Node's OpenSSL exposes ChaCha20-Poly1305 (IETF 12-byte nonce) but not the
// XChaCha20 24-byte nonce variant.
// ---------------------------------------------------------------------------

const SIGMA = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);

function rotl32(v: number, n: number): number {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function quarterRound(x: Uint32Array, a: number, b: number, c: number, d: number): void {
  x[a] = (x[a]! + x[b]!) >>> 0;
  x[d] = rotl32(x[d]! ^ x[a]!, 16);
  x[c] = (x[c]! + x[d]!) >>> 0;
  x[b] = rotl32(x[b]! ^ x[c]!, 12);
  x[a] = (x[a]! + x[b]!) >>> 0;
  x[d] = rotl32(x[d]! ^ x[a]!, 8);
  x[c] = (x[c]! + x[d]!) >>> 0;
  x[b] = rotl32(x[b]! ^ x[c]!, 7);
}

/** HChaCha20(key, nonce16) → 32-byte subkey. */
export function hchacha20(key: Uint8Array, nonce16: Uint8Array): Uint8Array {
  if (key.length !== 32) throw EngineError.crypto('HChaCha20 key must be 32 bytes');
  if (nonce16.length !== 16) throw EngineError.crypto('HChaCha20 nonce must be 16 bytes');
  const kv = new DataView(key.buffer, key.byteOffset, key.byteLength);
  const nv = new DataView(nonce16.buffer, nonce16.byteOffset, nonce16.byteLength);
  const state = new Uint32Array(16);
  state.set(SIGMA, 0);
  for (let i = 0; i < 8; i++) state[4 + i] = kv.getUint32(i * 4, true);
  for (let i = 0; i < 4; i++) state[12 + i] = nv.getUint32(i * 4, true);

  const x = new Uint32Array(state);
  for (let i = 0; i < 10; i++) {
    quarterRound(x, 0, 4, 8, 12);
    quarterRound(x, 1, 5, 9, 13);
    quarterRound(x, 2, 6, 10, 14);
    quarterRound(x, 3, 7, 11, 15);
    quarterRound(x, 0, 5, 10, 15);
    quarterRound(x, 1, 6, 11, 12);
    quarterRound(x, 2, 7, 8, 13);
    quarterRound(x, 3, 4, 9, 14);
  }

  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) ov.setUint32(i * 4, x[i]!, true);
  for (let i = 0; i < 4; i++) ov.setUint32(16 + i * 4, x[12 + i]!, true);
  return out;
}

function xchachaSubkeyAndNonce(key: Uint8Array, nonce24: Uint8Array): { subkey: Uint8Array; nonce12: Uint8Array } {
  if (key.length !== 32) throw EngineError.crypto('XChaCha20 key must be 32 bytes');
  if (nonce24.length !== 24) throw EngineError.crypto('XChaCha20 nonce must be 24 bytes');
  const subkey = hchacha20(key, nonce24.subarray(0, 16));
  const nonce12 = new Uint8Array(12);
  nonce12.set(nonce24.subarray(16, 24), 4);
  return { subkey, nonce12 };
}

/**
 * Stateful RTP + AEAD packet framer and encryptor for Discord Voice Gateway v8.
 * Mirrors Rustlink's `VoiceCipher`.
 */
export class VoiceCipher {
  readonly mode: EncryptionMode;
  readonly ssrc: number;
  private sequence = 0;
  private timestamp = 0;
  private counter = 0;
  private readonly key: Uint8Array;

  constructor(mode: EncryptionMode, secretKey: Uint8Array, ssrc: number) {
    if (secretKey.length !== 32) throw EngineError.crypto('voice secret key must be 32 bytes');
    this.mode = mode;
    this.key = Uint8Array.from(secretKey);
    this.ssrc = ssrc >>> 0;
  }

  get nonceCounter(): number {
    return this.counter;
  }

  get sequenceNumber(): number {
    return this.sequence;
  }

  get timestampValue(): number {
    return this.timestamp;
  }

  /**
   * Builds the next 12-byte RTP header, encrypts `payload`, appends the 16-byte AEAD tag and
   * 4-byte BE nonce counter suffix, and advances sequence (+1), timestamp (+960), counter (+1).
   */
  encryptPacket(payload: Uint8Array): Uint8Array {
    const header = rtpHeaderToBytes(rtpHeaderNew(this.sequence, this.timestamp, this.ssrc));
    const counterBytes = new Uint8Array(4);
    new DataView(counterBytes.buffer).setUint32(0, this.counter >>> 0, false);

    const ciphertextLen = payload.length;
    const out = new Uint8Array(RTP_HEADER_SIZE + ciphertextLen + AEAD_TAG_SIZE + NONCE_SUFFIX_SIZE);
    out.set(header, 0);

    if (this.mode === 'aead_xchacha20_poly1305_rtpsize') {
      const nonce24 = new Uint8Array(24);
      nonce24.set(counterBytes, 0);
      const { subkey, nonce12 } = xchachaSubkeyAndNonce(this.key, nonce24);
      const cipher = createCipheriv('chacha20-poly1305', subkey, nonce12, {
        authTagLength: 16,
      }) as unknown as CipherGCM;
      cipher.setAAD(header, { plaintextLength: payload.length });
      const ct = Buffer.concat([cipher.update(payload), cipher.final()]);
      const tag = cipher.getAuthTag();
      out.set(ct, RTP_HEADER_SIZE);
      out.set(tag, RTP_HEADER_SIZE + ciphertextLen);
    } else if (this.mode === 'aead_aes256_gcm_rtpsize') {
      const nonce12 = new Uint8Array(12);
      nonce12.set(counterBytes, 0);
      const cipher = createCipheriv('aes-256-gcm', this.key, nonce12, {
        authTagLength: 16,
      }) as unknown as CipherGCM;
      cipher.setAAD(header);
      const ct = Buffer.concat([cipher.update(payload), cipher.final()]);
      const tag = cipher.getAuthTag();
      out.set(ct, RTP_HEADER_SIZE);
      out.set(tag, RTP_HEADER_SIZE + ciphertextLen);
    } else {
      throw EngineError.crypto(`unsupported Discord voice encryption mode: ${String(this.mode)}`);
    }
    out.set(counterBytes, out.length - NONCE_SUFFIX_SIZE);

    this.sequence = (this.sequence + 1) & 0xffff;
    this.timestamp = (this.timestamp + SAMPLES_PER_CHANNEL) >>> 0;
    this.counter = (this.counter + 1) >>> 0;
    return out;
  }
}

/** Decrypts and authenticates a Discord Voice Gateway v8 `_rtpsize` packet. */
export function decryptRtpPacket(
  packet: Uint8Array,
  secretKey: Uint8Array,
  mode: EncryptionMode,
): { header: RtpHeader; payload: Uint8Array } {
  const minLen = RTP_HEADER_SIZE + AEAD_TAG_SIZE + NONCE_SUFFIX_SIZE;
  if (packet.length < minLen) {
    throw EngineError.crypto(
      `encrypted RTP packet too short: ${packet.length} bytes (minimum ${minLen})`,
    );
  }
  const headerBytes = packet.subarray(0, RTP_HEADER_SIZE);
  const header = rtpHeaderParse(headerBytes);

  const suffixStart = packet.length - NONCE_SUFFIX_SIZE;
  const counterBytes = packet.subarray(suffixStart);
  const tagStart = suffixStart - AEAD_TAG_SIZE;
  const ciphertext = packet.subarray(RTP_HEADER_SIZE, tagStart);
  const tag = packet.subarray(tagStart, suffixStart);

  try {
    if (mode === 'aead_xchacha20_poly1305_rtpsize') {
      const nonce24 = new Uint8Array(24);
      nonce24.set(counterBytes, 0);
      const { subkey, nonce12 } = xchachaSubkeyAndNonce(secretKey, nonce24);
      const decipher = createDecipheriv('chacha20-poly1305', subkey, nonce12, {
        authTagLength: 16,
      }) as unknown as DecipherGCM;
      decipher.setAAD(headerBytes, { plaintextLength: ciphertext.length });
      decipher.setAuthTag(tag);
      const pt = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return { header, payload: new Uint8Array(pt) };
    }
    if (mode === 'aead_aes256_gcm_rtpsize') {
      const nonce12 = new Uint8Array(12);
      nonce12.set(counterBytes, 0);
      const decipher = createDecipheriv('aes-256-gcm', secretKey, nonce12, {
        authTagLength: 16,
      }) as unknown as DecipherGCM;
      decipher.setAAD(headerBytes);
      decipher.setAuthTag(tag);
      const pt = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return { header, payload: new Uint8Array(pt) };
    }
  } catch (err) {
    const label = mode === 'aead_xchacha20_poly1305_rtpsize' ? 'XChaCha20-Poly1305' : 'AES-256-GCM';
    throw EngineError.crypto(`${label} decrypt failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  throw EngineError.crypto(`unsupported Discord voice encryption mode: ${String(mode)}`);
}
