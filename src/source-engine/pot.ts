import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { brotliDecompressSync } from 'node:zlib';
import { EngineError, errorMessage } from '../core-types/error.js';
import { HttpClient, buildHttpClient } from '../http/client.js';
import { moduleDir } from '../_module-dir.js';
import { percentEncode } from './util.js';

export const BG_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
// Must be a WebKit user agent — non-WebKit UAs cause GenerateIT to return null integrity tokens.
export const BG_WEBKIT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.10 Safari/605.1.1';
export const BG_API_KEY = 'AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw';
export const BG_USER_AGENT_HDR = 'grpc-web-javascript/0.1';

export const PO_TOKEN_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_IT_TTL_SECS = 11 * 3600;
export const MAX_IT_TTL_SECS = 12 * 3600;
export const MAX_CACHED_PO_TOKENS = 256;
export const QJS_TIMEOUT_MS = 15_000;

const POLYFILL_JS = `
globalThis.global = globalThis;
globalThis.self = globalThis;
globalThis._logs = [];
globalThis.console = {
  log: (...a) => { globalThis._logs.push("LOG: " + a.map(String).join(" ")); },
  warn: (...a) => { globalThis._logs.push("WARN: " + a.map(String).join(" ")); },
  error: (...a) => { globalThis._logs.push("ERR: " + a.map(String).join(" ")); },
  info: () => {},
  debug: () => {}
};
globalThis.performance = {
  now: () => Date.now(),
  timing: { navigationStart: Date.now() - 1000 }
};
globalThis.crypto = {
  getRandomValues(arr) {
    for (let i = 0; i < arr.length; i++) arr[i] = (Math.random() * 256) | 0;
    return arr;
  },
  randomUUID() {
    return "10000000-1000-4000-8000-100000000000".replace(/[018]/g, c =>
      (c ^ ((Math.random() * 16) | 0) >> (c / 4)).toString(16)
    );
  }
};
const _b64chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
globalThis.btoa = function(str) {
  let out = "", i = 0;
  while (i < str.length) {
    const a = str.charCodeAt(i++) & 0xff;
    const b = i < str.length ? str.charCodeAt(i++) & 0xff : NaN;
    const c = i < str.length ? str.charCodeAt(i++) & 0xff : NaN;
    const n = (a << 16) | ((isNaN(b) ? 0 : b) << 8) | (isNaN(c) ? 0 : c);
    out += _b64chars[(n >> 18) & 63]
      + _b64chars[(n >> 12) & 63]
      + (isNaN(b) ? "=" : _b64chars[(n >> 6) & 63])
      + (isNaN(c) ? "=" : _b64chars[n & 63]);
  }
  return out;
};
globalThis.atob = function(str) {
  str = String(str).replace(/=+$/, "");
  let out = "", bc = 0, bs = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = _b64chars.indexOf(str[i]);
    if (ch < 0) continue;
    bs = bc % 4 ? bs * 64 + ch : ch;
    if (bc++ % 4) out += String.fromCharCode(255 & (bs >> ((-2 * bc) & 6)));
  }
  return out;
};
globalThis.TextEncoder = class TextEncoder {
  encode(s) {
    const utf8 = unescape(encodeURIComponent(String(s)));
    const arr = new Uint8Array(utf8.length);
    for (let i = 0; i < utf8.length; i++) arr[i] = utf8.charCodeAt(i);
    return arr;
  }
};
globalThis.TextDecoder = class TextDecoder {
  decode(buf) {
    const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
    try { return decodeURIComponent(escape(s)); } catch { return s; }
  }
};
globalThis.queueMicrotask = (fn) => Promise.resolve().then(fn);
globalThis.setImmediate = (fn, ...args) => { Promise.resolve().then(() => fn(...args)); return 1; };
globalThis.clearImmediate = () => {};
globalThis.setTimeout = (fn, _ms, ...args) => {
  if (typeof fn === "function") Promise.resolve().then(() => fn(...args));
  return 1;
};
globalThis.clearTimeout = () => {};
globalThis.setInterval = () => 1;
globalThis.clearInterval = () => {};
globalThis.addEventListener = (...a) =>
  globalThis.window && globalThis.window.addEventListener ? globalThis.window.addEventListener(...a) : undefined;
globalThis.removeEventListener = (...a) =>
  globalThis.window && globalThis.window.removeEventListener ? globalThis.window.removeEventListener(...a) : undefined;
globalThis.dispatchEvent = (...a) =>
  globalThis.window && globalThis.window.dispatchEvent ? globalThis.window.dispatchEvent(...a) : true;
if (!globalThis.URLSearchParams) {
  globalThis.URLSearchParams = class URLSearchParams {
    constructor(init = "") {
      this._p = [];
      String(init).replace(/^\\?/, "").split("&").filter(Boolean).forEach(kv => {
        const [k, v = ""] = kv.split("=");
        this._p.push([decodeURIComponent(k), decodeURIComponent(v)]);
      });
    }
    get(k) { const f = this._p.find(x => x[0] === k); return f ? f[1] : null; }
    set(k, v) { const i = this._p.findIndex(x => x[0] === k); if (i >= 0) this._p[i][1] = String(v); else this._p.push([k, String(v)]); }
    toString() { return this._p.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&"); }
  };
}
if (!globalThis.URL) {
  globalThis.URL = class URL {
    static parse(u, base) { try { return new URL(u, base); } catch { return null; } }
    static canParse(u, base) { return URL.parse(u, base) !== null; }
    constructor(u, base) {
      const full = base && !/^[a-z]+:/i.test(u)
        ? (String(base).replace(/\\/$/, "") + "/" + String(u).replace(/^\\//, ""))
        : String(u);
      this.href = full;
      const m = full.match(/^([a-z]+:)\\/\\/([^\\/?#]+)([^?#]*)(\\?[^#]*)?(#.*)?$/i) || [];
      this.protocol = m[1] || (full.startsWith("about:") ? "about:" : "https:");
      this.host = m[2] || "";
      this.hostname = this.host.split(":")[0];
      this.port = this.host.split(":")[1] || "";
      this.pathname = m[3] || (full.startsWith("about:") ? "blank" : "/");
      this.search = m[4] || "";
      this.hash = m[5] || "";
      this.origin = this.host ? (this.protocol + "//" + this.host) : "null";
      this.searchParams = new globalThis.URLSearchParams(this.search);
    }
    toString() { return this.href; }
  };
}
`;

let cachedBundleSource: string | null = null;

export function loadBgBundleSource(): string {
  if (cachedBundleSource !== null) return cachedBundleSource;
  const candidates = [
    join(moduleDir, 'assets', 'bg_bundle.min.js.br'),
    join(moduleDir, '..', '..', 'assets', 'bg_bundle.min.js.br'),
    join(process.cwd(), 'assets', 'bg_bundle.min.js.br'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      cachedBundleSource = brotliDecompressSync(readFileSync(p)).toString('utf8');
      return cachedBundleSource;
    }
  }
  throw new Error('bg_bundle.min.js.br asset not found');
}

interface BotGuardContext {
  runBotguard?: (
    interpJs: string,
    program: string,
    globalName: string,
    userAgent: string,
  ) => Promise<string>;
  newMinter?: (integrityToken: string) => Promise<void>;
  mint?: (binding: string) => Promise<string>;
}

function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(timeoutMessage));
    }, ms);
    timer.unref?.();
    promise.then(
      (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** In-process Node `vm` BotGuard sandbox (the pure-JS replacement for QuickJS). */
class BotGuardVm {
  private context: vm.Context | null = null;
  private initError: string | null = null;
  private initPromise: Promise<void> | null = null;

  private async ensureInitialized(): Promise<void> {
    if (this.context !== null) return;
    if (this.initError !== null) throw new Error(this.initError);
    if (this.initPromise === null) {
      this.initPromise = (async () => {
        let bundle: string;
        try {
          bundle = loadBgBundleSource();
        } catch (e) {
          throw new Error(`bg_bundle eval failed: ${messageOf(e)}`);
        }
        const sandbox: Record<string, unknown> = {};
        vm.createContext(sandbox);
        try {
          vm.runInContext(POLYFILL_JS, sandbox, { timeout: QJS_TIMEOUT_MS });
        } catch (e) {
          throw new Error(`polyfill eval failed: ${messageOf(e)}`);
        }
        try {
          vm.runInContext(bundle, sandbox, { timeout: QJS_TIMEOUT_MS });
        } catch (e) {
          throw new Error(`bg_bundle eval failed: ${messageOf(e)}`);
        }
        this.context = sandbox;
      })();
      this.initPromise.catch((e) => {
        this.initError = messageOf(e);
        this.initPromise = null;
      });
    }
    try {
      await this.initPromise;
    } catch (e) {
      this.initError = messageOf(e);
      throw e;
    }
  }

  async runBotguard(interpJs: string, program: string, globalName: string): Promise<string> {
    await this.ensureInitialized();
    const ctx = this.context as BotGuardContext;
    const runFn = ctx.runBotguard;
    if (typeof runFn !== 'function') throw new Error('missing runBotguard');
    let promise: Promise<string>;
    try {
      promise = runFn(interpJs, program, globalName, BG_WEBKIT_UA);
    } catch (e) {
      throw new Error(`runBotguard call failed: ${messageOf(e)}`);
    }
    try {
      return await withTimeout(
        Promise.resolve(promise).then(
          (v) => {
            if (typeof v !== 'string') throw new Error('runBotguard did not return a string');
            return v;
          },
          (e) => {
            throw new Error(`runBotguard promise rejected: ${messageOf(e)}`);
          },
        ),
        QJS_TIMEOUT_MS,
        'BotGuard QuickJS runBotguard timed out',
      );
    } catch (e) {
      throw new Error(messageOf(e));
    }
  }

  async initMinter(integrityToken: string): Promise<void> {
    await this.ensureInitialized();
    const ctx = this.context as BotGuardContext;
    const fn = ctx.newMinter;
    if (typeof fn !== 'function') throw new Error('missing newMinter');
    let promise: Promise<void>;
    try {
      promise = fn(integrityToken);
    } catch (e) {
      throw new Error(`newMinter call failed: ${messageOf(e)}`);
    }
    await withTimeout(
      Promise.resolve(promise).then(
        () => undefined,
        (e) => {
          throw new Error(`newMinter promise rejected: ${messageOf(e)}`);
        },
      ),
      QJS_TIMEOUT_MS,
      'BotGuard QuickJS newMinter timed out',
    );
  }

  async mint(binding: string): Promise<string> {
    await this.ensureInitialized();
    const ctx = this.context as BotGuardContext;
    const fn = ctx.mint;
    if (typeof fn !== 'function') throw new Error('missing mint');
    let promise: Promise<string>;
    try {
      promise = fn(binding);
    } catch (e) {
      throw new Error(`mint call failed: ${messageOf(e)}`);
    }
    return withTimeout(
      Promise.resolve(promise).then(
        (v) => {
          if (typeof v !== 'string') throw new Error('mint did not return a string');
          return v;
        },
        (e) => {
          throw new Error(`mint promise rejected: ${messageOf(e)}`);
        },
      ),
      QJS_TIMEOUT_MS,
      'BotGuard QuickJS mint timed out',
    );
  }
}

export interface CachedPoToken {
  token: string;
  fetchedAt: number;
}

function base64Decode(s: string): Uint8Array {
  const lut = (code: number): number | null => {
    if (code >= 65 && code <= 90) return code - 65;
    if (code >= 97 && code <= 122) return code - 97 + 26;
    if (code >= 48 && code <= 57) return code - 48 + 52;
    if (code === 43 || code === 45) return 62; // + or -
    if (code === 47 || code === 95) return 63; // / or _
    return null;
  };
  const bytes = Buffer.from(s, 'utf8');
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const b of bytes) {
    const v = lut(b);
    if (v === null) continue;
    buf = ((buf << 6) | v) >>> 0;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >>> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/**
 * Pure-JavaScript YouTube Web Proof-of-Origin (`poToken`) provider backed by:
 * 1) explicit static override (`YOUTUBE_PO_TOKEN`),
 * 2) external HTTP provider (`YOUTUBE_POT_URL`), or
 * 3) the embedded BotGuard JS bundle executed in a Node `vm` sandbox (or optional worker thread).
 */
export class PoTokenProvider {
  readonly client: HttpClient;
  private staticToken: string | null;
  private httpUrl: string | null;
  private localEnabled: boolean;
  private readonly cache = new Map<string, CachedPoToken>();
  private vmInstance: BotGuardVm | null = null;
  private expiresAt: number | null = null;
  private minterChain: Promise<unknown> = Promise.resolve();

  constructor(client: HttpClient = buildHttpClient()) {
    this.client = client;
    const staticRaw = process.env['YOUTUBE_PO_TOKEN']?.trim();
    this.staticToken = staticRaw && staticRaw !== '' ? staticRaw : null;
    const urlRaw = process.env['YOUTUBE_POT_URL']?.trim();
    this.httpUrl = urlRaw && urlRaw !== '' ? urlRaw : null;
    const disableRaw =
      process.env['YOUTUBE_POT_DISABLE_WORKER'] ?? process.env['YOUTUBE_POT_DISABLE_LOCAL'];
    const disableLocal =
      disableRaw !== undefined &&
      (disableRaw === '1' || disableRaw.toLowerCase() === 'true');
    this.localEnabled = !disableLocal;
  }

  static withClient(client: HttpClient): PoTokenProvider {
    return new PoTokenProvider(client);
  }

  withWorkerDisabled(): PoTokenProvider {
    this.localEnabled = false;
    return this;
  }

  setStaticToken(token: string | null): void {
    this.staticToken = token !== null && token.trim() !== '' ? token : null;
  }

  setHttpUrl(url: string | null): void {
    this.httpUrl = url !== null && url.trim() !== '' ? url : null;
  }

  /** Visible for tests: raw cache map (key → token + fetch timestamp). */
  get cacheSnapshot(): ReadonlyMap<string, CachedPoToken> {
    return this.cache;
  }

  /** Pre-warms the embedded BotGuard minter in background at startup. */
  async warmup(): Promise<void> {
    if (!this.localEnabled || this.staticToken !== null || this.httpUrl !== null) return;
    await this.withMinterLock(async () => {
      await this.ensureWarmMinterLocked();
    });
  }

  /** Obtains a `poToken` for `contentBinding` (usually a YouTube video ID). */
  async getPoToken(contentBinding: string): Promise<string | null> {
    return this.getPoTokenWithWorker(contentBinding, true);
  }

  /** Obtains a `poToken`, optionally enabling the embedded BotGuard minter. */
  async getPoTokenWithWorker(
    contentBinding: string,
    allowLocal: boolean,
  ): Promise<string | null> {
    if (this.staticToken !== null) return this.staticToken;
    if (contentBinding === '') return null;

    const cached = this.cache.get(contentBinding);
    if (cached && Date.now() - cached.fetchedAt < PO_TOKEN_TTL_MS) {
      return cached.token;
    }

    let minted: string | null = null;
    if (this.httpUrl !== null) {
      minted = await this.fetchFromHttp(this.httpUrl, contentBinding);
    } else if (this.localEnabled && allowLocal) {
      try {
        minted = await this.mintViaVm(contentBinding);
      } catch {
        minted = null;
      }
    }
    if (minted === null) return null;
    this.storeCachedToken(contentBinding, minted);
    return minted;
  }

  private storeCachedToken(binding: string, token: string): void {
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (now - entry.fetchedAt >= PO_TOKEN_TTL_MS) this.cache.delete(key);
    }
    if (!this.cache.has(binding) && this.cache.size >= MAX_CACHED_PO_TOKENS) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, entry] of this.cache) {
        if (entry.fetchedAt < oldestAt) {
          oldestAt = entry.fetchedAt;
          oldestKey = key;
        }
      }
      if (oldestKey !== null) this.cache.delete(oldestKey);
    }
    this.cache.set(binding, { token, fetchedAt: now });
  }

  private async fetchFromHttp(endpoint: string, binding: string): Promise<string | null> {
    let resp;
    try {
      resp = await this.client.request(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content_binding: binding }),
      });
    } catch {
      return null;
    }
    if (resp.status < 200 || resp.status >= 300) return null;
    let val: unknown;
    try {
      val = resp.json<unknown>();
    } catch {
      return null;
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
    const obj = val as Record<string, unknown>;
    for (const key of ['poToken', 'po_token', 'token']) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const v = obj[key];
        return typeof v === 'string' && v !== '' ? v : null;
      }
    }
    return null;
  }

  private withMinterLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.minterChain.then(fn, fn);
    this.minterChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async mintViaVm(binding: string): Promise<string> {
    return this.withMinterLock(async () => {
      await this.ensureWarmMinterLocked();
      const vmInstance = this.vmInstance;
      if (!vmInstance) throw new Error('QuickJS BotGuard VM unavailable');
      try {
        return await vmInstance.mint(binding);
      } catch {
        this.expiresAt = null;
        await this.ensureWarmMinterLocked();
        if (!this.vmInstance) throw new Error('QuickJS BotGuard VM unavailable');
        return this.vmInstance.mint(binding);
      }
    });
  }

  private async ensureWarmMinterLocked(): Promise<void> {
    if (this.vmInstance !== null && this.expiresAt !== null && Date.now() < this.expiresAt) {
      return;
    }
    if (this.vmInstance === null) {
      this.vmInstance = new BotGuardVm();
    }
    const { interpJs, program, globalName } = await this.fetchChallenge();
    const vmInstance = this.vmInstance;
    if (!vmInstance) throw new Error('BotGuard QuickJS VM missing');
    const bgResponse = await vmInstance.runBotguard(interpJs, program, globalName);
    const { integrityToken, ttlSecs } = await this.generateIntegrityToken(bgResponse);
    await vmInstance.initMinter(integrityToken);
    this.expiresAt = Date.now() + ttlSecs * 1000;
  }

  private invalidJsonMessage(text: string): string {
    try {
      JSON.parse(text);
      return 'unexpected end of input';
    } catch (e) {
      return messageOf(e);
    }
  }

  private async postJnn(
    path: string,
    body: unknown,
    label: 'Create' | 'GenerateIT',
  ): Promise<unknown> {
    let resp;
    try {
      resp = await this.client.request(`https://www.youtube.com/api/jnn/v1/${path}`, {
        method: 'POST',
        headers: {
          'user-agent': BG_WEBKIT_UA,
          'content-type': 'application/json+protobuf',
          'x-goog-api-key': BG_API_KEY,
          'x-user-agent': BG_USER_AGENT_HDR,
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new Error(`BotGuard ${label} HTTP failed: ${errorMessage(e)}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`BotGuard ${label} status failed: HTTP status ${resp.status}`);
    }
    const text = resp.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`BotGuard ${label} ${label === 'Create' ? 'invalid' : ''} JSON error: invalid JSON`.replace('  ', ' '));
    }
  }

  private async fetchChallenge(): Promise<{
    interpJs: string;
    program: string;
    globalName: string;
  }> {
    let chRaw: unknown;
    try {
      chRaw = await this.postJnn('Create', [BG_REQUEST_KEY], 'Create');
    } catch (e) {
      const msg = messageOf(e);
      throw new Error(msg.replace('JSON error', 'invalid JSON').replace('invalid invalid', 'invalid'));
    }
    if (!Array.isArray(chRaw)) {
      throw new Error('BotGuard Create expected JSON array');
    }

    let challengeSlice: unknown[];
    if (typeof chRaw[1] === 'string') {
      const decoded = base64Decode(chRaw[1]);
      const descrambled = Buffer.from(decoded.map((b) => (b + 97) & 0xff));
      let parsed: unknown;
      try {
        parsed = JSON.parse(descrambled.toString('utf8'));
      } catch (e) {
        throw new Error(`BotGuard descrambled JSON error: ${messageOf(e)}`);
      }
      if (!Array.isArray(parsed)) {
        throw new Error('BotGuard descrambled payload not an array');
      }
      challengeSlice = parsed;
    } else if (Array.isArray(chRaw[0])) {
      challengeSlice = chRaw[0];
    } else {
      throw new Error('BotGuard Create unexpected challenge shape');
    }

    if (challengeSlice.length < 6) {
      throw new Error('BotGuard challenge array too short');
    }
    if (typeof challengeSlice[4] !== 'string') {
      throw new Error('BotGuard challenge missing program');
    }
    const program = challengeSlice[4];
    if (typeof challengeSlice[5] !== 'string') {
      throw new Error('BotGuard challenge missing globalName');
    }
    const globalName = challengeSlice[5];

    let interpJs: string | null = null;
    const inlineScripts = challengeSlice[1];
    if (Array.isArray(inlineScripts)) {
      for (const s of inlineScripts) {
        if (typeof s === 'string' && s !== '') {
          interpJs = s;
          break;
        }
      }
    }
    if (interpJs === null) {
      const rawUrls = challengeSlice[2];
      let rawUrl: string | null = null;
      if (Array.isArray(rawUrls)) {
        for (const s of rawUrls) {
          if (typeof s === 'string' && s !== '') {
            rawUrl = s;
            break;
          }
        }
      }
      if (rawUrl === null) {
        throw new Error('BotGuard challenge missing interpreterJs');
      }
      const fullUrl = rawUrl.startsWith('http') ? rawUrl : `https:${rawUrl}`;
      let resp;
      try {
        resp = await this.client.request(fullUrl, {
          method: 'GET',
          headers: { 'user-agent': BG_WEBKIT_UA },
        });
      } catch (e) {
        throw new Error(`BotGuard interpreter JS fetch failed: ${errorMessage(e)}`);
      }
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`BotGuard interpreter JS status error: HTTP status ${resp.status}`);
      }
      interpJs = resp.text();
    }
    return { interpJs, program, globalName };
  }

  private async generateIntegrityToken(
    bgResponse: string,
  ): Promise<{ integrityToken: string; ttlSecs: number }> {
    const itArr = await this.postJnn('GenerateIT', [BG_REQUEST_KEY, bgResponse], 'GenerateIT');
    const token =
      Array.isArray(itArr) && typeof itArr[0] === 'string' && itArr[0] !== '' ? itArr[0] : null;
    if (token === null) {
      throw new Error('BotGuard GenerateIT returned null integrity token');
    }
    const estimatedRaw = Array.isArray(itArr) ? itArr[1] : undefined;
    const estimated =
      typeof estimatedRaw === 'number' &&
      Number.isInteger(estimatedRaw) &&
      estimatedRaw >= 0
        ? estimatedRaw
        : null;
    return { integrityToken: token, ttlSecs: integrityTokenTtl(estimated) };
  }
}

/**
 * Computes integrity-token lifetime in seconds, honoring short server TTLs and capping
 * large values at 12 hours (matches Rust `integrity_token_ttl`).
 */
export function integrityTokenTtl(estimatedSecs: number | bigint | null | undefined): number {
  let raw: bigint;
  if (typeof estimatedSecs === 'bigint') {
    raw = estimatedSecs >= 0n ? estimatedSecs : 0n;
  } else if (
    typeof estimatedSecs === 'number' &&
    Number.isFinite(estimatedSecs) &&
    Number.isInteger(estimatedSecs) &&
    estimatedSecs >= 0
  ) {
    raw = BigInt(estimatedSecs);
  } else {
    raw = 0n;
  }
  let secs: number;
  if (raw > 0n) {
    secs = raw > BigInt(MAX_IT_TTL_SECS) ? MAX_IT_TTL_SECS : Number(raw);
  } else {
    secs = DEFAULT_IT_TTL_SECS;
  }
  const margin = secs > 600 ? 300 : Math.min(30, Math.max(1, Math.floor(secs / 10)));
  return Math.max(secs - margin, 1);
}

/** Appends `&pot=<encoded>` (or `?pot=...`) to `url` if not already present. */
export function appendPotQueryParam(url: string, poToken: string): string {
  if (url.includes('&pot=') || url.includes('?pot=') || poToken.trim() === '') {
    return url;
  }
  const sep = url.includes('?') ? '&' : '?';
  let out = `${url}${sep}pot=`;
  for (const b of Buffer.from(poToken, 'utf8')) {
    const unreserved =
      (b >= 48 && b <= 57) ||
      (b >= 65 && b <= 90) ||
      (b >= 97 && b <= 122) ||
      b === 45 ||
      b === 95 ||
      b === 46 ||
      b === 126;
    out += unreserved ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

// Keep percentEncode import referenced for API consumers/tree-shakers that re-export it.
void percentEncode;
