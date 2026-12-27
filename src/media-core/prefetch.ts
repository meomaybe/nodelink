/**
 * Speculative byte-0 prebuffering for HTTP media.
 *
 * While the engine waits for the voice connection (or starts a worker thread), a background
 * `GET Range: bytes=0-<page>` is issued for the resolved stream URL. `HttpRangeStream.open`
 * (inline) or `spawnTrackPipelineWorker` (worker pipeline, passes the page in the job message)
 * consumes the resolved page instead of issuing a second first-page request. Failures are
 * silent and always fall back to the normal live request path, keeping the page cache and
 * retry semantics unchanged.
 */
import { installGlobalHttpPool } from '../http/client.js';
import { DEFAULT_USER_AGENT } from '../source-engine/util.js';

/** First-page prebuffer size (matches `PAGE_SIZE` of HttpRangeStream). */
export const PREFETCH_PAGE_BYTES = 256 * 1024;
const PREFETCH_TTL_MS = 30_000;
const PREFETCH_MAX_ENTRIES = 16;
const PREFETCH_TIMEOUT_MS = 5_000;

/** Result of a speculative first-page fetch. */
export interface PrefetchedPage {
  /** `range` = 206 partial first page; `full` = complete small 200 response body. */
  kind: 'range' | 'full';
  data: Uint8Array;
  totalLen: number | null;
  acceptRanges: boolean;
}

/** Handle for an in-flight or settled prebuffer request. */
export interface PagePrefetchHandle {
  readonly key: string;
  /** Resolves to `null` on any error/abort (never rejects). */
  readonly promise: Promise<PrefetchedPage | null>;
  isSettled(): boolean;
  /** Aborts the in-flight request (safe after settlement). */
  cancel(): void;
}

export function isHttpMediaUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Canonical key matching the effective request headers used by `HttpRangeStream.open`. */
export function pagePrefetchKey(url: string, headers: Record<string, string>): string {
  const entries = Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v] as const);
  if (!entries.some(([k]) => k === 'user-agent')) {
    entries.push(['user-agent', DEFAULT_USER_AGENT]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return `${url}\n${entries.map(([k, v]) => `${k}:${v}`).join('\n')}`;
}

function parseTotal(contentRange: string | null): number | null {
  if (contentRange === null) return null;
  const slash = contentRange.lastIndexOf('/');
  if (slash < 0) return null;
  const part = contentRange.slice(slash + 1).trim();
  if (part === '*' || part === '') return null;
  const n = Number(part);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

interface LimitedBody {
  data: Uint8Array;
  /** False when the body exceeded `limit` (the returned data is the first `limit` bytes). */
  complete: boolean;
}

async function readBodyLimited(res: Response, limit: number): Promise<LimitedBody> {
  if (!res.body) return { data: new Uint8Array(0), complete: true };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      if (!value || value.length === 0) continue;
      const room = limit - total;
      if (value.length > room) {
        if (room > 0) {
          chunks.push(value.subarray(0, room));
          total += room;
        }
        complete = false;
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } catch {
    return { data: new Uint8Array(0), complete: false };
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    out.set(chunk, off);
    off += chunk.length;
  }
  return { data: out, complete };
}

async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore
  }
}

function buildRequestHeaders(headers: Record<string, string>, rangeEnd: number): Record<string, string> {
  const req: Record<string, string> = {};
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
    req['user-agent'] = DEFAULT_USER_AGENT;
  }
  for (const [k, v] of Object.entries(headers)) req[k] = v;
  req['range'] = `bytes=0-${rangeEnd}`;
  return req;
}

function stopPrefetch(url: string, headers: Record<string, string>, key: string): PagePrefetchHandle {
  installGlobalHttpPool();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PREFETCH_TIMEOUT_MS);
  timer.unref?.();
  let settled = false;

  const promise = (async (): Promise<PrefetchedPage | null> => {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: buildRequestHeaders(headers, PREFETCH_PAGE_BYTES - 1),
        redirect: 'follow',
        signal: controller.signal,
      });

      if (res.status === 206) {
        const totalLen = parseTotal(res.headers.get('content-range'));
        const body = await readBodyLimited(res, PREFETCH_PAGE_BYTES);
        // A 206 may legitimately return fewer bytes than requested at EOF, but a short page
        // when the total length is larger means the server/file changed mid-flight; skip it.
        const expected = totalLen === null ? body.data.length : Math.min(PREFETCH_PAGE_BYTES, totalLen);
        if (body.data.length < expected) return null;
        return {
          kind: 'range',
          data: body.data,
          totalLen,
          acceptRanges: true,
        };
      }

      if (res.status === 200) {
        const clHeader = res.headers.get('content-length');
        const parsedLen =
          clHeader !== null && /^\d+$/.test(clHeader.trim()) ? Number(clHeader) : null;
        if (parsedLen !== null && parsedLen > PREFETCH_PAGE_BYTES) {
          await cancelBody(res);
          return null;
        }
        const body = await readBodyLimited(res, PREFETCH_PAGE_BYTES);
        if (!body.complete) return null;
        const acceptRanges =
          (res.headers.get('accept-ranges') ?? '').trim().toLowerCase() === 'bytes';
        return {
          kind: 'full',
          data: body.data,
          totalLen: body.data.length,
          acceptRanges,
        };
      }

      await cancelBody(res);
      return null;
    } catch {
      return null;
    } finally {
      settled = true;
      clearTimeout(timer);
    }
  })();

  return {
    key,
    promise,
    isSettled: () => settled,
    cancel: () => {
      clearTimeout(timer);
      try {
        controller.abort();
      } catch {
        // ignore
      }
    },
  };
}

interface RegistryEntry {
  handle: PagePrefetchHandle;
  storedAt: number;
}

const registry = new Map<string, RegistryEntry>();

function pruneRegistry(now = Date.now()): void {
  for (const [key, entry] of registry) {
    if (now - entry.storedAt > PREFETCH_TTL_MS) {
      registry.delete(key);
      entry.handle.cancel();
    }
  }
  while (registry.size >= PREFETCH_MAX_ENTRIES) {
    const oldest = registry.entries().next().value as [string, RegistryEntry] | undefined;
    if (!oldest) break;
    registry.delete(oldest[0]);
    oldest[1].handle.cancel();
  }
}

/**
 * Starts (or reuses) a speculative byte-0 fetch for an HTTP(S) URL and registers it for the
 * next `HttpRangeStream.open` / worker pipeline call on the main thread.
 */
export function registerHttpPagePrefetch(
  url: string,
  headers: Record<string, string>,
): PagePrefetchHandle | null {
  if (!isHttpMediaUrl(url)) return null;
  pruneRegistry();
  const key = pagePrefetchKey(url, headers);
  const existing = registry.get(key);
  if (existing) return existing.handle;
  const handle = stopPrefetch(url, headers, key);
  registry.set(key, { handle, storedAt: Date.now() });
  return handle;
}

/** Removes and returns the registered prebuffer for `(url, headers)`, if any. */
export function takeHttpPagePrefetch(
  url: string,
  headers: Record<string, string>,
): PagePrefetchHandle | null {
  if (!isHttpMediaUrl(url)) return null;
  pruneRegistry();
  const key = pagePrefetchKey(url, headers);
  const entry = registry.get(key);
  if (!entry) return null;
  registry.delete(key);
  return entry.handle;
}

/** Cancels all pending prefetches and clears the registry. */
export function clearPagePrefetchCache(): void {
  for (const entry of registry.values()) entry.handle.cancel();
  registry.clear();
}
