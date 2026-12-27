import { LruTtlCache } from '../cache.js';
import { EngineError } from '../core-types/error.js';
import type { Snowflake } from '../core-types/id.js';
import {
  LoadResult,
  TrackSource,
  type ResolvedTrack,
  type TrackInfo,
} from '../core-types/track.js';
import {
  buildHttpClient,
  buildHttpClientGuarded,
  type HttpClient,
} from '../http/client.js';
import { DirectSource, type SourceManager } from './direct.js';
import { HlsSource } from './hls.js';
import { SoundCloudSource } from './soundcloud.js';
import { SpotifySource } from './spotify.js';
import { YouTubeSource } from './youtube.js';

/**
 * Unified source manager routing URLs, search prefixes, local paths, and plain-text queries
 * across YouTube, Spotify, SoundCloud, HLS, and Direct HTTP/Local sources.
 */
export class CompositeSourceEngine implements SourceManager {
  readonly youtube: YouTubeSource;
  readonly spotify: SpotifySource;
  readonly soundcloud: SoundCloudSource;
  readonly hls: HlsSource;
  readonly direct: DirectSource;

  /**
   * Search cache: 60s fresh + 60s stale-while-revalidate, singleflight per query.
   * Keys include the requester so result metadata (`TrackInfo.requester`) stays accurate.
   */
  private readonly searchCache = new LruTtlCache<LoadResult>({
    maxEntries: 512,
    ttlMs: 60_000,
    staleWhileRevalidateMs: 60_000,
  });
  /** Resolve/load cache: 10m fresh + 20m SWR (covers YouTube/SoundCloud/HLS/direct resolves). */
  private readonly resolveCache = new LruTtlCache<LoadResult>({
    maxEntries: 1024,
    ttlMs: 10 * 60_000,
    staleWhileRevalidateMs: 20 * 60_000,
  });
  /** Resolved playback URL cache: 10m fresh + 20m SWR. */
  private readonly trackCache = new LruTtlCache<ResolvedTrack>({
    maxEntries: 1024,
    ttlMs: 10 * 60_000,
    staleWhileRevalidateMs: 20 * 60_000,
  });

  constructor(
    youtube: YouTubeSource,
    spotify: SpotifySource,
    soundcloud: SoundCloudSource,
    hls: HlsSource,
    direct: DirectSource,
  ) {
    this.youtube = youtube;
    this.spotify = spotify;
    this.soundcloud = soundcloud;
    this.hls = hls;
    this.direct = direct;
  }

  /** Creates a restricted engine rejecting local files and private/loopback HTTP targets. */
  static new(): CompositeSourceEngine {
    return CompositeSourceEngine.withClientPolicy(buildHttpClientGuarded(), false);
  }

  /** Creates an unrestricted engine allowing local files and private/loopback HTTP targets. */
  static newUnrestricted(): CompositeSourceEngine {
    return CompositeSourceEngine.withClientPolicy(buildHttpClient(), true);
  }

  /** Creates a restricted engine backed by the provided HTTP client. */
  static withClient(client: HttpClient): CompositeSourceEngine {
    return CompositeSourceEngine.withClientPolicy(client, false);
  }

  /** Creates an unrestricted engine backed by the provided HTTP client. */
  static withClientUnrestricted(client: HttpClient): CompositeSourceEngine {
    return CompositeSourceEngine.withClientPolicy(client, true);
  }

  /** Default source engine (restricted; falls back to an unguarded client if pool setup fails). */
  static default(): CompositeSourceEngine {
    let client: HttpClient;
    try {
      client = buildHttpClientGuarded();
    } catch {
      client = buildHttpClient();
    }
    return CompositeSourceEngine.withClientPolicy(client, false);
  }

  private static withClientPolicy(
    client: HttpClient,
    unrestricted: boolean,
  ): CompositeSourceEngine {
    const youtube = YouTubeSource.withClient(client);
    const spotify = SpotifySource.withClient(client, youtube);
    const soundcloud = SoundCloudSource.withClient(client);
    const hls = unrestricted
      ? HlsSource.withClientUnrestricted(client)
      : HlsSource.withClient(client);
    const direct = unrestricted
      ? DirectSource.withClientUnrestricted(client)
      : DirectSource.withClient(client);
    return new CompositeSourceEngine(youtube, spotify, soundcloud, hls, direct);
  }

  /** Pre-warms YouTube crypto, PO-Token, visitorData, and TV OAuth token in parallel. */
  async warmup(): Promise<void> {
    await this.youtube.warmup();
  }

  /** Determines which underlying source will handle `query` without performing network I/O. */
  routeSourceName(query: string): string {
    const trimmed = query.trim();
    if (trimmed === '') throw EngineError.source('empty query');
    if (this.youtube.canHandle(trimmed)) return this.youtube.name();
    if (this.spotify.canHandle(trimmed)) return this.spotify.name();
    if (this.soundcloud.canHandle(trimmed)) return this.soundcloud.name();
    if (this.hls.canHandle(trimmed)) return this.hls.name();
    if (this.direct.canHandle(trimmed)) return this.direct.name();
    if (trimmed.includes('://')) {
      throw EngineError.source(`unsupported URL scheme in query: ${trimmed}`);
    }
    return this.youtube.name();
  }

  name(): string {
    return 'composite';
  }

  canHandle(query: string): boolean {
    const trimmed = query.trim();
    if (trimmed === '') return false;
    return (
      this.youtube.canHandle(trimmed) ||
      this.spotify.canHandle(trimmed) ||
      this.soundcloud.canHandle(trimmed) ||
      this.hls.canHandle(trimmed) ||
      this.direct.canHandle(trimmed) ||
      !trimmed.includes('://')
    );
  }

  /** Clears search/load/resolve LRU caches (e.g. after credential or network policy changes). */
  clearCaches(): void {
    this.searchCache.clear();
    this.resolveCache.clear();
    this.trackCache.clear();
  }

  private isSearchQuery(trimmed: string): boolean {
    if (/^(ytsearch|ytmsearch|scsearch):/i.test(trimmed)) return true;
    if (this.direct.canHandle(trimmed)) return false;
    if (this.youtube.canHandle(trimmed)) {
      // YouTube URLs except explicit search prefixes resolve to a single video/playlist.
      return false;
    }
    if (this.spotify.canHandle(trimmed) || this.soundcloud.canHandle(trimmed) || this.hls.canHandle(trimmed)) {
      return false;
    }
    // Plain-text queries fall back to YouTube search.
    return !trimmed.includes('://');
  }

  private async loadUncached(trimmed: string, requester: Snowflake | null): Promise<LoadResult> {
    if (this.youtube.canHandle(trimmed)) return this.youtube.load(trimmed, requester);
    if (this.spotify.canHandle(trimmed)) return this.spotify.load(trimmed, requester);
    if (this.soundcloud.canHandle(trimmed)) return this.soundcloud.load(trimmed, requester);
    if (this.hls.canHandle(trimmed)) return this.hls.load(trimmed, requester);
    if (this.direct.canHandle(trimmed)) return this.direct.load(trimmed, requester);
    if (trimmed.includes('://')) {
      throw EngineError.source(`unsupported URL scheme in query: ${trimmed}`);
    }
    return this.youtube.load(trimmed, requester);
  }

  async load(query: string, requester: Snowflake | null = null): Promise<LoadResult> {
    const trimmed = query.trim();
    if (trimmed === '') return LoadResult.empty();
    const key = `${requester ?? ''}\u0000${trimmed}`;
    const cache = this.isSearchQuery(trimmed) ? this.searchCache : this.resolveCache;
    return cache.getOrLoad(key, () => this.loadUncached(trimmed, requester));
  }

  private async resolveTrackUncached(info: TrackInfo): Promise<ResolvedTrack> {
    const source = info.source;
    if (source === TrackSource.YouTube) return this.youtube.resolveTrack(info);
    if (source === TrackSource.SoundCloud) return this.soundcloud.resolveTrack(info);
    if (source === TrackSource.Hls) return this.hls.resolveTrack(info);
    if (source === TrackSource.Http || source === TrackSource.Local) {
      return this.direct.resolveTrack(info);
    }
    if (typeof source === 'object' && source.Unknown.toLowerCase() === 'spotify') {
      return this.spotify.resolveTrack(info);
    }
    if (this.youtube.canHandle(info.uri)) return this.youtube.resolveTrack(info);
    if (this.spotify.canHandle(info.uri)) return this.spotify.resolveTrack(info);
    if (this.soundcloud.canHandle(info.uri)) return this.soundcloud.resolveTrack(info);
    if (this.hls.canHandle(info.uri)) return this.hls.resolveTrack(info);
    if (this.direct.canHandle(info.uri)) return this.direct.resolveTrack(info);
    throw EngineError.source(`no source can resolve track URI: ${info.uri}`);
  }

  async resolveTrack(info: TrackInfo): Promise<ResolvedTrack> {
    const sourceKey = typeof info.source === 'object' ? `Unknown:${info.source.Unknown}` : info.source;
    const key = `${sourceKey}\u0000${info.identifier}\u0000${info.uri}\u0000${info.requester ?? ''}`;
    return this.trackCache.getOrLoad(key, () => this.resolveTrackUncached(info));
  }
}

/** Alias matching Rustlink naming. */
export { CompositeSourceEngine as SourceEngine };
