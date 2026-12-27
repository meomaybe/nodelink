import { EngineError, errorMessage } from '../core-types/error.js';
import type { Snowflake } from '../core-types/id.js';
import {
  LoadResult,
  TrackSource,
  makeTrackInfo,
  type PlaylistData,
  type ResolvedTrack,
  type TrackInfo,
} from '../core-types/track.js';
import { buildHttpClient, type HttpClient } from '../http/client.js';
import type { SourceManager } from './direct.js';
import type { YouTubeSource } from './youtube.js';

const SPOTIFY_SOURCE_LABEL = 'Spotify';

/** Parsed Spotify URL kind (`track`, `album`, `playlist`, `artist`). */
export interface SpotifyTarget {
  kind: 'track' | 'album' | 'playlist' | 'artist';
  id: string;
  canonicalUrl: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function getString(obj: Record<string, unknown> | null, key: string): string | null {
  if (!obj) return null;
  const v = obj[key];
  return typeof v === 'string' ? v : null;
}

function getPositiveInt(obj: Record<string, unknown> | null, key: string): number | null {
  if (!obj) return null;
  const v = obj[key];
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
}

/** Parses `open.spotify.com/{track|album|playlist|artist}/<id>` (including `/intl-xx/` prefixes). */
export function parseSpotifyUrl(input: string): SpotifyTarget | null {
  const trimmed = input.trim();
  let withoutScheme: string;
  if (trimmed.startsWith('https://')) withoutScheme = trimmed.slice(8);
  else if (trimmed.startsWith('http://')) withoutScheme = trimmed.slice(7);
  else return null;

  const slash = withoutScheme.indexOf('/');
  if (slash < 0) return null;
  const host = withoutScheme.slice(0, slash);
  const pathAndQuery = withoutScheme.slice(slash + 1);
  const hostLower = host.toLowerCase();
  if (hostLower !== 'open.spotify.com' && hostLower !== 'spotify.com') return null;

  const qIdx = pathAndQuery.search(/[?#]/);
  const pathPart = qIdx >= 0 ? pathAndQuery.slice(0, qIdx) : pathAndQuery;
  const segments = pathPart.split('/').filter((s) => s !== '');
  if (segments.length > 0 && segments[0]!.startsWith('intl-')) segments.shift();
  if (segments.length < 2) return null;

  const kind = segments[0]!.toLowerCase();
  if (kind !== 'track' && kind !== 'album' && kind !== 'playlist' && kind !== 'artist') {
    return null;
  }
  const id = segments[1]!.trim();
  if (id === '') return null;

  return {
    kind,
    id,
    canonicalUrl: `https://open.spotify.com/${kind}/${id}`,
  };
}

/** Extracts the Spotify `__NEXT_DATA__` entity JSON from embed HTML. */
export function extractSpotifyEntityJson(html: string): unknown | null {
  const marker = 'id="__NEXT_DATA__"';
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const relTagEnd = html.slice(idx).indexOf('>');
  if (relTagEnd < 0) return null;
  const jsonStart = idx + relTagEnd + 1;
  const relJsonEnd = html.slice(jsonStart).indexOf('</script>');
  if (relJsonEnd < 0) return null;
  const raw = html.slice(jsonStart, jsonStart + relJsonEnd).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  let cursor: unknown = root;
  for (const key of ['props', 'pageProps', 'state', 'data']) {
    cursor = asRecord(cursor)?.[key];
  }
  const entity = asRecord(cursor)?.['entity'] ?? null;
  if (entity !== null && entity !== undefined) return entity;
  return parsed;
}

function extractArtists(entity: Record<string, unknown>): string | null {
  const artists = entity['artists'];
  if (Array.isArray(artists)) {
    const names: string[] = [];
    for (const a of artists) {
      const rec = asRecord(a);
      const name = getString(rec, 'name');
      if (name !== null) names.push(name);
    }
    if (names.length > 0) return names.join(', ');
  }
  const subtitle = getString(entity, 'subtitle')?.trim();
  return subtitle ? subtitle : null;
}

function extractArtwork(entity: Record<string, unknown>): string | null {
  const coverArt = asRecord(entity['coverArt']);
  const sources = coverArt?.['sources'];
  if (Array.isArray(sources)) {
    const first = asRecord(sources[0]);
    const url = getString(first, 'url');
    if (url !== null) return url;
  }
  const visualIdentity = asRecord(entity['visualIdentity']);
  const image = visualIdentity?.['image'];
  if (Array.isArray(image)) {
    const first = asRecord(image[0]);
    const url = getString(first, 'url');
    if (url !== null) return url;
  }
  return null;
}

/** Parses a single Spotify track entity from embed JSON. */
export function parseSpotifySingleTrack(
  entity: unknown,
  canonicalUrl: string,
  requester: Snowflake | null = null,
): TrackInfo {
  const rec = asRecord(entity) ?? {};
  const title =
    (getString(rec, 'title') ?? getString(rec, 'name') ?? 'Spotify Track').trim();
  const author = extractArtists(rec) ?? 'Spotify';
  const durationMs = getPositiveInt(rec, 'duration');
  const artworkUrl = extractArtwork(rec);
  const identifier = getString(rec, 'id') ?? getString(rec, 'uri') ?? canonicalUrl;

  return makeTrackInfo({
    identifier,
    title,
    author,
    durationMs,
    isStream: false,
    isSeekable: true,
    uri: canonicalUrl,
    artworkUrl,
    source: TrackSource.Unknown(SPOTIFY_SOURCE_LABEL),
    requester,
  });
}

/** Parses a Spotify playlist, album, or artist trackList from embed JSON. */
export function parseSpotifyCollection(
  entity: unknown,
  canonicalUrl: string,
  requester: Snowflake | null = null,
): PlaylistData {
  const rec = asRecord(entity) ?? {};
  const name = (getString(rec, 'title') ?? getString(rec, 'name') ?? 'Spotify Playlist').trim();
  const collectionArt = extractArtwork(rec);
  const rawList = rec['trackList'];
  const list = Array.isArray(rawList) ? rawList : [];

  const tracks: TrackInfo[] = [];
  for (const rawItem of list) {
    const item = asRecord(rawItem);
    if (!item) continue;
    const title = (getString(item, 'title') ?? getString(item, 'name') ?? '').trim();
    if (title === '') continue;
    const subtitle = getString(item, 'subtitle')?.trim();
    const author = (subtitle && subtitle !== '' ? subtitle : extractArtists(item)) ?? 'Spotify';
    const durationMs = getPositiveInt(item, 'duration');
    const uriField = getString(item, 'uri') ?? '';
    const trackUrl = uriField.startsWith('spotify:track:')
      ? `https://open.spotify.com/track/${uriField.slice('spotify:track:'.length)}`
      : canonicalUrl;

    tracks.push(
      makeTrackInfo({
        identifier: uriField === '' ? title : uriField,
        title,
        author,
        durationMs,
        isStream: false,
        isSeekable: true,
        uri: trackUrl,
        artworkUrl: extractArtwork(item) ?? collectionArt,
        source: TrackSource.Unknown(SPOTIFY_SOURCE_LABEL),
        requester,
      }),
    );
  }

  return {
    name,
    selectedTrack: tracks.length > 0 ? 0 : null,
    tracks,
  };
}

/** Spotify URL source resolving metadata via Spotify's embed endpoint and mirroring audio via YouTube. */
export class SpotifySource implements SourceManager {
  readonly client: HttpClient;
  readonly youtube: YouTubeSource;
  embedBaseUrl: string;

  constructor(client: HttpClient, youtube: YouTubeSource) {
    this.client = client;
    this.youtube = youtube;
    this.embedBaseUrl = 'https://open.spotify.com';
  }

  static new(youtube: YouTubeSource): SpotifySource {
    return new SpotifySource(buildHttpClient(), youtube);
  }

  static withClient(client: HttpClient, youtube: YouTubeSource): SpotifySource {
    return new SpotifySource(client, youtube);
  }

  withEmbedBaseUrl(base: string): SpotifySource {
    this.embedBaseUrl = base.replace(/\/+$/, '');
    return this;
  }

  private async fetchEmbedEntity(target: SpotifyTarget): Promise<unknown> {
    const url = `${this.embedBaseUrl}/embed/${target.kind}/${target.id}`;
    let resp;
    try {
      resp = await this.client.request(url, {
        method: 'GET',
        headers: {
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
        },
      });
    } catch (err) {
      throw EngineError.http(`Spotify embed fetch failed: ${errorMessage(err)}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw EngineError.source(`Spotify embed returned status ${resp.status}`);
    }
    let html: string;
    try {
      html = resp.text();
    } catch (err) {
      throw EngineError.http(`Spotify embed body error: ${errorMessage(err)}`);
    }
    const entity = extractSpotifyEntityJson(html);
    if (entity === null) {
      throw EngineError.source('could not extract Spotify metadata from embed page');
    }
    return entity;
  }

  private async mirrorToYoutube(info: TrackInfo): Promise<ResolvedTrack> {
    const query =
      info.author === '' || info.author === 'Spotify'
        ? info.title
        : `${info.author} - ${info.title}`;

    const searchRes = await this.youtube.search(query, info.requester);
    if (searchRes.kind !== 'Search' || searchRes.tracks.length === 0) {
      throw EngineError.source(`no YouTube match found for Spotify track '${query}'`);
    }
    const candidates = searchRes.tracks;

    let lastErr: unknown = null;
    for (const cand of candidates.slice(0, 3)) {
      try {
        const resolved = await this.youtube.resolveVideoId(cand.identifier, info.requester);
        resolved.info.title = info.title;
        resolved.info.author = info.author;
        resolved.info.uri = info.uri;
        resolved.info.source = TrackSource.Unknown(SPOTIFY_SOURCE_LABEL);
        if (info.artworkUrl !== null) resolved.info.artworkUrl = info.artworkUrl;
        if (info.durationMs !== null) resolved.info.durationMs = info.durationMs;
        return resolved;
      } catch (err) {
        lastErr = err;
      }
    }

    if (lastErr !== null) throw lastErr;
    throw EngineError.source(`failed to mirror Spotify track '${query}'`);
  }

  name(): string {
    return 'spotify';
  }

  canHandle(query: string): boolean {
    return parseSpotifyUrl(query) !== null;
  }

  async load(query: string, requester: Snowflake | null): Promise<LoadResult> {
    const trimmed = query.trim();
    const target = parseSpotifyUrl(trimmed);
    if (!target) {
      throw EngineError.source(`invalid Spotify URL: ${trimmed}`);
    }
    const entity = await this.fetchEmbedEntity(target);
    if (target.kind === 'track') {
      const trackInfo = parseSpotifySingleTrack(entity, target.canonicalUrl, requester);
      const resolved = await this.mirrorToYoutube(trackInfo);
      return LoadResult.track(resolved);
    }
    const playlist = parseSpotifyCollection(entity, target.canonicalUrl, requester);
    if (playlist.tracks.length === 0) return LoadResult.empty();
    return LoadResult.playlist(playlist);
  }

  async resolveTrack(info: TrackInfo): Promise<ResolvedTrack> {
    return this.mirrorToYoutube(info);
  }
}
