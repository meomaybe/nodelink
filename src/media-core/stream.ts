import { open as fsOpen, type FileHandle } from 'node:fs/promises';
import { EngineError, errorMessage } from '../core-types/error.js';
import { installGlobalHttpPool } from '../http/client.js';
import { DEFAULT_USER_AGENT } from '../source-engine/util.js';
import {
  takeHttpPagePrefetch,
  type PrefetchedPage,
} from './prefetch.js';

export const PAGE_SIZE = 256 * 1024;
export const MAX_CACHED_PAGES = 32; // 8 MiB bounded cache
export const NON_RANGE_RING_CAP = 512 * 1024;
const FRESH_GOOGLEVIDEO_403_RETRY_DELAYS = [5000, 4000];

/** Unified async seekable media stream (mirrors Rustlink's `MediaStream`). */
export interface MediaStream {
  readonly isSeekable: boolean;
  readonly byteLength: number | null;
  readonly position: number;
  /** Reads up to `maxBytes`; returns an empty buffer at EOF. */
  read(maxBytes: number): Promise<Uint8Array>;
  seek(pos: number): Promise<number>;
  close(): Promise<void> | void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** In-memory stream (Rustlink `MediaStream::from_bytes`). */
export class MemoryStream implements MediaStream {
  readonly isSeekable = true;
  readonly byteLength: number;
  private readonly data: Uint8Array;
  private pos = 0;

  constructor(data: Uint8Array) {
    this.data = data;
    this.byteLength = data.length;
  }

  get position(): number {
    return this.pos;
  }

  async read(maxBytes: number): Promise<Uint8Array> {
    if (maxBytes <= 0 || this.pos >= this.data.length) return new Uint8Array(0);
    const end = Math.min(this.data.length, this.pos + maxBytes);
    const out = this.data.slice(this.pos, end);
    this.pos = end;
    return out;
  }

  async seek(pos: number): Promise<number> {
    if (pos < 0) throw EngineError.io('cannot seek before byte 0');
    this.pos = Math.min(pos, this.data.length);
    return this.pos;
  }

  close(): void {
    // nothing to release
  }
}

/** Local file stream (Rustlink `MediaStream::open_local`). */
export class LocalFileStream implements MediaStream {
  readonly isSeekable = true;
  readonly byteLength: number;
  private pos = 0;

  private constructor(
    private readonly handle: FileHandle,
    length: number,
  ) {
    this.byteLength = length;
  }

  static async open(uri: string): Promise<LocalFileStream> {
    const path = uri.startsWith('file://') ? uri.slice('file://'.length) : uri;
    let handle: FileHandle;
    try {
      handle = await fsOpen(path, 'r');
    } catch (err) {
      throw EngineError.io(`i/o error: ${errorMessage(err)}`);
    }
    let length = 0;
    try {
      const st = await handle.stat();
      length = st.size;
    } catch {
      // some special files report no size
    }
    return new LocalFileStream(handle, length);
  }

  get position(): number {
    return this.pos;
  }

  async read(maxBytes: number): Promise<Uint8Array> {
    if (maxBytes <= 0 || this.pos >= this.byteLength) return new Uint8Array(0);
    const want = Math.min(maxBytes, this.byteLength - this.pos);
    const buf = new Uint8Array(want);
    let total = 0;
    while (total < want) {
      const { bytesRead } = await this.handle.read(buf, total, want - total, this.pos + total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    this.pos += total;
    return total === want ? buf : buf.subarray(0, total);
  }

  async seek(pos: number): Promise<number> {
    if (pos < 0) throw EngineError.io('cannot seek before byte 0');
    this.pos = pos;
    return pos;
  }

  async close(): Promise<void> {
    try {
      await this.handle.close();
    } catch {
      // ignore
    }
  }
}

export function isGooglevideoUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'googlevideo.com' || host.endsWith('.googlevideo.com');
  } catch {
    return false;
  }
}

export function isHttpOpen403(err: unknown): boolean {
  if (!(err instanceof EngineError) || err.kind !== 'Http') return false;
  const msg = err.message;
  return msg.includes('http open status 403');
}

/** Parses `Content-Range: bytes 0-65535/123456` total length. */
export function parseContentRangeTotal(value: string): number | null {
  const slash = value.lastIndexOf('/');
  if (slash < 0) return null;
  const part = value.slice(slash + 1).trim();
  if (part === '*' || part === '') return null;
  const n = Number(part);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export interface HttpRangeStreamOptions {
  /** Retry delays for `http open status 403` (defaults to [5s, 4s] for googlevideo hosts). */
  retryDelaysMs?: number[];
  /**
   * Speculative first page captured while waiting for voice/worker startup. When omitted,
   * `open()` consumes a page registered through `registerHttpPagePrefetch` for the same
   * `(url, headers)`; pass `null` to skip the registry (used by worker threads).
   */
  prefetched?: PrefetchedPage | null;
}

/**
 * Seekable HTTP stream backed by a bounded LRU page cache (or sequential ring fallback).
 * Async port of Rustlink's `HttpRangeStream`.
 */
export class HttpRangeStream implements MediaStream {
  private pos = 0;
  private seekable: boolean;
  private totalLen: number | null;
  private readonly pages = new Map<number, Uint8Array>();
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private seqRing: Uint8Array = new Uint8Array(0);
  private seqRingStart = 0;
  private seqEof = false;

  private constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    seekable: boolean,
    totalLen: number | null,
  ) {
    this.seekable = seekable;
    this.totalLen = totalLen;
  }

  get isSeekable(): boolean {
    return this.seekable;
  }

  get byteLength(): number | null {
    return this.totalLen;
  }

  get position(): number {
    return this.pos;
  }

  /** Opens an HTTP stream; freshly issued googlevideo URLs retry 403 with [5s, 4s] delays. */
  static async open(
    url: string,
    headers: Record<string, string>,
    options: HttpRangeStreamOptions = {},
  ): Promise<HttpRangeStream> {
    const delays = options.retryDelaysMs ?? (isGooglevideoUrl(url) ? FRESH_GOOGLEVIDEO_403_RETRY_DELAYS : []);
    let prefetched = options.prefetched;
    if (prefetched === undefined) {
      const handle = takeHttpPagePrefetch(url, headers);
      if (handle !== null) prefetched = await handle.promise;
    }
    if (prefetched) {
      const fromPrefetch = HttpRangeStream.fromPrefetched(url, headers, prefetched);
      if (fromPrefetch !== null) return fromPrefetch;
    }
    return HttpRangeStream.openWithRetry(url, headers, delays);
  }

  /** Builds a stream from a speculative byte-0 page without issuing a new request. */
  private static fromPrefetched(
    url: string,
    headers: Record<string, string>,
    page: PrefetchedPage,
  ): HttpRangeStream | null {
    if (page.kind === 'range') {
      if (page.totalLen === 0) {
        return new HttpRangeStream(url, headers, true, 0);
      }
      if (page.data.length === 0) return null;
      const expected =
        page.totalLen === null ? page.data.length : Math.min(PAGE_SIZE, page.totalLen);
      if (page.data.length < expected) return null;
      const stream = new HttpRangeStream(url, headers, true, page.totalLen);
      stream.pages.set(0, page.data);
      return stream;
    }
    // Complete small 200 body: mirrors both the range-capable and sequential fallbacks of openOnce.
    const totalLen = page.totalLen ?? page.data.length;
    if (page.acceptRanges && totalLen <= 64 * 1024 * 1024) {
      const stream = new HttpRangeStream(url, headers, true, totalLen);
      for (let off = 0, idx = 0; off < page.data.length; off += PAGE_SIZE, idx++) {
        stream.pages.set(idx, page.data.subarray(off, Math.min(page.data.length, off + PAGE_SIZE)));
      }
      return stream;
    }
    const stream = new HttpRangeStream(url, headers, false, totalLen);
    stream.seqRing = page.data;
    stream.seqEof = true;
    return stream;
  }

  static async openWithRetry(
    url: string,
    headers: Record<string, string>,
    retryDelaysMs: readonly number[],
  ): Promise<HttpRangeStream> {
    let attempt = 0;
    for (;;) {
      try {
        return await HttpRangeStream.openOnce(url, headers);
      } catch (err) {
        if (attempt < retryDelaysMs.length && isHttpOpen403(err)) {
          const delay = retryDelaysMs[attempt]!;
          attempt += 1;
          await sleep(delay);
          continue;
        }
        throw err;
      }
    }
  }

  private static async openOnce(url: string, headers: Record<string, string>): Promise<HttpRangeStream> {
    installGlobalHttpPool();
    const reqHeaders: Record<string, string> = {};
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
      reqHeaders['user-agent'] = DEFAULT_USER_AGENT;
    }
    for (const [k, v] of Object.entries(headers)) reqHeaders[k] = v;
    reqHeaders['range'] = `bytes=0-${PAGE_SIZE - 1}`;

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: reqHeaders,
        redirect: 'follow',
      });
    } catch (err) {
      throw EngineError.http(`http open failed: ${errorMessage(err)}`);
    }

    const status = res.status;
    if (status < 200 || status >= 300) {
      let body = new Uint8Array(0);
      try {
        const buf = new Uint8Array(await res.arrayBuffer());
        body = buf.subarray(0, 512);
      } catch {
        // ignore body read errors on error responses
      }
      const host = safeHost(url);
      const rawDetail = new TextDecoder('utf-8', { fatal: false }).decode(body);
      const detail = rawDetail.replace(/[\r\n]/g, ' ').trim();
      const statusText = `${status}${res.statusText ? ` ${res.statusText}` : ''}`;
      const suffix = detail.length > 0 ? `: ${detail}` : '';
      throw EngineError.http(`http open status ${statusText} for host ${host}${suffix}`);
    }

    if (status === 206) {
      const cr = res.headers.get('content-range');
      const totalLen = cr ? parseContentRangeTotal(cr) : null;
      let body: Uint8Array;
      try {
        body = new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        throw EngineError.http(`http body read failed: ${errorMessage(err)}`);
      }
      const stream = new HttpRangeStream(url, headers, true, totalLen);
      if (body.length > 0) stream.pages.set(0, body);
      return stream;
    }

    // 200 OK fallback (server did not honour Range header or ignored it).
    const acceptRanges =
      (res.headers.get('accept-ranges') ?? '').trim().toLowerCase() === 'bytes';
    const clHeader = res.headers.get('content-length');
    const parsedLen = clHeader !== null && /^\d+$/.test(clHeader.trim()) ? Number(clHeader) : null;
    const totalLen = parsedLen !== null && Number.isSafeInteger(parsedLen) ? parsedLen : null;

    if (acceptRanges && totalLen !== null && totalLen <= 64 * 1024 * 1024) {
      // Server advertises range support + length: materialize into the page cache.
      const body = new Uint8Array(await res.arrayBuffer());
      const stream = new HttpRangeStream(url, headers, true, totalLen);
      for (let off = 0, idx = 0; off < body.length; off += PAGE_SIZE, idx++) {
        stream.pages.set(idx, body.subarray(off, Math.min(body.length, off + PAGE_SIZE)));
      }
      return stream;
    }

    const stream = new HttpRangeStream(url, headers, false, totalLen);
    if (res.body) {
      stream.reader = res.body.getReader();
      try {
        const first = await stream.reader.read();
        if (first.done) {
          stream.seqEof = true;
          stream.reader = null;
        } else if (first.value && first.value.length > 0) {
          stream.seqRing = first.value;
        }
      } catch (err) {
        throw EngineError.http(`http initial chunk failed: ${errorMessage(err)}`);
      }
    } else {
      stream.seqEof = true;
    }
    return stream;
  }

  private async getOrFetchPage(pageIdx: number): Promise<Uint8Array> {
    const cached = this.pages.get(pageIdx);
    if (cached) {
      // Refresh LRU recency.
      this.pages.delete(pageIdx);
      this.pages.set(pageIdx, cached);
      return cached;
    }
    const start = pageIdx * PAGE_SIZE;
    if (this.totalLen !== null && start >= this.totalLen) return new Uint8Array(0);
    const end =
      this.totalLen !== null
        ? Math.min(start + PAGE_SIZE - 1, Math.max(0, this.totalLen - 1))
        : start + PAGE_SIZE - 1;
    const data = await this.fetchRange(start, end);
    if (this.pages.size >= MAX_CACHED_PAGES) {
      const oldest = this.pages.keys().next().value;
      if (oldest !== undefined) this.pages.delete(oldest);
    }
    this.pages.set(pageIdx, data);
    return data;
  }

  private async fetchRange(start: number, endInclusive: number): Promise<Uint8Array> {
    installGlobalHttpPool();
    const reqHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.headers)) reqHeaders[k] = v;
    reqHeaders['range'] = `bytes=${start}-${endInclusive}`;

    let lastErr: EngineError | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      let res: Response;
      try {
        res = await fetch(this.url, { method: 'GET', headers: reqHeaders, redirect: 'follow' });
      } catch (err) {
        lastErr = EngineError.http(`http range request failed: ${errorMessage(err)}`);
        if (attempt === 0) {
          await sleep(120);
          continue;
        }
        break;
      }
      const status = res.status;
      if (status === 416) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        return new Uint8Array(0);
      }
      if ([408, 429, 500, 502, 503, 504].includes(status) && attempt === 0) {
        lastErr = EngineError.http(`http range status ${status}`);
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        await sleep(150);
        continue;
      }
      if (status === 200 && start > 0) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        throw EngineError.http(`http range status 200 for non-zero offset ${start}`);
      }
      if (status < 200 || status >= 300) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        throw EngineError.http(`http range status ${status}`);
      }
      try {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (this.totalLen === null && status === 206) {
          const cr = res.headers.get('content-range');
          if (cr) {
            const total = parseContentRangeTotal(cr);
            if (total !== null) this.totalLen = total;
          }
        }
        return buf;
      } catch (err) {
        throw EngineError.http(`http range body failed: ${errorMessage(err)}`);
      }
    }
    throw lastErr ?? EngineError.http('http range request failed');
  }

  private async readSequential(maxBytes: number): Promise<Uint8Array> {
    const out: number[] = [];
    while (out.length < maxBytes) {
      const ringEnd = this.seqRingStart + this.seqRing.length;
      if (this.pos < this.seqRingStart) {
        throw EngineError.io(
          'cannot seek backward past sequential ring buffer on non-range HTTP stream',
        );
      }
      if (this.pos < ringEnd) {
        const offset = this.pos - this.seqRingStart;
        const avail = this.seqRing.length - offset;
        const toCopy = Math.min(avail, maxBytes - out.length);
        for (let i = 0; i < toCopy; i++) out.push(this.seqRing[offset + i]!);
        this.pos += toCopy;
        continue;
      }
      if (this.seqEof) break;
      if (!this.reader) {
        this.seqEof = true;
        break;
      }
      let chunk: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;
      try {
        chunk = await this.reader.read();
      } catch (err) {
        throw EngineError.http(`http stream read error: ${errorMessage(err)}`);
      }
      if (chunk.done) {
        this.seqEof = true;
        this.reader = null;
        break;
      }
      if (chunk.value && chunk.value.length > 0) {
        // Append to ring and trim from the front beyond NON_RANGE_RING_CAP.
        const combined = new Uint8Array(this.seqRing.length + chunk.value.length);
        combined.set(this.seqRing, 0);
        combined.set(chunk.value, this.seqRing.length);
        if (combined.length > NON_RANGE_RING_CAP) {
          const excess = combined.length - NON_RANGE_RING_CAP;
          this.seqRing = combined.slice(excess);
          this.seqRingStart += excess;
        } else {
          this.seqRing = combined;
        }
      }
    }
    return Uint8Array.from(out);
  }

  async read(maxBytes: number): Promise<Uint8Array> {
    if (maxBytes <= 0) return new Uint8Array(0);
    if (!this.seekable) return this.readSequential(maxBytes);
    if (this.totalLen !== null && this.pos >= this.totalLen) return new Uint8Array(0);
    const pageIdx = Math.floor(this.pos / PAGE_SIZE);
    const pageOff = this.pos % PAGE_SIZE;
    const page = await this.getOrFetchPage(pageIdx);
    if (pageOff >= page.length) return new Uint8Array(0);
    const avail = page.length - pageOff;
    const toCopy = Math.min(avail, maxBytes);
    const out = page.slice(pageOff, pageOff + toCopy);
    this.pos += toCopy;
    return out;
  }

  async seek(pos: number): Promise<number> {
    if (!Number.isFinite(pos) || pos < 0) throw EngineError.io('cannot seek before byte 0');
    const target = Math.trunc(pos);
    if (!this.seekable) {
      const ringEnd = this.seqRingStart + this.seqRing.length;
      if (target < this.seqRingStart || target > ringEnd) {
        throw EngineError.io('seek outside buffered range on non-seekable HTTP stream');
      }
    }
    this.pos = target;
    return target;
  }

  async close(): Promise<void> {
    if (this.reader) {
      try {
        await this.reader.cancel();
      } catch {
        // ignore
      }
      this.reader = null;
    }
    this.seqEof = true;
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown-host';
  }
}

/**
 * Buffered reader over a `MediaStream` giving demuxers the byte-level primitives they need
 * (replacing Rust's `Read + Seek`).
 */
export class StreamReader {
  private buf: Uint8Array = new Uint8Array(0);
  private off = 0;
  private streamPos = 0;
  private eof = false;
  private closed = false;

  constructor(
    readonly stream: MediaStream,
    private readonly chunkSize = 64 * 1024,
  ) {}

  get seekable(): boolean {
    return this.stream.isSeekable;
  }

  get byteLength(): number | null {
    return this.stream.byteLength;
  }

  /** Logical byte position (stream position minus unread buffered bytes). */
  position(): number {
    return this.streamPos - (this.buf.length - this.off);
  }

  private async fill(minBytes: number): Promise<boolean> {
    if (this.buf.length - this.off >= minBytes) return true;
    if (this.eof) return false;
    // Compact current buffer.
    if (this.off > 0) {
      this.buf = this.buf.slice(this.off);
      this.off = 0;
    }
    while (this.buf.length < minBytes && !this.eof) {
      const want = Math.max(this.chunkSize, minBytes - this.buf.length);
      let chunk: Uint8Array;
      try {
        chunk = await this.stream.read(want);
      } catch (err) {
        throw asIoError(err);
      }
      if (chunk.length === 0) {
        this.eof = true;
        break;
      }
      this.streamPos += chunk.length;
      const merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf, 0);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
    }
    return this.buf.length >= minBytes;
  }

  /** Reads exactly `n` bytes, throwing on partial EOF; returns null on immediate EOF. */
  async readExact(n: number): Promise<Uint8Array | null> {
    if (n === 0) return new Uint8Array(0);
    const ok = await this.fill(n);
    if (!ok) {
      if (this.buf.length - this.off === 0) return null;
      throw EngineError.io('unexpected EOF');
    }
    const out = this.buf.slice(this.off, this.off + n);
    this.off += n;
    return out;
  }

  /** Moves the read cursor back by `n` bytes that were consumed from the in-memory buffer. */
  unreadBuffered(n: number): void {
    this.off = Math.max(0, this.off - n);
  }

  async readByte(): Promise<number | null> {
    const ok = await this.fill(1);
    if (!ok) return null;
    const b = this.buf[this.off]!;
    this.off += 1;
    return b;
  }

  /** Reads up to n bytes (may return fewer at EOF, empty only at EOF). */
  async readUpTo(n: number): Promise<Uint8Array> {
    if (n === 0) return new Uint8Array(0);
    await this.fill(1);
    const avail = this.buf.length - this.off;
    if (avail === 0) return new Uint8Array(0);
    const take = Math.min(avail, n);
    const out = this.buf.slice(this.off, this.off + take);
    this.off += take;
    return out;
  }

  async skip(count: number): Promise<void> {
    if (count <= 0) return;
    const buffered = this.buf.length - this.off;
    if (count <= buffered) {
      this.off += count;
      return;
    }
    const remaining = count - buffered;
    this.off = this.buf.length;
    this.buf = new Uint8Array(0);
    this.off = 0;
    if (this.stream.isSeekable) {
      const target = this.streamPos + remaining;
      try {
        await this.stream.seek(target);
      } catch (err) {
        throw asIoError(err);
      }
      this.streamPos = target;
      this.eof = false;
      return;
    }
    let left = remaining;
    const scratch = new Uint8Array(Math.min(this.chunkSize, 64 * 1024));
    while (left > 0) {
      const want = Math.min(scratch.length, left);
      let chunk: Uint8Array;
      try {
        chunk = await this.stream.read(want);
      } catch (err) {
        throw asIoError(err);
      }
      if (chunk.length === 0) {
        this.eof = true;
        throw EngineError.io('unexpected EOF while skipping');
      }
      this.streamPos += chunk.length;
      left -= chunk.length;
    }
  }

  async seek(pos: number): Promise<number> {
    if (!this.stream.isSeekable) {
      const start = this.position();
      if (pos === start) return pos;
      const buffered = this.buf.length - this.off;
      if (pos >= start && pos <= start + buffered) {
        this.off += pos - start;
        return pos;
      }
      throw EngineError.io('stream is not seekable');
    }
    try {
      await this.stream.seek(pos);
    } catch (err) {
      throw asIoError(err);
    }
    this.streamPos = pos;
    this.buf = new Uint8Array(0);
    this.off = 0;
    this.eof = false;
    return pos;
  }

  /** Scans forward for the ASCII pattern; leaves the reader positioned at its first byte. */
  async scanFor(magic: Uint8Array): Promise<boolean> {
    for (;;) {
      const avail = this.buf.length - this.off;
      if (avail >= magic.length) {
        const idx = indexOfBytes(this.buf, magic, this.off);
        if (idx >= 0) {
          this.off = idx;
          return true;
        }
        // Keep the last magic.length-1 bytes as potential prefix match.
        const keep = magic.length - 1;
        this.off = this.buf.length - keep;
      }
      const before = this.buf.length - this.off;
      if (!(await this.fill(before + 1))) {
        if (this.buf.length - this.off >= magic.length) {
          const idx = indexOfBytes(this.buf, magic, this.off);
          if (idx >= 0) {
            this.off = idx;
            return true;
          }
        }
        this.off = this.buf.length;
        return false;
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.stream.close();
    } catch {
      // ignore
    }
  }
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  const limit = haystack.length - needle.length;
  outer: for (let i = from; i <= limit; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function asIoError(err: unknown): EngineError {
  if (err instanceof EngineError) return err;
  return EngineError.io(errorMessage(err));
}
