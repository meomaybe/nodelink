import { EngineError } from '../core-types/error.js';
import {
  TrackSource,
  makeTrackInfo,
  type TrackInfo,
} from '../core-types/track.js';

const TRACK_INFO_VERSION = 3;
const MESSAGE_FLAG_VERSIONED = 1 << 30;
const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decoded Lavalink binary track payload (v2/v3 compatible). */
export interface DecodedTrack {
  version: number;
  info: TrackInfo;
  isrc: string | null;
  positionMs: number;
}

function writeUtf(out: number[], value: string): void {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > 0xffff) {
    throw EngineError.other('UTF field exceeds 65535 bytes');
  }
  out.push((bytes.length >> 8) & 0xff, bytes.length & 0xff);
  for (const b of bytes) out.push(b);
}

function readUtf(buf: Uint8Array, cursor: { i: number }): string {
  if (cursor.i + 2 > buf.length) {
    throw EngineError.source('truncated UTF length in track');
  }
  const len = (buf[cursor.i]! << 8) | buf[cursor.i + 1]!;
  cursor.i += 2;
  if (cursor.i + len > buf.length) {
    throw EngineError.source('truncated UTF payload in track');
  }
  const slice = buf.subarray(cursor.i, cursor.i + len);
  cursor.i += len;
  // Rust's String::from_utf8_lossy replaces invalid sequences with U+FFFD.
  return new TextDecoder('utf-8', { fatal: false }).decode(slice);
}

function readI64(buf: Uint8Array, cursor: { i: number }): bigint {
  if (cursor.i + 8 > buf.length) {
    throw EngineError.source('truncated i64 in track');
  }
  const view = new DataView(buf.buffer, buf.byteOffset + cursor.i, 8);
  const value = view.getBigInt64(0, false);
  cursor.i += 8;
  return value;
}

function readBool(buf: Uint8Array, cursor: { i: number }): boolean {
  if (cursor.i >= buf.length) {
    throw EngineError.source('truncated bool in track');
  }
  const b = buf[cursor.i]!;
  cursor.i += 1;
  return b !== 0;
}

function base64Encode(input: Uint8Array): string {
  let out = '';
  for (let i = 0; i < input.length; i += 3) {
    const b0 = input[i]!;
    const b1 = i + 1 < input.length ? input[i + 1]! : 0;
    const b2 = i + 2 < input.length ? input[i + 2]! : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(n >>> 18) & 63]!;
    out += BASE64_ALPHABET[(n >>> 12) & 63]!;
    out += i + 1 < input.length ? BASE64_ALPHABET[(n >>> 6) & 63]! : '=';
    out += i + 2 < input.length ? BASE64_ALPHABET[n & 63]! : '=';
  }
  return out;
}

function base64Decode(input: string): Uint8Array | null {
  const bytes = Buffer.from(input, 'utf8');
  const lut = (c: number): number => {
    if (c >= 0x41 && c <= 0x5a) return c - 0x41; // A-Z
    if (c >= 0x61 && c <= 0x7a) return c - 0x61 + 26; // a-z
    if (c >= 0x30 && c <= 0x39) return c - 0x30 + 52; // 0-9
    if (c === 0x2b || c === 0x2d) return 62; // '+' | '-'
    if (c === 0x2f || c === 0x5f) return 63; // '/' | '_'
    return -1;
  };
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const b of bytes) {
    if (b === 0x3d || b === 0x0a || b === 0x0d || b === 0x20) continue; // '=' '\n' '\r' ' '
    const v = lut(b);
    if (v < 0) return null;
    buf = ((buf << 6) | v) >>> 0;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >>> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** Maps a `TrackSource` onto its lowercase Lavalink wire source name. */
export function sourceToLavalinkName(source: TrackSource): string {
  if (typeof source === 'string') {
    switch (source) {
      case 'YouTube':
        return 'youtube';
      case 'SoundCloud':
        return 'soundcloud';
      case 'Hls':
        return 'hls';
      case 'Http':
        return 'http';
      case 'Local':
        return 'local';
    }
  }
  return source.Unknown.toLowerCase();
}

/** Maps a Lavalink source name back to `TrackSource`. */
export function lavalinkNameToSource(name: string): TrackSource {
  switch (name.trim().toLowerCase()) {
    case 'youtube':
      return TrackSource.YouTube;
    case 'soundcloud':
      return TrackSource.SoundCloud;
    case 'hls':
      return TrackSource.Hls;
    case 'http':
      return TrackSource.Http;
    case 'local':
      return TrackSource.Local;
    case '':
    case 'unknown':
      return TrackSource.Unknown('Unknown');
    default:
      return TrackSource.Unknown(name.trim().toLowerCase());
  }
}

/** Encodes `TrackInfo` into a Lavalink v3 compatible Base64 track string. */
export function encodeTrack(info: TrackInfo): string {
  return encodeTrackWithPosition(info, 0);
}

/** Encodes `TrackInfo` and initial playback `positionMs` into a Lavalink v3 Base64 string. */
export function encodeTrackWithPosition(info: TrackInfo, positionMs: number): string {
  const payload: number[] = [TRACK_INFO_VERSION];
  writeUtf(payload, info.title);
  writeUtf(payload, info.author);

  let durationI64 = -1n;
  if (info.durationMs !== null) {
    const d = Math.trunc(info.durationMs);
    if (Number.isFinite(d) && d >= 0) {
      const asBig = BigInt(d);
      if (asBig <= 0x7fffffffffffffffn) durationI64 = asBig;
    }
  }
  const durationBytes = new Uint8Array(8);
  new DataView(durationBytes.buffer).setBigInt64(0, durationI64, false);
  payload.push(...durationBytes);

  writeUtf(payload, info.identifier);
  payload.push(info.isStream ? 1 : 0);

  if (info.uri.length === 0) {
    payload.push(0);
  } else {
    payload.push(1);
    writeUtf(payload, info.uri);
  }

  if (info.artworkUrl !== null && info.artworkUrl.length > 0) {
    payload.push(1);
    writeUtf(payload, info.artworkUrl);
  } else {
    payload.push(0);
  }

  // ISRC absent
  payload.push(0);

  writeUtf(payload, sourceToLavalinkName(info.source));
  let pos = Math.trunc(positionMs);
  if (!Number.isFinite(pos) || pos < 0) pos = 0;
  const posBig = BigInt(pos) & 0x7fffffffffffffffn;
  const posBytes = new Uint8Array(8);
  new DataView(posBytes.buffer).setBigInt64(0, posBig, false);
  payload.push(...posBytes);

  const msgLen = payload.length;
  if (msgLen > 0x3fffffff) {
    throw EngineError.other('encoded track exceeds 30-bit message size');
  }
  if (msgLen > 0xffffffff) {
    throw EngineError.other('encoded track exceeds u32 length');
  }
  const header = (msgLen | MESSAGE_FLAG_VERSIONED) >>> 0;
  const framed = new Uint8Array(4 + msgLen);
  new DataView(framed.buffer).setUint32(0, header, false);
  framed.set(payload, 4);
  return base64Encode(framed);
}

/** Decodes a Base64 Lavalink v2/v3 track string back into `DecodedTrack`. */
export function decodeTrack(encoded: string): DecodedTrack {
  const raw = base64Decode(encoded.trim());
  if (raw === null) {
    throw EngineError.source('invalid base64 in encoded track');
  }
  if (raw.length < 5) {
    throw EngineError.source('encoded track payload too short');
  }
  const headerView = new DataView(raw.buffer, raw.byteOffset, 4);
  const header = headerView.getUint32(0, false);
  const flags = (header >>> 30) & 0x3;
  const msgSize = header & 0x3fffffff;
  if (raw.length < 4 + msgSize) {
    throw EngineError.source('encoded track truncated relative to header length');
  }
  const payload = raw.subarray(4, 4 + msgSize);
  const cursor = { i: 0 };

  let version = 1;
  if ((flags & 1) !== 0) {
    if (cursor.i >= payload.length) {
      throw EngineError.source('missing track version byte');
    }
    version = payload[cursor.i]!;
    cursor.i += 1;
  }

  const title = readUtf(payload, cursor);
  const author = readUtf(payload, cursor);
  const lengthI64 = readI64(payload, cursor);
  const durationMs =
    lengthI64 <= 0n ? null : Number(lengthI64 > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : lengthI64);
  const identifier = readUtf(payload, cursor);
  const isStream = readBool(payload, cursor);

  let uri = '';
  if (version >= 2 && readBool(payload, cursor)) {
    uri = readUtf(payload, cursor);
  }

  let artworkUrl: string | null = null;
  if (version >= 3 && readBool(payload, cursor)) {
    artworkUrl = readUtf(payload, cursor);
  }

  let isrc: string | null = null;
  if (version >= 3 && readBool(payload, cursor)) {
    isrc = readUtf(payload, cursor);
  }

  let sourceName = 'unknown';
  if (cursor.i < payload.length) {
    sourceName = readUtf(payload, cursor);
  }
  const source = lavalinkNameToSource(sourceName);

  let positionMs = 0;
  if (payload.length - cursor.i >= 8) {
    const view = new DataView(
      payload.buffer,
      payload.byteOffset + payload.length - 8,
      8,
    );
    const pos = view.getBigInt64(0, false);
    positionMs = pos > 0n ? Number(pos > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : pos) : 0;
  }

  return {
    version,
    info: makeTrackInfo({
      identifier,
      title,
      author,
      durationMs,
      isStream,
      isSeekable: !isStream,
      uri,
      artworkUrl,
      source,
      requester: null,
    }),
    isrc,
    positionMs,
  };
}

/** Convenience alias mirroring Rust's snake_case module name. */
export const encode_track = encodeTrack;
export const encode_track_with_position = encodeTrackWithPosition;
export const decode_track = decodeTrack;
