/**
 * LRU cache with TTL + stale-while-revalidate + singleflight loading.
 * Used for search/resolve, cipher/POT tokens and HLS resolve results.
 */

export interface LruCacheOptions {
  maxEntries?: number;
  /** Fresh lifetime in ms. */
  ttlMs?: number;
  /** Extra time after TTL during which stale entries may be served while refreshing. */
  staleWhileRevalidateMs?: number;
  now?: () => number;
}

interface Entry<V> {
  value: V;
  fetchedAt: number;
  expiresAt: number;
}

export class LruTtlCache<V> {
  readonly maxEntries: number;
  readonly ttlMs: number;
  readonly staleWhileRevalidateMs: number;
  private readonly now: () => number;
  private readonly map = new Map<string, Entry<V>>();
  private readonly inflight = new Map<string, Promise<V>>();

  constructor(options: LruCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 1024);
    this.ttlMs = options.ttlMs ?? Number.POSITIVE_INFINITY;
    this.staleWhileRevalidateMs = options.staleWhileRevalidateMs ?? 0;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.map.size;
  }

  /** Returns a fresh value if present (and refreshes LRU order). */
  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    const now = this.now();
    if (now >= entry.expiresAt) {
      if (now >= entry.expiresAt + this.staleWhileRevalidateMs) {
        this.map.delete(key);
      }
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  /** Returns a stale-but-revalidatable entry, or a fresh one. */
  peek(key: string): { value: V; stale: boolean } | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    const now = this.now();
    if (now < entry.expiresAt) return { value: entry.value, stale: false };
    if (now < entry.expiresAt + this.staleWhileRevalidateMs) return { value: entry.value, stale: true };
    this.map.delete(key);
    return undefined;
  }

  set(key: string, value: V, ttlMs = this.ttlMs): void {
    const now = this.now();
    const expiresAt = ttlMs === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : now + ttlMs;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, fetchedAt: now, expiresAt });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.inflight.clear();
  }

  prune(): void {
    const now = this.now();
    for (const [key, entry] of this.map) {
      if (now >= entry.expiresAt + this.staleWhileRevalidateMs) this.map.delete(key);
    }
  }

  /**
   * Resolves a value from cache or loader. Fresh entries are returned immediately; stale
   * entries (within the SWR window) are returned immediately while a background refresh runs;
   * concurrent loads for the same key are coalesced (singleflight).
   */
  async getOrLoad(key: string, loader: () => Promise<V> | V): Promise<V> {
    const entry = this.map.get(key);
    const now = this.now();
    if (entry && now < entry.expiresAt) {
      this.map.delete(key);
      this.map.set(key, entry);
      return entry.value;
    }
    if (entry && now < entry.expiresAt + this.staleWhileRevalidateMs) {
      // Stale-while-revalidate: serve stale immediately and refresh in background.
      this.refresh(key, loader).catch(() => undefined);
      return entry.value;
    }
    if (entry) this.map.delete(key);
    return this.refresh(key, loader);
  }

  private refresh(key: string, loader: () => Promise<V> | V): Promise<V> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = (async () => {
      try {
        const value = await loader();
        this.set(key, value);
        return value;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }
}
