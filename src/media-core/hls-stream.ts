import { EngineError, errorMessage } from '../core-types/error.js';
import type { ResolvedTrack } from '../core-types/track.js';
import { HlsPlaylist, type HlsMediaPlaylist, type HlsSegment } from '../source-engine/hls.js';
import { buildHttpClient, type HttpClient } from '../http/client.js';
import type { MediaStream } from './stream.js';

const MAX_PLAYLIST_HOPS = 4;
const EMPTY = new Uint8Array(0);

function isM3u8Url(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return false;
  }
}

/** True when a resolved track should be fed through the HLS segment stream adapter. */
export function isHlsResolvedTrack(
  track: Pick<ResolvedTrack, 'streamUrl' | 'containerHint' | 'sabr'>,
): boolean {
  if (track.sabr != null) return false;
  if ((track.containerHint ?? '').toLowerCase() === 'hls') return true;
  return isM3u8Url(track.streamUrl);
}

interface ByteRange {
  offset: number;
  length: number;
}

interface FetchedMediaPlaylist {
  playlistUrl: string;
  playlist: HlsMediaPlaylist;
}

async function fetchMediaPlaylist(
  client: HttpClient,
  url: string,
  headers: Record<string, string>,
): Promise<FetchedMediaPlaylist> {
  let current = url;
  for (let hop = 0; hop <= MAX_PLAYLIST_HOPS; hop++) {
    let resp;
    try {
      resp = await client.request(current, { method: 'GET', headers });
    } catch (err) {
      throw EngineError.http(`HLS fetch failed for '${current}': ${errorMessage(err)}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw EngineError.http(`HLS request returned status ${resp.status} for '${current}'`);
    }
    const finalUrl = resp.finalUrl;
    let body: string;
    try {
      body = resp.text();
    } catch (err) {
      throw EngineError.http(`failed reading HLS body: ${errorMessage(err)}`);
    }
    const parsed = HlsPlaylist.parse(body, finalUrl);
    if (parsed.kind === 'Media') {
      return { playlistUrl: finalUrl, playlist: parsed.media };
    }
    const nextUrl = parsed.master.bestPlayableUrl();
    if (nextUrl === null) {
      throw EngineError.source(`HLS master playlist at '${finalUrl}' has no playable variant`);
    }
    current = nextUrl;
  }
  throw EngineError.source(
    `exceeded max HLS master playlist hops (${MAX_PLAYLIST_HOPS}) starting from '${url}'`,
  );
}

/**
 * Incremental reader over one HTTP resource (a single HLS segment, or a byte-range slice of it).
 *
 * Reads pull directly from the fetch body stream so decoding can start from the first network
 * chunks instead of buffering an entire (possibly multi-megabyte, muxed) segment first. That keeps
 * TTFA low for audio HLS and lets the decoder reject unsupported muxed MPEG-TS after a few bytes.
 */
class SegmentReader {
  private reader: ReadableStreamDefaultReader<Uint8Array> | null;
  private skip: number;
  private remaining: number | null;
  private done = false;

  constructor(
    body: ReadableStream<Uint8Array> | null,
    skip: number,
    rangeLength: number | null,
    private readonly uri: string,
  ) {
    this.reader = body === null ? null : body.getReader();
    this.skip = skip;
    this.remaining = rangeLength;
    if (this.reader === null) this.done = true;
  }

  /** Resolves with the next non-empty bytes, or `null` when the resource is exhausted. */
  async nextChunk(): Promise<Uint8Array | null> {
    for (;;) {
      if (this.done || this.reader === null) return null;
      let res: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;
      try {
        res = await this.reader.read();
      } catch (err) {
        this.done = true;
        this.reader = null;
        throw EngineError.http(`HLS segment body read failed for '${this.uri}': ${errorMessage(err)}`);
      }
      if (res.done) {
        this.done = true;
        this.reader = null;
        if (this.remaining !== null && this.remaining > 0) {
          this.remaining = null;
          throw EngineError.http(`HLS segment byte range out of bounds for '${this.uri}'`);
        }
        return null;
      }
      let chunk = res.value;
      if (chunk.length === 0) continue;
      if (this.skip > 0) {
        if (chunk.length <= this.skip) {
          this.skip -= chunk.length;
          continue;
        }
        chunk = chunk.subarray(this.skip);
        this.skip = 0;
      }
      if (this.remaining !== null) {
        if (chunk.length > this.remaining) chunk = chunk.subarray(0, this.remaining);
        this.remaining -= chunk.length;
        if (this.remaining === 0) {
          // Already have the full requested byte range; discard anything after it.
          this.done = true;
          const reader = this.reader;
          this.reader = null;
          this.remaining = null;
          void reader?.cancel().catch(() => undefined);
        }
      }
      return chunk;
    }
  }

  async cancel(): Promise<void> {
    if (this.done && this.reader === null) {
      this.done = true;
      return;
    }
    this.done = true;
    const reader = this.reader;
    this.reader = null;
    if (reader !== null) {
      try {
        await reader.cancel();
      } catch {
        // ignore: the body may already be closed/errored
      }
    }
  }
}

/**
 * Presents an HLS media playlist (init segment + media segments, VOD or live) as a sequential
 * byte `MediaStream` so the media pipeline can decode AAC/MP3/M4A HLS variants without a
 * dedicated HLS demuxer. Segments are streamed lazily from the network (no whole-segment
 * buffering), init and first segment downloads overlap, and the next segment is opened while the
 * current one is being consumed.
 */
export class HlsMediaStream implements MediaStream {
  readonly isSeekable = false;
  readonly byteLength = null;

  private readonly client: HttpClient;
  private readonly headers: Record<string, string>;
  private readonly playlistUrl: string;
  private playlist: HlsMediaPlaylist;
  private isEndlist: boolean;

  private nextSegmentIndex = 0;
  private initPending: Promise<Uint8Array> | null = null;
  private readonly readAhead = new Map<number, Promise<SegmentReader>>();
  private readonly byteRangeEnds = new Map<string, number>();

  // Buffered init segment bytes.
  private currentBuf: Uint8Array = EMPTY;
  private currentOff = 0;
  // Currently streaming media segment.
  private currentStream: SegmentReader | null = null;
  private streamChunk: Uint8Array | null = null;
  private streamOff = 0;

  private positionBytes = 0;
  private closed = false;

  private constructor(
    client: HttpClient,
    headers: Record<string, string>,
    fetched: FetchedMediaPlaylist,
  ) {
    this.client = client;
    this.headers = { ...headers };
    this.playlistUrl = fetched.playlistUrl;
    this.playlist = fetched.playlist;
    this.isEndlist = fetched.playlist.isEndlist;
  }

  /** Fetches and parses the playlist (following a master playlist if needed) and starts prefetch. */
  static async open(
    url: string,
    headers: Record<string, string> = {},
    client: HttpClient = buildHttpClient(),
  ): Promise<HlsMediaStream> {
    const fetched = await fetchMediaPlaylist(client, url, headers);
    const stream = new HlsMediaStream(client, headers, fetched);
    stream.startPrefetch();
    return stream;
  }

  get position(): number {
    return this.positionBytes;
  }

  private startPrefetch(): void {
    if (this.closed) return;
    const init = this.playlist.initSegment;
    if (init !== null) {
      const p = this.fetchResource(init.uri, init.byteRange);
      // Mark handled so an aborted playback that never awaits init cannot emit an unhandled rejection.
      p.catch(() => undefined);
      this.initPending = p;
    }
    this.prefetchSegment(0);
  }

  private prefetchSegment(index: number): void {
    if (this.closed || index >= this.playlist.segments.length) return;
    if (this.readAhead.has(index)) return;
    const seg = this.playlist.segments[index]!;
    const p = this.openResourceStream(seg.uri, seg.byteRange);
    p.catch(() => undefined);
    this.readAhead.set(index, p);
  }

  private resolveByteRange(uri: string, raw: string | null): ByteRange | null {
    if (raw === null) return null;
    const m = /^(\d+)(?:@(\d+))?$/.exec(raw.trim());
    if (!m) return null;
    const length = Number(m[1]);
    if (!Number.isSafeInteger(length) || length <= 0) return null;
    let offset: number;
    if (m[2] !== undefined) {
      offset = Number(m[2]);
    } else {
      offset = this.byteRangeEnds.get(uri) ?? 0;
    }
    if (!Number.isSafeInteger(offset) || offset < 0) return null;
    this.byteRangeEnds.set(uri, offset + length);
    return { offset, length };
  }

  /** Fetches a small resource (playlist init segment) fully into memory. */
  private async fetchResource(uri: string, rawByteRange: string | null): Promise<Uint8Array> {
    const range = this.resolveByteRange(uri, rawByteRange);
    const reqHeaders: Record<string, string> = { ...this.headers };
    if (range !== null) {
      reqHeaders['range'] = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    }
    let resp;
    try {
      resp = await this.client.request(uri, { method: 'GET', headers: reqHeaders });
    } catch (err) {
      throw EngineError.http(`HLS segment fetch failed for '${uri}': ${errorMessage(err)}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw EngineError.http(`HLS segment request returned status ${resp.status} for '${uri}'`);
    }
    if (range === null) return resp.body;
    if (resp.status === 200) {
      // Server ignored the Range header; slice the requested sub-range locally.
      const end = range.offset + range.length;
      if (resp.body.length < end) {
        throw EngineError.http(`HLS segment byte range out of bounds for '${uri}'`);
      }
      return resp.body.slice(range.offset, end);
    }
    return resp.body;
  }

  /** Opens a streaming GET for a media segment (or byte-range slice). */
  private async openResourceStream(uri: string, rawByteRange: string | null): Promise<SegmentReader> {
    const range = this.resolveByteRange(uri, rawByteRange);
    const reqHeaders: Record<string, string> = { ...this.headers };
    if (range !== null) {
      reqHeaders['range'] = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    }
    let opened;
    try {
      opened = await this.client.openStream(uri, { method: 'GET', headers: reqHeaders });
    } catch (err) {
      throw EngineError.http(`HLS segment fetch failed for '${uri}': ${errorMessage(err)}`);
    }
    const response = opened.response;
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => undefined);
      throw EngineError.http(`HLS segment request returned status ${response.status} for '${uri}'`);
    }
    if (range === null) {
      return new SegmentReader(response.body, 0, null, uri);
    }
    // A 200 response means the server ignored Range; skip to the offset locally.
    const skip = response.status === 200 ? range.offset : 0;
    return new SegmentReader(response.body, skip, range.length, uri);
  }

  private async refreshLivePlaylist(): Promise<boolean> {
    const body = await (async (): Promise<string> => {
      let resp;
      try {
        resp = await this.client.request(this.playlistUrl, { method: 'GET', headers: this.headers });
      } catch (err) {
        throw EngineError.http(`HLS playlist refresh failed: ${errorMessage(err)}`);
      }
      if (resp.status < 200 || resp.status >= 300) {
        throw EngineError.http(`HLS playlist refresh returned status ${resp.status}`);
      }
      return resp.text();
    })();
    const parsed = HlsPlaylist.parse(body, this.playlistUrl);
    if (parsed.kind !== 'Media') return false;
    const fresh = parsed.media;
    let lastSequence = -1;
    for (const seg of this.playlist.segments) {
      if (seg.sequence > lastSequence) lastSequence = seg.sequence;
    }
    const additions: HlsSegment[] = fresh.segments.filter((seg) => seg.sequence > lastSequence);
    for (const seg of additions) this.playlist.segments.push(seg);
    if (fresh.isEndlist) {
      this.isEndlist = true;
    }
    return additions.length > 0;
  }

  /** Prepares the next init buffer or streaming segment; returns false at EOF. */
  private async openNextPart(): Promise<boolean> {
    if (this.closed) return false;
    if (this.initPending !== null) {
      const pending = this.initPending;
      this.initPending = null;
      const bytes = await pending;
      if (this.closed) return false;
      if (bytes.length > 0) {
        this.currentBuf = bytes;
        this.currentOff = 0;
        return true;
      }
      return this.openNextPart();
    }

    if (this.nextSegmentIndex < this.playlist.segments.length) {
      const index = this.nextSegmentIndex;
      this.nextSegmentIndex += 1;
      const seg = this.playlist.segments[index]!;
      const pending = this.readAhead.get(index) ?? this.openResourceStream(seg.uri, seg.byteRange);
      this.readAhead.delete(index);
      const stream = await pending;
      if (this.closed) {
        await stream.cancel();
        return false;
      }
      this.currentStream = stream;
      // Overlap the next segment download with decoding/consumption of the current one.
      this.prefetchSegment(index + 1);
      return true;
    }

    if (!this.isEndlist) {
      const added = await this.refreshLivePlaylist();
      if (added && !this.closed && this.nextSegmentIndex < this.playlist.segments.length) {
        return this.openNextPart();
      }
    }
    return false;
  }

  private async finishCurrentStream(): Promise<void> {
    const stream = this.currentStream;
    this.currentStream = null;
    this.streamChunk = null;
    this.streamOff = 0;
    if (stream !== null) await stream.cancel();
  }

  /** Returns the next bytes from the active media segment, or `null` when it is exhausted. */
  private async readFromStream(maxBytes: number): Promise<Uint8Array | null> {
    const stream = this.currentStream!;
    for (;;) {
      if (this.streamChunk !== null && this.streamOff < this.streamChunk.length) {
        const chunk = this.streamChunk;
        const off = this.streamOff;
        const take = Math.min(maxBytes, chunk.length - off);
        this.streamOff = off + take;
        if (this.streamOff >= chunk.length) {
          this.streamChunk = null;
          this.streamOff = 0;
        }
        return chunk.slice(off, off + take);
      }
      let next: Uint8Array | null;
      try {
        next = await stream.nextChunk();
      } catch (err) {
        await this.finishCurrentStream();
        throw err;
      }
      if (next === null) return null;
      if (next.length === 0) continue;
      this.streamChunk = next;
      this.streamOff = 0;
    }
  }

  async read(maxBytes: number): Promise<Uint8Array> {
    if (maxBytes <= 0 || this.closed) return EMPTY;
    for (;;) {
      if (this.closed) return EMPTY;
      if (this.currentOff < this.currentBuf.length) {
        const take = Math.min(maxBytes, this.currentBuf.length - this.currentOff);
        const out = this.currentBuf.slice(this.currentOff, this.currentOff + take);
        this.currentOff += take;
        this.positionBytes += take;
        return out;
      }
      if (this.currentStream !== null) {
        let out: Uint8Array | null;
        try {
          out = await this.readFromStream(maxBytes);
        } catch (err) {
          if (this.closed) return EMPTY;
          throw err;
        }
        if (out !== null && out.length > 0) {
          this.positionBytes += out.length;
          return out;
        }
        await this.finishCurrentStream();
        if (this.closed) return EMPTY;
        continue;
      }
      const hasMore = await this.openNextPart();
      if (!hasMore || this.closed) return EMPTY;
    }
  }

  async seek(pos: number): Promise<number> {
    if (pos === this.positionBytes) return pos;
    throw EngineError.io('stream is not seekable');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.currentBuf = EMPTY;
    this.currentOff = 0;
    this.streamChunk = null;
    this.streamOff = 0;
    const current = this.currentStream;
    this.currentStream = null;
    if (current !== null) void current.cancel();
    const pending = Array.from(this.readAhead.values());
    this.readAhead.clear();
    this.initPending = null;
    for (const p of pending) {
      void p.then((r) => r.cancel(), () => undefined);
    }
  }
}
