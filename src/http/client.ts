import { Agent, request as undiciRequest, setGlobalDispatcher, type Dispatcher } from 'undici';
import { EngineError, errorMessage } from '../core-types/error.js';
import {
  DEFAULT_USER_AGENT,
  isDisallowedMediaUrlSync,
  validateMediaHttpUrl,
} from '../source-engine/util.js';

/** Warm undici connection pool shared by all HTTP clients (keep-alive). */
export const globalHttpAgent: Agent = new Agent({
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 600_000,
  connections: 64,
  pipelining: 1,
  connect: { timeout: 10_000 },
});

let dispatcherInstalled = false;

/** Installs the shared keep-alive agent as the global fetch dispatcher (idempotent). */
export function installGlobalHttpPool(): void {
  if (dispatcherInstalled) return;
  dispatcherInstalled = true;
  try {
    setGlobalDispatcher(globalHttpAgent);
  } catch {
    // ignore: global fetch may be unavailable in exotic runtimes
  }
}

export interface HttpClientOptions {
  userAgent?: string;
  timeoutMs?: number;
  /** When true, validates URLs and redirect targets against private/reserved addresses. */
  guarded?: boolean;
  maxRedirects?: number;
  dispatcher?: Dispatcher;
}

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | ArrayBuffer | Buffer | URLSearchParams | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Override guarded redirect behavior; default follows client setting. */
  guarded?: boolean;
  maxRedirects?: number;
  /** Set false to disable automatic redirect handling (returns 3xx response as-is). */
  followRedirects?: boolean;
}

export interface HttpResponse {
  status: number;
  statusText: string;
  headers: Headers;
  finalUrl: string;
  body: Uint8Array;
  text(): string;
  json<T = unknown>(): T;
}

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function headersFromEntries(entries: Record<string, string | undefined>): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(entries)) {
    if (v !== undefined) h.set(k, v);
  }
  return h;
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function buildBody(
  method: string,
  options: HttpRequestOptions,
  headers: Headers,
): NonNullable<RequestInit['body']> | undefined {
  if (options.body === null || options.body === undefined) return undefined;
  if (options.body instanceof URLSearchParams) {
    if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded');
    return options.body.toString();
  }
  if (typeof options.body === 'string') return options.body;
  return options.body as unknown as NonNullable<RequestInit['body']>;
}

function combineSignals(timeoutMs: number, outer?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!outer) return timeout;
  return AbortSignal.any([outer, timeout]);
}

/** HTTP client with warm keep-alive pool, timeouts, guarded redirects and streaming body support. */
export class HttpClient {
  readonly userAgent: string;
  readonly timeoutMs: number;
  readonly guarded: boolean;
  readonly maxRedirects: number;
  private readonly dispatcher: Dispatcher | undefined;

  constructor(options: HttpClientOptions = {}) {
    installGlobalHttpPool();
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.guarded = options.guarded ?? false;
    this.maxRedirects = options.maxRedirects ?? 10;
    this.dispatcher = options.dispatcher;
  }

  withUserAgent(userAgent: string): HttpClient {
    return new HttpClient({
      userAgent,
      timeoutMs: this.timeoutMs,
      guarded: this.guarded,
      maxRedirects: this.maxRedirects,
      dispatcher: this.dispatcher,
    });
  }

  withGuarded(guarded: boolean): HttpClient {
    return new HttpClient({
      userAgent: this.userAgent,
      timeoutMs: this.timeoutMs,
      guarded,
      maxRedirects: this.maxRedirects,
      dispatcher: this.dispatcher,
    });
  }

  withTimeout(timeoutMs: number): HttpClient {
    return new HttpClient({
      userAgent: this.userAgent,
      timeoutMs,
      guarded: this.guarded,
      maxRedirects: this.maxRedirects,
      dispatcher: this.dispatcher,
    });
  }

  /**
   * Sends a request and buffers the full body. Errors mirror reqwest wording used by Rustlink:
   * `http open status {status} for host {host}: {detail}`.
   */
  async request(
    rawUrl: string,
    options: HttpRequestOptions = {},
  ): Promise<HttpResponse> {
    const guarded = options.guarded ?? this.guarded;
    const maxRedirects = options.maxRedirects ?? this.maxRedirects;
    const follow = options.followRedirects ?? true;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    let method = (options.method ?? 'GET').toUpperCase();
    let url = rawUrl;
    let body = options.body;
    const headers = new Headers(options.headers ?? {});
    if (!headers.has('user-agent')) headers.set('user-agent', this.userAgent);

    if (guarded) {
      try {
        await validateMediaHttpUrl(url);
      } catch (err) {
        throw EngineError.http(`http open failed for ${url}: ${errorMessage(err)}`);
      }
    }

    let redirects = 0;
    for (;;) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' ? undefined : buildBody(method, { ...options, body }, headers),
          redirect: 'manual',
          signal: combineSignals(timeoutMs, options.signal),
          ...(this.dispatcher ? ({ dispatcher: this.dispatcher } as Record<string, unknown>) : {}),
        });
      } catch (err) {
        const host = safeHost(url);
        throw EngineError.http(`http open failed for host ${host}: ${errorMessage(err)}`);
      }

      if (follow && isRedirect(res.status)) {
        const location = res.headers.get('location');
        if (!location) {
          const buf = new Uint8Array(await res.arrayBuffer());
          return makeResponse(url, res, buf);
        }
        if (redirects >= maxRedirects) {
          throw EngineError.http(`http open failed for host ${safeHost(url)}: too many redirects`);
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, url).toString();
        } catch {
          throw EngineError.http(`http open failed for host ${safeHost(url)}: invalid redirect location`);
        }
        if (guarded) {
          if (isDisallowedMediaUrlSync(nextUrl)) {
            throw EngineError.http(
              'http open failed: redirect targets a private or reserved address',
            );
          }
          try {
            await validateMediaHttpUrl(nextUrl);
          } catch (err) {
            throw EngineError.http(`http open failed: ${errorMessage(err)}`);
          }
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          body = null;
          headers.delete('content-type');
          headers.delete('content-length');
        }
        redirects++;
        url = nextUrl;
        // Drain the redirect response so the pooled socket can be reused.
        try {
          await res.arrayBuffer();
        } catch {
          // ignore
        }
        continue;
      }

      let buf: Uint8Array;
      try {
        buf = new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        throw EngineError.http(`http body read failed for host ${safeHost(url)}: ${errorMessage(err)}`);
      }
      return makeResponse(url, res, buf);
    }
  }

  /** GET returning text; non-2xx statuses produce an HttpError. */
  async getText(url: string, options: HttpRequestOptions = {}): Promise<{ text: string; response: HttpResponse }> {
    const response = await this.request(url, { ...options, method: options.method ?? 'GET' });
    if (response.status < 200 || response.status >= 300) {
      throw new HttpError(
        `http open status ${response.status} for host ${safeHost(response.finalUrl)}: ${snippet(response.body)}`,
        response.status,
        response.finalUrl,
      );
    }
    return { text: response.text(), response };
  }

  async getJson<T = unknown>(url: string, options: HttpRequestOptions = {}): Promise<{ json: T; response: HttpResponse }> {
    const { text, response } = await this.getText(url, options);
    try {
      return { json: JSON.parse(text) as T, response };
    } catch (err) {
      throw EngineError.http(`invalid JSON from ${safeHost(response.finalUrl)}: ${errorMessage(err)}`);
    }
  }

  async postJson<T = unknown>(
    url: string,
    body: unknown,
    options: HttpRequestOptions = {},
  ): Promise<{ json: T; response: HttpResponse }> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(options.headers ?? {}),
    };
    const response = await this.request(url, {
      ...options,
      method: options.method ?? 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (response.status < 200 || response.status >= 300) {
      throw new HttpError(
        `http open status ${response.status} for host ${safeHost(response.finalUrl)}: ${snippet(response.body)}`,
        response.status,
        response.finalUrl,
      );
    }
    try {
      return { json: JSON.parse(response.text()) as T, response };
    } catch (err) {
      throw EngineError.http(`invalid JSON from ${safeHost(response.finalUrl)}: ${errorMessage(err)}`);
    }
  }

  async postForm(
    url: string,
    pairs: Array<[string, string]>,
    options: HttpRequestOptions = {},
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      ...(options.headers ?? {}),
    };
    return this.request(url, {
      ...options,
      method: options.method ?? 'POST',
      headers,
      body: new URLSearchParams(pairs),
    });
  }

  /**
   * Opens a streaming response (body not buffered). `guarded` redirects are followed manually.
   * Returns the raw fetch Response plus final URL; caller must consume/cancel the body.
   */
  async openStream(
    rawUrl: string,
    options: HttpRequestOptions = {},
  ): Promise<{ response: Response; finalUrl: string }> {
    const guarded = options.guarded ?? this.guarded;
    const maxRedirects = options.maxRedirects ?? this.maxRedirects;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    let method = (options.method ?? 'GET').toUpperCase();
    let url = rawUrl;
    const headers = new Headers(options.headers ?? {});
    if (!headers.has('user-agent')) headers.set('user-agent', this.userAgent);

    if (guarded) {
      try {
        await validateMediaHttpUrl(url);
      } catch (err) {
        throw EngineError.http(`http open failed for ${url}: ${errorMessage(err)}`);
      }
    }

    for (let redirects = 0; ; redirects++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' ? undefined : buildBody(method, options, headers),
          redirect: 'manual',
          signal: combineSignals(timeoutMs, options.signal),
          ...(this.dispatcher ? ({ dispatcher: this.dispatcher } as Record<string, unknown>) : {}),
        });
      } catch (err) {
        throw EngineError.http(`http open failed for host ${safeHost(url)}: ${errorMessage(err)}`);
      }
      if (isRedirect(res.status)) {
        const location = res.headers.get('location');
        if (!location) return { response: res, finalUrl: url };
        if (redirects >= maxRedirects) {
          await res.body?.cancel().catch(() => undefined);
          throw EngineError.http(`http open failed for host ${safeHost(url)}: too many redirects`);
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, url).toString();
        } catch {
          await res.body?.cancel().catch(() => undefined);
          throw EngineError.http(`http open failed for host ${safeHost(url)}: invalid redirect location`);
        }
        if (guarded) {
          if (isDisallowedMediaUrlSync(nextUrl)) {
            await res.body?.cancel().catch(() => undefined);
            throw EngineError.http('http open failed: redirect targets a private or reserved address');
          }
          try {
            await validateMediaHttpUrl(nextUrl);
          } catch (err) {
            await res.body?.cancel().catch(() => undefined);
            throw EngineError.http(`http open failed: ${errorMessage(err)}`);
          }
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          headers.delete('content-type');
          headers.delete('content-length');
        }
        await res.body?.cancel().catch(() => undefined);
        url = nextUrl;
        continue;
      }
      return { response: res, finalUrl: url };
    }
  }
}

export function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown-host';
  }
}

export function snippet(bytes: Uint8Array, limit = 512): string {
  const slice = bytes.subarray(0, limit);
  return new TextDecoder('utf-8', { fatal: false })
    .decode(slice)
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function makeResponse(url: string, res: Response, buf: Uint8Array): HttpResponse {
  return {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    finalUrl: url,
    body: buf,
    text(): string {
      return new TextDecoder('utf-8', { fatal: false }).decode(buf);
    },
    json<T = unknown>(): T {
      return JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(buf)) as T;
    },
  };
}

/** Builds the default source-resolution HTTP client (unguarded, 30s timeout, browser UA). */
export function buildHttpClient(options: HttpClientOptions = {}): HttpClient {
  return new HttpClient({
    userAgent: DEFAULT_USER_AGENT,
    timeoutMs: 30_000,
    guarded: false,
    ...options,
  });
}

/** Builds an SSRF-guarded client used for untrusted/redirecting media URLs. */
export function buildHttpClientGuarded(options: HttpClientOptions = {}): HttpClient {
  return new HttpClient({
    userAgent: DEFAULT_USER_AGENT,
    timeoutMs: 30_000,
    guarded: true,
    ...options,
  });
}
