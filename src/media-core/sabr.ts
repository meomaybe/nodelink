import type { SabrStreamConfig } from '../core-types/track.js';
import { EngineError, errorMessage } from '../core-types/error.js';
import { installGlobalHttpPool } from '../http/client.js';
import type { MediaStream } from './stream.js';

// UMP (YouTube Media Proto) part IDs.
export const PART_MEDIA_HEADER = 20;
export const PART_MEDIA = 21;
export const PART_MEDIA_END = 22;
export const PART_NEXT_REQUEST_POLICY = 35;
export const PART_FORMAT_INIT_METADATA = 42;
export const PART_SABR_REDIRECT = 43;
export const PART_SABR_ERROR = 44;
export const PART_SABR_CONTEXT_UPDATE = 57;
export const PART_STREAM_PROTECTION_STATUS = 58;
export const PART_SABR_CONTEXT_SENDING_POLICY = 59;

export const MAX_BUFFERED_BYTES = 48 * 1024 * 1024;
export const MAX_EMPTY_RETRIES = 6;
const MAX_ERROR_SNIPPET = 512;

const utf8Lossy = new TextDecoder('utf-8', { fatal: false });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// Protobuf Wire Helpers
// ============================================================================

class ProtoWriter {
  private readonly buf: number[] = [];

  private writeVarint(v: number | bigint): void {
    let x = typeof v === 'bigint' ? v : BigInt(Math.trunc(v));
    if (x < 0n) x = BigInt.asUintN(64, x);
    while (x >= 0x80n) {
      this.buf.push(Number(x & 0x7fn) | 0x80);
      x >>= 7n;
    }
    this.buf.push(Number(x));
  }

  private writeTag(field: number, wireType: number): void {
    this.writeVarint((field << 3) | wireType);
  }

  varintField(field: number, val: number | bigint): void {
    this.writeTag(field, 0);
    this.writeVarint(val);
  }

  sintField(field: number, val: number): void {
    if (val >= 0) {
      this.varintField(field, val);
    } else {
      this.writeTag(field, 0);
      this.writeVarint(BigInt.asUintN(64, BigInt(Math.trunc(val))));
    }
  }

  bytesField(field: number, data: Uint8Array): void {
    this.writeTag(field, 2);
    this.writeVarint(data.length);
    for (let i = 0; i < data.length; i++) this.buf.push(data[i]!);
  }

  stringField(field: number, s: string): void {
    this.bytesField(field, Buffer.from(s, 'utf8'));
  }

  f32Field(field: number, val: number): void {
    this.writeTag(field, 5);
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, val, true);
    for (let i = 0; i < 4; i++) this.buf.push(b[i]!);
  }

  intoBytes(): Uint8Array {
    return Uint8Array.from(this.buf);
  }
}

export interface ProtoField {
  field: number;
  wire: number;
  varint?: number;
  bytes?: Uint8Array;
}

export class ProtoReader {
  private pos = 0;

  constructor(private readonly data: Uint8Array) {}

  readVarint(): number | null {
    let val = 0;
    let shift = 0;
    while (this.pos < this.data.length) {
      const b = this.data[this.pos++]!;
      val += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return val;
      shift += 7;
      if (shift >= 64) return null;
    }
    return null;
  }

  nextField(): ProtoField | null {
    if (this.pos >= this.data.length) return null;
    const tag = this.readVarint();
    if (tag === null) return null;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    switch (wire) {
      case 0: {
        const v = this.readVarint();
        if (v === null) return null;
        return { field, wire, varint: v };
      }
      case 1: {
        if (this.pos + 8 > this.data.length) return null;
        this.pos += 8;
        return { field, wire };
      }
      case 2: {
        const len = this.readVarint();
        if (len === null || len < 0) return null;
        const end = this.pos + len;
        if (!Number.isSafeInteger(end) || end > this.data.length) return null;
        const bytes = this.data.subarray(this.pos, end);
        this.pos = end;
        return { field, wire, bytes };
      }
      case 5: {
        if (this.pos + 4 > this.data.length) return null;
        this.pos += 4;
        return { field, wire };
      }
      default:
        return null;
    }
  }
}

// ============================================================================
// UMP Frame Parser
// ============================================================================

/** Reads a YouTube UMP variable-length integer; returns `[value, nextPos]` or `null`. */
export function umpReadVarint(data: Uint8Array, pos: number): [number, number] | null {
  const b0 = data[pos];
  if (b0 === undefined) return null;
  if (b0 < 128) return [b0, pos + 1];
  if (b0 < 192) {
    const b1 = data[pos + 1];
    if (b1 === undefined) return null;
    return [(b0 & 0x3f) + (b1 << 6), pos + 2];
  }
  if (b0 < 224) {
    const b1 = data[pos + 1];
    const b2 = data[pos + 2];
    if (b1 === undefined || b2 === undefined) return null;
    return [(b0 & 0x1f) + (b1 << 5) + (b2 << 13), pos + 3];
  }
  if (b0 < 240) {
    const b1 = data[pos + 1];
    const b2 = data[pos + 2];
    const b3 = data[pos + 3];
    if (b1 === undefined || b2 === undefined || b3 === undefined) return null;
    return [(b0 & 0x0f) + (b1 << 4) + (b2 << 12) + (b3 << 20), pos + 4];
  }
  if (pos + 5 > data.length) return null;
  const val =
    (data[pos + 1]! | (data[pos + 2]! << 8) | (data[pos + 3]! << 16) | (data[pos + 4]! << 24)) >>> 0;
  return [val, pos + 5];
}

export type UmpPart = [partId: number, payload: Uint8Array];

/** Parses a sequence of UMP parts from a response body. */
export function parseUmpParts(data: Uint8Array): UmpPart[] {
  const parts: UmpPart[] = [];
  let pos = 0;
  while (pos < data.length) {
    const v1 = umpReadVarint(data, pos);
    if (!v1) break;
    const [partId, nextPos] = v1;
    const v2 = umpReadVarint(data, nextPos);
    if (!v2) break;
    const [partSize, dataStart] = v2;
    const dataEnd = dataStart + partSize;
    if (dataEnd > data.length) break;
    parts.push([partId, data.subarray(dataStart, dataEnd)]);
    pos = dataEnd;
  }
  return parts;
}

/** Encodes one UMP part (useful for mock servers and tests). */
export function encodeUmpPart(partId: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + payload.length);
  out[0] = partId & 0xff;
  out[1] = payload.length & 0xff;
  out.set(payload, 2);
  return out;
}

// ============================================================================
// SABR Session State & Request Serialization
// ============================================================================

export interface FormatIdProto {
  itag: number;
  lastModified: number | null;
  xtags: string | null;
}

export function encodeFormatId(fmt: FormatIdProto): Uint8Array {
  const pw = new ProtoWriter();
  pw.varintField(1, fmt.itag);
  if (fmt.lastModified !== null) pw.varintField(2, fmt.lastModified);
  if (fmt.xtags !== null && fmt.xtags.length > 0) pw.stringField(3, fmt.xtags);
  return pw.intoBytes();
}

export function decodeFormatId(data: Uint8Array): FormatIdProto {
  const out: FormatIdProto = { itag: 0, lastModified: null, xtags: null };
  const pr = new ProtoReader(data);
  for (;;) {
    const f = pr.nextField();
    if (!f) break;
    if (f.field === 1 && f.wire === 0 && f.varint !== undefined) out.itag = f.varint >>> 0;
    else if (f.field === 2 && f.wire === 0 && f.varint !== undefined) out.lastModified = f.varint;
    else if (f.field === 3 && f.wire === 2 && f.bytes) out.xtags = utf8Lossy.decode(f.bytes);
  }
  return out;
}

export interface BufferedRange {
  formatId: FormatIdProto;
  startTimeMs: number;
  durationMs: number;
  startSeg: number;
  endSeg: number;
}

export interface MediaHeaderInfo {
  headerId: number;
  itag: number;
  isInitSeg: boolean;
  sequenceNumber: number;
  startMs: number;
  durationMs: number;
  formatId: FormatIdProto | null;
}

function defaultMediaHeader(): MediaHeaderInfo {
  return {
    headerId: 0,
    itag: 0,
    isInitSeg: false,
    sequenceNumber: 0,
    startMs: 0,
    durationMs: 0,
    formatId: null,
  };
}

export function parseMediaHeader(data: Uint8Array): MediaHeaderInfo {
  const info = defaultMediaHeader();
  const pr = new ProtoReader(data);
  for (;;) {
    const f = pr.nextField();
    if (!f) break;
    if (f.wire === 0 && f.varint !== undefined) {
      switch (f.field) {
        case 1:
          info.headerId = f.varint >>> 0;
          break;
        case 3:
          info.itag = f.varint >>> 0;
          break;
        case 8:
          info.isInitSeg = f.varint !== 0;
          break;
        case 9:
          info.sequenceNumber = f.varint >>> 0;
          break;
        case 13:
          info.startMs = f.varint;
          break;
        case 14:
          info.durationMs = f.varint;
          break;
        default:
          break;
      }
    } else if (f.field === 15 && f.wire === 2 && f.bytes) {
      info.formatId = decodeFormatId(f.bytes);
    }
  }
  return info;
}

function satAdd(a: number, b: number): number {
  const v = a + b;
  return Number.isFinite(v) ? v : Number.MAX_SAFE_INTEGER;
}

/** Mutable SABR session state (mirrors Rustlink's `SabrState`). */
export class SabrState {
  sabrUrl: string;
  ustreamerConfig: Uint8Array;
  clientNameId: number;
  clientVersion: string;
  poToken: Uint8Array | null;
  preferredFormat: FormatIdProto;
  selectedFormat: FormatIdProto | null = null;
  bufferedRanges: BufferedRange[] = [];
  playerTimeMs = 0;
  rn = 0;
  playbackCookie: Uint8Array | null = null;
  sabrContexts = new Map<number, Uint8Array>();
  activeContextTypes = new Set<number>();
  initWritten = false;
  endSegmentNumber: number | null = null;
  headers: Record<string, string>;
  backoffMs = 0;

  private constructor(
    cfg: SabrStreamConfig,
    ustreamerConfig: Uint8Array,
    poToken: Uint8Array | null,
    headers: Record<string, string>,
  ) {
    this.sabrUrl = cfg.sabrUrl;
    this.ustreamerConfig = ustreamerConfig;
    this.clientNameId = cfg.clientNameId;
    this.clientVersion = cfg.clientVersion;
    this.poToken = poToken;
    this.preferredFormat = {
      itag: cfg.itag,
      lastModified: cfg.lastModifiedMs,
      xtags: cfg.xtags,
    };
    this.headers = { ...headers };
  }

  static fromConfig(cfg: SabrStreamConfig, headers: Record<string, string>): SabrState {
    const ustreamer = decodeBase64Loose(cfg.ustreamerConfig);
    if (ustreamer.length === 0) {
      throw EngineError.source('SABR config has empty ustreamer_config');
    }
    let poToken: Uint8Array | null = null;
    if (cfg.poToken !== null && cfg.poToken !== '') {
      const decoded = decodeBase64Loose(cfg.poToken);
      if (decoded.length > 0) poToken = decoded;
    }
    return new SabrState(cfg, ustreamer, poToken, headers);
  }

  buildRequestBody(): Uint8Array {
    const cas = new ProtoWriter();
    cas.varintField(28, this.playerTimeMs);
    cas.varintField(34, 0);
    cas.f32Field(35, 1.0);
    cas.varintField(40, 1); // AUDIO_ONLY
    const casBytes = cas.intoBytes();

    const ci = new ProtoWriter();
    ci.sintField(16, this.clientNameId);
    ci.stringField(17, this.clientVersion);
    const ciBytes = ci.intoBytes();

    const sc = new ProtoWriter();
    sc.bytesField(1, ciBytes);
    if (this.poToken) sc.bytesField(2, this.poToken);
    if (this.playbackCookie) sc.bytesField(3, this.playbackCookie);
    for (const [ctxType, ctxVal] of this.sabrContexts) {
      if (this.activeContextTypes.has(ctxType)) {
        const sv = new ProtoWriter();
        sv.varintField(1, ctxType);
        sv.bytesField(2, ctxVal);
        sc.bytesField(5, sv.intoBytes());
      } else {
        sc.varintField(6, ctxType);
      }
    }
    const scBytes = sc.intoBytes();

    const req = new ProtoWriter();
    req.bytesField(1, casBytes);
    if (this.selectedFormat) req.bytesField(2, encodeFormatId(this.selectedFormat));
    for (const br of this.bufferedRanges) {
      const tr = new ProtoWriter();
      tr.varintField(1, br.startTimeMs);
      tr.varintField(2, br.durationMs);
      tr.varintField(3, 1000);
      const trBytes = tr.intoBytes();

      const brw = new ProtoWriter();
      brw.bytesField(1, encodeFormatId(br.formatId));
      brw.varintField(2, br.startTimeMs);
      brw.varintField(3, br.durationMs);
      brw.varintField(4, br.startSeg);
      brw.varintField(5, br.endSeg);
      brw.bytesField(6, trBytes);
      req.bytesField(3, brw.intoBytes());
    }
    req.bytesField(5, this.ustreamerConfig);
    req.bytesField(16, encodeFormatId(this.preferredFormat));
    req.bytesField(19, scBytes);
    return req.intoBytes();
  }
}

export interface SabrFetchResult {
  appendedAudio: Uint8Array;
  eof: boolean;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

async function readSnippet(res: Response, limit: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      const take = Math.min(limit - total, value.length);
      chunks.push(value.subarray(0, take));
      total += take;
      if (take < value.length) break;
    }
  } catch {
    // ignore snippet read errors
  }
  try {
    await reader.cancel();
  } catch {
    // ignore
  }
  return concatChunks(chunks);
}

/** Executes one SABR UMP turn (with empty-response retries), mirroring `fetch_next_sabr_turn`. */
export async function fetchNextSabrTurn(state: SabrState): Promise<SabrFetchResult> {
  installGlobalHttpPool();

  for (let attempt = 0; attempt < MAX_EMPTY_RETRIES; attempt++) {
    if (state.backoffMs > 0) {
      await sleep(Math.min(state.backoffMs, 2000));
      state.backoffMs = 0;
    }

    const rn = state.rn;
    state.rn = Math.min(0xffffffff, state.rn + 1);
    const sep = state.sabrUrl.includes('?') ? '&' : '?';
    const reqUrl = `${state.sabrUrl}${sep}rn=${rn}`;
    const body = state.buildRequestBody();
    const headers: Record<string, string> = {
      ...state.headers,
      'content-type': 'application/x-protobuf',
      accept: 'application/vnd.yt-ump',
    };

    let res: Response;
    try {
      res = await fetch(reqUrl, {
        method: 'POST',
        headers,
        body: body as NonNullable<RequestInit['body']>,
      });
    } catch (err) {
      throw EngineError.http(`SABR request failed: ${errorMessage(err)}`);
    }

    if (!res.ok) {
      const snippet = await readSnippet(res, MAX_ERROR_SNIPPET);
      const detail = utf8Lossy.decode(snippet).replace(/[\r\n]/g, ' ').trim();
      const suffix = detail.length === 0 ? '' : `: ${detail}`;
      throw EngineError.http(`SABR HTTP status ${res.status} for rn=${rn}${suffix}`);
    }

    let rawUmp: Uint8Array;
    try {
      rawUmp = new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      throw EngineError.http(`SABR body read failed: ${errorMessage(err)}`);
    }

    const parts = parseUmpParts(rawUmp);
    const mediaHeaders = new Map<number, MediaHeaderInfo>();
    const mediaChunks = new Map<number, Uint8Array[]>();
    const endedHeaders: number[] = [];
    let redirected = false;
    let sabrError: { msg: string; code: number } | null = null;
    let protectionStatus: number | null = null;

    for (const [partId, payload] of parts) {
      switch (partId) {
        case PART_MEDIA_HEADER: {
          const info = parseMediaHeader(payload);
          mediaHeaders.set(info.headerId, info);
          break;
        }
        case PART_MEDIA: {
          const v = umpReadVarint(payload, 0);
          if (v) {
            const [hid, off] = v;
            let list = mediaChunks.get(hid);
            if (!list) {
              list = [];
              mediaChunks.set(hid, list);
            }
            list.push(payload.subarray(off));
          }
          break;
        }
        case PART_MEDIA_END: {
          const v = umpReadVarint(payload, 0);
          if (v) endedHeaders.push(v[0]);
          break;
        }
        case PART_NEXT_REQUEST_POLICY: {
          const pr = new ProtoReader(payload);
          for (;;) {
            const f = pr.nextField();
            if (!f) break;
            if (f.field === 4 && f.wire === 0 && f.varint !== undefined) state.backoffMs = f.varint;
            else if (f.field === 7 && f.wire === 2 && f.bytes) state.playbackCookie = f.bytes.slice();
          }
          break;
        }
        case PART_FORMAT_INIT_METADATA: {
          const pr = new ProtoReader(payload);
          for (;;) {
            const f = pr.nextField();
            if (!f) break;
            if (f.field === 2 && f.wire === 2 && f.bytes) state.selectedFormat = decodeFormatId(f.bytes);
            else if (f.field === 4 && f.wire === 0 && f.varint !== undefined) {
              state.endSegmentNumber = f.varint >>> 0;
            }
          }
          break;
        }
        case PART_SABR_REDIRECT: {
          const pr = new ProtoReader(payload);
          for (;;) {
            const f = pr.nextField();
            if (!f) break;
            if (f.field === 1 && f.wire === 2 && f.bytes) {
              const u = utf8Lossy.decode(f.bytes);
              if (u.length > 0) {
                state.sabrUrl = u;
                redirected = true;
              }
            }
          }
          break;
        }
        case PART_SABR_ERROR: {
          let msg = '';
          let code = 0;
          const pr = new ProtoReader(payload);
          for (;;) {
            const f = pr.nextField();
            if (!f) break;
            if (f.field === 1 && f.wire === 2 && f.bytes) msg = utf8Lossy.decode(f.bytes);
            else if (f.field === 3 && f.wire === 0 && f.varint !== undefined) code = f.varint | 0;
          }
          sabrError = { msg, code };
          break;
        }
        case PART_SABR_CONTEXT_UPDATE: {
          let ctxType = 0;
          let ctxVal: Uint8Array = new Uint8Array(0);
          let sendDefault = false;
          const pr = new ProtoReader(payload);
          for (;;) {
            const f = pr.nextField();
            if (!f) break;
            if (f.field === 1 && f.wire === 0 && f.varint !== undefined) ctxType = f.varint >>> 0;
            else if (f.field === 3 && f.wire === 2 && f.bytes) ctxVal = f.bytes.slice();
            else if (f.field === 4 && f.wire === 0 && f.varint !== undefined) sendDefault = f.varint !== 0;
          }
          if (ctxType !== 0) {
            state.sabrContexts.set(ctxType, ctxVal);
            if (sendDefault) state.activeContextTypes.add(ctxType);
          }
          break;
        }
        case PART_SABR_CONTEXT_SENDING_POLICY: {
          const pr = new ProtoReader(payload);
          for (;;) {
            const f = pr.nextField();
            if (!f) break;
            if (f.wire === 0 && f.varint !== undefined) {
              if (f.field === 1) state.activeContextTypes.add(f.varint >>> 0);
              else if (f.field === 2) state.activeContextTypes.delete(f.varint >>> 0);
            }
          }
          break;
        }
        case PART_STREAM_PROTECTION_STATUS: {
          const pr = new ProtoReader(payload);
          for (;;) {
            const f = pr.nextField();
            if (!f) break;
            if (f.field === 1 && f.wire === 0 && f.varint !== undefined) {
              protectionStatus = f.varint >>> 0;
            }
          }
          break;
        }
        default:
          break;
      }
    }

    if (sabrError) {
      throw EngineError.source(`SABR error (${sabrError.code}): ${sabrError.msg}`);
    }

    const appended: Uint8Array[] = [];
    let maxSeqSeen = 0;

    for (const hid of endedHeaders) {
      const hdr = mediaHeaders.get(hid);
      if (!hdr) continue;
      const matchesPref =
        hdr.itag === state.preferredFormat.itag ||
        (hdr.formatId !== null && hdr.formatId.itag === state.preferredFormat.itag);
      if (hdr.itag !== 0 && !matchesPref) continue;
      const chunks = mediaChunks.get(hid);
      mediaChunks.delete(hid);
      if (!chunks) continue;
      const data = concatChunks(chunks);
      if (hdr.isInitSeg) {
        if (state.initWritten) continue;
        patchWebmSegmentToUnknownSize(data);
        state.initWritten = true;
        appended.push(data);
      } else {
        appended.push(data);
        if (hdr.sequenceNumber > 0) {
          maxSeqSeen = Math.max(maxSeqSeen, hdr.sequenceNumber);
          const fmt = hdr.formatId ?? state.preferredFormat;
          const last = state.bufferedRanges[state.bufferedRanges.length - 1];
          if (
            last &&
            hdr.sequenceNumber === satAdd(last.endSeg, 1) &&
            last.formatId.itag === fmt.itag
          ) {
            last.durationMs = satAdd(last.durationMs, hdr.durationMs);
            last.endSeg = hdr.sequenceNumber;
          } else {
            state.bufferedRanges.push({
              formatId: fmt,
              startTimeMs: hdr.startMs,
              durationMs: hdr.durationMs,
              startSeg: hdr.sequenceNumber,
              endSeg: hdr.sequenceNumber,
            });
          }
          state.playerTimeMs = Math.max(state.playerTimeMs, satAdd(hdr.startMs, hdr.durationMs));
        }
      }
    }

    const protectionBlocked = protectionStatus === 3;
    if (protectionBlocked && appended.length === 0) {
      throw EngineError.source(`SABR stream protection blocked playback (status 3) at rn=${rn}`);
    }
    const eof =
      protectionBlocked ||
      (state.endSegmentNumber !== null &&
        maxSeqSeen >= state.endSegmentNumber &&
        maxSeqSeen > 0);

    if (appended.length > 0 || eof) {
      return { appendedAudio: concatChunks(appended), eof };
    }
    if (redirected) continue;
  }

  return { appendedAudio: new Uint8Array(0), eof: true };
}

/**
 * Patches the EBML WebM `Segment` element size (`0x18 0x53 0x80 0x67`) inside an init segment to
 * EBML Unknown Size so appended media clusters stream continuously past init boundaries.
 */
export function patchWebmSegmentToUnknownSize(data: Uint8Array): void {
  const segId = [0x18, 0x53, 0x80, 0x67];
  const limit = Math.min(data.length, 256);
  for (let i = 0; i + 5 < limit; i++) {
    if (
      data[i] === segId[0] &&
      data[i + 1] === segId[1] &&
      data[i + 2] === segId[2] &&
      data[i + 3] === segId[3]
    ) {
      const vintStart = i + 4;
      const first = data[vintStart]!;
      if (first === 0) break;
      let width = 1;
      for (let bit = 7; bit >= 0; bit--) {
        if ((first & (1 << bit)) !== 0) break;
        width++;
      }
      if (width <= 8 && vintStart + width <= data.length) {
        if (width === 8) {
          data[vintStart] = 0x01;
          for (let b = vintStart + 1; b < vintStart + 8; b++) data[b] = 0xff;
        } else {
          const marker = 1 << (8 - width);
          data[vintStart] = marker | (marker - 1);
          for (let b = vintStart + 1; b < vintStart + width; b++) data[b] = 0xff;
        }
      }
      break;
    }
  }
}

function decodeBase64Loose(s: string): Uint8Array {
  let clean = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    const c = s.charCodeAt(i);
    if (
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 43 ||
      c === 47
    ) {
      clean += ch;
    } else if (c === 45) {
      clean += '+';
    } else if (c === 95) {
      clean += '/';
    }
  }
  if (clean.length === 0) return new Uint8Array(0);
  return new Uint8Array(Buffer.from(clean, 'base64'));
}

// ============================================================================
// Seekable Buffered `MediaStream` for SABR Streams
// ============================================================================

/**
 * Buffered, seekable YouTube SABR/UMP media stream. Fetches UMP turns on demand and keeps a
 * bounded sliding window (drops already-played prefix beyond 48 MiB).
 */
export class SabrMediaSource implements MediaStream {
  readonly isSeekable = true;
  private state: SabrState;
  private buf: Uint8Array;
  private droppedPrefix = 0;
  private pos = 0;
  private eof: boolean;
  private closed = false;

  private constructor(state: SabrState, initial: SabrFetchResult) {
    this.state = state;
    this.buf = initial.appendedAudio;
    this.eof = initial.eof;
  }

  /** Opens a SABR stream and immediately fetches the initial UMP turn. */
  static async open(
    cfg: SabrStreamConfig,
    headers: Record<string, string>,
  ): Promise<SabrMediaSource> {
    const state = SabrState.fromConfig(cfg, headers);
    const initial = await fetchNextSabrTurn(state);
    return new SabrMediaSource(state, initial);
  }

  get byteLength(): number | null {
    return this.eof ? this.droppedPrefix + this.buf.length : null;
  }

  get position(): number {
    return this.pos;
  }

  private append(data: Uint8Array): void {
    if (data.length === 0) return;
    const merged = new Uint8Array(this.buf.length + data.length);
    merged.set(this.buf, 0);
    merged.set(data, this.buf.length);
    this.buf = merged;
  }

  private trimIfNeeded(): void {
    if (this.buf.length > MAX_BUFFERED_BYTES) {
      const safeEnd = Math.max(0, this.pos - this.droppedPrefix);
      const dropBytes = Math.min(
        this.buf.length - MAX_BUFFERED_BYTES,
        Math.max(0, safeEnd - 1024 * 1024),
      );
      if (dropBytes > 0) {
        this.buf = this.buf.slice(dropBytes);
        this.droppedPrefix += dropBytes;
      }
    }
  }

  async read(maxBytes: number): Promise<Uint8Array> {
    if (maxBytes <= 0) return new Uint8Array(0);
    while (this.pos >= this.droppedPrefix + this.buf.length) {
      if (this.eof) return new Uint8Array(0);
      const turn = await fetchNextSabrTurn(this.state);
      this.eof = turn.eof;
      if (turn.appendedAudio.length > 0) {
        this.append(turn.appendedAudio);
        this.trimIfNeeded();
      } else if (this.eof) {
        return new Uint8Array(0);
      }
    }
    if (this.pos < this.droppedPrefix) {
      throw EngineError.io('seek behind discarded SABR buffer window');
    }
    const localOff = this.pos - this.droppedPrefix;
    const avail = this.buf.length - localOff;
    const n = Math.min(avail, maxBytes);
    const out = this.buf.slice(localOff, localOff + n);
    this.pos += n;
    return out;
  }

  async seek(target: number): Promise<number> {
    if (!Number.isFinite(target) || target < 0) {
      throw EngineError.io('cannot seek before byte 0');
    }
    if (target < this.droppedPrefix) {
      throw EngineError.io('cannot seek behind trimmed SABR window');
    }
    while (target > this.droppedPrefix + this.buf.length && !this.eof) {
      const turn = await fetchNextSabrTurn(this.state);
      this.eof = turn.eof;
      if (turn.appendedAudio.length > 0) this.append(turn.appendedAudio);
    }
    this.pos = Math.min(target, this.droppedPrefix + this.buf.length);
    return this.pos;
  }

  close(): void {
    this.closed = true;
  }

  /** Exposes whether `close()` has been called (diagnostics/tests). */
  isClosed(): boolean {
    return this.closed;
  }
}
